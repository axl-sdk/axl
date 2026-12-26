import { tableEstimate } from './cost-provenance.js';
import type {
  EffortResolution,
  Provider,
  ChatOptions,
  ChatMessage,
  Effort,
  ProviderResponse,
  StreamChunk,
  ToolDefinition,
  ToolCallMessage,
  ProviderInputValidationRequest,
  ProviderInputValidationResult,
} from './types.js';
import type { CallTiming, ReasoningContextReset } from '../types.js';
import { resolveThinkingOptions, resolveApiKey, type ApiKeySource } from './types.js';
import { fetchWithRetry } from './retry.js';
import { CallTimingRecorder, withCallTiming, withChatTiming } from './call-timing.js';
import {
  ProviderError,
  buildProviderError,
  extractRequestId,
  markPossiblyBilled,
} from './errors.js';
import type { RateLimitConfig } from './rate-limiter.js';
import { ANTHROPIC_DEFAULT_BASE_URL } from './default-endpoints.js';
import { AdapterGovernors, type ScopeGovernor } from './governor-pool.js';
import { assertSafeProviderBaseUrl } from '../http-transport.js';
import type { InputContentPart, InputMediaSource } from '../input.js';
import { UnsupportedModelInputError, UnsupportedModelOptionError } from '../errors.js';
import { firstRichPart, type RichModality } from './rich-input.js';
import { anthropicFinishReason, reportedString } from './response-metadata.js';

function anthropicBase64(source: Extract<InputMediaSource, { type: 'bytes' | 'base64' }>): string {
  return source.type === 'base64'
    ? source.data
    : Buffer.from(source.data.buffer, source.data.byteOffset, source.data.byteLength).toString(
        'base64',
      );
}

function anthropicImageBlocks(
  parts: readonly InputContentPart[],
  model: string,
): AnthropicContentBlock[] {
  const blocks: AnthropicContentBlock[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'audio') {
      // Unreachable through the runtime gate and `validateInput`; a builder-level
      // guard keeps audio from silently rendering as an image block.
      throw new UnsupportedModelInputError({
        provider: 'anthropic',
        model,
        modality: 'audio',
        source: part.source.type,
        feature: 'audio input',
      });
    }
    if (part.type !== 'image') {
      // A future `InputContentPart` variant must fail loudly rather than fall
      // through to the image mapping below and be billed as a mislabelled block.
      const unmapped: never = part;
      throw new UnsupportedModelInputError({
        provider: 'anthropic',
        model,
        modality: (unmapped as { type: string }).type,
        feature: 'this input modality',
      });
    }
    const { source } = part;
    if (source.type === 'provider-file') {
      if (source.provider !== 'anthropic') {
        throw new UnsupportedModelInputError({
          provider: 'anthropic',
          model,
          modality: 'image',
          source: 'provider-file',
        });
      }
      blocks.push({ type: 'image', source: { type: 'file', file_id: source.reference } });
    } else if (source.type === 'url') {
      blocks.push({ type: 'image', source: { type: 'url', url: source.url } });
    } else {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: source.mediaType, data: anthropicBase64(source) },
      });
    }
    if (part.label) blocks.push({ type: 'text', text: `[Image: ${part.label}]` });
  }
  return blocks;
}

const ANTHROPIC_API_VERSION = '2023-06-01';
const ANTHROPIC_FILES_BETA = 'files-api-2025-04-14';
const ANTHROPIC_THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether the final request runs adaptive thinking: an explicit
 * `{ type: 'adaptive' }`, or no `thinking` on a model that thinks adaptively by
 * default. Anthropic accepts `block_binding` only under adaptive thinking.
 */
function isFinalThinkingAdaptive(
  capability: ClaudeCapability,
  body: Record<string, unknown>,
): boolean {
  const thinking = body.thinking;
  if (thinking === undefined) {
    return (
      capability.thinking === 'adaptive-default-on' || capability.thinking === 'adaptive-always-on'
    );
  }
  return isRecord(thinking) && thinking.type === 'adaptive';
}

const NATIVE_CLAUDE_EFFORTS: readonly unknown[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function isNativeClaudeEffort(value: unknown): value is Exclude<Effort, 'none'> {
  return NATIVE_CLAUDE_EFFORTS.includes(value);
}

function hasReplayedThinking(body: Record<string, unknown>): boolean {
  return (
    Array.isArray(body.messages) &&
    body.messages.some(
      (message: unknown) =>
        isRecord(message) &&
        Array.isArray(message.content) &&
        message.content.some(
          (block: unknown) =>
            isRecord(block) && (block.type === 'thinking' || block.type === 'redacted_thinking'),
        ),
    )
  );
}

function hasFinalFileImage(body: Record<string, unknown>): boolean {
  return (
    Array.isArray(body.messages) &&
    body.messages.some(
      (message: unknown) =>
        isRecord(message) &&
        Array.isArray(message.content) &&
        message.content.some(
          (block: unknown) =>
            isRecord(block) &&
            block.type === 'image' &&
            isRecord(block.source) &&
            block.source.type === 'file',
        ),
    )
  );
}

function normalizeThinkingDrops(value: unknown): ReasoningContextReset | undefined {
  if (!Array.isArray(value)) return undefined;
  const reasons: ReasoningContextReset['reasons'] = {};
  let droppedBlocks = 0;
  for (const entry of value) {
    if (!isRecord(entry) || entry.type !== 'thinking_dropped') continue;
    const reason =
      entry.reason === 'prefix_binding_mismatch' ||
      entry.reason === 'model_binding_mismatch' ||
      entry.reason === 'organization_binding_mismatch' ||
      entry.reason === 'end_user_binding_mismatch'
        ? entry.reason
        : 'other';
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    droppedBlocks++;
  }
  return droppedBlocks > 0 ? { droppedBlocks, reasons } : undefined;
}

function hasAnthropicProviderFileImage(messages: readonly ChatMessage[]): boolean {
  return messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some(
        (part) =>
          part.type === 'image' &&
          part.source.type === 'provider-file' &&
          part.source.provider === 'anthropic',
      ),
  );
}

// ---------------------------------------------------------------------------
// Exact Anthropic model capabilities and Standard text pricing. Reviewed
// 2026-10-07 against https://platform.claude.com/docs/en/about-claude/pricing,
// .../build-with-claude/effort for the per-model effort levels,
// .../build-with-claude/preserved-thinking, and the Haiku 5.5 / Sonnet 5.5
// model overview and migration-guide pages (.../models/<id>/overview).
//
// Modern IDs intentionally use exact matching. A future sibling can still pass
// through to Anthropic, but it must not inherit request semantics or a price.
// ---------------------------------------------------------------------------

type ClaudeThinkingMode =
  | 'legacy-manual'
  | 'effort-only'
  | 'adaptive-optional'
  | 'adaptive-default-on'
  | 'adaptive-always-on';

type ClaudeCapability = {
  thinking: ClaudeThinkingMode;
  effortLevels?: readonly Exclude<Effort, 'none'>[];
  manualBudget: boolean;
  stripTemperature?: boolean;
  disableAt?: Exclude<Effort, 'none'>;
  /**
   * The `thinking` shape that turns thinking off on an `adaptive-default-on`
   * model. Absent means `{ type: 'disabled' }`.
   */
  offShape?: 'between_tools';
  /** The model rejects `tool_choice` `any`/`tool`; fail before dispatch. Absent means allowed. */
  forcedToolChoice?: 'rejected';
  /**
   * The model rejects non-default raw sampling. Final-body `temperature` may
   * only be 1, `top_p` may only be 0.99, the two may not be sent together, and
   * `top_k` is rejected (live-verified 2026-10-07: `top_p: 1` and
   * `temperature` + `top_p` are provider 400s). Independent of
   * `stripTemperature`, which governs only the portable `temperature` option.
   */
  defaultOnlySampling?: true;
  /**
   * Validate the final body's `thinking` and `output_config` against the
   * model's thinking contract before dispatch. `output_config.effort` must be
   * one of the five native levels. `thinking` must be `adaptive` without
   * `budget_tokens` or, on an `adaptive-default-on` model, exactly the
   * off-shape (`offShape ?? 'disabled'`, no other fields, so no
   * `block_binding`) at an effort at or below `disableAt`. An
   * `adaptive-always-on` model has no off-shape.
   */
  strictThinking?: true;
  /**
   * The model runs Anthropic's preserved-thinking prefix check, so a request
   * that replays thinking under adaptive thinking carries the
   * `thinking-binding-controls-2026-08-01` beta and a `block_binding`
   * (`drop_block` unless the caller set one). Under a non-adaptive final
   * `thinking` neither is sent: the provider rejects `block_binding` there.
   * Verified per-model against
   * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
   * (2026-12-24): that doc names Claude Fable 5.1 and 5.2, Mythos 5.2, the
   * Claude 5.5 family, and Opus and Sonnet 5.6, and accepts `block_binding` only with
   * adaptive thinking. It does not name Claude Fable 5 (legacy, also
   * `adaptive-always-on`), so this is an explicit per-model flag rather than
   * derived from the thinking mode. Re-verify against that page before adding
   * this flag to any other model.
   */
  thinkingBinding?: boolean;
  /** Output limit sent when the caller sets no `maxTokens`. Absent means 4096. */
  defaultMaxTokens?: number;
};

