import type {
  Provider,
  ChatOptions,
  ChatMessage,
  ProviderResponse,
  StreamChunk,
  Effort,
  ProviderInputValidationRequest,
  ProviderInputValidationResult,
  InputModalitySupport,
} from './types.js';
import type { ChatRole } from '../types.js';
import {
  resolveThinkingOptions,
  resolveApiKey,
  type ResolvedThinkingOptions,
  type ApiKeySource,
} from './types.js';
import { fetchWithRetry } from './retry.js';
import { CallTimingRecorder, withCallTiming, withChatTiming } from './call-timing.js';
import { buildProviderError, ProviderError } from './errors.js';
import type { RateLimitConfig } from './rate-limiter.js';
import { AdapterGovernors, type ScopeGovernor } from './governor-pool.js';
import {
  builtinTableRateMultiplier,
  isBuiltinTablePricingEligible,
} from './builtin-table-pricing.js';
import { assertSafeProviderBaseUrl } from '../http-transport.js';
import type { InputAudioPart, InputContentPart, InputMediaSource, ModelInput } from '../input.js';
import type { RecordedAudioSource } from '../transcription.js';
import { UnsupportedModelInputError } from '../errors.js';
import { firstRichPart, richInputParts, type RichModality } from './rich-input.js';
import { resolveAudioFormat } from './audio-format.js';
import { openAIChatFinishReason, reportedString } from './response-metadata.js';

/**
 * Input modalities a profile declares for the OpenAI-compatible wire format.
 * Declaring a modality is the ONLY way a profile opts in: the engine derives
 * `inputCapabilities`, `validateInput`, and the rich-part builder from this,
 * never from the provider's name.
 */
export type ProfileInputModalities = {
  image?: { sources: readonly InputMediaSource['type'][] };
  audio?: {
    sources: readonly RecordedAudioSource['type'][];
    /** Closed media type → `input_audio.format` table (see `audio-format.ts`). */
    formats: Readonly<Record<string, string>>;
  };
};

/** Feature text for a media type this profile's closed table cannot map.
 * A missing media type is named as missing — never rendered as `'undefined'`. */
function unmappableMediaTypeFeature(mediaType: string | undefined): string {
  return mediaType === undefined ? 'audio media type (missing)' : `audio media type '${mediaType}'`;
}

function compatibleInlineBase64(
  source: Extract<InputMediaSource | RecordedAudioSource, { type: 'bytes' | 'base64' }>,
): string {
  return source.type === 'base64'
    ? source.data
    : Buffer.from(source.data.buffer, source.data.byteOffset, source.data.byteLength).toString(
        'base64',
      );
}

/**
 * Build the wire `content` array for one array-content message.
 *
 * Used for the caller's input AND for user history turns, so a continuation
 * request reproduces a rich part byte-for-byte at the same ordinal index.
 *
 * Every rejection here is a builder-level guard, not the primary gate: the
 * runtime capability check and `validateInput` reject the same shapes earlier.
 * It exists so a preflight regression cannot silently render a part the
 * effective profile never declared (e.g. images on `openai:`, fork F4).
 */
export function compatibleRichParts(
  parts: readonly InputContentPart[],
  model: string,
  modalities: ProfileInputModalities,
  provider: string,
): Array<Record<string, unknown>> {
  const reject = (modality: RichModality, source: string, feature?: string) =>
    new UnsupportedModelInputError({
      provider,
      model,
      modality,
      source,
      ...(feature ? { feature } : {}),
    });
  const content: Array<Record<string, unknown>> = [];
  for (const part of parts) {
    if (part.type === 'text') {
      content.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'audio') {
      const { source } = part;
      const audio = modalities.audio;
      if (!audio) throw reject('audio', source.type, 'audio input');
      if (source.type === 'provider-file' || !audio.sources.includes(source.type)) {
        throw reject('audio', source.type);
      }
      const format = resolveAudioFormat(audio.formats, source.mediaType);
      if (format === undefined) {
        throw reject('audio', source.type, unmappableMediaTypeFeature(source.mediaType));
      }
      content.push({
        type: 'input_audio',
        // Caller base64 passes through verbatim — never decoded and re-encoded.
        input_audio: { data: compatibleInlineBase64(source), format },
      });
      if (part.label) content.push({ type: 'text', text: `[Audio: ${part.label}]` });
      continue;
    }
    if (part.type !== 'image') {
      // A future `InputContentPart` variant must fail loudly rather than fall
      // through to the image mapping below and be sent as a mislabelled block.
      const unmapped: never = part;
      throw new UnsupportedModelInputError({
        provider,
        model,
        modality: (unmapped as { type: string }).type,
        feature: 'this input modality',
      });
    }
    const { source } = part;
    const image = modalities.image;
    if (!image) throw reject('image', source.type, 'image input for this model');
    if (source.type === 'provider-file' || !image.sources.includes(source.type)) {
      throw reject('image', source.type);
    }
    content.push({
      type: 'image_url',
      image_url: {
        url:
          source.type === 'url'
            ? source.url
            : `data:${source.mediaType};base64,${compatibleInlineBase64(source)}`,
      },
    });
    if (part.label) content.push({ type: 'text', text: `[Image: ${part.label}]` });
  }
  return content;
}

/** Every audio part carried by one validation request, input first then history. */
function requestAudioParts(
  input: ModelInput,
  history: readonly ChatMessage[],
): readonly InputAudioPart[] {
  return [input, ...history.map((message) => message.content)]
    .flatMap((content) => richInputParts(content))
    .filter((part): part is InputAudioPart => part.type === 'audio');
}

// ===========================================================================
// Generic OpenAI-compatible provider engine.
//
// Every endpoint that speaks the OpenAI `/v1/chat/completions` wire format
// (aggregators, non-Big-3 labs, self-hosted runtimes, enterprise clouds) is
// served by ONE engine parameterized by a `ProviderProfile`. `OpenAIProvider`
// (in openai.ts) is the canonical profile. New providers are profiles + a
// registry factory line — no new request builder or SSE parser per provider.
//
// Design ref: .internal/spec/19-provider-expansion.md
// ===========================================================================

/**
 * A profile value that may legitimately differ per model within one provider.
 * Mirrors the model-aware shape of OpenAI's `clampReasoningEffort(model, …)`.
 * Use a function ONLY where the provider's constraints are genuinely per-model
 * (e.g. xAI reasoning vs chat variants, Mistral `magistral-*`); a plain value
 * otherwise.
 */
export type PerModel<T> = T | ((model: string) => T);

/** Resolve a {@link PerModel} value against a concrete model id. */
export function resolvePerModel<T>(value: PerModel<T> | undefined, model: string, fallback: T): T {
  if (value === undefined) return fallback;
  return typeof value === 'function' ? (value as (m: string) => T)(model) : value;
}

