/**
 * Paid certification of the current frontier models through the runtime, the
 * way an app uses them: asks, streams, tool loops, schemas, effort clamps,
 * sessions that switch model, and cost against hand-written prices.
 *
 * Runs with `pnpm test:integration:frontier`. To certify a new model, add a row
 * to MODELS. Select one provider or model with `-t`. A row costs a few cents.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { agent } from '../agent.js';
import { AnthropicProvider } from '../providers/anthropic.js';
import { AxlRuntime } from '../runtime.js';
import { tool } from '../tool.js';
import { workflow } from '../workflow.js';
import type { AxlEvent, AxlEventOf } from '../types.js';
import type { AskOptions } from '../types.js';
import { TINY_PNG_BASE64 } from './fixtures/rich-input-baselines.js';

/** USD per million tokens. Written by hand from the vendor's page, not imported. */
type Price = { input: number; cached: number; write?: number; output: number };
type Model = {
  uri: string;
  key: 'ANTHROPIC_API_KEY' | 'OPENAI_API_KEY' | 'GOOGLE_API_KEY';
  price: Price;
  /** Native level sent for a portable effort the model lacks. */
  clamps: { none?: string; max?: string };
  /** False where the endpoint can't run tools while the model reasons. */
  tools?: false;
};

const CLAUDE = { key: 'ANTHROPIC_API_KEY', clamps: { none: 'low' } } as const;
const GPT = { key: 'OPENAI_API_KEY', clamps: { none: 'low' } } as const;
const GPT_CHAT = {
  key: 'OPENAI_API_KEY',
  clamps: { none: 'low', max: 'xhigh' },
  tools: false,
} as const;
const GEMINI = { key: 'GOOGLE_API_KEY', clamps: { none: 'low', max: 'xhigh' } } as const;
const ASTRA: Price = { input: 8, cached: 0.4, write: 10, output: 40 };
const SOL: Price = { input: 2, cached: 0.1, write: 2.5, output: 10 };
const TERRA: Price = { input: 1, cached: 0.05, write: 1.25, output: 5 };

const MODELS: Model[] = [
  {
    ...CLAUDE,
    uri: 'anthropic:claude-opus-5-6',
    price: { input: 4, cached: 0.2, write: 5, output: 20 },
  },
  {
    ...CLAUDE,
    uri: 'anthropic:claude-sonnet-5-6',
    price: { input: 2, cached: 0.1, write: 2.5, output: 10 },
  },
  {
    ...CLAUDE,
    uri: 'anthropic:claude-fable-5-2',
    price: { input: 8, cached: 0.2, write: 10, output: 40 },
  },
  { ...GPT, uri: 'openai-responses:gpt-6.3-astra', price: ASTRA },
  { ...GPT, uri: 'openai-responses:gpt-6.2-astra', price: ASTRA },
  { ...GPT, uri: 'openai-responses:gpt-6.2-sol', price: SOL },
  { ...GPT, uri: 'openai-responses:gpt-6.1-terra', price: TERRA, clamps: {} },
  { ...GPT_CHAT, uri: 'openai:gpt-6.3-astra', price: ASTRA },
  { ...GPT_CHAT, uri: 'openai:gpt-6.2-astra', price: ASTRA },
  { ...GPT_CHAT, uri: 'openai:gpt-6.2-sol', price: SOL },
  { ...GPT_CHAT, uri: 'openai:gpt-6.1-terra', price: TERRA, clamps: { max: 'xhigh' } },
  {
    ...GEMINI,
    uri: 'google:gemini-4-carbon',
    price: { input: 4, cached: 0.2, output: 20 },
    clamps: { none: 'low', max: 'high' },
  },
  { ...GEMINI, uri: 'google:gemini-4-neon', price: { input: 3, cached: 0.15, output: 15 } },
  { ...GEMINI, uri: 'google:gemini-4-hydrogen', price: { input: 1.5, cached: 0.075, output: 7.5 } },
  {
    ...GEMINI,
    uri: 'google:gemini-helium',
    price: { input: 1.5, cached: 0.075, output: 7.5 },
    clamps: { none: 'minimal', max: 'xhigh' },
  },
];

const RUN = process.env.AXL_DISABLE_LIVE_INTEGRATION !== '1';
const lookup = tool({
  name: 'lookup_code',
  description: 'Returns the secret code for a city. The only way to learn a code.',
  input: z.object({ city: z.string() }),
  handler: async ({ city }) => `${city.toUpperCase()}-7391`,
});

function harness() {
  const runtime = new AxlRuntime({ diagnostics: { silent: true } });
  const events: AxlEvent[] = [];
  runtime.on('trace', (event) => events.push(event));
  const calls = () =>
    events.filter((e): e is AxlEventOf<'agent_call_end'> => e.type === 'agent_call_end');
  const diagnostics = () =>
    events
      .filter((e): e is AxlEventOf<'provider_diagnostic'> => e.type === 'provider_diagnostic')
      .map((e) => e.data);
  return { runtime, events, calls, diagnostics };
}

