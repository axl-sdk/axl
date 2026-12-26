import { tableEstimate } from './cost-provenance.js';
import type {
  EffortResolution,
  Provider,
  ChatOptions,
  ChatMessage,
  ProviderInputValidationRequest,
  ProviderInputValidationResult,
  ProviderResponse,
  StreamChunk,
} from './types.js';
import {
  estimateDirectOpenAICost,
  resolveOpenAIModelDescriptor,
  resolveOpenAIReasoningEffort,
  resolveOpenAIEffortResolution,
  stripsPortableSampling,
  validateOpenAIFinalRequestBody,
} from './openai.js';
import { reportedTokenCount } from './openai-compatible.js';
import { resolveThinkingOptions, resolveApiKey, type ApiKeySource } from './types.js';
import { fetchWithRetry } from './retry.js';
import { CallTimingRecorder, withCallTiming, withChatTiming } from './call-timing.js';
import { buildProviderError, ProviderError } from './errors.js';
import type { RateLimitConfig } from './rate-limiter.js';
import { OPENAI_DEFAULT_BASE_URL } from './default-endpoints.js';
import { AdapterGovernors, type ScopeGovernor } from './governor-pool.js';
import { assertSafeProviderBaseUrl } from '../http-transport.js';
import type { InputContentPart, InputMediaSource } from '../input.js';
import type { ReasoningContextReset } from '../types.js';
import { UnsupportedModelInputError } from '../errors.js';
import { firstRichPart, type RichModality } from './rich-input.js';
import { openAIResponsesFinishReason, reportedString } from './response-metadata.js';

function base64FromSource(source: Extract<InputMediaSource, { type: 'bytes' | 'base64' }>): string {
  return source.type === 'base64'
    ? source.data
    : Buffer.from(source.data.buffer, source.data.byteOffset, source.data.byteLength).toString(
        'base64',
      );
}

function responseImageParts(
  parts: readonly InputContentPart[],
  model: string,
): Array<Record<string, unknown>> {
  const mapped: Array<Record<string, unknown>> = [];
  for (const part of parts) {
    if (part.type === 'text') {
      mapped.push({ type: 'input_text', text: part.text });
      continue;
    }
    if (part.type === 'audio') {
      // Unreachable through the runtime gate and `validateInput`; a builder-level
      // guard keeps audio from silently rendering as an image block.
      throw new UnsupportedModelInputError({
        provider: 'openai-responses',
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
        provider: 'openai-responses',
        model,
        modality: (unmapped as { type: string }).type,
        feature: 'this input modality',
      });
    }
    const { source } = part;
    if (source.type === 'provider-file') {
      if (source.provider !== 'openai-responses') {
        throw new UnsupportedModelInputError({
          provider: 'openai-responses',
          model,
          modality: 'image',
          source: 'provider-file',
        });
      }
      mapped.push({ type: 'input_image', file_id: source.reference });
    } else if (source.type === 'url') {
      mapped.push({ type: 'input_image', image_url: source.url });
    } else {
      mapped.push({
        type: 'input_image',
        image_url: `data:${source.mediaType};base64,${base64FromSource(source)}`,
      });
    }
    if (part.label) mapped.push({ type: 'input_text', text: `[Image: ${part.label}]` });
  }
  return mapped;
}

/**
 * Normalize Responses usage. One body for both the `chat()` and streaming
 * `response.completed` mappings, so the two cannot drift — the audio split in
 * particular must reach BOTH, or `estimateDirectOpenAICost`'s
 * usage-authoritative guard (a reported audio bucket with no published audio
 * rate is unknown, not text-priced) would silently not apply to one of them.
 *
 * The audio fields are spread conditionally: absent, never `0`, when the
 * provider reported no usable split.
 */
function toResponsesUsage(
  raw: NonNullable<ResponsesAPIResponse['usage']> | undefined,
): ProviderResponse['usage'] {
  if (!raw) return undefined;
  const audioInput = reportedTokenCount(raw.input_tokens_details?.audio_tokens);
  const audioOutput = reportedTokenCount(raw.output_tokens_details?.audio_tokens);
  return {
    prompt_tokens: raw.input_tokens,
    completion_tokens: raw.output_tokens,
    total_tokens: raw.total_tokens,
    reasoning_tokens: raw.output_tokens_details?.reasoning_tokens,
    cached_tokens: raw.input_tokens_details?.cached_tokens,
    cache_write_tokens: raw.input_tokens_details?.cache_write_tokens,
    ...(audioInput !== undefined ? { audio_input_tokens: audioInput } : {}),
    ...(audioOutput !== undefined ? { audio_output_tokens: audioOutput } : {}),
  };
}

