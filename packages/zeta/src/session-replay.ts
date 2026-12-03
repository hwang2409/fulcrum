import type { RunEvent } from "@fulcrum/core";
import { servedTurnOutcome } from "./adapter.js";
import { backfillBackwardHistory, type BackwardHistoryPage } from "./backward-history.js";
import type { SessionLease, SessionStore } from "./client.js";
import { call, deliver } from "./host.js";
import { parseJoinStatus, type EventParams, type HistoryValidator, type JoinStatus, type SessionReplayJoinResult } from "./wire.js";

export type ReplayJoinState =
  | { phase: "joining"; attempt: number }
  | { phase: "joined"; streamId: string }
  | { phase: "rejoining"; attempt: number }
  | { phase: "failed"; message: string; retryable: true }
  | { phase: "suspended" };
export type ReplayHistoryState =
  | { phase: "loading"; messages: number }
  | { phase: "complete"; messages: number }
  | { phase: "incomplete"; messages: number; reason: "timeout" | "rpc_error" | "stale_limit" };
export type SessionReplayState = {
  readonly replay: ReplayJoinState;
  readonly history: ReplayHistoryState;
  readonly approvals: { readonly incomplete: "server_truncated" | null };
};
export interface SessionReplayLease extends SessionLease {
  /** Changes, and notifies `subscribeReplay`, only when the join phase, history, or approval completeness changes. */
  readonly state: SessionReplayState;
  /** The joined stream's newest applied sequence number. A plain read: live frames advance it without a notification. */
  readonly lastSeq: number;
  subscribeReplay(listener: () => void): () => void;
  retry(): void;
  retryHistory(): void;
  suspend(): void;
}
export type ReplayMode = "legacy" | "sequenced";
export class ReplayOwnershipError extends Error {
  readonly name = "ReplayOwnershipError";
  constructor(readonly kind: "session_owned_by_other_mode") { super("session is owned by another replay mode"); }
}
export class SessionReplayError extends Error {
  readonly name = "SessionReplayError";
  constructor(readonly kind: "invalid_response", message = "session replay response is invalid") { super(message); }
}

/**
 * Steps of the client's store cache: create an empty store, start a legacy replay, install a replay's store with
 * `holders` view holders, release one holder, or evict the session.
 */
export type StoreStep =
  | { readonly kind: "create" | "replay" | "evict" }
  | { readonly kind: "install"; readonly store: SessionStore; readonly holders: number }
  | { readonly kind: "release"; readonly store: SessionStore };
type Request = (method: string, params: Record<string, unknown>, options: { signal: AbortSignal; timeoutMs: number }) => Promise<unknown>;
type Load = (signal: AbortSignal) => Promise<RunEvent[]>;
type Recovery = { canceled: boolean; controller?: AbortController; timer?: ReturnType<typeof setTimeout>; wake?: () => void };
type LegacyLoad = { ended: boolean };
/** One legacy generation: its loader, its quarantine, and its pending load or recovery. */
type Legacy = {
  readonly load: Load;
  quarantined: boolean;
  revision: number;
  loading?: LegacyLoad;
  loadController?: AbortController;
  recovery?: Recovery;
};
type Owner = {
  readonly session: string;
  readonly mode: ReplayMode;
  interaction?: boolean;
  generation: number;
  leases: number;
  store?: SessionStore;
  legacy?: Legacy;
  controller?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  wake?: () => void;
  /** The applied frontier in sequenced mode. */
  lastSeq: number;
  /** Automatic rejoins spent without progress; explicit retries get a fresh budget. */
  rejoinCycles: number;
  joining: boolean;
  suspended: boolean;
  released: boolean;
  buffer: EventParams[];
  retainedApprovalEnds: Map<string, RunEvent>;
  openApprovals: Set<string>;
  state: SessionReplayState;
  listeners: Set<() => void>;
  navigationCleanup?: () => void;
};