/**
 * The request contract Opus 5.6, Sonnet 5.6, Fable 5.2 and Mythos 5.2 share. It
 * matches Opus 5.5, plus a default output limit with room for the thinking these
 * models can't turn off.
 */
const CLAUDE_5_6_CAPABILITY: ClaudeCapability = {
  thinking: 'adaptive-always-on',
  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  manualBudget: false,
  stripTemperature: true,
  forcedToolChoice: 'rejected',
  defaultOnlySampling: true,
  strictThinking: true,
  thinkingBinding: true,
  defaultMaxTokens: 16_384,
};

const CLAUDE_CAPABILITIES: Record<string, ClaudeCapability> = {
  'claude-opus-5-6': CLAUDE_5_6_CAPABILITY,
  'claude-sonnet-5-6': CLAUDE_5_6_CAPABILITY,
  'claude-fable-5-2': CLAUDE_5_6_CAPABILITY,
  // Limited availability. Anthropic documents it as the same model as Fable 5.2.
  'claude-mythos-5-2': CLAUDE_5_6_CAPABILITY,
  // Thinking off is `between_tools` (progress updates between tool calls);
  // `disabled` is a provider 400. Forced tool choice is a 400.
  'claude-sonnet-5-5': {
    thinking: 'adaptive-default-on',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
    disableAt: 'high',
    offShape: 'between_tools',
    forcedToolChoice: 'rejected',
    defaultOnlySampling: true,
    strictThinking: true,
    thinkingBinding: true,
  },
  // Thinking off is `disabled`, only at effort high or below. Forced tool
  // choice is accepted (the provider skips thinking for that turn).
  'claude-haiku-5-5': {
    thinking: 'adaptive-default-on',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
    disableAt: 'high',
    defaultOnlySampling: true,
    strictThinking: true,
    thinkingBinding: true,
  },
  'claude-opus-5-5': {
    thinking: 'adaptive-always-on',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
    forcedToolChoice: 'rejected',
    defaultOnlySampling: true,
    strictThinking: true,
    thinkingBinding: true,
  },
  'claude-fable-5-1': {
    thinking: 'adaptive-always-on',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
    forcedToolChoice: 'rejected',
    defaultOnlySampling: true,
    strictThinking: true,
    thinkingBinding: true,
  },
  'claude-fable-5': {
    thinking: 'adaptive-always-on',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
  },
  'claude-opus-5': {
    thinking: 'adaptive-default-on',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
    disableAt: 'high',
  },
  'claude-sonnet-5': {
    thinking: 'adaptive-default-on',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
    disableAt: 'max',
  },
  'claude-opus-4-8': {
    thinking: 'adaptive-optional',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
  },
  'claude-opus-4-7': {
    thinking: 'adaptive-optional',
    effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    manualBudget: false,
    stripTemperature: true,
  },
  'claude-opus-4-6': {
    thinking: 'adaptive-optional',
    effortLevels: ['low', 'medium', 'high', 'max'],
    manualBudget: true,
  },
  'claude-sonnet-4-6': {
    thinking: 'adaptive-optional',
    effortLevels: ['low', 'medium', 'high', 'max'],
    manualBudget: true,
  },
  'claude-opus-4-5': {
    thinking: 'effort-only',
    effortLevels: ['low', 'medium', 'high'],
    manualBudget: true,
  },
  'claude-opus-4-5-20251101': {
    thinking: 'effort-only',
    effortLevels: ['low', 'medium', 'high'],
    manualBudget: true,
  },
};

const LEGACY_CLAUDE_CAPABILITY: ClaudeCapability = {
  thinking: 'legacy-manual',
  manualBudget: true,
};

/** Exact legacy IDs retain the established manual-thinking fallback. */
const LEGACY_CLAUDE_MODELS = new Set([
  'claude-opus-4-1',
  'claude-opus-4-1-20250805',
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-20250929',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
  'claude-sonnet-4',
  'claude-sonnet-4-20250514',
  'claude-opus-4',
  'claude-opus-4-20250514',
  'claude-3-7-sonnet',
  'claude-3-7-sonnet-20250219',
  'claude-3-5-sonnet',
  'claude-3-5-sonnet-20241022',
  'claude-3-5-sonnet-20240620',
  'claude-3-5-haiku',
  'claude-3-5-haiku-20241022',
  'claude-3-opus',
  'claude-3-opus-20240229',
  'claude-3-sonnet',
  'claude-3-sonnet-20240229',
  'claude-3-haiku',
  'claude-3-haiku-20240307',
]);

/** Exact known models predating first-party inference_geo request support. */
const PRE_INFERENCE_GEO_MODELS = new Set([
  ...LEGACY_CLAUDE_MODELS,
  'claude-opus-4-5',
  'claude-opus-4-5-20251101',
]);

function resolveClaudeCapability(model: string): ClaudeCapability | undefined {
  return (
    CLAUDE_CAPABILITIES[model] ??
    (LEGACY_CLAUDE_MODELS.has(model) ? LEGACY_CLAUDE_CAPABILITY : undefined)
  );
}

type AnthropicRateCard = {
  input: number;
  output: number;
  /**
   * Cache-hit price as a fraction of base input. 0.1x on most models;
   * Opus and Sonnet 5.5 / 5.6 are 0.05x, Fable and Mythos 5.1 / 5.2 are 0.025x.
   */
  cacheReadMultiplier?: number;
};

type AnthropicRate = AnthropicRateCard & {
  /**
   * A second rate card for long prompts. The prompt is uncached input plus
   * cache reads plus both cache-write TTLs (output never counts); a prompt
   * strictly above `aboveTokens` prices every component, output included, on
   * `card`. Anthropic does not define which tokens make up the "prompt" for
   * this split, so the widest reading is used: it can only select the higher
   * card, never understate cost.
   */
  longPrompt?: { aboveTokens: number; card: AnthropicRateCard };
};

/** Cache-read multiplier when a rate does not override it. */
const DEFAULT_CACHE_READ_MULTIPLIER = 0.1;

const ANTHROPIC_RATES: Record<string, AnthropicRate> = {
  // Claude 5.6 and 5.2 rows checked 2026-12-24 against
  // https://platform.claude.com/docs/en/about-claude/pricing.
  'claude-opus-5-6': { input: 4e-6, output: 20e-6, cacheReadMultiplier: 0.05 },
  'claude-sonnet-5-6': { input: 2e-6, output: 10e-6, cacheReadMultiplier: 0.05 },
  'claude-fable-5-2': { input: 8e-6, output: 40e-6, cacheReadMultiplier: 0.025 },
  'claude-mythos-5-2': { input: 8e-6, output: 40e-6, cacheReadMultiplier: 0.025 },
  // Sonnet 5.5 cache reads are 0.05x ($0.10/MTok): the pricing table, its
  // footnote, the models overview, and the prompt-caching guide agree
  // (re-checked 2026-10-07).
  'claude-sonnet-5-5': { input: 2e-6, output: 10e-6, cacheReadMultiplier: 0.05 },
  'claude-haiku-5-5': {
    input: 0.1e-6,
    output: 0.5e-6,
    longPrompt: { aboveTokens: 100_000, card: { input: 0.5e-6, output: 2.5e-6 } },
  },
  'claude-opus-5-5': { input: 4e-6, output: 20e-6, cacheReadMultiplier: 0.05 },
  'claude-fable-5-1': { input: 10e-6, output: 50e-6, cacheReadMultiplier: 0.025 },
  'claude-fable-5': { input: 10e-6, output: 50e-6 },
  // Limited availability (Glasswing). Priced from the public pricing table; no
  // CLAUDE_CAPABILITIES entry, because their thinking semantics are not
  // documented per-model and an unverified capability would send the wrong
  // request shape. Unknown IDs pass through unmodified, which is the safe side.
  'claude-mythos-5-1': { input: 10e-6, output: 50e-6, cacheReadMultiplier: 0.025 },
  'claude-mythos-5': { input: 10e-6, output: 50e-6 },
  'claude-opus-5': { input: 5e-6, output: 25e-6 },
  'claude-sonnet-5': { input: 2e-6, output: 10e-6 },
  'claude-opus-4-8': { input: 5e-6, output: 25e-6 },
  'claude-opus-4-7': { input: 5e-6, output: 25e-6 },
  'claude-opus-4-6': { input: 5e-6, output: 25e-6 },
  'claude-sonnet-4-6': { input: 3e-6, output: 15e-6 },
  'claude-opus-4-5': { input: 5e-6, output: 25e-6 },
  'claude-opus-4-5-20251101': { input: 5e-6, output: 25e-6 },
  'claude-opus-4-1': { input: 15e-6, output: 75e-6 },
  'claude-opus-4-1-20250805': { input: 15e-6, output: 75e-6 },
  'claude-sonnet-4-5': { input: 3e-6, output: 15e-6 },
  'claude-sonnet-4-5-20250929': { input: 3e-6, output: 15e-6 },
  'claude-haiku-4-5': { input: 1e-6, output: 5e-6 },
  'claude-haiku-4-5-20251001': { input: 1e-6, output: 5e-6 },
};

export type AnthropicPriceUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  /** Aggregate-only cache creation is intentionally unpriced. */
  aggregateCacheWriteTokens?: number;
};

function isValidTokenCount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

/** Stop reason of a response that failed the schema enforcement the request asked for. */
const SCHEMA_ENFORCEMENT_FAILED = 'schema_enforcement_failed';

