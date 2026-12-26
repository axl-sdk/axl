# Use Cases

Real-world examples showing how Axl's primitives compose to solve common agentic patterns.

## BFF Agent (Backend-for-Frontend)

A React Native app sends "Refund my order". Axl orchestrates the agent, keeping API keys and logic on the server.

```typescript
import { agent, tool, workflow } from '@axlsdk/axl';
import { z } from 'zod';

const getOrder = tool({
  name: 'get_order',
  description: 'Look up an order by ID',
  input: z.object({ orderId: z.string() }),
  handler: async ({ orderId }) => db.orders.findOne(orderId),
});

const refundOrder = tool({
  name: 'refund_order',
  description: 'Process a refund for an order',
  input: z.object({ orderId: z.string() }),
  handler: async ({ orderId }) => db.orders.refund(orderId),
});

const SupportBot = agent({
  model: 'openai-responses:gpt-6.2-sol',
  system: 'You are a helpful customer support agent. Be concise.',
  tools: [getOrder, refundOrder],
  timeout: '30s',
  maxTurns: 10,
});

const HandleSupport = workflow({
  name: 'HandleSupport',
  input: z.object({ msg: z.string() }),
  handler: async (ctx) => await ctx.ask(SupportBot, ctx.input.msg),
});
```

25 lines for a production-ready support agent with tool access, type safety, and streaming.

## Interactive request deadline

An HTTP request needs a hard ceiling even while a provider call is in flight. Keep that
strict SLA separate from the agent's graceful `timeout` budget:

```typescript
const reply = await ctx.ask(SupportBot, ctx.input.message, {
  signal: AbortSignal.timeout(15_000),
});
```

The signal aborts this ask (and any nested asks) without cancelling a sibling ask on the
same context. Its exact abort reason is propagated.

For batch or long-running generation where healthy streams may exceed a fixed deadline, use an
idle guard instead:

```typescript
const report = await ctx.ask(ResearchBot, topic, {
  stallTimeout: '120s', // optional; resets on every streamed chunk
});
```

