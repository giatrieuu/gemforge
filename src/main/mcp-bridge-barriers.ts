/**
 * Durable Explicit Wait Barrier Sidecar (`state/mcp-bridge-barriers.json`) — TCASE B+ Minimal.
 *
 * Strictly subordinate to parent `state/mcp-bridge-calls.json` (Addendum 1):
 * - Admission -> Suspend write order: parent `admitted` (with pinned prior-batch keys) fsynced FIRST,
 *   sidecar `suspended` fsynced SECOND, HTTP 202 returned ONLY AFTER both durable boundaries land.
 * - Terminal Commit write order: parent `completed` fsynced FIRST (single terminal commit point),
 *   sidecar cleanup fsynced SECOND. Sidecar NEVER grants authority or resurrects a missing,
 *   mismatched, or terminal parent record.
 * - Boot recovery converts any persisted `delivery_intent` -> `delivery_unknown` (never auto-replay,
 *   never reverts to `result_ready` or `ready`).
 * - Shares the exact `32 MiB` / `10,000` call record capacity budget (including pinned prior-batch
 *   outputs and 1 MiB pending result reservation margin) and fails closed `503` when exhausted.
 * - Subscribe-then-recheck on existing `onSwarmChange` + `onSwarmEnd` + `onRunningToolChange` with
 *   one bounded `.unref()` deadline timer per active barrier (zero parallel scheduler, zero AI poll).
 */

import { createHash, randomUUID } from 'node:crypto';
import { readDurable, writeDurableNow } from './durable.js';
import {
  ackOfferableAgentMessages,
  agentInfoForOwnedConversation,
  evaluateCallerBarrierStatus,
  onSwarmChange,
  onSwarmEnd,
  peekOfferableAgentMessages,
  persistAgentAuthorityNow,
  persistCriticalSwarmNow,
  type BarrierEvaluationResult,
  type BarrierMode,
  type Caller
} from './agents.js';
import { onRunningToolChange } from './mcp/call-context.js';
import { approvalCardWaiting, onApprovalWaitChange } from './approval-wait.js';
import { logInfo, logWarn } from './logger.js';

export const MCP_BRIDGE_BARRIERS_STATE = 'mcp-bridge-barriers';
export const MCP_BRIDGE_BARRIERS_SCHEMA_VERSION = 1 as const;
export const MAX_ACTIVE_BARRIERS = 32;
export const DEFAULT_BARRIER_FAST_PATH_MS = 5_000;
export const DEFAULT_BARRIER_COALESCE_MS = 750;
export const MAX_BARRIER_TIMEOUT_MS = 30 * 60_000;

export type DurableBarrierPhase =
  | 'suspended'
  | 'result_ready'
  | 'delivery_intent'
  | 'delivery_unknown';

export interface BarrierDocumentProvenance {
  browserId: string;
  tab: number;
  documentId: string;
  navigationEpoch: number;
}

export interface BarrierSourceAssistantTurn {
  messageId: string | null;
  turnId: string | null;
  blocksSignature: string | null;
}

export interface BarrierWorkerGenerationRef {
  workerId: string;
  conversationId: string | null;
  commandId: string | null;
  assignmentSeq: number;
}

export interface BarrierDeliveryReceipt {
  deliveryAttemptId: string;
  intentAt: number;
  payloadSha256: string;
  document: BarrierDocumentProvenance;
  priorRowAnchorId?: string | null;
  acceptedUserMessageId?: string | null;
  confirmedAt?: number | null;
}

export interface BarrierAssembledResult {
  ok: boolean;
  wakeReason: string;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  /** Exact Prime inbox message IDs peeked into this result; consumed ONLY on `delivery_confirmed`. */
  peekedMessageIds: string[];
  assembledAt: number;
}

export interface DurableWaitBarrierRecord {
  /** Exact parent key `mcpBridgeCallKey(conversationId, callId)`. */
  key: string;
  barrierId: string;
  callId: string;
  agentCommandId: string;
  primeRunId: string;
  sessionId: string;
  conversationId: string;
  slotId: string | null;
  slotGeneration: number | null;
  document: BarrierDocumentProvenance;
  sourceAssistantTurn: BarrierSourceAssistantTurn;
  workerGenerations: Record<string, BarrierWorkerGenerationRef>;
  mode: BarrierMode;
  targets: string[];
  urgentPreempt: boolean;
  coalesceMs: number;
  phase: DurableBarrierPhase;
  createdAt: number;
  deadlineAt: number;
  updatedAt: number;
  /** Sibling completed call keys `[0..k-1]` in the same turn pinned against 120s compaction/pruning. */
  pinnedPriorBatchKeys: string[];
  prefixText?: string;
  prefixStructured?: Record<string, unknown>;
  resultPayload?: BarrierAssembledResult;
  deliveryReceipt?: BarrierDeliveryReceipt;
  unknownReason?: string;
  /** True ONLY when user explicitly closed/dismissed the Prime tab (never auto-reopen). */
  tabDeliberatelyClosed?: boolean;
  /** True when Chrome Memory Saver discarded the tab (safe to recover if user did not close). */
  tabDiscarded?: boolean;
}

export interface DurableWaitBarrierSnapshot {
  version: typeof MCP_BRIDGE_BARRIERS_SCHEMA_VERSION;
  savedAt: number;
  barriers: DurableWaitBarrierRecord[];
}

export interface BarrierRollbackQuiescenceStatus {
  quiescent: boolean;
  activeSuspended: number;
  pendingDeliveries: number;
  deliveryIntents: number;
  unknownOutcomes: number;
  pinnedPriorKeys: number;
  totalBarrierBytes: number;
}