function anthropicStreamErrorStatus(type: string | undefined): number {
  switch (type) {
    case 'invalid_request_error':
      return 400;
    case 'authentication_error':
      return 401;
    case 'permission_error':
      return 403;
    case 'not_found_error':
      return 404;
    case 'request_too_large':
      return 413;
    case 'rate_limit_error':
      return 429;
    case 'api_error':
      return 500;
    case 'overloaded_error':
      return 529;
    default:
      return 0;
  }
}

/**
 * Price an observable Standard Anthropic text call.
 *
 * Rates are the currently published price only. We deliberately do not encode
 * announced future transitions: Sonnet 5's scheduled 2026-09-01 increase to
 * $3/$15 was cancelled and $2/$10 became the standard price, so a forward-dated
 * gate silently overcharged for every call made after the date it predicted.
 * Re-verify against the pricing page instead (see the dated review comment above).
 */
export function estimateAnthropicCost(
  model: string | undefined,
  usage: AnthropicPriceUsage,
): number | undefined {
  if (!model || !isValidTokenCount(usage.inputTokens) || !isValidTokenCount(usage.outputTokens)) {
    return undefined;
  }
  const rate = ANTHROPIC_RATES[model];
  if (!rate) return undefined;

  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite5m = usage.cacheWrite5mTokens ?? 0;
  const cacheWrite1h = usage.cacheWrite1hTokens ?? 0;
  if (
    !isValidTokenCount(cacheRead) ||
    !isValidTokenCount(cacheWrite5m) ||
    !isValidTokenCount(cacheWrite1h)
  ) {
    return undefined;
  }

  const cacheWriteTotal = safeTokenSum(cacheWrite5m, cacheWrite1h);
  const promptTokens =
    cacheWriteTotal === undefined
      ? undefined
      : safeTokenSum(usage.inputTokens, cacheRead, cacheWriteTotal);
  if (cacheWriteTotal === undefined || promptTokens === undefined) {
    return undefined;
  }
  if (
    usage.aggregateCacheWriteTokens !== undefined &&
    (!isValidTokenCount(usage.aggregateCacheWriteTokens) ||
      usage.aggregateCacheWriteTokens !== cacheWriteTotal)
  ) {
    return undefined;
  }

  const card: AnthropicRateCard =
    rate.longPrompt && promptTokens > rate.longPrompt.aboveTokens ? rate.longPrompt.card : rate;
  const { input, output } = card;
  const cacheReadRate = input * (card.cacheReadMultiplier ?? DEFAULT_CACHE_READ_MULTIPLIER);
  return (
    usage.inputTokens * input +
    cacheRead * cacheReadRate +
    cacheWrite5m * input * 1.25 +
    cacheWrite1h * input * 2 +
    usage.outputTokens * output
  );
}

/** Default thinking budget tokens for each effort level (manual mode fallback). */
const THINKING_BUDGETS: Record<string, number> = {
  low: 1024,
  medium: 5000,
  high: 10000,
  xhigh: 20000,
  // 30000 (not 32000) to stay under the 32K max_tokens limit on Opus 4/4.1.
  // With auto-bump (+1024), max_tokens becomes 31024 which fits all models.
  max: 30000,
};

function clampAnthropicEffort(
  capability: ClaudeCapability,
  effort: Exclude<Effort, 'none'>,
): Exclude<Effort, 'none'> {
  const levels = capability.effortLevels;
  if (!levels) return effort === 'max' || effort === 'xhigh' ? 'high' : effort;
  if (levels.includes(effort)) return effort;
  return 'high';
}

function budgetToClaudeEffort(budget: number): Exclude<Effort, 'none'> {
  if (budget <= THINKING_BUDGETS.low) return 'low';
  if (budget <= THINKING_BUDGETS.medium) return 'medium';
  if (budget <= THINKING_BUDGETS.high) return 'high';
  if (budget <= THINKING_BUDGETS.xhigh) return 'xhigh';
  return 'max';
}

type ClaudeThinkingConfig = {
  thinking?: Record<string, unknown>;
  outputConfig?: Record<string, unknown>;
  manualBudget?: number;
  stripTemperature: boolean;
  /** Set when the requested unified effort could not be honored verbatim.
   *  Reported through `effortResolution`; never part of the request body. */
  clamp?: { effective: string; cause: string };
};

/** Resolve every portable thinking control to one valid Anthropic request shape. */
function resolveClaudeThinking(
  model: string,
  resolved: ReturnType<typeof resolveThinkingOptions>,
): ClaudeThinkingConfig {
  const capability = resolveClaudeCapability(model);
  // Unknown IDs pass through without a synthesized capability field. This
  // avoids accidentally sending a newly introduced control to a future model.
  if (!capability) return { stripTemperature: false };
  const activeEffort = resolved.activeEffort
    ? clampAnthropicEffort(capability, resolved.activeEffort)
    : undefined;
  const isClaude5 =
    capability.thinking === 'adaptive-default-on' || capability.thinking === 'adaptive-always-on';

  if (isClaude5) {
    if (resolved.hasBudgetOverride) {
      const effort = clampAnthropicEffort(
        capability,
        budgetToClaudeEffort(resolved.thinkingBudget!),
      );
      return {
        thinking: { type: 'adaptive' },
        outputConfig: { effort },
        stripTemperature: true,
      };
    }

    if (resolved.thinkingDisabled) {
      if (capability.thinking === 'adaptive-always-on') {
        return {
          thinking: { type: 'adaptive' },
          outputConfig: { effort: 'low' },
          stripTemperature: true,
          clamp: {
            effective: 'low',
            cause: `thinking cannot be disabled on Anthropic ${model}; using adaptive thinking at effort 'low'`,
          },
        };
      }
      if (
        activeEffort &&
        capability.disableAt &&
        !isEffortAtOrBelow(activeEffort, capability.disableAt)
      ) {
        return {
          thinking: { type: 'adaptive' },
          outputConfig: { effort: activeEffort },
          stripTemperature: true,
        };
      }
      return {
        thinking: { type: capability.offShape ?? 'disabled' },
        outputConfig: activeEffort ? { effort: activeEffort } : undefined,
        stripTemperature: true,
      };
    }

    return activeEffort
      ? {
          thinking: { type: 'adaptive' },
          outputConfig: { effort: activeEffort },
          stripTemperature: true,
        }
      : { stripTemperature: true };
  }

  if (resolved.hasBudgetOverride) {
    if (!capability.manualBudget) {
      const effort = clampAnthropicEffort(
        capability,
        budgetToClaudeEffort(resolved.thinkingBudget!),
      );
      return capability.thinking === 'adaptive-optional'
        ? {
            thinking: { type: 'adaptive' },
            outputConfig: { effort },
            stripTemperature: capability.stripTemperature ?? true,
          }
        : { outputConfig: { effort }, stripTemperature: capability.stripTemperature ?? false };
    }
    return {
      thinking: { type: 'enabled', budget_tokens: resolved.thinkingBudget! },
      outputConfig: activeEffort && capability.effortLevels ? { effort: activeEffort } : undefined,
      manualBudget: resolved.thinkingBudget,
      stripTemperature: capability.stripTemperature ?? true,
    };
  }
  if (resolved.thinkingDisabled) {
    return {
      outputConfig: activeEffort && capability.effortLevels ? { effort: activeEffort } : undefined,
      stripTemperature: capability.stripTemperature ?? false,
    };
  }
  if (activeEffort && capability.thinking === 'adaptive-optional') {
    return {
      thinking: { type: 'adaptive' },
      outputConfig: { effort: activeEffort },
      stripTemperature: capability.stripTemperature ?? true,
    };
  }
  if (activeEffort && capability.thinking === 'effort-only') {
    return { outputConfig: { effort: activeEffort }, stripTemperature: false };
  }
  if (activeEffort) {
    const budget = THINKING_BUDGETS[activeEffort] ?? THINKING_BUDGETS.medium;
    return {
      thinking: { type: 'enabled', budget_tokens: budget },
      manualBudget: budget,
      stripTemperature: true,
      // Legacy models take `budget_tokens`, not an effort level, and have no
      // `effortLevels` — so `clampAnthropicEffort` folds 'max'/'xhigh' down to
      // the 'high' tier and the request silently carries that tier's budget.
      // Report it: an unreported budget-tier downgrade is exactly the silent
      // clamp this capability exists to expose.
      clamp:
        activeEffort === resolved.activeEffort
          ? undefined
          : {
              effective: activeEffort,
              cause:
                `Anthropic ${model} takes thinking budget_tokens rather than an effort level, ` +
                `and its ceiling tier is '${activeEffort}'; effort '${resolved.activeEffort}' ` +
                `sends budget_tokens ${budget}`,
            },
    };
  }
  return { stripTemperature: capability.stripTemperature ?? false };
}

