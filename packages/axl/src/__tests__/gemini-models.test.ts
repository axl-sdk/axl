/**
 * Per-model Gemini rules at the adapter boundary: the exact request bytes and
 * reported clamp for every portable thinking setting, on both transports,
 * streaming and not.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agent } from '../agent.js';
import { GeminiProvider } from '../providers/gemini.js';
import type { ChatMessage, ChatOptions } from '../providers/types.js';
import { AxlRuntime } from '../runtime.js';
import { tool } from '../tool.js';
import { workflow } from '../workflow.js';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

type Route = { transport: 'generateContent' | 'Interactions'; streaming: boolean };

const ROUTES: readonly Route[] = [
  { transport: 'generateContent', streaming: false },
  { transport: 'generateContent', streaming: true },
  { transport: 'Interactions', streaming: false },
  { transport: 'Interactions', streaming: true },
];

/** Token counts for one reply. `input` is the total, including `cached` and `audio`. */
type Tokens = { input: number; cached?: number; audio?: number; output: number };

/** The provider's reply in the wire shape of the route, naming the model that answered. */
function reply(route: Route, answeredBy: string | undefined, tokens: Tokens): Response {
  const { input, cached = 0, audio = 0, output } = tokens;
  if (route.transport === 'generateContent') {
    const body = {
      ...(answeredBy ? { modelVersion: answeredBy } : {}),
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        serviceTier: 'SERVICE_TIER_STANDARD',
        promptTokenCount: input,
        cachedContentTokenCount: cached,
        candidatesTokenCount: output,
        totalTokenCount: input + output,
      },
    };
    return new Response(
      route.streaming ? `data: ${JSON.stringify(body)}\n\n` : JSON.stringify(body),
    );
  }
  const interaction = {
    ...(answeredBy ? { model: answeredBy } : {}),
    status: 'completed',
    steps: [],
    usage: {
      total_input_tokens: input,
      total_cached_tokens: cached,
      total_output_tokens: output,
      total_tokens: input + output,
      input_tokens_by_modality: [
        { modality: 'image', tokens: input - audio },
        ...(audio ? [{ modality: 'audio', tokens: audio }] : []),
      ],
    },
  };
  return new Response(
    route.streaming
      ? `data: ${JSON.stringify({ event_type: 'interaction.completed', interaction })}\n\n`
      : JSON.stringify(interaction),
  );
}

const TEXT: ChatMessage[] = [{ role: 'user', content: 'Hello' }];
/** Any rich part moves the call to Interactions. */
const IMAGE: ChatMessage[] = [
  {
    role: 'user',
    content: [{ type: 'image', source: { type: 'base64', data: 'AQ==', mediaType: 'image/png' } }],
  },
];

/** One call through the real adapter with a stubbed wire. */
async function call(
  route: Route,
  options: ChatOptions,
  wire: { answeredBy?: string; tokens?: Tokens } = {},
): Promise<{ body: string; cost: number | undefined }> {
  const fetchMock = vi.fn(async () =>
    reply(route, wire.answeredBy, wire.tokens ?? { input: 10, output: 5 }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const provider = new GeminiProvider({ apiKey: 'test-key' });
  const messages = route.transport === 'generateContent' ? TEXT : IMAGE;
  let cost: number | undefined;
  if (route.streaming) {
    for await (const chunk of provider.stream(messages, options)) {
      if (chunk.type === 'done') cost = chunk.cost;
    }
  } else {
    cost = (await provider.chat(messages, options)).cost;
  }
  const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  return { body: init.body as string, cost };
}

type Thinking = { thinkingLevel: string } | { thinkingBudget: number } | undefined;

/** The exact bytes expected on the wire for a call that also sets `temperature: 0.7`. */
function expectedBody(
  route: Route,
  model: string,
  expected: { temperature: boolean; thinking: Thinking; level: string | undefined },
): string {
  if (route.transport === 'generateContent') {
    const generationConfig = {
      ...(expected.temperature ? { temperature: 0.7 } : {}),
      ...(expected.thinking ? { thinkingConfig: expected.thinking } : {}),
    };
    return JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    });
  }
  return JSON.stringify({
    model,
    input: [
      { type: 'user_input', content: [{ type: 'image', data: 'AQ==', mime_type: 'image/png' }] },
    ],
    stream: route.streaming,
    ...(expected.level ? { generation_config: { thinking_level: expected.level } } : {}),
    store: false,
  });
}