export interface BarrierHostHooks {
  /** Returns count of active/admitted in-flight MCP bridge calls for a worker conversation. */
  inFlightBridgeCallsForConversation: (conversationId: string) => number;
  /** Notification-only wake hint (WebSocket /wake); NEVER grants delivery authority. */
  wakeBrowser: () => void;
  /** Checks whether a conversation's durable parent record is still `admitted`. */
  hasAdmittedParentRecord: (key: string) => boolean;
  /** Commits parent `mcp-bridge-calls.json` `completed` BEFORE sidecar cleanup (Addendum 1). */
  commitParentCompleted: (
    key: string,
    response: { status: number; body: Record<string, unknown> }
  ) => Promise<boolean>;
  /** Called right after a barrier transitions into `result_ready` or `delivery_unknown`. */
  onBarrierChanged?: (conversationId: string) => void;
}

const activeBarriers = new Map<string, DurableWaitBarrierRecord>();
const pinnedPriorKeyRefCount = new Map<string, number>();
const inFlightPriorKeyPins = new Map<string, string[]>();
const barrierWatchers = new Map<string, () => void>();
let hostHooks: BarrierHostHooks | null = null;
let durableWaitBarriersEnabled = true;
let barrierWriteChain: Promise<void> = Promise.resolve();

/** Test fault-injection seam for Addendum 1 cross-file crash-boundary testing. */
let writeFaultHookForTests: ((stage: string, snapshot: DurableWaitBarrierSnapshot) => Promise<void> | void) | null = null;

export function setBarrierHostHooks(hooks: BarrierHostHooks | null): void {
  hostHooks = hooks;
}

export function setBarrierWriteFaultHookForTests(
  hook: ((stage: string, snapshot: DurableWaitBarrierSnapshot) => Promise<void> | void) | null
): void {
  writeFaultHookForTests = hook;
}

export function isDurableWaitBarriersEnabled(): boolean {
  return durableWaitBarriersEnabled;
}

function addPinnedKeys(keys: readonly string[]): void {
  for (const key of keys) {
    pinnedPriorKeyRefCount.set(key, (pinnedPriorKeyRefCount.get(key) ?? 0) + 1);
  }
}

function removePinnedKeys(keys: readonly string[]): void {
  for (const key of keys) {
    const next = (pinnedPriorKeyRefCount.get(key) ?? 0) - 1;
    if (next <= 0) pinnedPriorKeyRefCount.delete(key);
    else pinnedPriorKeyRefCount.set(key, next);
  }
}

/**
 * Pins prior-batch completed sibling keys immediately on barrier-capable call admission
 * (before the fast-path wait begins) so TTL/soft-budget compaction cannot evict them prior to
 * `persistSuspendedBarrier`. Returns an idempotent release callback.
 */
export function pinInFlightPriorBatchKeys(ownerKey: string, priorKeys: readonly string[]): () => void {
  const uniqueKeys = [...new Set(priorKeys.filter((key): key is string => typeof key === 'string' && key.length > 0))];
  const existing = inFlightPriorKeyPins.get(ownerKey);
  if (existing) {
    removePinnedKeys(existing);
    inFlightPriorKeyPins.delete(ownerKey);
  }
  if (uniqueKeys.length === 0) {
    return () => undefined;
  }
  inFlightPriorKeyPins.set(ownerKey, uniqueKeys);
  addPinnedKeys(uniqueKeys);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = inFlightPriorKeyPins.get(ownerKey);
    if (current === uniqueKeys) {
      inFlightPriorKeyPins.delete(ownerKey);
      removePinnedKeys(uniqueKeys);
    }
  };
}

/** True if `key` is either an active barrier or a pinned prior-batch sibling of an active barrier. */
export function isMcpBridgeKeyPinnedByBarrier(key: string): boolean {
  return activeBarriers.has(key) || (pinnedPriorKeyRefCount.get(key) ?? 0) > 0;
}

export function activeBarrierCount(): number {
  return activeBarriers.size;
}

export function getBarrierByKey(key: string): DurableWaitBarrierRecord | null {
  return activeBarriers.get(key) ?? null;
}

export function getBarrierByParentKey(key: string): DurableWaitBarrierRecord | null {
  return activeBarriers.get(key) ?? null;
}

export function getBarrierById(barrierId: string): DurableWaitBarrierRecord | null {
  for (const barrier of activeBarriers.values()) {
    if (barrier.barrierId === barrierId) return barrier;
  }
  return null;
}

export function getBarrierForConversation(conversationId: string): DurableWaitBarrierRecord | null {
  for (const barrier of activeBarriers.values()) {
    if (barrier.conversationId === conversationId) return barrier;
  }
  return null;
}

export function listActiveBarriers(): DurableWaitBarrierRecord[] {
  return [...activeBarriers.values()].map(b => structuredClone(b));
}

export function snapshotBarriers(now = Date.now()): DurableWaitBarrierSnapshot {
  return {
    version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
    savedAt: now,
    barriers: [...activeBarriers.values()]
  };
}

function snapshotBarriersWithOverride(
  key: string,
  nextRecord: DurableWaitBarrierRecord,
  now = Date.now()
): DurableWaitBarrierSnapshot {
  const barriers: DurableWaitBarrierRecord[] = [];
  for (const [entryKey, entry] of activeBarriers.entries()) {
    barriers.push(entryKey === key ? nextRecord : entry);
  }
  return {
    version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
    savedAt: now,
    barriers
  };
}

export function estimatedBarrierSidecarBytes(): number {
  if (activeBarriers.size === 0) return 0;
  return Buffer.byteLength(JSON.stringify(snapshotBarriers()), 'utf8');
}