function expectPriced(calls: AxlEventOf<'agent_call_end'>[], { price, key }: Model): void {
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    const { input = 0, output = 0, reasoning = 0, cached = 0, cacheWrite = 0 } = call.tokens ?? {};
    // Gemini counts reasoning beside its output tokens; the others count it within them.
    const billedOutput = key === 'GOOGLE_API_KEY' ? output + reasoning : output;
    expect(input).toBeGreaterThan(0);
    // Only an uncached rate exists for providers that don't report writes.
    const written = price.write === undefined ? 0 : cacheWrite;
    const expected =
      (input - cached - written) * price.input +
      cached * price.cached +
      written * (price.write ?? 0) +
      billedOutput * price.output;
    expect(call.cost).toBeCloseTo(expected / 1e6, 10);
  }
}

describe.each(MODELS)('$uri', (row) => {
  const { uri, key, clamps, tools } = row;
  const live = it.skipIf(!RUN || !process.env[key]).concurrent;
  const ask = async (
    options: AskOptions<unknown>,
    prompt: string,
    { stream = false, withTool = false } = {},
  ) => {
    const h = harness();
    const ctx = h.runtime.createContext();
    if (stream) void ctx.events;
    const model = agent({
      name: 'certified',
      model: uri,
      system: 'Answer briefly.',
      ...(withTool ? { tools: [lookup] } : {}),
    });
    const result = await ctx.ask(model, prompt, options);
    return { ...h, result };
  };

  live.each(['none', 'max'] as const)(
    'answers at effort %s and reports any clamp',
    async (effort) => {
      // A portable temperature must be dropped or accepted, never a provider error.
      const { result, calls, diagnostics } = await ask(
        { effort, temperature: 0.2 },
        'What is 17 + 25? Reply with the number.',
      );
      expect(result).toContain('42');
      expectPriced(calls(), row);
      expect(diagnostics()).toEqual(
        clamps[effort] === undefined
          ? []
          : [expect.objectContaining({ kind: 'effort_clamped', effective: clamps[effort] })],
      );
    },
  );

  live('returns a typed object with default settings', async () => {
    const { result, calls } = await ask(
      { schema: z.object({ city: z.string(), population_millions: z.number() }) },
      'Give the largest city in Japan and its metro population in millions.',
    );
    expect(result).toMatchObject({ city: expect.stringMatching(/tokyo/i) });
    expectPriced(calls(), row);
  });

  live('streams', async () => {
    const { result, calls, events } = await ask({ effort: 'low' }, 'Count from 1 to 5.', {
      stream: true,
    });
    expect(result).toContain('5');
    expect(events.some((e) => e.type === 'token')).toBe(true);
    expectPriced(calls(), row);
  });

  it.skipIf(!RUN || !process.env[key] || tools === false).concurrent.each([false, true])(
    'runs a tool loop without losing its reasoning (stream: %s)',
    async (stream) => {
      const { result, calls, diagnostics } = await ask(
        { effort: 'high' },
        'What are the secret codes for Oslo and Lima? Look up Oslo first, then Lima.',
        { stream, withTool: true },
      );
      expect(result).toContain('OSLO-7391');
      expect(result).toContain('LIMA-7391');
      expect(calls().length).toBeGreaterThan(1);
      expect(diagnostics()).toEqual([]);
      expectPriced(calls(), row);
    },
  );
});

describe('Gemini 4 image input (Interactions)', () => {
  it
    .skipIf(!RUN || !process.env.GOOGLE_API_KEY)
    .concurrent.each(MODELS.filter((m) => m.key === 'GOOGLE_API_KEY'))(
    '$uri answers about an image at max effort',
    async ({ uri, clamps }) => {
      const h = harness();
      const viewer = agent({ name: 'viewer', model: uri, system: 'Answer briefly.' });
      const result = await h.runtime.createContext().ask(
        viewer,
        [
          { type: 'text', text: 'Is this an image? Reply yes or no.' },
          {
            type: 'image',
            source: { type: 'base64', data: TINY_PNG_BASE64, mediaType: 'image/png' },
          },
        ],
        { effort: 'max' },
      );
      expect(String(result).length).toBeGreaterThan(0);
      expect(h.diagnostics()).toEqual([expect.objectContaining({ effective: clamps.max })]);
      expect(h.calls()[0].tokens?.input).toBeGreaterThan(0);
    },
  );
});