`stallTimeout` throws `StallTimeoutError` when a provider stops progressing; it is not a total-SLA
timer. See [Ask deadlines](./api-reference.md#ask-deadlines-cancellation-and-stalled-requests).

## Rich application results with compact model context

A tool can return actions and bulky host data for UI rendering without copying all of it into the next model request. `toModelOutput` is an explicit allowlist over the successful post-hook result:

```typescript
const searchCatalog = tool({
  name: 'search_catalog',
  description: 'Search products and prepare application cards',
  input: z.object({ query: z.string() }),
  handler: async ({ query }) => {
    const products = await catalog.search(query);
    return {
      humanMessage: `Found ${products.length} products.`,
      actions: products.map((product) => ({
        label: `Open ${product.name}`,
        internalId: product.id,
      })),
      payload: products,
    };
  },
  toModelOutput: (result) => ({ message: result.humanMessage }),
});
```

An unredacted succeeded `tool_call_end.data.outcome.result` retains
`humanMessage`, `actions`, and `payload` for the application. The model receives
only `{"message":"…"}`. Keep critical writes and side effects inside the handler
or workflow; events remain a bounded, optionally redacted observation channel
rather than a durable delivery queue.

## Structured Data Extraction

Extract entities with strict type validation and self-correcting retry.

```typescript
const UserProfile = z.object({
  name: z.string(),
  age: z.number().int().positive(),
  email: z.string().email().optional(),
});

const Extractor = agent({
  model: 'openai-responses:gpt-6.2-sol',
  system: 'Extract structured user profile data from the given text.',
});

const GenerateProfile = workflow({
  name: 'GenerateProfile',
  input: z.object({ desc: z.string() }),
  output: UserProfile,
  handler: async (ctx) => {
    return await ctx.ask(Extractor, ctx.input.desc, {
      schema: UserProfile,
      retries: 3,
    });
  },
});
```

## Validated Data Extraction

When extracted data must satisfy business rules beyond what a Zod schema can express (cross-field relationships, computed values, referential integrity), use `validate` on `ctx.ask()`. The LLM gets accumulating feedback about what's wrong and can self-correct.

### Basic: LLM with business rule validation

```typescript
const OrderSchema = z.object({
  items: z.array(z.object({
    productId: z.string(),
    quantity: z.number(),
    unitPrice: z.number(),
  })),
  total: z.number(),
  currency: z.enum(['USD', 'EUR', 'GBP']),
});

const order = await ctx.ask(extractAgent, 'Extract the order from this email', {
  schema: OrderSchema,
  validate: (order) => {
    // Zod ensures the right fields and types — validate checks business rules
    const computedTotal = order.items.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0);
    if (Math.abs(computedTotal - order.total) > 0.01) {
      return { valid: false, reason: `Total ${order.total} doesn't match computed ${computedTotal}` };
    }
    if (order.items.some(i => i.quantity <= 0)) {
      return { valid: false, reason: 'Item quantities must be positive' };
    }
    return { valid: true };
  },
  validateRetries: 3,
});
```

If the LLM produces `{ items: [{productId: "A1", quantity: 2, unitPrice: 10}], total: 25, currency: "USD" }`, validate rejects it with "Total 25 doesn't match computed 20." The LLM sees this feedback with all previous attempts and can self-correct.

### Repair in place with `.transform()` (no extra LLM turn)

When the model's output is *structurally recoverable* — a stray whitespace, a missing derivable field, a value that just needs normalizing — you don't need a retry or a second LLM call. Put the repair **inside the Zod schema** with `.transform()` (or `.pipe()`). It runs as part of `schema.parse` on the `ctx.ask()` reply, so the repaired value is what flows downstream — no extra turn, no new API:

```typescript
const ContactSchema = z
  .object({
    name: z.string(),
    email: z.string(),
    tags: z.array(z.string()).optional(),
  })
  .transform((c) => ({
    ...c,
    email: c.email.trim().toLowerCase(), // normalize
    tags: c.tags ?? [],                   // fill a derivable default
    domain: c.email.trim().toLowerCase().split('@')[1] ?? '', // compute a field
  }));

// `contact` is the POST-transform shape: normalized email, guaranteed tags, added domain.
const contact = await ctx.ask(extractAgent, 'Extract the contact', { schema: ContactSchema });
```

Two things to know:

- **The prompt shows the pre-transform (input) shape.** `z.toJSONSchema` renders a transform's *input* side, so the model is told to produce `{ name, email, tags? }` — it never sees `domain`. That's correct: the model produces raw data, the transform derives the rest.
- **Re-validation is by construction.** The transform's output *is* the parsed value; there's no second `parse()` and no double-application of the transform. Combine with `validate` for business rules the transform can't guarantee.

Use `.transform()` for deterministic, pure repair. When repair needs a fallback data source or the model genuinely has to try again, use `ctx.verify` (below).

### Verify: retrying a non-LLM data source

When the data comes from an API instead of an LLM, use `ctx.verify()`. The `retry.parsed` field lets you distinguish schema failures (malformed response) from validate failures (structurally valid but business-invalid), and repair the data programmatically:

```typescript
const PricingSchema = z.object({
  productId: z.string(),
  cost: z.number(),
  price: z.number(),
  currency: z.enum(['USD', 'EUR', 'GBP']),
});

