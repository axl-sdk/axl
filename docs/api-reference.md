# API Reference

Complete reference for all Axl factories, context primitives, and configuration options.

> Migrating from 0.15.x? `TraceEvent` and `StreamEvent` collapsed into a single `AxlEvent` discriminated union. Several event tag names changed (`agent_call` → `agent_call_end`, `tool_call` → `tool_call_end`) and `ExecutionInfo.steps` is now `ExecutionInfo.events`. See the [unified event model migration guide](./migration/unified-event-model.md) for the full diff.

## Factories

### `tool(config)`

Define a tool with Zod-validated input and a handler function.

```typescript
import { tool } from '@axlsdk/axl';
import { z } from 'zod';

const search = tool({
  name: 'search',
  description: 'Search the web',
  input: z.object({ query: z.string() }),
  handler: async ({ query }) => fetchResults(query),
  retry: { attempts: 3, backoff: 'exponential' },
  sensitive: false,
  requireApproval: false,
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `name` | `string` | **required** | Unique tool name |
| `description` | `string` | **required** | Description shown to the LLM |
| `input` | `ZodType` | **required** | Zod schema for input validation |
| `handler` | `(input, ctx) => T \| Promise<T>` | **required** | Function that executes the tool. `ctx` is a child `WorkflowContext` for nested agent invocations (see below) |
| `retry` | `RetryPolicy` | see below | Retry configuration for the handler |
| `sensitive` | `boolean` | `false` | When `true`, return value is redacted from LLM context in subsequent turns |
| `maxStringLength` | `number` | `10000` | Max length for any string argument. Set to `0` to disable |
| `requireApproval` | `boolean` | `false` | When `true`, agent-initiated calls trigger `ctx.awaitHuman()` before execution. Skipped for direct `tool.run()` calls |
| `hooks` | `ToolHooks` | — | Lifecycle hooks (see below) |
| `toModelOutput` | `(output: Readonly<TOutput>) => ToolModelOutput` | — | Synchronously allowlist the successful, post-`after` result sent to the model. The complete result remains available to the host on `tool_call_end` unless trace redaction is enabled |

#### `RetryPolicy`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `attempts` | `number` | `1` | Total attempts (1 = no retry) |
| `backoff` | `'none' \| 'linear' \| 'exponential'` | `'exponential'` | `none`: no delay. `linear`: attempt * 1s. `exponential`: 2^(attempt-1) * 1s |
| `on` | `(error: Error & { status?: number }) => boolean` | all errors | Return `true` to retry this error, `false` to stop |

#### `ToolHooks`

| Hook | Signature | Description |
|------|-----------|-------------|
| `before` | `(input: TInput, ctx: WorkflowContext) => TInput \| Promise<TInput>` | Transform input before handler runs |
| `after` | `(output: TOutput, ctx: WorkflowContext) => TOutput \| Promise<TOutput>` | Transform output after handler runs |

Execution order for agent-initiated calls: approval gate → `hooks.before` → handler → `hooks.after`. For direct `tool.run()` calls: `hooks.before` → handler → `hooks.after` (no approval gate).

A normally returned value is successful regardless of its fields. Axl never
interprets an `error` property as lifecycle control. `hooks.after` therefore
runs exactly once after every normal handler return and never after a handler
throw.

#### Model-safe tool failures

Throw `ToolFailure` only when a known failure is safe for the model to act on:

```typescript
import { ToolFailure } from '@axlsdk/axl';

throw new ToolFailure({
  message: 'Inventory reservation conflicted',
  modelMessage: 'That item is no longer available; offer another item.',
  code: 'OUT_OF_STOCK',
  cause,
});
```

| Option | Type | Default | Description |
|---|---|---|---|
| `message` | `string` | **required** | Host diagnostic retained on the terminal event subject to redaction |
| `modelMessage` | `string` | **required** | Author-declared provider-safe content used for agent-loop continuation |
| `code` | `string` | `'TOOL_FAILURE'` | Stable application code |
| `cause` | `unknown` | — | Non-enumerable host-only cause |

A handler-thrown `ToolFailure` follows the existing `RetryPolicy`; hook failures
are not retried. A terminal `ToolFailure` from `before`, the handler, or `after`
closes the call as `failed` with `disposition: 'continue'`; the model receives
only `modelMessage` (or the fixed marker for a sensitive tool). An ordinary
throw closes the call as `failed` with `disposition: 'abort'`, emits no provider
tool content, and aborts the ask. Direct `tool.run()` and `_execute()` propagate
both kinds of throw to their caller and emit no provider-issued `tool_call_*`
lifecycle.

#### Model-facing tool output

`toModelOutput` separates the complete application result from the compact content sent back to the model on the next turn:

```typescript
const findOrder = tool({
  name: 'find_order',
  description: 'Find an order and return application actions',
  input: z.object({ orderId: z.string() }),
  handler: async ({ orderId }) => ({
    humanMessage: 'Order is ready for pickup.',
    action: { label: 'Open order', internalId: orderId },
    payload: await loadLargeOrderPayload(orderId),
  }),
  toModelOutput: (result) => ({ message: result.humanMessage }),
});
```

The mapper is synchronous, runs inline once per accepted agent-invoked tool call that has completed `hooks.after` and can continue to the provider, and receives the same result reference retained for the terminal host event. Axl rechecks cancellation before and after projection; cancellation closes the call as `cancelled` and sends no tool message. `Readonly<TOutput>` is shallow and is an authoring contract: Axl does not clone or freeze the result. Treat the mapper as pure; mutating the value is unsupported and can also mutate the object retained by the host event. A slow mapper blocks the ask once it starts. If a later workflow run re-executes the tool call, it evaluates the mapper again; a checkpoint replay that skips the call also skips mapping. Provider transport retries reuse the already-serialized tool message rather than rerunning the mapper or tool.

`ToolModelOutput` supports strings, finite numbers, booleans, `null`, dense arrays, and plain or null-prototype records recursively. An `undefined` object property is omitted. A top-level `undefined`, array hole/`undefined`, bigint, function, symbol, non-finite number, cycle, Promise/thenable, accessor, callable custom `toJSON`, any symbol key, or non-plain object fails with exported `ToolModelOutputError`. Shared non-cyclic references are valid. Projected strings become verbatim canonical tool-message content; every other value is validated and JSON-encoded once. Prefer record projections when the distinction between JSON-looking text and structured data must survive every provider's native tool-result envelope. Without a mapper, legacy `JSON.stringify` behavior is unchanged, including quoted string results.

Configured local tools use this precedence:

1. `sensitive: true` sends `[REDACTED - sensitive tool output]` and never runs the mapper.
2. An explicit `ToolFailure` from `before`, the handler, `after`, or a configured mock sends only its author-declared `modelMessage` and never runs the mapper.
3. An ordinary thrown handler, hook, or mock error aborts the ask without provider tool content and never runs the mapper.
4. A normally returned value runs `hooks.after` exactly once and then runs `toModelOutput` when configured. This includes any value with an `error` property: property names have no lifecycle meaning.
5. Otherwise Axl uses legacy serialization.

Projection runs only for configured local tools invoked by an agent, including the agent-as-tool pattern. `tool.run()` and `_execute()` always return the complete value without projecting. MCP tools and handoff pseudo-tools are unchanged. A matching `AxlTestRuntime.mockTool()` bypasses the real handler, validation, approval, retry, and hooks as before, but inherits the configured tool's `sensitive` and `toModelOutput` policy. An override with no configured tool keeps legacy behavior.

If mapping or validation fails, Axl closes the accepted call as `failed` /
`projection` and then throws `ToolModelOutputError` with code
`TOOL_MODEL_OUTPUT_ERROR`, `toolName`, and a generic message. It never falls
back to the raw result, appends no tool message, and makes no next provider
call. The terminal outcome retains the complete post-`after` result for trusted
host observation. At that point the handler and successful `after` hook have
already completed; retrying the surrounding workflow can therefore repeat
their effects unless the application uses its normal idempotency/checkpoint
strategy. The host-only `.cause` may contain mapper-supplied details. It is
non-enumerable so ordinary `JSON.stringify(error)` does not include it, but
serializers that inspect non-enumerable properties still can; do not export it
without applying your own redaction policy. `tool_call_end.duration` and the
`axl.tool.call` span cover total wall time through output preparation.

This is a model/provider-facing data-minimization boundary, not a host-event security or delivery boundary. Projection is an allowlist, not a size or token budget: it may be larger than the complete result, and Axl does not truncate it automatically. `tool_call_end.data.outcome.result` remains complete on result-bearing variants subject to `trace.redact`; it does not gain a projected field. Critical side effects must happen in the handler or workflow logic, not solely in an event listener: `ctx.events`, `AxlStream`, and trace listeners retain their existing redaction, bounded-queue, overflow, and persistence behavior.

#### Child Context in Tool Handlers

When a tool is invoked by an agent, the handler receives a child `WorkflowContext` as its second parameter. This enables the "agent-as-tool" composition pattern — tools can invoke other agents via `ctx.ask()`.

```typescript
const researchTool = tool({
  name: 'research',
  description: 'Delegate a research question to a specialist agent',
  input: z.object({ question: z.string() }),
  handler: async (input, ctx) => {
    return ctx.ask(researcher, input.question);
  },
});
```

The child context shares budget tracking, abort signals, trace emission, the
`ctx.events` bus, and explicit streaming mode with the parent. Nested-ask
events propagate to the same bus; consumers wanting root-only behavior filter
on `event.depth === 0`, while per-ask consumers route by `askId`. Session
history is isolated. Created internally via
`WorkflowContext.createChildContext()`.

---

### `agent(config)`

Define an agent with a model, system prompt, tools, and optional handoffs.

```typescript
import { agent } from '@axlsdk/axl';

