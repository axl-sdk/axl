import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agent } from '../agent.js';
import { AxlRuntime } from '../runtime.js';
import { tool } from '../tool.js';
import { workflow } from '../workflow.js';
import { UnsupportedModelOptionError } from '../errors.js';
import { AnthropicProvider } from '../providers/anthropic.js';
import {
  OpenAIProvider,
  estimateDirectOpenAICost,
  resolveOpenAIModelDescriptor,
} from '../providers/openai.js';
import { OpenAIResponsesProvider } from '../providers/openai-responses.js';
import type { AxlEvent, ChatMessage } from '../types.js';
import type { ChatOptions, Provider } from '../providers/types.js';

const TERRA = 'gpt-6.1-terra';
/** The models that need the system prompt inside `input` to cache it. */
const INPUT_PLACED = ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra'] as const;
const NEW_MODELS = [TERRA, ...INPUT_PLACED] as const;

type Json = Record<string, any>;
type Mode = 'chat' | 'stream';
const MODES: readonly Mode[] = ['chat', 'stream'];

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const chatEndpoint = () => new OpenAIProvider({ apiKey: 'test' });
const responsesEndpoint = () => new OpenAIResponsesProvider({ apiKey: 'test' });

const text = (value: string): Json => ({
  type: 'message',
  content: [{ type: 'output_text', text: value }],
});
const call = (name: string, args = '{}'): Json => ({
  type: 'function_call',
  id: `fc_${name}`,
  call_id: `call_${name}`,
  name,
  arguments: args,
});
const reasoning = (id: string): Json => ({ type: 'reasoning', id, encrypted_content: `enc-${id}` });
const removed = (reason: unknown, id = 'rs'): Json => ({
  id,
  action: 'removed',
  type: 'reasoning',
  reason,
});

/**
 * Answer each request with the next reply, streaming or not as the request asks.
 * A reply is either Responses fields or, by default, a plain answer.
 */
function stubFetch(...replies: Json[]) {
  const raw: string[] = [];
  const bodies: Json[] = [];
  const fetchMock = vi.fn(async (url: unknown, init: RequestInit) => {
    const reply = replies[bodies.length] ?? {};
    raw.push(init.body as string);
    const body = JSON.parse(init.body as string) as Json;
    bodies.push(body);
    if (String(url).endsWith('/messages')) {
      return Response.json({
        model: body.model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 10 },
      });
    }
    if (String(url).endsWith('/chat/completions')) {
      const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
      return body.stream
        ? new Response(
            `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'ok' } }], usage })}\n\ndata: [DONE]\n\n`,
          )
        : Response.json({
            model: body.model,
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage,
          });
    }
    const response: Json = {
      id: `resp_${bodies.length}`,
      model: body.model,
      status: 'completed',
      output: [text('ok')],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      ...reply,
    };
    if (!body.stream) return Response.json(response);
    const events: Array<[string, Json]> = [['response.created', { response }]];
    for (const [output_index, item] of (response.output as Json[]).entries()) {
      if (item.type === 'message') {
        events.push(['response.output_text.delta', { delta: item.content[0].text }]);
      } else if (item.type === 'function_call') {
        events.push(['response.output_item.added', { output_index, item }]);
        events.push([
          'response.function_call_arguments.delta',
          { output_index, delta: item.arguments },
        ]);
      }
    }
    events.push(['response.completed', { response }]);
    return new Response(
      events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
    );
  });
  globalThis.fetch = fetchMock as typeof fetch;
  return { bodies, raw, fetchMock };
}

/** Run one adapter call and return its result or terminal stream chunk. */
async function run(provider: Provider, mode: Mode, messages: ChatMessage[], options: ChatOptions) {
  if (mode === 'chat') return provider.chat(messages, options);
  for await (const chunk of provider.stream!(messages, options)) {
    if (chunk.type === 'done') return chunk;
  }
  throw new Error('stream ended without a done chunk');
}