const pricing = await ctx.verify(
  async (retry) => {
    if (retry?.parsed) {
      // Validate failed — data is structurally valid but breaks business rules.
      // Repair: enforce 20% minimum margin by adjusting the price.
      const minPrice = retry.parsed.cost * 1.2;
      return { ...retry.parsed, price: Math.max(retry.parsed.price, minPrice) };
    }
    // First call or schema failure — fetch from pricing API
    if (retry) console.log(`Bad API response: ${retry.error}`);
    const res = await fetch(`https://pricing.internal/${productId}`);
    return res.json();
  },
  PricingSchema,
  {
    retries: 3,
    validate: (pricing) => {
      const margin = (pricing.price - pricing.cost) / pricing.price;
      if (margin < 0.2) {
        return { valid: false, reason: `Margin ${(margin * 100).toFixed(1)}% is below 20% minimum` };
      }
      return { valid: true };
    },
  },
);
```

If the API returns `{ cost: 10, price: 11 }` (9% margin), validate rejects it. On retry, `retry.parsed` contains the typed object, so `fn` repairs it directly — clamping the price to `cost * 1.2 = 12`.

### Advanced: LLM-first with programmatic repair fallback

The most powerful pattern composes `ctx.ask()` inside `ctx.verify()`. The LLM gets multiple attempts with accumulating context. If it still can't satisfy the business rules, `ctx.verify()` catches the `ValidationError` and gives you the typed object to repair programmatically:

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

This gives you the best of both worlds: the LLM tries to get it right with accumulating feedback (`ctx.ask` retries), and if it can't, you have a typed object to repair programmatically (`ctx.verify` retry).

See the [API reference](api-reference.md#validate) for the full type signatures, output pipeline, and retry mechanics.

## Human-in-the-Loop

High-stakes actions (e.g., refunding > $500) require human approval. While the
runtime process remains alive, the workflow suspends, persists the pending
request, and resumes after review. For process-loss recovery, add an
application-managed durable command/idempotency protocol; Axl does not yet
provide atomic cross-process decision replay.

```typescript
const SafeRefund = workflow({
  name: 'SafeRefund',
  input: z.object({ orderId: z.string() }),
  handler: async (ctx) => {
    const order = await getOrder.run(ctx, { orderId: ctx.input.orderId });

    if (order.amount > 500) {
      const decision = await ctx.awaitHuman({
        channel: 'manager_approval',
        prompt: `Refund of $${order.amount} for order ${order.id} requires approval`,
      });

      if (decision.approved) {
        await refundOrder.run(ctx, { orderId: order.id });
        return `Refund of $${order.amount} approved and processed.`;
      } else {
        return `Refund denied: ${decision.reason}`;
      }
    }

    await refundOrder.run(ctx, { orderId: order.id });
    return `Refund of $${order.amount} processed.`;
  },
});
```

## Multi-Agent Consensus

Three independent LLM calls review the same document. `spawn` runs them in parallel, `vote` picks a winner from the results — no LLM is involved in the voting itself, it's pure aggregation over the structured outputs.

```typescript
const ReviewScore = z.object({
  score: z.number().int().min(1).max(10),
  reasoning: z.string(),
});

const Reviewer = agent({
  model: 'openai-responses:gpt-6.2-sol',
  system: 'Review the document and provide a score from 1-10 with reasoning.',
});

