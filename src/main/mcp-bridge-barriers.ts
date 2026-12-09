/**
 * Durable Explicit Wait Barrier Sidecar (`state/mcp-bridge-barriers.json`) — TCASE B+ Minimal.
 *
 * Strictly subordinate to parent `state/mcp-bridge-calls.json` (Addendum 1 + R1/R2 Closure):
 * - Admission -> Suspend write order: parent `admitted` (with pinned prior-batch keys) fsynced FIRST,
 *   sidecar `suspended` fsynced SECOND, HTTP 202 returned ONLY AFTER both durable boundaries land.
 * - Single serialized atomic sidecar transaction lane (`mutateBarrierTransaction` inside `barrierWriteChain`):
 *   read live `activeBarriers` -> clone draft -> validate invariants & capacity -> fsync -> publish
 *   `activeBarriers` + rebuild `pinnedPriorKeyRefCount` + run `onCommitted`. Write failures leave
 *   in-memory state untouched without poisoning subsequent mutations.
 * - Per-barrier cross-lane operation fence (`withBarrierOpFence(key, ...)`): arbitrates Claim,
 *   Delivery Arm, Pre-Click Abort, Cancellation, Delivery ACK, Unknown Reconciliation, User Resolve,
 *   Feature Disable wake, Tab Lifecycle, Reprove, and Cleanup strictly above writer lanes.
 * - 4-stage Delivery Confirmation (FC-02 / FC-03):
 *   Stage 1: Commit Parent `completed` with immutable `deliveryWitness` + `consumptionReconciliation` FIRST.
 *   Stage 2: Reconcile exact `deliveredReportIds` via `reconcileOfferableAgentMessages` & persist Swarm.
 *   Stage 3: Mark Parent `consumptionReconciliation: { status: 'reconciled' }`.
 *   Stage 4: Delete sidecar record ONLY after Stage 2 & Stage 3 succeed.
 *   Unreconciled `deliveryWitness` report IDs are suppressed from offerable inbox views across restarts.
 * - Boot recovery converts any persisted `delivery_intent` -> `delivery_unknown` (never auto-replay,
 *   never reverts to `result_ready` or `ready`).
 * - Subscribe-then-recheck on existing `onSwarmChange` + `onSwarmEnd` + `onRunningToolChange` with
 *   one bounded `.unref()` deadline timer per active barrier (zero parallel scheduler, zero AI poll).
 */

import { createHash, randomUUID } from 'node:crypto';
import { readDurable, writeDurableNow } from './durable.js';
import {
  agentInfoForOwnedConversation,
  evaluateCallerBarrierStatus,
  hasSwarmPersistSink,
  isSwarmCriticalPersistIdle,
  onSwarmChange,
  onSwarmEnd,
  peekOfferableAgentMessages,
  persistAgentAuthorityNow,
  persistCriticalSwarmNow,
  reconcileOfferableAgentMessages,
  setPendingDeliveryWitnessReportIdsProvider,
  setPinnedWorkerGenerationsProvider,
  type BarrierEvaluationResult,
  type BarrierMode,
  type BarrierTargetGenerationRef,
  type Caller
} from './agents.js';
import { onRunningToolChange } from './mcp/call-context.js';
import { approvalCardWaiting, onApprovalWaitChange } from './approval-wait.js';
import { getSession } from './session/store.js';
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
  | 'delivery_unknown'
  | 'awaiting_consumption';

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
  textSha256?: string | null;
  priorUserMessageId?: string | null;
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
  /** Canonical SHA-256 digest of the assembled result text payload (R2.1 / FC-05). */
  canonicalPayloadSha256?: string;
  /** Exact Prime inbox message IDs peeked into this result; consumed ONLY on `delivery_confirmed`. */
  peekedMessageIds: string[];
  assembledAt: number;
}

export interface BarrierDeliveryWitness {
  parentKey: string;
  callId: string;
  barrierId: string;
  sessionId: string;
  conversationId: string;
  primeRunId: string;
  agentCommandId: string;
  sourceAssistantTurn: BarrierSourceAssistantTurn;
  slotId: string | null;
  slotGeneration: number | null;
  document: BarrierDocumentProvenance;
  deliveryAttemptId: string;
  payloadSha256: string;
  acceptedUserMessageId: string;
  deliveredAt: number;
  deliveredReportIds: string[];
}

export interface BarrierConsumptionReconciliation {
  status: 'pending' | 'reconciled';
  reconciledAt?: number;
  unresolvedReason?: string | null;
  unresolvedReportIds?: string[];
}

export interface BarrierParentCommitMeta {
  completionKind: 'barrier_delivered' | 'barrier_cancelled';
  completionId: string;
  deliveryWitness?: BarrierDeliveryWitness;
  consumptionReconciliation?: BarrierConsumptionReconciliation;
}

export interface BarrierParentCommitResult {
  committed: boolean;
  conflict?: boolean;
  ambiguous?: boolean;
  reason?: string;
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
  /** True when a cancellation parent commit failed ambiguously; blocks delivery arm & retry (FC-01). */
  cancelAmbiguous?: boolean;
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
  pendingConsumptionReconciliations: number;
  barrierWriteLaneIdle: boolean;
  swarmCriticalPersistIdle: boolean;
  parentLedgerDrainIdle: boolean;
  admittedParentRecords: number;
  pendingCompletionFlights: number;
  inFlightAuthorityOperations: number;
}

export interface BarrierHostHooks {
  /** Returns count of active/admitted in-flight MCP bridge calls for a worker conversation. */
  inFlightBridgeCallsForConversation: (conversationId: string) => number;
  /** Notification-only wake hint (WebSocket /wake); NEVER grants delivery authority. */
  wakeBrowser: () => void;
  /** Checks whether a conversation's durable parent record is still `admitted`. */
  hasAdmittedParentRecord: (key: string) => boolean;
  /** Commits parent `mcp-bridge-calls.json` `completed` BEFORE sidecar cleanup (Addendum 1 + FC-02). */
  commitParentCompleted: (
    key: string,
    response: { status: number; body: Record<string, unknown> },
    meta: BarrierParentCommitMeta
  ) => Promise<BarrierParentCommitResult>;
  /** Updates a Parent record's `consumptionReconciliation` state durably (Stage 3). */
  markParentConsumptionReconciled?: (
    key: string,
    reconciliation: BarrierConsumptionReconciliation
  ) => Promise<boolean>;
  /** Lists all Parent records whose `deliveryWitness` still has `consumptionReconciliation.status === 'pending'`. */
  listPendingDeliveryWitnesses?: () => Array<{
    key: string;
    witness: BarrierDeliveryWitness;
    reconciliation: BarrierConsumptionReconciliation;
  }>;
  /** Returns true while rollback/drain mode pauses new barrier admissions. */
  isAdmissionsPaused?: () => boolean;
  /** Returns true when Parent ledger write/drain lane has no pending flights. */
  isParentLedgerDrainIdle?: () => boolean;
  /** Live Parent ledger counters for rollback quiescence verification. */
  countParentAdmittedAndPending?: () => {
    admittedParentRecords: number;
    pendingCompletionFlights: number;
    inFlightAuthorityOperations: number;
  };
  /** Called right after a barrier transitions into `result_ready` or `delivery_unknown`. */
  onBarrierChanged?: (conversationId: string) => void;
}

export interface ArmBarrierDeliveryIntentInput {
  barrierId: string;
  conversationId: string;
  slotId: string | null;
  slotGeneration: number | null;
  document: BarrierDocumentProvenance;
  deliveryAttemptId: string;
  payloadText: string;
  priorRowAnchorId?: string | null;
  observedPriorAssistantId?: string | null;
  expectedCanonicalPayloadSha256?: string | null;
  requireStrictProof?: boolean;
  now?: number;
}

export interface ConfirmBarrierDeliveryInput {
  barrierId: string;
  conversationId: string;
  deliveryAttemptId: string;
  acceptedUserMessageId: string;
  observedPayloadSha256?: string | null;
  observedPriorAssistantId?: string | null;
  observedPriorUserRowId?: string | null;
  document?: BarrierDocumentProvenance | null;
  ambiguousManualDuplicate?: boolean;
  requireStrictAckProof?: boolean;
  now?: number;
}

export type ConfirmBarrierDeliveryResult =
  | {
      ok: true;
      consumedMessages: number;
      key: string;
      reconciliationPending?: boolean;
      unresolvedReportIds?: string[];
    }
  | {
      ok: false;
      reason: string;
    };

export interface WitnessReconciliationOutcome {
  reconciled: boolean;
  consumedNow: number;
  alreadyConsumed: number;
  unresolvedReportIds: string[];
  unresolvedReason: string | null;
  persisted: boolean;
}

export interface OperatorRecoveryBarrierItem {
  kind: 'delivery_unknown' | 'pending_consumption_reconciliation';
  key: string;
  barrierId: string;
  callId: string;
  sessionId: string;
  conversationId: string;
  primeRunId: string;
  phase: DurableBarrierPhase | 'completed';
  reason: string | null;
  cancelAmbiguous?: boolean;
  deliveredReportIds: string[];
  unresolvedReportIds: string[];
  deliveryAttemptId: string | null;
  acceptedUserMessageId: string | null;
  payloadSha256: string | null;
  createdAt: number;
  updatedAt: number;
  canRetryWithDuplicateRisk: boolean;
  canDismiss: boolean;
  canReconcileConsumption: boolean;
}

