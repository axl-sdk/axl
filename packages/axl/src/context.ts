import { AsyncLocalStorage } from 'node:async_hooks';
import { currentAskClock, pauseAskClocks, pausedAskClockMs, runWithAskClock } from './ask-clock.js';
import { randomUUID } from 'node:crypto';
import { z, ZodError } from 'zod';
import type {
  Result,
  BudgetResult,
  HumanDecision,
  BudgetOptions,
  MapOptions,
  SpawnOptions,
  VoteOptions,
  VerifyOptions,
  AwaitHumanOptions,
  AskOptions,
  SchemaPromptOption,
  DelegateOptions,
  RaceOptions,
  AxlEvent,
  ChatMessage,
  ToolCallMessage,
  ProviderResponse,
  ReasoningContextReset,
  CallTiming,
  AgentCallInfo,
  AgentCallParams,
  ValidateResult,
  RetryFeedbackHook,
  RetryFeedbackInfo,
  VerifyRetry,
  ObservationStatus,
} from './types.js';
import {
  isAdmissionDeniedError,
  AxlError,
  VerifyError,
  QuorumNotMet,
  NoConsensus,
  TimeoutError,
  StallTimeoutError,
  MaxTurnsError,
  BudgetExceededError,
  GuardrailError,
  ValidationError,
  InvalidModelInputError,
  InvalidTranscriptionInputError,
  TranscriptionOperationError,
  UnsupportedModelInputError,
  EventStreamOverflowError,
  isEventStreamOverflowError,
  isUnrecoverableError,
  preserveErrorCause,
  rethrowUnrecoverable,
} from './errors.js';
import {
  cloneModelInput,
  describeModelInput,
  inputText,
  normalizeModelInput,
  sanitizeModelInputForTrace,
  summarizeModelInput,
} from './input.js';
import type { ModelInput } from './input.js';
import { sessionHistoryForAsk } from './session-input.js';
import {
  anthropicThinkingBlockCount,
  askSummaryMetaKey,
  buildSummaryPrompt,
  parseAskSummaryRecord,
  requestSummary,
  summaryContextMessage,
  summaryPrefixHash,
  SUMMARY_MAX_TOKENS,
  SUMMARY_SYSTEM_PROMPT,
  withoutAnthropicThinking,
} from './compaction.js';
import type { AskSummaryRecord } from './compaction.js';
import type { Agent } from './agent.js';
import { parsePartialJson } from './partial-json.js';
import { StreamingWalker } from './streaming-walker.js';
import { COST_BEARING_LEAF_TYPES, hasPositiveBillableWork, isUsableCost } from './event-utils.js';
import { AxlEventBus, type EventStreamOptions } from './event-stream.js';
import { redactHistoricalEvent } from './redaction.js';
import {
  detectDroppedRefinements,
  warnSchemaDiagnosticOnce,
  warnDiagnosticOnce,
  DEFAULT_SCHEMA_OVERSIZED_TOKENS,
} from './schema-diagnostics.js';
import type { Provider, ChatOptions, ToolDefinition } from './providers/types.js';
import { ProviderError, isPossiblyBilled } from './providers/errors.js';
import { firstRichPart } from './providers/rich-input.js';
import type { ProviderRegistry } from './providers/registry.js';
import { createScopedProvider } from './providers/scoped-provider.js';
import {
  currentCaptureTurn,
  runWithCaptureTurnSlot,
  setCaptureTerminationCause,
  setCaptureTurn,
  type CapturedCorrection,
} from './diagnostics/capture.js';
import {
  externalOperation,
  openOperation,
  type AccountingUsage,
  type ExternalOperationDescriptor,
  type ExternalOperationReport,
} from './accounting.js';
import type { TranscriptionProviderRegistry } from './providers/transcription-registry.js';
import type { TranscriptionProviderRequest } from './providers/transcription-types.js';
import {
  cloneTranscript,
  normalizeTranscriptionAccounting,
  normalizeTranscriptionRequest,
} from './transcription.js';
import type { Transcript, TranscriptionRequest } from './transcription.js';
import type { AxlConfig } from './config.js';
import { parseDuration, parseCost } from './config.js';
import type { StateStore } from './state/types.js';
import type { McpManager } from './mcp/manager.js';
import type { SpanManager } from './telemetry/types.js';
import { resolveContentAttributeMaxBytes } from './telemetry/gen-ai.js';
import type { MemoryManager } from './memory/manager.js';
import type { RememberOptions, RecallOptions, VectorResult } from './memory/types.js';
import {
  parseToolInvocation,
  cloneToolArguments,
  recordToolSpanOutcome,
  settleAcceptedTool,
} from './tool-invocation.js';

/**
 * AsyncLocalStorage for per-branch abort signals.
 * Used by race/spawn/map/budget to thread signals through async contexts
 * without mutating shared state on the WorkflowContext instance.
 */
const signalStorage = new AsyncLocalStorage<AbortSignal>();
/** User/context/per-ask cancellation that must settle a provider wait even
 * when provider-owned work ignores its signal. Internal race/spawn/map
 * cancellation is deliberately excluded so branch draining can retain late
 * accounting from non-cooperative losers. */
const hardSignalStorage = new AsyncLocalStorage<AbortSignal>();

const MAX_TIMER_DELAY_MS = 2_147_483_647;

function composeAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

/** Settle at the runtime boundary even when provider-owned work ignores its signal. */
function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // The provider promise was already created. Observe a synchronous/early
    // rejection before returning the winning exact signal reason.
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

type BranchDrainState = {
  pending: Set<Promise<unknown>>;
  overflow?: EventStreamOverflowError;
  timeoutMs: number;
  deadline?: number;
};

type WorkflowLifecycleState = {
  startEmitted: boolean;
  endEmitted: boolean;
};

export const DEFAULT_BRANCH_DRAIN_TIMEOUT_MS = 5_000;

/** Resolve the public branch-drain timeout before runtime side effects begin. */
export function resolveBranchDrainTimeoutMs(value: unknown): number {
  const resolved = value === undefined ? DEFAULT_BRANCH_DRAIN_TIMEOUT_MS : value;
  if (
    typeof resolved !== 'number' ||
    Number.isNaN(resolved) ||
    !Number.isFinite(resolved) ||
    resolved < 0
  ) {
    throw new AxlError(
      'INVALID_CONFIG',
      `branchDrainTimeoutMs must be a non-negative finite number (got ${String(resolved)})`,
    );
  }
  return resolved;
}

/** Validate untyped host input at the human-decision boundary. */
export function parseHumanDecision(value: unknown): HumanDecision {
  const invalid = (): never => {
    throw new AxlError(
      'INVALID_HUMAN_DECISION',
      'Human decision must be a plain object with a boolean approved field and only branch-appropriate string data',
    );
  };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(value);
  } catch {
    return invalid();
  }
  if (prototype !== Object.prototype && prototype !== null) invalid();

  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value as object);
  } catch {
    return invalid();
  }
  if (
    ownKeys.some(
      (key) =>
        typeof key !== 'string' || (key !== 'approved' && key !== 'data' && key !== 'reason'),
    )
  ) {
    invalid();
  }

  const readDataProperty = (
    key: 'approved' | 'data' | 'reason',
  ): { present: boolean; value: unknown } => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return invalid();
    }
    if (!descriptor) {
      if (ownKeys.includes(key)) invalid();
      return { present: false, value: undefined };
    }
    if (!ownKeys.includes(key)) return invalid();
    if (!('value' in descriptor)) return invalid();
    return { present: true, value: descriptor.value };
  };

  const approved = readDataProperty('approved');
  const data = readDataProperty('data');
  const reason = readDataProperty('reason');
  if (approved.present && approved.value === true && !reason.present) {
    if (data.value === undefined || typeof data.value === 'string') {
      return { approved: true, ...(data.value === undefined ? {} : { data: data.value }) };
    }
  }
  if (approved.present && approved.value === false && !data.present) {
    if (reason.value === undefined || typeof reason.value === 'string') {
      return {
        approved: false,
        ...(reason.value === undefined ? {} : { reason: reason.value }),
      };
    }
  }
  return invalid();
}

/**
 * Per-ask frame propagated via AsyncLocalStorage.
 *
 * - `askId` / `depth` / `agent`: identify the ask this event belongs to so
 *   consumers can group, indent, and link nested asks without consulting
 *   parent context.
 * - `parentAskId`: set on every nested frame so the consumer can reconstruct
 *   the ask tree; absent on the root ask.
 * - `stepRef`: a single mutable counter shared across the entire execution
 *   (root ask + every nested ask + every branch primitive). Atomically
 *   incremented on each event emission so `event.step` is monotonic across
 *   the whole tree, not per-context.
 */
type AskFrame = {
  askId: string;
  parentAskId?: string;
  depth: number;
  agent?: string;
  stepRef: { value: number };
  /**
   * Cost incurred by THIS ask only — agent_call_end + tool_call_end events
   * emitted within this frame (NOT including nested asks, which have their
   * own frame and own counter). `emitEvent` increments this on every event
   * that carries `cost` as long as the event's frame matches `this`. Read
   * by `ask_end` to populate `cost` per spec decision 10.
   */
  askCost: { value: number };
  /**
   * True when a cost-bearing leaf in THIS frame has unknown cost, either
   * explicitly or because it returned usage/tokens without a usable price.
   * Set in `emitEvent` alongside the cost rollup. Read by `ask_end` to surface
   * `unpriced`, so an ask's `cost` (which silently omits the unknown component)
   * is shown as a lower bound rather than a misleading exact figure.
   */
  askUnpriced: boolean;
};
const askStorage = new AsyncLocalStorage<AskFrame>();

/**
 * Memoized inline JSON-Schema conversions, keyed by Zod schema identity.
 *
 * The conversion (`z.toJSONSchema`) walks the entire schema tree; the tool-def
 * hot path (`buildToolDefs`) re-derives the same schema on every turn from a
 * stable `tool.inputSchema`, and const / agent-config prompt schemas are also
 * stable. A `WeakMap` on schema identity turns those into cache hits while
 * inline per-call schemas (a fresh object each call) miss cleanly and are GC'd
 * with no leak. Best-effort: correctness never depends on a hit.
 *
 * The cached object is shared by reference — callers MUST treat it as read-only.
 * Audited consumers (`buildToolDefs` wrapping, Gemini `sanitizeSchemaForGemini`
 * which clones, Studio introspection which serializes, prompt stringify) never
 * mutate it.
 */
const inlineSchemaCache = new WeakMap<z.ZodType, Record<string, unknown>>();

/** Convert a Zod schema to JSON Schema. Exported for Studio tool introspection.
 *  Wraps Zod v4's built-in `z.toJSONSchema()`, stripping the `$schema` key
 *  since tool parameter schemas are embedded objects, not standalone documents.
 *
 *  **Inline** rendering: shared subschemas are duplicated in place rather than
 *  hoisted into `$defs`/`$ref`. This is the safe rendering for provider tool
 *  definitions — notably Gemini's `sanitizeSchemaForGemini` strips `$ref`/`$defs`,
 *  which would silently reduce a hoisted schema to a typeless `{}`. (Note: a
 *  genuinely RECURSIVE schema still emits `$ref`/`$defs` even inline — recursion
 *  can't be inlined — so such tool schemas remain lossy on Gemini regardless;
 *  that's a pre-existing provider limitation, independent of this rendering.)
 *  The extra `reused:'ref'` compaction lives in the private
 *  `renderSchemaForPrompt` and is scoped to prompt text, where `$ref` is opaque
 *  bytes on the wire. */
export function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const cached = inlineSchemaCache.get(schema);
  if (cached !== undefined) return cached;
  const result = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
  delete result.$schema;
  // Shallow-freeze the cached object so an accidental top-level mutation by a
  // consumer (this is a public barrel export) fails loudly in strict mode
  // rather than silently poisoning the shared cache. Audited callers are all
  // read-only; nested objects stay mutable (shallow), which is enough to catch
  // the realistic footguns (adding/deleting a top-level key).
  Object.freeze(result);
  inlineSchemaCache.set(schema, result);
  return result;
}

/**
 * Memoized compact prompt renderings, keyed by Zod schema identity. Same
 * best-effort caching rationale as `inlineSchemaCache`, for the prompt path.
 */
const promptSchemaCache = new WeakMap<z.ZodType, string>();

/**
 * Memoized estimated token count of a schema's INLINE JSON-Schema serialization,
 * keyed by schema identity. Used by the tool-def oversized diagnostic, which
 * runs once per ask on stable `tool.inputSchema` values — without this the
 * `JSON.stringify` would re-run every ask even though the result is a static
 * property of the schema (AC-J7 "no measurable cost").
 */
const inlineSchemaTokenCache = new WeakMap<z.ZodType, number>();
function estimateInlineSchemaTokens(schema: z.ZodType): number {
  const cached = inlineSchemaTokenCache.get(schema);
  if (cached !== undefined) return cached;
  const tokens = estimateTokens(JSON.stringify(zodToJsonSchema(schema)));
  inlineSchemaTokenCache.set(schema, tokens);
  return tokens;
}

/**
 * Memoized provider schema for the NATIVE structured-output path
 * (`nativeStructuredOutput`), keyed by schema identity.
 *
 * Rendered with `io: 'input'` — the same side the prompt uses — because native
 * structured output constrains the model's OUTPUT, which then becomes the
 * `.parse` INPUT. Deriving from the output side (as the tool-def converter does)
 * would (a) collapse a `.transform()`/`.pipe()` schema to an empty `{}` on the
 * wire and (b) contradict the prompt for `.default()`ed / `.optional()` fields
 * (output marks them required, input doesn't). Inline (no `$ref`) to stay safe
 * on Gemini's sanitizer, matching the tool-def rendering.
 */
const nativeSchemaCache = new WeakMap<z.ZodType, Record<string, unknown>>();
function deriveNativeSchema(schema: z.ZodType): Record<string, unknown> {
  const cached = nativeSchemaCache.get(schema);
  if (cached !== undefined) return cached;
  const json = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }) as Record<
    string,
    unknown
  >;
  delete json.$schema;
  nativeSchemaCache.set(schema, json);
  return json;
}

/**
 * Render a Zod schema as compact JSON-Schema TEXT for the prompt guidance path
 * ONLY (`Respond with valid JSON matching this schema: …`). Private by design.
 *
 * Two divergences from the exported `zodToJsonSchema`:
 *  - `reused: 'ref'` hoists subschemas shared across (e.g.) discriminated-union
 *    arms into `$defs`/`$ref` once instead of duplicating them inline — the big
 *    token win for large unions.
 *  - `JSON.stringify` WITHOUT `null, 2` — drops pretty-print indentation.
 *
 * Both are safe here because this string is pure prompt text: `$ref` is opaque
 * bytes to every provider on the prompt path (no provider parses prompt JSON
 * structurally), so the Gemini `$ref`-stripping cliff — which only bites the
 * structural tool-def / responseSchema paths — does not apply. Keeping this
 * rendering physically separate from the exported converter makes the Gemini
 * footgun unrepresentable rather than an easy-to-miss flag on a shared symbol.
 */
function renderSchemaForPrompt(schema: z.ZodType): string {
  const cached = promptSchemaCache.get(schema);
  if (cached !== undefined) return cached;
  // `io: 'input'` renders the shape the model must PRODUCE — the schema's INPUT.
  // This matters for `.transform()`/`.pipe()` schemas: the default ('output')
  // mode renders the post-transform type, which for a transform is opaque and
  // collapses to `{}` — a schema-in-prompt with zero guidance. Input mode shows
  // the pre-transform fields the model actually supplies. For plain schemas it's
  // identical except non-strict objects correctly omit `additionalProperties:
  // false` (they DO accept extra keys), while `.strict()` keeps it.
  const json = z.toJSONSchema(schema, {
    unrepresentable: 'any',
    io: 'input',
    reused: 'ref',
  }) as Record<string, unknown>;
  delete json.$schema;
  const rendered = JSON.stringify(json);
  promptSchemaCache.set(schema, rendered);
  return rendered;
}

/** Simple token estimator: ~4 chars per token. Good enough for context management. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Extract JSON from LLM response content.
 * Handles: raw JSON, markdown fenced blocks (```json ... ```),
 * and content with leading/trailing text around a JSON object/array.
 */
export function extractJson(content: string): string {
  const trimmed = content.trim();

  // Content starts with { or [ — extract balanced JSON (handles trailing text)
  if (trimmed.startsWith('{')) {
    return extractBalanced(trimmed, 0, '{', '}') ?? trimmed;
  }
  if (trimmed.startsWith('[')) {
    return extractBalanced(trimmed, 0, '[', ']') ?? trimmed;
  }

  // Extract from markdown fenced code block
  const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }

  // Find the first balanced { ... } or [ ... ]
  const open = trimmed.indexOf('{');
  if (open >= 0) {
    const extracted = extractBalanced(trimmed, open, '{', '}');
    if (extracted) return extracted;
  }

  const openBracket = trimmed.indexOf('[');
  if (openBracket >= 0) {
    const extracted = extractBalanced(trimmed, openBracket, '[', ']');
    if (extracted) return extracted;
  }

  // Nothing found — return as-is and let JSON.parse produce the error
  return trimmed;
}

/** Extract a balanced substring from `start` matching open/close chars, respecting JSON strings. */
function extractBalanced(
  str: string,
  start: number,
  openChar: string,
  closeChar: string,
): string | null {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}

/** Estimate tokens for a message array. */
/**
 * Append the assistant's failed attempt and the corrective feedback message to
 * the conversation so the next LLM turn sees both. Shared across guardrail,
 * schema_check, and validate retry paths — keeps the exact message shape in
 * one place so fixes (e.g. preserving providerMetadata for Gemini) apply to
 * all three gates at once.
 *
 * The feedback is a `user` turn, never `system`: every adapter hoists system
 * messages into a top-level instruction field, so a system-role correction
 * would leave the request ending on the model's own rejected attempt — a
 * prefill on Anthropic, and a hard throw on Gemini models that reject a
 * terminal model turn. A user turn lands after the attempt where the model
 * weighs it, and keeps the request ending on a user message.
 */
function appendRetryMessages(
  messages: ChatMessage[],
  content: string,
  feedbackMessage: string,
  providerMetadata?: Record<string, unknown>,
): void {
  messages.push({
    role: 'assistant',
    content,
    ...(providerMetadata ? { providerMetadata } : {}),
  });
  messages.push({ role: 'user', content: feedbackMessage });
}

/** `{ retry: false }` — the only object form a `retryFeedback` hook may return. */
function isRetryAbort(value: unknown): value is { retry: false } {
  return (
    typeof value === 'object' && value !== null && (value as { retry?: unknown }).retry === false
  );
}

/** Name an off-contract value for an error message without stringifying user objects
 *  (whose `toString` may throw or dump secrets). Keys only, never values. */
function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `an array of length ${value.length}`;
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    return keys.length > 0 ? `an object with keys [${keys.join(', ')}]` : 'an empty object';
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return `the ${typeof value} ${JSON.stringify(value)}`;
  }
  return `a value of type ${typeof value}`;
}

/** Output limit when neither the caller nor the provider names one. */
const DEFAULT_MAX_TOKENS = 4096;

/** Consecutive cache writes with no reads before the promptCache warning fires. Two
 *  in a row on one context is already a strong signal the prefix is not stable. */
const PROMPT_CACHE_COLD_WRITE_WARN_AFTER = 2;

/**
 * Index of the nearest `user` turn at or after `from`, or `undefined` when the
 * remaining history has none.
 *
 * A request should open on a user turn -- that is the shape every provider
 * documents, and it keeps a retained tail portable rather than dependent on
 * one provider's leniency (Anthropic, OpenAI and Gemini all accepted an
 * assistant-first request when probed on 2026-09-03; see docs/verification).
 * `sessionHistory` does NOT alternate: `ctx.ask` only ever appends
 * assistant messages (see `pushAssistantToSessionHistory`), so a workflow that
 * asks several times in one session turn accumulates consecutive assistant
 * messages and may hold no user turn at all. Any retained tail therefore has to
 * be anchored on a real user turn rather than assumed to alternate.
 */
function nextUserTurn(history: ChatMessage[], from: number): number | undefined {
  for (let i = Math.max(0, from); i < history.length; i++) {
    if (history[i].role === 'user') return i;
  }
  return undefined;
}

function estimateMessagesTokens(messages: ChatMessage[]): { tokens: number; unmeasured: boolean } {
  let total = 0;
  let unmeasured = false;
  for (const msg of messages) {
    // Media has no portable token estimate. Count only its text projection;
    // placeholders are for summary prompts, never a synthetic media estimate.
    total += estimateTokens(inputText(msg.content));
    if (typeof msg.content !== 'string') {
      // Any non-text part is unmeasured media — audio has no portable token
      // estimate either, so it must trigger the same warning images do.
      unmeasured ||= msg.content.some((part) => part.type !== 'text');
    }
    if (msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        total += estimateTokens(tc.function.name + tc.function.arguments);
      }
    }
    total += 4; // per-message overhead (role, separators)
  }
  return { tokens: total, unmeasured };
}

/** Providers receive a disposable view: a mutating custom adapter cannot alter
 * the ask-owned evidence retained for retries, tools, or handoffs. */
function cloneMessagesForProvider(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => ({
    ...message,
    content: cloneModelInput(message.content),
    ...(message.tool_calls
      ? {
          tool_calls: message.tool_calls.map((call) => ({
            ...call,
            function: { ...call.function },
          })),
        }
      : {}),
  }));
}

function assertRichMessagesAreUserOnly(messages: ChatMessage[]): void {
  for (const message of messages) {
    if (typeof message.content !== 'string' && message.role !== 'user') {
      throw new InvalidModelInputError(
        'Non-text model input parts are only supported on user messages',
      );
    }
  }
}

/** Validate the application-owned history into an ask-local snapshot. */
function normalizeSessionHistory(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (typeof message.content === 'string') return { ...message };
    if (message.role !== 'user') {
      throw new InvalidModelInputError(
        'Non-text model input parts are only supported on user messages',
      );
    }
    return { ...message, content: normalizeModelInput(message.content) };
  });
}

function hasRichMessage(messages: readonly ChatMessage[]): boolean {
  return messages.some((message) => typeof message.content !== 'string');
}

function appendHandoffInstruction(
  input: ModelInput,
  originalText: string,
  instruction: string,
): ModelInput {
  if (typeof input === 'string' || instruction.length === 0 || instruction === originalText)
    return input;
  return [...input, { type: 'text', text: instruction }];
}

const RICH_MODEL_INPUT_ERROR_MESSAGE = 'Provider request failed while processing rich model input';
const RICH_MODEL_INPUT_ERROR_NAME = 'RichModelInputError';
const MAX_RICH_FAILURE_ASSOCIATIONS = 32;
const MAX_RICH_FAILURE_CAUSE_DEPTH = 4;

type ObserverErrorProjection = { readonly message: string; readonly name: string };
type RichFailureState = {
  associations: unknown[];
  overflowed: boolean;
  indeterminate: boolean;
};

function legacyErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerErrorEventMetadata(error: unknown, richRequest: boolean): Record<string, unknown> {
  if (!(error instanceof ProviderError)) {
    return error instanceof AxlError && richRequest ? { code: error.code } : {};
  }
  return {
    status: error.status,
    retryable: error.retryable,
    ...(richRequest
      ? {
          code: error.code,
          provider: error.provider,
          ...(error.requestId ? { requestId: error.requestId } : {}),
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
        }
      : {}),
  };
}

/**
 * Active `ctx.budget()` accounting state. One mutable object per budget block,
 * shared by reference across the block's async branches (spawn/race/map).
 */
type BudgetContextState = {
  totalCost: number;
  limit: number;
  exceeded: boolean;
  policy: string;
  abortController?: AbortController;
  /**
   * Set true when a cost-bearing leaf inside this budget did measurable work
   * (positive tokens) but produced no usable cost (unpriced model / pricing-table
   * miss). `totalCost` then UNDERSTATES real spend — it's a lower bound. The budget
   * rail REPORTS this (via {@link BudgetResult.unpriced} / `getBudgetStatus`) but
   * does NOT enforce on it: `_accumulateBudgetCost` never receives the unknown
   * component, so a cost limit / hard_stop cannot trip on unpriced spend.
   */
  unpriced: boolean;
  /** Monotonic count of unpriced leaves observed in this budget scope. */
  unpricedCount: number;
  /** Dedup guard so the unpriced warning fires at most once per budget block. */
  unpricedWarned: boolean;
};

/** Structured host signal emitted when approval compensation cannot remove a
 * persisted pending request. This is deliberately a runtime event rather than
 * an `AxlEvent`: it describes control-plane store health, not workflow work. */
export type DecisionCleanupFailedEvent = {
  executionId: string;
  workflow?: string;
  operation: 'resolveDecision_compensation';
  error: unknown;
};

/**
 * Project a normalized transcription accounting block onto the accounting
 * usage buckets. Audio duration is the billable unit here; tokens ride along
 * when the adapter reports them.
 */
function transcriptionUsage(accounting: {
  usage?: { audioSeconds?: number; inputTokens?: number; outputTokens?: number };
}): Partial<AccountingUsage> | undefined {
  const usage = accounting.usage;
  if (!usage) return undefined;
  return {
    ...(usage.audioSeconds !== undefined ? { audioSeconds: usage.audioSeconds } : {}),
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
  };
}

export type WorkflowContextInit = {
  input: unknown;
  executionId: string;
  metadata?: Record<string, unknown>;
  config: AxlConfig;
  providerRegistry: ProviderRegistry;
  /**
   * Internal: resolve a `provider:model` URI to the runtime's SCOPED provider
   * facade, so every model call the context makes joins the active accounting
   * scope and honors its budget. Supplied by `AxlRuntime`; when omitted the
   * context wraps the registry's raw adapter itself, so a directly constructed
   * context is instrumented too. The registry stays available for everything
   * else that needs it.
   */
  resolveProvider?: (uri: string) => { provider: Provider; model: string };
  transcriptionProviderRegistry?: TranscriptionProviderRegistry;
  sessionHistory?: ChatMessage[];
  onTrace?: (event: AxlEvent) => void;
  pendingDecisions?: Map<string, PendingDecisionResolver>;
  /** Internal: root-shared guard because pending decisions are currently
   *  keyed by executionId rather than requestId. */
  awaitHumanClaims?: Map<string, AbortController>;
  budgetContext?: BudgetContextState;
  stateStore?: StateStore;
  signal?: AbortSignal;
  workflowName?: string;
  mcpManager?: McpManager;
  /** SpanManager for OpenTelemetry instrumentation. */
  spanManager?: SpanManager;
  /** MemoryManager for ctx.remember() / ctx.recall() operations. */
  memoryManager?: MemoryManager;
  /** Override tool handlers by name. Bypasses normal tool lookup in executeAgentCall. */
  toolOverrides?: Map<string, (args: unknown) => Promise<unknown>>;
  /** Handler for awaitHuman — when set, returns immediately instead of waiting for pendingDecisions. */
  awaitHumanHandler?: (options: AwaitHumanOptions) => HumanDecision | Promise<HumanDecision>;
  /** Callback fired after each ctx.ask() completes (once per ask invocation). */
  onAgentCallComplete?: (call: AgentCallInfo) => void;
  /** Internal: reports approval compensation failures to the owning runtime. */
  _onDecisionCleanupFailed?: (event: DecisionCleanupFailedEvent) => void;
  /** Options for the lazy `ctx.events` `AxlEventBus`. Forwarded by
   *  `runtime.createContext({ events })` / `runtime.execute(name, input,
   *  { events })` / `runtime.stream(name, input, { events })`. If unset,
   *  the bus uses its built-in defaults (`maxQueued: 10_000`,
   *  `onOverflow: 'drop-oldest-non-terminal'`). Child contexts share the
   *  parent's bus instance, so this option has no effect on
   *  `createChildContext()` callers. */
  eventStreamOptions?: EventStreamOptions;
  /** Internal: shared mutable holder for the lazy `AxlEventBus`. Set by
   *  `createChildContext` so parent + children read and write the same
   *  slot — late allocation in the parent (after children exist) is
   *  visible to those children, and child allocation is visible to the
   *  parent. Direct callers should not pass this. */
  _busRef?: { current: AxlEventBus | undefined };
  /** Internal: force provider streaming for runtime.stream(). Inherited by
   * child contexts. */
  _forceStreaming?: boolean;
  /** Internal: shared auto-checkpoint counters. Set by `createChildContext`
   *  so parent + child share the same number space, preventing checkpoint
   *  store key collisions across nested `WorkflowContext` instances.
   *
   *  - `byAgent` — per-agent counter for `ctx.ask` auto-checkpoints; each
   *    agent's first ask gets `0`, second gets `1`, etc. Composed name:
   *    `__auto/<agent>/ask/<n>`. Reads naturally as "orchestrator's first
   *    ask, second ask…" instead of a global ordinal.
   *  - `root` — counter for `ctx.spawn` / `race` / `parallel` / `map`
   *    wrappers, which don't have an agent context (they wrap arbitrary
   *    fn callbacks). Composed name: `__auto/<primitive>/<n>`.
   *
   *  Root contexts default to a fresh `{ byAgent: new Map(), root: 0 }`. */
  autoCheckpointCounters?: AutoCheckpointState;
  /** Internal: root-shared state for branch continuations that must settle
   *  before the runtime emits the workflow terminal and snapshots cost. */
  branchDrainState?: BranchDrainState;
  /** Internal: root-shared lifecycle state. Prevents child contexts from
   *  emitting trace events after the workflow terminal. */
  workflowLifecycleState?: WorkflowLifecycleState;
  /** Internal: bounded rich-failure state shared by child contexts in one
   * execution. Never pass across independently created contexts. */
  richFailureState?: RichFailureState;
  /** Runtime terminal barrier for abort-ignoring race/quorum branches. */
  branchDrainTimeoutMs?: number;
};