const PeerReview = workflow({
  name: 'PeerReview',
  input: z.object({ doc: z.string() }),
  output: ReviewScore,
  handler: async (ctx) => {
    // Spawn 3 concurrent LLM calls to the same agent.
    // quorum: 2 means resolve as soon as 2 succeed — the 3rd is cancelled.
    // This saves cost when you don't need all results.
    const reviews = await ctx.spawn(
      3,
      (i) => ctx.ask(Reviewer, ctx.input.doc, { schema: ReviewScore }),
      { quorum: 2 },
    );
    // vote picks the result with the highest 'score' field.
    // No LLM call here — it just compares the numeric values.
    return await ctx.vote(reviews, { strategy: 'highest', key: 'score' });
  },
});
```

### Vote Strategy Reference

`vote()` operates on the array of results from `spawn` or `map`. All built-in strategies are deterministic — no LLM involved. Use `scorer` or `reducer` callbacks when you need LLM-as-judge or custom logic (see variants below).

| Strategy | What it does | Options |
|---|---|---|
| `majority` | Picks the value that appeared most often | `key` — compare by a specific field |
| `unanimous` | Returns the value if all agree; throws `NoConsensus` if they differ | `key` — compare by a specific field |
| `highest` | Picks the candidate with the highest numeric value | `key` — compare by a field, or `scorer` — score each candidate with an async function |
| `lowest` | Picks the candidate with the lowest numeric value | `key` — compare by a field, or `scorer` — score each candidate with an async function |
| `mean` | Computes the arithmetic mean across all values | Values must be numbers |
| `median` | Computes the median across all values | Values must be numbers |
| `custom` | Delegates entirely to your function | `reducer(values) => result` — receives all successful values, returns the winner |

**Note:** `scorer` only works with `highest` and `lowest`. Other strategies ignore it. `reducer` only works with `custom`.

**How `quorum` works:** Without `quorum`, `spawn` waits for all N tasks to finish. With `quorum: K`, it resolves as soon as K tasks succeed and cancels the rest (via AbortController). This is useful when you want redundancy without paying for all N completions. If fewer than K succeed, it throws `QuorumNotMet`.

### Variant: Multi-Model Consensus

Use different models as reviewers to reduce correlated errors:

```typescript
const ReviewerGPT = agent({ model: 'openai-responses:gpt-6.2-sol', system: 'Review the document...' });
const ReviewerClaude = agent({ model: 'anthropic:claude-sonnet-5-6', system: 'Review the document...' });
const ReviewerGemini = agent({ model: 'google:gemini-helium', system: 'Review the document...' });

const reviewers = [ReviewerGPT, ReviewerClaude, ReviewerGemini];

const CrossModelReview = workflow({
  name: 'CrossModelReview',
  input: z.object({ doc: z.string() }),
  output: ReviewScore,
  handler: async (ctx) => {
    // Each spawn index maps to a different model — GPT, Claude, Gemini
    const reviews = await ctx.spawn(
      3,
      (i) => ctx.ask(reviewers[i], ctx.input.doc, { schema: ReviewScore }),
      { quorum: 2 },  // succeed when any 2 models respond
    );
    return await ctx.vote(reviews, { strategy: 'highest', key: 'score' });
  },
});
```

### Variant: LLM-as-Judge with `scorer`

Use `scorer` to have an LLM evaluate each candidate. The scorer runs on every result and returns a numeric score — `highest`/`lowest` picks the winner.

```typescript
const Judge = agent({
  model: 'anthropic:claude-haiku-5-5',
  system: 'You are an expert writing evaluator. Score the given text on clarity, depth, and accuracy.',
});

const JudgeScore = z.object({
  score: z.number().min(0).max(1),
  reasoning: z.string(),
});

const BestDraft = workflow({
  name: 'BestDraft',
  input: z.object({ topic: z.string() }),
  handler: async (ctx) => {
    const drafts = await ctx.spawn(
      3,
      () => ctx.ask(Writer, `Write about: ${ctx.input.topic}`),
    );

    // Each draft is scored by the Judge agent.
    // scorer is called once per successful result — here, up to 3 LLM calls.
    return await ctx.vote(drafts, {
      strategy: 'highest',
      scorer: async (draft) => {
        const result = await ctx.ask(Judge, `Score this text:\n\n${draft}`, {
          schema: JudgeScore,
        });
        return result.score;
      },
    });
  },
});
```

The `scorer` callback receives each candidate value and returns a number. It can do anything — call an LLM, query a database, run a heuristic. `vote` just picks the candidate with the highest (or lowest) score.

### Variant: Custom Aggregation with `reducer`

Use `reducer` with `strategy: 'custom'` for full control over how results are combined. The reducer receives all successful values and returns the final result.

```typescript
const MergedResearch = workflow({
  name: 'MergedResearch',
  input: z.object({ topic: z.string() }),
  handler: async (ctx) => {
    const findings = await ctx.spawn(
      3,
      (i) => ctx.ask(Researcher, `Research aspect ${i + 1} of: ${ctx.input.topic}`),
    );

    // Combine all findings into a single summary using an LLM.
    // The reducer receives the array of successful values.
    return await ctx.vote(findings, {
      strategy: 'custom',
      reducer: async (allFindings) => {
        return ctx.ask(
          Summarizer,
          `Merge these research findings into a cohesive summary:\n\n${allFindings.join('\n\n---\n\n')}`,
        );
      },
    });
  },
});
```

Unlike `scorer` (which evaluates candidates independently), `reducer` sees all candidates at once — useful for merging, synthesizing, or applying custom selection logic.

## Budget-Capped Research

Deep research task that could consume unlimited tokens, capped at a fixed cost. See [API Reference > `ctx.budget()`](./api-reference.md#ctxbudgetoptions-fn) for all `onExceed` policies.

```typescript
const Researcher = agent({
  model: 'openai-responses:gpt-6.3-astra',
  system: 'Research the given topic thoroughly.',
  tools: [webSearch, readUrl],
  maxTurns: 20,
});