export function barrierRollbackQuiescenceStatus(): BarrierRollbackQuiescenceStatus {
  let activeSuspended = 0;
  let pendingDeliveries = 0;
  let deliveryIntents = 0;
  let unknownOutcomes = 0;
  for (const barrier of activeBarriers.values()) {
    if (barrier.phase === 'suspended') activeSuspended += 1;
    else if (barrier.phase === 'result_ready') pendingDeliveries += 1;
    else if (barrier.phase === 'delivery_intent') deliveryIntents += 1;
    else if (barrier.phase === 'delivery_unknown') unknownOutcomes += 1;
  }
  return {
    quiescent: activeBarriers.size === 0,
    activeSuspended,
    pendingDeliveries,
    deliveryIntents,
    unknownOutcomes,
    pinnedPriorKeys: pinnedPriorKeyRefCount.size,
    totalBarrierBytes: estimatedBarrierSidecarBytes()
  };
}

function serializeBarrierWrite(stage: string, snapshot: DurableWaitBarrierSnapshot): Promise<void> {
  const work = barrierWriteChain.then(async () => {
    if (writeFaultHookForTests) {
      await writeFaultHookForTests(stage, snapshot);
    }
    await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, snapshot, { sync: true });
  });
  barrierWriteChain = work.catch(() => undefined);
  return work;
}

function detachBarrierWatcher(key: string): void {
  const detach = barrierWatchers.get(key);
  if (detach) {
    barrierWatchers.delete(key);
    detach();
  }
}

function callerForBarrier(barrier: DurableWaitBarrierRecord): Caller {
  return {
    requestId: null,
    conversationId: barrier.conversationId,
    sessionId: barrier.sessionId,
    runId: barrier.primeRunId
  };
}

function formatBarrierResult(
  barrier: DurableWaitBarrierRecord,
  evaluation: BarrierEvaluationResult | null,
  wakeReason: string
): BarrierAssembledResult {
  const caller = callerForBarrier(barrier);
  const peeked = peekOfferableAgentMessages(caller);
  const peekedMessageIds = peeked.map(m => m.id);
  const lines: string[] = [];
  if (barrier.prefixText) lines.push(barrier.prefixText);

  const headerReason =
    wakeReason === 'deadline_timeout'
      ? 'Wait barrier reached its deadline while workers were still running.'
      : wakeReason === 'feature_disabled_early_wake'
        ? 'Wait barrier ended early because durable suspend was disabled; workers continue running.'
        : wakeReason === 'urgent_action_required'
          ? 'Wait barrier woke early for an urgent actionable worker event (approval/failure/urgent finding).'
          : 'Wait barrier completed with settled worker state.';
  lines.push(headerReason);

  if (evaluation && evaluation.workers.length > 0) {
    const summary = evaluation.workers
      .map(w => {
        const flags: string[] = [];
        if (w.terminalClassification) flags.push(w.terminalClassification);
        if (w.approvalWaiting) flags.push('approval_waiting');
        if (w.inFlightTools > 0) flags.push(`in_flight=${w.inFlightTools}`);
        return `${w.id}: ${w.state}${flags.length ? ` (${flags.join(', ')})` : ''}`;
      })
      .join('; ');
    lines.push(`Workers: ${summary}.`);
  }

  if (peeked.length > 0) {
    lines.push('Worker reports (unconsumed until delivery confirmed):');
    for (const msg of peeked) {
      const urgentTag = msg.urgent ? '[URGENT] ' : '';
      lines.push(`- ${urgentTag}${msg.from}: ${msg.text}`);
    }
  }

  return {
    ok: true,
    wakeReason,
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: {
      ...(barrier.prefixStructured ?? {}),
      action: barrier.prefixStructured?.['action'] ?? 'wait',
      barrier_id: barrier.barrierId,
      run_id: barrier.primeRunId,
      mode: barrier.mode,
      wake_reason: wakeReason,
      workers: evaluation?.workers ?? [],
      reports: peeked.map(m => ({ id: m.id, from: m.from, urgent: m.urgent === true, text: m.text }))
    },
    peekedMessageIds,
    assembledAt: Date.now()
  };
}

async function transitionBarrierToResultReady(
  key: string,
  evaluation: BarrierEvaluationResult | null,
  wakeReason: string
): Promise<boolean> {
  const barrier = activeBarriers.get(key);
  if (!barrier || barrier.phase !== 'suspended') return false;
  detachBarrierWatcher(key);
  const assembled = formatBarrierResult(barrier, evaluation, wakeReason);
  const now = Date.now();
  const nextRecord: DurableWaitBarrierRecord = structuredClone(barrier);
  nextRecord.phase = 'result_ready';
  nextRecord.resultPayload = assembled;
  nextRecord.updatedAt = now;
  try {
    await serializeBarrierWrite('result_ready', snapshotBarriersWithOverride(key, nextRecord, now));
  } catch (err) {
    logWarn(`barrier: failed to persist result_ready for ${barrier.barrierId}: ${err instanceof Error ? err.message : String(err)}`);
    // Re-attach watcher listeners & deadline WITHOUT synchronous recheck so a failing disk never spins.
    if (activeBarriers.get(key) === barrier && barrier.phase === 'suspended') {
      attachBarrierWatcher(key, true);
    }
    return false;
  }
  if (activeBarriers.get(key) !== barrier) return false;
  activeBarriers.set(key, nextRecord);
  hostHooks?.onBarrierChanged?.(nextRecord.conversationId);
  // Notification-only wake hint — NEVER grants delivery authority.
  if (!nextRecord.tabDeliberatelyClosed) {
    hostHooks?.wakeBrowser();
  }
  return true;
}

/** Triggers immediate evaluation on all active suspended barrier watchers (e.g. after a bridge tool call finishes). */
export function recheckSuspendedBarriers(): void {
  for (const barrier of [...activeBarriers.values()]) {
    if (barrier.phase !== 'suspended') continue;
    attachBarrierWatcher(barrier.key);
  }
}

/**
 * Subscribe-then-recheck watcher (zero lost-wakeup race; bounded `.unref()` deadline timer).
 */
