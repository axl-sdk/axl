// Claude Opus 5.6, Sonnet 5.6, Fable 5.2 and Mythos 5.2: exact-ID admission,
// the effort/thinking grid, price, default output limit, and responses the
// provider marked as failing schema enforcement. The raw providerOptions guards
// they share with Opus 5.5 are in anthropic-capability-guards.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { WorkflowContext } from '../context.js';
import { ProviderRegistry } from '../providers/registry.js';
import { ProviderError } from '../providers/errors.js';
import { AxlRuntime } from '../runtime.js';
import { MemoryStore } from '../state/memory.js';
import { estimateAnthropicCost } from '../providers/anthropic.js';
import { agent } from '../agent.js';
import { tool } from '../tool.js';
import { workflow } from '../workflow.js';
import type { AxlEvent } from '../types.js';
import type { Effort } from '../providers/types.js';
import {
  BINDING_BETA,
  MODES,
  captured,
  installFetch,
  provider,
  run,
  tools,
  toolTurn,
} from './anthropic-claude55-helpers.js';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const hi = [{ role: 'user' as const, content: 'hi' }];
const MODELS = [
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-fable-5-2',
  'claude-mythos-5-2',
] as const;

// effort, thinkingBudget → effort on the wire (undefined: none sent) and whether it is a clamp.
const GRID: [Effort | undefined, number | undefined, string | undefined, boolean][] = [
  [undefined, undefined, undefined, false],
  ['none', undefined, 'low', true],
  ['low', undefined, 'low', false],
  ['medium', undefined, 'medium', false],
  ['high', undefined, 'high', false],
  ['xhigh', undefined, 'xhigh', false],
  ['max', undefined, 'max', false],
];

