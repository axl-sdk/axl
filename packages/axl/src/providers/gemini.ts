import { tableEstimate } from './cost-provenance.js';
import type {
  EffortResolution,
  Provider,
  ChatOptions,
  ChatMessage,
  ProviderResponse,
  StreamChunk,
  ToolDefinition,
  ToolCallMessage,
  ProviderInputValidationRequest,
  ProviderInputValidationResult,
  InputModalitySupport,
  ResolvedThinkingOptions,
} from './types.js';
import { resolveThinkingOptions, resolveApiKey, type ApiKeySource } from './types.js';
import { fetchWithRetry, type FetchWithRetryOptions } from './retry.js';
import { CallTimingRecorder, withCallTiming, withChatTiming } from './call-timing.js';
import { buildProviderError, ProviderError } from './errors.js';
import type { RateLimitConfig } from './rate-limiter.js';
import { AdapterGovernors, type ScopeGovernor } from './governor-pool.js';
import { assertSafeProviderBaseUrl } from '../http-transport.js';
import type { InputContentPart, InputMediaSource } from '../input.js';
import type { RecordedAudioSource } from '../transcription.js';
import { InvalidModelInputError, UnsupportedModelInputError } from '../errors.js';
import { firstRichPart, type RichModality } from './rich-input.js';
import { GEMINI_DEFAULT_BASE_URL } from './default-endpoints.js';
import {
  geminiFinishReason,
  geminiInteractionFinishReason,
  reportedString,
} from './response-metadata.js';

function hasRichGeminiMessages(messages: readonly ChatMessage[]): boolean {
  return messages.some((message) => Array.isArray(message.content));
}

/** Inline media is carried as base64 in both the image and audio Interactions
 *  parts, so one encoder serves both modalities. Caller base64 passes through
 *  verbatim — never re-encoded. */
function geminiInlineBase64(
  source: Extract<InputMediaSource | RecordedAudioSource, { type: 'bytes' | 'base64' }>,
): string {
  return source.type === 'base64'
    ? source.data
    : Buffer.from(source.data.buffer, source.data.byteOffset, source.data.byteLength).toString(
        'base64',
      );
}

function geminiInteractionContent(
  parts: readonly InputContentPart[],
  model: string,
): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = [];
  for (const part of parts) {
    if (part.type === 'text') {
      content.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'audio') {
      // Google's audio understanding guide carries recordings in the same shape
      // family as images: inline base64 or a Gemini Files URI, with the caller's
      // `mime_type` passed through unchanged. There is no wire `format` token and
      // no media-type table here — Gemini accepts the IANA type directly and
      // rejects what it cannot decode, which Axl surfaces as a `ProviderError`.
      const { source: audioSource } = part;
      if (audioSource.type === 'provider-file') {
        if (audioSource.provider !== 'google') {
          throw new UnsupportedModelInputError({
            provider: 'google',
            model,
            modality: 'audio',
            source: 'provider-file',
          });
        }
        if (!audioSource.mediaType) {
          throw new UnsupportedModelInputError({
            provider: 'google',
            model,
            modality: 'audio',
            source: 'provider-file',
            feature: 'Interactions URI audio mediaType',
          });
        }
        content.push({
          type: 'audio',
          uri: audioSource.reference,
          mime_type: audioSource.mediaType,
        });
      } else {
        content.push({
          type: 'audio',
          data: geminiInlineBase64(audioSource),
          mime_type: audioSource.mediaType,
        });
      }
      if (part.label) content.push({ type: 'text', text: `[Audio: ${part.label}]` });
      continue;
    }
    if (part.type !== 'image') {
      // A future `InputContentPart` variant must fail loudly rather than fall
      // through to the image mapping below and be billed as a mislabelled block.
      const unmapped: never = part;
      throw new UnsupportedModelInputError({
        provider: 'google',
        model,
        modality: (unmapped as { type: string }).type,
        feature: 'this input modality',
      });
    }
    const { source } = part;
    if (source.type === 'provider-file') {
      if (source.provider !== 'google') {
        throw new UnsupportedModelInputError({
          provider: 'google',
          model,
          modality: 'image',
          source: 'provider-file',
        });
      }
      if (!source.mediaType) {
        throw new UnsupportedModelInputError({
          provider: 'google',
          model,
          modality: 'image',
          source: 'provider-file',
          feature: 'Interactions URI image mediaType',
        });
      }
      content.push({
        type: 'image',
        uri: source.reference,
        mime_type: source.mediaType,
      });
    } else if (source.type === 'url') {
      // Gemini's image guide routes URL-originated images through Files API.
      // Axl deliberately does not retrieve caller URLs or create hidden chat
      // uploads, so a raw HTTPS locator cannot reach this mapping.
      throw new UnsupportedModelInputError({
        provider: 'google',
        model,
        modality: 'image',
        source: 'url',
        feature: 'direct URL image input; pass bytes/base64 or a Gemini provider-file',
      });
    } else {
      content.push({
        type: 'image',
        data: geminiInlineBase64(source),
        mime_type: source.mediaType,
      });
    }
    if (part.label) content.push({ type: 'text', text: `[Image: ${part.label}]` });
  }
  return content;
}

// ---------------------------------------------------------------------------
// Schema sanitization for Gemini's tool/responseSchema dialect.
//
// Gemini accepts a strict subset of OpenAPI 3.0 Schema Object — narrower
// than standard JSON Schema. Zod v4's `z.toJSONSchema()` emits Draft
// 2020-12 fields that Gemini rejects with a 400. Caught in the live
// integration test pass — every Zod-defined tool 400'd on first call.
//
//   Allowed:  type, format, description, nullable, enum, properties,
//             required, items, minItems, maxItems, minLength, maxLength,
//             minimum, maximum, pattern, anyOf, propertyOrdering, default,
//             title, minProperties, maxProperties, example, multipleOf
//   Rejected: additionalProperties, $schema, $ref, $defs, definitions,
//             not, allOf, oneOf, patternProperties, const,
//             unevaluatedProperties, unevaluatedItems
//
// Two fields get TRANSLATED rather than stripped because they're load-
// bearing for common Zod patterns:
//
//   `oneOf`  →  `anyOf`   — `z.discriminatedUnion()` produces `oneOf`.
//                            Naive stripping would erase the entire union
//                            shape and Gemini would have no schema for
//                            the field. The two are semantically identical
//                            for tool-use (the discriminator field already
//                            enforces mutual exclusion at the consumer
//                            site).
//
//   `const: x`  →  `enum: [x]`  — `z.literal('foo')` produces `const`.
//                            Naive stripping would lose the constraint
//                            entirely. `enum` with a single value is
//                            Gemini's supported equivalent. (If both
//                            `const` and `enum` are present, the explicit
//                            `enum` wins — we don't clobber.)
//
// `allOf` is stripped (rare in Zod output and merging it correctly is
// non-trivial — schema intersections that survive `allOf` removal will
// surface as a schema validation retry on our side, which is acceptable
// degradation). The function recurses through every value so an inner
// `additionalProperties: false` on a nested object also gets removed —
// the 400 fires at any depth.
//
// Loss without `additionalProperties: false`: the LLM has slightly less
// guidance about strict-mode schemas, so it may occasionally emit extra
// fields. Default Zod (`z.object`) silently strips them on parse, so the
// user sees clean data; `.strict()` schemas trigger our schema retry
// loop. Net cost: a handful of extra tokens, occasional retry. Not a
// correctness issue.
// ---------------------------------------------------------------------------

const GEMINI_DISALLOWED_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$ref',
  '$defs',
  'definitions',
  'not',
  'allOf',
  'patternProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
]);

function sanitizeSchemaForGemini(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeSchemaForGemini(item));
  }
  if (schema === null || typeof schema !== 'object') {
    return schema;
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(src)) {
    if (GEMINI_DISALLOWED_SCHEMA_KEYS.has(key)) continue;
    if (key === 'oneOf') {
      // Translate to anyOf — preserves z.discriminatedUnion's union shape.
      out.anyOf = sanitizeSchemaForGemini(value);
      continue;
    }
    if (key === 'const') {
      // Translate to enum with one element — preserves z.literal's
      // constraint. Skip if `enum` is also set so we don't clobber an
      // explicit enum the schema author already wrote.
      if (!('enum' in src)) out.enum = [value];
      continue;
    }
    out[key] = sanitizeSchemaForGemini(value);
  }
  return out;
}

function parseGeminiFunctionResponse(content: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { result: content };
  }

  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : { result: parsed };
}

// ---------------------------------------------------------------------------
// Per-token Standard-tier pricing (USD) for supported current Gemini models.
// Reviewed 2026-09-25 against https://ai.google.dev/gemini-api/docs/pricing;
// Gemini 4, 3 Flash Preview and the Flash-Lite audio rates on 2026-12-26.
// The exact 3.6/3.7/3.8 Flash Standard rows have published promotional and
// successor rates. Resolve the applicable schedule at each transport attempt's
// dispatch; only the returned attempt contributes usage and cost.
// Model ids deliberately match exactly: a date/version suffix can change the
// billing contract, so an unknown sibling must remain unpriced.
// ---------------------------------------------------------------------------

type GeminiRate = {
  input: number;
  cached: number;
  output: number;
  longContext?: { input: number; cached: number; output: number };
  /**
   * Per-token audio INPUT rate. Absent ⇒ this model's audio price is unknown,
   * so a call whose usage reports positive audio tokens stays unpriced. A
   * reconciled text/image-only split still uses `input`. Audio tokens are never
   * billed at `input`, and text/image tokens are never billed at this rate — on
   * 2.5 Flash the two differ by more than 3x.
   *
   * Some models publish a separate audio price; others publish one input price
   * that covers audio, and that price is repeated here.
   */
  audioInput?: number;
  /**
   * What uncached input costs, as a multiple of its rate, when the prompt is
   * long enough to be written to the cache. Absent ⇒ writes are free.
   */
  cacheWriteMultiplier?: number;
};

/** One input price for text, images and audio; no long-context tier. */
const GEMINI_4_PRICING: Readonly<Record<string, GeminiRate>> = {
  'gemini-4-carbon': { input: 4e-6, cached: 0.2e-6, output: 20e-6, audioInput: 4e-6 },
  'gemini-4-neon': { input: 3e-6, cached: 0.15e-6, output: 15e-6, audioInput: 3e-6 },
  'gemini-4-hydrogen': { input: 1.5e-6, cached: 0.075e-6, output: 7.5e-6, audioInput: 1.5e-6 },
  'gemini-helium': { input: 1.5e-6, cached: 0.075e-6, output: 7.5e-6, audioInput: 1.5e-6 },
};

const GEMINI_PRICING: Record<string, GeminiRate> = {
  'gemini-2.5-pro': {
    input: 1.25e-6,
    cached: 0.125e-6,
    output: 10e-6,
    longContext: { input: 2.5e-6, cached: 0.25e-6, output: 15e-6 },
  },
  'gemini-2.5-flash': { input: 0.3e-6, cached: 0.03e-6, output: 2.5e-6, audioInput: 1e-6 },
  'gemini-2.5-flash-lite': { input: 0.1e-6, cached: 0.01e-6, output: 0.4e-6, audioInput: 0.3e-6 },
  'gemini-3-flash-preview': { input: 0.5e-6, cached: 0.05e-6, output: 3e-6, audioInput: 1e-6 },
  'gemini-3.1-pro-preview': {
    input: 2e-6,
    cached: 0.2e-6,
    output: 12e-6,
    longContext: { input: 4e-6, cached: 0.4e-6, output: 18e-6 },
  },
  'gemini-3.1-pro-preview-customtools': {
    input: 2e-6,
    cached: 0.2e-6,
    output: 12e-6,
    longContext: { input: 4e-6, cached: 0.4e-6, output: 18e-6 },
  },
  'gemini-3.1-flash-lite': {
    input: 0.25e-6,
    cached: 0.025e-6,
    output: 1.5e-6,
    audioInput: 0.5e-6,
  },
  'gemini-3.5-flash': { input: 1.5e-6, cached: 0.15e-6, output: 9e-6 },
  'gemini-3.5-flash-lite': { input: 0.3e-6, cached: 0.03e-6, output: 2.5e-6, audioInput: 0.3e-6 },
  'gemini-3.6-flash': { input: 0.75e-6, cached: 0.075e-6, output: 3.75e-6 },
  'gemini-3.7-flash': {
    input: 0.75e-6,
    cached: 0.075e-6,
    output: 3.75e-6,
    audioInput: 0.75e-6,
  },
  'gemini-3.8-flash': { input: 0.75e-6, cached: 0.075e-6, output: 3.75e-6 },
  ...GEMINI_4_PRICING,
};

