import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnsupportedModelOptionError } from '../errors.js';
import { OpenAIProvider, OPENAI_PRICING, estimateDirectOpenAICost } from '../providers/openai.js';
import { OpenAIResponsesProvider } from '../providers/openai-responses.js';

const originalFetch = globalThis.fetch;
const message = [{ role: 'user' as const, content: 'hi' }];
const tools = [
  {
    type: 'function' as const,
    function: {
      name: 'check',
      description: 'Check',
      parameters: { type: 'object', properties: {} },
    },
  },
];

function captureFetch(reportedModel?: string | null) {
  const requests: Record<string, unknown>[] = [];
  const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    requests.push(body);
    if (String(_url).endsWith('/responses')) {
      return new Response(
        JSON.stringify({
          ...(reportedModel === null ? {} : { model: reportedModel ?? body.model }),
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        ...(reportedModel === null ? {} : { model: reportedModel ?? body.model }),
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  globalThis.fetch = fetchMock as typeof fetch;
  return { requests, fetchMock };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('exact GPT-6 adapter boundary', () => {
  it.each(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'])(
    'maps %s on both endpoints and prices text',
    async (model) => {
      const { requests } = captureFetch();
      const chat = await new OpenAIProvider({ apiKey: 'test' }).chat(message, {
        model,
        effort: 'max',
      });
      const responses = await new OpenAIResponsesProvider({ apiKey: 'test' }).chat(message, {
        model,
        effort: 'max',
      });
      expect(requests[0]).toMatchObject({
        model,
        reasoning_effort: model === 'gpt-6.1-sol' ? 'xhigh' : 'max',
      });
      expect(requests[1]).toMatchObject({ model, reasoning: { effort: 'max' } });
      expect(chat.cost).toBeGreaterThan(0);
      expect(responses.cost).toBe(chat.cost);
    },
  );

  it('clamps Astra none to low and keeps Sol/Luna none and max', async () => {
    const { requests } = captureFetch();
    const chat = new OpenAIProvider({ apiKey: 'test' });
    await chat.chat(message, { model: 'gpt-6-astra', effort: 'none' });
    await chat.chat(message, { model: 'gpt-6-sol', effort: 'none' });
    await chat.chat(message, { model: 'gpt-6-luna', effort: 'max' });
    expect(requests.map((r) => r.reasoning_effort)).toEqual(['low', 'none', 'max']);
    expect(chat.effortResolution({ model: 'gpt-6-astra', effort: 'none' })).toMatchObject({
      requested: 'none',
      effective: 'low',
      clamped: true,
    });
  });

  it.each(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'])(
    'rejects forbidden Chat tools for %s with zero fetches',
    async (model) => {
      const { fetchMock } = captureFetch();
      const provider = new OpenAIProvider({ apiKey: 'test' });
      let failure: unknown;
      try {
        await provider.chat(message, { model, tools, effort: 'high' });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(UnsupportedModelOptionError);
      expect(failure).toMatchObject({
        provider: 'openai',
        model,
        option: 'Chat Completions tool calling',
      });
      expect((failure as Error).message).toContain(`openai-responses:${model}`);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('accepts explicit effective none with Sol/Luna Chat tools, including native override', async () => {
    const { requests } = captureFetch();
    const provider = new OpenAIProvider({ apiKey: 'test' });
    await provider.chat(message, { model: 'gpt-6-sol', tools, effort: 'none' });
    await provider.chat(message, {
      model: 'gpt-6-luna',
      tools,
      effort: 'high',
      providerOptions: { reasoning_effort: 'none' },
    });
    expect(requests.map((body) => body.reasoning_effort)).toEqual(['none', 'none']);
  });

  it('clamps 6.1 Sol none to low and rejects native minimal on both endpoints', async () => {
    const { requests, fetchMock } = captureFetch();
    const chat = new OpenAIProvider({ apiKey: 'test' });
    const responses = new OpenAIResponsesProvider({ apiKey: 'test' });
    await chat.chat(message, { model: 'gpt-6.1-sol', effort: 'none' });
    await responses.chat(message, { model: 'gpt-6.1-sol', effort: 'none' });
    expect(requests[0].reasoning_effort).toBe('low');
    expect(requests[1].reasoning).toMatchObject({ effort: 'low' });
    for (const provider of [chat, responses]) {
      expect(provider.effortResolution({ model: 'gpt-6.1-sol', effort: 'none' })).toMatchObject({
        requested: 'none',
        effective: 'low',
        clamped: true,
      });
      await expect(
        provider.chat(message, {
          model: 'gpt-6.1-sol',
          providerOptions:
            provider instanceof OpenAIProvider
              ? { reasoning_effort: 'minimal' }
              : { reasoning: { effort: 'minimal' } },
        }),
      ).rejects.toMatchObject({ option: 'reasoning effort', model: 'gpt-6.1-sol' });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clamps 6.1 Sol portable max on Chat only and rejects raw Chat max before fetch', async () => {
    const { requests, fetchMock } = captureFetch();
    const chat = new OpenAIProvider({ apiKey: 'test' });
    const responses = new OpenAIResponsesProvider({ apiKey: 'test' });
    await chat.chat(message, { model: 'gpt-6.1-sol', effort: 'max' });
    await responses.chat(message, { model: 'gpt-6.1-sol', effort: 'max' });
    expect(requests[0].reasoning_effort).toBe('xhigh');
    expect(requests[1].reasoning).toMatchObject({ effort: 'max' });
    expect(chat.effortResolution({ model: 'gpt-6.1-sol', effort: 'max' })).toMatchObject({
      requested: 'max',
      effective: 'xhigh',
      clamped: true,
    });
    expect(responses.effortResolution({ model: 'gpt-6.1-sol', effort: 'max' })).toBeUndefined();
    await chat.chat(message, {
      model: 'gpt-6-sol',
      effort: 'max',
      providerOptions: { model: 'gpt-6.1-sol' },
    });
    await chat.chat(message, {
      model: 'gpt-6.1-sol',
      effort: 'max',
      providerOptions: { model: 'gpt-6-sol' },
    });
    expect(requests[2].reasoning_effort).toBe('xhigh');
    expect(requests[3].reasoning_effort).toBe('max');
    await expect(
      chat.chat(message, {
        model: 'gpt-6.1-sol',
        providerOptions: { reasoning_effort: 'max' },
      }),
    ).rejects.toMatchObject({ option: 'reasoning effort', model: 'gpt-6.1-sol' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('6.1 Sol Chat rejects tools even with portable or raw none, while Responses sends tools', async () => {
    const { requests, fetchMock } = captureFetch();
    const chat = new OpenAIProvider({ apiKey: 'test' });
    const responses = new OpenAIResponsesProvider({ apiKey: 'test' });
    for (const effort of [undefined, 'none' as const]) {
      await expect(
        chat.chat(message, { model: 'gpt-6.1-sol', tools, effort }),
      ).rejects.toMatchObject({
        option: 'Chat Completions tool calling',
        model: 'gpt-6.1-sol',
      });
    }
    await expect(
      chat.chat(message, {
        model: 'gpt-6.1-sol',
        tools,
        providerOptions: { reasoning_effort: 'none' },
      }),
    ).rejects.toMatchObject({ option: 'reasoning effort', model: 'gpt-6.1-sol' });
    expect(fetchMock).not.toHaveBeenCalled();
    await responses.chat(message, { model: 'gpt-6.1-sol', tools, effort: 'high' });
    expect(requests[0].tools).toHaveLength(1);
  });

  it('6.1 Sol rejects raw sampling with a valid remove-only remedy', async () => {
    const { fetchMock } = captureFetch();
    for (const [provider, options, rejected] of [
      [new OpenAIProvider({ apiKey: 'test' }), { top_p: 0.9 }, 'top_p'],
      [new OpenAIProvider({ apiKey: 'test' }), { logprobs: true }, 'logprobs'],
      [new OpenAIResponsesProvider({ apiKey: 'test' }), { top_logprobs: 1 }, 'top_logprobs'],
      [
        new OpenAIResponsesProvider({ apiKey: 'test' }),
        { include: ['message.output_text.logprobs'] },
        'message.output_text.logprobs',
      ],
    ] as const) {
      try {
        await provider.chat(message, { model: 'gpt-6.1-sol', providerOptions: options });
        throw new Error('expected rejection');
      } catch (error) {
        expect(error).toBeInstanceOf(UnsupportedModelOptionError);
        expect(error).toMatchObject({ option: rejected, model: 'gpt-6.1-sol' });
        expect((error as UnsupportedModelOptionError).remediation).toContain('Remove');
        expect((error as UnsupportedModelOptionError).remediation).not.toContain(
          'set reasoning effort',
        );
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('6.1 Sol validates the final providerOptions model in both override directions', async () => {
    const { requests, fetchMock } = captureFetch();
    const chat = new OpenAIProvider({ apiKey: 'test' });
    await expect(
      chat.chat(message, {
        model: 'gpt-6-sol',
        tools,
        effort: 'none',
        providerOptions: { model: 'gpt-6.1-sol' },
      }),
    ).rejects.toMatchObject({ option: 'Chat Completions tool calling', model: 'gpt-6.1-sol' });
    expect(fetchMock).not.toHaveBeenCalled();
    await chat.chat(message, {
      model: 'gpt-6.1-sol',
      tools,
      effort: 'none',
      providerOptions: { model: 'gpt-6-sol' },
    });
    expect(requests[0]).toMatchObject({ model: 'gpt-6-sol', reasoning_effort: 'none' });
  });

  it('validates the final model and tools after both directions of native overrides', async () => {
    const { requests, fetchMock } = captureFetch();
    const provider = new OpenAIProvider({ apiKey: 'test' });
    await expect(
      provider.chat(message, {
        model: 'gpt-5.6-luna',
        effort: 'high',
        tools,
        providerOptions: { model: 'gpt-6-astra' },
      }),
    ).rejects.toMatchObject({ model: 'gpt-6-astra' });
    expect(fetchMock).not.toHaveBeenCalled();
    await provider.chat(message, {
      model: 'gpt-6-astra',
      effort: 'high',
      tools,
      providerOptions: { model: 'gpt-5.6-luna' },
    });
    expect(requests[0].model).toBe('gpt-5.6-luna');
    await provider.chat(message, {
      model: 'gpt-6-sol',
      effort: 'high',
      tools,
      providerOptions: { tools: [], tool_choice: 'none' },
    });
    expect(requests[1].tools).toEqual([]);
    await expect(
      provider.chat(message, {
        model: 'gpt-6-sol',
        effort: 'none',
        providerOptions: { tools },
      }),
    ).resolves.toMatchObject({ content: 'ok' });
    await expect(
      provider.chat(message, {
        model: 'gpt-6-sol',
        effort: 'none',
        providerOptions: { tools, reasoning_effort: 'high' },
      }),
    ).rejects.toMatchObject({ model: 'gpt-6-sol' });
  });

  it.each(['temperature', 'top_p', 'top_logprobs', 'logprobs'])(
    'rejects active Chat %s overrides before fetch',
    async (option) => {
      const { fetchMock } = captureFetch();
      const provider = new OpenAIProvider({ apiKey: 'test' });
      await expect(
        provider.chat(message, {
          model: 'gpt-6-sol',
          effort: 'high',
          providerOptions: { [option]: option === 'logprobs' ? true : 0.5 },
        }),
      ).rejects.toMatchObject({ option, model: 'gpt-6-sol' });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('rejects raw Responses sampling overrides and the logprobs include while reasoning is active', async () => {
    const { fetchMock } = captureFetch();
    const provider = new OpenAIResponsesProvider({ apiKey: 'test' });
    for (const option of ['temperature', 'top_p', 'top_logprobs']) {
      await expect(
        provider.chat(message, {
          model: 'gpt-6-astra',
          providerOptions: { [option]: 0.5 },
        }),
      ).rejects.toMatchObject({ option, model: 'gpt-6-astra', provider: 'openai-responses' });
    }
    await expect(
      provider.chat(message, {
        model: 'gpt-6-sol',
        providerOptions: { include: ['message.output_text.logprobs'] },
      }),
    ).rejects.toMatchObject({ option: 'message.output_text.logprobs' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps unknown GPT-6 siblings pass-through and unpriced', async () => {
    const { requests } = captureFetch();
    const response = await new OpenAIProvider({ apiKey: 'test' }).chat(message, {
      model: 'gpt-6-sol-2099-01-01',
      tools,
      temperature: 0.4,
    });
    expect(requests[0].temperature).toBe(0.4);
    expect(response.cost).toBeUndefined();
  });
});

/**
 * Portable `ChatOptions.temperature` follows the same policy as GPT-5.x: it is
 * stripped while reasoning is active. Only a raw `providerOptions` field that
 * re-injects a forbidden wire parameter is rejected. Every case asserts the
 * final wire body, so "stripped" and "rejected" cannot be confused.
 */
describe('GPT-6 sampling policy: portable options stripped, raw overrides rejected', () => {
  const endpoints = [
    { name: 'Chat', create: () => new OpenAIProvider({ apiKey: 'test' }) },
    { name: 'Responses', create: () => new OpenAIResponsesProvider({ apiKey: 'test' }) },
  ] as const;
  const models = ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'];

  for (const endpoint of endpoints) {
    it.each(models)(
      `${endpoint.name} strips portable temperature for %s under explicit active effort`,
      async (model) => {
        const { requests } = captureFetch();
        await endpoint.create().chat(message, { model, effort: 'high', temperature: 0.4 });
        expect(requests).toHaveLength(1);
        expect(requests[0]).not.toHaveProperty('temperature');
        expect(requests[0].model).toBe(model);
      },
    );

    it.each(models)(
      `${endpoint.name} strips portable temperature for %s under the active default effort`,
      async (model) => {
        const { requests } = captureFetch();
        await endpoint.create().chat(message, { model, temperature: 0.4 });
        expect(requests).toHaveLength(1);
        expect(requests[0]).not.toHaveProperty('temperature');
        if (endpoint.name === 'Chat') {
          expect(requests[0]).not.toHaveProperty('reasoning_effort');
        } else {
          expect(requests[0]).not.toHaveProperty('reasoning.effort');
        }
      },
    );

    it(`${endpoint.name} strips portable temperature when Astra clamps none to low`, async () => {
      const { requests } = captureFetch();
      await endpoint.create().chat(message, {
        model: 'gpt-6-astra',
        effort: 'none',
        temperature: 0.4,
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toHaveProperty('temperature');
    });

    it.each(['gpt-6-sol', 'gpt-6-luna'])(
      `${endpoint.name} keeps portable temperature for %s at effective none`,
      async (model) => {
        const { requests } = captureFetch();
        await endpoint.create().chat(message, { model, effort: 'none', temperature: 0.4 });
        expect(requests).toHaveLength(1);
        expect(requests[0].temperature).toBe(0.4);
      },
    );

    it(`${endpoint.name} keeps a raw temperature override for Sol at effective none`, async () => {
      const { requests } = captureFetch();
      await endpoint.create().chat(message, {
        model: 'gpt-6-sol',
        effort: 'none',
        providerOptions: { temperature: 0.3, top_p: 0.9 },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ temperature: 0.3, top_p: 0.9 });
    });

    it(`${endpoint.name} rejects a raw temperature override even when a portable one was stripped`, async () => {
      const { fetchMock } = captureFetch();
      await expect(
        endpoint.create().chat(message, {
          model: 'gpt-6-luna',
          effort: 'high',
          temperature: 0.4,
          providerOptions: { temperature: 0.5 },
        }),
      ).rejects.toBeInstanceOf(UnsupportedModelOptionError);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it.each([
    ['Chat', () => new OpenAIProvider({ apiKey: 'test' }), { reasoning_effort: 'high' }],
    [
      'Responses',
      () => new OpenAIResponsesProvider({ apiKey: 'test' }),
      { reasoning: { effort: 'high' } },
    ],
  ] as const)(
    '%s rejects a raw effort override that activates reasoning after the portable temperature was kept',
    async (_name, create, providerOptions) => {
      const { fetchMock } = captureFetch();
      await expect(
        create().chat(message, {
          model: 'gpt-6-sol',
          effort: 'none',
          temperature: 0.4,
          providerOptions: { ...providerOptions },
        }),
      ).rejects.toMatchObject({ option: 'temperature', model: 'gpt-6-sol' });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('Chat strips portable temperature in the streaming request body too', async () => {
    const { requests } = captureFetch();
    const stream = new OpenAIProvider({ apiKey: 'test' }).stream(message, {
      model: 'gpt-6-sol',
      effort: 'medium',
      temperature: 0.4,
    });
    await stream.next().catch(() => undefined);
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toHaveProperty('temperature');
  });
});

describe('GPT-6 Standard estimator', () => {
  const rows = [
    ['gpt-6-astra', [10, 1, 12.5, 50], [20, 2, 25, 75]],
    ['gpt-6.1-sol', [2, 0.1, 2.5, 10], [4, 0.2, 5, 15]],
    ['gpt-6-sol', [2, 0.2, 2.5, 10], [4, 0.4, 5, 15]],
    ['gpt-6-luna', [0.1, 0.01, 0.125, 0.5], [0.2, 0.02, 0.25, 0.75]],
  ] as const;
  it.each(rows)('prices %s across full-call boundary with cache buckets', (model, short, long) => {
    for (const total of [271_999, 272_000, 272_001]) {
      const [input, cacheRead, cacheWrite, output] = total > 272_000 ? long : short;
      const expected =
        ((total - 300) * input + 200 * cacheRead + 100 * cacheWrite + 7 * output) / 1_000_000;
      expect(
        estimateDirectOpenAICost(model, {
          prompt_tokens: total,
          completion_tokens: 7,
          total_tokens: total + 7,
          cached_tokens: 200,
          cache_write_tokens: 100,
        }),
      ).toBeCloseTo(expected, 12);
    }
    expect(OPENAI_PRICING).not.toHaveProperty(model);
    expect(
      estimateDirectOpenAICost(`${model}-2099-01-01`, {
        prompt_tokens: 10,
        completion_tokens: 1,
        total_tokens: 11,
      }),
    ).toBeUndefined();
  });

  it.each(['gpt-6-sol', 'gpt-6.1-sol'])(
    'keeps unknown billing, media, and hosted tools unpriced for %s',
    (model) => {
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
      expect(
        estimateDirectOpenAICost(model, usage, { request: { service_tier: 'fast' } }),
      ).toBeUndefined();
      expect(
        estimateDirectOpenAICost(model, usage, { request: { service_tier: 'ultrafast' } }),
      ).toBeUndefined();
      expect(estimateDirectOpenAICost(model, usage, { request: { region: 'eu' } })).toBeUndefined();
      expect(
        estimateDirectOpenAICost(model, usage, {
          request: { tools: [{ type: 'web_search' }] },
        }),
      ).toBeUndefined();
      expect(
        estimateDirectOpenAICost(model, usage, { baseUrl: 'https://example.test/v1' }),
      ).toBeUndefined();
      expect(estimateDirectOpenAICost(model, { ...usage, audio_input_tokens: 1 })).toBeUndefined();
      expect(
        estimateDirectOpenAICost(model, { ...usage, prompt_tokens: Number.NaN }),
      ).toBeUndefined();
      expect(
        estimateDirectOpenAICost(model, { ...usage, total_tokens: Number.NaN }),
      ).toBeUndefined();
      expect(estimateDirectOpenAICost(model, { ...usage, total_tokens: 109 })).toBeUndefined();
    },
  );

  it.each([
    ['Chat', () => new OpenAIProvider({ apiKey: 'test' })],
    ['Responses', () => new OpenAIResponsesProvider({ apiKey: 'test' })],
  ] as const)(
    '%s prices the reported model first, then the final request model when missing',
    async (_endpoint, create) => {
      captureFetch('gpt-6.1-sol-2099-01-01');
      const provider = create();
      const requested = { model: 'gpt-6-sol', providerOptions: { model: 'gpt-6.1-sol' } };
      const unknown = await provider.chat(message, requested);
      expect(unknown.cost).toBeUndefined();

      captureFetch(null);
      const fallback = await provider.chat(message, requested);
      expect(fallback.cost).toBeCloseTo((100 * 2 + 10 * 10) / 1_000_000, 12);
    },
  );

  it.each([
    ['Chat', () => new OpenAIProvider({ apiKey: 'test' })],
    ['Responses', () => new OpenAIResponsesProvider({ apiKey: 'test' })],
  ] as const)('%s stream returns terminal 6.1 Sol Standard cost', async (endpoint, create) => {
    const event =
      endpoint === 'Chat'
        ? 'data: {"model":"gpt-6.1-sol","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":10,"total_tokens":110}}\n\ndata: [DONE]\n\n'
        : 'event: response.completed\ndata: {"response":{"model":"gpt-6.1-sol","usage":{"input_tokens":100,"output_tokens":10,"total_tokens":110}}}\n\n';
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(event));
        controller.close();
      },
    });
    globalThis.fetch = vi.fn(async () => new Response(body, { status: 200 })) as typeof fetch;
    const chunks = [];
    for await (const chunk of create().stream(message, { model: 'gpt-6.1-sol' })) {
      chunks.push(chunk);
    }
    const done = chunks.find((chunk) => chunk.type === 'done');
    expect(done?.usage?.total_tokens).toBe(110);
    expect(done?.cost).toBeCloseTo((100 * 2 + 10 * 10) / 1_000_000, 12);
  });
});

describe('12-hour cache writes', () => {
  // [input, cached, 30m write, 12h write, output] in USD per million tokens.
  const rows = [
    ['gpt-6-astra', [10, 1, 12.5, 25, 50], [20, 2, 25, 50, 75]],
    ['gpt-6.1-sol', [2, 0.1, 2.5, 5, 10], [4, 0.2, 5, 10, 15]],
    ['gpt-6-sol', [2, 0.2, 2.5, 5, 10], [4, 0.4, 5, 10, 15]],
    ['gpt-6-luna', [0.1, 0.01, 0.125, 0.25, 0.5], [0.2, 0.02, 0.25, 0.5, 0.75]],
    ['gpt-5.6', [5, 0.5, 6.25, 12.5, 30], [10, 1, 12.5, 25, 45]],
    ['gpt-5.6-sol', [5, 0.5, 6.25, 12.5, 30], [10, 1, 12.5, 25, 45]],
    ['gpt-5.6-terra', [2, 0.2, 2.5, 5, 12], [4, 0.4, 5, 10, 18]],
    ['gpt-5.6-luna', [0.2, 0.02, 0.25, 0.5, 1.2], [0.4, 0.04, 0.5, 1, 1.8]],
  ] as const;

  /** One Responses call whose usage reports `writes` cache-write tokens. */
  async function costOf(
    mode: 'chat' | 'stream',
    model: string,
    input: number,
    writes: number | undefined,
    details: unknown,
    providerOptions?: Record<string, unknown>,
  ) {
    const response = {
      model,
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: {
        input_tokens: input,
        output_tokens: 7,
        total_tokens: input + 7,
        input_tokens_details: {
          cached_tokens: 200,
          cache_write_tokens: writes,
          cache_write_tokens_details: details,
        },
      },
    };
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          mode === 'chat'
            ? JSON.stringify(response)
            : `event: response.completed\ndata: ${JSON.stringify({ response })}\n\n`,
        ),
    ) as typeof fetch;
    const provider = new OpenAIResponsesProvider({ apiKey: 'test' });
    if (mode === 'chat') return provider.chat(message, { model, providerOptions });
    for await (const chunk of provider.stream(message, { model, providerOptions })) {
      if (chunk.type === 'done') return chunk;
    }
    throw new Error('no done chunk');
  }

  for (const mode of ['chat', 'stream'] as const) {
    it.each(rows)(
      `${mode} prices each lifetime at its own rate for %s`,
      async (model, ...tiers) => {
        for (const total of [272_000, 272_001]) {
          const [input, cached, write30m, write12h, output] = tiers[total > 272_000 ? 1 : 0];
          const result = await costOf(mode, model, total, 100, {
            ttl_30m_tokens: 40,
            ttl_12h_tokens: 60,
          });
          expect(result.cost).toBeCloseTo(
            ((total - 300) * input + 200 * cached + 40 * write30m + 60 * write12h + 7 * output) /
              1e6,
            12,
          );
          // Internal pricing data stays off the public usage object.
          expect(JSON.stringify(result.usage)).not.toContain('ttl');
        }
      },
    );

    it(`${mode} prices writes at the default lifetime without a breakdown`, async () => {
      const expected = (700 * 2 + 200 * 0.1 + 100 * 2.5 + 7 * 10) / 1e6;
      for (const details of [undefined, null]) {
        // The request's own cache settings are not consulted.
        const result = await costOf(mode, 'gpt-6.1-sol', 1_000, 100, details, {
          prompt_cache_options: { ttl: '12h' },
        });
        expect(result.cost).toBeCloseTo(expected, 12);
      }
    });

    it.each([
      ['too few', 100, { ttl_30m_tokens: 40, ttl_12h_tokens: 59 }],
      ['too many', 100, { ttl_30m_tokens: 100, ttl_12h_tokens: 60 }],
      ['an unknown lifetime', 100, { ttl_30m_tokens: 40, ttl_24h_tokens: 60 }],
      ['string counts', 100, { ttl_30m_tokens: '40', ttl_12h_tokens: 60 }],
      ['negative counts', 100, { ttl_30m_tokens: 160, ttl_12h_tokens: -60 }],
      ['a non-object', 100, 'all of them'],
      ['no reported total', undefined, { ttl_30m_tokens: 40, ttl_12h_tokens: 60 }],
    ])(`${mode} leaves a contradictory breakdown unpriced: %s`, async (_name, writes, details) => {
      const result = await costOf(mode, 'gpt-6.1-sol', 1_000, writes, details);
      expect(result.cost).toBeUndefined();
    });
  }

  it('accepts a breakdown of zeros and a zero count left out', async () => {
    const none = await costOf('chat', 'gpt-6.1-sol', 1_000, 0, {
      ttl_30m_tokens: 0,
      ttl_12h_tokens: 0,
    });
    expect(none.cost).toBeCloseTo((800 * 2 + 200 * 0.1 + 7 * 10) / 1e6, 12);
    const only12h = await costOf('chat', 'gpt-6.1-sol', 1_000, 100, { ttl_12h_tokens: 100 });
    expect(only12h.cost).toBeCloseTo((700 * 2 + 200 * 0.1 + 100 * 5 + 7 * 10) / 1e6, 12);
  });

  it('leaves 12-hour writes unpriced on a model with no published rate for them', async () => {
    const result = await costOf('chat', 'gpt-5.5', 1_000, 100, { ttl_12h_tokens: 100 });
    expect(result.cost).toBeUndefined();
  });
});