const Summarizer = agent({
  model: 'anthropic:claude-haiku-5-5',
  system: 'Summarize the research into a concise brief.',
});

const ResearchTopic = workflow({
  name: 'ResearchTopic',
  input: z.object({ topic: z.string() }),
  handler: async (ctx) => {
    const result = await ctx.budget({ cost: '$5.00', onExceed: 'finish_and_stop' }, async () => {
      const research = await ctx.ask(Researcher, ctx.input.topic);
      const summary = await ctx.ask(Summarizer, `Summarize: ${research}`);
      return summary;
    });
    return result.value ?? 'Research exceeded budget before producing a summary.';
  },
});
```

## Multi-Turn Support Chat (Sessions)

A customer chats back and forth with a support agent. Axl maintains conversation history across HTTP requests.

```typescript
const SupportBot = agent({
  model: 'openai-responses:gpt-6.2-sol',
  system: 'You are a helpful support agent. Be concise and friendly.',
  tools: [getOrder, getCustomer, refundOrder],
  maxTurns: 10,
});

const HandleSupport = workflow({
  name: 'HandleSupport',
  input: z.object({ msg: z.string() }),
  handler: async (ctx) => await ctx.ask(SupportBot, ctx.input.msg),
});
```

```typescript
// Host App (Express)
app.post('/api/chat/:sessionId', async (req, res) => {
  const session = runtime.session(req.params.sessionId);
  const stream = await session.stream('HandleSupport', { msg: req.body.msg });
  stream.pipe(res);
});
```

## Multi-Tenant Compliance: Per-Tenant Tags + Right-to-be-Forgotten

Multi-tenant SaaS pattern: tag every execution with `tenantId` / `userId`, list by tag, and scrub a specific user's data on a GDPR request — with an audit trail.

```typescript
import { AxlRuntime, RedisStore } from '@axlsdk/axl';

const store = await RedisStore.create({
  url: process.env.REDIS_URL!,
  keyPrefix: 'axl:prod:',          // namespace for shared-cluster isolation
  defaultTtl: 60 * 60 * 24 * 90,   // 90-day retention
});

const runtime = new AxlRuntime({ state: { store } });

// Subscribe to the audit signal once at boot
runtime.on('execution_deleted', (e) => {
  auditLog.write({
    event: 'execution.deleted',
    operator: currentOperator(),
    timestamp: new Date().toISOString(),
    ...e,  // { executionId, wasActive, hadPendingDecision, removed }
  });
});

// Every workflow execution is tagged with the requesting user/tenant
app.post('/analyze', async (req, res) => {
  const result = await runtime.execute('analyze', req.body, {
    metadata: {
      userId: req.user.id,
      tenantId: req.user.tenantId,
      correlationId: req.headers['x-request-id'],
    },
  });
  res.json(result);
});

// Read history a page at a time, so a large store is never loaded at once
async function* allExecutions(pageSize = 500) {
  let cursor: ExecutionCursor | undefined;
  do {
    const page = await runtime.getExecutions({ limit: pageSize, cursor });
    yield* page;
    const last = page.at(-1);
    cursor = last && { startedAt: last.startedAt, executionId: last.executionId };
  } while (cursor);
}