/**
 * Auth header shape.
 * - `'bearer'` → `Authorization: Bearer <key>` (OpenAI and most providers).
 * - `'api-key'` → `api-key: <key>` (Azure OpenAI key auth — no scheme).
 * - object → arbitrary header name + optional scheme prefix.
 */
export type AuthHeader = 'bearer' | 'api-key' | { header: string; scheme?: string };

/** `[inputRatePerToken, outputRatePerToken, cachedInputMultiplier]`. */
export type PricingTable = Record<string, [number, number, number]>;

/**
 * How per-call cost is derived. A miss is **never** silently `0` — it surfaces
 * as `undefined` ("unmeasured") so `ctx.budget()` doesn't treat paid models as
 * free. See spec §6.
 */
export type PricingSource =
  | {
      kind: 'table';
      table: PricingTable;
      /** Exact matching prevents a future sibling from inheriting a base price. */
      match?: 'prefix' | 'exact';
    }
  /** Provider reports per-call cost in `usage.cost` (OpenRouter credits ≈ USD). */
  | { kind: 'from-response' }
  /** Local/self-hosted: cost is genuinely 0. */
  | { kind: 'zero' }
  /** Non-token billing (credits/DBU/neurons): cost is unknowable → `undefined`. */
  | { kind: 'unknown' };

/** How reasoning/thinking text is captured from a response (chat + stream). */
export type ReasoningCapture =
  /** None — OpenAI Chat Completions has no reasoning surface. */
  | 'none'
  /** `message.reasoning_content` / `delta.reasoning_content` (DeepSeek, Fireworks, Together…). */
  | 'reasoning_content'
  /** `message.reasoning` / `delta.reasoning` (Groq, Cloudflare). */
  | 'reasoning'
  /** OpenRouter: `message.reasoning` text + `reasoning_details[]` for round-tripping. */
  | 'reasoning_details'
  /** Inline `<think>…</think>` tags inside content (local R1-style models). */
  | 'think_tags';

/**
 * Stateful, TURN-AWARE round-trip of captured reasoning on the next request.
 * `'on-tool-call-turns'`: echo the captured reasoning back (via
 * `providerMetadata`) on an assistant message that carried `tool_calls`, and
 * only then. DeepSeek's `deepseek-reasoner` 400s on a tool loop if reasoning is
 * not echoed on the tool-call turn; on a plain turn it must NOT be echoed.
 */
export type ReasoningRoundTrip = 'none' | 'on-tool-call-turns';

/**
 * Mutates the request body to encode the resolved effort/thinking options into
 * this provider's wire vocabulary. Returns `{ stripTemperature }` when the
 * provider rejects/ignores `temperature` while reasoning is active.
 */
export type ReasoningEmit = (
  body: Record<string, unknown>,
  resolved: ResolvedThinkingOptions,
  model: string,
) => { stripTemperature?: boolean } | void;

/** Per-profile reasoning behavior — decoupled from any model-name regex. */
export type ReasoningProfile = {
  /** Write the unified `effort`/`thinkingBudget` into the request body. */
  emit: ReasoningEmit;
  /** Read reasoning text out of responses/streams. */
  capture: ReasoningCapture;
  /** Echo captured reasoning back on subsequent requests. Default `'none'`. */
  roundTrip?: ReasoningRoundTrip;
};

/** Wire-quirk capability flags. Each defaults to the OpenAI-correct value. */
export type CapabilityFlags = {
  /**
   * Emit `messages[].name` when set on a ChatMessage. OpenAI: true. Groq 400s
   * on it → false. Message-level (not reachable via `providerOptions`).
   */
  emitsMessageName?: boolean;
  /**
   * Engine-COMPUTED request params to strip before sending (provider rejects
   * them). `PerModel` because constraints are often per-model (e.g. `stop`
   * 400s only on Grok reasoning variants). Stripping runs AFTER the
   * `providerOptions` merge but EXEMPTS keys the user set explicitly there —
   * re-introducing a forbidden param via `providerOptions` is "you-asked-for-it".
   */
  forbiddenParams?: PerModel<string[]>;
  /**
   * Provider honors `response_format` `json_schema` strict mode. When false and
   * a `json_schema` format is requested, fall back to `{ type: 'json_object' }`.
   */
  supportsJsonSchema?: PerModel<boolean>;
  /**
   * Provider returns usage in the final stream chunk via
   * `stream_options.include_usage`. When false, don't request it.
   */
  supportsStreamUsage?: boolean;
  /**
   * Rich input modalities this provider carries on the Chat Completions wire.
   * Absent (the default) means text only: the engine rejects every rich part,
   * declares no capability to the runtime, and passes array content through
   * untouched — byte-identical to the pre-audio engine. Adding a modality here
   * is the single opt-in switch; the engine never infers one from the name.
   */
  inputModalities?: ProfileInputModalities;
};

/**
 * A provider definition. The engine reads ONLY this — adding a provider is
 * adding a profile, not new engine code.
 */
export type ProviderProfile = {
  /** Machine name = `Provider.name` and the `provider:` URI scheme key. */
  name: string;
  /** Human label used in error messages (defaults to {@link name}). */
  label?: string;
  /** Base URL used when neither a constructor arg nor env var is set. */
  defaultBaseUrl: string;
  /**
   * Require an explicit base URL (config `baseUrl` or `envBaseUrl`) — throw at
   * construction if neither is set. For providers like Azure whose base URL is
   * account/resource-specific and has no usable default.
   */
  requireExplicitBaseUrl?: boolean;
  /** Env var consulted for the base URL (after the constructor arg). */
  envBaseUrl?: string;
  /** Env var consulted for the API key (after the constructor arg). */
  envApiKey?: string;
  /** Auth header shape. Default `'bearer'`. */
  authHeader?: AuthHeader;
  /** Extra static headers merged into every request. */
  headers?: Record<string, string>;
  /** Allow an empty API key (local servers) → no auth header. Default false. */
  allowMissingApiKey?: boolean;
  /** How cost is derived. */
  pricing: PricingSource;
  /** Reasoning behavior. */
  reasoning: ReasoningProfile;
  /** Wire-quirk capability flags. */
  capabilities?: CapabilityFlags;
  /** Map a message role → wire role for a model. Default identity. */
  roleFor?: (role: ChatRole, model: string) => string;
  /** Output-token field name. Default `'max_completion_tokens'`. */
  maxTokensField?: 'max_completion_tokens' | 'max_tokens';
  /** Send `parallel_tool_calls: true` when tools are present. Default off. */
  parallelToolCalls?: PerModel<boolean>;
  /**
   * Static body fields merged BEFORE `providerOptions` (e.g. OpenRouter
   * `usage: { include: true }`). Treated as engine-computed for forbiddenParams.
   */
  requestDefaults?: Record<string, unknown>;
};