function isEffortAtOrBelow(
  effort: Exclude<Effort, 'none'>,
  ceiling: Exclude<Effort, 'none'>,
): boolean {
  const levels: Exclude<Effort, 'none'>[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  return levels.indexOf(effort) <= levels.indexOf(ceiling);
}

type AnthropicPricingContext = {
  model?: string;
  unpricedModifier: boolean;
  hasRichInput: boolean;
};

function pricingContextFromBody(body: Record<string, unknown>): AnthropicPricingContext {
  return {
    model: typeof body.model === 'string' ? body.model : undefined,
    hasRichInput:
      Array.isArray(body.messages) &&
      body.messages.some(
        (message) =>
          message !== null &&
          typeof message === 'object' &&
          Array.isArray((message as { content?: unknown }).content) &&
          (message as { content: unknown[] }).content.some(
            (part) =>
              part !== null &&
              typeof part === 'object' &&
              (part as { type?: unknown }).type === 'image',
          ),
      ),
    unpricedModifier:
      isAnthropicModifier('inference_geo', body.inference_geo) ||
      isAnthropicModifier('speed', body.speed) ||
      hasAnthropicServerTool(body.tools) ||
      body.fallbacks !== undefined,
  };
}

function isModifiedAnthropicResponse(
  json: AnthropicMessageResponse,
  model: string | undefined,
): boolean {
  return (
    isAnthropicResponseModifier('inference_geo', json.inference_geo, model) ||
    isAnthropicResponseModifier('speed', json.speed, model) ||
    isAnthropicResponseModifier('inference_geo', json.usage?.inference_geo, model) ||
    isAnthropicResponseModifier('speed', json.usage?.speed, model) ||
    hasBilledUnmodeledUsage(json.usage?.server_tool_use) ||
    hasUnmodeledIterations(json.usage?.iterations)
  );
}

function isAnthropicModifier(kind: 'inference_geo' | 'speed', value: unknown): boolean {
  if (value === undefined) return false;
  return kind === 'speed' ? value !== 'standard' : value !== 'global';
}

function isAnthropicResponseModifier(
  kind: 'inference_geo' | 'speed',
  value: unknown,
  model: string | undefined,
): boolean {
  if (value === undefined) return false;
  if (kind === 'speed') return value !== 'standard';
  if (value === 'global') return false;
  return value !== 'not_available' || model === undefined || !PRE_INFERENCE_GEO_MODELS.has(model);
}

function hasAnthropicServerTool(tools: unknown): boolean {
  return (
    Array.isArray(tools) &&
    tools.some(
      (tool) =>
        tool !== null &&
        typeof tool === 'object' &&
        typeof (tool as { type?: unknown }).type === 'string',
    )
  );
}

function hasBilledUnmodeledUsage(value: unknown): boolean {
  return value !== undefined && value !== 0;
}

function hasUnmodeledIterations(value: unknown): boolean {
  return value !== undefined;
}

function hasFallbackIteration(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some(
      (iteration) =>
        iteration !== null &&
        typeof iteration === 'object' &&
        (iteration as { type?: unknown }).type === 'fallback_message',
    )
  );
}

type NormalizedAnthropicUsage = {
  usage: NonNullable<ProviderResponse['usage']>;
  pricingUsage: AnthropicPriceUsage;
};

function safeTokenSum(...values: number[]): number | undefined {
  const total = values.reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) ? total : undefined;
}

function normalizeAnthropicUsage(raw: AnthropicUsage): NormalizedAnthropicUsage | undefined {
  const inputTokens = raw.input_tokens;
  const outputTokens = raw.output_tokens;
  const cacheReadTokens = raw.cache_read_input_tokens ?? 0;
  const cacheWrite5mTokens = raw.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  const cacheWrite1hTokens = raw.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  if (
    !isValidTokenCount(inputTokens) ||
    !isValidTokenCount(outputTokens) ||
    !isValidTokenCount(cacheReadTokens) ||
    !isValidTokenCount(cacheWrite5mTokens) ||
    !isValidTokenCount(cacheWrite1hTokens)
  ) {
    return undefined;
  }
  const hasTtlBreakdown =
    raw.cache_creation?.ephemeral_5m_input_tokens !== undefined ||
    raw.cache_creation?.ephemeral_1h_input_tokens !== undefined;
  const aggregateCacheWriteTokens = raw.cache_creation_input_tokens;
  const normalizedCacheWrite = hasTtlBreakdown
    ? safeTokenSum(cacheWrite5mTokens, cacheWrite1hTokens)
    : undefined;
  if (hasTtlBreakdown && normalizedCacheWrite === undefined) return undefined;
  const promptCacheWrite = aggregateCacheWriteTokens ?? normalizedCacheWrite ?? 0;
  if (!isValidTokenCount(promptCacheWrite)) return undefined;
  const promptTokens = safeTokenSum(inputTokens, cacheReadTokens, promptCacheWrite);
  if (promptTokens === undefined) return undefined;
  const totalTokens = safeTokenSum(promptTokens, outputTokens);
  if (totalTokens === undefined) return undefined;
  return {
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: outputTokens,
      total_tokens: totalTokens,
      cached_tokens: cacheReadTokens > 0 ? cacheReadTokens : undefined,
      // The aggregate is still useful public usage telemetry even though it
      // cannot be priced without the 5m/1h split. Keep pricingUsage separate
      // so estimateAnthropicCost continues to fail closed in that case.
      cache_write_tokens:
        (normalizedCacheWrite ?? aggregateCacheWriteTokens ?? 0) > 0
          ? (normalizedCacheWrite ?? aggregateCacheWriteTokens)
          : undefined,
    },
    pricingUsage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWrite5mTokens,
      cacheWrite1hTokens,
      aggregateCacheWriteTokens,
    },
  };
}

/** Terminal Anthropic stream usage is cumulative; preserve omitted start fields. */
function mergeAnthropicUsage(
  initial: AnthropicUsage | undefined,
  update: AnthropicUsage,
): AnthropicUsage {
  return {
    input_tokens: update.input_tokens ?? initial?.input_tokens,
    output_tokens: update.output_tokens ?? initial?.output_tokens,
    cache_read_input_tokens: update.cache_read_input_tokens ?? initial?.cache_read_input_tokens,
    cache_creation_input_tokens:
      update.cache_creation_input_tokens ?? initial?.cache_creation_input_tokens,
    cache_creation: {
      ephemeral_5m_input_tokens:
        update.cache_creation?.ephemeral_5m_input_tokens ??
        initial?.cache_creation?.ephemeral_5m_input_tokens,
      ephemeral_1h_input_tokens:
        update.cache_creation?.ephemeral_1h_input_tokens ??
        initial?.cache_creation?.ephemeral_1h_input_tokens,
    },
    speed: update.speed ?? initial?.speed,
    inference_geo: update.inference_geo ?? initial?.inference_geo,
    iterations: update.iterations ?? initial?.iterations,
    server_tool_use: update.server_tool_use ?? initial?.server_tool_use,
  };
}

/**
 * Anthropic provider using raw fetch (no SDK dependency).
 *
 * Supports:
 * - Chat completions via /v1/messages
 * - Tool calling (tool_use / tool_result content blocks)
 * - Streaming via SSE
 *
 * Message mapping:
 * - "system" role messages are extracted and sent as the top-level `system` param
 * - "tool" role messages are mapped to user messages with tool_result content blocks
 * - "assistant" messages with tool_calls are mapped to tool_use content blocks
 */