const REASONING_REMOVAL_REASONS: ReadonlyMap<unknown, keyof ReasoningContextReset['reasons']> =
  new Map([
    ['prefix_mismatch', 'prefix_binding_mismatch'],
    ['model_mismatch', 'model_binding_mismatch'],
    ['organization_mismatch', 'organization_binding_mismatch'],
    ['end_user_mismatch', 'end_user_binding_mismatch'],
  ]);

/**
 * Count the replayed reasoning items OpenAI removed from this call's input.
 * `turn_boundary` is skipped: some models only ever use the current turn's
 * reasoning, so that removal is routine.
 */
function normalizeReasoningRemovals(value: unknown): ReasoningContextReset | undefined {
  if (!Array.isArray(value)) return undefined;
  const reasons: ReasoningContextReset['reasons'] = {};
  let droppedBlocks = 0;
  for (const entry of value as unknown[]) {
    if (entry === null || typeof entry !== 'object') continue;
    const { action, type, reason } = entry as Record<string, unknown>;
    if (action !== 'removed' || type !== 'reasoning' || reason === 'turn_boundary') continue;
    const key = REASONING_REMOVAL_REASONS.get(reason) ?? 'other';
    reasons[key] = (reasons[key] ?? 0) + 1;
    droppedBlocks++;
  }
  return droppedBlocks > 0 ? { droppedBlocks, reasons } : undefined;
}

/**
 * OpenAI Responses API provider using raw fetch (no SDK dependency).
 *
 * Maps the standard Provider interface to OpenAI's Responses API (`POST /v1/responses`).
 * The Responses API is OpenAI's recommended path forward with better caching,
 * built-in tools, and native reasoning support.
 */
export class OpenAIResponsesProvider implements Provider {
  readonly name = 'openai-responses';
  readonly reportsRequestLifecycle = true as const;

  inputCapabilities(model: string): { image?: { sources: readonly InputMediaSource['type'][] } } {
    return model.trim().length > 0
      ? { image: { sources: ['url', 'bytes', 'base64', 'provider-file'] } }
      : {};
  }