// Join retries and legacy store recovery share one schedule: 15.5 s of waiting over six attempts.
const RETRY_DELAYS = [0, 500, 1_000, 2_000, 4_000, 8_000] as const;
// Automatic rejoins that cannot make progress (a stale older page, an unreadable live payload) share one budget.
const REJOIN_LIMIT = 3;
class StreamEndLimit extends Error {
  constructor() { super("replay stream kept ending before a load could commit"); }
}
const PAGE_TIMEOUT_MS = 15_000;
const JOIN_FAILED = { phase: "failed", message: "could not join live updates", retryable: true } as const;
const rpcCode = (error: unknown, code: string) => {
  const rpc = error as { code?: unknown; data?: { code?: unknown } } | null;
  return rpc?.code === -32009 && rpc.data?.code === code;
};
const abortError = () => Object.assign(new Error("request aborted"), { name: "AbortError" });
const isAbort = (error: unknown) => (error as { name?: unknown } | null)?.name === "AbortError";
const safeInteger = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && (value as number) >= minimum;
const validator = (value: unknown): value is HistoryValidator => {
  const row = value as Record<string, unknown> | null;
  return Boolean(row && !Array.isArray(row) && safeInteger(row.end) && (row.entry_id === null || typeof row.entry_id === "string"));
};
const parseJoin = (value: unknown): SessionReplayJoinResult => {
  const row = value as Record<string, unknown> | null;
  const replay = row?.replay as Record<string, unknown> | null;
  const status = parseJoinStatus(row?.status);
  if (!row || Array.isArray(row) || !Array.isArray(row.messages) ||
      (row.next_before !== null && !safeInteger(row.next_before)) || !validator(row.history_validator) ||
      !replay || Array.isArray(replay) || typeof replay.stream_id !== "string" || replay.stream_id.length === 0 ||
      !safeInteger(replay.history_seq) || !status || typeof status.pending_approvals_truncated !== "boolean")
    throw new SessionReplayError("invalid_response");
  return { messages: row.messages, next_before: row.next_before as number | null, history_validator: row.history_validator,
    replay: { stream_id: replay.stream_id, history_seq: replay.history_seq },
    status: status as JoinStatus & { pending_approvals_truncated: boolean } };
};
// The joined page's newest served_turn_end names the idle snapshot's outcome, when it ends the turn this client last saw.
const newestServedTurn = (rows: readonly unknown[]) => {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index] as { event?: unknown; data?: { turn_id?: unknown } } | null;
    if (row?.event === "served_turn_end") return typeof row.data?.turn_id === "string" ? row.data.turn_id : undefined;
  }
};
const statusEvent = (status: JoinStatus, rows: readonly unknown[], knownTurn: string | undefined): RunEvent => {
  if (status.state !== "idle") return { type: "run_start" };
  const turn = knownTurn ?? newestServedTurn(rows);
  const outcome = turn === undefined ? undefined : servedTurnOutcome(rows, turn);
  return outcome ? { type: "run_end", outcome } : { type: "run_end" };
};
type ApprovalRequestEvent = Extract<RunEvent, { type: "approval_request" }>;
const baselineApproval = (approval: JoinStatus["pending_approvals"][number]): ApprovalRequestEvent => ({
  type: "approval_request", request_id: approval.request_id, tool_call: approval.tool_call, delegated: approval.delegated,
  ...(approval.resolution_pending ? { state: "resolving" as const } : {}),
});

/**
 * The one replay authority per session. Legacy `replay` and sequenced `openSessionReplay` acquire the same owner, so
 * only one mode and one generation can write a session's replay store; every async step checks its generation.
 */