// ---------------------------------------------------------------------------
// Generic table pricing (shared with openai.ts's estimateOpenAICost).
// ---------------------------------------------------------------------------

const SORTED_KEYS_CACHE = new WeakMap<PricingTable, string[]>();

function sortedKeys(table: PricingTable): string[] {
  let keys = SORTED_KEYS_CACHE.get(table);
  if (!keys) {
    keys = Object.keys(table).sort((a, b) => b.length - a.length);
    SORTED_KEYS_CACHE.set(table, keys);
  }
  return keys;
}

/**
 * A provider-reported token count, or `undefined` when the wire value is not a
 * usable one. JSON can carry anything here (`null`, `"80"`, `-1`, `12.5`,
 * `1e18`), and a bad count must never reach pricing, `ctx.totalCost`, or a span
 * attribute — so it is dropped rather than coerced.
 */
export function reportedTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Look up per-token pricing by exact match, then longest-prefix match (for
 * versioned snapshots like `gpt-4o-2024-05-13`). Returns `undefined` on a miss —
 * callers MUST treat that as "unknown cost", never as free.
 */
export function priceFromTable(
  table: PricingTable,
  model: string,
  promptTokens: number,
  completionTokens: number,
  cachedTokens?: number,
  match: 'prefix' | 'exact' = 'prefix',
): number | undefined {
  const cached = cachedTokens ?? 0;
  if (
    !Number.isSafeInteger(promptTokens) ||
    !Number.isSafeInteger(completionTokens) ||
    !Number.isSafeInteger(cached) ||
    promptTokens < 0 ||
    completionTokens < 0 ||
    cached < 0 ||
    cached > promptTokens
  ) {
    return undefined;
  }
  let pricing = table[model];
  if (!pricing && match === 'prefix') {
    for (const key of sortedKeys(table)) {
      if (model.startsWith(key)) {
        pricing = table[key];
        break;
      }
    }
  }
  if (!pricing) return undefined;
  const [inputRate, outputRate, cacheMultiplier] = pricing;
  const inputCost = (promptTokens - cached) * inputRate + cached * inputRate * cacheMultiplier;
  return inputCost + completionTokens * outputRate;
}

// ---------------------------------------------------------------------------
// <think> tag streaming scanner (for the `think_tags` capture mode).
//
// A `<think>` or `</think>` tag can split across SSE chunk boundaries, so we
// keep a small buffer of trailing characters that could be the start of a tag.
// ---------------------------------------------------------------------------

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/** Longest suffix of `s` that is a strict prefix of `tag` (for partial-tag carry). */
function partialTagSuffixLen(s: string, tag: string): number {
  const max = Math.min(s.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (tag.startsWith(s.slice(s.length - n))) return n;
  }
  return 0;
}

/**
 * Incremental scanner that separates streamed content into visible text and
 * `<think>…</think>` reasoning, tolerating tags split across chunks.
 */
export class ThinkTagScanner {
  private buffer = '';
  private inside = false;

  push(chunk: string): { text: string; thinking: string } {
    this.buffer += chunk;
    let text = '';
    let thinking = '';

    // Process complete tags while present; otherwise emit all-but-a-possible
    // partial-tag tail and keep the tail buffered.
    for (;;) {
      const tag = this.inside ? THINK_CLOSE : THINK_OPEN;
      const idx = this.buffer.indexOf(tag);
      if (idx === -1) {
        // No full tag. Hold back a tail that could be the start of `tag`.
        const hold = partialTagSuffixLen(this.buffer, tag);
        const emit = this.buffer.slice(0, this.buffer.length - hold);
        if (this.inside) thinking += emit;
        else text += emit;
        this.buffer = this.buffer.slice(this.buffer.length - hold);
        break;
      }
      // Emit everything before the tag to the current channel, then flip.
      const before = this.buffer.slice(0, idx);
      if (this.inside) thinking += before;
      else text += before;
      this.buffer = this.buffer.slice(idx + tag.length);
      this.inside = !this.inside;
    }

    return { text, thinking };
  }

  /** Flush any residual buffer at stream end (treat as the current channel). */
  flush(): { text: string; thinking: string } {
    const rest = this.buffer;
    this.buffer = '';
    return this.inside ? { text: '', thinking: rest } : { text: rest, thinking: '' };
  }
}

/** Strip `<think>…</think>` from a complete (non-streamed) content string. */
export function extractThinkTags(content: string): { content: string; thinking: string } {
  const scanner = new ThinkTagScanner();
  const a = scanner.push(content);
  const b = scanner.flush();
  return { content: a.text + b.text, thinking: a.thinking + b.thinking };
}

// ---------------------------------------------------------------------------
// Reasoning emit builders (shared by presets).
// ---------------------------------------------------------------------------

/**
 * Build a {@link ReasoningEmit} that writes a top-level `reasoning_effort`
 * string (OpenAI-style; used by xAI, Groq, Mistral). `map` returns the wire
 * value for the resolved options + model, or `undefined` to emit nothing
 * (e.g. reasoning disabled, or a model that rejects the field).
 */
export function reasoningEffortEmit(
  map: (resolved: ResolvedThinkingOptions, model: string) => string | undefined,
): ReasoningEmit {
  return (body, resolved, model) => {
    const value = map(resolved, model);
    if (value) body.reasoning_effort = value;
  };
}

/**
 * Build a {@link ReasoningEmit} that writes OpenRouter/Vercel's nested
 * `reasoning` object. effort and max_tokens are MUTUALLY EXCLUSIVE there, so a
 * positive `thinkingBudget` emits `{ max_tokens }`, an active effort emits
 * `{ effort }`, and disabled reasoning emits `{ enabled: false }`.
 */
export function reasoningObjectEmit(
  mapEffort: (effort: Exclude<Effort, 'none'>, model: string) => string,
): ReasoningEmit {
  return (body, resolved, model) => {
    if (resolved.hasBudgetOverride) {
      body.reasoning = { max_tokens: resolved.thinkingBudget };
    } else if (resolved.activeEffort) {
      body.reasoning = { effort: mapEffort(resolved.activeEffort, model) };
    } else if (resolved.thinkingDisabled) {
      body.reasoning = { enabled: false };
    }
  };
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/** Round-trip payload stashed in `providerMetadata` for reasoning echo. */
/**
 * The wire fields we will echo back on a tool-call turn. A CLOSED union: the
 * round-trip key comes from `providerMetadata` (externally settable via
 * `Session.send`), and is used as a dynamic body key, so it must never be
 * allowed to inject/overwrite an arbitrary field like `model` or `messages`.
 */
const ROUND_TRIP_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_details'] as const;
type RoundTripField = (typeof ROUND_TRIP_FIELDS)[number];
type RoundTripReasoning = { provider: string; field: RoundTripField; value: unknown };

function isRoundTripField(field: unknown): field is RoundTripField {
  return typeof field === 'string' && (ROUND_TRIP_FIELDS as readonly string[]).includes(field);
}

function normalizeMessageContent(content: OpenAIChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (!Array.isArray(content)) return '';

  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      return '';
    })
    .join('');
}

