// @vitest-environment jsdom
/**
 * Regression coverage for TraceEventList — the shared component rendered by
 * both the Workflow Runner and Trace Explorer panels. A prior refactor
 * replaced this component with inline rendering and silently dropped:
 *
 *   - the Expand/Collapse toolbar
 *   - retry pill + amber tint on retry agent_calls and failed gates
 *   - attempt counters ("2/3") on guardrail events
 *   - CostBadge + DurationBadge on rows
 *   - the `#{step ?? index}` guard (showed "#undefined" otherwise)
 *
 * The structural tripwire in panel-trace-list-tripwire.test.ts catches
 * *removal* of the component. These tests catch *semantic* regressions
 * inside the component itself.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TraceEventList } from '../client/components/shared/TraceEventList';
import type { AxlEvent } from '../client/lib/types';

/**
 * Test-fixture builder. The strict `AxlEvent` discriminated union requires
 * per-variant fields (e.g., `askId`/`depth` on AskScoped variants,
 * `outcome`/`cost`/`duration` on `ask_end`); building these from an
 * unbound `Partial<AxlEvent>` would force every test to spell out the
 * full shape. Instead, we construct a generic envelope and cast at the
 * boundary — the tests don't exercise field-presence invariants on the
 * fixture itself, only render output.
 */
function makeEvent(overrides: Record<string, unknown>): AxlEvent {
  return {
    schemaVersion: 2,
    executionId: 'exec-1',
    step: 0,
    type: 'agent_call_end',
    timestamp: Date.now(),
    askId: 'ask-1',
    depth: 0,
    agent: 'tester',
    model: 'mock:test',
    cost: 0,
    duration: 0,
    data: { response: '', turn: 1 },
    ...overrides,
  } as unknown as AxlEvent;
}