const myAgent = agent({
  model: 'openai-responses:gpt-6-sol',
  system: 'You are a helpful assistant.',
  tools: [search, calculator],
  maxTokens: 8192,
  effort: 'high',
  maxTurns: 10,
  timeout: '30s',
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `name` | `string` | model string or `Agent_N` | Display name used in traces |
| `model` | `string \| (ctx) => string` | **required** | Provider URI (e.g., `'openai-responses:gpt-6.2-sol'`, `'anthropic:claude-sonnet-5-6'`). Function form enables dynamic model routing |
| `system` | `string \| (ctx) => string` | **required** | System prompt. Function form enables per-request customization |
| `tools` | `Tool[]` | `[]` | Tools this agent can call. Acts as an ACL — the agent cannot call tools not in this list |
| `handoffs` | `HandoffDescriptor[] \| (ctx) => HandoffDescriptor[]` | `[]` | Agents this agent can hand off to. Function form receives `{ metadata?: Record<string, unknown> }` for dynamic routing (see below) |
| `mcp` | `string[]` | `[]` | MCP server names to connect. Tools from these servers are merged into the agent's tool set |
| `mcpTools` | `string[]` | — | Whitelist: only expose these specific MCP tools |
| `temperature` | `number` | provider default | LLM sampling temperature |
| `maxTokens` | `number` | `4096`; `16384` on Claude Opus 5.6, Sonnet 5.6, Fable 5.2 and Mythos 5.2, Gemini 4 and Helium, or what a custom provider's `defaultMaxTokens(model)` returns | Maximum tokens in the LLM response, reasoning included. A response that hits it emits [`provider_diagnostic`](./observability.md#provider-diagnostics) `output_truncated` |
| `effort` | `Effort` | — | Unified effort level: `'none'` \| `'low'` \| `'medium'` \| `'high'` \| `'xhigh'` \| `'max'`. Exact model and endpoint capabilities determine whether a tier is sent, clamped, or omitted. See [how `effort` maps to each provider](providers.md#how-effort-maps-to-each-provider). A clamp, or an effort that can't be sent because Axl doesn't recognize the model, is reported by a `provider_diagnostic` event |
| `thinkingBudget` | `number` | — | Explicit thinking token budget (advanced). Overrides effort-based allocation. On models that allow it, `0` disables thinking while keeping effort; Claude models that always think instead use adaptive thinking at the low floor, and Claude Sonnet 5.5 and Haiku 5.5 disable thinking only at effort `high` or below. |
| `promptCache` | `boolean` | `false` | Opt in to caching the agent's stable prefix (system prompt + tool definitions). Anthropic: one `cache_control` breakpoint on the first system block, so runtime-injected summaries and the user turn are never cached. OpenAI and Gemini cache automatically — no-op there. Off by default because a prefix that changes every call (a `system` built from `ctx.metadata`) pays the write premium with no reads. See [providers.md#prompt-caching](providers.md#prompt-caching) |
| `includeThoughts` | `boolean` | — | Return reasoning summaries in responses. Supported on OpenAI Responses API and Gemini |
| `toolChoice` | `'auto' \| 'none' \| 'required' \| { type: 'function', function: { name } }` | — | Tool choice strategy: `'auto'` lets the model decide, `'none'` forbids tool use, `'required'` forces at least one tool call, or specify a function name to force a specific tool. Claude Opus and Sonnet 5.5 and 5.6, Fable 5.1 and 5.2, and Mythos 5.2 reject forced choices before dispatch; Claude Haiku 5.5 accepts them. |
| `stop` | `string[]` | — | Stop sequences — generation stops when any sequence is encountered. Not supported by the `openai-responses` provider (silently ignored) |
| `providerOptions` | `Record<string, unknown>` | — | Provider-specific options shallow-merged into the raw API request body via `Object.assign`. Not portable across providers. See [shallow merge caveat](providers.md#provideroptions) |
| `maxTurns` | `number` | `25` | Maximum tool-call loop iterations before throwing `MaxTurnsError`. **A "turn" in axl is one provider call inside a single `ctx.ask()`** — not a user↔assistant exchange. Schema/validate/guardrail retries also consume turns. See [Sessions → Turns vs. Exchanges](#turns-vs-exchanges) |
| `timeout` | `string` | `defaults.timeout`, else `'60s'` | Graceful work budget for an ask, checked before each new provider turn. Time spent waiting on Axl's rate governor or on `awaitHuman` does not count. Use `signal` for a hard wall-clock deadline. Details: [Ask deadlines](#ask-deadlines-cancellation-and-stalled-requests). |
| `stallTimeout` | `string` | `defaults.stallTimeout`, else unset | Opt-in hard provider-request stall limit. See [Ask deadlines, cancellation, and stalled requests](#ask-deadlines-cancellation-and-stalled-requests). |
| `maxContext` | `number` | — | Estimated token limit for context window management |
| `version` | `string` | — | Prompt version label attached to trace events |
| `guardrails` | `GuardrailsConfig` | — | Input/output validation (see [Guardrails](#guardrails)) |

#### `HandoffDescriptor`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `agent` | `Agent` | **required** | Target agent |
| `description` | `string` | — | Description shown to the LLM to help it decide when to hand off |
| `mode` | `'oneway' \| 'roundtrip'` | `'oneway'` | `oneway`: transfers the conversation — source agent's loop exits. `roundtrip`: delegates and returns the result to the source agent |

#### Dynamic Handoffs

The `handoffs` option accepts a function for runtime-conditional routing. The function receives `{ metadata?: Record<string, unknown> }` (from `AskOptions.metadata` or workflow metadata) and returns the handoff array:

```typescript
const router = agent({
  name: 'support-router',
  model: 'openai-responses:gpt-6-luna',
  system: 'Route to the right specialist.',
  handoffs: (ctx) => {
    const base = [
      { agent: billingAgent, description: 'Billing issues' },
      { agent: shippingAgent, description: 'Shipping questions' },
    ];
    if (ctx.metadata?.tier === 'enterprise') {
      base.push({ agent: priorityAgent, description: 'Priority support' });
    }
    return base;
  },
});
```

---

### `workflow(config)`

Define a named workflow with typed input/output.

```typescript
import { workflow } from '@axlsdk/axl';
import { z } from 'zod';

const myWorkflow = workflow({
  name: 'MyWorkflow',
  input: z.object({ query: z.string() }),
  output: z.object({ answer: z.string() }),
  handler: async (ctx) => {
    const answer = await ctx.ask(myAgent, ctx.input.query);
    return { answer };
  },
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `name` | `string` | **required** | Workflow name used for `runtime.execute(name, input)` |
| `input` | `ZodType` | **required** | Zod schema for workflow input |
| `output` | `ZodType` | — | Optional Zod schema for output validation |
| `handler` | `(ctx: WorkflowContext) => Promise<T>` | **required** | Async function receiving the workflow context |

### `runtime.createContext(options?)`

Create a `WorkflowContext` for ad-hoc use outside of workflows — evals, tool testing, prototyping. The context automatically emits trace events to the runtime's EventEmitter and tracks cost. Traces from ad-hoc contexts are visible in Studio's cost dashboard and trace explorer.

```typescript
const ctx = runtime.createContext();
const answer = await ctx.ask(myAgent, 'hello');
console.log(ctx.totalCost); // accumulated cost from all agent calls
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `metadata` | `Record<string, unknown>` | `{}` | Metadata passed to the context |
| `budget` | `string` | — | Cost budget (e.g., `'$0.50'`). Enforced via `finish_and_stop` policy |
| `signal` | `AbortSignal` | — | Context-wide hard cancellation signal. It aborts in-flight provider work and is inherited by nested asks. Use an ask-local signal for one request. |
| `sessionHistory` | `ChatMessage[]` | — | Prior conversation history for multi-turn testing |
| `awaitHumanHandler` | `(options) => Promise<HumanDecision>` | — | Handler for tool approval requests. Required when the agent uses tools with `requireApproval` — without it, the call throws a clear error |
| `events` | `EventStreamOptions` | `{ maxQueued: 10_000, onOverflow: 'drop-oldest-non-terminal' }` | Configures the iterator-queue cap and overflow policy on the lazy `ctx.events` bus. See [`EventStreamOptions`](#eventstreamoptions) |

> **Removed callback options.** `onToken`, `onToolCall`, and `onAgentStart` are
> no longer part of `CreateContextOptions`. An untyped object containing any of
> those keys throws `INVALID_CONFIG` immediately, even if the value is
> `undefined`; the value is neither read nor invoked. Iterate `ctx.events` (an
> `AxlEventBus` — the same `AsyncIterable<AxlEvent>` + `EventEmitter` shape as
> `AxlStream`) or use another observation surface from the
> [migration guide](migration/stream-first-observation.md).

**When to use vs. workflows:** Use `createContext()` when you want to call agents without registering a workflow — eval files, one-off scripts, tests, API endpoints. Use `runtime.execute()` when you want execution lifecycle tracking (status, duration, history in Studio's executions panel).

**Budget and context-wide hard cancellation:**

```typescript
const ctx = runtime.createContext({
  budget: '$1.00',
  signal: AbortSignal.timeout(30_000),
});
```

**Tool approval in evals:**

```typescript
const ctx = runtime.createContext({
  awaitHumanHandler: async () => ({ approved: true }), // auto-approve in evals
});
```

### `runtime.trackOutcome(fn, options?)`

Run `fn` and **always** return its outcome plus the authoritative `Accounting` for every paid operation inside it. Unlike `trackExecution` it never throws: the result is `({ status: 'fulfilled'; value } | { status: 'rejected'; error }) & { accounting, metadata, modelTiming?, traces? }`. The `error` is the **original thrown value** — primitives, frozen objects, `AbortError`, `ProviderError` and `BudgetExceededError` all come back `===` what was thrown.

This is what makes "what did the failed run cost?" answerable: a workflow that threw after a paid call still reports that call's charge.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `purpose` | `'generation' \| 'judging'` | inherited, else `'generation'` | Classifies this scope's operations in `accounting.breakdown` |
| `admission` | `AdmissionController` | — | Stops admitting new paid operations once known spend reaches the limit. Must be an `AdmissionController` instance (from any copy of `@axlsdk/axl`); an object without the internal settlement channel raises `AxlError('INCOMPATIBLE_ADMISSION_CONTROLLER')` rather than silently losing the charge. Use the exported `isAdmissionDeniedError(err)` to classify a refusal — it matches structurally, so it works across duplicate installs where `instanceof` does not |
| `captureTraces` | `boolean` | `false` | As `trackExecution` |
| `captureTimingSamples` | `boolean` | `false` | As `trackExecution` |
| `capture` | `RequestCaptureChannel` | inherited, else off | Send bounded provider request records to this channel; the caller closes it. Compatible nested copies inherit the channel |
| `captureCorrelation` | `{ caseIndex?, scorer? }` | inherited | Merge eval item/scorer identity onto captured records in this scope |

```typescript
const outcome = await runtime.trackOutcome(
  () => runtime.execute('my-workflow', input),
  { admission: new AdmissionController({ limit: 1.0 }) },
);

if (outcome.status === 'rejected') {
  // The charge is still known, and the error is untouched.
  console.log(`failed after $${outcome.accounting.knownCost}`, outcome.error);
}
```

Scopes nest. An operation settled inside a child `trackOutcome` is counted **exactly once** in every enclosing scope, so a parent total is the sum of disjoint operations. Compatible ESM, CJS, and duplicated installs in one JavaScript realm share this scope, admission, and request capture context. Concurrent `trackOutcome` calls remain isolated — neither sees the other's operations, budget closure or spend. Cross-copy work emits one warning per copy pair with both resolved paths and versions.

If a participating copy encounters an active scope with an incompatible accounting protocol, it refuses the operation before dispatch with `AxlError('INCOMPATIBLE_ACCOUNTING_SCOPE')`; the enclosing scope becomes `incomplete` with `reasons.uninstrumented`. Copies released before this shared protocol cannot announce their private scopes or operations, so this guarantee requires compatible updated copies. Separate worker threads and VM realms have separate contexts.

### `Accounting`

The authoritative record of what a scope spent. It is derived from provider/tool settlement, **not** from trace events, so trace level, `captureTraces` and redaction change diagnostics and never the numbers.

```typescript
type Accounting = {
  version: 1;
  currency: 'USD';
  knownCost: number;                 // settled, usable, disjoint charges
  completeness: 'complete' | 'incomplete' | 'unverified';
  reasons: Partial<Record<AccountingReason, number>>;
  usage: AccountingUsage;
  operations: {
    total: number;                   // admitted and opened
    settled: number;                 // terminal with a usable cost, including a known $0
    unknown: number;                 // terminal without one; coverage failures can also make `incomplete`
    denied: number;                  // refused admission; never dispatched
    byKind: Partial<Record<OperationKind, number>>;
  };
  breakdown: { generation: number; judging: number; external: number };
  provenance: Partial<Record<CostProvenance, number>>;
};
```

**Zero is never unknown.** A known $0 settles `complete`. Anything dispatched whose charge could not be established settles `unknown` with a reason, making `completeness: 'incomplete'` and `knownCost` an explicit **lower bound**. A detected incompatible scope also makes the result incomplete, even though its refused operation does not increment `unknown`.

At finalization `operations.total === settled + unknown`. Denied operations are tracked separately and excluded from `total` (an operation refused at the transport check is retracted from it), because refused work contributes nothing anywhere.

| `AccountingReason` | Meaning |
|---|---|
| `unpriced_model` | Usage was reported but no usable cost was (`undefined`, `NaN`, negative, `Infinity`) |
| `usage_missing` | Dispatched, but the terminal outcome carried no usage — a failure, abort or stall |
| `abandoned` | Dispatched and never settled before its scope finalized |
| `external_unreported` | An external operation finished without calling `report.setCost()` |
| `uninstrumented` | A consumer had no accounting scope, or a loaded copy attempted work under an incompatible active scope; the latter is refused before dispatch and marks the scope incomplete without incrementing `operations.unknown` |

| `CostProvenance` | Meaning |
|---|---|
| `provider_reported` | The vendor supplied the USD figure itself (e.g. OpenRouter `usage.cost`) |
| `price_table_estimate` | An Axl/adapter price table was applied to reported usage |
| `adapter_reported` | An adapter supplied a cost without declaring its basis |
| `caller_reported` | `withExternalOperation` / tool / legacy caller value |

`OperationKind` is `'chat' | 'stream' | 'embedding' | 'transcription' | 'tool' | 'external'`. `AccountingUsage` is `{ inputTokens, outputTokens, reasoningTokens, cachedTokens, cacheWriteTokens, audioSeconds }`; `reasoningTokens` / `cachedTokens` / `cacheWriteTokens` are counted once in their own bucket and `inputTokens` is the provider's already-folded prompt count, so cached tokens are **not** re-added to it.

`completeness: 'unverified'` is reserved for readers of artifacts that carry no accounting at all (legacy eval results). A live scope never produces it.

### `AdmissionController`

A synchronous known-spend threshold for one invocation. Attach it to a scope with `trackOutcome(fn, { admission })`.

```typescript
class AdmissionController {
  constructor(options: { limit: number });  // throws AxlError('INVALID_BUDGET') unless finite and >= 0
  readonly limit: number;
  get knownSpend(): number;
  get status(): 'open' | 'closed';
  get closed(): boolean;                    // knownSpend >= limit
  get knownOvershoot(): number;             // max(0, knownSpend - limit)
  admit(): { admitted: true } | { admitted: false; limit: number; knownSpend: number };
  snapshot(): { limit; status; knownSpend; knownOvershoot };
}
```

It closes at `knownSpend >= limit` on a raw float comparison, so a `limit` of `0` admits nothing. Unknown spend is **not** included in `knownSpend` — an unpriced model cannot be enforced against, which is why unknown work also marks the accounting incomplete.

It is a **threshold, not a reservation**: a call admitted before a sibling settles may push known spend past the limit, and `knownOvershoot` reports how far. Never share one controller across unrelated invocations.

Admission is checked at two points: when an operation opens (the provider facade, tool invocations, memory embeds, transcription, external operations), and again at transport dispatch for built-in adapters — see [dispatch admission](./providers.md#dispatch-admission). A refusal throws `AdmissionDeniedError`.

### `AdmissionDeniedError`

`extends AxlError`, `code: 'ADMISSION_DENIED'`, fields `{ limit, knownSpend, operation: { kind, model? } }`.

Raised before the request leaves the process, so it never accompanies a charge. It is **never** wrapped in a `ProviderError` or a `TranscriptionOperationError`, never auto-retried by the transport, and never treated as an abort. The same instance passes every recovery boundary in the workflow context unwrapped and unretried: tool handler retries and failure-to-model conversion, `ctx.ask`'s `validate`, `ctx.verify` (retries, `validate`, and `fallback`), `ctx.budget` (never reported as `budgetExceeded`), and `ctx.spawn` / `ctx.map` / `ctx.race`, which reject with it instead of folding it into a `{ ok: false }` result or `QuorumNotMet`. `ctx.race` and quorum-mode `spawn` / `map` also cancel their remaining branches; default-mode `spawn` / `map` own no cancellation signal, so in-flight siblings run on (and are refused at their next admission check) while `map` starts no further items. It is distinct from `BudgetExceededError`, which is `ctx.budget()`'s own workflow-scoped policy and keeps its existing semantics.

### `externalOperation(descriptor, fn)` / `ctx.withExternalOperation(descriptor, fn)`

Declare paid work Axl cannot observe — a third-party API called from a tool, a vendor SDK, a custom scorer's own model call — so it joins the scope's accounting and its budget.

```typescript
const rows = await ctx.withExternalOperation({ name: 'vendor-search' }, async (report) => {
  report.capture({ request: { query } }); // optional caller JSON evidence
  const res = await vendor.search(query);
  report.capture({ response: { count: res.rows.length } });
  report.setCost(res.billedUsd);       // finite, >= 0; explicit 0 means known-free
  return res.rows;
});
```

Admission is checked **before** `fn` runs. The operation finalizes on return, throw or abort, and a cost reported before a later throw is kept. Not calling `setCost` marks the scope incomplete with reason `external_unreported` — silence is never read as free. A non-finite/negative amount or a second `setCost` throws `AxlError('INVALID_COST_REPORT')`, so an invalid report can neither shrink nor poison a total.

The amount must be **disjoint**: nested `ctx.ask` and other Axl operations account for themselves, and including them double-charges. `setCost(amount, usage?)` also accepts a partial `AccountingUsage`.

When an opt-in request-capture channel and accounting scope are active,
`report.capture({ request?, response? })` adds caller-supplied JSON evidence to
the external operation's `end` journal line. Repeated calls update only the
fields supplied, snapshotting each by value at the call. A cyclic, non-JSON or
throwing-getter payload degrades that record to a stub; it never changes the
operation result, error or charge. The same record bounds and `trace.redact`
policy apply. The `external` record variant has `name`, timing, `outcomeStatus`,
reported `cost`/`usage` and optional projected error; it has no `provider` or
`model`. Cost is absent when unreported, including on a successful return.
Outside a capturing accounting scope `capture()` is a safe no-op.

`externalOperation` is the module-level equivalent for code without a `ctx`. Outside any accounting scope both still run `fn`; `setCost()` validates its argument but records nothing, and `capture()` is a no-op.

### `runtime.trackExecution(fn, options?)`

Throwing compatibility wrapper over [`trackOutcome`](#runtimetrackoutcomefn-options). Returns `{ result, cost, unpriced, accounting, modelTiming?, metadata, traces? }`. `cost` is `accounting.knownCost` and `unpriced` is `accounting.completeness !== 'complete'` (making `cost` a **lower bound**); both are compatibility views over the accounting rail rather than a sum over trace events. `cost` is unchanged wherever the trace sum was already right and higher where that rail lost a charge (a leaf that never settled). **`unpriced` is wider than the trace rail's**: it also flags a call that dispatched and returned neither usage nor a cost — a usage-omitting gateway, a custom adapter returning bare content, a $0 local adapter that does not declare `pricing: { kind: 'zero' }`, or a caught provider failure. `ctx.getBudgetStatus().unpriced` keeps the narrower rule (positive billable work with no price), so the two can disagree about the same run; see [the migration guide](./migration/eval-accounting.md). `metadata` includes `models` (unique model URIs), `modelCallCounts`, `tokens` (input/output/reasoning sums — agent calls only, not embedder tokens), `agentCalls` count, `workflows` (insertion-ordered unique names), and `workflowCallCounts`. Uses `AsyncLocalStorage` for per-call scoping — correct with concurrent calls. Works with both `createContext()` and `execute()` inside `fn`. Model names, call counts, agent tokens, and timing follow the accounting settlement scope across runtimes and compatible ESM/CJS copies; workflow names and captured traces still require events from the runtime whose `trackOutcome` was called.

**`modelTiming`** rolls up [`CallTiming`](#calltiming) at provider settlement per agent call, keyed exactly like `metadata.modelCallCounts`: `Record<model, { calls, queuedMs, retryMs, wireMs, firstTokenMs?, firstTokenCalls? }>`. It is **absent** unless at least one tracked call reported timing, so "no instrumentation" stays distinguishable from "zero milliseconds". `calls` counts only the **successful timed** calls, which can be fewer than that model's `modelCallCounts` entry (a custom provider that returns no `timing`, or a failed call), so divide the sums by `calls`, never by the call count. **Failed calls are excluded**, even though a non-2xx response does carry `timing` on its `agent_call_end` — a rollup that blended answers with failures would describe neither, and a fast 429 would improve a model's apparent latency. Read the events themselves for failure latency. `firstTokenMs` is streaming-only, is summed across just the calls that reported it, and carries its own denominator in `firstTokenCalls` (the two are present or absent together) — dividing it by `calls` would report a first-token latency no call achieved on a model that mixes streamed and non-streamed calls. Sums are per call, so `wireMs` across concurrent calls can exceed the wall clock of `fn`. Under `captureTimingSamples` each bucket also carries `samples: CallTiming[]` — the raw per-call blocks behind the sums, in settlement order, with `samples.length === calls`. Sums can yield a mean but no percentile that describes calls rather than aggregates, so a consumer that needs a real distribution (this is how `axl-eval` builds `summary.modelTiming`) reads `samples` instead. It is a working form, not something to persist per item, and the key is **absent** without the option so "not collected" never reads as "no calls".

**Note on `metadata.tokens`:** narrowly scoped to agent prompt/completion/reasoning tokens. Embedder tokens from semantic memory ops are deliberately not summed in (different pricing, different model). Consumers who want embedder token counts should subscribe to `runtime.on('trace', ...)` and read `data.usage.tokens` on `memory_remember` / `memory_recall` events.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `captureTraces` | `boolean` | `false` | When `true`, collects every `AxlEvent` observed during `fn` and returns it on `result.traces`. On failure, the captured traces are attached to the thrown error as a non-enumerable `axlCapturedTraces` property (eval runners read this side-channel to populate `EvalItem.traces` on failed items). Verbose-mode `agent_call_start.data.messages` snapshots are stripped from captured traces to keep memory bounded |
| `captureTimingSamples` | `boolean` | `false` | When `true`, each `modelTiming` bucket also carries `samples: CallTiming[]`, the raw per-call blocks behind the sums. Opt-in because retaining them is O(timed calls) in memory for the lifetime of `fn`, while the sums alone are O(models) — and only a caller computing a distribution needs them. Off, the `samples` key is absent and the sums are unchanged |

```typescript
const { result, cost, metadata } = await runtime.trackExecution(async () => {
  const ctx = runtime.createContext();
  return ctx.ask(myAgent, 'hello');
});
console.log(`Cost: $${cost}, Models: ${metadata.models.join(', ')}`);

// With per-invocation trace capture:
const { result, traces } = await runtime.trackExecution(
  async () => runtime.execute('my-workflow', input),
  { captureTraces: true }
);
console.log(`${traces.length} trace events captured`);
```

### `runtime.trackCost(fn)`

Convenience wrapper around `trackExecution()` that returns only `{ result, cost, unpriced }` (`unpriced` makes `cost` a lower bound — see `trackExecution`). Use when you don't need metadata.

```typescript
const { result, cost } = await runtime.trackCost(async () => {
  return runtime.execute('my-workflow', input);
});
```

The eval runner and CLI use `trackExecution` internally to capture cost and model metadata for each eval item.

### `runtime.resolveProvider(uri)`

Resolves a `provider:model` URI to `{ provider, model }`.

**Breaking in 0.24:** the returned provider is a **scoped facade**, not the registered instance, so `resolveProvider(uri).provider === registeredInstance` is now `false`. Facade identity is stable per runtime per adapter, so caching a resolution still works. See [the migration guide](./migration/eval-accounting.md).

The facade routes `chat`/`stream` through accounting and budget admission whenever a `trackOutcome` scope is active, and forwards everything else to the adapter: custom properties, accessors, class private-field methods, property writes, capability methods (`inputCapabilities`, `validateInput`, `nativeStructuredOutputSupport`, `realizesPromptCache`, `defaultMaxTokens`, `effortResolution`, `reportsRequestLifecycle`) and ordinary `instanceof`. Exotic reflection — a custom `Symbol.hasInstance`, identity-keyed maps — is not guaranteed. Outside a scope it delegates verbatim, with no admission check and no accounting. A `stream` resolves its scope at the **first `next()`**, not when the generator is built.

---

## Context Primitives

All primitives are available on `ctx` inside workflow handlers.

### `ctx.ask(agent, prompt, options?)`

Invoke an agent. Runs the tool-call loop until the agent produces a final response or hits `maxTurns`.

`prompt` is `ModelInput`: the legacy `string` shorthand or a non-empty ordered
readonly array of `{ type: 'text', text }`, `{ type: 'image', source, label? }`,
and `{ type: 'audio', source, label? }` parts. Exact shapes are in
[Model Input](#model-input); the per-provider transport contract is in
[Multimodal model input](./multimodal-input.md). For
`openrouter:<vendor/model>`, URL, bytes, and base64 images and base64 audio are
passed through without a catalog lookup; the selected OpenRouter model/route
decides modality and composition support. Decoded inline media data is capped at
25 MiB total per logical input before copying/decoding, shared across images and
audio; URL and provider-file contents are not loaded by Axl. The byte ceiling is
exported as `MAX_INLINE_MODEL_INPUT_BYTES`; `inputText(prompt)` returns its
deterministic text projection (media parts are omitted), and
`summarizeModelInput(prompt)` returns the placeholder projection used for
context estimation. Rich evidence survives retries, tool turns, handoffs, and the
selected delegate inside this ask, but is not automatically retained for later
session turns.

```typescript
const answer = await ctx.ask(myAgent, 'What is 2+2?');

// With structured output
const data = await ctx.ask(myAgent, 'Extract the user profile', {
  schema: UserProfile,
  retries: 3,
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `schema` | `ZodType<T>` | — | Validates and parses the response as structured output. On validation failure, retries with accumulating context |
| `schemaPrompt` | `'json-schema' \| 'none' \| { render: string \| (schema) => string }` | `'json-schema'` | How `schema` is rendered into the model-facing prompt. `'none'` appends nothing (schema stays the parse gate; fires a `schema_prompt_none_no_guidance` diagnostic); `{ render }` appends exactly your string/function output. Does NOT affect the `.parse` gate. See [Structured Output](#structured-output) |
| `nativeStructuredOutput` | `boolean` | `false` | Opt into the provider's native `json_schema` path, deriving the provider schema from the same `schema` (no second, contradictable schema). Only when a `schema` is set and no tools. Providers that can't honor it downgrade/ignore it and a `native_output_unsupported` diagnostic warns; the call proceeds. See [Structured Output](#structured-output) |
| `retries` | `number` | `3` | Number of schema validation retries |
| `validate` | `OutputValidator<T>` | — | Post-schema business rule validation. Receives the parsed typed object. Only runs when `schema` is set. See [Validate](#validate) |
| `validateRetries` | `number` | `2` | Maximum retries for `validate` failures |
| `retryFeedback` | `RetryFeedbackHook` | — | Rewrite (or abort) the corrective turn the model sees when the guardrail, schema, or validate gate rejects an attempt. See [Custom retry feedback](#custom-retry-feedback) |
| `metadata` | `Record<string, unknown>` | — | Merged with workflow metadata and passed to dynamic `model`/`system` selector functions |
| `temperature` | `number` | agent config | Override sampling temperature for this call |
| `maxTokens` | `number` | agent config, else the same default | Override max tokens for this call |
| `effort` | `Effort` | agent config | Override effort level for this call |
| `thinkingBudget` | `number` | agent config | Override thinking budget for this call |
| `promptCache` | `boolean` | agent config | Override prompt caching of the stable prefix for this call |
| `includeThoughts` | `boolean` | agent config | Override includeThoughts for this call |
| `toolChoice` | `'auto' \| 'none' \| 'required' \| { type: 'function', function: { name } }` | agent config | Override tool choice for this call |
| `stop` | `string[]` | agent config | Override stop sequences for this call |
| `providerOptions` | `Record<string, unknown>` | agent config | Override provider-specific options for this call. Shallow-merged; see [caveat](providers.md#provideroptions) |
| `timeout` | `string` | agent config → `defaults.timeout` → `'60s'` | Override the graceful work budget. The active turn always finishes. Details: [Ask deadlines](#ask-deadlines-cancellation-and-stalled-requests). |
| `stallTimeout` | `string` | agent config → `defaults.stallTimeout` → unset | Opt-in hard limit for a provider request that makes no progress. Streaming resets the idle clock on every chunk; non-streaming uses a dispatch-to-completion limit. |
| `signal` | `AbortSignal` | — | Per-ask hard cancellation/deadline. Composed with the context/branch signal; first abort wins and nested asks inherit it. |

**Precedence:** For `timeout` and `stallTimeout`, per-call `AskOptions` > agent-level
`AgentConfig` > `defaults` config > built-in (`'60s'` / unset). Other options use the
applicable per-call, agent, and internal defaults.

**Returns:** `Promise<T>` — parsed output if `schema` is provided, otherwise `string`.

**Retry mechanics:** All output retries (guardrail, schema, validate) use **accumulating context** — the LLM's failed response is appended as an assistant message, followed by a **user** message explaining the error (a user turn, not a system message: providers hoist system messages out of the conversation, which would leave the request ending on the rejected attempt). On subsequent retries, the LLM sees all prior failed attempts, giving it increasing context for self-correction. Failed responses are **not** persisted to session history; only the final successful response is recorded. Supply `retryFeedback` to write that user message yourself, or to stop retrying — see [Custom retry feedback](#custom-retry-feedback). See the [Output Pipeline](#output-pipeline) for the full gate-by-gate flow.

**Cancellation and admission inside `validate`:** a validator that throws `AdmissionDeniedError`, or throws after this ask's signal (context, branch, or per-ask `signal`) was aborted, is not a validation failure: the error propagates as-is, without a corrective turn or a `ValidationError`.

**Streaming + validate:** As of 0.16.0, `validate` and token streaming (via `runtime.stream()`) coexist — validate runs against the buffered response after streaming completes. (Pre-0.16.0 this combination threw `INVALID_CONFIG`.) For structured output, the typed result is still only available after the full response arrives.

#### Ask deadlines, cancellation, and stalled requests

These controls deliberately cover different failure modes:

| Need | Use | Behavior |
|---|---|---|
| Let active work finish but stop more turns | `timeout` | Graceful 60-second default. Cumulative across turns and retries, checked before each new provider turn; never interrupts the active turn. What counts is listed below. |
| Stop a stuck provider request | `stallTimeout` | Opt-in. On streams, aborts after an idle gap with no chunk (every chunk resets it); on non-stream calls, aborts if dispatch-to-completion exceeds it. It covers provider work only, never tools or `awaitHuman`. Start with `'120s'` unless your provider/model evidence supports a different idle window; this is guidance, not an SDK default. |
| Enforce a strict wall-clock SLA or cancel now | `signal` | Hard-aborts an in-flight request and discards any partial response. Use `AbortSignal.timeout()` for a deadline. |

**What `timeout` counts.** The budget measures work, not waiting on Axl itself:

| Counts against the budget | Does not count |
|---|---|
| Provider service time, including streamed content | Waiting in Axl's rate governor: queue, spacing, adaptive pacing, and 429 pauses |
| Tool execution and schema / validate / guardrail retries | Waiting in `awaitHuman` |
| Transport retries and backoff for 503 / 529 / network errors | |

The ask's graceful timer starts after context projection, including any summary call. Waits
during that preparation cannot reduce the budget charged to later turns.

An excluded wait is excluded for the ask doing the waiting and for every ask enclosing it, so a
parent is not charged while a nested ask inside its tool sits in the queue. Sibling asks never
share credit. Only waits Axl performs itself are excluded: a custom adapter's own queue counts
unless it goes through `fetchWithRetry`, and the `queuedMs` a provider reports is diagnostic only.

Neither `timeout` nor `stallTimeout` interrupts an active 429 pause, limiter queue, or
transport backoff, so a single provider turn can outlast either value. `RateLimitConfig.acquireTimeoutMs`
separately bounds the initial queue wait; an ask or context `signal` caps the whole wall-clock wait.

```typescript
// One interactive request must not outlive the HTTP request budget.
const answer = await ctx.ask(supportAgent, question, {
  signal: AbortSignal.timeout(15_000),
});
```

For long-running work where progress matters more than total duration:

```typescript
import { StallTimeoutError } from '@axlsdk/axl';

try {
  const report = await ctx.ask(researchAgent, topic, {
    stallTimeout: '120s',
  });
} catch (error) {
  if (error instanceof StallTimeoutError) {
    console.warn('Provider stopped progressing; retry or fail over.');
  } else {
    throw error; // Includes the exact caller-owned abort reason.
  }
}
```

`signal` is composed with a context or branch signal without mutating either scope: the
first signal to abort supplies its exact `reason`, sibling asks on the same context remain
unaffected, and asks nested through an agent tool inherit the ask signal. A pre-aborted signal
prevents dispatch. External abort reasons are rethrown unchanged; they are not rewritten as
Axl timeout errors.

The runtime settles hard cancellation and stalls even if custom provider work ignores its signal.
Such non-cooperative work may still finish or be billed after the ask's terminal events, so its
late usage cannot be included in the already-emitted ask/budget totals. A dispatched stalled
call therefore marks its `agent_call_end` and owning `ask_end` as `unpriced`, making cost and
budget totals explicit lower bounds.

##### Advanced provider timing

Built-in adapters arm the stall timer only when a transport attempt is actually dispatched,
reset it for every streamed chunk (including
non-text chunks), and disarm it during Axl retry backoff; an opt-in rate-limiter queue is not
treated as a provider stall. A custom `Provider` that does not report dispatch lifecycle uses
the conservative provider-method-entry fallback. Custom providers must forward
`ChatOptions.signal` to their transport; provider-side usage controls remain the backstop for
abandoned work. Stall durations above the platform timer maximum (`2147483647ms`, about 24.8
days) are rejected before dispatch.

---

### `ctx.transcribe(request)`

Transcribe one finite recorded-audio source through the separate transcription
registry. This is not an agent invocation: it neither changes session history
nor makes a chat-provider call or fallback. Pass `Transcript.text` explicitly
to `ctx.ask()` when a normal text agent should analyze it.

| Field | Type | Description |
| --- | --- | --- |
| `model` | `string` | Required `provider:model` transcription URI. Built-ins accept `openai-transcription:gpt-transcribe`, `gemini-transcription:gemini-transcribe-1` (or `gemini-3.5-transcribe`), or any nonblank `openrouter-transcription:<vendor/model>` URI; registered custom adapters define their own models. OpenRouter endpoint/model compatibility is decided upstream. |
| `audio` | `RecordedAudioSource` | Required `{ type: 'bytes', data, mediaType }`, `{ type: 'base64', data, mediaType }`, or matching `{ type: 'provider-file', provider, reference, mediaType? }`. Inline decoded data is capped at 25 MiB before copying/decoding. No URL, path, stream, or realtime source. |
| `language` | `string` | Optional provider-supported language hint. |
| `timestamps` | `'segment' \| 'word'` | Optional; validated against the exact adapter capability. |
| `diarization` | `boolean` | Optional; validated against the exact adapter capability. |
| `providerOptions` | `Record<string, unknown>` | Provider-specific escape hatch. Built-ins accept only their documented keys; registered custom adapters define and validate their own options. |

Returns `Promise<Transcript>`. `Transcript` has required `text`; optional
`detectedLanguages`, timestamped `segments`/`words`, `usage`, `pricingStatus`,
and opaque `providerMetadata`. Provider-reported cost is canonical. A duration
or token-bearing response without usable pricing is `unpriced`, never silently
priced at zero. See [Multimodal model input](./multimodal-input.md) for exact
capabilities, Gemini temporary-file retention, and source rules.

---

### `ctx.delegate(agents, prompt, options?)`

Select the best agent from a list of candidates and invoke it. Creates a temporary router agent that uses handoffs to pick the right specialist.

**Parameters:**
| Parameter | Type | Description |
|-----------|------|-------------|
| `agents` | `Agent[]` | Candidate agents to choose from (at least 1) |
| `prompt` | `ModelInput` | Ordered evidence to route and process; the router receives full evidence by default |
| `options.schema` | `z.ZodType<T>` | Zod schema for structured output from the selected agent |
| `options.routerModel` | `string` | Model URI for the internal router (default: first candidate's model) |
| `options.metadata` | `Record<string, unknown>` | Additional metadata passed to router and selected agent |
| `options.retries` | `number` | Retries for structured output validation |
| `options.validate` | `OutputValidator<T>` | Post-schema business rule validation. Forwarded to the final `ctx.ask()` call |
| `options.validateRetries` | `number` | Maximum retries for validate failures (default: 2) |
| `options.retryFeedback` | `RetryFeedbackHook` | Custom gate-retry feedback. Forwarded to the final `ctx.ask()` call on both the single-candidate and the routed path. See [Custom retry feedback](#custom-retry-feedback) |
| `options.routerInput` | `'full' \| 'text'` | `'full'` (default) routes ordered evidence; `'text'` routes `inputText(prompt)` only — a media-only input has no text projection and throws `InvalidModelInputError` |

**Returns:** `Promise<T>` — the selected agent's response.

**Behavior:**
- With 1 agent: calls `ctx.ask()` directly (no routing overhead)
- With 2+ agents: creates a temporary router agent with `temperature: 0` and `maxTurns: 2` that hands off to the best candidate
- Emits a `delegate` trace event with candidate names and router model

**Example:**
```typescript
const result = await ctx.delegate(
  [billingAgent, shippingAgent, generalAgent],
  customerMessage,
);
```

**With structured output:**
```typescript
const result = await ctx.delegate(
  [billingAgent, shippingAgent],
  customerMessage,
  {
    schema: z.object({ answer: z.string(), category: z.string() }),
    routerModel: 'openai-responses:gpt-6-luna',
  },
);
```

---

### `ctx.spawn(n, fn, options?)`

Run N concurrent tasks in parallel.

```typescript
// Wait for all 3
const results = await ctx.spawn(3, (i) => ctx.ask(agent, prompts[i]));

// Wait for 2 of 3, cancel the rest
const results = await ctx.spawn(3, (i) => ctx.ask(agent, prompts[i]), { quorum: 2 });
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `quorum` | `number` | — | Resolve as soon as this many tasks succeed. Remaining tasks are cancelled via `AbortController`. Throws `QuorumNotMet` if fewer than `quorum` succeed |

**Returns:** `Promise<Result<T>[]>` where `Result<T>` is `{ ok: true, value: T } | { ok: false, error: string }`.

**Rejects** (instead of recording `{ ok: false }`) when a task throws `AdmissionDeniedError` or `EventStreamOverflowError`, or when a task fails after the scope the spawn runs in (the workflow, an enclosing `hard_stop` budget, race, or quorum) was aborted. The promise rejects with that task's error; with `quorum`, the remaining tasks are cancelled. Tasks cancelled by the spawn's own quorum are still not failures.

---

### `ctx.vote(results, options)`

Pick a winner from an array of `Result<T>` values. All built-in strategies are deterministic — no LLM involved. Use `scorer` or `reducer` for async/LLM-based judging.

```typescript
const winner = await ctx.vote(results, { strategy: 'majority', key: 'answer' });
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `strategy` | `VoteStrategy` | **required** | See strategy table below |
| `key` | `string` | — | Field name to compare when results are objects |
| `scorer` | `(value: T) => number \| Promise<number>` | — | Score each candidate. **Only works with `highest` and `lowest`** |
| `reducer` | `(values: T[]) => T \| Promise<T>` | — | Custom aggregation function. **Only works with `custom`** |

#### Vote Strategies

| Strategy | Description | Compatible options |
|----------|-------------|-------------------|
| `'majority'` | Picks the value that appeared most often | `key` |
| `'unanimous'` | Returns the value if all agree; throws `NoConsensus` if they differ | `key` |
| `'highest'` | Picks the candidate with the highest numeric value | `key` or `scorer` |
| `'lowest'` | Picks the candidate with the lowest numeric value | `key` or `scorer` |
| `'mean'` | Computes the arithmetic mean | Values must be numbers |
| `'median'` | Computes the median | Values must be numbers |
| `'custom'` | Delegates to your `reducer` function | `reducer` |

**Throws:** `NoConsensus` if no successful results, if `unanimous` values differ, or if an invalid strategy/option combination is used.

---

### `ctx.verify(fn, schema, options?)`

Retry-until-valid loop with schema and business rule validation. Calls `fn`, validates the result against `schema` (and optionally `validate`). On failure, calls `fn` again with a retry context describing what went wrong.

Use `ctx.verify()` to validate and retry any async operation — API calls, data transformations, multi-step pipelines — or to wrap `ctx.ask()` as a programmatic repair fallback when the LLM can't satisfy business rules on its own:

```typescript
const OrderSchema = z.object({
  items: z.array(z.object({ sku: z.string(), qty: z.number() })),
  shipping: z.enum(['standard', 'express']),
});

const orderValidator = (order: z.infer<typeof OrderSchema>) => {
  if (order.items.some(i => i.qty <= 0)) {
    return { valid: false, reason: 'All quantities must be positive' } as const;
  }
  return { valid: true } as const;
};

// ctx.ask() retries internally (schema: 3, validate: 2 by default).
// If it still fails, ctx.verify() catches the error and provides retry.parsed.
const order = await ctx.verify(
  async (retry) => {
    if (retry?.parsed) {
      // LLM couldn't get it right — repair programmatically
      return { ...retry.parsed, items: retry.parsed.items.filter(i => i.qty > 0) };
    }
    return ctx.ask(extractAgent, 'Extract the order from this email', {
      schema: OrderSchema,
      validate: orderValidator,
    });
  },
  OrderSchema,
  { retries: 1, validate: orderValidator },
);
```

**`fn` signature:** `(retry?: VerifyRetry<T>) => Promise<unknown>`

On the first call, `retry` is `undefined`. On retries, it contains:

| Field | Type | Description |
|-------|------|-------------|
| `retry.error` | `string` | Error message from the failed attempt |
| `retry.output` | `unknown` | Raw return value from the previous `fn` call |
| `retry.parsed` | `T \| undefined` | Schema-parsed object — **only present when schema passed but validate failed**. Safe to modify and return. Absent on schema failures |

See [Validated Data Extraction](use-cases.md#validated-data-extraction) for more patterns including API data repair and non-LLM use cases.

**Error extraction from `fn()` throws:** When `fn()` throws instead of returning, `verify` inspects the error and extracts structured output so the next retry has data to work with. Since `fn()` never returned a value, `retry.output` would normally be `undefined` — but `verify` recovers it from the error's `lastOutput` property:

- **`ValidationError`** (e.g., `ctx.ask()` with `validate` exhausted its retries): `retry.parsed` and `retry.output` are both populated from `err.lastOutput` — the schema-valid, parsed object that passed schema but failed business rules. Use `retry?.parsed` to repair it programmatically.
- **`VerifyError`** (e.g., `ctx.ask()` with `schema` exhausted its retries, or nested `ctx.verify()`): `retry.output` is populated from `err.lastOutput` — the raw LLM response string that failed schema parsing. `retry.parsed` remains `undefined` since the output couldn't be parsed.
- **Other errors**: `retry.output` and `retry.parsed` are both `undefined` (no structured output to extract).

| Option | Type | Default | Description |
|-------|------|---------|-------------|
| `retries` | `number` | `3` | Maximum retry attempts |
| `fallback` | `T` | — | Return this value instead of throwing when retries are exhausted |
| `validate` | `OutputValidator<T>` | — | Post-schema business rule validation. Runs after schema parse succeeds |

**Throws:** `VerifyError` (schema failure) or `ValidationError` (validate failure) if retries exhausted and no fallback provided. When `fn()` throws a `VerifyError` or `ValidationError`, `verify` re-throws the original error (not a new wrapper) after retries are exhausted.

**Stops are not retried:** retries and `fallback` recover from bad output only. `verify` rethrows immediately — unwrapped, without another attempt, and never substituting `fallback` — when:

- `fn` or `validate` throws `AdmissionDeniedError` (or `EventStreamOverflowError`);
- the scope `verify` runs in (the workflow signal, an enclosing `hard_stop` budget, race, or quorum branch) is aborted. The error `fn` or `validate` threw is rethrown as-is; if an attempt was merely invalid, the signal's abort reason is thrown. Inside a `hard_stop` budget this lets the budget report `{ value: null, budgetExceeded: true }` rather than the fallback.

An ask's own `timeout` / `stallTimeout` failure is a per-call failure, not a cancelled scope, so it is still retried. An interrupted `verify` emits no `verify` trace event — it reached no pass/fail outcome.

**Retry mechanics:** `ctx.verify()` is **not** conversation-aware. It is a plain loop that calls your function, validates the return value (schema then validate), and on failure passes a `VerifyRetry` context to your next call. What you do with that context is entirely up to you — `ctx.verify()` does not modify any LLM conversation or session history. This makes it suitable for retrying any async operation, not just LLM calls.

---

### `ctx.budget(options, fn)`

Cost-bounded execution. Tracks LLM spend inside `fn` and enforces the limit based on the `onExceed` policy.

```typescript
const result = await ctx.budget({ cost: '$5.00', onExceed: 'hard_stop' }, async () => {
  return await ctx.ask(agent, prompt);
});

if (result.budgetExceeded) {
  console.log(`Spent $${result.totalCost}, budget exceeded`);
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `cost` | `string` | **required** | Dollar amount (e.g., `'$5.00'`, `'$0.50'`) |
| `onExceed` | `'finish_and_stop' \| 'hard_stop' \| 'warn'` | `'finish_and_stop'` | See policies below |

#### `onExceed` Policies

| Policy | Behavior |
|--------|----------|
| `'finish_and_stop'` | Let the current LLM call finish, then prevent further calls. The function completes normally with whatever result is available |
| `'hard_stop'` | Abort immediately via `AbortController`. The current LLM call is cancelled mid-flight. Returns `{ value: null, budgetExceeded: true }` |
| `'warn'` | Log a warning but allow execution to continue past the budget |

**Returns:** `BudgetResult<T>`: `{ value: T | null, budgetExceeded: boolean, totalCost: number, unpriced: boolean }`

- **`unpriced`** — `true` when the block included work with unknown cost, such as an unpriced model or a dispatched stalled call abandoned without usage. `totalCost` is then a **lower bound** (the unknown component is omitted). The same condition is readable mid-block via [`ctx.getBudgetStatus().unpriced`](#ctxgetbudgetstatus), and Axl logs a one-time `console.warn` per budget block when it happens.
- ⚠️ **`unpriced` is observability only — cost limits / `hard_stop` are NOT enforced on unknown spend.** The enforcement rail never sees that cost, so a `hard_stop` budget does **not** govern unpriced models (e.g. Bedrock, self-hosted) or abandoned non-cooperative work. Treat `unpriced: true` as "this limit could not be enforced for part of this block."

**Only its own stop is `budgetExceeded`.** The block returns `{ value: null, budgetExceeded: true }` when `fn` fails because this budget was exceeded (including its own `hard_stop` abort). It rejects with the original error instead when:

- `fn` throws `AdmissionDeniedError` (or `EventStreamOverflowError`) — even if the budget is also exceeded, the run-level stop keeps its identity;
- the scope the budget runs in (the workflow signal, an enclosing race/quorum branch, or an outer `hard_stop` budget) was aborted — a caller cancellation is not reported as budget exhaustion.

**Nesting:** Budget blocks can be nested. Inner budgets roll their costs — **and their `unpriced` lower-bound flag** — up to the parent.

#### `ctx.getBudgetStatus()`

Returns the live status of the active budget block, or `null` outside any block: `{ spent: number, limit: number, remaining: number, unpriced: boolean }`. `unpriced` mirrors `BudgetResult.unpriced`; when `true`, `spent` is a lower bound and `remaining` an upper bound (see the enforcement caveat above).

### `ctx.totalCost`

Read-only getter returning the total cost accumulated by agent calls in this context. Inside a `ctx.budget()` block, returns only that block's accumulated cost; after the block completes, the nested cost is rolled up into the parent total.

> **Unknown cost → lower bound.** A call to an unpriced model (pricing-table miss / a provider that reports no per-call cost), or a dispatched stalled call abandoned without usage, contributes no numeric cost — so `ctx.totalCost` (and `ExecutionInfo.totalCost`, `ctx.budget()` accounting) may **understate** total spend. Detect it via: `ExecutionInfo.unpriced` (the execution-level aggregate from `runtime.execute()` / `getExecutions()`), `runtime.trackExecution().unpriced`, the owning `ask_end.unpriced`, `BudgetResult.unpriced` / `ctx.getBudgetStatus().unpriced` for a `ctx.budget()` block, and the Studio Cost Dashboard's `CostData.unpricedCalls`. Because the unknown component is invisible to the budget rail, a `ctx.budget()` cost limit / `hard_stop` **cannot enforce on unknown spend** — it only reports it.

```typescript
const ctx = runtime.createContext();
await ctx.ask(agent, 'hello');
console.log(ctx.totalCost); // e.g. 0.05
```

---

### `ctx.events`

Lazy `AxlEventBus` exposing every `AxlEvent` emitted by this context (and its child contexts — agent-as-tool nested asks bubble up). Same `AsyncIterable<AxlEvent>` + `EventEmitter` shape as `AxlStream`, with the same curated views.

```typescript
// Schemas + agents the example uses — declared so the snippet is
// self-contained.
const outlineSchema = z.object({ outline: z.array(z.string()) });
const draftSchema = z.object({ draft: z.string() });
const planner = agent({ model: 'openai-responses:gpt-6-sol', system: 'Plan an outline.' });
const writer = agent({ model: 'openai-responses:gpt-6-sol', system: 'Write the draft.' });

const wf = workflow({
  name: 'two-step',
  input: z.object({ topic: z.string() }),
  handler: async (ctx) => {
    // Allocate the bus first — `ctx.events` is a lazy getter; the
    // streaming code path inside ctx.ask() only activates when an
    // observer was present at the time the ask started. Touching the
    // getter synchronously here wires every ask in this handler.
    // (The IIFE pattern alone is correct, since `for await
    // (...ctx.events.partialObjects)` evaluates the getter
    // synchronously before the first await — but the explicit
    // `const events = ctx.events;` is unambiguous and survives
    // refactors that move the iterator setup into a helper.)
    const events = ctx.events;
    void (async () => {
      for await (const partial of events.partialObjects) {
        // partial: { askId, agent?, object, attempt }
        console.log(
          `[ask ${partial.askId} attempt ${partial.attempt}]`,
          partial.object,
        );
      }
    })().catch((err) => ctx.log('observer.failed', { error: String(err) }));

    const outline = await ctx.ask(planner, ctx.input.topic, { schema: outlineSchema });
    // ctx.ask's second arg is a string prompt — serialize the
    // structured outline for the next agent.
    const draft = await ctx.ask(writer, JSON.stringify(outline), { schema: draftSchema });
    return draft;
  },
});
```

| Member | Type | Description |
|--------|------|-------------|
| `[Symbol.asyncIterator]` | `AsyncIterator<AxlEvent>` | Iterate every event in emission order via `for await` |
| `.text` | `AsyncIterable<string>` | Root-only token chunks (chat-bubble view) |
| `.lifecycle` | `AsyncIterable<AxlEvent>` | Structural events only — `ask_*`, `agent_call_*`, `tool_call_*` (including `tool_call_rejected`), `tool_approval`, `handoff_start`, `handoff_return`, `delegate`, `pipeline`, `verify`, `schema_diagnostic`, `provider_diagnostic`, `workflow_*`, `checkpoint_save`, `checkpoint_replay`, `await_human`, `await_human_resolved`. Skips per-token chatter and progressive `partial_object` emissions. Identical to `AxlStream.lifecycle` (single source of truth: `LIFECYCLE_TYPES` in `event-stream.ts`) |
| `.textByAsk` | `AsyncIterable<{ askId, agent?, text }>` | Per-ask token chunks for split-pane UIs |
| `.partialObjects` | `AsyncIterable<CoalescedPartialObject>` (`{ askId, agent?, object, attempt }`) | **Coalescing view** — yields the latest `partial_object` payload per `askId`. `attempt` is the 1-indexed attempt number; on schema/validate/guardrail retry, the runtime emits `pipeline(failed)` and the view drops any undrained pending value for the affected ask, so attempt-N snapshots cannot leak across the retry boundary. Listener-based: does NOT race with the main iterator; running both concurrently each receive every event. Memory bounded by `O(active asks)`, not `O(events emitted)` |
| `.stringStream(opts?)` | `AsyncIterable<StringStreamEvent>` (`{ askId, agent?, path, delta, accumulated, attempt }`) | **Streaming view** over `string_delta` events with optional `{ path?, askId? }` filters. `delta` contains all new chars for that ask/path since this subscriber's previous yield (slow subscribers may receive several provider chunks coalesced); `accumulated` is canonical text-so-far. Late subscribers seed through the same bounded queue. Listener-based: does NOT race with the main iterator. Each subscriber is bounded by `EventStreamOptions`: pending updates coalesce per ask/path, and distinct fields use the configured overflow policy. Per-ask state clears on `pipeline(failed)` and `ask_end` |
| `.observationStatus` | `ObservationStatus` | Machine-readable completeness across this bus's bounded iterable views, including each `stringStream()` subscriber. `{ complete: false, reason: 'queue_overflow', droppedEvents }` counts dropped deliveries under either overflow policy; `{ complete: true }` otherwise. EventEmitter listener delivery is independent |
| `.on(type, handler)` / `.off(type, handler)` | `(this)` | Subscribe/unsubscribe per AxlEvent type. Names outside `AxlEventType` are silently ignored on `AxlEventBus` (the bus emits no other names). On `AxlStream`, non-AxlEvent names like `'close'`, `'data'`, `'end'`, `'error'`, `'pause'`, `'resume'`, `'readable'` fall through to the underlying Node `Readable` — those work as standard Node stream events |
| `.isFinished` | `boolean` | Whether the bus has been finalized (auto-set on `workflow_end` / `error`) |

**Lifecycle:**

- The bus is allocated lazily on first `ctx.events` access. Contexts that never observe pay zero overhead.
- Auto-terminates when `emitEvent` fires `workflow_end` or `error`. Iterators resolve with `done: true`.
- For ad-hoc `runtime.createContext()` flows that never run a workflow, call `ctx.disposeEvents()` to terminate iterators manually.
- Child contexts (created via `ctx.createChildContext()`, used internally by the agent-as-tool pattern) share the parent's bus through a mutable slot, so a late subscription on the parent still receives events from a child that already exists.

**Subscribe early.** The streaming code path inside `ctx.ask()` only activates when an observer is present at the time the ask starts. If you allocate `ctx.events` AFTER a `ctx.ask()` has begun, that in-flight ask will not stream `token` / `partial_object` events at all (the agent loop went through the non-streaming `provider.chat` code path). Subsequent asks (started after the bus exists) stream normally — the gate is re-checked per ask. Subscribe at the top of the workflow handler — `const events = ctx.events;` on the first line is the unambiguous pattern.

The bus's iterator queue retains events emitted before any consumer iterates, so a late `for await (const e of ctx.events)` will still drain whatever is already queued. The `partialObjects` view additionally seeds from a per-bus `latestPartialByAsk` map at subscription time, so a late subscriber may see the latest coalesced state from earlier in the run. **Neither mechanism rescues you from the streaming-gate behavior** — for full token/partial fidelity, allocate the bus before the first ask.

**Cost rollup — pick one channel.** `event.cost` flows on `agent_call_end`, `tool_call_end`, `memory_remember`, `memory_recall` (cost-bearing leaves) and on `ask_end` (per-ask rollup excluding nested asks). Naive `total += event.cost` from `ctx.events` PLUS `runtime.on('trace', …)` double-counts because the same events fan out to both. Use `eventCostContribution(event)` from `@axlsdk/axl` (skips `ask_end` rollups), or read pre-aggregated `ctx.totalCost`. The four observation channels — `ctx.events`, `runtime.stream()`, `runtime.on('trace', …)`, `runtime.execute()` final result — are alternatives, not additive.

**Handler exceptions still terminate the bus.** When a workflow handler throws, the runtime emits a terminal `error` event and finishes the bus, so `for await (const e of ctx.events)` resolves cleanly with `done: true`. You don't need defensive `try/finally` around the observer iteration; the thrown error is independently rejected on the `runtime.execute()` / `runtime.stream()` promise.

**Agent-as-tool nested asks bubble up.** Tool handlers receive `(input, ctx)` where `ctx` is a child `WorkflowContext` that shares the parent's bus through a mutable slot. Partials emitted from `ctx.ask()` calls inside a tool handler surface on the OUTER workflow's `ctx.events.partialObjects` iterator, scoped via `askId`/`parentAskId`/`depth`. Filter on `event.depth >= 1` to isolate nested-ask events.

#### `EventStreamOptions`

Configures the iterator-queue cap and overflow policy on `ctx.events` and on the `AxlStream` returned by `runtime.stream()`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `maxQueued` | `number` | `10_000` | Soft cap on events buffered while waiting for a consumer, including distinct pending fields in each listener-based `stringStream()` subscriber. Terminal events (`done`, `error`, `workflow_end`) are exempt from the main queue. Set to `Infinity` to disable |
| `onOverflow` | `'drop-oldest-non-terminal' \| 'throw'` | `'drop-oldest-non-terminal'` | Policy on cap exceeded. `'drop-oldest-non-terminal'` drops the oldest non-terminal event and emits a one-shot `console.warn` per bus instance. `'throw'` throws an `EventStreamOverflowError` at the producer call site — **this will fail the active workflow** (the throw unwinds the agent loop and the runtime promise rejects with the typed error; catch via `instanceof EventStreamOverflowError`). Note: on `runtime.execute()` (no `AxlStream`), the throw only fires if the handler allocated `ctx.events` and that bus saturates. On `runtime.stream()`, the wire-side `AxlStream` bus always applies the policy. Use only in tests / strict environments |

**Behavior change in this release.** Existing `AxlStream` consumers on 0.x gain the cap automatically. If your workflow somehow relied on unbounded queueing, opt out via `events: { maxQueued: Infinity }`.

### `ctx.disposeEvents()`

Manually finish the `ctx.events` bus, terminating any active iterators with `done: true`, and remove the constructor-registered abort listener so a long-lived `signal` reused across many ad-hoc contexts doesn't accumulate listeners. Idempotent.

**Prefer signal-based auto-dispose** for ad-hoc contexts — `runtime.createContext({ signal })` auto-finishes the bus when the signal aborts, which composes naturally with `AbortSignal.timeout(...)`, user cancellation, and budget hard-stops. `disposeEvents()` is the explicit fallback for flows where you can't pin a signal — e.g., a one-shot context iterated from a script:

```typescript
const ctx = runtime.createContext();
const observer = (async () => {
  for await (const e of ctx.events) console.log(e.type);
})();
await ctx.ask(myAgent, 'hello');
ctx.disposeEvents();  // tell the observer to stop iterating
await observer;
```

Workflow-driven contexts (`runtime.execute` / `runtime.stream`) terminate automatically — `emitEvent` finishes the bus on `workflow_end` / `error`. Don't need `disposeEvents()` there.

---

### `ctx.race(fns, options?)`

Run multiple functions in parallel, return the first successful result. Remaining functions are cancelled.

```typescript
const fastest = await ctx.race([
  () => ctx.ask(fastAgent, question),
  () => ctx.ask(smartAgent, question),
], { schema: AnswerSchema });
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `schema` | `ZodType` | — | Validate each result. Invalid results are discarded and the race continues until a valid result is produced |
| `validate` | `OutputValidator<T>` | — | Post-schema business rule validation. Results that fail are discarded like schema failures. Requires `schema` |

**Returns:** `Promise<T>` — the first valid result.

**Rejects** with a branch's error — cancelling the other branches — when a branch or `validate` throws `AdmissionDeniedError` or `EventStreamOverflowError`, or when a branch fails after the scope the race runs in was aborted. Branches cancelled because another branch won are still ignored.

---

### `ctx.parallel(fns)`

Run independent tasks concurrently. Unlike `race`, waits for all to complete.

```typescript
const [users, orders] = await ctx.parallel([
  () => ctx.ask(agentA, 'fetch users'),
  () => ctx.ask(agentB, 'fetch orders'),
]);
```

No options. Returns a tuple of results matching the input array.

---

### `ctx.map(items, fn, options?)`

Map over an array with bounded concurrency. Like `Array.map()` but with parallel workers and optional quorum.

```typescript
const results = await ctx.map(reviews, async (review) => {
  return await ctx.ask(analyst, review, { schema: SentimentScore });
}, { concurrency: 10, quorum: 150 });
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `concurrency` | `number` | `5` | Maximum number of concurrent workers |
| `quorum` | `number` | — | Resolve when this many items succeed. Remaining work is cancelled. Throws `QuorumNotMet` if not met |

**Returns:** `Promise<Result<U>[]>` — results in the same order as `items`. Some may be `{ ok: false }` if they errored.

**Rejects** (instead of recording `{ ok: false }`) when an item throws `AdmissionDeniedError` or `EventStreamOverflowError`, or when an item fails after the scope the map runs in was aborted. No further items start, and with `quorum` the in-flight items are cancelled. Items cancelled by the map's own quorum are still not failures.

---

### `ctx.awaitHuman(options)`

Suspend the workflow and wait for a human decision. The pending request is
persisted for operator visibility, but the continuation is owned by the current
runtime process. A request left after process loss cannot be resolved through
Axl; use an application-owned durable command/idempotency protocol for that
case (see Security > Approval Gates).

```typescript
const decision = await ctx.awaitHuman({
  channel: 'manager_approval',
  prompt: `Refund of $${amount} requires approval`,
  metadata: { orderId, amount },
});

if (decision.approved) {
  // proceed
} else {
  console.log(`Denied: ${decision.reason}`);
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `channel` | `string` | **required** | Channel name for routing decisions in your host app |
| `prompt` | `string` | **required** | Human-readable description of what needs approval |
| `metadata` | `Record<string, unknown>` | — | Arbitrary data attached to the decision (e.g., order ID, amount) |

**Returns:** `HumanDecision`:
- `{ approved: true, data?: string }` — approved, with optional response data
- `{ approved: false, reason?: string }` — denied, with optional reason

Untyped input is validated at this boundary. `approved` must be an own boolean
data property on a plain object; approval may carry only optional string `data`,
and denial may carry only optional string `reason`. Arrays, accessors, symbol or
unknown keys (including non-enumerable keys), truthy non-booleans, and
contradictory branch fields fail with `AxlError` code
`INVALID_HUMAN_DECISION` before the pending request is mutated.

**Resolution:** The host app resolves decisions via `runtime.getPendingDecisions()` and `runtime.resolveDecision(executionId, decision)`. See [Security > Approval Gates](./security.md#approval-gates).

**Cancellation:** If the execution is aborted while suspended at `awaitHuman` — via `runtime.abort(id)`, `runtime.deleteExecution(id)`, an external `options.signal`, or a budget hard-stop — the awaitHuman Promise rejects with the signal's exact `reason` and the workflow unwinds. SDK-initiated aborts use the platform's default `AbortError`; a caller-supplied reason is not rewritten. The request becomes non-resolvable immediately; its cleanup record remains discoverable until persisted compensation finishes so a later total delete can join the barrier before sweeping the store. If compensation fails, the original error retains a non-enumerable `cleanupError`, the durable request remains visible for retry or total deletion, and the runtime emits `decision_cleanup_failed`.

---

### `ctx.checkpoint(name, fn)`

Persist a named result under the current execution ID and replay it when that
same explicit execution scope evaluates the checkpoint again. Axl does not
automatically restart or resume workflows across processes; do not use a
checkpoint alone as an exactly-once side-effect boundary.

If the save fails, `ctx.checkpoint` rejects even though `fn` already ran. The
automatic checkpoints around `ctx.ask`, `ctx.spawn`, `ctx.race`, `ctx.parallel`
and `ctx.map` instead log the failure, return the result, and save no further
automatic checkpoints for that run. An explicit `ctx.checkpoint` after that still
saves, so a replay returns its saved value even though the automatic steps before
it run again.

```typescript
const value = await ctx.checkpoint('refund-customer', async () => expensiveOperation());
```

| Param | Type | Description |
|-------|------|-------------|
| `name` | `string` | Stable, caller-supplied identifier. Must be the same across runs of the same execution for replay to work. Names starting with `__auto/` are reserved for runtime auto-checkpointing of `ctx.ask` / `spawn` / `race` / `parallel` / `map` and will throw |
| `fn` | `() => Promise<T>` | Function whose result is checkpointed. It can return nothing: `undefined` and `null` replay like any other result |

Names are scoped to a single execution and must be unique within it. Reusing a name (e.g. inside a loop) gives last-write-wins behavior — for loops, compose names from the iterator: `ctx.checkpoint(\`process-${id}\`, fn)`.

**Why named?** Anonymous positional checkpoints (a counter that auto-increments per call) silently break when you add or remove `ctx.checkpoint` calls between deployments — every subsequent step shifts and in-flight executions read stale values from the wrong slot. Named checkpoints are immune to structural drift. Same model used by Temporal, Inngest, and Restate.

Returns the result of `fn`.

---

### `ctx.remember(key, value, options?)`

Store a value in working memory.

```typescript
await ctx.remember('user_preference', { theme: 'dark' }, { scope: 'global', embed: true });
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `scope` | `'session' \| 'global'` | `'session'` | `session`: scoped to the current session. `global`: accessible across all sessions |
| `metadata` | `Record<string, unknown>` | — | Arbitrary metadata stored alongside the value |
| `embed` | `boolean` | `false` | When `true`, also generates an embedding for semantic search. Requires a vector store and embedder in the runtime config |

**Cost tracking.** When `embed: true`, the embedder call cost is automatically attributed to the current execution scope — `runtime.trackExecution()` picks it up via the trace-event cost rail, and Studio's Cost Dashboard displays it under "Memory (Embedder)" bucketed by embedder model. See [observability.md](./observability.md#event-types) for details.

**Budget enforcement.** Semantic memory calls (`embed: true` / `query`) count against `ctx.budget({ cost, onExceed: 'hard_stop' })` the same way agent calls do. `ctx.remember` and `ctx.recall` check `budgetContext.exceeded` at call top and throw `BudgetExceededError` before hitting the embedder if a prior call already breached the limit. The composed `AbortSignal` (user-abort + budget-hard_stop) is also forwarded to the embedder fetch so in-flight calls cancel promptly.

**Audit events.** `ctx.remember`, `ctx.recall`, and `ctx.forget` emit a `memory_remember` / `memory_recall` / `memory_forget` event on both success and failure, with `{ key, scope, hit?, count?, embed?, usage?, error? }`. Values are never in the trace — only operation shape. Under `config.trace.redact`, `key` is scrubbed.

---

### `ctx.recall(key, options?)`

Retrieve a value from memory by exact key, or perform semantic similarity search.

```typescript
// Exact key lookup
const pref = await ctx.recall('user_preference');

// Semantic search
const related = await ctx.recall('preferences', {
  query: 'What color theme does the user like?',
  topK: 3,
  scope: 'global',
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `scope` | `'session' \| 'global'` | `'session'` | Memory scope to search |
| `query` | `string` | — | When provided, performs semantic similarity search instead of exact key lookup. Requires a vector store and embedder |
| `topK` | `number` | `5` | Number of results to return from semantic search |

**Returns:** `unknown | null` for exact lookup, `VectorResult[]` for semantic search.

**Cost tracking.** When `query` is provided, the embedder cost for the query embedding is attributed to the current execution scope (same rail as `ctx.remember({embed: true})`).

---

### `ctx.forget(key, options?)`

Delete a memory entry.

```typescript
await ctx.forget('user_preference', { scope: 'global' });
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `scope` | `'session' \| 'global'` | `'session'` | Memory scope |

---

### Memory cost: `Embedder`, `EmbedResult`, `EmbedUsage`

Embedders report cost through a structured return type so it flows through `runtime.trackExecution()` and Studio's cost aggregator the same way agent-call cost does.

```typescript
interface Embedder {
  readonly dimensions: number;
  embed(texts: string[], signal?: AbortSignal): Promise<EmbedResult>;
}

type EmbedResult = { vectors: number[][]; usage?: EmbedUsage };
type EmbedUsage = { tokens?: number; cost?: number; model?: string };
```

`OpenAIEmbedder` accepts `{ apiKey?, model?, baseUrl?, dimensions?,
dangerouslyAllowInsecureHttp? }`. The transport flag has the same default and
loopback-only HTTP behavior as provider configuration; it is scoped to that
embedder instance.

**Breaking change in 0.15.0:** `embed()` previously returned `Promise<number[][]>`. Custom `Embedder` implementations must wrap their vectors:

```typescript
class MyEmbedder implements Embedder {
  readonly dimensions = 1536;
  async embed(texts: string[], signal?: AbortSignal): Promise<EmbedResult> {
    const vectors = await myEmbedCall(texts, { signal });
    return { vectors }; // `usage` optional — omit if you don't compute cost
  }
}
```

**`OpenAIEmbedder` pricing table:**

| Model | Cost |
|---|---|
| `text-embedding-3-small` | $0.02 / 1M tokens |
| `text-embedding-3-large` | $0.13 / 1M tokens |
| `text-embedding-ada-002` | $0.10 / 1M tokens |

Unknown models report `tokens` but no `cost`. The `signal` parameter is propagated through `fetchWithRetry` so budget hard-stops and user aborts cancel in-flight embedder calls mid-retry.

**`MemoryManager` wrappers** (only relevant if you call `MemoryManager` directly — `ctx.remember`/`ctx.recall` hide these):

```typescript
type RememberResult = { usage?: EmbedUsage };
type RecallResult = { data: unknown | VectorResult[] | null; usage?: EmbedUsage };
```

---

### `ctx.log(event, data?)`

Emit a structured trace event.

```typescript
ctx.log('custom_event', { userId: '123', action: 'checkout' });
```

No options beyond the event name and optional data payload.

---

## Model Input

`ModelInput` is the type every `prompt` argument accepts (`ctx.ask()`,
`ctx.delegate()`, `agent.ask()`). Exported from `@axlsdk/axl`.

```typescript
type ModelInput = string | readonly InputContentPart[];
type InputContentPart = InputTextPart | InputImagePart | InputAudioPart;
```

An array must be non-empty. Parts keep caller order on the wire; schema guidance
is appended as a trailing text part.

### Part types

| Type | Shape | Notes |
|------|-------|-------|
| `InputTextPart` | `{ type: 'text', text: string }` | `text` must be a non-empty string |
| `InputImagePart` | `{ type: 'image', source: InputMediaSource, label?: string }` | `label` must be a non-empty string when present |
| `InputAudioPart` | `{ type: 'audio', source: RecordedAudioSource, label?: string }` | General recorded-audio input. See [Multimodal model input](./multimodal-input.md#general-recorded-audio-input) for the per-provider contract |

> **Consumer note.** `InputContentPart` gained its `audio` member additively:
> producers are unaffected, but a consumer that branches on `part.type` with a
> non-exhaustive `else` will label audio as image. Switch exhaustively.

### Source types

`InputMediaSource` (images) is a closed four-variant union:

| Variant | Shape |
|---------|-------|
| URL | `{ type: 'url', url: string, mediaType?: string }` — must be `http:`/`https:`; Axl validates but never fetches it |
| Bytes | `{ type: 'bytes', data: Uint8Array, mediaType: string }` — copied on normalization, so later caller mutation cannot change the sent request |
| Base64 | `{ type: 'base64', data: string, mediaType: string }` — canonical base64, no data URL |
| Provider file | `{ type: 'provider-file', provider: string, reference: string, mediaType?: string }` — opaque and provider-scoped |

`RecordedAudioSource` (audio) is the narrower `bytes | base64 | provider-file`
union — the **same type** `ctx.transcribe()` accepts. It deliberately has no
`url` variant, which makes an audio URL unrepresentable rather than merely
rejected, and keeps one finite-audio vocabulary across both products.

### `MAX_INLINE_MODEL_INPUT_BYTES`

`25 * 1024 * 1024`. The maximum decoded inline bytes across **all** media in one
logical input — images and audio share the single bound, checked before bytes are
copied or base64 is decoded. URL and provider-file sources do not count toward
it. The ordered input and each rich history message are *separate* logical
inputs, so a request combining them can exceed the bound on the wire, where the
provider's own request-size limit applies.

`MAX_INLINE_TRANSCRIPTION_BYTES` (also `25 * 1024 * 1024`) is a **separate,
independent** constant governing `ctx.transcribe()`; the two never share a
budget.

### `inputText(input)`

`(input: ModelInput) => string`. Returns a string input unchanged, or the text
parts joined by `\n`. Media parts are omitted entirely. Used for input
guardrails and full-trace message snapshots.

### `summarizeModelInput(input)`

`(input: ModelInput) => string`. The context-safe projection: text parts
verbatim, media parts as a deterministic placeholder, joined by `\n`.

| Part | Rendering |
|------|-----------|
| text | the text |
| image | `[image <mediaType>]`, or `[image media]` when the source declares none |
| audio | `[audio <mediaType>]`, or `[audio media]` when the source declares none |

It never emits bytes, base64, URLs, or provider-file references. This is why
media is never counted as zero context, and it is the projection
`MockProvider.echo()` returns — so `echo()` and context estimates cannot
disagree.

### `ModelInputDescriptor`

The bounded, observation-safe view carried on `ask_start`,
`agent_call_start`, completion callbacks, and Studio payloads. The type is
exported; the runtime builds it internally and omits it entirely for a string
input.

```typescript
type ModelInputDescriptor = {
  readonly parts: readonly (
    | { type: 'text'; characters: number }
    | { type: 'image'; source: InputMediaSource['type']; mediaType?: string;
        bytes?: number; locator?: string; label?: string }
    | { type: 'audio'; source: RecordedAudioSource['type']; mediaType?: string;
        bytes?: number; locator?: string; label?: string }
  )[];
};
```

`bytes` is the known inline size — the `Uint8Array` length, or the decoded
length of base64 — and is absent for URL and provider-file sources. `locator` is
the URL or the provider-file reference, so on the **audio** variant it can only
ever come from a provider-file. `trace.redact` scrubs `locator` and `label`
while retaining `type`, `source`, `mediaType`, `bytes`, and `characters`. No
descriptor ever contains inline bytes or base64.

### `Provider.inputCapabilities?(model)`

`(model: string) => InputModalitySupport`. Optional. Declares which rich input
modalities this provider accepts for a given model:

```typescript
type InputModalitySupport = {
  image?: { sources: readonly InputMediaSource['type'][] };
  audio?: { sources: readonly RecordedAudioSource['type'][] };
};
```

Declaring `audio` is the **sole** audio opt-in. If any audio part is present in
the input or the session history and the resolved provider does not return an
`audio` key for the model, the runtime throws `UnsupportedModelInputError`
(`modality: 'audio'`) **before** `validateInput`, before dynamic handoff
resolution, before context summarization, before guardrails, and before any
provider request — including the summary-provider request an oversized history
would otherwise trigger. Audio capability is never inferred from provider
family, image support, or transcription support, and there is no transcription
fallback.

Images layer differently, deliberately: `validateInput` remains the
authoritative image gate, so a provider that predates `inputCapabilities`
keeps working for images unchanged.

The gate runs against the URI's model; if `validateInput` returns a different
`effectiveModel` (a catalog alias, a `providerOptions.model` override), the audio
capability is re-checked against that model before dispatch.

### `Provider.validateInput?(request)`

`(request: ProviderInputValidationRequest) => ProviderInputValidationResult`.
Optional, but **required** for any rich input: a rich request to a provider that
does not implement it is rejected. The adapter is authoritative for its own wire
format — source kinds it cannot express, media types outside its closed format
table, mismatched provider-file ownership, rich non-user history, raw
input-container overrides, and a blank or non-string `providerOptions.model`.

| Request field | Type | Description |
|---------------|------|-------------|
| `model` | `string` | The URI's model component |
| `input` | `ModelInput` | An independently cloned copy of the caller's input |
| `history` | `readonly ChatMessage[]` | Application-owned history accompanying this input; validators must cover rich parts here too, so a tool continuation cannot fail later than the first request |
| `stream` | `boolean` | Whether the ask is streaming |
| `hasTools` | `boolean` | Whether tools/MCP/handoffs are present |
| `responseMode` | `'text' \| 'structured'` | Whether a `schema` was requested |
| `providerOptions` | `Record<string, unknown>?` | Merged provider options for this call |

It returns `{ effectiveModel: string }` — the model actually sent on the wire and
reported through observability. A non-string or empty `effectiveModel` is itself
a rejection.


## Guardrails

User-defined validation functions that run at the agent boundary, before and after each LLM call.

```typescript
const safe = agent({
  model: 'openai-responses:gpt-6-sol',
  system: 'You are a helpful assistant.',
  guardrails: {
    input: async (prompt, ctx) => {
      if (containsPII(prompt)) return { block: true, reason: 'PII detected' };
      return { block: false };
    },
    output: async (response, ctx) => {
      if (isOffTopic(response)) return { block: true, reason: 'Off-topic response' };
      return { block: false };
    },
    onBlock: 'retry',
    maxRetries: 2,
  },
});
```

### `GuardrailsConfig`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `input` | `InputGuardrail` | — | Runs before each LLM call |
| `output` | `OutputGuardrail` | — | Runs after each LLM response |
| `onBlock` | `'retry' \| 'throw' \| GuardrailBlockHandler` | `'throw'` | What to do when a guardrail blocks. See policies below |
| `maxRetries` | `number` | `2` | Maximum retries when `onBlock` is `'retry'` |

### `onBlock` Policies

| Policy | Behavior |
|--------|----------|
| `'retry'` | Append the LLM's blocked output (as an assistant message) and the block reason (as a user correction turn) to the conversation, then re-call the LLM so it can self-correct. Only applies to **output** guardrails — input guardrails always throw since the prompt is user-supplied |
| `'throw'` | Throw a `GuardrailError` immediately |
| `(reason, ctx) => string` | Custom function that receives the block reason and returns a fallback response (does not retry the LLM) |

**Retry mechanics:** On each retry, the LLM's blocked response is appended to the conversation as an assistant message, followed by a user message: *"Your previous response was blocked by a safety guardrail: {reason}. Please provide a different response that complies with the guidelines."* These messages **accumulate** across retries — if the guardrail blocks twice, the LLM sees both failed attempts and both correction prompts before its third try, giving it increasing context about what to avoid. All retry messages are ephemeral — they exist only within the `ctx.ask()` call and are **not** persisted to session history. Only the final successful response is recorded in the session, so subsequent turns never see the blocked attempts.

Schema retries and validate retries use the same accumulating pattern — see [Validate](#validate) and the [Output Pipeline](#output-pipeline) for the full flow.

### Callback Signatures

```typescript
type InputGuardrail = (
  prompt: string,
  ctx: { metadata: Record<string, unknown> },
) => GuardrailResult | Promise<GuardrailResult>;

type OutputGuardrail = (
  response: string,
  ctx: { metadata: Record<string, unknown> },
) => GuardrailResult | Promise<GuardrailResult>;

type GuardrailResult = { block: boolean; reason?: string };
```

---

## Validate

Post-schema business rule validation that receives the **parsed, typed object** — not the raw LLM string. Configured per-call on `AskOptions`, co-located with the `schema` it validates. Designed for domain-specific constraints that can't be expressed in a Zod schema (e.g., cross-field relationships, computed totals, referential integrity).

```typescript
const result = await ctx.ask(agent, prompt, {
  schema: MySchema,
  validate: (data) => {
    if (!isValid(data)) return { valid: false, reason: 'explain what is wrong' };
    return { valid: true };
  },
});
```

**Requires `schema`.** Without a schema, `validate` is silently skipped — use output guardrails for raw text validation instead. This enforces a clean separation: guardrails own content safety (raw text, per-agent), validate owns business rules (typed object, per-call).

**Supported on:** `ctx.ask()`, `ctx.delegate()`, `ctx.race()`, and `ctx.verify()`. On delegate and handoffs, validate is forwarded to the final agent call. On race, results that fail validate are discarded (same as schema failures).

### Repairing output (vs. rejecting it)

`validate` is a boolean gate — it rejects and retries, it doesn't repair. When output is *recoverable*, two mechanisms repair it in place, no new `ctx.ask` API needed:

- **Pure, deterministic repair → put a `.transform()` in the schema.** `z.object({...}).transform(repair)` runs *inside* `schema.parse`, so the repaired value is what flows downstream — no extra LLM turn. The prompt is rendered from the transform's **input** side, so the model is told the pre-transform shape it must produce (not the computed fields the transform adds). See [In-schema repair with `.transform()`](use-cases.md#repair-in-place-with-transform-no-extra-llm-turn).
- **LLM-in-the-loop / parse-failure repair → `ctx.verify`.** Wrap `ctx.ask` in `ctx.verify`; on retry, `retry.parsed` is the typed object ("safe to modify and return") for programmatic repair. See [LLM-first with repair fallback](use-cases.md#advanced-llm-first-with-programmatic-repair-fallback).

See [Validated Data Extraction](use-cases.md#validated-data-extraction) for complete examples.

### `OutputValidator`

```typescript
type OutputValidator<T = unknown> = (
  output: T,
  ctx: { metadata: Record<string, unknown> },
) => ValidateResult | Promise<ValidateResult>;

// Note: uses `valid: true` = pass, unlike GuardrailResult which uses `block: true` = fail
type ValidateResult = { valid: boolean; reason?: string };
```

| AskOptions field | Type | Default | Description |
|--------|------|---------|-------------|
| `validate` | `OutputValidator<T>` | — | Validation function. Receives the schema-parsed object. `T` is inferred from `schema` |
| `validateRetries` | `number` | `2` | Maximum retries before throwing `ValidationError` |

**Retry mechanics:** The LLM's failed response and the validation error are appended to the conversation history as assistant + user messages. Context **accumulates** across retries, so the LLM sees all previous failed attempts and can reason about what to fix. The validation `reason` is fed back in the user message: *"Your previous response failed validation: {reason}. Return a corrected response that satisfies the required schema and this rule."* If the validator throws an exception, it's treated as a validation failure — the error message is fed back and the retry counter is incremented.

On retry, the new LLM response goes through the **full output pipeline** again (guardrail → schema → validate). See [Output Pipeline](#output-pipeline) below.

### Output Pipeline

Every LLM response passes through three gates in order. Each gate has its own retry counter. On any failure, the loop restarts from the LLM call — the new response goes through **all gates** again:

```
LLM response (raw string)
  → Gate 1: Output guardrail  (raw text — content safety)
  → Gate 2: Schema validation (JSON parse + Zod — structural correctness)
  → Gate 3: Validate          (typed object — business rules)
  → Return result
```

| Gate | Receives | Configured by | Default retries | Error on exhaustion |
|------|----------|---------------|-----------------|---------------------|
| Output guardrail | Raw string | `AgentConfig.guardrails.maxRetries` | 2 | `GuardrailError` |
| Schema validation | Raw string | `AskOptions.retries` | 3 | `VerifyError` |
| Validate | Parsed object | `AskOptions.validateRetries` | 2 | `ValidationError` |

Retry counts refer to **retries only** — the initial LLM call does not count. With the defaults (guardrail: 2, schema: 3, validate: 2), the worst case is `1 + 2 + 3 + 2 = 8` total LLM calls: 1 initial call plus up to 7 retries across all gates.

Retries are **additive, not multiplicative** — each gate has its own counter that only increments when *that gate* fails. A response that passes gate 1 but fails gate 2 only increments the gate 2 counter. Counters are persistent across the entire `ctx.ask()` call and do not reset when a different gate fails. The `maxTurns` limit (default 25) provides a hard ceiling on total LLM calls regardless of gate failures.

### Custom retry feedback

`AskOptions.retryFeedback` (also `DelegateOptions.retryFeedback`) is one hook across all three gates. It runs when a gate has just rejected an attempt and a retry is still permitted, and it decides what the model is told:

```ts
type RetryFeedbackInfo<T = unknown> = {
  stage: 'schema' | 'validate' | 'guardrail';
  attempt: number;          // 1-based index of the attempt just rejected
  maxAttempts: number;      // retries + 1 for that gate
  output: string;           // the raw rejected model output
  parsed?: T;               // the schema-valid object — `stage: 'validate'` only
  reason: string;           // the gate's own reason
  error?: unknown;          // the ZodError or the raw parse error (e.g. SyntaxError) for
                            // schema; the validator's thrown error for validate
  defaultMessage: string;   // what Axl would send if the hook did not intervene
};

type RetryFeedbackResult = string | undefined | { retry: false };

type RetryFeedbackHook<T = unknown> = (
  info: RetryFeedbackInfo<T>,
  ctx: { metadata: Record<string, unknown> },
) => RetryFeedbackResult | void | Promise<RetryFeedbackResult | void>;
```

`T` is inferred from `schema`, so `info.parsed` is the typed object at the validate stage.

```ts
const order = await ctx.ask(extractor, invoiceText, {
  schema: OrderSchema,
  retryFeedback: (info) =>
    info.stage === 'schema' && classifyShape(info.output) === 'wrapped-in-prose'
      ? 'Return only the JSON object, with no surrounding prose.'
      : undefined, // fall back to Axl's default text
});
```

Return values:

- **Non-empty string** — sent to the model verbatim as the corrective user turn, and recorded as `pipeline(failed).reason`. Compose with `info.defaultMessage` to add to the default instead of replacing it.
- **`undefined`, `''`, or no return value** — Axl's default text is used. A hook used only for logging needs no return.
- **`{ retry: false }`** — stop retrying now. The gate throws the same typed error it throws on exhaustion, with the same payload (`GuardrailError`, `VerifyError`, `ValidationError`), and no further provider call is made.
- **Thrown error** — propagates out of `ctx.ask()` unchanged; no further provider call is made. Unlike `validate`, hook exceptions are not turned into validation failures.
- Any other value throws a `TypeError`.

Notes:

- The hook runs only while a retry remains. On the exhausting attempt the gate throws without consulting it.
- The gate events (`guardrail`, `schema_check`, `validate`) always carry the default text in `feedbackMessage`. The text actually sent is `pipeline(failed).reason`.
- `ctx.metadata` is the workflow metadata, the same object `validate` receives. Per-call `AskOptions.metadata` is not merged in.

**Supported on:** `ctx.ask()` and `ctx.delegate()`. Like [`validate`](#validate), it is forwarded to the final agent call on delegate and on handoffs. Not available on `AgentConfig`; not applicable to `ctx.verify()` (its feedback goes to your code, not the model) or `ctx.race()` (which discards failures).

---

## Structured Output

Passing a `schema` to `ctx.ask()` (or `delegate`/`race`/`verify`) makes the reply a parsed, typed object instead of a string. Two things happen, and you control them independently:

1. **What the model is told** — the model-facing prompt (`schemaPrompt`).
2. **How the reply is enforced** — the Zod `schema` always runs as the parse gate (Gate 2 of the [Output Pipeline](#output-pipeline)), with self-correcting retries.

### Default: prompt-guided + client-side validation

By default Axl appends a JSON-Schema description of your schema to the prompt and sends `responseFormat: { type: 'json_object' }` — the provider is told "reply with JSON," and your Zod schema is what actually enforces the shape (with retries). This is portable across every provider and degrades gracefully; it's the recommended path for anything non-trivial. Client-side Zod validation is the enforcement boundary in **every** mode below.

> Native constrained decoding is **not** the default: it caps schema depth, degrades on complex schemas (large discriminated unions especially), and behaves differently per provider. Prompt-guided + Zod is predictable everywhere. See [providers.md](providers.md#structured-output-prompt-guided-default-vs-native).

### `schemaPrompt` — the model-facing rendering

Controls only the prompt text; the `.parse` gate is unaffected.

| `schemaPrompt` | Prompt behavior | Notes |
|---|---|---|
| `'json-schema'` **(default)** | Appends the compact, `$ref`-hoisted JSON Schema | Rendered from the schema's **input** side (`z.toJSONSchema(..., { io: 'input' })`), so a `.transform()` shows its pre-transform fields, not an empty `{}` |
| `'none'` | Appends nothing | Schema is the parse gate only; pair with your own system-prompt guidance. Fires a `schema_prompt_none_no_guidance` [diagnostic](observability.md#schema-diagnostics) |
| `{ render: string }` | Appends exactly that string | You own the guidance text |
| `{ render: (schema) => string }` | Appends your function's output | Receives the Zod schema |

The `'json-schema'` renderer also hoists sub-schemas shared across (e.g.) discriminated-union arms into `$defs`/`$ref` once and drops pretty-print whitespace — an order-of-magnitude token cut for large unions, with no code change ([prompt cost](observability.md#structured-output-prompt-cost)).

### `nativeStructuredOutput` — the provider's native path (default `false`)

Set `true` to opt into the provider's native `json_schema` response format. Axl derives the provider schema from the **same** Zod schema (input side — no second, contradictable JSON Schema) and sends `responseFormat: { type: 'json_schema', json_schema: { name, schema } }`. Only takes effect when a `schema` is set and **no tools** are registered (JSON mode is disabled when tools are present).

Providers can't all honor it. Each adapter reports a tier via the optional `Provider.nativeStructuredOutputSupport(model)`; when it isn't fully honored Axl emits a `native_output_unsupported` [diagnostic](observability.md#schema-diagnostics), **warns once, and proceeds** (the prompt text remains the parse contract):

| Tier | Meaning | Examples |
|---|---|---|
| `schema` | Native `json_schema` accepted | OpenAI, OpenAI Responses, Mistral, OpenRouter, xAI, Groq `openai/gpt-oss-*` |
| `downgraded` | Accepted but downgraded to `json_object` (shape not enforced) | DeepSeek, Groq `llama`/`gemma`/… |
| `lossy` | Accepted but the schema is sanitized (keywords stripped) | Gemini |
| `unsupported` | Ignored structurally; uses a system-prompt JSON instruction | Anthropic |

> On OpenAI the `json_schema` is currently sent **non-strict** (schema-as-guidance, not hard constrained decoding). True strict mode needs an OpenAI-strict-subset transform and is a follow-up; client-side Zod is the guarantee. Full per-provider detail: [providers.md](providers.md#structured-output-prompt-guided-default-vs-native).

### Wire summary

| Situation | `responseFormat` sent |
|---|---|
| `schema`, no tools, default | `{ type: 'json_object' }` |
| `schema`, no tools, `nativeStructuredOutput: true` | `{ type: 'json_schema', json_schema: {…} }` |
| `schema` **with tools** | none — JSON mode is gated off; the schema still parses client-side |

### Precedence & forwarding

`schemaPrompt` and `nativeStructuredOutput` live on both `AskOptions` (per-call) and `AgentConfig` (agent default): **AskOptions > AgentConfig > default**. Both are forwarded through `ctx.delegate` to the terminal agent (single- and multi-candidate/handoff paths).

### Repairing recoverable output

See [Repairing output](#repairing-output-vs-rejecting-it) — a `.transform()` in the schema (pure, no extra LLM turn) or `ctx.verify` (LLM-in-the-loop). Because the prompt renders the transform's input side, the model produces the raw shape and the transform derives the rest.

### Related diagnostics

Silent structured-output cliffs surface as `schema_diagnostic` events — oversized appended/tool schema, dropped `.refine()`s, streaming disabled, zero-guidance `'none'`, and `native_output_unsupported`. See [observability.md#schema-diagnostics](observability.md#schema-diagnostics).

---

## Sessions

Multi-turn conversation state that persists across HTTP requests.

```typescript
const session = runtime.session('user-123', {
  history: {
    maxMessages: 100,
    summarize: true,
    summaryModel: 'openai-responses:gpt-6-luna',
  },
  deduplicateInput: true,
  persist: true,
});

const result = await session.send('HandleSupport', { msg: 'Help me' });
```

### `SessionOptions`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `history.maxMessages` | `number` | — | Keep the last N messages. Older messages are trimmed (or summarized if `summarize` is `true`) |
| `history.summarize` | `boolean` | `false` | When `true` and `maxMessages` is exceeded, summarize old messages instead of dropping them |
| `history.summaryModel` | `string` | — | Model URI for summarization (e.g., `'anthropic:claude-haiku-5-5'`). **Required** when `summarize` is `true` |
| `deduplicateInput` | `boolean` | `true` | Send the current session input once when the workflow passes that same normalized input to `ctx.ask()`. Set to `false` to preserve the legacy duplicate request |
| `persist` | `boolean` | `true` | Save session history to the state store. When `false`, history exists only in memory for the session lifetime |

### Session Methods

| Method | Description |
|--------|-------------|
| `session.send(workflow, input, { signal?, events? })` | Execute a workflow with session history. Returns the result. Serialized per `sessionId` (see [Concurrency](#concurrency-and-races)). Pass `signal` to cancel via `AbortSignal` — fires the same path as `runtime.abort(executionId)`. A pre-aborted signal short-circuits before acquiring the lock. `events` configures the iterator-queue cap and overflow policy on the underlying `ctx.events` bus (see [`EventStreamOptions`](#eventstreamoptions)) |
| `session.stream(workflow, input, { signal?, events? })` | Execute a workflow with session history. Returns an `AxlStream`. Serialized per `sessionId` — the lock is held until the stream ends and, on success, its turn is saved. `stream.promise` resolves after that save, so the next turn on any instance reads it. The `done` event comes before the save. `signal` aborts the stream and releases the lock. `events` configures the iterator-queue cap and overflow policy on both the returned `AxlStream` and the workflow's `ctx.events` bus |
| `session.history()` | Get the last persisted message history snapshot from the store. Does **not** await in-flight `send()`/`stream()` — returns the previously committed state, which may be stale by one exchange |
| `session.handoffs()` | Get the handoff history for this session. Same snapshot semantics as `history()` |
| `session.end()` | Close the session and delete history from the store. Serialized: queues behind any in-flight `send`/`stream` so the delete is the final state |
| `session.fork(newId, { overwrite? })` | Create a copy of this session with a new ID. Copies: history, `summaryCache`, `handoffHistory`, and session-scoped key-value memory entries (vector embeddings are NOT copied — re-embed on the fork if you need semantic recall). Per-agent `maxContext` summaries are not copied; the fork regenerates on its first tight ask. Acquires both source and target locks so it captures a committed snapshot and does not race a concurrent `runtime.session(newId).send(...)`. Throws if `newId === source id` or if the target id already has history (pass `{ overwrite: true }` to replace it) |

### What's stored

A session's persisted state is a flat `ChatMessage[]` of `user` and `assistant` turns, keyed by `sessionId` in the configured `StateStore`. The persisted `user` turn is the workflow input: a string as-is, an ordered `ModelInput` as its context-safe text projection (`question\n[audio audio/wav]`, the same rendering `summarizeModelInput` produces), and any other application object as JSON. An array counts as `ModelInput` only when it is non-empty and every element carries a `type` of `text`, `image`, or `audio`; any other array (including `[]`) is an application value and is persisted as JSON. Media is per-call evidence, never session state, so inline base64 is never persisted or re-sent as text on later turns, and a malformed part fails with `InvalidModelInputError` before the workflow runs. Session retention summaries, per-agent ask-level summaries (`askSummary:<agentName>`), and handoff history are stored alongside as session metadata. The `Session` object itself holds no message cache — every `send()`/`stream()` reads history from the store, mutates it during execution, and writes it back. Calling `runtime.session(id)` does not pre-load anything and does not check whether the id exists.

By default, the request sent by `ctx.ask()` contains a matching current session input once. When the just-recorded current turn is still unchanged at the end of history and the ask input has the same normalized structure, `ctx.ask()` omits that one turn from its request-local history snapshot before appending the normal ask content. Rich inputs compare their ordered parts and media source data, not their lossy text projection. Application objects match only when the ask is exactly their `JSON.stringify(...)` string. Equal inputs on later `send()` calls remain distinct, as do a second sequential ask after an assistant reply, whitespace/case changes, and manually supplied `sessionHistory`. Child contexts still start with empty history. `deduplicateInput: false` restores the prior request shape without changing what the session persists.

### Sharing semantics

History is **session-scoped, not agent-scoped or workflow-scoped**. Concretely:

- **Across workflows.** `session.send('workflowA', ...)` followed by `session.send('workflowB', ...)` shares one history. Workflow B sees A's prior `user`/`assistant` turns as ordinary conversation; workflow names are not encoded in messages.
- **Across agents within one workflow.** `ctx.ask(agentA)` and `ctx.ask(agentB)` in the same `WorkflowContext` share the same `sessionHistory` array. Agent B sees A's reply as a prior assistant turn. As of 0.17.4, every assistant message committed via `ctx.ask()` is stamped with `ChatMessage.agent` (the agent's `name`), so consumers and tooling can attribute history; the field is observability-only today and does not yet alter what is included in subsequent prompts. Per-agent filtering is on the roadmap.
- **Child contexts (agent-as-tool).** `ctx.createChildContext()` deliberately starts with empty session history, so nested asks invoked from a tool handler do not pollute the parent conversation.
- **Failed retries.** Schema/validate/guardrail retry attempts within a single `ctx.ask()` are stripped from the persisted history — only the final committed assistant message is recorded.

If you want per-agent or per-workflow scoping, use distinct `sessionId`s. There is no built-in sub-scoping today.

### Turns vs. exchanges

These are different concepts in axl:

| Term | Meaning |
|------|---------|
| **Turn** | One iteration of the tool-call loop inside a single `ctx.ask()` — i.e., one provider HTTP call. Capped by `AgentConfig.maxTurns` (default 25). Schema/validate/guardrail retries each consume a turn. Stamped on `agent_call_start`/`agent_call_end` events as `turn: N` (N ≥ 1); a standalone context-management summary call has `data.purpose: 'summary'` and `turn: 0` because it runs before and outside this loop |
| **Exchange** (or "round") | One user↔assistant round-trip at the session level — roughly one `session.send()` call. An exchange can internally invoke multiple `ctx.ask()` calls, each running its own turn loop |

If you are coming from other LLM SDKs where "turn" means a conversational round-trip, mentally rename axl's `maxTurns` to "max provider calls per ask".

### Concurrency and races

`Session.send()`, `stream()`, `end()`, and `fork()` are **serialized per session id within one runtime instance**. Concurrent calls on the same id queue FIFO behind the in-flight task; reads (`history()`, `handoffs()`) bypass the queue and return the last persisted snapshot.

Mechanism: the runtime keeps a per-id `Promise` chain (`AxlRuntime._serializeSession`, internal). Two `runtime.session('x')` handles share the same lock — the lock lives on the runtime, not the `Session` instance. When a queue forms, the runtime emits a `'session_lock_contended'` event:

```typescript
runtime.on('session_lock_contended', ({ sessionId }) => {
  console.warn(`[axl] session ${sessionId} has contention`);
});
```

Useful when you suspect a session is slow because of queueing (rather than the LLM itself).

#### Runtime events

The `AxlRuntime` extends `EventEmitter`. Subscribe to lifecycle signals:

| Event | Payload | Description |
|---|---|---|
| `'trace'` | `AxlEvent` | Fires for every event emitted by every `execute()` / `stream()` / `createContext()` call. The cross-execution observability firehose |
| `'eval_result'` | `EvalHistoryEntry` | Fires when `saveEvalResult` lands (used by Studio's eval-trends aggregator; available to any consumer) |
| `'execution_deleted'` | `{ executionId, workflow, wasActive, hadPendingDecision, removed }` | Audit signal for `runtime.deleteExecution(id)`. Fires on every call including attempts against unknown ids (`removed: false`, `workflow: undefined`). The `workflow` field is captured BEFORE the delete so compliance pipelines can categorize by workflow without a follow-up lookup. Synchronous — listeners run before `deleteExecution` returns; throwing listeners surface to the caller. Studio's aggregators subscribe to this and rebuild on every delete |
| `'eval_deleted'` | `{ id, eval, removed }` | Symmetric audit signal for `runtime.deleteEvalResult(id)`. Fires on every call; `eval` captured before delete. Studio's `EvalAggregator` subscribes and rebuilds eval-trends snapshots on delete |
| `'decision_cleanup_failed'` | `DecisionCleanupFailedEvent` (`{ executionId, workflow?, operation: 'resolveDecision_compensation', error }`) | Operational signal that cancellation compensation could not remove a persisted approval request. The request remains visible for retry or `deleteExecution`. Listener errors are logged and isolated so they cannot replace the workflow's original failure |
| `'session_lock_contended'` | `{ sessionId }` | Fires when a `Session.send` / `stream` / `end` / `fork` queues behind an in-flight task on the same id |
| `'session_turns_merged'` | `{ sessionId }` | Fires when another instance saved to the same session during this turn, so this turn was added after it. See [Several app instances](#several-app-instances-sharing-a-session) |
| `'session_turn_discarded'` | `{ sessionId }` | Fires when a session was ended or expired during a turn, so the turn wasn't saved. You still get its result |

#### Several app instances sharing a session

The queue above works within one runtime. When several app instances share a store, turns on the same session from different instances run at the same time. With a built-in store, both turns are kept:

- **Each turn stays in one piece.** A turn's messages are added together after whatever was saved during it, so history stays in the order the turns finished.
- **Overlapping turns can't see each other.** Both run, both cost money, and neither knows about the other's reply. `session_turns_merged` tells you it happened.
- **`history.maxMessages` applies on the next turn.** Stored history can go over the limit after a merge. The next turn trims it, and summarizes what it drops if `summarize` is on, before calling the model.
- **An ended session stays ended.** A turn that was running when another instance called `end()` isn't saved, and `session_turn_discarded` fires. If the session had no messages when the turn started, the turn is saved instead, because nothing shows the session existed.
- **Summaries are a best effort under overlap.** A summary isn't saved if the session changed while it was being generated. A write in the brief moment after that check can still replace a newer summary, and a summary can repeat content. To rule this out, run one turn at a time.

To run one turn at a time per session across instances, route each session to one instance, or hold your own per-session lock around `send()` and `stream()`. Release the lock when `send()` returns or `stream.promise` settles. By then the turn is saved, or its failed save has been reported. Releasing it at the `done` event is too early, because the turn isn't saved yet.

These stores and setups don't get the protection against overwrites, so the last save wins:

| Setup | What happens |
|---|---|
| Redis user without permission to run `EVAL` | Turns use `saveSession`, with a one-time warning |
| Subclass of a built-in store that overrides `saveSession` or `getSession` | Turns go through your overrides, with a one-time warning. Override [`updateSession`](#statestore) too to get the protection |
| Custom store without [`updateSession`](#statestore) | Turns use `saveSession` |

**Lifecycle ordering.** `end()` sets a per-instance `closed` flag synchronously, then queues the delete behind the lock. After `await session.end()` resolves, no further calls on that `Session` instance succeed (`closed` short-circuits at the top of `send`/`stream`). However, `closed` is per-instance — a *different* `Session` object on the same id (e.g., from a fresh `runtime.session(id)` call elsewhere) is unaffected. If you need a global "this id is dead" signal, coordinate it at the application layer.

### Summarization

Two independent summarization paths exist:

- **Session-level** (`history.maxMessages` + `history.summarize`). When stored history exceeds `maxMessages`, the oldest messages are dropped and, with `summarize: true`, condensed into a rolling summary stored as session metadata (`summaryCache`). That summary is included in every later request for every agent. It runs inside `send()`/`stream()` before the workflow starts, so it emits no ask-scoped events; its cost still lands in the active accounting scope. Trimming also removes Anthropic thinking from the retained turns (their signed prefix changed); that removal is not reported.
- **Ask-level** (`AgentConfig.maxContext`). When one agent's request would not fit its window, Axl summarizes the oldest part of the retained history and sends that summary followed by **every** later message, nothing skipped. This is a view for that agent only: it never changes stored history, never overwrites `summaryCache`, and never shrinks another agent's view, so a small-window classifier and a large-window expert can share one session.
  - **Reuse.** The summary is remembered per agent, in memory and (in a session) as metadata under `askSummary:<agentName>`, keyed by a hash of the messages it covers. Later asks and later `send()` calls reuse it with no summary call while those messages, the session's rolling summary, and the summary model are unchanged and the newer messages still fit. Otherwise Axl summarizes again, folding in the old summary.
  - **Reasoning.** If the new summary invalidates Anthropic thinking signed to the old prefix, Axl removes those blocks and emits one `provider_diagnostic` `reasoning_context_reset` with reason `client_prefix_rewrite` before the first model turn.
  - **Persistence.** `persist: false` sessions store no summaries and regenerate each `send()`. If saving the summary fails, the ask continues and emits a `log` event with a `warning`; the next execution regenerates.

Both use the same summary prompt and provider call. Both can fire in the same `send()`.

---

## AxlStream

Returned from `runtime.stream()` and `session.stream()`. An `AsyncIterable<AxlEvent>` (the wire format **is** the trace format — same shape, full fidelity, no translation layer). Also exposes accessors for filtered views.

```typescript
import type { AxlEvent } from '@axlsdk/axl';

const stream = runtime.stream('MyWorkflow', input);
for await (const event of stream) {
  if (event.type === 'token') process.stdout.write(event.data);
  if (event.type === 'tool_call_end' && event.data.outcome.status === 'succeeded') {
    console.log('tool result:', event.tool, event.data.outcome.result);
  }
  if (event.type === 'error') console.error('error:', event.data.message);
  if (event.type === 'done') console.log('result:', event.data.result);
}
```

| Accessor | Type | Description |
|---|---|---|
| `for await ... of stream` | `AsyncIterable<AxlEvent>` | Every `AxlEvent`, in the order emitted |
| `stream.lifecycle` | `AsyncIterable<AxlEvent>` | Structural events only — `ask_*`, `agent_call_*`, `tool_call_*` (including `tool_call_rejected`), `tool_approval`, `handoff_start`, `handoff_return`, `delegate`, `pipeline`, `verify`, `workflow_*`, `checkpoint_save`, `checkpoint_replay`, `await_human`, `await_human_resolved`. Skips token chatter |
| `stream.text` | `AsyncIterable<string>` | Root-only token stream (`depth === 0`). Nested-ask tokens (agent-as-tool handlers, `delegate`, `race` branches) are omitted — use `stream.textByAsk` or filter the raw stream on `event.depth >= 1` to see them |
| `stream.textByAsk` | `AsyncIterable<{ askId, agent?, text }>` | **Every** token tagged with the producing ask frame. Complements `.text` — use for split-pane UIs that render each sub-agent's output in its own lane, grouped by `askId` |
| `stream.partialObjects` | `AsyncIterable<CoalescedPartialObject>` (`{ askId, agent?, object, attempt }`) | **Coalescing view** — yields the latest `partial_object` payload per `askId`. `attempt` is the 1-indexed attempt number; the view drops pending snapshots on `pipeline(failed)` so attempt-N values never leak after a schema/validate/guardrail retry begins. Listener-based: does NOT race with the main iterator. Memory bounded by `O(active asks)`, not `O(events)`. The right shape for streaming-structured-output UIs |
| `stream.stringStream(opts?)` | `AsyncIterable<StringStreamEvent>` (`{ askId, agent?, path, delta, accumulated, attempt }`) | **Streaming view** over `string_delta` events with optional `{ path?, askId? }` filters. `delta` is every new char since that subscriber's previous yield (several source chunks may coalesce); `accumulated` is canonical text-so-far. Late subscribers seed through the configured bounded queue. Listener-based: does NOT race with the main iterator. Per-ask state clears on `pipeline(failed)` and `ask_end` |
| `stream.fullText` | `string` | Accumulated text from root-only tokens, committed on `pipeline(committed)`. Retried-attempt tokens are discarded on `pipeline(failed)` or `ask_end({ok:false})` so only the winning attempt's text appears |
| `stream.observationStatus` | `ObservationStatus` | Machine-readable completeness across the stream's bounded iterable views; reports `queue_overflow` and the number of dropped deliveries under either overflow policy, including `stringStream()` subscriber loss |
| `stream.promise` | `Promise<unknown>` | Resolves with the workflow result; rejects with the thrown error. Errors are ALSO delivered via the iterator and `.on('error', ...)` (as a synthesized `AxlEvent{type:'error'}`). The promise has an internal no-op `.catch(() => {})` so consumers who only read the iterator never see unhandled-rejection warnings |
| `stream.on('done', ...)` / `.on('error', ...)` | `EventEmitter` | Terminal events. `done.data = { result }`, `error.data = { message, name?, code? }` |

**Renamed in 0.16.0:** `stream.steps` → `stream.lifecycle`. The old `StreamEvent` union (`tool_result`, `agent_start`, `agent_end`, `step`) is gone — use the unified `AxlEvent` variants (`tool_call_end`, `agent_call_start`, `agent_call_end`, etc.) directly.

---

## AxlRuntime

The central orchestrator. Manages workflow registration, provider resolution, state storage, execution lifecycle, and eval history.

```typescript
import { AxlRuntime } from '@axlsdk/axl';

const runtime = new AxlRuntime({
  state: { store: 'sqlite', sqlite: { path: './data/axl.db' } },
});
```

### Registration

| Method | Description |
|--------|-------------|
| `register(workflow)` | Register a workflow |
| `registerTool(...tools)` | Register one or more standalone tools. Compatible ESM/CJS copies can register and invoke each other's `tool()` definitions, including model-requested calls |
| `registerAgent(...agents)` | Register one or more standalone agents |
| `registerProvider(name, provider)` | Register a custom provider instance |
| `registerTranscriptionProvider(name, provider)` | Register a custom dedicated `TranscriptionProvider` for `name:model` URIs. It is never used for chat-provider resolution or fallback. |
| `registerEval(name, config, executeWorkflow?)` | Register an eval configuration |

### Execution

| Method | Returns | Description |
|--------|---------|-------------|
| `execute(name, input, options?)` | `Promise<unknown>` | Execute a workflow and return the full result. Tracks execution lifecycle (status, duration, cost, traces) |
| `stream(name, input, options?)` | `AxlStream` | Execute a workflow and return a stream of events. Same lifecycle tracking as `execute()` |
| `session(id, options?)` | `Session` | Create or resume a multi-turn session (see [Sessions](#sessions)) |
| `abort(executionId)` | `void` | Abort a running execution by ID |
| `getPendingDecisions()` | `Promise<PendingDecision[]>` | List all pending human decisions |
| `resolveDecision(executionId, decision)` | `Promise<void>` | Resolve a pending human decision in the owning runtime. The resolver is published before `await_human`, store cleanup completes before the workflow is released, and concurrent resolution or cancellation shares one store-mutation claim. Unknown/already-claimed IDs fail with `PENDING_DECISION_NOT_FOUND`; persisted requests with no in-process owner fail with `CROSS_PROCESS_RESUME_UNSUPPORTED` before mutation |

`ExecuteOptions` (accepted by both `execute()` and `stream()`; exported from `@axlsdk/axl`):

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `metadata` | `Record<string, unknown>` | `{}` | Metadata passed to the workflow context. Reserved keys: `sessionId`, `sessionHistory` |
| `awaitHumanHandler` | `(options) => Promise<HumanDecision>` | — | In-process approval handler for tool calls with `requireApproval`. Parity with `CreateContextOptions.awaitHumanHandler` — lets tests and embedded use cases resolve approvals inline instead of suspending execution and polling `getPendingDecisions()` |
| `signal` | `AbortSignal` | — | External abort signal. Cancels the workflow exactly as `runtime.abort(executionId)` would. Lets callers use the standard JS pattern without having to track the execution id |
| `events` | `EventStreamOptions` | `{ maxQueued: 10_000, onOverflow: 'drop-oldest-non-terminal' }` | Configures the iterator-queue cap and overflow policy on `ctx.events` (and on the `AxlStream` returned by `runtime.stream()`). See [`EventStreamOptions`](#eventstreamoptions) |
| `branchDrainTimeoutMs` | `number` | `5_000` | Maximum terminal wait for abort-ignoring `race` / quorum branch continuations. On expiry, finalization proceeds and `workflow_end.data.observation` plus `ExecutionInfo.observation` report `branch_drain_timeout` |

> **No observation callbacks here or on `runtime.createContext()`.**
> `runtime.execute()` is final-result-only by design. To observe tokens, tool
> calls, or any other event from inside the workflow handler, read `ctx.events`
> (see [`ctx.events`](#ctxevents)). To observe from outside, use
> `runtime.stream()` and consume the returned `AxlStream`, or use the runtime
> trace listener for cross-execution observation.

### Execution History

Completed and failed executions are automatically persisted to the state store (when the store implements `saveExecution`). Every read goes to the store, so runtimes sharing a store see each other's runs and deletes, and the runtime does not keep finished runs in memory.

| Method | Returns | Description |
|--------|---------|-------------|
| `getExecutions(options?)` | `Promise<HistoricalExecutionInfo[]>` | Running runs, runs whose save is in flight, and the store's history, ordered by `startedAt` descending, then `executionId` descending. With no options, returns every retained run. `options.limit` (positive integer; `Infinity` means no limit) returns one page; `options.cursor` (an [`ExecutionCursor`](#executioncursor)) returns the runs strictly after it. A running or still-saving run replaces the store's copy. A call without `limit` that returns more than 1 000 runs warns once per process, suggesting `limit` and `cursor` (silenced by `diagnostics.silent`; `limit: Infinity` asks for everything without it). Throws `AxlError` (`INVALID_ARGUMENT`) for an invalid `limit` or a malformed `cursor`. New/live entries are v2; stored v1 entries remain explicitly typed as legacy |
| `getExecution(id)` | `Promise<HistoricalExecutionInfo \| undefined>` | Look up a specific execution. Checks running runs, then runs whose save is in flight, then the state store: its `getExecution`, or, for a store with `listExecutions` but no `getExecution`, a scan of its listing (page by page with the cursor when the store sets `historyPaging`, otherwise one full `listExecutions()`). Last, only for a store without `listExecutions` or `saveExecution`, the recent-runs cache. Any run `getExecutions()` lists can be fetched here. Store reads are not cached, so a run deleted or expired elsewhere returns `undefined` |
| `deleteExecution(id)` | `Promise<boolean>` | Remove an execution from the runtime and the state store. Returns `true` if the run was running, had a save in flight, or was removed from the recent-runs cache or the store. A store without `deleteExecution` keeps its copy: the call returns `false` for a finished run and the run stays listed. Used for GDPR right-to-be-forgotten and operator cleanup. Sweeps every per-execution surface: data blob + indexes, checkpoints, suspended-state, streaming buffer, pending awaitHuman decision, in-memory resolver map. If the run has finished but its history save is still in flight, waits for that save (success or failure) before deleting so it can't re-create the record. If the execution is still running, auto-aborts the workflow, drains pending approval resolution/compensation before the total store sweep, and marks the id for skip-on-persist so the row can't resurrect after the operator-initiated delete. Emits `execution_deleted` on the runtime's `EventEmitter` (audit trail). Studio's `DELETE /api/executions/:id` route additionally scrubs the WS replay buffer for the deleted execution channel |
| `recoverIncompleteStreams()` | `Promise<HistoricalExecutionInfo[]>` | Synthesize partial execution records for executions whose process died while `state.persist: 'streaming'` was configured. The recovered record keeps the streaming buffer's event schema version and never invents missing tool terminals. Current v2 rows carry `observation: { complete: false, reason: 'process_interrupted' }`. Reads from `StateStore.listStreamingExecutions` + `getStreamingEvents`, synthesizes with `status: 'failed'` and `error: 'process terminated'`, persists via `saveExecution`, and finalizes the streaming buffer. For each buffered id it calls the store's `getExecution(id)` and, when a final record exists, only drops the leftover buffer, so it never lists history (a store without `getExecution` cannot be checked, and every buffered run is recovered). Skips ids of executions actively running in the current process, bounds `events` to `state.maxEventsPerExecution`, and preserves the buffer on save failure. A `deleteExecution(id)` issued while recovery works on that id waits for it to finish. Idempotent; run before accepting work. |

#### `ExecutionCursor`

`{ startedAt: number; executionId: string }` — a position in execution history. Build it from the last item of a page; the next call returns the runs strictly after it, so each run appears on exactly one page, even when many runs started in the same millisecond.

```ts
let cursor: ExecutionCursor | undefined;
do {
  const page = await runtime.getExecutions({ limit: 100, cursor });
  for (const exec of page) handle(exec);
  const last = page.at(-1);
  cursor = last && { startedAt: last.startedAt, executionId: last.executionId };
} while (cursor);
```

A store that declares `historyPaging: true` is handed the cursor and returns one page. Any other store is listed in full and paged in process: correct, but each page reads the whole history.

`ExecutionInfo`:

| Field | Type | Description |
|-------|------|-------------|
| `executionId` | `string` | Unique execution ID |
| `workflow` | `string` | Workflow name |
| `status` | `'running' \| 'completed' \| 'failed' \| 'waiting'` | Current status |
| `eventSchemaVersion` | `2` | Required on live/current `ExecutionInfo`; selects the v2 event reducer without scanning `events` |
| `events` | `AxlEvent[]` | All events for this execution. Renamed from `steps` in 0.16.0; `SQLiteStore` auto-migrates the `execution_history.steps` column to `events` on first open |
| `totalCost` | `number` | Accumulated cost in USD. A **lower bound** when `unpriced` is `true` |
| `unpriced` | `boolean \| undefined` | `true` when any cost-bearing call in the execution had unknown cost, including an unpriced model or a dispatched stalled call abandoned without usage — `totalCost` is then a lower bound. `false` when every call had known cost. The aggregate counterpart of `ask_end.unpriced` / `BudgetResult.unpriced` — read this instead of scanning `events`. `undefined` only on executions recorded before this field existed |
| `startedAt` | `number` | Start timestamp (ms) |
| `completedAt` | `number \| undefined` | Completion timestamp (ms) |
| `duration` | `number` | Duration in ms |
| `result` | `unknown \| undefined` | Workflow return value (when `status === 'completed'`) |
| `error` | `string \| undefined` | Error message (when `status === 'failed'`) |
| `observation` | `ObservationStatus \| undefined` | Machine-readable trace completeness. New executions write `{ complete: true }` or an incomplete reason: `branch_drain_timeout`, `persistence_truncated`, or `process_interrupted`. `undefined` means the historical row predates this field. All built-in stores persist it; SQLite adds the auto-migrated schema-v5 `observation` column |
| `metadata` | `Record<string, unknown> \| undefined` | Caller-supplied metadata lifted from `ExecuteOptions.metadata` (or `runtime.stream()`'s `options.metadata`). Stable, queryable surface for tags like `userId`, `tenantId`, or correlation ids — filter the results of `runtime.getExecutions()` in process, a page at a time (`limit` + `cursor`) for large histories ([example](migration/execution-history-retention.md#page-through-large-histories)). Persisted by all three built-in stores (`MemoryStore`/`SQLiteStore`/`RedisStore`); `SQLiteStore` adds a `metadata` column in schema v3 (auto-migrated on first open). The internal session control-plane keys `sessionHistory` and `sessionId` are stripped before persistence — they remain readable on `ctx.metadata` for dynamic selectors but don't bloat the queryable surface. The snapshot is `structuredClone`'d so caller mutations to the original `options.metadata` after `execute()`/`stream()` returns don't surface mid-run. Scrubbed to `{ redacted: true }` by Studio's REST endpoints when `config.trace.redact: true`. Secondary indexes are intentionally not provided — `StateStore` is a persistence boundary, not a query engine |

History readers return `HistoricalExecutionInfo = LegacyExecutionInfoV1 |
ExecutionInfoV2`. Missing `eventSchemaVersion` is the v1 sentinel. New writers
emit only v2; built-in stores preserve v1 payloads and do not infer v2 tool
outcomes from legacy event shapes. Narrow on `eventSchemaVersion === 2` before
using `AxlEventV2`-only fields such as `tool_call_end.data.outcome`.

### Eval History

Eval results are automatically persisted when using `runRegisteredEval()`. Historical results are lazy-loaded on first access.

| Method | Returns | Description |
|--------|---------|-------------|
| `runRegisteredEval(name, options?)` | `Promise<unknown>` | Run a registered eval by name. Automatically persists the result to eval history. `options` accepts `{ metadata?, onProgress?, signal?, captureTraces? }` — `metadata: Record<string, unknown>` injects custom metadata, `onProgress: (event: EvalProgressEventShape) => void` fires on `item_done` and `run_done` progress events, `signal: AbortSignal` cancels remaining items, `captureTraces: boolean` populates per-item `EvalItem.traces` on success and failure paths (forwarded to `runEval`) |
| `getEvalHistory()` | `Promise<EvalHistoryEntry[]>` | All eval results, most recent first. Merges in-memory results with historical data from the state store |
| `saveEvalResult(entry)` | `Promise<void>` | Manually save an eval result to history. Replaces any cached entry with the same id rather than shadowing it. Persists to the in-memory cache + `StateStore` and emits an `eval_result` event on the runtime's `EventEmitter` (load-bearing for Studio's live eval-trends aggregation — any custom consumer wanting live eval updates can subscribe via `runtime.on('eval_result', ...)`) |
| `deleteEvalResult(id)` | `Promise<boolean>` | Remove a single eval history entry. Mutates the in-memory cache and delegates to `StateStore.deleteEvalResult?`. Returns `true` if the id existed |
| `eval(config, options?)` | `Promise<unknown>` | Run an ad-hoc eval (not registered). Does **not** auto-persist to history. `options` accepts the same `{ onProgress?, signal?, captureTraces? }` as `runRegisteredEval` |
| `evalCompare(baseline, candidate)` | `Promise<unknown>` | Compare two eval results for regressions/improvements |

`runRegisteredEval` and `eval` also accept `captureRequests`, forwarded verbatim to `runEval`.

Both types in that signature are exported from `@axlsdk/axl` itself —
`RuntimeEvalConfigShape` (the `config` argument of `runtime.eval`) and
`EvalProgressEventShape` (the `onProgress` event) — so a caller can type the
call without importing the optional `@axlsdk/eval` peer dependency.

### Diagnostic artifacts

Storage for [captured requests](observability.md#captured-requests-opt-in), configured by `config.diagnostics.artifacts`:

`CapturedRequestRecord` remains JSONL codec `v: 1`. Its additive fields include
`workflow`, `agent`, `depth`, `sessionId`, `purpose`, `rejectedCallId`, optional
dispatch/settlement timestamps and duration, response finish/identity metadata,
and `partial` stream output on interrupted calls. Captured request messages
retain runtime `origin`, and tool definitions retain explicit `strict` values.
New start lines mark
`captured.continuityCaptured: true` after a continuity-aware request snapshot;
older v1 lines without it have unknown replay fidelity. Oversized end stubs
retain `outcomeStatus`, usage, cost and structural finish/error/timing data while
omitting the response payload. See [record fidelity and redaction](observability.md#what-a-record-contains).
The discriminated `kind: 'external'` variant records a caller-declared operation
by `name` without inventing a provider or model. Eval operation references and
Studio diagnostics retain mixed model/external artifacts.

`foldJournal(lines)` accepts decoded v1 journal lines and returns one validated
`FoldedOperationRecord` per operation id. The union distinguishes
`ModelCallRecord` (`kind: 'chat' | 'stream'`, with provider/model) from
`ExternalOperationRecord` (`kind: 'external'`, with name). Each is `v: 2`;
`modelCallRecordSchema`, `externalOperationRecordSchema`, and
`foldedOperationRecordSchema` validate their respective forms. The exported
`capturedJournalLineSchema` validates a decoded v1 line. An invalid line or
contradictory identity/phase throws `AxlError('INVALID_CAPTURE_JOURNAL')`.
Interleaved operation ids are supported; exact duplicate lines are ignored.
Validation snapshots strict JSON by value, including unknown additive v1
fields, so later mutations to an input line cannot change the folded record.

The model record has `id`, `kind`, `provider`, `model`, optional `purpose`,
`startedAt`/`endedAt`, `ids`, `attributes`, optional `gate`, `request`, `usage`,
`cost`, `costProvenance`, `timing`, `captured`, and a closed `outcome`. Outcome
statuses are `ok`, `error`, `aborted`, `stalled`, `consumer_closed`, and
`unfinished`. A settled stub keeps its known status with `payloadOmitted: true`;
`unfinished` means no end line was captured. Legacy timestamps and purpose are
absent when the journal did not report them. `captured.replayable` is true only
for an unredacted, untruncated request with the continuity marker and no
omissions or provider option values. `redactModelCallRecord(record)` returns a
redacted copy and clears replayability while retaining ids, attributes,
timing, usage, and cost. The folded form is a consumption format; artifacts
continue to store v1 phase lines.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `root` | `string?` | — | Directory for the built-in `FileDiagnosticArtifactStore`. One of `root` or `store` is required for capture |
| `store` | `DiagnosticArtifactStore?` | — | A custom store. Takes precedence over `root` |
| `sweepIntervalMs` | `number` | `60_000` | Reclamation cadence. The timer is `unref`'d and cleared by `runtime.shutdown()` |
| `leaseMs` | `number` | `300_000` | How long a writer's lease survives without renewal before its staged artifact is treated as abandoned. Renewed automatically on a timer for as long as the writer holds the artifact, whether or not it is still writing; stopped at finalize/rollback |
| `maxHoldMs` | `number` | `86_400_000` | Longest one artifact's lease is renewed before the runtime lets go, so a caller that never finalizes cannot pin it forever. Past this the lease expires and the next sweep reclaims it |

| Method | Returns | Description |
|--------|---------|-------------|
| `getEvalResult(id)` | `Promise<EvalHistoryEntry \| undefined>` | One history entry by id, without copying the whole history to find it. Confirmed against `StateStore.getEvalRetention` before it is served, so a row the store has expired or deleted comes back `undefined` and is dropped from the cache rather than republished by a rescore. Returns the cached entry itself, where `getEvalHistory()` returns a copied array — treat it as read-only. `getEvalHistory()` is still served unconfirmed from the cache |
| `getDiagnosticArtifactStore()` | `DiagnosticArtifactStore \| undefined` | The configured store, or `undefined` when capture is not configured |
| `stageDiagnosticArtifact(owner)` | `Promise<{ artifactId, sink }>` | Take a lease and open a bounded sink. Throws `AxlError('DIAGNOSTICS_UNAVAILABLE')` when capture is not configured |
| `finalizeDiagnosticArtifact(id, status, reason?, redaction?)` | `Promise<ArtifactManifest>` | Declare what the writer managed to capture. `redaction` is what the WRITER applied — the store only ever sees already-scrubbed bytes and cannot infer it. It describes ALL the artifact's bytes: an artifact holding copied records may only claim `'applied'` when both halves are scrubbed |
| `rollbackDiagnosticArtifact(id)` | `Promise<void>` | Discard a staged artifact whose history row never landed |
| `copyDiagnosticArtifact(sourceId, owner, options?)` | `Promise<{ artifactId, truncated, bytes, redaction, sink } \| undefined>` | Copy records under a new owner, bounded by `maxBytes`, preserving original operation ids. The copy comes back **staged** and lease-held with a `sink`, so the new owner keeps writing its own calls into the same artifact. `redaction` is what the SOURCE said about the copied bytes |
| `openDiagnosticArtifact(id)` | `Promise<{ manifest, lines } \| undefined>` | Read a **committed** artifact. Returns `undefined` when it is still staged, pending deletion, logically expired, or its owning history row is gone. Read a not-yet-committed artifact through `getDiagnosticArtifactStore()` instead |
| `reconcileDiagnosticArtifacts()` | `Promise<{ removed: string[] }>` | Run a reclamation pass by hand (also runs at startup and on the sweep timer). Reclaiming a committed artifact also rewrites its owning history row's `diagnostics` to `unavailable` (with a `reason` naming the cause), so a stored result never points at bytes that are gone. The rewrite is persisted only while the store still holds the row, so it can never resurrect one that expired or was deleted |

Lifecycle, retention and reclamation rules: [integration.md](integration.md#diagnostic-artifact-storage).

`EvalHistoryEntry`:

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Unique result ID |
| `eval` | `string` | Eval name |
| `timestamp` | `number` | When the eval was run (ms) |
| `data` | `unknown` | Full `EvalResult` object from `@axlsdk/eval` |

### Introspection

| Method | Returns | Description |
|--------|---------|-------------|
| `getWorkflows()` | `Workflow[]` | All registered workflows |
| `getWorkflow(name)` | `Workflow \| undefined` | Look up a workflow by name |
| `getWorkflowNames()` | `string[]` | All registered workflow names |
| `getAgents()` | `Agent[]` | All registered agents |
| `getAgent(name)` | `Agent \| undefined` | Look up an agent by name |
| `getTools()` | `Tool[]` | All registered tools |
| `getTool(name)` | `Tool \| undefined` | Look up a tool by name |
| `getRegisteredEvals()` | `Array<{ name, workflow, dataset, scorers }>` | All registered eval configs |
| `getRegisteredEval(name)` | `{ config, executeWorkflow? } \| undefined` | Look up a specific eval registration |
| `resolveProvider(uri)` | `{ provider, model }` | Resolve a `provider:model` URI to a Provider instance and stripped model name |
| `getStateStore()` | `StateStore` | The runtime's state store instance |
| `getMcpManager()` | `McpManager \| undefined` | The runtime's MCP manager (if initialized) |
| `isRedactEnabled()` | `boolean` | Narrow public getter for `config.trace.redact`. Use this instead of reaching into the config object — the full config was intentionally not exposed because `Readonly<AxlConfig>` is shallow and consumers could mutate nested fields. Used by Studio's REST routes and WS broadcast paths to decide whether to scrub user/LLM content at the observability boundary |

### Lifecycle

| Method | Returns | Description |
|--------|---------|-------------|
| `initializeTelemetry()` | `Promise<void>` | Enable OpenTelemetry span emission. Call before executing workflows |
| `initializeMcp()` | `Promise<void>` | Connect to configured MCP servers |
| `shutdown()` | `Promise<void>` | Abort all in-flight executions and close runtime-owned resources, including the span manager. It does not flush or shut down a supplied or global OpenTelemetry tracer provider; the application owns that provider's lifecycle |

### OpenTelemetry configuration

`AxlConfig.telemetry` accepts `TelemetryConfig`:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean?` | `false` | Enable OTel spans after `runtime.initializeTelemetry()`. `@opentelemetry/api` is an optional peer dependency |
| `tracerProvider` | `unknown?` | Global OTel provider | Application-supplied tracer provider. Axl never flushes or shuts it down |
| `serviceName` | `string?` | `'axl'` | Tracer name passed to `getTracer()` |
| `captureContent` | `boolean?` | `false` | Opt in to GenAI system instructions, input/output messages, and tool-definition attributes. If omitted, `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` (case-insensitive) enables it; any other defined value leaves it off. An explicit `true` or `false` always wins over the environment. `trace.redact: true` suppresses content regardless of this setting. Each content attribute is bounded by `maxContentAttributeBytes` and omitted whole when larger; omitted keys are listed in the span's `axl.gen_ai.content_omitted` string array |
| `maxContentAttributeBytes` | `number?` | `65536` (64 KiB) | UTF-8 bound for each opted-in content attribute (and the stop-sequence array). Must be a positive integer; an invalid value throws `RangeError` when the runtime is constructed. Raise it only if your exporter, collector and backend accept attributes that large |

Inference spans use the optional `SpanManager.startSpan?(name, attributes,
options?)` method, where `options` is `{ kind?: 'client'; startTime?: number }`.
`startTime` is epoch milliseconds at logical call initiation. The returned
`SpanHandle` supports `setAttribute`, `addEvent`, `setStatus`, and `end`;
attributes accept strings, numbers, booleans, and native arrays of each type.
Existing custom managers that implement only `withSpanAsync`,
`addEventToActiveSpan`, and `shutdown` remain valid; Axl skips inference spans
when `startSpan` is absent. See [OpenTelemetry integration](observability.md#opentelemetry-integration)
for span lifetime and content rules.

### Ad-hoc Context and Cost Tracking

See [`runtime.createContext()`](#runtimecreatecontextoptions) and [`runtime.trackCost()`](#runtimetrackcostfn) above.

---

## StateStore

Pluggable persistence interface. Built-in implementations: `MemoryStore` (in-memory, for development), `SQLiteStore` (file-based, for single-process production), `RedisStore` (distributed, for multi-process production).

```typescript
import { AxlRuntime, SQLiteStore, RedisStore } from '@axlsdk/axl';

// String shortcut
const runtime = new AxlRuntime({ state: { store: 'sqlite' } });

// Instance for full control
const runtime2 = new AxlRuntime({
  state: { store: await RedisStore.create('redis://localhost:6379') },
});

// RedisStore with a custom key prefix (e.g. for shared-cluster deployments)
const runtime3 = new AxlRuntime({
  state: {
    store: await RedisStore.create({
      url: 'redis://localhost:6379',
      keyPrefix: 'axl:prod:',
    }),
  },
});
```

### History retention (`HistoryTtls`)

Every built-in store accepts the same retention option for its history:

```typescript
type HistoryTtls = {
  executionHistory?: number | null; // seconds
  evalHistory?: number | null; // seconds
};
```

| Value | Meaning |
|-------|---------|
| positive number | The record expires that many seconds after it is saved |
| `null` | The record never expires (on `RedisStore`, this also opts out of `defaultTtl`) |
| unset | The record never expires (on `RedisStore`, `defaultTtl` applies if set). With `executionHistory` unset, `SQLiteStore` and `RedisStore` (without `defaultTtl`) warn once per process; see [Silencing the retention warning](./migration/execution-history-retention.md#silencing-the-retention-warning) |

| Category | Window |
|----------|--------|
| `executionHistory` | Counted from the record's **last** save. Saving the same execution again restarts it |
| `evalHistory` | Counted from the row's **first** write. Saving the same eval id again keeps its expiry, and so does `updateEvalResult`. A row written without retention stays untimed. Once a row has expired, a new save starts a new window |

Retention applies to records saved while it is configured; existing records keep whatever expiry they had until you run [`applyHistoryRetention`](#applying-retention-to-existing-history). Once a record has expired, no read returns it: `getExecution` returns `null`, listings skip it, and `getEvalRetention` reports `{ exists: false }`. With `evalHistory` set, `getEvalRetention` reports the row's `expiresAt`, which diagnostic artifacts follow. On `MemoryStore` and `SQLiteStore`, deleting an expired record that a later save has not cleaned up yet still returns `true`; `RedisStore` returns `false` once the key has expired. Custom stores own their own retention.

### MemoryStore and SQLiteStore options

```typescript
import { MemoryStore, SQLiteStore } from '@axlsdk/axl';

new MemoryStore({ ttls: { executionHistory: 86_400 }, maxExecutions: 10_000 });
new SQLiteStore('./data/axl.db', { ttls: { executionHistory: 30 * 86_400, evalHistory: null } });

// The same options from runtime config:
new AxlRuntime({ state: { store: 'memory', memory: { maxExecutions: 10_000 } } });
new AxlRuntime({ state: { store: 'sqlite', sqlite: { path: './data/axl.db', ttls: { executionHistory: 86_400 } } } });
```

| Field | Store | Type | Default | Description |
|-------|-------|------|---------|-------------|
| `ttls` | both | `HistoryTtls?` | — (keep forever) | History retention, see above. `SQLiteStore` warns once per process while `executionHistory` is unset; any value, `null` included, silences it. `0`, negative, `NaN`, `Infinity` and non-numbers throw an `AxlError` (`INVALID_CONFIG`) at construction |
| `maxExecutions` | `MemoryStore` | `number?` | `1_000` | Maximum execution records kept; `Infinity` keeps all. A save that goes over the limit removes the oldest in listing order (earliest `startedAt`, then lowest `executionId`), which can be the record just saved. A positive integer or `Infinity`; anything else throws an `AxlError` (`INVALID_CONFIG`) |
| `now` | both | `() => number` | `Date.now` | Clock in epoch milliseconds used for retention. Mainly for tests |

Expired records are removed from storage a batch at a time (up to 100 per save) on later saves of the same kind; there are no background timers. When an execution record is removed this way, or by `maxExecutions`, its checkpoints and saved execution state are removed with it (and, on `MemoryStore`, its streaming buffer). Pending decisions are left alone.

`SQLiteStore` stores the expiry in an `expires_at` column on both history tables, added by schema v6 on first open; rows written before the upgrade keep no expiry until you run [`applyHistoryRetention`](#applying-retention-to-existing-history).

### Listing and paging history

All three built-in stores list executions newest first: by `startedAt` descending, then `executionId` descending. The id tie-break keeps the order the same between calls, even for runs that started in the same millisecond.

Pass a cursor built from the last item of a page to get the next page:

```typescript
const page = await store.listExecutions(100);
const last = page[page.length - 1];
const next = await store.listExecutions(100, {
  cursor: { startedAt: last.startedAt, executionId: last.executionId },
});
```

The next page starts strictly after the cursor, so every run is visited once, including runs that share a `startedAt` across a page boundary. A cursor still works after the run it names is deleted or expires. Expired records are skipped before the limit is applied, so a page holds `limit` records whenever that many remain. Without a limit, the call returns everything after the cursor. The built-in stores set `historyPaging: true` to say they support the cursor.

### Applying retention to existing history

`store.applyHistoryRetention(options)` applies the store's configured retention to history that was saved without one, such as records written before an upgrade or before you set `ttls`, and repairs `RedisStore`'s listing indexes. Axl never calls it; run it when you choose. Guide and examples: [Execution history retention](migration/execution-history-retention.md#apply-retention-to-records-you-already-have).

```typescript
import type { HistoryRetentionCursor } from '@axlsdk/axl';

let cursor: HistoryRetentionCursor | null = null;
do {
  const result = await store.applyHistoryRetention({ kind: 'executions', cursor });
  cursor = result.cursor;
} while (cursor !== null);
```

`HistoryRetentionOptions`:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `kind` | `'executions' \| 'evals'` | required | Which history to process |
| `batchSize` | `number?` | `500` | Records examined per call. A positive integer |
| `cursor` | `HistoryRetentionCursor \| null` | `null` | The `cursor` from the previous call; omit or `null` to start |

Anything else (an unknown `kind`, a `batchSize` that is not a positive integer, a cursor that is not `{ time: number; id: string }`) throws an `AxlError` (`INVALID_ARGUMENT`) before anything is changed.

`HistoryRetentionResult`:

| Field | Type | Description |
|-------|------|-------------|
| `expired` | `number` | Records with no expiry whose window had already passed, deleted by this call |
| `armed` | `number` | Records with no expiry that now have one |
| `indexed` | `number` | `RedisStore`: records that already had a TTL, added to the expiry index so later saves clean up their listing entries. Always `0` on `MemoryStore` and `SQLiteStore` |
| `deadIndexEntries` | `number` | `RedisStore`: listing entries whose record no longer exists, removed. Always `0` on `MemoryStore` and `SQLiteStore` |
| `cursor` | `HistoryRetentionCursor \| null` | Pass it to the next call; `null` when the walk is finished |

`HistoryRetentionCursor` is `{ time: number; id: string }`: the last record of the batch, where `time` is `startedAt` for executions and `timestamp` for eval results. It is plain JSON, so it can be stored and passed back later.

What a call does:

- **Walk order.** Oldest first, by `(startedAt, executionId)` for executions and `(timestamp, id)` for eval results, starting strictly after the cursor. The cursor is a position, not an offset, so records deleted or expired behind it never cause a record to be skipped or counted twice.
- **Records with no expiry**, when a retention is set for `kind`: the window counts from the record's last save, which is `completedAt` for executions (or `startedAt` when a record has none) and `timestamp` for eval results. A record whose window has already passed (`now >= lastSave + retention`) is deleted, along with its checkpoints and saved execution state on `MemoryStore` and `SQLiteStore`. Any other record gets `expiresAt = lastSave + retention`.
- **Records with an expiry** keep it.
- **No retention set** for `kind` (unset or `null`): nothing is deleted or given an expiry. `RedisStore` still repairs its indexes.
- **Concurrent use.** A record saved again during the call keeps the expiry that save gave it, and a record deleted during the call is never brought back or re-listed. `SQLiteStore` runs each batch in one immediate transaction; `RedisStore` uses `PEXPIREAT … NX`, so it only touches keys that still have no TTL.
- **Idempotent.** Running it to completion a second time reports all zeros and changes nothing.

Per store:

| Store | Notes |
|-------|-------|
| `MemoryStore` | Every record is saved under the retention the store was built with, so a run finds nothing to change. The method exists so the same maintenance code works on every built-in store |
| `SQLiteStore` | Acts on rows whose `expires_at` is `NULL` |
| `RedisStore` | Also adds records already timed before 0.27.0 to its expiry index (`indexed`), removes listing entries whose record is gone (`deadIndexEntries`), and on the first call of a walk backfills the time index if it is behind (see `skipMigration`). The members that share the cursor's `startedAt` are read in full on each call. Needs the same Redis version and `EVAL` permission as the rest of `RedisStore` (see [RedisStore options](#redisstore-options)); without `EVAL` the call fails |

### RedisStore options

`RedisStore` requires Redis 7.0 or newer. It saves session turns and cleans up its listing indexes with small Lua scripts, so the Redis user also needs permission to run `EVAL`. If your ACL denies scripting, saves still succeed, the indexes are not cleaned up, and the store prints a one-time warning per history kind saying the cleanup failed.

`RedisStore.create()` accepts either a URL string (back-compat) or an options object. `store.isConnected` reports whether the store can send commands right now: `false` while reconnecting and after `close()`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `url` | `string?` | `'redis://localhost:6379'` | Redis connection URL |
| `keyPrefix` | `string?` | `'axl:'` | Prepended to every key written by this store. Concatenated as-given — no normalization (include the trailing colon if you want one). Empty string is rejected. Useful when two Axl deployments share a Redis cluster, or when coexisting with other applications' keys |
| `onConnectionEvent` | `(event: RedisConnectionEvent) => void` | — | Called with `{ type: 'error', error }` when the connection is lost, for each failed reconnect attempt, and when `responseTimeoutMs` drops an unresponsive connection, and `{ type: 'reconnected' }` when it comes back. With `waitForConnection: false`, `{ type: 'connected' }` comes once, on the first connection. Replaces the default logging of one line per outage and one on recovery. Not called for a failed `create()` or after `close()`. If it throws or rejects, the failure goes to `console.error` and is otherwise ignored. See [Riding out a Redis outage](./integration.md#riding-out-a-redis-outage) |
| `responseTimeoutMs` | `number?` | off | Drop the connection and reconnect when a health-check `PING` goes unanswered for this many milliseconds. Must be positive. Also limits how long `create()` waits for the connection. Applies to the whole connection, so set it above your slowest expected command. See [When Redis stops answering](./integration.md#when-redis-stops-answering) |
| `waitForConnection` | `boolean?` | `true` | Set to `false` so that `create()` returns right away and the store connects in the background, retrying until Redis is available. Requires `responseTimeoutMs`. See [Starting while Redis is down](./integration.md#starting-while-redis-is-down) |
| `skipMigration` | `boolean?` | `false` | Skip the one-time lazy backfill of the execution / eval-history sorted-set indexes on startup. Set to `true` for installs at six-figure execution counts where the startup cost is unacceptable, then call `store.backfillExecutionIndex()` / `store.backfillEvalIndex()` manually during a maintenance window. Until then, `listExecutions` / `listEvalResults` fall back to the legacy SET + N×GET + JS-sort read path — correct but slow at scale |
| `defaultTtl` | `number?` | — | Default TTL in **seconds** applied to every TTL-capable storage category. Without a TTL, every `save*` accumulates forever — strongly recommended in production |
| `ttls` | `object?` | — | Per-category TTL overrides in seconds (`session`, `sessionMeta`, `checkpoint`, `executionState`, `executionHistory`, `evalHistory`, `memory`, `streamingEvents`). Set a category to `null` to explicitly opt out even when `defaultTtl` is set. `pendingDecision` is intentionally NOT configurable — pending decisions share a hash, so a TTL would expire all of them at once. **Window semantics:** `memory`, `session`, and `sessionMeta` are sliding (every write refreshes TTL — active users keep their data, inactive users forget; reads do NOT refresh); `checkpoint` and `streamingEvents` are fixed from the first write (TTL set once); `executionState` and `executionHistory` restart their window on every save; `evalHistory` is fixed from the row's first write, as described in [History retention](#history-retention-historyttls). **`streamingEvents` is opt-in only** — does NOT fall back to `defaultTtl`. Must be longer than your max time-between-restarts or `recoverIncompleteStreams()` will miss crashed-run buffers that aged out before the next process started. Non-positive and non-finite values (`0`, negative, `NaN`, `Infinity`) are defensively treated as no-TTL. Per-category TTLs are independent. Legacy memory entries (pre-`memory-methods` patch) migrate forward on first read with the configured TTL applied. `listPendingExecutions` self-prunes stale ids when their `executionState` blob has TTL-evicted |

**History listing indexes.** Redis can't expire individual set members, so with `executionHistory` or `evalHistory` set, each history save also removes listing entries for up to 100 expired records. A record saved again in the meantime stays listed, and records saved without a TTL are never touched. Entries from records that expired before the upgrade stay until you run [`applyHistoryRetention`](#applying-retention-to-existing-history).

### Provider configuration

`config.providers.<name>` (`ProviderConfig`) accepts:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `apiKey` | `string \| (() => string \| Promise<string>)` | env var | API key, or a function (`ApiKeySource`) resolved **per request** for expiring credentials (Azure-Entra, Bedrock short-term, Databricks/IBM OAuth) — your callback owns refresh/caching. Falls back to the provider's env var (e.g. `OPENAI_API_KEY`) |
| `baseUrl` | `string` | provider default | Override the API base URL (proxies, gateways) |
| `dangerouslyAllowInsecureHttp` | `boolean` | `false` | Permit a non-loopback HTTP `baseUrl` for this provider block. Without it, built-in providers accept HTTPS plus literal loopback HTTP (`localhost`, IPv4 `127/8`, IPv6 `::1`) and reject all other HTTP before async credential callbacks or network I/O. Does not permit malformed/non-HTTP(S) URLs. `openai-responses` inherits it from `openai` only when its own block is absent |
| `authHeader` | `AuthHeader` | profile default | OpenAI-compatible presets only: override the profile auth header shape. Use `providers.azure.authHeader: 'bearer'` with an Entra token callback; the Azure preset defaults to `'api-key'` for API-key auth |
| `rateLimit` | `RateLimitConfig` | — | Client-side rate governor for this provider's chat calls. See below. Every built-in chat provider has a governor even without this block, so a rate-limit 429 pauses the scope and retries on its own budget by default (`adaptive`); on first-party OpenAI and Anthropic (their default endpoint origins only) a spend-cap 429 fails fast. Governors are pooled per runtime, **one per scope** = provider family (`openai` for both `openai` and `openai-responses`) + base-URL origin + credential source + model. `openai-responses` inherits the `openai` block (incl. `rateLimit`) when it has no config of its own, and on the same key and origin both adapters share one governor per model. Two blocks reaching one scope use the strictest value per field, with one `console.warn` |

**`RateLimitConfig`** — proactive pacing through the shared `fetchWithRetry` chokepoint (complementary to the automatic 429/503/529 backoff). Exported from `@axlsdk/axl` alongside the `RateLimiter` class.

| Field | Type | Description |
|-------|------|-------------|
| `maxConcurrent` | `number` | Max requests in flight per scope (one model on one account, see above). Finite integer ≥ 1; invalid values disable the cap (with a `console.warn`). `1` serializes (a throughput floor, not a deadlock — permits aren't held across a nested `ctx.ask()`) |
| `minIntervalMs` | `number` | Minimum ms between successive request *grants* (global spacing, no burst bucket) |
| `acquireTimeoutMs` | `number` | If set, a call queued longer than this for its **first** permit rejects (fail loud) instead of hanging on a misconfigured cap. A call arriving during a rate-limit pause starts this clock only once the pause ends; a call already queued when a pause begins keeps its clock running through it. Once queued, the clock also counts adaptive-pacing waits and the time spent behind priority retriers (each spaced by the adaptive interval), so a tight value can reject calls that pacing is only delaying. A retry's re-acquire after a rate-limit 429 is exempt. This admission bound is separate from `ctx.ask.timeout`, which is checked between turns and does not cap the queue. |
| `adaptive` | `boolean` | Default `true` on every built-in chat provider. A rate-limit 429 pauses the scope for the exponential backoff (lengthened, never shortened, by `Retry-After`/`retry-after-ms`; clamped at 60 s), retries on `maxRateLimitRetries`, then paces the scope adaptively until it stops being throttled. Spend-cap 429s fail fast only on first-party OpenAI and Anthropic (their default origins); elsewhere every 429 counts as a rate limit. `false` restores the plain path: a 429 shares the transient budget and nothing pauses or paces. Two blocks on one scope: `true` wins. Ignored by a directly constructed `RateLimiter`. Details: [providers.md → Rate limiting](providers.md#rate-limiting) |
| `maxRateLimitRetries` | `number` | Default `8`. Retries after a rate-limit 429 where `adaptive` applies, separate from the 2 transient (`503`/`529`/network) retries. Integer ≥ 0; invalid values warn and use the default. Two blocks on one scope: the smaller wins |

> **Scope:** caps request *concurrency*, not token throughput (TPM) — a permit releases at response headers. Governs **chat calls only** (transcription providers apply the same static caps through their own non-adaptive per-instance limiter; memory embedder calls are ungoverned) and is **per runtime and scope**: never shared across processes, and shared across runtimes only when one provider instance is registered in both. Full caveats in [providers.md → Rate limiting](providers.md#rate-limiting).

### `CallTiming`

Per-call latency breakdown. Reported by all four built-in chat adapters on
`ProviderResponse.timing` (from `chat()`), on the terminal `done` stream chunk (from
`stream()`), on [`ProviderError.timing`](#providererror-fields) when the call failed with a
response, and copied onto `agent_call_end.timing` on both the success and the error path.
Exported from `@axlsdk/axl`.

Every field is a non-negative millisecond count derived from `Date.now()` deltas — the same
clock as `duration`. The whole block is optional: a custom `Provider` that omits it stays
valid, so treat every field as possibly absent.

| Field | Type | Description |
|-------|------|-------------|
| `queuedMs` | `number` | Every wait Axl imposes on itself: the first permit (concurrency cap), `minIntervalMs` spacing, adaptive pacing after a rate-limit 429, a rate-limit pause on the scope, and the re-acquire after a rate-limit 429. `0` when nothing waited. Self-imposed wait, not provider latency |
| `attempts` | `number` | Requests actually sent for this call, including the final one (≥ 1). A call held back by a pause before sending is not an attempt |
| `rateLimitRetries` | `number?` | Rate-limit 429s this call received **and retried**. A returned 429 (spend cap, or the last one once the budget is spent) and `503`/`529`/network retries are not counted. Built-in adapters always set it (`0` when none) |
| `retryMs` | `number` | First attempt's dispatch → final attempt's dispatch, **minus** the self-imposed waits inside that span (already in `queuedMs`): failed attempts plus their `503`/`529`/network backoff sleeps. Disjoint from `queuedMs`, so `queuedMs + retryMs` never exceeds the call's wall clock. `0` for a single attempt |
| `ttfbMs` | `number` | Final dispatch → response headers |
| `firstTokenMs` | `number?` | Final dispatch → first `text_delta`/`thinking_delta`, excluding consumer suspension after an earlier non-content chunk such as a tool delta. **Streaming only**, and absent on a stream that ends without a content delta. The model-discriminating figure — headers arrive at roughly one round trip regardless of model, first token does not |
| `wireMs` | `number` | Time attributable to the provider. `chat()`: final dispatch → response body parsed. `stream()`: `ttfbMs` plus cumulative body-read waits, floored at `firstTokenMs` when content arrives. Thus `wireMs >= firstTokenMs`; parsing needed to deliver the first delta is included, while pauses after a yielded delta (event fan-out, tool-call buffering, a slow `ctx.events` consumer) remain excluded |

`agent_call_end.duration` is unchanged and still measures the whole turn's wall clock,
queue and retries included. `timing` sits beside it; it does not replace it. Nothing in core
sums `timing` across the calls of one ask — a sum across parallel branches would exceed wall
clock. See [providers.md → Rate limiting](providers.md#rate-limiting) for what
`queuedMs` does and does not bound under streaming.

### MCP server configuration

Each `config.mcp.servers` entry (`McpServerConfig`) accepts:

| Field | Type | Description |
|-------|------|-------------|
| `name` | `string` | Server name referenced by `agent({ mcp: [...] })` |
| `command` | `string?` | Executable for a stdio MCP server |
| `args` | `string[]?` | Arguments passed to the stdio command |
| `env` | `Record<string, string>?` | Additional environment for the stdio child process |
| `uri` | `string?` | HTTP MCP endpoint. HTTPS and literal loopback HTTP are allowed by default; other HTTP fails before network I/O |
| `dangerouslyAllowInsecureHttp` | `boolean?` | Permit this one HTTP MCP endpoint to use non-loopback plaintext HTTP. Prefer HTTPS |

HTTP MCP requests use `redirect: 'manual'` and are never automatically retried,
because a tool call may be non-idempotent. Configure the final endpoint URI.

### Provider profiles

The generic `OpenAICompatibleProvider` is parameterized by a `ProviderProfile`. Built-in
presets (OpenRouter, Azure, xAI, DeepSeek, Mistral, Groq, Bedrock,
ollama/vllm/lmstudio/llamacpp/sglang) are profiles; build your own by cloning one. Guide:
[providers.md → presets](providers.md#openai-compatible-providers--presets).

**`ProviderProfile`**

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | `string` | — | Machine name = `Provider.name` and the `provider:` URI key |
| `label` | `string` | `name` | Human label used in error messages |
| `defaultBaseUrl` | `string` | — | Base URL when neither config `baseUrl` nor `envBaseUrl` is set |
| `envBaseUrl` | `string` | — | Env var consulted for the base URL |
| `envApiKey` | `string` | — | Env var consulted for the API key |
| `authHeader` | `AuthHeader` | `'bearer'` | `'bearer'` (`Authorization: Bearer`), `'api-key'` (Azure), or `{ header, scheme? }` |
| `headers` | `Record<string,string>` | — | Static headers merged into every request |
| `allowMissingApiKey` | `boolean` | `false` | Allow an empty key (local servers) → no auth header sent |
| `pricing` | `PricingSource` | — | How per-call cost is derived |
| `reasoning` | `ReasoningProfile` | — | Effort emission + reasoning capture/round-trip |
| `capabilities` | `CapabilityFlags` | — | Wire-quirk flags |
| `roleFor` | `(role, model) => string` | identity | Map a message role to the wire role (OpenAI: `system`→`developer` on o-series) |
| `maxTokensField` | `'max_completion_tokens' \| 'max_tokens'` | `'max_completion_tokens'` | Output-token field name |
| `parallelToolCalls` | `PerModel<boolean>` | off | Send `parallel_tool_calls: true` when tools are present |
| `requestDefaults` | `Record<string,unknown>` | — | Static body fields merged before `providerOptions` |

**`PricingSource`** — `{ kind: 'table'; table: PricingTable; match?: 'prefix' | 'exact' }` · `{ kind: 'from-response' }` (provider returns `usage.cost`) · `{ kind: 'zero' }` (local) · `{ kind: 'unknown' }`. Custom tables default to prefix matching for compatibility; built-in current catalogs use exact matching. A table miss yields `cost: undefined`, never `0`. A `PricingTable` cannot express an audio rate, so a table-priced profile also yields `undefined` on a call whose usage reports a non-zero `audio_input_tokens` rather than billing those tokens at its text input rate.

**Provider usage** — `ProviderResponse.usage` and terminal stream chunks expose
`prompt_tokens`, `completion_tokens`, `total_tokens`, and optional `reasoning_tokens`,
`cached_tokens`, `cache_write_tokens`, `audio_input_tokens`, and `audio_output_tokens`.
Anthropic cache creation is included in
`cache_write_tokens`; when the response provides 5-minute and 1-hour TTL buckets, Axl prices
each bucket at its actual multiplier. Aggregate-only cache-write usage remains observable but
is deliberately unpriced.

**Provider response metadata** — `ProviderResponse` and terminal `StreamChunk`
(`type: 'done'`) can carry four optional fields:

| Field | Type | Meaning |
|---|---|---|
| `finishReason` | `'stop' \| 'length' \| 'tool_calls' \| 'content_filter' \| 'refusal' \| 'other'` | Provider-neutral terminal reason; an unrecognized reported reason maps to `'other'` |
| `rawFinishReason` | `string` | The vendor's reported finish reason or terminal status used for normalization |
| `responseId` | `string` | Provider-reported response identifier |
| `responseModel` | `string` | Provider-reported serving model |

Missing wire fields remain absent. In particular, `responseModel` is never
filled from the requested model. See [provider mappings](providers.md#response-metadata).

`ProviderResponse.diagnostics?.reasoningContextReset` and the terminal stream
`done.diagnostics` carry the same `ReasoningContextReset`: `droppedBlocks` plus
per-reason counts (`prefix_binding_mismatch`, `model_binding_mismatch`,
`organization_binding_mismatch`, `end_user_binding_mismatch`, `other`, and
`client_prefix_rewrite` for removals Axl made itself before a `maxContext`
summary). Never the signed block, transformation path, or raw response.
Custom providers may omit `diagnostics`.

`audio_input_tokens` / `audio_output_tokens` are the audio share of
`prompt_tokens` / `completion_tokens`, populated on every lane that reports the
split — `openai:` and `openrouter:` from `prompt_tokens_details.audio_tokens` /
`completion_tokens_details.audio_tokens`, `openai-responses:` from
`input_tokens_details.audio_tokens` / `output_tokens_details.audio_tokens`, and
`google:` Interactions from `input_tokens_by_modality`. Both fields are **absent, never `0`**, when the
provider reported no split or reported an unusable count, so a consumer can
distinguish "no audio" from "not reported"; `prompt_tokens` remains the folded
total. Both usage shapes carry them identically, so a streaming consumer sees
the same fields as `chat()`. `AxlEventBase.tokens` is deliberately NOT widened
with a modality bucket. The public `PricingTable` type is unchanged: audio
rates live on the built-in `openai:` and `google:` catalogs only, so a
third-party profile cannot declare one.

**`ReasoningProfile`** — `{ emit: ReasoningEmit; capture: ReasoningCapture; roundTrip?: ReasoningRoundTrip }`.
- `capture`: `'none'` · `'reasoning_content'` · `'reasoning'` · `'reasoning_details'` · `'think_tags'` (inline `<think>`).
- `roundTrip`: `'none'` (default) · `'on-tool-call-turns'` (echo captured reasoning only on assistant turns that carried `tool_calls`).
- Helpers: `reasoningEffortEmit(map)` writes top-level `reasoning_effort`; `reasoningObjectEmit(mapEffort)` writes OpenRouter's `reasoning` object (effort XOR `max_tokens`).

**`CapabilityFlags`** — `emitsMessageName?` (default `true`) · `forbiddenParams?: PerModel<string[]>` (strip engine-computed values, preserve user `providerOptions`) · `supportsJsonSchema?: PerModel<boolean>` (default `true`; falls back to `json_object`) · `supportsStreamUsage?` (default `true`) · `inputModalities?: ProfileInputModalities`.

**`ProfileInputModalities`** — `{ image?: { sources }, audio?: { sources, formats } }`. Declaring a modality here is the **only** way an OpenAI-compatible profile opts in to rich input on that wire format: the engine derives `inputCapabilities`, `validateInput`, and its rich-part builder from this object, never from the provider's name. A profile that omits a modality rejects it locally with `UnsupportedModelInputError` before dispatch, and a blank effective model declares nothing. `sources` are the accepted source kinds (`InputMediaSource['type'][]` for image, `RecordedAudioSource['type'][]` for audio — audio has no `url`). `audio.formats` is the closed media type → `input_audio.format` table. The built-in OpenAI (`wav`/`mp3` only) and OpenRouter tables live in `packages/axl/src/providers/audio-format.ts` and are **not** on the public barrel, so a custom profile supplies its own literal table. A media type absent from the table is a local rejection, never a guessed format token. See [Multimodal model input](./multimodal-input.md#media-types-and-wire-formats).

**`PerModel<T>`** = `T | ((model: string) => T)` — a value, or a function resolved per call against the model id (for providers whose constraints differ by model).

### State configuration

`config.state` accepts the following options:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `store` | `'memory' \| 'sqlite' \| StateStore` | `'memory'` | Backend implementation. Pass an instance for `RedisStore` (use `await RedisStore.create(url)`) or a custom store |
| `sqlite` | `{ path: string; ttls?: HistoryTtls }` | — | Options for the store built by `store: 'sqlite'`. `path` is the database file (`./data/axl.db` when `sqlite` is omitted); `ttls` is passed to the store as its history retention (see [SQLiteStore options](#memorystore-and-sqlitestore-options)) |
| `memory` | `{ ttls?: HistoryTtls; maxExecutions?: number }` | — | Options for the store built by `store: 'memory'` (the default): history retention and a cap on execution records, which keeps the newest 1 000 unless you set `maxExecutions` (see [MemoryStore options](#memorystore-and-sqlitestore-options)). Invalid values throw when the runtime is constructed |
| `recentExecutionsCacheSize` | `number` | `1_000` | How many recently finished runs the runtime keeps in process for a store that cannot keep execution history itself (it lacks `saveExecution` or `listExecutions`). The cache stands in for the missing methods: listing, and by-id reads when the store cannot fetch by id either. A store that saves and lists but has no `getExecution` needs no cache; by-id reads scan its listing. The least recently used run is dropped first. Never used for the built-in stores. `0` turns it off. Must be a non-negative integer; other values throw `AxlError` (`INVALID_CONFIG`) at construction |
| `maxEventsPerExecution` | `number` | `50_000` | Maximum number of events retained in `ExecutionInfo.events` per execution. When the cap is hit, subsequent events are dropped from the array (with a sentinel `log` event recording the truncation) — but the trace channel (`runtime.on('trace')`) and WS broadcast continue to receive every event, so live observability isn't degraded. Must be a positive integer or `Infinity` (explicit unbounded opt-out — only safe for short-lived executions). Pathological values (`0`, negative, fractional, `NaN`) are rejected at construction with a `RangeError` |
| `persist` | `'terminal' \| 'streaming'` | `'terminal'` | When to write events to the state store. `'terminal'` (default, back-compat): events buffered in memory, written at the terminal `done`/`error` event. Fastest path; if the process crashes mid-run, events are lost. `'streaming'`: events batched and written throughout the run via `StateStore.appendStreamingEvents`; on a process crash, call `runtime.recoverIncompleteStreams()` from the next process to reconstruct a partial `ExecutionInfo` from the surviving buffer. Excluded from streaming flush: `token`, `partial_object`, `string_delta` (high-volume stream-only, reconstructable from persisted `agent_call_end.data`) |
| `streamingBatchSize` | `number` | `100` | Number of events buffered before flushing to the streaming store. Set to `1` for per-event flush (highest durability, one Redis round-trip per emit — adds latency proportional to RTT). Only meaningful when `persist === 'streaming'` |
| `streamingBatchInterval` | `number` | `1000` | Max milliseconds between flushes when the batch hasn't filled up. With `streamingBatchSize`, bounds the "events lost on crash" window. Only meaningful when `persist === 'streaming'` |

### Required Methods

Every `StateStore` implementation must provide these methods.

**Checkpoints** (named result storage within an execution scope):

| Method | Description |
|--------|-------------|
| `saveCheckpoint(executionId, name, data)` | Save a checkpoint under a caller-supplied stable name |
| `getCheckpoint(executionId, name)` | Look up a specific checkpoint by name (returns `null` if missing) |

**Sessions**:

| Method | Description |
|--------|-------------|
| `saveSession(sessionId, history)` | Save session message history |
| `getSession(sessionId)` | Get session message history (returns `[]` if not found) |
| `updateSession?(sessionId, update)` | Optional. Replace a session's history based on what's stored, without overwriting a write from another process. `update` receives the stored history, or `null` if there is none, and returns the new history, or `null` to write nothing. It may run more than once, so the read and write must be atomic. Sessions use `saveSession` on a store without it |
| `deleteSession(sessionId)` | Delete a session and its metadata |
| `saveSessionMeta(sessionId, key, value)` | Save session metadata (e.g., context summaries) |
| `getSessionMeta(sessionId, key)` | Get session metadata |

**Human-in-the-loop decisions**:

| Method | Description |
|--------|-------------|
| `savePendingDecision(executionId, decision)` | Persist a pending human decision |
| `getPendingDecisions()` | List all pending decisions |
| `resolveDecision(executionId, result)` | Resolve a pending decision |

**Legacy execution-state storage** (retained for custom-store compatibility; the runtime does not automatically resume it):

| Method | Description |
|--------|-------------|
| `saveExecutionState(executionId, state)` | Save an application-managed execution-state record |
| `getExecutionState(executionId)` | Get execution state |
| `listPendingExecutions()` | List execution IDs with status `'waiting'` |

### Optional Methods

These methods are optional (`?` on the interface). The runtime checks for their existence before calling. All three built-in stores implement all optional methods.

**Memory** (for `ctx.remember()` / `ctx.recall()` / `ctx.forget()`):

| Method | Description |
|--------|-------------|
| `saveMemory?(scope, key, value)` | Save a memory entry |
| `getMemory?(scope, key)` | Get a memory entry |
| `getAllMemory?(scope)` | Get all entries for a scope |
| `deleteMemory?(scope, key)` | Delete a memory entry |

**Execution history** (for `runtime.getExecutions()`):

| Method | Description |
|--------|-------------|
| `saveExecution?(execution)` | Save a completed/failed `ExecutionInfo` to history |
| `getExecution?(executionId)` | Get a specific execution from history |
| `listExecutions?(limit?, options?)` | List recent executions, most recent first. Pass `undefined` for no limit. `options.cursor` (`ExecutionCursor`: `{ startedAt, executionId }`) asks for the page strictly after that position, in `(startedAt DESC, executionId DESC)` order. Honor it only if you also set `historyPaging` |
| `historyPaging?` | `true` when `listExecutions` honors `options.cursor`. Leave it unset otherwise: the runtime then lists your whole history and pages it in process, which is correct but reads everything for every page. See [Listing and paging history](#listing-and-paging-history) |
| `deleteExecution?(executionId)` | Delete an execution from history. Returns `true` if an entry was removed. Symmetric to `deleteEvalResult` |
| `appendStreamingEvents?(executionId, events)` | Append a batch of events to the streaming buffer. Called by the runtime when `state.persist: 'streaming'` is configured. Should register the executionId in an in-flight index on first call |
| `finalizeStreamingEvents?(executionId)` | Delete the streaming buffer + un-register from the in-flight index. Called by the runtime after the canonical `executionHistory` blob has been written |
| `listStreamingExecutions?()` | List execution IDs that have a streaming buffer but no corresponding completed `executionHistory`. Used by `runtime.recoverIncompleteStreams()` |
| `getStreamingEvents?(executionId)` | Read the events accumulated in the streaming buffer for an execution. Returns `[]` if no buffer exists |

**Eval history** (for `runtime.getEvalHistory()`):

| Method | Description |
|--------|-------------|
| `saveEvalResult?(entry)` | Save an `EvalHistoryEntry` to history |
| `listEvalResults?(limit?)` | List eval results, most recent first. Pass `undefined` for no limit |

**Introspection and lifecycle**:

| Method | Description |
|--------|-------------|
| `listSessions?()` | List the IDs of sessions that still exist (used by Studio's session browser). On `RedisStore`, this also removes the IDs and metadata of expired sessions |
| `close?()` | Close the underlying connection (called by `runtime.shutdown()`). `RedisStore` waits at most 2 seconds for Redis to answer, and closes at once while disconnected |
| `deleteCheckpoints?(executionId)` | Delete all checkpoints for an execution (called on successful completion). If it rejects, the failure is logged and the run still succeeds |
| `applyHistoryRetention?(options)` | Apply your store's retention to history saved without one, one batch per call, resuming from a cursor. Never called by the runtime; implement it if you want the same maintenance call as the built-ins. Contract: [Applying retention to existing history](#applying-retention-to-existing-history) |

### Implementing a Custom StateStore

Implement the required methods. Optional methods are only called if they exist on the object — omitting them is safe.

```typescript
import type { StateStore } from '@axlsdk/axl';

class MyStore implements StateStore {
  // Required: implement all checkpoint, session, decision, and execution state methods
  // Optional: implement saveExecution/listExecutions for execution history,
  //           saveEvalResult/listEvalResults for eval history, etc.

  // Optional, but REQUIRED to host captured-request artifacts: report whether
  // an eval history row still exists and when it expires, so an artifact is
  // never served — or retained — past its owner.
  async getEvalRetention(id: string): Promise<{ exists: boolean; expiresAt?: number }> {
    return { exists: await this.has(id) }; // omit expiresAt when rows never expire
  }

  // Optional. An UPDATE-ONLY, retention-neutral write: replace a row that is
  // already there, return false rather than create one, and leave its expiry
  // exactly as it was. The runtime writes every CORRECTION through this — a
  // diagnostics sweep rewriting a row whose artifact it just reclaimed, a
  // commit failure downgrading one — because such a write must never be able
  // to resurrect a row deleted or expired since the correction was computed.
  // Checking first and then saving does not close that window; only the store
  // can, so implement it atomically (`SET ... XX KEEPTTL`, `UPDATE ... WHERE
  // id = ?`). Omit it and corrections are simply not persisted.
  async updateEvalResult(entry: EvalHistoryEntry): Promise<boolean> {
    return (await this.replaceIfPresent(entry.id, entry)) ?? false;
  }
}

const runtime = new AxlRuntime({ state: { store: new MyStore() } });
```

---

## AxlEvent

Every agent call, tool invocation, handoff, and system event emits an `AxlEvent`.
`AxlEvent` is the live v2 contract and always carries `schemaVersion: 2`.
These events accumulate in `ExecutionInfo.events` and are broadcast via
WebSocket in Studio. The wire format (streaming) and trace format (persisted)
are the same shape — no translation layer. Stored readers use
`HistoricalAxlEvent` for the v1/v2 union.

```typescript
import type { AxlEvent, AxlEventType, AxlEventOf, AskScoped } from '@axlsdk/axl';
```

> Renamed from `TraceEvent`/`StreamEvent` in 0.16.0. See the [migration guide](./migration/unified-event-model.md) for the full diff.

### `AxlEventBase` (common fields on every variant)

| Field | Type | Description |
|-------|------|-------------|
| `schemaVersion` | `2` | Required event-schema discriminator on every live v2 event |
| `executionId` | `string` | Execution this event belongs to |
| `step` | `number` | Monotonic per-execution step counter, shared across nested asks via `AsyncLocalStorage` |
| `type` | `AxlEventType` | See `AXL_EVENT_TYPES` below |
| `workflow` | `string?` | Workflow name (auto-stamped from the active context) |
| `agent` | `string?` | Agent name. Required on variants like `agent_call_start`/`agent_call_end` |
| `tool` | `string?` | Tool name (on tool-related events) |
| `model` | `string?` | Model URI (on agent-related events) |
| `promptVersion` | `string?` | Agent version (on agent-related events) |
| `cost` | `number?` | Known cost in USD for this step. `ask_end.cost` is always the known per-ask rollup; `agent_call_end.cost` may be absent on failures or unknown-cost calls. **See the double-counting note below.** |
| `tokens` | `{ input?, output?, reasoning? }?` | Token usage from the provider (on `agent_call_end` events). Maps from `ProviderResponse.usage` |
| `duration` | `number?` | Duration in ms (set on `_end` variants) |
| `timing` | `CallTiming?` | Per-call latency breakdown on `agent_call_end`, when the provider reported one — on the error path too, whenever the provider returned a response. Additive beside `duration` — see [`CallTiming`](#calltiming) |
| `data` | event-specific | Variant-specific payload — narrow via `type` |
| `timestamp` | `number` | Event timestamp (ms) |

### `AskScoped` (mixin on every event originating within `ctx.ask()`)

| Field | Type | Description |
|-------|------|-------------|
| `askId` | `string` | UUID for this ask invocation. Stable for all events emitted within a single `ctx.ask()` |
| `parentAskId` | `string?` | The enclosing ask (absent on the root) |
| `depth` | `number` | `0` for root, `+1` per nested `ctx.ask()` |
| `agent` | `string?` | Emitting agent's name |

`handoff_start` and `handoff_return` are the single exception — they span two asks atomically and carry `fromAskId` / `toAskId` / `sourceDepth` / `targetDepth` instead.

### `AxlEvent` variants

`AxlEvent` is a **discriminated union** over `type`. Narrow via `event.type === 'agent_call_end'` etc. Use `AxlEventOf<'agent_call_end'>` to extract a specific variant.

| `type` | Mixin | Required variant fields | When emitted |
|---|---|---|---|
| `workflow_start` / `workflow_end` | — | `workflow`, `data: WorkflowStartData/WorkflowEndData` | Workflow lifecycle |
| `transcription_start` | — | `transcriptionId`, `model?`, `data: { provider?, model?, audio: { source, bytes?, mediaType? } }` | Immediately before a dedicated `ctx.transcribe()` operation. `bytes` is present only for a bytes source; raw audio/base64/reference are never emitted. |
| `transcription_end` | — | `transcriptionId`, `model?`, `duration`, `cost?`, `unpriced?`, `tokens?`, `data: { status, provider?, model?, audio?, text?, usage?, pricingStatus?, cleanupStatus?, error?, errorCode?, providerError?: { status, retryable, retryAfterMs?, requestId? } }` | Exactly once after transcription completes, fails, or aborts. Provider failures retain only safe HTTP diagnostics. `text` is present on an unredacted successful event and scrubbed by `trace.redact`; raw audio/base64/reference/provider body are never emitted. |
| `ask_start` | `AskScoped` | `prompt: string` | Top of every `ctx.ask()` |
| `ask_end` | `AskScoped` | `outcome: { ok: true, result } \| { ok: false, error }`, `cost`, `duration` | Every `ctx.ask()` exit. Ask-internal failures surface here, NOT via the workflow-level `error` event |
| `agent_call_start` | `AskScoped` | `agent: string`, `model: string`, `turn: number`, `data: AgentCallStartData` | Before each LLM call, including context-management summary generation (`data.purpose: 'summary'`) |
| `agent_call_end` | `AskScoped` | `agent: string`, `model: string`, `cost?: number`, `unpriced?: boolean`, `duration: number`, `timing?: CallTiming`, `data: AgentCallEndData` | After each LLM call settles, including context-management summary generation. `unpriced` marks an explicit unknown-cost lower bound, including a completed unknown-price summary or a dispatched stalled request abandoned without usage. `timing` is present whenever the provider reported one — including the error path, when the provider returned a response (a non-2xx, or a mid-stream failure). It is absent when there was nothing to measure: a connection-level failure, an abort, or a non-provider throw. `status` is not a proxy for this — see [`ProviderError` fields](#providererror-fields) |
| `token` | `AskScoped` | `data: string` | Streaming text chunk. **Stream-only** — never persisted to `ExecutionInfo.events` |
| `tool_call_rejected` | `AskScoped` | `tool: string`, `callId: string`, `data: ToolCallRejectedData` | Provider request rejected before execution starts; no start/end pair |
| `tool_call_start` | `AskScoped` | `tool: string`, `callId: string`, `data: ToolCallStartDataV2` | After availability, JSON, and local argument validation succeeds |
| `tool_call_end` | `AskScoped` | `tool: string`, `callId: string`, `duration: number`, `cost?`, `data: ToolCallEndData` | Exactly one terminal outcome for an accepted call in a complete trace |
| `tool_approval` | `AskScoped` | `tool: string`, `callId?`, `data: ToolApprovalData` | `requireApproval` gate fires (both approve and deny) |
| `delegate` | `AskScoped` | `data: DelegateData` | `ctx.delegate()` routes (including single-agent short-circuit) |
| `handoff_start` | — (spans two asks) | `fromAskId`, `toAskId`, `sourceDepth`, `targetDepth`, `data: HandoffStartData` | Fires BEFORE the target ask begins. Emitted on EVERY handoff (both oneway and roundtrip). Orders ahead of the target's `ask_start` in step-sorted timelines |
| `handoff_return` | — (spans two asks) | `fromAskId`, `toAskId`, `sourceDepth`, `targetDepth`, `data: HandoffReturnData` | Fires AFTER control returns to the source agent. **Roundtrip mode only** — oneway handoffs are terminal at the target and emit no return event |
| `pipeline` | `AskScoped` | `status: 'start'\|'failed'\|'committed'`, `stage`, `attempt`, `maxAttempts`, `reason?` | Retry/validation lifecycle; `AxlStream.fullText` commits on `pipeline(committed)` and discards in-progress tokens on `pipeline(failed)` |
| `partial_object` | `AskScoped` | `attempt: number`, `data: { object: unknown }` | Progressive structured output — emitted at string-safe boundaries when a `schema` is set on `ctx.ask()` and no tools are registered |
| `string_delta` | `AskScoped` | `attempt: number`, `data: StringDeltaData` (`{ path: string, delta: string }`) | Per-chunk character-level deltas inside string VALUES of progressive structured output. Same gating as `partial_object` (schema set, no tools, root is `ZodObject`). **Important:** `handoffs: [...]` configured on an agent registers as tools internally, so a router agent never emits `string_delta` — only the handoff target (or any leaf agent with no tools and a schema) does. `path` is an RFC 6901 JSON Pointer to the string field (`/summary`, `/sources/0/title`); `delta` is the unescaped chars added in this chunk. Designed for chat-style typewriter rendering of long string fields — see `AxlStream.stringStream` / `AxlEventBus.stringStream` view helpers below. Stream-only; never persisted to `ExecutionInfo.events` |
| `verify` | `AskScoped` | `data: VerifyData` | `ctx.verify()` completes (pass or fail) |
| `schema_diagnostic` | `AskScoped` | `data: SchemaDiagnosticData` (`kind`-discriminated) | A silent structured-output cliff was detected (oversized appended/tool schema, dropped `.refine()`s, streaming disabled, or `schemaPrompt:'none'` with no guidance). One per ask per cliff. Threshold + silencing via `AxlConfig.diagnostics`. See [observability.md#schema-diagnostics](./observability.md#schema-diagnostics) |
| `provider_diagnostic` | `AskScoped` | `data: ProviderDiagnosticData` (`kind`-discriminated) | `effort_clamped` reports requested and effective effort once per ask before dispatch (`effective: 'unset'` when Axl doesn't recognize the model). `output_truncated` reports each response that stopped at its output limit, with the `maxTokens` in effect. `reasoning_context_reset` reports safe dropped-thinking reason counts once per affected Anthropic or OpenAI Responses call after completion, and once per ask before its first model turn when an ask-level summary removed thinking itself (`reasons.client_prefix_rewrite`). Silencing via `AxlConfig.diagnostics` suppresses only the paired warnings. See [observability.md#provider-diagnostics](./observability.md#provider-diagnostics) |
| `guardrail` / `schema_check` / `validate` | `Partial<AskScoped>` | `data: GuardrailData/SchemaCheckData/ValidateData` | Per-gate retry events emitted alongside `pipeline` |
| `log` | `Partial<AskScoped>` | `data: unknown` | `ctx.log()` user event |
| `memory_remember` / `memory_recall` / `memory_forget` | `Partial<AskScoped>` | `data: MemoryEventData` | Memory ops audit |
| `checkpoint_save` / `checkpoint_replay` | `Partial<AskScoped>` | `data: CheckpointEventData` | `ctx.checkpoint(name, fn)` — `save` on first execution, `replay` when a saved value short-circuits the function call |
| `await_human` | `Partial<AskScoped>` | `data: AwaitHumanData` | `ctx.awaitHuman()` suspends execution for a human decision (paired with `await_human_resolved`) |
| `await_human_resolved` | `Partial<AskScoped>` | `data: AwaitHumanResolvedData` | The decision arrives and resumes the workflow |
| `done` | — | `data: { result: unknown }` | Terminal — workflow completed |
| `error` | `Partial<AskScoped>` | `data: { message: string, name?, code? }` | Terminal — non-ask-internal error (top-level workflow throws, infra/abort errors) |

Per-variant data shape exports from `@axlsdk/axl`: `AgentCallStartData`, `AgentCallEndData`, `AgentCallParams`, `ToolCallStartDataV2`, `ToolCallRejectedData`, `ToolArgumentIssue`, `ToolCallEndData`, `ToolCallOutcome`, `ToolCallFailure`, `ToolCallCancellation`, `ToolEventError`, `ToolApprovalData`, `HandoffStartData`, `HandoffReturnData`, `DelegateData`, `VerifyData`, `WorkflowStartData`, `WorkflowEndData`, `ObservationStatus`, `MemoryEventData`, `CheckpointEventData`, `AwaitHumanData`, `AwaitHumanResolvedData`, `GuardrailData`, `SchemaCheckData`, `ValidateData`, `StringDeltaData`. Versioned exports include `AxlEventV2`, `HistoricalAxlEvent`, `ExecutionInfoV2`, `LegacyExecutionInfoV1`, and `HistoricalExecutionInfo`. View-helper event types: `CoalescedPartialObject`, `StringStreamEvent`, `StringStreamFilter`. The constant tuple `AXL_EVENT_TYPES` is the single source of truth for the live discriminator.

**Cost double-counting guard:** `ask_end.cost` is the per-ask rollup of `agent_call_end.cost` + `tool_call_end.cost` emitted within that ask, **excluding nested asks** (nested asks contribute to their own `ask_end`). Use the exported helper `eventCostContribution(event)` — returns `0` on `ask_end` and on non-finite values, `event.cost` otherwise. Axl's built-in `runtime.trackExecution`, `ExecutionInfo.totalCost`, Studio's cost aggregator, and `AxlTestRuntime.totalCost()` all use this helper internally:

```typescript
import { eventCostContribution } from '@axlsdk/axl';
const total = info.events.reduce((sum, e) => sum + eventCostContribution(e), 0);
```

Also exported: `isCostBearingLeaf(event: AxlEvent): boolean` (takes an event, checks its `type` against the leaf set — pass the event, not the type string), `isUnpricedLeaf(event): boolean` (the single source of truth for the lower-bound signal — `true` when a cost-bearing leaf explicitly marks unknown cost or did billable work without usable cost; drives `ExecutionInfo.unpriced` / `trackExecution().unpriced` / Studio's `unpricedCalls`), `COST_BEARING_LEAF_TYPES` (the canonical `as const` tuple: `agent_call_end`, `tool_call_end`, `memory_remember`, `memory_recall`, `transcription_end`), and `isRootLevel(event: AxlEvent): boolean` (true when `depth === 0` or undefined — used for root-only token filtering).

**`parsePartialJson(text: string): unknown`** — tolerant JSON parser used internally for `partial_object` streaming. Recovers from truncated input (unclosed strings/objects/arrays) and is hardened against deeply-nested input via a 256-depth cap (returns `null` on overflow). Exported from `@axlsdk/axl` for consumers building their own progressive-render pipelines that need to share Axl's truncation-recovery and stack-overflow guard rails. Zero dependencies.

**`stringStreamFromEvents(source: AsyncIterable<AxlEvent>, opts?: StringStreamFilter): AsyncIterable<StringStreamEvent>`** — browser-bundle-safe reconstructor for the `stringStream` view from an authorized raw `AxlEvent` source. It does not redact or sanitize its input; use it only for trusted operator clients that are allowed to receive the complete event stream. Public applications should project an application-owned output DTO on the server and render that DTO with application code instead. Same `{ path?, askId? }` filter shape and same retry/`ask_end`-clear semantics as `AxlEventBus.stringStream`. Yields `StringStreamEvent` (`{ askId, agent?, path, delta, accumulated, attempt }`); maintains a per-(askId, path) text accumulator client-side. Pure ECMAScript, no Node dependencies. **Differences from the live-bus view:** no late-subscriber seeding (start iterating before events arrive); no race-with-iterator pending buffer (events yield as they arrive). For the trusted-wire and public-projection recipes, see `docs/observability.md`.

**`AnyWorkflow`** — type alias for `Workflow<any, any>`, exported from `@axlsdk/axl`. Used by `AxlRuntime.register` (and `AxlTestRuntime.register`) to accept any workflow regardless of its specific input/output schema. Useful for typing helper functions that operate on registered workflows generically.

### `AgentCallStartData` (data on `agent_call_start` events — request side)

Populated at dispatch time, before the provider responds. Lets consumers render "what's being asked" without waiting for completion.

| Field | Type | Description |
|-------|------|-------------|
| `prompt` | `string` | Original ask prompt, or summarized history when `purpose === 'summary'`. Ordinary calls do not include retry feedback or tool results |
| `purpose` | `'summary'?` | Present for a generated context-management summary; its `prompt` is the summarized history and its `turn` is `0` because it runs before and outside the ask's tool loop. Cached summary reuse emits no call pair |
| `system` | `string?` | Resolved system prompt (dynamic selectors evaluated at call time) |
| `params` | `AgentCallParams?` | Resolved model parameters sent to the provider: `{ temperature?, maxTokens?, effort?, thinkingBudget?, includeThoughts?, toolChoice?, stop? }` |
| `turn` | `number` | 1-indexed iteration of the tool-calling loop for this `ctx.ask()` call |
| `retryReason` | `'schema' \| 'validate' \| 'guardrail'?` | Set when this call is a retry triggered by a failed gate on the previous turn |
| `toolNames` | `string[]?` | Names of tools exposed to the model on this call. Empty/omitted when no tools are bound |
| `messages` | `ChatMessage[]?` | Full `ChatMessage[]` sent to the provider this turn. **Only populated when `config.trace.level === 'full'`** |

### `AgentCallEndData` (data on `agent_call_end` events — response side)

Populated when the provider returns (success or recoverable failure). Pair invariant: every `agent_call_start` is followed by exactly one `agent_call_end`, even on provider error.

| Field | Type | Description |
|-------|------|-------------|
| `response` | `string` | Final LLM response content for this turn. Empty string on error |
| `purpose` | `'summary'?` | Mirrors the matching start event for context-management summary calls, so cost can be attributed without joining events |
| `thinking` | `string?` | Reasoning/thinking content returned by the provider, when available |
| `turn` | `number` | 1-indexed iteration of the tool-calling loop (`0` for a `purpose: 'summary'` call). Mirrors the matching `agent_call_start.data.turn` |
| `retryReason` | `'schema' \| 'validate' \| 'guardrail'?` | Mirrors `agent_call_start.data.retryReason` so cost-attribution consumers reading `agent_call_end` (where `cost` lives) can bucket without joining |
| `error` | `string?` | Provider error message when the call threw (network failure, 4xx/5xx, abort, etc). Mutually exclusive with `response` content. Subject to `config.trace.redact` |
| `status` | `number?` | HTTP status when the throw was a `ProviderError` (`0` for network failures). Mirrors `ProviderError.status`; omitted for non-provider errors. The raw error `body` is **not** on the event (redaction-eligible) |
| `retryable` | `boolean?` | Semantic failover hint when the throw was a `ProviderError` (mirrors `ProviderError.retryable`). Omitted for non-provider errors |

`AgentCallParams` is also exported from `@axlsdk/axl` for consumers needing to type the resolved parameters object directly.

### `GuardrailData` / `SchemaCheckData` / `ValidateData` (symmetric shape)

| Field | Type | Description |
|-------|------|-------------|
| `valid` / `blocked` | `boolean` | Check outcome. Guardrails use `blocked`; schema_check and validate use `valid` |
| `guardrailType` | `'input' \| 'output'?` | Guardrail events only |
| `reason` | `string?` | Human-readable failure reason |
| `attempt` | `number?` | 1-indexed attempt. Omitted for input guardrails (they don't retry) |
| `maxAttempts` | `number?` | Maximum attempts allowed before throwing. Equals `retries + 1` |
| `feedbackMessage` | `string?` | The exact corrective message about to be injected into the conversation. **Only set when the check failed and a retry is happening** — gives observability into what the LLM sees between retry attempts |

### `ToolApprovalData` (data on `tool_approval` events)

| Field | Type | Description |
|-------|------|-------------|
| `approved` | `boolean` | Whether the human approved the tool call |
| `args` | `unknown` | Tool arguments that were pending approval |
| `reason` | `string?` | Denial reason (set only when `approved: false`) |

### Tool lifecycle data

`ToolCallStartDataV2` is `{ args: unknown; requestedTool?: string }`. `args` is
the validated logical input before any `before`-hook transform.
`requestedTool` is present when the provider-visible name differs from the
canonical trace name.

`ToolCallRejectedData` is a pre-start union:

- `{ reason: 'unavailable', requestedTool, availableTools }`
- `{ reason: 'invalid_json', requestedTool, message }`
- `{ reason: 'invalid_arguments', requestedTool, args, issues }`

An issue is `{ path: readonly (string | number)[]; code: string; message? }` and
contains no rejected values. Rejections never emit `tool_call_start` or
`tool_call_end`.

For a local `invalid_arguments` rejection, Axl sends the model bounded corrective
feedback: schema-resolved field paths plus safe type, enum, format, or size
expectations. Its separate string-length guard reports the configured Axl limit.
It never copies rejected arguments or Zod issue messages into provider content.
Dynamic record keys and homogeneous array indices are masked, and an
unresolvable schema path receives only masked, schema-derived guidance. Feedback
contains at most eight issue lines and 2,000 characters. This changes only the
continuation message; `ToolCallRejectedData` remains the host-observable
rejection contract.

`ToolCallEndData` is `{ args, requestedTool?, outcome }`. `callId` stays
top-level on the event. End args exactly match start args. The outcome union is:

```typescript
type ToolCallOutcome =
  | { status: 'succeeded'; result: unknown }
  | { status: 'failed'; failure: ToolCallFailure }
  | { status: 'denied'; reason?: string }
  | { status: 'cancelled'; cancellation: ToolCallCancellation };
```

`ToolCallFailure` discriminates `phase`, `kind`, and `disposition`:

- approval infrastructure failures: `approval` / `infrastructure` / `abort`;
- hook failures: `before_hook` or `after_hook`, with `tool_failure` /
  `continue` or `unexpected` / `abort`;
- handler failures: `tool_failure` or `mcp_error` / `continue`, or
  `unexpected` / `abort`, plus `attempts`;
- output failures: `projection` or `serialization` / `output` / `abort`.

After-hook and output failures retain the available raw or post-hook `result`.
Handler throws, approval failure, denial, and pre-result cancellation do not
invent one. `ToolCallCancellation.phase` is `approval`, `before_hook`,
`handler`, `after_handler`, `after_hook`, `projection`, or `serialization`;
post-result phases retain `result`.

Every accepted call settles at most once. In a complete v2 trace, pair start and
end by `(executionId, askId, callId)`. Lossy queues, capped persistence,
disconnection, or process death may yield an explicitly incomplete consumer
view; never synthesize a terminal outcome for an orphan start.

### `HandoffStartData` (data on `handoff_start` events)

Emitted BEFORE the target ask begins. Fires on every handoff (both oneway and roundtrip).

| Field | Type | Description |
|-------|------|-------------|
| `source` | `string` | Agent name that initiated the handoff. Mirrors `event.agent` for join-convenience |
| `target` | `string` | Agent name receiving the handoff |
| `mode` | `'oneway' \| 'roundtrip'` | Handoff mode. Determines whether a matching `handoff_return` will follow |
| `message` | `string?` | The `message` argument the source agent passed when invoking `handoff_to_X` in roundtrip mode. Populated only on roundtrip handoffs with a custom message; subject to `config.trace.redact` |

### `HandoffReturnData` (data on `handoff_return` events)

Emitted AFTER control returns to the source agent. **Roundtrip mode only** — oneway handoffs are terminal at the target and emit no return event. The returned value itself is observable via the target ask's `ask_end.outcome`; this event marks the control transfer back to the source and carries the round-trip duration.

| Field | Type | Description |
|-------|------|-------------|
| `source` | `string` | Agent name that initiated the handoff |
| `target` | `string` | Agent name that received the handoff and has now returned |
| `duration` | `number` | Wall-clock ms from `handoff_start` emission to control returning to source |

### `DelegateData` (data on `delegate` events)

| Field | Type | Description |
|-------|------|-------------|
| `candidates` | `string[]` | Agent names the delegation router considered |
| `selected` | `string?` | Chosen agent, if the router completed a routing decision |
| `routerModel` | `string?` | Model URI used by the routing ask |
| `reason` | `'single_candidate' \| 'routed'` | `'single_candidate'` on the short-circuit path (only one agent available), `'routed'` when a router was actually invoked |

### `VerifyData` (data on `verify` events)

| Field | Type | Description |
|-------|------|-------------|
| `passed` | `boolean` | Whether the verification ultimately succeeded |
| `attempts` | `number` | Number of attempts before the terminal outcome |
| `lastError` | `string?` | Error message from the final failing attempt, when applicable |

### `WorkflowStartData` (data on `workflow_start` events)

| Field | Type | Description |
|-------|------|-------------|
| `input` | `unknown` | Workflow input, after Zod schema validation. Subject to `config.trace.redact` |

### `WorkflowEndData` (data on `workflow_end` events)

| Field | Type | Description |
|-------|------|-------------|
| `status` | `'completed' \| 'failed'` | Terminal status |
| `duration` | `number` | Total wall-clock duration in ms |
| `result` | `unknown?` | Workflow return value (when `status === 'completed'`). Subject to `config.trace.redact` |
| `error` | `string?` | Error message (when `status === 'failed'`). Subject to `config.trace.redact` |
| `aborted` | `boolean?` | `true` when the execution ended via `AbortSignal` (user cancel, budget `hard_stop`, parent-scope abort). Lets consumers distinguish cancellation from genuine error |

### Verbose trace mode and redaction

- **`config.trace.level === 'full'`** opts into verbose mode: `agent_call_start.data.messages` is populated with the full `ChatMessage[]` about to be sent to the provider on each turn. This grows with tool results and retry feedback across turns, so it's off by default
- **`config.trace.redact === true`** is an **observability-boundary filter** — scrubs user/LLM content everywhere it would otherwise flow to observability consumers (events, Studio REST route responses, Studio WebSocket broadcasts). Structural metadata (workflow names, agent names, tool names, cost/token metrics, durations, roles, IDs, attempt counters, scorer scores, ask-graph fields like `askId`/`parentAskId`/`depth`) stays visible so the Trace Explorer, Memory Browser, Session Manager, Cost Dashboard, and Eval Runner all remain usable under compliance mode. See [`observability.md`](./observability.md#pii-and-redaction) for the complete per-route scrubbed/preserved table. Programmatic callers of `runtime.execute()` and direct `StateStore` access still receive raw values — redaction is an observability filter, not a data-at-rest transform. Access the flag from Studio consumers via `runtime.isRedactEnabled(): boolean`
- **Per-variant scrub rules are exported.** `REDACTED`, `REDACTION_RULES: Record<AxlEventType, RuleFor<...>>`, and `redactEvent(event)` from `@axlsdk/axl` are the single source of truth for which fields scrub on which event variants. Both core's emit-time path and Studio's WS-boundary path consult the same table — adding a new variant to `AXL_EVENT_TYPES` without a corresponding rule is a typecheck error. Custom observability sinks that re-export events to third-party platforms can apply `redactEvent(event)` to inherit the same per-variant contract

---

## Error Types

All errors extend `AxlError`.

| Error | Thrown by | Description |
|-------|----------|-------------|
| `ToolFailure` | tool authors | Explicit model-safe tool failure. Constructor takes `{ message, modelMessage, code?, cause? }`; terminal agent-invoked calls may continue with `modelMessage`, while direct calls still throw |
| `VerifyError` | `ctx.ask()`, `ctx.verify()` | Schema validation failed after all retries. Includes `.lastOutput`, `.zodError`, `.retries` |
| `ValidationError` | `ctx.ask()`, `ctx.verify()` | Post-schema business rule validation failed after all retries. Includes `.lastOutput`, `.reason`, `.retries` |
| `QuorumNotMet` | `ctx.spawn()`, `ctx.map()` | Fewer tasks succeeded than the required quorum. Includes `.results` |
| `NoConsensus` | `ctx.vote()` | No successful results to vote on, unanimous vote failed, or invalid strategy/option combination |
| `TimeoutError` | `ctx.ask()` | Graceful between-turn `timeout` expired. The message names the agent. When at least one completed turn reported provider `timing`, it appends `(elapsed Nms: queued Nms, retries Nms, wire Nms, other Nms, charged Nms)`, where `charged` is the number compared with the budget; `.breakdown` (`TimeoutBreakdown`) carries the same fields. With no instrumented completed turn, the message is the bare prefix plus agent name and `.breakdown` is `undefined`. |
| `StallTimeoutError` | `ctx.ask()` | A dispatched provider request exceeded `stallTimeout` without streaming progress (or exceeded the non-stream dispatch-to-completion limit). Extends `TimeoutError`, names the agent, and is distinguishable with `instanceof StallTimeoutError`. |
| `MaxTurnsError` | `ctx.ask()` | Agent exceeded its configured `maxTurns` |
| `BudgetExceededError` | `ctx.budget()` | Budget exceeded with `hard_stop` policy. Includes `.limit`, `.spent`, `.policy` |
| `AxlError` / `INCOMPATIBLE_ACCOUNTING_SCOPE` | paid operation or nested `trackOutcome` under another loaded copy's incompatible active scope | Refuses the operation before dispatch; the enclosing accounting becomes `incomplete` / `uninstrumented` |
| `GuardrailError` | `ctx.ask()` | Guardrail blocked and retries exhausted. Includes `.guardrailType`, `.reason` |
| `ProviderError` | provider adapters (via `ctx.ask()`) | Non-2xx HTTP response, or a normalized network failure (`status: 0`). `code: 'PROVIDER_ERROR'`. Includes `.provider`, `.status`, `.retryable`, `.retryAfterMs?`, `.requestId?`, `.body?`, `.timing?`. Message is the provider's text verbatim (no prefix). |
| `AxlError` with `code: 'SESSION_CONFLICT'` | `session.send`, `RedisStore.updateSession` | The session kept changing, so the turn couldn't be saved after 10 attempts. The turn has already run. `session.stream` reports this through `session_history_save_failed` instead |
| `AxlError` with `code: 'REDIS_UNAVAILABLE'` | any `RedisStore` call | `RedisStore` isn't connected, so the command wasn't sent. It reconnects automatically. See [Riding out a Redis outage](./integration.md#riding-out-a-redis-outage) |
| `AxlError` with `code: 'REDIS_CONNECTION_LOST'` | any `RedisStore` call | The connection failed before Redis answered, and the command may have reached Redis, so a write may have applied. `cause` holds the Redis client's error. Errors on a healthy connection, such as `NOPERM`, come through unchanged |
| `InvalidModelInputError` | `ctx.ask()`, `ctx.delegate()`, `agent.ask()` | Malformed `ModelInput`. `code: 'INVALID_MODEL_INPUT'`. Invalid inputs fail before dispatch and the message never includes raw media. |
| `UnsupportedModelInputError` | rich `ctx.ask()` / `ctx.delegate()` | Axl cannot safely map the provider/source/composition, or the effective model ID is empty. `code: 'UNSUPPORTED_MODEL_INPUT'`; includes safe `.provider`, `.model`, `.modality`, and optional `.source`, never the raw locator or bytes. `.modality` is typed `string` and is today `'image'` or `'audio'`, derived from the **offending part** — a mixed input whose audio part is rejected reports `'audio'`, and one whose image part is rejected reports `'image'`. The unsupported *feature* is named in `.message` only; it is not a retained field. For catalog-capable transports, an upstream model-capability rejection is instead a `ProviderError`. |
| `UnsupportedModelOptionError` | model-specific provider option/tool guards | Local pre-dispatch rejection. `code: 'UNSUPPORTED_MODEL_OPTION'`; includes safe `.provider`, effective `.model`, rejected `.option`, and actionable `.remediation`. GPT-6 Chat tool and reasoning/sampling combinations use this error. |
| `TranscriptionOperationError` | `ctx.transcribe()` | Safe transcription boundary error. `code: 'TRANSCRIPTION_PROVIDER_ERROR'`; includes `.provider`, `.model`, accounting/cleanup fields, and provider-safe `.status?`, `.retryable?`, `.retryAfterMs?`, `.requestId?`. The original error remains available as a non-enumerable `.cause`; raw provider bodies never enter events. |
| `AxlError` / `INVALID_HUMAN_DECISION` | approval handlers, `runtime.resolveDecision()` | Untyped decision is not the exact plain-object approval/denial union; rejected before resolver/store mutation |
| `AxlError` / `PENDING_DECISION_NOT_FOUND` | `runtime.resolveDecision()` | No active or persisted pending request exists, or another concurrent resolution already won |
| `AxlError` / `CROSS_PROCESS_RESUME_UNSUPPORTED` | `runtime.resolveDecision()` | A persisted request exists but its in-process continuation owner is gone. Fails before deleting the request or starting side effects |
| `AxlError` / `CONCURRENT_HUMAN_DECISION_UNSUPPORTED` | `ctx.awaitHuman()` | A second execution-keyed wait would overwrite the first. Both waits are cancelled; request-scoped concurrent approvals are deferred to the durable replay design |

### `TimeoutBreakdown` (`TimeoutError.breakdown`)

Where a timed-out `ctx.ask()`'s time went, summed over its completed provider turns.
Exported from `@axlsdk/axl`.

**Present only when at least one completed turn reported provider [`timing`](#calltiming).**
Otherwise `.breakdown` is `undefined` and the message is the bare prefix — an all-zero
breakdown would blame tools and gates for a budget the provider simply never measured.

| Field | Type | Description |
|-------|------|-------------|
| `elapsedMs` | `number` | Wall clock from ask start to the check, including excluded waits |
| `chargedMs` | `number` | `elapsedMs` minus excluded waits. This is the number compared with `timeout` |
| `queuedMs` | `number` | Sum of `CallTiming.queuedMs` over completed turns. Diagnostic only; it can differ from the wait excluded in `chargedMs` |
| `retryMs` | `number` | Sum of `CallTiming.retryMs` — failed provider attempts and their non-governor backoff |
| `wireMs` | `number` | Sum of `CallTiming.wireMs` — provider time |
| `otherMs` | `number` | `elapsedMs` minus the three timing sums: tools, gates, runtime work, response-body download, and any async `apiKey` callback. Clamped at `0` |

Gate-retry turns (schema / validate / guardrail) count as completed turns. A turn that threw
contributes no timing — a failed provider call ends the ask, so no later turn can reach the
timeout check.

### `ProviderError` fields

| Field | Type | Description |
|-------|------|-------------|
| `provider` | `string` | Adapter / preset name: `'openai'`, `'anthropic'`, `'google'`, `'openai-responses'`, or a compatible-preset name |
| `status` | `number` | HTTP status; `0` for non-HTTP (network) failures |
| `retryable` | `boolean` | Semantic failover hint (see table below). **Distinct** from the transport auto-retry set (`429`/`503`/`529`) |
| `retryAfterMs` | `number \| undefined` | Parsed `Retry-After` (raw/unclamped) when the header was present; supports numeric-seconds and HTTP-date |
| `requestId` | `string \| undefined` | Provider request id (`x-request-id` / `request-id`) when present |
| `body` | `string \| undefined` | Raw provider error body. Lives only on the error — never on the event stream (redaction-eligible) |
| `timing` | `CallTiming?` | Latency breakdown for the failed call — see [`CallTiming`](#calltiming). Present whenever the provider returned a response: every built-in chat adapter sets it at its non-2xx throw site on both transports, and at every mid-stream failure (SSE `error` frame, or a stream truncated before its terminal event), where it reports stream semantics so `firstTokenMs` can be present. Copied onto the error-path `agent_call_end`. The **property is absent** (not `undefined`) only when no response was received: connection-level failures, and custom transports that do not instrument timing. `status: 0` is **not** the discriminator — it means "no HTTP status to map" and covers both a connection failure (no timing) and a mid-stream frame that carried no status (timing present). Branch on `timing`, not on `status` |

**`retryable` classification** (also exposed as the exported helper `isRetryableStatus(status: number): boolean`):

| status | `retryable` |
|---|---|
| `408`, `429`, `500`, `502`, `503`, `504`, `529` | `true` |
| `0` (network) | `true` |
| `400`, `401`, `403`, `404`, `409`, `413`, `422`, `425`, other 4xx | `false` (conservative default) |

`retryable` doesn't mean the failed call was free. A call that got no response for five
minutes, or a Claude `schema_enforcement_failed` response, can still be billed, so sending it
again can cost twice. Axl never resends either one and marks the budget `unpriced`.

`agent_call_end` events on a provider error also carry `data.status` and `data.retryable`
(message in `data.error`); the raw `body` is never emitted. See `docs/observability.md`.

---

## Evaluation Types

### Captured model-call eval helpers

`@axlsdk/eval` exports `loadModelCalls(source)`, `modelCallDataset(records,
{ filter?, annotate? })`, `recordedModelCall()`, and
`replayModelCall({ model? })`. `source` is a file path to v1 journal JSONL, v2
record JSONL, or a JSON array, or an in-memory record array. The asynchronous
loader returns `FoldedOperationRecord[]`, preserving both model and external
operations. A source cannot mix v1 phase lines with v2 records. Blank JSONL
separator lines are allowed; malformed lines report their physical line number.
Every entry is validated, including entries passed in memory.

`modelCallDataset` returns an ordinary `Dataset<ModelCallInput, TAnnotations>`
named `model-calls`. Each input has `{ request?, ids, attributes, recorded }`;
`recorded` is the validated `ModelCallRecord`. `filter` runs on each validated
folded operation. An external operation that remains after filtering throws
`AxlError('MODEL_CALL_EXPECTED')`; it is never silently dropped. `annotate`
attaches typed ground truth for scorers.

Both executor factories return an ordinary `executeWorkflow` callback accepted
by `runEval` and core's `EvalExecuteWorkflow` type. They return `{ output }`
with no historical cost claim. Both outputs are a `ModelCallOutput`:

```ts
type ModelCallOutput = {
  content: string;            // model text ('' for a tool-call-only turn)
  json?: unknown;             // parsed content when the request asked for JSON
  thinking?: string;
  tool_calls?: ToolCallMessage[];
  finishReason?: FinishReason;
  rawFinishReason?: string;
  responseId?: string;
  responseModel?: string;
};
```

Field names match a recorded `ok` outcome's `response`, so a scorer can compare
a replay against `input.recorded` directly; opaque `providerMetadata` is not
part of the output. Type a scorer as `scorer<ModelCallOutput, ModelCallInput>`.
`recordedModelCall` reads a complete, unredacted successful response without a
model call. `json` is set for a captured `json_object`/`json_schema` request;
unparseable text throws `AxlError('INVALID_MODEL_CALL_JSON')`, except that a
tool-call turn with empty text has no `json`. JSON parsing does not
reconstruct the original Zod refinements or transforms. A request stub can
still supply scorable text when its outcome has a complete response; without
the request, its response format is unknown. Missing, redacted, omitted, or
non-successful output throws a typed error.

`replayModelCall` sends one captured request through
`runtime.resolveProvider(...).provider`, preserving chat versus stream mode,
message history (including reasoning continuity, agent provenance, runtime origin and ordered
text parts), tool definitions, response format and allowlisted options. It
refuses a missing, redacted, truncated, omitted or otherwise non-replayable
request before dispatch. A full `provider:model` override selects a different
model; a bare captured model is resolved with its captured provider. Custom
registry aliases that cannot be resolved safely require an explicit override.
Replay executes no tool calls from the response; the calls the new model
chose are returned in `tool_calls`, with its finish reason and response
identity. Only the **new** call is measured as spend by `runEval`.
A replayed stream stops at its terminal `done`; EOF before `done` raises a
typed incomplete-stream error instead of returning partial text.
`RunEvalOptions.signal` is checked between cases and scorers; the existing
`executeWorkflow(input, runtime)` callback does not receive that signal, so
it does not cancel an already dispatched replay call.

Types from `@axlsdk/eval` used by `runEval()`, `runtime.eval()`, and the CLI.

### `EvalConfig`

Configuration for `runEval()` and `runtime.eval()`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `workflow` | `string` | required | Workflow name (label for results; must match a registered workflow when using `runtime.eval()`) |
| `dataset` | `Dataset` | required | Dataset to evaluate against |
| `scorers` | `Scorer[]` | required | Scoring functions to apply to each output |
| `concurrency` | `number` | `5` | Maximum parallel item executions |
| `scorerConcurrency` | `number` | `5` | Maximum parallel scorers **within a single item**. Worst-case concurrent scorer calls is `concurrency × scorerConcurrency`; set to `1` for a serial judge phase. Cost/timing/ordering are preserved deterministically |
| `budget` | `string` | — | Known-spend limit (e.g. `"$10.00"` or `"0.50"`). Admission closes at `knownSpend >= limit`: later cases become `budget_skipped`, later LLM scorers are skipped, deterministic scorers still run, and a case whose next call is denied becomes `budget_interrupted` keeping its earlier charge. A **threshold, not a reservation** — calls admitted before a sibling settles can carry the run past the limit, and `accounting.budget.knownOvershoot` reports by how much. Unknown spend cannot be enforced against, so an unpriced model does not count toward the limit. An invalid or non-finite limit throws `AxlError('INVALID_BUDGET')` **before** the dataset is loaded |
| `failOnScorerErrorRate` | `number` (0–1) | — | Opt-in **source-side** trust gate. When set, `runEval` marks the run `summary.degraded` (and the CLI exits non-zero) if a scorer's failure rate exceeds tolerance. **Type-aware**: deterministic scorers tolerate **0** failures (a deterministic scorer that throws is a bug); LLM scorers use this rate. Failure rate = `failed / (scored + failed)`; `0` means "any LLM failure degrades". Items a scorer's `applies` predicate skipped are in neither `scored` nor `failed`, so they're excluded from the denominator — the supported way to scope a conditional scorer without polluting the gate (do NOT return `NaN` for inapplicable items; the gate treats a non-finite score as a real failure). `runEval` never throws on this — it flags and returns, so the (still-useful) result is persisted and the consumer decides. An out-of-range value is **rejected at config load** by the CLI (`validateEvalConfig`, fails loud like `--max-scorer-error-rate`); a programmatic `runEval()` caller that bypasses that validation gets a `console.warn` and the gate is skipped. Catches the silent-thinned-sample trap: a `--fail-on-regression` gate computed over surviving scores can look green when half the judges 429'd. Distinct from the gate-side `axl-eval compare --max-scorer-error-rate` (which refuses to certify an already-thinned baseline/candidate). |
| `failOnItemErrorRate` | `number` (0–1) | `0.05` | **Default-on** item coverage gate. `runEval` records `summary.itemErrorRate` whenever an item `failed`, marked `exceeded` when `coverage.items.failed / (count − cancelled − budget_skipped − budget_interrupted)` is **strictly greater** than this limit; the CLI then exits non-zero with `ITEM ERROR RATE EXCEEDED`. Cancelled and budget-stopped items leave the denominator (their own gates report them), and a run with nothing attempted never fires. `1` disables the gate; `null`/absent means the default, never "off". Overridden by the CLI `--max-item-error-rate <0..1>` flag. Unlike `failOnScorerErrorRate`, an invalid value **throws** `AxlError('INVALID_ITEM_ERROR_RATE')` from `runEval` before the dataset loads (and is rejected at CLI config load), because warn-and-skip would silently disable a default-on gate. The result artifact is still written when it trips. The unconditional total-wipeout guard (every item failed) still applies with the gate disabled. `rescore` does not apply it: its failed items are the source run's, and `axl-eval compare` re-applies the floor at consume time |
| `metadata` | `Record<string, unknown>` | — | Arbitrary metadata attached to the result (e.g., model version, prompt variant) |

### `DatasetConfig`

Configuration for `dataset()`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | `string` | required | Dataset name (appears in results and comparisons) |
| `schema` | `z.ZodType` | required | Zod schema for dataset item inputs |
| `annotations` | `z.ZodType` | — | Zod schema for ground-truth annotations |
| `items` | `DatasetItem[]` | — | Inline dataset items (each has `input` and optional `annotations`) |
| `file` | `string` | — | Path to a JSON file containing items (alternative to inline `items`) |
| `basePath` | `string` | `cwd` | Base directory for resolving relative `file` paths |
| `onExtraAnnotationKeys` | `'warn' \| 'error' \| 'ignore'` | `'warn'` | What to do when an item's `annotations` contain keys not declared in the `annotations` schema. Zod strips unknown keys by default, so such fields are silently dropped before reaching scorers (a common cause of no-op scorers). `'warn'` logs one consolidated `console.warn` per dataset listing the dropped key paths; `'error'` throws; `'ignore'` restores the silent-strip behavior. Detection is recursive (reports nested paths like `persona.role`) and covers file-based datasets, which get no compile-time checking. Only runs when the `annotations` schema is a `ZodObject` — schemas wrapping a `.transform()`/`.preprocess()` are skipped, since their parsed output is reshaped by design. Scoped to `annotations`, not `input`. |

> **Annotation/schema drift.** A scorer that reads `annotations?.someKey` silently returns garbage when `someKey` was stripped because it isn't in the `annotations` schema (e.g. a typo, or a key added to a `file:` dataset but not the schema). On Zod v4 TypeScript catches *some* of this — an inline item literal triggers an excess-property error, and a schema declared `z.ZodType<T>` that is structurally narrower than `T` is itself a compile error. What stays uncaught at compile time is variable-sourced items, `file:` (JSON) datasets, and explicit `as unknown as` casts. `onExtraAnnotationKeys` (default `'warn'`) is the runtime backstop that catches all of those regardless. Set it to `'error'` in CI to fail the build on drift.

### `ScorerResult`

Rich result from a scorer, returned instead of a plain number when the scorer needs to convey metadata or cost.

| Field | Type | Description |
|-------|------|-------------|
| `score` | `number` | Score value (0-1) |
| `metadata` | `Record<string, unknown>?` | Arbitrary metadata (e.g., `reasoning`, `confidence`). LLM scorers populate this with the full schema response |
| `cost` | `number?` | LLM cost incurred by this scorer invocation |

### `ScorerDetail`

Per-scorer data stored on each `EvalItem`, providing richer detail than the `scores` map.

| Field | Type | Description |
|-------|------|-------------|
| `score` | `number \| null` | Score value, or `null` if the scorer failed |
| `metadata` | `Record<string, unknown>?` | Scorer metadata (e.g., reasoning from LLM scorers) |
| `duration` | `number?` | Scorer execution time in ms. Absent on a skipped scorer (it never ran) |
| `cost` | `number?` | Known cost for this scorer invocation. When the scorer's accounting observed operations this is `accounting.knownCost`; on an uninstrumented runtime it falls back to a `cost` the scorer itself returned. **Never summed into a run total** |
| `outcome` | `ScorerOutcome?` | `'scored'`, `'failed'`, `'skipped'` (`applies` returned `false`), `'cancelled'`, `'budget_skipped'` (an LLM judge the budget refused to start) or `'budget_interrupted'` (denied mid-flight). Absent on pre-0.24 artifacts |
| `accounting` | `Accounting?` | This scorer's measured spend, present when its scope observed at least one operation. `purpose` is `'judging'` |
| `diagnostics` | `{ operations: OperationRef[] }?` | Pointers to this scorer's [captured requests](observability.md#captured-requests-opt-in), present only when the run used `captureRequests`. Each `OperationRef` is `{ operationId, kind, turn?, attempt?, status }` where `status` is `'recorded'`, `'start_only'` (the call never returned), `'truncated'` or `'omitted'` |
| `skipped` | `boolean?` | `true` when the scorer's `applies` predicate returned `false` for this item, so it was deliberately **not run** (`score` is `null`, no `duration`). Distinct from a ran-and-failed scorer (`null` score WITH a `duration`) and from cancellation (no marker, no duration). A skipped scorer is excluded from the mean AND from the failure-rate denominator — see `EvalSummary.scorers[].skipped` and `failOnScorerErrorRate` |

### `EvalItem`

Per-item result from an eval run. `scores` provides quick numeric access; `scoreDetails` provides the full picture (metadata, per-scorer timing, per-scorer cost).

| Field | Type | Description |
|-------|------|-------------|
| `input` | `unknown` | The dataset input |
| `annotations` | `unknown?` | Ground truth annotations |
| `output` | `unknown` | Workflow output |
| `error` | `string?` | Workflow-level error message |
| `scorerErrors` | `string[]?` | Scorer-level error messages (thrown exceptions or out-of-range scores) |
| `scores` | `Record<string, number \| null>` | Quick numeric access to scores. `null` = scorer error (see `scorerErrors`) **or** a scorer skipped by its `applies` predicate — disambiguate via `scoreDetails[name].skipped` |
| `duration` | `number?` | Workflow execution time in ms (set even when workflow errors) |
| `cost` | `number?` | Measured generation spend for this item — a view of `accounting.breakdown.generation`. A case that threw **after** a paid call still carries that charge. Not a caller-reported figure (see `callerReport`) |
| `scorerCost` | `number?` | Measured judging spend for this item — a view of `accounting.breakdown.judging` |
| `outcome` | `EvalItemOutcome?` | `'completed'`, `'failed'`, `'cancelled'`, `'budget_skipped'` (never started) or `'budget_interrupted'` (stopped mid-flight when its next call was denied). Absent on pre-0.24 artifacts, where it can be derived as `error ? 'failed' : 'completed'` |
| `failure` | `EvalItemFailure?` | Structured cause of a `failed` item, captured before the thrown value is flattened to `error`. A `ProviderError` found in the thrown value or bounded `cause` chain takes precedence and supplies `name`, `provider?`, `status?`, `retryable?`, and `requestId?`; otherwise a recognized `TimeoutError` contributes its finite `elapsedMs?`, `chargedMs?`, `queuedMs?`, `retryMs?`, `wireMs?`, and `otherMs?` breakdown fields. `chargedMs` is the number that exceeded the budget; `EvalItem.duration` remains full workflow wall time. `failure` never records `ProviderError.body` or the error message; `item.error` keeps the message as before. Studio redaction keeps the known failure fields and masks `item.error`. Absent on other outcomes and legacy artifacts. Carried through `rescore`. `EvalItemFailure` is exported from `@axlsdk/eval` |
| `accounting` | `Accounting?` | This item's measured spend across generation **and** judging, with `breakdown` splitting the two. A child scope that finalizes with an operation still in flight records it `abandoned` locally while the run scope still receives the real settlement, so an item and its run can disagree about one operation — **do not reconcile by subtraction**; the run-level `knownCost` is authoritative |
| `callerReport` | `{ cost?, metadata? }?` | What the `executeWorkflow` callback claimed, kept for inspection and **never** folded into any total. `cost` is the callback's returned number (invalid values are dropped with a warning); `metadata` holds reserved diagnostic keys (`models`, `tokens`, …) that would otherwise have overridden the runtime's own |
| `scoreDetails` | `Record<string, ScorerDetail>?` | Rich per-scorer data — includes `metadata` (e.g., LLM reasoning), per-scorer `duration`, and `cost` |
| `metadata` | `Record<string, unknown>?` | Tracked execution metadata (e.g., `models`, `tokens`, `agentCalls`) merged with callback metadata, independently of `captureTraces`. User keys win; nested objects are replaced, not deep-merged. Explicit `models`/`workflows` lists without corresponding call counts remove the inherited count map so roll-ups use the list fallback. Invalid non-plain-object metadata is ignored with a warning. Without runtime tracking, only callback metadata is available. |
| `timing` | `Record<string, ItemModelTiming>?` | Per-model provider-call latency for this item, keyed by the full model URI like `metadata.modelCallCounts`. `ItemModelTiming` is `{ calls, queuedMs, retryMs, wireMs, firstTokenMs?, firstTokenCalls? }` — ms sums across the item's **successful timed** calls; divide by `calls` (or `firstTokenCalls` for first token). **Absent** when the item made no such call. `duration` is unchanged workflow wall clock. Per-call percentiles live on [`summary.modelTiming`](#modeltimingstats), which is computed from the raw calls, not from these sums. Exported from `@axlsdk/eval` |
| `diagnostics` | `{ operations: OperationRef[] }?` | Pointers to this item's captured **generation** requests, present only when the run used `captureRequests`. A rescored item keeps the original run's refs — a rescore performs no generation |
| `traces` | `AxlEvent[]?` | Per-item events. Populated only when the eval was run with `{ captureTraces: true }`. Includes events on the failure path (recovered from the `axlCapturedTraces` side-channel on thrown errors) |

### `EvalResult`

Full result from an eval run.

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Unique eval run ID |
| `dataset` | `string` | Dataset name. Definitional — `evalCompare` enforces matching datasets. |
| `metadata` | `Record<string, unknown>` | User-provided metadata merged with runner-populated fields (see below) |
| `timestamp` | `string` | ISO 8601 timestamp |
| `totalCost` | `number` | **Compatibility view** of `accounting.knownCost` — the spend the runtime measured, workflow plus LLM scorers. Independent of trace level, redaction and `captureTraces` |
| `unpriced` | `boolean?` | Present exactly when `accounting.completeness !== 'complete'`, i.e. `totalCost` is a lower bound. `accounting.reasons` says why |
| `accounting` | `EvalAccounting?` | The authoritative record for the run (see below). Absent on pre-0.24 artifacts — use [`readAccounting`](#readaccountingresult) rather than reading the field directly |
| `diagnostics` | `DiagnosticManifest?` | Present only when the run used `captureRequests`. `{ version: 1, artifactId, fidelity: 'runtime_request', status, reason?, records, bytes, redaction, expiresAt? }`, where `status` is `'complete'`, `'truncated'` (a byte bound was reached), `'interrupted'` (the writer died) or `'unavailable'` (the sink failed). Capture health never affects `accounting` |
| `duration` | `number` | Wall-clock time in ms |
| `items` | `EvalItem[]` | Per-item results |
| `summary` | `EvalSummary` | Aggregate statistics |

**Runner-populated metadata** (on top of user-provided `EvalConfig.metadata`):

| Key | Type | Description |
|-----|------|-------------|
| `models` | `string[]` | Unique model URIs observed during execution, sorted by call count desc |
| `modelCounts` | `Record<string, number>` | Per-model call counts |
| `workflows` | `string[]` | Unique workflow names observed (trace-derived), sorted by call count desc. Parallel to `models`. Readers that want a single "primary" workflow use `workflows[0]`. When no traces are captured, falls back to `config.workflow` |
| `workflowCounts` | `Record<string, number>` | Per-workflow call counts |
| `scorerTypes` | `Record<string, 'llm' \| 'deterministic'>` | Scorer kind for threshold calibration |
| `runGroupId` | `string?` | Shared ID across multi-run groups (`--runs N`) |
| `runIndex` | `number?` | Position within a multi-run group |
| `batchAttempted` | `number?` | Planned multi-run count. Stamped on every persisted run by both the CLI and Studio's run endpoint so any later viewer (compare, history, trends) can derive partial-batch state by comparing the actual run count against this |
| `batchCompleted` | `number?` | Number of runs actually completed when the batch is partial (only set when `batchCompleted < batchAttempted`) |
| `fromPartialBatch` | `boolean?` | Set on every successful run from a partial batch — flags "this run came from a batch that did not complete," NOT "this run is partial." Defensive consumers should NOT skip runs based on this flag (they completed and have valid data) |
| `batchFailure` | `string?` | The error message that stopped a partial batch. Coalesced from `Error.message \|\| String(error)` so it's never blank; omitted when the partial state came from user cancellation rather than a thrown failure |
| `droppedAnnotationKeys` | `string[]?` | Annotation key paths the dataset's `annotations` schema stripped before items reached scorers (e.g. `expectedTone`, `persona.role`). Present only when non-empty. Mirrors the dataset's `console.warn`; Studio's Eval Runner renders it as a banner. See `DatasetConfig.onExtraAnnotationKeys` |
| `scorerFiltered` | `boolean?` | Set when the CLI `--scorers` flag ran only a subset of scorers. A guard so a filtered run isn't silently used as a full baseline — `axl-eval compare` warns and refuses to gate (`--fail-on-regression`) on it. Distinct from the multi-run `partial` concept |
| `scorersRun` | `string[]?` | The scorer names that actually ran, set alongside `scorerFiltered` |

> `EvalResult` used to have a top-level `workflow: string` field. It was removed in 0.14.x because it could not honestly represent multi-workflow runs (nested execution, heterogeneous callbacks). Use `metadata.workflows` instead. `EvalConfig.workflow` (the scheduling input) is unchanged.

### `EvalSummary`

Aggregate statistics across all items.

| Field | Type | Description |
|-------|------|-------------|
| `count` | `number` | Total items |
| `failures` | `number` | Items that produced no output. **Legacy meaning, unchanged**: it counts every item carrying an `error`, so since 0.24 it includes cancelled and budget-stopped cases. Gate CI on `coverage` instead — only it separates "the workflow broke" from "we stopped paying" |
| `coverage` | `EvalCoverage?` | Counts per item outcome and per scorer outcome (see below). Absent on pre-0.24 artifacts |
| `scorers` | `Record<string, { mean, min, max, p50, p95, scored?, failed?, skipped? }>` | Per-scorer aggregate stats (all score values 0-1). `scored` is the number of items that produced a valid numeric score — the sample size `mean` actually covers; `failed` is the number whose scorer **ran and failed** (threw / out-of-range); `skipped` is the number whose `applies` predicate returned `false` (deliberately not run). Neither a skipped nor a cancelled scorer is in `scored`/`failed`, so `scored + failed` is the honest "attempted" count and the failure rate excludes skips. A non-zero `failed` means `mean` rests on a thinned sample. All optional (absent on pre-0.18.0 artifacts → recompute from `items`) |
| `timing` | `{ mean, min, max, p50, p95 }?` | Per-item **wall-clock** duration statistics in ms. Unchanged by the per-model rollup below — it still covers the whole workflow, queue and all |
| `modelTiming` | `Record<string, ModelTimingStats>?` | Per-model provider-latency stats, present only when at least one item reported timing. Read alongside `timing`, never instead of it — they are weighted differently on purpose. A rescore carries the source run's `modelTiming` unchanged, since it makes no provider calls for generation. `ModelTimingStats` is exported from `@axlsdk/eval` |
| `degraded` | `DegradedScorer[]?` | Present only when `EvalConfig.failOnScorerErrorRate` is set **and** one or more scorers exceeded tolerance. Each entry is `{ scorer, rate, limit, type, scored, failed }`. `runEval` sets this and returns normally (it never throws); the CLI turns a non-empty `degraded` into a non-zero exit |
| `DegradedScorer` | `{ scorer: string; rate: number; limit: number; type: 'llm' \| 'deterministic'; scored: number; failed: number }` | One scorer that tripped the failure-rate gate. `rate = failed / (scored + failed)`; `limit` is the tolerance exceeded (`0` for deterministic). Exported from `@axlsdk/eval` |
| `itemErrorRate` | `ItemErrorRate?` | Present exactly when at least one item `failed`, so a clean run's summary is unchanged. `{ failed, attempted, rate, limit, exceeded }` — see `EvalConfig.failOnItemErrorRate`. `runEval` sets it and returns normally; the CLI turns `exceeded: true` into a non-zero exit. Absent on rescores and on pre-0.24 artifacts |
| `ItemErrorRate` | `{ failed: number; attempted: number; rate: number; limit: number; exceeded: boolean }` | `failed` is `coverage.items.failed`; `attempted` is `count − cancelled − budget_skipped − budget_interrupted`; `rate` is `failed / attempted` (`0` when nothing was attempted); `limit` is the limit in force (config, CLI flag, or the `0.05` default); `exceeded` is `rate > limit` with something attempted. Exported from `@axlsdk/eval` |

#### `EvalCoverage`

On `EvalSummary.coverage`. Counts every item and every scorer decision by outcome, so a run that was truncated cannot be read as a clean one.

| Field | Type | Description |
|-------|------|-------------|
| `items` | `Record<EvalItemOutcome, number>` | Item counts. Sums to `summary.count` |
| `scorers` | `Record<string, Record<ScorerOutcome, number>>` | Per-scorer decision counts. The population is the items that produced an output to score — a case that failed or was never started gives every scorer nothing to decide, and is reported under `items` instead |

`EvalItemOutcome` is `'completed' | 'failed' | 'cancelled' | 'budget_skipped' | 'budget_interrupted'`. `ScorerOutcome` is `'scored' | 'failed' | 'skipped' | 'cancelled' | 'budget_skipped' | 'budget_interrupted'`. Both are exported from `@axlsdk/eval`.

#### `EvalAccounting`

On `EvalResult.accounting`. An [`Accounting`](#accounting) record plus the eval-specific fields below.

| Field | Type | Description |
|-------|------|-------------|
| `scope` | `'run' \| 'rescore'` | What the record covers. A `'rescore'` record covers judging only |
| `budget` | `{ limit, knownSpend, knownOvershoot, status, closedBy? }?` | Present when the run configured a budget. `status` is `'open'` or `'closed'`; `knownOvershoot` is how far concurrently in-flight calls carried spend past `limit`; `closedBy` (`'case' \| 'scorer' \| 'operation'`) is what caused the crossing |
| `source` | `{ runId, generation }?` | Rescore only. The original run's id and its accounting (`null` for a pre-0.24 artifact) |
| `callerReported` | `{ costItems, costTotal, metadataItems }?` | A summary of what `executeWorkflow` callbacks claimed, for inspection only. **Never** part of `knownCost` |

#### `readAccounting(result)`

Returns `result.accounting`, or synthesizes an `unverified` record from `totalCost` for a pre-0.24 artifact. Use it instead of reading the field directly, so a legacy artifact is treated as an unmeasured total rather than a measured one. `unverified` propagates through `aggregateRuns`, through a rescore, and through a JSON round trip.

> **The structural identities hold only for a live record.** When `completeness` is `'complete'` or `'incomplete'`, `provenance` sums to `knownCost` and `breakdown` splits it. A synthesized `'unverified'` record has only the single legacy total, with `breakdown` and `provenance` zeroed — those zeros mean "no split available", not "the split is zero". A consumer that renders a breakdown must special-case `'unverified'` rather than charting a legacy run as 100% generation.

#### `aggregateAccounting(inputs)`

Folds several `Accounting` records into one, conservatively: costs, usage and operation counts sum, reasons union, and the **worst** completeness wins (`unverified` > `incomplete` > `complete`). One unmeasured run therefore makes the whole group unverified, while its known spend still contributes as a lower bound. Backs `MultiRunSummary.accounting`.

#### `refusedWork(coverage)`

Counts the work a run's budget actually refused: `items.budget_skipped + items.budget_interrupted`, plus the same two counts for every scorer in `coverage.scorers`. A pre-0.24 artifact with no `coverage` block reads `0` — an artifact that never recorded outcomes cannot be used to assert that work was refused.

Reads defensively, because a persisted artifact can be imported, hand-edited, or written by a third party and the consumers include a browser renderer with no schema in front of it: a missing `items` or `scorers` key contributes `0` rather than throwing, and a negative count contributes `0` rather than cancelling out a real refusal.

#### `isBudgetStopped(summary)`

`true` when a run's budget both **closed** and **refused work** — `summary.budget?.status === 'closed' && refusedWork(summary.coverage) > 0`. Takes `{ budget?, coverage? }` structurally, so the CLI (which holds an `EvalResult`), the Studio server (which parses a persisted blob) and the Studio browser mirror can all call the same rule.

> **A closed controller alone is not a stop.** Setting `--budget` to a run's expected spend is the obvious way to use it as a CI threshold, and the final settlement then lands exactly on the limit: the controller closes with every case completed and every judge scored, having refused nothing. Nothing derived from that artifact may describe the run as partial. `budgetStopMessage`, the CLI exit code, and Studio's budget badges are all gated on this predicate.

#### `ModelTimingStats`

Per-model provider latency on `EvalSummary.modelTiming`. Every field is a distribution over **per-call** values pooled across every successful provider call the run made — including calls made by items that later failed or were stopped on budget, since those calls really happened and dropping them would bias exactly the models whose slowness caused the timeouts. One provider call is one sample, so an item that makes ten calls weighs ten times an item that makes one.

| Field | Type | Description |
|-------|------|-------------|
| `calls` | `number` | Total **successful timed** provider calls for this model across every item — the sample size behind every distribution below. Lower than the model's total call count when a provider omits `timing` or a call failed. Failed calls are excluded even when they report timing, so these stats describe answers |
| `wireMs` | `{ mean, min, max, p50, p95 }` | Per-call provider time, in ms. The primary model-comparison figure alongside `firstTokenMs` |
| `queuedMs` | `{ mean, min, max, p50, p95 }` | Per-call wait on Axl's own rate limiter, in ms. Self-imposed, so it never distorts a comparison of the models themselves |
| `retryMs` | `{ mean, min, max, p50, p95 }` | Per-call retry time (failed attempts + backoff), in ms. A model the provider throttled hard on the day of the run shows it here, which is what keeps `wireMs` an honest comparison |
| `rateLimitRetries` | `number?` | Total [`CallTiming.rateLimitRetries`](#calltiming) over the same calls as `calls`, meaning the rate-limit 429s they absorbed and retried. A plain sum, not a distribution; a call without the field adds `0`. Nonzero means lower `concurrency`. Successful calls only: a call that spent its whole rate-limit budget is a failed item with a `429` `EvalItem.failure` cause, not a count here, so a harder-throttled run can show a **lower** total. Read it beside `itemErrorRate`. `runEval` always sets it, and artifacts written before it existed lack it |
| `firstTokenMs` | `{ mean, min, max, p50, p95 }?` | Per-call time to the first content delta, over the **streaming** calls that reported one — non-streaming calls are excluded from the sample, not entered as `0`. **Absent** when no call reported one. This is the model-discriminating figure, since response headers arrive at roughly one round trip regardless of model |
| `firstTokenCalls` | `number?` | How many calls the `firstTokenMs` sample covers, present exactly when it is. A distribution carries no sample size of its own, so on a model mixing streamed and non-streamed calls this is the only way to tell a figure drawn from one call from one drawn from all of them |

> **This weighting differs from `summary.timing` on purpose.** The wall-clock stats sample once per item because they describe the workflow; these sample once per call because they describe the model. With two items where one makes 1 call at 100 ms and the other makes 9 at 1000 ms, `wireMs.mean` is 910 ms and `wireMs.p50` is 1000 ms — a per-item sampling would have said 550 ms, a latency no call achieved.

> **`item.timing` is not the source of these stats.** Items persist compact per-model **sums** (see `EvalItem.timing`) so a saved artifact does not grow with call count; the distributions are computed from the raw per-call blocks while the run is in memory. A consumer holding only a saved artifact can recover totals, but not the distribution.

### `Scorer`

A scoring function returned by `scorer()` or `llmScorer()`.

| Field | Type | Description |
|-------|------|-------------|
| `name` | `string` | Unique scorer name |
| `description` | `string` | What this scorer evaluates |
| `isLlm` | `boolean` | `true` for LLM scorers |
| `score` | `(output, input, annotations?, context?) => number \| ScorerResult \| Promise<number \| ScorerResult>` | Scoring function (returns 0-1 or a `ScorerResult` with metadata/cost). `context` is a `ScorerContext` passed by the eval runner |
| `applies` | `(output, input, annotations?) => boolean` (optional) | Conditional-scorer predicate. The runner evaluates it **before** `score`; a `false` verdict skips the scorer for that item — for an `llmScorer`, no provider call is made — and the item counts as neither `scored` nor `failed` (excluded from the mean and the failure-rate denominator). The skip surfaces as `scoreDetails[name].skipped === true`. A predicate that throws is recorded as a scorer failure, not a skip. Omit to run on every item |

### `LlmScorerConfig`

Configuration for `llmScorer()`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | `string` | required | Unique scorer name |
| `description` | `string` | required | What this scorer evaluates |
| `model` | `string` | required | Provider:model URI (e.g., `anthropic:claude-haiku-5-5`) |
| `system` | `string` | required | System prompt for the judge LLM |
| `schema` | `z.ZodType<{ score: number; ... }>` | `z.object({ score: z.number(), reasoning: z.string() })` | Response schema — converted to JSON Schema and included in the prompt so the LLM knows the exact structure to produce |
| `temperature` | `number` | `0.2` | Low for scoring consistency. Dropped on models that reject sampling (Claude 5.x, GPT-6 while reasoning); tune `effort` instead. |
| `maxTokens` | `number` | provider default | Cap on response tokens |
| `effort` | `Effort` | provider default | Unified reasoning/thinking level (`'none' \| 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'`). On reasoning-capable judges (GPT-5.x and GPT-6, Claude Opus 4.5+, Sonnet 4.6+, and the Claude 5.x family, Gemini 3.x), `'high'` or `'max'` materially improves calibration. Provider-specific mapping (`xhigh` clamps, `none` semantics, etc.) lives on the [`effort`](providers.md#effort) section — judges follow the same rules as agents |
| `thinkingBudget` | `number` | — | Precise thinking-token budget override; `0` disables thinking while keeping `effort` for output control (Anthropic). On other providers, simply disables reasoning |
| `includeThoughts` | `boolean` | provider default | Surface reasoning summaries in the judge's response. Effective on Gemini and the `openai-responses:` provider; no-op on Anthropic and OpenAI Chat Completions (`openai:`). Resolved to `false` if unset |
| `stop` | `string[]` | — | Stop sequences forwarded to the provider |
| `providerOptions` | `Record<string, unknown>` | — | Provider-specific escape hatch merged last into the raw API request. Not portable across providers. Can override the hardcoded `responseFormat: { type: 'json_object' }` — pass `providerOptions: { response_format: { type: 'json_schema', ... } }` to switch to strict JSON Schema mode |
| `applies` | `(output, input, annotations?) => boolean` | — | Conditional-scorer predicate (see `Scorer.applies`). Evaluated before the judge call, so a `false` verdict means **no provider call** is made for that item — the conditional-LLM-judge cost / rate-limit win. The item counts as neither `scored` nor `failed` |

### `ScorerContext`

Context passed to scorers by the eval runner.

| Field | Type | Description |
|-------|------|-------------|
| `resolveProvider` | `(modelUri: string) => { provider: Provider, model: string }` | Resolves a `provider:model` URI to a `Provider` instance and stripped model name. Used by LLM scorers to obtain their provider |
| `signal` | `AbortSignal?` | Forwarded from `RunEvalOptions.signal`. Scorers should pass this into provider calls so a long-running judge call gets aborted mid-flight when the eval is cancelled |

### `EvalComparison`

Result from `evalCompare()` comparing a baseline and candidate eval run.

| Field | Type | Description |
|-------|------|-------------|
| `baseline` | `{ id, metadata, runCount, partial? }` | Baseline run identity. `runCount` is the number of runs actually used in mean / regression / timing / cost computation — `evalCompare` truncates both sides to `min(baseline.length, candidate.length)` so the displayed means align with the paired bootstrap CI's sample. `partial` (an `EvalComparisonPartial`) is set when the pooled run count is less than the original batch's planned count |
| `candidate` | `{ id, metadata, runCount, partial? }` | Candidate run identity. Same shape as `baseline` |
| `scorers` | `Record<string, { baselineMean, candidateMean, delta, deltaPercent, ci?, significant?, pRegression?, pImprovement?, n?, baselineScored?, baselineFailed?, candidateScored?, candidateFailed?, baselineSkipped?, candidateSkipped? }>` | Per-scorer mean comparison. `ci` is `{ lower: number; upper: number }` (95% bootstrap CI on paired differences). `significant` is `true` when the CI excludes zero and \|delta\| exceeds the threshold. `pRegression`/`pImprovement` are bootstrap probability estimates. `n` is the **paired sample size** — items scored on BOTH sides — always populated (incl. `0`/`1`); the CI/`significant` are computed only when `n >= 2`. Note the asymmetry: `delta` is the difference of the two **independent** per-side means (each over `{baseline,candidate}Scored` items), whereas the CI is paired over `n`, so when `n` is much smaller than the per-side scored counts the two rest on different samples (Studio's compare view surfaces a "paired n" note). `{baseline,candidate}{Scored,Failed}` are per-side success/failure counts over the **same truncated pool** the means/CI use (raw counts; consumer divides) — a non-zero `*Failed` means that side's mean rests on a thinned sample, and `axl-eval compare --max-scorer-error-rate` refuses to certify when over tolerance. `{baseline,candidate}Skipped` are per-side `applies`-skipped (N/A) counts — excluded from both the mean and the failure-rate denominator; when the two sides differ, the means cover different applicable subsets (the CLI prints an advisory `NOTE`) |
| `timing` | `{ baselineMean, candidateMean, delta, deltaPercent }?` | Per-item duration comparison |
| `cost` | `{ baselineTotal, candidateTotal, delta, deltaPercent, certified, reason? }?` | Total cost comparison. `deltaPercent` is `number \| null` — `null` when the baseline total was `0`, since a percentage change from zero is undefined. `certified` is `true` only when both sides are `complete`, share an accounting `scope`, and covered the same cases and scorers; otherwise it is `false` and `reason` says why (unverified or incomplete accounting, a rescore total compared against a run total, or one side that did less work — a budget-truncated run is cheaper because it skipped cases, not because it is more efficient). **Both raw totals are always shown**: refusing to certify is not refusing to report. The block is emitted whenever either side carries accounting, **including when both totals are `$0`** — a free run still deserves an explicit certified/uncertified answer rather than a missing field |
| `regressions` | `EvalRegression[]` | Items that got worse |
| `improvements` | `EvalImprovement[]` | Items that got better |
| `summary` | `string` | Human-readable summary |

### `EvalComparisonPartial`

Sample-size context for one side of a comparison. Set on `EvalComparison.baseline.partial` / `.candidate.partial` when the pooled runs reflect fewer than the original batch's planned count — either because the batch failed mid-way (`metadata.batchAttempted > runs.length`) or the user picked a subset from the comparison picker.

| Field | Type | Description |
|-------|------|-------------|
| `completed` | `number` | Number of runs actually included in this side's pool |
| `attempted` | `number` | Original planned run count (read from `metadata.batchAttempted` on any run in the pool) |

### `EvalRegression` / `EvalImprovement`

Individual item that regressed or improved between runs.

| Field | Type | Description |
|-------|------|-------------|
| `itemIndex` | `number` | Index into the items array for lookup |
| `input` | `unknown` | The dataset input for this item |
| `scorer` | `string` | Which scorer detected the change |
| `baselineScore` | `number` | Score in the baseline run |
| `candidateScore` | `number` | Score in the candidate run |
| `delta` | `number` | Score difference (candidate - baseline) |

### `normalizeScorerResult(result)`

Converts a scorer return value (`number | ScorerResult`) to a `ScorerResult`. Returns the input as-is if already a `ScorerResult`, or wraps a plain number as `{ score: result }`.

### `EvalCompareOptions`

Options for `evalCompare()`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `thresholds` | `Record<string, number> \| number` | auto-calibrate | Minimum absolute delta to consider meaningful. A single number applies to all scorers. A per-scorer map allows different thresholds per scorer (scorers not in the map fall through to auto-calibration). Default: auto-calibrates from `scorerTypes` metadata — `0` for deterministic scorers, `0.05` for LLM scorers, `0.1` legacy fallback for results without metadata |

### `evalCompare(baseline, candidate, options?)`

Compare baseline and candidate eval results to detect regressions and improvements. Both arguments accept `EvalResult | EvalResult[]` — passing arrays enables multi-run comparison, which pools per-item paired differences across runs for tighter bootstrap CIs.

Throws if the datasets or scorer names don't match between baseline and candidate.

### `runtime.evalCompare(baseline, candidate, options?)`

Convenience wrapper that dynamically imports `@axlsdk/eval` and calls `evalCompare()`. Accepts an optional `EvalCompareOptions` third parameter.

### `evaluateScorerErrorRateGate(comparison, maxScorerErrorRate)`

Pure, side-effect-free decision for the gate-side scorer-failure-rate check (what `axl-eval compare --max-scorer-error-rate` runs). Returns a human-readable refusal reason `string`, or `null` to allow. Build your own CI gate on top of `evalCompare()` with it.

- **Type-aware** via the baseline's `metadata.scorerTypes`: a scorer explicitly marked `'deterministic'` tolerates **zero** failures; everything else — including an unknown/missing type on a pre-`scorerTypes` artifact — uses the LLM `maxScorerErrorRate` (the permissive tier, so an old baseline isn't hard-failed on its first flake).
- Also refuses when a scorer produced **zero scored items** on a side (a mean over an empty sample can't be certified).
- Reads the per-side `scored`/`failed` counts on `EvalComparison.scorers[name]`, computed over the same truncated pool as the means/CI.

### `evaluateItemErrorRateGate(baseline, candidate, maxItemErrorRate?)`

Pure decision for the consume-time item coverage floor that `axl-eval compare` runs **by default** (`maxItemErrorRate` defaults to `0.05`; the CLI's `--max-item-error-rate <0..1>` overrides it and `1` disables it). Returns a refusal reason `string` naming coverage, the side and the run, or `null` to allow. Throws on a limit outside `[0, 1]`.

- Uses the same rule as `runEval`'s `failOnItemErrorRate`, on each side's `summary.coverage`.
- Gates every run **individually** over the same truncated pool `evalCompare` compares (the first `min(baseline, candidate)` runs), so clean runs cannot dilute a thinned one.
- A pre-0.24 artifact with no `summary.coverage` is gated on a rate derived from its items with the legacy rule `outcome ?? (error ? 'failed' : 'completed')` — never skipped. A rescore artifact is gated on the source outcomes it carries.

The CLI also warns (without failing) about any side that lost items but stayed within the limit, so accepting a thinned side is never silent.

### `evaluateScorerTolerance(scored, failed, type, limit)`

The single shared pure helper backing **both** failure-rate gates (source-side `runEval` and gate-side `evaluateScorerErrorRateGate`). Returns a `ScorerToleranceVerdict`:

| Field | Type | Description |
|-------|------|-------------|
| `attempted` | `number` | `scored + failed` — the rate denominator (excludes cancelled / never-run) |
| `rate` | `number` | `failed / attempted`, or `0` when nothing was attempted |
| `exceeds` | `boolean` | Over tolerance AND something was attempted. Deterministic: `failed > 0`; LLM: `rate > limit` (strict) |
| `zeroSample` | `boolean` | `attempted === 0` — no basis to certify a rate (callers choose their policy) |

### `BootstrapCIResult`

Result from `pairedBootstrapCI()`.

| Field | Type | Description |
|-------|------|-------------|
| `lower` | `number` | Lower bound of the confidence interval |
| `upper` | `number` | Upper bound of the confidence interval |
| `mean` | `number` | Mean of the original differences |
| `pRegression` | `number` | Proportion of bootstrap resamples where mean difference < 0 (probability of regression) |
| `pImprovement` | `number` | Proportion of bootstrap resamples where mean difference > 0 (probability of improvement) |

### `pairedBootstrapCI(differences, options?)`

Compute a percentile-based bootstrap confidence interval on paired differences. Resamples with replacement and returns the CI bounds, sample mean, and probability estimates (`pRegression`/`pImprovement`).

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `nResamples` | `number` | `1000` | Number of bootstrap resamples |
| `alpha` | `number` | `0.05` | Significance level (0.05 = 95% CI) |
| `seed` | `number` | — | Seed for xorshift32 PRNG. When provided, results are deterministic |

### `RescoreOptions`

Options for `rescore()`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `concurrency` | `number` | `5` | Maximum parallel item rescores |
| `scorerConcurrency` | `number` | `5` | Maximum parallel scorers within a single item (see `EvalConfig.scorerConcurrency`) |
| `budget` | `string` | — | Known-spend limit for the **new judging only** (same semantics as `EvalConfig.budget`). The original run's generation spend is not re-counted and cannot consume it |
| `signal` | `AbortSignal` | — | Cancels in-flight scorer LLM calls and short-circuits remaining items |

### `rescore(result, scorers, runtime, options?)`

Re-run scorers on the saved outputs of an existing `EvalResult` without re-executing the workflow. Returns a new `EvalResult` with `rescored: true` and `originalId` set in metadata. Strips `runGroupId` and `runIndex` from inherited metadata (rescored results are independent evaluations).

`RescoreOptions` accepts `budget`, `signal` and `captureRequests` (same shape as `RunEvalOptions`). With capture on, the new judging calls are recorded **and** the source run's captured generation requests are copied into the rescore's own artifact — bounded, with the original operation ids preserved so the copied refs still resolve. Both halves share one artifact and one `maxRunBytes` budget — the copied bytes count against it, so the artifact never grows to twice the bound you asked for, and the copy may use at most **three quarters** of it so the judging always has room. The manifest's `redaction` describes both halves: copying unredacted records into a redact-on rescore yields `'none'`, never `'applied'`. A source artifact that is gone or unreadable yields `diagnostics.status: 'unavailable'` with `artifactId: ''` rather than failing the rescore (and the per-item refs into it are dropped with it); a degraded rescore never names the source's artifact, so its lifecycle can never reach into the original run's evidence. A runtime that cannot host capture at all is the one case that **throws**, before any judging, exactly as `runEval` does.

Its `accounting.scope` is `'rescore'` and covers **only the new judging** — the original generation spend is not re-counted. `accounting.source` records `{ runId, generation }`, where `generation` is the original run's accounting (or `null` for a pre-0.24 artifact, which keeps the whole chain `unverified`). Items that carry a pass-through error keep their original `outcome`. Because the scopes differ, `evalCompare` refuses to certify a rescore total against a full run total.

### `MultiRunSummary`

Result from `aggregateRuns()`. Computes mean +/- std of per-scorer means across multiple runs.

| Field | Type | Description |
|-------|------|-------------|
| `runGroupId` | `string` | Shared group ID across runs |
| `runCount` | `number` | Number of runs aggregated |
| `workflows` | `string[]` | Union of workflow names observed across runs (deduped, first-seen order). Parallel to `EvalResult.metadata.workflows`. Homogeneous groups (`axl-eval --runs N`) typically have one entry; heterogeneous groups (custom callbacks) can have multiple |
| `dataset` | `string` | Dataset name |
| `totalCost` | `number` | Sum of all runs' costs |
| `totalDuration` | `number` | Sum of all runs' durations (ms) |
| `scorers` | `Record<string, { mean, std, min, max }>` | Per-scorer aggregate: mean of means, std across runs, min/max of means |
| `timing` | `{ mean, std }?` | Timing aggregate across runs (present when all runs have timing data) |

### `aggregateRuns(runs)`

Aggregate multiple `EvalResult[]` into a `MultiRunSummary` with mean +/- std per scorer. Throws if the array is empty.

### `scorerTypes` metadata convention

`runEval()` automatically stores `scorerTypes: Record<string, 'llm' | 'deterministic'>` in `EvalResult.metadata`. This metadata is used by `evalCompare()` to auto-calibrate regression thresholds: `0` for deterministic scorers (any change is meaningful) and `0.05` for LLM scorers (accounts for natural variance). Results without `scorerTypes` fall back to a `0.1` legacy threshold.

### `runEval(config, executeWorkflow, runtime, options?)`

Run an evaluation. LLM scorer providers are auto-resolved from the runtime's provider registry using each scorer's `model` URI. No explicit provider export is needed from eval files -- ensure the relevant API key environment variable is set or register providers via `runtime.registerProvider()`.

`RunEvalOptions`:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `onProgress` | `(event: EvalProgressEvent) => void` | — | Called synchronously on two events: `item_done` (after each dataset item finishes — success, failure, cancellation, or budget-exceeded) and `run_done` (once after all items finish and stats are computed). Useful for progress bars, live log streams, or WS broadcasts |
| `signal` | `AbortSignal` | — | Checked before each item AND between scorers within an item. Remaining items are marked as cancelled in the result |
| `captureTraces` | `boolean` | `false` | Wrap `executeWorkflow` in `runtime.trackExecution(..., { captureTraces: true })`. Per-item `EvalItem.traces` is populated on both success and failure (failure path reads the `axlCapturedTraces` side-channel on the thrown error) |
| `captureRequests` | `boolean \| { maxRecordBytes?, maxRunBytes?, maxQueueBytes? }` | `false` | Record the request Axl submitted for every model call in the run — case turns, tool continuations, nested asks and LLM judges. Requires [`diagnostics.artifacts`](#diagnostic-artifacts); without it the run fails with `AxlError('DIAGNOSTICS_UNAVAILABLE')` **before** the dataset is loaded. Populates `EvalResult.diagnostics` plus per-item and per-scorer `diagnostics`. Defaults: 256 KiB per record, 16 MiB per run, 1 MiB pending queue. See [observability.md](observability.md#captured-requests-opt-in) |

`EvalProgressEvent`:

```typescript
type EvalProgressEvent =
  | { type: 'item_done'; itemIndex: number; totalItems: number }
  | { type: 'run_done'; totalItems: number; failures: number };
```

`run_done` fires once after the final `item_done` — use it to transition a progress UI from "processing items" to "computing stats" before the full `EvalResult` returns. The runtime surface (`runtime.runRegisteredEval` / `runtime.eval`) re-exports the same shape as `EvalProgressEventShape` from `@axlsdk/axl` so you can type callbacks without importing the optional `@axlsdk/eval` peer dep.

**Type-guarded cost/metadata extraction.** When a custom `executeWorkflow` returns `{ output, cost, metadata }`, the runner validates the untrusted fields before accepting them: `cost` must be a non-negative finite number, `metadata` must be a plain object (rejects `Date`/`Map`/`Set`/`Error`/class instances). Invalid values trigger a `console.warn` and fall back to trace-derived values from `trackExecution`. Previously a buggy workflow returning `{ cost: 'free' }` could silently NaN-poison `totalCost`.

---

## Multi-Agent Decision Tree

A guide for choosing the right primitive for multi-agent coordination:

```
START: I need to coordinate multiple agents
|
+-- Do I know WHICH agent to call?
|   +-- YES -> ctx.ask(agent, prompt)
|   |   +-- Need structured output? -> { schema }
|   |   +-- Need business rule validation? -> { schema, validate }
|   |
|   +-- NO, I need to pick from candidates
|       +-- The AGENT's LLM should decide (mid-conversation) -> Handoffs
|       |   +-- Static candidate list -> handoffs: [{ agent, description }]
|       |   +-- Context-dependent list -> handoffs: (ctx) => [...]
|       |   +-- Transfer control permanently -> mode: 'oneway'
|       |   +-- Get result back and continue -> mode: 'roundtrip'
|       |
|       +-- The WORKFLOW should decide (orchestration level)
|           -> ctx.delegate(agents, prompt, { schema, validate })
|
+-- Do I need MULTIPLE agents working simultaneously?
|   +-- Same task, different perspectives -> ctx.spawn(n, fn)
|   |   +-- Need to pick a winner? -> ctx.vote(results, { strategy })
|   |
|   +-- Different items, same processing -> ctx.map(items, fn, { concurrency })
|   |
|   +-- First-to-finish wins -> ctx.race(fns, { schema, validate })
|   |
|   +-- Different tasks, need typed results -> ctx.parallel(fns)
|
+-- Do I need to VALIDATE and RETRY non-LLM operations?
|   +-- YES -> ctx.verify(fn, schema, { validate })
|       +-- LLM can't satisfy rules? -> Wrap ctx.ask() in ctx.verify()
|           for programmatic repair via retry.parsed
|
+-- Do I need SEQUENTIAL agent stages?
|   +-- YES -> Sequential ctx.ask() calls (imperative TypeScript)
|
+-- Do I need an AGENT to orchestrate other agents?
|   +-- YES -> Agent-as-tool pattern:
|       +-- Define tools whose handlers call ctx.ask(subAgent, ...)
|           +-- Give those tools to the orchestrator agent
|
+-- Do I need COST CONTROL across the whole workflow?
    +-- YES -> Wrap with ctx.budget({ cost: '$10' }, fn)
```