/**
 * Dated successor Standard rates for the 3.6/3.7/3.8 Flash line, published by
 * Google to take effect 2027-01-01. `geminiRatesAtDispatch` below switches to
 * this table once the transport dispatches on or after that date.
 *
 * This is a clock-gated pricing table, which is a real hazard: Anthropic's
 * Sonnet 5 had a scheduled 2026-09-01 price increase that was cancelled before
 * it took effect, and a forward-dated gate for it would have silently
 * overcharged every call made after the date it predicted (see the dated
 * review comment on `estimateAnthropicCost`). That argument still applies
 * here in principle — if Google cancels or revises this successor pricing
 * before 2027-01-01, this table will misprice calls made on/after that date
 * until corrected.
 *
 * We encode it anyway, deliberately reversing the Anthropic precedent for
 * this specific case, because the failure direction is opposite and this is
 * a budget-enforcement rail (`ctx.budget()`), not just a cost display: the
 * published successor rates are *higher* than current rates, so encoding
 * them fails toward overcounting spend against a budget. Overcounting is the
 * safe side for a budget rail (it can only make `ctx.budget()` stop early or
 * under-report headroom, never let unpriced/under-priced spend sail past a
 * cap); the Anthropic case was unsafe because encoding an announced increase
 * that never landed would have *overcharged* observed cost with no
 * corresponding rail benefit. If Google cancels this increase before
 * 2027-01-01, remove or correct this table before that date; if this
 * revalidation lapses, `GEMINI_PRICING` (the current, safe-by-default table)
 * remains authoritative through this file staying unmodified.
 *
 * Required re-verification: `.claude/rules/releasing.md` gates any release
 * cut on or after 2026-12-01 on re-checking Google's published Gemini
 * 3.6/3.7/3.8 Flash Standard rates for 2027-01-01 against
 * https://ai.google.dev/gemini-api/docs/pricing and updating or expiring
 * these rows accordingly.
 */
const GEMINI_FLASH_SUCCESSOR_PRICING: Readonly<Record<string, GeminiRate>> = {
  ...GEMINI_PRICING,
  'gemini-3.6-flash': { input: 1.5e-6, cached: 0.15e-6, output: 7.5e-6 },
  'gemini-3.7-flash': {
    input: 1.5e-6,
    cached: 0.15e-6,
    output: 7.5e-6,
    audioInput: 1.5e-6,
  },
  'gemini-3.8-flash': { input: 1.5e-6, cached: 0.15e-6, output: 7.5e-6 },
};

const GEMINI_FLASH_SUCCESSOR_START_MS = Date.UTC(2027, 0, 1);

/**
 * From 2027-01-12 Google bills Gemini 4 cache writes at 1.25x the input rate.
 * Caching is automatic, and no documented usage field says how many tokens were
 * written, so all uncached input of a cacheable prompt is priced as written. The
 * result is an upper bound, at most 25% high on uncached input: the safe
 * direction for `ctx.budget()`, for the reasons given above.
 *
 * Google names the day but not the hour. We use midnight UTC: if the change
 * follows US time instead, cost is overstated for a few hours.
 *
 * Required re-verification: `.claude/rules/releasing.md` gates releases on
 * rechecking the date, the multiplier and whether a write count is reported.
 */
const GEMINI_4_CACHE_WRITE_PRICING: Readonly<Record<string, GeminiRate>> = {
  ...GEMINI_FLASH_SUCCESSOR_PRICING,
  ...Object.fromEntries(
    Object.entries(GEMINI_4_PRICING).map(([model, rate]) => [
      model,
      { ...rate, cacheWriteMultiplier: 1.25 },
    ]),
  ),
};

const GEMINI_4_CACHE_WRITE_START_MS = Date.UTC(2027, 0, 12);

/** Shortest prompt, cached and uncached tokens together, that Gemini 4 caches. */
const GEMINI_4_MIN_CACHEABLE_TOKENS = 4096;

function geminiRatesAtDispatch(at: number): Readonly<Record<string, GeminiRate>> {
  if (at < GEMINI_FLASH_SUCCESSOR_START_MS) return GEMINI_PRICING;
  if (at < GEMINI_4_CACHE_WRITE_START_MS) return GEMINI_FLASH_SUCCESSOR_PRICING;
  return GEMINI_4_CACHE_WRITE_PRICING;
}

type GeminiPriceUsage = {
  inputTokens: number;
  /** Billed output: candidate tokens plus thought tokens, counted exactly once. */
  outputTokens: number;
  cachedTokens?: number;
  /**
   * Validated per-modality input split, reported only by the Interactions
   * transport. A positive `audioTokens` bucket requires a verified
   * `audioInput` rate; a zero/absent audio bucket uses the ordinary input rate
   * for its known text/image tokens. `audioTokens + nonAudioTokens` always
   * equals `inputTokens`.
   */
  modalities?: { audioTokens: number; nonAudioTokens: number };
};

const CANONICAL_GEMINI_BASE_URL = GEMINI_DEFAULT_BASE_URL;

type GeminiPricingContext = {
  model: string;
  serviceTier?: unknown;
  eligibleRequest: boolean;
  /** The request turned cache writes off, so no input is billed as written. */
  cacheWritesOff: boolean;
  /** Captured on each transport dispatch; the returned attempt owns the billed usage. */
  rates?: Readonly<Record<string, GeminiRate>>;
};

function geminiPricingTimingObserver(
  context: GeminiPricingContext,
  recorder: CallTimingRecorder,
): NonNullable<FetchWithRetryOptions['timing']> {
  return {
    ...recorder.observer,
    onDispatch: (attempt, at) => {
      context.rates = geminiRatesAtDispatch(at);
      recorder.observer.onDispatch?.(attempt, at);
    },
  };
}

type NormalizedGeminiUsage = {
  usage: NonNullable<ProviderResponse['usage']>;
  /** Absent ⇒ the reported usage cannot be priced faithfully; stay unpriced. */
  pricingUsage?: GeminiPriceUsage;
  hasUnmodeledBilledUsage: boolean;
};

function isValidTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * An absent tier is the standard on-demand request, and `null` counts as
 * absent deliberately — a caller who writes `service_tier: null` through
 * `providerOptions` is clearing the field, not selecting a tier. Any value
 * present is accepted only if it names the standard tier, in the SAME
 * vocabulary the response-side check accepts: the two must not disagree, or a
 * tier Axl reads as standard coming back would have unpriced going out.
 */
function isStandardGeminiRequestTier(value: unknown): boolean {
  return value === undefined || value === null || isDefinitiveStandardGeminiResponseTier(value);
}

function isDefinitiveStandardGeminiResponseTier(value: unknown): boolean {
  return (
    value === 'SERVICE_TIER_UNSPECIFIED' ||
    value === 'SERVICE_TIER_STANDARD' ||
    value === 'standard'
  );
}

type GeminiResponseTierEvidence = {
  reportsTier: boolean;
  hasDefinitiveStandardTier: boolean;
  hasInvalidTier: boolean;
};

function recordGeminiResponseTier(evidence: GeminiResponseTierEvidence, value: unknown): void {
  if (value === undefined) return;
  evidence.reportsTier = true;
  if (isDefinitiveStandardGeminiResponseTier(value)) {
    evidence.hasDefinitiveStandardTier = true;
  } else {
    // Fail closed permanently for the call. Later Standard or missing evidence
    // cannot erase an earlier explicit nonstandard/unknown tier.
    evidence.hasInvalidTier = true;
  }
}

function geminiResponseTierEvidence(
  responseHeaders?: Headers,
  ...values: unknown[]
): GeminiResponseTierEvidence {
  const evidence: GeminiResponseTierEvidence = {
    reportsTier: false,
    hasDefinitiveStandardTier: false,
    hasInvalidTier: false,
  };
  recordGeminiResponseTier(evidence, responseHeaders?.get('x-gemini-service-tier') ?? undefined);
  for (const value of values) recordGeminiResponseTier(evidence, value);
  return evidence;
}

/** Interactions string codes mapped from Google's current standard API error table. */
function geminiInteractionErrorStatus(code: string | number | undefined): number | undefined {
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599) {
    return code;
  }
  switch (code) {
    case 'invalid_request':
    case 'invalid_argument':
    case 'parameter_unknown':
    case 'failed_precondition':
      return 400;
    case 'authentication':
    case 'unauthenticated':
      return 401;
    case 'permission_denied':
      return 403;
    case 'not_found':
    case 'model_not_found':
      return 404;
    case 'request_timeout':
      return 408;
    case 'conflict':
    case 'already_exists':
      return 409;
    case 'request_too_large':
      return 413;
    case 'out_of_range':
      return 416;
    case 'quota_exceeded':
    case 'resource_exhausted':
    case 'rate_limit_exceeded':
      return 429;
    case 'cancelled':
      return 499;
    case 'api_error':
    case 'internal':
    case 'internal_server_error':
      return 500;
    case 'bad_gateway':
      return 502;
    case 'unavailable':
    case 'service_unavailable':
      return 503;
    case 'deadline_exceeded':
    case 'gateway_timeout':
      return 504;
    default:
      return undefined;
  }
}

function isEligibleGeminiPricing(
  context: GeminiPricingContext,
  hasDefinitiveStandardResponseTier: boolean,
  hasInvalidResponseTier: boolean,
): boolean {
  return (
    context.eligibleRequest &&
    isStandardGeminiRequestTier(context.serviceTier) &&
    hasDefinitiveStandardResponseTier &&
    !hasInvalidResponseTier
  );
}

function estimateGeminiCost(
  model: string,
  usage: GeminiPriceUsage,
  { rates, cacheWritesOff }: Pick<GeminiPricingContext, 'rates' | 'cacheWritesOff'>,
): number | undefined {
  const pricing = rates && Object.hasOwn(rates, model) ? rates[model] : undefined;
  const cached = usage.cachedTokens ?? 0;
  if (
    !pricing ||
    !isValidTokenCount(usage.inputTokens) ||
    !isValidTokenCount(usage.outputTokens) ||
    !isValidTokenCount(cached) ||
    cached > usage.inputTokens
  ) {
    return undefined;
  }

  const split = usage.modalities;
  const audio = split?.audioTokens ?? 0;
  if (split !== undefined) {
    // A positive audio bucket requires a verified audio rate. A reconciled
    // text/image-only split uses the model's ordinary input rate and does not
    // depend on an unrelated audio catalog field.
    if (audio > 0 && pricing.audioInput === undefined) return undefined;
    if (
      !isValidTokenCount(audio) ||
      !isValidTokenCount(split.nonAudioTokens) ||
      audio + split.nonAudioTokens !== usage.inputTokens ||
      cached + audio > usage.inputTokens
    ) {
      return undefined;
    }
    // The DECISION is settled: the audio rate is never applied to cached
    // tokens, and cached tokens come out of the non-audio modalities only.
    // What is NOT settled is whether Google's `total_cached_tokens` can
    // include audio tokens — no published statement either way, and an
    // implicit cache hit needs nothing in the request, so the estimator
    // cannot detect the overlap. Treating a partial overlap as disjoint would
    // bill cached audio at the cheap non-audio cached rate, so any co-occurrence
    // is unpriced until a live probe settles it (plan §9 L1 / V2) — the same
    // conservatism the long-context branch below applies.
    if (audio > 0 && cached > 0) return undefined;
  }

  const crossesLongContext = usage.inputTokens > 200_000 && pricing.longContext !== undefined;
  // No long-context audio rate is published, so a crossing that carries audio
  // is unpriced rather than billed at the short-context audio rate.
  if (crossesLongContext && audio > 0) return undefined;
  const rate = crossesLongContext ? pricing.longContext! : pricing;
  const writeMultiplier =
    cacheWritesOff || usage.inputTokens < GEMINI_4_MIN_CACHEABLE_TOKENS
      ? 1
      : (pricing.cacheWriteMultiplier ?? 1);
  return (
    (usage.inputTokens - cached - audio) * rate.input * writeMultiplier +
    cached * rate.cached +
    audio * (pricing.audioInput ?? 0) * writeMultiplier +
    usage.outputTokens * rate.output
  );
}