describe('TraceEventList', () => {
  it('renders the event count and Expand/Collapse toolbar by default', () => {
    render(<TraceEventList events={[makeEvent({ step: 0 }), makeEvent({ step: 1 })]} />);
    expect(screen.getByText('2 events')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /expand/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /collapse/i })).toBeInTheDocument();
  });

  it('hides the toolbar when showToolbar is false', () => {
    render(<TraceEventList events={[makeEvent({ step: 0 })]} showToolbar={false} />);
    expect(screen.queryByText('1 event')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /expand/i })).not.toBeInTheDocument();
  });

  it('renders #0 (not #undefined) when event.step is 0', () => {
    // Guards against a regression where the step-number check turns into a
    // truthy/falsy test (`event.step || index`) that treats `0` as missing,
    // or where the prefix is dropped entirely so we display `#undefined`.
    render(<TraceEventList events={[makeEvent({ step: 0, type: 'agent_call_end' })]} />);
    expect(screen.getByText('#0')).toBeInTheDocument();
    expect(screen.queryByText('#undefined')).not.toBeInTheDocument();
  });

  it('shows the retry pill on agent_call events with a retryReason', () => {
    const event = makeEvent({
      type: 'agent_call_end',
      data: { retryReason: 'schema', prompt: 'hi' },
    });
    render(<TraceEventList events={[event]} />);
    expect(screen.getByText('retry')).toBeInTheDocument();
  });

  it('shows attempt counter "N/M" on guardrail events', () => {
    const event = makeEvent({
      type: 'guardrail',
      // GuardrailData's failure signal is `blocked: true` (not `valid: false`,
      // which lives on SchemaCheckData/ValidateData). The attempt counter is
      // rendered regardless of pass/fail.
      data: { attempt: 2, maxAttempts: 3, blocked: true, guardrailType: 'output' },
    });
    render(<TraceEventList events={[event]} />);
    expect(screen.getByText('2/3')).toBeInTheDocument();
  });

  it('renders CostBadge and DurationBadge on rows that have them', () => {
    const event = makeEvent({
      type: 'agent_call_end',
      duration: 1500,
      cost: 0.00042,
    });
    render(<TraceEventList events={[event]} />);
    // DurationBadge formats 1500ms as "1.5s"; CostBadge formats sub-cent
    // costs to 6 decimals — both appear on the row.
    expect(screen.getByText('1.5s')).toBeInTheDocument();
    expect(screen.getByText('$0.000420')).toBeInTheDocument();
  });

  it.each([
    [
      'a cut-off answer',
      { kind: 'output_truncated', model: 'claude-opus-5-6', maxTokens: 16384 },
      'Answer cut off: claude-opus-5-6 reached its output limit · maxTokens 16,384',
    ],
    [
      'an effort that was not sent',
      {
        kind: 'effort_clamped',
        model: 'gpt-7-nova',
        requested: 'high',
        effective: 'unset',
        cause: 'unrecognized',
      },
      'Effort not sent: high had no effect on gpt-7-nova',
    ],
    [
      'an effort clamp',
      {
        kind: 'effort_clamped',
        model: 'gemini-helium',
        requested: 'max',
        effective: 'xhigh',
        cause: 'unsupported',
      },
      'Effort clamped: max → xhigh',
    ],
  ])('describes %s in the trace', async (_name, data, text) => {
    render(<TraceEventList events={[makeEvent({ type: 'provider_diagnostic', data })]} />);
    await userEvent.click(screen.getByRole('button', { name: /provider_diagnostic/ }));
    expect(
      screen.getByText((_, node) => node?.tagName === 'P' && node.textContent === text),
    ).toBeInTheDocument();
  });

  it('shows only safe reasoning reset counts in the trace', async () => {
    render(
      <TraceEventList
        events={[
          makeEvent({
            type: 'provider_diagnostic',
            data: {
              kind: 'reasoning_context_reset',
              model: 'claude-opus-5-5',
              droppedBlocks: 7,
              reasons: {
                prefix_binding_mismatch: 1,
                model_binding_mismatch: 1,
                organization_binding_mismatch: 1,
                end_user_binding_mismatch: 1,
                client_prefix_rewrite: 2,
                other: 1,
              },
              path: 'secret-provider-path',
            },
          }),
        ]}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /provider_diagnostic/ }));
    expect(screen.getByText(/7 thinking blocks dropped/)).toBeInTheDocument();
    expect(screen.getByText(/2 removed by context summary/)).toBeInTheDocument();
    expect(screen.getByText(/1 prefix mismatch/)).toBeInTheDocument();
    expect(screen.getByText(/1 organization mismatch/)).toBeInTheDocument();
    expect(screen.getByText(/1 end-user mismatch/)).toBeInTheDocument();
    expect(screen.getByText(/1 other reason/)).toBeInTheDocument();
    expect(screen.queryByText(/secret-provider-path/)).not.toBeInTheDocument();
  });

  it('expand-all opens every row simultaneously', async () => {
    // Prompt now lives on agent_call_start (request side), not _end.
    const events = [
      makeEvent({ step: 0, type: 'agent_call_start', data: { prompt: 'first prompt', turn: 1 } }),
      makeEvent({ step: 1, type: 'agent_call_start', data: { prompt: 'second prompt', turn: 1 } }),
    ];
    render(<TraceEventList events={events} />);
    const user = userEvent.setup();

    // Collapsed by default — the body content isn't in the DOM.
    expect(screen.queryByText(/first prompt/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /expand/i }));

    // Both bodies now rendered. Prompt TextBlocks open by default, so the
    // prompt text itself should be visible once the row is expanded.
    expect(screen.getByText('first prompt')).toBeInTheDocument();
    expect(screen.getByText('second prompt')).toBeInTheDocument();
  });

  it('toggles a single row independently via click', async () => {
    const event = makeEvent({
      step: 0,
      type: 'agent_call_start',
      data: { prompt: 'solo prompt', turn: 1 },
    });
    render(<TraceEventList events={[event]} />);
    const user = userEvent.setup();

    const row = screen.getByText('#0').closest('button');
    expect(row).not.toBeNull();

    expect(screen.queryByText('solo prompt')).not.toBeInTheDocument();
    await user.click(row!);
    expect(screen.getByText('solo prompt')).toBeInTheDocument();
    await user.click(row!);
    expect(screen.queryByText('solo prompt')).not.toBeInTheDocument();
  });

  it('renders nothing but an empty list when events is empty', () => {
    const { container } = render(<TraceEventList events={[]} />);
    expect(screen.getByText('0 events')).toBeInTheDocument();
    // No toolbar (guarded by events.length > 0).
    expect(screen.queryByRole('button', { name: /expand/i })).not.toBeInTheDocument();
    // No rows.
    expect(within(container).queryByText(/^#\d/)).not.toBeInTheDocument();
  });

  it('renders v2 terminal status and failure phase details', async () => {
    const event = makeEvent({
      type: 'tool_call_end',
      tool: 'lookup',
      callId: 'call-1',
      duration: 4,
      data: {
        args: { id: 1 },
        outcome: {
          status: 'failed',
          failure: {
            phase: 'projection',
            kind: 'output',
            disposition: 'abort',
            error: { name: 'Error', message: 'projection failed' },
            result: { id: 1 },
          },
        },
      },
    });
    render(<TraceEventList events={[event]} />);

    expect(screen.getByText('failed')).toBeInTheDocument();
    await userEvent.click(screen.getByText('#0').closest('button')!);
    expect(screen.getByText(/projection · output · abort/)).toBeInTheDocument();
    expect(screen.getByText(/Error: projection failed/)).toBeInTheDocument();
    expect(screen.getByText('Result before failure')).toBeInTheDocument();
    expect(screen.getAllByText('"id"')).toHaveLength(2);
  });

  it.each([
    ['approval', 'infrastructure', 'abort'],
    ['before_hook', 'tool_failure', 'continue'],
    ['before_hook', 'unexpected', 'abort'],
    ['handler', 'tool_failure', 'continue'],
    ['handler', 'mcp_error', 'continue'],
    ['handler', 'unexpected', 'abort'],
    ['after_hook', 'tool_failure', 'continue'],
    ['after_hook', 'unexpected', 'abort'],
    ['projection', 'output', 'abort'],
    ['serialization', 'output', 'abort'],
  ] as const)('renders the %s/%s/%s failure terminal', async (phase, kind, disposition) => {
    const retainsResult =
      phase === 'after_hook' || phase === 'projection' || phase === 'serialization';
    const event = makeEvent({
      type: 'tool_call_end',
      tool: 'lookup',
      callId: `failed-${phase}-${kind}`,
      duration: 4,
      data: {
        args: {},
        outcome: {
          status: 'failed',
          failure: {
            phase,
            kind,
            disposition,
            ...(phase === 'handler' ? { attempts: 2 } : {}),
            ...(retainsResult ? { result: { retained: true } } : {}),
            error: { name: 'Error', message: `${phase} failed` },
          },
        },
      },
    });

    render(<TraceEventList events={[event]} />);
    expect(screen.getByText('failed')).toBeInTheDocument();
    await userEvent.click(screen.getByText('#0').closest('button')!);
    expect(screen.getByText(`${phase} · ${kind} · ${disposition}`)).toBeInTheDocument();
    expect(screen.getByText(`Error: ${phase} failed`)).toBeInTheDocument();
    if (retainsResult) expect(screen.getByText('Result before failure')).toBeInTheDocument();
  });

  it.each([
    ['approval', false],
    ['before_hook', false],
    ['handler', false],
    ['after_handler', true],
    ['after_hook', true],
    ['projection', true],
    ['serialization', true],
  ] as const)('renders the %s cancellation terminal', async (phase, retainsResult) => {
    const event = makeEvent({
      type: 'tool_call_end',
      tool: 'lookup',
      callId: `cancelled-${phase}`,
      duration: 4,
      data: {
        args: {},
        outcome: {
          status: 'cancelled',
          cancellation: {
            phase,
            reason: 'operator stopped the call',
            ...(retainsResult ? { result: { retained: true } } : {}),
          },
        },
      },
    });

    render(<TraceEventList events={[event]} />);
    expect(screen.getByText('cancelled')).toBeInTheDocument();
    await userEvent.click(screen.getByText('#0').closest('button')!);
    expect(screen.getByText(phase)).toBeInTheDocument();
    expect(screen.getByText('operator stopped the call')).toBeInTheDocument();
    if (retainsResult) expect(screen.getByText('Result before cancellation')).toBeInTheDocument();
  });

  it('renders a denied terminal with its reason', async () => {
    const event = makeEvent({
      type: 'tool_call_end',
      tool: 'lookup',
      callId: 'denied-call',
      duration: 4,
      data: {
        args: {},
        outcome: { status: 'denied', reason: 'operator denied the call' },
      },
    });

    render(<TraceEventList events={[event]} />);
    expect(screen.getByText('denied')).toBeInTheDocument();
    await userEvent.click(screen.getByText('#0').closest('button')!);
    expect(screen.getByText('operator denied the call')).toBeInTheDocument();
  });

  it('labels unmatched v2 and legacy starts honestly after a trace completes', () => {
    const v2Start = makeEvent({
      step: 1,
      type: 'tool_call_start',
      tool: 'lookup',
      callId: 'v2-call',
      data: { args: {} },
    });
    const legacyStart = {
      ...v2Start,
      schemaVersion: undefined,
      step: 2,
      callId: 'legacy-call',
    } as unknown as AxlEvent;

    render(<TraceEventList events={[v2Start, legacyStart]} traceComplete />);

    expect(screen.getByText('incomplete trace')).toBeInTheDocument();
    expect(screen.getByText('legacy incomplete')).toBeInTheDocument();
  });

  it('does not pair legacy same-name calls when their call IDs differ', () => {
    const start = {
      ...makeEvent({
        type: 'tool_call_start',
        tool: 'lookup',
        callId: 'start-id',
        data: { args: {} },
      }),
      schemaVersion: undefined,
    } as unknown as AxlEvent;
    const end = {
      ...makeEvent({
        step: 1,
        type: 'tool_call_end',
        tool: 'lookup',
        callId: 'different-id',
        data: { args: {}, result: { ok: true }, callId: 'different-id' },
      }),
      schemaVersion: undefined,
    } as unknown as AxlEvent;

    render(<TraceEventList events={[start, end]} traceComplete />);

    expect(screen.getByText('legacy incomplete')).toBeInTheDocument();
  });

  it('labels unmatched starts incomplete when history is truncated', () => {
    const start = makeEvent({
      type: 'tool_call_start',
      tool: 'lookup',
      callId: 'truncated-call',
      data: { args: {} },
    });
    const truncated = makeEvent({
      step: 2,
      type: 'log',
      data: { event: 'events_truncated' },
    });

    render(<TraceEventList events={[start, truncated]} />);

    expect(screen.getByText('incomplete trace')).toBeInTheDocument();
  });

  it('renders a rejected request as a completed row with its reason', async () => {
    const event = makeEvent({
      type: 'tool_call_rejected',
      tool: 'missing',
      callId: 'call-rejected',
      data: { reason: 'unavailable', requestedTool: 'missing', availableTools: ['lookup'] },
    });
    render(<TraceEventList events={[event]} />);

    expect(screen.getByText('rejected')).toBeInTheDocument();
    await userEvent.click(screen.getByText('#0').closest('button')!);
    expect(screen.getByText('unavailable')).toBeInTheDocument();
    expect(screen.getByText('lookup')).toBeInTheDocument();
  });

  it.each([
    [
      'invalid_json',
      { reason: 'invalid_json', requestedTool: 'lookup', message: 'invalid JSON payload' },
      'invalid JSON payload',
    ],
    [
      'invalid_arguments',
      {
        reason: 'invalid_arguments',
        requestedTool: 'lookup',
        args: { id: 'wrong' },
        issues: [{ path: ['id'], code: 'invalid_type' }],
      },
      'invalid_type',
    ],
  ] as const)('renders the %s rejection details', async (_reason, data, detail) => {
    const event = makeEvent({
      type: 'tool_call_rejected',
      tool: 'lookup',
      callId: `rejected-${_reason}`,
      data,
    });

    const { container } = render(<TraceEventList events={[event]} />);
    expect(screen.getByText('rejected')).toBeInTheDocument();
    await userEvent.click(screen.getByText('#0').closest('button')!);
    expect(screen.getByText(_reason)).toBeInTheDocument();
    expect(container).toHaveTextContent(detail);
  });
});
