import type { ChatMessage, HandoffRecord } from './types.js';
import { clearSessionInput, prepareSessionInput, registerSessionInput } from './session-input.js';
import { withoutAnthropicThinking } from './compaction.js';
import type { StateStore } from './state/types.js';
import type { AxlRuntime } from './runtime.js';
import type { AxlStream } from './stream.js';
import type { EventStreamOptions } from './event-stream.js';

/** Options for configuring a session. */
export type SessionOptions = {
  /** History management options. */
  history?: {
    /** Maximum number of messages to keep in history. Older messages are trimmed (or summarized if summarize is true). */
    maxMessages?: number;
    /** When true and maxMessages is exceeded, summarize old messages instead of dropping them. Requires summaryModel to be set. Default: false. */
    summarize?: boolean;
    /** Model URI to use for summarization (e.g., 'openai-responses:gpt-6-luna'). Required when summarize is true. */
    summaryModel?: string;
  };
  /** Whether an identical current session input is sent to the model once. Default: true. */
  deduplicateInput?: boolean;
  /** Whether to persist session history to the state store. Default: true. */
  persist?: boolean;
};

/**
 * A stateful conversation session.
 * Persists message history across multiple interactions.
 *
 * **Concurrency contract:** `send`, `stream`, `end`, and `fork` are
 * serialized per session id within one runtime instance. Two
 * `runtime.session('x')` handles share the same lock (it lives on
 * `AxlRuntime`, not the `Session` instance). `history()` and
 * `handoffs()` bypass the lock and return the last persisted snapshot.
 *
 * **Across processes,** turns aren't queued: overlapping turns on one id both
 * run, and neither sees the other's reply. Saves don't overwrite each other on
 * a store with `updateSession`; the later one is appended. See
 * `docs/api-reference.md` → Sessions → Concurrency.
 */
/** What a turn needs at save time to tell whether another process wrote meanwhile. */
type TurnBase = {
  /** The stored history this turn started from, serialized, before any trimming. */
  storedJson: string;
  hadHistory: boolean;
  /** Where this turn's own messages start in its working history. */
  firstOwnMessage: number;
};

export class Session {
  private closed = false;
  private options: SessionOptions;

  constructor(
    private sessionId: string,
    private runtime: AxlRuntime,
    private store: StateStore,
    options?: SessionOptions,
  ) {
    this.options = options ?? {};
  }

  get id(): string {
    return this.sessionId;
  }

  async send(
    workflowName: string,
    input: unknown,
    options?: { signal?: AbortSignal; events?: EventStreamOptions },
  ): Promise<unknown> {
    if (this.closed) throw new Error('Session has been ended');
    // Fast-path: a pre-aborted signal short-circuits before we acquire the
    // per-session lock, so an aborted call never blocks other waiters.
    options?.signal?.throwIfAborted?.();
    return this.runtime._serializeSession(this.sessionId, () =>
      this.sendImpl(workflowName, input, options?.signal, options?.events),
    );
  }

  private async sendImpl(
    workflowName: string,
    input: unknown,
    signal: AbortSignal | undefined,
    events: EventStreamOptions | undefined,
  ): Promise<unknown> {
    const { history, metadata, base } = await this.prepareHistory(input);
    try {
      const result = await this.runtime.execute(workflowName, input, { metadata, signal, events });
      await this.commitHistory(history, base, result);
      return result;
    } finally {
      clearSessionInput(history);
    }
  }