const EFFORTS = [undefined, 'none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type Effort = (typeof EFFORTS)[number];
/** Unset, off, and both sides of each budget-to-level threshold. */
const BUDGETS = [undefined, 0, 1, 1024, 1025, 5000, 5001, 100_000] as const;

const levelForBudget = (budget: number) =>
  budget <= 1024 ? 'low' : budget <= 5000 ? 'medium' : 'high';

/** What each effort becomes on a model that takes named thinking levels. */
type LevelRow = Record<Exclude<Effort, undefined>, string>;

/** Checks bytes and reported clamp over the whole effort x thinkingBudget grid. */
async function expectLevelGrid(model: string, row: LevelRow, temperature: boolean): Promise<void> {
  const provider = new GeminiProvider({ apiKey: 'test-key' });
  for (const effort of EFFORTS) {
    for (const thinkingBudget of BUDGETS) {
      const options = { model, effort, thinkingBudget, temperature: 0.7 };
      const level = thinkingBudget
        ? levelForBudget(thinkingBudget)
        : thinkingBudget === 0
          ? row.none
          : effort && row[effort];
      const where = `${model} effort=${effort} thinkingBudget=${thinkingBudget}`;
      for (const route of ROUTES) {
        const { body } = await call(route, options);
        expect(body, `${where} ${JSON.stringify(route)}`).toBe(
          expectedBody(route, model, {
            temperature,
            thinking: level ? { thinkingLevel: level } : undefined,
            level,
          }),
        );
      }

      // A budget takes over from `effort`, so only an effort that decided the
      // level can be reported as changed.
      const decidedByEffort =
        effort === 'none' ? !thinkingBudget : effort !== undefined && thinkingBudget === undefined;
      const resolution = provider.effortResolution(options);
      if (decidedByEffort && level !== effort) {
        expect(resolution, where).toMatchObject({
          requested: effort,
          effective: level,
          clamped: true,
        });
      } else {
        expect(resolution, where).toBeUndefined();
      }
    }
  }
}

const CAPS_AT_HIGH = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };

describe('existing Gemini models', () => {
  it.each([
    ['gemini-3-pro-preview', 'minimal', true],
    ['gemini-3-flash-preview', 'minimal', true],
    ['gemini-3.1-pro-preview', 'low', true],
    ['gemini-3.1-pro-preview-customtools', 'low', true],
    ['gemini-3.1-flash-lite', 'minimal', true],
    ['gemini-3.1-flash-lite-preview', 'minimal', true],
    ['gemini-3.5-flash', 'minimal', true],
    ['gemini-3.5-flash-lite', 'minimal', false],
    ['gemini-3.6-flash', 'minimal', false],
    ['gemini-3.7-flash', 'low', true],
    ['gemini-3.8-flash', 'low', true],
  ] as const)('%s keeps its exact requests and clamps', async (model, floor, temperature) => {
    await expectLevelGrid(model, { none: floor, ...CAPS_AT_HIGH }, temperature);
  });

  it.each([
    ['gemini-2.5-pro', 32768],
    ['gemini-2.5-flash', 24576],
    // An unrecognized ID keeps the token-budget shape.
    ['gemini-unknown', 24576],
  ] as const)('%s keeps token budgets and reports no clamp', async (model, max) => {
    const budgets = { none: 0, low: 1024, medium: 5000, high: 10000, xhigh: 16384, max };
    const levels = { none: 'minimal', ...CAPS_AT_HIGH };
    const provider = new GeminiProvider({ apiKey: 'test-key' });
    for (const effort of EFFORTS) {
      for (const thinkingBudget of BUDGETS) {
        const options = { model, effort, thinkingBudget, temperature: 0.7 };
        const budget = thinkingBudget ?? (effort && budgets[effort]);
        const level = thinkingBudget
          ? levelForBudget(thinkingBudget)
          : thinkingBudget === 0
            ? 'minimal'
            : effort && levels[effort];
        for (const route of ROUTES) {
          const { body } = await call(route, options);
          expect(body, `effort=${effort} thinkingBudget=${thinkingBudget}`).toBe(
            expectedBody(route, model, {
              temperature: true,
              thinking: budget === undefined ? undefined : { thinkingBudget: budget },
              level,
            }),
          );
        }
        expect(provider.effortResolution(options)).toBeUndefined();
      }
    }
  });
});