function attachBarrierWatcher(key: string, skipInitialCheck = false): void {
  detachBarrierWatcher(key);
  const barrier = activeBarriers.get(key);
  if (!barrier || barrier.phase !== 'suspended') return;

  let closed = false;
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let transitionInFlight = false;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (coalesceTimer !== null) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    offSwarm();
    offEnd();
    offTools();
    offApproval();
  };

  const triggerReady = (evaluation: BarrierEvaluationResult | null, reason: string): void => {
    if (closed || transitionInFlight) return;
    transitionInFlight = true;
    cleanup();
    void transitionBarrierToResultReady(key, evaluation, reason);
  };

  const check = (): void => {
    if (closed || transitionInFlight) return;
    const current = activeBarriers.get(key);
    if (!current || current.phase !== 'suspended') {
      cleanup();
      return;
    }
    if (Date.now() >= current.deadlineAt) {
      const evalSnap = evaluateCallerBarrierStatus(
        callerForBarrier(current),
        { mode: current.mode, targets: current.targets, urgentPreempt: current.urgentPreempt },
        approvalCardWaiting,
        conv => hostHooks?.inFlightBridgeCallsForConversation(conv) ?? 0
      );
      triggerReady(evalSnap, 'deadline_timeout');
      return;
    }
    const evaluation = evaluateCallerBarrierStatus(
      callerForBarrier(current),
      { mode: current.mode, targets: current.targets, urgentPreempt: current.urgentPreempt },
      approvalCardWaiting,
      conv => hostHooks?.inFlightBridgeCallsForConversation(conv) ?? 0
    );
    if (!evaluation.ready) {
      if (coalesceTimer !== null) {
        clearTimeout(coalesceTimer);
        coalesceTimer = null;
      }
      return;
    }
    // Urgent actionable events and barriers with zero pending workers NEVER wait for coalescing debounce.
    if (
      evaluation.reason === 'urgent_action_required' ||
      evaluation.pendingWorkers.length === 0 ||
      current.coalesceMs <= 0
    ) {
      triggerReady(evaluation, evaluation.reason);
      return;
    }
    if (coalesceTimer === null) {
      coalesceTimer = setTimeout(() => {
        coalesceTimer = null;
        if (closed || transitionInFlight) return;
        const recheck = evaluateCallerBarrierStatus(
          callerForBarrier(current),
          { mode: current.mode, targets: current.targets, urgentPreempt: current.urgentPreempt },
          approvalCardWaiting,
          conv => hostHooks?.inFlightBridgeCallsForConversation(conv) ?? 0
        );
        if (recheck.ready) {
          triggerReady(recheck, recheck.reason);
        }
      }, current.coalesceMs);
      coalesceTimer.unref?.();
    }
  };

  const offSwarm = onSwarmChange(check);
  const offEnd = onSwarmEnd(() => check());
  const offTools = onRunningToolChange(() => check());
  const offApproval = onApprovalWaitChange(() => check());

  const remainingMs = Math.max(0, barrier.deadlineAt - Date.now());
  deadlineTimer = setTimeout(() => {
    if (closed || transitionInFlight) return;
    const current = activeBarriers.get(key);
    if (!current || current.phase !== 'suspended') return;
    const evalSnap = evaluateCallerBarrierStatus(
      callerForBarrier(current),
      { mode: current.mode, targets: current.targets, urgentPreempt: current.urgentPreempt },
      approvalCardWaiting,
      conv => hostHooks?.inFlightBridgeCallsForConversation(conv) ?? 0
    );
    triggerReady(evalSnap, 'deadline_timeout');
  }, remainingMs);
  deadlineTimer.unref?.();

  barrierWatchers.set(key, cleanup);
  // Subscribe-then-recheck: catch workers that finished between tool execution and subscribe!
  if (!skipInitialCheck) check();
}

/**
 * Admit & persist a new suspended barrier AFTER parent `admitted` record is ALREADY fsynced (Addendum 1).
 */
export async function persistSuspendedBarrier(
  input: Omit<DurableWaitBarrierRecord, 'barrierId' | 'phase' | 'createdAt' | 'updatedAt' | 'workerGenerations'> & {
    barrierId?: string;
    now?: number;
  }
): Promise<{ ok: true; barrier: DurableWaitBarrierRecord } | { ok: false; error: string }> {
  if (!durableWaitBarriersEnabled) {
    return { ok: false, error: 'durable_wait_barriers_disabled' };
  }
  if (activeBarriers.size >= MAX_ACTIVE_BARRIERS) {
    return { ok: false, error: 'barrier_capacity_exhausted' };
  }
  const existingForConv = getBarrierForConversation(input.conversationId);
  if (existingForConv && existingForConv.key !== input.key) {
    return { ok: false, error: 'conversation_barrier_already_active' };
  }
  const now = input.now ?? Date.now();
  const workerGenerations: Record<string, BarrierWorkerGenerationRef> = {};
  for (const target of input.targets) {
    // Capture best-known worker generation snapshot at barrier creation.
    const conv = null;
    workerGenerations[target] = {
      workerId: target,
      conversationId: conv,
      commandId: null,
      assignmentSeq: 1
    };
  }
  // Enrich worker generation refs from live broker when available.
  const evalNow = evaluateCallerBarrierStatus(
    {
      requestId: null,
      conversationId: input.conversationId,
      sessionId: input.sessionId,
      runId: input.primeRunId
    },
    { mode: input.mode, targets: input.targets, urgentPreempt: input.urgentPreempt },
    approvalCardWaiting,
    conv => hostHooks?.inFlightBridgeCallsForConversation(conv) ?? 0
  );
  for (const w of evalNow.workers) {
    const info = w.conversationId ? agentInfoForOwnedConversation(w.conversationId) : null;
    workerGenerations[w.id] = {
      workerId: w.id,
      conversationId: w.conversationId,
      commandId: null,
      assignmentSeq: info?.assignmentSeq ?? w.assignmentSeq ?? 1
    };
  }

  const record: DurableWaitBarrierRecord = {
    key: input.key,
    barrierId: input.barrierId ?? randomUUID(),
    callId: input.callId,
    agentCommandId: input.agentCommandId,
    primeRunId: input.primeRunId,
    sessionId: input.sessionId,
    conversationId: input.conversationId,
    slotId: input.slotId,
    slotGeneration: input.slotGeneration,
    document: input.document,
    sourceAssistantTurn: input.sourceAssistantTurn,
    workerGenerations,
    mode: input.mode,
    targets: [...input.targets],
    urgentPreempt: input.urgentPreempt,
    coalesceMs: Math.max(0, Math.min(5_000, Math.floor(input.coalesceMs))),
    phase: 'suspended',
    createdAt: now,
    deadlineAt: Math.min(now + MAX_BARRIER_TIMEOUT_MS, Math.max(now + 100, input.deadlineAt)),
    updatedAt: now,
    pinnedPriorBatchKeys: [...new Set(input.pinnedPriorBatchKeys)],
    ...(input.prefixText ? { prefixText: input.prefixText } : {}),
    ...(input.prefixStructured ? { prefixStructured: input.prefixStructured } : {})
  };

  activeBarriers.set(record.key, record);
  addPinnedKeys(record.pinnedPriorBatchKeys);
  try {
    await serializeBarrierWrite('suspend', snapshotBarriers(now));
  } catch (err) {
    activeBarriers.delete(record.key);
    removePinnedKeys(record.pinnedPriorBatchKeys);
    return { ok: false, error: `barrier_sidecar_not_durable: ${err instanceof Error ? err.message : String(err)}` };
  }

  attachBarrierWatcher(record.key);
  return { ok: true, barrier: structuredClone(record) };
}