/** Matches the one spelling each transport accepts; anything else prices as written. */
function hasMode(cacheControl: unknown, mode: 'off' | 'OFF'): boolean {
  return (
    cacheControl !== null &&
    typeof cacheControl === 'object' &&
    (cacheControl as { mode?: unknown }).mode === mode
  );
}

function safeTokenSum(...values: number[]): number | undefined {
  const total = values.reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) ? total : undefined;
}

function normalizeGeminiUsage(raw: GeminiUsageMetadata): NormalizedGeminiUsage | undefined {
  const inputTokens = raw.promptTokenCount;
  // Google leaves this out when the model wrote no answer, for example when
  // thinking used the whole output limit. The total check below still has to hold.
  const completionTokens = raw.candidatesTokenCount ?? 0;
  const totalTokens = raw.totalTokenCount;
  const cachedTokens = raw.cachedContentTokenCount ?? 0;
  const reasoningTokens = raw.thoughtsTokenCount ?? 0;
  const toolUsePromptTokens = raw.toolUsePromptTokenCount ?? 0;
  if (
    !isValidTokenCount(inputTokens) ||
    !isValidTokenCount(completionTokens) ||
    !isValidTokenCount(totalTokens) ||
    !isValidTokenCount(cachedTokens) ||
    !isValidTokenCount(reasoningTokens) ||
    !isValidTokenCount(toolUsePromptTokens) ||
    cachedTokens > inputTokens
  ) {
    return undefined;
  }

  // Gemini reports candidate output and thinking output separately. Its public
  // Axl completion count intentionally remains candidatesTokenCount semantics,
  // while billing includes thoughts exactly once.
  const billedOutputTokens = safeTokenSum(completionTokens, reasoningTokens);
  const expectedTotal = safeTokenSum(
    inputTokens,
    completionTokens,
    reasoningTokens,
    toolUsePromptTokens,
  );
  if (
    billedOutputTokens === undefined ||
    expectedTotal === undefined ||
    totalTokens !== expectedTotal
  ) {
    return undefined;
  }

  return {
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
      cached_tokens: cachedTokens > 0 ? cachedTokens : undefined,
      reasoning_tokens: reasoningTokens > 0 ? reasoningTokens : undefined,
    },
    pricingUsage: {
      inputTokens,
      outputTokens: billedOutputTokens,
      cachedTokens,
    },
    hasUnmodeledBilledUsage: toolUsePromptTokens !== 0,
  };
}

/** Default thinking budget tokens for each effort level (Gemini 2.x). */
const THINKING_BUDGETS: Record<string, number> = {
  low: 1024,
  medium: 5000,
  high: 10000,
  xhigh: 16384, // between high (10000) and max (24576)
  max: 24576,
};

type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

type GeminiLevelModel = {
  /** Every level the model accepts, lowest first. Anything else is a 400. */
  levels: readonly [GeminiThinkingLevel, ...GeminiThinkingLevel[]];
  /**
   * The model no longer takes sampling settings or a terminal model turn:
   * portable `temperature` is dropped and a prefill is refused before dispatch.
   */
  noSamplingOrPrefill?: true;
  /** Output limit used when the caller sets none. Thinking counts toward it. */
  defaultMaxTokens?: number;
};

/** Shared by Gemini 4 and Helium, which often spend 4,096 tokens on thinking alone. */
const GEMINI_4_DEFAULTS = { noSamplingOrPrefill: true, defaultMaxTokens: 16_384 } as const;

const LOW_TO_HIGH = ['low', 'medium', 'high'] as const;
const MINIMAL_TO_HIGH = ['minimal', ...LOW_TO_HIGH] as const;

/**
 * Models that take a named thinking level and can't turn thinking off, by exact
 * ID. Any other model gets the Gemini 2.x token-budget shape.
 */
const GEMINI_LEVEL_MODELS: Readonly<Record<string, GeminiLevelModel>> = {
  'gemini-3-pro-preview': { levels: MINIMAL_TO_HIGH },
  'gemini-3-flash-preview': { levels: MINIMAL_TO_HIGH },
  'gemini-3.1-pro-preview': { levels: LOW_TO_HIGH },
  'gemini-3.1-pro-preview-customtools': { levels: LOW_TO_HIGH },
  'gemini-3.1-flash-lite': { levels: MINIMAL_TO_HIGH },
  'gemini-3.1-flash-lite-preview': { levels: MINIMAL_TO_HIGH },
  'gemini-3.5-flash': { levels: MINIMAL_TO_HIGH },
  'gemini-3.5-flash-lite': { levels: MINIMAL_TO_HIGH, noSamplingOrPrefill: true },
  'gemini-3.6-flash': { levels: MINIMAL_TO_HIGH, noSamplingOrPrefill: true },
  // Live evidence: 3.7 and 3.8 Flash reject 'minimal'.
  'gemini-3.7-flash': { levels: LOW_TO_HIGH },
  'gemini-3.8-flash': { levels: LOW_TO_HIGH },
  'gemini-4-carbon': { levels: LOW_TO_HIGH, ...GEMINI_4_DEFAULTS },
  'gemini-4-neon': { levels: [...LOW_TO_HIGH, 'xhigh'], ...GEMINI_4_DEFAULTS },
  'gemini-4-hydrogen': { levels: [...LOW_TO_HIGH, 'xhigh'], ...GEMINI_4_DEFAULTS },
  'gemini-helium': { levels: [...MINIMAL_TO_HIGH, 'xhigh'], ...GEMINI_4_DEFAULTS },
};

function geminiLevelModel(model: string): GeminiLevelModel | undefined {
  return Object.hasOwn(GEMINI_LEVEL_MODELS, model) ? GEMINI_LEVEL_MODELS[model] : undefined;
}

/**
 * Map a token budget to the nearest thinking level. These three levels are
 * accepted by every model in {@link GEMINI_LEVEL_MODELS}.
 */
function budgetToThinkingLevel(budgetTokens: number): GeminiThinkingLevel {
  if (budgetTokens <= 1024) return 'low';
  if (budgetTokens <= 5000) return 'medium';
  return 'high';
}

/**
 * Endpoint-neutral resolution of Gemini's thinking controls.
 *
 * Gemini has two request shapes with different native fields for the SAME
 * portable knobs: the Interactions endpoint always speaks `thinking_level`
 * (even for 2.x), while `generateContent` speaks `thinkingConfig.thinkingLevel`
 * on level-based models and `thinkingConfig.thinkingBudget` on 2.x. This carries
 * the rendering for both so the mapping lives in exactly one place — including
 * for `effortResolution`, which must report what the request builders will send.
 */
type GeminiThinkingResolution = {
  /** `generation_config.thinking_level` for the Interactions endpoint. */
  interactionLevel: string | undefined;
  /** `thinkingConfig.thinkingLevel` for `generateContent` (level-based models). */
  thinkingLevel: string | undefined;
  /** `thinkingConfig.thinkingBudget` for `generateContent` (2.x models). */
  thinkingBudget: number | undefined;
  /** Whether `generateContent` attaches `includeThoughts` to the config. */
  attachThoughts: boolean;
  /** Set only when the unified effort could not be honored as requested. */
  clamp?: { effective: string; cause: string };
};

/**
 * Map the portable thinking knobs onto Gemini's native controls. Pure; the
 * single source of truth for both request builders and `effortResolution`.
 *
 * Clamps reported (R7a): only where the *unified* effort cannot be honored on a
 * level-based model — `'none'` becomes the lowest accepted level, and an effort
 * above the model's range becomes the highest. A 2.x model disabling thinking
 * honors the request exactly and is not a clamp.
 */
function resolveGeminiThinking(
  model: string,
  resolved: ResolvedThinkingOptions,
): GeminiThinkingResolution {
  const levels = geminiLevelModel(model)?.levels;

  if (resolved.thinkingDisabled) {
    if (levels) {
      const lowest = levels[0];
      return {
        interactionLevel: lowest,
        thinkingLevel: lowest,
        thinkingBudget: undefined,
        attachThoughts: false,
        // A `thinkingBudget: 0` disable has no unified effort to report against;
        // only an explicit `effort: 'none'` is a clamp of a requested value.
        clamp:
          resolved.effort === 'none'
            ? {
                effective: lowest,
                cause: `${model} cannot disable thinking; using its lowest thinking level '${lowest}'`,
              }
            : undefined,
      };
    }
    return {
      interactionLevel: 'minimal',
      thinkingLevel: undefined,
      thinkingBudget: 0,
      attachThoughts: false,
    };
  }

  if (resolved.hasBudgetOverride) {
    const budget = resolved.thinkingBudget!;
    const level = budgetToThinkingLevel(budget);
    return {
      interactionLevel: level,
      thinkingLevel: levels ? level : undefined,
      thinkingBudget: levels ? undefined : budget,
      attachThoughts: resolved.includeThoughts,
    };
  }

  if (resolved.activeEffort) {
    const effort = resolved.activeEffort;
    if (levels) {
      // Every model accepts low through high, so an unaccepted effort is always
      // above the range and its nearest level is the highest one.
      const level = levels.find((accepted) => accepted === effort) ?? levels[levels.length - 1];
      return {
        interactionLevel: level,
        thinkingLevel: level,
        thinkingBudget: undefined,
        attachThoughts: resolved.includeThoughts,
        clamp:
          level === effort
            ? undefined
            : {
                effective: level,
                cause: `${model} thinking levels stop at '${level}'; effort '${effort}' maps to '${level}'`,
              },
      };
    }
    const budget = THINKING_BUDGETS[effort] ?? 5000;
    return {
      interactionLevel: budgetToThinkingLevel(budget),
      thinkingLevel: undefined,
      // 2.5 Pro supports a higher max budget (32768) than other 2.5 models (24576).
      thinkingBudget: effort === 'max' && model === 'gemini-2.5-pro' ? 32768 : budget,
      attachThoughts: resolved.includeThoughts,
    };
  }

  return {
    interactionLevel: undefined,
    thinkingLevel: undefined,
    thinkingBudget: undefined,
    attachThoughts: resolved.includeThoughts,
  };
}

/**
 * Google Gemini provider using raw fetch (no SDK dependency).
 *
 * Supports:
 * - Chat completions via generateContent
 * - Tool calling (functionCall / functionResponse)
 * - Streaming via SSE (streamGenerateContent)
 * - Structured output via responseMimeType / responseSchema
 *
 * Message mapping:
 * - "system" role messages are extracted into the top-level `system_instruction` param
 * - "assistant" role is mapped to "model" role
 * - "tool" role messages are mapped to user messages with functionResponse parts
 * - assistant messages with tool_calls are mapped to functionCall parts
 */
export class GeminiProvider implements Provider {
  readonly name = 'google';
  readonly reportsRequestLifecycle = true as const;

