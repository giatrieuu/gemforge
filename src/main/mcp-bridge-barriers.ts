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
import type { AuthoritativeStoreHealth, AuthoritativeStoreHealthStatus } from '../shared/types.js';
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
  setReportCustodyReadinessProvider,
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

export type BarrierDeliveryMode = 'canonical' | 'archived';

export interface BarrierPinnedPriorOutput {
  key: string;
  callId: string;
  surface: string | null;
  name: string | null;
  status: number;
  body: unknown;
}

export interface BarrierAuthorizedArchivedDelivery {
  /** Exact server-rendered archive-pointer `cos-mcp-result` delivery text. */
  deliveryText: string;
  /** Canonical SHA-256 digest of `deliveryText`. */
  payloadSha256: string;
  /** Verified archived artifact identifier/path proven accessible by the server. */
  archivedArtifactPath: string;
  /** Exact report IDs proven preserved inside the archived representation. */
  archivedReportIds: string[];
  /** Exact pinned prior-batch keys proven preserved inside the archived representation. */
  preservedPriorBatchKeys: string[];
}

export interface BarrierDeliveryReceipt {
  deliveryAttemptId: string;
  intentAt: number;
  payloadSha256: string;
  document: BarrierDocumentProvenance;
  priorRowAnchorId?: string | null;
  acceptedUserMessageId?: string | null;
  confirmedAt?: number | null;
  /** Immutable assembled result revision bound when this delivery intent was armed (FP-B). */
  resultRevision?: string | null;
  /** Server-authorized delivery mode bound when this delivery intent was armed (FP-B). */
  deliveryMode?: BarrierDeliveryMode;
  /** Exact report IDs proven included in the authorized delivered representation (never consume omitted IDs). */
  deliveredReportIds?: string[];
}