/**
 * Durable DELIVERY_INTENT fsynced BEFORE extension clicks Send for a `result_ready` barrier.
 */
export async function armBarrierDeliveryIntentNow(input: {
  barrierId: string;
  conversationId: string;
  slotId: string | null;
  slotGeneration: number | null;
  document: BarrierDocumentProvenance;
  deliveryAttemptId: string;
  payloadText: string;
  priorRowAnchorId?: string | null;
  now?: number;
}): Promise<{ authorized: true; barrier: DurableWaitBarrierRecord; payloadSha256: string } | { authorized: false; reason: string }> {
  const barrier = getBarrierById(input.barrierId);
  if (!barrier || barrier.conversationId !== input.conversationId) {
    return { authorized: false, reason: 'barrier_not_found' };
  }
  if (hostHooks && !hostHooks.hasAdmittedParentRecord(barrier.key)) {
    return { authorized: false, reason: 'parent_ledger_not_admitted' };
  }
  if (barrier.phase === 'delivery_unknown') {
    return { authorized: false, reason: 'delivery_outcome_unknown' };
  }
  if (barrier.phase !== 'result_ready' || !barrier.resultPayload) {
    return { authorized: false, reason: `invalid_phase_${barrier.phase}` };
  }
  if (barrier.slotId && input.slotId !== barrier.slotId) {
    return { authorized: false, reason: 'gemini_slot_mismatch' };
  }
  if (barrier.slotGeneration !== null && input.slotGeneration !== barrier.slotGeneration) {
    return { authorized: false, reason: 'gemini_slot_revoked' };
  }
  const now = input.now ?? Date.now();
  const payloadSha256 = createHash('sha256').update(input.payloadText.replace(/\r\n?/g, '\n').trim()).digest('hex');
  const nextRecord: DurableWaitBarrierRecord = structuredClone(barrier);
  nextRecord.phase = 'delivery_intent';
  nextRecord.document = input.document;
  nextRecord.updatedAt = now;
  nextRecord.deliveryReceipt = {
    deliveryAttemptId: input.deliveryAttemptId,
    intentAt: now,
    payloadSha256,
    document: input.document,
    priorRowAnchorId: input.priorRowAnchorId ?? null
  };
  try {
    await serializeBarrierWrite('delivery_intent', snapshotBarriersWithOverride(barrier.key, nextRecord, now));
  } catch {
    return { authorized: false, reason: 'delivery_intent_not_durable' };
  }
  if (activeBarriers.get(barrier.key) !== barrier) {
    return { authorized: false, reason: 'barrier_not_found' };
  }
  activeBarriers.set(barrier.key, nextRecord);
  return { authorized: true, barrier: structuredClone(nextRecord), payloadSha256 };
}

/**
 * Marks a post-click unconfirmed delivery as `delivery_unknown` (NEVER reverts to `result_ready`!).
 */
export async function markBarrierDeliveryUnknownNow(
  barrierId: string,
  deliveryAttemptId: string,
  reason: string
): Promise<boolean> {
  const barrier = getBarrierById(barrierId);
  if (!barrier || barrier.phase !== 'delivery_intent' || barrier.deliveryReceipt?.deliveryAttemptId !== deliveryAttemptId) {
    return false;
  }
  const now = Date.now();
  const nextRecord: DurableWaitBarrierRecord = structuredClone(barrier);
  nextRecord.phase = 'delivery_unknown';
  nextRecord.unknownReason = reason.slice(0, 160);
  nextRecord.updatedAt = now;
  try {
    await serializeBarrierWrite('delivery_unknown', snapshotBarriersWithOverride(barrier.key, nextRecord, now));
  } catch {
    return false;
  }
  if (activeBarriers.get(barrier.key) !== barrier) return false;
  activeBarriers.set(barrier.key, nextRecord);
  hostHooks?.onBarrierChanged?.(nextRecord.conversationId);
  return true;
}

/**
 * Pre-click abort ONLY when extension proves `clicked === false` before DOM click occurred.
 */
