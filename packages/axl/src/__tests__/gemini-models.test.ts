/**
 * Per-model Gemini rules at the adapter boundary: the exact request bytes and
 * reported clamp for every portable thinking setting, on both transports,
 * streaming and not.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiProvider } from '../providers/gemini.js';
import type { ChatMessage, ChatOptions } from '../providers/types.js';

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