  /** Read history + summary, apply maxMessages limit (with optional
   *  summarization), and push the new user message. Returns the mutable
   *  `history` array (which `executeAgentCall` will append the assistant
   *  reply to in-place) and the `metadata` payload to forward to
   *  `runtime.execute()` / `runtime.stream()`. Shared by `sendImpl` and
   *  `streamImpl` so future fixes (e.g., to summarization wiring) land in
   *  one place. */
  private async prepareHistory(input: unknown): Promise<{
    history: ChatMessage[];
    metadata: Record<string, unknown>;
    base: TurnBase;
  }> {
    const preparedInput = prepareSessionInput(input);
    const history = await this.store.getSession(this.sessionId);
    const storedJson = JSON.stringify(history);
    const hadHistory = history.length > 0;
    let cachedSummary = (await this.store.getSessionMeta(this.sessionId, 'summaryCache')) as
      | string
      | null;

    // Apply maxMessages limit
    const maxMessages = this.options.history?.maxMessages;
    if (maxMessages && history.length > maxMessages) {
      if (this.options.history?.summarize) {
        const summaryModel = this.options.history?.summaryModel;
        if (!summaryModel) {
          throw new Error('SessionOptions.history.summaryModel is required when summarize is true');
        }
        const messagesToDrop = history.slice(0, history.length - maxMessages);
        // Fold the existing summary into the new one. This runs before any
        // workflow execution exists, so it emits no ask-scoped events, and the
        // thinking removal below is likewise not reported as a diagnostic.
        const summary = await this.runtime.summarizeMessages(
          messagesToDrop,
          summaryModel,
          cachedSummary ? { previousSummary: cachedSummary } : undefined,
        );
        // Summarizing is slow. If another instance saved meanwhile, it may have
        // summarized further and trimmed, and this older summary would erase
        // that: those messages would be in neither the history nor the summary.
        // This turn still uses it. The next turn summarizes from what's stored.
        const stored = JSON.stringify(await this.store.getSession(this.sessionId));
        if (stored === storedJson) {
          await this.store.saveSessionMeta(this.sessionId, 'summaryCache', summary);
        }
        // Update local reference so the workflow receives the fresh summary
        cachedSummary = summary;
      }
      const trimmed = history.slice(-maxMessages);
      history.length = 0;
      // Summarizing or dropping old turns rewrites the signed prefix for every
      // retained Anthropic thinking block. Keep other provider metadata.
      history.push(...trimmed.map(withoutAnthropicThinking));
    }

    const base: TurnBase = { storedJson, hadHistory, firstOwnMessage: history.length };
    const userMessage: ChatMessage = { role: 'user', content: preparedInput.content };
    history.push(userMessage);
    if (this.options.deduplicateInput !== false && preparedInput.normalizedInput !== undefined) {
      registerSessionInput(history, userMessage, preparedInput.normalizedInput);
    }

    const metadata: Record<string, unknown> = {
      sessionId: this.sessionId,
      sessionHistory: history,
      ...(cachedSummary ? { summaryCache: cachedSummary } : {}),
      // An opted-out session must leave nothing at rest, including the
      // agent-scoped ask-summary records the runtime would otherwise cache.
      ...(this.options.persist === false ? { sessionPersist: false } : {}),
    };
    return { history, metadata, base };
  }

  /** Push the assistant reply (if `executeAgentCall` didn't already) and
   *  persist. Shared by `sendImpl` and `streamImpl`. The fallback assistant
   *  push has no agent context and so leaves `agent` undefined — see the
   *  `ChatMessage.agent` field doc. */
  private async commitHistory(
    history: ChatMessage[],
    base: TurnBase,
    result: unknown,
  ): Promise<void> {
    // executeAgentCall may have already pushed the assistant message (with
    // providerMetadata for Gemini thought signatures etc.). Only add one if needed.
    const lastMsg = history[history.length - 1];
    if (!(lastMsg && lastMsg.role === 'assistant')) {
      history.push({
        role: 'assistant',
        content: typeof result === 'string' ? result : JSON.stringify(result),
      });
    }

    if (this.options.persist === false) return;
    if (!this.store.updateSession) {
      await this.store.saveSession(this.sessionId, history);
      return;
    }

    let outcome = 'saved' as 'saved' | 'merged' | 'discarded';
    await this.store.updateSession(this.sessionId, (current) => {
      if (current === null) {
        // Ended elsewhere during this turn (or expired). A first turn has
        // nothing to tell that from, so it saves.
        outcome = base.hadHistory ? 'discarded' : 'saved';
        return base.hadHistory ? null : history;
      }
      if (JSON.stringify(current) === base.storedJson) {
        outcome = 'saved';
        return history;
      }
      // Another process saved during this turn, so only this turn's messages
      // are added to what it wrote. Trimming and summarizing wait for the next
      // turn: doing them here would drop messages from the summary. The
      // messages before these changed, which invalidates signed thinking.
      outcome = 'merged';
      return [...current, ...history.slice(base.firstOwnMessage).map(withoutAnthropicThinking)];
    });

    if (outcome === 'merged') this.notify('session_turns_merged');
    else if (outcome === 'discarded') this.notify('session_turn_discarded');
  }