const SYSTEM = 'Be brief.';
const SUMMARY = 'Summary of earlier conversation:\nWe met.';
const HANDOFF = 'The following is the conversation history from the previous agent:';
const CONVERSATION: ChatMessage[] = [
  { role: 'system', content: SYSTEM },
  { role: 'system', content: SUMMARY },
  { role: 'user', content: 'Q1' },
  {
    role: 'assistant',
    content: 'A1',
    providerMetadata: { openaiReasoningItems: [reasoning('rs_1')] },
  },
  { role: 'user', content: 'Q2' },
  { role: 'system', content: HANDOFF },
  { role: 'user', content: 'Prior work' },
];
const user: ChatMessage[] = [{ role: 'user', content: 'hi' }];
const CONVERSATION_INPUT = [
  { type: 'message', role: 'user', content: 'Q1' },
  { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc-rs_1' },
  { type: 'message', role: 'assistant', content: 'A1' },
  { type: 'message', role: 'user', content: 'Q2' },
  { type: 'message', role: 'user', content: 'Prior work' },
];
const tools: ChatOptions['tools'] = [
  {
    type: 'function',
    function: {
      name: 'check',
      description: 'Check',
      parameters: { type: 'object', properties: {} },
    },
  },
];

describe('requests to earlier models are byte-identical', () => {
  const portable: Omit<ChatOptions, 'model'> = {
    effort: 'max',
    temperature: 0.4,
    maxTokens: 500,
    responseFormat: {
      type: 'json_schema',
      json_schema: { name: 'out', strict: true, schema: { type: 'object' } },
    },
  };

  for (const mode of MODES) {
    it.each(['gpt-6.1-sol', 'gpt-5.6-luna'])(`Responses ${mode}: %s`, async (model) => {
      const { raw } = stubFetch();
      await run(responsesEndpoint(), mode, CONVERSATION, { ...portable, model, tools });
      // Key order matters here: this compares the serialized request.
      expect(raw[0]).toBe(
        JSON.stringify({
          model,
          input: CONVERSATION_INPUT,
          store: false,
          stream: mode === 'stream',
          instructions: `${SYSTEM}\n${SUMMARY}\n${HANDOFF}`,
          max_output_tokens: 500,
          tools: [
            {
              type: 'function',
              name: 'check',
              description: 'Check',
              parameters: { type: 'object', properties: {} },
            },
          ],
          reasoning: { effort: 'max' },
          include: ['reasoning.encrypted_content'],
          text: {
            format: { type: 'json_schema', name: 'out', strict: true, schema: { type: 'object' } },
          },
        }),
      );
    });

    it.each(['gpt-6.1-sol', 'gpt-5.6-luna'])(`Chat ${mode}: %s`, async (model) => {
      const { raw } = stubFetch();
      await run(chatEndpoint(), mode, CONVERSATION, { ...portable, model });
      expect(raw[0]).toBe(
        JSON.stringify({
          model,
          messages: CONVERSATION.map(({ role, content }) => ({ role, content })),
          stream: mode === 'stream',
          reasoning_effort: 'xhigh',
          max_completion_tokens: 500,
          response_format: portable.responseFormat,
          ...(mode === 'stream' ? { stream_options: { include_usage: true } } : {}),
        }),
      );
    });
  }
});

describe('effort and thinkingBudget for every model and endpoint', () => {
  const efforts = [undefined, 'none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  const budgets = [
    [undefined, undefined],
    [0, undefined],
    [1_024, 'low'],
    [5_000, 'medium'],
    [20_000, 'high'],
  ] as const;
  const grid = NEW_MODELS.flatMap((model) =>
    (['Chat', 'Responses'] as const).flatMap((endpoint) =>
      efforts.flatMap((effort) =>
        budgets.map(([thinkingBudget, fromBudget]) => {
          const requested = fromBudget ?? (thinkingBudget === 0 ? 'none' : effort);
          const sent =
            requested === 'none'
              ? model === TERRA
                ? 'none'
                : 'low'
              : requested === 'max' && endpoint === 'Chat'
                ? 'xhigh'
                : requested;
          return { model, endpoint, effort, thinkingBudget, sent };
        }),
      ),
    ),
  );

  it.each(grid)(
    '$model $endpoint effort=$effort thinkingBudget=$thinkingBudget sends $sent',
    async ({ model, endpoint, effort, thinkingBudget, sent }) => {
      const { bodies } = stubFetch();
      const provider = endpoint === 'Chat' ? chatEndpoint() : responsesEndpoint();
      const options = { model, effort, thinkingBudget, temperature: 0.4 };
      const result = await provider.chat(user, options);

      // Sampling survives only where reasoning is off.
      const sampling = sent === 'none' ? { temperature: 0.4 } : {};
      expect(bodies).toEqual([
        endpoint === 'Chat'
          ? {
              model,
              messages: [{ role: 'user', content: 'hi' }],
              stream: false,
              ...(sent ? { reasoning_effort: sent } : {}),
              ...sampling,
            }
          : {
              model,
              input: [{ type: 'message', role: 'user', content: 'hi' }],
              store: false,
              stream: false,
              ...(sent ? { reasoning: { effort: sent } } : {}),
              include: ['reasoning.encrypted_content'],
              ...sampling,
            },
      ]);
      expect(result.cost).toBeGreaterThan(0);

      // A positive budget is documented to override effort, so it isn't a clamp.
      const reported = effort !== undefined && !thinkingBudget && sent !== effort;
      const resolution = provider.effortResolution(options);
      if (reported) {
        expect(resolution).toMatchObject({ requested: effort, effective: sent, clamped: true });
      } else {
        expect(resolution).toBeUndefined();
      }
    },
  );
});

describe('requests rejected before dispatch', () => {
  it.each(INPUT_PLACED)('%s never accepts Chat tools', async (model) => {
    const { fetchMock } = stubFetch();
    for (const effort of [undefined, 'none', 'high'] as const) {
      await expect(chatEndpoint().chat(user, { model, tools, effort })).rejects.toMatchObject({
        option: 'Chat Completions tool calling',
        remediation: `Use openai-responses:${model} for tools.`,
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Terra accepts Chat tools only when reasoning is off', async () => {
    const { bodies, fetchMock } = stubFetch();
    for (const options of [{}, { effort: 'low' }, { thinkingBudget: 2_000 }] as const) {
      await expect(
        chatEndpoint().chat(user, { model: TERRA, tools, ...options }),
      ).rejects.toBeInstanceOf(UnsupportedModelOptionError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    for (const options of [
      { effort: 'none' },
      { thinkingBudget: 0 },
      { providerOptions: { reasoning_effort: 'none' } },
    ] as const) {
      await chatEndpoint().chat(user, { model: TERRA, tools, ...options });
    }
    expect(bodies.map((body) => body.reasoning_effort)).toEqual(['none', 'none', 'none']);
  });

  it.each(NEW_MODELS)('%s rejects raw fields the endpoint refuses', async (model) => {
    const { fetchMock } = stubFetch();
    await expect(
      chatEndpoint().chat(user, { model, providerOptions: { reasoning_effort: 'max' } }),
    ).rejects.toMatchObject({ option: 'reasoning effort', model });
    await expect(
      responsesEndpoint().chat(user, {
        model,
        providerOptions: { reasoning: { effort: 'minimal' } },
      }),
    ).rejects.toMatchObject({ option: 'reasoning effort', model });
    await expect(
      responsesEndpoint().chat(user, { model, providerOptions: { temperature: 0.4 } }),
    ).rejects.toMatchObject({ option: 'temperature', model });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('prices', () => {
  // [input, cached, 30m write, 12h write, output] in USD per million tokens.
  const astra = [
    [8, 0.4, 10, 20, 40],
    [16, 0.8, 20, 40, 60],
  ] as const;
  it.each([
    ['gpt-6.3-astra', astra],
    ['gpt-6.2-astra', astra],
    [
      'gpt-6.2-sol',
      [
        [2, 0.1, 2.5, 5, 10],
        [4, 0.2, 5, 10, 15],
      ],
    ],
    [
      TERRA,
      [
        [1, 0.05, 1.25, 2.5, 5],
        [2, 0.1, 2.5, 5, 7.5],
      ],
    ],
  ] as const)('%s on both sides of 272,000 input tokens', async (model, tiers) => {
    for (const mode of MODES) {
      for (const total of [272_000, 272_001]) {
        const [input, cached, write30m, write12h, output] = tiers[total > 272_000 ? 1 : 0];
        stubFetch({
          usage: {
            input_tokens: total,
            output_tokens: 1_000,
            total_tokens: total + 1_000,
            input_tokens_details: {
              cached_tokens: 100_000,
              cache_write_tokens: 50_000,
              cache_write_tokens_details: { ttl_30m_tokens: 30_000, ttl_12h_tokens: 20_000 },
            },
          },
        });
        // The system prompt travels in `input` on 6.2 and later; still text, still priced.
        const result = await run(responsesEndpoint(), mode, CONVERSATION, { model });
        expect(result.cost).toBeCloseTo(
          ((total - 150_000) * input +
            100_000 * cached +
            30_000 * write30m +
            20_000 * write12h +
            1_000 * output) /
            1e6,
          10,
        );
      }
    }
  });

  it.each(['gpt-6.3-sol', 'gpt-6.2-terra', 'gpt-6.10-astra', 'gpt-6.2-sol-2026-11-17'])(
    'gives the unlisted ID %s no price and no capabilities',
    async (model) => {
      const { bodies } = stubFetch();
      const result = await responsesEndpoint().chat(CONVERSATION, {
        model,
        effort: 'high',
        temperature: 0.4,
      });
      expect(result.cost).toBeUndefined();
      expect(
        estimateDirectOpenAICost(model, {
          prompt_tokens: 1,
          completion_tokens: 1,
          total_tokens: 2,
        }),
      ).toBeUndefined();
      expect(resolveOpenAIModelDescriptor(model).id).toBe('default');
      expect(bodies[0]).toMatchObject({ temperature: 0.4, input: CONVERSATION_INPUT });
      expect(bodies[0]).toHaveProperty('instructions');
      expect(bodies[0]).not.toHaveProperty('reasoning');
    },
  );
});

const developer = (content: string) => ({ type: 'message', role: 'developer', content });
const PLACED_INPUT = [
  developer(SYSTEM),
  developer(SUMMARY),
  ...CONVERSATION_INPUT.slice(0, 4),
  developer(HANDOFF),
  CONVERSATION_INPUT[4],
];
const JOINED = `${SYSTEM}\n${SUMMARY}\n${HANDOFF}`;

describe('system prompt placement', () => {
  for (const mode of MODES) {
    it.each(INPUT_PLACED)(`${mode}: %s carries it at the start of input`, async (model) => {
      const { bodies } = stubFetch();
      await run(responsesEndpoint(), mode, CONVERSATION, { model });
      expect(bodies[0].input).toEqual(PLACED_INPUT);
      expect(bodies[0]).not.toHaveProperty('instructions');
    });
  }

  it('follows the model the request is sent to', async () => {
    const { bodies } = stubFetch();
    const provider = responsesEndpoint();
    await provider.chat(CONVERSATION, {
      model: 'gpt-6.1-sol',
      providerOptions: { model: 'gpt-6.3-astra' },
    });
    await provider.chat(CONVERSATION, {
      model: 'gpt-6.3-astra',
      providerOptions: { model: 'gpt-6.1-sol' },
    });
    await provider.chat(CONVERSATION, { model: TERRA });
    expect(bodies[0].input).toEqual(PLACED_INPUT);
    expect(bodies[0]).not.toHaveProperty('instructions');
    for (const body of bodies.slice(1)) {
      expect(body).toMatchObject({ input: CONVERSATION_INPUT, instructions: JOINED });
    }
  });

  it.each(['Also be kind.', '', null])(
    'sends raw instructions %j alongside the system prompt',
    async (instructions) => {
      const { bodies } = stubFetch();
      await responsesEndpoint().chat(CONVERSATION, {
        model: 'gpt-6.2-sol',
        providerOptions: { instructions },
      });
      expect(bodies[0]).toMatchObject({ input: PLACED_INPUT, instructions });
    },
  );

  it.each([[[]], ['raw text'], [[{ type: 'message', role: 'user', content: 'raw' }]]])(
    'keeps the system prompt and summary in instructions when raw input %j replaces the input',
    async (input) => {
      const { bodies } = stubFetch();
      await responsesEndpoint().chat(CONVERSATION, {
        model: 'gpt-6.2-sol',
        providerOptions: { input },
      });
      expect(bodies[0]).toMatchObject({ input, instructions: JOINED });
    },
  );

  it('leaves the whole prompt to a caller who sets both', async () => {
    const { bodies } = stubFetch();
    await responsesEndpoint().chat(CONVERSATION, {
      model: 'gpt-6.2-sol',
      providerOptions: { input: 'mine', instructions: 'mine too' },
    });
    expect(bodies[0]).toMatchObject({ input: 'mine', instructions: 'mine too' });
    expect(JSON.stringify(bodies[0])).not.toContain(SYSTEM);
  });

  it('sends no developer message for an absent or empty system prompt', async () => {
    const { bodies } = stubFetch();
    await responsesEndpoint().chat(user, { model: 'gpt-6.2-sol' });
    await responsesEndpoint().chat([{ role: 'system', content: '' }, ...user], {
      model: 'gpt-6.2-sol',
    });
    for (const body of bodies) {
      expect(body.input).toEqual([{ type: 'message', role: 'user', content: 'hi' }]);
      expect(body).not.toHaveProperty('instructions');
    }
  });

  it('leaves Chat Completions system messages alone', async () => {
    const { bodies } = stubFetch();
    await chatEndpoint().chat(CONVERSATION, { model: 'gpt-6.2-sol' });
    expect(bodies[0].messages[0]).toEqual({ role: 'system', content: SYSTEM });
  });
});

describe('reasoning OpenAI removed', () => {
  for (const mode of MODES) {
    it(`${mode} maps every documented reason and ignores routine removals`, async () => {
      stubFetch({
        input_transformations: [
          removed('prefix_mismatch'),
          removed('prefix_mismatch'),
          removed('model_mismatch'),
          removed('organization_mismatch'),
          removed('end_user_mismatch'),
          removed('turn_boundary'),
          removed('something_new'),
        ],
      });
      const result = await run(responsesEndpoint(), mode, user, { model: 'gpt-6.2-sol' });
      expect(result.diagnostics).toEqual({
        reasoningContextReset: {
          droppedBlocks: 6,
          reasons: {
            prefix_binding_mismatch: 2,
            model_binding_mismatch: 1,
            organization_binding_mismatch: 1,
            end_user_binding_mismatch: 1,
            other: 1,
          },
        },
      });
    });

    it.each([
      ['only routine removals', [removed('turn_boundary'), removed('turn_boundary')]],
      ['an empty list', []],
      ['no list', undefined],
      ['null', null],
      ['a string', 'removed'],
      ['an object', { reason: 'prefix_mismatch' }],
      ['junk entries', [null, 7, 'removed', [], {}]],
      ['another action', [{ ...removed('prefix_mismatch'), action: 'kept' }]],
      ['another item type', [{ ...removed('prefix_mismatch'), type: 'message' }]],
    ])(`${mode} reports nothing for %s`, async (_name, input_transformations) => {
      stubFetch({ input_transformations });
      const result = await run(responsesEndpoint(), mode, user, { model: 'gpt-6.2-sol' });
      expect(result).not.toHaveProperty('diagnostics');
      expect(result.cost).toBeGreaterThan(0);
    });

    it(`${mode} counts hostile reasons as other without exposing them`, async () => {
      const reasons = ['__proto__', 'constructor', 'x'.repeat(300), undefined, null, 7, {}];
      stubFetch({ input_transformations: reasons.map((reason) => removed(reason)) });
      const result = await run(responsesEndpoint(), mode, user, { model: 'gpt-6.2-sol' });
      expect(result.diagnostics?.reasoningContextReset).toEqual({
        droppedBlocks: reasons.length,
        reasons: { other: reasons.length },
      });
    });
  }
});

/** A runtime whose one workflow asks whichever agent `current()` returns. */
function harness(current: () => ReturnType<typeof agent>, schema?: z.ZodType) {
  const runtime = new AxlRuntime({
    defaultProvider: 'openai-responses',
    diagnostics: { silent: true },
  });
  runtime.registerProvider('openai', chatEndpoint());
  runtime.registerProvider('openai-responses', responsesEndpoint());
  runtime.registerProvider('anthropic', new AnthropicProvider({ apiKey: 'test' }));
  runtime.register(
    workflow({
      name: 'ask',
      input: z.string(),
      handler: (ctx) => ctx.ask(current(), ctx.input, schema ? { schema } : {}),
    }),
  );
  const events: AxlEvent[] = [];
  runtime.on('trace', (event: AxlEvent) => events.push(event));
  const diagnostics = (kind: string) =>
    events.flatMap((event) =>
      event.type === 'provider_diagnostic' && event.data.kind === kind ? [event.data] : [],
    );
  const send = (session: ReturnType<AxlRuntime['session']>, mode: Mode, input: string) =>
    mode === 'chat'
      ? session.send('ask', input)
      : session.stream('ask', input).then((stream) => stream.promise);
  return { runtime, diagnostics, send };
}

const lookup = tool({
  name: 'lookup',
  description: 'Look up',
  input: z.object({}),
  handler: () => 'found',
});

const developerItems = (body: Json) =>
  (body.input as Json[]).filter((item) => item.role === 'developer');

describe('asks and sessions', () => {
  it.each(MODES)('resolves a function system prompt once per ask (%s)', async (mode) => {
    const { bodies } = stubFetch(
      { output: [reasoning('rs_a'), call('lookup')] },
      { output: [call('lookup')] },
      { output: [text('not json')] },
      { output: [text('{"ok":true}')] },
    );
    let calls = 0;
    const worker = agent({
      name: 'worker',
      model: 'openai-responses:gpt-6.2-sol',
      system: () => `Prompt ${++calls}`,
      effort: 'none',
      tools: [lookup],
    });
    const { runtime, diagnostics, send } = harness(() => worker, z.object({ ok: z.boolean() }));
    const result = await send(runtime.session('s'), mode, 'go');
    expect(result).toEqual({ ok: true });
    expect(calls).toBe(1);
    expect(bodies).toHaveLength(4);
    for (const [index, body] of bodies.entries()) {
      expect(developerItems(body)).toEqual([developer('Prompt 1')]);
      expect(body).not.toHaveProperty('instructions');
      // Each round only appends, so the cached prefix survives the whole ask.
      if (index > 0) {
        const previous = bodies[index - 1].input as Json[];
        expect((body.input as Json[]).slice(0, previous.length)).toEqual(previous);
      }
    }
    expect(diagnostics('effort_clamped')).toMatchObject([
      { model: 'gpt-6.2-sol', requested: 'none', effective: 'low' },
    ]);
  });

  it.each(MODES)('emits one reset per affected call in a tool loop (%s)', async (mode) => {
    stubFetch(
      { output: [call('lookup')], input_transformations: [removed('prefix_mismatch')] },
      { output: [call('lookup')], input_transformations: [removed('turn_boundary')] },
      { input_transformations: [removed('model_mismatch'), removed('turn_boundary')] },
    );
    const worker = agent({
      name: 'worker',
      model: 'openai-responses:gpt-6.3-astra',
      system: SYSTEM,
      tools: [lookup],
    });
    const { runtime, diagnostics, send } = harness(() => worker);
    await send(runtime.session('s'), mode, 'go');
    const shared = {
      kind: 'reasoning_context_reset',
      provider: 'openai-responses',
      model: 'gpt-6.3-astra',
      droppedBlocks: 1,
    };
    expect(diagnostics('reasoning_context_reset')).toEqual([
      { ...shared, reasons: { prefix_binding_mismatch: 1 } },
      { ...shared, reasons: { model_binding_mismatch: 1 } },
    ]);
  });

  it.each(MODES)('puts the session summary second (%s)', async (mode) => {
    const { bodies } = stubFetch();
    const worker = agent({
      name: 'worker',
      model: 'openai-responses:gpt-6.2-sol',
      system: SYSTEM,
    });
    const { runtime, send } = harness(() => worker);
    const session = runtime.session('s', {
      history: { maxMessages: 2, summarize: true, summaryModel: 'anthropic:claude-haiku-5-5' },
    });
    for (const input of ['one', 'two', 'three']) await send(session, mode, input);
    const last = bodies.at(-1)!;
    expect(last.input.slice(0, 2)).toEqual([
      developer(SYSTEM),
      developer('Summary of earlier conversation:\nok'),
    ]);
    expect(developerItems(last)).toHaveLength(2);
  });

  it('keeps a handoff header in the middle of the conversation', async () => {
    const { bodies } = stubFetch({ output: [text('Looking'), call('handoff_to_target')] });
    const target = agent({
      name: 'target',
      model: 'openai-responses:gpt-6.3-astra',
      system: 'You are the target.',
    });
    const source = agent({
      name: 'source',
      model: 'openai-responses:gpt-6.3-astra',
      system: SYSTEM,
      handoffs: [{ agent: target }],
    });
    const { runtime, send } = harness(() => source);
    await send(runtime.session('s'), 'chat', 'go');
    const input = bodies[1].input as Json[];
    expect(input[0]).toEqual(developer('You are the target.'));
    expect(input[1].role).toBe('user');
    expect(input[2].role).toBe('developer');
    expect(input[2].content).toContain('handed off to you');
    expect(input.length).toBeGreaterThan(3);
    expect(bodies[1]).not.toHaveProperty('instructions');
  });

  for (const mode of MODES) {
    it.each(NEW_MODELS)(
      `${mode}: a gpt-6.1-sol session resumes on %s after a tool ask`,
      async (model) => {
        const { bodies } = stubFetch(
          { output: [reasoning('rs_tool'), call('lookup')] },
          { output: [reasoning('rs_answer'), text('first')] },
          { input_transformations: [removed('model_mismatch', 'rs_answer')] },
        );
        let active = 'openai-responses:gpt-6.1-sol';
        const { runtime, diagnostics, send } = harness(() =>
          agent({ name: 'worker', model: active, system: SYSTEM, tools: [lookup] }),
        );
        const session = runtime.session('s');
        await send(session, mode, 'one');
        active = `openai-responses:${model}`;
        await send(session, mode, 'two');

        expect(bodies[0].instructions).toBe(SYSTEM);
        const conversation = [
          { type: 'message', role: 'user', content: 'one' },
          reasoning('rs_answer'),
          { type: 'message', role: 'assistant', content: 'first' },
          { type: 'message', role: 'user', content: 'two' },
        ];
        if (model === TERRA) {
          expect(bodies[2]).toMatchObject({ instructions: SYSTEM, input: conversation });
        } else {
          expect(bodies[2].input).toEqual([developer(SYSTEM), ...conversation]);
          expect(bodies[2]).not.toHaveProperty('instructions');
        }
        expect(diagnostics('reasoning_context_reset')).toMatchObject([
          { model, droppedBlocks: 1, reasons: { model_binding_mismatch: 1 } },
        ]);
      },
    );
  }

  it('a gpt-6.2 session moves to other models with one system prompt each time', async () => {
    const { bodies } = stubFetch({ output: [reasoning('rs_1'), text('first')] });
    let active = 'openai-responses:gpt-6.2-astra';
    const { runtime, send } = harness(() =>
      agent({ name: 'worker', model: active, system: SYSTEM }),
    );
    const session = runtime.session('s');
    await send(session, 'chat', 'one');
    await send(session, 'chat', 'two');
    expect(developerItems(bodies[1])).toEqual([developer(SYSTEM)]);
    // The prompt is never saved, so it can't repeat or reach another provider.
    expect(JSON.stringify(await session.history())).not.toContain(SYSTEM);

    active = 'openai-responses:gpt-6.1-sol';
    await send(session, 'chat', 'three');
    expect(bodies[2].instructions).toBe(SYSTEM);
    expect(developerItems(bodies[2])).toEqual([]);

    active = 'openai:gpt-6.2-astra';
    await send(session, 'chat', 'four');
    active = 'anthropic:claude-sonnet-5-5';
    await send(session, 'chat', 'five');
    for (const body of bodies.slice(3)) {
      const serialized = JSON.stringify(body);
      expect(serialized.split(SYSTEM)).toHaveLength(2);
      expect(serialized).not.toContain('enc-rs_1');
    }
  });

  it('a refused Chat tool request sends nothing and saves nothing', async () => {
    const { fetchMock } = stubFetch();
    const worker = agent({ name: 'worker', model: `openai:${TERRA}`, tools: [lookup] });
    const { runtime, send } = harness(() => worker);
    const session = runtime.session('s');
    await expect(send(session, 'chat', 'go')).rejects.toBeInstanceOf(UnsupportedModelOptionError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await session.history()).toEqual([]);
  });
});