export type OpenAICompatibleOptions = {
  profile: ProviderProfile;
  /** API key or a per-request resolver (expiring tokens). See {@link ApiKeySource}. */
  apiKey?: ApiKeySource;
  baseUrl?: string;
  /** Permit a non-loopback HTTP endpoint for this provider instance. */
  dangerouslyAllowInsecureHttp?: boolean;
  /** Override the profile's auth header shape (e.g. Azure Entra bearer tokens). */
  authHeader?: AuthHeader;
  rateLimit?: RateLimitConfig;
};

/**
 * Generic provider over the OpenAI `/v1/chat/completions` wire format, raw
 * `fetch`, zero SDK dependencies. Parameterized by a {@link ProviderProfile}.
 */
export class OpenAICompatibleProvider implements Provider {
  readonly name: string;
  readonly reportsRequestLifecycle = true as const;

  /**
   * Modalities the effective profile declares for this model. A blank model
   * declares nothing, so a rich request against one fails validation exactly
   * as it did before any modality existed.
   */
  protected inputModalities(model: string): ProfileInputModalities {
    return model.trim().length > 0 ? (this.profile.capabilities?.inputModalities ?? {}) : {};
  }

  inputCapabilities(model: string): InputModalitySupport {
    const { image, audio } = this.inputModalities(model);
    return {
      ...(image ? { image: { sources: image.sources } } : {}),
      // `formats` is engine-internal wire detail; the runtime contract is the
      // accepted source kinds only.
      ...(audio ? { audio: { sources: audio.sources } } : {}),
    };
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
    // The reported modality is derived from the offending part, never hardcoded.
    const fail = (source?: string, feature?: string): never =>
      failWith(firstRichPart(request.input, request.history)?.type ?? 'image', source, feature);
    const modalities = this.inputModalities(effectiveModel);
    // A profile that declares no audio transport rejects audio here as well as
    // at the runtime gate, keeping the adapter authoritative on its own wire
    // format. The runtime gate remains the fail-closed layer for providers that
    // predate `validateInput`-level audio awareness.
    const audioPart = firstRichPart(request.input, request.history, 'audio');
    if (audioPart && !modalities.audio) {
      failWith('audio', audioPart.source.type, 'audio input');
    }
    if (
      request.providerOptions &&
      'model' in request.providerOptions &&
      (typeof modelOverride !== 'string' || modelOverride.trim().length === 0)
    ) {
      fail(undefined, 'invalid model providerOptions');
    }
    // Without declared image support the engine can carry exactly one rich
    // shape: an audio-bearing request. Every other rich request — an image part
    // (fork F4 keeps images off `openai:`), or a blank effective model — is
    // rejected with the same triple the engine reported before audio existed.
    const imagePart = firstRichPart(request.input, request.history, 'image');
    if (!modalities.image && (!audioPart || imagePart)) {
      // The offending part is an image (or, with no rich part reachable here,
      // the historical image-era default for a blank effective model).
      failWith('image', undefined, 'image input for this model');
    }
    if (request.providerOptions && 'messages' in request.providerOptions) {
      fail(undefined, 'raw messages providerOptions');
    }
    for (const message of request.history) {
      if (!Array.isArray(message.content)) continue;
      if (message.role !== 'user') fail(undefined, 'rich non-user history');
      if (
        message.content.some(
          (part) => part.type === 'image' && part.source.type === 'provider-file',
        )
      ) {
        failWith('image', 'provider-file');
      }
    }
    if (
      Array.isArray(request.input) &&
      request.input.some((part) => part.type === 'image' && part.source.type === 'provider-file')
    ) {
      failWith('image', 'provider-file');
    }
    // Audio the profile declares but this wire cannot express faithfully:
    // a source kind Chat Completions has no field for, or a media type outside
    // the profile's closed format table. Covered for input AND user history so
    // a continuation request cannot fail later than the first one.
    const audio = modalities.audio;
    if (audio) {
      for (const part of requestAudioParts(request.input, request.history)) {
        const source = part.source;
        if (!audio.sources.includes(source.type)) failWith('audio', source.type);
        if (resolveAudioFormat(audio.formats, source.mediaType) === undefined) {
          failWith('audio', source.type, unmappableMediaTypeFeature(source.mediaType));
        }
      }
    }
    return { effectiveModel };
  }

  /** `json_schema` is honored natively when the profile's `supportsJsonSchema`
   *  capability is true for this model (the default); otherwise the engine
   *  downgrades the request to plain `json_object` (see `buildRequestBody`),
   *  which does NOT enforce the schema shape. */
  nativeStructuredOutputSupport(model: string): 'schema' | 'downgraded' {
    const supportsSchema = resolvePerModel(
      this.profile.capabilities?.supportsJsonSchema,
      model,
      true,
    );
    return supportsSchema ? 'schema' : 'downgraded';
  }

  protected readonly profile: ProviderProfile;
  protected readonly baseUrl: string;
  /** A key string, or a resolver invoked per request (expiring tokens). */
  protected readonly apiKeySource: ApiKeySource;
  protected readonly authHeader?: AuthHeader;
  /**
   * Namespaced so it cannot collide with a member a downstream subclass
   * declares. A plain property (not `#private` or a WeakMap keyed by `this`)
   * so a caller's own Proxy around the adapter still reaches it.
   */
  private readonly axlRateGovernors: AdapterGovernors;

  constructor(options: OpenAICompatibleOptions) {
    const p = options.profile;
    this.profile = p;
    this.name = p.name;
    this.apiKeySource =
      options.apiKey ?? (p.envApiKey ? process.env[p.envApiKey] : undefined) ?? '';
    this.authHeader = options.authHeader;
    const envBase = p.envBaseUrl ? process.env[p.envBaseUrl] : undefined;
    const explicitBase = options.baseUrl ?? envBase;
    this.baseUrl = (explicitBase ?? p.defaultBaseUrl).replace(/\/$/, '');
    assertSafeProviderBaseUrl(
      this.baseUrl,
      `${p.label ?? p.name} provider`,
      options.dangerouslyAllowInsecureHttp,
    );
    this.axlRateGovernors = new AdapterGovernors(
      this,
      {
        family: p.name,
        baseUrl: this.baseUrl,
        apiKeySource: this.apiKeySource,
        adapterName: p.name,
      },
      options.rateLimit,
    );

    const label = p.label ?? p.name;
    if (p.requireExplicitBaseUrl && explicitBase === undefined) {
      const env = p.envBaseUrl ? ` or ${p.envBaseUrl}` : '';
      throw new Error(
        `${label} requires a base URL. Set providers.${p.name}.baseUrl${env} ` +
          `(it is resource-specific and has no default).`,
      );
    }
    // Eager validation for the STRING case (fail fast at construction). A
    // function source can't be awaited here — it's validated per request in
    // resolveKey().
    if (typeof this.apiKeySource === 'string' && !this.apiKeySource && !p.allowMissingApiKey) {
      const env = p.envApiKey ?? 'the API key env var';
      throw new Error(`${label} API key is required. Set ${env} or pass apiKey in options.`);
    }
  }