export interface BarrierAssembledResult {
  ok: boolean;
  wakeReason: string;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  /** Immutable UUID minted once when this barrier result is assembled (Gate FP-B / B1). */
  resultRevision?: string;
  /** Exact server-rendered canonical `cos-mcp-result` envelope preserving pinned priorOutputs + barrier result. */
  canonicalDeliveryText?: string;
  /** Canonical SHA-256 digest of the server-authorized `canonicalDeliveryText` (or legacy text when absent). */
  canonicalPayloadSha256?: string;
  /** Exact report IDs verified included inside `canonicalDeliveryText`. */
  canonicalReportIds?: string[];
  /** Optional server-authorized archived delivery envelope verified accessible & lossless by server. */
  archivedDelivery?: BarrierAuthorizedArchivedDelivery;
  /** Non-empty if any pinned prior-batch sibling output was missing or compacted at assembly time. */
  missingPinnedPriorBatchKeys?: string[];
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
  /** Private witness from the wait admission. Never project this onto /activity. */
  transcriptSha256?: string;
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
  /** Exact report IDs authorized & delivered for `awaiting_consumption` suppression without over-suppressing unarchived reports (P3-1). */
  deliveredReportIds?: string[];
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

export interface BarrierWitnessEntry {
  key: string;
  witness: BarrierDeliveryWitness;
  reconciliation: BarrierConsumptionReconciliation;
  source?: 'committed_pending' | 'pending_completion' | 'ambiguous_overlay';
}

export interface BarrierHostHooks {
  /** Returns count of active/admitted in-flight MCP bridge calls for a worker conversation. */
  inFlightBridgeCallsForConversation: (conversationId: string) => number;
  /** Notification-only wake hint (WebSocket /wake); NEVER grants delivery authority. */
  wakeBrowser: (conversationId: string) => void;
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
  /**
   * Custody-suppression witness query (Gate FP-A / LC-01):
   * Union of committed pending witnesses + pending parent completion overlays + ambiguous completion overlays.
   * Used ONLY for offer suppression & unresolved/quiescence accounting — NEVER for report consumption!
   */
  listCustodyDeliveryWitnesses?: () => BarrierWitnessEntry[];
  /**
   * Consumption-authority witness query (Gate FP-A / LC-01):
   * STRICTLY verified durably committed parent terminal witnesses (`mcpBridgeCallRecords` only,
   * `consumptionReconciliation.status === 'pending'`). NEVER returns provisional or ambiguous overlays!
   */
  listCommittedPendingDeliveryWitnesses?: () => BarrierWitnessEntry[];
  /**
   * Legacy alias — strictly committed pending delivery witnesses ONLY so no caller can accidentally
   * consume provisional or ambiguous overlays.
   */
  listPendingDeliveryWitnesses?: () => BarrierWitnessEntry[];
  /** Resolves pinned prior-batch sibling outputs from parent ledger in exact order (Gate FP-B / B1). */
  resolvePinnedPriorOutputs?: (pinnedPriorBatchKeys: readonly string[]) => {
    ok: boolean;
    missingKeys: string[];
    outputs: BarrierPinnedPriorOutput[];
  };
  /** Optional server-side builder for an authorized archived delivery envelope (Gate FP-B / B1). */
  buildAuthorizedArchivedDelivery?: (
    barrier: DurableWaitBarrierRecord,
    priorOutputs: readonly BarrierPinnedPriorOutput[],
    barrierBodyText: string,
    peekedReportIds: readonly string[]
  ) => Promise<BarrierAuthorizedArchivedDelivery | null>;
  /** Optional server-side verification that an authorized archived artifact is still valid & accessible (Gate FP-B / B1). */
  verifyAuthorizedArchivedDelivery?: (
    barrier: DurableWaitBarrierRecord,
    archived: BarrierAuthorizedArchivedDelivery
  ) => Promise<boolean>;
  /**
   * Fresh synchronous delivery-authority validation invoked immediately before `writeDurableNow`
   * AND immediately after `writeDurableNow` returns inside `armBarrierDeliveryIntentNow` (Gate FP-B / B3).
   */
  /** Optional for standalone tests; production bridge pins the freshly admitted parent and exact lease. */
  isCurrentProcessBarrierOwner?: (barrier: DurableWaitBarrierRecord) => boolean;
  isDeliveryAuthorityCurrent?: (barrier: DurableWaitBarrierRecord) => { ok: boolean; reason?: string };
  /** Returns whether all required authoritative durable stores are currently healthy (Gate FP-E1/E2). */
  isRequiredAuthoritativeStoresHealthy?: () => { ok: boolean; reason?: string };
  /** Returns true ONLY when Parent ledger and Barrier sidecar custody stores are loaded & healthy (P2-2). */
  isReportCustodyReady?: () => boolean;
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
  resultRevision?: string | null;
  requireResultRevision?: boolean;
  deliveryMode?: BarrierDeliveryMode;
  requireStrictProof?: boolean;
  now?: number;
}

export interface ConfirmBarrierDeliveryInput {
  barrierId: string;
  conversationId: string;
  deliveryAttemptId: string;
  acceptedUserMessageId: string;
  /** Explicit positive send proof (`sent === true` required to confirm & consume reports, Gate FP-B / B2). */
  sent?: boolean;
  clicked?: boolean;
  resultRevision?: string | null;
  /** Require exact non-empty `resultRevision` matching the armed barrier/receipt (FA-05). */
  requireResultRevision?: boolean;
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
// This map is not serialized, restored, sent to Chrome, or populated by evidence/reproof.
const processBarrierIds = new Map<string, string>();
let barrierProcessEpoch = Object.freeze({});
export function isCurrentProcessBarrier(barrier: DurableWaitBarrierRecord): boolean {
  return processBarrierIds.get(barrier.key) === barrier.barrierId &&
    hostHooks?.isCurrentProcessBarrierOwner?.(barrier) !== false;
}
function invalidateProcessBarriers(): void {
  barrierProcessEpoch = Object.freeze({});
  processBarrierIds.clear();
}
function pruneProcessBarriers(): void {
  for (const [key, id] of processBarrierIds) {
    if (activeBarriers.get(key)?.barrierId !== id) processBarrierIds.delete(key);
  }
}
const pinnedPriorKeyRefCount = new Map<string, number>();
const inFlightPriorKeyPins = new Map<string, string[]>();
interface ResultWriteRetry {
  barrierId: string;
  assembled: BarrierAssembledResult;
  delayMs: number;
}
const barrierWatchers = new Map<string, { detach: () => void; retry?: ResultWriteRetry }>();
const barrierOpChains = new Map<string, Promise<void>>();
let hostHooks: BarrierHostHooks | null = null;
let durableWaitBarriersEnabled = true;
let barrierWriteChain: Promise<void> = Promise.resolve();
let barrierWriteInFlightCount = 0;
let barrierStoreStatus: AuthoritativeStoreHealthStatus = 'not_loaded';
let barrierStoreReason: string | null = 'not_loaded';
let barrierStoreUpdatedAt = Date.now();

export class BarrierCrossFileConflictError extends Error {
  readonly code = 'cross_file_barrier_conflict' as const;
  constructor(message: string) {
    super(message);
    this.name = 'BarrierCrossFileConflictError';
  }
}

function setBarrierStoreHealth(status: AuthoritativeStoreHealthStatus, reason: string | null): void {
  barrierStoreStatus = status;
  barrierStoreReason = reason;
  barrierStoreUpdatedAt = Date.now();
}

export function isBarrierSidecarHealthy(): boolean {
  return barrierStoreStatus === 'absent_empty' || barrierStoreStatus === 'loaded_valid';
}

export function getBarrierSidecarStoreHealth(): AuthoritativeStoreHealth {
  return {
    store: 'barrierSidecar',
    status: barrierStoreStatus,
    healthy: isBarrierSidecarHealthy(),
    reason: barrierStoreReason,
    updatedAt: barrierStoreUpdatedAt
  };
}

export function setBarrierSidecarStoreHealthForTests(
  status: AuthoritativeStoreHealthStatus,
  reason: string | null = status === 'absent_empty' || status === 'loaded_valid' ? null : status
): void {
  setBarrierStoreHealth(status, reason);
}

export function markBarrierSidecarHealthFromCrossFileCheck(
  status: AuthoritativeStoreHealthStatus,
  reason: string | null
): void {
  setBarrierStoreHealth(status, reason);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VALID_BARRIER_PHASES = new Set<string>([
  'suspended',
  'result_ready',
  'delivery_intent',
  'delivery_unknown',
  'awaiting_consumption'
]);
const VALID_BARRIER_MODES = new Set<string>(['any', 'all_terminal', 'all_targets']);

function validBarrierDocumentStrict(value: unknown): value is BarrierDocumentProvenance {
  if (!isPlainObject(value)) return false;
  return (
    typeof value['browserId'] === 'string' &&
    value['browserId'].length > 0 &&
    Number.isSafeInteger(value['tab']) &&
    Number(value['tab']) >= 0 &&
    typeof value['documentId'] === 'string' &&
    value['documentId'].length > 0 &&
    Number.isSafeInteger(value['navigationEpoch']) &&
    Number(value['navigationEpoch']) >= 0
  );
}

function validBarrierRecordStrict(value: unknown): value is DurableWaitBarrierRecord {
  if (!isPlainObject(value)) return false;
  if (
    typeof value['key'] !== 'string' ||
    value['key'].length === 0 ||
    typeof value['barrierId'] !== 'string' ||
    value['barrierId'].length === 0 ||
    typeof value['callId'] !== 'string' ||
    value['callId'].length === 0 ||
    typeof value['agentCommandId'] !== 'string' ||
    value['agentCommandId'].length === 0 ||
    typeof value['primeRunId'] !== 'string' ||
    value['primeRunId'].length === 0 ||
    typeof value['sessionId'] !== 'string' ||
    value['sessionId'].length === 0 ||
    typeof value['conversationId'] !== 'string' ||
    value['conversationId'].length === 0
  ) {
    return false;
  }
  if (typeof value['phase'] !== 'string' || !VALID_BARRIER_PHASES.has(value['phase'])) return false;
  if (typeof value['mode'] !== 'string' || !VALID_BARRIER_MODES.has(value['mode'])) return false;
  if (!validBarrierDocumentStrict(value['document'])) return false;
  if (!isPlainObject(value['sourceAssistantTurn'])) return false;
  if (!Array.isArray(value['targets']) || !value['targets'].every((t) => typeof t === 'string')) return false;
  if (!Array.isArray(value['pinnedPriorBatchKeys']) || !value['pinnedPriorBatchKeys'].every((k) => typeof k === 'string')) {
    return false;
  }
  if (
    value['deliveredReportIds'] !== undefined &&
    (!Array.isArray(value['deliveredReportIds']) || !value['deliveredReportIds'].every((id) => typeof id === 'string'))
  ) {
    return false;
  }
  if (
    typeof value['createdAt'] !== 'number' ||
    !Number.isFinite(value['createdAt']) ||
    typeof value['deadlineAt'] !== 'number' ||
    !Number.isFinite(value['deadlineAt']) ||
    typeof value['updatedAt'] !== 'number' ||
    !Number.isFinite(value['updatedAt'])
  ) {
    return false;
  }
  return true;
}

function validBarrierSnapshotStrict(value: unknown): value is DurableWaitBarrierSnapshot {
  if (!isPlainObject(value)) return false;
  if (value['version'] !== MCP_BRIDGE_BARRIERS_SCHEMA_VERSION) return false;
  if (typeof value['savedAt'] !== 'number' || !Number.isFinite(value['savedAt']) || value['savedAt'] < 0) {
    return false;
  }
  if (!Array.isArray(value['barriers'])) return false;
  return value['barriers'].every((entry) => validBarrierRecordStrict(entry));
}

/** Test fault-injection seam for Addendum 1 cross-file crash-boundary testing. */
let writeFaultHookForTests: ((stage: string, snapshot: DurableWaitBarrierSnapshot) => Promise<void> | void) | null = null;

export function canonicalBarrierPayloadSha256(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n').trim()).digest('hex');
}

function extractPriorOutputForEnvelope(prior: BarrierPinnedPriorOutput): {
  callId: string;
  surface: string | null;
  name: string | null;
  ok: boolean;
  error?: string;
  partial?: {
    resultIncomplete: true;
    includedChars: number;
    overflowAttachmentId?: string;
    totalChars?: number;
    guidance: string;
  };
  output: string;
} {
  if (prior.status === 200 && isPlainObject(prior.body)) {
    const body = prior.body;
    const envelope = isPlainObject(body['data']) ? (body['data'] as Record<string, unknown>) : body;
    const result = isPlainObject(envelope['result']) ? (envelope['result'] as Record<string, unknown>) : envelope;
    if (typeof result['ok'] === 'boolean' && Array.isArray(result['content'])) {
      const parts: string[] = [];
      if (typeof result['stdout'] === 'string') parts.push(result['stdout']);
      if (typeof result['stderr'] === 'string') parts.push(result['stderr']);
      if (typeof result['output'] === 'string') parts.push(result['output']);
      if (parts.length === 0) {
        const list = result['contextMode'] === true ? result['content'] : result['content'].slice(0, 100);
        for (const item of list) {
          if (isPlainObject(item) && item['type'] === 'text' && typeof item['text'] === 'string') {
            parts.push(item['text']);
          } else if (item && typeof item === 'object') {
            parts.push(JSON.stringify(item));
          }
        }
      }
      if (parts.length === 0) {
        if (typeof result['error'] === 'string') parts.push(result['error']);
        else {
          try {
            parts.push(JSON.stringify(result['structuredContent'] ?? result));
          } catch {
            parts.push('[unserializable tool result]');
          }
        }
      }
      const succeeded = result['ok'] === true && result['isError'] !== true;
      const error =
        typeof result['error'] === 'string'
          ? result['error']
          : result['isError'] === true || result['ok'] === false
            ? 'tool_error'
            : undefined;
      const joined = parts.join('\n');
      // Match geminiMcpReplyText / geminiMcpPartial for pinned predecessors.
      // A scoped projection is not a contiguous prefix. Never infer a raw offset from it.
      const scoped = result['contextMode'] === true;
      let end = scoped ? joined.length : Math.min(joined.length, 512_000);
      if (end < joined.length && /[\uD800-\uDBFF]/.test(joined[end - 1]!) && /[\uDC00-\uDFFF]/.test(joined[end]!)) end--;
      const archive = isPlainObject(result['overflowDocument']) ? result['overflowDocument'] : null;
      const attachmentId = archive?.['attachmentId'];
      const totalChars = archive?.['totalChars'];
      const longer = !scoped && typeof attachmentId === 'string' && typeof totalChars === 'number' &&
        Number.isFinite(totalChars) && totalChars > end;
      const incomplete = result['resultIncomplete'] === true ||
        (!scoped && (result['content'].length > 100 || end < joined.length || longer));
      const readable = longer && Number.isSafeInteger(totalChars) && totalChars >= joined.length &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(attachmentId);
      const continuation = readable
        ? 'Read available archived text via core.read_session_document with ' +
          JSON.stringify({ attachment_id: attachmentId, offset: end }) + '; follow nextOffset until null.'
        : 'Check the recorded result in GemForge before drawing conclusions.';
      return {
        callId: prior.callId,
        surface: prior.surface ?? null,
        name: prior.name ?? null,
        ok: succeeded,
        ...(error ? { error } : {}),
        ...(incomplete ? { partial: {
          resultIncomplete: true as const,
          includedChars: end,
          ...(readable ? { overflowAttachmentId: attachmentId, totalChars } : {}),
          guidance: '[truncated] Do not rerun the tool. ' + continuation
        } } : {}),
        output: joined.slice(0, end)
      };
    }
  }
  const errBody = isPlainObject(prior.body) ? prior.body : null;
  const errCode = typeof errBody?.['error'] === 'string' ? errBody['error'] : `http_${prior.status}`;
  const errMsg =
    typeof errBody?.['message'] === 'string' && errBody['message']
      ? errBody['message']
      : `Tool call failed (${errCode}).`;
  return {
    callId: prior.callId,
    surface: prior.surface ?? null,
    name: prior.name ?? null,
    ok: false,
    error: errCode,
    output: errMsg
  };
}

/**
 * Deterministic server-side canonical `cos-mcp-result` envelope renderer matching
 * `extension/content.js::fullGeminiMcpResult` byte-for-byte.
 */
export function formatCanonicalBarrierDeliveryText(
  priorOutputs: readonly BarrierPinnedPriorOutput[],
  barrierCallId: string,
  barrierBodyText: string,
  barrierSurface: string | null = 'core',
  barrierName: string | null = 'agents'
): string {
  const entries = [
    ...priorOutputs.map((prior) => extractPriorOutputForEnvelope(prior)),
    {
      callId: barrierCallId,
      surface: barrierSurface,
      name: barrierName,
      ok: true,
      output: barrierBodyText
    }
  ];
  const chunks: string[] = [];
  for (const entry of entries) {
    const prefix = `${chunks.length ? '\n\n' : ''}\`\`\`cos-mcp-result\n`;
    const suffix = '\n```';
    const payload = {
      callId: entry.callId,
      surface: entry.surface || null,
      name: entry.name || null,
      ok: entry.ok === true,
      ...(entry.error ? { error: entry.error } : {}),
      ...entry.partial,
      result: String(entry.output || '')
    };
    chunks.push(`${prefix}${JSON.stringify(payload)}${suffix}`);
  }
  return chunks.join('');
}

function documentsMatchExact(a: BarrierDocumentProvenance, b: BarrierDocumentProvenance): boolean {
  return (
    a.browserId === b.browserId &&
    a.tab === b.tab &&
    a.documentId === b.documentId &&
    a.navigationEpoch === b.navigationEpoch
  );
}

/**
 * Custody-only witness query for offer suppression (Gate FP-A / LC-01):
 * includes committed pending witnesses, pending/ambiguous parent completion overlays,
 * AND `peekedMessageIds` / authorized delivered report IDs of active barriers in
 * `'delivery_intent' | 'delivery_unknown' | 'awaiting_consumption'`.
 */
function collectPendingDeliveryWitnessReportIds(): ReadonlySet<string> {
  const ids = new Set<string>();
  const custody =
    hostHooks?.listCustodyDeliveryWitnesses?.() ??
    hostHooks?.listCommittedPendingDeliveryWitnesses?.() ??
    hostHooks?.listPendingDeliveryWitnesses?.() ??
    [];
  for (const entry of custody) {
    if (entry.reconciliation?.status !== 'pending') continue;
    for (const id of entry.witness?.deliveredReportIds ?? []) {
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
  }
  for (const barrier of activeBarriers.values()) {
    if (
      barrier.phase !== 'delivery_intent' &&
      barrier.phase !== 'delivery_unknown' &&
      barrier.phase !== 'awaiting_consumption'
    ) {
      continue;
    }
    const reportIds =
      barrier.phase === 'awaiting_consumption'
        ? (barrier.deliveredReportIds ??
           barrier.deliveryReceipt?.deliveredReportIds ??
           barrier.resultPayload?.canonicalReportIds ??
           barrier.resultPayload?.peekedMessageIds ??
           [])
        : (barrier.deliveryReceipt?.deliveredReportIds ??
           barrier.deliveredReportIds ??
           barrier.resultPayload?.canonicalReportIds ??
           barrier.resultPayload?.peekedMessageIds ??
           []);
    for (const id of reportIds) {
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

export function ensureBarrierAgentProvidersRegistered(): void {
  setPendingDeliveryWitnessReportIdsProvider(collectPendingDeliveryWitnessReportIds);
  setPinnedWorkerGenerationsProvider(collectPinnedWorkerGenerations);
  setReportCustodyReadinessProvider(() => hostHooks?.isReportCustodyReady?.() ?? isBarrierSidecarHealthy());
}

// Defer initial offer-suppression & worker-generation pin provider registration past synchronous
// module evaluation so circular ESM imports with agents.ts cannot hit a TDZ before agents.ts finishes
// initializing its module bindings. Boot recovery, setBarrierHostHooks, and barrier entry points also
// call ensureBarrierAgentProvidersRegistered() synchronously before ordinary report offering runs.
queueMicrotask(() => {
  try {
    ensureBarrierAgentProvidersRegistered();
  } catch {
    // Will be registered explicitly on boot/host-hook initialization.
  }
});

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
      if (stage !== 'boot_reconcile' && (barrierStoreStatus === 'unreadable' || barrierStoreStatus === 'malformed')) {
        throw new Error(`barrier_sidecar_store_unhealthy: refusing to overwrite ${barrierStoreStatus} sidecar`);
      }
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
        setBarrierStoreHealth(
          'persistence_ambiguous',
          `sidecar_write_ambiguous:${stage}`.slice(0, 160)
        );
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
      if (
        barrierStoreStatus === 'persistence_ambiguous' ||
        barrierStoreStatus === 'absent_empty' ||
        barrierStoreStatus === 'not_loaded'
      ) {
        setBarrierStoreHealth('loaded_valid', null);
      }
      activeBarriers.clear();
      for (const [entryKey, entryVal] of draftMap.entries()) {
        activeBarriers.set(entryKey, entryVal);
      }
      pruneProcessBarriers();
      rebuildPinnedPriorKeyRefCount();
      plan.onCommitted?.();
      return plan.result;
    }
    if (plan.publish === true) {
      activeBarriers.clear();
      for (const [entryKey, entryVal] of draftMap.entries()) {
        activeBarriers.set(entryKey, entryVal);
      }
      pruneProcessBarriers();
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

/** Notification targets only: never disclose result payloads or grant delivery authority. */
export function readyBarrierActivityTargets(): string[] {
  if (!isBarrierSidecarHealthy()) return [];
  return [...new Set([...activeBarriers.values()]
    .filter(barrier => barrier.phase === 'result_ready' && isCurrentProcessBarrier(barrier) &&
      !barrier.tabDeliberatelyClosed && !barrier.cancelAmbiguous)
    .map(barrier => barrier.conversationId))];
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
  const custodyWitnesses =
    hostHooks?.listCustodyDeliveryWitnesses?.() ??
    hostHooks?.listCommittedPendingDeliveryWitnesses?.() ??
    hostHooks?.listPendingDeliveryWitnesses?.() ??
    [];
  const pendingConsumptionReconciliations = custodyWitnesses.filter(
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
  const storesHealthy =
    isBarrierSidecarHealthy() &&
    (hostHooks?.isRequiredAuthoritativeStoresHealthy
      ? hostHooks.isRequiredAuthoritativeStoresHealthy().ok
      : true);
  const quiescent =
    storesHealthy &&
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
  const watcher = barrierWatchers.get(key);
  if (watcher) {
    barrierWatchers.delete(key);
    watcher.detach();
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

  // Restored waits can lose targets after admission. A transport wake is not a
  // successful worker outcome; never tell Prime that an incomplete set settled.
  const invalidTargets = evaluation?.reason === 'invalid_targets';
  const headerReason = invalidTargets
    ? `Worker wait incomplete. Unknown target(s): ${evaluation.missingTargets.join(', ')}. Check IDs for this run.`
    : wakeReason === 'deadline_timeout'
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
  const pinnedResolution = hostHooks?.resolvePinnedPriorOutputs
    ? hostHooks.resolvePinnedPriorOutputs(barrier.pinnedPriorBatchKeys ?? [])
    : { ok: (barrier.pinnedPriorBatchKeys ?? []).length === 0, missingKeys: [...(barrier.pinnedPriorBatchKeys ?? [])], outputs: [] };
  const canonicalDeliveryText = formatCanonicalBarrierDeliveryText(
    pinnedResolution.outputs,
    barrier.callId,
    bodyText,
    'core',
    'agents'
  );
  const canonicalPayloadSha256 = canonicalBarrierPayloadSha256(canonicalDeliveryText);
  const canonicalReportIds = peeked
    .filter((msg) => bodyText.includes(msg.text) && canonicalDeliveryText.includes(JSON.stringify(msg.text).slice(1, -1)))
    .map((msg) => msg.id);
  const resultRevision = randomUUID();

  return {
    ok: true,
    wakeReason: invalidTargets ? 'invalid_targets' : wakeReason,
    content: [{ type: 'text', text: bodyText }],
    structuredContent: {
      ...(barrier.prefixStructured ?? {}),
      action: barrier.prefixStructured?.['action'] ?? 'wait',
      barrier_id: barrier.barrierId,
      run_id: barrier.primeRunId,
      mode: barrier.mode,
      wake_reason: invalidTargets ? 'invalid_targets' : wakeReason,
      ...(invalidTargets ? {
        ready: false, reason: 'invalid_targets',
        missing_targets: evaluation.missingTargets,
        urgent_workers: evaluation.urgentWorkers
      } : {}),
      workers: evaluation?.workers ?? [],
      reports: peeked.map(m => ({ id: m.id, from: m.from, urgent: m.urgent === true, text: m.text }))
    },
    resultRevision,
    canonicalDeliveryText,
    canonicalPayloadSha256,
    canonicalReportIds,
    ...(pinnedResolution.missingKeys.length > 0
      ? { missingPinnedPriorBatchKeys: [...pinnedResolution.missingKeys] }
      : {}),
    peekedMessageIds,
    assembledAt: Date.now()
  };
}

async function transitionBarrierToResultReady(
  key: string,
  evaluation: BarrierEvaluationResult | null,
  wakeReason: string,
  retry?: ResultWriteRetry
): Promise<boolean> {
  return withBarrierOpFence(key, async () => {
    const barrier = activeBarriers.get(key);
    if (!barrier || barrier.phase !== 'suspended' || !isCurrentProcessBarrier(barrier)) return false;
    // A delayed callback is valid only for its own watcher and barrier incarnation.
    // A queued recheck must not bypass backoff or replace the prepared payload.
    if (barrierWatchers.get(key)?.retry !== retry || (retry && retry.barrierId !== barrier.barrierId)) return false;
    if (!retry) detachBarrierWatcher(key);
    const assembled = retry?.assembled ?? formatBarrierResult(barrier, evaluation, wakeReason);
    if (
      !retry &&
      hostHooks?.buildAuthorizedArchivedDelivery &&
      (!assembled.missingPinnedPriorBatchKeys || assembled.missingPinnedPriorBatchKeys.length === 0)
    ) {
      const pinnedRes = hostHooks.resolvePinnedPriorOutputs
        ? hostHooks.resolvePinnedPriorOutputs(barrier.pinnedPriorBatchKeys ?? [])
        : { ok: true, missingKeys: [], outputs: [] };
      if (pinnedRes.ok) {
        const bodyText = assembled.content[0]?.text ?? '';
        const archived = await hostHooks
          .buildAuthorizedArchivedDelivery(barrier, pinnedRes.outputs, bodyText, assembled.peekedMessageIds)
          .catch(() => null);
        if (archived) {
          assembled.archivedDelivery = archived;
        }
      }
    }
    let committed = false;
    try {
      const txResult = await mutateBarrierTransaction('result_ready', (draftMap, now) => {
        const target = draftMap.get(key);
        if (!target || target.barrierId !== barrier.barrierId || target.phase !== 'suspended' ||
            !isCurrentProcessBarrier(target)) {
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
      // Retry only the local write, not the worker, archive, or provider. The failed
      // sidecar makes inbox peeks unavailable; rebuilding now could lose the report.
      const live = activeBarriers.get(key);
      if (live?.barrierId === barrier.barrierId && live.phase === 'suspended') {
        detachBarrierWatcher(key);
        const delayMs = Math.min(30_000, (retry?.delayMs ?? 125) * 2);
        const next: ResultWriteRetry = { barrierId: barrier.barrierId, assembled, delayMs };
        const timer = setTimeout(() => {
          void transitionBarrierToResultReady(key, null, assembled.wakeReason, next);
        }, delayMs);
        timer.unref?.();
        barrierWatchers.set(key, { detach: () => clearTimeout(timer), retry: next });
      }
      return false;
    }
    if (!committed) return false;
    detachBarrierWatcher(key);
    const updated = activeBarriers.get(key);
    if (updated) {
      hostHooks?.onBarrierChanged?.(updated.conversationId);
      // Notification-only wake hint — NEVER grants delivery authority.
      if (!updated.tabDeliberatelyClosed && isCurrentProcessBarrier(updated)) {
        hostHooks?.wakeBrowser(updated.conversationId);
      }
    }
    return true;
  });
}

/** Triggers immediate evaluation on all active suspended barrier watchers (e.g. after a bridge tool call finishes). */
export function recheckSuspendedBarriers(): void {
  for (const barrier of [...activeBarriers.values()]) {
    if (barrier.phase !== 'suspended' || barrierWatchers.get(barrier.key)?.retry) continue;
    attachBarrierWatcher(barrier.key);
  }
}

/**
 * Subscribe-then-recheck watcher (zero lost-wakeup race; bounded `.unref()` deadline timer).
 */
function attachBarrierWatcher(key: string, skipInitialCheck = false): void {
  detachBarrierWatcher(key);
  const barrier = activeBarriers.get(key);
  if (!barrier || barrier.phase !== 'suspended' || !isCurrentProcessBarrier(barrier)) return;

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
    const evaluation = evaluateCurrent(current);
    if (Date.now() >= current.deadlineAt) {
      triggerReady(evaluation, evaluation.reason === 'waiting' ? 'deadline_timeout' : evaluation.reason);
      return;
    }
    if (evaluation.reason === 'invalid_targets') {
      triggerReady(evaluation, evaluation.reason);
      return;
    }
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
        if (recheck.ready || recheck.reason === 'invalid_targets') {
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
    triggerReady(evalSnap, evalSnap.reason === 'waiting' ? 'deadline_timeout' : evalSnap.reason);
  }, remainingMs);
  deadlineTimer.unref?.();

  barrierWatchers.set(key, { detach: cleanup });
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
    if (!isBarrierSidecarHealthy()) {
      return { ok: false, error: 'authoritative_store_unhealthy' };
    }
    const storeHealth = hostHooks?.isRequiredAuthoritativeStoresHealthy?.();
    if (storeHealth && !storeHealth.ok) {
      return { ok: false, error: storeHealth.reason ?? 'authoritative_store_unhealthy' };
    }
    if (hostHooks?.isAdmissionsPaused?.()) {
      return { ok: false, error: 'admissions_paused' };
    }
    if (!durableWaitBarriersEnabled) {
      return { ok: false, error: 'durable_wait_barriers_disabled' };
    }
    const now = input.now ?? Date.now();
    const admissionEpoch = barrierProcessEpoch;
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
      ...(input.transcriptSha256 ? { transcriptSha256: input.transcriptSha256 } : {}),
      workerGenerations,
      mode: input.mode,
      targets: [...input.targets],
      urgentPreempt: input.urgentPreempt,
      coalesceMs: Math.max(0, Math.min(5_000, Math.floor(input.coalesceMs))),
      phase: 'suspended',
      createdAt: now,
      deadlineAt: Math.min(now + MAX_BARRIER_TIMEOUT_MS, input.deadlineAt),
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
          if (!isBarrierSidecarHealthy()) {
            return { write: false, result: { ok: false, error: 'authoritative_store_unhealthy' } };
          }
          const storeHealthTx = hostHooks?.isRequiredAuthoritativeStoresHealthy?.();
          if (storeHealthTx && !storeHealthTx.ok) {
            return { write: false, result: { ok: false, error: storeHealthTx.reason ?? 'authoritative_store_unhealthy' } };
          }
          if (hostHooks?.isAdmissionsPaused?.()) {
            return { write: false, result: { ok: false, error: 'admissions_paused' } };
          }
          if (!durableWaitBarriersEnabled) {
            return { write: false, result: { ok: false, error: 'durable_wait_barriers_disabled' } };
          }
          if (admissionEpoch !== barrierProcessEpoch ||
              hostHooks?.isCurrentProcessBarrierOwner?.(record) === false) {
            return { write: false, result: { ok: false, error: 'barrier_delivery_authority_revoked' } };
          }
          if (draftMap.has(record.key)) {
            return { write: false, result: { ok: false, error: 'barrier_parent_already_present' } };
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
              if (admissionEpoch !== barrierProcessEpoch) return;
              processBarrierIds.set(record.key, record.barrierId);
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
    if (!isBarrierSidecarHealthy()) {
      return { ok: false, reason: 'authoritative_store_unhealthy', phase: barrier.phase };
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
    if (!isCurrentProcessBarrier(barrier)) {
      return { ok: false, reason: 'barrier_delivery_held_after_restart', phase: barrier.phase };
    }
    if (input.document && !documentsMatchExact(input.document, barrier.document)) {
      return { ok: false, reason: 'document_provenance_mismatch', phase: barrier.phase };
    }
    const freshAuth = hostHooks?.isDeliveryAuthorityCurrent?.(barrier);
    if (freshAuth && !freshAuth.ok) {
      return { ok: false, reason: freshAuth.reason ?? 'delivery_authority_revoked', phase: barrier.phase };
    }
    if (
      (barrier.resultPayload.missingPinnedPriorBatchKeys?.length ?? 0) > 0 ||
      (barrier.pinnedPriorBatchKeys.length > 0 &&
        hostHooks?.resolvePinnedPriorOutputs &&
        !hostHooks.resolvePinnedPriorOutputs(barrier.pinnedPriorBatchKeys).ok)
    ) {
      return { ok: false, reason: 'pinned_prior_outputs_missing', phase: barrier.phase };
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
  expectedDocument?: BarrierDocumentProvenance;
  // Strict result-delivery reproof uses a source-pair CAS as well as document CAS.
  expectedSourceAssistantTurn?: Pick<BarrierSourceAssistantTurn, 'messageId' | 'turnId'>;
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
    if (!isCurrentProcessBarrier(barrier) || barrier.tabDeliberatelyClosed ||
        barrier.cancelAmbiguous || barrier.deliveryReceipt) {
      return { ok: false, reason: 'barrier_reproof_stale' };
    }
    if (input.expectedDocument && !documentsMatchExact(input.expectedDocument, barrier.document)) {
      return { ok: false, reason: 'document_provenance_mismatch' };
    }
    if (input.document.browserId !== barrier.document.browserId) {
      return { ok: false, reason: 'browser_provenance_mismatch' };
    }
    if (barrier.phase !== 'suspended' && barrier.phase !== 'result_ready') {
      return { ok: false, reason: `invalid_phase_${barrier.phase}` };
    }
    const strictExpected = input.expectedSourceAssistantTurn;
    const strictCurrent = (target: DurableWaitBarrierRecord): boolean => target.barrierId === input.barrierId &&
      isCurrentProcessBarrier(target) && !target.tabDeliberatelyClosed &&
      !target.cancelAmbiguous && !target.deliveryReceipt && isBarrierSidecarHealthy() &&
      (!input.expectedDocument || documentsMatchExact(input.expectedDocument, target.document)) && (!strictExpected || (
      Boolean(input.expectedDocument && documentsMatchExact(input.expectedDocument, target.document)) &&
      target.sourceAssistantTurn.messageId === strictExpected.messageId &&
      target.sourceAssistantTurn.turnId === strictExpected.turnId &&
      target.phase === 'result_ready' && !target.tabDeliberatelyClosed && !target.cancelAmbiguous && !target.deliveryReceipt &&
      isBarrierSidecarHealthy() && hostHooks?.isDeliveryAuthorityCurrent?.(target)?.ok === true
    ));
    if (!strictCurrent(barrier)) return { ok: false, reason: 'barrier_reproof_stale' };
    try {
      const updated = await mutateBarrierTransaction<DurableWaitBarrierRecord | null>(
        'reprove_document',
        (draftMap, txNow) => {
          const target = draftMap.get(initial.key);
          if (!target || (target.phase !== 'suspended' && target.phase !== 'result_ready') || !strictCurrent(target)) {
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
    if (!isBarrierSidecarHealthy()) {
      return { authorized: false, reason: 'authoritative_store_unhealthy' };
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
    if (!isCurrentProcessBarrier(barrier)) {
      return { authorized: false, reason: 'barrier_delivery_held_after_restart' };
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

    // Gate FP-B (B1) / PR-04: Immutable resultRevision & server-authorized canonical/archived envelope validation.
    // Strict routes (`requireResultRevision: true`) MUST NOT authorize delivery when expected or supplied revision is absent!
    const assembled = barrier.resultPayload;
    const expectedRevision = typeof assembled.resultRevision === 'string' && assembled.resultRevision.trim()
      ? assembled.resultRevision.trim()
      : null;
    const suppliedRevision = typeof input.resultRevision === 'string' && input.resultRevision.trim()
      ? input.resultRevision.trim()
      : null;
    if (input.requireResultRevision === true) {
      if (!expectedRevision) {
        return { authorized: false, reason: 'missing_expected_result_revision' };
      }
      if (!suppliedRevision) {
        return { authorized: false, reason: 'missing_result_revision' };
      }
      if (suppliedRevision !== expectedRevision) {
        return { authorized: false, reason: 'result_revision_mismatch' };
      }
    } else if (expectedRevision) {
      if (suppliedRevision !== null && suppliedRevision !== expectedRevision) {
        return { authorized: false, reason: 'result_revision_mismatch' };
      }
    } else if (suppliedRevision !== null) {
      return { authorized: false, reason: 'result_revision_mismatch' };
    }

    const deliveryMode: BarrierDeliveryMode = input.deliveryMode ?? 'canonical';
    if (deliveryMode !== 'canonical' && deliveryMode !== 'archived') {
      return { authorized: false, reason: 'invalid_delivery_mode' };
    }

    const payloadSha256 = canonicalBarrierPayloadSha256(input.payloadText);
    const peekedSet = new Set(assembled.peekedMessageIds ?? []);
    let authorizedDeliveredReportIds: string[];

    if (deliveryMode === 'archived') {
      const archived = assembled.archivedDelivery;
      if (!archived || typeof archived.payloadSha256 !== 'string' || !archived.payloadSha256) {
        return { authorized: false, reason: 'unauthorized_archived_delivery' };
      }
      // Every pinned prior output MUST be preserved inside the archived representation.
      const preservedSet = new Set(archived.preservedPriorBatchKeys ?? []);
      if (barrier.pinnedPriorBatchKeys.some((k) => !preservedSet.has(k))) {
        return { authorized: false, reason: 'pinned_prior_outputs_missing' };
      }
      if (hostHooks?.verifyAuthorizedArchivedDelivery) {
        const verified = await hostHooks.verifyAuthorizedArchivedDelivery(barrier, archived).catch(() => false);
        if (!verified) {
          return { authorized: false, reason: 'unauthorized_archived_delivery' };
        }
      }
      if (payloadSha256.toLowerCase() !== archived.payloadSha256.toLowerCase()) {
        return { authorized: false, reason: 'canonical_payload_hash_mismatch' };
      }
      if (
        typeof input.expectedCanonicalPayloadSha256 === 'string' &&
        input.expectedCanonicalPayloadSha256.trim().length > 0 &&
        input.expectedCanonicalPayloadSha256.trim().toLowerCase() !== archived.payloadSha256.toLowerCase()
      ) {
        return { authorized: false, reason: 'canonical_payload_hash_mismatch' };
      }
      // Never consume any report ID omitted from the authorized archived representation.
      authorizedDeliveredReportIds = [
        ...new Set((archived.archivedReportIds ?? []).filter((id) => typeof id === 'string' && peekedSet.has(id)))
      ];
    } else {
      // Canonical inline delivery: verify pinned prior outputs intact & exact server canonical payload digest.
      if (
        (assembled.missingPinnedPriorBatchKeys?.length ?? 0) > 0 ||
        (barrier.pinnedPriorBatchKeys.length > 0 &&
          hostHooks?.resolvePinnedPriorOutputs &&
          !hostHooks.resolvePinnedPriorOutputs(barrier.pinnedPriorBatchKeys).ok)
      ) {
        return { authorized: false, reason: 'pinned_prior_outputs_missing' };
      }
      const serverExpectedHash =
        typeof assembled.canonicalPayloadSha256 === 'string' && assembled.canonicalPayloadSha256.trim().length > 0
          ? assembled.canonicalPayloadSha256.trim().toLowerCase()
          : null;
      if (!serverExpectedHash) {
        return { authorized: false, reason: 'canonical_payload_hash_missing' };
      }
      if (payloadSha256.toLowerCase() !== serverExpectedHash) {
        return { authorized: false, reason: 'canonical_payload_hash_mismatch' };
      }
      if (
        typeof input.expectedCanonicalPayloadSha256 === 'string' &&
        input.expectedCanonicalPayloadSha256.trim().length > 0 &&
        payloadSha256.toLowerCase() !== input.expectedCanonicalPayloadSha256.trim().toLowerCase()
      ) {
        return { authorized: false, reason: 'canonical_payload_hash_mismatch' };
      }
      const canonicalIds = assembled.canonicalReportIds ?? assembled.peekedMessageIds ?? [];
      authorizedDeliveredReportIds = [
        ...new Set(canonicalIds.filter((id) => typeof id === 'string' && peekedSet.has(id)))
      ];
    }

    // Fast pre-check before queueing transaction.
    if (!isCurrentProcessBarrier(barrier)) return { authorized: false, reason: 'barrier_delivery_held_after_restart' };
    const fastAuth = hostHooks?.isDeliveryAuthorityCurrent?.(barrier);
    if (fastAuth && !fastAuth.ok) {
      return { authorized: false, reason: fastAuth.reason ?? 'delivery_authority_revoked' };
    }

    let txRes:
      | { authorized: true; barrier: DurableWaitBarrierRecord; payloadSha256: string }
      | { authorized: false; reason: string }
      | null = null;
    try {
      txRes = await mutateBarrierTransaction<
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
          if ((target.resultPayload.resultRevision ?? null) !== expectedRevision) {
            return { write: false, result: { authorized: false, reason: 'result_revision_mismatch' } };
          }
          // Gate FP-B (B3) Step 1: Synchronous fresh authority check IMMEDIATELY before `writeDurableNow`.
          if (!isCurrentProcessBarrier(target)) {
            return { write: false, result: { authorized: false, reason: 'barrier_delivery_held_after_restart' } };
          }
          const preWriteAuth = hostHooks?.isDeliveryAuthorityCurrent?.(target);
          if (preWriteAuth && !preWriteAuth.ok) {
            return {
              write: false,
              result: { authorized: false, reason: preWriteAuth.reason ?? 'delivery_authority_revoked' }
            };
          }
          target.phase = 'delivery_intent';
          target.updatedAt = txNow;
          target.deliveryReceipt = {
            deliveryAttemptId: input.deliveryAttemptId,
            intentAt: txNow,
            payloadSha256,
            document: structuredClone(target.document),
            priorRowAnchorId: priorRowAnchorId || null,
            resultRevision: expectedRevision,
            deliveryMode,
            deliveredReportIds: authorizedDeliveredReportIds
          };
          return {
            write: true,
            result: { authorized: true, barrier: structuredClone(target), payloadSha256 }
          };
        },
        input.now
      );
    } catch {
      hostHooks?.onBarrierChanged?.(barrier.conversationId);
      return { authorized: false, reason: 'delivery_intent_not_durable' };
    }
    if (!txRes) {
      return { authorized: false, reason: 'delivery_intent_not_durable' };
    }
    if (!txRes.authorized) {
      return txRes;
    }

    // Gate FP-B (B3) Step 2: Synchronous post-write authority revalidation with ZERO intervening async gap!
    const postWriteAuth = !isCurrentProcessBarrier(txRes.barrier)
      ? { ok: false, reason: 'barrier_delivery_held_after_restart' }
      : hostHooks?.isDeliveryAuthorityCurrent?.(txRes.barrier);
    if (postWriteAuth && !postWriteAuth.ok) {
      const revokeReason = postWriteAuth.reason ?? 'delivery_authority_revoked';
      // Gate FP-B (B3) Step 3: NEVER call public `abortBarrierDeliveryPreClickNow` or `cancelBarrierForConversationNow`
      // inside `withBarrierOpFence(initial.key)` (would recursively self-deadlock!). Call the internal unlocked helper.
      const aborted = await abortBarrierDeliveryPreClickUnlocked(
        initial.key,
        input.barrierId,
        input.deliveryAttemptId,
        revokeReason,
        { taintUnknownOnFailure: true }
      );
      if (!aborted) {
        // Durable pre-click abort failed or ambiguous -> fail closed in `delivery_unknown` (NEVER `result_ready`!).
        // Pass `allowFromUnknownTaint: true` so a barrier already tainted in memory by `onWriteErrorTaint`
        // STILL durably persists `delivery_unknown` + `cancelAmbiguous: true` once disk writes recover (P0-1).
        const marked = await markBarrierDeliveryUnknownUnlocked(
          initial.key,
          input.deliveryAttemptId,
          `post_arm_authority_revoked:${revokeReason}`,
          { allowFromUnknownTaint: true, cancelAmbiguous: true }
        );
        if (!marked) {
          const live = activeBarriers.get(initial.key);
          if (
            live &&
            (live.phase === 'delivery_intent' || live.phase === 'delivery_unknown') &&
            (!live.deliveryReceipt || live.deliveryReceipt.deliveryAttemptId === input.deliveryAttemptId)
          ) {
            live.phase = 'delivery_unknown';
            live.cancelAmbiguous = true;
            live.unknownReason = `post_arm_authority_revoked:${revokeReason}`.slice(0, 160);
            live.updatedAt = Date.now();
          }
        }
        hostHooks?.onBarrierChanged?.(barrier.conversationId);
      }
      return { authorized: false, reason: revokeReason };
    }
    return txRes;
  });
}

async function markBarrierDeliveryUnknownUnlocked(
  key: string,
  deliveryAttemptId: string,
  reason: string,
  options?: { allowFromUnknownTaint?: boolean; cancelAmbiguous?: boolean }
): Promise<boolean> {
  try {
    const res = await mutateBarrierTransaction<boolean>('delivery_unknown', (draftMap, txNow) => {
      const target = draftMap.get(key);
      const matchesPhase =
        target !== undefined &&
        (target.phase === 'delivery_intent' ||
          (options?.allowFromUnknownTaint === true && target.phase === 'delivery_unknown'));
      const matchesAttempt =
        target !== undefined &&
        (target.deliveryReceipt?.deliveryAttemptId === deliveryAttemptId ||
          (options?.allowFromUnknownTaint === true &&
            target.phase === 'delivery_unknown' &&
            !target.deliveryReceipt));
      if (!target || !matchesPhase || !matchesAttempt) {
        return { write: false, result: false };
      }
      target.phase = 'delivery_unknown';
      target.unknownReason = reason.slice(0, 160);
      if (options?.cancelAmbiguous === true) {
        target.cancelAmbiguous = true;
      }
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
 * Internal non-recursive pre-click abort helper called inside an ALREADY-HELD `withBarrierOpFence(key)`.
 * When `taintUnknownOnFailure` is true (e.g. post-write authority revocation), any failed/ambiguous abort
 * taints the barrier fail-closed to `delivery_unknown` and NEVER restores `result_ready`.
 */
async function abortBarrierDeliveryPreClickUnlocked(
  key: string,
  barrierId: string,
  deliveryAttemptId: string,
  reason?: string,
  options?: { taintUnknownOnFailure?: boolean }
): Promise<boolean> {
  try {
    const res = await mutateBarrierTransaction<boolean>('delivery_intent_abort', (draftMap, txNow) => {
      const target = draftMap.get(key);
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
      return {
        write: true,
        result: true,
        ...(options?.taintUnknownOnFailure
          ? {
              onWriteErrorTaint: (liveMap: Map<string, DurableWaitBarrierRecord>) => {
                const live = liveMap.get(key);
                if (live && live.phase === 'delivery_intent' && live.deliveryReceipt?.deliveryAttemptId === deliveryAttemptId) {
                  live.phase = 'delivery_unknown';
                  live.cancelAmbiguous = true;
                  live.unknownReason = `pre_click_abort_ambiguous:${reason ?? 'authority_revoked'}`.slice(0, 160);
                  live.updatedAt = txNow;
                }
              }
            }
          : {})
      };
    });
    return res === true;
  } catch {
    return false;
  }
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
  return withBarrierOpFence(initial.key, () =>
    abortBarrierDeliveryPreClickUnlocked(initial.key, barrierId, deliveryAttemptId)
  );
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
  // Gate FP-A / LC-01: Consumption reconciliation MUST ONLY read strictly verified durably committed
  // parent terminal witnesses — NEVER provisional pending completions or ambiguous overlays!
  const committedPending =
    hostHooks?.listCommittedPendingDeliveryWitnesses?.() ??
    hostHooks?.listPendingDeliveryWitnesses?.() ??
    [];
  const pendingEntries = committedPending.filter(
    (entry) => entry.reconciliation?.status === 'pending' && (entry.source === undefined || entry.source === 'committed_pending')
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
  // Gate FP-B (B2): Require explicit positive send proof (`sent === true`) before confirming & consuming reports!
  if (input.sent !== true) {
    if (input.clicked === true) {
      return failToUnknownIfIntent('post_click_receipt_missing');
    }
    return { ok: false, reason: 'positive_send_proof_required' };
  }
  if (input.ambiguousManualDuplicate === true) {
    return failToUnknownIfIntent('ambiguous_manual_duplicate');
  }
  const strictAckProof = input.requireStrictAckProof === true;
  const requireRev = strictAckProof || input.requireResultRevision === true;
  const expectedRev =
    (typeof barrier.deliveryReceipt.resultRevision === 'string' && barrier.deliveryReceipt.resultRevision.trim()
      ? barrier.deliveryReceipt.resultRevision.trim()
      : null) ??
    (typeof barrier.resultPayload?.resultRevision === 'string' && barrier.resultPayload.resultRevision.trim()
      ? barrier.resultPayload.resultRevision.trim()
      : null);
  const suppliedRev = typeof input.resultRevision === 'string' ? input.resultRevision.trim() : '';
  if (requireRev) {
    if (!expectedRev) {
      return failToUnknownIfIntent('expected_result_revision_missing');
    }
    if (!suppliedRev) {
      return failToUnknownIfIntent('result_revision_missing');
    }
    if (suppliedRev !== expectedRev) {
      return failToUnknownIfIntent('result_revision_mismatch');
    }
  } else if (expectedRev) {
    if (suppliedRev && suppliedRev !== expectedRev) {
      return failToUnknownIfIntent('result_revision_mismatch');
    }
  } else if (suppliedRev) {
    return failToUnknownIfIntent('result_revision_mismatch');
  }
  const acceptedUserMessageId = input.acceptedUserMessageId.trim();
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
  // Gate FP-B (B1): Never consume any report ID omitted from the server-authorized delivered representation!
  const authorizedReportSource =
    barrier.deliveryReceipt.deliveredReportIds ??
    payload?.canonicalReportIds ??
    payload?.peekedMessageIds ??
    [];
  const deliveredReportIds = [
    ...new Set(authorizedReportSource.filter((id): id is string => typeof id === 'string' && id.length > 0))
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
            target.deliveredReportIds = [...deliveredReportIds];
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
          live.deliveredReportIds = [...deliveredReportIds];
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
  options?: { allowDismissUnknown?: boolean; ownerCurrent?: () => boolean }
): Promise<{ cancelled: boolean; barrierId?: string; preservedReports: number; blockedByPhase?: DurableBarrierPhase }> {
  const admissionEpoch = barrierProcessEpoch;
  if (options?.ownerCurrent && !options.ownerCurrent()) {
    return { cancelled: false, preservedReports: 0 };
  }
  const barrier = activeBarriers.get(key);
  if (!barrier || barrier.conversationId !== conversationId) {
    return { cancelled: false, preservedReports: 0 };
  }
  const expectedBarrierId = barrier.barrierId;
  const isExplicitUnknownDismiss =
    options?.allowDismissUnknown === true && barrier.phase === 'delivery_unknown';
  // Before committing parent completion, full current-process ownership (including live parent
  // lease ownership via `isCurrentProcessBarrier`) MUST hold.
  const preCommitOwnershipStillCurrent = (
    candidate: DurableWaitBarrierRecord | undefined
  ): boolean =>
    Boolean(
      candidate &&
      candidate.conversationId === conversationId &&
      candidate.barrierId === expectedBarrierId &&
      admissionEpoch === barrierProcessEpoch &&
      (!options?.ownerCurrent || options.ownerCurrent()) &&
      (isExplicitUnknownDismiss || isCurrentProcessBarrier(candidate))
    );
  // After `commitParentCompleted` has transitioned parent `admitted -> completed`,
  // `hostHooks.isCurrentProcessBarrierOwner` intentionally sees `parent.state !== 'admitted'`,
  // so post-commit sidecar cleanup verifies the exact same process epoch, barrier incarnation,
  // process ownership map entry, and caller `ownerCurrent()` guard.
  const postCommitOwnershipStillCurrent = (
    candidate: DurableWaitBarrierRecord | undefined
  ): boolean =>
    Boolean(
      candidate &&
      candidate.conversationId === conversationId &&
      candidate.barrierId === expectedBarrierId &&
      admissionEpoch === barrierProcessEpoch &&
      (!options?.ownerCurrent || options.ownerCurrent()) &&
      (isExplicitUnknownDismiss || processBarrierIds.get(candidate.key) === expectedBarrierId)
    );
  // Shared current-process ownership fence BEFORE any mutation, watcher detach, or parent
  // cancellation commit: restored pre-restart barriers (including `result_ready` and `suspended`)
  // MUST remain completely immobile across `user_interjection`, `stop`, `compact_handoff`,
  // `cancel_wait`, and `cancel_delivery`, preserving all unconsumed report references untouched.
  if (!preCommitOwnershipStillCurrent(barrier)) {
    return {
      cancelled: false,
      barrierId: barrier.barrierId,
      preservedReports: barrier.resultPayload?.peekedMessageIds.length ?? 0,
      blockedByPhase: barrier.phase
    };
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
  // Gate FP-B (B4): If a non-dismiss cancellation (`stop`/`user_interjection`/`cancel_*`) hits an uncancelled
  // `delivery_unknown`, mark `cancelAmbiguous = true` so stopped/superseded barriers NEVER offer retry!
  if (barrier.phase === 'delivery_unknown' && !allowDismiss) {
    if (barrier.cancelAmbiguous !== true) {
      await mutateBarrierTransaction('delivery_unknown', (draftMap, txNow) => {
        const target = draftMap.get(barrier.key);
        if (!target || target.phase !== 'delivery_unknown' || !preCommitOwnershipStillCurrent(target)) {
          return { write: false, result: false };
        }
        target.cancelAmbiguous = true;
        if (!target.unknownReason) {
          target.unknownReason = `cancelled_during_delivery_unknown:${kind}`.slice(0, 160);
        }
        target.updatedAt = txNow;
        return {
          write: true,
          result: true,
          onCommitted: () => {
            hostHooks?.onBarrierChanged?.(conversationId);
          }
        };
      }).catch(() => {
        const live = activeBarriers.get(barrier.key);
        if (live && live.phase === 'delivery_unknown' && preCommitOwnershipStillCurrent(live)) {
          live.cancelAmbiguous = true;
          live.updatedAt = Date.now();
        }
      });
    }
    return {
      cancelled: false,
      barrierId: barrier.barrierId,
      preservedReports: barrier.resultPayload?.peekedMessageIds.length ?? 0,
      blockedByPhase: 'delivery_unknown'
    };
  }
  // Never silently erase an active `delivery_intent` (Send click already authorized; may have crossed DOM boundary!).
  // Gate FP-B (B4): Transition durably to `delivery_unknown` WITH `cancelAmbiguous = true` so stopped/cancelled/
  // superseded barriers ALWAYS agree on `canRetryWithDuplicateRisk: false` across runtime, diagnostics, and UI!
  if (barrier.phase === 'delivery_intent' && !options?.allowDismissUnknown) {
    const attemptId = barrier.deliveryReceipt?.deliveryAttemptId;
    if (attemptId) {
      const marked = await markBarrierDeliveryUnknownUnlocked(
        barrier.key,
        attemptId,
        `cancelled_during_delivery_intent:${kind}`,
        { cancelAmbiguous: true }
      );
      if (!marked) {
        const live = activeBarriers.get(barrier.key);
        if (live && live.phase === 'delivery_intent' && preCommitOwnershipStillCurrent(live)) {
          live.phase = 'delivery_unknown';
          live.cancelAmbiguous = true;
          live.unknownReason = `cancelled_during_delivery_intent:${kind}`.slice(0, 160);
          live.updatedAt = Date.now();
        }
      }
    }
    return {
      cancelled: false,
      barrierId: barrier.barrierId,
      preservedReports: barrier.resultPayload?.peekedMessageIds.length ?? 0,
      blockedByPhase: 'delivery_unknown'
    };
  }

  // Cancels BOTH `suspended` and `result_ready` cleanly for current-process barriers only.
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
          if (!target || !postCommitOwnershipStillCurrent(target)) return { write: false, result: false };
          target.phase = 'delivery_unknown';
          target.cancelAmbiguous = true;
          target.unknownReason = `cancel_parent_commit_ambiguous:${kind}`.slice(0, 160);
          target.updatedAt = txNow;
          return { write: true, result: true };
        }).catch(() => {
          const live = activeBarriers.get(barrier.key);
          if (live && postCommitOwnershipStillCurrent(live)) {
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
        if (stillSuspended && stillSuspended.phase === 'suspended' && preCommitOwnershipStillCurrent(stillSuspended)) {
          attachBarrierWatcher(barrier.key, true);
        }
        return { cancelled: false, barrierId: barrier.barrierId, preservedReports };
      }
      // P1-3: Never delete the sidecar & release pins on cancel/dismiss while Parent consumption is still pending!
      const pendingWitnessEntries = [
        ...(hostHooks.listCustodyDeliveryWitnesses?.() ?? []),
        ...(hostHooks.listCommittedPendingDeliveryWitnesses?.() ?? [])
      ];
      const pendingWitness = pendingWitnessEntries.find(
        (entry) => entry.key === barrier.key && entry.reconciliation?.status === 'pending'
      );
      if (pendingWitness) {
        const witnessDeliveredIds = [
          ...new Set(
            (
              pendingWitness.witness?.deliveredReportIds ??
              barrier.deliveredReportIds ??
              barrier.deliveryReceipt?.deliveredReportIds ??
              []
            ).filter((id): id is string => typeof id === 'string' && id.length > 0)
          )
        ];
        try {
          await mutateBarrierTransaction('awaiting_consumption', (draftMap, txNow) => {
            const target = draftMap.get(barrier.key);
            if (!target || !postCommitOwnershipStillCurrent(target)) return { write: false, result: false };
            target.phase = 'awaiting_consumption';
            target.deliveredReportIds = [...witnessDeliveredIds];
            delete target.deliveryReceipt;
            delete target.unknownReason;
            delete target.cancelAmbiguous;
            target.updatedAt = txNow;
            return { write: true, result: true };
          });
        } catch (err) {
          logWarn(
            `barrier: failed to persist awaiting_consumption during cancel/dismiss for ${barrier.barrierId}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
          const live = activeBarriers.get(barrier.key);
          if (live && postCommitOwnershipStillCurrent(live)) {
            live.phase = 'awaiting_consumption';
            live.deliveredReportIds = [...witnessDeliveredIds];
            delete live.deliveryReceipt;
            delete live.unknownReason;
            delete live.cancelAmbiguous;
            live.updatedAt = Date.now();
          }
        }
        hostHooks?.onBarrierChanged?.(conversationId);
        return {
          cancelled: false,
          barrierId: barrier.barrierId,
          preservedReports,
          blockedByPhase: 'awaiting_consumption'
        };
      }
    }
  }

  if (!postCommitOwnershipStillCurrent(activeBarriers.get(barrier.key))) {
    return { cancelled: false, barrierId: barrier.barrierId, preservedReports };
  }
  try {
    const deleted = await mutateBarrierTransaction('cancellation', (draftMap) => {
      const target = draftMap.get(barrier.key);
      if (!target || !postCommitOwnershipStillCurrent(target)) return { write: false, result: false };
      draftMap.delete(barrier.key);
      return { write: true, result: true };
    });
    if (!deleted && !postCommitOwnershipStillCurrent(activeBarriers.get(barrier.key))) {
      return { cancelled: false, barrierId: barrier.barrierId, preservedReports };
    }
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
  options?: { allowDismissUnknown?: boolean; ownerCurrent?: () => boolean }
): Promise<{ cancelled: boolean; barrierId?: string; preservedReports: number; blockedByPhase?: DurableBarrierPhase }> {
  if (options?.ownerCurrent && !options.ownerCurrent()) return { cancelled: false, preservedReports: 0 };
  const initial = getBarrierForConversation(conversationId);
  if (!initial) return { cancelled: false, preservedReports: 0 };
  const isExplicitUnknownDismiss =
    options?.allowDismissUnknown === true && initial.phase === 'delivery_unknown';
  if (!isExplicitUnknownDismiss && !isCurrentProcessBarrier(initial)) {
    return {
      cancelled: false,
      barrierId: initial.barrierId,
      preservedReports: initial.resultPayload?.peekedMessageIds.length ?? 0,
      blockedByPhase: initial.phase
    };
  }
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
      sent: true,
      clicked: true,
      resultRevision: barrier.deliveryReceipt.resultRevision ?? barrier.resultPayload?.resultRevision ?? null,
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
  // Gate FP-A / LC-01: Recovery panel consumption actions strictly expose committed pending witnesses ONLY.
  const pendingWitnesses =
    hostHooks?.listCommittedPendingDeliveryWitnesses?.() ??
    hostHooks?.listPendingDeliveryWitnesses?.() ??
    [];
  for (const entry of pendingWitnesses) {
    if (entry.reconciliation?.status !== 'pending') continue;
    if (entry.source !== undefined && entry.source !== 'committed_pending') continue;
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
      // Restored pre-restart barriers must remain immobile on disk as well as in delivery.
      if ((target.phase === 'suspended' || target.phase === 'result_ready') && !isCurrentProcessBarrier(target)) {
        return { write: false, result: undefined };
      }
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
      .filter(b => b.phase === 'suspended' && isCurrentProcessBarrier(b))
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
      sessionId?: string;
      slotId?: string | null;
      agentCommandId?: string;
      barrierId?: string | null;
      state: 'admitted' | 'completed';
      completionKind?: 'barrier_delivered' | 'barrier_cancelled';
      deliveryWitness?: {
        barrierId?: string;
        callId?: string;
        conversationId?: string;
        sessionId?: string;
        primeRunId?: string;
        agentCommandId?: string;
        slotId?: string | null;
        slotGeneration?: number | null;
        deliveryAttemptId?: string;
        payloadSha256?: string;
        acceptedUserMessageId?: string;
        deliveredReportIds?: string[];
      } | null;
      consumptionReconciliation?: { status?: 'pending' | 'reconciled'; unresolvedReportIds?: string[] } | null;
    }
  >,
  options?: { deferWatchers?: boolean; parentStoreAbsentEmpty?: boolean }
): Promise<Set<string>> {
  // A disk observation is never a fresh grant. Invalidate queued admissions before reading it.
  invalidateProcessBarriers();
  ensureBarrierAgentProvidersRegistered();
  const sameNonEmptySet = (a: readonly string[], b: readonly string[]): boolean => {
    const setA = new Set(a.filter((id): id is string => typeof id === 'string' && id.length > 0));
    const setB = new Set(b.filter((id): id is string => typeof id === 'string' && id.length > 0));
    if (setA.size !== setB.size) return false;
    for (const id of setA) {
      if (!setB.has(id)) return false;
    }
    return true;
  };
  let rawSaved: unknown;
  try {
    rawSaved = await readDurable<unknown>(MCP_BRIDGE_BARRIERS_STATE, { strict: true });
  } catch (err) {
    // Gate FP-E1: Never clear in-memory barriers or overwrite unreadable/damaged sidecar on disk!
    const damaged = (err as { damaged?: boolean } | null)?.damaged === true;
    const status: AuthoritativeStoreHealthStatus = damaged ? 'malformed' : 'unreadable';
    setBarrierStoreHealth(
      status,
      err instanceof Error && err.message ? err.message : `barrier_sidecar_${status}`
    );
    throw err;
  }

  if (rawSaved === null) {
    // Cross-file consistency check (FA-03 / PR-02 / PR-03): `absent_empty` sidecar with conflicting persisted parent barrier
    // or pending-consumption obligations -> fail closed `malformed` without destroying parent evidence!
    for (const parent of parentRecords.values()) {
      if (parent.state === 'admitted' && typeof parent.barrierId === 'string' && parent.barrierId.trim().length > 0) {
        setBarrierStoreHealth('malformed', 'cross_file_sidecar_missing_with_parent_barrier');
        throw new BarrierCrossFileConflictError('cross_file_sidecar_missing_with_parent_barrier');
      }
      if (parent.state === 'completed') {
        if (parent.completionKind === 'barrier_cancelled' && (parent.deliveryWitness || parent.consumptionReconciliation)) {
          setBarrierStoreHealth('malformed', 'cross_file_contradictory_cancelled_parent');
          throw new BarrierCrossFileConflictError('cross_file_contradictory_cancelled_parent');
        }
        if (parent.deliveryWitness && parent.consumptionReconciliation?.status !== 'pending' && parent.consumptionReconciliation?.status !== 'reconciled') {
          setBarrierStoreHealth('malformed', 'cross_file_missing_consumption_reconciliation');
          throw new BarrierCrossFileConflictError('cross_file_missing_consumption_reconciliation');
        }
        if (parent.consumptionReconciliation?.status === 'pending') {
          setBarrierStoreHealth('malformed', 'cross_file_missing_pending_consumption_sidecar');
          throw new BarrierCrossFileConflictError('cross_file_missing_pending_consumption_sidecar');
        }
      }
    }
    await mutateBarrierTransaction<Set<string>>('boot_reconcile', (draftMap) => {
      draftMap.clear();
      return {
        write: false,
        publish: true,
        result: new Set<string>(),
        onCommitted: detachAllBarrierWatchers
      };
    });
    setBarrierStoreHealth('absent_empty', null);
    return new Set<string>();
  }

  if (!validBarrierSnapshotStrict(rawSaved)) {
    // Gate FP-E1: Never overwrite malformed sidecar on disk!
    setBarrierStoreHealth('malformed', 'invalid_barrier_sidecar_schema');
    throw new Error('Invalid MCP bridge barriers sidecar');
  }

  const saved: DurableWaitBarrierSnapshot = rawSaved;

  // Cross-file consistency check: Parent ledger `absent_empty` while sidecar has active barriers -> `malformed`!
  if (options?.parentStoreAbsentEmpty === true && saved.barriers.length > 0) {
    setBarrierStoreHealth('malformed', 'cross_file_parent_missing_with_active_barriers');
    throw new BarrierCrossFileConflictError('cross_file_parent_missing_with_active_barriers');
  }

  // FA-03 / PR-02 / PR-03: Bidirectional Parent <-> Sidecar pre-validation BEFORE touching `activeBarriers` or disk!
  const sidecarByKey = new Map<string, DurableWaitBarrierRecord>();
  const sidecarByBarrierId = new Set<string>();
  for (const raw of saved.barriers) {
    if (sidecarByKey.has(raw.key)) {
      setBarrierStoreHealth('malformed', 'cross_file_duplicate_sidecar_key');
      throw new BarrierCrossFileConflictError('cross_file_duplicate_sidecar_key');
    }
    if (sidecarByBarrierId.has(raw.barrierId)) {
      setBarrierStoreHealth('malformed', 'cross_file_duplicate_sidecar_barrier_id');
      throw new BarrierCrossFileConflictError('cross_file_duplicate_sidecar_barrier_id');
    }
    sidecarByKey.set(raw.key, raw);
    sidecarByBarrierId.add(raw.barrierId);
  }

  const validatePendingConsumptionSidecarMatch = (
    parent: NonNullable<ReturnType<typeof parentRecords.get>>,
    raw: DurableWaitBarrierRecord | undefined
  ): string | null => {
    const w = parent.deliveryWitness;
    if (!w || typeof w.barrierId !== 'string' || !w.barrierId.trim()) {
      return 'cross_file_missing_pending_delivery_witness';
    }
    if (!raw) {
      return 'cross_file_missing_pending_consumption_sidecar';
    }
    if (raw.key !== parent.key || raw.barrierId !== w.barrierId) {
      return 'cross_file_witness_barrier_id_mismatch';
    }
    if (typeof parent.barrierId === 'string' && parent.barrierId.trim() && parent.barrierId !== raw.barrierId) {
      return 'cross_file_barrier_id_mismatch';
    }
    if (raw.callId !== parent.callId || (w.callId !== undefined && w.callId !== parent.callId)) {
      return 'cross_file_sidecar_identity_mismatch';
    }
    if (
      (w.conversationId !== undefined && raw.conversationId !== w.conversationId) ||
      (parent.conversationId !== undefined && raw.conversationId !== parent.conversationId)
    ) {
      return 'cross_file_sidecar_identity_mismatch';
    }
    if (
      (w.sessionId !== undefined && raw.sessionId !== w.sessionId) ||
      (parent.sessionId !== undefined && raw.sessionId !== parent.sessionId)
    ) {
      return 'cross_file_sidecar_identity_mismatch';
    }
    if (
      (w.slotId !== undefined && (raw.slotId ?? null) !== (w.slotId ?? null)) ||
      (parent.slotId !== undefined && (raw.slotId ?? null) !== (parent.slotId ?? null))
    ) {
      return 'cross_file_sidecar_identity_mismatch';
    }
    if (
      w.slotGeneration !== undefined &&
      w.slotGeneration !== null &&
      raw.slotGeneration !== undefined &&
      raw.slotGeneration !== null &&
      raw.slotGeneration !== w.slotGeneration
    ) {
      return 'cross_file_sidecar_slot_generation_mismatch';
    }
    if (
      (typeof w.agentCommandId === 'string' && w.agentCommandId.length > 0 && raw.agentCommandId !== w.agentCommandId) ||
      (typeof parent.agentCommandId === 'string' && parent.agentCommandId.length > 0 && raw.agentCommandId !== parent.agentCommandId)
    ) {
      return 'cross_file_sidecar_command_mismatch';
    }
    if (typeof w.primeRunId === 'string' && w.primeRunId.length > 0 && raw.primeRunId !== w.primeRunId) {
      return 'cross_file_sidecar_run_mismatch';
    }
    if (raw.deliveryReceipt) {
      if (
        (typeof w.deliveryAttemptId === 'string' && raw.deliveryReceipt.deliveryAttemptId !== w.deliveryAttemptId) ||
        (typeof w.payloadSha256 === 'string' &&
          raw.deliveryReceipt.payloadSha256.toLowerCase() !== w.payloadSha256.toLowerCase()) ||
        (typeof raw.deliveryReceipt.acceptedUserMessageId === 'string' &&
          raw.deliveryReceipt.acceptedUserMessageId.length > 0 &&
          typeof w.acceptedUserMessageId === 'string' &&
          raw.deliveryReceipt.acceptedUserMessageId !== w.acceptedUserMessageId)
      ) {
        return 'cross_file_delivery_receipt_mismatch';
      }
    }
    const witnessReports = Array.isArray(w.deliveredReportIds) ? w.deliveredReportIds : null;
    if (witnessReports && Array.isArray(raw.deliveredReportIds) && !sameNonEmptySet(raw.deliveredReportIds, witnessReports)) {
      return 'cross_file_delivered_reports_mismatch';
    }
    if (witnessReports && Array.isArray(raw.resultPayload?.peekedMessageIds)) {
      const peeked = new Set(raw.resultPayload.peekedMessageIds);
      if (witnessReports.some((id) => !peeked.has(id))) {
        return 'cross_file_delivered_reports_outside_peeked';
      }
    }
    return null;
  };

  // 1. Parent -> Sidecar check (applies even when `saved.barriers` is valid `[]` or non-empty with other rows!)
  for (const parent of parentRecords.values()) {
    if (parent.state === 'admitted' && typeof parent.barrierId === 'string' && parent.barrierId.trim().length > 0) {
      const raw = sidecarByKey.get(parent.key);
      const exactMatch = Boolean(
        raw &&
        raw.key === parent.key &&
        raw.barrierId === parent.barrierId &&
        raw.callId === parent.callId &&
        (!parent.conversationId || raw.conversationId === parent.conversationId) &&
        (!parent.sessionId || raw.sessionId === parent.sessionId) &&
        (!parent.agentCommandId || raw.agentCommandId === parent.agentCommandId) &&
        (parent.slotId === undefined || (parent.slotId ?? null) === (raw.slotId ?? null))
      );
      if (!exactMatch) {
        setBarrierStoreHealth('malformed', 'cross_file_missing_or_mismatched_barrier_row');
        throw new BarrierCrossFileConflictError('cross_file_missing_or_mismatched_barrier_row');
      }
    } else if (parent.state === 'completed') {
      if (parent.completionKind === 'barrier_cancelled' && (parent.deliveryWitness || parent.consumptionReconciliation)) {
        setBarrierStoreHealth('malformed', 'cross_file_contradictory_cancelled_parent');
        throw new BarrierCrossFileConflictError('cross_file_contradictory_cancelled_parent');
      }
      if (
        parent.deliveryWitness &&
        parent.consumptionReconciliation?.status !== 'pending' &&
        parent.consumptionReconciliation?.status !== 'reconciled'
      ) {
        setBarrierStoreHealth('malformed', 'cross_file_missing_consumption_reconciliation');
        throw new BarrierCrossFileConflictError('cross_file_missing_consumption_reconciliation');
      }
      if (parent.consumptionReconciliation?.status === 'pending') {
        const pendingErr = validatePendingConsumptionSidecarMatch(parent, sidecarByKey.get(parent.key));
        if (pendingErr) {
          setBarrierStoreHealth('malformed', pendingErr);
          throw new BarrierCrossFileConflictError(pendingErr);
        }
      }
    }
  }

  // 2. Sidecar -> Parent check (fail closed on orphans, mismatches, duplicates, or witness barrierId conflicts;
  //    ONLY legitimate Stage-4 deferred cleanup of a matched terminal parent without pending consumption may prune!)
  const preValidatedActiveConversations = new Set<string>();
  let preValidatedActiveCount = 0;
  for (const raw of saved.barriers) {
    const parent = parentRecords.get(raw.key);
    if (!parent) {
      setBarrierStoreHealth('malformed', 'cross_file_orphan_sidecar_row');
      throw new BarrierCrossFileConflictError('cross_file_orphan_sidecar_row');
    }
    const slotMismatch = parent.slotId !== undefined && (parent.slotId ?? null) !== (raw.slotId ?? null);
    const convMismatch = Boolean(parent.conversationId && parent.conversationId !== raw.conversationId);
    const sessionMismatch = Boolean(parent.sessionId && parent.sessionId !== raw.sessionId);
    const callMismatch = parent.callId !== raw.callId;
    const cmdMismatch = Boolean(parent.agentCommandId && parent.agentCommandId !== raw.agentCommandId);
    if (callMismatch || convMismatch || sessionMismatch || slotMismatch || cmdMismatch) {
      setBarrierStoreHealth('malformed', 'cross_file_sidecar_identity_mismatch');
      throw new BarrierCrossFileConflictError('cross_file_sidecar_identity_mismatch');
    }
    if (parent.state === 'admitted') {
      if (typeof parent.barrierId === 'string' && parent.barrierId.trim().length > 0 && parent.barrierId !== raw.barrierId) {
        setBarrierStoreHealth('malformed', 'cross_file_barrier_id_mismatch');
        throw new BarrierCrossFileConflictError('cross_file_barrier_id_mismatch');
      }
      if (preValidatedActiveConversations.has(raw.conversationId) || preValidatedActiveCount >= MAX_ACTIVE_BARRIERS) {
        setBarrierStoreHealth('malformed', 'cross_file_conflicting_active_sidecar_barriers');
        throw new BarrierCrossFileConflictError('cross_file_conflicting_active_sidecar_barriers');
      }
      preValidatedActiveConversations.add(raw.conversationId);
      preValidatedActiveCount += 1;
    } else if (parent.consumptionReconciliation?.status === 'pending') {
      const pendingErr = validatePendingConsumptionSidecarMatch(parent, raw);
      if (pendingErr) {
        setBarrierStoreHealth('malformed', pendingErr);
        throw new BarrierCrossFileConflictError(pendingErr);
      }
    } else if (parent.deliveryWitness) {
      if (parent.consumptionReconciliation?.status !== 'reconciled') {
        setBarrierStoreHealth('malformed', 'cross_file_missing_consumption_reconciliation');
        throw new BarrierCrossFileConflictError('cross_file_missing_consumption_reconciliation');
      }
      if (parent.deliveryWitness.barrierId && parent.deliveryWitness.barrierId !== raw.barrierId) {
        setBarrierStoreHealth('malformed', 'cross_file_witness_barrier_id_mismatch');
        throw new BarrierCrossFileConflictError('cross_file_witness_barrier_id_mismatch');
      }
    }
  }

  const ownedAdmittedKeys =
    (await mutateBarrierTransaction<Set<string>>('boot_reconcile', (draftMap, now) => {
      draftMap.clear();
      const owned = new Set<string>();

      let sidecarDirty = false;

      for (const raw of saved.barriers) {
        const parent = parentRecords.get(raw.key)!;

        // P1-3 / FA-03: Parent completed with pending report consumption -> retain sidecar in `awaiting_consumption`
        // so `pinnedPriorBatchKeys`, `workerGenerations`, & `deliveredReportIds` stay protected until Stage 2+3+4 finish!
        if (parent.state === 'completed' && parent.consumptionReconciliation?.status === 'pending') {
          const record: DurableWaitBarrierRecord = structuredClone(raw);
          const witnessIds = Array.isArray(parent.deliveryWitness?.deliveredReportIds)
            ? [
                ...new Set(
                  parent.deliveryWitness.deliveredReportIds.filter(
                    (id): id is string => typeof id === 'string' && id.length > 0
                  )
                )
              ]
            : (record.deliveredReportIds ?? record.deliveryReceipt?.deliveredReportIds);
          const deliveredIdsChanged =
            witnessIds !== undefined &&
            (record.deliveredReportIds === undefined ||
              record.deliveredReportIds.length !== witnessIds.length ||
              record.deliveredReportIds.some((id, idx) => id !== witnessIds[idx]));
          if (
            record.phase !== 'awaiting_consumption' ||
            record.deliveryReceipt !== undefined ||
            record.unknownReason !== undefined ||
            record.cancelAmbiguous !== undefined ||
            deliveredIdsChanged
          ) {
            record.phase = 'awaiting_consumption';
            if (witnessIds !== undefined) {
              record.deliveredReportIds = [...witnessIds];
            }
            delete record.deliveryReceipt;
            delete record.unknownReason;
            delete record.cancelAmbiguous;
            record.updatedAt = now;
            sidecarDirty = true;
          }
          draftMap.set(record.key, record);
          continue;
        }

        // Legitimate Stage-4 deferred cleanup: matched parent is already terminal (`completed`) with NO pending consumption.
        if (parent.state === 'completed') {
          sidecarDirty = true;
          logInfo(
            `barrier: completed deferred Stage-4 sidecar cleanup for terminal barrier ${raw.barrierId}`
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
        owned.add(record.key);
      }

      return {
        write: sidecarDirty,
        publish: !sidecarDirty,
        result: owned,
        onCommitted: detachAllBarrierWatchers
      };
    })) ?? new Set<string>();

  setBarrierStoreHealth('loaded_valid', null);

  // Re-attach watchers for all restored `suspended` barriers unless deferred until parent ledger repopulation.
  if (options?.deferWatchers !== true) {
    startRestoredBarrierWatchers();
  }

  return ownedAdmittedKeys;
}

export function resetBarriersForTests(options?: { notLoaded?: boolean }): void {
  invalidateProcessBarriers();
  detachAllBarrierWatchers();
  activeBarriers.clear();
  pinnedPriorKeyRefCount.clear();
  inFlightPriorKeyPins.clear();
  barrierOpChains.clear();
  durableWaitBarriersEnabled = true;
  writeFaultHookForTests = null;
  barrierWriteChain = Promise.resolve();
  barrierWriteInFlightCount = 0;
  setBarrierStoreHealth(
    options?.notLoaded === true ? 'not_loaded' : 'absent_empty',
    options?.notLoaded === true ? 'not_loaded' : null
  );
  ensureBarrierAgentProvidersRegistered();
}