// List a tenant's runs
app.get('/admin/runs', async (req, res) => {
  const tenant = [];
  for await (const e of allExecutions()) {
    if (e.metadata?.tenantId === req.user.tenantId) tenant.push(e);
  }
  res.json(tenant);
});

// GDPR right-to-be-forgotten — sweeps every per-execution surface
app.delete('/users/:id/data', async (req, res) => {
  let deleted = 0;
  for await (const e of allExecutions()) {
    if (e.metadata?.userId !== req.params.id) continue;
    if (await runtime.deleteExecution(e.executionId)) deleted++;
  }
  res.json({ deleted });
});
```

Deleting runs as you go does not affect the pages still to come: the cursor is a position in the history, not an offset.

**What `deleteExecution` actually removes** (one call, atomic per store):

- Canonical `executionHistory` row + indexes
- All checkpoints for the id
- Suspended-state blob + pending-set membership
- Streaming buffer (when `state.persist: 'streaming'`)
- Pending `awaitHuman` decision
- In-memory abort controller, resolver closure, streamable-set membership

If the execution is still in flight, the workflow is **aborted** and marked to skip persist on `workflow_end` — no resurrection. A workflow paused at `ctx.awaitHuman()` correctly wakes (rejects with the signal's exact reason; SDK-initiated aborts use the default `AbortError`); previously it would hang forever.

**Internal metadata keys are stripped before persistence.** `sessionHistory` and `sessionId` in `options.metadata` are consumed by the runtime as control-plane channels but filtered out of the persisted `ExecutionInfo.metadata`. So the queryable surface stays a clean tag bag.

**Studio integration:** `DELETE /api/executions/:id` wraps `runtime.deleteExecution` and additionally scrubs the WebSocket replay buffer — late subscribers can't reconstruct a deleted run's events. Blocked in `readOnly` mode.

See [docs/security.md](./security.md#right-to-be-forgotten--execution-deletion) for the security posture and [docs/migration/state-store-durability.md](./migration/state-store-durability.md) for the complete sweep contract.

## Model Fallback with Race

Try multiple models in parallel, take the first valid response:

```typescript
const FastModel = agent({ model: 'openai-responses:gpt-6-luna', system: 'Answer the question concisely.' });
const SmartModel = agent({ model: 'anthropic:claude-sonnet-5-6', system: 'Answer the question concisely.' });

const QuickAnswer = workflow({
  name: 'QuickAnswer',
  input: z.object({ question: z.string() }),
  handler: async (ctx) => {
    return await ctx.race([
      () => ctx.ask(FastModel, ctx.input.question),
      () => ctx.ask(SmartModel, ctx.input.question),
    ]);
  },
});
```

## Agent Triage with Handoffs

A triage agent routes to specialist agents. Each specialist has its own scoped tool set.

```typescript
const BillingBot = agent({
  model: 'openai-responses:gpt-6.2-sol',
  system: 'You handle billing and payment questions.',
  tools: [getInvoice, processPayment, applyCredit],
});

const ShippingBot = agent({
  model: 'openai-responses:gpt-6.2-sol',
  system: 'You handle shipping and delivery questions.',
  tools: [trackPackage, updateAddress, scheduleRedelivery],
});

const TriageBot = agent({
  model: 'openai-responses:gpt-6-luna',  // Cheap model for routing
  system: `Route the customer to the right specialist:
- BillingBot: billing, payments, invoices, credits
- ShippingBot: shipping, delivery, tracking, addresses`,
  tools: [getOrder],
  handoffs: [{ agent: BillingBot }, { agent: ShippingBot }],
});