  /** The turn is already saved, so a listener that throws can't be allowed to fail it. */
  private notify(event: 'session_turns_merged' | 'session_turn_discarded'): void {
    try {
      this.runtime.emit(event, { sessionId: this.sessionId });
    } catch (err) {
      console.error(
        `[axl] A ${event} listener failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async stream(
    workflowName: string,
    input: unknown,
    options?: { signal?: AbortSignal; events?: EventStreamOptions },
  ): Promise<AxlStream> {
    if (this.closed) throw new Error('Session has been ended');
    options?.signal?.throwIfAborted?.();

    // The serializer holds the lock until the stream settles and, on success,
    // its turn is saved, so the next caller sees the saved history. `streamReady` resolves once the AxlStream object
    // is constructed, so callers don't have to wait for the stream to finish.
    let resolveReady!: (s: AxlStream) => void;
    let rejectReady!: (e: unknown) => void;
    const streamReady = new Promise<AxlStream>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    // Don't await — the serializer call blocks until the stream completes,
    // which is what we want for the lock chain (the next caller queues
    // behind it). Failures during prep are surfaced via `rejectReady`,
    // which is what the caller awaits. The serializer's promise must be
    // caught here to suppress an unhandled rejection on the runtime side
    // — the chain itself is error-swallowed (see `_serializeSession`),
    // but `ours` (the value returned from `_serializeSession`) carries
    // the rejection through.
    void this.runtime
      ._serializeSession(this.sessionId, () =>
        this.streamImpl(
          workflowName,
          input,
          resolveReady,
          rejectReady,
          options?.signal,
          options?.events,
        ),
      )
      .catch(() => {
        /* surfaced via rejectReady */
      });

    return streamReady;
  }

  private async streamImpl(
    workflowName: string,
    input: unknown,
    resolveReady: (s: AxlStream) => void,
    rejectReady: (e: unknown) => void,
    signal: AbortSignal | undefined,
    events: EventStreamOptions | undefined,
  ): Promise<void> {
    let history: ChatMessage[] | undefined;
    let axlStream: AxlStream;
    try {
      const prepared = await this.prepareHistory(input);
      const turnHistory = prepared.history;
      history = turnHistory;
      axlStream = this.runtime.stream(workflowName, input, {
        metadata: prepared.metadata,
        signal,
        events,
      });
      // Save before `stream.promise` resolves, as `send()` does before it
      // returns. Callers that order turns across instances release their own
      // lock on the promise, and the next instance reads the store. Only a
      // finished stream saves; an errored one has no result to commit.
      axlStream._beforeResolve((result) =>
        this.commitHistory(turnHistory, prepared.base, result).catch((err) =>
          this.reportLostTurn(err),
        ),
      );
    } catch (err) {
      if (history) clearSessionInput(history);
      rejectReady(err);
      throw err;
    }

    // Hand the stream to the caller now. The lock is held until the stream
    // settles below, so the next session call queues behind it.
    resolveReady(axlStream);

    try {
      // Resolves after the save; rejects on `error`, which we don't rethrow.
      await axlStream.promise.catch(() => undefined);
    } finally {
      clearSessionInput(history);
    }
  }

  /** The stream's result is already delivered, so a failed save is reported
   *  rather than thrown. */
  private reportLostTurn(err: unknown): void {
    const error = err instanceof Error ? err.message : String(err);
    try {
      this.runtime.emit('error', {
        type: 'session_history_save_failed',
        sessionId: this.sessionId,
        error,
      });
    } catch {
      // emit('error') throws with no listener, so this log is all that
      // records the lost turn.
      console.error(
        `[axl] Failed to save session history for sessionId=${this.sessionId}: ${error}`,
      );
    }
  }

  async history(): Promise<ChatMessage[]> {
    return this.store.getSession(this.sessionId);
  }

  /** Get the handoff history for this session. */
  async handoffs(): Promise<HandoffRecord[]> {
    return (
      ((await this.store.getSessionMeta(this.sessionId, 'handoffHistory')) as HandoffRecord[]) ?? []
    );
  }

  async end(): Promise<void> {
    // Mark closed *before* the lock so concurrent send()/stream() calls
    // that haven't yet acquired the lock fail fast at their `if (closed)`
    // check. The lock acquisition still serializes the actual delete
    // against any in-flight save.
    this.closed = true;
    return this.runtime._serializeSession(this.sessionId, async () => {
      if (this.options.persist !== false) {
        await this.store.deleteSession(this.sessionId);
      }
    });
  }

  async fork(newId: string, options?: { overwrite?: boolean }): Promise<Session> {
    if (newId === this.sessionId) {
      throw new Error(`Session.fork: newId must differ from source id (${this.sessionId})`);
    }
    // Acquire BOTH the source and target locks. Source so we read a
    // committed snapshot (not torn vs an in-flight send); target so the
    // writes to `newId` don't race a concurrent `runtime.session(newId)`
    // operation. Acquired in lexicographic order to make crossed forks
    // (A→B and B→A concurrent) deadlock-free.
    const [first, second] = [this.sessionId, newId].sort();
    return this.runtime._serializeSession(first, () =>
      this.runtime._serializeSession(second, async () => {
        // Refuse to clobber an existing target unless the caller opted in.
        // This prevents accidental data loss when a fork is fired into a
        // session id that's already in use.
        if (!options?.overwrite) {
          const existing = await this.store.getSession(newId);
          if (existing.length > 0) {
            throw new Error(
              `Session.fork: target id "${newId}" already has history. ` +
                `Pass { overwrite: true } to replace it, or choose a different id.`,
            );
          }
        }

        const history = await this.store.getSession(this.sessionId);
        const forked = new Session(newId, this.runtime, this.store, this.options);
        await this.store.saveSession(newId, [...history]);

        // Copy session metadata (e.g. summaryCache, handoffHistory) to the forked session
        const summaryCache = await this.store.getSessionMeta(this.sessionId, 'summaryCache');
        if (summaryCache !== null) {
          await this.store.saveSessionMeta(newId, 'summaryCache', summaryCache);
        }

        // Per-agent ask summaries (`askSummary:<agent>`) are not copied:
        // StateStore cannot enumerate metadata keys, so the fork's first
        // over-budget ask regenerates its summary from the copied history.

        const handoffHistory = await this.store.getSessionMeta(this.sessionId, 'handoffHistory');
        if (handoffHistory !== null) {
          await this.store.saveSessionMeta(newId, 'handoffHistory', handoffHistory);
        }

        // Copy session-scoped key-value memory. Vector embeddings (when
        // `remember(..., {embed: true})`) are NOT copied — re-embed on
        // the fork if you need semantic recall there. All built-in stores
        // implement these methods; custom stores that don't will silently
        // skip the copy (and emit a one-shot warning via MemoryManager
        // the first time their store is used for `ctx.remember`).
        if (this.store.getAllMemory && this.store.saveMemory) {
          const sourceScope = `session:${this.sessionId}`;
          const targetScope = `session:${newId}`;
          const entries = await this.store.getAllMemory(sourceScope);
          for (const { key, value } of entries) {
            await this.store.saveMemory(targetScope, key, value);
          }
        }

        return forked;
      }),
    );
  }
}