  /**
   * The rate governor for one call to `model` (the effective wire model), from
   * the runtime's per-scope pool. Every scope has one (with no `rateLimit` it
   * caps nothing until a rate-limit 429). Subclasses that issue their own
   * `fetchWithRetry` pass this as `governor`.
   */
  protected governorFor(model: string): ScopeGovernor {
    return this.axlRateGovernors.governorFor(model);
  }

  /** Resolve the API key for one request, validating against allowMissingApiKey. */
  protected async resolveKey(): Promise<string> {
    const key = await resolveApiKey(this.apiKeySource);
    if (!key && !this.profile.allowMissingApiKey) {
      const label = this.profile.label ?? this.profile.name;
      const env = this.profile.envApiKey ?? 'the API key env var';
      throw new Error(`${label} API key is required. Set ${env} or pass apiKey in options.`);
    }
    return key;
  }

  async chat(messages: ChatMessage[], options: ChatOptions): Promise<ProviderResponse> {
    // Resolve the key BEFORE entering fetchWithRetry so a slow token refresh
    // doesn't hold a rate-limiter permit.
    const headers = this.buildHeaders(await this.resolveKey());
    const body = this.buildRequestBody(messages, options, false);

    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const governor = this.governorFor(this.requestModel(body, options.model));
    const res = await fetchWithRetry(
      `${this.baseUrl}/chat/completions`,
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
      throw buildProviderError({
        provider: this.name,
        status: res.status,
        headers: res.headers,
        message: this.extractErrorMessage(errorBody, res.status),
        body: errorBody,
        timing: recorder.chatTiming(),
      });
    }

    const json = (await res.json()) as OpenAIChatResponse;
    return withChatTiming(
      recorder,
      this.parseResponse(json, this.requestModel(body, options.model), body),
    );
  }

  async *stream(messages: ChatMessage[], options: ChatOptions): AsyncGenerator<StreamChunk> {
    const headers = this.buildHeaders(await this.resolveKey());
    const body = this.buildRequestBody(messages, options, true);

    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const governor = this.governorFor(this.requestModel(body, options.model));
    const res = await fetchWithRetry(
      `${this.baseUrl}/chat/completions`,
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
      throw buildProviderError({
        provider: this.name,
        status: res.status,
        headers: res.headers,
        message: this.extractErrorMessage(errorBody, res.status),
        body: errorBody,
        timing: recorder.chatTiming(),
      });
    }
    if (!res.body) {
      throw new Error(`${this.profile.label ?? this.profile.name} stream response has no body`);
    }

    yield* withCallTiming(
      recorder,
      this.parseSSEStream(res.body, this.requestModel(body, options.model), body, recorder),
    );
  }

  // ---------------------------------------------------------------------------
  // Request building
  // ---------------------------------------------------------------------------