export async function abortBarrierDeliveryPreClickNow(
  barrierId: string,
  deliveryAttemptId: string
): Promise<boolean> {
  const barrier = getBarrierById(barrierId);
  if (!barrier || barrier.phase !== 'delivery_intent' || barrier.deliveryReceipt?.deliveryAttemptId !== deliveryAttemptId) {
    return false;
  }
  const now = Date.now();
  const nextRecord: DurableWaitBarrierRecord = structuredClone(barrier);
  nextRecord.phase = 'result_ready';
  delete nextRecord.deliveryReceipt;
  nextRecord.updatedAt = now;
  try {
    await serializeBarrierWrite('delivery_intent_abort', snapshotBarriersWithOverride(barrier.key, nextRecord, now));
  } catch {
    return false;
  }
  if (activeBarriers.get(barrier.key) !== barrier) return false;
  activeBarriers.set(barrier.key, nextRecord);
  return true;
}

/**
 * Terminal commit on `delivery_confirmed` (Addendum 1):
 * 1. Consume exact peeked worker report IDs ONLY now.
 * 2. Commit parent `mcp-bridge-calls.json` `completed` FIRST (fsynced).
 * 3. Delete sidecar record SECOND (fsynced).
 */
export async function confirmBarrierDeliveryNow(input: {
  barrierId: string;
  conversationId: string;
  deliveryAttemptId: string;
  acceptedUserMessageId: string;
  now?: number;
}): Promise<{ ok: true; consumedMessages: number; key: string } | { ok: false; reason: string }> {
  const barrier = getBarrierById(input.barrierId);
  if (!barrier || barrier.conversationId !== input.conversationId) {
    return { ok: false, reason: 'barrier_not_found' };
  }
  if (barrier.phase !== 'delivery_intent' && barrier.phase !== 'delivery_unknown') {
    return { ok: false, reason: `invalid_phase_${barrier.phase}` };
  }
  if (barrier.deliveryReceipt?.deliveryAttemptId !== input.deliveryAttemptId) {
    return { ok: false, reason: 'delivery_attempt_mismatch' };
  }
  const now = input.now ?? Date.now();
  const payload = barrier.resultPayload;
  const completedResponse = {
    status: 200,
    body: {
      ok: payload?.ok ?? true,
      content: payload?.content ?? [],
      ...(payload?.structuredContent ? { structuredContent: payload.structuredContent } : {}),
      barrierId: barrier.barrierId,
      acceptedUserMessageId: input.acceptedUserMessageId,
      deliveredAt: now
    }
  };
  // Step 1 (Addendum 1): Parent ledger `completed` commit FIRST!
  if (hostHooks) {
    const parentCommitted = await hostHooks.commitParentCompleted(barrier.key, completedResponse);
    if (!parentCommitted) {
      return { ok: false, reason: 'parent_commit_failed' };
    }
  }
  // Step 2: Mark exact peeked worker report IDs consumed ONLY after parent commit & DOM receipt!
  let consumedMessages = 0;
  if (payload && payload.peekedMessageIds.length > 0) {
    consumedMessages = ackOfferableAgentMessages(callerForBarrier(barrier), payload.peekedMessageIds);
    if (consumedMessages > 0) {
      try {
        const persisted = await persistAgentAuthorityNow();
        if (!persisted) {
          await persistCriticalSwarmNow();
        }
      } catch (err) {
        logWarn(
          `barrier: durable report consumption persist failed for ${barrier.barrierId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }
  // Step 3 (Addendum 1): Sidecar cleanup SECOND!
  detachBarrierWatcher(barrier.key);
  const pinned = barrier.pinnedPriorBatchKeys;
  activeBarriers.delete(barrier.key);
  removePinnedKeys(pinned);
  try {
    await serializeBarrierWrite('cleanup', snapshotBarriers(now));
  } catch (err) {
    // Parent is ALREADY durably `completed`; next boot reconciliation discards the stale sidecar row!
    logWarn(`barrier: sidecar cleanup after terminal parent commit deferred for ${barrier.barrierId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  hostHooks?.onBarrierChanged?.(barrier.conversationId);
  return { ok: true, consumedMessages, key: barrier.key };
}

/**
 * 4-way cancellation helper: cancels ONLY wait or delivery (NEVER kills workers, NEVER consumes reports).
 */
export async function cancelBarrierForConversationNow(
  conversationId: string,
  kind: 'cancel_wait' | 'cancel_delivery' | 'compact_handoff' | 'user_interjection' | 'stop',
  reason: string,
  options?: { allowDismissUnknown?: boolean }
): Promise<{ cancelled: boolean; barrierId?: string; preservedReports: number; blockedByPhase?: DurableBarrierPhase }> {
  const barrier = getBarrierForConversation(conversationId);
  if (!barrier) return { cancelled: false, preservedReports: 0 };
  const allowDismiss = options?.allowDismissUnknown === true || kind === 'compact_handoff';
  // Never silently discard `delivery_unknown` unless explicitly resolved by native IPC or internal Main compact_handoff!
  if (barrier.phase === 'delivery_unknown' && !allowDismiss) {
    return {
      cancelled: false,
      barrierId: barrier.barrierId,
      preservedReports: barrier.resultPayload?.peekedMessageIds.length ?? 0,
      blockedByPhase: 'delivery_unknown'
    };
  }
  // Never silently erase an active `delivery_intent` (Send click already authorized; may have crossed DOM boundary!).
  // Transition it durably to `delivery_unknown` so anti-replay reconciliation stays intact unless explicitly dismissed.
  if (barrier.phase === 'delivery_intent' && !options?.allowDismissUnknown) {
    const attemptId = barrier.deliveryReceipt?.deliveryAttemptId;
    if (attemptId) {
      await markBarrierDeliveryUnknownNow(barrier.barrierId, attemptId, `cancelled_during_delivery_intent:${kind}`);
    }
    return {
      cancelled: false,
      barrierId: barrier.barrierId,
      preservedReports: barrier.resultPayload?.peekedMessageIds.length ?? 0,
      blockedByPhase: 'delivery_unknown'
    };
  }
  detachBarrierWatcher(barrier.key);
  const preservedReports = barrier.resultPayload?.peekedMessageIds.length ?? 0;
  const completedResponse = {
    status: 200,
    body: {
      ok: false,
      cancelled: true,
      cancelKind: kind,
      reason,
      barrierId: barrier.barrierId,
      preservedUnconsumedReports: preservedReports
    }
  };
  if (hostHooks) {
    const parentCommitted = await hostHooks.commitParentCompleted(barrier.key, completedResponse);
    if (!parentCommitted) {
      return { cancelled: false, barrierId: barrier.barrierId, preservedReports };
    }
  }
  const pinned = barrier.pinnedPriorBatchKeys;
  activeBarriers.delete(barrier.key);
  removePinnedKeys(pinned);
  try {
    await serializeBarrierWrite('cancellation', snapshotBarriers());
  } catch (err) {
    logWarn(`barrier: cancellation sidecar cleanup deferred for ${barrier.barrierId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  hostHooks?.onBarrierChanged?.(conversationId);
  return { cancelled: true, barrierId: barrier.barrierId, preservedReports };
}

/**
 * Strict multi-factor reconciliation from `delivery_unknown` (never reconciles ambiguous manual messages!).
 */
export async function reconcileUnknownBarrierDeliveryNow(input: {
  barrierId: string;
  conversationId: string;
  slotId: string | null;
  slotGeneration: number | null;
  document: BarrierDocumentProvenance;
  priorRowAnchorId: string | null;
  observedMessageId: string;
  observedText: string;
  observedAt: number;
  ambiguousManualDuplicate: boolean;
}): Promise<{ reconciled: boolean; phase: DurableBarrierPhase | 'completed'; reason: string }> {
  const barrier = getBarrierById(input.barrierId);
  if (!barrier || barrier.conversationId !== input.conversationId) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'barrier_not_found' };
  }
  if (barrier.phase !== 'delivery_unknown' || !barrier.deliveryReceipt) {
    return { reconciled: false, phase: barrier.phase, reason: `invalid_phase_${barrier.phase}` };
  }
  if (input.ambiguousManualDuplicate) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'ambiguous_manual_duplicate' };
  }
  if (barrier.slotId && input.slotId !== barrier.slotId) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'gemini_slot_mismatch' };
  }
  if (barrier.slotGeneration !== null && input.slotGeneration !== barrier.slotGeneration) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'gemini_slot_revoked' };
  }
  if (input.document.browserId !== barrier.deliveryReceipt.document.browserId) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'browser_provenance_mismatch' };
  }
  if (!barrier.deliveryReceipt.priorRowAnchorId || input.priorRowAnchorId !== barrier.deliveryReceipt.priorRowAnchorId) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'prior_row_anchor_mismatch' };
  }
  if (!input.observedMessageId.trim() || input.observedAt < barrier.deliveryReceipt.intentAt - 5_000) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'invalid_receipt_timing' };
  }
  const observedHash = createHash('sha256').update(input.observedText.replace(/\r\n?/g, '\n').trim()).digest('hex');
  if (observedHash !== barrier.deliveryReceipt.payloadSha256) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'payload_hash_mismatch' };
  }
  const confirmed = await confirmBarrierDeliveryNow({
    barrierId: barrier.barrierId,
    conversationId: barrier.conversationId,
    deliveryAttemptId: barrier.deliveryReceipt.deliveryAttemptId,
    acceptedUserMessageId: input.observedMessageId,
    now: input.observedAt
  });
  if (!confirmed.ok) {
    return { reconciled: false, phase: 'delivery_unknown', reason: confirmed.reason };
  }
  return { reconciled: true, phase: 'completed', reason: 'reconciled_confirmed' };
}

/**
 * Explicit user resolution for `delivery_unknown` (retry requires `userConfirmedDuplicateRisk: true`).
 */
export async function resolveUnknownBarrierByUserNow(input: {
  barrierId: string;
  action: 'retry' | 'dismiss';
  userConfirmedDuplicateRisk?: boolean;
}): Promise<{ ok: boolean; reason?: string }> {
  const barrier = getBarrierById(input.barrierId);
  if (!barrier || barrier.phase !== 'delivery_unknown') {
    return { ok: false, reason: 'no_unknown_barrier' };
  }
  if (input.action === 'retry') {
    if (input.userConfirmedDuplicateRisk !== true) {
      return { ok: false, reason: 'duplicate_risk_confirmation_required' };
    }
    const now = Date.now();
    const nextRecord: DurableWaitBarrierRecord = structuredClone(barrier);
    nextRecord.phase = 'result_ready';
    delete nextRecord.deliveryReceipt;
    delete nextRecord.unknownReason;
    nextRecord.updatedAt = now;
    try {
      await serializeBarrierWrite('user_retry_unknown', snapshotBarriersWithOverride(barrier.key, nextRecord, now));
    } catch {
      return { ok: false, reason: 'barrier_sidecar_not_durable' };
    }
    if (activeBarriers.get(barrier.key) !== barrier) {
      return { ok: false, reason: 'no_unknown_barrier' };
    }
    activeBarriers.set(barrier.key, nextRecord);
    hostHooks?.onBarrierChanged?.(nextRecord.conversationId);
    return { ok: true };
  }
  const cancelled = await cancelBarrierForConversationNow(
    barrier.conversationId,
    'cancel_delivery',
    'user_dismissed_unknown_delivery',
    { allowDismissUnknown: true }
  );
  return cancelled.cancelled ? { ok: true } : { ok: false, reason: 'dismiss_failed' };
}

/**
 * Differentiates deliberate user tab close (`deliberateClose: true`) from Chrome Memory Saver discard.
 */
export async function noteBarrierTabLifecycle(
  conversationId: string,
  event: 'deliberate_close' | 'discarded' | 'reopened'
): Promise<void> {
  const barrier = getBarrierForConversation(conversationId);
  if (!barrier) return;
  if (event === 'deliberate_close') {
    barrier.tabDeliberatelyClosed = true;
    barrier.tabDiscarded = false;
  } else if (event === 'discarded') {
    barrier.tabDiscarded = true;
  } else {
    barrier.tabDeliberatelyClosed = false;
    barrier.tabDiscarded = false;
  }
  barrier.updatedAt = Date.now();
  await serializeBarrierWrite(`tab_${event}`, snapshotBarriers()).catch(() => undefined);
}

/**
 * Feature flag toggle mid-flight:
 * - When turned OFF: gracefully wakes any `suspended` barriers early into `result_ready` so pending
 *   results are delivered safely, while keeping `delivery_unknown` anti-replay fences 100% ACTIVE!
 */
export async function setDurableWaitBarriersEnabled(enabled: boolean): Promise<void> {
  durableWaitBarriersEnabled = enabled;
  if (enabled) return;
  const suspendedKeys = [...activeBarriers.values()]
    .filter(b => b.phase === 'suspended')
    .map(b => b.key);
  for (const key of suspendedKeys) {
    const barrier = activeBarriers.get(key);
    if (!barrier) continue;
    const evaluation = evaluateCallerBarrierStatus(
      callerForBarrier(barrier),
      { mode: barrier.mode, targets: barrier.targets, urgentPreempt: barrier.urgentPreempt },
      approvalCardWaiting,
      conv => hostHooks?.inFlightBridgeCallsForConversation(conv) ?? 0
    );
    await transitionBarrierToResultReady(key, evaluation, 'feature_disabled_early_wake');
  }
}

/**
 * Attaches watchers for all restored `suspended` barriers (subscribe-then-recheck + remaining deadline).
 * Separated from `reconcileBarriersWithParentLedger(..., { deferWatchers: true })` so `bridge.ts`
 * can finish repopulating `mcpBridgeCallRecords` / `mcpBridgeAdmittedKeys` before watchers evaluate
 * `inFlightBridgeCallsForConversation`.
 */
export function startRestoredBarrierWatchers(): void {
  for (const record of activeBarriers.values()) {
    if (record.phase === 'suspended' && !barrierWatchers.has(record.key)) {
      attachBarrierWatcher(record.key);
    }
  }
}

/**
 * Deterministic Cross-File Boot Reconciliation (Addendum 1).
 * Called inside `ensureMcpBridgeLedger` BEFORE `admitted` parent records are turned into `call_outcome_unknown`.
 * Returns the exact set of parent `admitted` keys currently owned by valid, reconciled barriers.
 */
export async function reconcileBarriersWithParentLedger(
  parentRecords: ReadonlyMap<string, { key: string; callId: string; conversationId?: string; state: 'admitted' | 'completed' }>,
  options?: { deferWatchers?: boolean }
): Promise<Set<string>> {
  for (const key of [...barrierWatchers.keys()]) detachBarrierWatcher(key);
  activeBarriers.clear();
  pinnedPriorKeyRefCount.clear();
  for (const keys of inFlightPriorKeyPins.values()) addPinnedKeys(keys);

  const saved = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
  if (!saved || saved.version !== MCP_BRIDGE_BARRIERS_SCHEMA_VERSION || !Array.isArray(saved.barriers)) {
    return new Set();
  }

  let sidecarDirty = false;
  const ownedAdmittedKeys = new Set<string>();
  const now = Date.now();

  for (const raw of saved.barriers) {
    if (
      !raw ||
      typeof raw.key !== 'string' ||
      typeof raw.barrierId !== 'string' ||
      typeof raw.callId !== 'string' ||
      typeof raw.conversationId !== 'string'
    ) {
      sidecarDirty = true;
      continue;
    }
    const parent = parentRecords.get(raw.key);
    // Addendum 1 Rule 3: Sidecar NEVER grants authority or resurrects when parent is missing,
    // mismatched, or already terminal (`completed`).
    if (
      !parent ||
      parent.state !== 'admitted' ||
      parent.callId !== raw.callId ||
      (parent.conversationId && parent.conversationId !== raw.conversationId)
    ) {
      sidecarDirty = true;
      logInfo(`barrier: pruned orphan/terminal sidecar entry ${raw.barrierId} (parent=${parent?.state ?? 'missing'})`);
      continue;
    }
    const record: DurableWaitBarrierRecord = structuredClone(raw);
    // Addendum 1 Rule 4: Crash during `delivery_intent` ALWAYS becomes `delivery_unknown` (never ready/replay!).
    if (record.phase === 'delivery_intent') {
      record.phase = 'delivery_unknown';
      record.unknownReason = 'process_restarted_during_delivery_intent';
      record.updatedAt = now;
      sidecarDirty = true;
    }
    activeBarriers.set(record.key, record);
    addPinnedKeys(record.pinnedPriorBatchKeys ?? []);
    ownedAdmittedKeys.add(record.key);
  }

  if (sidecarDirty) {
    await serializeBarrierWrite('boot_reconcile', snapshotBarriers(now));
  }

  // Re-attach watchers for all restored `suspended` barriers unless deferred until parent ledger repopulation.
  if (options?.deferWatchers !== true) {
    startRestoredBarrierWatchers();
  }

  return ownedAdmittedKeys;
}

export function resetBarriersForTests(): void {
  for (const key of [...barrierWatchers.keys()]) detachBarrierWatcher(key);
  activeBarriers.clear();
  pinnedPriorKeyRefCount.clear();
  inFlightPriorKeyPins.clear();
  durableWaitBarriersEnabled = true;
  writeFaultHookForTests = null;
  barrierWriteChain = Promise.resolve();
}