const activeBarriers = new Map<string, DurableWaitBarrierRecord>();
const pinnedPriorKeyRefCount = new Map<string, number>();
const inFlightPriorKeyPins = new Map<string, string[]>();
const barrierWatchers = new Map<string, () => void>();
const barrierOpChains = new Map<string, Promise<void>>();
let hostHooks: BarrierHostHooks | null = null;
let durableWaitBarriersEnabled = true;
let barrierWriteChain: Promise<void> = Promise.resolve();
let barrierWriteInFlightCount = 0;

/** Test fault-injection seam for Addendum 1 cross-file crash-boundary testing. */
let writeFaultHookForTests: ((stage: string, snapshot: DurableWaitBarrierSnapshot) => Promise<void> | void) | null = null;

export function canonicalBarrierPayloadSha256(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n').trim()).digest('hex');
}

function documentsMatchExact(a: BarrierDocumentProvenance, b: BarrierDocumentProvenance): boolean {
  return (
    a.browserId === b.browserId &&
    a.tab === b.tab &&
    a.documentId === b.documentId &&
    a.navigationEpoch === b.navigationEpoch
  );
}

function collectPendingDeliveryWitnessReportIds(): ReadonlySet<string> {
  const ids = new Set<string>();
  const pending = hostHooks?.listPendingDeliveryWitnesses?.() ?? [];
  for (const entry of pending) {
    if (entry.reconciliation?.status !== 'pending') continue;
    for (const id of entry.witness?.deliveredReportIds ?? []) {
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
  }
  return ids;
}

function collectPinnedWorkerGenerations(): ReadonlySet<string> {
  const pinned = new Set<string>();
  for (const barrier of activeBarriers.values()) {
    for (const ref of Object.values(barrier.workerGenerations ?? {})) {
      if (!ref || typeof ref.workerId !== 'string' || !Number.isInteger(ref.assignmentSeq)) continue;
      pinned.add(`${barrier.primeRunId}\0${ref.workerId}\0${ref.assignmentSeq}`);
    }
  }
  return pinned;
}

function ensureBarrierAgentProvidersRegistered(): void {
  setPendingDeliveryWitnessReportIdsProvider(collectPendingDeliveryWitnessReportIds);
  setPinnedWorkerGenerationsProvider(collectPinnedWorkerGenerations);
}

export function setBarrierHostHooks(hooks: BarrierHostHooks | null): void {
  hostHooks = hooks;
  ensureBarrierAgentProvidersRegistered();
}

export function setBarrierWriteFaultHookForTests(
  hook: ((stage: string, snapshot: DurableWaitBarrierSnapshot) => Promise<void> | void) | null
): void {
  writeFaultHookForTests = hook;
}

export function isDurableWaitBarriersEnabled(): boolean {
  return durableWaitBarriersEnabled;
}

export function isBarrierWriteLaneIdle(): boolean {
  return barrierWriteInFlightCount === 0;
}

/**
 * Per-barrier cross-lane operation fence (R1.2 / FC-01).
 * Sits strictly ABOVE writer lanes (never held inside `barrierWriteChain` or across browser/worker waits).
 * Arbitrates Claim, Delivery Arm, Pre-Click Abort, Cancellation, Delivery ACK, Unknown Reconciliation,
 * User Resolve Unknown, Feature Disable wake, Tab Lifecycle, Reprove, and Cleanup per barrier key.
 */
export function withBarrierOpFence<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = barrierOpChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  barrierOpChains.set(key, tail);
  void tail.finally(() => {
    if (barrierOpChains.get(key) === tail) {
      barrierOpChains.delete(key);
    }
  });
  return run;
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

function rebuildPinnedPriorKeyRefCount(): void {
  pinnedPriorKeyRefCount.clear();
  for (const keys of inFlightPriorKeyPins.values()) {
    addPinnedKeys(keys);
  }
  for (const barrier of activeBarriers.values()) {
    addPinnedKeys(barrier.pinnedPriorBatchKeys ?? []);
  }
}

const SENSITIVE_SIDECAR_WRITE_STAGES = new Set(['delivery_intent', 'delivery_unknown', 'cancellation']);

/**
 * Atomic barrier sidecar transaction lane (R1.1 + P1-1):
 * Queues inside `barrierWriteChain` so every mutation reads live `activeBarriers`, clones a working
 * draft map, validates invariants/capacity, writes durably via `writeDurableNow(..., { sync: true })`,
 * and ONLY AFTER disk commit succeeds publishes `activeBarriers`, rebuilds `pinnedPriorKeyRefCount`,
 * and runs `onCommitted`.
 * For sensitive transitions (`delivery_intent`, `delivery_unknown`, `cancellation`) or explicit
 * `onWriteErrorTaint`, a thrown disk write taints the affected live barrier(s) fail-closed to
 * `delivery_unknown` so no subsequent unrelated transaction can overwrite an ambiguous disk commit
 * with `result_ready`.
 */
function mutateBarrierTransaction<T>(
  stage: string,
  fn: (
    draftMap: Map<string, DurableWaitBarrierRecord>,
    now: number
  ) => {
    write: boolean;
    publish?: boolean;
    result: T;
    onCommitted?: () => void;
    onWriteErrorTaint?: (liveMap: Map<string, DurableWaitBarrierRecord>) => void;
  } | null,
  nowOverride?: number
): Promise<T | null> {
  barrierWriteInFlightCount += 1;
  const work = barrierWriteChain.then(async (): Promise<T | null> => {
    const now = nowOverride ?? Date.now();
    const draftMap = new Map<string, DurableWaitBarrierRecord>();
    for (const [entryKey, entryVal] of activeBarriers.entries()) {
      draftMap.set(entryKey, structuredClone(entryVal));
    }
    const plan = fn(draftMap, now);
    if (plan === null) {
      return null;
    }
    if (plan.write) {
      const snapshot: DurableWaitBarrierSnapshot = {
        version: MCP_BRIDGE_BARRIERS_SCHEMA_VERSION,
        savedAt: now,
        barriers: [...draftMap.values()]
      };
      try {
        if (writeFaultHookForTests) {
          await writeFaultHookForTests(stage, snapshot);
        }
        await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, snapshot, { sync: true });
      } catch (writeErr) {
        if (plan.onWriteErrorTaint) {
          plan.onWriteErrorTaint(activeBarriers);
          rebuildPinnedPriorKeyRefCount();
        } else if (SENSITIVE_SIDECAR_WRITE_STAGES.has(stage)) {
          let taintedAny = false;
          for (const [entryKey, liveRec] of activeBarriers.entries()) {
            const draftRec = draftMap.get(entryKey);
            const changedInDraft =
              !draftRec ||
              draftRec.phase !== liveRec.phase ||
              draftRec.cancelAmbiguous !== liveRec.cancelAmbiguous ||
              draftRec.updatedAt !== liveRec.updatedAt ||
              draftRec.deliveryReceipt?.deliveryAttemptId !== liveRec.deliveryReceipt?.deliveryAttemptId;
            if (!changedInDraft) continue;
            liveRec.phase = 'delivery_unknown';
            liveRec.unknownReason = `sidecar_write_ambiguous:${stage}`.slice(0, 160);
            liveRec.updatedAt = now;
            if (stage === 'cancellation' || draftRec?.cancelAmbiguous === true) {
              liveRec.cancelAmbiguous = true;
            }
            taintedAny = true;
          }
          if (taintedAny) {
            rebuildPinnedPriorKeyRefCount();
          }
        }
        throw writeErr;
      }
      activeBarriers.clear();
      for (const [entryKey, entryVal] of draftMap.entries()) {
        activeBarriers.set(entryKey, entryVal);
      }
      rebuildPinnedPriorKeyRefCount();
      plan.onCommitted?.();
      return plan.result;
    }
    if (plan.publish === true) {
      activeBarriers.clear();
      for (const [entryKey, entryVal] of draftMap.entries()) {
        activeBarriers.set(entryKey, entryVal);
      }
      rebuildPinnedPriorKeyRefCount();
    }
    plan.onCommitted?.();
    return plan.result;
  });
  barrierWriteChain = work.then(
    () => undefined,
    () => undefined
  );
  return work.finally(() => {
    barrierWriteInFlightCount = Math.max(0, barrierWriteInFlightCount - 1);
  });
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
  let count = 0;
  for (const barrier of activeBarriers.values()) {
    if (barrier.phase !== 'awaiting_consumption') count += 1;
  }
  return count;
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
    if (barrier.phase === 'awaiting_consumption') continue;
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
  const pendingConsumptionReconciliations = (hostHooks?.listPendingDeliveryWitnesses?.() ?? []).filter(
    (entry) => entry.reconciliation?.status === 'pending'
  ).length;
  const barrierWriteLaneIdle = isBarrierWriteLaneIdle();
  const swarmCriticalPersistIdle = isSwarmCriticalPersistIdle();
  const parentLedgerDrainIdle = hostHooks?.isParentLedgerDrainIdle ? hostHooks.isParentLedgerDrainIdle() : true;
  const parentCounts = hostHooks?.countParentAdmittedAndPending?.() ?? {
    admittedParentRecords: 0,
    pendingCompletionFlights: 0,
    inFlightAuthorityOperations: 0
  };
  const quiescent =
    activeBarriers.size === 0 &&
    pendingConsumptionReconciliations === 0 &&
    barrierWriteLaneIdle &&
    swarmCriticalPersistIdle &&
    parentLedgerDrainIdle &&
    parentCounts.admittedParentRecords === 0 &&
    parentCounts.pendingCompletionFlights === 0 &&
    parentCounts.inFlightAuthorityOperations === 0;

  return {
    quiescent,
    activeSuspended,
    pendingDeliveries,
    deliveryIntents,
    unknownOutcomes,
    pinnedPriorKeys: pinnedPriorKeyRefCount.size,
    totalBarrierBytes: estimatedBarrierSidecarBytes(),
    pendingConsumptionReconciliations,
    barrierWriteLaneIdle,
    swarmCriticalPersistIdle,
    parentLedgerDrainIdle,
    admittedParentRecords: parentCounts.admittedParentRecords,
    pendingCompletionFlights: parentCounts.pendingCompletionFlights,
    inFlightAuthorityOperations: parentCounts.inFlightAuthorityOperations
  };
}