const TO_HIGH: LevelRow = { none: 'low', ...CAPS_AT_HIGH };
const TO_XHIGH: LevelRow = { ...TO_HIGH, xhigh: 'xhigh', max: 'xhigh' };

describe('Gemini 4 and Helium requests', () => {
  it.each<[string, LevelRow]>([
    ['gemini-4-carbon', TO_HIGH],
    ['gemini-4-neon', TO_XHIGH],
    ['gemini-4-hydrogen', TO_XHIGH],
    ['gemini-helium', { ...TO_XHIGH, none: 'minimal' }],
  ])('%s sends only levels it accepts and reports each change', async (model, row) => {
    await expectLevelGrid(model, row, false);
  });

  it('names the model in the reported cause', () => {
    const provider = new GeminiProvider({ apiKey: 'test-key' });
    expect(provider.effortResolution({ model: 'gemini-4-neon', effort: 'none' })?.cause).toBe(
      "gemini-4-neon cannot disable thinking; using its lowest thinking level 'low'",
    );
    expect(provider.effortResolution({ model: 'gemini-4-neon', effort: 'max' })?.cause).toBe(
      "gemini-4-neon thinking levels stop at 'xhigh'; effort 'max' maps to 'xhigh'",
    );
  });

  it('refuses a terminal model turn before dispatch', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(
      new GeminiProvider({ apiKey: 'test-key' }).chat(
        [...TEXT, { role: 'assistant', content: 'Sure, ' }],
        { model: 'gemini-helium' },
      ),
    ).rejects.toThrow('gemini-helium does not support a terminal assistant/model prefill');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── Cost ────────────────────────────────────────────────────────────────

/** USD per million tokens, copied by hand from Google's pricing page on 2026-12-26. */
const GEMINI_4_RATES = {
  'gemini-4-carbon': { input: 4, cached: 0.2, output: 20 },
  'gemini-4-neon': { input: 3, cached: 0.15, output: 15 },
  'gemini-4-hydrogen': { input: 1.5, cached: 0.075, output: 7.5 },
  'gemini-helium': { input: 1.5, cached: 0.075, output: 7.5 },
} as const;
type Gemini4Model = keyof typeof GEMINI_4_RATES;
const GEMINI_4_MODELS = Object.keys(GEMINI_4_RATES) as Gemini4Model[];

const BEFORE = Date.parse('2027-01-11T23:59:59.999Z');
const AFTER = Date.parse('2027-01-12T00:00:00.000Z');
const at = (now: number) => vi.spyOn(Date, 'now').mockReturnValue(now);

function gemini4Cost(model: Gemini4Model, tokens: Tokens, inputMultiplier: number): number {
  const rate = GEMINI_4_RATES[model];
  const cached = tokens.cached ?? 0;
  return (
    ((tokens.input - cached) * rate.input * inputMultiplier +
      cached * rate.cached +
      tokens.output * rate.output) /
    1e6
  );
}

const CACHE_WRITES_OFF = {
  generateContent: { cacheControl: { mode: 'OFF' } },
  Interactions: { cache_control: { mode: 'off' } },
} as const;

describe.each(ROUTES)('Gemini 4 cost on $transport, streaming: $streaming', (route) => {
  it.each(GEMINI_4_MODELS)('%s follows the January 12 cache-write rule', async (model) => {
    const cases: Array<[number, Tokens, number]> = [
      [BEFORE, { input: 4096, output: 100 }, 1],
      [BEFORE, { input: 50_000, cached: 10_000, output: 100 }, 1],
      [AFTER, { input: 4095, output: 100 }, 1],
      [AFTER, { input: 4096, output: 100 }, 1.25],
      // Cached tokens count toward the minimum but are never billed as written.
      [AFTER, { input: 4095, cached: 1000, output: 100 }, 1],
      [AFTER, { input: 4096, cached: 4000, output: 100 }, 1.25],
      // No long-context tier.
      [AFTER, { input: 300_000, output: 100 }, 1.25],
    ];
    for (const [now, tokens, multiplier] of cases) {
      at(now);
      const { cost } = await call(route, { model }, { answeredBy: model, tokens });
      expect(cost, JSON.stringify({ now, tokens })).toBeCloseTo(
        gemini4Cost(model, tokens, multiplier),
        12,
      );
    }
  });

  it('bills 1x and forwards the setting when the request turned cache writes off', async () => {
    at(AFTER);
    const tokens = { input: 5000, cached: 500, output: 100 };
    const providerOptions = CACHE_WRITES_OFF[route.transport];
    const { cost, body } = await call(
      route,
      { model: 'gemini-helium', providerOptions },
      { tokens },
    );
    expect(JSON.parse(body)).toMatchObject(providerOptions);
    expect(cost).toBeCloseTo(gemini4Cost('gemini-helium', tokens, 1), 12);
  });

  it('keeps the higher price for a cache setting that is not an opt-out', async () => {
    at(AFTER);
    const tokens = { input: 5000, output: 100 };
    for (const value of [null, 'off', {}, { mode: 'auto' }]) {
      const providerOptions = { cacheControl: value, cache_control: value };
      const { cost } = await call(route, { model: 'gemini-helium', providerOptions }, { tokens });
      expect(cost, JSON.stringify(value)).toBeCloseTo(
        gemini4Cost('gemini-helium', tokens, 1.25),
        12,
      );
    }
  });

  it('does not change Gemini 3 prices on January 12', async () => {
    const tokens = { input: 5000, cached: 500, output: 100 };
    for (const model of ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview']) {
      at(BEFORE);
      const before = await call(route, { model }, { tokens });
      at(AFTER);
      const after = await call(route, { model }, { tokens });
      expect(before.cost, model).toBeGreaterThan(0);
      expect(after.cost, model).toBe(before.cost);
    }
  });

  it('leaves unlisted siblings unpriced', async () => {
    for (const now of [BEFORE, AFTER]) {
      at(now);
      for (const model of ['gemini-4-xenon', 'gemini-4-carbon-001', 'gemini-4-argon']) {
        const { cost, body } = await call(route, { model, effort: 'xhigh', temperature: 0.7 });
        expect(cost, model).toBeUndefined();
        expect(body, model).not.toContain('xhigh');
      }
    }
  });

  it('prices a rerouted request by the model that answered', async () => {
    at(BEFORE);
    // 2.5 Flash and 3.5 Flash-Lite share text rates, so this pair shows the
    // reported ID is used where the two models' prices differ.
    const { cost } = await call(
      route,
      { model: 'gemini-3.5-flash' },
      { answeredBy: 'gemini-3.6-flash', tokens: { input: 1000, output: 100 } },
    );
    expect(cost).toBeCloseTo((1000 * 1.5 + 100 * 7.5) / 1e6, 12);

    const rerouted = await call(
      route,
      { model: 'gemini-2.5-flash' },
      { answeredBy: 'gemini-3.5-flash-lite', tokens: { input: 1000, output: 100 } },
    );
    expect(rerouted.cost).toBeCloseTo((1000 * 0.3 + 100 * 2.5) / 1e6, 12);
  });
});

describe.each(ROUTES.filter((route) => route.transport === 'Interactions'))(
  'Gemini audio input cost, streaming: $streaming',
  (route) => {
    it('applies the cache-write rule to audio and image input alike', async () => {
      const tokens = { input: 5000, audio: 2000, output: 100 };
      for (const model of GEMINI_4_MODELS) {
        at(BEFORE);
        expect((await call(route, { model }, { tokens })).cost, model).toBeCloseTo(
          gemini4Cost(model, tokens, 1),
          12,
        );
        at(AFTER);
        expect((await call(route, { model }, { tokens })).cost, model).toBeCloseTo(
          gemini4Cost(model, tokens, 1.25),
          12,
        );
      }
    });

    it.each([
      ['gemini-3.5-flash-lite', 0.3, 0.3, 2.5],
      ['gemini-3.1-flash-lite', 0.25, 0.5, 1.5],
      ['gemini-2.5-flash-lite', 0.1, 0.3, 0.4],
      ['gemini-3-flash-preview', 0.5, 1, 3],
    ])('prices %s audio at its published rate', async (model, input, audio, output) => {
      const { cost } = await call(
        route,
        { model },
        { tokens: { input: 1000, audio: 400, output: 100 } },
      );
      expect(cost).toBeCloseTo((600 * input + 400 * audio + 100 * output) / 1e6, 12);
    });

    it('uses the answering model audio rate after rerouting', async () => {
      // 2.5 Flash audio costs $1.00; the model that answered charges $0.30.
      const { cost } = await call(
        route,
        { model: 'gemini-2.5-flash' },
        {
          answeredBy: 'gemini-3.5-flash-lite',
          tokens: { input: 1000, audio: 400, output: 100 },
        },
      );
      expect(cost).toBeCloseTo((1000 * 0.3 + 100 * 2.5) / 1e6, 12);
    });
  },
);

describe('switching a session to Gemini 4', () => {
  it('resumes after a tool ask on Gemini 3 and returns its signed parts unchanged', async () => {
    const signedCall = {
      functionCall: { id: 'call-1', name: 'lookup', args: { q: 'x' } },
      thoughtSignature: 'sig-call',
    };
    const signedAnswer = { text: 'first answer', thoughtSignature: 'sig-answer' };
    const replies = [[signedCall], [signedAnswer], [signedCall], [{ text: 'second answer' }]];
    const requests: Array<{ url: string; body: { contents: unknown[] } }> = [];
    globalThis.fetch = vi.fn(async (url: string, init: RequestInit) => {
      const parts = replies[requests.length];
      requests.push({ url, body: JSON.parse(init.body as string) });
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
        }),
      );
    }) as unknown as typeof fetch;

    const runtime = new AxlRuntime();
    runtime.registerProvider('google', new GeminiProvider({ apiKey: 'test-key' }));
    const lookup = tool({
      name: 'lookup',
      description: 'Look something up',
      input: z.object({ q: z.string() }),
      handler: () => 'found',
    });
    for (const model of ['gemini-3.8-flash', 'gemini-helium']) {
      const assistant = agent({ name: model, model: `google:${model}`, tools: [lookup] });
      runtime.register(
        workflow({
          name: model,
          input: z.string(),
          handler: (ctx) => ctx.ask(assistant, ctx.input),
        }),
      );
    }

    const session = runtime.session('switch');
    expect(await session.send('gemini-3.8-flash', 'one')).toBe('first answer');
    expect(await session.send('gemini-helium', 'two')).toBe('second answer');

    expect(requests.map(({ url }) => url.match(/models\/([^:]+)/)?.[1])).toEqual([
      'gemini-3.8-flash',
      'gemini-3.8-flash',
      'gemini-helium',
      'gemini-helium',
    ]);
    const resumed = [
      { role: 'user', parts: [{ text: 'one' }] },
      { role: 'model', parts: [signedAnswer] },
      { role: 'user', parts: [{ text: 'two' }] },
    ];
    expect(requests[2].body.contents).toEqual(resumed);
    expect(requests[3].body.contents).toEqual([
      ...resumed,
      { role: 'model', parts: [signedCall] },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'call-1', name: 'lookup', response: { result: 'found' } } },
        ],
      },
    ]);
  });
});

describe('default output limit', () => {
  it.each([
    ['gemini-4-carbon', 16_384],
    ['gemini-4-neon', 16_384],
    ['gemini-4-hydrogen', 16_384],
    ['gemini-helium', 16_384],
    ['gemini-3.8-flash', undefined],
    ['gemini-4-xenon', undefined],
  ])('%s: %s', (model, limit) => {
    expect(new GeminiProvider({ apiKey: 'k' }).defaultMaxTokens(model)).toBe(limit);
  });
});