  inputCapabilities(model: string): InputModalitySupport {
    // Interactions accepts inline data and Gemini Files URIs for both images and
    // recorded audio. Axl never retrieves caller URLs or creates hidden uploads,
    // and `RecordedAudioSource` makes an audio URL unrepresentable.
    return model.trim().length > 0
      ? {
          image: { sources: ['bytes', 'base64', 'provider-file'] },
          audio: { sources: ['bytes', 'base64', 'provider-file'] },
        }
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
    // Request-level rejections are not about one part, so they report the
    // request's leading rich modality. Per-part rejections must instead report
    // the OFFENDING part's own type — see `checkPart`.
    const fail = (source?: string, feature?: string): never =>
      failWith(firstRichPart(request.input, request.history)?.type ?? 'image', source, feature);
    // Audio follows exactly the image rules: inline data needs nothing extra, and
    // a provider-file reference must be Gemini's own and must declare its media
    // type, because the Interactions URI part carries no inferable one. `url` is
    // unrepresentable on `RecordedAudioSource`, so there is no branch for it.
    const checkPart = (part: InputContentPart): void => {
      if (part.type === 'audio') {
        if (part.source.type === 'provider-file' && part.source.provider !== this.name)
          failWith('audio', 'provider-file');
        if (part.source.type === 'provider-file' && !part.source.mediaType)
          failWith('audio', 'provider-file', 'Interactions URI audio mediaType');
        return;
      }
      if (part.type !== 'image') return;
      if (part.source.type === 'url')
        failWith(
          'image',
          'url',
          'direct URL image input; pass bytes/base64 or a Gemini provider-file',
        );
      if (part.source.type === 'provider-file' && part.source.provider !== this.name)
        failWith('image', 'provider-file');
      if (part.source.type === 'provider-file' && !part.source.mediaType)
        failWith('image', 'provider-file', 'Interactions URI image mediaType');
    };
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
    if (request.providerOptions) {
      const forbidden = [
        'input',
        'contents',
        'messages',
        'previous_interaction_id',
        'background',
        'stream',
        'store',
      ].find((key) => key in request.providerOptions!);
      if (forbidden) fail(undefined, `raw ${forbidden} providerOptions`);
    }
    for (const message of request.history) {
      if (!Array.isArray(message.content)) continue;
      if (message.role !== 'user') fail(undefined, 'rich non-user history');
      for (const part of message.content) checkPart(part);
    }
    if (Array.isArray(request.input)) {
      for (const part of request.input) checkPart(part);
    }
    return { effectiveModel };
  }

  /** Gemini accepts a `responseSchema` but `sanitizeSchemaForGemini` strips
   *  keywords it doesn't support (`$ref`/`$defs`/`additionalProperties`/…), so a
   *  derived schema can lose constraints — lossy, not faithful. */
  nativeStructuredOutputSupport(): 'lossy' {
    return 'lossy';
  }

  /** Larger default output limit for the models whose thinking needs it. */
  defaultMaxTokens(model: string): number | undefined {
    return geminiLevelModel(model)?.defaultMaxTokens;
  }

  /** Report a clamped `effort` (R7a): one outside the levels the model accepts
   *  (see `GEMINI_LEVEL_MODELS`). Everything else — including 2.x disabled
   *  thinking — is sent as asked, so there is nothing to report. */
  effortResolution(
    options: Pick<
      ChatOptions,
      'model' | 'effort' | 'thinkingBudget' | 'includeThoughts' | 'providerOptions'
    >,
  ): EffortResolution | undefined {
    const resolved = resolveThinkingOptions(options);
    if (resolved.effort === undefined) return undefined;
    const clamp = resolveGeminiThinking(this.requestModel(options), resolved).clamp;
    return clamp
      ? {
          requested: resolved.effort,
          effective: clamp.effective,
          clamped: true,
          cause: clamp.cause,
        }
      : undefined;
  }