describe.each(MODELS)('%s requests', (model) => {
  it.each(GRID)('effort %s budget %s sends %s', async (effort, thinkingBudget, wire, clamped) => {
    for (const mode of MODES) {
      const fetcher = installFetch({});
      await run(mode, hi, { model, effort, thinkingBudget, temperature: 0.2 });
      const { body } = captured(fetcher);
      expect(body.output_config?.effort).toBe(wire);
      if (body.thinking) expect(body.thinking).toEqual({ type: 'adaptive' });
      expect(body).not.toHaveProperty('temperature');
    }
    const resolution = provider().effortResolution({ model, effort, thinkingBudget });
    expect(resolution?.clamped ?? false).toBe(clamped);
    if (clamped) expect(resolution).toMatchObject({ requested: effort, effective: wire });
  });

  it.each(['none', 'low', 'max', undefined] as const)(
    'effort %s with a zero or positive thinkingBudget matches Opus 5.5 and never sends a budget',
    async (effort) => {
      for (const thinkingBudget of [0, 5000]) {
        const fetcher = installFetch({});
        await run('chat', hi, { model, effort, thinkingBudget, maxTokens: 8000 });
        await run('chat', hi, {
          model: 'claude-opus-5-5',
          effort,
          thinkingBudget,
          maxTokens: 8000,
        });
        const { body } = captured(fetcher);
        expect(JSON.stringify(body)).not.toContain('budget_tokens');
        expect({ ...body, model: '' }).toEqual({ ...captured(fetcher, 1).body, model: '' });
      }
    },
  );

  it('rejects a forced tool before sending anything', async () => {
    const fetcher = installFetch({});
    await expect(run('chat', hi, { model, tools, toolChoice: 'required' })).rejects.toMatchObject({
      name: 'UnsupportedModelOptionError',
      option: 'forced tool choice',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('leaves room for thinking by default and keeps an explicit limit', async () => {
    const fetcher = installFetch({});
    await run('chat', hi, { model });
    await run('chat', hi, { model, maxTokens: 300 });
    await run('chat', hi, { model: 'claude-opus-5-5' });
    expect(fetcher.mock.calls.map((_, i) => captured(fetcher, i).body.max_tokens)).toEqual([
      16_384, 300, 4096,
    ]);
  });
});

describe('admission is by exact ID', () => {
  it.each(['claude-opus-5-6-20261221', 'claude-haiku-5-6', 'claude-opus-5-7', 'Claude-Opus-5-6'])(
    '%s inherits no capability, limit or price',
    async (model) => {
      const fetcher = installFetch({});
      const result = await run('chat', hi, { model, effort: 'low', temperature: 0.2 });
      const { body } = captured(fetcher);
      expect(body).not.toHaveProperty('output_config');
      expect(body).toMatchObject({ temperature: 0.2, max_tokens: 4096 });
      expect(result.cost).toBeUndefined();
    },
  );
});

describe('price', () => {
  // 100 input, 200 cache read, 300 five-minute write, 400 one-hour write, 50 output.
  it.each([
    ['claude-opus-5-6', 100 * 4 + 200 * 0.2 + 300 * 5 + 400 * 8 + 50 * 20],
    ['claude-sonnet-5-6', 100 * 2 + 200 * 0.1 + 300 * 2.5 + 400 * 4 + 50 * 10],
    ['claude-fable-5-2', 100 * 8 + 200 * 0.2 + 300 * 10 + 400 * 16 + 50 * 40],
    ['claude-mythos-5-2', 100 * 8 + 200 * 0.2 + 300 * 10 + 400 * 16 + 50 * 40],
  ])('%s', (model, perMillion) => {
    expect(
      estimateAnthropicCost(model, {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 200,
        cacheWrite5mTokens: 300,
        cacheWrite1hTokens: 400,
      }),
    ).toBeCloseTo(perMillion / 1e6, 12);
  });
});

describe('ctx.ask', () => {
  const setup = (model = 'claude-opus-5-6') => {
    const registry = new ProviderRegistry();
    registry.registerInstance('anthropic', provider());
    const events: AxlEvent[] = [];
    const ctx = new WorkflowContext({
      input: 'x',
      executionId: 'claude56',
      config: {},
      providerRegistry: registry,
      onTrace: (event) => events.push(event),
    });
    return { ctx, events, writer: agent({ name: 'writer', model: `anthropic:${model}` }) };
  };

  it('applies the model default to an ask, and 4096 to older models', async () => {
    const fetcher = installFetch({});
    const { ctx, writer } = setup();
    await ctx.ask(writer, 'hi');
    await ctx.ask(writer, 'hi', { maxTokens: 500 });
    await ctx.ask(writer, 'hi', { providerOptions: { model: 'claude-opus-5-5' } });
    expect([0, 1, 2].map((i) => captured(fetcher, i).body.max_tokens)).toEqual([16_384, 500, 4096]);
  });

  describe.each([false, true])('schema_enforcement_failed (stream: %s)', (stream) => {
    const failed = {
      content: [
        { type: 'text' as const, text: '{"partial":' },
        { type: 'tool_use' as const, id: 't1', name: 'charge', input: { amount: 5 } },
      ],
      stop_reason: 'schema_enforcement_failed',
    };

    it.each([undefined, z.object({ partial: z.string() })])(
      'fails the ask, runs no tool and marks spend as unknown',
      async (schema) => {
        const fetcher = installFetch(failed);
        const charge = vi.fn(async () => 'charged');
        const { ctx, events } = setup();
        if (stream) void ctx.events;
        const payer = agent({
          name: 'payer',
          model: 'anthropic:claude-opus-5-6',
          tools: [
            tool({
              name: 'charge',
              description: 'charge',
              input: z.object({ amount: z.number() }),
              handler: charge,
            }),
          ],
        });
        const failure = await ctx
          .ask(payer, 'pay', schema ? { schema } : {})
          .catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(ProviderError);
        expect(failure).toMatchObject({
          provider: 'anthropic',
          status: 200,
          retryable: true,
          message: expect.stringContaining('schema_enforcement_failed'),
        });
        expect(charge).not.toHaveBeenCalled();
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(events.find((e) => e.type === 'ask_end')).toMatchObject({ unpriced: true });
      },
    );
  });

  const session = () => {
    const store = new MemoryStore();
    const runtime = new AxlRuntime({ state: { store } });
    runtime.registerProvider('anthropic', provider());
    const events: AxlEvent[] = [];
    runtime.on('trace', (event) => events.push(event));
    const calc = tool({
      name: 'calc',
      description: 'calc',
      input: z.object({ x: z.number() }),
      handler: async ({ x }) => x * 2,
    });
    for (const model of ['claude-opus-5-5', 'claude-opus-5-6']) {
      const solver = agent({ name: model, model: `anthropic:${model}`, tools: [calc] });
      runtime.register(
        workflow({ name: model, input: z.string(), handler: (ctx) => ctx.ask(solver, ctx.input) }),
      );
    }
    return { store, events, session: runtime.session('s1') };
  };

  it('saves no answer to the session when schema enforcement failed', async () => {
    installFetch({ stop_reason: 'schema_enforcement_failed' });
    const { store, session: s1 } = session();
    await expect(s1.send('claude-opus-5-6', 'hi')).rejects.toBeInstanceOf(ProviderError);
    const saved = await store.getSession('s1');
    expect(saved.some((message) => message.role === 'assistant')).toBe(false);
  });

  it('resumes an Opus 5.5 session on 5.6 after a tool ask, and reports dropped thinking', async () => {
    const answer = {
      content: [
        { type: 'thinking' as const, thinking: '', signature: 'sig-answer' },
        { type: 'text' as const, text: 'four' },
      ],
    };
    const fetcher = installFetch(toolTurn(), answer, {
      input_transformations: [{ type: 'thinking_dropped', reason: 'model_binding_mismatch' }],
    });
    const { events, session: s1 } = session();
    await s1.send('claude-opus-5-5', 'double 2');
    expect(events.filter((e) => e.type === 'provider_diagnostic')).toHaveLength(0);
    await s1.send('claude-opus-5-6', 'and again');

    const { raw, body, headers } = captured(fetcher, 2);
    expect(body.model).toBe('claude-opus-5-6');
    expect(raw).toContain('sig-answer');
    expect(headers['anthropic-beta']).toBe(BINDING_BETA);
    expect(body.thinking).toEqual({
      type: 'adaptive',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    });
    expect(events.filter((e) => e.type === 'provider_diagnostic').map((e) => e.data)).toEqual([
      expect.objectContaining({
        kind: 'reasoning_context_reset',
        model: 'claude-opus-5-6',
        droppedBlocks: 1,
        reasons: { model_binding_mismatch: 1 },
      }),
    ]);
  });
});