/** @internal Coordination gate shared between WorkflowContext and AxlRuntime. */
export type PendingDecisionResolver = {
  resolve: (decision: HumanDecision) => void;
  ready: Promise<void>;
  state: 'preparing' | 'pending' | 'resolving' | 'resolved' | 'failed';
  /** Set synchronously by the abort listener so no new public resolution can
   *  claim the request while cleanup remains discoverable to deleteExecution. */
  cancelled: boolean;
  /** Present while runtime.resolveDecision owns the durable store mutation.
   *  Cancellation waits for this result before deciding whether compensation
   *  is still needed, so custom stores never receive contradictory writes in
   *  parallel for the same request. */
  resolution?: Promise<boolean>;
  /** Resolves after cancellation compensation and resolver cleanup finish.
   *  deleteExecution joins this barrier before its total store sweep. */
  cleanupFinished: Promise<void>;
};

/** Automatic checkpoint bookkeeping, shared by an execution's child contexts. */
type AutoCheckpointState = {
  byAgent: Map<string, number>;
  root: number;
  /** An automatic checkpoint failed to save, so none are saved from here on. */
  saveFailed?: boolean;
};

/**
 * The central coordination object for all Axl primitives.
 * Carries execution state, tracing, budget tracking, and session history.
 */
export class WorkflowContext<TInput = unknown> {
  readonly input: TInput;
  readonly executionId: string;
  readonly metadata: Record<string, unknown>;

  /**
   * Total cost accumulated by agent calls in this context.
   * Inside a `ctx.budget()` block, returns only that block's cost.
   * After the block completes, the nested cost is rolled up into the parent total.
   */
  get totalCost(): number {
    return this.budgetContext?.totalCost ?? 0;
  }

  private config: AxlConfig;
  private providerRegistry: ProviderRegistry;
  private readonly resolveProviderUri: (uri: string) => { provider: Provider; model: string };
  /** Fallback facade cache, used only when no runtime resolver was supplied. */
  private readonly ownScopedProviders = new WeakMap<Provider, Provider>();
  private transcriptionProviderRegistry?: TranscriptionProviderRegistry;
  private sessionHistory: ChatMessage[];
  private onTrace?: (event: AxlEvent) => void;
  private pendingDecisions?: Map<string, PendingDecisionResolver>;
  private readonly awaitHumanClaims: Map<string, AbortController>;
  private budgetContext?: BudgetContextState;
  private stateStore?: StateStore;
  /** Root step counter for this execution. Inherited by every ctx.ask()
   *  frame so all events from this WorkflowContext (root + nested) share
   *  a single monotonic counter, even when concurrent branch primitives
   *  fire asks before any single parent ask exists. Per-instance so
   *  separate executions don't cross-talk. */
  private stepRefRoot: { value: number } = { value: 0 };
  /**
   * Auto-checkpoint counters for internal `_checkpoint` callers. Held by
   * reference so child contexts created via `createChildContext` share
   * the same number space — otherwise a tool handler's nested `ctx.ask()`
   * (which auto-checkpoints) would collide with the parent's
   * auto-checkpoints in the state store. See `WorkflowContextInit
   * .autoCheckpointCounters` for the per-agent vs root split.
   * User-facing `ctx.checkpoint(name, fn)` requires an explicit name and
   * does NOT touch these counters — it goes straight to the store under
   * the caller-supplied key.
   */
  private autoCheckpointCounters: AutoCheckpointState;
  private readonly branchDrainState: BranchDrainState;
  /** Bounded exact-identity failure association for this execution tree.
   * Unlike a process-global marker, this cannot affect another context that
   * happens to reuse the same Error object. */
  private readonly richFailureState: RichFailureState;
  /** Root-shared idempotency guards for workflow lifecycle emission.
   *  Both `runtime.execute()` and `runtime.stream()` have paths where a
   *  post-emit side-effect (checkpoint deletion, state-store persistence)
   *  can throw AFTER `_emitWorkflowEnd({status: 'completed'})` has already
   *  fired — the outer catch would then fire `_emitWorkflowEnd({status:
   *  'failed'})` for a second time. These flags make both emitters
   *  single-fire so consumers never see paired-then-conflicting terminal
   *  events for one execution. Sharing the state with child contexts also
   *  suppresses late branch events after bounded finalization. */
  private readonly workflowLifecycleState: WorkflowLifecycleState;
  private signal?: AbortSignal;
  /** Durable summary of messages removed by Session.history.maxMessages. */
  private sessionSummary?: string;
  /** Per-agent `maxContext` summaries, keyed by agent name. `null` records a
   *  store lookup that found nothing. Mirrored to session metadata
   *  (`askSummary:<agent>`) when this execution belongs to a session, so a
   *  later execution can reuse the same exact-prefix boundary. Never the
   *  durable `sessionSummary`. */
  private readonly askSummaries = new Map<string, AskSummaryRecord | null>();
  /** Consecutive provider calls with promptCache on that wrote to the cache
   *  without reading from it (prefix changes per call), and consecutive calls
   *  with no cache activity at all (prefix below the model's minimum, which
   *  Anthropic silently ignores). Either reports once per context. */
  private promptCacheColdWrites = 0;
  private promptCacheInactive = 0;
  private promptCacheWarned = false;
  private workflowName?: string;
  private mcpManager?: McpManager;
  private spanManager?: SpanManager;
  private memoryManager?: MemoryManager;
  private toolOverrides?: Map<string, (args: unknown) => Promise<unknown>>;
  private awaitHumanHandler?: (
    options: AwaitHumanOptions,
  ) => HumanDecision | Promise<HumanDecision>;
  private onAgentCallComplete?: (call: AgentCallInfo) => void;
  private _onDecisionCleanupFailed?: (event: DecisionCleanupFailedEvent) => void;

  /** Shared mutable slot for the lazy `AxlEventBus`. The slot is shared
   *  by reference across parent/child contexts so a late allocation
   *  (consumer subscribes after a child context exists) is visible
   *  everywhere. Until first access `_busRef.current` is undefined and
   *  `emitEvent` skips the bus fan-out entirely (zero overhead for
   *  contexts that never observe). */
  private readonly _busRef: { current: AxlEventBus | undefined };
  private readonly _eventStreamOptions?: EventStreamOptions;
  private readonly _forceStreaming: boolean;
  /** Removes the constructor-registered `'abort'` listener from
   *  `this.signal` so a long-lived signal (e.g., a request-scoped or
   *  process-wide signal reused across many `runtime.createContext()` /
   *  `runtime.execute()` calls) doesn't accumulate listeners forever.
   *  Called from `disposeEvents()` and from the workflow_end/error
   *  emission in `emitEvent`. Undefined when no abort listener was
   *  registered (no signal, signal already aborted, or non-root
   *  context). */
  private abortListenerCleanup?: () => void;

  /**
   * Iterable + EventEmitter view over every `AxlEvent` emitted by this
   * context (and its child contexts — agent-as-tool nested asks bubble up).
   *
   * Use cases:
   *  - **Inside a workflow handler**: subscribe before the first `ctx.ask()`
   *    to observe `partial_object`, `agent_call_*`, `tool_call_*`, etc.
   *    *between* asks. `ctx.events.partialObjects` is the coalescing view
   *    designed for streaming-structured-output UIs.
   *  - **Ad-hoc contexts** from `runtime.createContext()`: the same
   *    iterable provides typed per-context observation.
   *  - **Cross-execution**: prefer `runtime.on('trace', …)` instead — that
   *    fans out across all executions, while `ctx.events` is per-context.
   *
   * Lazy: the bus is allocated on first access. The bus's iterator
   * queue retains events emitted before any consumer iterates, so a
   * late `for await (const e of ctx.events)` still drains queued
   * events. The `partialObjects` view additionally seeds from a
   * per-bus `latestPartialByAsk` map, so a late subscriber may see
   * the latest coalesced state per ask even when earlier events were
   * already drained by another iterator. **Neither rescues a late
   * subscriber from the streaming-gate behavior** (see below).
   *
   * **Subscribe before the first `ctx.ask()`.** The streaming code
   * path inside `ctx.ask()` activates only when an observer is
   * present at the time the ask starts (`_streamingEnabled` — an explicit
   * runtime streaming mode or allocated `ctx.events`). If you allocate
   * `ctx.events` AFTER a `ctx.ask()` has
   * begun, that in-flight ask will not stream `token` /
   * `partial_object` events at all (the agent loop went through
   * `provider.chat` instead of `provider.stream`). Subsequent asks
   * will stream normally — the gate is re-checked per ask. The
   * unambiguous pattern is `const events = ctx.events;` on the first
   * line of the handler.
   *
   * Auto-termination: `emitEvent` calls `_eventBus._finish()` after
   * emitting `workflow_end` or `error`, so iterators terminate
   * cleanly with `done: true`. For ad-hoc contexts that never run a
   * workflow (no terminal event), pass `signal: AbortSignal.timeout(...)`
   * to `runtime.createContext` (the bus auto-disposes on abort) or
   * call `ctx.disposeEvents()` when done observing.
   */
  get events(): AxlEventBus {
    if (!this._busRef.current) {
      this._busRef.current = new AxlEventBus(this._eventStreamOptions);
      // If the context's signal was already aborted at construction time,
      // the constructor's abort listener was skipped (it only attaches
      // when the signal is still alive). A consumer accessing `ctx.events`
      // after abort would otherwise get a never-finishing bus. Finish
      // immediately so iterators resolve cleanly with `done: true`.
      const signal = this.currentSignal;
      if (signal?.aborted) {
        this._busRef.current._finish();
      }
    }
    return this._busRef.current;
  }

  /** Manually finish the `ctx.events` bus, terminating any active
   *  iterators with `done: true`. Idempotent. Useful for ad-hoc contexts
   *  from `runtime.createContext()` that never emit a `workflow_end` /
   *  `error` terminal — observers iterating `for await (const e of
   *  ctx.events)` would otherwise hang. Workflow-driven contexts
   *  (`runtime.execute` / `runtime.stream`) terminate automatically and
   *  don't need this.
   *
   *  Also removes the constructor-registered abort listener so a
   *  long-lived `signal` reused across many ad-hoc contexts doesn't
   *  accumulate listeners. */
  disposeEvents(): void {
    this._busRef.current?._finish();
    this.abortListenerCleanup?.();
  }

  /** True when asks should use provider streaming: `runtime.stream()` set an
   *  explicit internal mode or `ctx.events` has been allocated. `ctx.ask`
   *  reads this to decide whether to enter the
   *  streaming code path; the gate is re-checked per ask, so a
   *  consumer subscribing AFTER the first ask started still gets
   *  streaming on the next one. The check `_busRef.current !== undefined`
   *  is a one-way flag — `_finish` does not unset the reference, so
   *  once an observer was present, every subsequent ask streams. */
  private get _streamingEnabled(): boolean {
    return this._forceStreaming || this._busRef.current !== undefined;
  }

  constructor(init: WorkflowContextInit) {
    this.input = init.input as TInput;
    this.executionId = init.executionId;
    this.metadata = init.metadata ?? {};
    this.config = init.config;
    this.providerRegistry = init.providerRegistry;
    this.resolveProviderUri =
      init.resolveProvider ??
      ((uri: string) => {
        const { provider, model } = this.providerRegistry.resolve(uri, this.config);
        let facade = this.ownScopedProviders.get(provider);
        if (!facade) {
          facade = createScopedProvider(provider, {
            getSpanManager: () => this.spanManager,
            captureContent: this.config.telemetry?.captureContent === true,
            maxContentBytes: resolveContentAttributeMaxBytes(
              this.config.telemetry?.maxContentAttributeBytes,
            ),
            redact: this.config.trace?.redact === true,
          });
          this.ownScopedProviders.set(provider, facade);
        }
        return { provider: facade, model };
      });
    this.transcriptionProviderRegistry = init.transcriptionProviderRegistry;
    this.sessionHistory = init.sessionHistory ?? [];
    this.onTrace = init.onTrace;
    this.pendingDecisions = init.pendingDecisions;
    this.awaitHumanClaims = init.awaitHumanClaims ?? new Map<string, AbortController>();
    this.budgetContext = init.budgetContext;
    this.stateStore = init.stateStore;
    this.signal = init.signal;
    this.workflowName = init.workflowName;
    this.mcpManager = init.mcpManager;
    this.spanManager = init.spanManager;
    this.memoryManager = init.memoryManager;
    this.toolOverrides = init.toolOverrides;
    this.awaitHumanHandler = init.awaitHumanHandler;
    this.onAgentCallComplete = init.onAgentCallComplete;
    this._onDecisionCleanupFailed = init._onDecisionCleanupFailed;
    // The bus slot is shared mutable state across parent + children so a
    // late allocation in either is visible to all of them. Root contexts
    // get a fresh `{ current: undefined }`; child contexts inherit the
    // parent's ref. `emitEvent` reads `_busRef.current` on every call so
    // it picks up an allocation that happened after this context was
    // constructed.
    this._busRef = init._busRef ?? { current: undefined };
    this._eventStreamOptions = init.eventStreamOptions;
    this._forceStreaming = init._forceStreaming ?? false;
    // Auto-dispose the events bus when this context's signal aborts.
    // The leak this prevents: a `runtime.createContext({ signal })` flow
    // that iterates `ctx.events` and never emits a `workflow_end` /
    // `error` terminal (because there's no workflow). Without this, an
    // aborted signal would orphan the iterator and leak the listener
    // pool. For workflow-driven flows the natural terminal already
    // dominates; this hook is harmless when both fire (`_finish` is
    // idempotent). Only the root context registers the listener — child
    // contexts share the same `_busRef` and would otherwise double-fire.
    // `init._busRef === undefined` is the root-context marker.
    //
    // The listener is auto-removed by `{ once: true }` if the signal
    // ever aborts, but the success path leaves it attached. To prevent
    // listener accumulation when a long-lived signal is reused across
    // many contexts, capture the removal fn and call it from
    // `disposeEvents()` and from the workflow_end/error path in
    // `emitEvent`.
    if (init._busRef === undefined && this.signal && !this.signal.aborted) {
      const signal = this.signal;
      const onAbort = () => {
        this._busRef.current?._finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.abortListenerCleanup = () => {
        signal.removeEventListener('abort', onAbort);
        this.abortListenerCleanup = undefined;
      };
    }
    // Inherit auto-checkpoint counters from parent if provided; otherwise
    // start a fresh ref. Shared by reference so child contexts increment
    // the same counters and never collide with the parent in the store.
    this.autoCheckpointCounters = init.autoCheckpointCounters ?? {
      byAgent: new Map(),
      root: 0,
    };
    this.richFailureState = init.richFailureState ?? {
      associations: [],
      overflowed: false,
      indeterminate: false,
    };
    const branchDrainTimeoutMs = resolveBranchDrainTimeoutMs(init.branchDrainTimeoutMs);
    this.branchDrainState = init.branchDrainState ?? {
      pending: new Set(),
      timeoutMs: branchDrainTimeoutMs,
    };
    this.workflowLifecycleState = init.workflowLifecycleState ?? {
      startEmitted: false,
      endEmitted: false,
    };
    // Legacy summaryCache metadata may contain unique context from an older
    // ask-level write, so retain it as opaque durable session context.
    if (init.metadata?.summaryCache) {
      this.sessionSummary = init.metadata.summaryCache as string;
    }
  }

  /**
   * Create a child context for nested agent invocations (e.g., agent-as-tool).
   * Shares: budget tracking, abort signals, trace emission, provider registry,
   *         state store, span manager, memory manager, MCP manager, config,
   *         awaitHuman handler, pending decisions, tool overrides, and event bus.
   * Isolates: session history.
   *
   * The shared step counter lives in `askStorage` (ALS), so there is no
   * per-context counter to pass through anymore. Nested events are
   * correlated to their parent via `parentAskId` (set on every nested ask
   * by ALS frame allocation) — the deprecated `parentToolCallId` field
   * was removed in 0.16.0.
   */
  createChildContext(): WorkflowContext {
    return new WorkflowContext({
      input: this.input,
      executionId: this.executionId,
      config: this.config,
      providerRegistry: this.providerRegistry,
      resolveProvider: this.resolveProviderUri,
      transcriptionProviderRegistry: this.transcriptionProviderRegistry,
      metadata: { ...this.metadata },
      // Shared infrastructure
      budgetContext: this.budgetContext,
      stateStore: this.stateStore,
      mcpManager: this.mcpManager,
      spanManager: this.spanManager,
      memoryManager: this.memoryManager,
      onTrace: this.onTrace,
      onAgentCallComplete: this.onAgentCallComplete,
      _onDecisionCleanupFailed: this._onDecisionCleanupFailed,
      awaitHumanHandler: this.awaitHumanHandler,
      pendingDecisions: this.pendingDecisions,
      awaitHumanClaims: this.awaitHumanClaims,
      toolOverrides: this.toolOverrides,
      signal: this.signal,
      workflowName: this.workflowName,
      // Share the parent's auto-checkpoint counters so internal checkpoints
      // emitted from `ctx.ask` / spawn / race / parallel / map in this
      // child context don't collide with the parent's in the state store.
      autoCheckpointCounters: this.autoCheckpointCounters,
      branchDrainState: this.branchDrainState,
      workflowLifecycleState: this.workflowLifecycleState,
      richFailureState: this.richFailureState,
      // Share the parent's bus slot (mutable ref). Late allocation in
      // either parent or child propagates because both read the same
      // slot. Nested-ask events (agent-as-tool pattern) bubble up to
      // the parent's iterator with `parentAskId`/`depth` correlation
      // intact.
      _busRef: this._busRef,
      _forceStreaming: this._forceStreaming,
      eventStreamOptions: this._eventStreamOptions,
      // Isolated: sessionHistory (empty)
    });
  }

  /** Associate an exact thrown value with rich input in this execution only. */
  private recordRichFailure(error: unknown): void {
    const state = this.richFailureState;
    if (state.associations.some((known) => Object.is(known, error))) return;
    if (state.associations.length >= MAX_RICH_FAILURE_ASSOCIATIONS) {
      state.associations.shift();
      state.overflowed = true;
      state.indeterminate = true;
    }
    state.associations.push(error);
  }

  /** @internal Safe observer projection for a failure associated with rich input. */
  _observerErrorProjection(error: unknown): ObserverErrorProjection | undefined {
    const state = this.richFailureState;
    const safe = (): ObserverErrorProjection => ({
      message: RICH_MODEL_INPUT_ERROR_MESSAGE,
      name: RICH_MODEL_INPUT_ERROR_NAME,
    });
    const indeterminate = (): ObserverErrorProjection | undefined => {
      if (state.associations.length === 0) return undefined;
      state.indeterminate = true;
      return safe();
    };
    let current = error;
    const seen = new WeakSet<object>();
    for (let depth = 0; depth < MAX_RICH_FAILURE_CAUSE_DEPTH; depth++) {
      if (state.associations.some((known) => Object.is(known, current))) {
        return safe();
      }
      if ((typeof current !== 'object' || current === null) && typeof current !== 'function') {
        return state.overflowed || state.indeterminate ? safe() : undefined;
      }
      if (seen.has(current)) return indeterminate();
      seen.add(current);
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(current, 'cause');
      } catch {
        return indeterminate();
      }
      if (!descriptor) return state.overflowed || state.indeterminate ? safe() : undefined;
      if (!('value' in descriptor)) return indeterminate();
      current = descriptor.value;
    }
    return indeterminate();
  }

  /**
   * Resolve the current abort signal.
   * Branch-scoped signals (from race/spawn/map/budget) in AsyncLocalStorage
   * take priority over the instance-level signal.
   */
  private get currentSignal(): AbortSignal | undefined {
    return signalStorage.getStore() ?? this.signal;
  }

  private _registerBranchDrain(promise: Promise<unknown>): void {
    const state = this.branchDrainState;
    state.pending.add(promise);
    void promise.then(
      () => state.pending.delete(promise),
      (error) => {
        state.pending.delete(promise);
        if (!state.overflow && isEventStreamOverflowError(error)) {
          state.overflow = error;
        }
      },
    );
  }

  /** Wait for race/quorum losers (including nested branch work) to settle.
   *  Primitive calls still resolve as soon as their winner/quorum is known;
   *  this is only the runtime's terminal/persistence barrier. */
  async _drainBranchWork(): Promise<ObservationStatus> {
    const state = this.branchDrainState;
    state.deadline ??= Date.now() + state.timeoutMs;
    while (state.pending.size > 0) {
      const overflow = state.overflow;
      state.overflow = undefined;
      if (overflow) throw overflow;

      const remaining = state.deadline - Date.now();
      if (remaining <= 0) {
        return {
          complete: false,
          reason: 'branch_drain_timeout',
          pendingContinuations: state.pending.size,
          timeoutMs: state.timeoutMs,
        };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        Promise.allSettled([...state.pending]).then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settled) {
        return {
          complete: false,
          reason: 'branch_drain_timeout',
          pendingContinuations: state.pending.size,
          timeoutMs: state.timeoutMs,
        };
      }
    }
    const overflow = state.overflow;
    state.overflow = undefined;
    if (overflow) throw overflow;
    state.deadline = undefined;
    return { complete: true };
  }

  /** Resolve, execute, and observe one non-handoff tool request. Rejections
   * never start. Every accepted request emits one terminal event before a
   * continuation message or abort escapes this coordinator. */
  private async observeToolInvocation(
    agent: Agent,
    toolCall: ToolCallMessage,
    currentMessages: ChatMessage[],
    toolDefs: ToolDefinition[],
  ): Promise<void> {
    const signal = this.currentSignal;
    signal?.throwIfAborted();
    const requestedTool = toolCall.function.name;
    const configuredTool = agent._config.tools?.find(
      (candidate) => candidate.name === requestedTool,
    );
    const override = this.toolOverrides?.get(requestedTool);
    const mcpManager = this.mcpManager;
    const mcpMatch = !configuredTool
      ? mcpManager
          ?.getToolsForAgent(agent._config.mcp, agent._config.mcpTools)
          .find(({ tool }) => tool.name === requestedTool)
      : undefined;
    const providerVisibleSchema = toolDefs.find((tool) => tool.function.name === requestedTool)
      ?.function.parameters;
    const parsed = parseToolInvocation({
      toolCall,
      configuredTool,
      override,
      ...(mcpMatch && mcpManager
        ? {
            mcpCall: (args: unknown) => mcpManager.callTool(requestedTool, args, mcpMatch.server),
            mcpTraceName: `${mcpMatch.server}:${requestedTool}`,
          }
        : {}),
      availableTools: toolDefs.map((tool) => tool.function.name),
      ...(configuredTool ? { providerVisibleSchema } : {}),
    });
    signal?.throwIfAborted();

    if ('kind' in parsed) {
      this.emitEvent({
        type: 'tool_call_rejected',
        agent: agent._name,
        tool: parsed.toolName,
        callId: parsed.callId,
        data: parsed.data,
      });
      currentMessages.push({
        role: 'tool',
        content: parsed.modelMessage,
        tool_call_id: parsed.callId,
      });
      return;
    }

    // Events and approval handlers receive snapshots so synchronous observers
    // cannot mutate the execution-owned arguments retained by the coordinator.
    const startArgs = cloneToolArguments(parsed.args);

    this.emitEvent({
      type: 'tool_call_start',
      agent: agent._name,
      tool: parsed.toolName,
      callId: parsed.callId,
      data: {
        args: startArgs,
        ...(parsed.requestedTool !== parsed.toolName
          ? { requestedTool: parsed.requestedTool }
          : {}),
      },
    });
    const startedAt = Date.now();

    const requestApproval = async (): Promise<{ approved: boolean; reason?: string }> => {
      const approve = async (): Promise<{ approved: boolean; reason?: string }> => {
        const approvalArgs = cloneToolArguments(parsed.args);
        const decision = await this.awaitHuman({
          channel: 'tool_approval',
          prompt: `Tool "${parsed.toolName}" wants to execute with args: ${JSON.stringify(parsed.args)}`,
          metadata: { toolName: parsed.toolName, args: approvalArgs, agent: agent._name },
        });
        return decision.approved
          ? { approved: true }
          : { approved: false, reason: decision.reason ?? 'Denied by human' };
      };

      const approval = this.spanManager
        ? await this.spanManager.withSpanAsync(
            'axl.tool.approval',
            { 'axl.tool.name': parsed.toolName, 'axl.agent.name': agent._name },
            async (span) => {
              const value = await approve();
              span.setAttribute('axl.tool.approval.approved', value.approved);
              return value;
            },
          )
        : await approve();

      this.emitEvent({
        type: 'tool_approval',
        agent: agent._name,
        tool: parsed.toolName,
        callId: parsed.callId,
        data: {
          approved: approval.approved,
          args: cloneToolArguments(parsed.args),
          ...(approval.reason ? { reason: approval.reason } : {}),
        },
      });
      return approval;
    };

    let terminalEmitted = false;
    const executeAndObserve = async (span?: Parameters<typeof recordToolSpanOutcome>[0]) => {
      const settlement = await settleAcceptedTool({
        invocation: parsed,
        context: this,
        signal,
        requestApproval,
        createChildContext: () => this.createChildContext(),
      });
      const duration = Date.now() - startedAt;
      span?.setAttribute('axl.tool.duration', duration);
      if (span) recordToolSpanOutcome(span, settlement.outcome);
      if (terminalEmitted) {
        throw new Error(`Tool invocation ${parsed.callId} emitted more than one terminal event`);
      }
      terminalEmitted = true;
      try {
        this.emitEvent({
          type: 'tool_call_end',
          agent: agent._name,
          tool: parsed.toolName,
          callId: parsed.callId,
          duration,
          data: {
            args: cloneToolArguments(parsed.args),
            ...(parsed.requestedTool !== parsed.toolName
              ? { requestedTool: parsed.requestedTool }
              : {}),
            outcome: settlement.outcome,
          },
        });
      } catch (error) {
        if (error instanceof Error && settlement.abortError !== undefined) {
          throw preserveErrorCause(error, settlement.abortError);
        }
        throw error;
      }
      return settlement;
    };

    const settlement = this.spanManager
      ? await this.spanManager.withSpanAsync(
          'axl.tool.call',
          {
            'axl.tool.name': parsed.toolName,
            'axl.agent.name': agent._name,
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.name': parsed.toolName,
            'gen_ai.tool.call.id': parsed.callId,
          },
          executeAndObserve,
        )
      : await executeAndObserve();

    if (settlement.providerContent !== undefined) {
      currentMessages.push({
        role: 'tool',
        content: settlement.providerContent,
        tool_call_id: parsed.callId,
      });
    }
    if (settlement.abortError !== undefined) {
      // Tool settlement keeps an AbortError-shaped projection for lifecycle
      // events. The caller-facing cancellation contract is stronger: the
      // winning signal reason itself must escape unchanged.
      signal?.throwIfAborted();
      throw settlement.abortError;
    }
  }

  // ── ctx.ask() ─────────────────────────────────────────────────────────

