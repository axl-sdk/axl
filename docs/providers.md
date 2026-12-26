# Provider URI Reference

Agents reference models using the `provider:model` URI scheme. Axl ships four native
adapters plus OpenAI-compatible presets, all built on raw `fetch` with no provider SDKs.

All providers retry `429` (rate limit), `503` (unavailable), and `529` (overloaded)
responses with exponential backoff. On every built-in chat provider a rate-limit `429`
also pauses every call on the same account and model and retries on its own budget; on
OpenAI's, Anthropic's, and Gemini's own endpoints an identifiable quota or spend-cap `429` fails fast instead; see
[Rate limiting](#rate-limiting).

The base catalog and pricing were reviewed against first-party documentation on
August 3, 2026; native image transport was refreshed on September 2, and the
GPT-6, Claude Opus 5.5, and Gemini 3.8 Flash contracts were checked on September 25,
Claude Haiku 5.5 and Sonnet 5.5 on October 7, and GPT-6.1 Sol on October 15.
Exact known
IDs receive their documented parameter and pricing behavior. Other IDs may pass
through to the provider but remain unpriced and do not inherit model-specific
behavior. See the [catalog verification](./verification/latest-provider-models-2026-08-03.md),
[native image refresh](./verification/native-image-catalog-2026-09-02.md), and
[frontier refresh verification](./verification/frontier-model-refresh-2026-09-25.md).

## Choosing a model

Pick by the job, not the brand. These are the models the docs and examples use. Each
provider section below lists every supported ID and its specifics.

| You need | Anthropic | OpenAI (Responses) | Google | xAI |
|---|---|---|---|---|
| **General agents and workflows** | `anthropic:claude-sonnet-5-6` | `openai-responses:gpt-6.2-sol` | `google:gemini-helium` | `xai:grok-4.5` |
| **Fast and cheap**: judges, routers, sub-agents, summaries | `anthropic:claude-haiku-5-5` | `openai-responses:gpt-6-luna` | `google:gemini-helium` | — |
| **Hardest reasoning** | `anthropic:claude-opus-5-6` | `openai-responses:gpt-6.3-astra` | `google:gemini-4-carbon` | — |

- Use `openai-responses:` for OpenAI agents that use tools, reasoning, or structured
  output. See [OpenAI — Responses API](#openai--responses-api-preferred).
- Claude 5.x models and GPT-6 (while reasoning is active) drop `temperature`. Tune `effort` instead.
- Claude Fable 5.2 is the maximum-capability Claude tier, priced above Opus. Choose it only when Opus 5.6 falls short.
- Opus 5.6 and Fable 5.2 need your Anthropic organization to allow 30-day data retention. With zero data retention, use Sonnet 5.6 or Opus 5.5.
- Reasoning models can take minutes. An ask's `timeout` (60 seconds by default) is only checked between model turns, so it won't cut off a slow answer, but a short `stallTimeout` will. Stream long answers: a non-streaming call [fails after five minutes](#retry-backoff--worst-case) without a response.
- Claude model details, including the forced tool choice and thinking-off differences
  between tiers, are in [Anthropic](#anthropic).
- Cost is estimated only for exact known IDs. See [Cost Estimation](#cost-estimation).

## OpenAI — Responses API (preferred)

The Responses API is the preferred OpenAI integration. It supports prompt caching, native
reasoning, and automatic reasoning-context round-tripping through `providerMetadata`. All
models below use the `openai-responses:` prefix and share `openai` configuration by default.

```
openai-responses:gpt-6.3-astra  # Highest capability
openai-responses:gpt-6.2-sol    # Balanced reasoning
openai-responses:gpt-6-luna     # Fast and cheap
openai-responses:gpt-6.2-astra  # Previous highest capability
openai-responses:gpt-6.1-terra  # Lower-cost GPT-6.1; reasoning can be turned off
openai-responses:gpt-6.1-sol    # Earlier balanced model
openai-responses:gpt-6-astra    # Earlier highest capability
openai-responses:gpt-6-sol      # Earlier balanced model
openai-responses:gpt-5.6-sol    # Highest-capability GPT-5.6 variant (alias: gpt-5.6)
openai-responses:gpt-5.6-terra  # Balanced GPT-5.6 variant
openai-responses:gpt-5.6-luna   # Fast GPT-5.6 variant
openai-responses:gpt-5.5        # Also gpt-5.5-pro
openai-responses:gpt-5.4        # Also gpt-5.4-pro and gpt-5.4-mini
openai-responses:gpt-5.2        # Also gpt-5.2-pro
```

## OpenAI — Chat Completions API

The same models are available with the `openai:` prefix. Use Chat Completions for features the
Responses adapter does not support, such as stop sequences and
[recorded audio](#recorded-audio-input-on-chat-completions). GPT-6 models have
[limits on tools and `effort` here](#gpt-6-endpoint-and-pricing-rules).

```
openai:gpt-6-luna               # Fast and cheap; tools need effort: 'none'
openai:gpt-5.6-luna             # Fast; tools work while reasoning
openai:gpt-audio-1.5            # Recorded-audio input
```

### Retired OpenAI models

Axl doesn't block retired IDs; OpenAI rejects them. Its
[deprecations page](https://developers.openai.com/api/docs/deprecations) has the full list.

| Models | Shut down | Use instead |
|---|---|---|
| `gpt-4.1-nano`, `o1`, `o3-mini`, `o4-mini` | October 23, 2026 | `gpt-6-luna` |
| `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o3`, `o3-pro` | December 11, 2026 | `gpt-6.2-sol` or `gpt-6-luna` |
| `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, `gpt-4.1-mini` | January 14, 2027 | `gpt-6.2-sol` or `gpt-6-luna` |
| `gpt-audio` | January 20, 2027 | `gpt-audio-1.5` |
| `gpt-5.1`, `gpt-5.4-nano` | April 1, 2027 | `gpt-6.2-sol` or `gpt-6-luna` |

### Recorded-audio input on Chat Completions

`openai:` carries an ordered `InputAudioPart` as Chat Completions
`{ type: 'input_audio', input_audio: { data, format } }` from a bytes or base64
source. `format` is the documented `wav | mp3` enum, resolved from the part's
media type through a closed table — `audio/wav`, `audio/x-wav`, `audio/wave`,
`audio/mpeg`, `audio/mp3`. Anything else is rejected locally, naming the media
type. Axl sends no `modalities` field, so the response stays text.

Live-certified on `gpt-audio-1.5` for a **single-turn text answer** only. The
tool continuation failed on the provider side (`500`, five runs) and
`response_format` is rejected (`400`), so neither composition is advertised;
see the dated general-audio record under `docs/verification/`.

Audio-bearing Chat Completions calls are **priced** on a model that carries a
verified audio rate (`gpt-audio-1.5`, `gpt-audio`). The prompt splits into
disjoint buckets — cached, cache-write, audio
(`prompt_tokens_details.audio_tokens`), and the ordinary text remainder — and
each bills at its own published rate; the completion splits the same way via
`completion_tokens_details.audio_tokens`. A text-table rate is never applied to
audio tokens. Every bucket needs a rate for the call to price at all, so the
result is `undefined` (never `0`) when: the model carries no audio rate, an
audio-bearing request comes back with no audio count (missing ≠ zero), any
count is malformed, the buckets contradict the totals, an image or unknown
content part is present anywhere in the request, cached or cache-write tokens
are reported alongside audio tokens, or the prompt crosses the model's
long-context threshold while carrying audio.

The last two are deliberate conservatism, not oversights. No long-context audio
rate is published, and neither is a cached-input rate for the audio models — nor
does OpenAI document whether `cached_tokens` can *include* audio tokens, which
is what the four-bucket subtraction assumes. Since prompt caching engages
automatically above a token threshold that seconds of speech cross, expect a
long multi-turn audio session to report `unpriced` rather than a number that
might bill cached audio at the wrong rate.

The same usage-authoritative rule applies to a text-only call: if usage reports
audio tokens on a model with no published audio rate, the call is unpriced
rather than billed at the text rate. Estimates are not retroactive: executions
recorded before this landed stay `unpriced`. `openai-responses:` normalizes the
same two usage fields, so the rule holds identically on both OpenAI transports
(that transport still rejects audio input before dispatch).

**Images remain rejected on `openai:`.** Adding audio did not add images: use
`openai-responses:` for vision. Chat Completions image pricing is unmodeled.

OpenAI's o-series uses the `developer` role, strips `temperature`, and supports `effort`.
GPT-5.x uses `system` and supports the same portable option.

**Sampling under reasoning (all OpenAI reasoning models).** While reasoning is
active, the portable `temperature` option is dropped from the request, not
rejected. That means always on o-series and exact GPT-5.6 Responses; on other
GPT-5.x when Axl sends an effort; and on exact GPT-6 IDs unless the effective
effort is `none` (GPT-6 reasons by default, so omitting `effort` drops it). Raw
`providerOptions` merge last and are never stripped: on exact GPT-6 IDs a raw
field that re-adds a forbidden sampling parameter under active reasoning fails
before dispatch with `UnsupportedModelOptionError`; on other models it is sent
as written.

Exact GPT-5.6 Chat requests with
`effort: 'max'` use `xhigh` and report the clamp through a `provider_diagnostic`
event; choose `openai-responses:` for native `max`. For compatibility, unknown GPT-5-shaped IDs retain the older baseline request mapping,
but never inherit exact pricing or GPT-5.6-specific capabilities.

### GPT-6 endpoint and pricing rules

Use `openai-responses:` for GPT-6 agents with tools, and `openai:` for Chat
Completions without tools. Both endpoints support text, structured output, and
streaming.

| Exact model ID | Chat tool calling | `effort: 'none'` | `effort: 'max'` |
| --- | --- | --- | --- |
| `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol` | Use Responses | Clamped to `low` | Native on Responses; clamped to `xhigh` on Chat |
| `gpt-6.1-terra` | Requires `effort: 'none'` | Supported | Native on Responses; clamped to `xhigh` on Chat |
| `gpt-6-astra` | Use Responses | Clamped to `low` | Native on both endpoints |
| `gpt-6.1-sol` | Use Responses | Clamped to `low` | Native on Responses; clamped to `xhigh` on Chat |
| `gpt-6-sol`, `gpt-6-luna` | Requires `effort: 'none'` | Supported | Native on both endpoints |

Axl reports effort clamps through `provider_diagnostic` events. Raw effort
values in `providerOptions` must already be supported: for example, Chat
`reasoning_effort: 'max'` is rejected for GPT-6.1 and later. Invalid options and Chat
tool combinations throw `UnsupportedModelOptionError` before a request is sent.
Unknown model IDs do not inherit these exact-model rules or pricing.

Reasoning is active by default. While active, Axl omits portable `temperature`
and rejects raw `temperature`, `top_p`, and `top_logprobs` overrides. Chat also
rejects `logprobs`; Responses rejects `message.output_text.logprobs` in
`include`. With GPT-6 Sol, GPT-6 Luna or GPT-6.1 Terra at effective `none`,
sampling options are forwarded where the endpoint accepts them.

#### System prompts on GPT-6.2 and later

On `openai-responses:`, Axl sends the system prompt as the first `developer`
message in `input`, where OpenAI can cache it. A session summary follows as the
second. Earlier models still receive both in `instructions`.

| You set in `providerOptions` | GPT-6.2 and later | Earlier models |
|---|---|---|
| `instructions` | Sent alongside the system prompt | Replaces the system prompt |
| `input` | Replaces the conversation; the system prompt and summary move to `instructions` | Same |
| both | You own the whole prompt | Same |

Keep the system prompt the same from turn to turn, and put changing text in the
user message. Each change makes OpenAI drop earlier reasoning, which Axl
[reports](observability.md#provider-diagnostics), and write the cache again at
1.25x the input rate.

Direct Standard text cost estimates include input, cached input, cache writes,
and output. Above 272,000 total input tokens, long-context rates apply to the
whole request. Non-Standard processing, regional billing, hosted tools,
unverified media, missing usage, and unknown model IDs remain unpriced.
The exported `OPENAI_PRICING` compatibility table omits GPT-6 because its flat
format cannot represent these rates; native OpenAI adapters use the detailed
catalog in [`openai.ts`](../packages/axl/src/providers/openai.ts).

See OpenAI's [model guide](https://developers.openai.com/api/docs/guides/latest-model)
and [pricing](https://developers.openai.com/api/docs/pricing). Axl's
[GPT-6.1 Sol live verification](./verification/gpt-61-sol-2026-10-15.md)
covers GPT-6.1 Sol, and the
[December 2026 verification](./verification/model-refresh-2026-12.md) covers
GPT-6.1 Terra, 6.2 and 6.3.
Earlier GPT-6 results are in the
[frontier verification record](./verification/frontier-model-refresh-2026-09-25.md)
and [follow-up](./verification/frontier-owner-remediation-2026-09-26.md).
Cost estimates have not been checked against invoices.

## Anthropic

Anthropic accepts image input through native content blocks. It has **no audio
content block** in the current Messages API, so an `InputAudioPart` on
`anthropic:` is a zero-request `UnsupportedModelInputError` with
`modality: 'audio'`. The same holds for `openai-responses:`, where OpenAI
documents text and image inputs only. Neither ever falls back to transcription.

```
anthropic:claude-fable-5-2      # Highest-capability Claude; thinking always on
anthropic:claude-opus-5-6       # Hardest work; thinking always on
anthropic:claude-sonnet-5-6     # General agents; thinking always on
anthropic:claude-haiku-5-5      # Fast and affordable; thinking on by default
anthropic:claude-mythos-5-2     # Verified organizations only; same as Fable 5.2
anthropic:claude-fable-5-1      # Previous Fable
anthropic:claude-opus-5-5       # Previous Opus
anthropic:claude-sonnet-5-5     # Previous Sonnet; thinking can be turned off
anthropic:claude-fable-5
anthropic:claude-opus-5
anthropic:claude-sonnet-5
anthropic:claude-opus-4-8
anthropic:claude-opus-4-7
anthropic:claude-opus-4-6
anthropic:claude-sonnet-4-6
anthropic:claude-haiku-4-5
```

### Comparing the current Claude models

Every model here accepts `effort` levels `low` through `max` (adaptive thinking). Use this
table to choose, then read the notes below it.

| | Fable 5.2 | Opus 5.6 | Sonnet 5.6 | Haiku 5.5 |
|---|---|---|---|---|
| Use it for | Maximum capability | Hardest work | General agents | Judges, routers, sub-agents |
| Thinking | Always on | Always on | Always on | On by default |
| Default effort (none sent) | `high` | `medium` | `medium` | `medium` |
| Default `maxTokens` | 16,384 | 16,384 | 16,384 | 4,096 |
| `effort: 'none'` | Becomes `low`, with an `effort_clamped` diagnostic | Same as Fable 5.2 | Same as Fable 5.2 | Thinking off as `disabled`, at effort `high` or below |
| `toolChoice: 'required'` or a named tool | Rejected before dispatch | Rejected before dispatch | Rejected before dispatch | Accepted; thinking is skipped on that turn |

Mythos 5.2 follows Fable 5.2. Fable 5.1 and Opus 5.5 also follow Fable 5.2, except that
their default `maxTokens` is 4,096. **Sonnet 5.5** is the one that differs: its thinking is on
by default at effort `high`, and `effort: 'none'` turns it off as `between_tools`.

Notes that apply to the table:

- On the always-on models, use `toolChoice: 'auto'` or `'none'`. Raw overrides
  that disable thinking or set an invalid effort are rejected before dispatch.
- Thinking counts toward `maxTokens`. A small cap can be used up before the answer starts,
  which Axl [reports](observability.md#provider-diagnostics). Raise the cap or lower the
  effort. Axl never raises a cap you set.
- Sonnet 5.5 under `effort: 'none'` sends `thinking: { type: 'between_tools' }`,
  which keeps short progress-update thinking between tool calls. So
  `thinking_content` can still appear. Neither off shape is reported as a clamp.
- `thinkingBudget: 0` with `xhigh` or `max` keeps adaptive thinking at the
  requested level on Sonnet 5.5 and Haiku 5.5.
- On Opus 5.6 and Sonnet 5.6, streamed thinking arrives only when each thinking block
  ends, so expect a pause before the first text.
- Under thinking off, raw `providerOptions` are rejected before dispatch when they:
  - use a thinking shape other than the model's own,
  - add any field besides `type` to that shape, including `block_binding`, or
  - set an effort above `high`.
- All of these accept only default sampling. A portable `temperature` is dropped. Raw
  `providerOptions` sampling fails before dispatch unless `temperature` is `1` or
  `top_p` is `0.99`. The two cannot be sent together, and `top_k` is not accepted.

The probes and live rows behind these rules, and what remains unverified, are
recorded in the
[Claude 5.5 family verification](./verification/claude-5-5-family-2026-10.md) and the
[December 2026 verification](./verification/model-refresh-2026-12.md).

### When a response doesn't match an enforced schema

Axl validates `schema` itself and doesn't ask Anthropic to enforce it. If you turn on
Anthropic's own enforcement through `providerOptions` (`output_config.format`), models after
5.5 can answer that they couldn't match it. The ask then fails with a
`ProviderError` that names `schema_enforcement_failed` and is marked `retryable`. No tool runs and nothing is
saved to the session. Anthropic bills the call, so the budget is marked `unpriced`.

### Thinking continuity

On Claude 5.5 and later, and Fable 5.1, a thinking block is valid only while everything
before it is unchanged. Axl handles this for you in most cases.

**Under adaptive thinking:**
- When a request replays thinking, Axl sends Anthropic's binding beta with the
  `drop_block` policy. The provider drops an invalidated block while its text and
  tool calls survive.
- The call reports safe per-reason counts in `diagnostics` and a
  `provider_diagnostic { kind: 'reasoning_context_reset' }`. Signed content never
  appears in diagnostics.
- When Axl itself rewrites the prefix (a summary or trim), it removes the stale
  blocks first and reports the ask-level case with reason `client_prefix_rewrite`.
- To fail instead of recovering, set
  `providerOptions.thinking.block_binding.prefix_mismatch_behavior: 'error'`.
  Only `'error'` and `'drop_block'` are accepted; any other value is rejected
  before dispatch.

**What is verified.** Live-verified: same-prefix replay, both Opus/Fable switch
directions, edited system, tool, and message prefixes, the native `error` opt-out,
streamed reset, a compacted tool exchange, and reuse of a remembered summary across
two executions with reasoning kept (see the
[frontier](./verification/frontier-model-refresh-2026-09-25.md),
[session summary](./verification/session-summary-coverage-2026-09-25.md), and
[remediation](./verification/frontier-owner-remediation-2026-09-26.md) records).
This does not promise reasoning continuity across restarts or prompt and tool
changes. Live calls used `low` and `max`; other levels have adapter coverage.

**With thinking off (Sonnet 5.5 and Haiku 5.5).** Anthropic accepts `block_binding`
only with adaptive thinking, so Axl replays signed blocks unchanged and sends
neither the beta nor `block_binding`. Two consequences follow:
- An append-only tool loop continues normally.
- A prefix change Axl did not make itself fails as a provider `400`
  (`ProviderError`) on accounts created on or after 2026-08-31, because
  `drop_block` cannot be requested. Examples are an edited system prompt, a
  changed tool set, or a different effort per ask in one `between_tools`
  session. Axl surfaces that error and does not strip or retry. Keep the prefix
  stable under thinking off, or use adaptive thinking when the prefix changes.

Axl's own summaries and trims still remove stale blocks first. Thinking blocks
are also bound to the API account. Replaying them through a different account
drops them silently.

### Anthropic pricing notes

Dollars per million tokens, from
[Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing):

| Models | Input | Output | Cache read | Cache write (5 min / 1 hour) |
|---|---|---|---|---|
| Fable 5.2, Mythos 5.2 | $8 | $40 | $0.20 | $10 / $16 |
| Opus 5.6, Opus 5.5 | $4 | $20 | $0.20 | $5 / $8 |
| Sonnet 5.6, Sonnet 5.5 | $2 | $10 | $0.10 | $2.50 / $4 |

Unmodeled billing modes remain unpriced. Haiku 5.5 has two rate cards: $0.10 input / $0.50 output when the
prompt is at most 100,000 tokens, and $0.50 / $2.50 above that. On the higher
card every component of the call is billed at the higher rate, output included.
Both cards use a 10% cache read and the standard 1.25x / 2x cache writes.

One rule is an estimate, chosen so Axl never understates cost: Anthropic does
not say which tokens count toward Haiku 5.5's 100,000-token split. Axl counts
uncached input, cache reads, and both cache-write TTLs, but not output. If
invoices show that cache reads or writes do not count, cache-heavy prompts near
the split are over-estimated, and the rule should be narrowed.

`claude-mythos-5-1` and `claude-mythos-5` are priced but have no capability entry:
they are limited-availability models whose per-model thinking semantics are not
published, so Axl passes their requests through unmodified rather than inferring a
request shape it cannot verify. Their cost is still reported. Because Axl prices
them, requesting an `effort` on them emits a `provider_diagnostic` with
`effective: 'unset'`: the setting had no effect. The same goes for any Claude or
OpenAI model this version of Axl doesn't recognize.

### Migrating from older Claude models

- `claude-sonnet-4-5` retired November 30, 2026, and `claude-opus-4-5` retires
  January 22, 2027. Migrate to `claude-sonnet-5-6` and `claude-opus-5-6`.
- `claude-haiku-4-5` is still active; `claude-haiku-5-5` is its newer replacement.
  Haiku 5.5 thinks by default, so set `effort: 'none'` or `'low'` when migrating
  latency-sensitive Haiku 4.5 workloads.
- `claude-opus-4-1` retired August 5, 2026. Claude Opus 4, Sonnet 4, Sonnet 3.7,
  Sonnet/Haiku 3.5, and all Claude 3 models previously shown here are retired on
  the first-party API. Migrate Opus workloads to `claude-opus-5-6`,
  Sonnet workloads to `claude-sonnet-5-6`, and Haiku workloads to
  `claude-haiku-5-5`.

Axl does not enforce these lifecycle dates with a runtime allowlist: arbitrary IDs
remain pass-through.
[Anthropic-operated and partner-cloud schedules can differ](https://platform.claude.com/docs/en/about-claude/model-deprecations).

## Google Gemini

```
google:gemini-4-carbon               # Most capable
google:gemini-4-neon                 # Capable, with xhigh effort
google:gemini-4-hydrogen             # Fast, with xhigh effort
google:gemini-helium                 # Fast, widest effort range
google:gemini-3.8-flash              # Previous fast model
google:gemini-3.6-flash              # Earlier fast model
google:gemini-3.5-flash-lite         # Low-cost model
google:gemini-3.1-pro-preview        # Pro preview
google:gemini-3.1-flash-lite         # Previous low-cost model
google:gemini-3-flash-preview        # Flash preview; Google recommends a newer model
google:gemini-2.5-flash-lite         # Previous gen (cheapest)
```

Google answers some older IDs with a newer model. Axl prices the call by the model that
answered, which is also in `responseModel`.

| You request | Google answers with |
|---|---|
| `gemini-2.5-flash` | `gemini-3.5-flash-lite` |
| `gemini-2.5-pro` | `gemini-3.8-flash`; new projects get a 404 |
| `gemini-3.5-flash` | `gemini-3.6-flash` |
| `gemini-3.7-flash` | `gemini-3.8-flash` |
| `gemini-4-argon` | `gemini-4-carbon`; closed to new projects. Axl doesn't know Argon's effort levels, so request Carbon |

`gemini-3-pro-preview`, `gemini-3.1-flash-lite-preview` and Gemini 2.0 have shut down. See
[Gemini deprecations](https://ai.google.dev/gemini-api/docs/deprecations).

For exact `gemini-3.6-flash`, `gemini-3.7-flash`, and `gemini-3.8-flash`, direct
Standard token estimates use Google's published promotional input/cache-read/output
rates of $0.75/$0.075/$3.75 per million tokens through 2026-12-31 UTC, then
$1.50/$0.15/$7.50 beginning 2027-01-01 UTC. Axl selects the rate at dispatch
of the returned transport attempt, after any rate-governor or retry wait, and
keeps it for that attempt's result or stream. Non-Standard tiers and unmodeled
charges remain unpriced. The published 2027-01-01 successor rate is encoded
ahead of its effective date and is re-verified against Google's pricing page
before any release cut on or after 2026-12-01 (see `.claude/rules/releasing.md`).
The [Google price page](https://ai.google.dev/gemini-api/docs/pricing) does not
establish a distinct recorded-audio input rate for 3.8 Flash, so calls with
positive audio tokens remain unpriced. The
[3.8 model card](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash)
lists video and PDF input upstream; Axl's public `ModelInput` currently covers
text, image, and recorded audio only. Selected exact 3.8 live calls accepted
GenerateContent text, schema, tools, and streaming plus Interactions image
and recorded audio. The audio response reported positive input tokens and
remains unpriced. See the [dated verification record](./verification/frontier-model-refresh-2026-09-25.md)
for the tested combinations and remaining limits.

Gemini [requires every `functionResponse.response` to be a JSON
object](https://ai.google.dev/api/generate-content#FunctionResponse). Axl parses canonical
tool-message content as JSON when possible: objects remain the response, while parsed
primitives, `null`, and arrays are wrapped as `{ result: value }`; non-JSON text is wrapped
as `{ result: text }`. Because Axl's canonical tool-message content is string-only,
JSON-looking verbatim text is indistinguishable from serialized structured data at this
adapter boundary. Use a record projection such as `{ result: text }` when that semantic
distinction matters. This provider-envelope normalization does not change the canonical
`ChatMessage.content` seen by Axl or other providers.

### Gemini 4 cache writes

Gemini 4 and Helium cache prompts of 4,096 tokens or more automatically. From January 12,
2027 (Axl uses 00:00 UTC), Google charges 1.25x the input price for tokens written to the
cache. Google doesn't report how many were written, so Axl prices all uncached input in those
prompts at 1.25x. The reported cost can be up to 25% high on that input. Shorter prompts and
Gemini 3 are not affected.

To turn cache writes off, pass the setting for the API your call uses. Axl then prices input
at the normal rate.

```typescript
// Text-only calls (generateContent)
providerOptions: { cacheControl: { mode: 'OFF' } }

// Calls with images or audio (Interactions)
providerOptions: { cache_control: { mode: 'off' } }
```

Google documents this setting for Interactions only. `generateContent` accepts it, but its
effect on your bill hasn't been checked.

### Rich image transport

String-only `google:` calls continue to use `generateContent` unchanged. Rich
image input accepts any nonblank `google:` model ID and currently uses the
`/v1beta`
[Interactions API](https://ai.google.dev/gemini-api/docs/interactions-overview)
with `store: false`. It is stateless: Axl sends application-owned history and
does not use `previous_interaction_id`, background execution, or raw transport
overrides. A tool continuation therefore re-sends the model's own prior steps
(thoughts, `function_call`s) from `providerMetadata` and pairs every tool
result to its call **by `call_id`**, never by name, so two calls that share a
function name and results that arrive out of order both resolve correctly.
Each `function_result` carries the function's `name` (Interactions rejects a
result without one with a bare `400`); a tool message whose id matches no
prior call and that carries no `name` of its own throws `InvalidModelInputError`
naming the call id before any request. Google remains authoritative for whether the selected model supports
Interactions and image input. Direct HTTP image URLs are not sent as Gemini
file URIs: applications must pass bytes/base64 or explicitly upload through
Gemini Files and supply the returned URI as a `google` provider-file. Axl does
not host-fetch or silently upload chat images. See
[Multimodal model input](./multimodal-input.md) for source rules and the
cross-provider table.

### Recorded-audio input on Interactions

The same Interactions transport carries an ordered `InputAudioPart` as
`{ type: 'audio', data, mime_type }` for inline bytes/base64 or
`{ type: 'audio', uri, mime_type }` for a caller-owned Gemini Files reference
(`provider: 'google'`, and an explicit `mediaType` is required for the URI form).
There is no wire `format` token and therefore no closed table: Gemini takes a
`mime_type`, which Axl passes through unchanged. Google's total inline request
cap (20 MB at time of writing) is the provider's, and exceeding it surfaces as a
typed `ProviderError` rather than a local guess.

Live-certified on `gemini-3.7-flash` for a text answer from speech and
non-speech audio, a stateless tool continuation, structured output, streaming,
and an audio turn re-sent from application history; see the dated general-audio
record under `docs/verification/`.

Interactions responses carry no authoritative cost, but they DO report
`input_tokens_by_modality`, so Axl estimates from it: audio tokens bill at the
model's audio rate, text and image tokens at its input rate, cached tokens at
its cached rate (deducted from the non-audio modalities only), and output plus
thought tokens at its output rate. `normalizeInteractionUsage` still folds the
split into `prompt_tokens` for existing consumers and additionally exposes
`usage.audio_input_tokens`.

Positive audio pricing engages only on a model row that carries a verified
audio rate: Gemini 4 and Helium, the Flash-Lite models, `gemini-3-flash-preview`,
`gemini-2.5-flash` and `gemini-3.7-flash`. A reconciled
text- or image-only Interactions call does not require an audio rate: it uses
the model row's ordinary input, cached-input, and output rates. This includes
catalog rows such as `gemini-2.5-pro` and `gemini-3.8-flash`; image tokens bill
at the input rate, never at an audio rate. Everything else stays `undefined`
(never `0`): positive audio on a model with no audio rate, a missing breakdown,
a breakdown that does not sum to the reported input total, a `total_tokens` that does not equal
`input + output + thoughts + tool-use` (that identity is what proves the output
count excludes thoughts, so without it thoughts could be billed twice), an
unknown modality (`video`, documents, anything new), non-zero server-side tool
tokens, cached tokens reported alongside audio tokens, a non-text reply part, a
non-Standard tier, a non-canonical base URL, or a server-side cache reference.

Gemini Interactions accepts Google's documented top-level `service_tier`
through `providerOptions`. Omission and `null` retain Standard pricing;
`standard` and Google's Standard enum spellings are also recognized. Any
explicit non-Standard or unknown request value leaves cost `undefined`, even if
Google downgrades the request. On responses, Axl checks the documented
top-level `service_tier`, the `x-gemini-service-tier` response header, and the
legacy defensive `usage.service_tier` location. A non-Standard, unknown, or
conflicting value in any location leaves the call unpriced. Streaming latches
that evidence across every interaction lifecycle event, so a later Standard or
missing value cannot erase an earlier non-Standard tier.

Cached-plus-audio is unpriced for the same reason as on OpenAI: Google does not
document whether `total_cached_tokens` can include audio tokens, and an
implicit cache hit needs nothing in the request, so the estimator cannot detect
the overlap. Streaming and non-streaming agree exactly, including on a reply
part the stream could not reconstruct. Estimates are not retroactive.

### Completed-file transcription

Transcription has its own registry and URI family; it is never routed through
chat adapters. The built-in mappings are `openai-transcription:gpt-transcribe`
to OpenAI multipart `/audio/transcriptions`,
`gemini-transcription:gemini-transcribe-1` (or the older `gemini-3.5-transcribe`) to Gemini Files plus stateless
Interactions, and `openrouter-transcription:<vendor/model>` to OpenRouter's
JSON `/audio/transcriptions`. Gemini byte/base64 sources create a temporary
provider file, wait for readiness when necessary, transcribe with `store:
false`, and attempt deletion in `finally`; callers own any reusable
provider-file URI. OpenAI and OpenRouter accept inline sources only. OpenRouter
does not receive a runtime catalog lookup: its endpoint/model compatibility is
authoritative. `ctx.transcribe()` wraps an OpenRouter provider failure as safe
`TranscriptionOperationError`, retaining only bounded provider diagnostics and
the original `ProviderError` as a non-enumerable cause. See
[Multimodal model input](./multimodal-input.md#completed-file-transcription)
for exact source/options/cost semantics and the temporary-file retention risk.
**Budgets cannot cap built-in transcription spend today:** `gpt-transcribe` and
both Gemini transcription models report usage without a price, so each call is unpriced — see
[transcription cost](./multimodal-input.md#completed-file-transcription).
All built-in inline transcription sources are capped at 25 MiB decoded before
copying or base64 decoding. `ctx.transcribe()` converts adapter failures into a
safe `TranscriptionOperationError` while preserving status, retryability,
optional retry delay, and optional request ID from `ProviderError`; the raw
provider body remains confined to the non-enumerable cause.

### Structured output & schema handling on Gemini

Gemini's schema sanitizer (`sanitizeSchemaForGemini`) strips a set of JSON-Schema
keywords it doesn't support — including `$ref` and `$defs`. This has two
consequences worth knowing:

- **Tool-definition schemas must stay inline.** Axl renders provider tool
  definitions with the inline (`$ref`-free) converter for exactly this reason. A
  `$ref`-hoisted tool schema would be sanitized down to a typeless `{}` on Gemini
  (with no 400 error — a silent type loss). This is why the appended-prompt schema
  compaction (which *does* use `$ref`) is scoped to prompt text only, where `$ref`
  is opaque bytes the model reads rather than a structural schema on the wire.
- **On the default JSON mode, the prompt text is the schema contract.** When a
  schema is requested without native structured output, Axl sends
  `responseMimeType: 'application/json'` with **no** `responseSchema` on Gemini
  (and a generic "respond with JSON" system line on Anthropic — schema never
  transmitted structurally). On those providers the appended prompt schema is the
  *entire* schema signal, so its content matters more than on OpenAI.

## xAI Grok (Chat preset)

The `xai:` preset is intentionally the existing OpenAI-compatible Chat Completions
surface. Current self-serve text IDs and aliases recognized by its exact capability
descriptors are:

```
xai:grok-4.5                         # Agentic coding; aliases: grok-4.5-latest, grok-build-latest
xai:grok-4.3                         # Fast general model; aliases: grok-4.3-latest, grok-latest
xai:grok-4.20                        # Alias of grok-4.20-0309-reasoning
xai:grok-4.20-non-reasoning          # Alias of grok-4.20-0309-non-reasoning
```

The exact Grok 4.20 beta/experimental aliases published on the corresponding xAI
model pages receive the same reasoning or non-reasoning descriptor. Grok 4.5 accepts
`low`/`medium`/`high` and maps portable `none` to `low`; Grok 4.3 additionally accepts
`none`. The current Chat contract does not establish a portable `reasoning_effort`
field for Grok 4.20, so Axl omits it for both 4.20 variants. Multi-agent, returned
reasoning state, and encrypted reasoning replay belong to xAI's Responses API and are
not claimed by this Chat preset. Unknown Grok siblings pass through without inferred
capabilities. Cost uses xAI's returned USD tick total rather than a static rate table.

## OpenAI-compatible providers & presets

The OpenAI `/v1/chat/completions` wire format is the de-facto standard, so one generic
engine — `OpenAICompatibleProvider`, parameterized by a `ProviderProfile` — serves every
endpoint that speaks it. Axl ships built-in **presets** registered under their own
`provider:` name; pick a model with `preset:model`:

```
openrouter:anthropic/claude-opus-4.7   # 300+ models behind one key (vendor/model slug)
openrouter:openai/gpt-5.6
azure:my-deployment                    # deployment name is the "model"
xai:grok-4.20
deepseek:deepseek-v4-pro
mistral:mistral-large-latest
groq:openai/gpt-oss-120b               # fastest inference; open-weight only
bedrock:openai.gpt-oss-120b            # AWS Bedrock (gpt-oss); region base URL + bearer token
ollama:llama3                          # local — no key, $0
vllm:meta-llama/Llama-3.3-70B-Instruct
lmstudio:<model>  ·  llamacpp:<model>  ·  sglang:<model>
```

Rich input on this engine is **profile-driven**, never name-driven: a preset
declares `capabilities.inputModalities` (see
[`ProfileInputModalities`](./api-reference.md#provider-profiles)) or it rejects
rich parts locally before dispatch. Today `openrouter:` declares image (URL,
bytes, base64) plus audio (bytes, base64) and the native OpenAI profile declares
audio only. Every other built-in preset — `azure:`, `xai:`, `deepseek:`,
`mistral:`, `groq:`, `bedrock:`, and the self-hosted profiles — declares none,
so an image or audio part there is a zero-request
`UnsupportedModelInputError`. A blank effective model declares nothing.

`openrouter:` maps audio to the same `input_audio` wire shape as `openai:` with
a wider closed format table (`wav`, `mp3`, `aiff`, `aac`, `ogg`, `flac`, `m4a`,
`pcm16`; OpenRouter's documented `pcm24` is deliberately unmapped because no
IANA media type distinguishes it from `pcm16`). OpenRouter documents base64-only
audio; pass bytes and the engine encodes them for you. Its response `usage.cost`
stays authoritative, so OpenRouter audio calls are priced from the response
rather than unpriced. Certified for a text answer, a tool continuation, and
streaming — see the
[general-audio evidence](./verification/general-audio-lighthouse-2026-09-08.md).

Configure each like any provider (`apiKey` / `baseUrl` / `authHeader` / `rateLimit` under its
name), or rely on its env vars. Most presets read `<PRESET>_API_KEY` and
`<PRESET>_BASE_URL` (for example `OPENROUTER_API_KEY`, `XAI_API_KEY`); Azure uses
`AZURE_OPENAI_API_KEY` + `AZURE_OPENAI_BASE_URL`, and Bedrock uses
`AWS_BEARER_TOKEN_BEDROCK` + `BEDROCK_BASE_URL`.

| Preset | Default base URL | Auth | Reasoning | Pricing |
|---|---|---|---|---|
| `openrouter` | `https://openrouter.ai/api/v1` | Bearer | `reasoning` object (effort/budget); captures `reasoning_details` | **provider-reported** (`usage.cost`, USD) |
| `azure` | *your resource* (`AZURE_OPENAI_BASE_URL`) | `api-key` header | reuses OpenAI (o-series/GPT-5) | unknown (deployment billing is not inferred) |
| `xai` | `https://api.x.ai/v1` | Bearer | exact Grok 4.3/4.5/4.20 Chat capabilities | **provider-reported** usage ticks |
| `deepseek` | `https://api.deepseek.com/v1` | Bearer | captures `reasoning_content`, round-trips on tool turns; no `json_schema` | exact V4 table; cache-hit/miss split — **currently unpriced in practice**, see below |
| `mistral` | `https://api.mistral.ai/v1` | Bearer | `reasoning_effort` on supported families only | exact current-model table |
| `groq` | `https://api.groq.com/openai/v1` | Bearer | `reasoning_effort` on reasoning families only | exact current-model table |
| `bedrock` | *your region* (`BEDROCK_BASE_URL`) | Bearer (`AWS_BEARER_TOKEN_BEDROCK`) | `reasoning_effort` for gpt-oss | unknown |
| `ollama` | `http://localhost:11434/v1` | none | inline `<think>` | **$0** |
| `vllm` | `http://localhost:8000/v1` | optional | inline `<think>` | **$0** |
| `lmstudio` | `http://localhost:1234/v1` | none | inline `<think>` | **$0** |
| `llamacpp` | `http://localhost:8080/v1` | none | inline `<think>` | **$0** |
| `sglang` | `http://localhost:30000/v1` | none | inline `<think>` | **$0** |

Notes & caveats:
- **`effort` works across reasoning models**, not just OpenAI — each preset maps the unified
  knob to its provider's mechanism (and omits it where the provider/model rejects it, so it's
  never a silent 400).
- **Honest cost.** OpenRouter and xAI return per-call charges, which Axl surfaces directly;
  DeepSeek, Mistral, and Groq use exact built-in current-model tables; local presets are an
  explicit `$0`. Unknown models, Azure deployments, non-representable tiers, and unsupported
  billing modifiers return `undefined` (**unknown**, never a misleading `$0`). Built-in tables
  match exact IDs; custom profile tables retain prefix matching unless `match: 'exact'` is set.
- **Known gap: DeepSeek calls are currently unpriced.** Axl prices a call by the model ID the
  response reports. A request for `deepseek-v4-flash` comes back reporting `deepseek-flash`
  (observed live 2026-09-17), which the exact-match table has no row for, so the call carries
  usage but **no cost**: `unpriced` / `unpriced_model`, with `knownCost` a lower bound. Because
  unpriced spend is reported but not enforceable, a `ctx.budget()` limit or an
  `AdmissionController` **will not stop DeepSeek spend**. `deepseek-v4-pro` has not been
  checked live. Fix tracked in [ROADMAP](../ROADMAP.md#pricing-coverage-gaps).
- **Capability is per-model on marketplaces** (OpenRouter/Groq): one model supports
  strict `json_schema` and the next doesn't. Profile flags are sensible defaults; use
  [`providerOptions`](#provideroptions) for per-call overrides.
- **OpenRouter multimodal transport is catalog-capable, not catalog-aware.** Any
  nonblank `openrouter:<vendor/model>` URI accepts image URL, bytes, and base64
  in the standard `image_url` wire shape. Image requests may also use Axl tools,
  streaming, and structured output; whether the selected model/route supports
  that combination is OpenRouter's decision. Axl performs no catalog lookup and
  surfaces an image capability rejection through `ctx.ask()` as `ProviderError`.
  Provider-file images and raw rich input-container overrides remain local
  rejections. Any nonblank `openrouter-transcription:<vendor/model>` URI
  similarly sends supported completed-file bytes/base64 to the dedicated
  transcription endpoint; its failure reaches callers as the safe
  `TranscriptionOperationError` described above. URL, realtime, and
  general-audio input are not part of that adapter.
- **Self-hosted** is keyless by default; pass a key only if your server enforces one. Server
  caveats (not Axl bugs): Ollama's `/v1` drops streaming `tool_calls` deltas and lacks
  `tool_choice` (use its native `/api/chat` for heavy tool use); vLLM/SGLang/LM Studio
  tool-calling depends on server launch flags + per-model parsers.
- **Azure (v1 API):** set the base URL to `https://{resource}.openai.azure.com/openai/v1`;
  the deployment name goes in the model slot. API-key auth uses the `api-key` header; Entra
  token auth uses the async-key callback plus `authHeader: 'bearer'` (see below).
- **AWS Bedrock:** scoped to **gpt-oss** for now (Claude-on-Bedrock is a later native-adapter
  mode). Set a region base URL and a bearer token (`AWS_BEARER_TOKEN_BEDROCK`). Match the model
  id to the endpoint: the preferred `bedrock-mantle` endpoint uses **unsuffixed** ids
  (`openai.gpt-oss-120b`); the alternative `bedrock-runtime` endpoint uses the version-suffixed
  form (`openai.gpt-oss-120b-1:0`). Cost is unknown (Bedrock returns no per-call cost). No
  SigV4 — short-term tokens can use the async-key callback.
- **Expiring credentials (Azure-Entra, Bedrock short-term, Databricks/IBM OAuth):** set a
  provider's `apiKey` to a function `() => string | Promise<string>` — Axl resolves it per
  request, so your callback owns refresh. Azure Entra also needs `authHeader: 'bearer'` because
  the Azure preset defaults to `api-key` header auth. A plain string is the common case. (The
  callback covers the four chat adapters; the semantic-memory embedder still takes a static key.)

Build your own preset by cloning a `ProviderProfile` (see [Custom Providers](#custom-providers)).

## Configuration

```typescript
import { defineConfig } from '@axlsdk/axl';

export default defineConfig({
  providers: {
    openai: { apiKey: process.env.OPENAI_API_KEY },
    // openai-responses shares the openai config by default
    anthropic: { apiKey: process.env.ANTHROPIC_API_KEY },
    google: { apiKey: process.env.GOOGLE_API_KEY },
  },
});
```

### Transport security

Built-in provider adapters and `OpenAIEmbedder` require an absolute HTTP(S)
endpoint. HTTPS is accepted for any host. Plain HTTP is accepted automatically
only for literal loopback hosts: `localhost` (including a trailing dot), IPv4
`127.0.0.0/8`, and IPv6 `::1`. Classification uses the parsed URL hostname and
does not trust DNS resolution.

Docker service names, private IPs, `host.docker.internal`, and other non-loopback
HTTP endpoints therefore require an explicit, per-endpoint acknowledgement:

> **Migration:** an existing non-loopback `http://` `baseUrl` now fails closed.
> Move the endpoint to HTTPS when possible; otherwise add the explicit override
> to that provider block after confirming the network is intentionally trusted.

```typescript
export default defineConfig({
  providers: {
    ollama: {
      baseUrl: 'http://ollama:11434/v1',
      dangerouslyAllowInsecureHttp: true,
    },
  },
});
```

`dangerouslyAllowInsecureHttp` defaults to `false`. It permits only an otherwise
valid HTTP URL; it does not permit malformed URLs or other schemes. Direct
provider constructors, compatible-provider profiles, environment-provided base
URLs, `OpenAIEmbedder`, and built-in HTTP MCP clients follow the same rule.
`openai-responses` inherits the complete `openai` provider block—including this
option—only when it has no block of its own. HTTP MCP sets the option on its own
server entry.

Validation happens when that provider is first resolved, before an async API-key
callback or network request. An unused provider block remains lazy. A rejected
endpoint throws `AxlError` with `code: 'UNSAFE_TRANSPORT'` and an actionable
message that does not echo URL credentials or query values.

Provider, embedding, and HTTP MCP requests never follow HTTP redirects.
Provider/embedder 3xx responses use the adapter's existing non-success
`ProviderError` path with the original status; HTTP MCP reports an MCP HTTP
error. Configure the final endpoint URL instead. This prevents a POST body or
authorization header from being resent to a redirect target.

HTTP MCP tool calls intentionally do not use provider retry behavior because
they may be non-idempotent; a failed call is returned through the MCP error path.
Custom `Provider` implementations own their transport policy. The guard does not
defeat a trusted TLS-inspection root installed on the backend host; that host is
part of the application's trust boundary. See
[Security > Prompt confidentiality](./security.md#prompt-confidentiality-and-the-trusted-backend).

<a id="rate-limiting-opt-in"></a>

### Rate limiting

#### Rate-limit 429s (on by default)

**In short:** a `429` pauses the scope (one model on one account), retries on its own
budget, then paces the scope until the provider stops pushing back. Nothing changes
before the first `429`. `rateLimit: { adaptive: false }` turns it all off.

This applies to every built-in chat provider (OpenAI, OpenAI Responses, Anthropic,
Gemini, and every OpenAI-compatible preset such as Azure, OpenRouter or Groq, at any
`baseUrl`), with no configuration. Scopes are described in "one governor per scope"
below.

- **A 429 pauses the whole scope** for the backoff: 1 s, then 2 s, doubling for each
  further 429 the same call receives, up to 60 s. A longer `Retry-After` or
  `retry-after-ms` lengthens the pause (still clamped at 60 s). A shorter one never
  shortens it, so a tens-of-milliseconds hint can't burn the retry budget in seconds.
  No Gemini `Retry-After` has been observed yet, so expect Gemini to use the backoff.
  While paused, nothing on the scope is sent. The call that hit the 429 gives its
  permit back while it waits, and retries first when the pause ends.
- **Rate limits have their own retry budget,** `maxRateLimitRetries` (default 8),
  separate from the 2 retries for `503`/`529`/network errors. A call against a
  saturated account can take several minutes, without holding a permit. Use an ask
  `signal: AbortSignal.timeout(...)` to bound that whole wait. The graceful ask
  `timeout` does not count governor wait (see [Ask deadlines](api-reference.md#ask-deadlines-cancellation-and-stalled-requests)); `stallTimeout` starts only after dispatch.
  `RateLimitConfig.acquireTimeoutMs` is a separate cap on initial admission wait.
  `AdmissionController` can stop the next dispatch when spend closes. When the retry budget runs out,
  the last `429` surfaces as a `ProviderError` with its raw body and `retryAfterMs`.
- **Then the scope paces itself** (see "Adaptive pacing" below) and returns to unpaced
  once the provider stops pushing back.
- **Nothing changes before the first 429.** With no `rateLimit` there is no cap, no
  spacing and no warning. Request size is never estimated, and quota headers alone
  never slow a scope. `503`/`529` and network errors keep their usual retries.

**Identifiable terminal quotas and spend caps fail fast at vendor origins.** OpenAI,
Anthropic, and Gemini have a **quota dialect** at their own origins only
(`https://api.openai.com`, `https://api.anthropic.com`,
`https://generativelanguage.googleapis.com`; an explicit `baseUrl` on that origin counts).
There, Axl reads the `429` body. Anthropic's `enforced_spend_limit_reached`, and OpenAI's `insufficient_quota`
and billing codes (`credit_balance_exhausted`, `organization_spend_limit_exceeded`,
`project_spend_limit_exceeded`, `organization_usage_limit_exceeded`), return at once
as a `ProviderError` with `status: 429`, with no retry and no pause. Gemini also
fails fast for explicit `quota_exceeded`, a daily `quotaId`, or a message naming a
spending cap or depleted prepay credits. A generic `RESOURCE_EXHAUSTED` or
"current quota" message is ambiguous and still retries; Google also uses it for
short rate limits (see Google's [rate-limit guide](https://ai.google.dev/gemini-api/docs/rate-limits)
and [API errors](https://ai.google.dev/gemini-api/docs/api-errors)). Only OpenAI and Anthropic's quota headers hold recovery (below).
These body shapes have not been checked against a live spend cap. An unrecognized
body is treated as a rate limit.

Everywhere else (the presets, and a vendor behind a proxy,
gateway or self-hosted `baseUrl`), Axl never reads the body, and **every `429` is a
rate limit**. The tradeoff: a `429` that waiting can't fix fails only after the
retry budget is spent, about 3 minutes instead of about 3 s, and holds the other
calls on that model meanwhile. Examples are an unidentified spend cap or daily quota,
or a gateway's per-request policy rejection. It
still fails with the same `ProviderError`. Use `adaptive: false` on that provider
block if this matters more to you than riding out throttling.

With `adaptive: false`, a `429` shares the 3-attempt transient budget and holds up no
other call, exactly as before this feature. Custom adapters that pass their own
`RateLimiter` to `fetchWithRetry` are never adaptive.

#### Adaptive pacing after a rate-limit 429

The pause alone would let every waiting call leave at once when it ends and hit the
same limit again. So the first rate-limit 429 on a scope also switches it from fully
open to **paced**: it grants at most `rate` requests per second, spacing every grant
(including the retries that go first after the pause) by `1000 / rate` ms.

- **The first cut is measured, not guessed.** `rate` starts at half the scope's recent
  demand: the requests granted over the last few seconds, not counting time spent
  paused. A burst of 25 simultaneous calls that all draw 429s is paced at about 12.5/s.
- **One cut per wave.** The 429s from requests that were already in flight when the
  scope cut extend the pause but don't cut again. A 429 on a request sent after the cut
  halves `rate` again. Right after a long pause, too few requests have gone out to
  measure demand, so that cut halves the current `rate` instead.
- **Recovery is linear and needs success.** Successful responses raise `rate` steadily,
  regaining one halving in about 30 s of successful traffic. A scope cut to a very low
  rate (say one stray 429 while traffic was light) still climbs at a minimum pace of a
  few requests per second per 30 s, so a fan-out that starts later isn't stuck crawling
  for minutes. Paused time doesn't count, and neither does idle time beyond the scope's
  own spacing, so a quiet scope can't build up credit and then burst.
  On a first-party OpenAI or Anthropic scope, while the latest successful response's
  quota headers (`x-ratelimit-remaining-*` / `anthropic-ratelimit-*-remaining`) show
  the account nearly exhausted, `rate` holds. Quota headers only ever stop growth;
  they never admit more. Scopes with no dialect recover on success alone.
- **It reopens on its own.** Once `rate` has stayed well above the busiest second of
  recent traffic for a sustained period, with no 429 (and, where they are read, healthy
  quota headers), the
  scope drops pacing and is fully open again. A bursty workload whose bursts still fill
  a second at the current `rate` stays paced, so its next burst doesn't start another
  round of 429s.
- **Your configured limits stay ceilings.** Adaptive spacing never goes below
  `minIntervalMs`, and `maxConcurrent` still caps requests in flight.
- **You'll see it once.** The first time a scope starts pacing, Axl logs one
  `[axl] Rate governor: <family> returned a rate-limit 429; pacing this scope …`
  warning. It names the provider family only, never the key or the endpoint. The
  time a call spends waiting for its grant is in `CallTiming.queuedMs`.

The window length, the halving factor, the recovery horizon, the minimum rate, the
quota-header threshold and the reopen rule are internal and not configurable. They may
be retuned; the only guarantee is that they err on the slow side. `adaptive: false` is
the switch.

#### Proactive pacing (opt-in)

The automatic 429/503/529 handling above is **reactive**: it only kicks in after a
request is rejected. For **proactive** pacing (so you don't storm a provider in the
first place), set `rateLimit` on a provider config. This is most useful when a large
fan-out shares one API key — e.g. an eval running `concurrency × scorerConcurrency`
(up to 25 by default) concurrent judge calls.

```typescript
export default defineConfig({
  providers: {
    openai: {
      apiKey: process.env.OPENAI_API_KEY,
      rateLimit: {
        maxConcurrent: 8,      // ≤ 8 requests in flight at once
        minIntervalMs: 50,     // ≥ 50ms between request starts (optional)
        acquireTimeoutMs: 30000, // fail loud if a call waits > 30s in the queue (optional)
      },
    },
  },
});
```

`RateLimitConfig` fields (all optional):

| Field | Type | Description |
|-------|------|-------------|
| `maxConcurrent` | `number` | Max requests in flight for this provider. Must be a finite integer ≥ 1 (invalid values disable the cap with a warning). `1` serializes all requests (a throughput floor, not a deadlock — see below). |
| `minIntervalMs` | `number` | Minimum ms between successive request *grants* (global spacing, no burst bucket). |
| `acquireTimeoutMs` | `number` | If set, a call that waits longer than this in the queue for its **first** permit rejects (fail loud) instead of hanging on a misconfigured cap. A call that arrives during a rate-limit pause waits the pause out before this clock starts; a call already queued when a pause begins keeps its clock running. Once queued, the clock also runs through adaptive pacing after a rate-limit 429 and behind the retries that go first, each spaced by the adaptive interval, so a tight value can reject calls that pacing is only delaying; size it for that or leave it unset. A retry after a rate-limit 429 is exempt. |
| `adaptive` | `boolean` | Default `true` on every built-in chat provider: a rate-limit 429 pauses the scope, then paces it adaptively until it reopens (above). On first-party OpenAI and Anthropic a spend-cap 429 fails fast; elsewhere every 429 is a rate limit. `false` restores the plain retry with no pause and no pacing. |
| `maxRateLimitRetries` | `number` | Retries after a rate-limit 429 where `adaptive` applies. Default `8`; an integer ≥ 0 (invalid values warn and use the default). Separate from the `503`/`529` budget. |

**Scope & caveats:**

- **Caps request concurrency, not token throughput (TPM).** A permit is released at
  response *headers*, so streaming responses don't hold a permit for their whole
  lifetime. This bounds requests/min pressure, not tokens/min.
- **Chat calls only.** The pooled, adaptive governor wraps provider `chat`/`stream`
  calls. Transcription providers apply the same block's static caps through their own
  per-instance limiter, with no pause, pacing or separate budget. Memory **embedder**
  calls (e.g. `ctx.remember({ embed: true })`) are constructed outside the provider
  registry and are **not** governed in this version — they can still count against a
  shared key's limit.
- **One governor per scope, per runtime.** A scope is provider family + base-URL
  origin + credential source + model:
  - **Family:** `openai:` and `openai-responses:` are one family, because they
    draw on one account's limits. Every other adapter or preset is its own family.
  - **Origin:** the scheme, host and port of `baseUrl`, so a proxy or a
    self-hosted endpoint is a separate account.
  - **Credential:** a string `apiKey` by value (two tenants' keys never share), a
    callback by identity (a rotating token callback is one scope). The key is
    never logged or shown in a warning.
  - **Model:** each model gets its own governor, so `maxConcurrent: 8` allows 8 in
    flight **per model**. There is no model-family table.

  So with one `providers.openai` block, `openai:gpt-6-luna` and
  `openai-responses:gpt-6-luna` share **one** cap. **This is a behavior change** (see
  the CHANGELOG): before, each adapter had its own governor and using both added
  the caps together. If
  you sized `maxConcurrent` for that sum, halve your expectation or raise it.
- **`openai-responses` inherits `openai`'s `rateLimit`** when it has no block of its
  own (same fallback as `apiKey`/`baseUrl`). If both blocks exist with the same key
  and origin, they are still one scope: each field takes the **strictest** value
  either block sets (smaller `maxConcurrent`, `acquireTimeoutMs` and
  `maxRateLimitRetries`, larger `minIntervalMs`, and `adaptive: true` over `false`,
  since adapting only ever slows a scope down), and Axl warns once. A block without `rateLimit` on that scope
  is governed by the other block's settings.
- **Across runtimes, sharing is explicit.** Two `AxlRuntime`s never share a
  governor by inference, even on the same key (that would merge tenants). To pace
  two runtimes (say, a judge and a drafter) against one budget, construct the
  adapters once and register the **same instances** in both:

  ```typescript
  const openai = new OpenAIProvider({ rateLimit: { maxConcurrent: 8 } });
  const responses = new OpenAIResponsesProvider({ rateLimit: { maxConcurrent: 8 } });
  for (const runtime of [judgeRuntime, drafterRuntime]) {
    runtime.registerProvider('openai', openai);
    runtime.registerProvider('openai-responses', responses);
  }
  ```

  Known limits of this recipe:
  - Register an instance for **every** adapter you share. A registered `openai`
    instance does not pool with a factory-built `openai-responses`, so the two
    would be separate governors again.
  - Two separately constructed instances (like `openai` and `responses` above)
    have separate pools even on one key; only a shared instance shares.
  - The same holds for a factory you register with `registry.register(name,
    factory)`: only the built-in factories join the runtime's pool, so an adapter
    your factory builds keeps a private pool and does not pool with the built-in
    adapters (for example a custom `openai` factory and the built-in
    `openai-responses:`).
  - A standalone `agent.ask()` (no runtime) builds a fresh registry per call, so
    its governors do not persist across asks.
- **The "request queued" warning is per scope.** The one-time
  `[axl] RateLimiter: request queued` warning fires the first time a call waits on
  a given scope's `maxConcurrent` or `minIntervalMs`, so a run that queues on three
  models sees it three times. Waiting out a rate-limit pause or adaptive pacing does
  not trigger it; adaptive pacing has its own one-time message (above).
- **No deadlock on nesting.** A permit is held only across a single HTTP call, never
  across a nested `ctx.ask()` (tool handlers run between provider calls, not during),
  so an agent-as-tool chain on the same provider under `maxConcurrent: 1` still
  completes — permits don't stack.
- **Custom providers** registered via `registerInstance` are not governed unless they
  wrap `fetchWithRetry({ governor })` themselves. A subclass of
  `OpenAICompatibleProvider` that issues its own request passes
  `this.governorFor(model)` as `governor`.

**Using it with `axl-eval`:** the eval CLI builds its runtime from your config
(`--config` or an auto-detected `axl.config.*`), so `providers.<name>.rateLimit` is
honored for judge calls — this is the canonical way to pace eval fan-out on a shared
key. A *bare* `axl-eval` run with no config (providers from env vars only) has no
governor; if you need pacing there, add a minimal `axl.config.ts` exporting an
`AxlRuntime` with the `rateLimit` block. (There is no per-run CLI flag for it today.)

You can also construct a `RateLimiter` directly (exported from `@axlsdk/axl`) if you
build a custom provider adapter.

#### What you can observe

Every call through a built-in chat adapter reports a `CallTiming` block — on
`ProviderResponse.timing`, on the terminal `done` stream chunk, and on
`agent_call_end.timing`. It exists so the three things `duration` conflates can be told
apart: your own pacing, the provider's throttling, and the model's latency. Field-by-field
reference: [api-reference.md → `CallTiming`](api-reference.md#calltiming).

- **`queuedMs`** — every wait Axl imposes on itself: the first permit, `minIntervalMs`
  spacing, adaptive pacing after a rate-limit 429, a rate-limit pause, and the
  re-acquire after a rate-limit 429. `0` when
  nothing waited, which includes every call before a scope's first rate-limit 429 when
  it has no `rateLimit`.
- **`retryMs` and `attempts`** — the retry loop, excluding the waits already in
  `queuedMs`: failed attempts and their `503`/`529`/network backoff sleeps land here,
  not in `wireMs`, so a provider having a bad day does not silently inflate its
  measured latency. The two never overlap: on `429` → 30 s pause → `200`, `queuedMs` is
  about 30 s and `retryMs` is only the first attempt's own time. `attempts` counts
  requests actually sent.
- **`rateLimitRetries`** — how many rate-limit 429s the call received and retried. A
  nonzero count means the provider throttled it; lower fan-out before calls start
  failing. `503`/`529`/network retries and a returned 429 are not counted.
- **`ttfbMs` and `firstTokenMs`** — response headers and, on a stream, the first content
  delta. Consumer suspension after an earlier tool delta is excluded. Headers land at
  roughly one round trip on any model; first token is the figure that actually separates a
  fast model from a slow one.
- **`wireMs`** — provider time. On a stream it counts body-read waits and is floored at
  `firstTokenMs`, so delivering first content is always included. A heavy `ctx.events`
  consumer or busy trace listener still does not get charged for pauses after a yielded
  delta.

**The permit releases at response headers, on both transports**, which shapes what
`queuedMs` can and cannot tell you. `fetchWithRetry` releases in a `finally` as it returns
the `Response`; every adapter reads the body afterwards, so body transfer is never inside a
permit.

What that means differs by transport, because headers mean different things:

- **Non-streaming.** The provider does not send headers until it has generated the whole
  completion, so the permit is *effectively* held across generation. `queuedMs` therefore
  tracks the inflation you feel fairly closely — but the body download that follows is
  outside the permit and outside every `CallTiming` bucket.
- **Streaming.** Headers arrive before the first token, so the permit covers admission
  only, not the stream body. `maxConcurrent` does not bound how many stream bodies are open
  at once, and under a streaming fan-out `queuedMs` will be far smaller than the wall-clock
  inflation you observe. That is the metric being accurate, not broken.

Either way, time spent downloading or draining a body lands in `agent_call_end.duration`
and in the `other` remainder of a `TimeoutError` breakdown, never in `queuedMs`.
`queuedMs` remains a diagnostic. The graceful ask `timeout` excludes governor wait directly
(see [Ask deadlines](api-reference.md#ask-deadlines-cancellation-and-stalled-requests));
`TimeoutError.breakdown.chargedMs` shows what it charged. `EvalItem.duration` and
`agent_call_end.duration` remain wall-clock durations that include queue wait.

#### Stalled requests and cancellation

`ctx.ask(..., { stallTimeout })` is an opt-in request-level anti-hang control, not a
rate-limiter deadline. Built-in adapters start its timer at actual `fetch` dispatch, after a
governor grant, reset it for each streaming chunk, and disarm it during SDK retry backoff.
Thus queue wait and backoff cannot be mislabeled as a provider stall. For a non-streaming
request the same window runs from dispatch through completion. A silent request throws
`StallTimeoutError` (a `TimeoutError` subtype); any partial streamed result is discarded.

Use an ask or context `signal` for a strict total SLA, including the 429 brake,
retry backoff, and limiter queue. The graceful `timeout` is checked between turns and does not count governor or
`awaitHuman` wait ([what it counts](api-reference.md#ask-deadlines-cancellation-and-stalled-requests)).
`RateLimitConfig.acquireTimeoutMs` separately bounds initial queue admission. Provider
transports receive the composed signal; the first context, branch, or ask signal to abort wins
and its exact external reason propagates unchanged. Custom providers should pass `ChatOptions.signal` to their
transport. Axl starts a custom provider's opt-in stall timer conservatively when its method is
entered; precise dispatch/retry lifecycle reporting is an internal built-in-adapter capability,
not part of the custom `Provider` contract. Full public semantics and the
`AbortSignal.timeout()` recipe are in the
[API reference](api-reference.md#ask-deadlines-cancellation-and-stalled-requests).

If custom provider work ignores the supplied signal, Axl still settles a hard caller deadline or
stall promptly and observes a later rejection. The abandoned work may nevertheless finish or be
billed; because the ask has already emitted its terminal events, later usage cannot be
retroactively added to that ask's event or budget totals. A dispatched stalled call marks those
totals `unpriced` (lower bounds). Always forward the signal to the underlying transport.

**Not every millisecond lands in a bucket.** An `apiKey` callback is awaited *before* the
request enters the transport, deliberately, so a slow token refresh does not hold a rate
limiter permit — which also means its time is in no `CallTiming` bucket. It shows up in
`agent_call_end.duration` and in the `other` remainder of a `TimeoutError` breakdown. A hard
ask/context signal still settles the caller promptly if that callback is non-cooperative; Axl
observes the abandoned promise so a later rejection is handled. If you use an async credential
source, cache the token in your callback rather than refreshing per request.

**`chat()` and `stream()` do not measure `wireMs` over quite the same interval.** For
`chat()` the clock stops once the parsed response is in hand, so response parsing and cost
estimation are inside the figure; for `stream()` it is the sum of body-read waits, floored
at first-content delivery when present. Both are honest measures of "time attributable to
the provider" for their own transport, but do not read a few milliseconds of difference
between the two as a provider difference.

Timing is optional end to end. A custom `Provider` that does not report it is valid, and
consumers must treat every field as possibly absent.

**Failed calls are measured too.** The rule is simply *present whenever the provider
returned a response*. Every built-in adapter attaches the block to the `ProviderError` it
throws — at a non-2xx on either transport, and at every mid-stream failure (an SSE `error`
frame, or a stream that ends before its terminal event), where it reports stream semantics
and so can carry a real `firstTokenMs`. The runtime copies it onto the error-path
`agent_call_end` beside `duration`. So a 429 storm shows its `retryMs` and `attempts`, a
slow-then-500 provider shows its `ttfbMs`, and a stream that hung after first token is
distinguishable from one that never produced a token.

Timing is absent — the key itself, not `undefined` — only when there was no response to
measure: a connection-level failure, an abort, or any non-provider throw. **`status: 0` is
not the discriminator.** It means "no HTTP status to map", which covers both a connection
failure (no timing) and a mid-stream error frame whose payload carried no status (timing
present). Branch on the presence of `timing`, never on the status.

### Retry backoff — worst case

The reactive retry does up to **2 retries (3 attempts total)** on `503`/`529` and
network errors, and on `429` wherever `adaptive` does not apply. Delay per attempt is
`1000ms × 2^n` (1s, then 2s), lengthened (never shortened) by a longer `Retry-After`
or `retry-after-ms` and clamped at 60 s, with ±25% jitter; the wait is abort-aware (a
cancelled signal short-circuits the sleep). Worst case for a single call that
exhausts retries with no longer hint: roughly `1s + 2s ≈ 3s` of backoff plus three
request round-trips before the final error surfaces. Under a governor that backoff
runs inside the call's held permit, so it applies backpressure to other queued calls
rather than letting them pile on a struggling provider. The body of each discarded
response is cancelled before the sleep, so its connection is released.

A call that gets no response headers for five minutes is **not** retried. Node's `fetch`
gives up at that point, but the provider received the request and may still be working on it
and bill for it. The ask fails with a `ProviderError` (`status: 0`) and the budget is marked
[`unpriced`](observability.md#budget-honesty). A non-streaming call sends no headers until
the whole answer is ready, so stream long reasoning calls, or lower their `effort`.

Wherever `adaptive` applies (every built-in chat provider by default) a rate-limit
`429` instead retries up to `maxRateLimitRetries`
(default 8) times, each after a scope-wide pause of up to 60 s, **without** holding a
permit during the pause (see [Rate limiting](#rate-limiting)). A `503` sleeper that
wakes during such a pause gives its permit back before waiting. An abort during any
of these waits rejects with the signal's own `reason`.

### Dispatch admission

An [`AdmissionController`](./api-reference.md#admissioncontroller) is checked when an operation
opens, but that alone is not enough: under a rate governor or a transport retry, a request can
sit queued or sleeping in backoff for a long time, and the budget may close while it waits.
Checking only at the start would let a request that was admitted minutes ago still spend.

So built-in adapters carry a second checkpoint. `ChatOptions.dispatchAdmission` (internal, set
by the scoped provider facade) is forwarded into `fetchWithRetry`, which calls it **after**
acquiring the governor permit and immediately **before every** `fetch` attempt — including each
retry, after its backoff sleep.

The call sits **outside** the network-error `try`, which is what makes the refusal behave as a
stop rather than a failure:

- it is never normalized into a `ProviderError`,
- it is never auto-retried,
- it is never mistaken for an abort,
- the governor permit is still released by the existing `finally`, so a sibling request queued
  on the same governor proceeds normally.

It is deliberately separate from the `timing` observer, whose callbacks must not throw. The hook
is internal transport plumbing and is never sent to a vendor.

**Only billable requests are gated.** An adapter's auxiliary traffic — a file upload, a
readiness poll, a cleanup `DELETE` — is not a charge, and refusing it would turn a budget stop
into a resource leak: a denied cleanup leaves the user's uploaded audio sitting on the vendor's
storage for its full retention window. Gemini transcription therefore forwards the hook to its
`interactions` request only, and its Files API upload, poll and delete run ungated. Apply the
same rule in a custom adapter: gate the request that costs money, never the housekeeping around
it.

The embedder and transcription transports read the active operation's hook from the ambient
async context rather than from `ChatOptions`, which they do not carry.

**Extension contract and reduced coverage.** A third-party adapter that ignores
`dispatchAdmission` still gets the operation-open check, so its **next** operation is refused
once the budget closes. What cannot be guaranteed is a request already inside that adapter's own
queue or retry loop: Axl has no way to reach into it. If your adapter has its own governor or
backoff, forward `options.dispatchAdmission` to `fetchWithRetry` (or call
`beforeDispatch(attempt)` yourself immediately before each request) to get the same coverage the
built-ins have. Declaring `reportsRequestLifecycle` and calling
`ChatOptions.requestLifecycle.onDispatch` additionally lets the runtime tell a request that
never left the process (no charge) from one that failed after dispatch (unknown charge).

### Typed provider errors

Every adapter throws a `ProviderError` (extends `AxlError`, `code: 'PROVIDER_ERROR'`)
on a non-2xx HTTP response, and `fetchWithRetry` normalizes a thrown network failure
(DNS, connection reset, TLS, socket hangup) into a `ProviderError` with `status: 0`.
The `.message` is the provider's own error text, **verbatim** (no added prefix), so
existing message assertions keep working — only the thrown *type* changed.

```typescript
import { ProviderError } from '@axlsdk/axl';

try {
  await ctx.ask(agent, 'hi');
} catch (err) {
  if (err instanceof ProviderError) {
    err.provider;     // 'openai' | 'anthropic' | 'google' | 'openai-responses' | preset name
    err.status;       // HTTP status; 0 for network failures
    err.retryable;    // semantic failover hint (see below)
    err.retryAfterMs; // parsed Retry-After, raw/unclamped (when header present)
    err.requestId;    // provider request id (when a standard header is present)
    err.body;         // raw provider error body (NOT placed on the event stream)
  }
}
```

**Two separate retry concepts — do not conflate them:**

- **Transport auto-retry** (`429`/`503`/`529`) is what `fetchWithRetry` retries on the
  *same* provider with backoff. This set is deliberately narrow.
- **`ProviderError.retryable`** is a *broader semantic failover hint* for higher layers
  (e.g. "should I fail over to a different model/provider?"). Exported helper
  `isRetryableStatus(status)` returns the same classification:

  | status | `retryable` |
  |---|---|
  | `408`, `429`, `500`, `502`, `503`, `504`, `529` | `true` |
  | `0` (network) | `true` |
  | `400`, `401`, `403`, `404`, `409`, `413`, `422`, `425`, other 4xx | `false` |

  `404` (model/catalog miss) and `409` (conflict) are intentionally **not** retryable:
  cross-provider catalog-miss failover is a higher-layer *policy* decision, not a
  transport-level hint. Unmapped codes default to `false` (conservative).

**Retry-After** is surfaced on the thrown error (`retryAfterMs`, raw/unclamped) in both
numeric-seconds and HTTP-date forms. A positive `retry-after-ms` (sent by OpenAI and Azure
OpenAI) takes precedence, as in OpenAI's own SDK. The transport uses the hint only to lengthen its
exponential backoff, never to shorten it, and clamps the wait to 60s so a hostile/huge header
can't stall the loop; the raw value still rides on the error.

`ProviderError.body` carries the raw provider response — see `docs/security.md` for why
it stays on the error and is never emitted on the event stream.

## Model Parameters

All model parameters are configurable on `AgentConfig` (agent-level defaults) and overridable per-call via `AskOptions`. Precedence: `AskOptions` > `AgentConfig` > internal defaults.

```typescript
const reasoner = agent({
  model: 'anthropic:claude-opus-5-5',
  system: 'Solve complex problems step by step.',
  effort: 'high',   // works across all providers
});

const extractor = agent({
  model: 'openai-responses:gpt-6-luna',
  system: 'Extract structured data.',
  effort: 'low',
  toolChoice: 'required',
});

// temperature only affects models that accept sampling (for example
// claude-sonnet-4-6 without thinking). Current reasoning models drop it.
const creative = agent({
  model: 'anthropic:claude-sonnet-4-6',
  system: 'Write creative stories.',
  temperature: 0.9,   // higher = more varied (0.0–2.0)
  maxTokens: 8192,
});

// Per-call overrides
const answer = await ctx.ask(creative, prompt, { temperature: 0.2, maxTokens: 2048 });
const solution = await ctx.ask(reasoner, problem, { effort: 'low' });
```

| Parameter | Default | Description |
|-----------|---------|-------------|
| `temperature` | provider default | Controls randomness (0.0–2.0) on models that accept sampling. Dropped automatically where the model rejects it: OpenAI reasoning models while reasoning (GPT-6 unless effort is `none`, GPT-5.6 on Responses always), Claude 5.x and Opus 4.7/4.8, Gemini 4, Helium, 3.5 Flash-Lite and 3.6 Flash, and Claude 4.6 while thinking. See each provider section for details. |
| `maxTokens` | `4096`; `16384` on Claude Opus 5.6, Sonnet 5.6, Fable 5.2 and Mythos 5.2 | Maximum output tokens per call, reasoning included. |
| `effort` | — | Unified effort level controlling reasoning depth across all providers (see below). |
| `thinkingBudget` | — | Explicit thinking token budget (advanced). Overrides effort-based allocation. `0` disables thinking only where the model permits it; always-on Claude models use adaptive thinking at `low`, and Sonnet 5.5 / Haiku 5.5 keep adaptive thinking above effort `high`. |
| `includeThoughts` | — | Return reasoning summaries in responses. Supported on OpenAI Responses API and Gemini. No-op on Anthropic. |
| `toolChoice` | — | Controls whether and how the model uses tools (see below). |
| `stop` | — | Stop sequences — generation stops when any sequence is encountered (see below). |

### `effort`

The `effort` parameter provides a unified way to control reasoning depth across all providers. Values: `'none'` | `'low'` | `'medium'` | `'high'` | `'xhigh'` | `'max'`. Exact model and endpoint capabilities decide whether a tier is sent, clamped, or omitted. GPT-5.6 accepts native `'max'` on Responses; Chat Completions caps it to `'xhigh'`. Every clamp is reported through a `provider_diagnostic` event — see [Seeing a clamp at runtime](#seeing-a-clamp-at-runtime). Claude 5 accepts native `'max'`; older families retain their documented caps.

```typescript
// Most users — just effort:
const reasoner = agent({
  model: 'anthropic:claude-opus-5-6',
  system: 'Solve complex math problems.',
  effort: 'high',
});

// Turn thinking off (on models that allow it, such as Claude Haiku 5.5):
agent({ model: 'anthropic:claude-haiku-5-5', effort: 'none' });

// Per-call override:
const answer = await ctx.ask(reasoner, problem, { effort: 'low' });
```

**`thinkingBudget` — precise control (advanced):**

```typescript
// Explicit token budget:
const answer = await ctx.ask(reasoner, problem, { thinkingBudget: 8000 });

// Turn thinking off but keep an effort level for the answer (Anthropic):
agent({ model: 'anthropic:claude-haiku-5-5', effort: 'low', thinkingBudget: 0 });
```

**`includeThoughts` — reasoning summaries:**

```typescript
// OpenAI Responses API: returns reasoning summaries
agent({ model: 'openai-responses:gpt-6.2-sol', effort: 'high', includeThoughts: true });

// Gemini: returns thought summaries
agent({ model: 'google:gemini-helium', effort: 'high', includeThoughts: true });
```

#### How `effort` maps to each provider

| Provider | `'none'` | `'low'` | `'medium'` | `'high'` | `'xhigh'` | `'max'` | `thinkingBudget: N` |
|----------|----------|---------|-----------|----------|-----------|---------|---------------------|
| **OpenAI** (o-series) | `'minimal'`⁑ | `reasoning_effort: 'low'` | `reasoning_effort: 'medium'` | `reasoning_effort: 'high'` | capped to `'high'`⁂ | capped to `'high'`⁂ | nearest effort level* |
| **OpenAI** (GPT-5.x pre-5.1) | `'minimal'`⁑ | `reasoning_effort: 'low'` | `reasoning_effort: 'medium'` | `reasoning_effort: 'high'` | capped to `'high'`⁂ | capped to `'high'`⁂ | nearest effort level* |
| **OpenAI** (GPT-5.1) | `reasoning_effort: 'none'` | `reasoning_effort: 'low'` | `reasoning_effort: 'medium'` | `reasoning_effort: 'high'` | capped to `'high'`⁂ | capped to `'high'`⁂ | nearest effort level* |
| **OpenAI** (GPT-5.2+ baseline) | `reasoning_effort: 'none'` | `reasoning_effort: 'low'` | `reasoning_effort: 'medium'` | `reasoning_effort: 'high'` | `reasoning_effort: 'xhigh'` | `reasoning_effort: 'xhigh'` | nearest effort level* |
| **OpenAI Chat** (GPT-5.6) | `reasoning_effort: 'none'` | `reasoning_effort: 'low'` | `reasoning_effort: 'medium'` | `reasoning_effort: 'high'` | `reasoning_effort: 'xhigh'` | capped to `'xhigh'` | nearest effort level* |
| **OpenAI Responses** (GPT-5.6) | `reasoning.effort: 'none'` | `reasoning.effort: 'low'` | `reasoning.effort: 'medium'` | `reasoning.effort: 'high'` | `reasoning.effort: 'xhigh'` | `reasoning.effort: 'max'` | nearest effort level* |
| **OpenAI Chat / Responses** (GPT-6 Astra) | `low` (clamped) | `low` | `medium` | `high` | `xhigh` | `max` | nearest effort level* |
| **OpenAI Chat** (GPT-6.1 Terra) | `none` | `low` | `medium` | `high` | `xhigh` | `xhigh` (clamped) | nearest effort level* |
| **OpenAI Responses** (GPT-6.1 Terra) | `none` | `low` | `medium` | `high` | `xhigh` | `max` | nearest effort level* |
| **OpenAI Chat** (GPT-6.1 Sol, 6.2, 6.3) | `low` (clamped) | `low` | `medium` | `high` | `xhigh` | `xhigh` (clamped) | nearest effort level* |
| **OpenAI Responses** (GPT-6.1 Sol, 6.2, 6.3) | `low` (clamped) | `low` | `medium` | `high` | `xhigh` | `max` | nearest effort level* |
| **OpenAI Chat / Responses** (GPT-6 Sol/Luna) | `none` | `low` | `medium` | `high` | `xhigh` | `max` | nearest effort level* |
| **Anthropic** (Claude 5) | model-specific: `disabled`, `between_tools` (Sonnet 5.5), or adaptive `'low'` on always-on models | adaptive + `effort: 'low'` | adaptive + `effort: 'medium'` | adaptive + `effort: 'high'` | adaptive + `effort: 'xhigh'` | adaptive + `effort: 'max'` | unsupported |
| **Anthropic** (Opus 4.8 / 4.7) | disabled | adaptive + `effort: 'low'` | adaptive + `effort: 'medium'` | adaptive + `effort: 'high'` | adaptive + `effort: 'xhigh'` | adaptive + `effort: 'max'` | manual `budget_tokens` |
| **Anthropic** (4.6) | disabled | adaptive + `effort: 'low'` | adaptive + `effort: 'medium'` | adaptive + `effort: 'high'` | capped to `'high'`◊ | adaptive + `effort: 'max'`† | manual `budget_tokens` |
| **Anthropic** (4.5) | disabled | `output_config.effort: 'low'` | `output_config.effort: 'medium'` | `output_config.effort: 'high'` | capped to `'high'`◊ | capped to `'high'` | manual `budget_tokens` |
| **Anthropic** (older) | disabled | `budget_tokens: 1024` | `budget_tokens: 5000` | `budget_tokens: 10000` | `budget_tokens: 10000`◊ | `budget_tokens: 30000` | exact budget |
| **Gemini** (4 Neon, 4 Hydrogen, Helium) | model minimum‡ | `thinkingLevel: 'low'` | `thinkingLevel: 'medium'` | `thinkingLevel: 'high'` | `thinkingLevel: 'xhigh'` | capped to `'xhigh'` | nearest `thinkingLevel`, up to `'high'` |
| **Gemini** (3.x, 4 Carbon) | model minimum‡ | `thinkingLevel: 'low'` | `thinkingLevel: 'medium'` | `thinkingLevel: 'high'` | `thinkingLevel: 'high'`◊ | `thinkingLevel: 'high'` | nearest `thinkingLevel` |
| **Gemini** (2.x) | `thinkingBudget: 0` | `thinkingBudget: 1024` | `thinkingBudget: 5000` | `thinkingBudget: 10000` | `thinkingBudget: 16384` | `thinkingBudget: 24576`§ | exact budget |
| **OpenRouter** | `reasoning: {enabled:false}` | `reasoning: {effort:'low'}` | `'medium'` | `'high'` | clamped to `'high'` | clamped to `'high'` | `reasoning: {max_tokens: N}` ✓ |
| **Azure OpenAI** | same as OpenAI (per deployment's underlying model) | | | | | | nearest effort* |
| **xAI** (Grok 4.5) | `'low'` + warning | `'low'` | `'medium'` | `'high'` | capped to `'high'` | capped to `'high'` | no-op◆ |
| **xAI** (Grok 4.3) | `'none'` | `'low'` | `'medium'` | `'high'` | capped to `'high'` | capped to `'high'` | no-op◆ |
| **xAI** (Grok 4.20 reasoning IDs) | omit | omit | omit | omit | omit | omit | no-op◆ |
| **xAI** (Grok 4.20 non-reasoning IDs) | omit | omit | omit | omit | omit | omit | no-op◆ |
| **DeepSeek** | model-driven⊕ | model-driven⊕ | model-driven⊕ | model-driven⊕ | model-driven⊕ | model-driven⊕ | no-op◆ |
| **Mistral** (small/medium) | omit | `reasoning_effort: 'high'`¶ | `'high'` | `'high'` | `'high'` | `'high'` | no-op◆ |
| **Groq** (gpt-oss) | omit | `reasoning_effort: 'low'` | `'medium'` | `'high'` | `'high'` | `'high'` | no-op◆ |
| **Bedrock** (gpt-oss) | omit | `reasoning_effort: 'low'` | `'medium'` | `'high'` | `'high'` | `'high'` | no-op◆ |
| **Self-hosted** (ollama/vllm/…) | deploy-time⊗ | deploy-time⊗ | deploy-time⊗ | deploy-time⊗ | deploy-time⊗ | deploy-time⊗ | no-op◆ |

¶ Mistral's supported reasoning vocabulary is narrower than Axl's, so multiple levels collapse. Models/families not listed **omit** `reasoning_effort` — `effort` is a documented no-op there, never an error.

◆ These presets don't accept an explicit token budget, and (unlike OpenAI) Axl does **not** translate `thinkingBudget` to a nearest effort for them — it is a no-op. Use `effort`, or `providerOptions` for provider-native budget params.

⊕ DeepSeek reasoning is determined by the exact V4 model choice; `effort` is a no-op. Captured reasoning round-trips on tool-call turns.

⊗ Reasoning on self-hosted runtimes is configured at the server (launch flags / `chat_template_kwargs`), so `effort` is generally a no-op; inline `<think>` output is captured.

† Among Claude 4 models, Anthropic `effort: 'max'` is supported on Opus 4.8, 4.7, and 4.6. On Sonnet 4.6 and Opus 4.5, capped to `'high'`.

◊ Among Claude 4 models, Anthropic `effort: 'xhigh'` is supported on Opus 4.8 and 4.7 (between `'high'` and `'max'`). Claude 5 supports it; other Anthropic models, Gemini 3.x and Gemini 4 Carbon clamp to `'high'`.

⁑ OpenAI pre-gpt-5.1 models (o-series, gpt-5, gpt-5-mini, gpt-5-nano) do not support `reasoning_effort: 'none'`. Axl clamps to `'minimal'` — the lowest supported value.

⁂ `reasoning_effort: 'xhigh'` is only supported on models after gpt-5.1-codex-max (gpt-5.2+). On earlier models, `effort: 'xhigh'` and `effort: 'max'` both clamp to `'high'`. Additionally, `gpt-5-pro` only supports `'high'` — all effort values are clamped to `'high'`.

‡ Gemini 3.x and later cannot fully disable thinking. `effort: 'none'` maps to the
model's minimum: `'low'` for Gemini 4 Carbon, Neon and Hydrogen, 3.1 Pro and 3.7/3.8 Flash,
and `'minimal'` for Helium and the other 3.x models.

§ Gemini 2.5 Pro supports up to 32768; other 2.5 models cap at 24576.

\* OpenAI doesn't support explicit token budgets. `thinkingBudget` is mapped to nearest effort: ≤1024 → `low`, ≤8192 → `medium`, >8192 → `high`.

#### Seeing a clamp at runtime

Every clamp in the table above is reported: the runtime emits one
`provider_diagnostic { kind: 'effort_clamped' }` event per ask with the requested and
effective levels and a cause, plus a deduped `console.warn`. See
[observability.md#provider-diagnostics](observability.md#provider-diagnostics).

| Provider | Requested | Sent as |
|---|---|---|
| Gemini 3.x, Gemini 4, Helium | `'none'` | model minimum thinking level |
| Gemini 3.x, Gemini 4 Carbon | `'xhigh'`, `'max'` | `'high'` |
| Gemini 4 Neon, 4 Hydrogen, Helium | `'max'` | `'xhigh'` |
| Claude or OpenAI models Axl doesn't recognize | any level | nothing (`effective: 'unset'`) |
| OpenAI Chat Completions | `'max'` | `'xhigh'` |
| OpenAI Chat / Responses | `'none'` (pre-5.1), `'xhigh'` (sub-5.2), any level on `gpt-5-pro` | `'minimal'`, `'high'`, `'high'` |
| Anthropic | a level the model's `output_config.effort` does not support | nearest supported level |
| Anthropic | `'none'` on models that cannot disable thinking (Opus 5.5 and 5.6, Sonnet 5.6, Fable, Mythos 5.2) | adaptive `'low'` |
| Anthropic legacy `budget_tokens` models | `'xhigh'`, `'max'` | the `'high'` tier's budget |

An explicit `thinkingBudget` overrides `effort` by design and is not reported as a clamp.
Third-party providers that omit `Provider.effortResolution()` report nothing.

#### Provider-specific behavior

- **OpenAI o-series** (o1/o3/o4-mini): Uses `developer` role instead of `system`, strips temperature, sends `reasoning_effort`. `effort: 'none'` sends `reasoning_effort: 'minimal'` (o-series doesn't support `'none'`). `effort: 'max'` sends `'high'` (o-series doesn't support `'xhigh'`).
- **OpenAI GPT-5.x Chat Completions**: Uses `system`, strips the portable `temperature` when Axl sends a reasoning effort, and supports parallel tool calls. The compatibility baseline maps GPT-5.2+ `'max'` to `'xhigh'`, reported through a `provider_diagnostic` event. Earlier families retain their lower caps.
- **OpenAI Responses API**: Uses `reasoning: { effort }`; exact GPT-5.6 IDs accept native `'max'` and omit `temperature` because that family rejects it even when reasoning uses the provider default. Older models keep their documented clamps. Exact GPT-6 IDs strip the portable `temperature` on both endpoints unless the effective effort is `none`, and reject raw sampling overrides while reasoning is active (see [GPT-6 endpoint and pricing rules](#gpt-6-endpoint-and-pricing-rules)). `includeThoughts: true` enables reasoning summaries (`reasoning: { summary: 'detailed' }`). Reasoning context is automatically round-tripped via `providerMetadata.openaiReasoningItems`.
- **Anthropic Claude 5**: Fable, Mythos 5.2, Opus 5.5, Opus 5.6, and Sonnet 5.6 always reason; Opus 5, Sonnet 5, Sonnet 5.5, and Haiku 5.5 reason by default (see [Comparing the current Claude models](#comparing-the-current-claude-models) for their thinking-off shapes). All accept the full active effort vocabulary through adaptive thinking. Opaque thinking blocks are kept in `providerMetadata` for continuations. A summary or trim removes thinking signed to the old prefix and keeps text, tool calls, and other providers' metadata; the `maxContext` case is reported as `reasoning_context_reset` with reason `client_prefix_rewrite` (see [Thinking continuity](#thinking-continuity)). A model switch does not delete stored blocks, since a compatible model may read them later. Axl does not request beta fast-mode or model-fallback headers; if Anthropic reports that a fallback model served the call, Axl fails before persisting history or estimating cost.
- **Anthropic Opus 4.8**: Supports adaptive thinking and native `'xhigh'`/`'max'`.
- **Anthropic Opus 4.7**: Same adaptive-thinking behavior as 4.6. Additionally supports `effort: 'xhigh'` as a first-class tier between `'high'` and `'max'`, sent as `output_config.effort: 'xhigh'`. Same pricing as Opus 4.6 ($5/$25 per 1M tokens).
- **Anthropic 4.6** (Opus 4.6, Sonnet 4.6): `effort` enables adaptive thinking (`thinking: { type: "adaptive" }` + `output_config: { effort }`). Temperature stripped when thinking active. `thinkingBudget: 0` + `effort` sends only `output_config.effort` (no thinking block, temperature allowed). `effort: 'xhigh'` clamps to `'high'` (4.6 doesn't expose a distinct xhigh tier).
- **Anthropic 4.5** (Opus 4.5): Supports `output_config.effort` but not adaptive thinking. Temperature passes through. `effort: 'xhigh'` clamps to `'high'`.
- **Anthropic older**: Falls back to manual thinking (`budget_tokens`). No `effort` support.
- **Anthropic + maxTokens**: Auto-bumps `max_tokens` when thinking budget exceeds it (`budget + 1024`).
- **Gemini 3.x, Gemini 4 and Helium**: Exact known IDs use `thinkingLevel` and cannot fully disable thinking; `effort: 'none'` maps to the model minimum. Axl drops the portable `temperature` on Gemini 4, Helium, 3.6 Flash and 3.5 Flash-Lite, which no longer use it. Tool-call signature metadata is preserved and validated across continuations.
- **Gemini 2.x**: Uses integer `thinkingBudget`. Can be set to 0 to disable.
- **`includeThoughts`**: Returns thought/reasoning summaries. Works on Gemini (`includeThoughts` in `thinkingConfig`) and OpenAI Responses API (`reasoning.summary: 'detailed'`). No-op on Anthropic (thoughts always returned when thinking active) and OpenAI Chat Completions.

### Provider Support Matrix

| Parameter | OpenAI Chat | OpenAI Responses | Anthropic | Google Gemini |
|-----------|:-----------:|:----------------:|:---------:|:-------------:|
| `temperature` | ✅ (stripped for reasoning) | ✅ (stripped for reasoning) | ✅ (stripped when thinking active) | ✅ |
| `maxTokens` | ✅ | ✅ | ✅ | ✅ |
| `effort` | ✅ o-series + GPT-5.x | ✅ o-series + GPT-5.x | ✅ | ✅ |
| `thinkingBudget` | ✅ (mapped to effort) | ✅ (mapped to effort) | ✅ (exact budget) | ✅ |
| `includeThoughts` | ❌ | ✅ | ❌ (no-op) | ✅ |
| `toolChoice` | ✅ | ✅ | ✅ | ✅ |
| `stop` | ✅ | ❌ silently ignored | ✅ | ✅ |
| `providerOptions` | ✅ | ✅ | ✅ | ✅ |

### Structured output: prompt-guided (default) vs. native

By default `ctx.ask({ schema })` is **prompt-guided**: Axl appends a JSON-Schema
description to the prompt and validates the reply client-side with Zod. This is
portable across every provider and degrades gracefully. Two knobs tune it (spec
22, `docs/api-reference.md`):

- **`schemaPrompt`** — controls the model-facing rendering only (the Zod schema
  is still the parse gate): `'json-schema'` (default), `'none'` (append nothing —
  parse gate only), or `{ render }` (custom string/function). Use `'none'` +
  hand-tuned system guidance when you want the schema to contribute zero prompt
  tokens.
- **`nativeStructuredOutput: true`** — opt into the provider's *native*
  `json_schema` path. Axl derives the provider schema from the **same** Zod
  schema (you never supply a second, drift-prone JSON Schema). Support varies:

  | Provider | Native `json_schema` support | On opt-in |
  |---|---|---|
  | OpenAI Chat / Responses | ✅ accepts `json_schema` | used as-is (non-strict — see note) |
  | OpenAI-compatible | ✅ when the profile's `supportsJsonSchema` is true (may be **per-model** — e.g. Groq only `openai/gpt-oss-*`) | else **downgraded** to `json_object` |
  | Google Gemini | ⚠️ accepted but sanitized (`$ref`/`$defs`/… stripped) | **lossy** |
  | Anthropic | ❌ ignored structurally (system-prompt JSON instruction) | **unsupported** |

  The derived provider schema is rendered from the Zod schema's **input** side
  (what the model must emit — consistent with the prompt rendering), so
  `.transform()` schemas stay non-empty and `.default()`/`.optional()` fields
  aren't spuriously marked required.

  When the resolved provider can't fully honor it (downgraded / lossy /
  unsupported), Axl emits a `native_output_unsupported` `schema_diagnostic` and a
  one-time warning, then **proceeds** — the prompt text remains the parse contract
  (see [observability.md#schema-diagnostics](./observability.md#schema-diagnostics)).

  > **Note — non-strict on OpenAI.** Axl currently sends `json_schema` **without**
  > `strict: true`, so on OpenAI the schema is guidance rather than hard
  > constrained decoding. True strict mode requires transforming the schema into
  > OpenAI's strict subset (every property `required`, `additionalProperties:false`
  > everywhere) and is a planned follow-up. Client-side Zod validation is the
  > enforcement boundary either way.

**Why prompt-guided is the default (not native).** Native constrained decoding
caps schema depth and can degrade output quality on complex schemas (e.g. large
discriminated unions), and behavior differs sharply per provider. Prompt-guided
+ client-side Zod validation is the portable, predictable default; reach for
`nativeStructuredOutput` on simple, flat schemas where a provider you control
enforces it well.

### `providerOptions`

Provider-specific options merged directly into the raw API request body. Use this as an escape hatch for provider features that don't fit the unified API.

```typescript
const agent = agent({
  model: 'anthropic:claude-opus-5-5',
  system: 'You are helpful.',
  providerOptions: {
    // Sent directly to the Anthropic API body
    output_config: { effort: 'max' },
  },
});
```

`providerOptions` is spread **last** into the request body, so it can override any computed field. This is not portable across providers — use `effort`/`thinkingBudget`/`includeThoughts` for cross-provider behavior. Available on `AgentConfig` (agent-level default) and `AskOptions` (per-call override).

> **OpenAI-compatible presets — `forbiddenParams` precedence.** Some presets strip request
> params their provider rejects (e.g. `stop` on Grok-4 reasoning models). Stripping runs
> **after** the `providerOptions` merge but **exempts any key you set explicitly in
> `providerOptions`** — it only removes Axl's *computed* value. So re-introducing a forbidden
> param via `providerOptions` is honored ("you asked for it"), and may produce a provider
> error — that's on you, by design.

> **Warning: shallow merge.** `providerOptions` is applied via `Object.assign(body, providerOptions)`, which is a **shallow merge**. Nested objects in `providerOptions` will **replace** the corresponding top-level key entirely, not deep-merge with it.
>
> This matters most for **Google Gemini**, where the request body nests `temperature`, `maxOutputTokens`, and `thinkingConfig` inside a `generationConfig` object. If you pass `providerOptions: { generationConfig: { ... } }`, it will replace the entire `generationConfig` that Axl built — including thinking configuration, temperature, and max tokens.
>
> ```typescript
> // WRONG — replaces the entire generationConfig, losing thinkingConfig and maxOutputTokens:
> agent({
>   model: 'google:gemini-3.8-flash',
>   effort: 'high',
>   providerOptions: {
>     generationConfig: { responseMimeType: 'application/json' },
>   },
> });
>
> // CORRECT — set top-level fields that don't collide with nested objects:
> agent({
>   model: 'google:gemini-3.8-flash',
>   effort: 'high',
>   providerOptions: {
>     safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }],
>   },
> });
> ```
>
> For **OpenAI** and **Anthropic**, most options are top-level keys in the request body, so shallow merge rarely causes issues. If you do need to override a nested Gemini field, include all sibling fields in your `generationConfig` to avoid losing Axl's computed values.

### `toolChoice`

Controls whether the model calls tools when tools are available:

| Value | Behavior |
|-------|----------|
| `'auto'` | The model decides whether to call a tool or respond with text. This is the default when tools are present. |
| `'none'` | The model must not call any tools, even if tools are available. Useful when you want a text-only response from an agent that normally has tools. |
| `'required'` | The model must call at least one tool. Useful when you know the next step requires a tool action. |
| `{ type: 'function', function: { name: 'search' } }` | The model must call this specific tool. Useful for forcing a particular action. |

```typescript
const coder = agent({
  model: 'openai-responses:gpt-6-sol',
  system: 'You are a coding assistant.',
  tools: [runTests, writeCode],
});

// Force the agent to use a tool
const result = await ctx.ask(coder, 'Check if the code works', {
  toolChoice: 'required',
});

// Force text-only response (no tool calls)
const summary = await ctx.ask(coder, 'Summarize the results', {
  toolChoice: 'none',
});

// Force a specific tool
const tests = await ctx.ask(coder, 'Verify the fix', {
  toolChoice: { type: 'function', function: { name: 'runTests' } },
});
```

### `stop`

Stop sequences tell the model to stop generating when it produces any of the specified strings. The stop sequence itself is not included in the output. You can specify up to 4 stop sequences.

```typescript
const agent = agent({
  model: 'anthropic:claude-sonnet-5-5',
  system: 'Generate markdown sections.',
  stop: ['\n---', '\n## '],  // stop at section breaks
});
```

**Provider support:** The `openai-responses` provider (`openai-responses:*`) does not support stop sequences — the OpenAI Responses API has no `stop` parameter. Axl silently ignores it for this provider. All other built-in providers (OpenAI Chat Completions, Anthropic, Google Gemini) support stop sequences.

## Cost Estimation

Axl tracks approximate USD cost for every LLM call and surfaces it via `ctx.budget()`, span attributes, and `ProviderResponse.cost`. Costs are **estimates for budget tracking**, not guaranteed to match your invoice — always check your provider's billing dashboard for exact figures.

### How it works

Each provider adapter maintains an exact pricing contract for the billing dimensions it can
observe. A simple cached-input call is computed as:

```
cost = (non_cached_input_tokens × input_rate)
     + (cached_input_tokens × input_rate × cache_multiplier)
     + (output_tokens × output_rate)
```

Structured estimators additionally handle long-context rates, service tiers, cache-write TTLs,
and effective returned model IDs. If a model or required billing dimension is unknown, cost is
`undefined` — **"unknown", never a misleading `0`**. A fake `$0` would let `ctx.budget()`
treat a paid model as free. OpenRouter and xAI prefer provider-reported totals; local runtimes
are the only built-ins that deliberately return zero.

Rate tables hold the **currently published** price, not a scheduled future one, except for the two
Gemini changes Google has confirmed for January 2027 (above). Announced
transitions get cancelled — Claude Sonnet 5's introductory $2/$10 was set to rise to $3/$15 on
September 1, 2026, then became the standard price instead — and a forward-dated gate in the SDK
silently overcharges from the moment its predicted date arrives. Promotional rates are recorded
at their current value with a dated review note, not as an expiry the code enforces.

### Prompt caching rates

Providers charge less for tokens served from cache. The rates differ by provider and, for OpenAI, by model generation.

#### OpenAI — cache multipliers vary by model era

| Models | Cached input costs |
|---|---|
| `gpt-6.1-sol`, `gpt-6.1-terra`, GPT-6.2 and GPT-6.3 | **5%** of the input rate |
| Other GPT-6, GPT-5.x | **10%** of the input rate |
| `gpt-4.1` family | **25%** of the input rate |
| `gpt-4o` family | **50%** of the input rate |

GPT-5.6 and later also charge for cache writes: 1.25x the input rate for the default 30-minute
lifetime, and 2.5x for the 12-hour lifetime you can request on `openai-responses:` with
`providerOptions: { prompt_cache_options: { ttl: '12h' } }`. Axl prices each lifetime from the
token counts in the response. If those counts don't add up, `cost` is absent.

#### Prompt caching

**OpenAI and Gemini cache automatically** above a per-model minimum (OpenAI: 1,024
tokens on GPT-5.6+, 2,048 earlier; Gemini: 2,048 on 2.5, 4,096 on 3.x, Gemini 4 and Helium).
There is nothing to turn on. GPT-5.6 and later, and Gemini 4 from January 12, 2027, charge extra
for cache writes: see [OpenAI](#openai--cache-multipliers-vary-by-model-era) and
[Gemini 4 cache writes](#gemini-4-cache-writes).

**Anthropic caches only when asked**, so Axl exposes an opt-in:

```typescript
const a = agent({ model: 'anthropic:claude-sonnet-5', system: BIG_PROMPT, tools, promptCache: true });
await ctx.ask(a, input, { promptCache: false }); // per-call override
```

With `promptCache: true` the adapter renders `system` as ordered blocks and places a
single `cache_control` breakpoint on the **first** block — the agent's own prompt.
Anthropic caches the prefix in the order tools → system → messages, so that one
breakpoint also covers the tool definitions. Everything after it stays uncached on
purpose: the rolling conversation summary and handoff headers the runtime injects as
later system messages, the JSON-mode instruction, and the user turn. A call carrying a
large one-shot document therefore reads the prefix at the cache rate and writes nothing
new. An agent with no system prompt of its own anchors on the last tool instead. The
runtime marks the system messages it synthesizes — the rolling summary and the handoff
header — with `origin: 'runtime'`, and the adapter never anchors on those: they are
small and change per turn, so a breakpoint there would sit below the model's minimum.
A system message *you* seed into `sessionHistory` carries no such mark, so an agent
without its own `system` will anchor on it — it is your content and stable by your
contract, which is the right call.

**Why it is off by default.** Cache writes bill at 1.25x input. If your `system` is a
function of `ctx.metadata` and changes every call, every request is a cold write with
no read — a silent ~25% increase on the largest part of the prompt, and Axl cannot
detect that statically. Turn it on when the agent's prompt and tool set are stable
across calls; that is the shape of every agentic loop.

**Minimum cacheable prefix** (below it Anthropic silently ignores the breakpoint):
512 tokens on Fable 5.1 and 5.2 / Mythos 5.1 and 5.2 / Opus 5.6 / Sonnet 5.6 / Sonnet 5.5 / Haiku 5.5 / Opus 5 / Fable 5 / Mythos 5; 1,024 on Opus 4.8,
Sonnet 5, Sonnet 4.6, Sonnet 4.5; **4,096 on Haiku 4.5**.

**Diagnostic.** With `promptCache` on, Axl watches consecutive calls on one context and
emits one `log` warning naming the agent in either of two shapes: writes with no reads
(the prefix changes per call), or no cache activity at all — neither writes nor reads —
which is what a prefix below the model's minimum looks like, since Anthropic then
silently ignores the breakpoint. Only adapters that declare the optional
`realizesPromptCache()` capability — the built-in Anthropic adapter today — receive these
warnings; `MockProvider` does not declare it, so they do not fire in mock-based tests. (Scope is one `WorkflowContext`; a
`Session` builds a fresh context per turn, so churn across session turns is not observed.)

**Interaction with `providerOptions`.** If `providerOptions` supplies a top-level
`cache_control` (Anthropic's automatic mode), or its own `system` or `tools`, the caller
owns the prefix and Axl adds no breakpoint of its own — otherwise the shallow merge would
either discard Axl's breakpoint or stack a second one beside the caller's. Verified live
2026-09-03; see `docs/verification/`.

#### Anthropic — observable cache-read and write TTLs

| Operation | Multiplier |
|-----------|-----------|
| Cache read (hit) | **10%** of input rate — but **5%** on Claude Opus and Sonnet 5.5 and 5.6, and **2.5%** on Claude Fable and Mythos 5.1 and 5.2 |
| Cache write — 5-minute TTL (default) | **125%** of input rate |
| Cache write — 1-hour TTL | **200%** of input rate |

The cache-read multiplier is per-model (`cacheReadMultiplier` on the rate row in
`providers/anthropic.ts`), defaulting to 10%. Cache-write multipliers are uniform
across models. Check the source rather than assuming 10% when sizing a
cache-heavy workload on the newest Claude models. Haiku 5.5 also has a
prompt-length rate card (see [Anthropic pricing notes](#anthropic-pricing-notes)).

Axl reads the 5-minute and 1-hour creation buckets when Anthropic provides them and prices
each at the correct multiplier. It also exposes their sum as `usage.cache_write_tokens`.
An aggregate-only cache-write count stays observable but makes `cost` undefined because its
TTL mix cannot be reconstructed safely.

#### Google Gemini — exact cached-input rates

Current known Gemini rows carry explicit cached-input rates. A separate per-hour storage fee
applies to explicit caches and is not reflected in Axl's per-call estimate. Gemini 4 has its own
[cache-write charge](#gemini-4-cache-writes). Non-Standard tiers and unmodeled
billable modalities/tools are left unpriced.

### Rich-input calls

A call is not priced from the text table merely because it carried media. Axl
reports a cost only when the provider returns an authoritative total or a
verified modality-aware estimator exists.

A modality-aware **audio** estimator now exists for `openai:` Chat Completions
and `google:` Interactions: audio tokens bill from a per-model audio row, never
from the text row, and a call whose every billed bucket has a published rate
reports an exact number that `ctx.budget()` can enforce on. `openrouter:` is
unchanged and still reports its authoritative `usage.cost`; an OpenRouter call
without one stays unpriced rather than estimated. Images on `openai:` Chat
Completions remain unmodeled, and a model with no audio rate stays unpriced.
See the per-adapter sections above for each estimator's exact formula and
precondition list.

A custom `ProviderProfile` on the generic engine is **not** covered by either
estimator. `pricing: { kind: 'table' }` cannot express an audio rate — the
public `PricingTable` tuple is deliberately unchanged — so a table-priced
profile that declares audio reports `undefined` on any call whose usage billed
audio tokens — input or output — rather than pricing those tokens at its text
input or output rate. A reported audio count of `0` still prices normally.

Where a precondition fails the call is still reported with usage and **no
cost**, setting the normal `unpriced` / lower-bound signals. Because unpriced
spend is reported but not enforceable, a `ctx.budget()` cost limit cannot trip
on an unpriced audio call — it flags `unpriced` instead.

Both estimators expose the per-modality prompt split as
`usage.audio_input_tokens` (and `usage.audio_output_tokens` where the provider
reports it), including on the OpenRouter lane where it is observability only.
The fields are **absent, never `0`**, when the provider reported no split.

### Cost provenance

A USD figure the vendor supplied and one an Axl price table produced are not equally
trustworthy: the first is reconcilable against an invoice, the second goes stale the moment a
vendor reprices. `ProviderResponse.costProvenance` and `StreamChunk(done).costProvenance` record
which it was, and [`Accounting.provenance`](./api-reference.md#accounting) reports the split.

| Value | Meaning |
|---|---|
| `'provider_reported'` | The vendor supplied the USD amount (the `from-response` pricing profiles — OpenRouter, xAI) |
| `'price_table_estimate'` | An Axl/adapter price table was applied to reported usage (every other built-in) |

Every built-in adapter stamps it whenever it returns a `cost`. It is optional: a cost with no
stamp is recorded as `'adapter_reported'`, so a custom adapter that ignores the field keeps
working and is simply reported as undeclared rather than being mislabeled.

### Response metadata

Built-in adapters expose `finishReason`, `rawFinishReason`, `responseId`, and
`responseModel` on `chat()` responses and streamed terminal `done` chunks when
the corresponding wire fields are present. The normalized finish reasons are
`stop`, `length`, `tool_calls`, `content_filter`, `refusal`, and `other`.

| Wire source | Normalization |
|---|---|
| OpenAI Chat and compatible profiles: `finish_reason` | Known values (`stop`, `length`, `tool_calls`, `content_filter`, `refusal`) pass through; other values become `other` |
| OpenAI Responses: `status` and `incomplete_details.reason` | `completed` → `stop`, or `tool_calls` when this response actually contains a function call; `incomplete` with `max_output_tokens` → `length`, with `content_filter` → `content_filter`; other reported statuses or reasons → `other` |
| Anthropic: `stop_reason` | `end_turn` and `stop_sequence` → `stop`; `max_tokens` → `length`; `tool_use` → `tool_calls`; `refusal` → `refusal`; other values → `other` |
| Gemini `generateContent`: candidate `finishReason` | `STOP` → `stop`, or `tool_calls` when the candidate contains a function call; `MAX_TOKENS` → `length`. The existing error path still rejects other terminal candidate reasons |
| Gemini Interactions: terminal `status` | `completed` → `stop`; `requires_action` with a function-call step → `tool_calls`. Streaming accepts both `interaction.completed` and `interaction.requires_action` terminal events. Other terminal statuses retain the existing error behavior |

`rawFinishReason` preserves the reported vendor reason or status (for example,
`STOP`, `end_turn`, `completed`, or `max_output_tokens`). For Responses streams,
the terminal event itself supplies `completed` or `incomplete` when the response
object omits `status`. Response ids and models come from the response, never
from the request. Missing metadata stays absent, including on a stream whose
provider never sent a terminal status.

### Custom providers

Custom providers that implement the `Provider` interface return `cost` from `chat()` and `stream()`. Axl does not impose any pricing logic on custom providers — cost estimation is entirely up to the implementation. Setting `costProvenance` is optional; omitting it maps to `'adapter_reported'`.

## Custom Providers

Implement the `Provider` interface and register via `ProviderRegistry`:

```typescript
import type { Provider, ChatMessage, ChatOptions, ProviderResponse, StreamChunk } from '@axlsdk/axl';

class MyProvider implements Provider {
  async chat(messages: ChatMessage[], options: ChatOptions): Promise<ProviderResponse> {
    // Your implementation
  }

  async *stream(messages: ChatMessage[], options: ChatOptions): AsyncGenerator<StreamChunk> {
    // Your implementation
  }
}
```

Register in config:

```typescript
import { AxlRuntime, defineConfig } from '@axlsdk/axl';

const runtime = new AxlRuntime(defineConfig({
  providers: {
    openai: { apiKey: process.env.OPENAI_API_KEY },
  },
}));

runtime.registerProvider('my-provider', new MyProvider());
// Now use: 'my-provider:model-name'
```

### Custom OpenAI-compatible preset (recommended for compatible endpoints)

If your endpoint speaks the OpenAI Chat Completions format, you don't need a hand-written
adapter — clone a `ProviderProfile` and let the generic engine do the work:

```typescript
import { OpenAICompatibleProvider, reasoningEffortEmit, type ProviderProfile } from '@axlsdk/axl';

const MY_PROFILE: ProviderProfile = {
  name: 'acme',
  label: 'Acme',
  defaultBaseUrl: 'https://api.acme.ai/v1',
  envApiKey: 'ACME_API_KEY',
  pricing: { kind: 'from-response' },        // or { kind: 'table', table }, 'zero', 'unknown'
  reasoning: {
    emit: reasoningEffortEmit((r) => r.activeEffort),
    capture: 'reasoning_content',             // 'reasoning' | 'reasoning_details' | 'think_tags' | 'none'
  },
  capabilities: { supportsJsonSchema: false },
};

runtime.registerProvider('acme', new OpenAICompatibleProvider({ profile: MY_PROFILE }));
// Now use: 'acme:some-model'
```

Profile fields cover auth header shape (`authHeader`), per-model quirks (`PerModel<T>` for
`forbiddenParams` / `supportsJsonSchema` / the reasoning emit), `allowMissingApiKey` (local
servers), `maxTokensField`, `parallelToolCalls`, and `requestDefaults`. See the built-in
presets in `packages/axl/src/providers/profiles/` for worked examples, and the
[API reference](./api-reference.md#provider-profiles) for the full type.

## Catalog maintenance

Review catalogs after provider announcements, before release, and at least monthly while a
frontier family is current:

- Use first-party model, API, pricing, lifecycle, and usage documentation. Record the review
  date and source beside each adapter table or profile.
- Add only documented IDs and snapshot formats. Keep unknown IDs pass-through but unpriced.
- Recheck every billed category, modifier, and effective-dated rate; missing billing data must
  remain unknown rather than becoming an inferred zero. Encode a published successor rate
  when its effective date is confirmed, as for Gemini Flash and Gemini 4 cache writes above.
- Add unit fixtures, run both live integration gates, and save a dated result under
  `docs/verification/`, including any credential-gated gaps.

Promotional rates currently in effect, to re-verify against the first-party pages:

| Model | Promotional rate | Announced through |
|-------|------------------|-------------------|
| `gemini-3.6-flash`, `gemini-3.7-flash`, `gemini-3.8-flash` | $0.75 / $3.75; dated successor encoded above | December 31, 2026 |