const CustomerSupport = workflow({
  name: 'CustomerSupport',
  input: z.object({ msg: z.string() }),
  handler: async (ctx) => await ctx.ask(TriageBot, ctx.input.msg),
});
```

The triage agent uses a cheap model just for routing. Each specialist only has access to its own tools — ShippingBot cannot call `processPayment`. See [API Reference > `HandoffDescriptor`](./api-reference.md#handoffdescriptor) for handoff modes.

### Inspecting which agent answered each turn

Every assistant message committed via `ctx.ask()` is stamped with `ChatMessage.agent` (the agent's `name`). Filter or group session history by agent for analytics, eval cohorts, or QA review:

```typescript
const session = runtime.session('support-12345');
await session.send('triage-workflow', { text: 'I want to return my order' });
await session.send('triage-workflow', { text: 'It arrived damaged' });

const history = await session.history();

// All messages produced by the billing specialist
const billingTurns = history.filter((m) => m.agent === 'BillingBot');

// Group counts per agent — useful for "which specialist did most of the work?"
const agentLoad = history.reduce<Record<string, number>>((acc, m) => {
  if (m.agent) acc[m.agent] = (acc[m.agent] ?? 0) + 1;
  return acc;
}, {});
```

The field is observability metadata — it never appears on outbound provider HTTP payloads. The Studio Session Manager renders it as a clickable badge so you can highlight all turns from a given agent visually.

## MCP-Powered Development Assistant

A coding assistant that uses tools from external MCP servers alongside local tools:

```typescript
const DevAssistant = agent({
  model: 'anthropic:claude-sonnet-5-6',
  system: 'You are a senior developer assistant.',
  mcp: ['github', 'linear'],
  tools: [readFile, writeFile, runTests],
});

const CodeReview = workflow({
  name: 'CodeReview',
  input: z.object({ prNumber: z.number() }),
  handler: async (ctx) => {
    return await ctx.ask(DevAssistant,
      `Review PR #${ctx.input.prNumber}. Check for bugs, style issues, and missing tests.`
    );
  },
});
```

## Batch Processing with Map

Analyze 200 customer reviews with bounded concurrency and a cost cap:

```typescript
const SentimentScore = z.object({
  sentiment: z.enum(['positive', 'neutral', 'negative']),
  confidence: z.number().min(0).max(1),
  summary: z.string(),
});

const Analyst = agent({
  model: 'openai-responses:gpt-6-luna',
  system: 'Analyze the sentiment of the given customer review.',
});

const BatchAnalysis = workflow({
  name: 'BatchAnalysis',
  input: z.object({ reviews: z.array(z.string()) }),
  handler: async (ctx) => {
    const result = await ctx.budget({ cost: '$10.00' }, async () => {
      const analyses = await ctx.map(ctx.input.reviews, async (review) => {
        return await ctx.ask(Analyst, review, { schema: SentimentScore });
      }, { concurrency: 10 });

      const scores = analyses
        .filter((r) => r.ok)
        .map(r => r.value);

      return {
        total: scores.length,
        positive: scores.filter(s => s.sentiment === 'positive').length,
        negative: scores.filter(s => s.sentiment === 'negative').length,
        neutral: scores.filter(s => s.sentiment === 'neutral').length,
      };
    });

    return result.value ?? { total: 0, positive: 0, negative: 0, neutral: 0 };
  },
});
```

This processes 200 reviews with at most 10 concurrent LLM calls, capped at $10.00 total. See [API Reference > `ctx.map()`](./api-reference.md#ctxmapitems-fn-options) for all options.

## Eval-Driven Prompt Iteration

Define a dataset, score outputs across multiple dimensions, and compare prompt versions to catch regressions.

```typescript
import { agent, workflow } from '@axlsdk/axl';
import { dataset, scorer, llmScorer, defineEval } from '@axlsdk/eval';

// The workflow under evaluation — this is what we're iterating on
const FitnessCoach = agent({
  model: 'openai-responses:gpt-6.2-sol',
  system: 'You are a certified personal trainer. Generate a workout plan for the given profile.',
});

const GenerateWorkoutPlan = workflow({
  name: 'GenerateWorkoutPlan',
  input: z.object({
    age: z.number(),
    fitnessLevel: z.enum(['beginner', 'intermediate', 'advanced']),
    goal: z.string(),
    daysPerWeek: z.number(),
  }),
  handler: async (ctx) => await ctx.ask(FitnessCoach, JSON.stringify(ctx.input)),
});