  private baseUrl: string;
  private apiKeySource: ApiKeySource;
  private callCounter = 0;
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
    this.apiKeySource =
      options.apiKey ?? process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? '';
    this.baseUrl = (options.baseUrl ?? GEMINI_DEFAULT_BASE_URL).replace(/\/$/, '');
    assertSafeProviderBaseUrl(
      this.baseUrl,
      'Google provider',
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
      throw new Error('Google API key is required. Set GOOGLE_API_KEY or pass apiKey in options.');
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
      throw new Error('Google API key is required. Set GOOGLE_API_KEY or pass apiKey in options.');
    }
    return key;
  }

  // ---------------------------------------------------------------------------
  // chat - non-streaming completion
  // ---------------------------------------------------------------------------

  async chat(messages: ChatMessage[], options: ChatOptions): Promise<ProviderResponse> {
    if (hasRichGeminiMessages(messages)) return this.chatInteraction(messages, options);
    const body = this.buildRequestBody(messages, options);
    const pricingContext = this.pricingContext(this.requestModel(options), body);
    this.assertSafeContinuation(messages, pricingContext.model);
    const headers = this.buildHeaders(await this.resolveKey());

    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const res = await fetchWithRetry(
      `${this.baseUrl}/models/${pricingContext.model}:generateContent`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      },
      {
        governor: this.governorFor(pricingContext.model),
        provider: this.name,
        timing: geminiPricingTimingObserver(pricingContext, recorder),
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

    const json = (await res.json()) as GeminiResponse;
    return withChatTiming(recorder, this.parseResponse(json, pricingContext));
  }

  // ---------------------------------------------------------------------------
  // stream - SSE streaming completion
  // ---------------------------------------------------------------------------

  async *stream(messages: ChatMessage[], options: ChatOptions): AsyncGenerator<StreamChunk> {
    if (hasRichGeminiMessages(messages)) {
      yield* this.streamInteraction(messages, options);
      return;
    }
    const body = this.buildRequestBody(messages, options);
    const pricingContext = this.pricingContext(this.requestModel(options), body);
    this.assertSafeContinuation(messages, pricingContext.model);
    const headers = this.buildHeaders(await this.resolveKey());

    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const res = await fetchWithRetry(
      `${this.baseUrl}/models/${pricingContext.model}:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      },
      {
        governor: this.governorFor(pricingContext.model),
        provider: this.name,
        timing: geminiPricingTimingObserver(pricingContext, recorder),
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
      throw new Error('Gemini stream response has no body');
    }

    yield* withCallTiming(recorder, this.parseSSEStream(res.body, pricingContext, recorder));
  }

  // ---------------------------------------------------------------------------
  // Rich image requests use Gemini Interactions. It is deliberately stateless:
  // Axl sends the complete application-owned history and never asks Google to
  // retain an interaction or follow a previous_interaction_id.
  // ---------------------------------------------------------------------------

  private async chatInteraction(
    messages: ChatMessage[],
    options: ChatOptions,
  ): Promise<ProviderResponse> {
    this.assertSafeInteractionOptions(options);
    const body = this.buildInteractionRequestBody(messages, options, false);
    const pricingContext = this.interactionPricingContext(this.requestModel(options), body);
    const headers = this.buildHeaders(await this.resolveKey());
    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const res = await fetchWithRetry(
      `${this.baseUrl}/interactions`,
      { method: 'POST', headers, body: JSON.stringify(body), signal: options.signal },
      {
        governor: this.governorFor(pricingContext.model),
        provider: this.name,
        timing: geminiPricingTimingObserver(pricingContext, recorder),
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
    return withChatTiming(
      recorder,
      this.parseInteractionResponse(
        (await res.json()) as GeminiInteractionResponse,
        pricingContext,
        res.headers,
      ),
    );
  }

  private async *streamInteraction(
    messages: ChatMessage[],
    options: ChatOptions,
  ): AsyncGenerator<StreamChunk> {
    this.assertSafeInteractionOptions(options);
    const body = this.buildInteractionRequestBody(messages, options, true);
    const pricingContext = this.interactionPricingContext(this.requestModel(options), body);
    const headers = this.buildHeaders(await this.resolveKey());
    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const res = await fetchWithRetry(
      `${this.baseUrl}/interactions?alt=sse`,
      { method: 'POST', headers, body: JSON.stringify(body), signal: options.signal },
      {
        governor: this.governorFor(pricingContext.model),
        provider: this.name,
        timing: geminiPricingTimingObserver(pricingContext, recorder),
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
    if (!res.body) throw new Error('Gemini Interactions stream has no body');
    yield* withCallTiming(
      recorder,
      this.parseInteractionSSEStream(res.body, res.headers, recorder, pricingContext),
    );
  }

  private buildInteractionRequestBody(
    messages: ChatMessage[],
    options: ChatOptions,
    stream: boolean,
  ): Record<string, unknown> {
    const model = this.requestModel(options);
    const systemInstruction = messages
      .filter((message) => message.role === 'system')
      .map((message) => (typeof message.content === 'string' ? message.content : ''))
      .filter(Boolean)
      .join('\n\n');
    const body: Record<string, unknown> = {
      model,
      input: this.mapInteractionInput(
        messages.filter((message) => message.role !== 'system'),
        model,
      ),
      stream,
    };
    if (systemInstruction) body.system_instruction = systemInstruction;
    if (options.tools?.length) {
      body.tools = options.tools.map((tool) => ({
        type: 'function',
        name: tool.function.name,
        description: tool.function.description,
        parameters: sanitizeSchemaForGemini(tool.function.parameters),
      }));
    }
    const generationConfig: Record<string, unknown> = {};
    if (options.maxTokens !== undefined) generationConfig.max_output_tokens = options.maxTokens;
    if (options.stop) generationConfig.stop_sequences = options.stop;
    if (options.toolChoice !== undefined) {
      generationConfig.tool_choice =
        typeof options.toolChoice === 'string'
          ? options.toolChoice === 'required'
            ? 'any'
            : options.toolChoice
          : { allowed_tools: { mode: 'any', tools: [options.toolChoice.function.name] } };
    }
    const thinking = resolveThinkingOptions(options);
    // The Interactions endpoint is always level-based, even for 2.x.
    const thinkingPlan = resolveGeminiThinking(model, thinking);
    if (thinkingPlan.interactionLevel !== undefined) {
      generationConfig.thinking_level = thinkingPlan.interactionLevel;
    }
    if (thinking.includeThoughts) generationConfig.thinking_summaries = 'auto';
    if (Object.keys(generationConfig).length) body.generation_config = generationConfig;
    if (options.responseFormat?.type && options.responseFormat.type !== 'text') {
      body.response_format = {
        type: 'text',
        mime_type: 'application/json',
        ...(options.responseFormat.type === 'json_schema'
          ? { schema: sanitizeSchemaForGemini(options.responseFormat.json_schema.schema) }
          : {}),
      };
    }
    if (options.providerOptions) {
      const overrides = { ...options.providerOptions };
      delete overrides.model;
      delete overrides.input;
      delete overrides.contents;
      delete overrides.messages;
      delete overrides.previous_interaction_id;
      delete overrides.background;
      delete overrides.stream;
      delete overrides.store;
      const rawGenerationConfig = overrides.generation_config;
      if (
        rawGenerationConfig &&
        typeof rawGenerationConfig === 'object' &&
        !Array.isArray(rawGenerationConfig)
      ) {
        const generationConfigOverrides = { ...(rawGenerationConfig as Record<string, unknown>) };
        delete generationConfigOverrides.temperature;
        if (Object.keys(generationConfigOverrides).length)
          overrides.generation_config = generationConfigOverrides;
        else delete overrides.generation_config;
      }
      Object.assign(body, overrides);
    }
    // Method selection and retention are transport invariants, never an escape hatch.
    body.stream = stream;
    body.store = false;
    return body;
  }

  private assertSafeInteractionOptions(options: ChatOptions): void {
    const modelOverride = options.providerOptions?.model;
    const model = this.requestModel(options);
    const fail = (feature: string): never => {
      throw new UnsupportedModelInputError({
        provider: this.name,
        model,
        modality: 'image',
        feature,
      });
    };
    if (
      options.providerOptions &&
      'model' in options.providerOptions &&
      (typeof modelOverride !== 'string' || modelOverride.trim().length === 0)
    ) {
      fail('invalid model providerOptions');
    }
    if (model.trim().length === 0) fail('image input for this model');
    const forbidden = [
      'input',
      'contents',
      'messages',
      'previous_interaction_id',
      'background',
      'stream',
      'store',
    ].find((key) => key in (options.providerOptions ?? {}));
    if (forbidden) fail(`raw ${forbidden} providerOptions`);
  }

  private mapInteractionInput(messages: ChatMessage[], model: string): GeminiInteractionStep[] {
    const steps: GeminiInteractionStep[] = [];
    // Interactions requires `name` on every `function_result` (alongside
    // `call_id`); the tool message only carries the call id, so the name is
    // resolved from the `function_call` step that produced it.
    const functionNames = new Map<string, string>();
    for (const message of messages) {
      if (message.role === 'user') {
        steps.push({
          type: 'user_input',
          content: Array.isArray(message.content)
            ? geminiInteractionContent(message.content, model)
            : [{ type: 'text', text: message.content }],
        });
      } else if (message.role === 'assistant') {
        const nativeSteps = message.providerMetadata?.geminiInteractionSteps;
        if (Array.isArray(nativeSteps) && nativeSteps.every(isGeminiInteractionStep)) {
          for (const step of nativeSteps) {
            if (step.type === 'function_call' && typeof step.id === 'string' && step.name)
              functionNames.set(step.id, step.name);
          }
          steps.push(...nativeSteps);
          continue;
        }
        if (typeof message.content === 'string' && message.content) {
          steps.push({ type: 'model_output', content: [{ type: 'text', text: message.content }] });
        }
        for (const call of message.tool_calls ?? []) {
          functionNames.set(call.id, call.function.name);
          steps.push({
            type: 'function_call',
            id: call.id,
            name: call.function.name,
            arguments: safeJsonObject(call.function.arguments),
          });
        }
      } else if (message.role === 'tool') {
        const callId = message.tool_call_id ?? '';
        const name = functionNames.get(callId) ?? message.name;
        if (!name) {
          // Interactions rejects the request anyway, with a bare 400; naming
          // the orphaned call here is the actionable version of that failure.
          throw new InvalidModelInputError(
            `Gemini Interactions tool result for call '${callId}' has no function name: no preceding function_call carries that id and the tool message has no 'name'`,
          );
        }
        steps.push({
          type: 'function_result',
          name,
          call_id: callId,
          result: [
            { type: 'text', text: typeof message.content === 'string' ? message.content : '' },
          ],
        });
      }
    }
    return steps;
  }

  private parseInteractionResponse(
    json: GeminiInteractionResponse,
    pricingContext: GeminiPricingContext,
    responseHeaders: Headers,
  ): ProviderResponse {
    let content = '';
    let thinkingContent = '';
    const toolCalls: ToolCallMessage[] = [];
    for (const step of json.steps ?? []) {
      if (step.type === 'model_output') content += interactionText(step.content);
      else if (step.type === 'thought') thinkingContent += interactionText(step.summary);
      else if (step.type === 'function_call' && step.id && step.name) {
        toolCalls.push({
          id: step.id,
          type: 'function',
          function: { name: step.name, arguments: JSON.stringify(step.arguments ?? {}) },
        });
      }
    }
    this.assertInteractionTerminalStatus(json.status, toolCalls.length);
    const normalized = normalizeInteractionUsage(json.usage);
    const interactionCost = this.interactionCost({
      normalized,
      steps: json.steps,
      responseTierEvidence: geminiResponseTierEvidence(
        responseHeaders,
        json.service_tier,
        json.usage?.service_tier,
      ),
      effectiveModel: typeof json.model === 'string' ? json.model : pricingContext.model,
      pricingContext,
      // The whole body is in hand: every part is on `json.steps`, so there
      // is nothing this path could have failed to materialize.
      unmodeledOutput: false,
    });
    return {
      content,
      ...(reportedString(json.status) !== undefined
        ? {
            rawFinishReason: json.status,
            finishReason: geminiInteractionFinishReason(json.status, toolCalls.length > 0),
          }
        : toolCalls.length > 0
          ? { finishReason: geminiInteractionFinishReason(undefined, true) }
          : {}),
      ...(reportedString(json.id) !== undefined ? { responseId: json.id } : {}),
      ...(reportedString(json.model) !== undefined ? { responseModel: json.model } : {}),
      thinking_content: thinkingContent || undefined,
      tool_calls: toolCalls.length ? toolCalls : undefined,
      usage: normalized?.usage,
      cost: interactionCost,
      costProvenance: tableEstimate(interactionCost),
      providerMetadata: json.steps?.length
        ? { geminiInteractionSteps: json.steps.filter(isGeminiInteractionStep) }
        : undefined,
    };
  }

  /**
   * Cost for one Interactions call, or `undefined` when any precondition
   * fails. Streaming and non-streaming share this one body, so identical usage
   * always produces an identical number on both paths.
   */
  private interactionCost(call: {
    normalized: NormalizedGeminiUsage | undefined;
    steps: readonly GeminiInteractionStep[] | undefined;
    responseTierEvidence: GeminiResponseTierEvidence;
    effectiveModel: string;
    pricingContext: GeminiPricingContext;
    /**
     * Set by the streaming path when a frame carried model output it could not
     * materialize onto a step. `isTextOnlyInteractionOutput` can only judge
     * parts that reached `step.content`, so without this a dropped non-text
     * delta would price where the identical non-streaming body is unpriced.
     */
    unmodeledOutput: boolean;
  }): number | undefined {
    const { normalized, steps, responseTierEvidence, effectiveModel, pricingContext } = call;
    if (!normalized?.pricingUsage || normalized.hasUnmodeledBilledUsage) return undefined;
    if (call.unmodeledOutput || !this.isTextOnlyInteractionOutput(steps)) return undefined;
    if (
      !isEligibleGeminiPricing(
        pricingContext,
        !responseTierEvidence.reportsTier || responseTierEvidence.hasDefinitiveStandardTier,
        responseTierEvidence.hasInvalidTier,
      )
    ) {
      return undefined;
    }
    return estimateGeminiCost(effectiveModel, normalized.pricingUsage, pricingContext);
  }

  /**
   * Whether every model-produced step is text. A non-text reply part (image,
   * audio, inline data) is billed on an output track this adapter carries no
   * rate for, so the call stays unpriced. Echoed `user_input` and
   * Axl-authored `function_result` steps are not model output and are ignored.
   */
  private isTextOnlyInteractionOutput(
    steps: readonly GeminiInteractionStep[] | undefined,
  ): boolean {
    return (steps ?? []).every((step) => {
      if (step.type !== 'model_output' && step.type !== 'thought') return true;
      const parts = [...(step.content ?? []), ...(step.summary ?? [])];
      return parts.every(
        (part) =>
          part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'text',
      );
    });
  }

  private async *parseInteractionSSEStream(
    body: ReadableStream<Uint8Array>,
    responseHeaders: Headers,
    timing: CallTimingRecorder,
    pricingContext: GeminiPricingContext,
  ): AsyncGenerator<StreamChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const steps = new Map<number, GeminiInteractionStep>();
    const argumentBuffers = new Map<number, string>();
    const stopped = new Set<number>();
    let completed = false;
    let responseId: string | undefined;
    let responseModel: string | undefined;
    const responseTierEvidence = geminiResponseTierEvidence(responseHeaders);
    // True once a frame carried model output this parser could not put on a
    // step. Non-text `step.start` parts ARE preserved (the step is cloned
    // whole), so those are already caught by `isTextOnlyInteractionOutput`;
    // this covers the deltas, which are otherwise silently dropped.
    let unmodeledOutput = false;
    try {
      while (true) {
        const { done, value } = await timing.read(reader);
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;
          if (trimmed.slice(6) === '[DONE]') continue;
          let event: GeminiInteractionSSEEvent;
          try {
            event = JSON.parse(trimmed.slice(6)) as GeminiInteractionSSEEvent;
          } catch {
            continue;
          }
          // Any interaction lifecycle frame may carry the documented
          // top-level tier. Retain the legacy usage location defensively too;
          // conflicting or unknown evidence latches the call unpriced.
          recordGeminiResponseTier(responseTierEvidence, event.interaction?.service_tier);
          recordGeminiResponseTier(responseTierEvidence, event.interaction?.usage?.service_tier);
          responseId = reportedString(event.interaction?.id) ?? responseId;
          responseModel = reportedString(event.interaction?.model) ?? responseModel;
          if (event.event_type === 'error') {
            const status = geminiInteractionErrorStatus(event.error?.code);
            const message = event.error?.message ?? 'Gemini Interactions stream failed';
            // Mid-stream failure: headers and some body already arrived, so
            // stream semantics (read waits, first token) are the honest read.
            if (status !== undefined) {
              throw buildProviderError({
                provider: this.name,
                status,
                headers: responseHeaders,
                message,
                timing: timing.streamTiming(),
              });
            }
            // Unmappable provider error code, but the response is real and
            // partly consumed — same rule as every other mid-stream frame.
            throw new ProviderError({
              provider: this.name,
              status: 0,
              retryable: false,
              message,
              timing: timing.streamTiming(),
            });
          }
          if (event.event_type === 'step.start' && event.step) {
            const index = event.index;
            if (index === undefined || steps.has(index)) {
              throw new Error('Gemini Interactions stream contained an invalid step.start index');
            }
            const step = cloneInteractionStep(event.step);
            steps.set(index, step);
            if (!this.isTextOnlyInteractionOutput([step])) unmodeledOutput = true;
            if (step.type === 'model_output') {
              for (const text of interactionTextChunks(step.content)) {
                yield { type: 'text_delta', content: text };
              }
            } else if (step.type === 'thought') {
              for (const text of interactionTextChunks(step.summary)) {
                yield { type: 'thinking_delta', content: text };
              }
            }
            if (step.type === 'function_call' && step.id && step.name) {
              // The start event's empty object is a placeholder; only real
              // arguments_delta bytes are emitted and replayed.
              argumentBuffers.set(index, '');
              yield { type: 'tool_call_delta', id: step.id, name: step.name };
            }
          } else if (event.event_type === 'step.delta' && event.delta) {
            const delta = event.delta as GeminiInteractionDelta;
            const index = event.index;
            if (index === undefined || stopped.has(index)) {
              throw new Error('Gemini Interactions stream delta arrived outside an active step');
            }
            const step = steps.get(index);
            if (!step)
              throw new Error('Gemini Interactions stream delta arrived before step.start');
            if (
              step.type === 'model_output' &&
              !(delta.type === 'text' && typeof delta.text === 'string')
            ) {
              // Exactly the complement of the model_output branch below: any
              // delta it cannot append is content the terminal `done` never
              // sees, so the call must be unpriced rather than priced as text.
              unmodeledOutput = true;
            }
            if (
              step.type === 'thought' &&
              !(delta.type === 'thought_summary' && !!delta.content) &&
              !(delta.type === 'thought_signature' && typeof delta.signature === 'string')
            ) {
              // Same complement for `thought` steps. Non-streaming reads the
              // whole `summary` array and unprices a non-text part in it; a
              // dropped thought delta would leave the accumulated step looking
              // text-only, so streaming would price a call non-streaming does
              // not. An appended non-text `content` is still caught by the
              // terminal `isTextOnlyInteractionOutput` check.
              unmodeledOutput = true;
            }
            if (
              delta.type === 'text' &&
              typeof delta.text === 'string' &&
              step.type === 'model_output'
            ) {
              appendInteractionContent(step, 'content', { type: 'text', text: delta.text });
              yield { type: 'text_delta', content: delta.text };
            } else if (
              delta.type === 'thought_summary' &&
              step.type === 'thought' &&
              delta.content
            ) {
              appendInteractionContent(step, 'summary', delta.content);
              for (const text of interactionTextChunks([delta.content])) {
                yield { type: 'thinking_delta', content: text };
              }
            } else if (
              delta.type === 'thought_signature' &&
              step.type === 'thought' &&
              typeof delta.signature === 'string'
            ) {
              step.signature = delta.signature;
            } else if (
              delta.type === 'arguments_delta' &&
              step.type === 'function_call' &&
              typeof delta.arguments === 'string'
            ) {
              argumentBuffers.set(index, (argumentBuffers.get(index) ?? '') + delta.arguments);
              if (step.id)
                yield { type: 'tool_call_delta', id: step.id, arguments: delta.arguments };
            }
          } else if (event.event_type === 'step.stop') {
            const index = event.index;
            const step = index === undefined ? undefined : steps.get(index);
            if (step === undefined || stopped.has(index!)) {
              throw new Error('Gemini Interactions stream contained an invalid step.stop index');
            }
            if (step.type === 'function_call') {
              const rawArguments = argumentBuffers.get(index!) ?? '';
              if (rawArguments) {
                try {
                  const parsed: unknown = JSON.parse(rawArguments);
                  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('not an object');
                  }
                  step.arguments = parsed as Record<string, unknown>;
                } catch {
                  throw new Error(
                    'Gemini Interactions function_call arguments were not valid JSON',
                  );
                }
              }
            }
            stopped.add(index!);
          } else if (
            event.event_type === 'interaction.completed' ||
            event.event_type === 'interaction.requires_action'
          ) {
            if (steps.size !== stopped.size) {
              throw new Error('Gemini Interactions stream completed before all steps stopped');
            }
            const toolCallCount = [...steps.values()].filter(
              (step) => step.type === 'function_call' && !!step.id && !!step.name,
            ).length;
            this.assertInteractionTerminalStatus(event.interaction?.status, toolCallCount);
            const rawFinishReason = reportedString(event.interaction?.status);
            completed = true;
            const orderedSteps = [...steps.entries()]
              .sort(([a], [b]) => a - b)
              .map(([, step]) => step);
            const normalized = normalizeInteractionUsage(event.interaction?.usage);
            const streamInteractionCost = this.interactionCost({
              normalized,
              steps: orderedSteps,
              responseTierEvidence,
              effectiveModel:
                typeof event.interaction?.model === 'string'
                  ? event.interaction.model
                  : pricingContext.model,
              pricingContext,
              unmodeledOutput,
            });
            yield {
              type: 'done',
              ...(rawFinishReason !== undefined
                ? {
                    rawFinishReason,
                    finishReason: geminiInteractionFinishReason(rawFinishReason, toolCallCount > 0),
                  }
                : toolCallCount > 0
                  ? { finishReason: geminiInteractionFinishReason(undefined, true) }
                  : {}),
              ...(responseId !== undefined ? { responseId } : {}),
              ...(responseModel !== undefined ? { responseModel } : {}),
              usage: normalized?.usage,
              cost: streamInteractionCost,
              costProvenance: tableEstimate(streamInteractionCost),
              providerMetadata: steps.size ? { geminiInteractionSteps: orderedSteps } : undefined,
            };
            return;
          }
        }
      }
      if (!completed)
        throw new Error(
          'Gemini Interactions stream ended before interaction.completed or interaction.requires_action',
        );
    } finally {
      reader.releaseLock();
    }
  }

  private assertInteractionTerminalStatus(status: unknown, toolCallCount: number): void {
    // `incomplete` means the output limit was reached: a cut-off answer, not a failure.
    if (status === 'completed' || status === 'incomplete') return;
    if (status === 'requires_action' && toolCallCount > 0) return;
    const normalizedStatus = typeof status === 'string' ? status : 'unknown';
    throw new ProviderError({
      provider: this.name,
      status: 0,
      retryable: false,
      message: `Gemini Interactions ended with non-success status: ${normalizedStatus}`,
    });
  }

  // ---------------------------------------------------------------------------
  // Internal: request building
  // ---------------------------------------------------------------------------

  private buildHeaders(apiKey: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    };
  }

  private extractErrorMessage(body: string, status: number): string {
    try {
      const json = JSON.parse(body) as {
        error?: { message?: string; code?: number; status?: string };
      };
      if (json.error?.message) {
        return `Gemini API error (${status}): ${json.error.message}`;
      }
    } catch {
      // Not JSON, use raw body
    }
    return `Gemini API error (${status}): ${body}`;
  }

  /**
   * Pricing context for the stateless Interactions transport.
   *
   * The endpoint reports a per-modality input split, so a rich call IS
   * priceable — but only from the canonical endpoint, on a standard tier, with
   * a request whose billing is fully represented by the token totals.
   */
  private interactionPricingContext(
    fallbackModel: string,
    body: Record<string, unknown>,
  ): GeminiPricingContext {
    return {
      model: typeof body.model === 'string' ? body.model : fallbackModel,
      serviceTier: body.service_tier ?? body.serviceTier,
      eligibleRequest:
        this.baseUrl === CANONICAL_GEMINI_BASE_URL &&
        isStandardGeminiRequestTier(body.serviceTier) &&
        this.isModeledInteractionRequest(body),
      cacheWritesOff: hasMode(body.cache_control, 'off'),
    };
  }

  /**
   * Whether an Interactions request body's billing is fully represented by the
   * reported token totals. `providerOptions` merges arbitrary keys into the
   * body, so anything that can move billing off the local totals — a
   * server-side cache, a server-executed tool, a residency/region override, a
   * non-text response modality — makes the call unpriced.
   *
   * Input CONTENT is deliberately not inspected: `input_tokens_by_modality` is
   * the authority on what the input billed as, and it unprices any modality
   * without a billing category (video, documents, anything new).
   */
  private isModeledInteractionRequest(body: Record<string, unknown>): boolean {
    if (
      [
        'cached_content',
        'cachedContent',
        'previous_interaction_id',
        'region',
        'inference_geo',
        'data_residency',
      ].some((key) => body[key] !== undefined)
    ) {
      return false;
    }
    if (
      body.tools !== undefined &&
      (!Array.isArray(body.tools) ||
        body.tools.some(
          (tool) =>
            tool === null ||
            typeof tool !== 'object' ||
            (tool as { type?: unknown }).type !== 'function',
        ))
    ) {
      return false;
    }
    const generationConfig = body.generation_config as Record<string, unknown> | undefined;
    const modalities =
      generationConfig !== null && typeof generationConfig === 'object'
        ? generationConfig.response_modalities
        : undefined;
    return (
      modalities === undefined ||
      modalities === 'TEXT' ||
      (Array.isArray(modalities) && modalities.length === 1 && modalities[0] === 'TEXT')
    );
  }

  private pricingContext(
    fallbackModel: string,
    body: Record<string, unknown>,
  ): GeminiPricingContext {
    return {
      // Gemini's model is normally selected in the URL. providerOptions is an
      // explicit raw escape hatch, so honor a post-merge model override for both
      // the URL and pricing rather than pricing a different request.
      model: typeof body.model === 'string' ? body.model : fallbackModel,
      serviceTier: body.serviceTier,
      eligibleRequest:
        this.baseUrl === CANONICAL_GEMINI_BASE_URL && this.isTextOnlyClientRequest(body),
      cacheWritesOff: hasMode(body.cacheControl, 'OFF'),
    };
  }

  private requestModel(options: Pick<ChatOptions, 'model' | 'providerOptions'>): string {
    return typeof options.providerOptions?.model === 'string'
      ? options.providerOptions.model
      : options.model;
  }

  private assertSafeContinuation(messages: ChatMessage[], model: string): void {
    // Map into fresh request objects before inspecting the terminal turn. This
    // treats an empty assistant message as absent, does not mutate the caller's
    // history, and catches an actual model/tool-call continuation prefill.
    const levelModel = geminiLevelModel(model);
    if (levelModel?.noSamplingOrPrefill) {
      const mapped = this.mapMessages(messages.filter((message) => message.role !== 'system'));
      if (mapped.at(-1)?.role === 'model') {
        throw new Error(
          `${model} does not support a terminal assistant/model prefill; end the request with a user or tool message.`,
        );
      }
    }

    if (!levelModel) return;

    const replayedNativeCallIds = new Set<string>();
    for (const message of messages) {
      if (message.role !== 'assistant' || !Array.isArray(message.providerMetadata?.geminiParts)) {
        continue;
      }
      for (const part of message.providerMetadata.geminiParts) {
        const id =
          part !== null && typeof part === 'object'
            ? (part as GeminiPart).functionCall?.id
            : undefined;
        if (!id) continue;
        if (replayedNativeCallIds.has(id)) {
          throw new Error(
            `${model} native functionCall ids must be globally unique across a replay.`,
          );
        }
        replayedNativeCallIds.add(id);
      }
    }

    const consumedToolMessages = new Set<number>();
    for (const [assistantIndex, message] of messages.entries()) {
      if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
      const rawParts = message.providerMetadata?.geminiParts;
      if (!Array.isArray(rawParts)) {
        throw new Error(
          `${model} tool continuations require providerMetadata.geminiParts with thought signatures.`,
        );
      }

      const nativeCalls = rawParts.flatMap((part) => {
        const functionCall =
          part !== null && typeof part === 'object' ? (part as GeminiPart).functionCall : undefined;
        return functionCall?.id ? [{ id: functionCall.id, name: functionCall.name, part }] : [];
      });
      const expectedCalls = new Map(
        message.tool_calls.map((call) => [call.id, call.function.name]),
      );
      if (
        expectedCalls.size !== message.tool_calls.length ||
        nativeCalls.length !== message.tool_calls.length ||
        new Set(nativeCalls.map((call) => call.id)).size !== nativeCalls.length ||
        typeof nativeCalls[0]?.part.thoughtSignature !== 'string' ||
        nativeCalls[0].part.thoughtSignature.length === 0 ||
        nativeCalls.some((call) => expectedCalls.get(call.id) !== call.name)
      ) {
        throw new Error(
          `${model} tool continuations require exact native functionCall id/name and a thoughtSignature on the first function call.`,
        );
      }
      const seenResponses = new Set<string>();
      let toolIndex = assistantIndex + 1;
      while (messages[toolIndex]?.role === 'tool') {
        const toolMessage = messages[toolIndex];
        const toolCallId = toolMessage.tool_call_id;
        if (!toolCallId || !expectedCalls.has(toolCallId) || seenResponses.has(toolCallId)) {
          throw new Error(
            `${model} functionResponse requires exactly one matching native functionCall id and name.`,
          );
        }
        seenResponses.add(toolCallId);
        consumedToolMessages.add(toolIndex);
        toolIndex++;
      }
      if (seenResponses.size !== expectedCalls.size) {
        throw new Error(
          `${model} tool continuations require one contiguous functionResponse for every native functionCall.`,
        );
      }
    }

    for (const [index, message] of messages.entries()) {
      if (message.role === 'tool' && !consumedToolMessages.has(index)) {
        throw new Error(
          `${model} functionResponse requires exactly one matching native functionCall id and name.`,
        );
      }
    }
  }

  private isTextOnlyClientRequest(body: Record<string, unknown>): boolean {
    if (!Array.isArray(body.contents) || body.cachedContent !== undefined) return false;
    if (
      body.contents.some(
        (content) =>
          content === null ||
          typeof content !== 'object' ||
          !Array.isArray((content as GeminiContent).parts) ||
          (content as GeminiContent).parts.some((part) => this.isNonTextGeminiPart(part)),
      )
    ) {
      return false;
    }
    if (
      body.tools !== undefined &&
      (!Array.isArray(body.tools) ||
        body.tools.some(
          (tool) =>
            tool === null ||
            typeof tool !== 'object' ||
            !Array.isArray((tool as { functionDeclarations?: unknown }).functionDeclarations) ||
            Object.keys(tool).some((key) => key !== 'functionDeclarations'),
        ))
    ) {
      return false;
    }
    const modalities = (body.generationConfig as { responseModalities?: unknown } | undefined)
      ?.responseModalities;
    return (
      modalities === undefined ||
      modalities === 'TEXT' ||
      (Array.isArray(modalities) && modalities.length === 1 && modalities[0] === 'TEXT')
    );
  }

  private isNonTextGeminiPart(part: unknown): boolean {
    return (
      part === null ||
      typeof part !== 'object' ||
      ['inlineData', 'fileData', 'executableCode', 'codeExecutionResult'].some((key) => key in part)
    );
  }

  private buildRequestBody(messages: ChatMessage[], options: ChatOptions): Record<string, unknown> {
    const requestModel = this.requestModel(options);
    const systemMessages = messages.filter((m) => m.role === 'system');
    const nonSystemMessages = messages.filter((m) => m.role !== 'system');
    const systemText = systemMessages.map((m) => m.content).join('\n\n');

    const body: Record<string, unknown> = {
      contents: this.mapMessages(nonSystemMessages),
    };

    if (systemText) {
      body.system_instruction = { parts: [{ text: systemText }] };
    }

    if (options.tools && options.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: options.tools.map((t) => this.mapToolDefinition(t)),
        },
      ];
    }

    const generationConfig: Record<string, unknown> = {};

    if (options.temperature !== undefined && !geminiLevelModel(requestModel)?.noSamplingOrPrefill) {
      generationConfig.temperature = options.temperature;
    }
    if (options.maxTokens !== undefined) {
      generationConfig.maxOutputTokens = options.maxTokens;
    }
    if (options.stop) {
      generationConfig.stopSequences = options.stop;
    }

    if (options.responseFormat && options.responseFormat.type !== 'text') {
      generationConfig.responseMimeType = 'application/json';
      if (
        options.responseFormat.type === 'json_schema' &&
        options.responseFormat.json_schema?.schema
      ) {
        generationConfig.responseSchema = sanitizeSchemaForGemini(
          options.responseFormat.json_schema.schema,
        );
      }
    }

    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    // Map effort/thinkingBudget/includeThoughts to Gemini's thinkingConfig.
    // `generateContent` is budget-based on 2.x and level-based after it; the
    // shared resolver decides which, so both endpoints stay in step.
    const thinkingPlan = resolveGeminiThinking(requestModel, resolveThinkingOptions(options));
    const thinkingConfig: Record<string, unknown> = {};
    if (thinkingPlan.thinkingLevel !== undefined) {
      thinkingConfig.thinkingLevel = thinkingPlan.thinkingLevel;
    }
    if (thinkingPlan.thinkingBudget !== undefined) {
      thinkingConfig.thinkingBudget = thinkingPlan.thinkingBudget;
    }
    if (thinkingPlan.attachThoughts) thinkingConfig.includeThoughts = true;
    // No effort, no budget, no includeThoughts → no thinkingConfig (provider defaults)
    if (Object.keys(thinkingConfig).length > 0) {
      generationConfig.thinkingConfig = thinkingConfig;
      if (!body.generationConfig) body.generationConfig = generationConfig;
    }

    // Map toolChoice to Gemini's toolConfig.functionCallingConfig
    if (options.toolChoice !== undefined) {
      body.toolConfig = { functionCallingConfig: this.mapToolChoice(options.toolChoice) };
    }

    if (options.providerOptions) {
      const bodyOptions = { ...options.providerOptions };
      delete bodyOptions.model;
      Object.assign(body, bodyOptions);
    }

    return body;
  }

  /**
   * Map OpenAI-format ChatMessages to Gemini content format.
   *
   * Key transformations:
   * - assistant role -> model role
   * - assistant messages with tool_calls -> model messages with functionCall parts
   * - tool messages -> user messages with functionResponse parts
   *
   * Two-pass approach: first build a tool_call_id -> function name mapping
   * from assistant messages, then use it when mapping tool result messages.
   */
  private mapMessages(messages: ChatMessage[]): GeminiContent[] {
    // Pass 1: build tool_call_id -> function name mapping, and collect the set of
    // ids that originated natively from Gemini (present in a prior assistant
    // message's providerMetadata.geminiParts). Gemini 3.x requires the id be
    // echoed back in functionResponse; Gemini 2.x doesn't emit ids, so we must
    // NOT send one in that case (preserves 2.x behavior bit-for-bit).
    const toolCallIdToName = new Map<string, string>();
    const geminiNativeIds = new Set<string>();
    const geminiNativeNames = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role === 'assistant' && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          toolCallIdToName.set(tc.id, tc.function.name);
        }
      }
      if (msg.role === 'assistant') {
        const rawParts = msg.providerMetadata?.geminiParts as GeminiPart[] | undefined;
        if (rawParts) {
          for (const p of rawParts) {
            if (p.functionCall?.id) {
              geminiNativeIds.add(p.functionCall.id);
              geminiNativeNames.set(p.functionCall.id, p.functionCall.name);
            }
          }
        }
      }
    }

    // Pass 2: transform messages
    const result: GeminiContent[] = [];

    for (const msg of messages) {
      const text = typeof msg.content === 'string' ? msg.content : '';
      if (msg.role === 'assistant') {
        // If we have raw Gemini parts from a previous response, use them directly.
        // This preserves thoughtSignature and other opaque fields that Gemini requires
        // in subsequent turns for multi-turn reasoning context.
        const rawParts = msg.providerMetadata?.geminiParts as GeminiPart[] | undefined;
        if (rawParts && rawParts.length > 0) {
          result.push({ role: 'model', parts: rawParts });
        } else {
          const parts: GeminiPart[] = [];

          if (text) {
            parts.push({ text });
          }

          if (msg.tool_calls && msg.tool_calls.length > 0) {
            for (const tc of msg.tool_calls) {
              let parsedArgs: Record<string, unknown>;
              try {
                parsedArgs = JSON.parse(tc.function.arguments) as Record<string, unknown>;
              } catch {
                parsedArgs = {};
              }
              parts.push({
                functionCall: {
                  name: tc.function.name,
                  args: parsedArgs,
                },
              });
            }
          }

          if (parts.length > 0) {
            result.push({ role: 'model', parts });
          }
        }
      } else if (msg.role === 'tool') {
        const functionName =
          (msg.tool_call_id ? geminiNativeNames.get(msg.tool_call_id) : undefined) ??
          toolCallIdToName.get(msg.tool_call_id!) ??
          'unknown';
        const functionResponse: {
          id?: string;
          name: string;
          response: Record<string, unknown>;
        } = {
          name: functionName,
          response: parseGeminiFunctionResponse(text),
        };
        // Gemini 3.x requires the id from the originating functionCall be echoed
        // here. Only include it when this id was native to a prior Gemini turn,
        // so Gemini 2.x payloads stay unchanged.
        if (msg.tool_call_id && geminiNativeIds.has(msg.tool_call_id)) {
          functionResponse.id = msg.tool_call_id;
        }
        result.push({
          role: 'user',
          parts: [{ functionResponse }],
        });
      } else if (msg.role === 'user') {
        result.push({ role: 'user', parts: [{ text }] });
      }
      // system messages already handled at top level
    }

    // Merge consecutive same-role messages
    return this.mergeConsecutiveRoles(result);
  }

  /**
   * Merge consecutive messages with the same role into a single message.
   * Gemini requires alternating user/model turns.
   */
  private mergeConsecutiveRoles(messages: GeminiContent[]): GeminiContent[] {
    if (messages.length === 0) return messages;

    const merged: GeminiContent[] = [messages[0]];

    for (let i = 1; i < messages.length; i++) {
      const prev = merged[merged.length - 1];
      const curr = messages[i];

      if (prev.role === curr.role) {
        prev.parts = [...prev.parts, ...curr.parts];
      } else {
        merged.push(curr);
      }
    }

    return merged;
  }

  /**
   * Map Axl's ToolChoice to Gemini's functionCallingConfig format.
   *
   * - 'auto'     → { mode: 'AUTO' }
   * - 'none'     → { mode: 'NONE' }
   * - 'required' → { mode: 'ANY' }
   * - { type: 'function', function: { name } } → { mode: 'ANY', allowedFunctionNames: [name] }
   */
  private mapToolChoice(choice: NonNullable<ChatOptions['toolChoice']>): Record<string, unknown> {
    if (typeof choice === 'string') {
      const modeMap: Record<string, string> = {
        auto: 'AUTO',
        none: 'NONE',
        required: 'ANY',
      };
      return { mode: modeMap[choice] ?? 'AUTO' };
    }
    // Specific function choice
    return { mode: 'ANY', allowedFunctionNames: [choice.function.name] };
  }

  private mapToolDefinition(tool: ToolDefinition): {
    name: string;
    description: string;
    parameters: unknown;
  } {
    return {
      name: tool.function.name,
      description: tool.function.description,
      parameters: sanitizeSchemaForGemini(tool.function.parameters),
    };
  }

  // ---------------------------------------------------------------------------
  // Internal: response parsing
  // ---------------------------------------------------------------------------

  private parseResponse(
    json: GeminiResponse,
    pricingContext: GeminiPricingContext,
  ): ProviderResponse {
    const candidate = json.candidates?.[0];
    let content = '';
    let thinkingContent = '';
    const toolCalls: ToolCallMessage[] = [];

    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        if (part.thought && part.text) {
          thinkingContent += part.text;
        } else if (part.text) {
          content += part.text;
        } else if (part.functionCall) {
          // Gemini 3.x returns a unique `id` on every functionCall and requires it
          // back in the matching functionResponse. Use it directly when present so
          // the tool-result echo (handled in mapMessages) can include it.
          toolCalls.push({
            id: part.functionCall.id || `call_${this.callCounter++}`,
            type: 'function',
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args),
            },
          });
        }
      }
    }

    if (!candidate) {
      throw new Error('Gemini response did not include a candidate.');
    }
    if (candidate.finishReason && !['STOP', 'MAX_TOKENS'].includes(candidate.finishReason)) {
      throw new Error(`Gemini returned non-success finish reason: ${candidate.finishReason}`);
    }

    const normalized = json.usageMetadata ? normalizeGeminiUsage(json.usageMetadata) : undefined;
    const effectiveModel =
      typeof json.modelVersion === 'string' ? json.modelVersion : pricingContext.model;
    const cost =
      normalized?.pricingUsage &&
      !normalized.hasUnmodeledBilledUsage &&
      this.isTextOnlyGeminiResponse(candidate) &&
      isEligibleGeminiPricing(
        pricingContext,
        isDefinitiveStandardGeminiResponseTier(json.usageMetadata?.serviceTier),
        json.usageMetadata?.serviceTier !== undefined &&
          !isDefinitiveStandardGeminiResponseTier(json.usageMetadata.serviceTier),
      )
        ? estimateGeminiCost(effectiveModel, normalized.pricingUsage, pricingContext)
        : undefined;

    // Attach raw Gemini parts as providerMetadata so they can be sent back
    // verbatim in subsequent turns, preserving thoughtSignature and other opaque fields.
    const rawParts = candidate?.content?.parts;
    const providerMetadata = rawParts ? { geminiParts: rawParts } : undefined;

    return {
      content,
      ...(reportedString(candidate.finishReason) !== undefined
        ? {
            rawFinishReason: candidate.finishReason,
            finishReason: geminiFinishReason(candidate.finishReason, toolCalls.length > 0),
          }
        : toolCalls.length > 0
          ? { finishReason: geminiFinishReason(undefined, true) }
          : {}),
      ...(reportedString(json.responseId) !== undefined ? { responseId: json.responseId } : {}),
      ...(reportedString(json.modelVersion) !== undefined
        ? { responseModel: json.modelVersion }
        : {}),
      thinking_content: thinkingContent || undefined,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: normalized?.usage,
      cost,
      costProvenance: tableEstimate(cost),
      providerMetadata,
    };
  }

  private isTextOnlyGeminiResponse(candidate: GeminiCandidate): boolean {
    // Google sends `content: {}` when thinking used the whole output limit.
    return candidate.content?.parts?.every((part) => !this.isNonTextGeminiPart(part)) ?? true;
  }

  // ---------------------------------------------------------------------------
  // Internal: SSE stream parsing
  // ---------------------------------------------------------------------------

  private async *parseSSEStream(
    body: ReadableStream<Uint8Array>,
    pricingContext: GeminiPricingContext,
    timing: CallTimingRecorder,
  ): AsyncGenerator<StreamChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let normalizedUsage: NormalizedGeminiUsage | undefined;
    let effectiveModel = pricingContext.model;
    let hasDefinitiveStandardResponseTier = false;
    let hasInvalidResponseTier = false;
    let responseIsTextOnly = true;
    let terminalFailure: string | undefined;
    let responseId: string | undefined;
    let responseModel: string | undefined;
    let rawFinishReason: string | undefined;
    let hasFunctionCall = false;
    // Accumulate raw parts across stream chunks for providerMetadata round-tripping
    const accumulatedParts: Array<Record<string, unknown>> = [];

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
          let chunk: GeminiResponse;
          try {
            chunk = JSON.parse(jsonStr) as GeminiResponse;
          } catch {
            continue;
          }

          if (typeof chunk.modelVersion === 'string') effectiveModel = chunk.modelVersion;
          responseId = reportedString(chunk.responseId) ?? responseId;
          responseModel = reportedString(chunk.modelVersion) ?? responseModel;

          // Extract usage from this chunk. A malformed or incomplete usage
          // report remains unpriced rather than manufacturing token counts.
          if (chunk.usageMetadata) {
            normalizedUsage = normalizeGeminiUsage(chunk.usageMetadata);
            if (chunk.usageMetadata.serviceTier !== undefined) {
              if (isDefinitiveStandardGeminiResponseTier(chunk.usageMetadata.serviceTier)) {
                hasDefinitiveStandardResponseTier = true;
              } else {
                hasInvalidResponseTier = true;
              }
            }
          }

          const candidate = chunk.candidates?.[0];
          if (candidate?.content?.parts) {
            for (const part of candidate.content.parts) {
              if (this.isNonTextGeminiPart(part)) responseIsTextOnly = false;
              // Accumulate raw parts for providerMetadata
              accumulatedParts.push(part);

              if (part.thought && part.text) {
                yield { type: 'thinking_delta', content: part.text };
              } else if (part.text) {
                yield { type: 'text_delta', content: part.text };
              } else if (part.functionCall) {
                hasFunctionCall = true;
                // Gemini sends complete functionCall objects (not incremental deltas).
                // Preserve Gemini 3.x's native `id` so mapMessages can echo it back
                // in the matching functionResponse on the next turn.
                yield {
                  type: 'tool_call_delta',
                  id: part.functionCall.id || `call_${this.callCounter++}`,
                  name: part.functionCall.name,
                  arguments: JSON.stringify(part.functionCall.args),
                };
              }
            }
          }
          if (candidate?.finishReason && !['STOP', 'MAX_TOKENS'].includes(candidate.finishReason)) {
            terminalFailure = candidate.finishReason;
          }
          rawFinishReason = reportedString(candidate?.finishReason) ?? rawFinishReason;
        }
      }

      if (terminalFailure) {
        throw new Error(`Gemini returned non-success finish reason: ${terminalFailure}`);
      }

      const providerMetadata =
        accumulatedParts.length > 0 ? { geminiParts: accumulatedParts } : undefined;
      const streamCost =
        normalizedUsage?.pricingUsage &&
        !normalizedUsage.hasUnmodeledBilledUsage &&
        responseIsTextOnly &&
        isEligibleGeminiPricing(
          pricingContext,
          hasDefinitiveStandardResponseTier,
          hasInvalidResponseTier,
        )
          ? estimateGeminiCost(effectiveModel, normalizedUsage.pricingUsage, pricingContext)
          : undefined;
      yield {
        type: 'done',
        ...(rawFinishReason !== undefined
          ? { rawFinishReason, finishReason: geminiFinishReason(rawFinishReason, hasFunctionCall) }
          : hasFunctionCall
            ? { finishReason: geminiFinishReason(undefined, true) }
            : {}),
        ...(responseId !== undefined ? { responseId } : {}),
        ...(responseModel !== undefined ? { responseModel } : {}),
        usage: normalizedUsage?.usage,
        cost: streamCost,
        costProvenance: tableEstimate(streamCost),
        providerMetadata,
      };
    } finally {
      reader.releaseLock();
    }
  }
}

// ---------------------------------------------------------------------------
// Gemini API types (internal)
// ---------------------------------------------------------------------------

type GeminiInteractionContent = { type: 'text'; text: string } | Record<string, unknown>;

type GeminiInteractionStep = {
  type: 'user_input' | 'model_output' | 'thought' | 'function_call' | 'function_result';
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  content?: GeminiInteractionContent[];
  summary?: GeminiInteractionContent[];
  result?: GeminiInteractionContent[];
  [key: string]: unknown;
};

type GeminiInteractionUsage = {
  total_input_tokens?: number;
  total_output_tokens?: number;
  total_tokens?: number;
  total_cached_tokens?: number;
  total_thought_tokens?: number;
  /**
   * Per-modality input split (verified live 2026-09-08: `[{ modality: 'audio',
   * tokens: 200 }, { modality: 'text', tokens: 113 }]`, summing to
   * `total_input_tokens`). Values are typed `unknown` because the wire may
   * carry anything; every entry is validated before it is priced.
   */
  input_tokens_by_modality?: unknown;
  /** Server-side tool tokens Axl cannot price; non-zero ⇒ unpriced. */
  total_tool_use_tokens?: number;
  /** Not documented on this transport today; any non-standard value ⇒ unpriced. */
  service_tier?: unknown;
};

type GeminiInteractionResponse = {
  id?: string;
  model?: string;
  status?: string;
  service_tier?: unknown;
  steps?: GeminiInteractionStep[];
  usage?: GeminiInteractionUsage;
};

type GeminiInteractionSSEEvent = {
  event_type?: string;
  index?: number;
  step?: GeminiInteractionStep;
  delta?: GeminiInteractionDelta;
  interaction?: GeminiInteractionResponse;
  error?: { message?: string; code?: string | number; status?: string };
};

type GeminiInteractionDelta = {
  type: 'text' | 'thought_summary' | 'thought_signature' | 'arguments_delta';
  id?: string;
  name?: string;
  text?: string;
  arguments?: Record<string, unknown> | string;
  content?: GeminiInteractionContent;
  signature?: string;
};

function isGeminiInteractionStep(value: unknown): value is GeminiInteractionStep {
  return (
    value !== null &&
    typeof value === 'object' &&
    ['user_input', 'model_output', 'thought', 'function_call', 'function_result'].includes(
      (value as { type?: unknown }).type as string,
    )
  );
}

function interactionText(content: GeminiInteractionContent[] | undefined): string {
  return (
    content
      ?.map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('') ?? ''
  );
}

function interactionTextChunks(content: GeminiInteractionContent[] | undefined): string[] {
  return (
    content?.flatMap((part) =>
      part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    ) ?? []
  );
}

function cloneInteractionStep(step: GeminiInteractionStep): GeminiInteractionStep {
  return JSON.parse(JSON.stringify(step)) as GeminiInteractionStep;
}

function appendInteractionContent(
  step: GeminiInteractionStep,
  field: 'content' | 'summary',
  content: GeminiInteractionContent,
): void {
  const existing = step[field] ?? [];
  const last = existing.at(-1);
  if (
    content.type === 'text' &&
    last?.type === 'text' &&
    typeof content.text === 'string' &&
    typeof last.text === 'string'
  ) {
    last.text += content.text;
  } else {
    existing.push(content);
  }
  step[field] = existing;
}

function safeJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Input modalities whose Gemini billing category this adapter can attribute. */
const KNOWN_GEMINI_MODALITIES = new Set(['text', 'image', 'audio']);

type GeminiModalitySplit = { audioTokens: number; nonAudioTokens: number };

/**
 * Fold `input_tokens_by_modality` into an audio / non-audio split.
 *
 * `undefined` whenever the breakdown cannot be trusted: not an array, a
 * malformed entry, a modality Axl has no billing category for (`video`,
 * `document`, anything new), or a sum that disagrees with the reported input
 * total. A ±1 mismatch is a reconciliation failure, not a rounding allowance.
 * Duplicate keys are summed — a repeated modality is a wire-encoding artifact,
 * not an unknown category.
 */
function foldGeminiModalities(
  raw: unknown,
  totalInputTokens: number,
): GeminiModalitySplit | undefined {
  if (!Array.isArray(raw)) return undefined;
  let audioTokens = 0;
  let nonAudioTokens = 0;
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') return undefined;
    const { modality, tokens } = entry as { modality?: unknown; tokens?: unknown };
    if (typeof modality !== 'string' || !isValidTokenCount(tokens)) return undefined;
    const normalized = modality.toLowerCase();
    if (!KNOWN_GEMINI_MODALITIES.has(normalized)) return undefined;
    if (normalized === 'audio') audioTokens += tokens;
    else nonAudioTokens += tokens;
  }
  const total = safeTokenSum(audioTokens, nonAudioTokens);
  if (total === undefined || total !== totalInputTokens) return undefined;
  return { audioTokens, nonAudioTokens };
}

/**
 * The audio bucket of a structurally valid breakdown, for observability.
 *
 * Deliberately independent of {@link foldGeminiModalities}: an unknown modality
 * or a sum mismatch blocks PRICING but does not make a well-formed audio count
 * wrong to report. Still absent — never `0` — when nothing usable was reported.
 */
function reportedGeminiAudioTokens(raw: unknown, totalInputTokens: number): number | undefined {
  if (!Array.isArray(raw)) return undefined;
  let audioTokens: number | undefined;
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') return undefined;
    const { modality, tokens } = entry as { modality?: unknown; tokens?: unknown };
    if (typeof modality !== 'string' || !isValidTokenCount(tokens)) return undefined;
    if (modality.toLowerCase() === 'audio') audioTokens = (audioTokens ?? 0) + tokens;
  }
  return audioTokens !== undefined && audioTokens <= totalInputTokens ? audioTokens : undefined;
}

/**
 * Normalize Interactions usage, and derive the pricing view when the wire
 * reported a per-modality split that reconciles with the input total.
 *
 * `pricingUsage` is absent — leaving the call unpriced, exactly as before this
 * estimator existed — when no breakdown was reported, when it does not
 * reconcile, or when a count is malformed. Billed output is candidate output
 * plus thought tokens: Google bills thoughts at the output rate, which is what
 * the `generateContent` estimator already does.
 *
 * Both wire-verified reconciliations (2026-09-08 live rows GA1/GA2/GA3/GA4)
 * are enforced before anything is priced: the modality breakdown must sum to
 * `total_input_tokens`, and `total_tokens` must equal
 * `input + output + thoughts + toolUse` — which is what proves
 * `total_output_tokens` EXCLUDES thoughts. Without the second check, a
 * provider that made the output count thought-inclusive would have its
 * thoughts billed twice at the output rate, silently over-reporting (an ~80%
 * over-report on the GA1 shape) and tripping a `hard_stop` on spend that never
 * happened. `generateContent` proves the same identity per response.
 */
function normalizeInteractionUsage(
  usage: GeminiInteractionUsage | undefined,
): NormalizedGeminiUsage | undefined {
  if (
    !usage ||
    !isValidTokenCount(usage.total_input_tokens) ||
    !isValidTokenCount(usage.total_output_tokens) ||
    !isValidTokenCount(usage.total_tokens)
  ) {
    return undefined;
  }
  const cached = usage.total_cached_tokens;
  const thinking = usage.total_thought_tokens;
  const toolUse = usage.total_tool_use_tokens;
  if (
    (cached !== undefined && (!isValidTokenCount(cached) || cached > usage.total_input_tokens)) ||
    (thinking !== undefined && !isValidTokenCount(thinking)) ||
    (toolUse !== undefined && !isValidTokenCount(toolUse))
  )
    return undefined;
  const inputTokens = usage.total_input_tokens;
  const audioInputTokens = reportedGeminiAudioTokens(usage.input_tokens_by_modality, inputTokens);
  const modalities = foldGeminiModalities(usage.input_tokens_by_modality, inputTokens);
  const billedOutputTokens = safeTokenSum(usage.total_output_tokens, thinking ?? 0);
  const reportedTotal = safeTokenSum(
    inputTokens,
    usage.total_output_tokens,
    thinking ?? 0,
    toolUse ?? 0,
  );
  // A pricing precondition only: a mismatch still reports usage, because the
  // counts are real billable work even when their relationship is not the one
  // this estimator can price.
  const reconciles = reportedTotal !== undefined && usage.total_tokens === reportedTotal;
  return {
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: usage.total_output_tokens,
      total_tokens: usage.total_tokens,
      ...(cached ? { cached_tokens: cached } : {}),
      ...(thinking ? { reasoning_tokens: thinking } : {}),
      ...(audioInputTokens !== undefined ? { audio_input_tokens: audioInputTokens } : {}),
    },
    ...(modalities !== undefined && billedOutputTokens !== undefined && reconciles
      ? {
          pricingUsage: {
            inputTokens,
            outputTokens: billedOutputTokens,
            cachedTokens: cached ?? 0,
            modalities,
          },
        }
      : {}),
    hasUnmodeledBilledUsage: toolUse !== undefined && toolUse !== 0,
  };
}

/**
 * Gemini part type for request building.
 *
 * Uses an index signature to allow opaque provider fields (e.g. thoughtSignature)
 * to round-trip through conversation history without being stripped.
 */
type GeminiPart = {
  text?: string;
  functionCall?: { id?: string; name: string; args: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
  [key: string]: unknown;
};

type GeminiContent = {
  role: 'user' | 'model';
  parts: GeminiPart[];
};

type GeminiResponse = {
  responseId?: string;
  modelVersion?: string;
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
};

type GeminiCandidate = {
  content?: {
    role: string;
    parts?: Array<{
      text?: string;
      thought?: boolean;
      functionCall?: { id?: string; name: string; args: Record<string, unknown> };
      [key: string]: unknown;
    }>;
  };
  finishReason?: string;
};

type GeminiUsageMetadata = {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
  serviceTier?: unknown;
};