describe('sessions that switch model after a tool ask', () => {
  const switches = [
    ['anthropic:claude-opus-5-5', 'anthropic:claude-opus-5-6', 'ANTHROPIC_API_KEY'],
    ['anthropic:claude-fable-5-2', 'anthropic:claude-opus-5-6', 'ANTHROPIC_API_KEY'],
    ['openai-responses:gpt-6.1-sol', 'openai-responses:gpt-6.2-sol', 'OPENAI_API_KEY'],
    ['openai-responses:gpt-6.2-sol', 'openai-responses:gpt-6.2-sol', 'OPENAI_API_KEY'],
    ['google:gemini-3.8-flash', 'google:gemini-helium', 'GOOGLE_API_KEY'],
    ['openai-responses:gpt-6.2-sol', 'anthropic:claude-sonnet-5-6', 'ANTHROPIC_API_KEY'],
  ] as const;

  for (const [from, to, key] of switches) {
    it.skipIf(!RUN || !process.env[key]).concurrent(`${from} → ${to}`, async () => {
      const h = harness();
      for (const [name, model] of [
        ['first', from],
        ['second', to],
      ] as const) {
        const helper = agent({ name, model, system: 'Answer briefly.', tools: [lookup] });
        h.runtime.register(
          workflow({
            name,
            input: z.string(),
            handler: (ctx) => ctx.ask(helper, ctx.input, { effort: 'high' }),
          }),
        );
      }
      const session = h.runtime.session(`frontier-${randomUUID()}`);
      await session.send('first', 'What is the secret code for Oslo?');
      const answer = await session.send(
        'second',
        'Repeat that code backwards, character by character.',
      );
      expect(String(answer).replace(/[^A-Z0-9]/gi, '')).toContain('1937');
      // Whether earlier reasoning survives is the provider's call. Record it.
      console.log(JSON.stringify({ from, to, diagnostics: h.diagnostics() }));
    });
  }
});

describe('prompt caching through ctx.ask', () => {
  it.skipIf(!RUN).concurrent.each([
    ['anthropic:claude-sonnet-5-6', 'ANTHROPIC_API_KEY'],
    ['openai-responses:gpt-6.2-sol', 'OPENAI_API_KEY'],
  ] as const)('%s reads its system prompt from the cache on the second ask', async (uri, key) => {
    if (!process.env[key]) return;
    const h = harness();
    const archivist = agent({
      name: 'archivist',
      model: uri,
      system:
        `Archive ${randomUUID()}. ` +
        'The archive holds maps, letters and ledgers sorted by year. '.repeat(180),
      promptCache: true,
    });
    await h.runtime.createContext().ask(archivist, 'Say ok.', { effort: 'low' });
    await h.runtime.createContext().ask(archivist, 'Say ok again.', { effort: 'low' });
    const [first, second] = h.calls();
    expect(first.tokens?.cacheWrite).toBeGreaterThan(1500);
    expect(second.tokens?.cached).toBeGreaterThan(1500);
    expectPriced(h.calls(), MODELS.find((m) => m.uri === uri)!);
    expect(second.cost!).toBeLessThan(first.cost! / 2);
  });
});

describe('Claude continuity and schema enforcement', () => {
  const live = it.skipIf(!RUN || !process.env.ANTHROPIC_API_KEY).concurrent;

  live(
    'continues after an earlier message was edited, and reports the dropped thinking',
    async () => {
      const provider = new AnthropicProvider();
      const model = 'claude-opus-5-6';
      const question = 'Find the smallest prime above 200 that is 3 mod 7 and 5 mod 11.';
      const first = await provider.chat([{ role: 'user', content: question }], {
        model,
        effort: 'high',
      });
      const second = await provider.chat(
        [
          { role: 'user', content: `Edited: ${question}` },
          {
            role: 'assistant',
            content: first.content,
            providerMetadata: first.providerMetadata,
          },
          { role: 'user', content: 'Thanks. Say ok.' },
        ],
        { model, effort: 'low' },
      );
      expect(second.diagnostics?.reasoningContextReset?.reasons).toMatchObject({
        prefix_binding_mismatch: expect.any(Number),
      });
    },
  );

  // Anthropic publishes this schema for testing: no finite JSON can match it.
  live.each([false, true])(
    'fails an ask the provider could not match (stream: %s)',
    async (stream) => {
      const h = harness();
      const ctx = h.runtime.createContext();
      if (stream) void ctx.events;
      const failure = await ctx
        .ask(agent({ name: 'json', model: 'anthropic:claude-opus-5-6', system: 'x' }), 'Go.', {
          providerOptions: {
            output_config: {
              effort: 'low',
              format: {
                type: 'json_schema',
                schema: {
                  type: 'object',
                  properties: { next: { $ref: '#' } },
                  required: ['next'],
                  additionalProperties: false,
                },
              },
            },
          },
        })
        .catch((err: unknown) => err);
      expect(failure).toMatchObject({
        name: 'ProviderError',
        retryable: true,
        message: expect.stringContaining('schema_enforcement_failed'),
      });
      expect(h.calls()).toEqual([expect.objectContaining({ unpriced: true })]);
    },
  );
});