  /** Report a clamped `effort`. Responses accepts the native `'max'` tier that
   *  Chat Completions caps, but still clamps `'none'` before gpt-5.1, `'xhigh'`
   *  below gpt-5.2, and everything to `'high'` on gpt-5-pro. */
  effortResolution(
    options: Pick<
      ChatOptions,
      'model' | 'effort' | 'thinkingBudget' | 'includeThoughts' | 'providerOptions'
    >,
  ): EffortResolution | undefined {
    return resolveOpenAIEffortResolution(options, resolveOpenAIReasoningEffort, 'OpenAI Responses');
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
    if (request.providerOptions && 'input' in request.providerOptions) {
      fail(undefined, 'raw input-container providerOptions');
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

  /** The Responses API honors `json_schema` (structured outputs) natively. */
  nativeStructuredOutputSupport(): 'schema' {
    return 'schema';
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
    this.apiKeySource = options.apiKey ?? process.env.OPENAI_API_KEY ?? '';
    this.baseUrl = (
      options.baseUrl ??
      process.env.OPENAI_BASE_URL ??
      OPENAI_DEFAULT_BASE_URL
    ).replace(/\/$/, '');
    assertSafeProviderBaseUrl(
      this.baseUrl,
      'OpenAI Responses provider',
      options.dangerouslyAllowInsecureHttp,
    );
    // Family `openai`: Chat Completions and Responses on one key and origin
    // share the account's rate limits, so they share one governor per model.
    this.axlRateGovernors = new AdapterGovernors(
      this,
      {
        family: 'openai',
        baseUrl: this.baseUrl,
        apiKeySource: this.apiKeySource,
        adapterName: this.name,
      },
      options.rateLimit,
    );

    // Eager validation for the string case; a function source is validated per
    // request in resolveKey().
    if (typeof this.apiKeySource === 'string' && !this.apiKeySource) {
      throw new Error('OpenAI API key is required. Set OPENAI_API_KEY or pass apiKey in options.');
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
      throw new Error('OpenAI API key is required. Set OPENAI_API_KEY or pass apiKey in options.');
    }
    return key;
  }

  /** Build request headers from a resolved key (used by both chat and stream). */
  private buildHeaders(apiKey: string): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
  }

  // ---------------------------------------------------------------------------
  // chat - non-streaming
  // ---------------------------------------------------------------------------

  async chat(messages: ChatMessage[], options: ChatOptions): Promise<ProviderResponse> {
    const headers = this.buildHeaders(await this.resolveKey());
    const body = this.buildRequestBody(messages, options, false);

    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const governor = this.governorFor(this.requestModel(body, options.model));
    const res = await fetchWithRetry(
      `${this.baseUrl}/responses`,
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

    const json = (await res.json()) as ResponsesAPIResponse;
    return withChatTiming(
      recorder,
      this.parseResponse(json, this.requestModel(body, options.model), body),
    );
  }

  // ---------------------------------------------------------------------------
  // stream - SSE streaming
  // ---------------------------------------------------------------------------

  async *stream(messages: ChatMessage[], options: ChatOptions): AsyncGenerator<StreamChunk> {
    const headers = this.buildHeaders(await this.resolveKey());
    const body = this.buildRequestBody(messages, options, true);

    const recorder = new CallTimingRecorder(options.requestLifecycle);
    const governor = this.governorFor(this.requestModel(body, options.model));
    const res = await fetchWithRetry(
      `${this.baseUrl}/responses`,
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
      throw new Error('OpenAI Responses stream has no body');
    }

    yield* withCallTiming(
      recorder,
      this.parseSSEStream(res.body, this.requestModel(body, options.model), body, recorder),
    );
  }

  // ---------------------------------------------------------------------------
  // Internal: build request body
  // ---------------------------------------------------------------------------

  private buildRequestBody(
    messages: ChatMessage[],
    options: ChatOptions,
    stream: boolean,
  ): Record<string, unknown> {
    // providerOptions is merged last, so its string model override must drive
    // all synthesized model-dependent fields. The full object still merges
    // last below, preserving explicit native overrides.
    const effectiveModel =
      typeof options.providerOptions?.model === 'string'
        ? options.providerOptions.model
        : options.model;
    const descriptor = resolveOpenAIModelDescriptor(effectiveModel);
    const reasoningCapable = descriptor.reasoning;
    const resolved = resolveThinkingOptions(options);
    const { includeThoughts } = resolved;
    const wireEffort = resolveOpenAIReasoningEffort(effectiveModel, resolved);
    const stripTemp = stripsPortableSampling(descriptor, 'responses', wireEffort);

    // System messages go where the model can cache them. A raw `input` replaces
    // everything built here, so the prompt then stays in `instructions`.
    const systemInInput =
      descriptor.systemPlacement === 'input' && !('input' in (options.providerOptions ?? {}));
    const systemMessages = systemInInput ? [] : messages.filter((m) => m.role === 'system');
    const inputMessages = systemInInput ? messages : messages.filter((m) => m.role !== 'system');

    const body: Record<string, unknown> = {
      model: effectiveModel,
      input: this.buildInput(inputMessages, effectiveModel),
      store: false,
      stream,
    };

    if (systemMessages.length > 0) {
      body.instructions = systemMessages.map((m) => m.content).join('\n');
    }

    if (options.maxTokens !== undefined) {
      body.max_output_tokens = options.maxTokens;
    }

    if (options.temperature !== undefined && !stripTemp) {
      body.temperature = options.temperature;
    }

    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools.map((t) => ({
        type: 'function' as const,
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
        ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
      }));
    }

    if (options.toolChoice !== undefined) {
      if (typeof options.toolChoice === 'object' && 'function' in options.toolChoice) {
        body.tool_choice = { type: 'function', name: options.toolChoice.function.name };
      } else {
        body.tool_choice = options.toolChoice;
      }
    }

    // Build reasoning config for models that support it
    if (reasoningCapable && (wireEffort !== undefined || includeThoughts)) {
      const reasoning: Record<string, unknown> = {};
      if (wireEffort !== undefined) reasoning.effort = wireEffort;
      if (includeThoughts) reasoning.summary = 'detailed';
      if (Object.keys(reasoning).length > 0) body.reasoning = reasoning;
    }

    // Request encrypted reasoning content for round-tripping
    if (reasoningCapable) {
      body.include = ['reasoning.encrypted_content'];
    }

    if (options.responseFormat) {
      body.text = { format: this.mapResponseFormat(options.responseFormat) };
    }

    if (options.providerOptions) {
      Object.assign(body, options.providerOptions);
    }

    validateOpenAIFinalRequestBody(body, 'responses');

    return body;
  }

  private requestModel(body: Record<string, unknown>, fallback: string): string {
    return typeof body.model === 'string' ? body.model : fallback;
  }

  // ---------------------------------------------------------------------------
  // Internal: message → input mapping
  // ---------------------------------------------------------------------------

  private buildInput(messages: ChatMessage[], model: string): ResponsesInputItem[] {
    const input: ResponsesInputItem[] = [];

    for (const msg of messages) {
      const text = typeof msg.content === 'string' ? msg.content : '';
      if (msg.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: msg.tool_call_id ?? '',
          output: text,
        });
      } else if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
        // Inject reasoning items from providerMetadata if present (round-trip)
        const reasoningItems = msg.providerMetadata?.openaiReasoningItems as
          | ResponsesInputItem[]
          | undefined;
        if (reasoningItems) {
          for (const item of reasoningItems) {
            input.push(item);
          }
        }

        if (text) {
          input.push({ type: 'message', role: 'assistant', content: text });
        }
        for (const tc of msg.tool_calls) {
          input.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
          });
        }
      } else if (msg.role === 'system') {
        if (msg.content.length === 0) continue;
        input.push({
          type: 'message',
          role: 'developer',
          content:
            typeof msg.content === 'string' ? msg.content : responseImageParts(msg.content, model),
        });
      } else if (msg.role === 'user' || msg.role === 'assistant') {
        // Inject reasoning items for assistant messages without tool calls too
        if (msg.role === 'assistant' && msg.providerMetadata?.openaiReasoningItems) {
          const reasoningItems = msg.providerMetadata.openaiReasoningItems as ResponsesInputItem[];
          for (const item of reasoningItems) {
            input.push(item);
          }
        }

        input.push({
          type: 'message',
          role: msg.role,
          content:
            typeof msg.content === 'string' ? msg.content : responseImageParts(msg.content, model),
        });
      }
    }

    return input;
  }

  // ---------------------------------------------------------------------------
  // Internal: map responseFormat to Responses API text.format
  // ---------------------------------------------------------------------------

  /**
   * The Responses API uses `text.format` instead of `response_format`.
   * For `json_schema`, the schema fields are flattened into the format object
   * rather than nested under a `json_schema` key.
   *
   * Chat Completions: `{ type: "json_schema", json_schema: { name, strict, schema } }`
   * Responses API:    `{ type: "json_schema", name, strict, schema }`
   */
  private mapResponseFormat(
    format: NonNullable<ChatOptions['responseFormat']>,
  ): Record<string, unknown> {
    if (format.type === 'json_schema' && 'json_schema' in format) {
      const { json_schema, ...rest } = format;
      return { ...rest, ...json_schema };
    }
    return format;
  }

  // ---------------------------------------------------------------------------
  // Internal: parse non-streaming response
  // ---------------------------------------------------------------------------

  private parseResponse(
    json: ResponsesAPIResponse,
    model: string,
    request?: Record<string, unknown>,
  ): ProviderResponse {
    let content = '';
    let thinkingContent = '';
    const toolCalls: ProviderResponse['tool_calls'] = [];
    const reasoningItems: unknown[] = [];

    for (const item of json.output) {
      if (item.type === 'message') {
        for (const part of item.content ?? []) {
          if (part.type === 'output_text') {
            content += part.text;
          }
        }
      } else if (item.type === 'function_call') {
        toolCalls.push({
          id: item.call_id,
          type: 'function',
          function: {
            name: item.name,
            arguments: item.arguments,
          },
        });
      } else if (item.type === 'reasoning') {
        // Capture reasoning items for round-tripping via providerMetadata
        reasoningItems.push(item);
        // Extract summary text if present
        if (item.summary) {
          for (const s of item.summary) {
            if (s.type === 'summary_text' && s.text) {
              thinkingContent += s.text;
            }
          }
        }
      }
    }

    const usage = toResponsesUsage(json.usage);

    const cost =
      usage && !this.requestContainsImages(request)
        ? estimateDirectOpenAICost(json.model ?? model, usage, {
            baseUrl: this.baseUrl,
            request,
            response: json,
            cacheWriteDetails: json.usage?.input_tokens_details?.cache_write_tokens_details,
          })
        : undefined;

    const providerMetadata =
      reasoningItems.length > 0 ? { openaiReasoningItems: reasoningItems } : undefined;
    const finish = openAIResponsesFinishReason(
      reportedString(json.status),
      reportedString(json.incomplete_details?.reason),
      toolCalls.length > 0,
    );
    const reasoningContextReset = normalizeReasoningRemovals(json.input_transformations);

    return {
      content,
      ...finish,
      ...(reportedString(json.id) !== undefined ? { responseId: json.id } : {}),
      ...(reportedString(json.model) !== undefined ? { responseModel: json.model } : {}),
      thinking_content: thinkingContent || undefined,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
      usage,
      cost,
      costProvenance: tableEstimate(cost),
      providerMetadata,
      ...(reasoningContextReset ? { diagnostics: { reasoningContextReset } } : {}),
    };
  }

  /** Responses usage does not report a media-inclusive price, so rich calls stay unpriced. */
  private requestContainsImages(request: Record<string, unknown> | undefined): boolean {
    return (
      Array.isArray(request?.input) &&
      request.input.some((item) => {
        if (!item || typeof item !== 'object') return false;
        const content = (item as { content?: unknown }).content;
        return (
          Array.isArray(content) &&
          content.some(
            (part) =>
              part !== null &&
              typeof part === 'object' &&
              (part as { type?: unknown }).type === 'input_image',
          )
        );
      })
    );
  }

  // ---------------------------------------------------------------------------
  // Internal: parse SSE stream
  // ---------------------------------------------------------------------------

  private async *parseSSEStream(
    body: ReadableStream<Uint8Array>,
    model: string,
    request: Record<string, unknown> | undefined,
    timing: CallTimingRecorder,
  ): AsyncGenerator<StreamChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // Track current function_call item for argument deltas
    const callIdMap = new Map<number, string>();
    const identity: { responseId?: string; responseModel?: string } = {};
    // Must persist across read() calls — event: and data: lines may arrive in separate chunks
    let eventType = '';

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

          if (trimmed.startsWith('event: ')) {
            eventType = trimmed.slice(7);
            continue;
          }

          if (trimmed.startsWith('data: ')) {
            const jsonStr = trimmed.slice(6);
            let data: ResponsesStreamEventData;
            try {
              data = JSON.parse(jsonStr) as ResponsesStreamEventData;
            } catch {
              continue;
            }
            identity.responseId = reportedString(data.response?.id) ?? identity.responseId;
            identity.responseModel = reportedString(data.response?.model) ?? identity.responseModel;

            const chunk = this.handleStreamEvent(
              eventType,
              data,
              model,
              callIdMap,
              identity,
              request,
              timing,
            );
            if (chunk) {
              yield chunk;
              // If done, exit
              if (chunk.type === 'done') return;
            }

            eventType = '';
          }
        }
      }

      // Stream ended without a terminal status. Preserve identity already
      // reported on an earlier frame, without inventing a finish reason.
      yield {
        type: 'done',
        ...(identity.responseId !== undefined ? { responseId: identity.responseId } : {}),
        ...(identity.responseModel !== undefined ? { responseModel: identity.responseModel } : {}),
      };
    } finally {
      reader.releaseLock();
    }
  }

  private handleStreamEvent(
    eventType: string,
    data: ResponsesStreamEventData,
    model: string,
    callIdMap: Map<number, string>,
    identity: { responseId?: string; responseModel?: string },
    request: Record<string, unknown> | undefined,
    /** Needed only by the `response.failed` branch, which throws mid-stream. */
    timing: CallTimingRecorder,
  ): StreamChunk | null {
    switch (eventType) {
      case 'response.output_text.delta':
        return { type: 'text_delta', content: data.delta ?? '' };

      case 'response.reasoning_summary_text.delta':
        return { type: 'thinking_delta', content: data.delta ?? '' };

      case 'response.output_item.added':
        if (data.item?.type === 'function_call') {
          const callId = data.item.call_id ?? data.item.id ?? '';
          const outputIndex = data.output_index ?? 0;
          callIdMap.set(outputIndex, callId);
          return {
            type: 'tool_call_delta',
            id: callId,
            name: data.item.name,
          };
        }
        return null;

      case 'response.function_call_arguments.delta': {
        const outputIndex = data.output_index ?? 0;
        const callId = callIdMap.get(outputIndex) ?? '';
        return {
          type: 'tool_call_delta',
          id: callId,
          arguments: data.delta ?? '',
        };
      }

      case 'response.completed':
      case 'response.incomplete': {
        const response = data.response as ResponsesAPIResponse | undefined;
        const usage = toResponsesUsage(response?.usage);

        // Capture reasoning items from completed response for providerMetadata
        const reasoningItems = response?.output?.filter((item) => item.type === 'reasoning') ?? [];
        const providerMetadata =
          reasoningItems.length > 0 ? { openaiReasoningItems: reasoningItems } : undefined;

        const cost =
          usage && !this.requestContainsImages(request)
            ? estimateDirectOpenAICost(response?.model ?? model, usage, {
                baseUrl: this.baseUrl,
                request,
                response,
                cacheWriteDetails:
                  response?.usage?.input_tokens_details?.cache_write_tokens_details,
              })
            : undefined;
        const finish = openAIResponsesFinishReason(
          reportedString(response?.status) ??
            (eventType === 'response.completed' ? 'completed' : 'incomplete'),
          reportedString(response?.incomplete_details?.reason),
          (response?.output?.some((item) => item.type === 'function_call') ?? false) ||
            callIdMap.size > 0,
        );
        const reasoningContextReset = normalizeReasoningRemovals(response?.input_transformations);
        return {
          type: 'done',
          ...finish,
          ...(identity.responseId !== undefined ? { responseId: identity.responseId } : {}),
          ...(identity.responseModel !== undefined
            ? { responseModel: identity.responseModel }
            : {}),
          usage,
          cost,
          costProvenance: tableEstimate(cost),
          providerMetadata,
          ...(reasoningContextReset ? { diagnostics: { reasoningContextReset } } : {}),
        };
      }

      case 'response.failed': {
        const errorMsg =
          data.response?.error?.message ??
          data.response?.status_details?.error?.message ??
          'Unknown error';
        // Mid-stream failure — see the note in openai-compatible.ts: `status: 0`
        // means "no HTTP status to map", not "no response".
        throw new ProviderError({
          provider: this.name,
          status: 0,
          retryable: false,
          message: `OpenAI Responses API error: ${errorMsg}`,
          timing: timing.streamTiming(),
        });
      }

      default:
        return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Internal: error handling
  // ---------------------------------------------------------------------------

  private extractErrorMessage(body: string, status: number): string {
    try {
      const json = JSON.parse(body) as { error?: { message?: string; type?: string } };
      if (json.error?.message) {
        return `OpenAI Responses API error (${status}): ${json.error.message}`;
      }
    } catch {
      // Not JSON, use raw body
    }
    return `OpenAI Responses API error (${status}): ${body}`;
  }
}

// ---------------------------------------------------------------------------
// Responses API types (internal)
// ---------------------------------------------------------------------------

/** Union of possible SSE event data payloads from the Responses API stream. */
type ResponsesStreamEventData = {
  delta?: string;
  output_index?: number;
  item?: { type: string; call_id?: string; id?: string; name?: string };
  response?: ResponsesAPIResponse & {
    error?: { message?: string };
    status_details?: { error?: { message?: string } };
  };
};

type ResponsesInputItem =
  | {
      type: 'message';
      role: 'user' | 'assistant' | 'developer';
      content: string | Array<Record<string, unknown>>;
    }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }
  | { type: 'reasoning'; id: string; encrypted_content: string; [key: string]: unknown };

type ResponsesAPIResponse = {
  id: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output: Array<
    | {
        type: 'message';
        role: 'assistant';
        content?: Array<{ type: 'output_text'; text: string }>;
      }
    | {
        type: 'function_call';
        id: string;
        call_id: string;
        name: string;
        arguments: string;
      }
    | {
        type: 'reasoning';
        id: string;
        summary?: Array<{ type: 'summary_text'; text: string }>;
        encrypted_content?: string;
        [key: string]: unknown;
      }
  >;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    output_tokens_details?: {
      reasoning_tokens?: number;
      audio_tokens?: unknown;
    };
    input_tokens_details?: {
      cached_tokens?: number;
      cache_write_tokens?: number;
      /** Cache writes by lifetime. Read only by the price estimator. */
      cache_write_tokens_details?: unknown;
      audio_tokens?: unknown;
    };
  };
  model?: string;
  /** Reasoning items OpenAI removed from the input, with a reason for each. */
  input_transformations?: unknown;
  service_tier?: unknown;
  serviceTier?: unknown;
};