const workoutProfiles = dataset({
  name: 'workout-profiles',
  schema: z.object({
    age: z.number(),
    fitnessLevel: z.enum(['beginner', 'intermediate', 'advanced']),
    goal: z.string(),
    daysPerWeek: z.number(),
  }),
  annotations: z.object({
    minExercises: z.number(),
    shouldIncludeRest: z.boolean(),
  }),
  file: './datasets/workout-profiles.json',
});
// Heads-up: any annotation key in the JSON that isn't declared above is stripped
// by Zod before scorers see it. `dataset()` warns about dropped keys by default;
// set `onExtraAnnotationKeys: 'error'` to fail CI on a schema/data mismatch.

// Deterministic scorer
const structuralValidity = scorer({
  name: 'structural-validity',
  score: (output) => {
    let score = 0;
    if (output.exercises?.length > 0) score += 0.25;
    if (output.warmup) score += 0.25;
    if (output.cooldown) score += 0.25;
    if (output.schedule?.length > 0) score += 0.25;
    return score;
  },
});

// LLM-as-judge scorer
const planQuality = llmScorer({
  name: 'plan-quality',
  model: 'openai-responses:gpt-6.2-sol',
  system: 'You are an expert fitness coach evaluating workout plans. Rate on a 0-1 scale.',
  schema: z.object({ score: z.number().min(0).max(1), reasoning: z.string() }),
  effort: 'high',  // reasoning-capable judges score more consistently with effort enabled
});

export default defineEval({
  workflow: 'GenerateWorkoutPlan',  // references the workflow defined above — stored in results for comparison
  dataset: workoutProfiles,
  scorers: [structuralValidity, planQuality],
  concurrency: 3,
  budget: '$20.00',
});
```

> **Conditional scorers.** If a scorer only applies to a subset of items — e.g. a "respects injury constraints" judge that's only meaningful for profiles that declared an injury — give it an `applies` predicate instead of forcing it to return a score for everyone:
>
> ```typescript
> const respectsInjuries = llmScorer({
>   name: 'respects-injuries',
>   model: 'openai-responses:gpt-6.2-sol',
>   system: 'Does the plan avoid exercises contraindicated by the stated injury?',
>   applies: (_output, _input, annotations) => Boolean(annotations?.injury),
> });
> ```
>
> When `applies` returns `false` the judge is skipped — no LLM call, and the item counts as neither scored nor failed (so it's excluded from the mean and from the `failOnScorerErrorRate` / `--max-scorer-error-rate` gate). Do **not** return `NaN` for inapplicable items: the failure-rate gate treats a non-finite score as a real failure.

```bash
# Run baseline eval
npx axl-eval ./evals/workout-plan.ts --output results/baseline.json

# Edit the agent's system prompt...

# Run candidate eval
npx axl-eval ./evals/workout-plan.ts --output results/candidate.json

# Compare — catch regressions before deploying
npx axl-eval compare results/baseline.json results/candidate.json
```

## Recorded-call review

Use the completed-file transcription operation first, then deliberately send
only the returned text to a normal agent. This keeps transcription endpoint
semantics, chat history, and model cost boundaries explicit.

```typescript
const transcript = await ctx.transcribe({
  model: 'gemini-transcription:gemini-transcribe-1',
  audio: { type: 'bytes', data: callBytes, mediaType: 'audio/mpeg' },
  timestamps: 'word',
});

const review = await ctx.ask(
  agent({ model: 'google:gemini-helium' }),
  `Summarize this call and list concrete action items:\n${transcript.text}`,
  { maxTokens: 256 },
);
```

There is no hidden audio-to-chat fallback and the recording is not retained in
history. For exact provider capabilities, temporary Gemini Files retention, and
the OpenAI/OpenRouter alternatives, see [Multimodal model input](./multimodal-input.md).