export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';
  readonly reportsRequestLifecycle = true as const;

  /** Report a clamped `effort`. Anthropic clamps to each model's supported
   *  `output_config.effort` levels, and models that always think fall back to
   *  adaptive `'low'` when asked to disable thinking. Only reported when the
   *  effective level is what the request body actually carries; an explicit
   *  `thinkingBudget` is documented to override `effort`, so it is not a clamp. */
  effortResolution(
    options: Pick<
      ChatOptions,
      'model' | 'effort' | 'thinkingBudget' | 'includeThoughts' | 'providerOptions'
    >,
  ): EffortResolution | undefined {
    const resolved = resolveThinkingOptions(options);
    if (resolved.effort === undefined || resolved.hasBudgetOverride) return undefined;
    const model =
      typeof options.providerOptions?.model === 'string'
        ? options.providerOptions.model
        : options.model;
    // A model with no capability entry passes through untouched: no `thinking`
    // and no `output_config` are sent, so the requested effort has no effect.
    // Say so, priced or not. This is what happens to every model released after
    // the installed version of Axl, and the caller asked for the setting.
    if (!resolveClaudeCapability(model)) {
      return {
        requested: resolved.effort,
        effective: 'unset',
        clamped: true,
        cause:
          `Axl does not recognize the reasoning controls of Anthropic ${model}, so effort ` +
          `'${resolved.effort}' was not sent and had no effect`,
      };
    }

    const config = resolveClaudeThinking(model, resolved);
    const wireEffort =
      typeof config.outputConfig?.effort === 'string' ? config.outputConfig.effort : undefined;
    const effective = config.clamp?.effective ?? wireEffort;
    if (effective === undefined || effective === resolved.effort) return undefined;
    return {
      requested: resolved.effort,
      effective,
      clamped: true,
      cause:
        config.clamp?.cause ??
        `Anthropic ${model} does not support effort '${resolved.effort}'; using '${effective}'`,
    };
  }

  defaultMaxTokens(model: string): number | undefined {
    return resolveClaudeCapability(model)?.defaultMaxTokens;
  }

  inputCapabilities(model: string): { image?: { sources: readonly InputMediaSource['type'][] } } {
    return model.trim().length > 0
      ? { image: { sources: ['url', 'bytes', 'base64', 'provider-file'] } }
      : {};
  }

  validateInput(request: ProviderInputValidationRequest): ProviderInputValidationResult {
    const modelOverride = request.providerOptions?.model;
    const effectiveModel = typeof modelOverride === 'string' ? modelOverride : request.model;
    const failWith = (modality: RichModality, source?: string, feature?: string): never => {
      throw new UnsupportedModelInputError({
        provider: this.name,
        model: effectiveModel || request.model,
        modality,
        ...(source ? { source } : {}),
        ...(feature ? { feature } : {}),
      });
    };
    // Every audio-bearing request is already rejected below, so the only rich
    // modality that can reach a later rejection here is `image`. Per-part
    // rejections therefore report `'image'` because that is the offending
    // part's own type, not because it is a historical default.
    const fail = (source?: string, feature?: string): never => failWith('image', source, feature);
    // This adapter maps no audio transport. The runtime gate already fails
    // closed because `inputCapabilities` declares no `audio`; rejecting here
    // too keeps the adapter authoritative on its own wire format.
    const audioPart = firstRichPart(request.input, request.history, 'audio');
    if (audioPart) failWith('audio', audioPart.source.type, 'audio input');
    if (
      request.providerOptions &&
      'model' in request.providerOptions &&
      (typeof modelOverride !== 'string' || modelOverride.trim().length === 0)
    ) {
      fail(undefined, 'invalid model providerOptions');
    }
    if (effectiveModel.trim().length === 0) {
      fail(undefined, 'image input for this model');
    }
    if (request.providerOptions && 'messages' in request.providerOptions) {
      fail(undefined, 'raw messages providerOptions');
    }
    for (const message of request.history) {
      if (!Array.isArray(message.content)) continue;
      if (message.role !== 'user') fail(undefined, 'rich non-user history');
      for (const part of message.content) {
        if (
          part.type === 'image' &&
          part.source.type === 'provider-file' &&
          part.source.provider !== this.name
        ) {
          fail('provider-file');
        }
      }
    }
    if (Array.isArray(request.input)) {
      for (const part of request.input) {
        if (
          part.type === 'image' &&
          part.source.type === 'provider-file' &&
          part.source.provider !== this.name
        ) {
          fail('provider-file');
        }
      }
    }
    return { effectiveModel };
  }

  /** Anthropic ignores native `json_schema` structurally — Axl uses a system
   *  prompt JSON instruction + client-side Zod validation (see buildRequest). */
  /** The only built-in adapter that honors `promptCache` (see buildBody). */
  realizesPromptCache(): boolean {
    return true;
  }

  nativeStructuredOutputSupport(): 'unsupported' {
    return 'unsupported';
  }

  private baseUrl: string;
  private apiKeySource: ApiKeySource;
  /**
   * Namespaced so it cannot collide with a member a downstream subclass
   * declares. A plain property (not `#private` or a WeakMap keyed by `this`)
   * so a caller's own Proxy around the adapter still reaches it.
   */
  private readonly axlRateGovernors: AdapterGovernors;

  constructor(
    options: {
      apiKey?: ApiKeySource;
      baseUrl?: string;
      dangerouslyAllowInsecureHttp?: boolean;
      rateLimit?: RateLimitConfig;
    } = {},
  ) {
    this.apiKeySource = options.apiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
    this.baseUrl = (options.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL).replace(/\/$/, '');
    assertSafeProviderBaseUrl(
      this.baseUrl,
      'Anthropic provider',
      options.dangerouslyAllowInsecureHttp,
    );
    this.axlRateGovernors = new AdapterGovernors(
      this,
      {
        family: this.name,
        baseUrl: this.baseUrl,
        apiKeySource: this.apiKeySource,
        adapterName: this.name,
      },
      options.rateLimit,
    );

    // Eager validation for the string case; a function source is validated per
    // request in resolveKey().
    if (typeof this.apiKeySource === 'string' && !this.apiKeySource) {
      throw new Error(
        'Anthropic API key is required. Set ANTHROPIC_API_KEY or pass apiKey in options.',
      );
    }
  }

  /** The rate governor for one call to `model`, from the runtime's per-scope pool. */
  protected governorFor(model: string): ScopeGovernor {
    return this.axlRateGovernors.governorFor(model);
  }

  /** Resolve the API key for one request (supports an expiring-token callback). */
  private async resolveKey(): Promise<string> {
    const key = await resolveApiKey(this.apiKeySource);
    if (!key) {
      throw new Error(
        'Anthropic API key is required. Set ANTHROPIC_API_KEY or pass apiKey in options.',
      );
    }
    return key;
  }

  // ---------------------------------------------------------------------------
  // chat - non-streaming completion
  // ---------------------------------------------------------------------------

  async chat(messages: ChatMessage[], options: ChatOptions): Promise<ProviderResponse> {
    const body = this.buildRequestBody(messages, options, false);
    const headers = this.buildHeaders(
      await this.resolveKey(),
      hasAnthropicProviderFileImage(messages) || hasFinalFileImage(body),
      this.requiresBindingBeta(body),
    );
    const pricingContext = pricingContextFromBody(body);

    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const governor = this.governorFor(pricingContext.model ?? options.model);
    const res = await fetchWithRetry(
      `${this.baseUrl}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      },
      {
        governor,
        provider: this.name,
        timing: recorder.observer,
        admission: options.dispatchAdmission,
      },
    );

    if (!res.ok) {
      const errorBody = await res.text();
      const message = this.extractErrorMessage(errorBody, res.status);
      throw buildProviderError({
        provider: this.name,
        status: res.status,
        headers: res.headers,
        message,
        body: errorBody,
        timing: recorder.chatTiming(),
      });
    }

    const json = (await res.json()) as AnthropicMessageResponse;
    if (json.stop_reason === SCHEMA_ENFORCEMENT_FAILED) {
      throw this.schemaEnforcementError(res, recorder.chatTiming());
    }
    return withChatTiming(recorder, this.parseResponse(json, pricingContext));
  }

  // ---------------------------------------------------------------------------
  // stream - SSE streaming completion
  // ---------------------------------------------------------------------------

  async *stream(messages: ChatMessage[], options: ChatOptions): AsyncGenerator<StreamChunk> {
    const body = this.buildRequestBody(messages, options, true);
    const headers = this.buildHeaders(
      await this.resolveKey(),
      hasAnthropicProviderFileImage(messages) || hasFinalFileImage(body),
      this.requiresBindingBeta(body),
    );
    const pricingContext = pricingContextFromBody(body);

    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const governor = this.governorFor(pricingContext.model ?? options.model);
    const res = await fetchWithRetry(
      `${this.baseUrl}/messages`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      },
      {
        governor,
        provider: this.name,
        timing: recorder.observer,
        admission: options.dispatchAdmission,
      },
    );

    if (!res.ok) {
      const errorBody = await res.text();
      const message = this.extractErrorMessage(errorBody, res.status);
      throw buildProviderError({
        provider: this.name,
        status: res.status,
        headers: res.headers,
        message,
        body: errorBody,
        timing: recorder.chatTiming(),
      });
    }

    if (!res.body) {
      throw new Error('Anthropic stream response has no body');
    }

    yield* withCallTiming(recorder, this.parseSSEStream(res, res.body, pricingContext, recorder));
  }

  // ---------------------------------------------------------------------------
  // Internal: request building
  // ---------------------------------------------------------------------------

  private buildHeaders(
    apiKey: string,
    requiresFilesBeta = false,
    requiresBindingBeta = false,
  ): Record<string, string> {
    const betas = [
      ...(requiresFilesBeta ? [ANTHROPIC_FILES_BETA] : []),
      ...(requiresBindingBeta ? [ANTHROPIC_THINKING_BINDING_BETA] : []),
    ];
    return {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_API_VERSION,
      ...(betas.length > 0 ? { 'anthropic-beta': betas.join(',') } : {}),
    };
  }

  /**
   * Whether the final body needs the binding beta header. Runs after
   * `validateAndBindFinalBody`, which has already injected `block_binding`
   * wherever it applies, so the header follows the final body rather than
   * re-deriving the injection rule.
   */
  private requiresBindingBeta(body: Record<string, unknown>): boolean {
    const capability = resolveClaudeCapability(String(body.model));
    const thinking = body.thinking;
    return (
      capability?.thinkingBinding === true &&
      isRecord(thinking) &&
      thinking.type === 'adaptive' &&
      thinking.block_binding !== undefined
    );
  }

  /**
   * Validate the final body (after `providerOptions`) against the effective
   * model's capability, then inject `block_binding` where it applies. Every
   * rule is gated on its own capability field and is a no-op when unset, so a
   * model only gets the guards its provider contract calls for.
   */
  private validateAndBindFinalBody(body: Record<string, unknown>): void {
    const model = typeof body.model === 'string' ? body.model : '';
    const capability = resolveClaudeCapability(model);
    if (!capability) return;
    const reject = (option: string, remediation: string): never => {
      throw new UnsupportedModelOptionError({ provider: this.name, model, option, remediation });
    };

    if (capability.forcedToolChoice === 'rejected') {
      const toolChoice = body.tool_choice;
      if (isRecord(toolChoice) && (toolChoice.type === 'any' || toolChoice.type === 'tool')) {
        reject('forced tool choice', "Use toolChoice: 'auto' or 'none' on this model.");
      }
    }

    if (capability.strictThinking) {
      const offShape =
        capability.thinking === 'adaptive-always-on'
          ? undefined
          : (capability.offShape ?? 'disabled');
      const thinking = body.thinking;
      const outputConfig = body.output_config;
      const effort = isRecord(outputConfig) ? outputConfig.effort : undefined;
      // Thinking shape first, then effort validity, then the off-shape effort
      // ceiling, which needs a valid effort to compare.
      if (thinking !== undefined && offShape === undefined) {
        if (
          !isRecord(thinking) ||
          thinking.type !== 'adaptive' ||
          thinking.budget_tokens !== undefined
        ) {
          reject(
            'manual or disabled thinking',
            "Use thinking: { type: 'adaptive' } and output_config.effort.",
          );
        }
      } else if (thinking !== undefined) {
        if (!isRecord(thinking) || (thinking.type !== 'adaptive' && thinking.type !== offShape)) {
          reject(
            'thinking.type',
            `Use thinking: { type: 'adaptive' }, or { type: '${offShape}' } to turn thinking off.`,
          );
        }
        const record = thinking as Record<string, unknown>;
        if (record.type === 'adaptive' && record.budget_tokens !== undefined) {
          reject('thinking.budget_tokens', 'Use output_config.effort instead of budget_tokens.');
        }
        if (record.type === offShape) {
          const extra = Object.keys(record).filter((key) => key !== 'type');
          if (extra.length > 0) {
            reject(
              `thinking.${offShape}.${extra[0]}`,
              `Send thinking: { type: '${offShape}' } with no other fields.`,
            );
          }
        }
      }
      if (
        outputConfig !== undefined &&
        (!isRecord(outputConfig) || (effort !== undefined && !isNativeClaudeEffort(effort)))
      ) {
        reject('output_config.effort', 'Use low, medium, high, xhigh, or max effort.');
      }
      if (
        offShape !== undefined &&
        isRecord(thinking) &&
        thinking.type === offShape &&
        effort !== undefined &&
        capability.disableAt &&
        !isEffortAtOrBelow(effort as Exclude<Effort, 'none'>, capability.disableAt)
      ) {
        reject(
          'output_config.effort',
          `Thinking can be turned off only at effort '${capability.disableAt}' or below; ` +
            `lower the effort or use adaptive thinking.`,
        );
      }
    }

    if (capability.defaultOnlySampling) {
      if (body.temperature !== undefined && body.temperature !== 1) {
        reject('temperature', 'Omit temperature or use the default value 1.');
      }
      if (body.top_p !== undefined && body.top_p !== 0.99) {
        reject('top_p', 'Omit top_p or use the default value 0.99.');
      }
      if (body.temperature !== undefined && body.top_p !== undefined) {
        reject('temperature and top_p', 'Send at most one of temperature and top_p.');
      }
      if (body.top_k !== undefined) {
        reject('top_k', 'Omit top_k on this model.');
      }
    }

    if (capability.thinkingBinding === true && isFinalThinkingAdaptive(capability, body)) {
      const thinking = isRecord(body.thinking) ? body.thinking : { type: 'adaptive' };
      const binding = thinking.block_binding;
      // A caller binding is validated whether or not anything is replayed; it
      // still sends the beta header (see requiresBindingBeta).
      if (
        binding !== undefined &&
        (!isRecord(binding) ||
          (binding.prefix_mismatch_behavior !== 'error' &&
            binding.prefix_mismatch_behavior !== 'drop_block'))
      ) {
        reject('thinking.block_binding', "Use prefix_mismatch_behavior: 'error' or 'drop_block'.");
      }
      if (hasReplayedThinking(body)) {
        body.thinking = {
          ...thinking,
          block_binding: binding ?? { prefix_mismatch_behavior: 'drop_block' },
        };
      }
    }
  }

  /** Extract a human-readable message from an API error response body. */
  private extractErrorMessage(body: string, status: number): string {
    try {
      const json = JSON.parse(body) as { error?: { message?: string; type?: string } };
      if (json.error?.message) {
        return `Anthropic API error (${status}): ${json.error.message}`;
      }
    } catch {
      // Not JSON, use raw body
    }
    return `Anthropic API error (${status}): ${body}`;
  }

  private buildRequestBody(
    messages: ChatMessage[],
    options: ChatOptions,
    stream: boolean,
  ): Record<string, unknown> {
    // providerOptions is merged last, so its string model override determines
    // the portable thinking and temperature transformations. Its native fields
    // continue to be the final explicit request overrides below.
    const effectiveModel =
      typeof options.providerOptions?.model === 'string'
        ? options.providerOptions.model
        : options.model;
    // Extract system messages into a single system parameter
    const systemMessages = messages.filter((m) => m.role === 'system');
    const nonSystemMessages = messages.filter((m) => m.role !== 'system');
    const systemText = systemMessages.map((m) => m.content).join('\n\n');

    const body: Record<string, unknown> = {
      model: effectiveModel,
      messages: this.mapMessages(nonSystemMessages, effectiveModel),
      max_tokens: options.maxTokens ?? this.defaultMaxTokens(effectiveModel) ?? 4096,
      stream,
    };

    // Prompt caching is opt-in (see ChatOptions.promptCache). When on, `system`
    // is sent as ordered text blocks with the cache breakpoint on the FIRST
    // block only. The runtime always pushes the agent's own system prompt
    // first and appends mutating system messages after it (the rolling
    // conversation summary, handoff headers), so a breakpoint on the last
    // block would re-write the cache on every summarizing turn. Anthropic
    // caches the prefix in the order tools -> system -> messages, so this one
    // breakpoint also covers the tool definitions. When off, the request is
    // byte-identical to the uncached shape.
    // If the caller is already steering caching or replacing the prefix through
    // providerOptions -- a top-level `cache_control` (automatic mode), or their
    // own `system` / `tools` -- they own the breakpoints. Adding ours would
    // either be discarded by the shallow merge or stack a second breakpoint
    // beside theirs, so step aside rather than compete.
    const po = options.providerOptions;
    const callerOwnsPrefix =
      po !== undefined &&
      (po.cache_control !== undefined || po.system !== undefined || po.tools !== undefined);
    const promptCache = options.promptCache === true && !callerOwnsPrefix;
    // Anchor on the first system block only if the CALLER authored it. The
    // runtime marks the system messages it synthesizes -- the rolling summary
    // and the handoff header -- with `origin: 'runtime'`; when the agent has no
    // system prompt of its own, one of those can be the first (even the only)
    // system message. They are small and change every summarizing turn, so a
    // breakpoint on them sits below the model's cacheable minimum and silently
    // stops caching. In that case the stable prefix is the tool set (below).
    const anchorOnSystem =
      promptCache && systemMessages.length > 0 && systemMessages[0].origin !== 'runtime';
    if (anchorOnSystem) {
      body.system = systemMessages.map((m, index) => ({
        type: 'text',
        text: typeof m.content === 'string' ? m.content : '',
        ...(index === 0 ? { cache_control: { type: 'ephemeral' } } : {}),
      }));
    } else if (systemText) {
      body.system = systemText;
    }

    if (options.stop) {
      body.stop_sequences = options.stop;
    }

    if (options.tools && options.tools.length > 0) {
      const tools = options.tools.map((t) => this.mapToolDefinition(t));
      // With no agent system prompt there is no stable system block to anchor
      // on (any system text present is runtime-injected and mutating), so the
      // stable prefix is the tool set alone: mark its last definition.
      if (promptCache && !anchorOnSystem) {
        tools[tools.length - 1] = {
          ...tools[tools.length - 1],
          cache_control: { type: 'ephemeral' },
        };
      }
      body.tools = tools;
    }

    if (options.toolChoice !== undefined) {
      body.tool_choice = this.mapToolChoice(options.toolChoice);
    }

    const thinking = resolveClaudeThinking(effectiveModel, resolveThinkingOptions(options));
    if (thinking.thinking) body.thinking = thinking.thinking;
    if (thinking.outputConfig) body.output_config = thinking.outputConfig;
    if (thinking.manualBudget) {
      const currentMax = body.max_tokens as number;
      if (currentMax < thinking.manualBudget + 1024) {
        body.max_tokens = thinking.manualBudget + 1024;
      }
    }

    // Temperature is invalid for Claude 5 and Opus 4.7/4.8 even without an
    // explicit thinking control. providerOptions remains the native escape hatch.
    if (options.temperature !== undefined && !thinking.stripTemperature) {
      body.temperature = options.temperature;
    }

    // Anthropic's native structured outputs (output_config.format) use constrained
    // decoding which can degrade quality and may reject complex schemas. Instead, we
    // use a system prompt instruction for all JSON modes and rely on client-side
    // validation (extractJson + Zod).
    if (options.responseFormat && options.responseFormat.type !== 'text') {
      const jsonInstruction =
        'You must respond with valid JSON only. No markdown fences, no extra text.';
      if (Array.isArray(body.system)) {
        // Block form: append after the cached first block so it never
        // participates in the breakpoint.
        body.system = [...body.system, { type: 'text', text: jsonInstruction }];
      } else {
        body.system = body.system ? `${body.system}\n\n${jsonInstruction}` : jsonInstruction;
      }
    }

    if (options.providerOptions) {
      Object.assign(body, options.providerOptions);
    }

    this.validateAndBindFinalBody(body);

    return body;
  }

  /**
   * Map OpenAI-format ChatMessages to Anthropic message format.
   *
   * Key transformations:
   * - assistant messages with tool_calls -> assistant with tool_use content blocks
   * - tool messages (tool results) -> user messages with tool_result content blocks
   */
  private mapMessages(messages: ChatMessage[], model: string): AnthropicMessage[] {
    const result: AnthropicMessage[] = [];

    for (const msg of messages) {
      const text = typeof msg.content === 'string' ? msg.content : '';
      if (msg.role === 'assistant') {
        const replayedThinking = this.getReplayedThinkingBlocks(msg);
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          // Assistant message with tool calls
          const content: AnthropicContentBlock[] = [...replayedThinking];

          // Include text content if present
          if (text) {
            content.push({ type: 'text', text });
          }

          // Map each tool call to a tool_use block
          for (const tc of msg.tool_calls) {
            let parsedArgs: unknown;
            try {
              parsedArgs = JSON.parse(tc.function.arguments);
            } catch {
              parsedArgs = {};
            }
            content.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.function.name,
              input: parsedArgs,
            });
          }

          result.push({ role: 'assistant', content });
        } else if (replayedThinking.length > 0) {
          // Claude 5 requires the opaque thinking/signature blocks from the
          // preceding turn before any replayed text or tool-use content.
          const content: AnthropicContentBlock[] = [...replayedThinking];
          if (text) content.push({ type: 'text', text });
          result.push({ role: 'assistant', content });
        } else {
          result.push({ role: 'assistant', content: text });
        }
      } else if (msg.role === 'tool') {
        // Tool result messages become user messages with tool_result content blocks.
        // Anthropic requires tool results in a user-role message.
        result.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: msg.tool_call_id!,
              content: text,
            },
          ],
        });
      } else if (msg.role === 'user') {
        result.push({
          role: 'user',
          content:
            typeof msg.content === 'string'
              ? msg.content
              : anthropicImageBlocks(msg.content, model),
        });
      }
      // system messages already handled at top level
    }

    // Anthropic requires alternating user/assistant turns.
    // Merge consecutive same-role messages if necessary.
    return this.mergeConsecutiveRoles(result);
  }

  private getReplayedThinkingBlocks(msg: ChatMessage): AnthropicContentBlock[] {
    const blocks = msg.providerMetadata?.anthropicThinkingBlocks;
    if (!Array.isArray(blocks)) return [];
    return blocks.filter(
      (block): block is AnthropicOpaqueThinkingBlock =>
        block !== null &&
        typeof block === 'object' &&
        ((block as { type?: unknown }).type === 'thinking' ||
          (block as { type?: unknown }).type === 'redacted_thinking'),
    );
  }

  /**
   * Merge consecutive messages with the same role into a single message.
   * This handles cases where multiple tool_result blocks need to be in one user message.
   */
  private mergeConsecutiveRoles(messages: AnthropicMessage[]): AnthropicMessage[] {
    if (messages.length === 0) return messages;

    const merged: AnthropicMessage[] = [messages[0]];

    for (let i = 1; i < messages.length; i++) {
      const prev = merged[merged.length - 1];
      const curr = messages[i];

      if (prev.role === curr.role) {
        // Merge: convert both to content-block arrays and concatenate
        const prevBlocks = this.toContentBlocks(prev.content);
        const currBlocks = this.toContentBlocks(curr.content);
        prev.content = [...prevBlocks, ...currBlocks];
      } else {
        merged.push(curr);
      }
    }

    return merged;
  }

  private toContentBlocks(content: string | AnthropicContentBlock[]): AnthropicContentBlock[] {
    if (typeof content === 'string') {
      return [{ type: 'text', text: content }];
    }
    return content;
  }

  /**
   * Map an OpenAI-format ToolDefinition to Anthropic's tool format.
   */
  private mapToolDefinition(tool: ToolDefinition): AnthropicToolDef {
    return {
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters as Record<string, unknown>,
    };
  }

  /**
   * Map Axl's ToolChoice to Anthropic's tool_choice format.
   *
   * Axl (OpenAI format)          → Anthropic format
   * 'auto'                       → { type: 'auto' }
   * 'none'                       → { type: 'none' }
   * 'required'                   → { type: 'any' }
   * { type:'function', function: { name } } → { type: 'tool', name }
   */
  private mapToolChoice(choice: NonNullable<ChatOptions['toolChoice']>): Record<string, unknown> {
    if (typeof choice === 'string') {
      if (choice === 'required') return { type: 'any' };
      return { type: choice };
    }
    // Specific function: { type: 'function', function: { name } } → { type: 'tool', name }
    return { type: 'tool', name: choice.function.name };
  }

  // ---------------------------------------------------------------------------
  // Internal: response parsing
  // ---------------------------------------------------------------------------

  /**
   * Anthropic answered with HTTP 200 but marked the output as not matching the
   * schema or strict tool the request asked it to enforce. Its docs say to
   * discard the response and run none of its tool calls, so the call fails. It
   * was still billed.
   */
  private schemaEnforcementError(res: Response, timing: CallTiming | undefined): ProviderError {
    return markPossiblyBilled(
      new ProviderError({
        provider: this.name,
        status: res.status,
        retryable: true,
        message:
          `Anthropic could not make the response match the requested schema (stop reason ` +
          `'${SCHEMA_ENFORCEMENT_FAILED}'). The response was discarded. Trying again can succeed.`,
        requestId: extractRequestId(res.headers),
        timing,
      }),
    );
  }

  private parseResponse(
    json: AnthropicMessageResponse,
    pricingContext: AnthropicPricingContext,
  ): ProviderResponse {
    let content = '';
    let thinkingContent = '';
    const toolCalls: ToolCallMessage[] = [];
    const thinkingBlocks: AnthropicOpaqueThinkingBlock[] = [];
    const fallbackIndex = lastFallbackIndex(json.content);
    const hasFallbackBoundary = fallbackIndex >= 0 || hasFallbackIteration(json.usage?.iterations);
    let refused = json.stop_reason === 'refusal';

    for (const [index, block] of json.content.entries()) {
      if (block.type === 'thinking') {
        thinkingContent += block.thinking;
        thinkingBlocks.push(block);
      } else if (block.type === 'redacted_thinking') {
        thinkingBlocks.push(block);
      } else if (block.type === 'text') {
        content += block.text;
      } else if (block.type === 'tool_use') {
        if (fallbackIndex >= 0 && index < fallbackIndex) continue;
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input),
          },
        });
      } else if (block.type === 'fallback') {
        // The response is rejected below before it can enter conversation history.
      } else if (block.type === 'refusal') {
        refused = true;
      }
    }

    const normalized = json.usage ? normalizeAnthropicUsage(json.usage) : undefined;
    const reasoningContextReset = normalizeThinkingDrops(json.input_transformations);
    const effectiveModel = typeof json.model === 'string' ? json.model : pricingContext.model;
    if (hasFallbackBoundary) {
      throw new Error(
        'Anthropic fallback responses cannot be continued safely; retry without fallbacks.',
      );
    }
    const cost =
      normalized &&
      !pricingContext.hasRichInput &&
      !pricingContext.unpricedModifier &&
      !isModifiedAnthropicResponse(json, effectiveModel) &&
      !hasFallbackBoundary &&
      !refused
        ? estimateAnthropicCost(effectiveModel, normalized.pricingUsage)
        : undefined;
    const rawFinishReason = reportedString(json.stop_reason);

    return {
      content,
      ...(rawFinishReason !== undefined
        ? {
            rawFinishReason,
            finishReason: anthropicFinishReason(rawFinishReason),
          }
        : {}),
      ...(reportedString(json.id) !== undefined ? { responseId: json.id } : {}),
      ...(reportedString(json.model) !== undefined ? { responseModel: json.model } : {}),
      thinking_content: thinkingContent || undefined,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: normalized?.usage,
      cost,
      costProvenance: tableEstimate(cost),
      providerMetadata:
        thinkingBlocks.length > 0 && !hasFallbackBoundary
          ? { anthropicThinkingBlocks: thinkingBlocks }
          : undefined,
      ...(reasoningContextReset ? { diagnostics: { reasoningContextReset } } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Internal: SSE stream parsing
  // ---------------------------------------------------------------------------

  private async *parseSSEStream(
    res: Response,
    body: ReadableStream<Uint8Array>,
    pricingContext: AnthropicPricingContext,
    timing: CallTimingRecorder,
  ): AsyncGenerator<StreamChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // Track current content block type being streamed
    let currentToolId = '';
    let currentToolName = '';
    let usage: NormalizedAnthropicUsage['usage'] | undefined;
    let pricingUsage: AnthropicPriceUsage | undefined;
    let rawUsage: AnthropicUsage | undefined;
    const thinkingBlocks: AnthropicOpaqueThinkingBlock[] = [];
    let currentThinkingBlock: AnthropicOpaqueThinkingBlock | undefined;
    let effectiveModel = pricingContext.model;
    let unpricedModifier = pricingContext.unpricedModifier;
    let hasFallbackBoundary = false;
    let hasFallbackIterationSignal = false;
    let refused = false;
    let reasoningContextReset: ReasoningContextReset | undefined;
    let responseId: string | undefined;
    let responseModel: string | undefined;
    let rawFinishReason: string | undefined;

    const finalizeUsage = () => {
      const normalized = rawUsage ? normalizeAnthropicUsage(rawUsage) : undefined;
      usage = normalized?.usage;
      pricingUsage = normalized?.pricingUsage;
    };

    const doneChunk = (): Extract<StreamChunk, { type: 'done' }> => {
      const cost =
        pricingUsage &&
        !pricingContext.hasRichInput &&
        !unpricedModifier &&
        !hasFallbackBoundary &&
        !refused
          ? estimateAnthropicCost(effectiveModel, pricingUsage)
          : undefined;
      return {
        type: 'done',
        ...(rawFinishReason !== undefined
          ? { rawFinishReason, finishReason: anthropicFinishReason(rawFinishReason) }
          : {}),
        ...(responseId !== undefined ? { responseId } : {}),
        ...(responseModel !== undefined ? { responseModel } : {}),
        usage,
        cost,
        costProvenance: tableEstimate(cost),
        providerMetadata:
          thinkingBlocks.length > 0 && !hasFallbackBoundary && !hasFallbackIterationSignal
            ? { anthropicThinkingBlocks: thinkingBlocks }
            : undefined,
        ...(reasoningContextReset ? { diagnostics: { reasoningContextReset } } : {}),
      };
    };

    try {
      while (true) {
        const { done, value } = await timing.read(reader);
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(':')) continue;

          if (!trimmed.startsWith('data: ')) continue;

          const jsonStr = trimmed.slice(6);
          let event: AnthropicStreamEvent;
          try {
            event = JSON.parse(jsonStr) as AnthropicStreamEvent;
          } catch {
            continue;
          }

          switch (event.type) {
            case 'error': {
              const status = anthropicStreamErrorStatus(event.error?.type);
              // Mid-stream failure: headers and some body already arrived, so
              // stream semantics (read waits, first token) are the honest read.
              throw buildProviderError({
                provider: this.name,
                status,
                headers: res.headers,
                message: event.error?.message ?? 'Anthropic stream failed',
                timing: timing.streamTiming(),
              });
            }

            case 'content_block_start': {
              const block = event.content_block;
              if (block?.type === 'tool_use') {
                currentToolId = block.id ?? '';
                currentToolName = block.name ?? '';
                // Emit the start of a tool call
                yield {
                  type: 'tool_call_delta',
                  id: currentToolId,
                  name: currentToolName,
                  arguments: '',
                };
              } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
                currentThinkingBlock = {
                  ...block,
                  type: block.type,
                } as AnthropicOpaqueThinkingBlock;
              } else if (block?.type === 'fallback') {
                hasFallbackBoundary = true;
              } else if (block?.type === 'refusal') {
                refused = true;
              }
              break;
            }

            case 'content_block_delta': {
              const delta = event.delta;
              if (delta?.type === 'thinking_delta' && delta.thinking) {
                if (currentThinkingBlock?.type === 'thinking') {
                  const current = currentThinkingBlock.thinking;
                  currentThinkingBlock.thinking = `${typeof current === 'string' ? current : ''}${delta.thinking}`;
                }
                yield { type: 'thinking_delta', content: delta.thinking };
              } else if (delta?.type === 'signature_delta' && delta.signature) {
                if (currentThinkingBlock) {
                  const current = currentThinkingBlock.signature;
                  currentThinkingBlock.signature = `${typeof current === 'string' ? current : ''}${delta.signature}`;
                }
              } else if (delta?.type === 'text_delta' && delta.text) {
                yield { type: 'text_delta', content: delta.text };
              } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
                yield {
                  type: 'tool_call_delta',
                  id: currentToolId,
                  arguments: delta.partial_json,
                };
              }
              break;
            }

            case 'content_block_stop': {
              if (currentThinkingBlock) {
                thinkingBlocks.push(currentThinkingBlock);
                currentThinkingBlock = undefined;
              }
              // Reset block tracking
              currentToolId = '';
              currentToolName = '';
              break;
            }

            case 'message_start': {
              // message_start arrives first in the SSE stream with input token counts
              responseId = reportedString(event.message?.id) ?? responseId;
              responseModel = reportedString(event.message?.model) ?? responseModel;
              rawFinishReason = reportedString(event.message?.stop_reason) ?? rawFinishReason;
              if (event.message?.usage) {
                rawUsage = mergeAnthropicUsage(rawUsage, event.message.usage);
              }
              if (typeof event.message?.model === 'string') effectiveModel = event.message.model;
              reasoningContextReset = normalizeThinkingDrops(event.message?.input_transformations);
              const messageFallback = hasFallbackIteration(event.message?.usage?.iterations);
              if (
                isAnthropicResponseModifier(
                  'inference_geo',
                  event.message?.inference_geo,
                  effectiveModel,
                ) ||
                isAnthropicResponseModifier('speed', event.message?.speed, effectiveModel) ||
                isAnthropicResponseModifier(
                  'inference_geo',
                  event.message?.usage?.inference_geo,
                  effectiveModel,
                ) ||
                isAnthropicResponseModifier('speed', event.message?.usage?.speed, effectiveModel) ||
                hasBilledUnmodeledUsage(event.message?.usage?.server_tool_use) ||
                hasUnmodeledIterations(event.message?.usage?.iterations)
              ) {
                unpricedModifier = true;
              }
              if (messageFallback) hasFallbackIterationSignal = true;
              break;
            }

            case 'message_delta': {
              rawFinishReason = reportedString(event.delta?.stop_reason) ?? rawFinishReason;
              if (rawFinishReason === SCHEMA_ENFORCEMENT_FAILED) {
                throw this.schemaEnforcementError(res, timing.streamTiming());
              }
              // A serving-model fallback can replace the initial transformations.
              const finalTransformations =
                event.input_transformations ?? event.delta?.input_transformations;
              if (finalTransformations !== undefined) {
                reasoningContextReset = normalizeThinkingDrops(finalTransformations);
              }
              // message_delta arrives near the end with output token counts
              if (event.usage) {
                rawUsage = mergeAnthropicUsage(rawUsage, event.usage);
                finalizeUsage();
                const terminalFallback = hasFallbackIteration(event.usage.iterations);
                if (
                  isAnthropicResponseModifier('speed', event.usage.speed, effectiveModel) ||
                  isAnthropicResponseModifier(
                    'inference_geo',
                    event.usage.inference_geo,
                    effectiveModel,
                  ) ||
                  hasBilledUnmodeledUsage(event.usage.server_tool_use) ||
                  hasUnmodeledIterations(event.usage.iterations)
                ) {
                  unpricedModifier = true;
                }
                if (terminalFallback) hasFallbackIterationSignal = true;
              }
              if (event.delta?.stop_reason === 'refusal') refused = true;
              break;
            }

            case 'message_stop': {
              finalizeUsage();
              if (hasFallbackBoundary || hasFallbackIterationSignal) {
                throw new Error(
                  'Anthropic fallback streams cannot be continued safely; retry without fallbacks.',
                );
              }
              yield doneChunk();
              return;
            }
          }
        }
      }

      // If we exit without a message_stop, still emit done
      finalizeUsage();
      if (hasFallbackBoundary || hasFallbackIterationSignal) {
        throw new Error(
          'Anthropic fallback streams cannot be continued safely; retry without fallbacks.',
        );
      }
      yield doneChunk();
    } finally {
      reader.releaseLock();
    }
  }
}

// ---------------------------------------------------------------------------
// Anthropic API types (internal)
// ---------------------------------------------------------------------------

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source:
        | { type: 'base64'; media_type: string; data: string }
        | { type: 'url'; url: string }
        | { type: 'file'; file_id: string };
    }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string }
  | AnthropicOpaqueThinkingBlock
  | { type: 'fallback'; [key: string]: unknown }
  | { type: 'refusal'; [key: string]: unknown };

function lastFallbackIndex(blocks: Array<{ type: string }>): number {
  for (let index = blocks.length - 1; index >= 0; index--) {
    if (blocks[index].type === 'fallback') return index;
  }
  return -1;
}

type AnthropicOpaqueThinkingBlock = Record<string, unknown> & {
  type: 'thinking' | 'redacted_thinking';
};

type AnthropicMessage = {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
};

type AnthropicToolDef = {
  /** Prompt-cache breakpoint on the tool set; only set when `promptCache` is on and
   *  there is no system block to anchor on. */
  cache_control?: { type: 'ephemeral' };
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

type AnthropicMessageResponse = {
  id: string;
  type: 'message';
  role: 'assistant';
  model?: string;
  speed?: string;
  inference_geo?: string;
  content: Array<
    | (AnthropicOpaqueThinkingBlock & { type: 'thinking'; thinking: string })
    | AnthropicOpaqueThinkingBlock
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: unknown }
    | { type: 'fallback'; [key: string]: unknown }
    | { type: 'refusal'; [key: string]: unknown }
  >;
  stop_reason: string | null;
  usage: AnthropicUsage;
  input_transformations?: unknown;
};

type AnthropicUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
  speed?: string;
  inference_geo?: string;
  server_tool_use?: number;
  iterations?: Array<{
    type?: 'message' | 'fallback_message';
    model?: string;
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  }>;
};

type AnthropicStreamEvent = {
  type:
    | 'message_start'
    | 'content_block_start'
    | 'content_block_delta'
    | 'content_block_stop'
    | 'message_delta'
    | 'message_stop'
    | 'ping'
    | 'error';
  error?: { type?: string; message?: string };
  message?: {
    id?: string;
    model?: string;
    stop_reason?: string | null;
    speed?: string;
    inference_geo?: string;
    usage?: AnthropicUsage;
    input_transformations?: unknown;
  };
  content_block?: {
    type?: 'text' | 'thinking' | 'redacted_thinking' | 'tool_use' | 'fallback' | 'refusal';
    id?: string;
    name?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    data?: string;
    [key: string]: unknown;
  };
  delta?: {
    type?: 'text_delta' | 'thinking_delta' | 'signature_delta' | 'input_json_delta';
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    stop_reason?: string;
    input_transformations?: unknown;
  };
  usage?: AnthropicUsage;
  input_transformations?: unknown;
};