  async ask<T = string>(agent: Agent, prompt: ModelInput, options?: AskOptions<T>): Promise<T> {
    // Take ownership before any checkpoint/state work can await. Never derive a
    // descriptor or text projection from raw caller data.
    const normalizedInput = normalizeModelInput(prompt);
    const sessionHistorySnapshot = sessionHistoryForAsk(this.sessionHistory, normalizedInput);
    const normalizedHistory = normalizeSessionHistory(sessionHistorySnapshot);
    const delegateInputHolder = agent as Agent & { _delegateOriginalInput?: ModelInput };
    if (delegateInputHolder._delegateOriginalInput !== undefined) {
      delegateInputHolder._delegateOriginalInput = normalizeModelInput(
        delegateInputHolder._delegateOriginalInput,
      );
    }
    const richAsk =
      typeof normalizedInput !== 'string' ||
      hasRichMessage(normalizedHistory) ||
      (delegateInputHolder._delegateOriginalInput !== undefined &&
        typeof delegateInputHolder._delegateOriginalInput !== 'string');
    const promptText = inputText(normalizedInput);
    const inputDescriptor = describeModelInput(normalizedInput);
    const agentName = agent._name;
    // Ask-local cancellation must never mutate the context's signal: sibling
    // asks retain their original signal, while nested asks inherit this ALS
    // scope. `AbortSignal.any` preserves the winning reason identity.
    const inheritedHardSignal = hardSignalStorage.getStore() ?? this.signal;
    const hardAskSignal = composeAbortSignals(inheritedHardSignal, options?.signal);
    const askSignal = composeAbortSignals(this.currentSignal, options?.signal);
    const runAsk = () =>
      this._checkpoint(
        this._autoCheckpointName('ask', agentName),
        async () => {
          // Allocate the ask frame BEFORE entering askStorage.run so the
          // emitEvent calls inside the run() callback see the new frame in ALS.
          const parentFrame = askStorage.getStore();
          const askId = randomUUID();
          const depth = (parentFrame?.depth ?? -1) + 1;
          // Nested asks inherit the parent frame's counter; top-level asks
          // share the WorkflowContext's instance-level `stepRefRoot` so all
          // top-level asks (including concurrent ones from spawn / parallel /
          // race) share a single monotonic counter. Spec §3.7.
          const stepRef = parentFrame?.stepRef ?? this.stepRefRoot;
          const frame: AskFrame = {
            askId,
            parentAskId: parentFrame?.askId,
            depth,
            agent: agent._name,
            stepRef,
            askCost: { value: 0 },
            askUnpriced: false,
          };

          // The turn slot lives for the whole ask so every turn's provider call
          // can stamp its own turn index / retry reason / correction onto the
          // captured record without threading state through the adapters.
          return askStorage.run(frame, async () =>
            runWithCaptureTurnSlot(async () => {
              const askStart = Date.now();
              this.emitEvent({
                type: 'ask_start',
                prompt: promptText,
                ...(inputDescriptor ? { input: inputDescriptor } : {}),
              });

              // `costBefore` snapshots the global budget so we can pass the per-ask
              // cost delta to onAgentCallComplete (legacy callback that reports the
              // whole-tree spend). `frame.askCost` is the spec-correct, this-ask-only
              // figure used on `ask_end` (decision 10).
              const costBefore = this.budgetContext?.totalCost ?? 0;
              const unpricedCountBefore = this.budgetContext?.unpricedCount ?? 0;
              const resolveCtx = options?.metadata
                ? { metadata: { ...this.metadata, ...options.metadata } }
                : { metadata: this.metadata };

              // Use a mutable container to capture usage from executeAgentCall
              // without relying on an instance property (which is racy under
              // concurrent calls).
              const usageCapture: {
                value?: {
                  prompt_tokens: number;
                  completion_tokens: number;
                  total_tokens: number;
                  cached_tokens?: number;
                  cache_write_tokens?: number;
                };
                modelUri?: string;
                maxTokens?: number;
                /** Last completed turn's provider timing, for span attributes. */
                timing?: CallTiming;
              } = {};

              const doCall = async () => {
                const result = await this.executeAgentCall(
                  agent,
                  normalizedInput,
                  options as AskOptions<unknown>,
                  undefined,
                  usageCapture,
                  normalizedHistory,
                );
                return result as T;
              };

              // Spec decision 9 invariant: every `ask_start` has a matching
              // `ask_end`. Capture either outcome, emit the terminal once, then
              // rethrow the captured failure. Current catches (gate exhaustion,
              // budget, abort) and future failure paths between `ask_start` and
              // the success emit therefore surface as `ask_end`. The workflow-
              // level `error` event is reserved for failures with no ask_end;
              // consumers must never see both for the same failure.
              let outcome: { ok: true; result: T } | { ok: false; error: string } | undefined;
              let askFailure: unknown;
              let askFailed = false;
              let result: T | undefined;
              try {
                result = this.spanManager
                  ? await this.spanManager.withSpanAsync(
                      'axl.agent.ask',
                      {
                        'axl.agent.name': agent._name,
                        'axl.agent.model': agent.resolveModel(resolveCtx),
                        'gen_ai.operation.name': 'invoke_agent',
                        'gen_ai.agent.name': agent._name,
                      },
                      async (span) => {
                        const r = await doCall();
                        if (usageCapture.modelUri) {
                          span.setAttribute('axl.agent.model', usageCapture.modelUri);
                        }
                        const costAfter = this.budgetContext?.totalCost ?? 0;
                        span.setAttribute('axl.agent.cost', costAfter - costBefore);
                        span.setAttribute('axl.agent.duration', Date.now() - askStart);
                        // `axl.agent.duration` is ask wall clock; these split the
                        // last provider call's share of it. Set only when the
                        // provider instrumented the call — an uninstrumented
                        // adapter must not look like a zero-latency one.
                        if (usageCapture.timing) {
                          const t = usageCapture.timing;
                          span.setAttribute('axl.agent.queued_ms', t.queuedMs);
                          span.setAttribute('axl.agent.retry_ms', t.retryMs);
                          span.setAttribute('axl.agent.attempts', t.attempts);
                          // Optional on the type: a custom provider may omit it.
                          if (t.rateLimitRetries !== undefined) {
                            span.setAttribute('axl.agent.rate_limit_retries', t.rateLimitRetries);
                          }
                          span.setAttribute('axl.agent.ttfb_ms', t.ttfbMs);
                          span.setAttribute('axl.agent.wire_ms', t.wireMs);
                          if (t.firstTokenMs !== undefined) {
                            span.setAttribute('axl.agent.first_token_ms', t.firstTokenMs);
                          }
                        }
                        if (usageCapture.value) {
                          span.setAttribute(
                            'axl.agent.prompt_tokens',
                            usageCapture.value.prompt_tokens,
                          );
                          span.setAttribute(
                            'axl.agent.completion_tokens',
                            usageCapture.value.completion_tokens,
                          );
                          if (usageCapture.value.cached_tokens)
                            span.setAttribute(
                              'axl.agent.cached_tokens',
                              usageCapture.value.cached_tokens,
                            );
                          if (usageCapture.value.cache_write_tokens)
                            span.setAttribute(
                              'axl.agent.cache_write_tokens',
                              usageCapture.value.cache_write_tokens,
                            );
                        }
                        return r;
                      },
                    )
                  : await doCall();
                outcome = { ok: true, result };

                // Success path: invoke the legacy onAgentCallComplete hook.
                // Isolate consumer bugs (mirror the onTrace pattern at
                // emitEvent): a hook throw is post-success observability —
                // the agent's run already succeeded, so we must NOT
                // overwrite the outcome to ok:false. Swallow + console.error
                // so reliability dashboards keyed off ask_end.outcome aren't
                // poisoned by hook bugs.
                const costAfter = this.budgetContext?.totalCost ?? 0;
                const unpricedCountAfter = this.budgetContext?.unpricedCount ?? 0;
                if (this.onAgentCallComplete) {
                  try {
                    this.onAgentCallComplete({
                      agent: agent._name,
                      prompt: promptText,
                      ...(inputDescriptor ? { input: inputDescriptor } : {}),
                      response: typeof result === 'string' ? result : JSON.stringify(result),
                      model: usageCapture.modelUri ?? agent.resolveModel(resolveCtx),
                      cost: costAfter - costBefore,
                      unpriced: frame.askUnpriced || unpricedCountAfter > unpricedCountBefore,
                      duration: Date.now() - askStart,
                      promptVersion: agent._config.version,
                      temperature: options?.temperature ?? agent._config.temperature,
                      maxTokens:
                        usageCapture.maxTokens ??
                        options?.maxTokens ??
                        agent._config.maxTokens ??
                        DEFAULT_MAX_TOKENS,
                      effort: options?.effort ?? agent._config.effort,
                      thinkingBudget: options?.thinkingBudget ?? agent._config.thinkingBudget,
                      includeThoughts: options?.includeThoughts ?? agent._config.includeThoughts,
                      toolChoice: options?.toolChoice ?? agent._config.toolChoice,
                      stop: options?.stop ?? agent._config.stop,
                      providerOptions: options?.providerOptions ?? agent._config.providerOptions,
                    });
                  } catch (hookErr) {
                    console.error(
                      '[axl] onAgentCallComplete hook threw; ask outcome unchanged:',
                      hookErr instanceof Error ? hookErr.message : String(hookErr),
                    );
                  }
                }
              } catch (err) {
                askFailed = true;
                askFailure = err;
                if (richAsk) this.recordRichFailure(err);
                outcome = {
                  ok: false,
                  error: this._observerErrorProjection(err)?.message ?? legacyErrorMessage(err),
                };
              }

              // Defensive: `outcome` is always set by either the success or catch
              // branch above. The fallback makes a future internal control-flow
              // bug explicit without dropping ask_end.
              let terminalFailure: unknown;
              let terminalFailed = false;
              try {
                this.emitEvent({
                  type: 'ask_end',
                  outcome:
                    outcome ??
                    ({
                      ok: false,
                      error: 'ask_end emitted without outcome — internal bug',
                    } as const),
                  cost: frame.askCost.value,
                  ...(frame.askUnpriced ? { unpriced: true } : {}),
                  duration: Date.now() - askStart,
                });
              } catch (error) {
                terminalFailed = true;
                terminalFailure = isEventStreamOverflowError(error)
                  ? preserveErrorCause(error, askFailure)
                  : error;
              }

              // Strict overflow takes precedence over an in-flight ask failure so
              // recovery boundaries cannot hide an incomplete terminal trace.
              if (terminalFailed) throw terminalFailure;
              if (askFailed) throw askFailure;
              return result as T;
            }),
          );
        },
        { agent: agentName },
      );
    const runWithAskSignal = () => (askSignal ? signalStorage.run(askSignal, runAsk) : runAsk());
    return hardAskSignal
      ? hardSignalStorage.run(hardAskSignal, runWithAskSignal)
      : runWithAskSignal();
  }