export function createReplayRegistry(deps: {
  readonly request: Request;
  readonly makeStore: (session: string) => SessionStore;
  /** The client's one store-cache owner; every store and delivery-identity change goes through it. */
  readonly storeStep: (session: string, step: StoreStep) => SessionStore | undefined;
  readonly servedTurn: (session: string) => string | undefined;
  readonly adaptHistory: (rows: readonly unknown[]) => RunEvent[];
  readonly adaptEvent: (params: EventParams) => RunEvent[];
  readonly stampEvent: (event: RunEvent, session: string) => RunEvent;
  readonly protocolViolation: (message: string) => void;
}) {
  const owners = new Map<string, Owner>();
  type ReplaySlot = { owner: Owner; streamId?: string };
  let slot: ReplaySlot | undefined;
  let closed = false;

  const active = (owner: Owner, generation: number) => !closed && !owner.released && owners.get(owner.session) === owner && owner.generation === generation;
  const publish = (owner: Owner, generation: number, state: SessionReplayState) => {
    if (!active(owner, generation)) return;
    owner.state = state;
    deliver(owner.listeners, undefined);
  };
  const cancelRecovery = (legacy: Legacy) => {
    const recovery = legacy.recovery;
    if (!recovery) return;
    recovery.canceled = true;
    recovery.controller?.abort();
    if (recovery.timer) clearTimeout(recovery.timer);
    recovery.wake?.();
    legacy.recovery = undefined;
  };
  const cancel = (owner: Owner) => {
    owner.controller?.abort();
    owner.controller = undefined;
    if (owner.timer) clearTimeout(owner.timer);
    owner.timer = undefined;
    owner.wake?.();
    owner.wake = undefined;
    owner.joining = false;
    retireSlot(owner);
    owner.buffer = [];
    owner.retainedApprovalEnds.clear();
    owner.openApprovals.clear();
    if (owner.legacy) {
      owner.legacy.loadController?.abort();
      owner.legacy.loadController = undefined;
      cancelRecovery(owner.legacy);
    }
  };
  const acquire = (session: string, mode: ReplayMode) => {
    const existing = owners.get(session);
    if (existing && existing.mode !== mode) throw new ReplayOwnershipError("session_owned_by_other_mode");
    if (existing) {
      cancel(existing);
      existing.generation++;
      existing.suspended = false;
      return existing;
    }
    const owner: Owner = {
      session, mode, generation: 1, leases: 0, lastSeq: 0, rejoinCycles: 0, joining: false, suspended: false, released: false,
      buffer: [], retainedApprovalEnds: new Map(), openApprovals: new Set(), listeners: new Set(),
      state: { replay: { phase: "joining", attempt: 1 }, history: { phase: "loading", messages: 0 }, approvals: { incomplete: null } },
    };
    owners.set(session, owner);
    return owner;
  };
  const detach = (owner: Owner) => {
    cancel(owner);
    owner.navigationCleanup?.();
    owner.navigationCleanup = undefined;
    owner.released = true;
    owners.delete(owner.session);
  };
  /** Drops one lease; the last one releases the owner unless another owner has replaced it. */
  const releaseLease = (owner: Owner) => {
    owner.leases = Math.max(0, owner.leases - 1);
    if (owner.leases === 0 && owners.get(owner.session) === owner) detach(owner);
  };
  const suspend = (owner: Owner) => {
    const generation = owner.generation;
    cancel(owner);
    owner.suspended = true;
    publish(owner, generation, { ...owner.state, replay: { phase: "suspended" } });
  };
  const transferSlot = (owner?: Owner) => {
    const previous = slot?.owner;
    const next: ReplaySlot | undefined = owner && { owner };
    slot = next;
    if (previous?.mode === "sequenced" && previous !== owner) suspend(previous);
    return next;
  };
  const retireSlot = (owner: Owner) => {
    if (slot?.owner === owner) slot = undefined;
  };
  const wait = (owner: Owner, generation: number, delay: number) => new Promise<void>((resolve) => {
    if (!delay || !active(owner, generation)) return resolve();
    owner.wake = resolve;
    owner.timer = setTimeout(() => { owner.timer = undefined; owner.wake = undefined; resolve(); }, delay);
  });
  const violation = (message: string) => call(() => deps.protocolViolation(message));

  // Legacy mode: `replay`, `replayRevision`, `finishReplay`, and store recovery for one generation.
  const beginLegacyLoad = (legacy: Legacy, signal: AbortSignal) => {
    legacy.loading = { ended: false };
    return legacy.load(signal); // host code: outside; README row "load(signal)"
  };
  const retryEndedLoad = (owner: Owner, legacy: Legacy) => {
    const ended = legacy.loading?.ended;
    legacy.loading = undefined;
    if (!ended || slot?.owner !== owner) return false;
    // A matching end during history loading invalidates that snapshot. Keep the current store and try again.
    if (owner.rejoinCycles >= REJOIN_LIMIT) throw new StreamEndLimit();
    owner.rejoinCycles++;
    return true;
  };
  const beginJoinRequest = (session: string | undefined, signal: AbortSignal | undefined) => {
    const owner = session === undefined ? undefined : owners.get(session);
    // The sequenced owner reserved the slot before beginning its own join. Other joins retire it now, before send.
    if (signal && owner?.mode === "sequenced" && slot?.owner === owner && owner.controller?.signal === signal) return;
    const attempt = owner?.legacy?.loading;
    const requested = transferSlot(attempt ? owner : undefined);
    if (!requested || !attempt) return;
    return (result: unknown) => {
      if (slot !== requested || requested.owner.legacy?.loading !== attempt) return;
      const streamId = (result as { replay?: { stream_id?: unknown } } | null)?.replay?.stream_id;
      if (typeof streamId !== "string" || !streamId) return;
      requested.streamId = streamId;
      attempt.ended = false;
    };
  };
  const replayLegacy = async (session: string, load: Load, keepQuarantined = false): Promise<SessionLease> => {
    const owner = acquire(session, "legacy");
    deps.storeStep(session, { kind: "replay" });
    owner.leases++;
    const generation = owner.generation;
    const controller = new AbortController();
    const legacy: Legacy = { load, quarantined: true, revision: 0, loadController: controller };
    owner.legacy = legacy;
    owner.rejoinCycles = 0;
    try {
      let history: RunEvent[];
      do {
        history = await beginLegacyLoad(legacy, controller.signal);
        if (controller.signal.aborted || !active(owner, generation)) throw abortError();
      } while (retryEndedLoad(owner, legacy));
      owner.rejoinCycles = 0;
      const store = deps.makeStore(session);
      owner.store = store;
      // The store shown so far stays until now; the install disposes it once no view holds it.
      deps.storeStep(session, { kind: "install", store, holders: 1 });
      let released = false;
      const lease = { store, release() {
        if (released) return;
        released = true;
        deps.storeStep(session, { kind: "release", store });
        releaseLease(owner);
      } };
      for (const event of history) call(() => store.dispatch(event));
      if (!keepQuarantined) endQuarantine(legacy);
      return lease;
    } catch (error) {
      if (owner.legacy === legacy) {
        retireSlot(owner);
        owner.legacy = undefined;
      }
      releaseLease(owner);
      throw error;
    }
  };
  const endQuarantine = (legacy: Legacy) => {
    legacy.quarantined = false;
    legacy.revision = 0;
    legacy.loadController = undefined;
  };
  const legacyOf = (session: string) => {
    const owner = owners.get(session);
    return owner?.mode === "legacy" ? owner.legacy : undefined;
  };
  const waitForRecovery = (recovery: Recovery, delay: number) => new Promise<void>((resolve) => {
    recovery.wake = resolve;
    recovery.timer = setTimeout(resolve, delay);
  });
  const recoverLegacy = async (owner: Owner, legacy: Legacy, target: SessionStore, automatic = false) => {
    cancelRecovery(legacy);
    const recovery: Recovery = { canceled: false };
    legacy.recovery = recovery;
    legacy.quarantined = true;
    if (!automatic) owner.rejoinCycles = 0;
    let failure: unknown;
    try {
      for (const delay of RETRY_DELAYS) {
        if (delay) {
          await waitForRecovery(recovery, delay);
          recovery.wake = undefined;
          recovery.timer = undefined;
        }
        if (recovery.canceled || (automatic && slot?.owner !== owner)) return;
        try {
          const controller = new AbortController();
          recovery.controller = controller;
          let history: RunEvent[];
          do {
            // A value that cannot be iterated is a load failure here, not a listener error.
            history = [...await beginLegacyLoad(legacy, controller.signal)];
            if (recovery.canceled || owner.store !== target) return;
          } while (retryEndedLoad(owner, legacy));
          recovery.controller = undefined;
          owner.rejoinCycles = 0;
          call(() => target.resync(history));
          if (legacy.recovery === recovery) legacy.quarantined = false;
          return;
        } catch (error) {
          if (recovery.canceled) return;
          recovery.controller = undefined;
          legacy.loading = undefined;
          if (slot?.owner === owner) slot.streamId = undefined;
          failure = error;
          if (error instanceof StreamEndLimit) break;
        }
      }
      retireSlot(owner);
      if (owner.store === target) call(() => target.resyncFailed(failure));
      throw failure;
    } finally {
      recovery.controller?.abort();
      if (legacy.recovery === recovery) legacy.recovery = undefined;
    }
  };

  // Sequenced mode.
  const reconcilePage = (owner: Owner, rows: readonly unknown[]) => {
    const output: RunEvent[] = [];
    for (const event of deps.adaptHistory(rows)) {
      output.push(event);
      const retained = event.type === "approval_request" ? owner.retainedApprovalEnds.get(event.request_id) : undefined;
      if (event.type !== "approval_request" || !retained) continue;
      output.push(retained);
      owner.retainedApprovalEnds.delete(event.request_id);
    }
    return output;
  };
  const joinedEvents = (owner: Owner, result: SessionReplayJoinResult) => {
    const pageEvents = deps.adaptHistory(result.messages);
    const delivered = new Set(pageEvents.flatMap((event) => event.type === "user_message" && event.delivery_id ? [event.delivery_id] : []));
    const store = owner.store;
    const optimistic = store?.getOutline().flatMap(({ id }) => {
      const item = store.getItem(id);
      const event = item?.type === "user" ? item.event : undefined;
      return event?.type === "user_message" && event.intent && event.delivery_id && !delivered.has(event.delivery_id) ? [event] : [];
    }) ?? [];
    const baseline = result.status.pending_approvals.map(baselineApproval);
    const available = new Set(baseline.map((event) => event.request_id));
    const ended = new Set(pageEvents.flatMap((event) => event.type === "approval_end" ? [event.request_id] : []));
    const output: RunEvent[] = [statusEvent(result.status, result.messages, deps.servedTurn(owner.session)), ...baseline];
    for (const event of pageEvents) {
      if (event.type === "approval_request") available.add(event.request_id);
      if (event.type === "approval_end" && !available.has(event.request_id)) {
        owner.retainedApprovalEnds.set(event.request_id, event);
        continue;
      }
      output.push(event);
    }
    owner.openApprovals = new Set([...available].filter((id) => !ended.has(id)));
    output.push(...optimistic);
    return output;
  };
  const finishHistory = (owner: Owner, generation: number) => {
    if (!active(owner, generation)) return;
    if (owner.retainedApprovalEnds.size) violation("history completed with unmatched approval ends");
    owner.retainedApprovalEnds.clear();
    call(() => owner.store?.endHistory());
  };
  /** Installs a validated join: newest history, status baseline, and stream frontier in one store commit. */
  const commitJoin = (owner: Owner, generation: number, result: SessionReplayJoinResult, rejoinCycles: number, replacingEndedStream: boolean) => {
    const streamId = result.replay.stream_id;
    if (slot?.owner !== owner) return;
    slot.streamId = streamId;
    // An end already waiting for this reply means the replacement never became usable.
    const endedBeforeCommit = replacingEndedStream && owner.buffer.some((frame) => frame.event === "replay_stream_ended" && frame.stream_id === streamId);
    owner.rejoinCycles = replacingEndedStream && !endedBeforeCommit ? 0 : rejoinCycles;
    owner.lastSeq = result.replay.history_seq;
    const candidate = deps.makeStore(owner.session);
    call(() => candidate.beginHistory());
    call(() => candidate.resync(joinedEvents(owner, result)));
    owner.store = candidate;
    deps.storeStep(owner.session, { kind: "install", store: candidate, holders: 0 });
    const truncated = result.status.pending_approvals_truncated;
    if (truncated) violation("replay join reported truncated pending approvals");
    owner.joining = false;
    const messages = result.messages.length;
    publish(owner, generation, {
      replay: { phase: "joined", streamId },
      history: result.next_before === null ? { phase: "complete", messages } : { phase: "loading", messages },
      approvals: { incomplete: truncated ? "server_truncated" : null },
    });
    for (const frame of owner.buffer.splice(0)) route(frame);
    if (!active(owner, generation)) return;
    if (result.next_before === null) return finishHistory(owner, generation);
    void backfill(owner, generation, { messages: result.messages, nextBefore: result.next_before, validator: result.history_validator });
  };
  const startJoin = async (owner: Owner, rejoining: boolean, rejoinCycles = 0, replacingEndedStream = false): Promise<void> => {
    const generation = owner.generation;
    const current = () => active(owner, generation) && !owner.suspended && slot?.owner === owner;
    transferSlot(owner);
    owner.joining = true;
    for (let index = 0; index < RETRY_DELAYS.length; index++) {
      if (!current()) return;
      await wait(owner, generation, RETRY_DELAYS[index]!);
      if (!current()) return;
      publish(owner, generation, { ...owner.state, replay: { phase: rejoining ? "rejoining" : "joining", attempt: index + 1 } });
      if (!current()) return;
      const controller = new AbortController();
      owner.controller = controller;
      try {
        const method = owner.interaction ? "session_interaction_join" : "session_history_and_subscribe";
        const result = parseJoin(await deps.request(method, { session_id: owner.session }, { signal: controller.signal, timeoutMs: PAGE_TIMEOUT_MS }));
        if (!current() || controller.signal.aborted) return;
        owner.controller = undefined;
        return commitJoin(owner, generation, result, rejoinCycles, replacingEndedStream);
      } catch (error) {
        if (owner.controller === controller) owner.controller = undefined;
        if (!active(owner, generation) || controller.signal.aborted || isAbort(error)) return;
        if (rpcCode(error, "stale_event_sequence") && index + 1 < RETRY_DELAYS.length) continue;
        owner.joining = false;
        owner.buffer = [];
        retireSlot(owner);
        publish(owner, generation, { ...owner.state, replay: JOIN_FAILED });
        return;
      }
    }
  };
  const backfill = async (owner: Owner, generation: number, joinPage: BackwardHistoryPage) => {
    const controller = new AbortController();
    owner.controller = controller;
    let messages = joinPage.messages.length;
    try {
      await backfillBackwardHistory(joinPage, (cursor, signal) => deps.request("session_history", {
        session_id: owner.session,
        before: cursor.before,
        history_validator: cursor.historyValidator,
      }, { signal, timeoutMs: PAGE_TIMEOUT_MS }), {
        signal: controller.signal,
        onPage(page) {
          if (!active(owner, generation) || slot?.owner !== owner) return;
          const events = reconcilePage(owner, page.messages);
          call(() => owner.store?.prepend(events));
          messages += page.messages.length;
          publish(owner, generation, { ...owner.state, history: page.nextBefore === null ? { phase: "complete", messages } : { phase: "loading", messages } });
        },
      });
      finishHistory(owner, generation);
    } catch (error) {
      if (!active(owner, generation) || controller.signal.aborted || isAbort(error)) return;
      if (rpcCode(error, "stale_history_snapshot")) return rejoinOrStop(owner, generation, { phase: "incomplete", messages, reason: "stale_limit" });
      finishHistory(owner, generation);
      const timeout = (error as { name?: unknown } | null)?.name === "TimeoutError";
      publish(owner, generation, { ...owner.state, history: { phase: "incomplete", messages, reason: timeout ? "timeout" : "rpc_error" } });
    } finally {
      if (owner.controller === controller) owner.controller = undefined;
    }
  };
  /** Spends one rejoin from the budget, or, when it is spent, retires the stream so state and routing agree it stopped. */
  const rejoinOrStop = (owner: Owner, generation: number, history: ReplayHistoryState, replacingEndedStream = false) => {
    if (owner.rejoinCycles < REJOIN_LIMIT) return supersede(owner, owner.rejoinCycles + 1, false, replacingEndedStream);
    finishHistory(owner, generation);
    cancel(owner);
    const settledHistory = history.phase === "loading" ? { ...history, phase: "incomplete", reason: "stale_limit" } as const : history;
    publish(owner, generation, { replay: JOIN_FAILED, history: settledHistory, approvals: owner.state.approvals });
  };
  /** Starts a fresh atomic join in a new generation of the same owner; the committed store stays readable. */
  const supersede = (owner: Owner, rejoinCycles = 0, historyRetry = false, replacingEndedStream = false) => {
    cancel(owner);
    owner.generation++;
    owner.suspended = false;
    if (historyRetry) owner.state = { ...owner.state, history: { phase: "loading", messages: 0 } };
    void startJoin(owner, true, rejoinCycles, replacingEndedStream);
  };
  /** With `interaction`, join as a participant. Requires negotiated shared_session_interaction and the exact session id. */
  const openSessionReplay = async (session: string, options: { signal?: AbortSignal; interaction?: boolean } = {}): Promise<SessionReplayLease> => {
    if (options.signal?.aborted) throw abortError();
    const owner = acquire(session, "sequenced");
    owner.interaction = options.interaction;
    owner.navigationCleanup?.();
    if (options.signal) {
      const onAbort = () => { if (owners.get(session) === owner) suspend(owner); };
      options.signal.addEventListener("abort", onAbort, { once: true });
      owner.navigationCleanup = () => options.signal?.removeEventListener("abort", onAbort);
    }
    owner.leases++;
    await startJoin(owner, owner.store !== undefined);
    if (!owner.store) {
      owner.store = deps.makeStore(session);
      deps.storeStep(session, { kind: "install", store: owner.store, holders: 0 });
    }
    let released = false;
    const live = () => !released && active(owner, owner.generation);
    return {
      get store() { return owner.store!; },
      get state() { return owner.state; },
      get lastSeq() { return owner.lastSeq; },
      subscribeReplay(listener) { owner.listeners.add(listener); return () => owner.listeners.delete(listener); },
      retry() { if (live()) supersede(owner); },
      retryHistory() { if (live()) supersede(owner, 0, true); },
      suspend() { if (live()) suspend(owner); },
      release() {
        if (released) return;
        released = true;
        releaseLease(owner);
      },
    };
  };
  /** Drops tail approval events the owner already knows are closed, and records the rest. */
  const filterTailApprovals = (owner: Owner, events: readonly RunEvent[]) => events.filter((event) => {
    if (event.type === "approval_request") {
      if (owner.retainedApprovalEnds.has(event.request_id)) {
        violation(`approval request ${event.request_id} arrived after its retained end`);
        return false;
      }
      owner.openApprovals.add(event.request_id);
    }
    // Valid for either role: after a zeta restart a durable approval can be missing from the join baseline.
    if (event.type === "approval_end") return owner.openApprovals.delete(event.request_id);
    return true;
  });
  const routeSequenced = (owner: Owner, params: EventParams) => {
    if (slot?.owner !== owner) return;
    if (owner.joining) return void owner.buffer.push(params);
    const streamId = slot.streamId;
    if (streamId === undefined) return;
    if (owner.state.replay.phase !== "joined") return;
    if (typeof params.stream_id !== "string" || !safeInteger(params.seq, 1)) return supersede(owner);
    if (params.stream_id !== streamId || params.seq <= owner.lastSeq) return;
    if (params.seq !== owner.lastSeq + 1) return supersede(owner);
    const events = deps.adaptEvent(params).map((event) => deps.stampEvent(event, owner.session));
    // A frame the adapter cannot read leaves the store behind the stream: drop it and rejoin. A server that keeps sending
    // such frames (version skew) cannot make progress, so these rejoins spend the shared budget.
    if (events.some((event) => event.type === "error" && event.error.code === "adapter_invalid_payload")) {
      const history = owner.state.history;
      return rejoinOrStop(owner, owner.generation, history.phase === "loading" ? { phase: "incomplete", messages: history.messages, reason: "stale_limit" } : history);
    }
    const generation = owner.generation;
    let dispatched = true;
    for (const event of filterTailApprovals(owner, events))
      call(() => { try { owner.store?.dispatch(event); } catch (error) { dispatched = false; throw error; } });
    // A store failure can already have started a new generation through its recovery hook.
    if (!active(owner, generation) || slot?.owner !== owner || slot.streamId !== streamId) return;
    if (!dispatched) return supersede(owner);
    // Advancing the frontier is what counts the frame as applied, so it happens only after every event reduced. No
    // publish: a text delta changes the store, which batches its own notifications, not the replay state.
    owner.lastSeq = params.seq;
  };
  const endLegacyStream = (owner: Owner) => {
    const legacy = owner.legacy;
    if (!legacy) return;
    if (legacy.loading) legacy.loading.ended = true;
    else if (owner.store) {
      owner.rejoinCycles++;
      void recoverLegacy(owner, legacy, owner.store, true).catch(() => {});
    }
  };
  const routeStreamEnd = (params: EventParams) => {
    const owner = slot?.owner;
    if (!owner || owner.session !== params.session_id) return;
    // The sequenced join commits in a promise continuation. Match buffered ends once it knows the stream id.
    if (owner.joining) return void owner.buffer.push(params);
    if (slot?.streamId === undefined || slot.streamId !== params.stream_id) return;
    // Clear the stream, but leave the recovery intent until a newer join takes the slot.
    slot.streamId = undefined;
    if (owner.mode === "sequenced") rejoinOrStop(owner, owner.generation, owner.state.history, true);
    else endLegacyStream(owner);
  };
  /** Takes replay control frames and owned live frames; false leaves a live frame to ordinary routing. */
  const route = (params: EventParams) => {
    if (params.event === "replay_stream_ended") return routeStreamEnd(params), true;
    const owner = typeof params.session_id === "string" ? owners.get(params.session_id) : undefined;
    if (owner?.mode === "sequenced") return routeSequenced(owner, params), true;
    const legacy = owner?.legacy;
    if (!legacy?.quarantined) return false;
    legacy.revision++;
    return true;
  };

  return {
    openSessionReplay,
    route,
    beginJoinRequest,
    replay: replayLegacy,
    replayRevision: (session: string) => legacyOf(session)?.revision ?? 0,
    /** Opens live routing only if no event arrived after `revision` was captured. */
    finishReplay(session: string, revision: number) {
      const legacy = legacyOf(session);
      if (!legacy?.quarantined || legacy.revision !== revision) return false;
      endQuarantine(legacy);
      return true;
    },
    owned: (session: string) => owners.has(session),
    /** Recovers the owner of `store` by mode. Returns undefined when no owner holds that store. */
    recover(session: string, store?: SessionStore): Promise<void> | undefined {
      const owner = owners.get(session);
      if (!owner?.store || (store && owner.store !== store)) return undefined;
      if (owner.mode === "sequenced") return void supersede(owner), Promise.resolve();
      const legacy = owner.legacy;
      if (!legacy || (legacy.loading && !legacy.recovery)) return undefined;
      return recoverLegacy(owner, legacy, owner.store);
    },
    prepareEvict(session: string) {
      const owner = owners.get(session);
      if (!owner) return true;
      if (owner.mode === "sequenced") return false;
      detach(owner);
      return true;
    },
    close() {
      closed = true;
      for (const owner of owners.values()) cancel(owner), owner.navigationCleanup?.(), owner.listeners.clear();
      owners.clear();
      slot = undefined;
    },
  };
}