function detachBarrierWatcher(key: string): void {
  const detach = barrierWatchers.get(key);
  if (detach) {
    barrierWatchers.delete(key);
    detach();
  }
}

function detachAllBarrierWatchers(): void {
  for (const key of [...barrierWatchers.keys()]) {
    detachBarrierWatcher(key);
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

function barrierTargetGenerations(
  barrier: DurableWaitBarrierRecord
): Record<string, BarrierTargetGenerationRef> | undefined {
  const entries = Object.entries(barrier.workerGenerations ?? {});
  if (entries.length === 0) return undefined;
  const out: Record<string, BarrierTargetGenerationRef> = {};
  for (const [workerId, ref] of entries) {
    if (!ref || !Number.isInteger(ref.assignmentSeq) || ref.assignmentSeq < 1) continue;
    out[workerId] = {
      runId: barrier.primeRunId,
      workerId: ref.workerId || workerId,
      conversationId: ref.conversationId ?? null,
      commandId: ref.commandId ?? null,
      assignmentSeq: ref.assignmentSeq
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatBarrierResult(
  barrier: DurableWaitBarrierRecord,
  evaluation: BarrierEvaluationResult | null,
  wakeReason: string
): BarrierAssembledResult {
  const caller = callerForBarrier(barrier);
  const rawPeeked = peekOfferableAgentMessages(caller);
  const targetGens = barrierTargetGenerations(barrier);
  const peeked = targetGens
    ? rawPeeked.filter((m) => {
        const ref = targetGens[m.from];
        if (!ref) return true;
        if (m.sourceAssignmentSeq !== undefined && m.sourceAssignmentSeq !== ref.assignmentSeq) {
          return false;
        }
        if (ref.commandId && m.sourceCommandId && m.sourceCommandId !== ref.commandId) {
          return false;
        }
        return true;
      })
    : rawPeeked;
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

  const bodyText = lines.join('\n');
  const canonicalPayloadSha256 = canonicalBarrierPayloadSha256(bodyText);

  return {
    ok: true,
    wakeReason,
    content: [{ type: 'text', text: bodyText }],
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
    canonicalPayloadSha256,
    peekedMessageIds,
    assembledAt: Date.now()
  };
}

async function transitionBarrierToResultReady(
  key: string,
  evaluation: BarrierEvaluationResult | null,
  wakeReason: string
): Promise<boolean> {
  return withBarrierOpFence(key, async () => {
    const barrier = activeBarriers.get(key);
    if (!barrier || barrier.phase !== 'suspended') return false;
    detachBarrierWatcher(key);
    const assembled = formatBarrierResult(barrier, evaluation, wakeReason);
    let committed = false;
    try {
      const txResult = await mutateBarrierTransaction('result_ready', (draftMap, now) => {
        const target = draftMap.get(key);
        if (!target || target.phase !== 'suspended') {
          return { write: false, result: false };
        }
        target.phase = 'result_ready';
        target.resultPayload = assembled;
        target.updatedAt = now;
        return { write: true, result: true };
      });
      committed = txResult === true;
    } catch (err) {
      logWarn(`barrier: failed to persist result_ready for ${barrier.barrierId}: ${err instanceof Error ? err.message : String(err)}`);
      // Re-attach watcher listeners & deadline WITHOUT synchronous recheck so a failing disk never spins.
      const stillSuspended = activeBarriers.get(key);
      if (stillSuspended && stillSuspended.phase === 'suspended') {
        attachBarrierWatcher(key, true);
      }
      return false;
    }
    if (!committed) return false;
    const updated = activeBarriers.get(key);
    if (updated) {
      hostHooks?.onBarrierChanged?.(updated.conversationId);
      // Notification-only wake hint — NEVER grants delivery authority.
      if (!updated.tabDeliberatelyClosed) {
        hostHooks?.wakeBrowser();
      }
    }
    return true;
  });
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

  const evaluateCurrent = (current: DurableWaitBarrierRecord): BarrierEvaluationResult =>
    evaluateCallerBarrierStatus(
      callerForBarrier(current),
      {
        mode: current.mode,
        targets: current.targets,
        urgentPreempt: current.urgentPreempt,
        targetGenerations: barrierTargetGenerations(current)
      },
      approvalCardWaiting,
      conv => hostHooks?.inFlightBridgeCallsForConversation(conv) ?? 0
    );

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
      const evalSnap = evaluateCurrent(current);
      triggerReady(evalSnap, 'deadline_timeout');
      return;
    }
    const evaluation = evaluateCurrent(current);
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
        const latestBarrier = activeBarriers.get(key);
        if (!latestBarrier || latestBarrier.phase !== 'suspended') return;
        const recheck = evaluateCurrent(latestBarrier);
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
    const evalSnap = evaluateCurrent(current);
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
  ensureBarrierAgentProvidersRegistered();
  return withBarrierOpFence(input.key, async () => {
    if (hostHooks?.isAdmissionsPaused?.()) {
      return { ok: false, error: 'admissions_paused' };
    }
    if (!durableWaitBarriersEnabled) {
      return { ok: false, error: 'durable_wait_barriers_disabled' };
    }
    const now = input.now ?? Date.now();
    const workerGenerations: Record<string, BarrierWorkerGenerationRef> = {};
    for (const target of input.targets) {
      workerGenerations[target] = {
        workerId: target,
        conversationId: null,
        commandId: null,
        assignmentSeq: 1
      };
    }
    // Enrich exact worker generation refs (`commandId` + `assignmentSeq`) from live broker.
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
        commandId: info?.activeCommandId ?? info?.lastRevivalCommandId ?? null,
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
      document: structuredClone(input.document),
      sourceAssistantTurn: structuredClone(input.sourceAssistantTurn),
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

    try {
      const txRes = await mutateBarrierTransaction<
        { ok: true; barrier: DurableWaitBarrierRecord } | { ok: false; error: string }
      >(
        'suspend',
        (draftMap) => {
          if (hostHooks?.isAdmissionsPaused?.()) {
            return { write: false, result: { ok: false, error: 'admissions_paused' } };
          }
          if (!durableWaitBarriersEnabled) {
            return { write: false, result: { ok: false, error: 'durable_wait_barriers_disabled' } };
          }
          let liveWaitCount = 0;
          for (const existing of draftMap.values()) {
            if (existing.phase === 'awaiting_consumption') continue;
            liveWaitCount += 1;
            if (existing.conversationId === record.conversationId && existing.key !== record.key) {
              return { write: false, result: { ok: false, error: 'conversation_barrier_already_active' } };
            }
          }
          if (!draftMap.has(record.key) && liveWaitCount >= MAX_ACTIVE_BARRIERS) {
            return { write: false, result: { ok: false, error: 'barrier_capacity_exhausted' } };
          }
          draftMap.set(record.key, record);
          return {
            write: true,
            result: { ok: true, barrier: structuredClone(record) },
            onCommitted: () => {
              attachBarrierWatcher(record.key);
            }
          };
        },
        now
      );
      return txRes ?? { ok: false, error: 'barrier_sidecar_not_durable' };
    } catch (err) {
      return {
        ok: false,
        error: `barrier_sidecar_not_durable: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  });
}

/**
 * Arbitrated read/validation for Claim (`/mcp-bridge/barrier/claim`) inside `withBarrierOpFence(key)` (R1.2).
 */
export async function claimBarrierForDeliveryNow(input: {
  barrierId: string;
  conversationId: string;
  slotId: string | null;
  slotGeneration: number | null;
  document?: BarrierDocumentProvenance | null;
}): Promise<
  | { ok: true; barrier: DurableWaitBarrierRecord }
  | { ok: false; reason: string; phase?: DurableBarrierPhase; unknownReason?: string | null }
> {
  const initial = getBarrierById(input.barrierId);
  if (!initial || initial.conversationId !== input.conversationId) {
    return { ok: false, reason: 'barrier_not_found' };
  }
  return withBarrierOpFence(initial.key, async () => {
    const barrier = activeBarriers.get(initial.key);
    if (!barrier || barrier.barrierId !== input.barrierId || barrier.conversationId !== input.conversationId) {
      return { ok: false, reason: 'barrier_not_found' };
    }
    if (hostHooks && !hostHooks.hasAdmittedParentRecord(barrier.key)) {
      return { ok: false, reason: 'parent_ledger_not_admitted', phase: barrier.phase };
    }
    if (barrier.slotId && input.slotId !== barrier.slotId) {
      return { ok: false, reason: 'gemini_slot_mismatch', phase: barrier.phase };
    }
    if (barrier.slotGeneration !== null && input.slotGeneration !== barrier.slotGeneration) {
      return { ok: false, reason: 'gemini_slot_revoked', phase: barrier.phase };
    }
    if (barrier.cancelAmbiguous === true || barrier.phase === 'delivery_unknown') {
      return {
        ok: false,
        reason: 'delivery_outcome_unknown',
        phase: 'delivery_unknown',
        unknownReason: barrier.unknownReason ?? null
      };
    }
    if (barrier.phase !== 'result_ready' || !barrier.resultPayload) {
      return { ok: false, reason: `barrier_not_ready_${barrier.phase}`, phase: barrier.phase };
    }
    if (input.document && !documentsMatchExact(input.document, barrier.document)) {
      return { ok: false, reason: 'document_provenance_mismatch', phase: barrier.phase };
    }
    return { ok: true, barrier: structuredClone(barrier) };
  });
}

/**
 * Explicitly updates `barrier.document` (and optional `sourceAssistantTurn`) ONLY when authorized
 * by an explicit `/gemini/reprove-turn` proof on the same authenticated browser (R2.1 / FC-05).
 */
export async function reproveBarrierDocumentNow(input: {
  barrierId: string;
  conversationId: string;
  slotId: string | null;
  slotGeneration: number | null;
  document: BarrierDocumentProvenance;
  sourceAssistantTurn?: BarrierSourceAssistantTurn;
  now?: number;
}): Promise<{ ok: true; barrier: DurableWaitBarrierRecord } | { ok: false; reason: string }> {
  const initial = getBarrierById(input.barrierId);
  if (!initial || initial.conversationId !== input.conversationId) {
    return { ok: false, reason: 'barrier_not_found' };
  }
  return withBarrierOpFence(initial.key, async () => {
    const barrier = activeBarriers.get(initial.key);
    if (!barrier || barrier.barrierId !== input.barrierId || barrier.conversationId !== input.conversationId) {
      return { ok: false, reason: 'barrier_not_found' };
    }
    if (barrier.slotId && input.slotId !== barrier.slotId) {
      return { ok: false, reason: 'gemini_slot_mismatch' };
    }
    if (barrier.slotGeneration !== null && input.slotGeneration !== barrier.slotGeneration) {
      return { ok: false, reason: 'gemini_slot_revoked' };
    }
    if (input.document.browserId !== barrier.document.browserId) {
      return { ok: false, reason: 'browser_provenance_mismatch' };
    }
    if (barrier.phase !== 'suspended' && barrier.phase !== 'result_ready') {
      return { ok: false, reason: `invalid_phase_${barrier.phase}` };
    }
    try {
      const updated = await mutateBarrierTransaction<DurableWaitBarrierRecord | null>(
        'reprove_document',
        (draftMap, txNow) => {
          const target = draftMap.get(initial.key);
          if (!target || (target.phase !== 'suspended' && target.phase !== 'result_ready')) {
            return { write: false, result: null };
          }
          target.document = structuredClone(input.document);
          if (input.sourceAssistantTurn) {
            target.sourceAssistantTurn = structuredClone(input.sourceAssistantTurn);
          }
          target.updatedAt = txNow;
          return { write: true, result: structuredClone(target) };
        },
        input.now
      );
      if (!updated) return { ok: false, reason: 'barrier_not_found' };
      return { ok: true, barrier: updated };
    } catch {
      return { ok: false, reason: 'barrier_sidecar_not_durable' };
    }
  });
}

/**
 * Durable DELIVERY_INTENT fsynced BEFORE extension clicks Send for a `result_ready` barrier.
 * Arbitrated via `withBarrierOpFence(key)` and persisted via `mutateBarrierTransaction`.
 * Enforces exact document provenance (no silent overwrite), `priorRowAnchorId` strictness,
 * and `observedPriorAssistantId` match against `sourceAssistantTurn.messageId` (R2.1 / FC-05).
 */
export async function armBarrierDeliveryIntentNow(
  input: ArmBarrierDeliveryIntentInput
): Promise<
  | { authorized: true; barrier: DurableWaitBarrierRecord; payloadSha256: string }
  | { authorized: false; reason: string }
> {
  const initial = getBarrierById(input.barrierId);
  if (!initial || initial.conversationId !== input.conversationId) {
    return { authorized: false, reason: 'barrier_not_found' };
  }
  return withBarrierOpFence(initial.key, async () => {
    const barrier = activeBarriers.get(initial.key);
    if (!barrier || barrier.barrierId !== input.barrierId || barrier.conversationId !== input.conversationId) {
      return { authorized: false, reason: 'barrier_not_found' };
    }
    if (barrier.phase === 'awaiting_consumption') {
      return { authorized: false, reason: 'invalid_phase_awaiting_consumption' };
    }
    if (hostHooks && !hostHooks.hasAdmittedParentRecord(barrier.key)) {
      return { authorized: false, reason: 'parent_ledger_not_admitted' };
    }
    if (barrier.cancelAmbiguous === true || barrier.phase === 'delivery_unknown') {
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
    // R2.1 / FC-05 / P0-2: Never silently overwrite `barrier.document`.
    // Legitimate document reproof happens ONLY via `reproveBarrierDocumentNow()` (`/gemini/reprove-turn`).
    if (!documentsMatchExact(input.document, barrier.document)) {
      return { authorized: false, reason: 'document_provenance_mismatch' };
    }
    const priorRowAnchorId = typeof input.priorRowAnchorId === 'string' ? input.priorRowAnchorId.trim() : '';
    if (input.requireStrictProof !== false && !priorRowAnchorId) {
      return { authorized: false, reason: 'missing_prior_row_anchor' };
    }
    if (
      barrier.sourceAssistantTurn.messageId &&
      input.observedPriorAssistantId !== undefined
    ) {
      const observedAssistant =
        typeof input.observedPriorAssistantId === 'string' ? input.observedPriorAssistantId.trim() : '';
      if (observedAssistant !== barrier.sourceAssistantTurn.messageId) {
        return { authorized: false, reason: 'source_assistant_turn_mismatch' };
      }
    }
    if (
      typeof input.expectedCanonicalPayloadSha256 === 'string' &&
      input.expectedCanonicalPayloadSha256.trim().length > 0 &&
      barrier.resultPayload.canonicalPayloadSha256 &&
      input.expectedCanonicalPayloadSha256.trim().toLowerCase() !==
        barrier.resultPayload.canonicalPayloadSha256.toLowerCase()
    ) {
      return { authorized: false, reason: 'canonical_payload_hash_mismatch' };
    }

    const payloadSha256 = canonicalBarrierPayloadSha256(input.payloadText);
    try {
      const txRes = await mutateBarrierTransaction<
        | { authorized: true; barrier: DurableWaitBarrierRecord; payloadSha256: string }
        | { authorized: false; reason: string }
      >(
        'delivery_intent',
        (draftMap, txNow) => {
          const target = draftMap.get(initial.key);
          if (!target || target.barrierId !== input.barrierId) {
            return { write: false, result: { authorized: false, reason: 'barrier_not_found' } };
          }
          if (target.cancelAmbiguous === true || target.phase === 'delivery_unknown') {
            return { write: false, result: { authorized: false, reason: 'delivery_outcome_unknown' } };
          }
          if (target.phase !== 'result_ready' || !target.resultPayload) {
            return { write: false, result: { authorized: false, reason: `invalid_phase_${target.phase}` } };
          }
          target.phase = 'delivery_intent';
          target.updatedAt = txNow;
          target.deliveryReceipt = {
            deliveryAttemptId: input.deliveryAttemptId,
            intentAt: txNow,
            payloadSha256,
            document: structuredClone(target.document),
            priorRowAnchorId: priorRowAnchorId || null
          };
          return {
            write: true,
            result: { authorized: true, barrier: structuredClone(target), payloadSha256 }
          };
        },
        input.now
      );
      return txRes ?? { authorized: false, reason: 'delivery_intent_not_durable' };
    } catch {
      hostHooks?.onBarrierChanged?.(barrier.conversationId);
      return { authorized: false, reason: 'delivery_intent_not_durable' };
    }
  });
}

async function markBarrierDeliveryUnknownUnlocked(
  key: string,
  deliveryAttemptId: string,
  reason: string
): Promise<boolean> {
  try {
    const res = await mutateBarrierTransaction<boolean>('delivery_unknown', (draftMap, txNow) => {
      const target = draftMap.get(key);
      if (
        !target ||
        target.phase !== 'delivery_intent' ||
        target.deliveryReceipt?.deliveryAttemptId !== deliveryAttemptId
      ) {
        return { write: false, result: false };
      }
      target.phase = 'delivery_unknown';
      target.unknownReason = reason.slice(0, 160);
      target.updatedAt = txNow;
      const convId = target.conversationId;
      return {
        write: true,
        result: true,
        onCommitted: () => {
          hostHooks?.onBarrierChanged?.(convId);
        }
      };
    });
    return res === true;
  } catch {
    return false;
  }
}

/**
 * Marks a post-click unconfirmed delivery as `delivery_unknown` (NEVER reverts to `result_ready`!).
 */
export async function markBarrierDeliveryUnknownNow(
  barrierId: string,
  deliveryAttemptId: string,
  reason: string
): Promise<boolean> {
  const initial = getBarrierById(barrierId);
  if (!initial) return false;
  return withBarrierOpFence(initial.key, () =>
    markBarrierDeliveryUnknownUnlocked(initial.key, deliveryAttemptId, reason)
  );
}

/**
 * Pre-click abort ONLY when extension proves `clicked === false` before DOM click occurred.
 */
export async function abortBarrierDeliveryPreClickNow(
  barrierId: string,
  deliveryAttemptId: string
): Promise<boolean> {
  const initial = getBarrierById(barrierId);
  if (!initial) return false;
  return withBarrierOpFence(initial.key, async () => {
    try {
      const res = await mutateBarrierTransaction<boolean>('delivery_intent_abort', (draftMap, txNow) => {
        const target = draftMap.get(initial.key);
        if (
          !target ||
          target.barrierId !== barrierId ||
          target.phase !== 'delivery_intent' ||
          target.deliveryReceipt?.deliveryAttemptId !== deliveryAttemptId
        ) {
          return { write: false, result: false };
        }
        target.phase = 'result_ready';
        delete target.deliveryReceipt;
        target.updatedAt = txNow;
        return { write: true, result: true };
      });
      return res === true;
    } catch {
      return false;
    }
  });
}

/**
 * Reconciles a single Parent `deliveryWitness`'s `deliveredReportIds` against Swarm inbox (Stage 2 + Stage 3).
 * Resolves Compact & Resume conversation lineage via durable session `chatIds`, runs structured
 * `reconcileOfferableAgentMessages`, persists Swarm durably ONLY when `unresolved.length === 0`,
 * and marks Parent `consumptionReconciliation` reconciled ONLY after durable Swarm persist succeeds.
 */
export async function reconcilePendingDeliveryWitnessNow(
  parentKey: string,
  witness: BarrierDeliveryWitness
): Promise<WitnessReconciliationOutcome> {
  ensureBarrierAgentProvidersRegistered();
  const reportIds = [
    ...new Set((witness.deliveredReportIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))
  ];
  if (reportIds.length === 0) {
    if (hostHooks?.markParentConsumptionReconciled) {
      const marked = await hostHooks
        .markParentConsumptionReconciled(parentKey, { status: 'reconciled', reconciledAt: Date.now() })
        .catch(() => false);
      if (!marked) {
        return {
          reconciled: false,
          consumedNow: 0,
          alreadyConsumed: 0,
          unresolvedReportIds: [],
          unresolvedReason: 'parent_reconciliation_mark_failed',
          persisted: true
        };
      }
    }
    return {
      reconciled: true,
      consumedNow: 0,
      alreadyConsumed: 0,
      unresolvedReportIds: [],
      unresolvedReason: null,
      persisted: true
    };
  }

  const lineageConversationIds: string[] = [];
  const pushLineage = (conv: string | null | undefined): void => {
    if (typeof conv === 'string' && conv.trim().length > 0 && !lineageConversationIds.includes(conv.trim())) {
      lineageConversationIds.push(conv.trim());
    }
  };
  pushLineage(witness.conversationId);
  if (witness.sessionId) {
    const session = await getSession(witness.sessionId).catch(() => null);
    if (session) {
      pushLineage(session.conversationId);
      for (const chatId of session.chatIds ?? []) pushLineage(chatId);
    }
  }

  const reconciliation = reconcileOfferableAgentMessages(
    {
      requestId: null,
      conversationId: witness.conversationId,
      sessionId: witness.sessionId,
      runId: witness.primeRunId,
      lineageConversationIds
    },
    reportIds
  );

  if (reconciliation.unresolved.length > 0) {
    if (reconciliation.consumedNow.length > 0) {
      try {
        const persistedPartial = await persistAgentAuthorityNow();
        if (!persistedPartial) await persistCriticalSwarmNow();
      } catch (err) {
        logWarn(
          `barrier: partial report consumption persist failed for ${witness.barrierId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
    const unresolvedReportIds = reconciliation.unresolved.map((entry) => entry.id);
    const unresolvedReason = reconciliation.unresolved.map((entry) => `${entry.id}:${entry.reason}`).join(',');
    return {
      reconciled: false,
      consumedNow: reconciliation.consumedNow.length,
      alreadyConsumed: reconciliation.alreadyConsumed.length,
      unresolvedReportIds,
      unresolvedReason,
      persisted: false
    };
  }

  let persisted = true;
  if (reconciliation.consumedNow.length > 0 || !isSwarmCriticalPersistIdle()) {
    try {
      let ok = await persistAgentAuthorityNow();
      if (!ok) ok = await persistCriticalSwarmNow();
      persisted = ok || !hasSwarmPersistSink();
    } catch (err) {
      persisted = false;
      logWarn(
        `barrier: durable report consumption persist failed for ${witness.barrierId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  if (!persisted) {
    return {
      reconciled: false,
      consumedNow: reconciliation.consumedNow.length,
      alreadyConsumed: reconciliation.alreadyConsumed.length,
      unresolvedReportIds: [],
      unresolvedReason: 'swarm_persist_failed',
      persisted: false
    };
  }

  if (hostHooks?.markParentConsumptionReconciled) {
    const marked = await hostHooks
      .markParentConsumptionReconciled(parentKey, { status: 'reconciled', reconciledAt: Date.now() })
      .catch(() => false);
    if (!marked) {
      return {
        reconciled: false,
        consumedNow: reconciliation.consumedNow.length,
        alreadyConsumed: reconciliation.alreadyConsumed.length,
        unresolvedReportIds: [],
        unresolvedReason: 'parent_reconciliation_mark_failed',
        persisted: true
      };
    }
  }

  return {
    reconciled: true,
    consumedNow: reconciliation.consumedNow.length,
    alreadyConsumed: reconciliation.alreadyConsumed.length,
    unresolvedReportIds: [],
    unresolvedReason: null,
    persisted: true
  };
}

/**
 * Boot & Recovery panel sweep: reconciles all Parent `deliveryWitness` entries still in
 * `consumptionReconciliation.status === 'pending'` and cleans up any remaining sidecar rows
 * once Stage 2 + Stage 3 complete.
 */
export async function reconcileAllPendingDeliveryWitnessesNow(): Promise<{
  total: number;
  reconciled: number;
  pending: number;
  results: Array<{ key: string; barrierId: string; outcome: WitnessReconciliationOutcome }>;
}> {
  ensureBarrierAgentProvidersRegistered();
  const pendingEntries = (hostHooks?.listPendingDeliveryWitnesses?.() ?? []).filter(
    (entry) => entry.reconciliation?.status === 'pending'
  );
  const results: Array<{ key: string; barrierId: string; outcome: WitnessReconciliationOutcome }> = [];
  let reconciled = 0;
  let pending = 0;

  for (const entry of pendingEntries) {
    const outcome = await reconcilePendingDeliveryWitnessNow(entry.key, entry.witness);
    results.push({ key: entry.key, barrierId: entry.witness.barrierId, outcome });
    if (outcome.reconciled) {
      reconciled += 1;
      if (activeBarriers.has(entry.key)) {
        await withBarrierOpFence(entry.key, async () => {
          detachBarrierWatcher(entry.key);
          await mutateBarrierTransaction('cleanup', (draftMap) => {
            if (!draftMap.has(entry.key)) return { write: false, result: false };
            draftMap.delete(entry.key);
            return { write: true, result: true };
          }).catch((err) => {
            logWarn(
              `barrier: deferred sidecar cleanup after witness reconciliation failed for ${entry.witness.barrierId}: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          });
        });
      }
      hostHooks?.onBarrierChanged?.(entry.witness.conversationId);
    } else {
      pending += 1;
    }
  }

  return {
    total: pendingEntries.length,
    reconciled,
    pending,
    results
  };
}

async function confirmBarrierDeliveryUnlocked(
  key: string,
  input: ConfirmBarrierDeliveryInput
): Promise<ConfirmBarrierDeliveryResult> {
  const barrier = activeBarriers.get(key);
  if (!barrier || barrier.barrierId !== input.barrierId || barrier.conversationId !== input.conversationId) {
    return { ok: false, reason: 'barrier_not_found' };
  }
  if (barrier.phase !== 'delivery_intent' && barrier.phase !== 'delivery_unknown') {
    return { ok: false, reason: `invalid_phase_${barrier.phase}` };
  }
  if (!barrier.deliveryReceipt || barrier.deliveryReceipt.deliveryAttemptId !== input.deliveryAttemptId) {
    return { ok: false, reason: 'delivery_attempt_mismatch' };
  }
  const failToUnknownIfIntent = async (reason: string): Promise<ConfirmBarrierDeliveryResult> => {
    if (barrier.phase === 'delivery_intent') {
      await markBarrierDeliveryUnknownUnlocked(barrier.key, input.deliveryAttemptId, reason);
    }
    return { ok: false, reason };
  };
  if (input.ambiguousManualDuplicate === true) {
    return failToUnknownIfIntent('ambiguous_manual_duplicate');
  }
  const acceptedUserMessageId = input.acceptedUserMessageId.trim();
  const strictAckProof = input.requireStrictAckProof === true;
  if (!acceptedUserMessageId) {
    if (strictAckProof) {
      return failToUnknownIfIntent('missing_accepted_user_message_id');
    }
    return { ok: false, reason: 'missing_accepted_user_message_id' };
  }
  if (
    barrier.deliveryReceipt.priorRowAnchorId &&
    acceptedUserMessageId === barrier.deliveryReceipt.priorRowAnchorId
  ) {
    return failToUnknownIfIntent('accepted_message_matches_prior_anchor');
  }
  if (strictAckProof) {
    if (!input.document) {
      return failToUnknownIfIntent('missing_document_provenance');
    }
    if (typeof input.observedPayloadSha256 !== 'string' || input.observedPayloadSha256.trim().length === 0) {
      return failToUnknownIfIntent('missing_payload_hash');
    }
    if (
      barrier.deliveryReceipt.priorRowAnchorId &&
      (typeof input.observedPriorUserRowId !== 'string' || input.observedPriorUserRowId.trim().length === 0)
    ) {
      return failToUnknownIfIntent('missing_prior_row_anchor');
    }
    if (
      barrier.sourceAssistantTurn.messageId &&
      (typeof input.observedPriorAssistantId !== 'string' || input.observedPriorAssistantId.trim().length === 0)
    ) {
      return failToUnknownIfIntent('missing_source_assistant_turn');
    }
  }
  if (input.observedPayloadSha256 !== undefined && input.observedPayloadSha256 !== null) {
    if (input.observedPayloadSha256.trim().toLowerCase() !== barrier.deliveryReceipt.payloadSha256.toLowerCase()) {
      return failToUnknownIfIntent('payload_hash_mismatch');
    }
  }
  if (input.observedPriorUserRowId !== undefined && input.observedPriorUserRowId !== null) {
    if (
      !barrier.deliveryReceipt.priorRowAnchorId ||
      input.observedPriorUserRowId.trim() !== barrier.deliveryReceipt.priorRowAnchorId
    ) {
      return failToUnknownIfIntent('prior_row_anchor_mismatch');
    }
  }
  if (
    input.observedPriorAssistantId !== undefined &&
    input.observedPriorAssistantId !== null &&
    barrier.sourceAssistantTurn.messageId &&
    input.observedPriorAssistantId.trim() !== barrier.sourceAssistantTurn.messageId
  ) {
    return failToUnknownIfIntent('source_assistant_turn_mismatch');
  }
  if (input.document && !documentsMatchExact(input.document, barrier.deliveryReceipt.document)) {
    return failToUnknownIfIntent('document_provenance_mismatch');
  }

  const now = input.now ?? Date.now();
  const payload = barrier.resultPayload;
  const deliveredReportIds = [
    ...new Set((payload?.peekedMessageIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))
  ];
  const deliveryWitness: BarrierDeliveryWitness = {
    parentKey: barrier.key,
    callId: barrier.callId,
    barrierId: barrier.barrierId,
    sessionId: barrier.sessionId,
    conversationId: barrier.conversationId,
    primeRunId: barrier.primeRunId,
    agentCommandId: barrier.agentCommandId,
    sourceAssistantTurn: structuredClone(barrier.sourceAssistantTurn),
    slotId: barrier.slotId,
    slotGeneration: barrier.slotGeneration,
    document: structuredClone(barrier.deliveryReceipt.document),
    deliveryAttemptId: barrier.deliveryReceipt.deliveryAttemptId,
    payloadSha256: barrier.deliveryReceipt.payloadSha256,
    acceptedUserMessageId,
    deliveredAt: now,
    deliveredReportIds
  };
  const initialReconciliation: BarrierConsumptionReconciliation =
    deliveredReportIds.length === 0
      ? { status: 'reconciled', reconciledAt: now }
      : { status: 'pending', unresolvedReportIds: [...deliveredReportIds] };

  const completedResponse = {
    status: 200,
    body: {
      ok: payload?.ok ?? true,
      content: payload?.content ?? [],
      ...(payload?.structuredContent ? { structuredContent: payload.structuredContent } : {}),
      barrierId: barrier.barrierId,
      acceptedUserMessageId,
      deliveredAt: now
    }
  };

  // Stage 1 (FC-02): Parent ledger `completed` + immutable `deliveryWitness` commit FIRST!
  if (hostHooks) {
    const parentResult = await hostHooks.commitParentCompleted(barrier.key, completedResponse, {
      completionKind: 'barrier_delivered',
      completionId: input.deliveryAttemptId,
      deliveryWitness,
      consumptionReconciliation: initialReconciliation
    });
    if (!parentResult.committed) {
      return {
        ok: false,
        reason:
          parentResult.reason ??
          (parentResult.conflict
            ? 'parent_commit_conflict'
            : parentResult.ambiguous
              ? 'parent_commit_ambiguous'
              : 'parent_commit_failed')
      };
    }
  }

  // Stage 2 & Stage 3 (FC-03): Consume exact delivered reports + durable Swarm persist + mark Parent reconciled!
  let consumedMessages = 0;
  if (deliveredReportIds.length > 0) {
    const rec = await reconcilePendingDeliveryWitnessNow(barrier.key, deliveryWitness);
    consumedMessages = rec.consumedNow;
    if (!rec.reconciled) {
      // Delivery succeeded on Parent with durable `deliveryWitness` (status: 'pending') and active offer suppression.
      // Transition sidecar to `awaiting_consumption` (preserving `pinnedPriorBatchKeys` & `workerGenerations` pins,
      // clearing active delivery intent, NEVER leaving it in `delivery_intent` or `delivery_unknown`!).
      detachBarrierWatcher(barrier.key);
      try {
        await mutateBarrierTransaction(
          'awaiting_consumption',
          (draftMap, txNow) => {
            const target = draftMap.get(barrier.key);
            if (!target) return { write: false, result: false };
            target.phase = 'awaiting_consumption';
            delete target.deliveryReceipt;
            delete target.unknownReason;
            delete target.cancelAmbiguous;
            target.updatedAt = txNow;
            return { write: true, result: true };
          },
          now
        );
      } catch (err) {
        logWarn(
          `barrier: failed to persist awaiting_consumption for ${barrier.barrierId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        const live = activeBarriers.get(barrier.key);
        if (live) {
          live.phase = 'awaiting_consumption';
          delete live.deliveryReceipt;
          delete live.unknownReason;
          delete live.cancelAmbiguous;
          live.updatedAt = now;
        }
      }
      hostHooks?.onBarrierChanged?.(barrier.conversationId);
      return {
        ok: true,
        consumedMessages,
        key: barrier.key,
        reconciliationPending: true,
        unresolvedReportIds: rec.unresolvedReportIds
      };
    }
  }

  // Stage 4: Sidecar cleanup ONLY after Stage 1, Stage 2, and Stage 3 succeeded!
  detachBarrierWatcher(barrier.key);
  try {
    await mutateBarrierTransaction(
      'cleanup',
      (draftMap) => {
        if (!draftMap.has(barrier.key)) return { write: false, result: false };
        draftMap.delete(barrier.key);
        return { write: true, result: true };
      },
      now
    );
  } catch (err) {
    // Parent is ALREADY durably `completed` & reconciled; next boot reconciliation discards stale sidecar!
    logWarn(
      `barrier: sidecar cleanup after terminal parent commit deferred for ${barrier.barrierId}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  hostHooks?.onBarrierChanged?.(barrier.conversationId);
  return { ok: true, consumedMessages, key: barrier.key };
}

/**
 * 4-stage terminal commit on `delivery_confirmed` (Addendum 1 + FC-02 + FC-03).
 */
export async function confirmBarrierDeliveryNow(
  input: ConfirmBarrierDeliveryInput
): Promise<ConfirmBarrierDeliveryResult> {
  ensureBarrierAgentProvidersRegistered();
  const initial = getBarrierById(input.barrierId);
  if (!initial || initial.conversationId !== input.conversationId) {
    return { ok: false, reason: 'barrier_not_found' };
  }
  return withBarrierOpFence(initial.key, () => confirmBarrierDeliveryUnlocked(initial.key, input));
}

async function cancelBarrierUnlocked(
  key: string,
  conversationId: string,
  kind: 'cancel_wait' | 'cancel_delivery' | 'compact_handoff' | 'user_interjection' | 'stop',
  reason: string,
  options?: { allowDismissUnknown?: boolean }
): Promise<{ cancelled: boolean; barrierId?: string; preservedReports: number; blockedByPhase?: DurableBarrierPhase }> {
  const barrier = activeBarriers.get(key);
  if (!barrier || barrier.conversationId !== conversationId) {
    return { cancelled: false, preservedReports: 0 };
  }
  if (barrier.phase === 'awaiting_consumption') {
    return {
      cancelled: false,
      barrierId: barrier.barrierId,
      preservedReports: barrier.resultPayload?.peekedMessageIds.length ?? 0,
      blockedByPhase: 'awaiting_consumption'
    };
  }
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
      await markBarrierDeliveryUnknownUnlocked(barrier.key, attemptId, `cancelled_during_delivery_intent:${kind}`);
    }
    return {
      cancelled: false,
      barrierId: barrier.barrierId,
      preservedReports: barrier.resultPayload?.peekedMessageIds.length ?? 0,
      blockedByPhase: 'delivery_unknown'
    };
  }

  // Cancels BOTH `suspended` and `result_ready` cleanly for user_interjection/cancel_wait/cancel_delivery/stop/compact_handoff!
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
    const parentResult = await hostHooks.commitParentCompleted(barrier.key, completedResponse, {
      completionKind: 'barrier_cancelled',
      completionId: `cancel_${barrier.barrierId}_${kind}_${Date.now()}`
    });
    if (!parentResult.committed) {
      if (parentResult.ambiguous === true) {
        // FC-01 + P1-1: Ambiguous parent cancel write -> fail closed in Lane B (`cancelAmbiguous = true` / `delivery_unknown`)
        // so any subsequent Delivery Arm MUST return `authorized: false` (409), even if sidecar write also fails!
        await mutateBarrierTransaction('delivery_unknown', (draftMap, txNow) => {
          const target = draftMap.get(barrier.key);
          if (!target) return { write: false, result: false };
          target.phase = 'delivery_unknown';
          target.cancelAmbiguous = true;
          target.unknownReason = `cancel_parent_commit_ambiguous:${kind}`.slice(0, 160);
          target.updatedAt = txNow;
          return { write: true, result: true };
        }).catch(() => {
          const live = activeBarriers.get(barrier.key);
          if (live) {
            live.phase = 'delivery_unknown';
            live.cancelAmbiguous = true;
            live.unknownReason = `cancel_parent_commit_ambiguous:${kind}`.slice(0, 160);
            live.updatedAt = Date.now();
          }
        });
        hostHooks?.onBarrierChanged?.(conversationId);
        return {
          cancelled: false,
          barrierId: barrier.barrierId,
          preservedReports,
          blockedByPhase: 'delivery_unknown'
        };
      }
      // If an operator explicitly dismissed an ambiguous/unknown barrier whose Parent already completed earlier,
      // clean up the stale sidecar row safely.
      const parentAlreadyTerminal =
        allowDismiss &&
        barrier.cancelAmbiguous === true &&
        (parentResult.conflict === true || !hostHooks.hasAdmittedParentRecord(barrier.key));
      if (!parentAlreadyTerminal) {
        const stillSuspended = activeBarriers.get(barrier.key);
        if (stillSuspended && stillSuspended.phase === 'suspended') {
          attachBarrierWatcher(barrier.key, true);
        }
        return { cancelled: false, barrierId: barrier.barrierId, preservedReports };
      }
    }
  }

  try {
    await mutateBarrierTransaction('cancellation', (draftMap) => {
      if (!draftMap.has(barrier.key)) return { write: false, result: false };
      draftMap.delete(barrier.key);
      return { write: true, result: true };
    });
  } catch (err) {
    logWarn(`barrier: cancellation sidecar cleanup deferred for ${barrier.barrierId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  hostHooks?.onBarrierChanged?.(conversationId);
  return { cancelled: true, barrierId: barrier.barrierId, preservedReports };
}

/**
 * 4-way cancellation helper: cancels ONLY wait or delivery (NEVER kills workers, NEVER consumes reports).
 * Arbitrated via `withBarrierOpFence(key)` against Delivery Arm / Claim / ACK (FC-01).
 */
export async function cancelBarrierForConversationNow(
  conversationId: string,
  kind: 'cancel_wait' | 'cancel_delivery' | 'compact_handoff' | 'user_interjection' | 'stop',
  reason: string,
  options?: { allowDismissUnknown?: boolean }
): Promise<{ cancelled: boolean; barrierId?: string; preservedReports: number; blockedByPhase?: DurableBarrierPhase }> {
  const initial = getBarrierForConversation(conversationId);
  if (!initial) return { cancelled: false, preservedReports: 0 };
  return withBarrierOpFence(initial.key, () =>
    cancelBarrierUnlocked(initial.key, conversationId, kind, reason, options)
  );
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
  const initial = getBarrierById(input.barrierId);
  if (!initial || initial.conversationId !== input.conversationId) {
    return { reconciled: false, phase: 'delivery_unknown', reason: 'barrier_not_found' };
  }
  return withBarrierOpFence(initial.key, async () => {
    const barrier = activeBarriers.get(initial.key);
    if (!barrier || barrier.barrierId !== input.barrierId || barrier.conversationId !== input.conversationId) {
      return { reconciled: false, phase: 'delivery_unknown', reason: 'barrier_not_found' };
    }
    if (barrier.phase !== 'delivery_unknown' || !barrier.deliveryReceipt) {
      return { reconciled: false, phase: barrier.phase, reason: `invalid_phase_${barrier.phase}` };
    }
    if (barrier.cancelAmbiguous === true) {
      return { reconciled: false, phase: 'delivery_unknown', reason: 'cancel_outcome_ambiguous' };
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
    const observedHash = canonicalBarrierPayloadSha256(input.observedText);
    if (observedHash !== barrier.deliveryReceipt.payloadSha256) {
      return { reconciled: false, phase: 'delivery_unknown', reason: 'payload_hash_mismatch' };
    }
    const confirmed = await confirmBarrierDeliveryUnlocked(barrier.key, {
      barrierId: barrier.barrierId,
      conversationId: barrier.conversationId,
      deliveryAttemptId: barrier.deliveryReceipt.deliveryAttemptId,
      acceptedUserMessageId: input.observedMessageId,
      observedPayloadSha256: observedHash,
      observedPriorUserRowId: input.priorRowAnchorId,
      ambiguousManualDuplicate: input.ambiguousManualDuplicate,
      now: input.observedAt
    });
    if (!confirmed.ok) {
      return { reconciled: false, phase: 'delivery_unknown', reason: confirmed.reason };
    }
    return { reconciled: true, phase: 'completed', reason: 'reconciled_confirmed' };
  });
}

/**
 * Explicit user resolution for `delivery_unknown` (retry requires `userConfirmedDuplicateRisk: true`).
 */
export async function resolveUnknownBarrierByUserNow(input: {
  barrierId: string;
  action: 'retry' | 'dismiss';
  userConfirmedDuplicateRisk?: boolean;
}): Promise<{ ok: boolean; reason?: string }> {
  const initial = getBarrierById(input.barrierId);
  if (!initial) {
    return { ok: false, reason: 'no_unknown_barrier' };
  }
  return withBarrierOpFence(initial.key, async () => {
    const barrier = activeBarriers.get(initial.key);
    if (!barrier || barrier.barrierId !== input.barrierId || barrier.phase !== 'delivery_unknown') {
      return { ok: false, reason: 'no_unknown_barrier' };
    }
    if (input.action === 'retry') {
      if (barrier.cancelAmbiguous === true) {
        return { ok: false, reason: 'cancel_outcome_ambiguous' };
      }
      if (input.userConfirmedDuplicateRisk !== true) {
        return { ok: false, reason: 'duplicate_risk_confirmation_required' };
      }
      try {
        const res = await mutateBarrierTransaction<boolean>('user_retry_unknown', (draftMap, txNow) => {
          const target = draftMap.get(initial.key);
          if (!target || target.phase !== 'delivery_unknown' || target.cancelAmbiguous === true) {
            return { write: false, result: false };
          }
          target.phase = 'result_ready';
          delete target.deliveryReceipt;
          delete target.unknownReason;
          target.updatedAt = txNow;
          const convId = target.conversationId;
          return {
            write: true,
            result: true,
            onCommitted: () => {
              hostHooks?.onBarrierChanged?.(convId);
            }
          };
        });
        return res === true ? { ok: true } : { ok: false, reason: 'no_unknown_barrier' };
      } catch {
        return { ok: false, reason: 'barrier_sidecar_not_durable' };
      }
    }
    const cancelled = await cancelBarrierUnlocked(
      barrier.key,
      barrier.conversationId,
      'cancel_delivery',
      'user_dismissed_unknown_delivery',
      { allowDismissUnknown: true }
    );
    return cancelled.cancelled ? { ok: true } : { ok: false, reason: 'dismiss_failed' };
  });
}

/**
 * Returns structured Recovery panel items covering both `delivery_unknown` barriers
 * and Parent `deliveryWitness` entries awaiting consumption reconciliation.
 */
export function listOperatorRecoveryBarriers(): OperatorRecoveryBarrierItem[] {
  const items: OperatorRecoveryBarrierItem[] = [];
  for (const barrier of activeBarriers.values()) {
    if (barrier.phase !== 'delivery_unknown') continue;
    items.push({
      kind: 'delivery_unknown',
      key: barrier.key,
      barrierId: barrier.barrierId,
      callId: barrier.callId,
      sessionId: barrier.sessionId,
      conversationId: barrier.conversationId,
      primeRunId: barrier.primeRunId,
      phase: barrier.phase,
      reason: barrier.unknownReason ?? null,
      ...(barrier.cancelAmbiguous === true ? { cancelAmbiguous: true } : {}),
      deliveredReportIds: [...(barrier.resultPayload?.peekedMessageIds ?? [])],
      unresolvedReportIds: [...(barrier.resultPayload?.peekedMessageIds ?? [])],
      deliveryAttemptId: barrier.deliveryReceipt?.deliveryAttemptId ?? null,
      acceptedUserMessageId: barrier.deliveryReceipt?.acceptedUserMessageId ?? null,
      payloadSha256: barrier.deliveryReceipt?.payloadSha256 ?? barrier.resultPayload?.canonicalPayloadSha256 ?? null,
      createdAt: barrier.createdAt,
      updatedAt: barrier.updatedAt,
      canRetryWithDuplicateRisk: barrier.cancelAmbiguous !== true,
      canDismiss: true,
      canReconcileConsumption: false
    });
  }
  const pendingWitnesses = hostHooks?.listPendingDeliveryWitnesses?.() ?? [];
  for (const entry of pendingWitnesses) {
    if (entry.reconciliation?.status !== 'pending') continue;
    const { key, witness, reconciliation } = entry;
    items.push({
      kind: 'pending_consumption_reconciliation',
      key,
      barrierId: witness.barrierId,
      callId: witness.callId,
      sessionId: witness.sessionId,
      conversationId: witness.conversationId,
      primeRunId: witness.primeRunId,
      phase: 'completed',
      reason: reconciliation.unresolvedReason ?? 'consumption_reconciliation_pending',
      deliveredReportIds: [...witness.deliveredReportIds],
      unresolvedReportIds: [...(reconciliation.unresolvedReportIds ?? witness.deliveredReportIds)],
      deliveryAttemptId: witness.deliveryAttemptId,
      acceptedUserMessageId: witness.acceptedUserMessageId,
      payloadSha256: witness.payloadSha256,
      createdAt: witness.deliveredAt,
      updatedAt: witness.deliveredAt,
      canRetryWithDuplicateRisk: false,
      canDismiss: false,
      canReconcileConsumption: true
    });
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items;
}

/**
 * Differentiates deliberate user tab close (`deliberateClose: true`) from Chrome Memory Saver discard.
 */
export async function noteBarrierTabLifecycle(
  conversationId: string,
  event: 'deliberate_close' | 'discarded' | 'reopened'
): Promise<void> {
  const initial = getBarrierForConversation(conversationId);
  if (!initial) return;
  await withBarrierOpFence(initial.key, async () => {
    await mutateBarrierTransaction(`tab_${event}`, (draftMap, txNow) => {
      const target = draftMap.get(initial.key);
      if (!target) return { write: false, result: undefined };
      if (event === 'deliberate_close') {
        target.tabDeliberatelyClosed = true;
        target.tabDiscarded = false;
      } else if (event === 'discarded') {
        target.tabDiscarded = true;
      } else {
        target.tabDeliberatelyClosed = false;
        target.tabDiscarded = false;
      }
      target.updatedAt = txNow;
      return { write: true, result: undefined };
    }).catch(() => undefined);
  });
}

/**
 * Feature flag toggle mid-flight:
 * - When turned OFF: gracefully wakes any `suspended` barriers early into `result_ready` so pending
 *   results are delivered safely, while keeping `delivery_unknown` anti-replay fences 100% ACTIVE!
 */
export async function setDurableWaitBarriersEnabled(enabled: boolean): Promise<void> {
  durableWaitBarriersEnabled = enabled;
  if (enabled) return;
  // Drain in-flight barrier writes before and after waking suspended barriers so no barrier
  // can slip into `suspended` across the disable boundary (P2-4).
  for (let pass = 0; pass < 4; pass += 1) {
    await barrierWriteChain.catch(() => undefined);
    if (durableWaitBarriersEnabled) return;
    const suspendedKeys = [...activeBarriers.values()]
      .filter(b => b.phase === 'suspended')
      .map(b => b.key);
    if (suspendedKeys.length === 0) break;
    for (const key of suspendedKeys) {
      if (durableWaitBarriersEnabled) return;
      const barrier = activeBarriers.get(key);
      if (!barrier || barrier.phase !== 'suspended') continue;
      const evaluation = evaluateCallerBarrierStatus(
        callerForBarrier(barrier),
        {
          mode: barrier.mode,
          targets: barrier.targets,
          urgentPreempt: barrier.urgentPreempt,
          targetGenerations: barrierTargetGenerations(barrier)
        },
        approvalCardWaiting,
        conv => hostHooks?.inFlightBridgeCallsForConversation(conv) ?? 0
      );
      await transitionBarrierToResultReady(key, evaluation, 'feature_disabled_early_wake');
    }
  }
  await barrierWriteChain.catch(() => undefined);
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
 * Deterministic Cross-File Boot Reconciliation (Addendum 1 + R1.1 + RC-02/RC-14).
 * Called inside `ensureMcpBridgeLedger` BEFORE `admitted` parent records are turned into `call_outcome_unknown`.
 * Validates `slotId` when parent carries `slotId` and returns `ownedAdmittedKeys` strictly inside
 * `mutateBarrierTransaction('boot_reconcile', ...)`.
 */
export async function reconcileBarriersWithParentLedger(
  parentRecords: ReadonlyMap<
    string,
    {
      key: string;
      callId: string;
      conversationId?: string;
      slotId?: string | null;
      state: 'admitted' | 'completed';
      consumptionReconciliation?: { status?: 'pending' | 'reconciled' } | null;
    }
  >,
  options?: { deferWatchers?: boolean }
): Promise<Set<string>> {
  ensureBarrierAgentProvidersRegistered();
  const saved = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);

  const ownedAdmittedKeys =
    (await mutateBarrierTransaction<Set<string>>('boot_reconcile', (draftMap, now) => {
      draftMap.clear();
      const owned = new Set<string>();
      if (!saved || saved.version !== MCP_BRIDGE_BARRIERS_SCHEMA_VERSION || !Array.isArray(saved.barriers)) {
        return {
          write: false,
          publish: true,
          result: owned,
          onCommitted: detachAllBarrierWatchers
        };
      }

      let sidecarDirty = false;
      const seenConversations = new Set<string>();
      let activeWaitCount = 0;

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
        const slotMismatch =
          parent !== undefined &&
          parent.slotId !== undefined &&
          (parent.slotId ?? null) !== (raw.slotId ?? null);
        const identityInvalid =
          !parent ||
          parent.callId !== raw.callId ||
          (parent.conversationId && parent.conversationId !== raw.conversationId) ||
          slotMismatch ||
          draftMap.has(raw.key);

        if (identityInvalid) {
          sidecarDirty = true;
          logInfo(
            `barrier: pruned orphan/terminal/mismatched sidecar entry ${raw.barrierId} (parent=${parent?.state ?? 'missing'}${slotMismatch ? ', slot_mismatch' : ''})`
          );
          continue;
        }

        // P1-3: Parent completed with pending report consumption -> retain sidecar in `awaiting_consumption`
        // so `pinnedPriorBatchKeys` & `workerGenerations` stay protected across boot until Stage 2+3+4 finish!
        if (parent.state === 'completed' && parent.consumptionReconciliation?.status === 'pending') {
          const record: DurableWaitBarrierRecord = structuredClone(raw);
          if (
            record.phase !== 'awaiting_consumption' ||
            record.deliveryReceipt !== undefined ||
            record.unknownReason !== undefined ||
            record.cancelAmbiguous !== undefined
          ) {
            record.phase = 'awaiting_consumption';
            delete record.deliveryReceipt;
            delete record.unknownReason;
            delete record.cancelAmbiguous;
            record.updatedAt = now;
            sidecarDirty = true;
          }
          draftMap.set(record.key, record);
          continue;
        }

        // Addendum 1 Rule 3: Sidecar NEVER grants authority or resurrects when parent is already terminal
        // (`completed` with no pending consumption), or exceeds active conversation/capacity bounds.
        if (
          parent.state !== 'admitted' ||
          seenConversations.has(raw.conversationId) ||
          activeWaitCount >= MAX_ACTIVE_BARRIERS
        ) {
          sidecarDirty = true;
          logInfo(
            `barrier: pruned orphan/terminal/mismatched sidecar entry ${raw.barrierId} (parent=${parent.state})`
          );
          continue;
        }

        const record: DurableWaitBarrierRecord = structuredClone(raw);
        // Addendum 1 Rule 4: Crash during `delivery_intent` ALWAYS becomes `delivery_unknown` (never ready/replay!).
        if (record.phase === 'delivery_intent') {
          record.phase = 'delivery_unknown';
          record.unknownReason = 'process_restarted_during_delivery_intent';
          record.updatedAt = now;
          sidecarDirty = true;
        } else if (record.phase === 'awaiting_consumption') {
          record.phase = 'delivery_unknown';
          record.unknownReason = 'corrupted_awaiting_consumption_with_admitted_parent';
          record.updatedAt = now;
          sidecarDirty = true;
        }
        draftMap.set(record.key, record);
        seenConversations.add(record.conversationId);
        activeWaitCount += 1;
        owned.add(record.key);
      }

      return {
        write: sidecarDirty,
        publish: !sidecarDirty,
        result: owned,
        onCommitted: detachAllBarrierWatchers
      };
    })) ?? new Set<string>();

  // Re-attach watchers for all restored `suspended` barriers unless deferred until parent ledger repopulation.
  if (options?.deferWatchers !== true) {
    startRestoredBarrierWatchers();
  }

  return ownedAdmittedKeys;
}

export function resetBarriersForTests(): void {
  detachAllBarrierWatchers();
  activeBarriers.clear();
  pinnedPriorKeyRefCount.clear();
  inFlightPriorKeyPins.clear();
  barrierOpChains.clear();
  durableWaitBarriersEnabled = true;
  writeFaultHookForTests = null;
  barrierWriteChain = Promise.resolve();
  barrierWriteInFlightCount = 0;
  ensureBarrierAgentProvidersRegistered();
}