  private async executeAgentCall(
    agent: Agent,
    input: ModelInput,
    options?: AskOptions<unknown>,
    handoffMessages?: ChatMessage[],
    usageCapture?: {
      value?: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
        cached_tokens?: number;
        cache_write_tokens?: number;
      };
      modelUri?: string;
      maxTokens?: number;
      timing?: CallTiming;
    },
    sessionHistory: ChatMessage[] = normalizeSessionHistory(this.sessionHistory),
  ): Promise<unknown> {
    // The ask-clock scope wraps the whole ask, including every streaming
    // `next()`, so governor waits reached on iterator advancement are seen.
    return runWithAskClock(() =>
      this.executeAgentCallImpl(
        agent,
        input,
        options,
        handoffMessages,
        usageCapture,
        sessionHistory,
      ),
    );
  }

  private async executeAgentCallImpl(
    agent: Agent,
    input: ModelInput,
    options?: AskOptions<unknown>,
    handoffMessages?: ChatMessage[],
    usageCapture?: {
      value?: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
        cached_tokens?: number;
        cache_write_tokens?: number;
      };
      modelUri?: string;
      maxTokens?: number;
      timing?: CallTiming;
    },
    sessionHistory: ChatMessage[] = normalizeSessionHistory(this.sessionHistory),
  ): Promise<unknown> {
    // Budget check
    if (this.budgetContext?.exceeded) {
      const { limit, totalCost: spent, policy } = this.budgetContext;
      if (policy === 'warn') {
        this.emitEvent({
          type: 'log',
          data: { warning: 'Budget exceeded', limit, spent, policy },
        });
      } else if (policy === 'finish_and_stop') {
        throw new BudgetExceededError(limit, spent, policy);
      } else {
        // hard_stop: the AbortController in budget() handles in-flight cancellation.
        // This path is reached on the *next* ctx.ask() call after budget was exceeded.
        throw new BudgetExceededError(limit, spent, policy);
      }
    }

    // Merge workflow metadata with per-call metadata (per-call takes precedence)
    const resolveCtx = options?.metadata
      ? { metadata: { ...this.metadata, ...options.metadata } }
      : { metadata: this.metadata };
    const modelUri = agent.resolveModel(resolveCtx);
    const systemPrompt = agent.resolveSystem(resolveCtx);
    const { provider, model: resolvedModel } = this.resolveProviderUri(modelUri);
    let model = resolvedModel;
    const prompt = inputText(input);
    const providerOptions = options?.providerOptions ?? agent._config.providerOptions;

    // Rich calls fail closed before any dynamic handoff resolution, context
    // summarization, guardrail callback, diagnostics, or provider dispatch.
    const richRequest = typeof input !== 'string' || hasRichMessage(sessionHistory);
    if (richRequest) {
      const richPart = firstRichPart(input, sessionHistory);
      // A rich request always has a rich part; the fallback only satisfies the
      // type and preserves the historical image-era default.
      const modality = richPart?.type ?? 'image';
      const source = richPart?.source.type;
      if (providerOptions && ('messages' in providerOptions || 'input' in providerOptions)) {
        throw new UnsupportedModelInputError({
          provider: provider.name ?? modelUri.split(':', 1)[0],
          model,
          modality,
          feature: 'raw input-container providerOptions',
        });
      }
      // Audio is opt-in per provider+model and is never inferred from provider
      // family, image support, or transcription support. Unlike images,
      // `validateInput` is not the authoritative audio gate: a provider that
      // predates audio validates only images, so audio must fail closed here —
      // before validation, handoff resolution, summarization, guardrails, or
      // any provider request.
      const audioPart = firstRichPart(input, sessionHistory, 'audio');
      if (audioPart && !provider.inputCapabilities?.(model)?.audio) {
        throw new UnsupportedModelInputError({
          provider: provider.name ?? modelUri.split(':', 1)[0],
          model,
          modality: 'audio',
          source: audioPart.source.type,
        });
      }
      if (!provider.validateInput) {
        throw new UnsupportedModelInputError({
          provider: provider.name ?? modelUri.split(':', 1)[0],
          model,
          modality,
          ...(source ? { source } : {}),
        });
      }
      const validation = provider.validateInput({
        model,
        input: cloneModelInput(input),
        history: cloneMessagesForProvider(sessionHistory),
        stream: this._streamingEnabled,
        hasTools: Boolean(
          agent._config.tools?.length ||
          agent._config.mcp?.length ||
          agent._config.mcpTools?.length ||
          agent._config.handoffs,
        ),
        responseMode: options?.schema ? 'structured' : 'text',
        providerOptions,
      });
      if (
        !validation ||
        typeof validation.effectiveModel !== 'string' ||
        validation.effectiveModel.length === 0
      ) {
        throw new UnsupportedModelInputError({
          provider: provider.name ?? modelUri.split(':', 1)[0],
          model,
          modality,
          ...(source ? { source } : {}),
        });
      }
      // The capability gate above ran against the URI's model, but dispatch
      // uses the validator's effective model. A validator that substitutes a
      // different model (a catalog alias, a `providerOptions.model` override)
      // can therefore land audio on a model that never declared it, so the
      // audio capability is re-checked before anything is dispatched.
      if (audioPart && validation.effectiveModel !== model) {
        if (!provider.inputCapabilities?.(validation.effectiveModel)?.audio) {
          throw new UnsupportedModelInputError({
            provider: provider.name ?? modelUri.split(':', 1)[0],
            model: validation.effectiveModel,
            modality: 'audio',
            source: audioPart.source.type,
          });
        }
      }
      model = validation.effectiveModel;
    }

    // Text calls retain the original URI byte-for-byte. Rich validators may
    // substitute only the model component while preserving the caller's
    // provider prefix/style for every observability surface.
    const effectiveModelUri = !richRequest
      ? modelUri
      : `${modelUri.slice(0, modelUri.indexOf(':') + 1)}${model}`;
    // The root ask owns callback/span attribution. Handoff targets share its
    // usage capture for cost/token aggregation, but must never replace the
    // root's effective request URI.
    if (usageCapture) usageCapture.modelUri ??= effectiveModelUri;

    const wireModel = typeof providerOptions?.model === 'string' ? providerOptions.model : model;
    const maxTokens =
      options?.maxTokens ??
      agent._config.maxTokens ??
      provider.defaultMaxTokens?.(wireModel) ??
      DEFAULT_MAX_TOKENS;
    if (usageCapture) usageCapture.maxTokens ??= maxTokens;

    if (richRequest) {
      const descriptors = [
        describeModelInput(input),
        ...sessionHistory.map((message) => describeModelInput(message.content)),
      ].filter(
        (descriptor): descriptor is NonNullable<typeof descriptor> => descriptor !== undefined,
      );
      const parts = descriptors.flatMap((descriptor) => descriptor.parts);
      // `axl.input.images` stays image-only (existing consumers depend on it);
      // the source breakdown and the inline-byte total count EVERY media part,
      // so an audio-bearing ask is not reported as carrying zero media bytes.
      const media = parts.filter((part) => part.type !== 'text');
      const withSource = (source: string) => media.filter((part) => part.source === source).length;
      this.spanManager?.addEventToActiveSpan('axl.model_input', {
        'axl.input.parts': parts.length,
        'axl.input.images': parts.filter((part) => part.type === 'image').length,
        'axl.input.audio': parts.filter((part) => part.type === 'audio').length,
        'axl.input.source.bytes': withSource('bytes'),
        'axl.input.source.base64': withSource('base64'),
        'axl.input.source.url': withSource('url'),
        'axl.input.source.provider_file': withSource('provider-file'),
        'axl.input.inline_bytes': media.reduce((sum, part) => sum + (part.bytes ?? 0), 0),
      });
    }

    assertRichMessagesAreUserOnly(sessionHistory);

    // Resolve dynamic handoffs once per call to ensure consistency
    // between tool definitions and handoff lookup within the same turn.
    let resolvedHandoffs:
      | Array<{ agent: Agent; description?: string; mode?: 'oneway' | 'roundtrip' }>
      | undefined;
    if (typeof agent._config.handoffs === 'function') {
      try {
        resolvedHandoffs = agent._config.handoffs(resolveCtx);
      } catch (err) {
        this.log('handoff_resolve_error', {
          agent: agent._name,
          error: err instanceof Error ? err.message : String(err),
        });
        resolvedHandoffs = undefined;
      }
    } else {
      resolvedHandoffs = agent._config.handoffs;
    }

    // Build tool definitions
    const toolDefs = this.buildToolDefs(agent, resolvedHandoffs);

    // Build messages
    const messages: ChatMessage[] = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }

    const cachedSummaryMessage: ChatMessage | undefined = this.sessionSummary
      ? summaryContextMessage(this.sessionSummary)
      : undefined;

    // Include session history (with context window management)
    const maxContext = agent._config.maxContext;
    if (maxContext && sessionHistory.length > 0) {
      const reserveTokens = this.config.contextManagement?.reserveTokens ?? 2000;
      const systemTokens = systemPrompt ? estimateTokens(systemPrompt) : 0;
      const toolTokens = toolDefs.length > 0 ? estimateTokens(JSON.stringify(toolDefs)) : 0;
      const overhead = systemTokens + toolTokens + reserveTokens;
      const availableForHistory = maxContext - overhead;

      // The fixed overhead alone meets or exceeds maxContext, so no history
      // can ever fit and every ask will summarize. That is a misconfiguration
      // (usually maxContext below contextManagement.reserveTokens, or an
      // oversized system prompt / tool set), not a condition to absorb
      // silently: summarization still runs, but the operator is told why
      // history is being condensed on every ask.
      if (availableForHistory <= 0) {
        this.emitEvent({
          type: 'log',
          data: {
            warning:
              `Agent '${agent._name}' maxContext (${maxContext}) is at or below its fixed ` +
              `overhead (${overhead} = system ${systemTokens} + tools ${toolTokens} + reserve ` +
              `${reserveTokens}); no session history can fit, so every ask summarizes, ` +
              `retaining at most the most recent exchange and sometimes none of it verbatim. ` +
              `The current input is always sent. Raise maxContext or lower ` +
              `contextManagement.reserveTokens.`,
          },
        });
      }

      const historyEstimate = estimateMessagesTokens(sessionHistory);
      if (historyEstimate.unmeasured) {
        this.emitEvent({
          type: 'log',
          data: {
            warning:
              'Context media contribution is unmeasured; provider will enforce its context limit',
          },
        });
      }
      const summaryTokens = cachedSummaryMessage
        ? estimateMessagesTokens([cachedSummaryMessage]).tokens
        : 0;
      if (historyEstimate.tokens + summaryTokens > availableForHistory) {
        // Need to summarize: find the split point
        const projection = await this.summarizeHistory(
          agent._name,
          modelUri,
          provider,
          model,
          sessionHistory,
          availableForHistory,
        );
        // A completed summary is charged before the ask's first model turn.
        // Stop here if that charge exhausted the budget, while preserving
        // finish_and_stop's existing behavior within an active tool loop.
        if (this.budgetContext?.exceeded && this.budgetContext.policy !== 'warn') {
          const { limit, totalCost: spent, policy } = this.budgetContext;
          throw new BudgetExceededError(limit, spent, policy);
        }
        // The projection rewrote the prefix Anthropic signed its thinking
        // against, so Axl itself removed those blocks. Report it the same way
        // a provider-side drop is reported, before the first model turn.
        if (projection.removedThinkingBlocks > 0) {
          this.emitEvent({
            type: 'provider_diagnostic',
            agent: agent._name,
            data: {
              kind: 'reasoning_context_reset',
              ...(provider.name ? { provider: provider.name } : {}),
              model: typeof providerOptions?.model === 'string' ? providerOptions.model : model,
              droppedBlocks: projection.removedThinkingBlocks,
              reasons: { client_prefix_rewrite: projection.removedThinkingBlocks },
            },
          });
        }
        for (const msg of projection.messages) {
          messages.push(msg);
        }
      } else {
        if (cachedSummaryMessage) messages.push(cachedSummaryMessage);
        for (const msg of sessionHistory) {
          messages.push(msg);
        }
      }
    } else {
      if (cachedSummaryMessage) messages.push(cachedSummaryMessage);
      for (const msg of sessionHistory) {
        messages.push(msg);
      }
    }

    // Build user prompt. `schemaPrompt` controls the model-facing rendering
    // (spec 22, Problem B); the `.parse` gate downstream is unaffected — the Zod
    // schema still validates the reply whichever rendering is chosen.
    // Precedence: AskOptions > AgentConfig > default ('json-schema').
    const schemaPromptMode: SchemaPromptOption =
      options?.schemaPrompt ?? agent._config.schemaPrompt ?? 'json-schema';
    let userContent: ModelInput = input;
    let appendedSchemaText: string | undefined;
    if (options?.schema) {
      const schema = options.schema as z.ZodType;
      if (schemaPromptMode === 'none') {
        // Zero prompt text — the schema is the parse gate only. R7 diagnostic
        // fires from emitSchemaDiagnostics (the model gets no shape guidance).
      } else if (schemaPromptMode === 'json-schema') {
        // Prompt-only rendering: `$ref`-hoisted + compact (see
        // `renderSchemaForPrompt`). This is TEXT the model reads, not a
        // structural schema on the wire, so the Gemini `$ref` cliff does not
        // apply here (it only bites tool-def schemas).
        appendedSchemaText = renderSchemaForPrompt(schema);
        const guidance = `\n\nRespond with valid JSON matching this schema:\n${appendedSchemaText}`;
        userContent =
          typeof input === 'string'
            ? input + guidance
            : [...input, { type: 'text', text: guidance }];
      } else {
        // Custom rendering: append exactly what the author supplies (string or
        // function of the schema). No wrapper phrasing — they own the guidance.
        appendedSchemaText =
          typeof schemaPromptMode.render === 'function'
            ? schemaPromptMode.render(schema)
            : schemaPromptMode.render;
        const guidance = `\n\n${appendedSchemaText}`;
        userContent =
          typeof input === 'string'
            ? input + guidance
            : [...input, { type: 'text', text: guidance }];
      }
    }

    messages.push({ role: 'user', content: userContent });

    // Schema-capability diagnostics (spec 22, Problems B + E). Once per ask — the
    // prompt schema and tool-def schemas are both known here, before the
    // tool-calling turn loop begins.
    this.emitSchemaDiagnostics(agent, options, toolDefs, {
      mode: schemaPromptMode,
      appendedSchemaText,
      provider,
      model,
    });

    // Provider capability diagnostics — once per ask, beside the schema ones and
    // before the turn loop, so a clamp is reported exactly once no matter how
    // many provider round trips the tool loop makes.
    this.emitProviderDiagnostics(agent, options, { provider, model: wireModel, providerOptions });

    // If this agent was reached via handoff, include the source agent's conversation
    if (handoffMessages && handoffMessages.length > 0) {
      // Inject handoff context as a system message summarizing the source agent's work,
      // then append the raw tool-call exchanges so the target agent has full context.
      const handoffContext = handoffMessages.filter(
        (m) => m.role === 'assistant' || m.role === 'tool',
      );
      if (handoffContext.length > 0) {
        messages.push({
          role: 'system',
          origin: 'runtime',
          content:
            'The following is the conversation history from the previous agent that handed off to you:',
        });
        for (const msg of handoffContext) {
          // Flatten tool messages into user messages to avoid protocol issues
          const content =
            msg.role === 'tool'
              ? `[Tool result for ${msg.tool_call_id}]: ${msg.content}`
              : msg.content;
          // Skip empty content (e.g. assistant messages with only tool calls)
          if (!content) continue;
          messages.push({ role: 'user', content });
        }
      }
    }

    // -- Input guardrail --
    const guardrails = agent._config.guardrails;
    if (guardrails?.input) {
      const inputResult = await guardrails.input(prompt, {
        metadata: this.metadata,
        input: cloneModelInput(input),
      });
      this.emitEvent({
        type: 'guardrail',
        agent: agent._name,
        data: {
          guardrailType: 'input',
          blocked: inputResult.block,
          ...(inputResult.reason ? { reason: inputResult.reason } : {}),
          // Input guardrails can't retry (prompt is user-supplied), so attempt
          // and maxAttempts are always 1 — emit them for shape consistency with
          // output guardrails so consumers don't need two narrowers.
          attempt: 1,
          maxAttempts: 1,
        },
      });
      this.spanManager?.addEventToActiveSpan('axl.guardrail.check', {
        'axl.guardrail.type': 'input',
        'axl.guardrail.blocked': inputResult.block,
        'axl.guardrail.attempt': 1,
        'axl.guardrail.maxAttempts': 1,
        ...(inputResult.reason ? { 'axl.guardrail.reason': inputResult.reason } : {}),
      });
      if (inputResult.block) {
        const onBlock = guardrails.onBlock ?? 'throw';
        if (typeof onBlock === 'function') {
          return onBlock(inputResult.reason ?? 'Input blocked by guardrail', {
            metadata: this.metadata,
          });
        }
        // 'retry' behaves as 'throw' for input guardrails (prompt is user-supplied, can't retry)
        throw new GuardrailError('input', inputResult.reason ?? 'Input blocked by guardrail');
      }
    }

    const maxTurns = agent._config.maxTurns ?? 25;
    const timeoutMs = parseDuration(
      options?.timeout ?? agent._config.timeout ?? this.config.defaults?.timeout ?? '60s',
    );
    const stallTimeout =
      options?.stallTimeout ?? agent._config.stallTimeout ?? this.config.defaults?.stallTimeout;
    const stallTimeoutMs = stallTimeout === undefined ? undefined : parseDuration(stallTimeout);
    if (stallTimeoutMs !== undefined && stallTimeoutMs > MAX_TIMER_DELAY_MS) {
      throw new RangeError(
        `stallTimeout exceeds the maximum supported timer duration of ${MAX_TIMER_DELAY_MS}ms`,
      );
    }
    const startTime = Date.now();
    const askClock = currentAskClock();
    // Context summarization runs before this timer starts, but can itself wait
    // on the governor. Credit only pauses observed after this point.
    const pausedAtStartMs = askClock ? pausedAskClockMs(askClock, startTime) : 0;
    // Per-ask latency attribution, summed over completed turns. `turns` counts
    // only turns whose provider actually reported timing — zero means the
    // provider is uninstrumented, and the TimeoutError message stays bare
    // rather than blaming the remainder on tools and gates.
    const timingTotals = { turns: 0, queuedMs: 0, retryMs: 0, wireMs: 0 };

    // Streaming + validate is supported as of the unified event model
    // (spec §4.1). With pipeline events landing in PR 2, retry boundaries
    // are visible to consumers via `pipeline(status: 'failed' | 'committed')`
    // and `AxlStream.fullText` only commits the winning attempt's tokens.
    // Until pipeline events ship, retried tokens still concatenate; the
    // tradeoff is acceptable because the throw was a worse failure mode
    // (refused to run a valid configuration).

    const currentMessages = [...messages];
    let turns = 0;
    let guardrailOutputRetries = 0;
    let schemaRetries = 0;
    let validateRetries = 0;
    const maxGuardrailRetries = guardrails?.maxRetries ?? 2;
    // Set before `continue`ing to a retry turn; read when emitting the next
    // agent_call so consumers can see *why* a given LLM call is a retry.
    let pendingRetryReason: 'schema' | 'validate' | 'guardrail' | undefined;
    let pendingRejectedCallId: string | undefined;
    // The correction that will be visible in the NEXT turn's submitted
    // conversation: which gate rejected the last output, why, and the exact
    // feedback text appended for the model. Set beside `pendingRetryReason` on
    // every gate retry path and consumed by request capture, so a captured
    // record explains itself without the reader diffing two conversations.
    let pendingCorrection: CapturedCorrection | undefined;
    // `trace.level === 'full'` opts into verbose traces: we include the full ChatMessage[]
    // snapshot on each agent_call so the trace explorer can reconstruct exactly what the
    // model saw (growing with tool results + retry feedback across turns).
    const verboseTrace = this.config.trace?.level === 'full';

    // Track the most recent pipeline `start` so the terminal `committed`
    // event can carry the matching stage/attempt/maxAttempts. Spec §4.2.
    let lastStartStage: 'initial' | 'schema' | 'validate' | 'guardrail' = 'initial';
    let lastStartAttempt = 1;
    let lastStartMaxAttempts = 1;

    while (turns < maxTurns) {
      // Do not rely on providers to honor an already-aborted signal. In
      // particular, a tool may complete (and project) after aborting the ask;
      // the continuation must stop before another provider invocation.
      this.currentSignal?.throwIfAborted();

      // Timeout check
      const now = Date.now();
      // Paused time is observed directly (awaitHuman gates and SDK governor
      // waits recorded on this ask's clock), never inferred from reported
      // provider timing, so a custom provider's `queuedMs` earns no credit.
      const elapsedMs = now - startTime;
      const pausedMs = askClock
        ? Math.max(0, pausedAskClockMs(askClock, now) - pausedAtStartMs)
        : 0;
      const chargedMs = Math.max(0, elapsedMs - Math.min(pausedMs, Math.max(0, elapsedMs)));
      if (chargedMs > timeoutMs) {
        throw new TimeoutError(
          'ctx.ask()',
          timeoutMs,
          timingTotals.turns > 0
            ? {
                elapsedMs,
                chargedMs,
                queuedMs: timingTotals.queuedMs,
                retryMs: timingTotals.retryMs,
                wireMs: timingTotals.wireMs,
                otherMs: Math.max(
                  0,
                  elapsedMs - timingTotals.queuedMs - timingTotals.retryMs - timingTotals.wireMs,
                ),
              }
            : undefined,
          agent._name,
        );
      }

      turns++;
      // Emit pipeline `start` only on the FIRST turn of the ask OR when
      // entering a gate-rejection retry. Tool-calling continuations
      // within the same ask do NOT produce additional starts — they're
      // agent-loop iterations, not retry attempts. Spec §4.2 invariant.
      const isFirstTurn = turns === 1;
      const isRetryTurn = pendingRetryReason !== undefined;
      if (isFirstTurn || isRetryTurn) {
        const stage: 'initial' | 'schema' | 'validate' | 'guardrail' =
          pendingRetryReason ?? 'initial';
        let pipelineAttempt = 1;
        let pipelineMaxAttempts = 1;
        if (stage === 'guardrail') {
          pipelineAttempt = guardrailOutputRetries + 1;
          pipelineMaxAttempts = maxGuardrailRetries + 1;
        } else if (stage === 'schema') {
          pipelineAttempt = schemaRetries + 1;
          pipelineMaxAttempts = (options?.retries ?? 3) + 1;
        } else if (stage === 'validate') {
          pipelineAttempt = validateRetries + 1;
          pipelineMaxAttempts = (options?.validateRetries ?? 2) + 1;
        }
        lastStartStage = stage;
        lastStartAttempt = pipelineAttempt;
        lastStartMaxAttempts = pipelineMaxAttempts;
        this.emitEvent({
          type: 'pipeline',
          agent: agent._name,
          status: 'start',
          stage,
          attempt: pipelineAttempt,
          maxAttempts: pipelineMaxAttempts,
        });
      }
      // Per-turn start time for accurate `duration` on each agent_call event.
      // `startTime` above is the start of the entire ask() call; without this,
      // turn N's duration would include all prior turns' latency and gates.
      const turnStart = Date.now();

      const chatOptions: ChatOptions = {
        model,
        accountingModelUri: effectiveModelUri,
        temperature: options?.temperature ?? agent._config.temperature,
        tools: toolDefs.length > 0 ? toolDefs : undefined,
        maxTokens,
        effort: options?.effort ?? agent._config.effort,
        thinkingBudget: options?.thinkingBudget ?? agent._config.thinkingBudget,
        includeThoughts: options?.includeThoughts ?? agent._config.includeThoughts,
        promptCache: options?.promptCache ?? agent._config.promptCache,
        toolChoice: options?.toolChoice ?? agent._config.toolChoice,
        stop: options?.stop ?? agent._config.stop,
        providerOptions,
        signal: this.currentSignal,
      };

      // A stall is scoped to exactly one provider turn. Built-in adapters arm
      // it at actual fetch dispatch; custom providers retain the conservative
      // provider-entry fallback to preserve the public Provider contract.
      const requestSignal = chatOptions.signal;
      const hardRequestSignal = hardSignalStorage.getStore() ?? this.signal;
      const stallController = stallTimeoutMs === undefined ? undefined : new AbortController();
      const stallReason =
        stallController === undefined
          ? undefined
          : new DOMException('Provider request stalled', 'StallTimeout');
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      let providerCallActive = true;
      let requestDispatched = false;
      const clearStallTimer = () => {
        if (stallTimer !== undefined) {
          clearTimeout(stallTimer);
          stallTimer = undefined;
        }
      };
      const armStallTimer = () => {
        if (!providerCallActive || !stallController || !stallReason || stallTimeoutMs === undefined)
          return;
        requestDispatched = true;
        clearStallTimer();
        if (stallController.signal.aborted) return;
        stallTimer = setTimeout(() => stallController.abort(stallReason), stallTimeoutMs);
      };
      if (stallController) {
        chatOptions.signal = composeAbortSignals(requestSignal, stallController.signal);
        chatOptions.requestLifecycle = {
          onDispatch: armStallTimer,
          onRetry: clearStallTimer,
        };
      }
      // Runtime settlement deliberately excludes requestSignal: it can be an
      // internal race/quorum branch cancellation, whose provider work must be
      // allowed to drain for late cost accounting. Public cancellation and a
      // stall are caller-facing hard bounds, so race them even when a custom
      // provider ignores ChatOptions.signal.
      const providerSettlementSignal = composeAbortSignals(
        hardRequestSignal,
        stallController?.signal,
      );
      const throwIfRequestStalled = () => {
        if (stallReason !== undefined && providerSettlementSignal?.reason === stallReason) {
          throw new StallTimeoutError('ctx.ask()', stallTimeoutMs!, agent._name);
        }
      };

      // If schema requested and no tools, use JSON mode. With
      // `nativeStructuredOutput`, derive the provider schema from the SAME Zod
      // schema (never a second, contradictable one) and take the native
      // `json_schema` path; each adapter maps or downgrades it per its
      // capabilities (a `native_output_unsupported` diagnostic already warned if
      // it can't be honored). Otherwise fall back to plain `json_object`.
      if (options?.schema && toolDefs.length === 0) {
        const nativeOut =
          options?.nativeStructuredOutput ?? agent._config.nativeStructuredOutput ?? false;
        chatOptions.responseFormat = nativeOut
          ? {
              type: 'json_schema',
              json_schema: {
                name: 'response',
                // Input-side rendering — see `deriveNativeSchema`. Keeps the
                // native schema consistent with the prompt and non-empty for
                // `.transform()` schemas.
                schema: deriveNativeSchema(options.schema as z.ZodType),
              },
            }
          : { type: 'json_object' };
      }

      // Build the request-side payload BEFORE the call. Everything here is
      // known at dispatch time, so consumers see "what's being asked" the
      // moment the call leaves the runtime — they don't have to wait for a
      // response (or a hung connection) to inspect prompt/system/params.
      const callParams: AgentCallParams = {
        ...(chatOptions.temperature !== undefined ? { temperature: chatOptions.temperature } : {}),
        maxTokens: chatOptions.maxTokens,
        ...(chatOptions.effort !== undefined ? { effort: chatOptions.effort } : {}),
        ...(chatOptions.thinkingBudget !== undefined
          ? { thinkingBudget: chatOptions.thinkingBudget }
          : {}),
        ...(chatOptions.includeThoughts !== undefined
          ? { includeThoughts: chatOptions.includeThoughts }
          : {}),
        ...(chatOptions.toolChoice !== undefined ? { toolChoice: chatOptions.toolChoice } : {}),
        ...(chatOptions.stop !== undefined ? { stop: chatOptions.stop } : {}),
      };

      // Verbose-mode message snapshot — clone defensively so post-call
      // mutations (tool results, retry feedback) don't bleed back into the
      // already-emitted event.
      let messagesSnapshot: ChatMessage[] | undefined;
      let messageInputs:
        | Array<{
            readonly index: number;
            readonly input: ReturnType<typeof describeModelInput> & {};
          }>
        | undefined;
      if (verboseTrace) {
        try {
          messageInputs = currentMessages.flatMap((message, index) => {
            const descriptor = describeModelInput(message.content);
            return descriptor ? [{ index, input: descriptor }] : [];
          });
          messagesSnapshot = currentMessages.map((message) => ({
            ...message,
            content: sanitizeModelInputForTrace(message.content),
          }));
        } catch (err) {
          console.warn(
            '[axl] verbose trace messages snapshot failed to clone; emitting shallow copy:',
            err instanceof Error ? err.message : String(err),
          );
          messagesSnapshot = currentMessages.map((message) => ({
            ...message,
            content: sanitizeModelInputForTrace(message.content),
          }));
        }
      }

      // Capture-and-clear pendingRetryReason BEFORE start so both start and
      // end carry the same retryReason for this turn.
      const retryReason = pendingRetryReason;
      pendingRetryReason = undefined;
      const correction = pendingCorrection;
      pendingCorrection = undefined;
      const rejectedCallId = pendingRejectedCallId;
      pendingRejectedCallId = undefined;

      // Stamp this turn's identity for opt-in request capture. `currentMessages`
      // at this point IS the conversation about to be submitted, so the record
      // built by the facade and this correction describe the same turn.
      const askFrame = askStorage.getStore();
      setCaptureTurn({
        executionId: this.executionId,
        ...(this.workflowName !== undefined ? { workflow: this.workflowName } : {}),
        agent: agent._name,
        ...(askFrame?.depth !== undefined ? { depth: askFrame.depth } : {}),
        ...(typeof this.metadata.sessionId === 'string' && this.metadata.sessionId.length > 0
          ? { sessionId: this.metadata.sessionId }
          : {}),
        purpose: 'ask',
        ...(askFrame?.askId !== undefined ? { askId: askFrame.askId } : {}),
        ...(askFrame?.parentAskId !== undefined ? { parentAskId: askFrame.parentAskId } : {}),
        turn: turns,
        ...(retryReason ? { retryReason } : {}),
        ...(rejectedCallId ? { rejectedCallId } : {}),
        ...(correction ? { correction } : {}),
      });

      this.emitEvent({
        type: 'agent_call_start',
        agent: agent._name,
        model: effectiveModelUri,
        turn: turns,
        data: {
          prompt,
          ...(typeof input === 'string' ? {} : { input: describeModelInput(input) }),
          ...(systemPrompt ? { system: systemPrompt } : {}),
          params: callParams,
          turn: turns,
          ...(retryReason ? { retryReason } : {}),
          ...(toolDefs.length > 0 ? { toolNames: toolDefs.map((t) => t.function.name) } : {}),
          ...(messagesSnapshot ? { messages: messagesSnapshot } : {}),
          ...(messageInputs && messageInputs.length > 0 ? { messageInputs } : {}),
        },
      });

      let response!: ProviderResponse;

      // Provider call wrapped so any throw still emits a paired
      // `agent_call_end` — consumers (Studio waterfall, cost rollup, AsyncLocalStorage
      // accumulators) rely on the start/end pair invariant. Without this, a
      // provider 5xx or abort leaves an orphan start in the trace and the
      // ask_end / workflow_end terminal events still fire — but downstream
      // groupers never see the close, so per-ask cost rollup and ask-tree
      // reconstruction silently drift. We rethrow after emit so the existing
      // ask-loop error handling (ask_end({ok:false}), MaxTurnsError, etc.) is
      // unchanged.
      try {
        // Start-event consumers and callbacks run synchronously above and may
        // cancel the ask. Recheck immediately before dispatch so a custom
        // provider cannot receive a continuation merely because it ignores
        // the aborted signal passed in ChatOptions.
        this.currentSignal?.throwIfAborted();

        // Activate the streaming code path when an event observer is interested:
        // - runtime.stream() set the explicit internal transport mode
        // - `ctx.events` has been allocated (a workflow-handler consumer
        //   subscribed via `for await (const p of ctx.events.partialObjects)`
        //   or similar). Without this branch, runtime.execute() would skip
        //   streaming and the partial_object events the customer wanted to
        //   observe would never fire.
        if (this._streamingEnabled) {
          // Use streaming to emit tokens in real-time
          let content = '';
          const toolCalls: ToolCallMessage[] = [];
          const toolCallBuffers = new Map<
            string,
            { id: string; name: string; arguments: string }
          >();
          let streamProviderMetadata: Record<string, unknown> | undefined;
          // Kept in its own local, independent of `usage`: a provider can
          // report timing on a stream that reports no usage at all (a $0 local
          // model, a usage-omitting gateway), and that call still deserves a
          // latency breakdown.
          let streamTiming: CallTiming | undefined;

          let thinkingContent = '';

          // Streaming structured-output emission gating (spec/17):
          //   - schema is set
          //   - no tools (JSON-mode response, not tool-calling)
          //   - schema root is a ZodObject (only object roots get partials)
          // When enabled, a `StreamingWalker` is fed each text chunk and
          // emits two AxlEvent variants:
          //   - `string_delta`: per-chunk batches of unescaped chars inside
          //     string values, keyed by JSON Pointer path. For chat-style
          //     typewriter rendering of long string fields.
          //   - `partial_object`: at structural boundaries (`,` / `}` / `]`
          //     outside strings), the accumulated content is re-parsed via
          //     `parsePartialJson` and a snapshot is emitted. Same trigger
          //     as the pre-spec-17 walker; the structural-boundary throttle
          //     avoids parse cost on every char.
          // The walker is re-created per agent-call (per turn). Each
          // streaming response from the provider gets a fresh walker —
          // including across schema retries (which is what we want, since
          // attempt N+1 replays the conversation and re-streams from a
          // clean slate).
          const streamingObjectEnabled =
            !!options?.schema && toolDefs.length === 0 && options.schema instanceof z.ZodObject;
          const currentAttempt = schemaRetries + 1;
          const walker = streamingObjectEnabled
            ? new StreamingWalker({
                onStringDelta: (path, delta) => {
                  this.emitEvent({
                    type: 'string_delta',
                    agent: agent._name,
                    attempt: currentAttempt,
                    data: { path, delta },
                  });
                },
              })
            : undefined;

          // Custom providers do not expose an exact fetch-dispatch hook, so
          // their conservative fallback begins at provider entry.
          if (stallController && provider.reportsRequestLifecycle !== true) armStallTimer();
          const providerStream = provider.stream(
            cloneMessagesForProvider(currentMessages),
            chatOptions,
          );
          const iterator = providerStream[Symbol.asyncIterator]();
          try {
            while (true) {
              const next = await raceWithAbortSignal(
                Promise.resolve(iterator.next()),
                providerSettlementSignal,
              );
              if (next.done) break;
              const chunk = next.value;
              // Every protocol chunk is progress. Tool-call and usage-only chunks
              // are just as important as text for a streaming request.
              if (stallController) armStallTimer();
              if (chunk.type === 'text_delta') {
                content += chunk.content;
                // Emit a `token` AxlEvent so wire consumers (AxlStream) and
                // trace listeners both see it. Stream-only — `runtime.execute`'s
                // onTrace skips persisting tokens to ExecutionInfo.events.
                this.emitEvent({ type: 'token', data: chunk.content });
                if (walker) {
                  // Walker drives both `string_delta` (via the onStringDelta
                  // callback above) and structural-boundary detection (via
                  // `consumeBoundary()` below). Order within a chunk:
                  // string_delta events fire first (from inside processChunk),
                  // then partial_object on boundary — so a consumer subscribed
                  // to both sees deltas land before the snapshot reflecting
                  // them, matching natural read order.
                  walker.processChunk(chunk.content);
                  if (walker.consumeBoundary()) {
                    let parsed: unknown;
                    try {
                      parsed = parsePartialJson(extractJson(content));
                    } catch {
                      // Mid-document malformed (not just truncation) — skip
                      // this delta. The next structural boundary outside a
                      // string will get another shot once the model writes
                      // valid syntax.
                      parsed = undefined;
                    }
                    if (parsed !== undefined) {
                      this.emitEvent({
                        type: 'partial_object',
                        agent: agent._name,
                        attempt: currentAttempt,
                        data: { object: parsed },
                      });
                    }
                  }
                }
              } else if (chunk.type === 'thinking_delta') {
                thinkingContent += chunk.content;
              } else if (chunk.type === 'tool_call_delta') {
                let buffer = toolCallBuffers.get(chunk.id);
                if (!buffer) {
                  buffer = { id: chunk.id, name: '', arguments: '' };
                  toolCallBuffers.set(chunk.id, buffer);
                }
                if (chunk.name) buffer.name = chunk.name;
                if (chunk.arguments) buffer.arguments += chunk.arguments;
              } else if (chunk.type === 'done') {
                streamProviderMetadata = chunk.providerMetadata;
                streamTiming = chunk.timing;
                response = {
                  content,
                  tool_calls: undefined,
                  usage: chunk.usage,
                  cost: chunk.cost,
                  finishReason: chunk.finishReason,
                  rawFinishReason: chunk.rawFinishReason,
                  responseId: chunk.responseId,
                  responseModel: chunk.responseModel,
                  providerMetadata: chunk.providerMetadata,
                  diagnostics: chunk.diagnostics,
                  timing: chunk.timing,
                };
              }
            }
          } catch (error) {
            if (stallReason !== undefined && providerSettlementSignal?.reason === stallReason) {
              setCaptureTerminationCause('stalled');
            } else if (
              providerSettlementSignal?.aborted ||
              this.currentSignal?.aborted ||
              (error instanceof Error && error.name === 'AbortError')
            ) {
              setCaptureTerminationCause('aborted');
            }
            if (iterator.return) {
              try {
                void Promise.resolve(iterator.return(undefined)).catch(() => {});
              } catch {
                // The original provider/abort/stall failure already won.
                // Iterator cleanup is best-effort, but any async rejection is
                // still observed above.
              }
            }
            throw error;
          }
          // Also reject a provider that ignores the private stall abort and
          // terminates without yielding another chunk after the deadline.
          throwIfRequestStalled();

          // Convert tool call buffers to ToolCallMessage format
          for (const buffer of toolCallBuffers.values()) {
            toolCalls.push({
              id: buffer.id,
              type: 'function',
              function: {
                name: buffer.name,
                arguments: buffer.arguments,
              },
            });
          }

          // Parity with the non-streaming path: only attach usage if the
          // provider actually reported it (via the `done` chunk above). A
          // fabricated zero-usage object would make a no-usage streamed call
          // look like it "did measurable work" and falsely trip the unpriced
          // signal (T2.5) for $0 local providers and usage-omitting gateways.
          response ??= { content };
          if (toolCalls.length > 0) {
            response.tool_calls = toolCalls;
          }
          if (streamProviderMetadata) {
            response.providerMetadata = streamProviderMetadata;
          }
          if (streamTiming) {
            response.timing = streamTiming;
          }
          if (thinkingContent) {
            response.thinking_content = thinkingContent;
          }
        } else {
          if (stallController && provider.reportsRequestLifecycle !== true) armStallTimer();
          response = await raceWithAbortSignal(
            provider.chat(cloneMessagesForProvider(currentMessages), chatOptions),
            providerSettlementSignal,
          );
          // Defensive against a provider promise and timer settling in the
          // same turn: the composed settlement signal is the first-wins source.
          throwIfRequestStalled();
        }
      } catch (err) {
        // The composed signal's reason is the only reliable first-wins
        // discriminator: an external signal can race this private controller.
        const callError =
          stallReason !== undefined && providerSettlementSignal?.reason === stallReason
            ? new StallTimeoutError('ctx.ask()', stallTimeoutMs!, agent._name)
            : err;
        if (richRequest) this.recordRichFailure(callError);
        // A failed call is still a measured call whenever the provider
        // answered: any non-2xx carries the same `timing` block a success
        // would, so a latency dashboard doesn't go blind exactly when the
        // provider starts misbehaving. Absent for a network-level failure
        // (no response) and for any non-`ProviderError` throw.
        const failureTiming = callError instanceof ProviderError ? callError.timing : undefined;
        // Emit the paired `agent_call_end` before rethrowing. Empty response,
        // error message in `data.error`. No usage/cost — provider didn't
        // deliver one. `duration` reflects time-to-failure.
        this.emitEvent({
          type: 'agent_call_end',
          agent: agent._name,
          model: effectiveModelUri,
          promptVersion: agent._config.version,
          // A dispatched request abandoned at the runtime boundary may still
          // be billed even though a non-cooperative provider supplied no
          // usage. Preserve budget honesty by marking the known total as a
          // lower bound rather than presenting an exact $0.
          ...((callError instanceof StallTimeoutError && requestDispatched) ||
          isPossiblyBilled(callError)
            ? { unpriced: true }
            : {}),
          duration: Date.now() - turnStart,
          // Top-level beside `duration`, exactly as on the success path.
          ...(failureTiming ? { timing: failureTiming } : {}),
          data: {
            response: '',
            turn: turns,
            ...(retryReason ? { retryReason } : {}),
            error:
              this._observerErrorProjection(callError)?.message ?? legacyErrorMessage(callError),
            // Enrich with typed-error metadata when available. `body` is
            // deliberately NOT emitted — it's redaction-eligible (see
            // docs/security.md). `data.error` already carries the message.
            ...providerErrorEventMetadata(callError, richRequest),
          },
        });
        throw callError;
      } finally {
        providerCallActive = false;
        clearStallTimer();
      }

      // Capture usage for span instrumentation (per-call, not per-instance)
      if (usageCapture && response.usage) {
        usageCapture.value = response.usage;
      }
      // Last turn wins, mirroring `usageCapture.value`: the span is per-ask,
      // the timing block is per-provider-call.
      if (usageCapture && response.timing) {
        usageCapture.timing = response.timing;
      }

      // promptCache is opt-in precisely because a prefix that changes every
      // call is written at 1.25x and never read. Axl cannot detect that
      // statically, but it can see it happen: consecutive cold writes with no
      // reads on one context. Report it once so the operator can turn the
      // option off for that agent. Scope is this WorkflowContext -- a
      // Session builds a fresh context per turn, so cross-turn churn is not
      // observed here.
      // Only adapters that actually place a breakpoint can make the absence
      // of cache fields meaningful; providers that cache automatically report
      // nothing below their minimums. Adapters declare that via the optional
      // `realizesPromptCache` capability, like `nativeStructuredOutputSupport`.
      if (
        chatOptions.promptCache &&
        provider.realizesPromptCache?.(model) === true &&
        response.usage &&
        !this.promptCacheWarned
      ) {
        const wrote = (response.usage.cache_write_tokens ?? 0) > 0;
        const read = (response.usage.cached_tokens ?? 0) > 0;
        if (read) {
          this.promptCacheColdWrites = 0;
          this.promptCacheInactive = 0;
        } else if (wrote) {
          this.promptCacheColdWrites += 1;
          this.promptCacheInactive = 0;
        } else {
          this.promptCacheInactive += 1;
        }
        let warning: string | undefined;
        if (this.promptCacheColdWrites >= PROMPT_CACHE_COLD_WRITE_WARN_AFTER) {
          warning =
            `Agent '${agent._name}' has promptCache on, but its prefix was written to the ` +
            `cache ${this.promptCacheColdWrites} times in a row with no cache reads. Each ` +
            `write bills 1.25x input. If this agent's system prompt or tool set changes ` +
            `per call, set promptCache: false for it.`;
        } else if (this.promptCacheInactive >= PROMPT_CACHE_COLD_WRITE_WARN_AFTER) {
          warning =
            `Agent '${agent._name}' has promptCache on, but ${this.promptCacheInactive} ` +
            `calls in a row showed no cache writes or reads. Anthropic silently ignores a ` +
            `breakpoint below the model's minimum cacheable length (4,096 tokens on Haiku ` +
            `4.5; 1,024 or 512 on others) -- the system prompt plus tools may be too short ` +
            `to cache on this model, or the provider may not support prompt caching.`;
        }
        if (warning) {
          this.promptCacheWarned = true;
          this.emitEvent({ type: 'log', agent: agent._name, data: { warning } });
        }
      }

      // Track cost
      if (response.cost) {
        this._accumulateBudgetCost(response.cost);
      }

      // Accumulate this completed turn's latency attribution for a possible
      // TimeoutError on a later turn. Only COMPLETED turns can contribute: the
      // catch above rethrows, so a failed turn is never followed by another.
      // Per-turn sums only — nothing aggregates timing across parallel asks,
      // where a sum would exceed wall clock.
      if (response.timing) {
        timingTotals.turns += 1;
        timingTotals.queuedMs += response.timing.queuedMs;
        timingTotals.retryMs += response.timing.retryMs;
        timingTotals.wireMs += response.timing.wireMs;
      }

      const reasoningReset = response.diagnostics?.reasoningContextReset;
      if (
        reasoningReset &&
        Number.isSafeInteger(reasoningReset.droppedBlocks) &&
        reasoningReset.droppedBlocks > 0
      ) {
        // A custom provider's diagnostics are untrusted event input. Copy only
        // known numeric counts so extra fields cannot reach traces or Studio.
        const reasons: ReasoningContextReset['reasons'] = {};
        for (const reason of [
          'prefix_binding_mismatch',
          'model_binding_mismatch',
          'organization_binding_mismatch',
          'end_user_binding_mismatch',
          'client_prefix_rewrite',
          'other',
        ] as const) {
          const count = reasoningReset.reasons?.[reason];
          if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) {
            reasons[reason] = count;
          }
        }
        this.emitEvent({
          type: 'provider_diagnostic',
          agent: agent._name,
          data: {
            kind: 'reasoning_context_reset',
            ...(provider.name ? { provider: provider.name } : {}),
            model: typeof providerOptions?.model === 'string' ? providerOptions.model : model,
            droppedBlocks: reasoningReset.droppedBlocks,
            reasons,
          },
        });
      }

      if (response.finishReason === 'length') {
        this.reportTruncatedOutput(agent, { provider, model: wireModel, maxTokens });
      }

      // Snapshot of what we actually sent the provider this turn (excluding the
      // new assistant message that's about to be appended). Consumers can use
      // this to reconstruct the model's exact view on any given turn.
      // structuredClone avoids sharing references with `currentMessages` — later
      // turns mutate pushed-into arrays (e.g. tool_calls), and async consumers
      this.emitEvent({
        type: 'agent_call_end',
        agent: agent._name,
        model: effectiveModelUri,
        promptVersion: agent._config.version,
        cost: response.cost,
        tokens: response.usage
          ? {
              input: response.usage.prompt_tokens,
              output: response.usage.completion_tokens,
              reasoning: response.usage.reasoning_tokens,
              cached: response.usage.cached_tokens,
              cacheWrite: response.usage.cache_write_tokens,
            }
          : undefined,
        duration: Date.now() - turnStart,
        // Additive beside `duration`, which keeps its turn-wall-clock meaning.
        ...(response.timing ? { timing: response.timing } : {}),
        data: {
          response: response.content,
          ...(response.thinking_content ? { thinking: response.thinking_content } : {}),
          turn: turns,
          ...(retryReason ? { retryReason } : {}),
        },
      });

      // A race/quorum loser may use a provider that ignores AbortSignal and
      // still returns a response. Retain its real cost above, then stop the
      // cancelled branch before any tool/content continuation.
      this.currentSignal?.throwIfAborted();

      // Handle tool calls
      if (response.tool_calls && response.tool_calls.length > 0) {
        currentMessages.push({
          role: 'assistant',
          content: response.content || '',
          tool_calls: response.tool_calls,
          ...(response.providerMetadata ? { providerMetadata: response.providerMetadata } : {}),
        });

        for (const toolCall of response.tool_calls) {
          const toolName = toolCall.function.name;

          // Check for handoff
          if (toolName.startsWith('handoff_to_')) {
            const targetName = toolName.replace('handoff_to_', '');
            const descriptor = resolvedHandoffs?.find((h) => h.agent._name === targetName);
            if (descriptor) {
              const mode = descriptor.mode ?? 'oneway';

              // Preserve a model-provided handoff instruction for either mode.
              // Oneway definitions currently have no required parameter, but a
              // custom/router tool call may still provide a useful message.
              let handoffPrompt = prompt;
              try {
                const args = JSON.parse(toolCall.function.arguments);
                if (typeof args.message === 'string' && args.message.length > 0) {
                  handoffPrompt = args.message;
                }
              } catch {
                // Fall back to original prompt if args can't be parsed.
              }

              const handoffStart = Date.now();
              // Capture the source ask's frame for handoff correlation.
              // Review B-7 / B-8: we now allocate a REAL ask frame for
              // the target and run its executeAgentCall under
              // `askStorage.run(targetFrame, …)` so events emitted from
              // the target's tool-calling loop carry the proper
              // `askId: handoffToAskId` + `parentAskId: handoffFromAskId`.
              // Previously `toAskId` was a synthesized UUID with no
              // matching frame, so consumers grouping by `askId` saw
              // the handoff row as an orphan.
              const sourceFrame = askStorage.getStore();
              const handoffFromAskId = sourceFrame?.askId ?? this.executionId;
              const handoffSourceDepth = sourceFrame?.depth ?? 0;
              const handoffToAskId = randomUUID();
              const handoffTargetDepth = handoffSourceDepth + 1;
              const targetFrame: AskFrame = {
                askId: handoffToAskId,
                parentAskId: handoffFromAskId,
                depth: handoffTargetDepth,
                agent: descriptor.agent._name,
                stepRef: sourceFrame?.stepRef ?? this.stepRefRoot,
                askCost: { value: 0 },
                askUnpriced: false,
              };

              // Pass accumulated messages so the target agent can see the source agent's work.
              // Forward schema/retries/validate/metadata — the target agent uses its own model params.
              // schemaPrompt/nativeStructuredOutput must travel too: on the
              // multi-candidate `delegate` path the handoff TARGET (not the
              // router) produces the structured reply, so these controls only
              // take effect if forwarded here (spec 22 R11).
              const handoffOptions = options
                ? {
                    schema: options.schema,
                    schemaPrompt: options.schemaPrompt,
                    nativeStructuredOutput: options.nativeStructuredOutput,
                    retries: options.retries,
                    metadata: options.metadata,
                    validate: options.validate,
                    validateRetries: options.validateRetries,
                    // This seam serves both callers of a handoff: a plain `ctx.ask()` on an
                    // agent with `handoffs`, and the routed `ctx.delegate()` path, whose
                    // terminal ask is the handoff target. The hook travels like `validate`.
                    retryFeedback: options.retryFeedback,
                  }
                : undefined;
              // Execute the target's ask frame. Wraps `executeAgentCall`
              // in ask_start/ask_end so the target has the same event
              // shape as a regular `ctx.ask()` call — consumers grouping
              // by askId can resolve the target agent via its ask_start,
              // and the tree view's per-ask summary (duration, cost,
              // outcome) works uniformly for direct and handoff asks.
              const handoffFn = () =>
                askStorage.run(targetFrame, async () => {
                  const delegateOriginal = (
                    agent as Agent & { _delegateOriginalInput?: ModelInput }
                  )._delegateOriginalInput;
                  const handoffInput =
                    delegateOriginal ?? (typeof input === 'string' ? handoffPrompt : input);
                  const enrichedHandoffInput = appendHandoffInstruction(
                    handoffInput,
                    inputText(input),
                    handoffPrompt,
                  );
                  this.emitEvent({
                    type: 'ask_start',
                    prompt: inputText(enrichedHandoffInput),
                    ...(typeof enrichedHandoffInput === 'string'
                      ? {}
                      : { input: describeModelInput(enrichedHandoffInput) }),
                  });
                  const targetAskStart = Date.now();
                  try {
                    const result = await this.executeAgentCall(
                      descriptor.agent,
                      enrichedHandoffInput,
                      handoffOptions,
                      currentMessages,
                      usageCapture,
                      sessionHistory,
                    );
                    this.emitEvent({
                      type: 'ask_end',
                      outcome: { ok: true, result },
                      cost: targetFrame.askCost.value,
                      ...(targetFrame.askUnpriced ? { unpriced: true } : {}),
                      duration: Date.now() - targetAskStart,
                    });
                    return result;
                  } catch (err) {
                    const richHandoff =
                      typeof enrichedHandoffInput !== 'string' || hasRichMessage(sessionHistory);
                    if (richHandoff) this.recordRichFailure(err);
                    this.emitEvent({
                      type: 'ask_end',
                      outcome: {
                        ok: false,
                        error:
                          this._observerErrorProjection(err)?.message ?? legacyErrorMessage(err),
                      },
                      cost: targetFrame.askCost.value,
                      ...(targetFrame.askUnpriced ? { unpriced: true } : {}),
                      duration: Date.now() - targetAskStart,
                    });
                    throw err;
                  }
                });

              // Emit handoff_start BEFORE the target ask begins so it
              // orders correctly in step-sorted timelines (ahead of the
              // target's ask_start / agent_call_* events). Always fired
              // regardless of mode — this event represents the transition.
              this.emitEvent({
                type: 'handoff_start',
                agent: agent._name,
                fromAskId: handoffFromAskId,
                toAskId: handoffToAskId,
                sourceDepth: handoffSourceDepth,
                targetDepth: handoffTargetDepth,
                data: {
                  source: agent._name,
                  target: targetName,
                  mode,
                  ...(mode === 'roundtrip' && handoffPrompt !== prompt
                    ? { message: handoffPrompt }
                    : {}),
                },
              });

              if (mode === 'roundtrip') {
                // Roundtrip: execute target, feed result back to source as tool response,
                // then emit `handoff_return` to mark control returning to source.
                // The target's return value is observable on its `ask_end.outcome`.
                const executeRoundtrip = async (): Promise<unknown> => {
                  const result = await handoffFn();
                  const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
                  currentMessages.push({
                    role: 'tool',
                    content: resultStr,
                    tool_call_id: toolCall.id,
                  });
                  return result;
                };

                // `handoff_return` always emits — success OR failure. If the
                // target throws, control still returns to source (via the
                // exception path); without the event the timeline shows a
                // `handoff_start` with no completion. Try/finally re-throws
                // any error so the source's loop sees the failure.
                if (this.spanManager) {
                  await this.spanManager.withSpanAsync(
                    'axl.agent.handoff',
                    {
                      'axl.handoff.source': agent._name,
                      'axl.handoff.target': targetName,
                      'axl.handoff.mode': mode,
                    },
                    async (span) => {
                      try {
                        return await executeRoundtrip();
                      } finally {
                        const duration = Date.now() - handoffStart;
                        span.setAttribute('axl.handoff.duration', duration);
                        this.emitEvent({
                          type: 'handoff_return',
                          agent: agent._name,
                          fromAskId: handoffFromAskId,
                          toAskId: handoffToAskId,
                          sourceDepth: handoffSourceDepth,
                          targetDepth: handoffTargetDepth,
                          data: { source: agent._name, target: targetName, duration },
                        });
                      }
                    },
                  );
                } else {
                  try {
                    await executeRoundtrip();
                  } finally {
                    this.emitEvent({
                      type: 'handoff_return',
                      agent: agent._name,
                      fromAskId: handoffFromAskId,
                      toAskId: handoffToAskId,
                      sourceDepth: handoffSourceDepth,
                      targetDepth: handoffTargetDepth,
                      data: {
                        source: agent._name,
                        target: targetName,
                        duration: Date.now() - handoffStart,
                      },
                    });
                  }
                }
                continue; // Source agent loop continues
              }

              // Oneway (default): return target's result, exiting source's loop.
              // No `handoff_return` event — control doesn't come back to source.
              // The target's `ask_end` already marks the end of this chain.
              if (this.spanManager) {
                return this.spanManager.withSpanAsync(
                  'axl.agent.handoff',
                  {
                    'axl.handoff.source': agent._name,
                    'axl.handoff.target': targetName,
                    'axl.handoff.mode': mode,
                  },
                  async (span) => {
                    const result = await handoffFn();
                    span.setAttribute('axl.handoff.duration', Date.now() - handoffStart);
                    return result;
                  },
                );
              }
              return await handoffFn();
            }
          }

          await this.observeToolInvocation(agent, toolCall, currentMessages, toolDefs);
        }

        continue; // Next turn
      }

      // No tool calls — we have the final response
      const content = response.content;

      // -- Gate 1: Output guardrail (raw text — content safety) --
      if (guardrails?.output) {
        const outputResult = await guardrails.output(content, { metadata: this.metadata });

        // Compute retry intent *before* emitting the trace so the feedback message
        // the LLM will see on its next attempt is visible in the same event.
        const attempt = guardrailOutputRetries + 1;
        const maxAttempts = maxGuardrailRetries + 1;
        const onBlock = guardrails.onBlock ?? 'throw';
        // One reason string for the feedback template, the hook's `info.reason`, and every
        // throw on this path, so a hook branching on `info.reason` sees exactly what the
        // caller will catch. The event and span keep the raw `outputResult.reason`: a trace
        // must not report a reason the guardrail never gave.
        const blockReason = outputResult.reason ?? 'Output blocked by guardrail';
        let feedbackMessage: string | undefined;
        if (
          outputResult.block &&
          onBlock === 'retry' &&
          guardrailOutputRetries < maxGuardrailRetries
        ) {
          feedbackMessage = `Your previous response was blocked by a safety guardrail: ${blockReason}. Please provide a different response that complies with the guidelines.`;
        }

        this.emitEvent({
          type: 'guardrail',
          agent: agent._name,
          data: {
            guardrailType: 'output',
            blocked: outputResult.block,
            ...(outputResult.reason ? { reason: outputResult.reason } : {}),
            attempt,
            maxAttempts,
            ...(feedbackMessage ? { feedbackMessage } : {}),
          },
        });
        this.spanManager?.addEventToActiveSpan('axl.guardrail.check', {
          'axl.guardrail.type': 'output',
          'axl.guardrail.blocked': outputResult.block,
          'axl.guardrail.attempt': attempt,
          'axl.guardrail.maxAttempts': maxAttempts,
          ...(outputResult.reason ? { 'axl.guardrail.reason': outputResult.reason } : {}),
        });

        if (outputResult.block) {
          if (feedbackMessage) {
            // Hook runs after the `guardrail` event (which keeps carrying the default text)
            // and before `pipeline(failed)`, whose reason is what the model actually sees.
            const decision = await this.resolveRetryFeedback(options?.retryFeedback, {
              stage: 'guardrail',
              attempt,
              maxAttempts,
              output: content,
              reason: blockReason,
              defaultMessage: feedbackMessage,
            });
            if (decision.retry) {
              this.emitEvent({
                type: 'pipeline',
                agent: agent._name,
                status: 'failed',
                stage: 'guardrail',
                attempt,
                maxAttempts,
                reason: decision.message,
              });
              guardrailOutputRetries++;
              appendRetryMessages(
                currentMessages,
                content,
                decision.message,
                response.providerMetadata,
              );
              pendingRetryReason = 'guardrail';
              pendingRejectedCallId = currentCaptureTurn()?.callId;
              pendingCorrection = {
                stage: 'guardrail',
                reason: blockReason,
                feedbackMessage: decision.message,
              };
              continue; // Re-enter the while loop for another LLM turn
            }
            // `{ retry: false }`: same terminal error as retry exhaustion on this path.
            // A cancellation that landed while an async hook awaited is the truer cause.
            this.currentSignal?.throwIfAborted();
            throw new GuardrailError('output', blockReason);
          }
          if (typeof onBlock === 'function') {
            return onBlock(blockReason, {
              metadata: this.metadata,
            });
          }
          throw new GuardrailError('output', blockReason);
        }
      }

      // -- Gate 2: Schema validation (parse + Zod) --
      let validated: unknown = undefined;
      if (options?.schema) {
        const maxSchemaRetries = options.retries ?? 3;
        const schemaAttempt = schemaRetries + 1;
        const schemaMaxAttempts = maxSchemaRetries + 1;
        let schemaValid = false;
        let schemaReason: string | undefined;
        let schemaFeedback: string | undefined;
        let schemaErr: unknown;
        try {
          const parsed = JSON.parse(extractJson(content));
          validated = (options.schema as z.ZodType).parse(parsed);
          schemaValid = true;
        } catch (err) {
          schemaErr = err;
          schemaReason = err instanceof Error ? err.message : String(err);
          if (schemaRetries < maxSchemaRetries) {
            // Name the whole deliverable, not "fix": the rejected attempt is now the
            // immediately preceding assistant turn, and "fix and try again" reads as an
            // invitation to emit a patch of it rather than a complete replacement object.
            schemaFeedback = `Your response was not valid JSON or did not match the required schema: ${schemaReason}. Return a corrected response that matches the required schema.`;
          }
        }

        this.emitEvent({
          type: 'schema_check',
          agent: agent._name,
          data: {
            valid: schemaValid,
            ...(schemaReason ? { reason: schemaReason } : {}),
            attempt: schemaAttempt,
            maxAttempts: schemaMaxAttempts,
            ...(schemaFeedback ? { feedbackMessage: schemaFeedback } : {}),
          },
        });
        this.spanManager?.addEventToActiveSpan('axl.schema.check', {
          'axl.schema.valid': schemaValid,
          'axl.schema.attempt': schemaAttempt,
          'axl.schema.maxAttempts': schemaMaxAttempts,
          ...(schemaReason ? { 'axl.schema.reason': schemaReason } : {}),
        });

        if (!schemaValid) {
          if (schemaFeedback) {
            const decision = await this.resolveRetryFeedback(options.retryFeedback, {
              stage: 'schema',
              attempt: schemaAttempt,
              maxAttempts: schemaMaxAttempts,
              output: content,
              reason: schemaReason ?? 'Schema parse failed',
              ...(schemaErr !== undefined ? { error: schemaErr } : {}),
              defaultMessage: schemaFeedback,
            });
            if (decision.retry) {
              this.emitEvent({
                type: 'pipeline',
                agent: agent._name,
                status: 'failed',
                stage: 'schema',
                attempt: schemaAttempt,
                maxAttempts: schemaMaxAttempts,
                reason: decision.message,
              });
              schemaRetries++;
              appendRetryMessages(
                currentMessages,
                content,
                decision.message,
                response.providerMetadata,
              );
              pendingRetryReason = 'schema';
              pendingRejectedCallId = currentCaptureTurn()?.callId;
              pendingCorrection = {
                stage: 'schema',
                ...(schemaReason !== undefined ? { reason: schemaReason } : {}),
                feedbackMessage: decision.message,
              };
              continue; // Re-enter the while loop for another LLM turn
            }
            // `{ retry: false }`: fall through to the same `VerifyError` as exhaustion.
            // A cancellation that landed while an async hook awaited is the truer cause.
            this.currentSignal?.throwIfAborted();
          }
          const zodErr =
            schemaErr instanceof ZodError
              ? schemaErr
              : new ZodError([
                  {
                    code: 'custom',
                    path: [],
                    message: schemaReason ?? 'Schema parse failed',
                  },
                ]);
          throw new VerifyError(content, zodErr, maxSchemaRetries);
        }
      }

      // -- Gate 3: Business rule validation (typed object) --
      // Only runs when both a schema and validate function are provided.
      // Without a schema, use output guardrails for raw text validation instead.
      if (options?.schema && options.validate) {
        // Wrap user-supplied validator in try/catch — treat exceptions as validation failures
        // so they get the same retry semantics instead of crashing the pipeline.
        let validateResult: ValidateResult;
        // Retained for `RetryFeedbackInfo.error` so a hook can diagnose a validator crash.
        let validateErr: unknown;
        try {
          validateResult = await options.validate(validated, {
            metadata: this.metadata,
          });
        } catch (err) {
          rethrowUnrecoverable(err);
          // A validator that failed because this ask was cancelled did not judge
          // the output; turning that into feedback would retry a cancelled ask.
          if (this.currentSignal?.aborted) throw err;
          validateErr = err;
          const reason = err instanceof Error ? err.message : String(err);
          validateResult = { valid: false, reason: `Validator error: ${reason}` };
        }

        const maxValidateRetries = options.validateRetries ?? 2;
        const validateAttempt = validateRetries + 1;
        const validateMaxAttempts = maxValidateRetries + 1;
        let validateFeedback: string | undefined;
        if (!validateResult.valid && validateRetries < maxValidateRetries) {
          validateFeedback = `Your previous response failed validation: ${validateResult.reason ?? 'Validation failed'}. Return a corrected response that satisfies the required schema and this rule.`;
        }

        this.emitEvent({
          type: 'validate',
          agent: agent._name,
          data: {
            valid: validateResult.valid,
            ...(validateResult.reason ? { reason: validateResult.reason } : {}),
            attempt: validateAttempt,
            maxAttempts: validateMaxAttempts,
            ...(validateFeedback ? { feedbackMessage: validateFeedback } : {}),
          },
        });
        this.spanManager?.addEventToActiveSpan('axl.validate.check', {
          'axl.validate.valid': validateResult.valid,
          'axl.validate.attempt': validateAttempt,
          'axl.validate.maxAttempts': validateMaxAttempts,
          ...(validateResult.reason ? { 'axl.validate.reason': validateResult.reason } : {}),
        });

        if (!validateResult.valid) {
          if (validateFeedback) {
            const decision = await this.resolveRetryFeedback(options.retryFeedback, {
              stage: 'validate',
              attempt: validateAttempt,
              maxAttempts: validateMaxAttempts,
              output: content,
              parsed: validated,
              reason: validateResult.reason ?? 'Validation failed',
              ...(validateErr !== undefined ? { error: validateErr } : {}),
              defaultMessage: validateFeedback,
            });
            if (decision.retry) {
              this.emitEvent({
                type: 'pipeline',
                agent: agent._name,
                status: 'failed',
                stage: 'validate',
                attempt: validateAttempt,
                maxAttempts: validateMaxAttempts,
                reason: decision.message,
              });
              validateRetries++;
              appendRetryMessages(
                currentMessages,
                content,
                decision.message,
                response.providerMetadata,
              );
              pendingRetryReason = 'validate';
              pendingRejectedCallId = currentCaptureTurn()?.callId;
              pendingCorrection = {
                stage: 'validate',
                reason: validateResult.reason ?? 'Validation failed',
                feedbackMessage: decision.message,
              };
              continue; // Re-enter the while loop — goes through all gates again
            }
            // `{ retry: false }`: fall through to the same `ValidationError` as exhaustion.
            // A cancellation that landed while an async hook awaited is the truer cause.
            this.currentSignal?.throwIfAborted();
          }
          throw new ValidationError(
            validated,
            validateResult.reason ?? 'Validation failed',
            maxValidateRetries,
          );
        }
      }

      // All gates passed — emit pipeline `committed`, push to session
      // history, and return. Spec §4.2: terminal pipeline event for this
      // ask, fires before `done`.
      this.emitEvent({
        type: 'pipeline',
        agent: agent._name,
        status: 'committed',
        stage: lastStartStage,
        attempt: lastStartAttempt,
        maxAttempts: lastStartMaxAttempts,
      });
      this.pushAssistantToSessionHistory(content, agent._name, response.providerMetadata);
      return validated ?? content;
    }

    throw new MaxTurnsError('ctx.ask()', maxTurns);
  }

  /**
   * Resolve the corrective feedback text for one rejected attempt, giving an optional
   * caller-supplied `retryFeedback` hook the chance to replace it or to stop retrying.
   *
   * Called by all three output gates, only while a retry is still permitted (never on the
   * exhausting attempt) and only after the gate's own event has been emitted, so a hook that
   * throws or aborts can never erase the evidence that the gate rejected. A non-empty string
   * replaces `defaultMessage` verbatim; `undefined` / `''` keeps it; `{ retry: false }` asks
   * the gate to throw its typed terminal error. Hook exceptions propagate — a bug in caller
   * code is not a model failure and must not be retried into silence, and neither is a
   * return value outside the contract: an unrecognized shape throws instead of silently
   * degrading to the default text, which would hide the defect behind extra token spend.
   */
  private async resolveRetryFeedback(
    hook: RetryFeedbackHook | undefined,
    info: RetryFeedbackInfo,
  ): Promise<{ retry: true; message: string } | { retry: false }> {
    if (!hook) return { retry: true, message: info.defaultMessage };
    const result = await hook(info, { metadata: this.metadata });
    // A `void` hook (used for logging or inspection only) lands here alongside `''`.
    if (result === undefined || result === '') {
      return { retry: true, message: info.defaultMessage };
    }
    if (typeof result === 'string') return { retry: true, message: result };
    if (isRetryAbort(result)) return { retry: false };
    throw new TypeError(
      `retryFeedback must return a string, undefined, or { retry: false }; received ${describeValue(result)}.`,
    );
  }

  /**
   * Push the final assistant message into session history, preserving providerMetadata
   * (e.g., Gemini thought signatures needed for multi-turn reasoning context) and
   * stamping the agent name for observability + future per-agent scoping.
   */
  private pushAssistantToSessionHistory(
    content: string,
    agentName: string,
    providerMetadata?: Record<string, unknown>,
  ): void {
    this.sessionHistory.push({
      role: 'assistant',
      content,
      agent: agentName,
      ...(providerMetadata ? { providerMetadata } : {}),
    });
  }

  /**
   * Emit `schema_diagnostic` events for the silent structured-output cliffs
   * (spec 22, Problems B + E). Called once per ask. Covers:
   *  - the appended **prompt** schema (oversized; dropped refinements; or the
   *    zero-guidance `schemaPrompt:'none'` footgun),
   *  - each user **tool-def** schema (oversized, dropped refinements),
   *  - the **streaming** gate (disabled by a non-object root or by tools),
   *  - **native structured output** the resolved provider can't honor (R10).
   *
   * The structured event always fires (persisted + streamed). For the genuinely
   * surprising, low-frequency cliffs it ALSO fires a one-time deduped
   * `console.warn` so the median consumer — who never wires up `ctx.events` and
   * runs with the trace console off — still sees it. `oversized` is event-only
   * (O3: it's tunable/noisy); the `tools` streaming cause is event-only too
   * (expected behavior for any tool-using agent, not a surprise).
   */
  private emitSchemaDiagnostics(
    agent: Agent,
    options: AskOptions<unknown> | undefined,
    toolDefs: ToolDefinition[],
    ctx: {
      mode: SchemaPromptOption;
      /** The text actually appended to the prompt (`undefined` for `'none'`). */
      appendedSchemaText: string | undefined;
      provider: Provider;
      model: string;
    },
  ): void {
    const silent = this.config.diagnostics?.silent;
    const threshold =
      this.config.diagnostics?.schemaOversizedTokens ?? DEFAULT_SCHEMA_OVERSIZED_TOKENS;
    const schema = options?.schema as z.ZodType | undefined;

    // ── Prompt schema ──────────────────────────────────────────────────────
    if (schema) {
      if (ctx.mode === 'none') {
        // Zero model-facing guidance (R7) — the schema is the parse gate only,
        // so the model is likely to loop on parse failures. This is the surprise;
        // warn once. Skip oversized/dropped-refinement (nothing was appended).
        this.emitEvent({
          type: 'schema_diagnostic',
          agent: agent._name,
          data: { kind: 'schema_prompt_none_no_guidance' },
        });
        warnSchemaDiagnosticOnce(
          `${agent._name}\0schema_prompt_none`,
          `schemaPrompt:'none' is set on agent '${agent._name}' with an output schema and no ` +
            `custom guidance — the model receives zero shape hints while the reply is still ` +
            `parsed against the schema, which invites a parse-failure retry loop. Provide a ` +
            `custom { render } or drop 'none'.`,
          silent,
        );
      } else {
        // 'json-schema' or custom { render }: the appended text is a recurring
        // input cost — check its size. (For custom text, we measure exactly what
        // the author appended.)
        const promptTokens = estimateTokens(ctx.appendedSchemaText ?? '');
        if (promptTokens > threshold) {
          this.emitEvent({
            type: 'schema_diagnostic',
            agent: agent._name,
            data: {
              kind: 'prompt_schema_oversized',
              estimatedTokens: promptTokens,
              threshold,
              site: 'prompt',
            },
          });
        }

        // Dropped refinements are only meaningful for the DEFAULT rendering,
        // which provably omits them. With a custom renderer the author owns the
        // guidance text (they may well describe the rule), so we don't claim it.
        if (ctx.mode === 'json-schema') {
          const dropped = detectDroppedRefinements(schema);
          if (dropped.count > 0) {
            this.emitEvent({
              type: 'schema_diagnostic',
              agent: agent._name,
              data: {
                kind: 'dropped_refinements',
                count: dropped.count,
                paths: dropped.paths,
                site: 'prompt',
              },
            });
            warnSchemaDiagnosticOnce(
              `${agent._name}\0dropped_refinements\0prompt\0${dropped.count}\0${dropped.paths.join(',')}`,
              `${dropped.count} refinement(s) on the output schema for agent '${agent._name}' ` +
                `(at ${dropped.paths.join(', ')}) are dropped from the model-facing JSON Schema — ` +
                `the model is never told the rule, then parsing rejects it. Surface it in the prompt ` +
                `(schemaPrompt) or repair with ctx.verify.`,
              silent,
            );
          }
        }
      }

      // ── Native structured output the provider can't honor (R10) ────────────
      const nativeOut = options?.nativeStructuredOutput ?? agent._config.nativeStructuredOutput;
      if (nativeOut && toolDefs.length === 0) {
        const support = ctx.provider.nativeStructuredOutputSupport?.(ctx.model) ?? 'schema';
        if (support !== 'schema') {
          this.emitEvent({
            type: 'schema_diagnostic',
            agent: agent._name,
            data: {
              kind: 'native_output_unsupported',
              ...(ctx.provider.name ? { provider: ctx.provider.name } : {}),
              support,
            },
          });
          warnSchemaDiagnosticOnce(
            `${agent._name}\0native_output_unsupported\0${ctx.provider.name ?? ctx.model}`,
            `nativeStructuredOutput is set on agent '${agent._name}' but provider ` +
              `'${ctx.provider.name ?? ctx.model}' ${support === 'downgraded' ? 'downgrades it to plain JSON mode' : support === 'lossy' ? 'sanitizes the schema lossily' : 'ignores it structurally'} — ` +
              `the schema shape is not natively enforced. The prompt text remains the parse ` +
              `contract; the call proceeds.`,
            silent,
          );
        }
      }

      // ── Streaming gate — mirrors the gate at the stream site: progressive
      //    `partial_object` requires a `ZodObject` root and no tools. Only
      //    surface it when streaming is actually active (an observer is
      //    present); telling a non-streaming caller that streaming is "disabled"
      //    is pure noise and would fire on every plain `execute()`. This is
      //    exactly J5's situation (they subscribe to `ctx.events`/`AxlStream`). ─
      const rootIsObject = schema instanceof z.ZodObject;
      const hasTools = toolDefs.length > 0;
      if (this._streamingEnabled && (!rootIsObject || hasTools)) {
        // Prefer the more actionable cause when both hold: a non-object root is
        // the surprising one J5 hits (`z.discriminatedUnion` looks streamable);
        // `tools` is expected. Only the non-object cause earns a console.warn.
        const cause: 'non-object' | 'tools' = !rootIsObject ? 'non-object' : 'tools';
        const rootType = schema.constructor?.name ?? 'unknown';
        this.emitEvent({
          type: 'schema_diagnostic',
          agent: agent._name,
          data: { kind: 'streaming_disabled', rootType, cause },
        });
        if (cause === 'non-object') {
          warnSchemaDiagnosticOnce(
            `${agent._name}\0streaming_disabled\0${rootType}`,
            `Progressive object streaming is disabled for agent '${agent._name}' because the ` +
              `output schema root is ${rootType}, not a ZodObject. Wrap it — ` +
              `z.object({ result: <yourSchema> }) — to re-enable partial_object streaming.`,
            silent,
          );
        }
      }
    }

    // ── Tool-def schemas ───────────────────────────────────────────────────
    for (const tool of agent._config.tools ?? []) {
      const toolTokens = estimateInlineSchemaTokens(tool.inputSchema);
      if (toolTokens > threshold) {
        this.emitEvent({
          type: 'schema_diagnostic',
          agent: agent._name,
          data: {
            kind: 'prompt_schema_oversized',
            estimatedTokens: toolTokens,
            threshold,
            site: 'tool',
            tool: tool.name,
          },
        });
      }

      const droppedTool = detectDroppedRefinements(tool.inputSchema);
      if (droppedTool.count > 0) {
        this.emitEvent({
          type: 'schema_diagnostic',
          agent: agent._name,
          data: {
            kind: 'dropped_refinements',
            count: droppedTool.count,
            paths: droppedTool.paths,
            site: 'tool',
            tool: tool.name,
          },
        });
        warnSchemaDiagnosticOnce(
          `${agent._name}\0dropped_refinements\0tool\0${tool.name}\0${droppedTool.count}`,
          `${droppedTool.count} refinement(s) on tool '${tool.name}' input schema ` +
            `(at ${droppedTool.paths.join(', ')}) are dropped from the tool definition — the ` +
            `model is never told the constraint. Validate inside the tool handler instead.`,
          silent,
        );
      }
    }
  }

  /**
   * Emit a `provider_diagnostic` when the resolved provider reports that it
   * could not honor the unified `effort` verbatim (P3/R6/R7).
   *
   * The adapter only *resolves* — it returns the requested and effective levels
   * from the same pure resolver its request builder uses. The runtime decides
   * how to surface that, because only the runtime can see the event bus and
   * `AxlConfig.diagnostics.silent` (adapters receive `ProviderConfig` only).
   *
   * Called once per ask, so a tool loop with N provider round trips still emits
   * one event; the `console.warn` dedupes once per process per distinct clamp.
   * A throwing `effortResolution` is a provider bug and propagates.
   */
  private emitProviderDiagnostics(
    agent: Agent,
    options: AskOptions<unknown> | undefined,
    ctx: { provider: Provider; model: string; providerOptions?: Record<string, unknown> },
  ): void {
    if (!ctx.provider.effortResolution) return;
    // Build exactly the knobs the per-turn `chatOptions` will carry, so the
    // adapter resolves against the request that is actually sent.
    const resolution = ctx.provider.effortResolution({
      model: ctx.model,
      effort: options?.effort ?? agent._config.effort,
      thinkingBudget: options?.thinkingBudget ?? agent._config.thinkingBudget,
      includeThoughts: options?.includeThoughts ?? agent._config.includeThoughts,
      providerOptions: ctx.providerOptions,
    });
    if (!resolution?.clamped) return;
    // A clamp report that cannot name what was actually sent is a broken adapter,
    // not a diagnostic: emitting it would put `effective: undefined` on a typed
    // event and warn "clamped to ''". Fail loudly for the same reason a throwing
    // `effortResolution` propagates.
    if (
      typeof resolution.effective !== 'string' ||
      resolution.effective.length === 0 ||
      typeof resolution.requested !== 'string' ||
      resolution.requested.length === 0
    ) {
      throw new TypeError(
        `Provider '${ctx.provider.name ?? 'unknown'}' returned a malformed EffortResolution for ` +
          `model '${ctx.model}': 'requested' and 'effective' must be non-empty strings when ` +
          `'clamped' is true. Received ${JSON.stringify(resolution)}.`,
      );
    }

    const cause = resolution.cause ?? `effort '${resolution.requested}' is not supported as asked`;
    this.emitEvent({
      type: 'provider_diagnostic',
      agent: agent._name,
      data: {
        kind: 'effort_clamped',
        ...(ctx.provider.name ? { provider: ctx.provider.name } : {}),
        model: ctx.model,
        requested: resolution.requested,
        effective: resolution.effective,
        cause,
      },
    });
    warnDiagnosticOnce(
      // One warning per distinct clamp, not per ask: the same clamp across 500
      // asks is one process-level surprise, while a different requested/effective
      // pair is a genuinely new one.
      `effort_clamped\0${ctx.provider.name ?? ''}\0${ctx.model}\0${resolution.requested}\0${resolution.effective}`,
      // An unset effort's cause already names the model and the effort.
      (resolution.effective === 'unset'
        ? ''
        : `effort '${resolution.requested}' was clamped to '${resolution.effective}' on ` +
          `${ctx.provider.name ? `${ctx.provider.name} ` : ''}${ctx.model} — `) +
        `${cause}. ` +
        `A 'provider_diagnostic' event carries the same detail per ask.`,
      this.config.diagnostics?.silent,
      'docs/observability.md#provider-diagnostics',
    );
  }

  /**
   * Report a response that stopped at its output limit. The ask still returns
   * what the model produced (or runs the schema retry), so without this a cut-off
   * answer looks like a complete one.
   */
  private reportTruncatedOutput(
    agent: Agent,
    call: { provider: Provider; model: string; maxTokens: number },
  ): void {
    const provider = call.provider.name;
    this.emitEvent({
      type: 'provider_diagnostic',
      agent: agent._name,
      data: {
        kind: 'output_truncated',
        ...(provider ? { provider } : {}),
        model: call.model,
        maxTokens: call.maxTokens,
      },
    });
    warnDiagnosticOnce(
      `output_truncated\0${provider ?? ''}\0${call.model}`,
      `a response from ${provider ? `${provider} ` : ''}${call.model} stopped at its output limit ` +
        `(maxTokens: ${call.maxTokens}), so its answer is cut off or empty. Raise maxTokens, or lower effort if the model spends its output on ` +
        `reasoning. A 'provider_diagnostic' event marks each affected call.`,
      this.config.diagnostics?.silent,
      'docs/observability.md#provider-diagnostics',
    );
  }

  private buildToolDefs(
    agent: Agent,
    resolvedHandoffs?: Array<{ agent: Agent; description?: string; mode?: 'oneway' | 'roundtrip' }>,
  ): ToolDefinition[] {
    const defs: ToolDefinition[] = [];

    if (agent._config.tools) {
      for (const tool of agent._config.tools) {
        defs.push({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: zodToJsonSchema(tool.inputSchema),
          },
        });
      }
    }

    // Add handoff tools (already resolved by caller)
    if (resolvedHandoffs) {
      for (const { agent: handoffAgent, description, mode } of resolvedHandoffs) {
        const isRoundtrip = mode === 'roundtrip';
        const defaultDesc = isRoundtrip
          ? `Delegate a task to ${handoffAgent._name} and receive the result back`
          : `Hand off the conversation to ${handoffAgent._name}`;
        defs.push({
          type: 'function',
          function: {
            name: `handoff_to_${handoffAgent._name}`,
            description: description ?? defaultDesc,
            parameters: isRoundtrip
              ? {
                  type: 'object',
                  properties: { message: { type: 'string', description: 'The task to delegate' } },
                  required: ['message'],
                }
              : { type: 'object', properties: {} },
          },
        });
      }
    }

    // Add MCP tools
    if (this.mcpManager) {
      const mcpDefs = this.mcpManager.getToolDefinitions(agent._config.mcp, agent._config.mcpTools);
      defs.push(...mcpDefs);
    }

    return defs;
  }

  /** Session id for session-scoped ask-summary persistence, when this
   *  execution belongs to a session and has a store to persist into. */
  private askSummarySessionId(): string | undefined {
    const sessionId = this.metadata?.sessionId;
    if (this.metadata?.sessionPersist === false) return undefined;
    return this.stateStore && typeof sessionId === 'string' && sessionId.length > 0
      ? sessionId
      : undefined;
  }

  /** This agent's ask summary: the in-memory copy first, else the session's
   *  persisted record (read once per execution). */
  private async loadAskSummary(agentName: string): Promise<AskSummaryRecord | undefined> {
    if (this.askSummaries.has(agentName)) return this.askSummaries.get(agentName) ?? undefined;
    const sessionId = this.askSummarySessionId();
    const stored = sessionId
      ? parseAskSummaryRecord(
          await this.stateStore!.getSessionMeta(sessionId, askSummaryMetaKey(agentName)),
        )
      : undefined;
    this.askSummaries.set(agentName, stored ?? null);
    return stored;
  }

  private async saveAskSummary(agentName: string, record: AskSummaryRecord): Promise<void> {
    this.askSummaries.set(agentName, record);
    const sessionId = this.askSummarySessionId();
    if (!sessionId) return;
    const key = askSummaryMetaKey(agentName);
    try {
      await this.stateStore!.saveSessionMeta(sessionId, key, record);
    } catch (error) {
      // The record is a cache: this execution already holds the projection it
      // paid for, and the next execution simply regenerates. Failing the ask
      // here would waste the summary; hiding the failure would mask a broken
      // store. Report it and continue.
      this.emitEvent({
        type: 'log',
        agent: agentName,
        data: {
          warning:
            `Could not persist ask summary '${key}' for session '${sessionId}'; ` +
            `later executions will regenerate it. ` +
            (error instanceof Error ? error.message : String(error)),
        },
      });
    }
  }

  /**
   * Project `history` into `availableTokens` for one agent's request: a summary
   * of an exact covered prefix followed by every later message. Reuses the
   * agent's cached boundary (in memory or persisted for the session) while the
   * covered prefix, durable session summary, and summary model are unchanged
   * and the whole tail fits; otherwise generates a new summary. Also reports how
   * many Anthropic thinking blocks the projection removed from carried turns.
   */
  private async summarizeHistory(
    agentName: string,
    modelUri: string,
    provider: Provider,
    model: string,
    history: ChatMessage[],
    availableTokens: number,
  ): Promise<{ messages: ChatMessage[]; removedThinkingBlocks: number }> {
    const summaryModelUri = this.config.contextManagement?.summaryModel ?? modelUri;
    const cache = await this.loadAskSummary(agentName);
    // A cached summary covers one exact prefix. Its tail may grow, but it may
    // never slide forward past that boundary without a new summary call.
    if (
      cache &&
      cache.sourceSummary === this.sessionSummary &&
      cache.summaryModelUri === summaryModelUri &&
      cache.coveredCount <= history.length &&
      cache.prefixHash === summaryPrefixHash(history, cache.coveredCount)
    ) {
      const summaryMsg = summaryContextMessage(cache.summary);
      const summaryTokens = estimateTokens(summarizeModelInput(summaryMsg.content)) + 4;
      const tail = history.slice(cache.coveredCount);
      const tailTokens = estimateMessagesTokens(tail).tokens;
      if (
        summaryTokens + tailTokens <= availableTokens &&
        (tail.length === 0 || tail[0].role === 'user')
      ) {
        let removedThinkingBlocks = 0;
        const projected = tail.map((message, index) => {
          if (cache.coveredCount + index >= cache.invalidatedThinkingThrough) return message;
          removedThinkingBlocks += anthropicThinkingBlockCount(message);
          return withoutAnthropicThinking(message);
        });
        return { messages: [summaryMsg, ...projected], removedThinkingBlocks };
      }
    }

    // No cache or cache insufficient — generate a new summary
    // Find the split: keep as many recent messages as possible
    let recentTokens = 0;
    let splitIdx = history.length;
    const targetRecent = Math.floor(availableTokens * 0.6); // 60% for recent messages

    for (let i = history.length - 1; i >= 0; i--) {
      const msgTokens = estimateTokens(summarizeModelInput(history[i].content)) + 4;
      if (recentTokens + msgTokens > targetRecent) break;
      recentTokens += msgTokens;
      splitIdx = i;
    }

    // Anchor the retained tail on a user turn so the request opens the way
    // every provider documents (see nextUserTurn). `sessionHistory` does not
    // alternate, so the index the budget loop stopped at is frequently an
    // assistant message. Three cases, all of which must end user-first:
    const anchored = nextUserTurn(history, splitIdx);
    if (anchored !== undefined) {
      // Part of the history fits and that window contains a user turn. Shrink
      // forward to it, which keeps the tail inside the budget just computed.
      splitIdx = anchored;
    } else if (splitIdx === history.length && history.length > 1) {
      // Nothing fit at all — the fixed overhead (system prompt, tool defs,
      // reserve) meets or exceeds maxContext. Summarizing everything away
      // would leave no verbatim recent context, so retain the most recent
      // exchange anyway, anchored on the newest user turn that still leaves
      // something to summarize. This is the one case that may exceed the
      // budget, deliberately. Index 0 is excluded: anchoring there would leave
      // nothing to summarize and return the history unchanged, forwarding
      // content already judged not to fit and skipping the media-placeholder
      // pass.
      for (let i = history.length - 1; i > 0; i--) {
        if (history[i].role === 'user') {
          splitIdx = i;
          break;
        }
      }
    } else {
      // A window fits but holds no user turn (an all-assistant tail, normal
      // after several asks). Summarize the whole history: valid and within
      // budget, since this ask's own input is appended separately as the user
      // turn.
      splitIdx = history.length;
    }

    // If only the durable summary made the request overflow, fold it together
    // with the history. Returning raw history here would silently omit it.
    if (splitIdx === 0 && this.sessionSummary) splitIdx = history.length;
    if (splitIdx === 0) return { messages: history, removedThinkingBlocks: 0 };

    const oldMessages = history.slice(0, splitIdx);

    // Summarize old messages using the configured summary model or the same model
    const configuredSummaryModelUri = this.config.contextManagement?.summaryModel;
    let summaryProvider: Provider;
    let summaryModel: string;

    if (configuredSummaryModelUri) {
      const resolved = this.resolveProviderUri(configuredSummaryModelUri);
      summaryProvider = resolved.provider;
      summaryModel = resolved.model;
    } else {
      summaryProvider = provider;
      summaryModel = model;
    }

    const summaryPrompt = buildSummaryPrompt(oldMessages, this.sessionSummary);
    const summaryStart = Date.now();
    // Turn 0: the summary runs before, and outside, the ask's 1-indexed tool
    // loop, so its call pair never shares a turn number with a loop call.
    this.emitEvent({
      type: 'agent_call_start',
      agent: agentName,
      model: summaryModelUri,
      turn: 0,
      data: {
        purpose: 'summary',
        prompt: summaryPrompt,
        system: SUMMARY_SYSTEM_PROMPT,
        params: { maxTokens: SUMMARY_MAX_TOKENS },
        turn: 0,
      },
    });

    let summaryResponse: ProviderResponse;
    try {
      this.currentSignal?.throwIfAborted();
      const askFrame = askStorage.getStore();
      setCaptureTurn({
        executionId: this.executionId,
        ...(this.workflowName !== undefined ? { workflow: this.workflowName } : {}),
        agent: agentName,
        ...(askFrame?.depth !== undefined ? { depth: askFrame.depth } : {}),
        ...(askFrame?.askId !== undefined ? { askId: askFrame.askId } : {}),
        ...(askFrame?.parentAskId !== undefined ? { parentAskId: askFrame.parentAskId } : {}),
        ...(typeof this.metadata.sessionId === 'string' && this.metadata.sessionId.length > 0
          ? { sessionId: this.metadata.sessionId }
          : {}),
        purpose: 'summary',
        turn: 0,
      });
      summaryResponse = await requestSummary(summaryProvider, {
        model: summaryModel,
        prompt: summaryPrompt,
        signal: this.currentSignal,
      });
    } catch (error) {
      const providerError = error instanceof ProviderError ? error : undefined;
      this.emitEvent({
        type: 'agent_call_end',
        agent: agentName,
        model: summaryModelUri,
        duration: Date.now() - summaryStart,
        ...(providerError?.timing ? { timing: providerError.timing } : {}),
        ...(isPossiblyBilled(error) ? { unpriced: true } : {}),
        data: {
          purpose: 'summary',
          response: '',
          turn: 0,
          // Provider errors may echo the summarized history, so the event
          // uses a fixed projection even when trace redaction is disabled.
          error: 'Context-management summary call failed',
          ...(providerError
            ? { status: providerError.status, retryable: providerError.retryable }
            : {}),
        },
      });
      throw error;
    }

    // Accounting has already settled via the scoped provider facade. This
    // leaf feeds the ask/event rollup; the separate budget rail needs one
    // charge. Unknown-cost completed work remains an explicit lower bound.
    if (isUsableCost(summaryResponse.cost)) this._accumulateBudgetCost(summaryResponse.cost);
    this.emitEvent({
      type: 'agent_call_end',
      agent: agentName,
      model: summaryModelUri,
      cost: summaryResponse.cost,
      ...(!isUsableCost(summaryResponse.cost) ? { unpriced: true } : {}),
      tokens: summaryResponse.usage
        ? {
            input: summaryResponse.usage.prompt_tokens,
            output: summaryResponse.usage.completion_tokens,
            reasoning: summaryResponse.usage.reasoning_tokens,
            cached: summaryResponse.usage.cached_tokens,
            cacheWrite: summaryResponse.usage.cache_write_tokens,
          }
        : undefined,
      duration: Date.now() - summaryStart,
      ...(summaryResponse.timing ? { timing: summaryResponse.timing } : {}),
      data: { purpose: 'summary', response: summaryResponse.content, turn: 0 },
    });

    // An unhashable prefix (cyclic custom metadata) cannot prove a later
    // match, so it is simply not cached and the next ask regenerates.
    const prefixHash = summaryPrefixHash(history, splitIdx);
    if (prefixHash) {
      await this.saveAskSummary(agentName, {
        summary: summaryResponse.content,
        coveredCount: splitIdx,
        prefixHash,
        ...(this.sessionSummary !== undefined ? { sourceSummary: this.sessionSummary } : {}),
        summaryModelUri,
        invalidatedThinkingThrough: history.length,
      });
    }

    const tail = history.slice(splitIdx);
    return {
      messages: [
        summaryContextMessage(summaryResponse.content),
        ...tail.map(withoutAnthropicThinking),
      ],
      removedThinkingBlocks: tail.reduce(
        (count, message) => count + anthropicThinkingBlockCount(message),
        0,
      ),
    };
  }

  // ── ctx.checkpoint() ────────────────────────────────────────────────

  /**
   * Execute a function with checkpoint-replay semantics.
   *
   * On first execution, runs `fn()`, saves the result under `name`, and
   * returns it. A later evaluation in the same explicit execution scope
   * returns the saved result without re-executing. Axl does not restart or
   * resume workflow continuations across processes.
   *
   * `name` must be a stable, caller-supplied identifier — the same call
   * site MUST pass the same name across evaluations of the same execution for
   * replay to work. Names are scoped to a single execution and must be
   * unique within it; reusing a name (e.g. inside a loop) gives
   * last-write-wins behavior. For loops, compose names from the iterator:
   * `ctx.checkpoint(`process-${id}`, fn)`.
   *
   * Names starting with `__auto/` are reserved for runtime-internal
   * auto-checkpointing of `ctx.ask` / spawn / race / parallel / map.
   */
  async checkpoint<T>(name: string, fn: () => Promise<T>): Promise<T> {
    // Defensive validation — checkpoint names are state-store keys, so
    // empty/whitespace-only names round-trip silently and create
    // hard-to-debug replay failures. The reserved-prefix check is
    // case-insensitive and trim-aware so accidentally constructed names
    // like '__AUTO/foo' or ' __auto/foo' don't sneak past.
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error('ctx.checkpoint name must be a non-empty string.');
    }
    if (name !== name.trim()) {
      throw new Error(
        `ctx.checkpoint name "${name}" has leading/trailing whitespace — trim before passing.`,
      );
    }
    if (name.toLowerCase().startsWith('__auto/')) {
      throw new Error(
        `ctx.checkpoint name "${name}" is reserved — names starting with "__auto/" (case-insensitive) are used by the runtime for ask/spawn/race/parallel/map auto-checkpointing.`,
      );
    }
    return this._checkpoint(name, fn, { saveRequired: true });
  }

  /**
   * Internal checkpoint implementation shared by both the public
   * `checkpoint(name, fn)` and the automatic checkpointing in
   * ask/spawn/race/parallel/map. Internal callers pass an `__auto/...`
   * name composed by `_autoCheckpointName`.
   *
   * `agent` is the originating agent for ask auto-checkpoints — passing
   * it explicitly stamps `event.agent` on the trace events even though
   * the emit fires before/after `fn()` (where the ask's ALS frame
   * either doesn't exist yet or has already torn down). Without this,
   * post-fn `checkpoint_save` rows show no agent in the trace UI.
   */
  private async _checkpoint<T>(
    name: string,
    fn: () => Promise<T>,
    options?: { agent?: string; saveRequired?: boolean },
  ): Promise<T> {
    // If no state store, just execute without persistence
    if (!this.stateStore) {
      return fn();
    }

    const agentStamp = options?.agent ? { agent: options.agent } : {};

    // Check for a saved checkpoint from a previous execution
    const stored = await this.stateStore.getCheckpoint(this.executionId, name);
    if (stored !== null) {
      const saved = readCheckpointValue(stored);
      this.emitEvent({
        type: 'checkpoint_replay',
        ...agentStamp,
        data: { name },
      });
      this.spanManager?.addEventToActiveSpan('axl.checkpoint.hit', { 'axl.checkpoint.name': name });
      return saved as T;
    }

    // Execute and save the result
    const result = await fn();

    // After one failed save, a replay re-runs that step, so a later step's saved
    // answer could derive from a result the replay no longer has. Saving nothing
    // further means a replay re-runs everything from the failure onward.
    if (!options?.saveRequired && this.autoCheckpointCounters.saveFailed) return result;

    try {
      await this.stateStore.saveCheckpoint(this.executionId, name, checkpointValueToSave(result));
    } catch (err) {
      if (options?.saveRequired) throw err;
      this.autoCheckpointCounters.saveFailed = true;
      // The automatic checkpoints around ctx.ask and friends only save work on
      // a later replay. Failing the run here would discard a model answer that
      // is already paid for, to protect a replay that might never happen.
      console.error(
        `[axl] Failed to save checkpoint "${name}" for executionId=${this.executionId}; ` +
          `a replay would run this step and later ones again: ${err instanceof Error ? err.message : String(err)}`,
      );
      return result;
    }

    this.emitEvent({
      type: 'checkpoint_save',
      ...agentStamp,
      data: { name },
    });
    this.spanManager?.addEventToActiveSpan('axl.checkpoint.miss', { 'axl.checkpoint.name': name });

    return result;
  }

  /** Generate a stable auto-checkpoint name for an internal primitive.
   *
   *  For `ctx.ask`, the originating agent is known and gets a per-agent
   *  counter — the resulting name reads as "orchestrator's first ask"
   *  (`__auto/orchestrator-agent/ask/0`) instead of a global ordinal.
   *  For `spawn` / `race` / `parallel` / `map`, no agent context is
   *  available (those wrap arbitrary fn callbacks), so the name uses
   *  the root counter: `__auto/spawn/0`, `__auto/race/3`, etc.
   *
   *  All counters live on a shared ref passed through `createChildContext`,
   *  so a tool handler's nested `ctx.ask()` (which runs in a child
   *  WorkflowContext) can never collide with the parent's auto-names in
   *  the state store. */
  private _autoCheckpointName(
    primitive: 'ask' | 'spawn' | 'race' | 'parallel' | 'map',
    agent?: string,
  ): string {
    const counters = this.autoCheckpointCounters;
    if (primitive === 'ask' && agent) {
      const n = counters.byAgent.get(agent) ?? 0;
      counters.byAgent.set(agent, n + 1);
      return `__auto/${agent}/ask/${n}`;
    }
    const n = counters.root++;
    return `__auto/${primitive}/${n}`;
  }

  // ── ctx.spawn() ───────────────────────────────────────────────────────

  async spawn<T>(
    n: number,
    fn: (index: number) => Promise<T>,
    options?: SpawnOptions,
  ): Promise<Result<T>[]> {
    return this._checkpoint(this._autoCheckpointName('spawn'), () => {
      if (this.spanManager) {
        return this.spanManager.withSpanAsync(
          'axl.ctx.spawn',
          {
            'axl.spawn.count': n,
            ...(options?.quorum != null ? { 'axl.spawn.quorum': options.quorum } : {}),
          },
          async (span) => {
            const results = await this._spawnImpl(n, fn, options);
            const completed = results.filter((r) => r !== undefined).length;
            const succeeded = results.filter((r) => r?.ok).length;
            span.setAttribute('axl.spawn.completed', completed);
            span.setAttribute('axl.spawn.succeeded', succeeded);
            span.setAttribute('axl.spawn.cancelled', n - completed);
            return results;
          },
        );
      }
      return this._spawnImpl(n, fn, options);
    });
  }

  private async _spawnImpl<T>(
    n: number,
    fn: (index: number) => Promise<T>,
    options?: SpawnOptions,
  ): Promise<Result<T>[]> {
    const results: Result<T>[] = [];
    let successCount = 0;
    const quorum = options?.quorum;

    if (quorum) {
      const controller = new AbortController();
      const parentSignal = this.currentSignal;
      const composedSignal = parentSignal
        ? AbortSignal.any([parentSignal, controller.signal])
        : controller.signal;

      return new Promise<Result<T>[]>((resolve, reject) => {
        let settled = false;
        let completedCount = 0;

        for (let i = 0; i < n; i++) {
          const index = i;
          // Run each branch in an AsyncLocalStorage context with the composed signal
          const p = signalStorage.run(composedSignal, () => fn(index));
          this._registerBranchDrain(p);

          p.then((value) => {
            if (settled) return;
            results[index] = { ok: true, value };
            successCount++;
            completedCount++;
            if (successCount >= quorum) {
              settled = true;
              controller.abort(); // Cancel remaining branches
              resolve(results);
            } else if (completedCount === n && successCount < quorum) {
              settled = true;
              reject(new QuorumNotMet(quorum, successCount, results));
            }
          }).catch((err) => {
            if (settled) return;
            // A stop (overflow, admission denial) or the cancellation of the scope
            // this spawn runs in is not a branch failure: reject with it and
            // cancel the siblings. Checked before the abort-shape test below,
            // since an outer abort can look exactly like our own quorum abort.
            if (isUnrecoverableError(err) || parentSignal?.aborted) {
              settled = true;
              controller.abort();
              reject(err);
              return;
            }
            // AbortErrors from our cancellation don't count as failures
            const isAbort = err instanceof DOMException && err.name === 'AbortError';
            if (isAbort) {
              completedCount++;
              if (completedCount === n && !settled && successCount < quorum) {
                settled = true;
                reject(new QuorumNotMet(quorum, successCount, results));
              }
              return;
            }
            results[index] = { ok: false, error: err instanceof Error ? err.message : String(err) };
            completedCount++;
            if (completedCount === n && successCount < quorum) {
              settled = true;
              reject(new QuorumNotMet(quorum, successCount, results));
            }
          });
        }
      });
    }

    // Default: run all, return all results
    const parentSignal = this.currentSignal;
    const promises = Array.from({ length: n }, (_, i) => {
      const run = () =>
        fn(i)
          .then((value): Result<T> => ({ ok: true, value }))
          .catch((err): Result<T> => {
            // Stops and outer cancellation reject the spawn; only branch
            // failures fold into `{ ok: false }` results.
            rethrowUnrecoverable(err);
            if (parentSignal?.aborted) throw err;
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          });
      // Propagate parent signal so budget hard_stop can cancel non-quorum spawns
      return parentSignal ? signalStorage.run(parentSignal, run) : run();
    });
    for (const promise of promises) this._registerBranchDrain(promise);

    return Promise.all(promises);
  }

  // ── ctx.vote() ────────────────────────────────────────────────────────

  vote<T>(results: Result<T>[], options: VoteOptions<T>): T | Promise<T> {
    if (this.spanManager) {
      return this.spanManager.withSpanAsync(
        'axl.ctx.vote',
        {
          'axl.vote.strategy': options.strategy,
          'axl.vote.candidates': results.filter((r) => r.ok).length,
        },
        async (span) => {
          const result = await this._voteImpl(results, options);
          span.setAttribute(
            'axl.vote.result',
            typeof result === 'object' ? JSON.stringify(result) : String(result),
          );
          return result;
        },
      );
    }
    return this._voteImpl(results, options);
  }

  private _voteImpl<T>(results: Result<T>[], options: VoteOptions<T>): T | Promise<T> {
    const successes = results
      .filter((r): r is Result<T> & { ok: true } => r.ok)
      .map((r) => r.value);

    if (successes.length === 0) {
      throw new NoConsensus('No successful results to vote on');
    }

    const { strategy, key, scorer, reducer } = options;

    if (scorer || (strategy === 'custom' && reducer)) {
      return this.asyncVote(successes, options);
    }

    switch (strategy) {
      case 'majority':
        return this.majorityVote(successes, key);
      case 'unanimous':
        return this.unanimousVote(successes, key);
      case 'highest':
        return this.numericVote(successes, key, 'highest');
      case 'lowest':
        return this.numericVote(successes, key, 'lowest');
      case 'mean':
        return this.meanVote(successes) as T;
      case 'median':
        return this.medianVote(successes) as T;
      case 'custom':
        if (reducer) return reducer(successes) as T;
        throw new NoConsensus('Custom strategy requires a reducer');
      default:
        throw new NoConsensus(`Unknown strategy: ${strategy}`);
    }
  }

  private async asyncVote<T>(successes: T[], options: VoteOptions<T>): Promise<T> {
    const { strategy, scorer, reducer } = options;

    if (strategy === 'custom' && reducer) {
      return reducer(successes);
    }

    if (scorer && (strategy === 'highest' || strategy === 'lowest')) {
      const scored = await Promise.all(
        successes.map(async (v) => ({ value: v, score: await scorer(v) })),
      );
      scored.sort((a, b) => (strategy === 'highest' ? b.score - a.score : a.score - b.score));
      return scored[0].value;
    }

    throw new NoConsensus(`Cannot use scorer with strategy "${strategy}"`);
  }

  private majorityVote<T>(values: T[], key?: string): T {
    const counts = new Map<string, { count: number; value: T }>();
    for (const v of values) {
      const k = key ? String((v as Record<string, unknown>)[key]) : JSON.stringify(v);
      const entry = counts.get(k);
      if (entry) entry.count++;
      else counts.set(k, { count: 1, value: v });
    }
    let best: { count: number; value: T } | undefined;
    for (const entry of counts.values()) {
      if (!best || entry.count > best.count) best = entry;
    }
    return best!.value;
  }

  private unanimousVote<T>(values: T[], key?: string): T {
    const first = key ? (values[0] as Record<string, unknown>)[key] : JSON.stringify(values[0]);
    for (let i = 1; i < values.length; i++) {
      const current = key ? (values[i] as Record<string, unknown>)[key] : JSON.stringify(values[i]);
      if (String(current) !== String(first)) {
        throw new NoConsensus('Unanimous vote failed: values differ');
      }
    }
    return values[0];
  }

  private numericVote<T>(values: T[], key: string | undefined, mode: 'highest' | 'lowest'): T {
    let best = values[0];
    let bestVal = key ? Number((values[0] as Record<string, unknown>)[key]) : Number(values[0]);
    for (let i = 1; i < values.length; i++) {
      const val = key ? Number((values[i] as Record<string, unknown>)[key]) : Number(values[i]);
      if (mode === 'highest' ? val > bestVal : val < bestVal) {
        best = values[i];
        bestVal = val;
      }
    }
    return best;
  }

  private meanVote(values: unknown[]): number {
    const nums = values.map(Number);
    return nums.reduce((a, b) => a + b, 0) / nums.length;
  }

  private medianVote(values: unknown[]): number {
    const sorted = values.map(Number).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  // ── ctx.verify() ──────────────────────────────────────────────────────

  async verify<T>(
    fn: (retry?: VerifyRetry<T>) => Promise<unknown>,
    schema: z.ZodType<T>,
    options?: VerifyOptions<T>,
  ): Promise<T> {
    const maxRetries = options?.retries ?? 3;
    let lastRetry: VerifyRetry<T> | undefined = undefined;
    // Retries and `fallback` recover from a bad output, not from the scope that
    // produced it being cancelled (a caller abort, a `hard_stop` budget, a race
    // or quorum that no longer needs this branch). Captured at entry: it is the
    // signal governing every attempt of this verify.
    const scopeSignal = this.currentSignal;

    // Emits exactly one `verify` trace event at each terminal point so consumers
    // can see the outcome (pass/fail) and the number of attempts used. Called
    // just before every return/throw below; no-op on `continue`.
    const emitVerifyOutcome = (passed: boolean, attempts: number, lastError?: string) => {
      this.emitEvent({
        type: 'verify',
        agent: undefined,
        data: {
          passed,
          attempts,
          ...(lastError ? { lastError } : {}),
        },
      });
    };

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let rawOutput: unknown;
      try {
        const result = await fn(lastRetry);
        rawOutput = result;
        const parsed = schema.parse(result) as T;

        // Post-schema business rule validation
        if (options?.validate) {
          let validateResult: ValidateResult;
          try {
            validateResult = await options.validate(parsed, { metadata: this.metadata });
          } catch (err) {
            rethrowUnrecoverable(err);
            if (scopeSignal?.aborted) throw err;
            const reason = err instanceof Error ? err.message : String(err);
            validateResult = { valid: false, reason: `Validator error: ${reason}` };
          }
          if (!validateResult.valid) {
            // No error to preserve here, so a cancellation surfaces as its reason.
            scopeSignal?.throwIfAborted();
            const errorMsg = validateResult.reason ?? 'Validation failed';
            lastRetry = { error: errorMsg, output: rawOutput, parsed };
            // The catch below owns the terminal event and `fallback` for a
            // ValidationError; handling them here too emitted two events.
            if (attempt === maxRetries) throw new ValidationError(parsed, errorMsg, maxRetries);
            continue;
          }
        }

        emitVerifyOutcome(true, attempt + 1);
        return parsed;
      } catch (err) {
        // Deliberately no `verify` event on these exits: the verify was
        // interrupted and reached no pass/fail verdict.
        rethrowUnrecoverable(err);
        if (scopeSignal?.aborted) throw err;
        if (err instanceof ValidationError) {
          // ValidationError from our own validate block or from fn (e.g., ctx.ask() validate
          // exhausted). Extract the parsed object so the next retry can repair it.
          // When fn() throws, rawOutput is undefined — fall back to the error's lastOutput.
          lastRetry = {
            error: err.reason,
            output: rawOutput ?? err.lastOutput,
            parsed: err.lastOutput as T,
          };
          if (attempt === maxRetries) {
            emitVerifyOutcome(false, attempt + 1, err.reason);
            if (options?.fallback !== undefined) return options.fallback;
            throw err;
          }
          continue;
        }

        // VerifyError from fn (e.g., ctx.ask() with schema exhausted retries, or nested
        // ctx.verify()). Extract lastOutput so fn can attempt repair — output is the raw
        // LLM response that failed parsing, parsed stays undefined.
        if (err instanceof VerifyError) {
          lastRetry = { error: err.message, output: rawOutput ?? err.lastOutput };
          if (attempt === maxRetries) {
            emitVerifyOutcome(false, attempt + 1, err.message);
            if (options?.fallback !== undefined) return options.fallback;
            throw err;
          }
          continue;
        }

        const errorMsg =
          err instanceof ZodError ? err.message : err instanceof Error ? err.message : String(err);
        lastRetry = { error: errorMsg, output: rawOutput };

        if (attempt === maxRetries) {
          emitVerifyOutcome(false, attempt + 1, errorMsg);
          if (options?.fallback !== undefined) return options.fallback;
          const zodErr =
            err instanceof ZodError
              ? err
              : new ZodError([{ code: 'custom', path: [], message: errorMsg }]);
          throw new VerifyError(rawOutput, zodErr, maxRetries);
        }
      }
    }

    emitVerifyOutcome(false, maxRetries + 1, lastRetry?.error ?? 'Verify failed');
    if (options?.fallback !== undefined) return options.fallback;
    throw new VerifyError(
      lastRetry?.output,
      new ZodError([{ code: 'custom', path: [], message: 'Verify failed' }]),
      maxRetries,
    );
  }

  // ── ctx.budget() ──────────────────────────────────────────────────────

  async budget<T>(options: BudgetOptions, fn: () => Promise<T>): Promise<BudgetResult<T>> {
    const limit = parseCost(options.cost);
    const policy = options.onExceed ?? 'finish_and_stop';

    const parentBudget = this.budgetContext;
    const controller = policy === 'hard_stop' ? new AbortController() : undefined;
    const parentSignal = this.currentSignal;

    const budgetSignal = controller
      ? parentSignal
        ? AbortSignal.any([parentSignal, controller.signal])
        : controller.signal
      : undefined;

    this.budgetContext = {
      totalCost: 0,
      limit,
      exceeded: false,
      policy,
      abortController: controller,
      unpriced: false,
      unpricedCount: 0,
      unpricedWarned: false,
    };

    const executeBudget = async (): Promise<BudgetResult<T>> => {
      try {
        // Run fn in an AsyncLocalStorage context with the budget signal
        const value = budgetSignal ? await signalStorage.run(budgetSignal, fn) : await fn();
        const totalCost = this.budgetContext!.totalCost;
        const exceeded = this.budgetContext!.exceeded;
        const unpriced = this.budgetContext!.unpriced;
        return { value, budgetExceeded: exceeded, totalCost, unpriced };
      } catch (err) {
        // A denial or overflow is a stop that outranks this budget's own.
        rethrowUnrecoverable(err);
        // The scope this budget runs in was cancelled: that is not a budget
        // stop, even if the budget also happens to be exceeded.
        if (parentSignal?.aborted) throw err;
        // Covers every hard_stop abort of our own: `_accumulateBudgetCost` marks
        // the budget exceeded before it aborts `controller`, so an AbortError
        // arriving while not exceeded can only come from an outer scope.
        if (this.budgetContext!.exceeded) {
          return {
            value: null,
            budgetExceeded: true,
            totalCost: this.budgetContext!.totalCost,
            unpriced: this.budgetContext!.unpriced,
          };
        }
        throw err;
      } finally {
        // Roll nested spend AND the unpriced lower-bound flag up to the parent budget:
        // if an inner block spent unmeasured money, the parent's total is a lower bound too.
        if (parentBudget) {
          parentBudget.totalCost += this.budgetContext!.totalCost;
          if (this.budgetContext!.unpriced) {
            parentBudget.unpriced = true;
            parentBudget.unpricedCount += this.budgetContext!.unpricedCount;
          }
        }
        this.budgetContext = parentBudget;
      }
    };

    if (this.spanManager) {
      return this.spanManager.withSpanAsync(
        'axl.ctx.budget',
        {
          'axl.budget.limit': limit,
          'axl.budget.policy': policy,
        },
        async (span) => {
          const result = await executeBudget();
          span.setAttribute('axl.budget.totalCost', result.totalCost);
          span.setAttribute('axl.budget.exceeded', result.budgetExceeded);
          return result;
        },
      );
    }

    return executeBudget();
  }

  /**
   * Get the current budget status, or null if not inside a budget block. Inside
   * nested budgets this reflects the **innermost active** block (the nested block's
   * `finally` restores the parent before control returns to it).
   *
   * `unpriced` is true when this block ran a model with no usable cost (unpriced /
   * pricing-table miss): `spent` is then a LOWER BOUND and `remaining` an upper bound —
   * the limit cannot be enforced on the unmeasured spend. See {@link BudgetResult.unpriced}.
   */
  getBudgetStatus(): {
    spent: number;
    limit: number;
    remaining: number;
    unpriced: boolean;
  } | null {
    if (!this.budgetContext) return null;
    return {
      spent: this.budgetContext.totalCost,
      limit: this.budgetContext.limit,
      remaining: Math.max(0, this.budgetContext.limit - this.budgetContext.totalCost),
      unpriced: this.budgetContext.unpriced,
    };
  }

  // ── ctx.race() ────────────────────────────────────────────────────────

  async race<T>(fns: Array<() => Promise<T>>, options?: RaceOptions<T>): Promise<T> {
    return this._checkpoint(this._autoCheckpointName('race'), () => {
      if (this.spanManager) {
        return this.spanManager.withSpanAsync(
          'axl.ctx.race',
          {
            'axl.race.participants': fns.length,
          },
          async (span) => {
            let winnerIndex = -1;
            const wrappedFns = fns.map((fn, i) => async () => {
              const result = await fn();
              winnerIndex = i;
              return result;
            });
            const result = await this._raceImpl(wrappedFns, options);
            span.setAttribute('axl.race.resolved', true);
            span.setAttribute('axl.race.winner', winnerIndex);
            return result;
          },
        );
      }
      return this._raceImpl(fns, options);
    });
  }

  private async _raceImpl<T>(fns: Array<() => Promise<T>>, options?: RaceOptions<T>): Promise<T> {
    const controller = new AbortController();
    let lastError: Error | undefined;
    const schema = options?.schema as z.ZodType | undefined;

    const parentSignal = this.currentSignal;
    const composedSignal = parentSignal
      ? AbortSignal.any([parentSignal, controller.signal])
      : controller.signal;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let remaining = fns.length;

      for (const fn of fns) {
        // Run each branch in an AsyncLocalStorage context with the composed signal.
        // This ensures the signal persists through all awaits in the branch.
        const p = signalStorage.run(composedSignal, fn);
        this._registerBranchDrain(p);

        const continuation = p
          .then(async (value) => {
            if (settled) return;
            // If a schema is provided, validate the result.
            // Invalid results are discarded and the race continues.
            if (schema) {
              const parsed = schema.safeParse(value);
              if (!parsed.success) {
                remaining--;
                lastError = new Error(`Schema validation failed: ${parsed.error.message}`);
                if (remaining === 0 && !settled) {
                  settled = true;
                  reject(lastError);
                }
                return;
              }
              // Post-schema business rule validation — invalid results discarded like schema failures
              if (options?.validate) {
                try {
                  const validateResult = await options.validate(parsed.data as T, {
                    metadata: this.metadata,
                  });
                  if (!validateResult.valid) {
                    remaining--;
                    lastError = new Error(
                      `Validation failed: ${validateResult.reason ?? 'Validation failed'}`,
                    );
                    if (remaining === 0 && !settled) {
                      settled = true;
                      reject(lastError);
                    }
                    return;
                  }
                } catch (err) {
                  // Rejects the continuation; the catch below settles the race.
                  rethrowUnrecoverable(err);
                  if (parentSignal?.aborted) throw err;
                  remaining--;
                  lastError =
                    err instanceof Error ? err : new Error(`Validator error: ${String(err)}`);
                  if (remaining === 0 && !settled) {
                    settled = true;
                    reject(lastError);
                  }
                  return;
                }
              }
              if (settled) return; // another branch may have won during async validate
              settled = true;
              controller.abort();
              resolve(parsed.data as T);
              return;
            }
            settled = true;
            controller.abort(); // Cancel losing branches
            resolve(value);
          })
          .catch((err) => {
            if (isUnrecoverableError(err)) {
              if (!settled) {
                settled = true;
                controller.abort();
                reject(err);
              }
              // Overflow must still reach the branch drain even after a winner.
              throw err;
            }
            if (settled) return;
            // The scope this race runs in was cancelled: that is the race's
            // outcome, not a lost branch. Checked by signal state because an
            // outer abort can have the same shape as our own loser abort.
            if (parentSignal?.aborted) {
              settled = true;
              controller.abort();
              reject(err);
              return;
            }
            // Ignore AbortErrors from our own cancellation
            if (err instanceof DOMException && err.name === 'AbortError') {
              remaining--;
              if (remaining === 0 && !settled) {
                settled = true;
                reject(lastError ?? new Error('All race branches were aborted'));
              }
              return;
            }
            remaining--;
            lastError = err instanceof Error ? err : new Error(String(err));
            if (remaining === 0 && !settled) {
              settled = true;
              reject(lastError);
            }
          });
        this._registerBranchDrain(continuation);
      }
    });
  }

  // ── ctx.parallel() ────────────────────────────────────────────────────

  async parallel<T extends unknown[]>(fns: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
    return this._checkpoint(
      this._autoCheckpointName('parallel'),
      () => Promise.all(fns.map((fn) => fn())) as Promise<T>,
    );
  }

  // ── ctx.map() ─────────────────────────────────────────────────────────

  async map<T, U>(
    items: T[],
    fn: (item: T, index: number) => Promise<U>,
    options?: MapOptions,
  ): Promise<Result<U>[]> {
    return this._checkpoint(this._autoCheckpointName('map'), () =>
      this._mapImpl(items, fn, options),
    );
  }

  private async _mapImpl<T, U>(
    items: T[],
    fn: (item: T, index: number) => Promise<U>,
    options?: MapOptions,
  ): Promise<Result<U>[]> {
    const concurrency = options?.concurrency ?? 5;
    const quorum = options?.quorum;
    const results: Result<U>[] = new Array(items.length);
    let nextIndex = 0;
    let successCount = 0;
    let completedCount = 0;
    let settled = false;

    const controller = quorum ? new AbortController() : undefined;
    const parentSignal = this.currentSignal;
    const mapSignal = controller
      ? parentSignal
        ? AbortSignal.any([parentSignal, controller.signal])
        : controller.signal
      : parentSignal;

    return new Promise<Result<U>[]>((resolve, reject) => {
      if (items.length === 0) {
        resolve([]);
        return;
      }

      const runNext = async () => {
        while (nextIndex < items.length && !settled) {
          const idx = nextIndex++;
          try {
            // Run each item in an AsyncLocalStorage context with the map signal
            const value = mapSignal
              ? await signalStorage.run(mapSignal, () => fn(items[idx], idx))
              : await fn(items[idx], idx);
            if (settled) return;
            results[idx] = { ok: true, value };
            successCount++;
          } catch (err) {
            if (isUnrecoverableError(err)) {
              settled = true;
              controller?.abort();
              reject(err);
              throw err;
            }
            if (settled) {
              return;
            }
            // The scope this map runs in was cancelled: reject rather than fold
            // it into a result. Checked by signal state, before the own-quorum
            // abort test, because the two can have the same shape.
            if (parentSignal?.aborted) {
              settled = true;
              controller?.abort();
              reject(err);
              return;
            }
            // Ignore AbortErrors from our own quorum cancellation
            if (
              err instanceof DOMException &&
              err.name === 'AbortError' &&
              controller?.signal.aborted
            ) {
              completedCount++;
              return;
            }
            results[idx] = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          completedCount++;

          if (quorum && successCount >= quorum) {
            settled = true;
            controller?.abort(); // Cancel remaining work
            resolve(results);
            return;
          }

          if (completedCount === items.length) {
            if (quorum && successCount < quorum) {
              reject(new QuorumNotMet(quorum, successCount, results));
            } else {
              resolve(results);
            }
            return;
          }
        }
      };

      const workers = Math.min(concurrency, items.length);
      for (let i = 0; i < workers; i++) {
        const worker = runNext();
        this._registerBranchDrain(worker);
        worker.catch((err) => {
          if (!settled) reject(err);
        });
      }
    });
  }

  // ── ctx.awaitHuman() ──────────────────────────────────────────────────

  async awaitHuman(options: AwaitHumanOptions): Promise<HumanDecision> {
    return pauseAskClocks(async () => {
      if (this.spanManager) {
        return await this.spanManager.withSpanAsync(
          'axl.ctx.awaitHuman',
          {
            'axl.awaitHuman.channel': options.channel,
          },
          async (span) => {
            const start = Date.now();
            const result = await this._awaitHumanImpl(options);
            span.setAttribute('axl.awaitHuman.wait_duration', Date.now() - start);
            span.setAttribute('axl.awaitHuman.approved', result.approved);
            return result;
          },
        );
      }
      return await this._awaitHumanImpl(options);
    });
  }

  private async _awaitHumanImpl(options: AwaitHumanOptions): Promise<HumanDecision> {
    const branchSignal = this.currentSignal;
    const awaitWithAbort = async <T>(promise: Promise<T>, signal = branchSignal): Promise<T> => {
      if (!signal) return promise;
      signal.throwIfAborted();
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          }),
        ]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    };

    if (this.awaitHumanHandler) {
      branchSignal?.throwIfAborted();
      // Emit `await_human` BEFORE invoking the handler so consumers see the
      // start/end pair regardless of which approval path is taken
      // (synchronous handler vs runtime-mediated pendingDecisions).
      this.emitEvent({
        type: 'await_human',
        data: { channel: options.channel, prompt: options.prompt },
      });
      branchSignal?.throwIfAborted();
      const decision = parseHumanDecision(
        await awaitWithAbort(Promise.resolve(this.awaitHumanHandler(options))),
      );
      this.emitEvent({
        type: 'await_human_resolved',
        data: { channel: options.channel, decision },
      });
      return decision;
    }

    if (!this.pendingDecisions) {
      throw new Error(
        'Tool requires approval but no approval handler is configured. ' +
          'Provide awaitHumanHandler to createContext() or use runtime.execute() with workflow infrastructure.',
      );
    }

    const existingClaim = this.awaitHumanClaims.get(this.executionId);
    if (existingClaim) {
      const error = new AxlError(
        'CONCURRENT_HUMAN_DECISION_UNSUPPORTED',
        `Execution "${this.executionId}" already has an active human decision. ` +
          'Concurrent awaitHuman calls require request-scoped decision identifiers.',
      );
      // Fail the already-pending sibling too so a rejected Promise.all does
      // not leave an unreachable persisted request and resolver behind.
      existingClaim.abort(error);
      throw error;
    }
    const claimController = new AbortController();
    this.awaitHumanClaims.set(this.executionId, claimController);
    const signal = branchSignal
      ? AbortSignal.any([branchSignal, claimController.signal])
      : claimController.signal;

    // Honor abort: without a signal listener, an `AbortError`-driven cancel
    // (e.g., `runtime.deleteExecution` on a mid-flight workflow) cleans up
    // the runtime's pendingDecisionResolvers map and the persisted decision
    // row but leaves the workflow Promise hanging forever — the
    // `pendingDecisions.set(id, resolve)` registration would just sit
    // there. Race the resolver Promise against the signal and clean up
    // either path's lingering registration in `finally`.
    let saveAttempted = false;
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    let markCleanupFinished!: () => void;
    const cleanupFinished = new Promise<void>((resolve) => {
      markCleanupFinished = resolve;
    });
    let resolveDecision!: (decision: HumanDecision) => void;
    let rejectDecision!: (error: unknown) => void;
    const decisionPromise = new Promise<HumanDecision>((resolve, reject) => {
      resolveDecision = resolve;
      rejectDecision = reject;
    });
    // Abort can fire while savePendingDecision is still awaited, before this
    // promise becomes the active await below. Keep that early rejection
    // handled without changing the later caller-visible rejection.
    void decisionPromise.catch(() => {});
    const registeredResolver: PendingDecisionResolver = {
      resolve: resolveDecision,
      ready,
      state: 'preparing',
      cancelled: false,
      cleanupFinished,
    };
    this.pendingDecisions.set(this.executionId, registeredResolver);
    const abortListener = () => {
      registeredResolver.cancelled = true;
      // Release polling resolvers immediately even if a custom store's save is
      // still blocked. Cancellation invalidates publication, so they must not
      // wait indefinitely for the normal audit-readiness path.
      markReady();
      rejectDecision(signal.reason);
    };
    signal.addEventListener('abort', abortListener, { once: true });
    let decision: HumanDecision;
    try {
      signal.throwIfAborted();
      if (this.stateStore) {
        // A store may durably write and then reject because its acknowledgement
        // was lost. Treat every attempted save as possibly committed and run
        // idempotent compensation on the failure path.
        saveAttempted = true;
        await this.stateStore.savePendingDecision(this.executionId, {
          executionId: this.executionId,
          channel: options.channel,
          prompt: options.prompt,
          metadata: options.metadata,
          createdAt: new Date().toISOString(),
        });
      }
      signal.throwIfAborted();

      // Publication order is deliberate: persistence first, then the
      // in-process resolver, then the externally observable audit event, then
      // release the readiness gate. Immediate trace listeners and store
      // pollers can claim early, but cannot mutate the store before the save
      // and audit publication have completed.
      this.emitEvent({
        type: 'await_human',
        data: { channel: options.channel, prompt: options.prompt },
      });
      registeredResolver.state = 'pending';
      markReady();
      decision = await decisionPromise;
    } catch (error) {
      if (registeredResolver.state === 'preparing') {
        registeredResolver.state = 'failed';
        markReady();
      }
      // A cancelled in-process continuation cannot consume a later decision.
      // If a public resolution already owns the durable mutation, wait for it
      // to finish: a successful write linearized first and needs no competing
      // denial; a failed write leaves compensation responsible for cleanup.
      let needsCompensation = saveAttempted;
      const inFlightResolution = registeredResolver.resolution;
      if (registeredResolver.state === 'resolving' && inFlightResolution) {
        needsCompensation = !(await inFlightResolution);
      } else if (registeredResolver.state === 'resolved') {
        needsCompensation = false;
      }

      // A save that wrote durably and then rejected is indistinguishable from
      // one that failed before writing. StateStore resolution is therefore an
      // idempotent compensation operation and is attempted in both cases.
      if (this.stateStore && needsCompensation) {
        try {
          await this.stateStore.resolveDecision(this.executionId, {
            approved: false,
            reason: 'Execution aborted while awaiting approval',
          });
        } catch (cleanupError) {
          if (error instanceof Error && Object.isExtensible(error)) {
            Object.defineProperty(error, 'cleanupError', {
              configurable: true,
              enumerable: false,
              value: cleanupError,
            });
          }
          try {
            this._onDecisionCleanupFailed?.({
              executionId: this.executionId,
              ...(this.workflowName ? { workflow: this.workflowName } : {}),
              operation: 'resolveDecision_compensation',
              error: cleanupError,
            });
          } catch (observerError) {
            // Operational observation must never replace the original workflow
            // failure. Surface a faulty listener out of band and keep unwinding
            // with the error that triggered compensation.
            console.error(
              '[axl] decision_cleanup_failed listener threw; workflow outcome unchanged:',
              observerError instanceof Error ? observerError.message : String(observerError),
            );
          }
        }
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', abortListener);
      if (this.pendingDecisions!.get(this.executionId) === registeredResolver) {
        this.pendingDecisions!.delete(this.executionId);
      }
      if (this.awaitHumanClaims.get(this.executionId) === claimController) {
        this.awaitHumanClaims.delete(this.executionId);
      }
      markCleanupFinished();
    }

    // Mirror the synchronous-handler path — emit `await_human_resolved` so
    // every `await_human` has a paired terminal event regardless of whether
    // the decision came in-process or via runtime.resolveDecision.
    this.emitEvent({
      type: 'await_human_resolved',
      data: { channel: options.channel, decision },
    });

    return decision;
  }

  /**
   * Compose an `AbortSignal` for a memory operation's underlying embedder
   * fetch. Combines the parent context signal (user cancellation,
   * `runtime.execute({ signal })`) with the budget hard_stop abort so
   * that either cause correctly aborts an in-flight embed call.
   *
   * Returns `undefined` if there's nothing to cancel on — the embedder
   * runs without a signal in that case, matching its prior behavior.
   *
   * @internal
   */
  private _composeMemorySignal(): AbortSignal | undefined {
    const budgetSignal = this.budgetContext?.abortController?.signal;
    if (this.signal && budgetSignal) return AbortSignal.any([this.signal, budgetSignal]);
    return this.signal ?? budgetSignal;
  }

  /**
   * Accumulate a cost amount into the active `budgetContext` and trip the
   * `exceeded` flag if we've crossed the limit. On `hard_stop` policy,
   * also fires the abort controller so in-flight operations cancel.
   *
   * Called from every code path that spends money: the `agent_call` loop,
   * semantic memory operations (`ctx.remember({embed:true})`, `ctx.recall({query})`),
   * and any future cost-emitting primitive. Centralizing the logic here
   * means `ctx.budget({ limit, policy })` accurately enforces the limit
   * across ALL cost sources — not just agent calls.
   *
   * @internal
   */
  private _accumulateBudgetCost(amount: number): void {
    if (!this.budgetContext) return;
    if (!Number.isFinite(amount) || amount <= 0) return;
    this.budgetContext.totalCost += amount;
    if (this.budgetContext.totalCost >= this.budgetContext.limit) {
      this.budgetContext.exceeded = true;
      // hard_stop: abort current in-flight operations immediately
      if (this.budgetContext.policy === 'hard_stop' && this.budgetContext.abortController) {
        this.budgetContext.abortController.abort();
      }
    }
  }

  // ── workflow lifecycle trace emission ──────────────────────────────────
  //
  // These are called by the runtime at execution boundaries. They emit
  // first-class `workflow_start` / `workflow_end` trace events instead of
  // the previous `ctx.log('workflow_start', ...)` indirection — so consumers
  // that narrow via `event.type === 'workflow_start'` actually see them.
  // Internal: the runtime is the only caller, user workflows never call these.

  /** @internal — idempotent; no-ops on second+ call within one ctx. */
  _emitWorkflowStart(input: unknown): void {
    if (this.workflowLifecycleState.startEmitted) return;
    this.workflowLifecycleState.startEmitted = true;
    this.emitEvent({
      type: 'workflow_start',
      workflow: this.workflowName,
      data: { input },
    });
  }

  /** @internal — idempotent; no-ops on second+ call within one ctx.
   *  Protects against the post-emit-side-effect double-fire (reviewer
   *  bug B1): `runtime.execute()` / `runtime.stream()` emit
   *  `workflow_end(completed)`, then call `deleteCheckpoints` /
   *  `persistExecution`. If either throws, the outer catch would
   *  otherwise fire a second `workflow_end(failed)` with conflicting
   *  status. First-wins semantics: the completed event stands, the
   *  inner side-effect failure propagates as a normal thrown error. */
  _emitWorkflowEnd(info: {
    status: 'completed' | 'failed';
    duration: number;
    result?: unknown;
    error?: string;
    aborted?: boolean;
    observation?: ObservationStatus;
  }): void {
    if (this.workflowLifecycleState.endEmitted) return;
    this.workflowLifecycleState.endEmitted = true;
    this.emitEvent({
      type: 'workflow_end',
      workflow: this.workflowName,
      duration: info.duration,
      data: {
        status: info.status,
        duration: info.duration,
        ...(info.result !== undefined ? { result: info.result } : {}),
        ...(info.error !== undefined ? { error: info.error } : {}),
        ...(info.aborted ? { aborted: true } : {}),
        ...(info.observation ? { observation: info.observation } : {}),
      },
    });
  }

  // ── ctx.log() ─────────────────────────────────────────────────────────

  log(event: string, data?: unknown): void {
    this.emitEvent({
      type: 'log',
      data: {
        event,
        ...(data && typeof data === 'object'
          ? (data as Record<string, unknown>)
          : data !== undefined
            ? { value: data }
            : {}),
      },
    });

    // Forward log events to the active OTel span
    if (this.spanManager) {
      const attrs: Record<string, string | number | boolean> = { 'axl.log.event': event };
      if (data !== undefined && typeof data === 'object' && data !== null) {
        for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            attrs[`axl.log.${k}`] = v;
          }
        }
      }
      this.spanManager.addEventToActiveSpan('axl.log', attrs);
    }
  }

  // -- ctx.remember() / ctx.recall() ----------------------------------------

  /**
   * Store a value in memory, scoped to the current session (default) or globally.
   * When a vector store is configured, the value is also embedded for semantic recall.
   */
  async remember(key: string, value: unknown, options?: RememberOptions): Promise<void> {
    if (!this.memoryManager) {
      throw new Error(
        'Memory is not configured. Provide a memoryManager in WorkflowContextInit or configure memory in AxlConfig.',
      );
    }
    if (!this.stateStore) {
      throw new Error('A state store is required for memory operations.');
    }
    // Budget gate: refuse to start a new memory op if the budget has
    // already been breached. Semantic remember hits a paid embedding API
    // and without this check a hard_stop budget only stopped the next
    // `ctx.ask()` call — memory writes could keep spending after the
    // limit. Mirrors the gate at the top of `ctx.ask()`.
    if (this.budgetContext?.exceeded) {
      const { limit, totalCost: spent, policy } = this.budgetContext;
      if (policy !== 'warn') {
        throw new BudgetExceededError(limit, spent, policy);
      }
    }
    const sessionId = this.metadata?.sessionId as string | undefined;
    const scope: 'session' | 'global' = options?.scope ?? (sessionId ? 'session' : 'global');
    // Operation-only audit trail — values are deliberately NOT traced because
    // they can be arbitrary user data. Emit on both success and failure so
    // compliance consumers can reconstruct the full audit history even when
    // the underlying store rejects the write.
    try {
      const memorySignal = this._composeMemorySignal();
      const { usage } = await this.memoryManager.remember(
        key,
        value,
        this.stateStore,
        sessionId,
        options,
        memorySignal,
      );
      // Budget attribution: embedder spend counts against `ctx.budget()`
      // the same way agent_call cost does. Without this, a RAG workload
      // with heavy semantic memory can silently breach a hard_stop
      // budget (memory cost was previously only flowing through the
      // trace-event rail for trackExecution, bypassing budgetContext).
      if (usage?.cost != null) {
        this._accumulateBudgetCost(usage.cost);
      }
      // Surface embedder cost at the AxlEvent top level so the
      // `trackExecution` listener picks it up automatically (it sums
      // `event.cost` across every event in scope, regardless of type).
      // Also mirror `usage.tokens` to top-level `tokens.input` so the
      // CostAggregator's early-return gate (`cost == null && !tokens`)
      // doesn't silently drop zero-cost-but-nonzero-token events from a
      // local embedder or an unknown-pricing model. Tokens live in
      // `tokens.input` because embedding APIs bill on input only.
      // `usage` is also nested into the event `data` for trace-explorer
      // visibility (debuggers see the full model/cost/tokens breakdown).
      this.emitEvent({
        type: 'memory_remember',
        ...(usage?.cost != null ? { cost: usage.cost } : {}),
        ...(usage?.tokens != null ? { tokens: { input: usage.tokens } } : {}),
        data: {
          key,
          scope,
          embed: options?.embed === true,
          ...(usage ? { usage } : {}),
        },
      });
    } catch (err) {
      // Recover cost attribution on the partial-failure path: if the
      // embedder call succeeded but a downstream step (vectorStore.upsert)
      // failed, `MemoryManager.remember` attaches the usage to the error
      // as a non-enumerable `axlEmbedUsage` property. The user has already
      // been billed for the embed — we owe them accurate cost tracking
      // even though the memory write ultimately failed (including budget
      // accounting, so a partial-failure RAG burst still counts against
      // a hard_stop budget).
      const partialUsage = (err as { axlEmbedUsage?: import('./memory/types.js').EmbedUsage })
        .axlEmbedUsage;
      if (partialUsage?.cost != null) {
        this._accumulateBudgetCost(partialUsage.cost);
      }
      this.emitEvent({
        type: 'memory_remember',
        ...(partialUsage?.cost != null ? { cost: partialUsage.cost } : {}),
        ...(partialUsage?.tokens != null ? { tokens: { input: partialUsage.tokens } } : {}),
        data: {
          key,
          scope,
          embed: options?.embed === true,
          ...(partialUsage ? { usage: partialUsage } : {}),
          error: err instanceof Error ? err.message : String(err),
        },
      });
      throw err;
    }
  }

  /**
   * Recall a value from memory by key, or perform semantic search if query option is provided.
   */
  async recall(key: string, options?: RecallOptions): Promise<unknown | VectorResult[] | null> {
    if (!this.memoryManager) {
      throw new Error(
        'Memory is not configured. Provide a memoryManager in WorkflowContextInit or configure memory in AxlConfig.',
      );
    }
    if (!this.stateStore) {
      throw new Error('A state store is required for memory operations.');
    }
    // Budget gate: refuse to start a new semantic recall if the budget
    // has already been breached. See ctx.remember for rationale.
    if (this.budgetContext?.exceeded) {
      const { limit, totalCost: spent, policy } = this.budgetContext;
      if (policy !== 'warn') {
        throw new BudgetExceededError(limit, spent, policy);
      }
    }
    const sessionId = this.metadata?.sessionId as string | undefined;
    const scope: 'session' | 'global' = options?.scope ?? (sessionId ? 'session' : 'global');
    const semantic = options?.query !== undefined;
    // Operation-only audit trail. Emit on both success and failure.
    try {
      const memorySignal = this._composeMemorySignal();
      const { data, usage } = await this.memoryManager.recall(
        key,
        this.stateStore,
        sessionId,
        options,
        memorySignal,
      );
      let hit: boolean;
      let resultCount: number | undefined;
      if (semantic) {
        resultCount = Array.isArray(data) ? data.length : 0;
        hit = resultCount > 0;
      } else {
        hit = data !== null && data !== undefined;
      }
      // Budget attribution: semantic recall embedder cost counts against
      // `ctx.budget()`. Heavy RAG read workloads could previously breach
      // a hard_stop budget silently — memory cost flowed through the trace
      // rail for trackExecution but bypassed budgetContext.
      if (usage?.cost != null) {
        this._accumulateBudgetCost(usage.cost);
      }
      // Surface embedder cost + tokens at the AxlEvent top level so
      // the `trackExecution` listener picks cost up and the CostAggregator's
      // early-return gate (`cost == null && !tokens`) doesn't silently
      // drop zero-cost-but-nonzero-token events. `usage` is also nested
      // into `data.usage` for trace inspection.
      this.emitEvent({
        type: 'memory_recall',
        ...(usage?.cost != null ? { cost: usage.cost } : {}),
        ...(usage?.tokens != null ? { tokens: { input: usage.tokens } } : {}),
        data: {
          key,
          scope,
          semantic,
          hit,
          ...(resultCount !== undefined ? { resultCount, count: resultCount } : {}),
          ...(usage ? { usage } : {}),
        },
      });
      return data;
    } catch (err) {
      this.emitEvent({
        type: 'memory_recall',
        data: {
          key,
          scope,
          semantic,
          hit: false,
          error: err instanceof Error ? err.message : String(err),
        },
      });
      throw err;
    }
  }

  /** Delete a memory entry by key. */
  async forget(key: string, options?: { scope?: 'session' | 'global' }): Promise<void> {
    if (!this.memoryManager) {
      throw new Error(
        'Memory is not configured. Provide a memoryManager in WorkflowContextInit or configure memory in AxlConfig.',
      );
    }
    if (!this.stateStore) {
      throw new Error('A state store is required for memory operations.');
    }
    const sessionId = this.metadata?.sessionId as string | undefined;
    const scope: 'session' | 'global' = options?.scope ?? (sessionId ? 'session' : 'global');
    try {
      await this.memoryManager.forget(key, this.stateStore, sessionId, options);
      this.emitEvent({
        type: 'memory_forget',
        data: { key, scope },
      });
    } catch (err) {
      this.emitEvent({
        type: 'memory_forget',
        data: {
          key,
          scope,
          error: err instanceof Error ? err.message : String(err),
        },
      });
      throw err;
    }
  }

  // ── ctx.delegate() ──────────────────────────────────────────────────

  /**
   * Select the best agent from a list of candidates and invoke it.
   * Creates a temporary router agent that uses handoffs to pick the right specialist.
   *
   * This is convenience sugar over creating a router agent with dynamic handoffs.
   * For full control over the router's behavior, create the router agent explicitly.
   *
   * @param agents - Candidate agents to choose from (at least 1)
   * @param prompt - The prompt to send to the selected agent
   * @param options - Optional: schema, routerModel, metadata, retries
   */
  async delegate<T = string>(
    agents: Agent[],
    prompt: ModelInput,
    options?: DelegateOptions<T>,
  ): Promise<T> {
    if (agents.length === 0) {
      throw new Error('ctx.delegate() requires at least one candidate agent');
    }

    // Validate no duplicate agent names — duplicates produce duplicate tool names
    // which violates LLM API contracts and makes the second agent unreachable.
    const names = new Set<string>();
    for (const a of agents) {
      if (names.has(a._name)) {
        throw new Error(
          `ctx.delegate() received duplicate agent name '${a._name}'. All candidate agents must have unique names.`,
        );
      }
      names.add(a._name);
    }

    if (agents.length === 1) {
      this.emitEvent({
        type: 'delegate',
        agent: agents[0]._name,
        data: {
          candidates: [agents[0]._name],
          selected: agents[0]._name,
          reason: 'single_candidate',
        },
      });
      return this.ask(agents[0], prompt, {
        schema: options?.schema,
        schemaPrompt: options?.schemaPrompt,
        nativeStructuredOutput: options?.nativeStructuredOutput,
        retries: options?.retries,
        metadata: options?.metadata,
        validate: options?.validate,
        validateRetries: options?.validateRetries,
        retryFeedback: options?.retryFeedback,
      });
    }

    // Resolve the router model: explicit option > first candidate's model
    const resolveCtx = options?.metadata
      ? { metadata: { ...this.metadata, ...options.metadata } }
      : { metadata: this.metadata };
    const routerModelUri = options?.routerModel ?? agents[0].resolveModel(resolveCtx);

    // Build handoff descriptors from candidates.
    // Use the agent's system prompt (truncated) as the handoff description
    // so the router LLM understands each candidate's capability.
    const handoffs = agents.map((a) => {
      let description: string;
      try {
        description = a.resolveSystem(resolveCtx).slice(0, 200);
      } catch {
        description = `Agent: ${a._name}`;
      }
      return { agent: a, description };
    });

    const routerSystem =
      'Route to the best agent for this task. Always hand off; never answer directly.';

    // Create a temporary router agent (inline to avoid circular import with agent.ts).
    // maxTurns: 2 allows one turn for the LLM to pick a handoff, plus one retry
    // if the first response is text instead of a tool call.
    const routerAgent: Agent = {
      _config: {
        model: routerModelUri,
        system: routerSystem,
        temperature: 0,
        handoffs,
        maxTurns: 2,
      },
      _name: '_delegate_router',
      ask: async () => {
        throw new Error('Direct invocation not supported on delegate router');
      },
      resolveModel: () => routerModelUri,
      resolveSystem: () => routerSystem,
    };

    this.emitEvent({
      type: 'delegate',
      agent: '_delegate_router',
      data: {
        candidates: agents.map((a) => a._name),
        routerModel: routerModelUri,
        reason: 'routed',
      },
    });

    const routerInput = options?.routerInput === 'text' ? inputText(prompt) : prompt;
    if (routerInput === '') {
      // A media-only input has no text projection; routing on an empty user
      // turn would be a blind pick (and some providers reject empty content).
      throw new InvalidModelInputError(
        "delegate routerInput 'text' requires at least one text part; the input is media-only — route on the full input or add a text part",
      );
    }
    (routerAgent as Agent & { _delegateOriginalInput?: ModelInput })._delegateOriginalInput =
      prompt;
    return this.ask(routerAgent, routerInput, {
      schema: options?.schema,
      schemaPrompt: options?.schemaPrompt,
      nativeStructuredOutput: options?.nativeStructuredOutput,
      retries: options?.retries,
      metadata: options?.metadata,
      validate: options?.validate,
      validateRetries: options?.validateRetries,
      retryFeedback: options?.retryFeedback,
    });
  }

  /**
   * Declare a paid unit of work Axl cannot observe — a third-party API called
   * from a tool, a vendor SDK, a scraper with per-request billing — so it joins
   * the run's accounting and its budget.
   *
   * Admission is checked BEFORE `fn` runs, so a closed budget refuses the call
   * with an `AdmissionDeniedError` instead of spending. The operation finalizes
   * on return, throw or abort; a cost reported before a later throw is kept.
   * Not reporting a cost marks the run's accounting `incomplete` with reason
   * `'external_unreported'` — silence is never read as free.
   *
   * The amount must be DISJOINT: nested `ctx.ask` and other Axl operations
   * account for themselves, so including them double-charges.
   *
   * ```ts
   * const rows = await ctx.withExternalOperation({ name: 'vendor-search' }, async (report) => {
   *   const res = await vendor.search(query);
   *   report.setCost(res.billedUsd);
   *   return res.rows;
   * });
   * ```
   */
  async withExternalOperation<T>(
    descriptor: ExternalOperationDescriptor,
    fn: (report: ExternalOperationReport) => Promise<T>,
  ): Promise<T> {
    return externalOperation(descriptor, fn);
  }

  /** Transcribe recorded audio through the dedicated transcription registry.
   * This operation never enters the chat history or chat-provider path. */
  async transcribe(request: TranscriptionRequest): Promise<Transcript> {
    const startedAt = Date.now();
    const transcriptionId = randomUUID();
    const signal = this.currentSignal;
    const rawAudio =
      request && typeof request === 'object' && 'audio' in request
        ? (request as { audio?: { type?: unknown; data?: unknown; mediaType?: unknown } }).audio
        : undefined;
    const source = rawAudio?.type;
    const requestedUri = typeof request?.model === 'string' ? request.model : undefined;
    const colon = requestedUri?.indexOf(':') ?? -1;
    const requestedProvider = colon > 0 ? requestedUri!.slice(0, colon) : undefined;
    const requestedModel =
      colon > 0 && colon < requestedUri!.length - 1 ? requestedUri!.slice(colon + 1) : undefined;
    const startAudio = {
      source: typeof source === 'string' ? source : 'unknown',
      ...(rawAudio?.data instanceof Uint8Array ? { bytes: rawAudio.data.byteLength } : {}),
      ...(typeof rawAudio?.mediaType === 'string' ? { mediaType: rawAudio.mediaType } : {}),
    };
    this.emitEvent({
      type: 'transcription_start',
      transcriptionId,
      model: requestedModel,
      data: {
        ...(requestedProvider ? { provider: requestedProvider } : {}),
        ...(requestedModel ? { model: requestedModel } : {}),
        audio: startAudio,
      },
    });
    let terminalEmitted = false;
    const emitTerminal = (partial: {
      model?: string;
      cost?: number;
      tokens?: { input?: number; output?: number };
      data: Record<string, unknown>;
    }) => {
      if (terminalEmitted) return;
      terminalEmitted = true;
      this.emitEvent({
        type: 'transcription_end',
        transcriptionId,
        model: partial.model,
        duration: Date.now() - startedAt,
        ...(partial.cost !== undefined ? { cost: partial.cost } : {}),
        ...(partial.tokens ? { tokens: partial.tokens } : {}),
        ...(partial.data.pricingStatus === 'unpriced' ? { unpriced: true } : {}),
        data: partial.data,
      });
    };
    const abortError = () =>
      new DOMException('The transcription operation was aborted', 'AbortError');
    const cleanupStatus = (value: unknown) =>
      value === 'not_required' || value === 'deleted' || value === 'failed' || value === 'timed_out'
        ? value
        : undefined;
    const safeProviderFailure = (error: unknown, provider: string, model: string) => {
      const details =
        error && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
      const accounting = normalizeTranscriptionAccounting(
        details?.usage,
        details?.pricingStatus ?? (isPossiblyBilled(error) ? 'unpriced' : undefined),
      );
      const cleanup = cleanupStatus(details?.cleanupStatus);
      const providerError = error instanceof ProviderError ? error : undefined;
      const diagnostics = providerError
        ? {
            status: providerError.status,
            retryable: providerError.retryable,
            ...(providerError.retryAfterMs !== undefined
              ? { retryAfterMs: providerError.retryAfterMs }
              : {}),
            ...(providerError.requestId ? { requestId: providerError.requestId } : {}),
          }
        : undefined;
      return {
        accounting,
        cleanup,
        diagnostics,
        error: new TranscriptionOperationError({
          provider,
          model,
          ...(accounting.usage ? { usage: accounting.usage } : {}),
          ...(accounting.pricingStatus ? { pricingStatus: accounting.pricingStatus } : {}),
          ...(cleanup ? { cleanupStatus: cleanup } : {}),
          ...(diagnostics ?? {}),
          cause: error,
        }),
      };
    };
    const terminalData = (
      status: 'completed' | 'failed' | 'aborted',
      provider: string | undefined,
      model: string | undefined,
      audio: Record<string, unknown> | undefined,
      accounting: ReturnType<typeof normalizeTranscriptionAccounting>,
      extras: Record<string, unknown> = {},
    ) => ({
      status,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(audio ? { audio } : {}),
      ...(accounting.usage ? { usage: accounting.usage } : {}),
      ...(accounting.pricingStatus ? { pricingStatus: accounting.pricingStatus } : {}),
      ...extras,
    });
    try {
      const normalized = normalizeTranscriptionRequest(request);
      const descriptor = {
        source: normalized.audio.type,
        ...(normalized.audio.type === 'bytes' ? { bytes: normalized.audio.data.byteLength } : {}),
        ...(normalized.audio.mediaType !== undefined
          ? { mediaType: normalized.audio.mediaType }
          : {}),
      };
      if (this.currentSignal?.aborted || signal?.aborted) {
        emitTerminal({
          model: requestedModel,
          data: terminalData('aborted', requestedProvider, requestedModel, descriptor, {
            hasWork: false,
          }),
        });
        throw abortError();
      }
      if (this.budgetContext?.exceeded) {
        const { limit, totalCost: spent, policy } = this.budgetContext;
        if (policy === 'warn') {
          this.emitEvent({
            type: 'log',
            data: { warning: 'Budget exceeded', limit, spent, policy },
          });
        } else {
          throw new BudgetExceededError(limit, spent, policy);
        }
      }
      if (!this.transcriptionProviderRegistry) {
        throw new InvalidTranscriptionInputError(
          'No transcription provider registry is configured',
        );
      }
      const resolved = this.transcriptionProviderRegistry.resolve(normalized.model, this.config);
      if (
        normalized.audio.type === 'provider-file' &&
        normalized.audio.provider !== resolved.providerName
      ) {
        throw new InvalidTranscriptionInputError(
          'Transcription provider-file source does not match the requested provider',
        );
      }
      const capabilities = resolved.provider.capabilities(resolved.model);
      if (!capabilities || !capabilities.sources.includes(normalized.audio.type)) {
        throw new InvalidTranscriptionInputError(
          'The requested transcription model does not support this audio source',
        );
      }
      if (normalized.timestamps && !capabilities.timestamps?.includes(normalized.timestamps)) {
        throw new InvalidTranscriptionInputError(
          'The requested transcription model does not support requested timestamps',
        );
      }
      if (normalized.diarization && !capabilities.diarization) {
        throw new InvalidTranscriptionInputError(
          'The requested transcription model does not support diarization',
        );
      }
      const providerRequest: TranscriptionProviderRequest = {
        ...normalized,
        model: resolved.model,
        ...(signal ? { signal } : {}),
      };
      // One `'transcription'` accounting operation around the adapter call.
      // Opening it checks admission, and its dispatch hook is made ambient so
      // the built-in transcription transports re-check the budget immediately
      // before each fetch attempt.
      const transcriptionOperation = openOperation({
        kind: 'transcription',
        model: resolved.model,
        provider: resolved.providerName,
      });
      let result;
      try {
        result = await (transcriptionOperation
          ? transcriptionOperation.run(() => resolved.provider.transcribe(providerRequest))
          : resolved.provider.transcribe(providerRequest));
      } catch (error) {
        // A budget stop is not a provider failure. Wrapping it in
        // `TranscriptionOperationError` would erase the caller's ability to
        // tell "we stopped spending" from "the vendor broke".
        if (isAdmissionDeniedError(error)) {
          transcriptionOperation?.settleFailure();
          throw error;
        }
        const failure = safeProviderFailure(error, resolved.providerName, resolved.model);
        transcriptionOperation?.settle({
          cost: failure.accounting.cost,
          provenance: 'adapter_reported',
          usage: transcriptionUsage(failure.accounting),
        });
        if (this.currentSignal?.aborted || signal?.aborted) {
          if (failure.accounting.cost !== undefined)
            this._accumulateBudgetCost(failure.accounting.cost);
          emitTerminal({
            model: resolved.model,
            ...(failure.accounting.cost !== undefined ? { cost: failure.accounting.cost } : {}),
            ...(failure.accounting.tokens ? { tokens: failure.accounting.tokens } : {}),
            data: terminalData(
              'aborted',
              resolved.providerName,
              resolved.model,
              descriptor,
              failure.accounting,
              ...(failure.cleanup ? [{ cleanupStatus: failure.cleanup }] : []),
            ),
          });
          throw abortError();
        }
        if (failure.accounting.cost !== undefined)
          this._accumulateBudgetCost(failure.accounting.cost);
        emitTerminal({
          model: resolved.model,
          ...(failure.accounting.cost !== undefined ? { cost: failure.accounting.cost } : {}),
          ...(failure.accounting.tokens ? { tokens: failure.accounting.tokens } : {}),
          data: terminalData(
            'failed',
            resolved.providerName,
            resolved.model,
            descriptor,
            failure.accounting,
            {
              error: 'Transcription operation failed',
              errorCode: failure.error.code,
              ...(failure.diagnostics ? { providerError: failure.diagnostics } : {}),
              ...(failure.cleanup ? { cleanupStatus: failure.cleanup } : {}),
            },
          ),
        });
        throw failure.error;
      }
      const accounting = normalizeTranscriptionAccounting(
        result.transcript?.usage,
        result.transcript?.pricingStatus,
      );
      transcriptionOperation?.settle({
        cost: accounting.cost,
        provenance: 'adapter_reported',
        usage: transcriptionUsage(accounting),
      });
      if (accounting.cost !== undefined) this._accumulateBudgetCost(accounting.cost);
      if (this.currentSignal?.aborted || signal?.aborted) {
        emitTerminal({
          model: resolved.model,
          ...(accounting.cost !== undefined ? { cost: accounting.cost } : {}),
          ...(accounting.tokens ? { tokens: accounting.tokens } : {}),
          data: terminalData(
            'aborted',
            resolved.providerName,
            resolved.model,
            descriptor,
            accounting,
            ...(cleanupStatus(result.cleanupStatus)
              ? [{ cleanupStatus: cleanupStatus(result.cleanupStatus)! }]
              : []),
          ),
        });
        throw abortError();
      }
      let transcript: Transcript;
      try {
        transcript = cloneTranscript(result.transcript);
      } catch (error) {
        const cleanup = cleanupStatus(result.cleanupStatus);
        const failure = new TranscriptionOperationError({
          provider: resolved.providerName,
          model: resolved.model,
          ...(accounting.usage ? { usage: accounting.usage } : {}),
          ...(accounting.pricingStatus ? { pricingStatus: accounting.pricingStatus } : {}),
          ...(cleanup ? { cleanupStatus: cleanup } : {}),
          cause: error,
        });
        emitTerminal({
          model: resolved.model,
          ...(accounting.cost !== undefined ? { cost: accounting.cost } : {}),
          ...(accounting.tokens ? { tokens: accounting.tokens } : {}),
          data: terminalData(
            'failed',
            resolved.providerName,
            resolved.model,
            descriptor,
            accounting,
            {
              error: 'Transcription operation failed',
              errorCode: 'TRANSCRIPTION_PROVIDER_ERROR',
              ...(cleanup ? { cleanupStatus: cleanup } : {}),
            },
          ),
        });
        throw failure;
      }
      emitTerminal({
        model: resolved.model,
        ...(accounting.cost !== undefined ? { cost: accounting.cost } : {}),
        ...(accounting.tokens ? { tokens: accounting.tokens } : {}),
        data: terminalData(
          'completed',
          resolved.providerName,
          resolved.model,
          descriptor,
          accounting,
          {
            text: transcript.text,
            ...(cleanupStatus(result.cleanupStatus)
              ? { cleanupStatus: cleanupStatus(result.cleanupStatus)! }
              : {}),
          },
        ),
      });
      return transcript;
    } catch (error) {
      if (!terminalEmitted) {
        const aborted = signal?.aborted || (error instanceof Error && error.name === 'AbortError');
        emitTerminal({
          model: requestedModel,
          data: terminalData(
            aborted ? 'aborted' : 'failed',
            requestedProvider,
            requestedModel,
            undefined,
            { hasWork: false },
            {
              error: aborted ? 'Transcription operation aborted' : 'Transcription operation failed',
            },
          ),
        });
      }
      throw error;
    }
  }

  // ── Private ───────────────────────────────────────────────────────────

  /**
   * Internal emitter input — intentionally loose so call sites don't need to
   * build a perfectly-narrowed discriminated-union member. The resulting
   * `AxlEvent` (exported type) remains strict, and TypeScript narrows it at
   * consumer sites via the `type` discriminator.
   */
  private emitEvent(partial: {
    type: AxlEvent['type'];
    workflow?: string;
    agent?: string;
    tool?: string;
    promptVersion?: string;
    model?: string;
    cost?: number;
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cached?: number;
      cacheWrite?: number;
    };
    duration?: number;
    data?: unknown;
    // Variant-specific fields are accepted as `unknown`-typed extras so
    // call sites don't need to build a perfectly-narrowed discriminated
    // union member. The final `as unknown as AxlEvent` cast at the bottom
    // of the function is the runtime contract — emit sites are
    // responsible for pairing `type` with the matching variant fields.
    [key: string]: unknown;
  }): void {
    if (this.workflowLifecycleState.endEmitted && partial.type !== 'workflow_end') return;
    // Redaction is now table-driven: `REDACTION_RULES` in `redaction.ts`
    // owns every per-variant scrub, applied below to the constructed
    // event via `redactEvent(...)`. The legacy if/else ladder that used
    // to live here was duplicated by Studio's `redactStreamEvent`; both
    // sites now consult the same rules so adding a new event variant
    // can't drift between layers. Per-variant scrub contracts live at
    // the rule definitions in `redaction.ts`.
    const data: unknown = partial.data;
    // `as unknown as AxlEvent`: the loose internal `partial` type can't be
    // narrowed to a single discriminated union member at compile time, but the
    // runtime invariant is maintained by the gate/emission call sites that
    // always pair `type` with matching `data`/`tool`/etc.
    //
    // NOTE on redaction: we deliberately do NOT scrub top-level `cost`,
    // `tokens`, or `duration` under `config.trace.redact`. They are numeric
    // observability metrics (non-PII) and are load-bearing — `trackExecution`'s
    // cost-aggregation listener and Studio's CostAggregator both read
    // `event.cost` / `event.tokens` directly, so zeroing them would silently
    // break cost totals when redaction is enabled. In strict compliance
    // environments where even aggregate spend is sensitive, callers should
    // filter these events out entirely via `onTrace` rather than mutate them.
    //
    // NOTE on `workflow`: every trace event gets stamped with the owning
    // workflow name automatically (if set on the context). Previously each
    // caller had to explicitly pass `workflow` in the partial, and only
    // `_emitWorkflowStart` / `_emitWorkflowEnd` did so — which meant
    // `event.workflow` was undefined on every other event type in production.
    // Studio's `CostData.byWorkflow.cost` was effectively always $0 as a
    // result (workflows appeared with execution counts but zero spend).
    // Auto-stamping here is the single-source-of-truth fix: callers can
    // still override via `partial.workflow` if needed (e.g. a child context
    // emitting on behalf of its parent), but the common case "just works".
    // Read the ALS frame for ask correlation. The step counter prefers the
    // ALS frame's `stepRef` (which is `this.stepRefRoot` for top-level
    // asks, or the parent's counter for nested asks). Out-of-ask events
    // (workflow_start, workflow_end, ad-hoc log) also use `stepRefRoot` so
    // every event from this WorkflowContext shares one monotonic counter.
    const frame = askStorage.getStore();
    const step = (frame?.stepRef ?? this.stepRefRoot).value++;
    // Per-frame ask cost rollup. Only count cost-bearing leaf events
    // emitted directly within this frame — nested asks have their own
    // frame and their own counter, and their own `ask_end` event will
    // surface their rollup. This keeps `ask_end.cost` honest per spec
    // decision 10. Uses `COST_BEARING_LEAF_TYPES` so the rollup stays
    // in lockstep with `eventCostContribution` / `isCostBearingLeaf` —
    // previously this was hardcoded to `agent_call_end | tool_call_end`
    // which silently dropped embedder cost (`memory_remember` /
    // `memory_recall`) from the per-ask rollup when `ctx.recall()` ran
    // inside an ask.
    const cost = (partial as { cost?: number }).cost;
    if ((COST_BEARING_LEAF_TYPES as readonly string[]).includes(partial.type as string)) {
      // Classify the leaf ONCE, then feed two independent accumulators: the per-ask
      // frame rollup (ALS-scoped) AND the budget rail (instance-scoped). A
      // cost-bearing leaf has unknown cost when it explicitly says so, or when
      // positive billable work has no usable price. The positive-work fallback
      // distinguishes an ordinary failed/no-usage call from an unpriced model.
      // Budget detection is NOT gated on
      // `frame`: a direct `ctx.budget(() => ctx.recall(...))` emits a cost-bearing
      // leaf with no ask frame, and the budget must still see it.
      // This is the canonical inline form of `isUnpricedLeaf` (event-utils):
      // it splits the two terms because the priced branch ALSO needs `usable`
      // to add to the rollup. The `isCostBearingLeaf` gate is the enclosing
      // `if`. Keep this in lockstep with `isUnpricedLeaf` — the runtime + Studio
      // aggregate via that helper, so a divergence here would desync the per-ask
      // flag from `ExecutionInfo.unpriced`.
      const usable = isUsableCost(cost);
      const unpriced =
        !usable &&
        ((partial as { unpriced?: boolean }).unpriced === true ||
          hasPositiveBillableWork(
            partial as {
              tokens?: {
                input?: number;
                output?: number;
                reasoning?: number;
                cached?: number;
                cacheWrite?: number;
              };
              data?: { usage?: { audioSeconds?: number; totalTokens?: number } };
            },
          ));
      if (frame) {
        if (usable) frame.askCost.value += cost;
        else if (unpriced) frame.askUnpriced = true;
      }
      if (unpriced && this.budgetContext) {
        // REPORT (not enforce): mark the budget's total as a lower bound. The
        // enforcement rail (`_accumulateBudgetCost`) never receives the unknown
        // component, so a cost limit / hard_stop still cannot trip on this spend.
        this.budgetContext.unpriced = true;
        this.budgetContext.unpricedCount += 1;
        // Warn only when there's an ENFORCEABLE (finite) cost limit the user might
        // wrongly trust — the runtime installs an ambient `Infinity` budget on every
        // execution, and warning "your cost limit is a lower bound" there is a lie
        // (no limit was set). The `unpriced` flag above is still recorded so
        // `ctx.totalCost` / `getBudgetStatus()` stay honest under the ambient budget.
        if (!this.budgetContext.unpricedWarned && Number.isFinite(this.budgetContext.limit)) {
          // Fail loud, once per block: a budget with a cost limit is silently
          // blind to unpriced spend. Synchronous check-and-set (no await) ⇒ no
          // interleaving under JS's cooperative single-threaded model.
          this.budgetContext.unpricedWarned = true;
          console.warn(
            "Budget honesty: unknown-cost work detected — this budget's cost limit is a " +
              'lower bound and is NOT enforced on unknown spend. ' +
              'See docs/observability.md#budget-honesty.',
          );
        }
      }
    }
    const event = {
      schemaVersion: 2,
      executionId: this.executionId,
      step,
      timestamp: Date.now(),
      ...(this.workflowName ? { workflow: this.workflowName } : {}),
      // Stamp ask correlation from ALS. Variants like `workflow_start` /
      // `workflow_end` and out-of-ask events (log/memory/checkpoint/await_human
      // when emitted at workflow scope) may legitimately have no frame —
      // they still get `depth: 0` so consumers can render them at root
      // level without having to guess. `askId`/`parentAskId`/`agent` stay
      // unset for non-ask-scoped events, matching the `Partial<AskScoped>`
      // shape on those union members.
      ...(frame
        ? {
            askId: frame.askId,
            ...(frame.parentAskId ? { parentAskId: frame.parentAskId } : {}),
            depth: frame.depth,
            ...(frame.agent ? { agent: frame.agent } : {}),
          }
        : { depth: 0 }),
      ...partial,
      data,
    } as unknown as AxlEvent;
    // Per-variant scrub via the shared `REDACTION_RULES` table — single
    // source of truth shared with Studio's `redactStreamEvent`. Applied
    // AFTER the event is constructed so cost-rail accumulation (above)
    // sees the unscrubbed numeric fields. Top-level numerics (`cost`,
    // `tokens`, `duration`) are preserved by every rule.
    const finalEvent = this.config.trace?.redact
      ? (redactHistoricalEvent(event) as AxlEvent)
      : event;
    // Isolate consumer bugs: a buggy onTrace handler must not crash the
    // workflow. Swallow and forward to console.error so the caller sees
    // the failure in ops but the workflow keeps running.
    //
    // Overflow handling: under `onOverflow: 'throw'`, both the wire
    // bus (AxlStream) and the ctx.events bus can throw
    // `EventStreamOverflowError`. We push to BOTH and DEFER the throw
    // until both have run, so a saturating wire-side bus doesn't deny
    // ctx.events consumers the same event (or vice versa). The
    // documented policy is "fail the workflow on overflow" — that
    // still happens, but consumers on the surviving channel see the
    // last event before the failure cascades. If both buses overflow
    // for the same event, the first one's error is kept (the second
    // is logged via console.error so it's still observable).
    let overflowErr: EventStreamOverflowError | undefined;
    if (this.onTrace) {
      try {
        this.onTrace(finalEvent);
      } catch (err) {
        if (isEventStreamOverflowError(err)) {
          overflowErr = err;
        } else {
          console.error(
            '[axl] onTrace handler threw; trace event dropped:',
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
    // Fan out to the `ctx.events` bus if any consumer subscribed. Read
    // `_busRef.current` on every call so a late `ctx.events` access
    // (after this child context already exists) is picked up here.
    const bus = this._busRef.current;
    if (bus) {
      try {
        bus._push(finalEvent);
      } catch (err) {
        if (isEventStreamOverflowError(err)) {
          if (!overflowErr) {
            overflowErr = err;
          } else {
            // Both buses overflowed on the same event. Keep the first
            // error (already preserves the failure-first semantic) but
            // log the second so operators investigating overflow see
            // both saturating sites.
            console.error(
              '[axl] ctx.events bus also overflowed for event "' +
                finalEvent.type +
                '"; first overflow already in flight:',
              err.message,
            );
          }
        } else {
          // _push catches listener exceptions internally (commit
          // bf17409). Anything reaching here is unexpected; log and
          // continue.
          console.error(
            '[axl] AxlEventBus._push threw unexpectedly:',
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
    // Auto-terminate the bus on workflow terminals so iterators resolve
    // with `done: true`, and remove the constructor's abort listener so
    // a long-lived signal reused across executions doesn't accumulate
    // listeners. Both run regardless of whether a bus was ever
    // allocated — the cleanup is for the listener on `this.signal`,
    // not the bus.
    if (finalEvent.type === 'workflow_end' || finalEvent.type === 'error') {
      bus?._finish();
      this.abortListenerCleanup?.();
    }
    if (overflowErr) throw overflowErr;
  }
}

/**
 * Stores report a missing checkpoint as `null`, so a result of `null` or
 * `undefined` saved as itself would read back as "nothing saved" and run its
 * step again on replay. JSON-backed stores can't write `undefined` at all. So
 * these two are saved as a marker instead. Every other value is saved as it
 * is, which keeps checkpoints readable across versions.
 */
const EMPTY_CHECKPOINT_KEY = '__axlEmptyCheckpoint';

function checkpointValueToSave(value: unknown): unknown {
  if (value === undefined) return { [EMPTY_CHECKPOINT_KEY]: 'undefined' };
  if (value === null) return { [EMPTY_CHECKPOINT_KEY]: 'null' };
  return value;
}

function readCheckpointValue(stored: unknown): unknown {
  if (typeof stored !== 'object' || stored === null || Object.keys(stored).length !== 1) {
    return stored;
  }
  const marker = (stored as Record<string, unknown>)[EMPTY_CHECKPOINT_KEY];
  if (marker === 'undefined') return undefined;
  if (marker === 'null') return null;
  return stored;
}