  protected buildHeaders(apiKey: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.profile.headers ?? {}),
    };
    if (apiKey) {
      const auth = this.authHeader ?? this.profile.authHeader ?? 'bearer';
      if (auth === 'bearer') headers.Authorization = `Bearer ${apiKey}`;
      else if (auth === 'api-key') headers['api-key'] = apiKey;
      else headers[auth.header] = auth.scheme ? `${auth.scheme} ${apiKey}` : apiKey;
    }
    return headers;
  }

  protected buildRequestBody(
    messages: ChatMessage[],
    options: ChatOptions,
    stream: boolean,
  ): Record<string, unknown> {
    const profile = this.profile;
    const resolved = resolveThinkingOptions(options);
    // providerOptions is merged last, so its string model override determines
    // every model-specific transformation synthesized by the engine. Other
    // providerOptions fields still merge last below and remain explicit escape
    // hatches over those synthesized values.
    const effectiveModel =
      typeof options.providerOptions?.model === 'string'
        ? options.providerOptions.model
        : options.model;

    const body: Record<string, unknown> = {
      model: effectiveModel,
      messages: messages.map((m) => this.formatMessage(m, effectiveModel)),
      stream,
    };

    // Reasoning emit (may request temperature stripping).
    const emitResult = profile.reasoning.emit(body, resolved, effectiveModel) ?? {};
    const stripTemperature = emitResult.stripTemperature ?? false;

    if (options.temperature !== undefined && !stripTemperature) {
      body.temperature = options.temperature;
    }

    if (options.maxTokens !== undefined) {
      body[profile.maxTokensField ?? 'max_completion_tokens'] = options.maxTokens;
    }

    if (options.stop) body.stop = options.stop;

    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools;
      if (resolvePerModel(profile.parallelToolCalls, effectiveModel, false)) {
        body.parallel_tool_calls = true;
      }
    }

    if (options.toolChoice !== undefined) body.tool_choice = options.toolChoice;

    if (options.responseFormat) {
      const supportsSchema = resolvePerModel(
        profile.capabilities?.supportsJsonSchema,
        effectiveModel,
        true,
      );
      body.response_format =
        options.responseFormat.type === 'json_schema' && !supportsSchema
          ? { type: 'json_object' }
          : options.responseFormat;
    }

    if (stream && (profile.capabilities?.supportsStreamUsage ?? true)) {
      body.stream_options = { include_usage: true };
    }

    // Static profile defaults, then user providerOptions (user wins).
    if (profile.requestDefaults) Object.assign(body, profile.requestDefaults);
    const userKeys = options.providerOptions ? Object.keys(options.providerOptions) : [];
    if (options.providerOptions) Object.assign(body, options.providerOptions);

    // Strip engine-computed forbidden params, but never the user's explicit overrides.
    const forbidden = resolvePerModel(profile.capabilities?.forbiddenParams, effectiveModel, []);
    for (const key of forbidden) {
      if (!userKeys.includes(key)) delete body[key];
    }

    this.validateFinalRequestBody(body);

    return body;
  }

  /** Native subclasses may reject model-invalid fields after providerOptions merge. */
  protected validateFinalRequestBody(_body: Record<string, unknown>): void {}

  protected formatMessage(msg: ChatMessage, model: string): Record<string, unknown> {
    const modalities = this.inputModalities(model);
    const out: Record<string, unknown> = {
      role: this.profile.roleFor ? this.profile.roleFor(msg.role, model) : msg.role,
      // History user turns go through the same builder as the caller's input,
      // so a rich part is reproduced identically in every continuation request.
      // Array content is routed UNCONDITIONALLY: a profile that declares no
      // modality has the builder reject every rich part (and pass text through)
      // rather than emitting raw `InputContentPart` objects on the wire.
      content: Array.isArray(msg.content)
        ? compatibleRichParts(msg.content, model, modalities, this.name)
        : msg.content,
    };
    if (msg.name && (this.profile.capabilities?.emitsMessageName ?? true)) out.name = msg.name;
    if (msg.tool_calls) out.tool_calls = msg.tool_calls;
    if (msg.tool_call_id) out.tool_call_id = msg.tool_call_id;

    // Turn-aware reasoning round-trip: echo captured reasoning only on assistant
    // messages that carried tool_calls.
    if (
      this.profile.reasoning.roundTrip === 'on-tool-call-turns' &&
      msg.role === 'assistant' &&
      msg.tool_calls &&
      msg.tool_calls.length > 0
    ) {
      const rt = msg.providerMetadata?.openaiCompatReasoning as
        | { provider?: unknown; field?: unknown; value?: unknown }
        | undefined;
      // Validate the field against the closed allowlist before using it as a
      // dynamic body key — a malformed/hostile history entry must not be able to
      // overwrite `model`, `messages`, etc. The provider/profile check prevents
      // one OpenAI-compatible backend's opaque reasoning payload from being
      // echoed to another backend when a session switches providers.
      if (
        rt &&
        rt.provider === this.name &&
        isRoundTripField(rt.field) &&
        rt.value !== undefined &&
        rt.value !== null
      ) {
        out[rt.field] = rt.value;
      }
    }

    return out;
  }

  // ---------------------------------------------------------------------------
  // Response parsing
  // ---------------------------------------------------------------------------

  protected extractErrorMessage(body: string, status: number): string {
    const label = this.profile.label ?? this.profile.name;
    try {
      const json = JSON.parse(body) as {
        error?: { message?: string };
        message?: string;
        detail?: string;
      };
      const message = json.error?.message ?? json.message ?? json.detail;
      if (message) return `${label} API error (${status}): ${message}`;
    } catch {
      // Not JSON — fall through to raw body.
    }
    return `${label} API error (${status}): ${body}`;
  }

  private requestModel(body: Record<string, unknown>, fallback: string): string {
    return typeof body.model === 'string' ? body.model : fallback;
  }

  private toUsage(raw: OpenAIUsage | undefined): ProviderResponse['usage'] {
    if (!raw) return undefined;
    // The audio split is spread conditionally: a consumer must be able to tell
    // "the provider reported no audio" (field absent) from "the provider
    // reported zero audio tokens" (field present, `0`), and a malformed count
    // is dropped rather than propagated into pricing or a span attribute.
    const audioInput = reportedTokenCount(raw.prompt_tokens_details?.audio_tokens);
    const audioOutput = reportedTokenCount(raw.completion_tokens_details?.audio_tokens);
    return {
      prompt_tokens: raw.prompt_tokens,
      completion_tokens: raw.completion_tokens,
      total_tokens: raw.total_tokens,
      reasoning_tokens: raw.completion_tokens_details?.reasoning_tokens,
      // DeepSeek reports the cache split at the top level rather than under
      // prompt_tokens_details. Preserve the normalized hit count for the
      // generic table estimator; its split is validated before pricing.
      cached_tokens: raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens,
      cache_write_tokens: raw.prompt_tokens_details?.cache_write_tokens,
      ...(audioInput !== undefined ? { audio_input_tokens: audioInput } : {}),
      ...(audioOutput !== undefined ? { audio_output_tokens: audioOutput } : {}),
    };
  }

  private reportedCost(raw: OpenAIUsage | undefined): number | undefined {
    if (!raw) return undefined;
    if (this.profile.name === 'xai') {
      const ticks = raw.cost_in_usd_ticks;
      return typeof ticks === 'number' && Number.isSafeInteger(ticks) && ticks >= 0
        ? ticks / 10_000_000_000
        : undefined;
    }
    return typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0
      ? raw.cost
      : undefined;
  }

  /**
   * The generic profile path stays flat and public. Native subclasses may
   * override this protected seam to use a provider-internal estimator without
   * widening `PricingSource` or `ProviderProfile`.
   */
  protected computeCost(
    model: string,
    usage: ProviderResponse['usage'],
    reportedCost: number | undefined,
    context?: { request?: Record<string, unknown>; response?: OpenAIModelResponse },
  ): number | undefined {
    const p = this.profile.pricing;
    if (p.kind === 'zero') return 0;
    if (!usage) return undefined;
    switch (p.kind) {
      case 'unknown':
        return undefined;
      case 'from-response':
        return typeof reportedCost === 'number' &&
          Number.isFinite(reportedCost) &&
          reportedCost >= 0
          ? reportedCost
          : undefined;
      case 'table': {
        // `PricingTable` cannot express an audio rate — the public tuple shape
        // is deliberately unchanged — so a call that billed audio tokens is
        // UNKNOWN, not cheap. Pricing `prompt_tokens` wholesale at the text
        // input rate here would under-report an audio call by an order of
        // magnitude, and `ctx.budget()` would then enforce confidently against
        // it, which is strictly worse than the unpriced lower bound. The same
        // holds for audio OUTPUT tokens against the table's text output rate.
        // Reachable through a custom profile that declares audio alongside
        // table pricing; a reported `0` still prices, and no built-in table
        // profile declares audio today (`openrouter` is `from-response`).
        if (
          (typeof usage.audio_input_tokens === 'number' && usage.audio_input_tokens > 0) ||
          (typeof usage.audio_output_tokens === 'number' && usage.audio_output_tokens > 0)
        ) {
          return undefined;
        }
        const pricingContext = {
          baseUrl: this.baseUrl,
          request: context?.request,
          response: context?.response,
        };
        if (!isBuiltinTablePricingEligible(this.profile, pricingContext)) return undefined;
        // Guard against NaN from a provider that reports malformed token counts —
        // a NaN cost would poison budget totals and the axl.agent.cost span.
        const c = priceFromTable(
          p.table,
          model,
          usage.prompt_tokens,
          usage.completion_tokens,
          usage.cached_tokens,
          p.match,
        );
        return c !== undefined && Number.isFinite(c)
          ? c * builtinTableRateMultiplier(this.profile, pricingContext)
          : undefined;
      }
      default: {
        // Exhaustiveness: a new PricingSource variant must be wired here, not
        // silently fall through to an "unknown"-looking undefined.
        const _exhaustive: never = p;
        throw new Error(`Unhandled pricing source: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  protected parseResponse(
    json: OpenAIChatResponse,
    model: string,
    request?: Record<string, unknown>,
  ): ProviderResponse {
    const message = json.choices?.[0]?.message ?? {};
    let content = normalizeMessageContent(message.content);
    let thinking: string | undefined;
    let roundTrip: RoundTripReasoning | undefined;

    switch (this.profile.reasoning.capture) {
      case 'reasoning_content':
        if (typeof message.reasoning_content === 'string') {
          thinking = message.reasoning_content;
          roundTrip = {
            provider: this.name,
            field: 'reasoning_content',
            value: message.reasoning_content,
          };
        }
        break;
      case 'reasoning':
        if (typeof message.reasoning === 'string') {
          thinking = message.reasoning;
          roundTrip = { provider: this.name, field: 'reasoning', value: message.reasoning };
        }
        break;
      case 'reasoning_details':
        if (typeof message.reasoning === 'string') thinking = message.reasoning;
        if (message.reasoning_details !== undefined) {
          roundTrip = {
            provider: this.name,
            field: 'reasoning_details',
            value: message.reasoning_details,
          };
        }
        break;
      case 'think_tags': {
        const ex = extractThinkTags(content);
        content = ex.content;
        if (ex.thinking) thinking = ex.thinking;
        break;
      }
      case 'none':
        break;
      default: {
        const _exhaustive: never = this.profile.reasoning.capture;
        throw new Error(`Unhandled reasoning capture: ${String(_exhaustive)}`);
      }
    }

    const usage = this.toUsage(json.usage);
    const cost = this.computeCost(json.model ?? model, usage, this.reportedCost(json.usage), {
      request,
      response: json,
    });
    const costProvenance = this.costProvenance(cost);
    const rawFinishReason = reportedString(json.choices?.[0]?.finish_reason);

    return {
      content,
      ...(rawFinishReason !== undefined
        ? {
            rawFinishReason,
            finishReason: openAIChatFinishReason(rawFinishReason),
          }
        : {}),
      ...(reportedString(json.id) !== undefined ? { responseId: json.id } : {}),
      ...(reportedString(json.model) !== undefined ? { responseModel: json.model } : {}),
      costProvenance,
      thinking_content: thinking || undefined,
      tool_calls: message.tool_calls?.map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: { name: tc.function.name, arguments: tc.function.arguments },
      })),
      usage,
      cost,
      providerMetadata: this.roundTripMetadata(roundTrip),
    };
  }

  /**
   * How this profile's `computeCost` derived its figure. `'from-response'`
   * profiles (OpenRouter, xAI) echo a vendor-supplied USD amount and are
   * authoritative; table and zero pricing are Axl estimates. Native subclasses
   * that override `computeCost` override this alongside it.
   */
  protected costProvenance(cost: number | undefined): ProviderResponse['costProvenance'] {
    if (cost === undefined) return undefined;
    return this.profile.pricing.kind === 'from-response'
      ? 'provider_reported'
      : 'price_table_estimate';
  }

  private roundTripMetadata(
    rt: RoundTripReasoning | undefined,
  ): Record<string, unknown> | undefined {
    if (
      !rt ||
      this.profile.reasoning.roundTrip === undefined ||
      this.profile.reasoning.roundTrip === 'none'
    ) {
      return undefined;
    }
    return rt.value === undefined || rt.value === null ? undefined : { openaiCompatReasoning: rt };
  }

  // ---------------------------------------------------------------------------
  // SSE streaming
  // ---------------------------------------------------------------------------

  /**
   * PRIVATE, and deliberately not an extension point. It was `protected`, but
   * nothing in or out of this repo overrides it, and `protected` could not
   * carry the guarantee it appeared to: TypeScript checks an override for
   * assignability, and a function type with fewer parameters is assignable to
   * one with more — so an override that simply dropped the recorder still
   * compiled and then reported `wireMs === ttfbMs` for the whole subclass. Its
   * type is not exported from the barrel either, so a subclass author could not
   * name what they were required to accept.
   *
   * A provider with a different wire format implements `Provider` (see
   * docs/providers.md); an OpenAI-compatible one adds a `ProviderProfile`.
   * Neither needs to reach in here.
   */
  private async *parseSSEStream(
    body: ReadableStream<Uint8Array>,
    model: string,
    request: Record<string, unknown> | undefined,
    timing: CallTimingRecorder,
  ): AsyncGenerator<StreamChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let usageData: OpenAIUsage | undefined;
    let pricingResponse: OpenAIModelResponse | undefined;
    let responseId: string | undefined;
    let responseModel: string | undefined;
    let rawFinishReason: string | undefined;

    const capture = this.profile.reasoning.capture;
    const thinkScanner = capture === 'think_tags' ? new ThinkTagScanner() : undefined;
    // Accumulators for reasoning round-trip during streaming.
    let reasoningText = '';
    const reasoningDetails: unknown[] = [];

    const indexToId = new Map<number, string>();
    // Deltas that arrived before the tool call's `id` is known are buffered by
    // index, then flushed under the real id once it appears — emitting a
    // synthetic `__pending_` id and later switching to the real id would make
    // the downstream accumulator (which keys on id) treat one call as two.
    const pendingToolCalls = new Map<number, { name?: string; arguments: string }>();

    // Flush any tool-call buffers whose id never arrived (malformed provider) so
    // the call isn't silently dropped — under a stable synthetic id per index.
    const flushPendingToolCalls = (): StreamChunk[] => {
      const out: StreamChunk[] = [];
      for (const [index, buf] of pendingToolCalls) {
        out.push({
          type: 'tool_call_delta',
          id: `__toolcall_${index}`,
          name: buf.name,
          arguments: buf.arguments,
        });
      }
      pendingToolCalls.clear();
      return out;
    };

    const makeDone = (): StreamChunk => {
      const usage = this.toUsage(usageData);
      let providerMetadata: Record<string, unknown> | undefined;
      if (this.profile.reasoning.roundTrip === 'on-tool-call-turns') {
        if (capture === 'reasoning_details' && reasoningDetails.length > 0) {
          providerMetadata = {
            openaiCompatReasoning: {
              provider: this.name,
              field: 'reasoning_details',
              value: reasoningDetails,
            },
          };
        } else if ((capture === 'reasoning_content' || capture === 'reasoning') && reasoningText) {
          providerMetadata = {
            openaiCompatReasoning: { provider: this.name, field: capture, value: reasoningText },
          };
        }
      }
      const cost = this.computeCost(
        pricingResponse?.model ?? model,
        usage,
        this.reportedCost(usageData),
        {
          request,
          response: pricingResponse,
        },
      );
      return {
        type: 'done',
        ...(rawFinishReason !== undefined
          ? { rawFinishReason, finishReason: openAIChatFinishReason(rawFinishReason) }
          : {}),
        ...(responseId !== undefined ? { responseId } : {}),
        ...(responseModel !== undefined ? { responseModel } : {}),
        usage,
        cost,
        costProvenance: this.costProvenance(cost),
        providerMetadata,
      };
    };

    try {
      for (;;) {
        const { done, value } = await timing.read(reader);
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(':')) continue;

          if (trimmed === 'data: [DONE]') {
            if (thinkScanner) {
              const flushed = thinkScanner.flush();
              if (flushed.text) yield { type: 'text_delta', content: flushed.text };
              if (flushed.thinking) yield { type: 'thinking_delta', content: flushed.thinking };
            }
            yield* flushPendingToolCalls();
            yield makeDone();
            return;
          }

          if (!trimmed.startsWith('data: ')) continue;

          let parsed: OpenAIStreamChunk;
          try {
            parsed = JSON.parse(trimmed.slice(6)) as OpenAIStreamChunk;
          } catch {
            continue;
          }

          if (parsed.error) {
            const message =
              typeof parsed.error.message === 'string'
                ? parsed.error.message
                : `${this.profile.label ?? this.profile.name} stream error`;
            // Mid-stream failure: headers and body bytes already arrived, so
            // stream semantics apply. `status: 0` here means "the provider gave
            // us no HTTP status to map", NOT "no response" — timing presence
            // keys off the response, not off the status.
            throw new ProviderError({
              provider: this.name,
              status: 0,
              retryable: false,
              message,
              body: JSON.stringify(parsed.error),
              timing: timing.streamTiming(),
            });
          }

          responseId = reportedString(parsed.id) ?? responseId;
          responseModel = reportedString(parsed.model) ?? responseModel;
          rawFinishReason = reportedString(parsed.choices?.[0]?.finish_reason) ?? rawFinishReason;

          if (
            parsed.model !== undefined ||
            parsed.service_tier !== undefined ||
            parsed.serviceTier !== undefined
          ) {
            pricingResponse = { ...pricingResponse, ...parsed };
          }
          if (parsed.usage) {
            usageData = parsed.usage;
            // Terminal usage normally arrives in its own empty-choices chunk.
            // Retain it in pricing context before continuing so table-specific
            // normalizers and response-tier selection see the terminal data.
            pricingResponse = { ...pricingResponse, ...parsed };
            // Some providers send a usage-only final chunk with no choices.
            if (!parsed.choices || parsed.choices.length === 0) continue;
          }

          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          // Reasoning capture (sidecar fields).
          const deltaReasoning =
            capture === 'reasoning_content'
              ? delta.reasoning_content
              : capture === 'reasoning' || capture === 'reasoning_details'
                ? delta.reasoning
                : undefined;
          if (typeof deltaReasoning === 'string' && deltaReasoning.length > 0) {
            reasoningText += deltaReasoning;
            yield { type: 'thinking_delta', content: deltaReasoning };
          }
          if (capture === 'reasoning_details' && Array.isArray(delta.reasoning_details)) {
            reasoningDetails.push(...delta.reasoning_details);
          }

          // Content (possibly with inline <think> tags).
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (thinkScanner) {
              const { text, thinking } = thinkScanner.push(delta.content);
              if (text) yield { type: 'text_delta', content: text };
              if (thinking) yield { type: 'thinking_delta', content: thinking };
            } else {
              yield { type: 'text_delta', content: delta.content };
            }
          }

          // Tool-call deltas. Emit under the real id; buffer until it's known.
          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              if (tc.id) indexToId.set(tc.index, tc.id);
              const id = indexToId.get(tc.index);
              if (id === undefined) {
                // Id not seen yet — accumulate name/arguments for this index.
                const buf = pendingToolCalls.get(tc.index) ?? { arguments: '' };
                if (tc.function?.name) buf.name = tc.function.name;
                if (tc.function?.arguments) buf.arguments += tc.function.arguments;
                pendingToolCalls.set(tc.index, buf);
                continue;
              }
              // Id known: flush any buffered prefix merged into this delta, once.
              const buf = pendingToolCalls.get(tc.index);
              if (buf) {
                pendingToolCalls.delete(tc.index);
                yield {
                  type: 'tool_call_delta',
                  id,
                  name: buf.name ?? tc.function?.name,
                  arguments: buf.arguments + (tc.function?.arguments ?? ''),
                };
              } else {
                yield {
                  type: 'tool_call_delta',
                  id,
                  name: tc.function?.name,
                  arguments: tc.function?.arguments,
                };
              }
            }
          }
        }
      }

      // Stream ended without an explicit [DONE].
      if (thinkScanner) {
        const flushed = thinkScanner.flush();
        if (flushed.text) yield { type: 'text_delta', content: flushed.text };
        if (flushed.thinking) yield { type: 'thinking_delta', content: flushed.thinking };
      }
      yield* flushPendingToolCalls();
      // A truncated stream is the case where timing matters most: `firstTokenMs`
      // and `wireMs` are what separate a provider that hung AFTER first token
      // from one that never produced one.
      throw new ProviderError({
        provider: this.name,
        status: 0,
        retryable: true,
        message: `${this.profile.label ?? this.profile.name} stream ended before [DONE]`,
        timing: timing.streamTiming(),
      });
    } finally {
      reader.releaseLock();
    }
  }
}

// ---------------------------------------------------------------------------
// Wire types (superset of OpenAI Chat Completions — extra fields are the
// reasoning sidecars and per-call cost other providers add).
// ---------------------------------------------------------------------------

type OpenAIUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  completion_tokens_details?: { reasoning_tokens?: number; audio_tokens?: unknown };
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
    audio_tokens?: unknown;
  };
  /** OpenRouter / Vercel Gateway: per-call cost in USD. */
  cost?: number;
  /** xAI: exact billed USD cost in ten-billionths of a dollar. */
  cost_in_usd_ticks?: number;
  /** DeepSeek: normalized cache hit/miss split for table pricing. */
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
};

type OpenAIChatMessage = {
  content: string | null | Array<string | { text?: string; content?: string }>;
  reasoning_content?: string;
  reasoning?: string;
  reasoning_details?: unknown;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
};

type OpenAIChatResponse = {
  id?: string;
  choices: Array<{ message: OpenAIChatMessage; finish_reason?: string | null }>;
  usage?: OpenAIUsage;
} & OpenAIModelResponse;

type OpenAIModelResponse = {
  model?: string;
  created?: unknown;
  service_tier?: unknown;
  serviceTier?: unknown;
  usage?: OpenAIUsage;
};

type OpenAIStreamChunk = {
  id?: string;
  error?: { message?: string; [key: string]: unknown };
  choices?: Array<{
    delta: {
      content?: string;
      reasoning_content?: string;
      reasoning?: string;
      reasoning_details?: unknown[];
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: OpenAIUsage;
} & OpenAIModelResponse;
