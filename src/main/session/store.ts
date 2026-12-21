/**
 * Durable session history.
 *
 * Deliberately separate from the in-memory diagnostics log in logger.ts. That log
 * stays small, redacted and RAM-only; this one is an explicit opt-in feature that
 * writes what actually happened to disk so a five-hour session can be recovered.
 *
 * Structured activity is append-only JSONL. ChatGPT messages are different: streaming
 * changes the content of one logical message, so storing each snapshot as another event
 * creates duplicate transcript rows by construction. New writes live as one atomically
 * replaceable shard per stable logical website identity. A legacy messages.json map is read
 * as an overlay until each record is naturally rewritten, avoiding a startup-wide migration.
 * Identity is decided by the page/Fiber producer before it gets here; this store never guesses
 * that two different website ids are one message from their text, turn or timing.
 *
 *   sessions/<id>/events.jsonl    tool/turn/error/activity events, append-only
 *   sessions/<id>/messages/*.json canonical user/assistant messages, one logical id per shard
 *   sessions/<id>/messages.json   legacy canonical map, read during lazy migration
 *   sessions/<id>/meta.json       the summary, rewritten atomically
 *   sessions/<id>/assets/<id>     screenshots and other binaries
 *   sessions/<id>/handoffs/<id>.json
 */

import { modelFacingText } from '../../shared/content-reference.js';
import { normalizeChatProvider, type ChatProvider } from '../../shared/chat-provider.js';
import { geminiCatalogStart, isGeminiToolRequest, isInternalMcpResultMessage } from '../../shared/user-prompt.js';
import { geminiActiveBranchRows, geminiDisplacedMessageIds, geminiNativeAnswerOwnsQuestion, geminiNativeEditSource, validGeminiEditReceipt, type GeminiNativeEdit } from '../../shared/gemini-native-edit.js';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { isProModel } from '../../shared/chat-models.js';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  AssetRef,
  GeminiModelFallbackReason,
  Handoff,
  ImageStorageClearMode,
  ImageStorageClearResult,
  ImageStorageInfo,
  NativeObservedModel,
  NewSessionEvent,
  ReasoningEffort,
  SessionEvent,
  SessionOrigin,
  SessionSummary,
  StoredText,
  ToolEditReview
} from '../../shared/session.js';
import type { WorkerAssignmentSummary } from '../../shared/session.js';
import { APPROVAL_PROGRESS_PREFIX, APPROVAL_WAITING_TEXT } from '../../shared/approval-wait.js';
import { CHAT_ACTIVE_MS, continuationMarkerOf, DEFAULT_RECORDING_STORAGE_GIB, eventTokens, MAX_TOOL_RESULT_TOKENS, normalizedToolOutcome, REASONING_EFFORTS, RECORDING_STORAGE_LIMITS_GIB, storedTextTokens, workSequence, UNATTRIBUTED_SESSION_TITLE } from '../../shared/session.js';
import { sessionWorkingAt, workerReportedFinish } from '../../shared/session-activity.js';
import { applyTurnIdentity, authoredTimeOf, chronological, continuedRequestTurn, effectiveFinalTurnId, injectedUserMessage, positionOf, projectTimeline, residenceOf, settledPositionOf,
  recordedRequestTurn, responseTurnId, type Chronological, type TimelineTurns } from '../../shared/chronology.js';
import { automaticTitle, firstTitleMessage, legacyContextTitle, legacyLabelPending, projectPageTitle, providerTitleIgnored, refreshUserTitle, userTitle } from './title.js';
import { agentPlanSchema, agentPlanUpdateSchema, MAX_AGENT_PLAN_BYTES, type AgentPlan, type AgentPlanUpdate } from '../../shared/agent-plan.js';
import { turnTrace, type TurnTrace } from '../../shared/turn-trace.js';
import { sameUserRequest, USER_REQUEST_LIMITS, userRequestSchema, userRequestsFileSchema, type UserRequest } from '../../shared/user-requests.js';
import { getConfig } from '../config.js';
import { logError, logInfo, logWarn } from '../logger.js';
import { isSessionRemoving } from './removal.js';

/**
 * Caps on how much of a value is written *inline*, into the JSONL line itself.
 *
 * These are not caps on what is kept. Anything longer is written whole, redacted, as a
 * `.txt` asset beside the log and referenced by `StoredText.assetId`, so the exact
 * arguments of an edit and the exact output of a command stay recoverable however
 * large they were — which is the entire premise of calling this history the source of
 * truth. What the caps buy is a log whose lines a reader can still parse and a summary
 * pass can still skim.
 */
// A Compact & Resume handoff becomes the next chat's opening user message. This is a wire /
// storage safety bound, not a token budget; keep it comfortably above the model's 30k-token
// handoff ceiling so the recorder does not immediately turn the carried brief into an inline
// stub plus asset reference. Truly runaway messages still spill to assets through storeText().
export const MAX_USER_MESSAGE_CHARS = 256_000;
export const MAX_MESSAGE_CHARS = 12_000;
export const MAX_TOOL_ARGS_CHARS = 8_000;
export const MAX_TOOL_RESULT_CHARS = 8_000;
/** Nothing is spilled to an overflow asset past this; a note records the shortfall. */
export const MAX_OVERFLOW_ASSET_CHARS = 8 * 1024 * 1024;
/** A single line that cannot be parsed back is dropped; this bounds the damage. */
const MAX_LINE_BYTES = 512 * 1024;
/** How many sessions the UI shows. Lookups and pruning still see every session. */
const MAX_LISTED_SESSIONS = 200;
/** Bound for legacy/model-facing full-list scans. Identity and retention use the uncapped cached catalog. */
const MAX_SCANNED_SESSIONS = 5_000;
/** Keep the uncapped authoritative scan fast without opening thousands of files at once. */
const ATTACHMENT_CATALOG_READ_CONCURRENCY = 64;
/** Small shard reads are latency-bound on Windows; keep parallelism bounded to avoid I/O bursts. */
const CANONICAL_SHARD_READ_CONCURRENCY = 16;
/** Coalescing window for non-final streaming assistant canonical shard writes. */
const STREAMING_MESSAGE_WRITE_DEBOUNCE_MS = 350;
/** Sparse journal byte-offset checkpoint stride (in events) and session cache cap. */
const JOURNAL_OFFSET_INDEX_STRIDE = 64;
const MAX_JOURNAL_OFFSET_INDEX_SESSIONS = 256;

interface JournalOffsetCheckpoint {
  seq: number;
  byteOffset: number;
}

interface SessionJournalOffsetIndex {
  ino: bigint;
  checkpoints: JournalOffsetCheckpoint[];
}

const journalOffsetIndex = new Map<string, SessionJournalOffsetIndex>();

function invalidateJournalOffsetIndex(sessionId: string): void {
  journalOffsetIndex.delete(sessionId);
}

function clearJournalOffsetIndex(): void {
  journalOffsetIndex.clear();
}

function recordJournalOffsetCheckpoint(sessionId: string, ino: bigint, seq: number, byteOffset: number): void {
  if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(byteOffset) || byteOffset < 0) return;
  let entry = journalOffsetIndex.get(sessionId);
  if (entry && entry.ino !== ino) {
    journalOffsetIndex.delete(sessionId);
    entry = undefined;
  }
  if (!entry) {
    entry = { ino, checkpoints: [{ seq, byteOffset }] };
    journalOffsetIndex.set(sessionId, entry);
    while (journalOffsetIndex.size > MAX_JOURNAL_OFFSET_INDEX_SESSIONS) {
      const oldest = journalOffsetIndex.keys().next().value;
      if (oldest === undefined) break;
      journalOffsetIndex.delete(oldest);
    }
    return;
  }
  // Refresh LRU recency.
  journalOffsetIndex.delete(sessionId);
  journalOffsetIndex.set(sessionId, entry);
  const checkpoints = entry.checkpoints;
  const last = checkpoints[checkpoints.length - 1];
  if (!last) {
    checkpoints.push({ seq, byteOffset });
    return;
  }
  if (seq > last.seq && byteOffset > last.byteOffset) {
    if (seq - last.seq >= JOURNAL_OFFSET_INDEX_STRIDE) {
      checkpoints.push({ seq, byteOffset });
    }
  }
}

function findJournalStartOffset(sessionId: string, fromSeq: number): { ino: bigint; byteOffset: number } | null {
  const entry = journalOffsetIndex.get(sessionId);
  if (!entry || entry.checkpoints.length === 0) return null;
  journalOffsetIndex.delete(sessionId);
  journalOffsetIndex.set(sessionId, entry);
  const checkpoints = entry.checkpoints;
  let low = 0;
  let high = checkpoints.length - 1;
  let best = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (checkpoints[mid]!.seq <= fromSeq) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (best < 0) return null;
  return { ino: entry.ino, byteOffset: checkpoints[best]!.byteOffset };
}

let root = '';
/**
 * Current-conversation misses already proven against this process's durable catalog.
 *
 * Browser activity polls repeatedly ask about chats this app has never recorded. Re-scanning
 * every session folder for the same negative answer is pure work. Positive ownership remains
 * sourced from metadata; this cache only remembers a miss, and every operation that can create
 * that exact current attachment invalidates its key before a later lookup may trust it.
 */
const missingCurrentConversations = new Set<string>();
/** The journal reader can revisit the same malformed row on every timeline refresh.
 * Keep warnings informative without presenting unchanged damage as a fresh incident. */
const recentUnreadableWarned = new Map<string, number>();
const MAX_RECENT_UNREADABLE_WARNED = 1024;

function reportUnreadableRecentEvents(sessionId: string, damaged: number, fullyScanned: boolean): void {
  if (damaged === 0) {
    // A bounded page that never reached the beginning does not prove recovery.
    if (fullyScanned) recentUnreadableWarned.delete(sessionId);
    return;
  }
  if (damaged <= (recentUnreadableWarned.get(sessionId) ?? 0)) return;
  recentUnreadableWarned.delete(sessionId);
  recentUnreadableWarned.set(sessionId, damaged);
  if (recentUnreadableWarned.size > MAX_RECENT_UNREADABLE_WARNED) {
    const oldest = recentUnreadableWarned.keys().next().value;
    if (oldest) recentUnreadableWarned.delete(oldest);
  }
  logWarn(`session ${sessionId}: skipped ${damaged} unreadable recent event line(s)`);
}

interface AttachmentCatalog {
  /** Durable summary projection used for attachment identity and the renderer summary index. */
  summaries: Map<string, SessionSummary>;
  /** Durable closed-session order. Open sessions are overlaid live and excluded while paging. */
  orderedIds: string[];
  current: Map<string, Set<string>>;
  historical: Map<string, Set<string>>;
  /** Derived lookup from `summary.geminiConversationSlots` keys to session ids (rebuildable from meta.json). */
  geminiSlotConversations: Map<string, Set<string>>;
  /** Worker session ids grouped by `origin.fromSessionId` for O(children) descendant traversal. */
  workerChildrenByParentSession: Map<string, Set<string>>;
  /** Active or non-worker/non-helper Gemini session ids with a bound conversation id. */
  geminiRetainedIds: Set<string>;
  /**
   * Whether this pass actually read every folder it enumerated.
   *
   * An incomplete catalog is still worth serving — the folders it did read are current — but it
   * is not proof of absence, and absence is what the negative lookup cache below records
   * permanently. A pass that lost folders to a lock or a descriptor limit may answer questions;
   * it may not teach the process that somebody's chat has no session.
   */
  complete: boolean;
}

/**
 * Derived, rebuildable attachment index. Durable `meta.json` remains the authority.
 *
 * Some model-facing compatibility reads intentionally cap directory scans at 5,000. Conversation
 * identity and retention cannot use that cap: an arbitrary readdir prefix is not proof that an
 * older chat has no owner or is exempt from expiry. The catalog performs one uncapped,
 * crash-reconciling pass on first authoritative lookup, then normal `/activity`, renderer and
 * retention reads reuse it. Attachment mutations update it only after their durable write lands.
 */
let attachmentCatalog: AttachmentCatalog | null = null;
let attachmentCatalogLoading: Promise<AttachmentCatalog> | null = null;
/**
 * Invalidates an in-flight catalog build on ownership changes or when a live overlay retires.
 * Ordinary event/meta ticks do not touch it.
 */
let attachmentEpoch = 0;
let nextSessionAttachmentEpoch = 1;
let sessionAttachmentEpochBase = 1;
const sessionAttachmentEpochs = new Map<string, number>();
/** Per-conversation serialization chain for `reserveDurableGeminiConversationSlot`. */
const geminiSlotReservationLocks = new Map<string, Promise<void>>();

function bumpSessionAttachmentFence(sessionId: string): void {
  sessionAttachmentEpochs.set(sessionId, ++nextSessionAttachmentEpoch);
}

function resetSessionAttachmentFences(): void {
  sessionAttachmentEpochBase = ++nextSessionAttachmentEpoch;
  sessionAttachmentEpochs.clear();
}

/** Reuse the ownership index's generation at disclosure boundaries. */
export function sessionAttachmentFence(): number { return attachmentEpoch; }

/** Per-session ownership fence so unrelated sessions' mutations do not invalidate this session. */
export function sessionAttachmentFenceFor(sessionId: string): number {
  return sessionAttachmentEpochs.get(sessionId) ?? sessionAttachmentEpochBase;
}
const MAX_MISSING_CONVERSATION_CACHE = 1024;

function rememberMissingCurrentConversation(conversationId: string): void {
  missingCurrentConversations.add(conversationId);
  if (missingCurrentConversations.size <= MAX_MISSING_CONVERSATION_CACHE) return;
  const oldest = missingCurrentConversations.values().next().value as string | undefined;
  if (oldest) missingCurrentConversations.delete(oldest);
}

export function initSessionStore(userDataDir: string): void {
  root = path.join(userDataDir, 'sessions');
  recentUnreadableWarned.clear();
  sessionOverflowQuotaWarned.clear();
  sessionAssetUsage.clear();
  globalAssetUsage = null;
  recordingStoreFull = false;
  assetMutationEpoch = 0;
  assetWrittenEpoch.clear();
  removedAssetEpoch.clear();
  missingCurrentConversations.clear();
  geminiSlotReservationLocks.clear();
  verifiedPrimaryStat.clear();
  clearJournalOffsetIndex();
  attachmentCatalog = null;
  attachmentCatalogLoading = null;
  attachmentEpoch = 0;
  resetSessionAttachmentFences();
  if (open.size > 0) startIdleSessionEvictionTimer();
  else stopIdleSessionEvictionTimer();
}

export function sessionsRoot(): string {
  return root;
}

/**
 * Refuses to touch the disk before somebody has said where.
 *
 * `root` starts empty, and `path.join('', id)` is a *relative* path — so an uninitialised
 * store does not fail, it writes real session folders into whatever the process's working
 * directory happens to be. That stayed invisible for as long as recording was off by
 * default; the moment it was switched on, a test run began scattering recordings through
 * the repository. In the app proper this cannot happen — `initSessionStore` is called
 * during start-up — which is exactly why it needs to be loud rather than left to chance.
 */
function assertReady(): void {
  if (root === '') {
    throw new Error('The session store was used before initSessionStore() named a directory');
  }
}

/** The chat's plain-text search index (search.ts); it lives and is deleted with the session. */
export function sessionSearchIndexPath(id: string): string {
  assertSessionId(id);
  return path.join(sessionDir(id), 'search.txt');
}

/** The chat's bookmarked answers (bookmarks.ts); they live and are deleted with the session. */
export function sessionBookmarksPath(id: string): string {
  assertSessionId(id);
  return path.join(sessionDir(id), 'bookmarks.json');
}

function sessionDir(id: string): string {
  assertReady();
  return path.join(root, id);
}

/** Ids are generated here and never taken from a caller, so this is a sanity check. */
function assertSessionId(id: string): void {
  if (!/^[0-9a-z-]{8,64}$/i.test(id)) throw new Error('Invalid session id');
}

// ------------------------------------------------------------------ state

type AssistantWatermark = { time: number; docId?: string; docSeq?: number };

function staleObservationReason(
  obs: AssistantWatermark,
  watermark: AssistantWatermark | undefined,
  inclusiveSameDoc: boolean
): 'docSeq' | 'timestamp' | null {
  if (!watermark) return null;
  if (
    watermark.docId && obs.docId && watermark.docId === obs.docId &&
    watermark.docSeq !== undefined && obs.docSeq !== undefined
  ) {
    const staleSeq = inclusiveSameDoc ? obs.docSeq <= watermark.docSeq : obs.docSeq < watermark.docSeq;
    return staleSeq ? 'docSeq' : null;
  }
  return Number.isFinite(watermark.time) && obs.time < watermark.time ? 'timestamp' : null;
}

interface OpenSession {
  summary: SessionSummary;
  nextSeq: number;
  /** Monotonic revision incremented ONLY when authored user messages or turn maps change (not on tool_call appends). */
  questionRevision: number;
  /** Last verified `events.jsonl` metadata snapshot produced/hydrated by this process (`null` = unverified or absent). */
  journalStat: SessionFileStatSnapshot | null;
  /** Whether `journalStat` has been captured (`false` = never verified yet, `true` + `null` = confirmed absent/ENOENT). */
  journalStatKnown: boolean;
  /** True while a serialized `appendEvent` is between `fs.appendFile` and `tail.push`. */
  journalWriting?: boolean;
  /** Monotonic counter bumped around local journal writes so concurrent tail hydration cannot commit stale snapshots. */
  journalWriteGen?: number;
  /** In-flight coalesced tail hydration promise for this live entry. */
  tailHydration?: Promise<void>;
  /** Highest durable journal/message seq already reflected by `summary`. */
  historySeq: number;
  /** Recent durable events, so incremental /activity polls do not reread the whole JSONL. */
  tail: SessionEvent[];
  /** Earliest cursor covered by tail; reopening starts with no journal rows cached. */
  tailFrom: number;
  activityHydrated: boolean;
  /** Serialises appends so two events can never interleave inside one line. */
  queue: Promise<void>;
  /** Count of queued or in-flight serialized operations (and initial creation) guarding idle eviction. */
  pendingWrites: number;
  /** Epoch ms when this live entry was last opened or accessed (for idle LRU eviction). */
  lastAccessedAt: number;
  /** Last validated serialized `meta.json` text written for this session (reused for `meta.backup.json`). */
  lastWrittenMetaJson?: string;
  /** True once `meta.backup.json` has an established durable checkpoint on disk. */
  backupSynced?: boolean;
  /** Cached `/activity` user-message headers keyed on `questionRevision` and active `conversationId`. */
  activityHeaderCache?: {
    questionRevision: number;
    conversationId: string | null;
    openingUserMessage: Extract<SessionEvent, { kind: 'user_message' }> | null;
    resumeUserMessage: Extract<SessionEvent, { kind: 'user_message' }> | null;
    resumeBoundary: number;
  };
  /** Stat-validated cache for `plan.json` (`plan: null` means absent or invalid at `stat`). */
  planCache?: { stat: SessionFileStatSnapshot | null; plan: AgentPlan | null };
  /** Stat-validated cache for `requests.json` (`unreadable: true` forces disk quarantine on write). */
  userRequestsCache?: { stat: SessionFileStatSnapshot | null; requests: UserRequest[]; unreadable: boolean };
  /** True once `messages/` directory creation succeeded for this live session entry. */
  messagesDirReady?: boolean;
  /** True if `events.jsonl` may hold inline legacy user/assistant messages not mirrored in `messages/`. */
  hasLegacyInlineOnlyMessages: boolean;
  /** Coalesced non-final streaming assistant canonical message writes keyed by message key. */
  pendingMessageWrites?: Map<string, { event: CanonicalEvent; timer: NodeJS.Timeout }>;
  /** Canonical messages and background calls, replaced by stable message/call identity. */
  messages: Map<string, CanonicalEvent>;
  /** Latest positive observation watermark per assistant message key, for turn_messages fencing. */
  assistantProvenance?: Map<string, AssistantWatermark>;
  /** Latest retraction watermark per assistant message key, rejecting delayed re-observations. */
  assistantRetractions?: Map<string, AssistantWatermark>;
  metaDirty: boolean;
  metaTimer: NodeJS.Timeout | null;
}

let globalQuestionRevision = 0;
function allocateQuestionRevision(): number {
  globalQuestionRevision += 1;
  return globalQuestionRevision;
}

type EventsLogStat = SessionFileStatSnapshot | null | 'error';

function sameFileStat(a: EventsLogStat, b: EventsLogStat): boolean {
  if (a === 'error' || b === 'error') return false;
  if (a === null || b === null) return a === b;
  return a.dev === b.dev && a.size === b.size && a.ino === b.ino &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

const KIND_KEY_BYTES = Buffer.from('"kind":"', 'utf8');
function isWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}
function lineMatchesKindsBuffer(line: Buffer, needles: Buffer[]): boolean {
  // Torn/truncated JSONL lines (e.g. `{"kind":"tool_call",`) must still reach JSON.parse for `damaged` counting.
  let left = 0;
  let right = line.length - 1;
  while (left <= right && isWhitespaceByte(line[left]!)) left++;
  while (right >= left && isWhitespaceByte(line[right]!)) right--;
  if (left > right || line[left] !== 0x7b || line[right] !== 0x7d) return true;
  if (line.indexOf(KIND_KEY_BYTES) === -1) return true; // Keep corrupt/non-standard lines for JSON.parse & damaged counting.
  for (let i = 0; i < needles.length; i++) {
    if (line.indexOf(needles[i]!) !== -1) return true;
  }
  return false;
}

const DEFAULT_IDLE_SESSION_EVICT_MS = 10 * 60_000;
const IDLE_SESSION_SWEEP_INTERVAL_MS = 5 * 60_000;
let idleEvictTimer: NodeJS.Timeout | null = null;

function startIdleSessionEvictionTimer(): void {
  if (idleEvictTimer) return;
  idleEvictTimer = setInterval(() => {
    evictIdleOpenSessions();
  }, IDLE_SESSION_SWEEP_INTERVAL_MS);
  idleEvictTimer.unref?.();
}

function stopIdleSessionEvictionTimer(): void {
  if (!idleEvictTimer) return;
  clearInterval(idleEvictTimer);
  idleEvictTimer = null;
}

/**
 * Evicts idle, fully-flushed entries from the in-memory `open` map while keeping
 * `attachmentCatalog` current so `ensureOpen()` re-hydrates transparently on next access.
 */
export function evictIdleOpenSessions(maxIdleMs = DEFAULT_IDLE_SESSION_EVICT_MS, now = Date.now()): number {
  const cutoff = now - Math.max(0, maxIdleMs);
  let evicted = 0;
  for (const [id, entry] of open) {
    if (opening.has(id) || reconciling.has(id)) continue;
    if (entry.summary.activeTurnId) continue;
    if (entry.lastAccessedAt > cutoff) continue;
    if (entry.pendingMessageWrites && entry.pendingMessageWrites.size > 0) {
      flushPendingMessageWritesSoon(id, entry);
      continue;
    }
    if (entry.metaDirty || entry.metaTimer !== null) continue;
    if (entry.journalWriting || entry.tailHydration) continue;
    if (entry.pendingWrites > 0) continue;
    publishCachedSummary(entry.summary, false);
    open.delete(id);
    latestQuestionCache.delete(id);
    verifiedPrimaryStat.delete(id);
    evicted += 1;
  }
  if (open.size === 0) stopIdleSessionEvictionTimer();
  return evicted;
}

/** Number of currently hydrated entries in the in-memory `open` session map (diagnostics/tests). */
export function openSessionCount(): number {
  return open.size;
}

/**
 * O(open.size) check for whether any open, unblocked session currently has bounded active work
 * (an active turn with recent activity within `CHAT_ACTIVE_MS` or recent live chat/tool activity),
 * without cloning or listing closed historical summaries.
 */
export function hasActiveSessionWork(
  now = Date.now(),
  isBlocked?: (conversationId: string) => boolean
): boolean {
  for (const entry of open.values()) {
    const summary = entry.summary;
    if (summary.endedAt !== null) continue;
    if (summary.conversationId && isBlocked?.(summary.conversationId)) continue;
    if (workerReportedFinish(summary)) continue;
    if (sessionWorkingAt(summary, now)) return true;
    if (summary.activeTurnId !== null) {
      const recentAt = Math.max(summary.updatedAt, summary.lastToolCallAt ?? 0, summary.startedAt);
      if (now - recentAt < CHAT_ACTIVE_MS) return true;
    }
  }
  return false;
}

/** O(1) non-cloning in-memory lookup of the latest live or catalog-cached session summary. */
export function peekCachedSessionSummary(id: string): SessionSummary | null {
  const live = open.get(id)?.summary;
  if (live) return live;
  return attachmentCatalog?.summaries.get(id) ?? null;
}

const open = new Map<string, OpenSession>();
/** One disk reconstruction per session; direct concurrent callers must share it. */
const opening = new Map<string, Promise<OpenSession>>();
interface DurableSessionSnapshot {
  summary: SessionSummary;
  messages: Map<string, CanonicalEvent>;
  historySeq: number;
  reconciled: boolean;
  inlineJournalMessages: boolean | null;
}
/** Read-only recovery also shares one durable high-water check/rebuild per session. */
const reconciling = new Map<string, Promise<DurableSessionSnapshot | null>>();
const MAX_EVENT_TAIL = 4096;
/** Hard ceiling for a bounded recent-history disk read. */
const MAX_RECENT_READ_BYTES = 8 * 1024 * 1024;
const MAX_CANONICAL_MESSAGE_BYTES = 1024 * 1024;
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const MAX_SESSION_ASSET_BYTES = 192 * 1024 * 1024;
/** The default recording storage size; Settings can choose a larger one (#1406). */
export const MAX_GLOBAL_ASSET_BYTES = DEFAULT_RECORDING_STORAGE_GIB * 1024 * 1024 * 1024;
let globalAssetLimitBytes = MAX_GLOBAL_ASSET_BYTES;
/** A chat used within this long keeps everything when old chats are cleaned up. */
const OLD_CHAT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_TARGET_BYTES = 1024 * 1024 * 1024;

const sessionAssetUsage = new Map<string, number>();
/** Deduplicate overflow warnings while a session remains at its own asset-size limit. */
const sessionOverflowQuotaWarned = new Set<string>();
let globalAssetUsage: number | null = null;
export const SESSION_ASSET_QUOTA_EXCEEDED = 'Session asset quota exceeded';
export const GLOBAL_ASSET_QUOTA_EXCEEDED = 'Global session asset quota exceeded';
// A full store is one state the app shows, not one log warning per refused write (#1406).
let recordingStoreFull = false;
const recordingStoreFullListeners = new Set<() => void>();

function setRecordingStoreFull(full: boolean): void {
  if (recordingStoreFull === full) return;
  recordingStoreFull = full;
  const limitGiB = Math.round(globalAssetLimitBytes / (1024 * 1024 * 1024));
  if (full) logWarn(`recording storage is full (${limitGiB} GiB): new images and long texts are not saved until space is freed`);
  else logInfo('recording storage has room again');
  for (const listener of recordingStoreFullListeners) {
    try { listener(); } catch (err) { logWarn(`recording storage listener failed: ${(err as Error).message}`); }
  }
}

/** True from a write refused by the global recording limit until space is free again. */
export function recordingStorageFull(): boolean {
  return recordingStoreFull;
}

export function onRecordingStorageFullChange(listener: () => void): () => void {
  recordingStoreFullListeners.add(listener);
  return () => { recordingStoreFullListeners.delete(listener); };
}

/** Applies the size chosen in Settings. A known usage decides at once whether the store is full. */
export function setRecordingStorageLimit(gib: number): void {
  if (!(RECORDING_STORAGE_LIMITS_GIB as readonly number[]).includes(gib)) throw new Error(`Unsupported recording storage size: ${gib} GiB`);
  globalAssetLimitBytes = gib * 1024 * 1024 * 1024;
  // Unknown usage: let the next write decide rather than claim a state nobody measured.
  if (globalAssetUsage !== null) setRecordingStoreFull(globalAssetUsage >= globalAssetLimitBytes);
  else if (recordingStoreFull) setRecordingStoreFull(false);
}
let assetWriteQueue = Promise.resolve();
let assetMutationEpoch = 0;
const assetWrittenEpoch = new Map<string, number>();
const removedAssetEpoch = new Map<string, number>();

function enqueueAssetOperation<T>(operation: () => Promise<T>): Promise<T> {
  const work = assetWriteQueue.then(operation);
  assetWriteQueue = work.then(() => undefined, () => undefined);
  return work;
}

function localAssetKey(sessionId: string, assetId: string): string {
  return `${sessionId}\u0000${assetId}`;
}

function admittedAssets(sessionId: string, assets: readonly AssetRef[] | undefined): AssetRef[] | undefined {
  if (!assets) return undefined;
  const kept = assets.filter((asset) => {
    const key = localAssetKey(sessionId, asset.id);
    const writtenAt = assetWrittenEpoch.get(key);
    const removedAt = removedAssetEpoch.get(key);
    return writtenAt === undefined || removedAt === undefined || writtenAt >= removedAt;
  });
  return kept.length ? kept : undefined;
}

/** Synchronous check whether a session asset has not been retired in this process. */
export function isSessionAssetAdmitted(sessionId: string, assetId: string): boolean {
  const key = localAssetKey(sessionId, assetId);
  const writtenAt = assetWrittenEpoch.get(key);
  const removedAt = removedAssetEpoch.get(key);
  return removedAt === undefined || (writtenAt !== undefined && writtenAt >= removedAt);
}

function deniedAssetIds(sessionId: string, assets: readonly AssetRef[] | undefined): string[] {
  if (!assets) return [];
  const admitted = new Set(admittedAssets(sessionId, assets)?.map((asset) => asset.id));
  return assets.filter((asset) => !admitted.has(asset.id)).map((asset) => asset.id);
}

function mergedRetiredAssetIds(...groups: Array<readonly string[] | undefined>): string[] | undefined {
  const ids = [...new Set(groups.flatMap((group) => group ?? []))];
  return ids.length ? ids : undefined;
}

type MessageEvent = Extract<SessionEvent, { kind: 'user_message' | 'assistant_message' }>;
type NativeImageEvent = Extract<SessionEvent, { kind: 'native_image' }>;
type CanonicalEvent = MessageEvent | NativeImageEvent | Extract<SessionEvent, { kind: 'tool_call' }>;
type NewMessageEvent = MessageEvent extends infer Event
  ? Event extends MessageEvent
    ? Omit<Event, 'seq'>
    : never
  : never;
type NewNativeImageEvent = Omit<NativeImageEvent, 'seq' | 'origin'>;

/** Internal checkpoint field persisted beside the public summary projection. */
const META_HISTORY_SEQ = '__historySeq';
// Alias shards remain forensic history, so the watermark alone cannot tell whether
// their duplicate token/event contributions have already been removed from metadata.
const META_CANONICAL_PROJECTION = '__canonicalProjection';
const META_TOKEN_ESTIMATE = '__tokenEstimate';
const META_TOKEN_ESTIMATE_VERSION = 2;
/** 0 when `events.jsonl` is proven free of inline user/assistant messages; 1 otherwise. */
const META_INLINE_JOURNAL_MESSAGES = '__inlineJournalMessages';
/** Exact `events.jsonl` byte length when metadata was persisted (guards canonical fast-path). */
const META_EVENTS_SIZE = '__eventsSize';
type PersistedSummary = SessionSummary & {
  [META_HISTORY_SEQ]?: number;
  [META_CANONICAL_PROJECTION]?: number;
  [META_TOKEN_ESTIMATE]?: number;
  [META_INLINE_JOURNAL_MESSAGES]?: number;
  [META_EVENTS_SIZE]?: number;
};
interface MetaCheckpoint {
  summary: SessionSummary;
  /** Null means metadata written by a version that did not yet persist a history watermark. */
  historySeq: number | null;
  canonicalProjectionCurrent: boolean;
  tokenEstimateCurrent: boolean;
  /** False when proven no inline user/assistant messages exist in `events.jsonl`; null when unknown. */
  inlineJournalMessages: boolean | null;
  /** Exact `events.jsonl` byte length when checkpoint was persisted; null when unknown. */
  eventsSize: number | null;
  /** Derived migration signal; never persisted. */
  outcomeCountersMissing: boolean;
  /** Derived final-message activity boundary was added after the original summaries. */
  activityBoundaryMissing: boolean;
  /** A worker's dock line (#1831: last answer's first line, approval wait) was added later still. */
  workerLineMissing: boolean;
}

function messageKey(event: SessionEvent | Omit<MessageEvent, 'seq'> | NewNativeImageEvent): string | null {
  if (event.kind === 'tool_call') return event.call?.callId ? `tool_call\u0000${event.call.callId}` : null;
  if (event.kind === 'native_image') return event.messageId && event.providerAssetId
    ? `native_image\u0000${event.messageId}\u0000${event.providerAssetId}` : null;
  return (event.kind === 'user_message' || event.kind === 'assistant_message') && event.messageId
    ? `${event.kind}\u0000${event.messageId}` : null;
}

/** Exact equality for the fixed StoredText wire shape without serialising large prose. */
function storedTextEqual(left: StoredText | undefined, right: StoredText | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.text === right.text &&
    left.truncated === right.truncated &&
    left.chars === right.chars &&
    left.assetId === right.assetId &&
    left.digest === right.digest
  );
}

function emptySummary(id: string, title: string, conversationId: string | null, now = Date.now()): SessionSummary {
  return {
    id,
    title,
    conversationId,
    chatIds: conversationId ? [conversationId] : [],
    startedAt: now,
    updatedAt: now,
    endedAt: null,
    events: 0,
    timelineTurns: {},
    nativeQuestion: null,
    requestTurns: {},
    userMessages: 0,
    toolCalls: 0,
    lastToolCallAt: null,
    lastToolActivity: null,
    lastAssistantFinalAt: null,
    lastAnswerLine: null,
    approvalWaitingAt: null,
    lastTurnEndAt: null,
    lastFinishReportAt: null,
    processExitNonzero: 0,
    toolRejected: 0,
    toolInternalErrors: 0,
    errors: 0,
    estimatedTokens: 0,
    contextTokens: 0,
    lastHandoffId: null,
    lastHandoffAt: null,
    lastCommittedResumeHandoffId: null,
    lastTurnOutcome: null,
    activeTurnId: null,
    finishTurn: null,
    agents: [],
    origin: null
  };
}

/**
 * Writes one file's complete contents and waits until they are actually on the device.
 *
 * `writeFile` then `rename` is atomic for the *name* only: the directory entry changes in one
 * step, while the bytes behind it may still be in the page cache. An unclean shutdown in that
 * window leaves the rename intact and the file empty — the one shape that turns a crash into
 * lost metadata, because a zero-length meta.json is no longer a projection of anything. The
 * flush is what the surrounding code's word "atomically" has always implied.
 */
async function writeFileDurably(file: string, contents: string): Promise<void> {
  const handle = await fs.open(file, 'w');
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Persists one summary atomically, without any live-entry bookkeeping.
 *
 * Split out so a *staged* summary can be written before it is published into memory. That
 * ordering is what makes the compaction rebind safe to fail: see rebindSession.
 */
function clearPendingMetaFlush(entry: OpenSession): void {
  entry.metaDirty = false;
  if (entry.metaTimer) {
    clearTimeout(entry.metaTimer);
    entry.metaTimer = null;
  }
}

/**
 * Tracks the exact fsynced inode and serialized bytes last published by this process to
 * `meta.json`, plus whether an initial durable `meta.backup.json` checkpoint has already been
 * flushed via `writeFileDurably`. Steady-state rotations hardlink the already-fsynced primary
 * inode into `meta.backup.json` (single fsync per flush, zero un-fsynced writes, separate inodes).
 */
const VERIFIED_PRIMARY_STAT_MAX = 512;
const verifiedPrimaryStat = new Map<string, {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  json: string;
  backupEstablished: boolean;
}>();

function setVerifiedPrimaryStat(
  id: string,
  value: { ino: bigint; size: bigint; mtimeNs: bigint; json: string; backupEstablished: boolean }
): void {
  verifiedPrimaryStat.delete(id);
  while (verifiedPrimaryStat.size >= VERIFIED_PRIMARY_STAT_MAX) {
    const oldest = verifiedPrimaryStat.keys().next().value;
    if (oldest === undefined) break;
    verifiedPrimaryStat.delete(oldest);
  }
  verifiedPrimaryStat.set(id, value);
}

function isValidSummaryJsonFor(id: string, raw: string | undefined | null): raw is string {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw) as { id?: unknown } | null;
    return Boolean(parsed && typeof parsed === 'object' && parsed.id === id);
  } catch {
    return false;
  }
}

async function writeSummary(
  summary: SessionSummary,
  historySeq: number,
  cachedCurrentJson?: string,
  metaHints?: { inlineJournalMessages?: boolean | null; eventsSize?: number | null }
): Promise<string> {
  const liveForHints = open.get(summary.id);
  if (liveForHints?.pendingMessageWrites && liveForHints.pendingMessageWrites.size > 0) {
    await flushPendingMessageWritesNow(summary.id, liveForHints);
  }
  const inlineJournalMessages =
    metaHints?.inlineJournalMessages !== undefined
      ? metaHints.inlineJournalMessages
      : liveForHints
        ? liveForHints.hasLegacyInlineOnlyMessages
        : null;
  const eventsSize =
    metaHints?.eventsSize !== undefined
      ? metaHints.eventsSize
      : liveForHints?.journalStatKnown
        ? (liveForHints.journalStat?.size ?? 0)
        : null;
  const persisted: PersistedSummary = {
    ...summary,
    [META_HISTORY_SEQ]: historySeq,
    [META_CANONICAL_PROJECTION]: 1,
    [META_TOKEN_ESTIMATE]: META_TOKEN_ESTIMATE_VERSION,
    ...(inlineJournalMessages !== null ? { [META_INLINE_JOURNAL_MESSAGES]: inlineJournalMessages ? 1 : 0 } : {}),
    ...(eventsSize !== null ? { [META_EVENTS_SIZE]: eventsSize } : {})
  };
  const serialized = JSON.stringify(persisted, null, 2);
  if (cachedCurrentJson !== undefined && serialized === cachedCurrentJson) {
    return serialized;
  }
  const dir = sessionDir(summary.id);
  const target = path.join(dir, 'meta.json');
  const backup = path.join(dir, 'meta.backup.json');
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const backupTmp = `${backup}.${process.pid}.${randomUUID()}.tmp`;
  await fs.mkdir(dir, { recursive: true });
  let renamed = false;
  let backupTmpCreated = false;
  let backupOk = false;
  try {
    // 1. Always write and fsync the new primary candidate first (fsynced inode I_n).
    await writeFileDurably(tmp, serialized);

    // 2. Inspect existing primary metadata against our verified fsynced inode cache.
    const curStat = await fs.lstat(target, { bigint: true }).catch(() => null);
    const prev = verifiedPrimaryStat.get(summary.id);
    const liveEntry = open.get(summary.id);
    const backupEstablished = prev?.backupEstablished === true || liveEntry?.backupSynced === true;

    let fastRotated = false;
    // 3. Fast Verified Hardlink-Rotate Path: rotate already-fsynced I_{n-1} to meta.backup.json
    // via atomic hardlink+rename (0 un-fsynced writes, 1 fsync total, distinct inodes, nlink=1).
    if (
      backupEstablished &&
      curStat &&
      curStat.isFile() &&
      !curStat.isSymbolicLink() &&
      curStat.nlink === 1n &&
      prev &&
      curStat.ino === prev.ino &&
      curStat.size === prev.size &&
      curStat.mtimeNs === prev.mtimeNs &&
      (cachedCurrentJson === undefined || cachedCurrentJson === prev.json)
    ) {
      const diskText = await fs.readFile(target, 'utf8').catch(() => null);
      if (diskText === prev.json) {
        let linked = false;
        try {
          await fs.link(target, backupTmp);
          backupTmpCreated = true;
          linked = true;
          await fs.rename(backupTmp, backup);
          backupTmpCreated = false;
          backupOk = true;
        } catch {
          if (backupTmpCreated) {
            await fs.rm(backupTmp, { force: true }).catch(() => undefined);
            backupTmpCreated = false;
          }
          if (!linked) {
            // Filesystems without hardlinks (e.g. FAT32/ExFAT/cross-device): fall back to durable write.
            try {
              await writeFileDurably(backupTmp, prev.json);
              backupTmpCreated = true;
              await fs.rename(backupTmp, backup);
              backupTmpCreated = false;
              backupOk = true;
            } catch {
              if (backupTmpCreated) {
                await fs.rm(backupTmp, { force: true }).catch(() => undefined);
                backupTmpCreated = false;
              }
            }
          }
        }
        await fs.rename(tmp, target);
        renamed = true;
        fastRotated = true;
      }
    }

    // 4. Cold-Start / First-Backup / Externally-Damaged-Primary Path:
    // Parse target on disk directly (never trust stat.size > 0; crash-zeroed files have size > 0).
    if (!fastRotated) {
      const targetRaw = await fs.readFile(target, 'utf8').catch(() => null);
      if (isValidSummaryJsonFor(summary.id, targetRaw)) {
        try {
          await writeFileDurably(backupTmp, targetRaw);
          backupTmpCreated = true;
          await fs.rename(backupTmp, backup);
          backupTmpCreated = false;
          backupOk = true;
        } catch {
          if (backupTmpCreated) {
            await fs.rm(backupTmp, { force: true }).catch(() => undefined);
            backupTmpCreated = false;
          }
        }
        await fs.rename(tmp, target);
        renamed = true;
      } else {
        // Primary on disk is corrupt or missing: repair primary FIRST without touching meta.backup.json.
        await fs.rename(tmp, target);
        renamed = true;
        if (isValidSummaryJsonFor(summary.id, cachedCurrentJson)) {
          try {
            await writeFileDurably(backupTmp, cachedCurrentJson);
            backupTmpCreated = true;
            await fs.rename(backupTmp, backup);
            backupTmpCreated = false;
            backupOk = true;
          } catch {
            if (backupTmpCreated) {
              await fs.rm(backupTmp, { force: true }).catch(() => undefined);
              backupTmpCreated = false;
            }
          }
        }
      }
    }

    // 5. Record post-rename primary stat for future verified fast-path rotations.
    if (liveEntry) {
      liveEntry.lastWrittenMetaJson = serialized;
      if (backupOk) liveEntry.backupSynced = true;
    }
    const postStat = await fs.lstat(target, { bigint: true }).catch(() => null);
    if (postStat && postStat.isFile() && !postStat.isSymbolicLink()) {
      setVerifiedPrimaryStat(summary.id, {
        ino: postStat.ino,
        size: postStat.size,
        mtimeNs: postStat.mtimeNs,
        json: serialized,
        backupEstablished: backupOk || (fastRotated && backupEstablished)
      });
    } else {
      verifiedPrimaryStat.delete(summary.id);
    }
    return serialized;
  } finally {
    if (!renamed) await fs.rm(tmp, { force: true }).catch(() => undefined);
    if (backupTmpCreated) await fs.rm(backupTmp, { force: true }).catch(() => undefined);
  }
}

async function writeMeta(entry: OpenSession): Promise<void> {
  await flushPendingMessageWritesNow(entry.summary.id, entry);
  entry.lastWrittenMetaJson = await writeSummary(entry.summary, entry.historySeq, entry.lastWrittenMetaJson);
  // The attachment catalog is also the process-lifetime summary index used by the paged UI.
  // Ordinary event ticks stay in `open` and are overlaid live, but once metadata is actually
  // written keep the cached durable projection current too. Do not rebuild attachment maps:
  // rename/end/token changes do not change conversation ownership.
  publishCachedSummary(entry.summary, false);
  clearPendingMetaFlush(entry);
}

function enqueueSessionOperation<T>(
  entry: OpenSession,
  label: string,
  operation: (context: { isQueueTail: () => boolean }) => Promise<T>,
  onError?: () => void
): Promise<T> {
  entry.lastAccessedAt = Date.now();
  entry.pendingWrites += 1;
  let tail!: Promise<void>;
  const work = entry.queue.then(() => operation({ isQueueTail: () => entry.queue === tail }));
  const done = (): void => {
    entry.pendingWrites = Math.max(0, entry.pendingWrites - 1);
    entry.lastAccessedAt = Date.now();
  };
  tail = work.then(
    () => { done(); },
    (err: Error) => {
      onError?.();
      done();
      logError(`session ${label} failed: ${err.message}`);
    }
  );
  entry.queue = tail;
  return work;
}

/**
 * Acquires the live `OpenSession` and queues a serialized mutation without leaving an
 * eviction window between lookup and `pendingWrites` increment (fast-path is synchronous
 * when the session is already open; cold-open re-checks `open.get(id) === entry`).
 */
function withOpenSessionOperation<T>(
  sessionId: string,
  label: string,
  operation: (entry: OpenSession, context: { isQueueTail: () => boolean }) => Promise<T>,
  onError?: (entry: OpenSession) => void
): Promise<T> {
  const live = open.get(sessionId);
  if (live) {
    return enqueueSessionOperation(
      live,
      label,
      context => operation(live, context),
      onError ? () => onError(live) : undefined
    );
  }
  return (async () => {
    for (;;) {
      const entry = await ensureOpen(sessionId);
      if (open.get(sessionId) === entry) {
        return enqueueSessionOperation(
          entry,
          label,
          context => operation(entry, context),
          onError ? () => onError(entry) : undefined
        );
      }
    }
  })();
}

/**
 * Serializes an external durable policy mutation against session ownership changes.
 *
 * `rebindSession()` uses the same per-session queue. Callers that need to validate the current
 * ChatGPT conversation and then await a different durable store (for example trusted-chats)
 * must keep that validation and write in one fence, otherwise Compact & Resume can commit A -> B
 * between them and turn stale intent for A into authority inherited by B.
 *
 * The summary is read-only by contract; mutate session state only through store primitives.
 */
/** Capture existing session ownership, not a second Stop ledger. The returned
 * check sees current summary replacement and successor start+end, without I/O. */
export function captureSessionTurnGuard(
  sessionId: string, conversationId: string, expectedTurnId: string
): Promise<() => boolean> {
  return withOpenSessionOperation(sessionId, 'Stop turn ownership', async entry => {
    const provider = normalizeChatProvider(entry.summary.provider);
    const boundTurn = responseTurnId(entry.summary.timelineTurns, expectedTurnId);
    const origin = entry.summary.timelineTurns?.[boundTurn]?.origin;
    return () => {
      const summary = entry.summary, turns = summary.timelineTurns;
      if (open.get(sessionId) !== entry || summary.id !== sessionId ||
          summary.conversationId !== conversationId || normalizeChatProvider(summary.provider) !== provider ||
          !expectedTurnId || !Number.isFinite(origin) ||
          responseTurnId(turns, expectedTurnId) !== boundTurn || turns?.[boundTurn]?.origin !== origin ||
          (summary.activeTurnId && responseTurnId(turns, summary.activeTurnId) !== boundTurn)) return false;
      return Object.entries(turns ?? {}).every(([id, row]) =>
        responseTurnId(turns, id) === boundTurn || (Number.isFinite(row.origin) && row.origin <= origin!));
    };
  });
}

export async function withSessionMutationFence<T>(
  id: string,
  operation: (summary: Readonly<SessionSummary>) => Promise<T>
): Promise<T> {
  const entry = await ensureOpen(id);
  return enqueueSessionOperation(entry, 'external policy fence', () => operation(entry.summary));
}

/**
 * The summary is rewritten on a short delay rather than on every event. A long agent
 * session appends thousands of events; rewriting the summary for each one would turn
 * an append-only log into a write-amplified one for no benefit.
 */
function scheduleMeta(entry: OpenSession): void {
  entry.metaDirty = true;
  if (entry.metaTimer) return;
  entry.metaTimer = setTimeout(() => {
    entry.metaTimer = null;
    void enqueueSessionOperation(entry, 'meta write', async () => {
      if (entry.metaDirty) await writeMeta(entry);
    });
  }, 1500);
  entry.metaTimer.unref?.();
}

/** Flushes any pending summary write. Called before the app quits and before reads. */
export async function flushSessions(): Promise<void> {
  for (const entry of open.values()) {
    await flushSessionEntry(entry);
  }
}

/**
 * Waits only for mutations that belong to one session, then makes its summary current on disk.
 *
 * A read of session A must not become a global write barrier for every other open session.
 * Besides the avoidable latency, the old `flushSessions()` call meant polling one chat could
 * force metadata churn for dozens of unrelated generating chats. The per-session queue already
 * is the serialization boundary, so joining that target queue is both sufficient and stronger:
 * it also waits for an in-flight reconstruction of this exact session before deciding whether
 * there is anything live to flush.
 */
/**
 * Waits until every append already queued for this chat is in events.jsonl, without writing
 * its summary. Event readers need only that: an open chat's summary is read from memory, and
 * meta.json (two disk syncs) stays batched by scheduleMeta. Each of them used to force that
 * write first, so every tool call paid one before ChatGPT got its answer.
 */
async function settleSessionWrites(sessionId: string): Promise<void> {
  let entry = open.get(sessionId);
  if (!entry) {
    const reconstructing = opening.get(sessionId);
    if (reconstructing) entry = await reconstructing;
  }
  if (entry) await entry.queue;
}

async function flushSessionEntry(entry: OpenSession): Promise<void> {
  if (entry.metaTimer) {
    clearTimeout(entry.metaTimer);
    entry.metaTimer = null;
  }
  await enqueueSessionOperation(entry, 'meta flush', async () => {
    await flushPendingMessageWritesNow(entry.summary.id, entry);
    if (entry.metaDirty) await writeMeta(entry);
  }).catch(() => undefined);
}

// ----------------------------------------------------------------- create

export async function createSession(options: {
  /** Reserved by an accepted opening outbox row; never supplied by model tools. */
  reservedId?: string;
  title?: string;
  titleSource?: SessionSummary['titleSource'];
  conversationId?: string | null;
  origin?: SessionOrigin | null;
  provider?: ChatProvider;
  geminiSlotId?: string | null;
  geminiConversationSlots?: Record<string, string>;
  now?: number;
}): Promise<SessionSummary> {
  const createdAt = options.now ?? Date.now();
  const id = options.reservedId ?? `${new Date(createdAt).toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
  assertSessionId(id);
  if (options.reservedId) {
    const existing = await getSession(id);
    if (existing) {
      if (existing.origin?.kind !== 'desktop') throw new Error('Reserved opening session belongs to different work');
      return existing;
    }
  }
  const provider = normalizeChatProvider(options.provider);
  const defaultTitle = provider === 'gemini' ? 'Gemini session' : provider === 'agy' ? 'AGY session' : 'ChatGPT session';
  const summary = emptySummary(id, options.title?.trim() || defaultTitle, options.conversationId ?? null, createdAt);
  summary.provider = provider;
  summary.origin = options.origin ?? null;
  if (options.titleSource) summary.titleSource = options.titleSource;
  if (options.geminiSlotId) summary.geminiSlotId = options.geminiSlotId;
  if (options.geminiConversationSlots && Object.keys(options.geminiConversationSlots).length > 0) {
    summary.geminiConversationSlots = { ...options.geminiConversationSlots };
  }
  if (options.origin?.fromSessionId) {
    const source = await getSession(options.origin.fromSessionId);
    if (source?.projectId) summary.projectId = source.projectId;
  }
  // Invalidate before exposing the in-flight live entry. A cached miss must never hide a
  // session that this process has started creating, even while its first durable write awaits.
  if (summary.conversationId) missingCurrentConversations.delete(summary.conversationId);
  let releaseInit!: () => void;
  const initDone = new Promise<void>((resolve) => {
    releaseInit = resolve;
  });
  const entry: OpenSession = {
    summary,
    nextSeq: 1,
    questionRevision: allocateQuestionRevision(),
    journalStat: null,
    journalStatKnown: false,
    historySeq: 0,
    tail: [],
    tailFrom: 1,
    activityHydrated: true,
    queue: initDone,
    pendingWrites: 1,
    lastAccessedAt: Date.now(),
    hasLegacyInlineOnlyMessages: false,
    messages: new Map(),
    metaDirty: false,
    metaTimer: null
  };
  open.set(id, entry);
  startIdleSessionEvictionTimer();
  try {
    await fs.mkdir(sessionDir(id), { recursive: true });
    await fs.writeFile(path.join(sessionDir(id), 'events.jsonl'), '', { flag: 'a' });
    const initialStat = await statSessionEventsLogStrict(id);
    if (initialStat !== 'error') {
      entry.journalStat = initialStat;
      entry.journalStatKnown = true;
    }
    // A reserved opening can retry after its shard was created but meta publication failed.
    // Never append another object or overwrite already-recorded canonical messages.
    await fs.writeFile(path.join(sessionDir(id), 'messages.json'), '{}', { flag: 'wx' }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    await writeMeta(entry);
    publishAttachmentSummary(entry.summary);
  } catch (error) {
    if (open.get(id) === entry) {
      clearPendingMessageWrites(entry);
      open.delete(id);
      latestQuestionCache.delete(id);
      if (open.size === 0) stopIdleSessionEvictionTimer();
    }
    throw error;
  } finally {
    entry.pendingWrites = Math.max(0, entry.pendingWrites - 1);
    entry.lastAccessedAt = Date.now();
    releaseInit();
  }
  return {
    ...summary,
    ...(summary.geminiConversationSlots ? { geminiConversationSlots: { ...summary.geminiConversationSlots } } : {})
  };
}

// ----------------------------------------------------------------- append

/**
 * Reads the highest seq already on disk, so a restart never reuses a number.
 *
 * Only an absent journal is zero. A journal that exists but cannot be read right now — a
 * Windows share lock from a virus scanner or a backup agent, EMFILE during the 64-wide catalog
 * sweep, an unplugged volume — used to be reported as zero as well, and zero is not a neutral
 * answer here: `readDurableSnapshot()` stamps an empty projection over a session whose history
 * it believes is missing, and the next append then restarts at sequence 1 on top of a journal
 * that already holds thousands of lines. A transient read error must fail the read instead of
 * fabricating the one value that destroys the session it was asked about.
 */
async function lastSeqOnDisk(id: string): Promise<number> {
  const file = path.join(sessionDir(id), 'events.jsonl');
  let size: number;
  try {
    size = (await fs.stat(file)).size;
  } catch (error) {
    // ENOTDIR is absence too: something with a session-shaped name is sitting in the history
    // folder and is not a folder, so there is no journal under it and never was. Only a path
    // that exists and will not be read is a read failure.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0;
    throw error;
  }
  // One valid event line may be almost MAX_LINE_BYTES and a crash can leave another
  // almost-full torn line after it. Probe the last 16 KiB first (skipping line 0 when
  // mid-file so a partial leading line is never misparsed); only fall back to the full
  // 2 * MAX_LINE_BYTES window if no complete valid line sits in the tail probe.
  if (size === 0) return 0;
  const FAST_TAIL_PROBE_BYTES = 16 * 1024;
  const fullFrom = Math.max(0, size - (MAX_LINE_BYTES * 2 + 2));
  const probeFrom = Math.max(fullFrom, size - FAST_TAIL_PROBE_BYTES);
  const handle = await fs.open(file, 'r');
  const parseLastSeq = async (fromOffset: number): Promise<number | null> => {
    const buffer = Buffer.alloc(size - fromOffset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, fromOffset);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    const firstCompleteIndex = fromOffset > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= firstCompleteIndex; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as SessionEvent;
        if (typeof parsed.seq === 'number') return parsed.seq;
      } catch {
        // A torn final line is expected after a crash; keep looking backwards.
      }
    }
    return null;
  };
  try {
    const fast = await parseLastSeq(probeFrom);
    if (fast !== null) return fast;
    if (probeFrom > fullFrom) {
      const full = await parseLastSeq(fullFrom);
      if (full !== null) return full;
    }
  } finally {
    await handle.close();
  }
  // The file is there and holds no parseable line: a torn first write, and genuinely empty.
  return 0;
}

/**
 * Closes off a torn last line before anything is appended after it.
 *
 * A crash mid-append leaves a line with no newline. Appending straight onto it would
 * glue a perfectly good new event onto the wreckage and lose that one too, so the
 * damage is sealed with a newline first: one event lost, which is the promise.
 */
async function sealTornTail(id: string): Promise<void> {
  const file = path.join(sessionDir(id), 'events.jsonl');
  try {
    const stat = await fs.stat(file);
    if (stat.size === 0) return;
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(1);
      await handle.read(buffer, 0, 1, stat.size - 1);
      if (buffer[0] === 0x0a) return;
    } finally {
      await handle.close();
    }
    await fs.appendFile(file, '\n', 'utf8');
    logWarn(`session ${id}: sealed an unterminated final line before appending`);
  } catch {
    // No file yet, or unreadable: the append will recreate it.
  }
}

/** Canonical message snapshot file. Unknown/legacy shapes are ignored, never guessed. */
async function readCanonicalMessages(
  id: string,
  aliasesCollapsed?: () => void,
  options?: { onShardError?: () => void; skipLegacyJson?: boolean }
): Promise<Map<string, CanonicalEvent>> {
  const out = new Map<string, CanonicalEvent>();
  if (!options?.skipLegacyJson) {
    try {
      const raw = await fs.readFile(path.join(sessionDir(id), 'messages.json'), 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
      for (const [key, value] of Object.entries(parsed)) {
        if (!value || typeof value !== 'object') continue;
        const event = value as CanonicalEvent;
        if ((event.kind !== 'user_message' && event.kind !== 'assistant_message' && event.kind !== 'native_image' && event.kind !== 'tool_call') || typeof event.seq !== 'number') continue;
        const expected = messageKey(event);
        if (!expected || expected !== key) continue;
        out.set(key, event);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        options?.onShardError?.();
        logWarn(`session ${id}: canonical message file unreadable; legacy event log remains available`);
      }
    }
  }
  // Incremental shards overlay the legacy whole-map snapshot. This makes migration lazy:
  // the first post-upgrade revision writes only its own logical message, while untouched
  // history remains readable from messages.json.
  const shards = path.join(sessionDir(id), 'messages');
  try {
    const names = (await fs.readdir(shards)).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
    // Reading thousands of tiny shards serially made the one-time correlation migration spend
    // tens of seconds in Windows filesystem latency. Bounded parallel reads overlap that latency
    // without opening every shard file at once or changing validation/publication order.
    for (let offset = 0; offset < names.length; offset += CANONICAL_SHARD_READ_CONCURRENCY) {
      const batch = await Promise.all(names.slice(offset, offset + CANONICAL_SHARD_READ_CONCURRENCY).map(async name => {
        try {
          const raw = await fs.readFile(path.join(shards, name), 'utf8');
          if (Buffer.byteLength(raw, 'utf8') > MAX_CANONICAL_MESSAGE_BYTES) {
            options?.onShardError?.();
            return null;
          }
          const event = JSON.parse(raw) as CanonicalEvent;
          const key = messageKey(event);
          if (!key) {
            options?.onShardError?.();
            return null;
          }
          const expectedName = `${createHash('sha256').update(key).digest('hex')}.json`;
          if (expectedName !== name) {
            options?.onShardError?.();
            return null;
          }
          return [key, event] as const;
        } catch {
          options?.onShardError?.();
          logWarn(`session ${id}: ignored unreadable canonical message shard ${name}`);
          return null;
        }
      }));
      for (const entry of batch) {
        if (entry) out.set(entry[0], entry[1]);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      options?.onShardError?.();
      logWarn(`session ${id}: canonical message shards unreadable`);
    }
  }
  // Older builds persisted reload timestamp aliases as separate shards. Project
  // those exact provider UUIDs as one message without deleting forensic history.
  // First observation owns chronology; the latest terminal revision owns content.
  const providers = new Map<string, Array<[string, Extract<MessageEvent, { kind: 'assistant_message' }>]>>();
  for (const [key, event] of [...out].sort(([, a], [, b]) => (a.origin ?? a.seq) - (b.origin ?? b.seq))) {
    if (event.kind !== 'assistant_message' || !event.providerMessageId) continue;
    const group = providers.get(event.providerMessageId) ?? [];
    group.push([key, event]);
    providers.set(event.providerMessageId, group);
  }
  for (const group of providers.values()) {
    if (group.length < 2) continue;
    aliasesCollapsed?.();
    const [firstKey, first] = group[0]!;
    // Keep the winning content's own seq intact until selection finishes: a later
    // streaming alias advances the read cursor but must not outrank a terminal revision.
    let latest = first, seq = first.seq;
    for (const [key, event] of group) {
      const latestFinal = latest.final === true || latest.state === 'final';
      const eventFinal = event.final === true || event.state === 'final';
      if (latestFinal !== eventFinal ? eventFinal : event.seq > latest.seq) latest = event;
      seq = Math.max(seq, event.seq);
      out.delete(key);
    }
    const knownSettlements = group.map(([, event]) => settledPositionOf(event)).filter((at): at is number => at !== undefined);
    const firstTerminal = group.find(([, event]) => event.final === true || event.state === 'final')?.[1];
    const firstSettlement = settledPositionOf(first);
    const settledAtSeq = firstSettlement !== undefined ? Math.min(...knownSettlements)
      : first.final === false && first.state !== 'final'
        ? knownSettlements.length ? Math.min(...knownSettlements) : firstTerminal ? positionOf(firstTerminal) : undefined
        : undefined;
    out.set(firstKey, { ...latest, messageId: first.messageId, origin: first.origin ?? first.seq, settledAtSeq,
      time: first.time, seq, turnId: group.find(([, event]) => event.turnId)?.[1].turnId,
      ...(group.some(([, event]) => event.goalEligible === true) ? { goalEligible: true } : {}) });
  }
  for (const [key, event] of out) {
    if (event.kind !== 'user_message' || !event.replaces || !event.parentId || event.replacesConfirmed === true) continue;
    const replaced = out.get(`user_message\u0000${event.replaces}`);
    const parent = out.get(`assistant_message\u0000${event.parentId}`) ?? out.get(providers.get(event.parentId)?.[0]?.[0] ?? '');
    if (replaced?.kind === 'user_message' && parent?.kind === 'assistant_message' &&
        (parent.final === true || parent.state === 'final')) {
      const parentSettledAt = settledPositionOf(parent);
      if (parentSettledAt !== undefined && parentSettledAt > positionOf(replaced) && parentSettledAt < positionOf(event)) {
        const { replaces: _replaces, ...clean } = event;
        out.set(key, clean);
      }
    }
  }
  return out;
}

async function writeCanonicalMessage(id: string, key: string, event: CanonicalEvent): Promise<void> {
  const payload = Buffer.from(JSON.stringify(event), 'utf8');
  if (payload.byteLength > MAX_CANONICAL_MESSAGE_BYTES) {
    throw new Error('Canonical message is too large');
  }
  const dir = path.join(sessionDir(id), 'messages');
  const live = open.get(id);
  const ensureDir = async (): Promise<void> => {
    if (live?.messagesDirReady) return;
    await fs.mkdir(dir, { recursive: true });
    if (live) live.messagesDirReady = true;
  };
  const name = `${createHash('sha256').update(key).digest('hex')}.json`;
  const target = path.join(dir, name);
  const writeOnce = async (): Promise<void> => {
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      await fs.writeFile(tmp, payload);
      await fs.rename(tmp, target);
      renamed = true;
    } finally {
      if (!renamed) await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  };
  await ensureDir();
  try {
    await writeOnce();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && live?.messagesDirReady) {
      live.messagesDirReady = false;
      await ensureDir();
      await writeOnce();
      return;
    }
    throw error;
  }
}

function cancelPendingMessageWrite(entry: OpenSession, key: string): void {
  const pending = entry.pendingMessageWrites;
  if (!pending) return;
  const existing = pending.get(key);
  if (!existing) return;
  clearTimeout(existing.timer);
  pending.delete(key);
}

function clearPendingMessageWrites(entry: OpenSession): void {
  const pending = entry.pendingMessageWrites;
  if (!pending || pending.size === 0) return;
  for (const slot of pending.values()) clearTimeout(slot.timer);
  pending.clear();
}

function scheduleCanonicalMessageWrite(
  sessionId: string,
  entry: OpenSession,
  key: string,
  event: CanonicalEvent
): void {
  let pending = entry.pendingMessageWrites;
  if (!pending) {
    pending = new Map();
    entry.pendingMessageWrites = pending;
  }
  const existing = pending.get(key);
  if (existing) {
    existing.event = event;
    return;
  }
  const slot: { event: CanonicalEvent; timer: NodeJS.Timeout } = {
    event,
    timer: null as unknown as NodeJS.Timeout
  };
  slot.timer = setTimeout(() => {
    const currentSlot = entry.pendingMessageWrites?.get(key);
    if (currentSlot !== slot) return;
    entry.pendingMessageWrites!.delete(key);
    if (open.get(sessionId) !== entry) return;
    void enqueueSessionOperation(entry, 'canonical message flush', async () => {
      const liveEvent = entry.messages.get(key);
      if (!liveEvent || liveEvent.seq > slot.event.seq) return;
      await writeCanonicalMessage(sessionId, key, slot.event);
    });
  }, STREAMING_MESSAGE_WRITE_DEBOUNCE_MS);
  slot.timer.unref?.();
  pending.set(key, slot);
}

/** Must be invoked inside an already-serialized `entry.queue` operation. */
async function flushPendingMessageWritesNow(sessionId: string, entry: OpenSession): Promise<void> {
  const pending = entry.pendingMessageWrites;
  if (!pending || pending.size === 0) return;
  const items = [...pending.entries()];
  pending.clear();
  for (const [, slot] of items) clearTimeout(slot.timer);
  for (const [key, slot] of items) {
    const liveEvent = entry.messages.get(key);
    if (!liveEvent || liveEvent.seq > slot.event.seq) continue;
    await writeCanonicalMessage(sessionId, key, slot.event);
  }
}

/** Synchronous trigger for `evictIdleOpenSessions`: cancels timers and queues immediate shard flush. */
function flushPendingMessageWritesSoon(sessionId: string, entry: OpenSession): void {
  const pending = entry.pendingMessageWrites;
  if (!pending || pending.size === 0) return;
  const items = [...pending.entries()];
  pending.clear();
  for (const [, slot] of items) clearTimeout(slot.timer);
  void enqueueSessionOperation(entry, 'canonical message flush', async () => {
    for (const [key, slot] of items) {
      const liveEvent = entry.messages.get(key);
      if (!liveEvent || liveEvent.seq > slot.event.seq) continue;
      await writeCanonicalMessage(sessionId, key, slot.event);
    }
  });
}

/**
 * Explicit slow-path reconstruction from the durable journal plus canonical message shards.
 *
 * A stale metadata checkpoint cannot be patched incrementally for canonical revisions: the
 * shard contains only the newest body, so the token weight of the superseded revision is gone.
 * Rebuild the history-derived projection exactly, then preserve metadata-only facts (title,
 * attachment lineage, compaction latch, close state) from the last valid checkpoint.
 */
async function rebuildSummaryFromHistory(
  id: string,
  messages: Map<string, CanonicalEvent>,
  checkpoint: SessionSummary | null,
  historySeq: number,
  preserveAttachmentTurn = false,
  migrateTokenEstimate = false,
  onStats?: (stats: { inlineJournalMessages: boolean; eventsSize: number }) => void
): Promise<SessionSummary> {
  const rebuilt = emptySummary(id, 'Recovered session', null);
  let sawProjected = false;
  let sawInlineJournalMessage = false;
  let scannedJournalBytes = 0;
  let historicalReturnReduction = 0;
  // Canonical shards are applied after the journal for token accounting. Response identity
  // instead follows original authored order; retain only the small identity fields here.
  const identities: Chronological[] = [];
  const endedTurns = new Set<string>();
  const finishAssistants: Array<{
    event: Chronological;
    workSeq: number;
    finishTurnId: string;
    activeTurnId: string | null;
    lastTurnOutcome: SessionSummary['lastTurnOutcome'];
    endedAtReplay: boolean;
  }> = [];
  const trackFinishAssistant = (event: SessionEvent): void => {
    if (event.kind === 'turn_end' && event.turnId) endedTurns.add(event.turnId);
    else if (event.kind === 'turn_start' && event.turnId) endedTurns.delete(event.turnId);
    else if (event.kind === 'assistant_message' && rebuilt.finishTurn) {
      finishAssistants.push({
        event: {
          seq: event.seq,
          origin: event.origin,
          time: event.time,
          kind: event.kind,
          turnId: event.turnId,
          final: event.final,
          state: event.state,
          contentSeq: event.contentSeq,
          settledAtSeq: event.settledAtSeq
        },
        workSeq: workSequence(event),
        finishTurnId: rebuilt.finishTurn.turnId,
        activeTurnId: rebuilt.activeTurnId ?? null,
        lastTurnOutcome: rebuilt.lastTurnOutcome,
        endedAtReplay: event.turnId ? endedTurns.has(event.turnId) : false
      });
    }
  };
  const collectIdentity = (event: SessionEvent): void => {
    if (!['user_message', 'turn_start', 'turn_end', 'tool_call'].includes(event.kind)) return;
    identities.push({ seq: event.seq, origin: positionOf(event), time: event.time, kind: event.kind,
      source: event.source, turnId: event.turnId,
      ...(event.kind === 'user_message' ? { messageId: event.messageId, inputId: event.inputId } : {}),
      ...(event.kind === 'turn_end' && event.continued === true ? { continued: true } : {}),
      ...(event.kind === 'tool_call' ? { call: { requestId: event.call.requestId,
        conversationId: event.call.conversationId, attribution: event.call.attribution } } : {}) });
  };
  let carry = Buffer.alloc(0);
  const handle = await fs.open(path.join(sessionDir(id), 'events.jsonl'), 'r').catch(() => null);
  const accept = (line: Buffer): void => {
    if (line.length === 0 || line.length > MAX_LINE_BYTES) return;
    try {
      const event = JSON.parse(line.toString('utf8')) as SessionEvent;
      if (!event || typeof event.seq !== 'number' || typeof event.kind !== 'string') return;
      // Once a stable website message has a canonical shard, any old append-only snapshot with
      // the same identity is legacy storage for that same logical event, not another event.
      const key = messageKey(event);
      if (key && messages.has(key)) {
        return;
      }
      if (event.kind === 'user_message' || event.kind === 'assistant_message') {
        sawInlineJournalMessage = true;
      }
      if (!sawProjected) {
        rebuilt.startedAt = event.time;
        rebuilt.updatedAt = event.time;
      }
      if (!sawProjected && event.kind === 'session_start') rebuilt.title = event.title || rebuilt.title;
      const eventConversation = 'conversationId' in event && typeof event.conversationId === 'string' ? event.conversationId : null;
      if (eventConversation) {
        rebuilt.conversationId = eventConversation;
        if (!rebuilt.chatIds.includes(eventConversation)) rebuilt.chatIds.push(eventConversation);
      }
      // Rebind already removed old frontends from current context. During estimation
      // migration, their return reductions belong only to the lifetime total.
      if (migrateTokenEstimate && event.kind === 'tool_call' && checkpoint?.conversationId &&
          event.call.conversationId && event.call.conversationId !== checkpoint.conversationId) {
        historicalReturnReduction += Math.max(0, storedTextTokens(event.call.result) - MAX_TOOL_RESULT_TOKENS);
      }
      applyToSummary(rebuilt, event, { skipTurnIdentity: true });
      trackFinishAssistant(event);
      collectIdentity(event);
      sawProjected = true;
    } catch {
      // A torn or corrupt line costs that line, not the complete session projection.
    }
  };
  try {
    if (handle) {
      const chunk = Buffer.alloc(64 * 1024);
      let position = 0;
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        let joined = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
        let start = 0;
        for (;;) {
          const newline = joined.indexOf(0x0a, start);
          if (newline < 0) break;
          accept(joined.subarray(start, newline));
          start = newline + 1;
        }
        carry = joined.subarray(start);
        if (carry.length > MAX_LINE_BYTES) carry = Buffer.alloc(0);
      }
      scannedJournalBytes = position;
      accept(carry);
    }
  } finally {
    await handle?.close().catch(() => undefined);
  }
  for (const message of [...messages.values()].sort((left, right) => left.seq - right.seq)) {
    if (!sawProjected) {
      rebuilt.startedAt = message.time;
      rebuilt.updatedAt = message.time;
    }
    applyToSummary(rebuilt, message, { skipTurnIdentity: true });
    trackFinishAssistant(message);
    collectIdentity(message);
    sawProjected = true;
  }
  if (!sawProjected) {
    throw new Error(`Session ${id} has no recoverable metadata or history`);
  }

  rebuilt.timelineTurns = {}; rebuilt.requestTurns = {}; rebuilt.nativeQuestion = null;
  for (const event of identities.sort((a, b) => positionOf(a) - positionOf(b))) applyTurnIdentity(rebuilt, event, true);
  if (rebuilt.finishTurn && finishAssistants.length > 0) {
    const orderedTurns = Object.entries(rebuilt.timelineTurns).sort(([, a], [, b]) => a.origin - b.origin);
    for (const item of finishAssistants) {
      if (item.finishTurnId !== rebuilt.finishTurn.turnId) continue;
      const resolvedTurn = effectiveFinalTurnId(rebuilt.timelineTurns, item.event, orderedTurns);
      if (resolvedTurn && resolvedTurn !== rebuilt.finishTurn.turnId) continue;
      const isPartial = item.event.final !== true && item.event.state !== 'final';
      const ended = resolvedTurn
        ? (resolvedTurn === item.event.turnId ? item.endedAtReplay : rebuilt.timelineTurns[resolvedTurn]?.endOrigin !== undefined)
        : false;
      if (isPartial && resolvedTurn && item.activeTurnId !== resolvedTurn && ended &&
          (item.lastTurnOutcome === 'completed' || item.lastTurnOutcome === 'stopped')) continue;
      if (item.workSeq > rebuilt.finishTurn.workSeq) {
        rebuilt.finishTurn = { ...rebuilt.finishTurn, workSeq: item.workSeq };
      }
    }
  }

  const summary = checkpoint
    ? {
        ...checkpoint,
        updatedAt: Math.max(checkpoint.updatedAt, rebuilt.updatedAt),
        events: rebuilt.events,
        timelineTurns: rebuilt.timelineTurns,
        requestTurns: rebuilt.requestTurns,
        nativeQuestion: rebuilt.nativeQuestion,
        userMessages: rebuilt.userMessages,
        toolCalls: rebuilt.toolCalls,
        provisionalToolCalls: rebuilt.provisionalToolCalls ?? 0,
        providerSessionToolCalls: rebuilt.providerSessionToolCalls ?? 0,
        lastToolCallAt: rebuilt.lastToolCallAt,
        lastToolActivity: rebuilt.lastToolActivity,
        lastAssistantFinalAt: rebuilt.lastAssistantFinalAt,
        lastAnswerLine: rebuilt.lastAnswerLine,
        approvalWaitingAt: rebuilt.approvalWaitingAt,
        lastTurnEndAt: rebuilt.lastTurnEndAt,
        lastFinishReportAt: rebuilt.lastFinishReportAt,
        processExitNonzero: rebuilt.processExitNonzero,
        toolRejected: rebuilt.toolRejected,
        toolInternalErrors: rebuilt.toolInternalErrors,
        errors: rebuilt.errors,
        estimatedTokens: rebuilt.estimatedTokens,
        // `contextTokens` may have been reset by a durable rebind, which is metadata-only and
        // therefore cannot be reconstructed from the event log. Every history mutation changes
        // lifetime/context token totals by the same delta, so applying the rebuilt lifetime delta
        // to the checkpoint preserves that reset while still recovering message revisions exactly.
        contextTokens: Math.max(0, checkpoint.contextTokens + (rebuilt.estimatedTokens - checkpoint.estimatedTokens) + historicalReturnReduction),
        lastHandoffId: rebuilt.lastHandoffId,
        lastHandoffAt: rebuilt.lastHandoffAt,
        lastTurnOutcome: rebuilt.lastTurnOutcome,
        activeTurnId: preserveAttachmentTurn ? checkpoint.activeTurnId ?? null : rebuilt.activeTurnId ?? null,
        finishTurn: rebuilt.finishTurn?.conversationId === checkpoint.conversationId ? rebuilt.finishTurn : null,
        agents: [...new Set([...checkpoint.agents, ...rebuilt.agents])]
      }
    : rebuilt;
  await writeSummary(summary, historySeq, undefined, {
    inlineJournalMessages: sawInlineJournalMessage,
    eventsSize: scannedJournalBytes
  });
  onStats?.({ inlineJournalMessages: sawInlineJournalMessage, eventsSize: scannedJournalBytes });
  return summary;
}

/**
 * Reads the durable source of truth without making the session live.
 *
 * `meta.json` is a projection and can legitimately lag the journal or a canonical message
 * shard after a crash. Read-only callers still need the repaired projection, but routing them
 * through `ensureOpen()` would change lifetime semantics: merely viewing old history would put
 * it in `open` and make retention skip it. This helper performs the same high-water recovery
 * while leaving `open` untouched.
 */
async function readDurableSnapshot(id: string): Promise<DurableSessionSnapshot | null> {
  assertSessionId(id);
  const existing = reconciling.get(id);
  if (existing) return existing;
  const work = (async () => {
    let aliasesCollapsed = false;
    const messages = await readCanonicalMessages(id, () => { aliasesCollapsed = true; });
    let messageSeq = 0;
    for (const event of messages.values()) messageSeq = Math.max(messageSeq, event.seq);
    const journalSeq = await lastSeqOnDisk(id);
    const historySeq = Math.max(journalSeq, messageSeq);
    const checkpoint = await readMetaCheckpoint(id, historySeq);
    const titleRepaired = checkpoint ? refreshUserTitle(checkpoint.summary, messages.values()) : false;

    // A pre-taxonomy checkpoint can have a current watermark but stale outcome classification.
    if (
      checkpoint?.historySeq === historySeq &&
      checkpoint.tokenEstimateCurrent &&
      (!aliasesCollapsed || checkpoint.canonicalProjectionCurrent) &&
      !checkpoint.outcomeCountersMissing &&
      !checkpoint.activityBoundaryMissing &&
      !checkpoint.workerLineMissing &&
      checkpoint.summary.timelineTurns !== undefined &&
      checkpoint.summary.requestTurns !== undefined &&
      checkpoint.summary.nativeQuestion !== undefined &&
      checkpoint.summary.finishTurn !== undefined
    ) {
      let inlineJournalMessages = checkpoint.inlineJournalMessages;
      let eventsSize = checkpoint.eventsSize;
      if (inlineJournalMessages === false) {
        const eventsStat = await statSessionEventsLogStrict(id);
        if (
          eventsStat === null ||
          eventsStat === 'error' ||
          eventsSize === null ||
          eventsStat.size !== eventsSize
        ) {
          inlineJournalMessages = null;
          eventsSize = null;
        }
      }
      // A successful no-op migration is still a completed migration. Without this stamp,
      // every launch rereads all old transcripts that happened to contain no aliases.
      const migrated = !checkpoint.canonicalProjectionCurrent || titleRepaired;
      if (migrated) await writeSummary(checkpoint.summary, historySeq, undefined, {
        inlineJournalMessages,
        eventsSize
      });
      return {
        summary: checkpoint.summary,
        messages,
        historySeq,
        reconciled: migrated,
        inlineJournalMessages
      };
    }
    if (checkpoint && historySeq === 0) {
      // Nothing to replay: stamp the empty legacy projection in place.
      const summary = {
        ...checkpoint.summary,
        ...(checkpoint.outcomeCountersMissing ? { errors: 0 } : {}),
        timelineTurns: {},
        nativeQuestion: null,
        requestTurns: {},
        lastToolCallAt: null,
        lastAssistantFinalAt: null,
        lastTurnEndAt: null,
        lastFinishReportAt: null,
        finishTurn: null
      };
      await writeSummary(summary, 0, undefined, { inlineJournalMessages: false, eventsSize: 0 });
      return { summary, messages, historySeq: 0, reconciled: true, inlineJournalMessages: false };
    }
    if (!checkpoint && historySeq === 0) return null;

    let rebuiltInlineMessages: boolean | null = null;
    const summary = await rebuildSummaryFromHistory(
      id,
      messages,
      checkpoint?.summary ?? null,
      historySeq,
      checkpoint?.historySeq === historySeq,
      !!checkpoint && !checkpoint.tokenEstimateCurrent,
      (stats) => { rebuiltInlineMessages = stats.inlineJournalMessages; }
    );
    // New derived fields and estimate versions deliberately replay old history after an
    // update. That is a migration, not evidence of damaged history. A known stale watermark
    // or missing checkpoint still needs a recovery warning, even during an upgrade.
    // Report success only after the rebuilt checkpoint has actually reached disk.
    if (checkpoint && (checkpoint.historySeq === null || checkpoint.historySeq === historySeq)) {
      logInfo(`session ${id}: upgraded metadata from durable history (normal version migration)`);
    } else {
      logWarn(`session ${id}: rebuilt metadata from durable event/message history (${checkpoint ? 'history checkpoint out of date' : 'metadata checkpoint unavailable'})`);
    }
    return { summary, messages, historySeq, reconciled: true, inlineJournalMessages: rebuiltInlineMessages };
  })();
  reconciling.set(id, work);
  try {
    return await work;
  } finally {
    if (reconciling.get(id) === work) reconciling.delete(id);
  }
}

async function readAuthoritativeSummaryWithMessages(
  id: string
): Promise<{ summary: SessionSummary; messages: Map<string, CanonicalEvent> | null } | null> {
  assertSessionId(id);
  const live = open.get(id);
  if (live) return { summary: live.summary, messages: live.messages };
  const becomingLive = opening.get(id);
  if (becomingLive) {
    const opened = await becomingLive;
    return { summary: opened.summary, messages: opened.messages };
  }
  if (!reconciling.has(id)) {
    const fresh = await tryReadFreshCatalogSummary(id);
    const nowOpen = open.get(id);
    if (nowOpen) return { summary: { ...nowOpen.summary }, messages: nowOpen.messages };
    if (fresh) {
      const diskLastSeq = await lastSeqOnDisk(id).catch(() => -1);
      const openedDuringSeq = open.get(id);
      if (openedDuringSeq) return { summary: { ...openedDuringSeq.summary }, messages: openedDuringSeq.messages };
      const nowOpening = opening.get(id);
      if (nowOpening) {
        const opened = await nowOpening;
        return { summary: { ...opened.summary }, messages: opened.messages };
      }
      if (diskLastSeq >= 0 && diskLastSeq <= fresh.historySeq && (fresh.hasCanonical || diskLastSeq === fresh.historySeq)) {
        return { summary: fresh.summary, messages: null };
      }
    }
  }
  const snapshot = await readDurableSnapshot(id);
  if (!snapshot) return null;
  // If a process-lifetime catalog already exists, or one is concurrently being built and may
  // already have passed this row, invalidate/update it after a recovery write. The catalog's own
  // build calls readDurableSnapshot directly, so its normal stale-row repairs do not self-loop.
  if (snapshot.reconciled && (attachmentCatalog || attachmentCatalogLoading)) {
    publishAttachmentSummary(snapshot.summary);
  }
  return { summary: snapshot.summary, messages: snapshot.messages };
}

async function readAuthoritativeSummary(id: string): Promise<SessionSummary | null> {
  assertSessionId(id);
  const live = open.get(id);
  if (live) return live.summary;
  return (await readAuthoritativeSummaryWithMessages(id))?.summary ?? null;
}

async function ensureOpen(id: string): Promise<OpenSession> {
  assertSessionId(id);
  const existing = open.get(id);
  if (existing) {
    existing.lastAccessedAt = Date.now();
    return existing;
  }
  const inFlight = opening.get(id);
  if (inFlight) return inFlight;
  const reconstruction = (async () => {
    await sealTornTail(id);
    const snapshot = await readDurableSnapshot(id);
    if (!snapshot) throw new Error(`Session ${id} has no recoverable metadata or history`);
    const entry: OpenSession = {
      summary: snapshot.summary,
      nextSeq: snapshot.historySeq + 1,
      questionRevision: allocateQuestionRevision(),
      journalStat: null,
      journalStatKnown: false,
      historySeq: snapshot.historySeq,
      tail: [],
      tailFrom: snapshot.historySeq + 1,
      activityHydrated: false,
      queue: Promise.resolve(),
      pendingWrites: 0,
      lastAccessedAt: Date.now(),
      hasLegacyInlineOnlyMessages: snapshot.inlineJournalMessages !== false,
      messages: snapshot.messages,
      metaDirty: false,
      metaTimer: null
    };
    open.set(id, entry);
    startIdleSessionEvictionTimer();
    if (snapshot.reconciled && (attachmentCatalog || attachmentCatalogLoading)) {
      publishAttachmentSummary(entry.summary);
    }
    return entry;
  })();
  opening.set(id, reconstruction);
  try {
    return await reconstruction;
  } finally {
    if (opening.get(id) === reconstruction) opening.delete(id);
  }
}

/** A hold-call result or app status is not evidence of new work. */
function noteFinishWork(summary: SessionSummary, event: SessionEvent): void {
  const turnId = event.kind === 'assistant_message' ? effectiveFinalTurnId(summary.timelineTurns, event) : event.turnId;
  if (!summary.finishTurn || (turnId && turnId !== summary.finishTurn.turnId)) return;
  // A progress note of this turn reported after it completed or was stopped is not work, as in
  // readCompletedFinal; a turn whose view failed is reopened by its fresh note, which stays work.
  if (event.kind === 'assistant_message' && event.final !== true && event.state !== 'final' && !!turnId &&
      summary.activeTurnId !== turnId && summary.timelineTurns?.[turnId]?.endOrigin !== undefined &&
      (summary.lastTurnOutcome === 'completed' || summary.lastTurnOutcome === 'stopped')) return;
  const meaningful = event.kind === 'user_message' || event.kind === 'assistant_message' ||
    (event.kind === 'progress' && event.source !== 'app') ||
    (event.kind === 'tool_call' && !['keep_astra_on_forever', 'session_finish'].includes(event.call.tool));
  if (meaningful) summary.finishTurn = { ...summary.finishTurn, workSeq: Math.max(summary.finishTurn.workSeq,
    workSequence(event)) };
}

/** The first line of an answer with its Markdown marks taken off, at most 200 characters, or null. */
export function answerLine(text: string): string | null {
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const raw = nl < 0 ? text.slice(pos) : text.slice(pos, nl);
    pos = nl < 0 ? text.length + 1 : nl + 1;
    // A code fence's marker, on the raw line: stripping inline marks first would turn ``` into `.
    if (/^\s*(?:```|~~~)/.test(raw)) continue;
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
      .replace(/(\*\*|__|\*|_|`)(.+?)\1/g, '$2')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (line && !/^(?:---+|\*\*\*+)$/.test(line)) return line.length > 200 ? `${line.slice(0, 199)}…` : line;
  }
  return null;
}

function sessionAnswerLine(summary: SessionSummary, text: string): string | null {
  return summary.provider === 'gemini' && isGeminiToolRequest(text)
    ? 'Local tool request - final answer pending'
    : answerLine(text);
}

function applyToSummary(summary: SessionSummary, event: SessionEvent, options?: { skipTurnIdentity?: boolean }): void {
  if (!options?.skipTurnIdentity) applyTurnIdentity(summary, event);
  summary.events += 1;
  // Never backwards. A tool call is written once the app knows which chat it belongs to,
  // which can be after the page has already reported the end of the turn it ran in, and
  // the call carries the time it started. Taking that literally would age a session back
  // to before its own last event and drop it down a list sorted by recency.
  summary.updatedAt = Math.max(summary.updatedAt, event.time);
  const tokens = eventTokens(event);
  summary.estimatedTokens += tokens;
  // What the attached chat is carrying. Reset by a compaction rebind; see rebindSession.
  summary.contextTokens += tokens;
  if (event.kind === 'user_message') summary.userMessages += 1;
  if (event.kind === 'tool_call') {
    summary.toolCalls += 1;
    if (event.call.attributionMethod === 'generation') summary.provisionalToolCalls = (summary.provisionalToolCalls ?? 0) + 1;
    if (event.call.providerSessionAnchor) summary.providerSessionToolCalls = (summary.providerSessionToolCalls ?? 0) + 1;
    const priorToolAt = summary.lastToolCallAt ?? 0;
    summary.lastToolCallAt = Math.max(priorToolAt, event.time);
    // Attribution repair can append an older call after newer activity. Keep the projection
    // aligned with lastToolCallAt rather than letting append order make an old action look latest.
    if (event.time >= priorToolAt) {
      const tone = event.call.summary.tone;
      summary.lastToolActivity = {
        kind: event.call.summary.kind,
        title: event.call.summary.title.slice(0, 200),
        // A failed or doubtful step keeps its tool row's color in the worker's dock line (#1831).
        ...(tone === 'bad' || tone === 'warn' ? { tone } : {})
      };
      // A new step means ChatGPT's approval card, if one held the turn, was answered. By time, not by
      // the order events are applied in: a rebuild applies canonical answers after the journal.
      if ((summary.approvalWaitingAt ?? 0) <= event.time) summary.approvalWaitingAt = null;
    }
    if (event.call.endsActivity === true) {
      summary.lastFinishReportAt = Math.max(summary.lastFinishReportAt ?? 0, event.time);
    }
    const outcome = normalizedToolOutcome(event.call);
    if (outcome === 'process_exit_nonzero') summary.processExitNonzero += 1;
    if (outcome === 'tool_rejected') summary.toolRejected += 1;
    if (outcome === 'tool_internal_error') {
      summary.toolInternalErrors += 1;
      summary.errors += 1;
    }
  }
  if (event.kind === 'assistant_message' && (event.final === true || event.state === 'final')) {
    if (event.time >= (summary.lastAssistantFinalAt ?? 0)) {
      summary.lastAnswerLine = sessionAnswerLine(summary, event.message.text);
      if ((summary.approvalWaitingAt ?? 0) <= event.time) summary.approvalWaitingAt = null;
    }
    summary.lastAssistantFinalAt = Math.max(summary.lastAssistantFinalAt ?? 0, event.time);
  }
  if (event.kind === 'progress' && event.progressId?.startsWith(APPROVAL_PROGRESS_PREFIX)) {
    summary.approvalWaitingAt = event.message.text === APPROVAL_WAITING_TEXT ? event.time : null;
  }
  if (event.kind === 'chat_error') summary.errors += 1;
  if (event.kind === 'turn_end') {
    summary.lastTurnOutcome = event.outcome;
    summary.lastTurnEndAt = Math.max(summary.lastTurnEndAt ?? 0, event.time);
  }
  if (event.kind === 'turn_start') {
    summary.activeTurnId = event.turnId ?? `seq-${event.seq}`;
    if (summary.finishTurn?.turnId !== summary.activeTurnId) summary.finishTurn = {
      turnId: summary.activeTurnId, conversationId: summary.conversationId, startedAt: event.time,
      notified: false, released: false, decisionRevision: null, workSeq: 0, decisionSeq: 0, decisionInputRevision: null
    };
  }
  if (event.kind === 'progress' && event.source === 'app' && event.turnId && summary.finishTurn?.turnId === event.turnId) {
    const finish = { ...summary.finishTurn };
    summary.finishTurn = finish;
    // IDs cover already-shipped event rows; new rows additionally carry typed control.
    if (event.progressId === `finish:${event.turnId}` || event.finishControl?.state === 'notified') finish.notified = true;
    const prefix = `finish-goal:${event.turnId}:`;
    const revision = event.finishControl?.state === 'decision' ? event.finishControl.revision
      : event.progressId?.startsWith(prefix) ? event.progressId.slice(prefix.length) : null;
    if (revision && /^[a-f0-9]{64}$/.test(revision) && finish.decisionRevision !== revision) {
      finish.decisionRevision = revision;
      finish.decisionAt = event.time;
      finish.decisionSeq = Number.isSafeInteger(event.finishControl?.workSeq) ? event.finishControl!.workSeq! : event.seq;
      finish.decisionInputRevision = event.finishControl?.inputRevision ?? null;
    } else if (revision === finish.decisionRevision && event.finishControl?.state === 'decision' && Number.isSafeInteger(event.finishControl.workSeq)) {
      finish.decisionSeq = Math.max(finish.decisionSeq, event.finishControl.workSeq!);
    }
    if (event.finishControl) finish.conversationId = event.finishControl.conversationId;
    if (event.finishControl?.state === 'released') finish.released = true;
  }
  if (!options?.skipTurnIdentity || event.kind !== 'assistant_message') noteFinishWork(summary, event);
  if (event.kind === 'turn_end' && (!event.turnId || summary.activeTurnId === event.turnId)) summary.activeTurnId = null;
  if (event.kind === 'handoff') {
    summary.lastHandoffId = event.handoffId;
    summary.lastHandoffAt = event.time;
  }
  if (event.agent && !summary.agents.includes(event.agent)) summary.agents.push(event.agent);
}

/**
 * Whether this chat is over its automatic-compaction line.
 *
 * A level, and deliberately not the edge this used to be. The edge version armed on the
 * below-to-above crossing and then waited for that turn to end cleanly, which had two
 * consequences the design never wanted: a single interrupted turn destroyed the trigger
 * forever (a counter that only grows never crosses the same line twice), and every
 * compaction it did manage to fire landed *after* the model had finished answering — the
 * one moment where a handoff is pointless, because the work it would carry across is
 * already done.
 *
 * So this half of the rule is just "over the line". The other half — that
 * the model is working *right now* — is a fact about the open browser connection rather
 * than about the recording, so it is asked at the point of use, in bridge.ts. That is what
 * keeps a stale 500k chat quiet when it is merely opened: it is over the line all day, and
 * nothing is running in it. The existing continuation transaction is the durable authority
 * once a stopped/settled chat asks for its handoff prompt; pre-barrier refusal owns no durable
 * state and may be attempted by a later generation.
 */
export function automaticCompactionAllowed(summary?: SessionSummary | null): boolean {
  const config = getConfig();
  const selected = summary?.selectedModel;
  // The selected model owns this exemption; Infinite Astra with Sol still compacts.
  return config.compaction.auto &&
    !(selected?.conversationId === summary?.conversationId && isProModel(selected?.model, selected?.reasoningEffort));
}

export function autoCompactionReady(
  summary: SessionSummary | null | undefined,
  /**
   * This chat is demonstrably working right now, so the stored refusal no longer describes it.
   *
   * A refusal is written when an automatic ticket is abandoned before its send, and it is a
   * verdict about the turn that would not take the handoff — held afterwards so a restart cannot
   * refile that same turn. It is read as still standing while no turn is running, which is right
   * for a restart and wrong for a chat whose page has lost its turn while the connector keeps
   * answering tool calls for it. `activeTurnId` is null for that whole stretch, so "no turn is
   * running" is its permanent state and the refusal never lapses — and the level-based rule that
   * is supposed to protect an oversized chat can never fire again.
   *
   * Measured on one machine on 2026-09-21, `compaction.autoTokens` at 400,000: a ticket filed at
   * 417,733 tokens was given up at 16:34, the chat went on working with no turn on its page for
   * the next twenty-two minutes, and nothing could file again. It reached 632,211.
   *
   * Bounded by the ticket rather than by a clock: a filing opens a continuation, and an open
   * continuation is itself a fence against a second one, so the refiling cadence can never be
   * faster than a ticket's own lifetime. A chat that refuses again simply refuses again.
   */
  working = false
): boolean {
  if (!summary) return false;
  const refusal = summary.autoCompactionRefusal;
  // A turn that is running is judged as before: only the refused turn is blocked, and more
  // evidence from it cannot buy a second ticket behind the draft that just rejected the first.
  // The relaxation is for the other branch — no turn at all — which is both "this chat stopped"
  // and "this chat's page lost its turn while it kept working", and only the second should pass.
  if (refusal?.conversationId === summary.conversationId &&
      (summary.activeTurnId ? summary.activeTurnId === refusal.turnId : !working)) return false;
  const config = getConfig().compaction;
  return automaticCompactionAllowed(summary) && config.autoTokens > 0 && summary.contextTokens >= config.autoTokens;
}

/** Persist eligibility before retiring the ticket, so a restart cannot refile the refused turn. */
export async function refuseAutomaticCompactionNow(id: string, conversationId: string, turnId: string | null, ownerCurrent: () => boolean = () => true): Promise<void> {
  const entry = await ensureOpen(id);
  await enqueueSessionOperation(entry, 'automatic compaction refusal', async () => {
    if (!ownerCurrent() || entry.summary.conversationId !== conversationId ||
        (entry.summary.activeTurnId && entry.summary.activeTurnId !== turnId)) return;
    const staged = { ...entry.summary, autoCompactionRefusal: { conversationId, turnId } };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishAttachmentSummary(staged);
  });
}

/**
 * Appends one event and returns it with its assigned sequence number.
 *
 * The sequence number, not the timestamp, defines order: the extension and the MCP
 * server both feed this store and their clocks are the same clock, but events can
 * arrive out of order when the browser batches its observations.
 */
export function appendEvent(sessionId: string, event: NewSessionEvent): Promise<SessionEvent> {
  // Without a conditional guard the shared append cannot return null.
  return appendSessionEvent(sessionId, event) as Promise<SessionEvent>;
}

/** Stop admission must be checked inside the same session serial as the append. */
export function appendEventIfActiveTurn(
  sessionId: string,
  event: NewSessionEvent,
  conversationId: string,
  turnId: string,
  ownerCurrent: () => boolean
): Promise<SessionEvent | null> {
  if (event.kind !== 'turn_end' || event.source !== 'app' || event.outcome !== 'stopped' || event.turnId !== turnId) {
    return Promise.resolve(null);
  }
  return appendSessionEvent(sessionId, event, { conversationId, turnId, ownerCurrent });
}

function appendSessionEvent(
  sessionId: string, event: NewSessionEvent,
  guard?: { conversationId: string; turnId: string; ownerCurrent: () => boolean }
): Promise<SessionEvent | null> {
  // Sequence assignment, durable append and projection update are one serial operation.
  // The previous implementation incremented nextSeq and mutated the summary *before* the
  // append succeeded. A disk failure therefore created a permanent seq gap and could even
  // persist meta.json claiming events/tool calls/tokens that never existed in events.jsonl.
  // Keep the append-only journal authoritative: nothing in memory advances until the line
  // is on disk.
  return withOpenSessionOperation(
    sessionId,
    'append',
    async (entry) => {
      const admittedOwner = (): boolean => !guard || (
        entry.summary.id === sessionId && entry.summary.conversationId === guard.conversationId &&
        entry.summary.activeTurnId === guard.turnId && guard.ownerCurrent()
      );
      if (!admittedOwner()) return null;
      let admitted = event;
      if (event.kind === 'tool_call') {
        const denied = deniedAssetIds(sessionId, event.call.assets);
        admitted = { ...event, call: {
          ...event.call,
          assets: admittedAssets(sessionId, event.call.assets),
          ...(denied.length ? { retiredImageAssetIds: mergedRetiredAssetIds(event.call.retiredImageAssetIds, denied) } : {})
        } };
      } else if (event.kind === 'user_message') {
        const denied = deniedAssetIds(sessionId, event.assets);
        admitted = {
          ...event,
          assets: admittedAssets(sessionId, event.assets),
          ...(denied.length ? { retiredImageAssetIds: mergedRetiredAssetIds(event.retiredImageAssetIds, denied) } : {})
        };
      }
      const full = { ...admitted, seq: entry.nextSeq } as SessionEvent;
      const line = `${JSON.stringify(full)}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (lineBytes > MAX_LINE_BYTES) {
        throw new Error('Session event is too large to store');
      }
      // Flush any debounced streaming canonical message shards BEFORE `turn_end` becomes
      // durable on disk so a crash immediately after `turn_end` can never lose the turn's answer.
      if (admitted.kind === 'turn_end') {
        await flushPendingMessageWritesNow(sessionId, entry);
      }
      // The flush above can yield while the bridge owner is revoked. There is
      // no await between this last admission check and journal invocation.
      if (!admittedOwner()) return null;
      const prevStat: EventsLogStat = entry.journalStatKnown ? entry.journalStat : 'error';
      entry.journalWriting = true;
      entry.journalWriteGen = (entry.journalWriteGen ?? 0) + 1;
      try {
        await fs.appendFile(path.join(sessionDir(sessionId), 'events.jsonl'), line, 'utf8');
      } catch (error) {
        entry.journalStat = null;
        entry.journalStatKnown = false;
        entry.questionRevision = allocateQuestionRevision();
        // Windows/filesystem errors are allowed to be uncertain commits: the write may have
        // reached disk before the promise rejected. Reconcile the authoritative tail before
        // another queued writer is admitted. A complete line is treated as committed; a torn
        // line is sealed and the normal browser/MCP retry may safely reuse that absent seq.
        await sealTornTail(sessionId);
        // A failed reconciliation read must not replace the append error that caused it. Zero
        // is safe here and only here: `Math.max` below cannot lower a sequence, so an unknown
        // tail leaves the counter untouched and rethrows the original failure.
        const durableSeq = await lastSeqOnDisk(sessionId).catch(() => 0);
        if (durableSeq < full.seq) {
          entry.nextSeq = Math.max(entry.nextSeq, durableSeq + 1);
          entry.journalWriting = false;
          throw error;
        }
        logWarn(`session ${sessionId}: append reported an error after sequence ${full.seq} was already durable`);
      }
      const prevTurns = entry.summary.timelineTurns;
      const postStat = await statSessionEventsLogStrict(sessionId);
      const exactAppend =
        entry.journalStatKnown &&
        prevStat !== 'error' && prevStat !== null &&
        postStat !== 'error' && postStat !== null &&
        postStat.dev === prevStat.dev && postStat.ino === prevStat.ino &&
        postStat.size === prevStat.size + lineBytes;
      if (exactAppend) {
        entry.journalStat = postStat;
        entry.journalStatKnown = true;
        recordJournalOffsetCheckpoint(sessionId, postStat.ino, full.seq, prevStat.size);
      } else {
        // An external writer appended/rewrote events.jsonl, or the baseline stat was unknown:
        // never bless a diverged stat as matching `entry.tail`.
        entry.journalStat = null;
        entry.journalStatKnown = false;
        entry.questionRevision = allocateQuestionRevision();
        invalidateJournalOffsetIndex(sessionId);
      }
      if (full.kind === 'user_message' || full.kind === 'assistant_message') {
        entry.hasLegacyInlineOnlyMessages = true;
      }
      entry.nextSeq += 1;
      entry.tail.push(full);
      let evictedUser = false;
      if (entry.tail.length > MAX_EVENT_TAIL) {
        const removed = entry.tail.splice(0, entry.tail.length - MAX_EVENT_TAIL);
        entry.tailFrom = removed[removed.length - 1]!.seq + 1;
        evictedUser = removed.some(event => event.kind === 'user_message');
      }
      entry.journalWriting = false;
      applyToSummary(entry.summary, full);
      if (evictedUser || full.kind === 'user_message' || entry.summary.timelineTurns !== prevTurns) {
        entry.questionRevision = allocateQuestionRevision();
      }
      entry.historySeq = full.seq;
      scheduleMeta(entry);
      return full;
    },
    (entry) => { entry.journalWriting = false; }
  );
}

/**
 * Creates or revises one canonical ChatGPT message by its own stable id.
 *
 * `seq` is the revision/cursor sequence so an incremental reader notices an update. `origin`
 * preserves the sequence/time position where that stable website message first appeared, so
 * revisions cannot move either a user response boundary or assistant prose through later work.
 */
/** True when `next` is complete text that starts with all of `previous` and has more after it. */
function continuesFinalText(previous: StoredText, next: StoredText): boolean {
  return !previous.truncated && !next.truncated && previous.text.length > 0 &&
    next.text.length > previous.text.length && next.text.startsWith(previous.text);
}

type GeminiCopyReceipt = { inputId: string; conversationId: string; authorizedAt: number; wireText: string };
/** A new Send must never revise another question's canonical key. A page may
 * have already observed its new bubble, but only the exact post-authorization
 * observation of the sent wire in this conversation is eligible for enrichment. */
export function compatibleGeminiCopyReceipt(previous: SessionEvent, proof: GeminiCopyReceipt): boolean {
  if (previous.kind !== 'user_message') return false;
  if (previous.inputId) return previous.inputId === proof.inputId && previous.conversationId === proof.conversationId;
  if (previous.source !== 'extension' || previous.conversationId !== proof.conversationId || previous.time < proof.authorizedAt ||
      previous.mcpResult || previous.automatic || previous.authoredText !== undefined || previous.message.truncated) return false;
  const observed = previous.message.text.replace(/\r\n?/g, '\n');
  const wire = proof.wireText.replace(/\r\n?/g, '\n');
  const start = geminiCatalogStart(observed);
  const prefix = start >= 0 ? observed.slice(0, start).trimEnd() : observed;
  return [wire, wire.replace(/\n/g, ''), wire.replace(/\n+/g, '  ')].some(value =>
    start >= 0 ? value.trimEnd() === prefix : value === prefix);
}
type MessageUpsertOptions = { preferTime?: boolean; work?: boolean; replacementOnly?: true; geminiCopyReceipt?: GeminiCopyReceipt; observation?: { time: number; docId?: string; docSeq?: number } };
export type MissingGeminiFinalProof = { questionId: string; questionDigest: string; resultDigest: string };
type MissingGeminiFinalGuard = MissingGeminiFinalProof & { conversationId: string };
type MessageUpsertResult = { event: MessageEvent; changed: boolean; contentChanged: boolean };

/** Derived exclusively from durable confirmed edit receipts. A raw branch
 * archive is still the audit log; this is not a second mutable branch index. */
function hasHistoricalGeminiEdit(rows: Iterable<SessionEvent>): boolean {
  for (const row of rows) if (row.kind === 'user_message' && row.replacesConfirmed && row.geminiEditReceipt?.branchPath !== undefined) return true;
  return false;
}
export async function hasGeminiBranchArchive(sessionId: string): Promise<boolean> {
  const summary = await getSession(sessionId);
  if (summary?.provider !== 'gemini') return false;
  const entry = await ensureOpen(sessionId);
  await settleSessionWrites(sessionId);
  return hasHistoricalGeminiEdit(entry.messages.values());
}
// An observation can be in flight when Main commits Stop. The document may
// not know it yet, and an old native row may even acquire the next turn's
// provisional owner. Check both exact identities before storing any prose.
// Called within the same per-conversation queue as endTurnStoppedByApp.
export async function stoppedGeminiAssistant(
  sessionId: string, conversationId: string, turnId: string | undefined,
  messageId: string, providerMessageId: string | undefined
): Promise<boolean> {
  const entry = await ensureOpen(sessionId);
  await settleSessionWrites(sessionId);
  const summary = entry.summary;
  if (summary.id !== sessionId || summary.provider !== 'gemini' ||
      summary.conversationId !== conversationId || summary.origin?.kind === 'worker' ||
      summary.origin?.kind === 'helper') return false;
  let prior = entry.messages.get(`assistant_message\u0000${messageId}`);
  if (!prior && providerMessageId) {
    // Match the canonical upsert's unique provider-id alias rule.
    for (const row of entry.messages.values()) {
      if (row.kind !== 'assistant_message' || row.providerMessageId !== providerMessageId) continue;
      if (prior) { prior = undefined; break; }
      prior = row;
    }
  }
  const priorTurn = prior?.kind === 'assistant_message' ? prior.turnId : undefined;
  for (const id of new Set([turnId, priorTurn])) {
    if (!id || summary.activeTurnId === id) continue;
    const turn = summary.timelineTurns?.[id];
    // Reopening a stopped request records another turn_start and clears
    // endOrigin. A deliberate continuation follows its own lifecycle.
    if (!turn || turn.endOrigin === undefined || turn.continued) continue;
    const [edge] = await readRecentEventsFromDisk(sessionId, 1, {
      kinds: ['turn_start', 'turn_end'], acceptEvent: e => e.turnId === id
    });
    if (edge?.kind === 'turn_end' && edge.turnId === id && edge.outcome === 'stopped' &&
        edge.agent == null && edge.seq >= turn.endOrigin) return true;
  }
  return false;
}

export async function geminiBranchArchive(sessionId: string): Promise<{ ids: Set<string>; turns: Set<string> } | null> {
  const entry = await ensureOpen(sessionId);
  await settleSessionWrites(sessionId);
  if (entry.summary.provider !== 'gemini' || !hasHistoricalGeminiEdit(entry.messages.values())) return null;
  const rows = [...entry.messages.values()];
  const ids = geminiDisplacedMessageIds(rows), turns = new Set<string>();
  for (const row of rows) if ((row.kind === 'user_message' || row.kind === 'assistant_message') && row.messageId && ids.has(row.messageId) && row.turnId) turns.add(row.turnId);
  for (const [turnId, info] of Object.entries(entry.summary.timelineTurns ?? {})) if (info.questionId && ids.has(info.questionId)) turns.add(turnId);
  return { ids, turns };
}

export function upsertMessageEvent(sessionId: string, event: NewMessageEvent,
  options?: MessageUpsertOptions & { missingFinalRecovery?: never }): Promise<MessageUpsertResult>;
export function upsertMessageEvent(sessionId: string, event: NewMessageEvent,
  options: MessageUpsertOptions & { missingFinalRecovery?: MissingGeminiFinalGuard }): Promise<MessageUpsertResult | null>;
export function upsertMessageEvent(
  sessionId: string,
  event: NewMessageEvent,
  options: MessageUpsertOptions & { missingFinalRecovery?: MissingGeminiFinalGuard } = {}
): Promise<MessageUpsertResult | null> {
  const directKey = messageKey(event as MessageEvent);
  if (!directKey) throw new Error('Canonical message update requires ChatGPT messageId');
  return withOpenSessionOperation(sessionId, 'message upsert', async (entry) => {
      const recovery = options.missingFinalRecovery;
      if (recovery) {
        // Observation-only recovery spends the durable missing-final condition
        // inside this same serialized write operation. A second document or a
        // late stale batch cannot invent another canonical assistant identity.
        if (entry.tailHydration) await entry.tailHydration;
        if (!entry.activityHydrated || !entry.journalStatKnown) {
          await hydrateEntryTail(sessionId, entry, { populateOnUnstable: true });
        }
        const projection = geminiTranscriptProjection(entry, true);
        const missing = projection.missingFinalTurn;
        const question = entry.messages.get(`user_message\u0000${recovery.questionId}`);
        const receipt = projection.geminiTranscriptAnchors?.at(-1);
        if (entry.summary.conversationId !== recovery.conversationId || event.kind !== 'assistant_message' ||
            event.final !== true || event.state !== 'final' || event.message.truncated ||
            !event.message.text.trim() || isGeminiToolRequest(event.message.text) || event.goalEligible === true ||
            !missing || missing.turnId !== event.turnId || missing.questionId !== recovery.questionId ||
            question?.kind !== 'user_message' || question.mcpResult === true ||
            createHash('sha256').update(question.message.text.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim(), 'utf8').digest('hex') !== recovery.questionDigest ||
            receipt?.completedMissingFinal !== true || receipt.resultForTurn !== missing.turnId || receipt.digest !== recovery.resultDigest) return null;
      }
      // Provider create_time can change after a tab reload while the actual message
      // UUID stays identical. Preserve the first canonical anchor on that exact
      // evidence; never collapse distinct authored segments by working-turn tuple
      // or matching text. Legacy observations without a provider UUID keep their key.
      let key = directKey;
      if (!entry.messages.has(directKey) && event.kind === 'assistant_message' && event.providerMessageId) {
        const providerMessageId = event.providerMessageId;
        let matchKey: string | undefined;
        let matchCount = 0;
        for (const [candidateKey, candidate] of entry.messages) {
          if (candidate.kind === 'assistant_message' && candidate.providerMessageId === providerMessageId) {
            matchKey = candidateKey;
            matchCount += 1;
            if (matchCount > 1) break;
          }
        }
        if (matchCount === 1 && matchKey) key = matchKey;
      }
      const candidate = entry.messages.get(key);
      const previous = candidate?.kind === 'tool_call' ? undefined : candidate;
      // A late native scan of a displaced branch is not a revision of current
      // work. Preserve the exact recorded old message, including its original
      // content and provenance. No replay mutates the archived shard.
      if ((previous?.kind === 'user_message' || previous?.kind === 'assistant_message') && event.source === 'extension' && entry.summary.provider === 'gemini' && event.messageId &&
          hasHistoricalGeminiEdit(entry.messages.values()) && geminiDisplacedMessageIds([...entry.messages.values()]).has(event.messageId)) {
        if (recovery) return null;
        return { event: previous, changed: false, contentChanged: false };
      }
      if (options.geminiCopyReceipt && previous && !compatibleGeminiCopyReceipt(previous, options.geminiCopyReceipt)) {
        throw new Error('Gemini copy receipt collides with an existing question');
      }
      // The recorder and outbox have separate serial queues. Spend the exact
      // old branch proof again here, in the canonical shard write itself, so
      // an unrelated observation between ACK validation and publication cannot
      // silently commit a different branch. An already committed exact receipt
      // is publication-idempotent; it must not reapply the old path.
      if (event.kind === 'user_message' && event.geminiEditReceipt?.branchPath !== undefined) {
        const proof = event.geminiEditReceipt, custody = options.geminiCopyReceipt;
        const committed = previous?.kind === 'user_message' && previous.geminiEditReceipt !== undefined;
        if (committed) {
          if (previous.inputId !== event.inputId || !previous.replacesConfirmed ||
              JSON.stringify(previous.geminiEditReceipt) !== JSON.stringify(proof)) throw new Error('Gemini branch receipt already belongs to another edit');
        } else {
          const edit: GeminiNativeEdit = { provider: 'gemini', conversationId: event.conversationId ?? '',
            messageId: proof.replaces, previousAssistantId: proof.previousAssistantId, branchPath: proof.branchPath,
            ...(proof.nativeMessageId ? { nativeMessageId: proof.nativeMessageId } : {}) };
          const rows = [...entry.messages.values()];
          const prior = rows.filter(row => !('messageId' in row) || (row.messageId !== event.messageId && row.messageId !== proof.assistantMessageId));
          const summary = { ...entry.summary, activeTurnId: null, lastTurnOutcome: 'completed' as const };
          const path = geminiActiveBranchRows(prior, summary);
          const newAnswer = rows.find(row => row.kind === 'assistant_message' && row.messageId === proof.assistantMessageId);
          if (!custody || custody.inputId !== event.inputId || custody.conversationId !== edit.conversationId ||
              !event.replacesConfirmed || event.replaces !== proof.replaces || !validGeminiEditReceipt(edit, event.messageId, proof) ||
              !path || !geminiNativeEditSource(prior, summary, edit) ||
              (previous && (previous.kind !== 'user_message' || previous.turnId !== proof.turnId)) ||
              (newAnswer && (newAnswer.kind !== 'assistant_message' || newAnswer.time < custody.authorizedAt ||
                !geminiNativeAnswerOwnsQuestion(newAnswer, event.messageId!, entry.summary, false))) ||
              (entry.summary.activeTurnId && entry.summary.timelineTurns?.[entry.summary.activeTurnId]?.questionId !== event.messageId))
            throw new Error('Gemini branch changed before canonical edit publication');
          const priorEnd = Math.max(...path.map(row => row.event.origin ?? row.event.seq));
          if (rows.some(row => (row.kind === 'user_message' || row.kind === 'assistant_message') &&
              (row.messageId === event.messageId || row.messageId === proof.assistantMessageId) &&
              (row.origin ?? row.seq) <= priorEnd)) throw new Error('Gemini branch receipt reused a historical message identity');
        }
      }
      // Confirmation follows a history read. A native revision may have queued since
      // that snapshot; apply only its replacement evidence to the current user row.
      if (options.replacementOnly && previous?.kind === 'user_message' && event.kind === 'user_message') {
        const { seq: _seq, ...current } = previous;
        event = { ...current, replaces: event.replaces, replacesConfirmed: event.replacesConfirmed };
      }
      // A confirmed outbox replay enriches the existing native identity; it is
      // not a new observation of the bubble. Gemini can have added its Prime
      // bootstrap or collapsed transport whitespace after that outbox snapshot.
      // Keep its body, producer and native turn hint; authoredText retains the
      // person's input. Metadata enrichment may still revise an incomplete row.
      if (normalizeChatProvider(entry.summary.provider) === 'gemini' && previous?.kind === 'user_message' &&
          event.kind === 'user_message' && event.source === 'app' && previous.inputId &&
          event.inputId === previous.inputId && previous.inputDelivery === 'confirmed' && event.inputDelivery === 'confirmed' &&
          !previous.message.truncated && !event.messageId?.startsWith('input:')) {
        event = { ...event, message: previous.message, source: previous.source, turnId: previous.turnId ?? event.turnId };
      }
      // A changed provider timestamp caused this alias; it is not a correction of
      // the original anchor. Same-key DOM-to-Fiber timestamp promotion still applies.
      const preferTime = options.preferTime === true && key === directKey;
      if (previous && key !== directKey) event = { ...event, messageId: previous.messageId };
      // Final is terminal for one canonical ChatGPT message. The page can briefly re-report
      // an older streaming DOM snapshot after settling/remounting; accepting that snapshot
      // would turn a completed answer back into a partial one and could replace its text.
      // A snapshot that carries the final text and then more is new writing, not a stale copy: after
      // a Stop that ChatGPT had not obeyed, the page reported the first sentence as final and the
      // same message kept growing (#2097). It stays final (the page called it final), so a delayed
      // shorter snapshot is ignored by the rule below, and only longer text of the same message is taken.
      const continuing =
        previous?.kind === 'assistant_message' && event.kind === 'assistant_message' &&
        (previous.final === true || previous.state === 'final') &&
        event.final !== true && event.state !== 'final' &&
        continuesFinalText(previous.message, event.message);
      if (
        previous?.kind === 'assistant_message' &&
        event.kind === 'assistant_message' &&
        (previous.final === true || previous.state === 'final') &&
        event.final !== true &&
        event.state !== 'final' &&
        !continuing
      ) {
        return { event: previous, changed: false, contentChanged: false };
      }
      // A delayed final that only repeats the start of a longer stored final is a stale replay, not a
      // correction: it would cut an accepted continuation back (CodeRabbit on #2099). Different text still wins.
      if (
        previous?.kind === 'assistant_message' && event.kind === 'assistant_message' &&
        (previous.final === true || previous.state === 'final') &&
        (event.final === true || event.state === 'final') &&
        continuesFinalText(event.message, previous.message)
      ) {
        return { event: previous, changed: false, contentChanged: false };
      }

      // Message bodies can be hundreds of kilobytes. The old path JSON.stringify-compared the
      // same StoredText pair once while preserving rendered HTML and then again while deciding
      // whether the observation changed at all. StoredText has a fixed five-field shape, so a
      // direct comparison is exact and avoids repeated full-string serialisation/allocation on
      // every streaming observation.
      const sameMessage =
        previous?.kind === event.kind && storedTextEqual(previous.message, event.message);
      // Once the durable input has supplied the original document metadata,
      // a sparse native echo cannot replace its provenance or lower its estimate.
      const priorUser = previous?.kind === 'user_message' ? previous : undefined;
      const incomingUser = event.kind === 'user_message' ? event : undefined;
      const priorLong = priorUser?.inputId && priorUser.attachments?.some(file => file.longText) ? priorUser : undefined;
      const incomingLong = incomingUser?.inputId && incomingUser.attachments?.some(file => file.longText) ? incomingUser : undefined;
      const originalLong = priorLong ?? incomingLong;
      const incomingAssets = incomingUser?.assets;

      const nextEvent: NewMessageEvent =
        previous?.kind === 'assistant_message' && event.kind === 'assistant_message'
          ? {
              ...event,
              // The producer already supplied the stable website identity. Keep that exact
              // identity through every revision; a different id is a different logical row.
              messageId: previous.messageId,
              authoredAt: authoredTimeOf(previous) ?? event.authoredAt,
              providerMessageId: event.providerMessageId ?? previous.providerMessageId,
              resolvedModel: event.resolvedModel ?? previous.resolvedModel,
              references: event.references ?? previous.references,
              // `final` is a compatibility mirror of state, not an independent truth.
              state: continuing || event.state === 'final' || event.final === true ? 'final' : 'streaming',
              final: continuing || event.state === 'final' || event.final === true,
              // Goal eligibility is an accepted fact about this stable reply, not a property a
              // later sparse page snapshot may retract. This is what makes a 503/reload replay
              // re-offer the same durable obligation instead of silently dropping it.
              ...(previous.goalEligible === true ? { goalEligible: true } : {}),
              // A sparse re-observation of the same prose must not throw away the richer
              // representation we already captured. If the prose itself changed, omitting
              // HTML deliberately falls back to the new plain text instead of showing stale
              // markup for different content.
              ...(event.renderedHtml === undefined && sameMessage
                ? { renderedHtml: previous.renderedHtml }
                : {})
            }
          : previous?.kind === 'user_message' && event.kind === 'user_message'
            ? { ...event, inputId: event.inputId ?? previous.inputId,
                ...(event.mcpResult === true || previous.mcpResult === true ? { mcpResult: true as const } : {}),
                ...(event.scheduled ?? previous.scheduled ? { scheduled: event.scheduled ?? previous.scheduled } : {}),
                ...(event.via ?? previous.via ? { via: event.via ?? previous.via } : {}),
                authoredAt: previous.authoredAt ?? event.authoredAt,
                ...(previous.observedAuthored === true || event.observedAuthored === true ? { observedAuthored: true as const } : {}),
                geminiObservedAlias: previous.geminiObservedAlias ?? event.geminiObservedAlias,
                geminiEditReceipt: previous.geminiEditReceipt ?? event.geminiEditReceipt,
                authoredText: originalLong?.authoredText ?? event.authoredText ?? previous.authoredText,
                wireTokenEstimate: originalLong?.wireTokenEstimate ?? event.wireTokenEstimate ?? previous.wireTokenEstimate,
                reaction: event.reaction === undefined ? previous.reaction : event.reaction,
                // Where it sits in ChatGPT's tree, and which version it replaced, do not change once known.
                parentId: previous.parentId ?? event.parentId,
                replaces: previous.replacesConfirmed === true ? previous.replaces
                  : event.replacesConfirmed === true ? event.replaces : previous.replaces ?? event.replaces,
                ...(previous.replacesConfirmed === true || event.replacesConfirmed === true ? { replacesConfirmed: true as const } : {}),
                automatic: previous.automatic ?? event.automatic,
                ...(previous.conversationId ?? event.conversationId ? { conversationId: previous.conversationId ?? event.conversationId } : {}),
                // App-owned originals/previews retain their outbox identity when the
                // provider later observes different native attachment ids for that send.
                attachments: originalLong?.attachments ?? (previous.inputId ? previous.attachments ?? event.attachments : event.attachments ?? previous.attachments),
                inputDelivery: previous.inputDelivery === 'confirmed' ? 'confirmed' : event.inputDelivery ?? previous.inputDelivery,
                model: event.model ?? previous.model,
                reasoningEffort: event.reasoningEffort ?? previous.reasoningEffort,
                retiredImageAssetIds: mergedRetiredAssetIds(previous.retiredImageAssetIds,
                  deniedAssetIds(sessionId, event.assets ?? previous.assets)),
                assets: admittedAssets(sessionId,
                  retainedAssets(incomingAssets === undefined ? previous.assets :
                    [...incomingAssets, ...(previous.assets ?? []).filter(asset =>
                      asset.mimeType === 'text/plain' && previous.attachments?.some(file => file.longText &&
                        file.longText.sha256.slice(0, 32) + '.txt' === asset.id) &&
                      !incomingAssets.some(incoming => incoming.id === asset.id))], previous.retiredImageAssetIds)) }
            : event.kind === 'user_message'
              ? {
                  ...event,
                  retiredImageAssetIds: mergedRetiredAssetIds(event.retiredImageAssetIds,
                    deniedAssetIds(sessionId, event.assets)),
                  assets: admittedAssets(sessionId, event.assets)
                }
              : event;
      // A canonical assistant message belongs to exactly one generation permanently. Ownership
      // may still be *promoted* from "not known yet" to a durable generation id when the
      // recorder learns it late, but a settled assistant answer may never move to another turn.
      // User messages are different: their page-side turn marker is a boundary hint and can be
      // revised as ChatGPT re-homes the same stable user object, so preserve that existing
      // behaviour instead of freezing it under the first marker we happened to observe.
      //
      // Live 2026-08-21, session `00000019`: ChatGPT re-mounted its stop control for two
      // seconds well after a page load, the extension minted generation `g-11kz85q585v4s-0-1`
      // for it, and the re-observation of the already finished 08:40:34 answer re-filed that
      // answer under a turn that started at 08:45:22. The consequences are not cosmetic — the
      // answer is torn away from the eight tool calls that produced it, so the extension can
      // no longer prove its reconstruction of that turn complete and drops the whole response
      // back to ChatGPT's native rendering, and the desktop timeline draws an empty turn with
      // a five-minute-old message inside it.
      const settledTurnId =
        previous?.kind === 'assistant_message' && nextEvent.kind === 'assistant_message'
          ? previous.turnId ?? nextEvent.turnId ?? undefined
          : nextEvent.turnId ?? undefined;
      if (event.kind === 'assistant_message' && options.observation) {
        const nextObs = options.observation;
        if (previous?.kind === 'assistant_message' && previous.retracted === true) {
          const staleReason =
            staleObservationReason(nextObs, entry.assistantRetractions?.get(key), true) ??
            staleObservationReason(nextObs, entry.assistantProvenance?.get(key), false);
          if (staleReason) {
            logInfo(`session store: ${sessionId} ignored stale observation for retracted assistant message ${event.messageId} (${staleReason})`);
            return { event: previous, changed: false, contentChanged: false };
          }
          entry.assistantRetractions?.delete(key);
        }
        entry.assistantProvenance ??= new Map();
        const priorSeen = entry.assistantProvenance.get(key);
        if (!staleObservationReason(nextObs, priorSeen, false)) {
          entry.assistantProvenance.set(key, nextObs);
        }
      }
      if (
        previous &&
        previous.kind === nextEvent.kind &&
        sameMessage &&
        nextEvent.authoredAt === previous.authoredAt &&
        nextEvent.model === previous.model &&
        nextEvent.reasoningEffort === previous.reasoningEffort &&
        (previous.kind !== 'assistant_message' ||
          (nextEvent.kind === 'assistant_message' &&
            storedTextEqual(previous.renderedHtml, nextEvent.renderedHtml) &&
            previous.state === nextEvent.state &&
            previous.final === nextEvent.final &&
            previous.retracted === nextEvent.retracted &&
            previous.goalEligible === nextEvent.goalEligible &&
            previous.providerMessageId === nextEvent.providerMessageId &&
            previous.resolvedModel === nextEvent.resolvedModel &&
            JSON.stringify(previous.references) === JSON.stringify(nextEvent.references))) &&
        (nextEvent.kind !== 'user_message' || previous.kind !== 'user_message' ||
          (nextEvent.geminiObservedAlias === previous.geminiObservedAlias &&
            JSON.stringify(nextEvent.geminiEditReceipt) === JSON.stringify(previous.geminiEditReceipt))) &&
        (nextEvent.kind !== 'user_message' || previous.kind !== 'user_message' ||
          (nextEvent.observedAuthored === previous.observedAuthored && nextEvent.mcpResult === previous.mcpResult && nextEvent.reaction === previous.reaction && nextEvent.parentId === previous.parentId && nextEvent.replaces === previous.replaces && nextEvent.replacesConfirmed === previous.replacesConfirmed && nextEvent.automatic === previous.automatic && nextEvent.conversationId === previous.conversationId && nextEvent.inputId === previous.inputId && nextEvent.authoredText === previous.authoredText && nextEvent.wireTokenEstimate === previous.wireTokenEstimate && nextEvent.inputDelivery === previous.inputDelivery && JSON.stringify(nextEvent.assets) === JSON.stringify(previous.assets) && JSON.stringify(nextEvent.retiredImageAssetIds) === JSON.stringify(previous.retiredImageAssetIds) && JSON.stringify(nextEvent.attachments) === JSON.stringify(previous.attachments))) &&
        (previous.turnId ?? undefined) === settledTurnId &&
        (nextEvent.agent === undefined || previous.agent === nextEvent.agent) &&
        (!preferTime || previous.time === nextEvent.time)
      ) {
        return { event: previous, changed: false, contentChanged: false };
      }
      const full = {
        ...nextEvent,
        // Cursor revisions publish richer markup/identity without manufacturing work.
        // A reload may reserialize an existing user bubble. Its updated text belongs
        // in history, but only a just-authored observation may revoke its recovery.
        // A new question identity and the first final still advance this work stamp.
        contentSeq: options.work === false &&
          ((nextEvent.kind === 'user_message' && !!previous) || (nextEvent.kind === 'assistant_message' && !nextEvent.final))
          ? previous ? workSequence(previous) : 0
          : sameMessage && previous && (nextEvent.kind !== 'assistant_message' ||
          (previous.kind === 'assistant_message' && (previous.final === true || previous.state === 'final') === nextEvent.final))
          ? workSequence(previous) : entry.nextSeq,
        ...(nextEvent.kind === 'assistant_message' && nextEvent.final
          ? { settledAtSeq: previous?.kind === 'assistant_message'
                ? settledPositionOf(previous) ?? (previous.final === false && previous.state !== 'final' ? entry.nextSeq : undefined)
                : undefined,
              finalContentSeq: sameMessage && previous?.kind === 'assistant_message' &&
                (previous.final === true || previous.state === 'final')
              // Old records do not distinguish a content revision from an HTML update.
              // Keep their first anchor until genuinely new final content is observed.
              ? previous.finalContentSeq ?? previous.origin ?? previous.seq
              : entry.nextSeq,
              finalObservedAt: sameMessage && previous?.kind === 'assistant_message' &&
                (previous.final === true || previous.state === 'final')
                ? previous.finalObservedAt : Date.now() }
          : {}),
        // First appearance is chronology; current seq is delivery cursor/revision.
        // A page-model authored timestamp is stronger than a DOM first-sight timestamp. The
        // recorder opts into that correction explicitly; ordinary revisions still keep the
        // original first-seen time forever.
        time: preferTime ? nextEvent.time : previous?.time ?? nextEvent.time,
        ...(settledTurnId === undefined ? {} : { turnId: settledTurnId }),
        ...(previous?.agent && !nextEvent.agent ? { agent: previous.agent } : {}),
        ...(nextEvent.kind === 'assistant_message' || nextEvent.kind === 'user_message'
          ? { origin: previous?.kind === nextEvent.kind ? previous.origin ?? previous.seq : entry.nextSeq }
          : {}),
        seq: entry.nextSeq
      } as MessageEvent;

      const isStreamingAssistant =
        full.kind === 'assistant_message' && full.state === 'streaming' && !full.final;
      if (isStreamingAssistant) {
        if (Buffer.byteLength(JSON.stringify(full), 'utf8') > MAX_CANONICAL_MESSAGE_BYTES) {
          throw new Error('Canonical message is too large');
        }
        scheduleCanonicalMessageWrite(sessionId, entry, key, full);
      } else {
        cancelPendingMessageWrite(entry, key);
        await writeCanonicalMessage(sessionId, key, full);
      }

      const prevTurns = entry.summary.timelineTurns;
      entry.nextSeq += 1;
      entry.messages.set(key, full);
      if (full.kind === 'user_message') refreshUserTitle(entry.summary, entry.messages.values());
      if (!previous) {
        applyToSummary(entry.summary, full);
      } else {
        // A revision is not another logical event. Only its text/token weight and recency
        // replace what the previous snapshot contributed to the session projection.
        const delta = eventTokens(full) - eventTokens(previous);
        entry.summary.estimatedTokens = Math.max(0, entry.summary.estimatedTokens + delta);
        entry.summary.contextTokens = Math.max(0, entry.summary.contextTokens + delta);
        entry.summary.updatedAt = Math.max(entry.summary.updatedAt, nextEvent.time);
        noteFinishWork(entry.summary, full);
        // The worker dock's answer line follows the newest final answer: when this message becomes final
        // as the newest one, and when its final text grows while the dock still shows it.
        if (full.kind === 'assistant_message' && (full.final === true || full.state === 'final')) {
          const wasFinal = previous.kind === 'assistant_message' && (previous.final === true || previous.state === 'final');
          // Same first line is not same owner: an older message with an identical line must not take over the
          // dock's line from a newer final answer (CodeRabbit on #2099), so it also has to be the newest final.
          let newestFinal = true;
          if (wasFinal) {
            for (const other of entry.messages.values()) {
              if (other !== full && other.kind === 'assistant_message' &&
                  (other.final === true || other.state === 'final') && other.time > full.time) {
                newestFinal = false;
                break;
              }
            }
          }
          const showsThis = wasFinal && newestFinal && previous.kind === 'assistant_message' && entry.summary.lastAnswerLine === sessionAnswerLine(entry.summary, previous.message.text);
          if (wasFinal ? showsThis : nextEvent.time >= (entry.summary.lastAssistantFinalAt ?? 0)) {
            entry.summary.lastAnswerLine = sessionAnswerLine(entry.summary, full.message.text);
          }
        }
        // Only a new final is new work. The same finished answer re-reported after a reload or a
        // branch keeps its boundary, or the sidebar would call a read chat "New response".
        const finalBefore = sameMessage && previous.kind === 'assistant_message' &&
          (previous.final === true || previous.state === 'final');
        if (!finalBefore && full.kind === 'assistant_message' && (full.final === true || full.state === 'final')) {
          entry.summary.lastAssistantFinalAt = Math.max(
            entry.summary.lastAssistantFinalAt ?? 0,
            nextEvent.time
          );
        }
        if (full.agent && !entry.summary.agents.includes(full.agent)) entry.summary.agents.push(full.agent);
      }
      if (full.kind === 'user_message' || entry.summary.timelineTurns !== prevTurns) {
        entry.questionRevision = allocateQuestionRevision();
      }
      entry.historySeq = full.seq;
      scheduleMeta(entry);
      return { event: full, changed: true, contentChanged: !sameMessage };
    });
}

/**
 * Marks unfinalized extension assistant messages of `turnId` as retracted when a complete
 * Fiber snapshot of that turn no longer contains their message id or provider UUID.
 */
export async function retractTurnStreamingMessages(
  sessionId: string,
  turnId: string,
  presentIds: readonly string[],
  evidence?: { observedAt?: number; docId?: string; docSeq?: number; settled?: boolean }
): Promise<number> {
  if (!turnId) return 0;
  const entry = await ensureOpen(sessionId);
  return enqueueSessionOperation(entry, 'retract discarded streaming messages', async () => {
    const turns = entry.summary.timelineTurns;
    const canonicalTurn = responseTurnId(turns, turnId);
    if (turns?.[turnId]?.continued === true || turns?.[canonicalTurn]?.continued === true) return 0;
    const present = new Set(presentIds);
    const updates: Array<[string, Extract<CanonicalEvent, { kind: 'assistant_message' }>]> = [];
    const skipped = { provenance: 0, doc: 0, rev: 0, time: 0 };
    for (const [key, event] of entry.messages) {
      if (event.kind !== 'assistant_message' || event.source !== 'extension' || !event.messageId) continue;
      if (event.turnId !== turnId || event.final === true || event.state === 'final' || event.retracted === true) continue;
      if (present.has(event.messageId) || (event.providerMessageId && present.has(event.providerMessageId))) continue;
      const seen = entry.assistantProvenance?.get(key);
      if (evidence) {
        if (!seen && evidence.settled !== true) { skipped.provenance += 1; continue; }
        const seenTime = seen?.time ?? event.time;
        // An unsettled snapshot cannot retract a draft observed by another document; settled turns or newer snapshots can.
        if (seen?.docId && evidence.docId && seen.docId !== evidence.docId && evidence.settled !== true) { skipped.doc += 1; continue; }
        if (
          seen?.docId && evidence.docId && seen.docId === evidence.docId &&
          seen.docSeq !== undefined && evidence.docSeq !== undefined &&
          evidence.docSeq <= seen.docSeq
        ) { skipped.rev += 1; continue; }
        if (evidence.observedAt !== undefined && Number.isFinite(seenTime) && evidence.observedAt < seenTime) { skipped.time += 1; continue; }
      }
      updates.push([key, event]);
    }
    const skippedTotal = skipped.provenance + skipped.doc + skipped.rev + skipped.time;
    if (skippedTotal > 0) {
      const reasons = [
        skipped.provenance ? `unknown provenance: ${skipped.provenance}` : '',
        skipped.doc ? `other document: ${skipped.doc}` : '',
        skipped.rev ? `stale docSeq: ${skipped.rev}` : '',
        skipped.time ? `older timestamp: ${skipped.time}` : ''
      ].filter(Boolean);
      logInfo(`session store: ${sessionId} skipped retracting ${skippedTotal} discarded streaming message(s) in turn ${turnId} (${reasons.join(', ')})`);
    }
    if (!updates.length) return 0;
    if (evidence) entry.assistantRetractions ??= new Map();
    for (const [key, event] of updates) {
      if (evidence) {
        const seenTime = entry.assistantProvenance?.get(key)?.time ?? event.time;
        entry.assistantRetractions!.set(key, {
          time: Math.max(Number.isFinite(seenTime) ? seenTime : 0, evidence.observedAt ?? 0),
          ...(evidence.docId ? { docId: evidence.docId } : {}),
          ...(evidence.docSeq !== undefined ? { docSeq: evidence.docSeq } : {})
        });
      }
      const removedTokens = eventTokens(event);
      const retracted: CanonicalEvent = {
        ...event,
        retracted: true,
        origin: event.origin ?? event.seq,
        seq: entry.nextSeq
      };
      cancelPendingMessageWrite(entry, key);
      await writeCanonicalMessage(sessionId, key, retracted);
      entry.nextSeq += 1;
      entry.messages.set(key, retracted);
      entry.summary.estimatedTokens = Math.max(0, entry.summary.estimatedTokens - removedTokens);
      entry.summary.contextTokens = Math.max(0, entry.summary.contextTokens - removedTokens);
      entry.historySeq = retracted.seq;
    }
    scheduleMeta(entry);
    return updates.length;
  });
}

/**
 * Creates or enriches one ChatGPT-native generated image by exact provider tuple.
 *
 * Metadata is canonical before preview capture starts. A later asset revision advances the
 * sequence cursor while retaining the first origin/time and never contributes completion,
 * Goal, tool-call, or activity facts. Local turn ownership may strengthen once from unknown;
 * later document-local turn hints are ignored because reload remints them, while a conflicting
 * durable agent owner still fails closed.
 */
export function upsertNativeImageEvent(
  sessionId: string,
  event: NewNativeImageEvent
): Promise<{ event: NativeImageEvent; changed: boolean; accepted: boolean }> {
  const key = messageKey(event);
  if (!key) throw new Error('Canonical native image requires provider message and asset ids');
  return withOpenSessionOperation(sessionId, 'native image upsert', async (entry) => {
      const candidate = entry.messages.get(key);
      const previous = candidate?.kind === 'native_image' ? candidate : undefined;
      if (candidate && !previous) throw new Error('Canonical native image identity collision');
      if (
        previous &&
        (previous.providerRole !== event.providerRole ||
          (previous.agent && event.agent && previous.agent !== event.agent))
      ) return { event: previous, changed: false, accepted: false };
      // Explicit image-storage cleanup is a durable decision for this exact provider tuple.
      // A later tab reload may rediscover and re-encode the same native image; accepting it
      // would silently refill storage immediately after the user cleared it.
      if (previous?.previewError === 'removed' && !previous.asset) {
        return { event: previous, changed: false, accepted: false };
      }

      const incomingAsset = event.asset ? admittedAssets(sessionId, [event.asset])?.[0] : undefined;
      const staleAsset = Boolean(event.asset && !incomingAsset);
      const asset = previous?.asset ?? incomingAsset;
      const quotaError = [event.previewError, previous?.previewError].find(
        (code): code is 'quota' | 'session_quota' => code === 'quota' || code === 'session_quota'
      );
      const previewError = staleAsset
        ? 'removed'
        : quotaError && !asset
          ? quotaError
          : event.previewError ?? previous?.previewError;
      const previewStatus = asset
        ? 'available'
        : previewError
          ? 'unavailable'
          : event.previewStatus;
      const next: NewNativeImageEvent = {
        ...event,
        time: previous?.time ?? event.time,
        ...(previous?.turnId ? { turnId: previous.turnId } : event.turnId ? { turnId: event.turnId } : {}),
        ...(previous?.agent && !event.agent ? { agent: previous.agent } : {}),
        providerChannel: previous?.providerChannel ?? event.providerChannel,
        providerStatus: previous?.providerStatus === 'finished_successfully'
          ? previous.providerStatus : event.providerStatus ?? previous?.providerStatus,
        width: previous?.width ?? event.width,
        height: previous?.height ?? event.height,
        asset: undefined,
        previewStatus,
        previewError,
        ...(asset ? {
          asset,
          previewStatus: 'available',
          previewWidth: previous?.previewWidth ?? event.previewWidth,
          previewHeight: previous?.previewHeight ?? event.previewHeight,
          previewError: undefined
        } : {})
      };
      if (previous) {
        const unchanged =
          previous.turnId === next.turnId && previous.agent === next.agent &&
          previous.providerChannel === next.providerChannel && previous.providerStatus === next.providerStatus &&
          previous.width === next.width && previous.height === next.height &&
          previous.previewWidth === next.previewWidth && previous.previewHeight === next.previewHeight &&
          previous.previewStatus === next.previewStatus && previous.previewError === next.previewError &&
          previous.asset?.id === next.asset?.id && previous.asset?.mimeType === next.asset?.mimeType &&
          previous.asset?.bytes === next.asset?.bytes;
        if (unchanged) return { event: previous, changed: false, accepted: true };
      }
      const full: NativeImageEvent = {
        ...next,
        origin: previous?.origin ?? previous?.seq ?? entry.nextSeq,
        seq: entry.nextSeq
      };
      await writeCanonicalMessage(sessionId, key, full);
      entry.messages.set(key, full);
      entry.nextSeq += 1;
      entry.historySeq = full.seq;
      if (!previous) applyToSummary(entry.summary, full);
      scheduleMeta(entry);
      return { event: full, changed: true, accepted: true };
    });
}

function retainedAssets(assets: readonly AssetRef[] | undefined, retired: readonly string[] | undefined): AssetRef[] | undefined {
  if (!assets) return undefined;
  if (!retired?.length) return [...assets];
  const denied = new Set(retired);
  const kept = assets.filter((asset) => !denied.has(asset.id));
  return kept.length ? kept : undefined;
}

/** Canonical call: process updates and provisional attribution revise this same UUID. */
export async function recordProcessCall(sessionId: string, event: Omit<Extract<SessionEvent, { kind: 'tool_call' }>, 'seq'>,
  admit?: () => boolean): Promise<boolean> {
  const entry = await ensureOpen(sessionId);
  return enqueueSessionOperation(entry, 'process call', async () => {
    if (admit && !admit()) return false;
    const key = messageKey({ ...event, seq: 0 })!;
    if (entry.messages.has(key)) throw new Error('Process call identity already recorded');
    const denied = deniedAssetIds(sessionId, event.call.assets);
    const full = {
      ...event,
      call: {
        ...event.call,
        assets: admittedAssets(sessionId, event.call.assets),
        retiredImageAssetIds: mergedRetiredAssetIds(event.call.retiredImageAssetIds, denied)
      },
      seq: entry.nextSeq,
      origin: entry.nextSeq
    };
    await writeCanonicalMessage(sessionId, key, full);
    entry.messages.set(key, full);
    entry.nextSeq += 1;
    entry.historySeq = full.seq;
    applyToSummary(entry.summary, full);
    scheduleMeta(entry);
    return true;
  });
}

/** Revise/remove only canonical provisional calls after exact request proof arrives.
 * The recorder copies assets and a conflicting destination before requesting removal.
 * Keep journal seqs unchanged: canonical messages and turn boundaries must not move. */
export async function reviseProvisionalCall(sessionId: string, callId: string,
  replacement: Omit<Extract<SessionEvent, { kind: 'tool_call' }>, 'seq'> | null): Promise<void> {
  const entry = await ensureOpen(sessionId);
  await enqueueSessionOperation(entry, 'provisional attribution', async () => {
    const key = `tool_call\u0000${callId}`;
    const previous = entry.messages.get(key);
    if (previous?.kind !== 'tool_call' || previous.call.attributionMethod !== 'generation' && !previous.call.providerSessionAnchor) return;
    // Invalidate the checkpoint before changing shards, including when the deleted shard
    // was not the newest. A crash at any following boundary must rebuild the counters.
    await writeSummary(entry.summary, -1);
    if (replacement) {
      const full = { ...replacement, seq: entry.nextSeq, origin: previous.origin ?? previous.seq };
      await writeCanonicalMessage(sessionId, key, full);
      entry.messages.set(key, full);
      entry.nextSeq++;
      entry.historySeq = full.seq;
    } else {
      const name = `${createHash('sha256').update(key).digest('hex')}.json`;
      await fs.rm(path.join(sessionDir(sessionId), 'messages', name), { force: true });
      entry.messages.delete(key);
    }
    entry.journalWriteGen = (entry.journalWriteGen ?? 0) + 1;
    entry.questionRevision = allocateQuestionRevision();
    entry.summary = await rebuildSummaryFromHistory(sessionId, entry.messages, entry.summary, entry.historySeq, true);
    // Canonical calls are read from messages; an old incremental tail must not replay one.
    entry.tail = entry.tail.filter(event => event.kind !== 'tool_call' || event.call.callId !== callId);
    scheduleMeta(entry);
    publishAttachmentSummary(entry.summary);
  });
}

/** Exit revises its launch; it is not a tool invocation, output receipt or turn boundary. */
export async function completeProcessCall(sessionId: string, callId: string, completion: {
  completedAt: number; durationMs: number; exitCode: number | null; benignExit?: boolean;
}): Promise<void> {
  const entry = await ensureOpen(sessionId);
  await enqueueSessionOperation(entry, 'process completion', async () => {
    const key = `tool_call\u0000${callId}`;
    const previous = entry.messages.get(key);
    if (previous?.kind !== 'tool_call' || !previous.call.process || previous.call.process.completedAt !== undefined) return;
    const { exitCode } = completion;
    const failed = exitCode !== null && exitCode !== 0 && completion.benignExit !== true;
    const full: Extract<SessionEvent, { kind: 'tool_call' }> = {
      ...previous, seq: entry.nextSeq,
      call: { ...previous.call, process: { ...previous.call.process, ...completion }, summary: {
        ...previous.call.summary,
        title: previous.call.summary.title.replace(/^Started /, failed ? 'Command failed ' : 'Completed '),
        metric: exitCode === null ? 'finished (exit unknown)' : failed ? `✕ exit ${exitCode}` : '✓ finished',
        tone: exitCode === null ? 'warn' : failed ? 'bad' : 'good'
      } }
    };
    await writeCanonicalMessage(sessionId, key, full);
    entry.messages.set(key, full);
    entry.nextSeq += 1;
    entry.historySeq = full.seq;
    const delta = eventTokens(full) - eventTokens(previous);
    entry.summary.estimatedTokens = Math.max(0, entry.summary.estimatedTokens + delta);
    if (full.call.conversationId === entry.summary.conversationId)
      entry.summary.contextTokens = Math.max(0, entry.summary.contextTokens + delta);
    scheduleMeta(entry);
  });
}

// ------------------------------------------------------------------- read

export interface ReadOptions {
  /** First sequence number to return, inclusive. */
  from?: number;
  /** Optional upper sequence bound, exclusive. */
  before?: number;
  limit?: number;
  kinds?: readonly SessionEvent['kind'][];
  agent?: string;
}

/**
 * Cold O(M) fast-path for canonical-only message reads (`user_message` / `assistant_message`).
 * Avoids scanning `events.jsonl` when `meta.json` proves canonical projection is current,
 * `events.jsonl` contains no inline messages and has not grown/changed since `meta.json`,
 * legacy `messages.json` is empty or absent, and all `messages/*.json` shards read cleanly.
 */
async function tryReadCanonicalMessagesFastPath(
  sessionId: string,
  options: ReadOptions
): Promise<SessionEvent[] | null> {
  const dir = sessionDir(sessionId);
  const metaPath = path.join(dir, 'meta.json');
  let metaStat: Awaited<ReturnType<typeof fs.stat>>;
  let metaRaw: string;
  try {
    [metaStat, metaRaw] = await Promise.all([fs.stat(metaPath), fs.readFile(metaPath, 'utf8')]);
  } catch {
    return null;
  }
  const checkpoint = normalizeSummary(sessionId, metaRaw);
  if (
    !checkpoint ||
    !checkpoint.canonicalProjectionCurrent ||
    checkpoint.inlineJournalMessages !== false ||
    checkpoint.historySeq === null
  ) {
    return null;
  }
  const statOrNull = async (name: string) => {
    try { return await fs.stat(path.join(dir, name)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  let messagesJsonStat: Awaited<ReturnType<typeof fs.stat>> | null;
  let messagesDirStat: Awaited<ReturnType<typeof fs.stat>> | null;
  let eventsStat: Awaited<ReturnType<typeof fs.stat>> | null;
  try {
    [messagesJsonStat, messagesDirStat, eventsStat] = await Promise.all([
      statOrNull('messages.json'),
      statOrNull('messages'),
      statOrNull('events.jsonl')
    ]);
  } catch {
    return null;
  }
  // Require `messages/` directory and no populated legacy `messages.json` (2-byte `{}` from createSession is empty).
  if (!messagesDirStat?.isDirectory()) return null;
  if (messagesJsonStat !== null && (!messagesJsonStat.isFile() || messagesJsonStat.size > 2)) return null;
  // Guard against external modifications to `events.jsonl` after `meta.json` was written.
  if (eventsStat !== null) {
    if (checkpoint.eventsSize === null || eventsStat.size !== checkpoint.eventsSize) return null;
    if (eventsStat.mtimeMs > metaStat.mtimeMs + 1) return null;
  } else if (checkpoint.eventsSize !== null && checkpoint.eventsSize !== 0) {
    return null;
  }
  let shardFailed = false;
  const messages = await readCanonicalMessages(sessionId, undefined, {
    onShardError: () => { shardFailed = true; },
    skipLegacyJson: true
  });
  if (shardFailed) return null;
  let maxShardSeq = 0;
  for (const event of messages.values()) {
    if (event.seq > maxShardSeq) maxShardSeq = event.seq;
  }
  if (maxShardSeq > checkpoint.historySeq) return null;

  const from = options.from ?? 0;
  const before = options.before;
  const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
  const out: SessionEvent[] = [];
  for (const message of messages.values()) {
    if (message.seq < from) continue;
    if (before !== undefined && message.seq >= before) continue;
    if (options.from === undefined && message.kind === 'assistant_message' && message.retracted === true) continue;
    if (options.kinds && !options.kinds.includes(message.kind)) continue;
    if (options.agent && message.agent !== options.agent) continue;
    out.push(message);
  }
  if (options.from !== undefined) {
    const page = out.sort((left, right) => left.seq - right.seq).slice(0, limit);
    return chronological(projectTimeline(page, checkpoint.summary.timelineTurns, checkpoint.summary.requestTurns, messages.values()));
  }
  return chronological(projectTimeline(out, checkpoint.summary.timelineTurns, checkpoint.summary.requestTurns, messages.values())).slice(0, limit);
}

/**
 * Reads events back.
 *
 * A malformed line is skipped and counted rather than throwing: the whole point of
 * an append-only log is that a half-written final line costs one event, not the
 * session. Scan bounded blocks: a transcript-only read must not allocate the entire tool journal.
 */
export async function readEvents(sessionId: string, options: ReadOptions = {}): Promise<SessionEvent[]> {
  assertSessionId(sessionId);
  await settleSessionWrites(sessionId);
  const from = options.from ?? 0;
  const before = options.before;
  const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
  const canonicalMessageKindsOnly = Boolean(
    options.kinds?.length && options.kinds.every(k => k === 'user_message' || k === 'assistant_message')
  );

  // /activity is an incremental feed. Canonical messages use their latest revision seq for
  // the cursor while preserving their first-appearance time/origin for chronology.
  const active = open.get(sessionId);
  if (
    active &&
    canonicalMessageKindsOnly &&
    !active.hasLegacyInlineOnlyMessages &&
    active.journalStatKnown &&
    sameFileStat(await statSessionEventsLogStrict(sessionId), active.journalStat)
  ) {
    const out: SessionEvent[] = [];
    for (const message of active.messages.values()) {
      if (message.seq < from) continue;
      if (before !== undefined && message.seq >= before) continue;
      if (options.from === undefined && message.kind === 'assistant_message' && message.retracted === true) continue;
      if (options.kinds && !options.kinds.includes(message.kind)) continue;
      if (options.agent && message.agent !== options.agent) continue;
      out.push(message);
    }
    if (options.from !== undefined) {
      const page = out.sort((left, right) => left.seq - right.seq).slice(0, limit);
      return chronological(projectTimeline(page, active.summary.timelineTurns, active.summary.requestTurns, active.messages.values()));
    }
    return chronological(projectTimeline(out, active.summary.timelineTurns, active.summary.requestTurns, active.messages.values())).slice(0, limit);
  }
  if (!active && canonicalMessageKindsOnly) {
    const fast = await tryReadCanonicalMessagesFastPath(sessionId, options);
    if (fast !== null) return fast;
  }

  const authoritative = active
    ? { summary: active.summary, messages: active.messages }
    : await readAuthoritativeSummaryWithMessages(sessionId);
  const timeline = authoritative?.summary ?? null;
  const activeTailVerified = Boolean(
    sessionTailCacheEnabled &&
    options.from === undefined && active && active.activityHydrated && active.journalStatKnown &&
    active.tailFrom === 1 && sameFileStat(await statSessionEventsLogStrict(sessionId), active.journalStat)
  );
  if (active && ((options.from !== undefined && (from >= active.nextSeq || from >= active.tailFrom)) || activeTailVerified)) {
    if (options.from !== undefined && from >= active.nextSeq) return [];
    const cached: SessionEvent[] = [];
    for (const parsed of active.tail) {
      if (parsed.seq < from) continue;
      if (before !== undefined && parsed.seq >= before) continue;
      if (options.from === undefined) {
        const key = messageKey(parsed);
        if (key && active.messages.has(key)) continue;
      }
      if (options.kinds && !options.kinds.includes(parsed.kind)) continue;
      if (options.agent && parsed.agent !== options.agent) continue;
      cached.push(parsed);
    }
    for (const message of active.messages.values()) {
      if (message.seq < from) continue;
      if (before !== undefined && message.seq >= before) continue;
      if (options.from === undefined && message.kind === 'assistant_message' && message.retracted === true) continue;
      if (options.kinds && !options.kinds.includes(message.kind)) continue;
      if (options.agent && message.agent !== options.agent) continue;
      cached.push(message);
    }
    if (options.from !== undefined) {
      // `from` is a sequence cursor. Page in sequence order first and only then apply the
      // presentation chronology inside that bounded page; otherwise chronology may move a later
      // row ahead of an earlier seq at the slice boundary and advancing the cursor would skip it.
      const page = cached.sort((left, right) => left.seq - right.seq).slice(0, limit);
      return chronological(projectTimeline(page, timeline?.timelineTurns, timeline?.requestTurns, active.messages.values()));
    }
    return chronological(projectTimeline(cached, timeline?.timelineTurns, timeline?.requestTurns, active.messages.values())).slice(0, limit);
  }
  const kindNeedles = options.kinds?.length ? options.kinds.map(k => Buffer.from(`"kind":"${k}"`, 'utf8')) : null;
  const knownMessages = open.get(sessionId)?.messages ?? authoritative?.messages ?? null;
  const canStopEarlyBase =
    options.from !== undefined &&
    options.limit !== undefined &&
    Number.isFinite(limit) &&
    limit > 0;
  const seekBlockSize = canStopEarlyBase && limit < 500 ? 64 * 1024 : 256 * 1024;

  const runJournalScan = async (
    startOffset: number,
    expectedIno: bigint | undefined,
    allowEarlyStop: boolean
  ): Promise<{ journal: SessionEvent[]; damaged: number; seekInvalid: boolean; stoppedEarly: boolean; stoppedByLimit: boolean }> => {
    const journal: SessionEvent[] = [];
    let damaged = 0;
    let sawFirstLine = false;
    let seekInvalid = false;
    let prevSeq = -1;
    let monotonic = true;
    let confirmedCount = 0;
    let stoppedByLimit = false;
    const scanRes = await scanJournalLines(sessionId, (line, byteOffset, ino) => {
      if (!line.trim()) return;
      let parsed: SessionEvent;
      try {
        parsed = JSON.parse(line) as SessionEvent;
      } catch {
        if (startOffset > 0 && !sawFirstLine) {
          seekInvalid = true;
          return false;
        }
        damaged++;
        return;
      }
      if (typeof parsed?.seq !== 'number' || typeof parsed?.kind !== 'string') {
        if (startOffset > 0 && !sawFirstLine) {
          seekInvalid = true;
          return false;
        }
        damaged++;
        return;
      }
      if (startOffset > 0 && !sawFirstLine) {
        sawFirstLine = true;
        if (parsed.seq > from) {
          seekInvalid = true;
          return false;
        }
      }
      if (prevSeq !== -1 && parsed.seq < prevSeq) {
        monotonic = false;
        invalidateJournalOffsetIndex(sessionId);
      } else if (monotonic) {
        prevSeq = parsed.seq;
        recordJournalOffsetCheckpoint(sessionId, ino, parsed.seq, byteOffset);
      }
      if (parsed.seq < from) return;
      if (before !== undefined && parsed.seq >= before) {
        if (monotonic && allowEarlyStop) return false;
        return;
      }
      if (options.kinds && !options.kinds.includes(parsed.kind)) return;
      if (options.agent && parsed.agent !== options.agent) return;
      journal.push(parsed);
      if (allowEarlyStop && monotonic) {
        const key = messageKey(parsed);
        if (!knownMessages || !key || !knownMessages.has(key)) {
          confirmedCount += 1;
          if (confirmedCount >= limit) {
            stoppedByLimit = true;
            return false;
          }
        }
      }
      return;
    }, kindNeedles, { startOffset, expectedIno, blockSize: seekBlockSize });
    damaged += scanRes.damaged;
    if (startOffset > 0 && (scanRes.inoMismatch || scanRes.offsetOutOfRange || seekInvalid || (!sawFirstLine && scanRes.fileSize > 0))) {
      return { journal: [], damaged: 0, seekInvalid: true, stoppedEarly: false, stoppedByLimit: false };
    }
    return { journal, damaged, seekInvalid: false, stoppedEarly: scanRes.stoppedEarly, stoppedByLimit };
  };

  let scan: { journal: SessionEvent[]; damaged: number; seekInvalid: boolean; stoppedEarly: boolean; stoppedByLimit: boolean };
  const seek = options.from !== undefined && from > 1 ? findJournalStartOffset(sessionId, from) : null;
  if (seek && seek.byteOffset > 0) {
    scan = await runJournalScan(seek.byteOffset, seek.ino, canStopEarlyBase);
    if (scan.seekInvalid) {
      invalidateJournalOffsetIndex(sessionId);
      scan = await runJournalScan(0, undefined, canStopEarlyBase);
    }
  } else {
    scan = await runJournalScan(0, undefined, canStopEarlyBase);
  }

  // Read the canonical overlay after the asynchronous scan, just as after the old whole-file
  // read. A message revised while the journal is read must still replace its legacy snapshots;
  // on a cold read that already reconstructed a durable snapshot, reuse its messages directly
  // instead of reading every canonical shard a second time.
  let messages = open.get(sessionId)?.messages ?? authoritative?.messages ?? (await readCanonicalMessages(sessionId));
  let out = scan.journal.filter(parsed => {
    // Once a message has a canonical record, a pre-1.8 append-only snapshot with the same
    // ChatGPT identity is legacy journal history, not another transcript item.
    const key = messageKey(parsed);
    if (key && messages.has(key)) {
      return false;
    }
    return true;
  });
  for (const message of messages.values()) {
    if (message.seq < from) continue;
    if (before !== undefined && message.seq >= before) continue;
    if (options.from === undefined && message.kind === 'assistant_message' && message.retracted === true) continue;
    if (options.kinds && !options.kinds.includes(message.kind)) continue;
    if (options.agent && message.agent !== options.agent) continue;
    out.push(message);
  }
  // If early-stop by limit landed short after filtering out journal rows shadowed by canonical shards,
  // re-scan completely from byte 0 without early-stop so no rows are ever missed (including when `before` is set).
  if (scan.stoppedByLimit && out.length < limit) {
    scan = await runJournalScan(0, undefined, false);
    messages = open.get(sessionId)?.messages ?? authoritative?.messages ?? messages;
    out = scan.journal.filter(parsed => {
      const key = messageKey(parsed);
      return !(key && messages.has(key));
    });
    for (const message of messages.values()) {
      if (message.seq < from) continue;
      if (before !== undefined && message.seq >= before) continue;
      if (options.from === undefined && message.kind === 'assistant_message' && message.retracted === true) continue;
      if (options.kinds && !options.kinds.includes(message.kind)) continue;
      if (options.agent && message.agent !== options.agent) continue;
      out.push(message);
    }
  }
  if (scan.damaged > 0) logWarn(`session ${sessionId}: skipped ${scan.damaged} unreadable event line(s)`);
  // `seq` is the immutable cursor domain; logical chronology is only allowed to reorder a
  // bounded turn whose `turn_start` is present in this read window. Global time sorting used
  // to move unrelated/replayed page history across turn boundaries and disagreed with the
  // extension renderer, which already used the shared rule. One function now defines the
  // transcript order everywhere.
  if (options.from !== undefined) {
    const page = out.sort((left, right) => left.seq - right.seq).slice(0, limit);
    return chronological(projectTimeline(page, timeline?.timelineTurns, timeline?.requestTurns, messages.values()));
  }
  return chronological(projectTimeline(out, timeline?.timelineTurns, timeline?.requestTurns, messages.values())).slice(0, limit);
}

const USAGE_EVENT_KINDS: readonly SessionEvent['kind'][] = [
  'session_start',
  'turn_start',
  'turn_end',
  'user_message',
  'assistant_message',
  'chat_error',
  'note',
  'agent_message',
  'tool_call'
];

/** Token-bearing and attribution-bearing events for usage overview without parsing progress/page noise. */
export function readUsageEvents(sessionId: string): Promise<SessionEvent[]> {
  return readEvents(sessionId, { kinds: USAGE_EVENT_KINDS });
}

interface JournalScanOptions {
  startOffset?: number;
  expectedIno?: bigint;
  blockSize?: number;
}

interface JournalScanResult {
  damaged: number;
  ino: bigint | null;
  fileSize: number;
  inoMismatch: boolean;
  offsetOutOfRange: boolean;
  stoppedEarly: boolean;
}

/** A bounded line scan, including torn/oversized legacy lines, seek offsets, and UTF-8 split across blocks. */
async function scanJournalLines(
  sessionId: string,
  accept: (line: string, byteOffset: number, ino: bigint) => boolean | void,
  kindNeedles: Buffer[] | null = null,
  options: JournalScanOptions = {}
): Promise<JournalScanResult> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try { handle = await fs.open(path.join(sessionDir(sessionId), 'events.jsonl'), 'r'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { damaged: 0, ino: null, fileSize: 0, inoMismatch: false, offsetOutOfRange: false, stoppedEarly: false };
    }
    throw error;
  }
  const blockSize = options.blockSize ?? 256 * 1024;
  const block = Buffer.alloc(blockSize);
  const empty = Buffer.alloc(0);
  const startOffset = Math.max(0, options.startOffset ?? 0);
  let carry = empty, skipping = false, damaged = 0, position = startOffset, lineStartOffset = startOffset;
  let stoppedEarly = false;
  let deliveredFirstLine = startOffset === 0;
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    const ino = typeof stat.ino === 'bigint' ? stat.ino : BigInt(Math.trunc(stat.ino));
    if (options.expectedIno !== undefined && ino !== options.expectedIno) {
      return { damaged: 0, ino, fileSize: size, inoMismatch: true, offsetOutOfRange: false, stoppedEarly: false };
    }
    if (startOffset > 0 && startOffset >= size) {
      return { damaged: 0, ino, fileSize: size, inoMismatch: false, offsetOutOfRange: true, stoppedEarly: false };
    }
    // A live recorder may append during the scan. Read the captured journal extent once,
    // rather than chasing a moving EOF or borrowing a later generation's events.
    while (position < size && !stoppedEarly) {
      const chunkStart = position;
      const { bytesRead } = await handle.read(block, 0, Math.min(block.length, size - position), position);
      if (!bytesRead) break;
      position += bytesRead;
      const bytes = block.subarray(0, bytesRead);
      let start = 0;
      while (start < bytes.length && !stoppedEarly) {
        const newline = bytes.indexOf(0x0a, start);
        const part = bytes.subarray(start, newline < 0 ? bytes.length : newline);
        if (!skipping) {
          if (carry.length + part.length > MAX_LINE_BYTES) { skipping = true; carry = empty; }
          else if (newline >= 0) {
            const raw = carry.length ? Buffer.concat([carry, part]) : part;
            if (!deliveredFirstLine || !kindNeedles || lineMatchesKindsBuffer(raw, kindNeedles)) {
              deliveredFirstLine = true;
              if (accept(raw.toString('utf8'), lineStartOffset, ino) === false) {
                stoppedEarly = true;
                break;
              }
            }
          }
          else carry = carry.length ? Buffer.concat([carry, part]) : Buffer.from(part);
        }
        if (newline < 0) break;
        if (skipping) { damaged++; skipping = false; }
        carry = empty;
        start = newline + 1;
        lineStartOffset = chunkStart + start;
      }
    }
    if (!stoppedEarly) {
      if (skipping) damaged++;
      else if (carry.length && (!deliveredFirstLine || !kindNeedles || lineMatchesKindsBuffer(carry, kindNeedles))) {
        if (accept(carry.toString('utf8'), lineStartOffset, ino) === false) {
          stoppedEarly = true;
        }
      }
    }
    return { damaged, ino, fileSize: size, inoMismatch: false, offsetOutOfRange: false, stoppedEarly };
  } finally { await handle.close(); }
}

/**
 * Reads only the newest matching presentation window without materialising the whole JSONL journal.
 *
 * This exists for UI/default-history tails. Full-text search, call expansion and explicit old
 * cursors still use `readEvents()` because they genuinely need older rows. The scan walks the
 * journal backwards and stops once it has enough matching rows (or reaches the bounded byte
 * budget), so `limit: 1` cannot turn into a 40 MB read. Tool status revisions retain their
 * invocation position; they cannot displace newer model work from a limit-one read.
 */
function selectRecentFromTail(
  active: OpenSession,
  cap: number,
  options: Pick<ReadOptions, 'kinds' | 'agent'> & {
    before?: number; after?: number; acceptEvent?: (event: SessionEvent) => boolean; orderByOrigin?: boolean; byResidence?: boolean;
  }
): SessionEvent[] | null {
  const sequence = options.byResidence ? residenceOf : options.orderByOrigin ? positionOf : workSequence;
  const forward = options.after !== undefined;
  if (active.tailFrom > 1) {
    if (forward && options.after! < active.tailFrom - 1) return null;
    if (options.before !== undefined && options.before <= active.tailFrom) return null;
  }
  const needsMessages =
    !options.kinds || options.kinds.includes('user_message') || options.kinds.includes('assistant_message') ||
    options.kinds.includes('native_image') || options.kinds.includes('tool_call');
  const messages = needsMessages ? active.messages : new Map<string, CanonicalEvent>();
  const legacyMessageKeys = new Set<string>();
  const rawTail: SessionEvent[] = [];
  let replaced = 0;
  let oldestIndex = -1;
  let oldestSeq = Number.POSITIVE_INFINITY;
  const recomputeOldest = (): void => {
    oldestIndex = 0;
    oldestSeq = sequence(rawTail[0]!);
    for (let j = 1; j < rawTail.length; j++) {
      const s = sequence(rawTail[j]!);
      if (s <= oldestSeq) {
        oldestSeq = s;
        oldestIndex = j;
      }
    }
  };
  for (let i = active.tail.length - 1; i >= 0; i--) {
    const parsed = active.tail[i]!;
    const full = !forward && rawTail.length === cap;
    if (full && parsed.seq < oldestSeq) break;
    if (forward && parsed.seq <= options.after!) break;
    const parsedSeq = sequence(parsed);
    if (full && parsedSeq <= oldestSeq) continue;
    if (options.before !== undefined && parsedSeq >= options.before) continue;
    if (forward && parsedSeq <= options.after!) continue;
    if (options.kinds && !options.kinds.includes(parsed.kind)) continue;
    if (options.agent && parsed.agent !== options.agent) continue;
    if (options.acceptEvent && !options.acceptEvent(parsed)) continue;
    const key = messageKey(parsed);
    if (key) {
      if (messages.has(key) || legacyMessageKeys.has(key)) continue;
      legacyMessageKeys.add(key);
    }
    if (rawTail.length < cap) {
      const idx = rawTail.length;
      rawTail.push(parsed);
      if (!forward && parsedSeq <= oldestSeq) {
        oldestSeq = parsedSeq;
        oldestIndex = idx;
      }
    } else if (forward) {
      rawTail[replaced++ % cap] = parsed;
    } else if (parsedSeq > oldestSeq) {
      rawTail[oldestIndex] = parsed;
      recomputeOldest();
    }
  }
  const candidates: SessionEvent[] = [...rawTail];
  for (const message of messages.values()) {
    if (message.kind === 'assistant_message' && message.retracted === true) continue;
    if (options.before !== undefined && sequence(message) >= options.before) continue;
    if (forward && sequence(message) <= options.after!) continue;
    if (options.kinds && !options.kinds.includes(message.kind)) continue;
    if (options.agent && message.agent !== options.agent) continue;
    if (options.acceptEvent && !options.acceptEvent(message)) continue;
    candidates.push(message);
  }
  candidates.sort((left, right) => sequence(left) - sequence(right));
  const selected = forward ? candidates.slice(0, cap) : candidates.slice(Math.max(0, candidates.length - cap));
  if (active.tailFrom > 1 && !forward) {
    if (selected.length < cap || sequence(selected[0]!) < active.tailFrom) return null;
  }
  return chronological(projectTimeline(selected, active.summary.timelineTurns, active.summary.requestTurns, messages.values()));
}

export async function readRecentEvents(
  sessionId: string,
  limit: number,
  options: Pick<ReadOptions, 'kinds' | 'agent'> & {
    maxBytes?: number; before?: number; after?: number; orderByOrigin?: boolean;
    /** History pages for reading: a turn's final answer sits beside its end (`residenceOf`). */
    byResidence?: boolean;
    acceptEvent?: (event: SessionEvent) => boolean;
  } = {}
): Promise<SessionEvent[]> {
  assertSessionId(sessionId);
  await settleSessionWrites(sessionId);
  return readRecentEventsFromDisk(sessionId, limit, options);
}

type UserMessageEvent = Extract<SessionEvent, { kind: 'user_message' }>;
/**
 * The latest authored question of a chat, per `questionRevision`. Finding it scans the journal
 * without a read budget when cold, and questions live outside it. Keying on `questionRevision`
 * (bumped only when user messages or turn maps change, verified against `journalStat`) keeps
 * cache hits at 100% across `tool_call` / `progress` appends while detecting external disk edits.
 */
const latestQuestionCache = new Map<string, { revision: number; turns: unknown; message: UserMessageEvent | undefined }>();

/** A completion refusal can be read repeatedly by Goal, queue and recovery; log once per journal revision. */
const rejectedPromotedFinalLogRevision = new Map<string, number>();

/** A scan already running for a revision; callers at that revision share it (CodeRabbit on #2030). */
const latestQuestionScans = new Map<string, { revision: number; turns: unknown; scan: Promise<SessionEvent[]> }>();

async function latestAuthoredQuestion(sessionId: string, turns: TimelineTurns | undefined): Promise<UserMessageEvent | undefined> {
  const active = open.get(sessionId);
  const journalUnmodified = Boolean(active && await ensureVerifiedTail(sessionId, active));
  if (active?.summary.provider === 'gemini' && hasHistoricalGeminiEdit(active.messages.values())) {
    const path = geminiActiveBranchRows([...active.messages.values()], active.summary);
    const last = path?.findLast(row => row.event.kind === 'user_message' && !isInternalMcpResultMessage(row.event));
    return last?.event.kind === 'user_message' ? last.event : undefined;
  }
  const revision = active && journalUnmodified ? active.questionRevision : undefined;
  const cached = latestQuestionCache.get(sessionId);
  if (revision !== undefined && cached && cached.revision === revision && cached.turns === turns) return cached.message;
  const running = latestQuestionScans.get(sessionId);
  const shared = revision !== undefined && running && running.revision === revision && running.turns === turns ? running.scan : null;
  const queryOpts = {
    kinds: ['user_message'] as SessionEvent['kind'][],
    orderByOrigin: true,
    before: Number.POSITIVE_INFINITY,
    acceptEvent: (event: SessionEvent) => !isInternalMcpResultMessage(event) && !injectedUserMessage(event, turns)
  };
  const fromTail = !shared && active && journalUnmodified
    ? selectRecentFromTail(active, 1, queryOpts)
    : null;
  const scan = shared ?? (fromTail !== null
    ? Promise.resolve(fromTail)
    : readRecentEventsFromDisk(sessionId, 1, { ...queryOpts, bypassTailCache: true }));
  if (!shared && fromTail === null && revision !== undefined) {
    const entry = { revision, turns, scan };
    latestQuestionScans.set(sessionId, entry);
    void scan.finally(() => { if (latestQuestionScans.get(sessionId) === entry) latestQuestionScans.delete(sessionId); }).catch(() => undefined);
  }
  const [found] = await scan;
  const message = found?.kind === 'user_message' ? found : undefined;
  // Only a read no question write overtook may be kept.
  if (revision !== undefined && open.get(sessionId)?.questionRevision === revision) {
    latestQuestionCache.set(sessionId, { revision, turns, message });
    if (latestQuestionCache.size > 200) latestQuestionCache.delete(latestQuestionCache.keys().next().value!);
  }
  return message;
}

/** The latest authored question. A recovery source excludes its injected corrections,
 * which have no native user bubble and cannot grant another error reload. */
export async function readLatestUserMessage(sessionId: string, _turnId?: string | null): Promise<UserMessageEvent | undefined> {
  assertSessionId(sessionId);
  await settleSessionWrites(sessionId);
  const summary = await readAuthoritativeSummary(sessionId);
  if (summary?.provider === 'gemini') await ensureOpen(sessionId);
  return latestAuthoredQuestion(sessionId, summary?.timelineTurns);
}

/**
 * Attributes `user_message` events to their owning conversation segment using `session_start`
 * boundaries so untagged (`!event.conversationId`) rows never bleed across pre/post-compaction
 * conversations within the same local session.
 */
function userMessagesInConversationSegment(
  summary: Pick<SessionSummary, 'conversationId' | 'chatIds'>,
  events: readonly SessionEvent[],
  conversationId: string
): Array<Extract<SessionEvent, { kind: 'user_message' }>> {
  const ordered = [...events].sort((left, right) => positionOf(left) - positionOf(right));
  let activeConv: string | null = summary.chatIds?.[0] ?? summary.conversationId ?? null;
  const matched: Array<Extract<SessionEvent, { kind: 'user_message' }>> = [];
  for (const event of ordered) {
    if (event.kind === 'session_start') {
      if (event.conversationId) activeConv = event.conversationId;
      continue;
    }
    if (event.kind !== 'user_message') continue;
    const ownerConv = event.conversationId ?? activeConv ?? summary.conversationId;
    if (ownerConv === conversationId) matched.push(event);
  }
  return matched;
}

/**
 * True when an earlier distinct turn already owned `questionId` and ended cleanly (`completed`
 * or `stopped`, without a `#1301` continuation) before `turnId` began. Prevents a new turn
 * starting before its own `user_message` flushes from inheriting a completed prior turn's
 * app-delivered `questionId`.
 */
function earlierCompletedTurnOwnsQuestion(
  turns: TimelineTurns | undefined,
  turnId: string,
  questionId: string,
  turnEnds: ReadonlyArray<Extract<SessionEvent, { kind: 'turn_end' }>>
): boolean {
  if (!turns) return false;
  const current = turns[turnId];
  if (!current) return false;
  const currentResponse = responseTurnId(turns, turnId);
  for (const [earlierId, earlier] of Object.entries(turns)) {
    if (earlierId === turnId || earlier.questionId !== questionId) continue;
    if (responseTurnId(turns, earlierId) === currentResponse) continue;
    if (earlier.origin >= current.origin) continue;
    let latestEnd: Extract<SessionEvent, { kind: 'turn_end' }> | undefined;
    for (const end of turnEnds) {
      if (end.turnId !== earlierId) continue;
      if (positionOf(end) > current.origin) continue;
      if (!latestEnd || positionOf(end) >= positionOf(latestEnd)) latestEnd = end;
    }
    if (
      latestEnd &&
      (latestEnd.outcome === 'completed' || latestEnd.outcome === 'stopped') &&
      latestEnd.continued !== true
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Exact turn-scoped `user_message` lookup (without filtering out `mcpResult: true` messages).
 * Prioritizes an exact `event.turnId === turnId` match inside `conversationId`'s conversation
 * segment; falls back to `turn.questionId` only within the same conversation segment when the
 * message is not bound to a different turn and no earlier completed turn already owns it.
 */
export async function readUserMessageForTurn(
  sessionId: string,
  conversationId: string,
  turnId: string
): Promise<Extract<SessionEvent, { kind: 'user_message' }> | null> {
  assertSessionId(sessionId);
  await settleSessionWrites(sessionId);
  if (!turnId) return null;
  const summary = await readAuthoritativeSummary(sessionId);
  if (!summary) return null;
  const turns = summary.timelineTurns;
  const turn = turns?.[turnId];
  const questionId = turn?.questionId;
  const events = await readEvents(sessionId, { kinds: ['session_start', 'user_message', 'turn_end'] });
  const convUserMessages = userMessagesInConversationSegment(summary, events, conversationId);

  const byTurn = convUserMessages.findLast(event => event.turnId === turnId);
  if (byTurn) return byTurn;

  if (questionId) {
    const turnEnds = events.filter(
      (event): event is Extract<SessionEvent, { kind: 'turn_end' }> => event.kind === 'turn_end'
    );
    if (earlierCompletedTurnOwnsQuestion(turns, turnId, questionId, turnEnds)) return null;
    const byQuestion = convUserMessages.findLast(event => event.messageId === questionId);
    if (byQuestion && (!byQuestion.turnId || byQuestion.turnId === turnId)) {
      return byQuestion;
    }
  }
  return null;
}

/** An injected instruction belongs to its existing generation, even after native reconciliation. */
function isTurnCorrection(event: SessionEvent, turnId?: string | null, turns?: TimelineTurns): boolean {
  return injectedUserMessage(event, turns) && !!turnId && !!event.turnId &&
    responseTurnId(turns, event.turnId) === responseTurnId(turns, turnId);
}

/** Latest lifecycle boundary for one recovery source. Injected same-turn instructions
 * do not replace it; a new question, another turn, or a stop still does. Message revisions
 * retain their authored position so replaying an old question cannot cancel current work. */
export async function readRecoveryBoundary(sessionId: string, turnId?: string | null): Promise<SessionEvent | undefined> {
  const entry = await ensureOpen(sessionId);
  await settleSessionWrites(sessionId);
  // Read under this session's existing queue. Another read or metadata flush
  // must not invalidate the boundary and permanently spend a valid silence grant.
  return enqueueSessionOperation(entry, 'recovery boundary read', async () => {
    const [boundary] = await readRecentEventsFromDisk(sessionId, 1, {
      kinds: ['turn_start', 'turn_end', 'user_message'], orderByOrigin: true,
      before: Number.POSITIVE_INFINITY,
      acceptEvent: event => !isInternalMcpResultMessage(event) && !isTurnCorrection(event, turnId, entry.summary.timelineTurns)
    });
    return boundary;
  });
}

/** Canonical completion evidence shared by activity retirement and input eligibility.
 * No turn is manufactured: an unowned reply must follow the latest recorded question.
 * Committed history and binding changes invalidate the snapshot. Unrelated reads
 * replacing a queue promise do not make a known final into an unfinished response. */
export async function readCompletedFinal(sessionId: string, conversationId: string, turnId?: string | null, options?: { includeGeminiToolRequest?: boolean }): Promise<{
  messageId: string; turnId: string | null; completedAt: number; contentSeq: number; text: string;
  geminiToolRequest?: true;
} | null> {
  const entry = await ensureOpen(sessionId);
  await settleSessionWrites(sessionId);
  const revision = entry.nextSeq;
  if (entry.summary.conversationId !== conversationId) return null;
  // The latest active branch, never an archived suffix, owns completion. A
  // missing/ambiguous post-Update path is deliberately not a final.
  let branchFinalId: string | undefined;
  if (entry.summary.provider === 'gemini' && hasHistoricalGeminiEdit(entry.messages.values())) {
    const path = geminiActiveBranchRows([...entry.messages.values()], entry.summary);
    const final = path?.at(-1)?.event;
    if (final?.kind !== 'assistant_message' || !final.messageId) return null;
    branchFinalId = final.messageId;
  }
  const [recent, latestQuestion] = await Promise.all([
    readRecentEventsFromDisk(sessionId, 256, { kinds: ['turn_start', 'turn_end', 'user_message', 'assistant_message', 'native_image', 'tool_call', 'page_tool'] }),
    latestAuthoredQuestion(sessionId, entry.summary.timelineTurns)
  ]);
  const questions = latestQuestion ? [latestQuestion] : [];
  if (entry.nextSeq !== revision || entry.summary.conversationId !== conversationId) return null;
  const turns = entry.summary.timelineTurns;
  const eventTurnId = (event: SessionEvent): string | undefined =>
    event.kind === 'assistant_message' ? effectiveFinalTurnId(turns, event) : event.turnId;
  const sameTurn = (left: string | null | undefined, right: string | null | undefined) => !!left && !!right &&
    responseTurnId(turns, left) === responseTurnId(turns, right);
  // A reload after the page's ten-minute check (`stalled`) opens a second document-local turn for
  // the same unanswered question; ChatGPT's final can then arrive for the first one while the
  // second completes (2026-10-14). That reopen is the same response. A new question gives the
  // reopened turn a different `questionId`, and a second answer after a real end (Regenerate)
  // follows a completed end, so neither is joined.
  const reopenedAfterStall = (left: string | null | undefined, right: string | null | undefined): boolean => {
    if (!left || !right || !turns) return false;
    const a = turns[responseTurnId(turns, left)], b = turns[responseTurnId(turns, right)];
    if (!a || !b || a === b || !a.questionId || a.questionId !== b.questionId) return false;
    const [earlierId, earlier, later] = a.origin <= b.origin ? [left, a, b] : [right, b, a];
    return earlier.endOrigin !== undefined && later.origin > earlier.endOrigin &&
      recent.some(event => event.kind === 'turn_end' && event.outcome === 'stalled' && sameTurn(event.turnId, earlierId));
  };
  // Pixels/media alone are not completion. Require the provider's exact terminal
  // message on a completed lifecycle boundary and its matching recorded image.
  // These facts may arrive in either batch; never manufacture assistant prose.
  const imageEnd = (event: SessionEvent) => event.kind === 'turn_end' && event.outcome === 'completed' &&
    !!event.providerMessageId && !!event.turnId && (!turnId || sameTurn(event.turnId, turnId)) &&
    recent.some(image => {
      if (image.kind !== 'native_image' || image.messageId !== event.providerMessageId ||
          image.providerStatus !== 'finished_successfully') return false;
      if (sameTurn(image.turnId, event.turnId)) return true;
      if (!image.turnId) return false;
      // The canonical image keeps its first owner across a reload. A recorded continued
      // boundary can still prove that its image-only final belongs to the successor turn.
      const resolvedImageTurn = effectiveFinalTurnId(turns, {
        kind: 'assistant_message', turnId: image.turnId, final: true,
        origin: positionOf(event), seq: event.seq, time: event.time
      });
      return sameTurn(resolvedImageTurn, event.turnId);
    });
  const final = recent.findLast(event => {
    if (branchFinalId && (event.kind !== 'assistant_message' || event.messageId !== branchFinalId)) return false;
    if (imageEnd(event)) return true;
    if (event.kind !== 'assistant_message' || event.final !== true ||
        (!event.message.text.trim() && !event.providerMessageId) || !event.messageId) return false;
    const resolvedTurnId = eventTurnId(event);
    return !turnId || resolvedTurnId === turnId ||
      (!!event.providerMessageId && (sameTurn(resolvedTurnId, turnId) || reopenedAfterStall(resolvedTurnId, turnId))) ||
      (turnId.startsWith('reply:') && event.messageId === turnId.slice(6));
  });
  if (!final || (final.kind !== 'assistant_message' && final.kind !== 'turn_end')) return null;
  // Do not fall back to an earlier answer if the newest selected response
  // is an intermediate Gemini tool request. Native completion is not task completion.
  const geminiToolRequest = entry.summary.provider === 'gemini' && final.kind === 'assistant_message' && isGeminiToolRequest(final.message.text);
  if (geminiToolRequest && !options?.includeGeminiToolRequest) return null;
  const messageId = final.kind === 'turn_end' ? final.providerMessageId : final.messageId;
  if (!messageId) return null;
  const finalTurnId = eventTurnId(final);
  const seq = final.kind === 'turn_end' ? positionOf(final) : final.finalContentSeq ?? positionOf(final);
  const completedAt = final.kind === 'turn_end' ? final.time : final.finalObservedAt ?? final.time;
  const question = questions[0];
  const correction = (event: SessionEvent) => isTurnCorrection(event, finalTurnId, turns) && positionOf(event) < seq;
  // The question this turn answered, reported again after the answer, is not a new question: a
  // new chat's first message can reach the page as "just authored" (re-escaped) only after
  // ChatGPT's redraw, when the turn has already ended. A genuinely new question has a new id.
  const ownQuestion = finalTurnId ? turns?.[finalTurnId]?.questionId : undefined;
  const nativeFinal = final.kind === 'turn_end' || (final.final === true && !!final.providerMessageId);
  // Nor is the turn's own question recorded after its answer: ChatGPT stamps a fast answer with its
  // server time, the page stamps the question with the local clock, and a clock running ahead put
  // "worker ready" before the question it answered (#1086, Windows VM, 2.1.41).
  // When a steered continuation reused an earlier turn segment's final message id, the message was
  // first opened before the continuation's question and finalized at `seq` after it.
  const promotedFinal = final.kind === 'assistant_message' && finalTurnId !== final.turnId;
  const finalPosition = promotedFinal ? seq : positionOf(final);
  if (question && !correction(question) && !(ownQuestion && question.kind === 'user_message' && question.messageId === ownQuestion) &&
      (positionOf(question) >= finalPosition || (promotedFinal && !sameTurn(question.turnId, finalTurnId)))) return null;
  // With no generation identity, require an actual preceding authored boundary.
  if (!finalTurnId && (!question || question.time > final.time)) return null;
  if (entry.summary.activeTurnId && !sameTurn(entry.summary.activeTurnId, finalTurnId)) return null;
  const boundaries = recent.filter(event => event.kind === 'turn_start' || event.kind === 'turn_end').sort((a, b) => a.seq - b.seq);
  const last = boundaries.at(-1), prior = boundaries.at(-2);
  // A delayed revision is not a new generation: a promoted final cannot override its
  // resolved owner's failed/stopped end. A later start of that owner reopens the boundary.
  const finalBoundary = boundaries.findLast(event => sameTurn(event.turnId, finalTurnId));
  if (promotedFinal && finalBoundary?.kind === 'turn_end' &&
      (finalBoundary.outcome === 'failed' || finalBoundary.outcome === 'stopped')) {
    if (rejectedPromotedFinalLogRevision.get(sessionId) !== revision) {
      logInfo(`session ${sessionId}: refused promoted final for turn ${finalTurnId} because its latest end was ${finalBoundary.outcome}`);
      rejectedPromotedFinalLogRevision.set(sessionId, revision);
      if (rejectedPromotedFinalLogRevision.size > 200) rejectedPromotedFinalLogRevision.delete(rejectedPromotedFinalLogRevision.keys().next().value!);
    }
    return null;
  }
  const nativeReopen = !!final.providerMessageId && last?.kind === 'turn_start' && last.source === 'app' &&
    last.turnId === finalTurnId && prior?.kind === 'turn_end' && prior.turnId === finalTurnId && prior.outcome === 'completed';
  // A progress note of a turn that had ended is not new work: ChatGPT draws a finished turn's steps
  // as one collapsed group, and the note written before its tool calls can reach the page only then
  // (2.1.48 release round). The recorder no longer stamps it as work; decided here too, from the stored
  // owner and turn index, so notes saved before that, or of turns older than the recorder's memory,
  // still let the final settle. A turn open again counts its notes.
  const finalTurn = finalTurnId && turns ? turns[responseTurnId(turns, finalTurnId)] : undefined;
  const lateNote = (event: SessionEvent): boolean => {
    if (event.kind !== 'assistant_message' || event.final === true || event.state === 'final' || !event.turnId ||
        sameTurn(entry.summary.activeTurnId, event.turnId)) return false;
    if (!sameTurn(event.turnId, finalTurnId)) {
      const own = turns?.[responseTurnId(turns, event.turnId)];
      return !!own && !!finalTurn && own !== finalTurn && own.endOrigin !== undefined && own.origin < finalTurn.origin;
    }
    return nativeFinal && recent.some(end => end.kind === 'turn_end' && end.outcome === 'completed' &&
      sameTurn(end.turnId, finalTurnId) &&
      !recent.some(start => start.kind === 'turn_start' && sameTurn(start.turnId, finalTurnId) && start.seq > end.seq &&
        (end.seq < event.seq ? start.seq < event.seq : true)));
  };
  if (recent.some(event => {
    if (event === final || workSequence(event) <= seq || lateNote(event)) return false;
    if (event.kind === 'tool_call') {
      if (event.time <= completedAt) return false;
      // A public native final settles its request even when Pro delivers another
      // connector call afterwards. Require proof recorded BEFORE that final; a new
      // request or conflicting generation is fresh work, not a trailing result.
      const owner = event.source === 'mcp' && event.call.attribution === 'request_id'
        ? recordedRequestTurn(entry.summary.requestTurns, event.call.requestId, conversationId) : undefined;
      const ownerMatchesFinal = !!owner && !!finalTurnId && (sameTurn(owner.turnId, finalTurnId) ||
        continuedRequestTurn(turns, owner.turnId, finalTurnId, Number.MAX_SAFE_INTEGER) === responseTurnId(turns, finalTurnId));
      return !(final.providerMessageId && (final.kind === 'turn_end' || final.state === 'final') && owner && owner.origin < seq &&
        ownerMatchesFinal && event.call.conversationId === conversationId &&
        (!event.turnId || sameTurn(event.turnId, finalTurnId) || sameTurn(event.turnId, owner.turnId)));
    }
    // The page's ten-minute check ends a turn as `stalled` when it never saw the end. After
    // ChatGPT's own final for that turn, the turn did end; nothing new happened (#1099).
    const sameResponse = sameTurn(eventTurnId(event), finalTurnId) || (nativeFinal && reopenedAfterStall(eventTurnId(event), finalTurnId));
    if (event.kind === 'turn_end') return !sameResponse ||
      (event.outcome !== 'completed' && !(event.outcome === 'stalled' && nativeFinal));
    // The first start of the final's own turn, recorded after that final: ChatGPT reported a fast
    // answer's end before the page opened the turn from the Send receipt (#1099). Not new work.
    if (event.kind === 'turn_start') {
      // A duplicate document starts before the shared final. A retry can inherit the same
      // response id from a late call, but its start follows the already-recorded final.
      const duplicateDocumentStart = sameResponse && event.turnId !== finalTurnId && positionOf(event) < seq;
      return !(nativeReopen && event === last) && !duplicateDocumentStart &&
        !(event.source !== 'app' && !!finalTurnId && event.turnId === finalTurnId &&
          turns?.[finalTurnId]?.origin === positionOf(event));
    }
    if (event.kind === 'user_message') return !correction(event) && !(ownQuestion && event.messageId === ownQuestion);
    return event.kind === 'assistant_message' || event.kind === 'page_tool';
  })) return null;
  return { messageId, turnId: finalTurnId ?? null, completedAt, contentSeq: seq,
    ...(geminiToolRequest ? { geminiToolRequest: true as const } : {}),
    text: final.kind === 'turn_end' ? '' : modelFacingText(final.message.text, final.renderedHtml) };
}

/**
 * The recorder's answer to one exact authored Compact & Resume request (#787).
 *
 * The interval runs from the durable handoff user anchor to the next native question. It is
 * complete only when exactly one local generation answered it, its latest lifecycle boundary is
 * a completed `turn_end` and it holds exactly one nonempty final. Assistant ids inside that
 * generation may change (ChatGPT remounts a long answer under another id); a second
 * generation in the same interval is Retry/regenerate reusing the question and is ambiguous.
 * Anything short of that is `pending`; nothing here picks the newest or the mounted answer.
 */
export async function readHandoffResponse(sessionId: string, conversationId: string, anchorMessageId: string, token: string): Promise<
  { status: 'complete'; text: string; messageId: string } | { status: 'pending' | 'ambiguous' }
> {
  const pending = { status: 'pending' } as const, ambiguous = { status: 'ambiguous' } as const;
  const entry = await ensureOpen(sessionId);
  await settleSessionWrites(sessionId);
  const revision = entry.nextSeq;
  if (entry.summary.conversationId !== conversationId) return pending;
  const anchor = entry.messages.get(`user_message\u0000${anchorMessageId}`);
  const marker = anchor?.kind === 'user_message' ? continuationMarkerOf(anchor.message.text) : null;
  if (!anchor || marker?.kind !== 'HANDOFF' || marker.token !== token) return pending;
  const events = await readRecentEventsFromDisk(sessionId, MAX_EVENT_TAIL, {
    kinds: ['turn_start', 'turn_end', 'user_message', 'assistant_message'], after: positionOf(anchor), orderByOrigin: true
  });
  if (entry.nextSeq !== revision || events.length >= MAX_EVENT_TAIL) return pending;
  const turns = entry.summary.timelineTurns;
  const next = events.findIndex(event => event.kind === 'user_message' && !injectedUserMessage(event, turns));
  // The source turn can end after the handoff was sent: an interrupted or stopped turn whose end
  // the page reports only on its next load. That end belongs to the turn before the request, so a
  // bare `turn_end` of a turn with no start and no answer in this interval is not a second answer.
  // On 2026-10-12 such an end, recorded with the handoff, kept a finished brief from being captured.
  const bounded = next < 0 ? events : events.slice(0, next);
  const answering = new Set(bounded.filter(event => event.kind === 'turn_start' || event.kind === 'assistant_message')
    .flatMap(event => event.turnId ? [responseTurnId(turns, event.turnId)] : []));
  const interval = bounded.filter(event => event.kind !== 'turn_end' || !event.turnId || answering.has(responseTurnId(turns, event.turnId)));
  const generations = new Set<string>();
  for (const event of interval) {
    if (event.kind === 'user_message') continue;
    if (event.turnId) generations.add(responseTurnId(turns, event.turnId));
    else if (event.kind !== 'assistant_message' || event.final) return ambiguous;
  }
  if (generations.size > 1) return ambiguous;
  const [generation] = generations;
  const boundary = interval.filter(event => event.kind === 'turn_start' || event.kind === 'turn_end').at(-1);
  if (!generation || boundary?.kind !== 'turn_end' || boundary.outcome !== 'completed') return pending;
  const finals = interval.filter((event): event is Extract<SessionEvent, { kind: 'assistant_message' }> =>
    event.kind === 'assistant_message' && event.final === true && !!event.messageId && !!event.message.text.trim());
  if (finals.length > 1) return ambiguous;
  const final = finals[0];
  if (!final) return pending;
  const text = final.message.truncated
    ? final.message.assetId ? await readOverflowText(sessionId, final.message.assetId) : null
    : final.message.text;
  return text?.trim() ? { status: 'complete', text, messageId: final.messageId! } : pending;
}

/** Recorded local execution, not a native tool label or a request-id sighting alone. */
export async function turnHasMcpCall(sessionId: string, conversationId: string, turnId: string): Promise<boolean> {
  assertSessionId(sessionId);
  await settleSessionWrites(sessionId);
  // Attribution repair appends historical calls, often without a known turn. Such a tail
  // cannot erase earlier exact proof. Filter inside one bounded-buffer reverse scan so a
  // missing proof does not repeatedly rescan the journal for each presentation page.
  const calls = await readRecentEventsFromDisk(sessionId, 1, {
    kinds: ['tool_call'], before: Number.POSITIVE_INFINITY,
    acceptEvent: call => call.kind === 'tool_call' && call.turnId === turnId && call.source === 'mcp' &&
      call.call?.conversationId === conversationId && call.call.attribution === 'request_id'
  });
  return calls.length > 0;
}

/** Exact durable ownership proof for a context-limited worker's unresolved pre-silence turn. */
export async function requestBelongsToActiveTurn(
  sessionId: string,
  conversationId: string,
  requestId: string,
  expectedTurnId: string,
  requestOriginMax: number
): Promise<boolean> {
  const summary = await getSession(sessionId);
  if (!summary || summary.conversationId !== conversationId || !summary.activeTurnId) return false;
  const owner = recordedRequestTurn(summary.requestTurns, requestId, conversationId);
  if (!owner || owner.origin > requestOriginMax) return false;
  const expected = responseTurnId(summary.timelineTurns, expectedTurnId);
  return responseTurnId(summary.timelineTurns, owner.turnId) === expected &&
    responseTurnId(summary.timelineTurns, summary.activeTurnId) === expected;
}

/** Durable journal boundary used to distinguish pre-park request ownership from later attribution. */
export async function requestTurnOwnershipCutoff(
  sessionId: string,
  conversationId: string
): Promise<number | null> {
  const entry = await ensureOpen(sessionId);
  await settleSessionWrites(sessionId);
  if (entry.summary.conversationId !== conversationId) return null;
  return Math.max(0, entry.nextSeq - 1);
}

/** Durable terminal boundary for one exact response, with false-end reopening kept authoritative. */
export async function turnEndedDurably(
  sessionId: string,
  conversationId: string,
  expectedTurnId: string
): Promise<boolean> {
  const entry = await ensureOpen(sessionId);
  await settleSessionWrites(sessionId);
  if (entry.summary.conversationId !== conversationId) return false;
  const sameTurn = (turnId: string | null | undefined): boolean =>
    !!turnId && responseTurnId(entry.summary.timelineTurns, turnId) ===
      responseTurnId(entry.summary.timelineTurns, expectedTurnId);
  // A late exact call can reopen a page-reported end. While that response is active again, the
  // historical end is not terminal authority for a parked ceiling worker.
  if (sameTurn(entry.summary.activeTurnId)) return false;
  const recent = await readRecentEventsFromDisk(sessionId, 256, {
    kinds: ['turn_start', 'turn_end', 'user_message', 'assistant_message', 'tool_call', 'page_tool']
  });
  const latest = recent.at(-1);
  // The terminal boundary must itself still be the newest durable work. This rejects an old
  // replayed end when a newer response exists but never published a local turn_start.
  return Boolean(latest?.kind === 'turn_end' && sameTurn(latest.turnId));
}

/**
 * Whether `turnId` answers a question this app delivered itself (a Goal message, a Goal or Loop
 * follow-up its page typed, or an automatic Continue) in a chat that has already run recorded local calls.
 *
 * Recovery refuses a turn that has no recorded call, so that it never reloads a page the app has
 * no part in. A delivered question is the app's own work, and the chat's earlier calls show it is
 * connected: when every turn of that question fails before a tool call, nothing else can ever
 * restart the chat (2026-11-12, #2163: three idle hours with Goal on). A question typed by the
 * person, or a chat that never ran a call, still counts as having none.
 */
export async function deliveredQuestionInWorkingChat(sessionId: string, conversationId: string, turnId: string): Promise<boolean> {
  assertSessionId(sessionId);
  await settleSessionWrites(sessionId);
  const summary = await readAuthoritativeSummary(sessionId);
  if (!summary) return false;
  const turns = summary.timelineTurns;
  const questionId = turns?.[turnId]?.questionId;
  const events = await readEvents(sessionId, { kinds: ['session_start', 'user_message', 'turn_end'] });
  const convUserMessages = userMessagesInConversationSegment(summary, events, conversationId);
  let question = convUserMessages.findLast(event => event.turnId === turnId);
  if (!question && questionId) {
    const turnEnds = events.filter(
      (event): event is Extract<SessionEvent, { kind: 'turn_end' }> => event.kind === 'turn_end'
    );
    if (!earlierCompletedTurnOwnsQuestion(turns, turnId, questionId, turnEnds)) {
      const byQuestion = convUserMessages.findLast(event => event.messageId === questionId);
      if (byQuestion && (!byQuestion.turnId || byQuestion.turnId === turnId)) {
        question = byQuestion;
      }
    }
  }
  // A Goal or Loop follow-up its page typed has no input id; the recorder marks it `automatic` (#1655).
  // A Gemini `cos-mcp-result` continuation has `mcpResult: true` and no `inputId`; ordinary manual
  // user messages have none of these markers and always return false.
  if (
    !question ||
    (
      !injectedUserMessage(question, turns) &&
      !(question.kind === 'user_message' && question.automatic === true) &&
      !isInternalMcpResultMessage(question)
    )
  ) return false;
  const calls = await readRecentEventsFromDisk(sessionId, 1, {
    kinds: ['tool_call'], before: Number.POSITIVE_INFINITY,
    acceptEvent: call => call.kind === 'tool_call' && call.source === 'mcp' &&
      call.call?.conversationId === conversationId && call.call.attribution === 'request_id'
  });
  return calls.length > 0;
}

function isExactMcpCallForConversation(
  event: SessionEvent,
  conversationId: string
): event is Extract<SessionEvent, { kind: 'tool_call' }> {
  return (
    event.kind === 'tool_call' &&
    event.source === 'mcp' &&
    event.call?.conversationId === conversationId &&
    event.call.attribution === 'request_id' &&
    (event.call.attributionMethod === undefined || event.call.attributionMethod === 'request_id')
  );
}

/**
 * Whether `turnId` belongs to an active MCP tool-call chain in `conversationId`:
 * - the turn itself has an attributed MCP `tool_call`, OR
 * - an earlier sibling turn answering the same `questionId` has one, OR
 * - the turn answers a verified Gemini `cos-mcp-result` continuation (`mcpResult === true && !inputId`)
 *   and an attributed MCP `tool_call` exists in `conversationId` at or after the latest
 *   non-`mcpResult` authored `user_message` preceding this continuation.
 */
export async function turnInActiveMcpChain(
  sessionId: string,
  conversationId: string,
  turnId: string
): Promise<boolean> {
  assertSessionId(sessionId);
  if (await turnHasMcpCall(sessionId, conversationId, turnId)) return true;
  const session = await getSession(sessionId);
  if (!session) return false;
  const turns = session.timelineTurns ?? {};
  const turn = turns[turnId];
  const questionId = turn?.questionId;

  const events = await readRecentEventsFromDisk(sessionId, MAX_EVENT_TAIL, {
    kinds: ['session_start', 'user_message', 'tool_call', 'turn_end'],
    before: Number.POSITIVE_INFINITY,
    orderByOrigin: true
  });
  const convUserMessages = userMessagesInConversationSegment(session, events, conversationId);
  const convMcpCalls = events.filter(
    (event): event is Extract<SessionEvent, { kind: 'tool_call' }> =>
      isExactMcpCallForConversation(event, conversationId)
  );
  const turnEnds = events.filter(
    (event): event is Extract<SessionEvent, { kind: 'turn_end' }> => event.kind === 'turn_end'
  );

  const ownUserMessage = convUserMessages.findLast(msg => msg.turnId === turnId);
  const ownIsPlainManual = Boolean(
    ownUserMessage &&
    !isInternalMcpResultMessage(ownUserMessage) &&
    !injectedUserMessage(ownUserMessage, turns) &&
    ownUserMessage.automatic !== true
  );
  const canInheritQuestion = Boolean(
    questionId &&
    !ownIsPlainManual &&
    (!ownUserMessage || !ownUserMessage.messageId || ownUserMessage.messageId === questionId) &&
    !earlierCompletedTurnOwnsQuestion(turns, turnId, questionId, turnEnds)
  );

  if (canInheritQuestion && questionId) {
    const byQuestion = convUserMessages.findLast(msg => msg.messageId === questionId);
    const questionBoundToOtherTurn = Boolean(byQuestion?.turnId && byQuestion.turnId !== turnId);
    if (!questionBoundToOtherTurn) {
      const siblings = new Set(
        Object.entries(turns)
          .filter(([id, entry]) => id !== turnId && entry.questionId === questionId)
          .map(([id]) => id)
      );
      if (siblings.size > 0) {
        const siblingCalls = await readRecentEventsFromDisk(sessionId, 1, {
          kinds: ['tool_call'],
          before: Number.POSITIVE_INFINITY,
          acceptEvent: call => isExactMcpCallForConversation(call, conversationId) && !!call.turnId && siblings.has(call.turnId)
        });
        if (siblingCalls.length > 0) return true;
      }
    }
  }

  let question: Extract<SessionEvent, { kind: 'user_message' }> | undefined = ownUserMessage;
  if (!question && canInheritQuestion && questionId) {
    const byQuestion = convUserMessages.findLast(msg => msg.messageId === questionId);
    if (byQuestion && (!byQuestion.turnId || byQuestion.turnId === turnId)) {
      question = byQuestion;
    }
  }

  if (!question || !isInternalMcpResultMessage(question)) return false;
  const questionPos = positionOf(question);
  let boundaryPos = -1;
  let nextAuthoredPos = Number.POSITIVE_INFINITY;
  for (const msg of convUserMessages) {
    const pos = positionOf(msg);
    if (isInternalMcpResultMessage(msg)) continue;
    if (pos <= questionPos) {
      boundaryPos = pos;
    } else if (pos < nextAuthoredPos) {
      nextAuthoredPos = pos;
      break;
    }
  }
  return convMcpCalls.some(call => {
    const pos = positionOf(call);
    return pos >= boundaryPos && pos < nextAuthoredPos;
  });
}

/**
 * Recorded local execution by any turn that answered the same question as `turnId`.
 *
 * A reload can reopen a question as a new local turn with no work of its own — measured
 * 2026-09-26, three such turns followed a prime whose real turn had run tools for an hour — and
 * judging only the newest turn refused that chat's automatic restart as "no confirmed local tool
 * call". The question the turns share is what the restart continues.
 */
export async function questionHasMcpCall(sessionId: string, conversationId: string, turnId: string): Promise<boolean> {
  if (await turnHasMcpCall(sessionId, conversationId, turnId)) return true;
  if (await deliveredQuestionInWorkingChat(sessionId, conversationId, turnId)) return true;
  const turns = (await getSession(sessionId))?.timelineTurns ?? {};
  const question = turns[turnId]?.questionId;
  if (!question) return false;
  const siblings = new Set(Object.entries(turns).filter(([id, turn]) => id !== turnId && turn.questionId === question).map(([id]) => id));
  if (!siblings.size) return false;
  const calls = await readRecentEventsFromDisk(sessionId, 1, {
    kinds: ['tool_call'], before: Number.POSITIVE_INFINITY,
    acceptEvent: call => call.kind === 'tool_call' && !!call.turnId && siblings.has(call.turnId) && call.source === 'mcp' &&
      call.call?.conversationId === conversationId && call.call.attribution === 'request_id'
  });
  return calls.length > 0;
}

/** Late exact attribution can prove chat health without pretending historical work is new. */
export async function conversationHasMcpCallSince(
  sessionId: string, conversationId: string, startedAt: number, turnId: string | null
): Promise<boolean> {
  assertSessionId(sessionId);
  await settleSessionWrites(sessionId);
  const calls = await readRecentEventsFromDisk(sessionId, 1, {
    kinds: ['tool_call'], before: Number.POSITIVE_INFINITY,
    // Repaired calls may lack a local turn id. Exact conversation and original call
    // time still prove attribution; an explicitly different turn does not.
    acceptEvent: event => event.kind === 'tool_call' && event.source === 'mcp' && event.time >= startedAt &&
      (!event.turnId || event.turnId === turnId) && event.call?.conversationId === conversationId &&
      event.call.attribution === 'request_id'
  });
  return calls.length > 0;
}

let sessionTailCacheEnabled = true;
/** Test/benchmark toggle for fair paired A/B comparison of verified tail vs disk scan. */
export function setSessionTailCacheEnabledForTest(enabled: boolean): void {
  sessionTailCacheEnabled = enabled;
}

/** Coalesced bounded reverse-scan hydration of `entry.tail`, safe against concurrent local/external writes. */
async function hydrateEntryTail(
  sessionId: string,
  entry: OpenSession,
  options?: { populateOnUnstable?: boolean }
): Promise<void> {
  if (entry.tailHydration) {
    await entry.tailHydration;
    if (!options?.populateOnUnstable || (entry.activityHydrated && entry.journalStatKnown) || open.get(sessionId) !== entry) {
      return;
    }
  }
  if (entry.journalWriting) return;
  const run = (async () => {
    const seqBefore = entry.nextSeq;
    const writeGenBefore = entry.journalWriteGen ?? 0;
    const preCanonicalKeys = new Set(entry.messages.keys());
    const statBefore = await statSessionEventsLogStrict(sessionId);
    const recent = await readRecentEventsFromDisk(sessionId, MAX_EVENT_TAIL, { bypassTailCache: true });
    const statAfter = await statSessionEventsLogStrict(sessionId);
    if (open.get(sessionId) !== entry) return;
    const statStable = statBefore !== 'error' && statAfter !== 'error' && sameFileStat(statBefore, statAfter);
    const localUnchanged = entry.nextSeq === seqBefore && !entry.journalWriting && (entry.journalWriteGen ?? 0) === writeGenBefore;
    if (!localUnchanged || (!statStable && !options?.populateOnUnstable)) {
      entry.journalStat = null;
      entry.journalStatKnown = false;
      entry.questionRevision = allocateQuestionRevision();
      return;
    }
    // `readRecentEventsFromDisk` returns projected chronology order; `selectRecentFromTail`
    // relies on ascending `seq` for its backwards early-break. Exclude keys that were canonical
    // before OR after the scan so a row deleted mid-hydration cannot resurrect into `entry.tail`.
    entry.tail = recent
      .filter((event) => {
        const key = messageKey(event);
        return !(key && (preCanonicalKeys.has(key) || entry.messages.has(key)));
      })
      .sort((a, b) => a.seq - b.seq);
    if (entry.tail.some(event => event.kind === 'user_message' || event.kind === 'assistant_message')) {
      entry.hasLegacyInlineOnlyMessages = true;
    }
    // Old canonical messages do not prove that intervening journal rows fitted inside
    // the byte budget. Only the retained journal suffix establishes cursor coverage.
    entry.tailFrom = entry.tail.reduce((first, event) => Math.min(first, event.seq), entry.nextSeq);
    if (statStable) {
      entry.journalStat = statAfter;
      entry.journalStatKnown = true;
    } else {
      entry.journalStat = null;
      entry.journalStatKnown = false;
    }
    entry.activityHydrated = true;
    // Invalidate any cached authored question from prior unverified/external disk state.
    entry.questionRevision = allocateQuestionRevision();
  })();
  entry.tailHydration = run;
  try {
    await run;
  } finally {
    if (entry.tailHydration === run) entry.tailHydration = undefined;
  }
}

/** Verifies `entry.tail` against `events.jsonl`, lazily hydrating cold or invalidated live entries. */
async function ensureVerifiedTail(sessionId: string, entry: OpenSession): Promise<boolean> {
  if (!sessionTailCacheEnabled) return false;
  if (entry.tailHydration || !entry.activityHydrated || !entry.journalStatKnown) {
    await hydrateEntryTail(sessionId, entry);
  }
  if (open.get(sessionId) !== entry || !entry.activityHydrated || !entry.journalStatKnown) return false;
  const currentStat = await statSessionEventsLogStrict(sessionId);
  if (open.get(sessionId) !== entry) return false;
  if (sameFileStat(currentStat, entry.journalStat)) return true;
  if (entry.journalWriting) return false;
  entry.journalStat = null;
  entry.journalStatKnown = false;
  entry.questionRevision = allocateQuestionRevision();
  if (currentStat === 'error') return false;
  await hydrateEntryTail(sessionId, entry);
  return open.get(sessionId) === entry && entry.activityHydrated && entry.journalStatKnown &&
    sameFileStat(await statSessionEventsLogStrict(sessionId), entry.journalStat);
}

async function readRecentEventsFromDisk(
  sessionId: string,
  limit: number,
  options: Pick<ReadOptions, 'kinds' | 'agent'> & {
    maxBytes?: number; before?: number; after?: number; acceptEvent?: (event: SessionEvent) => boolean; orderByOrigin?: boolean; byResidence?: boolean; bypassTailCache?: boolean;
  } = {}
): Promise<SessionEvent[]> {
  const cap = Math.max(1, Math.min(MAX_EVENT_TAIL, Math.floor(limit)));
  const active = open.get(sessionId);
  if (sessionTailCacheEnabled && !options.bypassTailCache && active && await ensureVerifiedTail(sessionId, active)) {
    const fromTail = selectRecentFromTail(active, cap, options);
    if (fromTail !== null) return fromTail;
  }
  const needsMessages =
    !options.kinds || options.kinds.includes('user_message') || options.kinds.includes('assistant_message') ||
    options.kinds.includes('native_image') || options.kinds.includes('tool_call');
  const messages = needsMessages ? active?.messages ?? (await readCanonicalMessages(sessionId)) : new Map<string, CanonicalEvent>();
  // Pre-canonical sessions could append every streaming revision of one stable website
  // message to events.jsonl. This reader builds a *presentation* tail, so those revisions are
  // one logical row here just as a canonical message is one row today. Because the journal is
  // scanned newest-first, the first key seen is the latest revision; duplicates must not spend
  // the row cap or a long old answer can hide every earlier user turn from Goal/history tails.
  const legacyMessageKeys = new Set<string>();
  const rawTail: SessionEvent[] = [];
  const sequence = options.byResidence ? residenceOf : options.orderByOrigin ? positionOf : workSequence;
  const forward = options.after !== undefined;
  let replaced = 0;
  let oldestIndex = -1;
  let oldestSeq = Number.POSITIVE_INFINITY;
  const recomputeOldest = (): void => {
    oldestIndex = 0;
    oldestSeq = sequence(rawTail[0]!);
    for (let j = 1; j < rawTail.length; j++) {
      const s = sequence(rawTail[j]!);
      if (s <= oldestSeq) {
        oldestSeq = s;
        oldestIndex = j;
      }
    }
  };
  let reachedStart = false;
  const scanning = () => !reachedStart;
  let damaged = 0;
  // Explicit history navigation may seek beyond the recent-tail budget. It streams backwards
  // in fixed chunks and retains only this page, never materializing the complete journal.
  const readBudget = options.before === undefined && !forward ? Math.max(64 * 1024, Math.min(MAX_RECENT_READ_BYTES, options.maxBytes ?? MAX_RECENT_READ_BYTES)) : Number.POSITIVE_INFINITY;

  const kindNeedles = !forward && options.kinds?.length
    ? options.kinds.map(k => Buffer.from(`"kind":"${k}"`, 'utf8'))
    : null;
  const accept = (line: Buffer): void => {
    if (!scanning() || line.length === 0) return;
    if (line.length > MAX_LINE_BYTES) {
      damaged += 1;
      return;
    }
    if (kindNeedles && rawTail.length < cap && !lineMatchesKindsBuffer(line, kindNeedles)) {
      return;
    }
    let parsed: SessionEvent;
    try {
      parsed = JSON.parse(line.toString('utf8')) as SessionEvent;
    } catch {
      damaged += 1;
      return;
    }
    if (typeof parsed?.seq !== 'number' || typeof parsed?.kind !== 'string') {
      damaged += 1;
      return;
    }
    // A late label/status revision can have an old work sequence. Filling the
    // row cap with it is not proof that we reached the newest actual work.
    const full = !forward && rawTail.length === cap;
    if (full && parsed.seq < oldestSeq) { reachedStart = true; return; }
    // Journal sequence is append ordered. Canonical revisions are joined below;
    // crossing the forward origin boundary retires this backwards scan.
    if (forward && parsed.seq <= options.after!) { reachedStart = true; return; }
    const parsedSeq = sequence(parsed);
    if (full && parsedSeq <= oldestSeq) return;
    if (options.before !== undefined && parsedSeq >= options.before) return;
    if (forward && parsedSeq <= options.after!) return;
    if (options.kinds && !options.kinds.includes(parsed.kind)) return;
    if (options.agent && parsed.agent !== options.agent) return;
    if (options.acceptEvent && !options.acceptEvent(parsed)) return;
    const key = messageKey(parsed);
    if (key) {
      if (messages.has(key) || legacyMessageKeys.has(key)) return;
      legacyMessageKeys.add(key);
    }
    if (rawTail.length < cap) {
      const idx = rawTail.length;
      rawTail.push(parsed);
      if (!forward && parsedSeq <= oldestSeq) {
        oldestSeq = parsedSeq;
        oldestIndex = idx;
      }
    } else if (forward) {
      rawTail[replaced++ % cap] = parsed;
    } else if (parsedSeq > oldestSeq) {
      rawTail[oldestIndex] = parsed;
      recomputeOldest();
    }
  };

  const file = path.join(sessionDir(sessionId), 'events.jsonl');
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  let cursor = 0;
  try {
    handle = await fs.open(file, 'r');
    cursor = (await handle.stat()).size;
    let bytes = 0;
    let carry = Buffer.alloc(0);
    while (cursor > 0 && scanning() && bytes < readBudget) {
      const wanted = Math.min(64 * 1024, cursor, readBudget - bytes);
      if (wanted <= 0) break;
      cursor -= wanted;
      const buffer = Buffer.allocUnsafe(wanted);
      const { bytesRead } = await handle.read(buffer, 0, wanted, cursor);
      const joined = Buffer.concat([buffer.subarray(0, bytesRead), carry]);
      bytes += bytesRead;
      const firstNewline = joined.indexOf(0x0a);
      if (firstNewline < 0) {
        // A corrupt/no-newline tail used to repeatedly copy the complete 8 MiB budget:
        // 64 KiB + 128 KiB + ... . Retain only one maximum event while seeking a boundary.
        if (joined.length > MAX_LINE_BYTES + 1) damaged += 1;
        carry = joined.subarray(0, Math.min(joined.length, MAX_LINE_BYTES + 1));
        continue;
      }
      carry = joined.subarray(0, firstNewline);
      const complete = joined.subarray(firstNewline + 1);
      let endAt = complete.length;
      for (let at = complete.length - 1; at >= 0 && scanning(); at--) {
        if (complete[at] !== 0x0a) continue;
        const line = complete.subarray(at + 1, endAt);
        if (line.length > 0) accept(line);
        endAt = at;
      }
      if (scanning() && endAt > 0) accept(complete.subarray(0, endAt));
    }
    if (cursor === 0 && scanning() && carry.length > 0) accept(carry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }

  const candidates: SessionEvent[] = [...rawTail];
  for (const message of messages.values()) {
    if (message.kind === 'assistant_message' && message.retracted === true) continue;
    if (options.before !== undefined && sequence(message) >= options.before) continue;
    if (forward && sequence(message) <= options.after!) continue;
    if (options.kinds && !options.kinds.includes(message.kind)) continue;
    if (options.agent && message.agent !== options.agent) continue;
    if (options.acceptEvent && !options.acceptEvent(message)) continue;
    candidates.push(message);
  }
  candidates.sort((left, right) => sequence(left) - sequence(right));
  const selected = forward ? candidates.slice(0, cap) : candidates.slice(Math.max(0, candidates.length - cap));
  reportUnreadableRecentEvents(sessionId, damaged, cursor === 0 && scanning());
  const timeline = active?.summary ?? (await readAuthoritativeSummary(sessionId));
  return chronological(projectTimeline(selected, timeline?.timelineTurns, timeline?.requestTurns, messages.values()));
}

/** Browser projection joins committed writes without forcing the debounced metadata to disk.
 * A cold store hydrates one bounded journal tail. Thereafter the existing append/message owners
 * maintain it, including revisions whose origin is older than the browser cursor. */
function resolveActivityHeaders(entry: OpenSession): NonNullable<OpenSession['activityHeaderCache']> {
  const cached = entry.activityHeaderCache;
  if (cached && cached.questionRevision === entry.questionRevision && cached.conversationId === entry.summary.conversationId) {
    return cached;
  }
  let openingUserMessage: Extract<SessionEvent, { kind: 'user_message' }> | null = null;
  let resumeUserMessage: Extract<SessionEvent, { kind: 'user_message' }> | null = null;
  const considerUser = (event: SessionEvent): void => {
    if (event.kind !== 'user_message') return;
    const position = event.origin ?? event.seq;
    if (!openingUserMessage) {
      openingUserMessage = event;
    } else {
      const openPos = openingUserMessage.origin ?? openingUserMessage.seq;
      if (position < openPos || (position === openPos && event.seq < openingUserMessage.seq)) {
        openingUserMessage = event;
      }
    }
    if (continuationMarkerOf(event.message.text)?.kind === 'RESUME') {
      if (!resumeUserMessage) {
        resumeUserMessage = event;
      } else {
        const resumePos = resumeUserMessage.origin ?? resumeUserMessage.seq;
        if (position > resumePos || (position === resumePos && event.seq < resumeUserMessage.seq)) {
          resumeUserMessage = event;
        }
      }
    }
  };
  for (const event of entry.tail) considerUser(event);
  for (const event of entry.messages.values()) considerUser(event);
  const resumeRow = resumeUserMessage as Extract<SessionEvent, { kind: 'user_message' }> | null;
  const header: NonNullable<OpenSession['activityHeaderCache']> = {
    questionRevision: entry.questionRevision,
    conversationId: entry.summary.conversationId,
    openingUserMessage,
    resumeUserMessage: resumeRow,
    resumeBoundary: resumeRow ? resumeRow.origin ?? resumeRow.seq : 0
  };
  entry.activityHeaderCache = header;
  return header;
}

type GeminiTranscriptAnchor = {
  role: 'user' | 'assistant'; digest: string; renderDigest?: string; partial?: true;
  resultForTurn?: string;
  completedMissingFinal?: true;
};

// Display-only. Never expose attachment metadata or reuse this as a receipt,
// an active-turn transcript, a missing-final proof or a Stop target.
type GeminiReplayPrefix = {
  sessionId: string; conversationId: string; completeDocument?: true;
  rows: { role: 'user' | 'assistant'; digest: string; renderDigest?: string;
    attachment?: true; mcpReceipt?: true; stoppedPartial?: true }[];
};

// An older build could record a complete new document as anonymous assistant
// observations followed by user observations. Do not collapse any of them.
// Only certify that exact observed document, including unexplained user rows,
// bracketed by a stopped file turn and the next confirmed, completed exchange.
function observedGeminiDocument(rows: MessageEvent[], entry: OpenSession, endId: string): MessageEvent[] | null {
  const first = rows.findIndex(r => r.kind === 'assistant_message' && !r.turnId);
  if (first < 0) return null;
  const turns = entry.summary.timelineTurns;
  const firstFresh = rows.findIndex((r, i) => i > first && r.kind === 'user_message' && r.inputDelivery === 'confirmed');
  if (!turns || firstFresh < 0) return null;
  const before = rows.slice(0, first), observed = rows.slice(first, firstFresh + 2);
  const fresh = observed.at(-2), final = observed.at(-1);
  const pairs = rows.slice(firstFresh);
  if (pairs.length % 2 || pairs.at(-1)?.turnId !== endId) return null;
  const slot = (r: MessageEvent) => /^gemini-turn-([a-z0-9]+)-(\d+):message$/.exec(r.messageId ?? '');
  const group = slot(observed[0]!)?.[1];
  if (!group || observed.some(row => slot(row)?.[1] !== group) || before.some(row => slot(row)?.[1] === group) ||
      fresh?.kind !== 'user_message' || final?.kind !== 'assistant_message' || !final.turnId) return null;
  // Subsequent clean exchanges can come from later documents. Accept each
  // only with its own authored, confirmed question and closed timeline span.
  let previousEnd = 0;
  for (let i = 0; i < pairs.length; i += 2) {
    const q = pairs[i]!, a = pairs[i + 1]!;
    if (q.kind !== 'user_message' || !q.inputId || q.inputDelivery !== 'confirmed' || !q.observedAuthored ||
        q.attachments?.length || q.mcpResult || a.kind !== 'assistant_message' || !a.final || !a.turnId ||
        !slot(q) || slot(q)?.[1] !== slot(a)?.[1] || Number(slot(q)![2]) >= Number(slot(a)![2])) return null;
    const turn = turns[a.turnId];
    if (!turn?.endOrigin || turn.questionId !== q.messageId ||
        !(previousEnd < (q.origin ?? q.seq) && (q.origin ?? q.seq) < turn.origin &&
          turn.origin < (a.origin ?? a.seq) && (a.origin ?? a.seq) < turn.endOrigin) ||
        !entry.tail.some(e => e.seq === turn.endOrigin && e.kind === 'turn_end' &&
          e.turnId === a.turnId && e.outcome === 'completed')) return null;
    previousEnd = turn.endOrigin;
  }
  const start = turns[final.turnId]!.origin;
  const stop = entry.tail.findLast(e => e.seq < start && (e.kind === 'turn_start' || e.kind === 'turn_end'));
  if (stop?.kind !== 'turn_end' || stop.outcome !== 'stopped' || !stop.turnId ||
      (observed[0]!.origin ?? observed[0]!.seq) <= stop.seq || (fresh.origin ?? fresh.seq) >= start ||
      (final.origin ?? final.seq) <= start) return null;
  const file = before.findLast(r => r.kind === 'user_message');
  if (file?.kind !== 'user_message' || !file.attachments?.length ||
      turns[stop.turnId]?.questionId !== file.messageId) return null;
  const batch = observed.slice(0, -2);
  const split = batch.findIndex(r => r.kind === 'user_message');
  if (split < 2) return null;
  const known = before.filter(r => r.kind === 'assistant_message' && r.turnId && r.final).slice(-split);
  const echoed = batch.slice(split);
  if (known.length !== split || batch.slice(0, split).some((r, i) => r.kind !== 'assistant_message' ||
      !r.final || !!r.turnId || r.message.text !== known[i]!.message.text) ||
      echoed.some(r => r.kind !== 'user_message' || r.observedAuthored || r.inputId || r.mcpResult || r.attachments?.length) ||
      echoed.at(-1)?.message.text !== file.message.text) return null;
  // The final file question and at least one predecessor must have been
  // confirmed and echoed in order. The entire snapshot still has to match.
  const questions = before.filter(r => r.kind === 'user_message' && r.inputId && r.inputDelivery === 'confirmed');
  const previous = questions.at(-2);
  if (questions.at(-1) !== file || !previous || previous.message.text === file.message.text ||
      !echoed.slice(0, -1).some(r => r.message.text === previous.message.text)) return null;
  const ordered = observed.slice().sort((a,b) => Number(slot(a)![2]) - Number(slot(b)![2]));
  if (ordered.at(-2) !== fresh || ordered.at(-1) !== final ||
      ordered.some((r, i) => !Number.isSafeInteger(Number(slot(r)![2])) ||
        (i > 0 && Number(slot(r)![2]) <= Number(slot(ordered[i-1]!)![2])))) return null;
  return ordered.concat(pairs.slice(2));
}

type GeminiRecoveryProjection = {
  geminiReplayPrefix?: GeminiReplayPrefix;
  geminiTranscriptAnchors?: GeminiTranscriptAnchor[];
  missingFinalTurn?: { turnId: string; questionId: string; endTime: number };
};

// The transcript prefix is a boot-only payload, but its missing-final authority
// is current state, not a cursor delta. Re-evaluate it on every eligible read so
// slow hydration retains its proof and a subsequent final/question revokes it.
function geminiTranscriptProjection(entry: OpenSession, includeAnchors: boolean): GeminiRecoveryProjection {
  const summary = entry.summary;
  if (normalizeChatProvider(summary.provider) !== 'gemini' || summary.chatIds.length !== 1) return {};
  const active = summary.activeTurnId;
  const mayRecover = !active && summary.lastTurnOutcome === 'completed' && !!summary.timelineTurns;
  if (!includeAnchors && !mayRecover) return {};
  const fullCanonical = [...entry.messages.values()].filter(event => event.kind === 'user_message' || event.kind === 'assistant_message');
  const historical = hasHistoricalGeminiEdit(fullCanonical);
  const branch = historical ? geminiActiveBranchRows(fullCanonical, summary) : null;
  // Never hydrate a replaced suffix, and never guess a partial path. Missing
  // final recovery stays disabled for this first scoped historical Edit.
  if (historical && !branch) return {};
  const canonical = branch ? branch.map(row => row.event.messageId === row.nativeId ? row.event :
    fullCanonical.find(candidate => candidate.kind === row.event.kind && candidate.messageId === row.nativeId) ?? row.event) : fullCanonical;
  const finalAssistantTurns = new Set(canonical
    .filter(event => event.kind === 'assistant_message' && event.final === true && event.retracted !== true && !!event.turnId)
    .map(event => event.turnId!));
  const rows = canonical
    .filter(event => event.kind === 'user_message' ||
      (event.retracted !== true && (event.final === true || !event.turnId || !finalAssistantTurns.has(event.turnId))));
  if (!branch) rows.sort((a, b) => (a.origin ?? a.seq) - (b.origin ?? b.seq));
  const clean = (value: string) => value.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim();
  if (!rows.length || rows.length > 80 ||
      rows.reduce((sum, row) => sum + row.message.text.length, 0) > 256000 || !rows.every(row =>
        !!row.messageId && !row.message.truncated && clean(row.message.text).length > 0)) return {};
  if (rows.some(row => row.kind === 'user_message' && row.attachments?.length)) {
    // A single file prevents authoritative transcript reconstruction. On an
    // idle, closed branch it need not erase all earlier presentation evidence.
    if (!includeAnchors || active || historical || !summary.conversationId ||
        summary.chatIds[0] !== summary.conversationId || canonical.some(row => row.kind === 'assistant_message' && row.retracted) ||
        !rows.every(row => /^gemini-turn-[a-z0-9]+-\d+:message$/.test(row.messageId ?? '') &&
          (row.kind !== 'user_message' || !row.conversationId || row.conversationId === summary.conversationId))) return {};
    const boundary = entry.tail.findLast(event => event.kind === 'turn_start' || event.kind === 'turn_end');
    if (boundary?.kind !== 'turn_end' || !boundary.turnId ||
        (boundary.outcome !== 'stopped' && boundary.outcome !== 'completed') ||
        summary.timelineTurns?.[boundary.turnId]?.endOrigin !== boundary.seq ||
        (rows.at(-1)!.origin ?? rows.at(-1)!.seq) >= boundary.seq) return {};
    const stopped = new Set(entry.tail.filter(e => e.kind === 'turn_end' && e.outcome === 'stopped').map(e => e.turnId));
    const observed = boundary.outcome === 'completed' ? observedGeminiDocument(rows, entry, boundary.turnId) : null;
    // Do not salvage fragments of an unproven anonymous document.
    if (!observed && rows.some(row => row.kind === 'assistant_message' && (!row.turnId ||
        (row.final !== true && !stopped.has(row.turnId))))) return {};
    return { geminiReplayPrefix: { sessionId: summary.id, conversationId: summary.conversationId,
      ...(observed ? { completeDocument: true as const } : {}),
      rows: (observed ?? rows).map(row => ({
        role: row.kind === 'user_message' ? 'user' : 'assistant',
        digest: createHash('sha256').update(clean(row.message.text), 'utf8').digest('hex'),
        ...(row.kind === 'user_message' && row.attachments?.length ? { attachment: true as const } : {}),
        ...(row.kind === 'assistant_message' && row.final !== true ? { stoppedPartial: true as const } : {}),
        ...(row.kind === 'user_message' && row.mcpResult === true ? { mcpReceipt: true as const } : {}),
        ...(row.kind === 'user_message' && !row.attachments?.length &&
            (row.mcpResult === true || (row.inputId && row.inputDelivery === 'confirmed')) ?
          { renderDigest: createHash('sha256').update(row.message.text.replace(/\s+/g, ''), 'utf8').digest('hex') } : {})
      })) } };
  }
  const last = rows.at(-1);
  const lastAuthored = rows.findLast(row => row.kind === 'user_message' && !row.mcpResult);
  let resultForTurn: string | undefined;
  let missingFinalTurn: GeminiRecoveryProjection['missingFinalTurn'];
  const turn = active && summary.timelineTurns?.[active];
  if (!historical && active && turn && turn.questionId && last?.kind === 'user_message' && last.mcpResult === true &&
      (last.origin ?? last.seq) > turn.origin && lastAuthored?.messageId === turn.questionId) {
    resultForTurn = active;
  } else if (!historical && mayRecover && last?.kind === 'user_message' && last.mcpResult === true) {
    let latestTurnId: string | null = null;
    let latestTurn: NonNullable<SessionSummary['timelineTurns']>[string] | null = null;
    for (const [tid, info] of Object.entries(summary.timelineTurns!)) {
      if (!latestTurn || info.origin > latestTurn.origin) {
        latestTurnId = tid;
        latestTurn = info;
      }
    }
    const lastPos = last.origin ?? last.seq;
    // The latest durable lifecycle boundary, not just a summary flag from
    // another turn, must be the exact completed turn containing this receipt.
    const boundary = entry.tail.findLast(event => event.kind === 'turn_start' || event.kind === 'turn_end');
    if (latestTurnId && latestTurn && latestTurn.questionId && latestTurn.endOrigin !== undefined &&
        boundary?.kind === 'turn_end' && boundary.outcome === 'completed' && boundary.turnId === latestTurnId &&
        boundary.seq === latestTurn.endOrigin &&
        lastPos > latestTurn.origin && lastPos < latestTurn.endOrigin &&
        lastAuthored?.messageId === latestTurn.questionId && !finalAssistantTurns.has(latestTurnId) &&
        !canonical.some(event => event.kind === 'assistant_message' && event.final === true &&
          event.retracted !== true && (event.origin ?? event.seq) > lastPos)) {
      resultForTurn = latestTurnId;
      missingFinalTurn = { turnId: latestTurnId, questionId: latestTurn.questionId, endTime: boundary.time };
    }
  }
  const projection: GeminiRecoveryProjection = missingFinalTurn ? { missingFinalTurn } : {};
  if (includeAnchors) {
    const anchors: GeminiTranscriptAnchor[] = rows.map(row => ({ role: row.kind === 'user_message' ? 'user' : 'assistant',
      digest: createHash('sha256').update(clean(row.message.text), 'utf8').digest('hex'),
      ...((row.kind === 'assistant_message' && row.final !== true) ||
          (row.kind === 'user_message' && (row.mcpResult === true || (row.inputId && row.inputDelivery === 'confirmed'))) ? {
        renderDigest: createHash('sha256').update(row.message.text.replace(/\s+/g, ''), 'utf8').digest('hex')
      } : {}),
      ...(row.kind === 'assistant_message' && row.final !== true ? { partial: true as const } : {}) }));
    if (resultForTurn) {
      anchors[anchors.length - 1]!.resultForTurn = resultForTurn;
      if (missingFinalTurn) anchors[anchors.length - 1]!.completedMissingFinal = true;
    }
    projection.geminiTranscriptAnchors = anchors;
  }
  return projection;
}

export async function readActivityEvents(sessionId: string, since: number, limit = 1200): Promise<{
  events: SessionEvent[]; reset: boolean; resumeBoundary: number;
  geminiReplayPrefix?: GeminiReplayPrefix;
  geminiTranscriptAnchors?: GeminiTranscriptAnchor[];
  missingFinalTurn?: { turnId: string; questionId: string; endTime: number };
  openingUserMessage: Extract<SessionEvent, { kind: 'user_message' }> | null;
  resumeUserMessage: Extract<SessionEvent, { kind: 'user_message' }> | null;
}> {
  const cursor = Number.isFinite(since) ? Math.max(0, since) : 0;
  const openEntry = open.get(sessionId);
  if (
    openEntry &&
    openEntry.activityHydrated &&
    openEntry.journalStatKnown &&
    !openEntry.tailHydration &&
    openEntry.pendingWrites === 0 &&
    cursor > 0 &&
    cursor >= openEntry.nextSeq &&
    cursor >= openEntry.tailFrom &&
    openEntry.activityHeaderCache &&
    openEntry.activityHeaderCache.questionRevision === openEntry.questionRevision &&
    openEntry.activityHeaderCache.conversationId === openEntry.summary.conversationId
  ) {
    openEntry.lastAccessedAt = Date.now();
    const header = openEntry.activityHeaderCache;
    return {
      events: [],
      reset: false,
      resumeBoundary: header.resumeBoundary,
      openingUserMessage: header.openingUserMessage,
      resumeUserMessage: header.resumeUserMessage,
      ...geminiTranscriptProjection(openEntry, false)
    };
  }
  const entry = await ensureOpen(sessionId);
  return enqueueSessionOperation(entry, 'activity read', async () => {
    if (entry.tailHydration) await entry.tailHydration;
    if (open.get(sessionId) === entry && (!entry.activityHydrated || !entry.journalStatKnown)) {
      await hydrateEntryTail(sessionId, entry, { populateOnUnstable: true });
    }
    const cap = Math.max(1, Math.min(MAX_EVENT_TAIL, Math.floor(limit)));
    const reset = cursor < entry.tailFrom && !(cursor === 0 && entry.tailFrom === 1);
    // All canonical messages remain authoritative after tail eviction and message revision.
    const { openingUserMessage, resumeUserMessage, resumeBoundary } = resolveActivityHeaders(entry);
    if (cursor > 0 && !reset) {
      const delta: SessionEvent[] = [];
      let low = 0;
      let high = entry.tail.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (entry.tail[mid]!.seq < cursor) low = mid + 1;
        else high = mid;
      }
      for (let i = low; i < entry.tail.length; i++) delta.push(entry.tail[i]!);
      for (const message of entry.messages.values()) {
        if (message.seq >= cursor) delta.push(message);
      }
      const selected = delta.length > 1
        ? delta.sort((a, b) => a.seq - b.seq).slice(0, cap)
        : delta.slice(0, cap);
      return {
        events: selected.length === 0
          ? []
          : chronological(projectTimeline(selected, entry.summary.timelineTurns, entry.summary.requestTurns, entry.messages.values())),
        reset: false,
        resumeBoundary,
        openingUserMessage,
        resumeUserMessage,
        ...geminiTranscriptProjection(entry, false)
      };
    }
    const candidates = [...entry.tail, ...entry.messages.values()].sort((a, b) => a.seq - b.seq);
    const selected = candidates.filter((event) => !(event.kind === 'assistant_message' && event.retracted === true)).slice(-cap);
    // The activity cursor covers the journal suffix, not canonical message
    // shards. A reset can therefore be true even for a two-message chat.
    // Derive the complete ordered prefix from canonical rows, independently
    // of the bounded presentation feed. This is observation-only evidence.
    return { events: chronological(projectTimeline(selected, entry.summary.timelineTurns, entry.summary.requestTurns, entry.messages.values())), reset: reset || (cursor === 0 && candidates.length > cap), resumeBoundary,
      openingUserMessage, resumeUserMessage, ...geminiTranscriptProjection(entry, cursor === 0) };
  });
}

export async function readSessionUserQuestionDigests(
  sessionId: string,
  messageId: string | null | undefined
): Promise<{ digest: string; renderDigest: string } | null> {
  if (!messageId) return null;
  const entry = await ensureOpen(sessionId);
  return enqueueSessionOperation(entry, 'question digest read', async () => {
    const row = entry.messages.get(`user_message\u0000${messageId}`);
    if (!row || row.kind !== 'user_message' || row.message.truncated || row.attachments?.length) return null;
    const clean = row.message.text.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim();
    if (!clean) return null;
    return {
      digest: createHash('sha256').update(clean, 'utf8').digest('hex'),
      renderDigest: createHash('sha256').update(row.message.text.replace(/\s+/g, ''), 'utf8').digest('hex')
    };
  });
}

/**
 * Reads one exact tool record that the browser's bounded activity projection has already
 * hydrated. This is deliberately not a history lookup: opening a disclosure must never open a
 * session, scan its journal, or resolve an overflow asset independently of `/activity`.
 */
export async function readHydratedActivityCall(
  sessionId: string,
  conversationId: string,
  callId: string,
  detailRevision: number
): Promise<Extract<SessionEvent, { kind: 'tool_call' }> | null> {
  const entry = open.get(sessionId);
  if (!entry || !entry.activityHydrated || entry.summary.conversationId !== conversationId) return null;
  return enqueueSessionOperation(entry, 'activity call detail', async () => {
    // The entry may have been closed/replaced while this read waited behind an accepted write.
    if (open.get(sessionId) !== entry || !entry.activityHydrated || entry.summary.conversationId !== conversationId) return null;
    const exact = (event: SessionEvent | undefined): event is Extract<SessionEvent, { kind: 'tool_call' }> =>
      event?.kind === 'tool_call' &&
      event.seq === detailRevision &&
      event.call.callId === callId &&
      event.call.conversationId === conversationId;

    // Canonical background-process revisions supersede every ordinary copy. A stale requested
    // revision therefore fails closed here instead of falling back to the launch in `tail`.
    const canonical = entry.messages.get(`tool_call\u0000${callId}`);
    if (canonical) return exact(canonical) ? canonical : null;

    // `tail` is already the bounded in-memory suffix owned by readActivityEvents(). Its public
    // ordering is chronology/origin based, so choose the greatest canonical revision explicitly.
    const newest = entry.tail.reduce<Extract<SessionEvent, { kind: 'tool_call' }> | null>((held, event) =>
      event.kind === 'tool_call' && event.call.callId === callId && (!held || event.seq > held.seq) ? event : held, null);
    return newest && exact(newest) ? newest : null;
  });
}

/** Recorded edits already said to be unreadable, so a card drawn again does not say it again. */
const unreadableEdits = new Set<string>();
function noteUnreadableEdit(assetId: string, why: string): void {
  if (unreadableEdits.has(assetId)) return;
  if (unreadableEdits.size >= 256) unreadableEdits.delete(unreadableEdits.values().next().value!);
  unreadableEdits.add(assetId);
  logWarn(`turn changes: recorded edit ${assetId.slice(0, 12)} ${why}; its file shows approximate counts`);
}

/** One recorded edit's before and after by its stored asset (#1827); null when gone, too large or damaged. */
export async function readEditReviewAsset(sessionId: string, assetId: string): Promise<{ before: string; after: string } | null> {
  assertSessionId(sessionId);
  const data = await readAsset(sessionId, assetId, 512 * 1024);
  if (!data) { noteUnreadableEdit(assetId, 'is missing or too large'); return null; }
  try {
    const parsed = JSON.parse(data.toString('utf8')) as { before?: unknown; after?: unknown };
    if (typeof parsed.before === 'string' && typeof parsed.after === 'string') return { before: parsed.before, after: parsed.after };
  } catch { /* said below */ }
  noteUnreadableEdit(assetId, 'is damaged');
  return null;
}

/** Retrieves one immutable, bounded edit artifact by its durable session/call/index identity. */

export async function readToolEditReview(sessionId: string, callId: string, changeIndex: number,
  allowed?: (event: Extract<SessionEvent, { kind: 'tool_call' }>, index: number) => Promise<boolean>
): Promise<ToolEditReview | null> {
  assertSessionId(sessionId);
  if (!/^[0-9a-f-]{36}$/i.test(callId) || !Number.isSafeInteger(changeIndex) || changeIndex < 0 || changeIndex >= 64) return null;
  await settleSessionWrites(sessionId);
  const [event] = await readRecentEventsFromDisk(sessionId, 1, {
    kinds: ['tool_call'], before: Number.POSITIVE_INFINITY,
    acceptEvent: value => value.kind === 'tool_call' && value.call.callId === callId
  });
  if (event?.kind !== 'tool_call' || event.call.callId !== callId) return null;
  const change = event.call.changes?.[changeIndex];
  if (!change?.reviewAssetId) return null;
  const data = await readAsset(sessionId, change.reviewAssetId, 512 * 1024);
  if (!data) return null;
  try {
    const parsed = JSON.parse(data.toString('utf8')) as { before?: unknown; after?: unknown };
    if (typeof parsed.before !== 'string' || typeof parsed.after !== 'string') return null;
    if (allowed && !await allowed(event, changeIndex)) return null;
    return { callId, changeIndex, path: change.path, added: change.added, removed: change.removed,
      baseText: parsed.before, currentText: parsed.after };
  } catch { return null; }
}

/**
 * Atomically keeps only the supplied tool calls in an Unattributed activity session.
 *
 * This is deliberately not a general history editor. 1.8.2 uses it for one deterministic
 * migration: calls whose exact request-id owner is now known are copied to that owner's
 * session, then removed from the legacy Unattributed bucket. Unknown calls remain under the
 * same local session id. Re-sequencing is safe here because this bucket has no ChatGPT
 * conversation, canonical messages, or turn lifecycle: it is only a holding area for calls.
 */
export function rewriteUnattributedToolCalls(
  sessionId: string,
  calls: readonly Extract<SessionEvent, { kind: 'tool_call' }>[],
  scannedThroughSeq: number,
  deleteEmpty = false
): Promise<{ retained: number; deleted: boolean }> {
  return withOpenSessionOperation(sessionId, 'unattributed repair', async (entry, { isQueueTail }) => {
    if (entry.summary.conversationId !== null || entry.summary.title !== UNATTRIBUTED_SESSION_TITLE) {
      throw new Error(`Session ${sessionId} is not an Unattributed activity bucket`);
    }

    // `calls` is the repairer's snapshot of rows that were still unattributed. New MCP calls can
    // append to this same holding bucket while the repair is pre-copying assets/destinations. The
    // session queue orders those appends before this rewrite, but blindly writing only the old
    // snapshot would then erase them. Read the now-serialized journal and retain every tool call
    // that appeared after the snapshot's high-water seq. Appends that arrive after this operation
    // has been queued naturally run after the rewrite and receive fresh sequence numbers.
    const concurrentCalls: Extract<SessionEvent, { kind: 'tool_call' }>[] = [];
    try {
      const raw = await fs.readFile(path.join(sessionDir(sessionId), 'events.jsonl'), 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line) as SessionEvent;
          if (event.kind === 'tool_call' && event.seq > scannedThroughSeq) concurrentCalls.push(event);
        } catch {
          // Legacy damaged rows were already excluded by the deterministic repair snapshot. The
          // general reader reports those separately; do not make this narrowly-scoped migration
          // fail after all destination copies succeeded because of an unrelated torn legacy line.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const start: SessionEvent = {
      seq: 1,
      time: entry.summary.startedAt,
      source: 'app',
      kind: 'session_start',
      conversationId: null,
      title: entry.summary.title
    };
    const retainedCalls = [...calls, ...concurrentCalls].sort((left, right) => left.seq - right.seq);
    // Only the recorder can prove this is not its writable bucket: a live call may hold
    // that bucket's id while preparing assets outside this queue. For inactive history,
    // the empty check and deletion share the same queue operation as concurrent-row capture.
    if (deleteEmpty && retainedCalls.length === 0 && isQueueTail()) {
      if (entry.metaTimer) clearTimeout(entry.metaTimer);
      clearPendingMessageWrites(entry);
      await fs.rm(sessionDir(sessionId), { recursive: true, force: true });
      if (open.get(sessionId) === entry) {
        open.delete(sessionId);
        latestQuestionCache.delete(sessionId);
        if (open.size === 0) stopIdleSessionEvictionTimer();
      }
      invalidateJournalOffsetIndex(sessionId);
      invalidateAssetUsage(sessionId);
      publishAttachmentRemoval(sessionId);
      return { retained: 0, deleted: true };
    }
    const kept: SessionEvent[] = [start, ...retainedCalls.map((event, index) => ({ ...event, seq: index + 2 }))];

    const target = path.join(sessionDir(sessionId), 'events.jsonl');
    const tmp = `${target}.repair-${process.pid}-${Date.now()}.tmp`;
    await fs.writeFile(tmp, kept.map((event) => `${JSON.stringify(event)}\n`).join(''), 'utf8');
    entry.journalStat = null;
    entry.journalStatKnown = false;
    entry.journalWriteGen = (entry.journalWriteGen ?? 0) + 1;
    entry.questionRevision = allocateQuestionRevision();
    invalidateJournalOffsetIndex(sessionId);
    await fs.rename(tmp, target);

    const staged: SessionSummary = {
      ...entry.summary,
      updatedAt: entry.summary.startedAt,
      events: 0,
      requestTurns: {},
      userMessages: 0,
      toolCalls: 0,
      lastToolCallAt: null,
      lastToolActivity: null,
      lastAssistantFinalAt: null,
      lastAnswerLine: null,
      approvalWaitingAt: null,
      lastTurnEndAt: null,
      lastFinishReportAt: null,
      processExitNonzero: 0,
      toolRejected: 0,
      toolInternalErrors: 0,
      errors: 0,
      estimatedTokens: 0,
      contextTokens: 0,
      lastHandoffId: null,
      lastHandoffAt: null,
      lastCommittedResumeHandoffId: null,
      lastTurnOutcome: null,
      agents: []
    };
    for (const event of kept) applyToSummary(staged, event);
    const rewrittenHistorySeq = kept.at(-1)?.seq ?? 0;
    await writeSummary(staged, rewrittenHistorySeq, entry.lastWrittenMetaJson);

    Object.assign(entry.summary, staged);
    entry.nextSeq = kept.length + 1;
    entry.historySeq = rewrittenHistorySeq;
    entry.tail = kept.slice(-MAX_EVENT_TAIL);
    entry.tailFrom = entry.tail[0]?.seq ?? entry.nextSeq;
    entry.activityHydrated = true;
    entry.journalWriteGen = (entry.journalWriteGen ?? 0) + 1;
    const rewrittenStat = await statSessionEventsLogStrict(sessionId);
    if (rewrittenStat !== 'error') {
      entry.journalStat = rewrittenStat;
      entry.journalStatKnown = true;
    }
    clearPendingMetaFlush(entry);
    return { retained: retainedCalls.length, deleted: false };
  });
}

function normalizeSummary(id: string, raw: string): MetaCheckpoint | null {
  try {
    const parsed = JSON.parse(raw) as PersistedSummary;
    if (parsed?.id !== id) return null;
    const historySeq =
      Number.isSafeInteger(parsed[META_HISTORY_SEQ]) && (parsed[META_HISTORY_SEQ] as number) >= 0
        ? (parsed[META_HISTORY_SEQ] as number)
        : null;
    const {
      [META_HISTORY_SEQ]: _historySeq,
      [META_CANONICAL_PROJECTION]: canonicalProjection,
      [META_TOKEN_ESTIMATE]: tokenEstimate,
      [META_INLINE_JOURNAL_MESSAGES]: rawInlineJournalMessages,
      [META_EVENTS_SIZE]: rawEventsSize,
      ...publicFields
    } = parsed;
    const inlineJournalMessages =
      rawInlineJournalMessages === 0 ? false : rawInlineJournalMessages === 1 ? true : null;
    const eventsSize =
      Number.isSafeInteger(rawEventsSize) && (rawEventsSize as number) >= 0
        ? (rawEventsSize as number)
        : null;
    const publicSummary = publicFields as SessionSummary;
    // Missing provider is a legacy ChatGPT session, never a cue to infer from a route id or tab.
    publicSummary.provider = normalizeChatProvider(publicSummary.provider);
    const slottedSummary = publicSummary as SessionSummaryWithGeminiSlot;
    if (
      slottedSummary.geminiSlotId !== undefined &&
      slottedSummary.geminiSlotId !== null &&
      (typeof slottedSummary.geminiSlotId !== 'string' ||
        !slottedSummary.geminiSlotId.trim() ||
        slottedSummary.geminiSlotId.length > 64)
    ) {
      delete slottedSummary.geminiSlotId;
    }
    if (slottedSummary.geminiConversationSlots !== undefined) {
      const rawSlots = slottedSummary.geminiConversationSlots;
      if (!rawSlots || typeof rawSlots !== 'object' || Array.isArray(rawSlots)) {
        delete slottedSummary.geminiConversationSlots;
      } else {
        const cleaned = Object.fromEntries(
          Object.entries(rawSlots).filter(
            ([conv, slot]) =>
              typeof conv === 'string' &&
              conv.length > 0 &&
              conv.length <= 256 &&
              typeof slot === 'string' &&
              slot.trim().length > 0 &&
              slot.length <= 64
          )
        );
        if (Object.keys(cleaned).length > 0) slottedSummary.geminiConversationSlots = cleaned;
        else delete slottedSummary.geminiConversationSlots;
      }
    }
    if (publicSummary.retiredChatAt !== undefined) {
      const retired = publicSummary.retiredChatAt;
      publicSummary.retiredChatAt = retired && typeof retired === 'object' && !Array.isArray(retired)
        ? Object.fromEntries(Object.entries(retired).filter(([chat, at]) =>
          Array.isArray(publicSummary.chatIds) && publicSummary.chatIds.includes(chat) &&
          chat !== publicSummary.conversationId && typeof at === 'number' && Number.isFinite(at) && at >= 0))
        : {};
    }
    if (publicSummary.titleSource !== undefined && !['fallback', 'provider', 'manual'].includes(publicSummary.titleSource)) delete publicSummary.titleSource;
    if (publicSummary.projectChosen !== undefined && publicSummary.projectChosen !== true) delete publicSummary.projectChosen;
    if (publicSummary.contextProjectEpoch !== undefined &&
        (typeof publicSummary.contextProjectEpoch !== 'string' || !TOOL_DOCUMENT_ID.test(publicSummary.contextProjectEpoch)))
      delete publicSummary.contextProjectEpoch;
    if (publicSummary.projectNotePending !== undefined && publicSummary.projectNotePending !== true) delete publicSummary.projectNotePending;
    const auto = publicSummary.autoTitle;
    if (auto !== undefined && (publicSummary.titleSource !== 'manual' || !auto || typeof auto !== 'object' ||
        typeof auto.title !== 'string' || !['fallback', 'provider'].includes(auto.source))) delete publicSummary.autoTitle;
    const selected = publicSummary.selectedModel;
    if (selected !== undefined && (!selected || typeof selected !== 'object' ||
        typeof selected.conversationId !== 'string' || typeof selected.model !== 'string' ||
        !/^[a-zA-Z0-9 ._-]{1,80}$/.test(selected.model) || !Number.isFinite(selected.observedAt))) {
      delete publicSummary.selectedModel;
    } else if (selected?.nativeObserved !== undefined) {
      const obs = selected.nativeObserved;
      const validFallbackReason =
        obs?.fallbackReason === undefined ||
        obs.fallbackReason === 'high_demand' ||
        obs.fallbackReason === 'picker_drift' ||
        obs.fallbackReason === 'mode_disabled';
      const validEffort =
        obs?.reasoningEffort === undefined ||
        (typeof obs.reasoningEffort === 'string' && REASONING_EFFORTS.includes(obs.reasoningEffort as ReasoningEffort));
      if (!obs || typeof obs !== 'object' ||
          typeof obs.model !== 'string' || !/^[a-zA-Z0-9 ._-]{1,80}$/.test(obs.model) ||
          !Number.isFinite(obs.observedAt) || !validFallbackReason || !validEffort) {
        delete selected.nativeObserved;
      }
    }
    const lastToolActivity = publicSummary.lastToolActivity;
    if (lastToolActivity !== undefined && lastToolActivity !== null && (
      typeof lastToolActivity !== 'object' ||
      typeof lastToolActivity.title !== 'string' ||
      lastToolActivity.title.length === 0 ||
      lastToolActivity.title.length > 200 ||
      !/^(?:edit|create|delete|move|read|search|browse|run|process|screen|input|clipboard|session|agent|other)$/.test(lastToolActivity.kind)
    )) delete publicSummary.lastToolActivity;
    if (publicSummary.lastToolActivity?.tone !== undefined && publicSummary.lastToolActivity.tone !== 'bad' &&
        publicSummary.lastToolActivity.tone !== 'warn') delete publicSummary.lastToolActivity.tone;
    if (publicSummary.lastAnswerLine !== undefined && publicSummary.lastAnswerLine !== null &&
        (typeof publicSummary.lastAnswerLine !== 'string' || publicSummary.lastAnswerLine.length > 200)) delete publicSummary.lastAnswerLine;
    if (publicSummary.approvalWaitingAt !== undefined && publicSummary.approvalWaitingAt !== null &&
        !Number.isFinite(publicSummary.approvalWaitingAt)) delete publicSummary.approvalWaitingAt;
    const assignment = publicSummary.workerAssignment;
    if (assignment !== undefined && (!assignment || typeof assignment.conversationId !== 'string' ||
        typeof assignment.agentId !== 'string' || typeof assignment.label !== 'string' || assignment.label.length > 60 ||
        typeof assignment.task !== 'string' || assignment.task.length > 8200 || !Number.isFinite(assignment.recordedAt))) {
      delete publicSummary.workerAssignment;
    }
    const finish = publicSummary.finishTurn;
    if (finish !== undefined && finish !== null && (!finish || typeof finish !== 'object' ||
        typeof finish.turnId !== 'string' || !Number.isFinite(finish.startedAt) ||
        typeof finish.notified !== 'boolean' || typeof finish.released !== 'boolean' ||
        !Number.isSafeInteger(finish.workSeq) || finish.workSeq < 0 || !Number.isSafeInteger(finish.decisionSeq) || finish.decisionSeq < 0 ||
        !(finish.decisionInputRevision === null || (typeof finish.decisionInputRevision === 'string' && /^[a-f0-9]{64}$/.test(finish.decisionInputRevision))) ||
        !(finish.conversationId === null || typeof finish.conversationId === 'string') ||
        !(finish.decisionRevision === null || /^[a-f0-9]{64}$/.test(finish.decisionRevision)))) delete publicSummary.finishTurn;

    // A meta.json written before agents, app-opened chats or the session lineage existed
    // has no such field. A session recorded before the lineage was a single chat by
    // definition, and everything it holds was in that chat's context, so both defaults are
    // the truth rather than a placeholder.
    const outcomeCountersMissing =
      typeof publicSummary.processExitNonzero !== 'number' ||
      typeof publicSummary.toolRejected !== 'number' ||
      typeof publicSummary.toolInternalErrors !== 'number';
    const activityBoundaryMissing = !Object.prototype.hasOwnProperty.call(publicSummary, 'lastAssistantFinalAt');
    // Saved before #1831 when either key is absent (current summaries always write both, null included): rebuilt once.
    const workerLineMissing = !Object.prototype.hasOwnProperty.call(publicSummary, 'lastAnswerLine') ||
      !Object.prototype.hasOwnProperty.call(publicSummary, 'approvalWaitingAt');
    return {
      historySeq,
      canonicalProjectionCurrent: canonicalProjection === 1,
      tokenEstimateCurrent: tokenEstimate === META_TOKEN_ESTIMATE_VERSION,
      inlineJournalMessages,
      eventsSize,
      outcomeCountersMissing,
      activityBoundaryMissing,
      workerLineMissing,
      summary: {
        ...publicSummary,
        // Keep in-place increments numeric until the forced rebuild supplies the real values.
        processExitNonzero: publicSummary.processExitNonzero ?? 0,
        toolRejected: publicSummary.toolRejected ?? 0,
        toolInternalErrors: publicSummary.toolInternalErrors ?? 0,
        // A two-minute display clock is not worth replaying every legacy session during the
        // attachment-catalog scan. The next real tool call sets the exact value immediately.
        lastToolCallAt:
          typeof publicSummary.lastToolCallAt === 'number' && Number.isFinite(publicSummary.lastToolCallAt)
            ? publicSummary.lastToolCallAt
            : null,
        lastToolActivity: publicSummary.lastToolActivity ?? null,
        lastAssistantFinalAt:
          typeof publicSummary.lastAssistantFinalAt === 'number' && Number.isFinite(publicSummary.lastAssistantFinalAt)
            ? publicSummary.lastAssistantFinalAt
            : null,
        lastTurnEndAt:
          typeof publicSummary.lastTurnEndAt === 'number' && Number.isFinite(publicSummary.lastTurnEndAt)
            ? publicSummary.lastTurnEndAt
            : null,
        lastFinishReportAt:
          typeof publicSummary.lastFinishReportAt === 'number' && Number.isFinite(publicSummary.lastFinishReportAt)
            ? publicSummary.lastFinishReportAt
            : null,
        agents: Array.isArray(publicSummary.agents) ? publicSummary.agents : [],
        origin: publicSummary.origin ?? null,
        chatIds: Array.isArray(publicSummary.chatIds)
          ? publicSummary.chatIds
          : publicSummary.conversationId
            ? [publicSummary.conversationId]
            : [],
        contextTokens:
          typeof publicSummary.contextTokens === 'number' ? publicSummary.contextTokens : publicSummary.estimatedTokens,
        // Older summaries predate successful-resume provenance. Missing means unknown, never
        // "use lastHandoffId": capture publication happens before the continuation rebind.
        lastCommittedResumeHandoffId:
          typeof publicSummary.lastCommittedResumeHandoffId === 'string' &&
          /^[0-9a-z-]{8,64}$/i.test(publicSummary.lastCommittedResumeHandoffId)
            ? publicSummary.lastCommittedResumeHandoffId
            : null
      }
    };
  } catch {
    return null;
  }
}

/**
 * Reads one metadata file, separating the three answers a caller has to tell apart.
 *
 * `absent` is a session that never wrote this file. `damaged` is bytes that are there and are
 * not a projection of this session — truncated by an unclean shutdown, or belonging to another
 * id after a folder was copied. `unreadable` is the filesystem refusing right now, which says
 * nothing at all about the content and must never be answered as if the file were empty.
 */
async function readMetaFile(
  id: string,
  file: string
): Promise<{ checkpoint: MetaCheckpoint } | { checkpoint: null; state: 'absent' | 'damaged'; }
  | { checkpoint: null; state: 'unreadable'; error: NodeJS.ErrnoException }> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    // Same reasoning as the journal above: there is no projection under a file.
    if (failure.code === 'ENOENT' || failure.code === 'ENOTDIR') return { checkpoint: null, state: 'absent' };
    return { checkpoint: null, state: 'unreadable', error: failure };
  }
  const checkpoint = normalizeSummary(id, raw);
  return checkpoint ? { checkpoint } : { checkpoint: null, state: 'damaged' };
}

/**
 * The durable projection of one session, or a truthful refusal.
 *
 * Returning null here means "this session has no metadata on disk", and every caller acts on
 * that: the catalog drops the row, `getSession()` reports no such session, `ensureOpen()`
 * declares the session unrecoverable. A read that merely *failed* cannot support any of those
 * conclusions, and a burst of them supports them least of all — the catalog sweep reads 64
 * folders at once, so one lock storm or one exhausted file-descriptor table used to erase
 * whole pages of somebody's history from the app while the files sat intact on disk. Report
 * what actually happened: absent and damaged answer null, unreadable throws.
 */
async function readMetaCheckpoint(id: string, historySeq = 0): Promise<MetaCheckpoint | null> {
  // `historySeq` only decides whether an absence is worth a word. A caller that has not counted
  // the history passes nothing: damaged metadata is still reported, an empty folder still is not.
  const dir = sessionDir(id);
  const primary = await readMetaFile(id, path.join(dir, 'meta.json'));
  if (primary.checkpoint) return primary.checkpoint;

  // A damaged or absent primary is exactly what the backup exists for, and a primary that
  // could not be read is worth a second opinion too: if the checkpoint answers, the session
  // opens instead of failing over a file nobody needed.
  const backup = await readMetaFile(id, path.join(dir, 'meta.backup.json'));
  if (backup.checkpoint) {
    logWarn(`session ${id}: meta.json ${primary.state}; using the last validated checkpoint`);
    return backup.checkpoint;
  }

  const failure = primary.checkpoint === null && primary.state === 'unreadable' ? primary.error
    : backup.checkpoint === null && backup.state === 'unreadable' ? backup.error
      : null;
  if (failure) {
    throw new Error(`Session ${id} metadata could not be read (${failure.code ?? failure.message})`);
  }
  // A folder with no metadata and no history is not a session refusing to be empty — it is an
  // empty folder, and saying otherwise is how this line reached two bug reports about data that
  // was never at risk. Measured from a reporter's log on 2026-09-25: the same pair of warnings
  // every few minutes for hours, both files simply absent, nothing lost and nothing to do.
  // Metadata gone while history remains is the case worth a word, and the rebuild below says so.
  if (historySeq > 0 || primary.state !== 'absent' || backup.state !== 'absent') {
    logWarn(
      `session ${id}: meta.json ${primary.state}, meta.backup.json ${backup.state}; ` +
        'refusing to treat it as an empty session'
    );
  }
  return null;
}

async function readMeta(id: string): Promise<SessionSummary | null> {
  return (await readMetaCheckpoint(id))?.summary ?? null;
}

/**
 * A cold sidebar needs metadata, not every retained message body. A validated modern
 * checkpoint can prove that its projection follows all history writes: the journal and
 * legacy map are files, while canonical shards are replaced by rename, which changes
 * their directory's timestamp. Read the checkpoint timestamp BEFORE its contents so a
 * concurrent atomic metadata replacement can only make this test conservative.
 *
 * Equal clocks, old schemas, unreadable metadata and any newer history keep the existing
 * full recovery path. No guessed summary is allowed to suppress crash reconciliation.
 */
async function tryReadFreshCatalogSummary(
  id: string
): Promise<{ summary: SessionSummary; historySeq: number; hasCanonical: boolean } | null> {
  const dir = sessionDir(id);
  try {
    const metadata = await fs.stat(path.join(dir, 'meta.json'));
    const checkpoint = normalizeSummary(id, await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
    if (checkpoint && checkpoint.historySeq !== null && checkpoint.canonicalProjectionCurrent && checkpoint.tokenEstimateCurrent &&
        !checkpoint.outcomeCountersMissing && !checkpoint.activityBoundaryMissing && !checkpoint.workerLineMissing &&
        checkpoint.summary.timelineTurns !== undefined &&
        checkpoint.summary.requestTurns !== undefined &&
        checkpoint.summary.nativeQuestion !== undefined &&
        checkpoint.summary.finishTurn !== undefined &&
        !legacyContextTitle(checkpoint.summary) &&
        // Old Plan helpers and project page titles are repaired by the full read below, once.
        !legacyLabelPending(checkpoint.summary)) {
      const stats = await Promise.all(['events.jsonl', 'messages.json', 'messages'].map(async name => {
        try { return await fs.stat(path.join(dir, name)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
      }));
      if (metadata.mtimeMs > 0 && stats.every(stat => (stat?.mtimeMs ?? 0) < metadata.mtimeMs)) {
        const hasCanonical = (stats[1]?.size ?? 0) > 2 || stats[2] !== null;
        return { summary: checkpoint.summary, historySeq: checkpoint.historySeq, hasCanonical };
      }
    }
  } catch { /* Existing full reconstruction owns missing/corrupt/uncertain checkpoints. */ }
  return null;
}

async function readCatalogSummary(id: string): Promise<SessionSummary | null> {
  return (await tryReadFreshCatalogSummary(id))?.summary ?? (await readDurableSnapshot(id))?.summary ?? null;
}

function addAttachment(map: Map<string, Set<string>>, conversationId: string, sessionId: string): void {
  if (!conversationId) return;
  const ids = map.get(conversationId) ?? new Set<string>();
  ids.add(sessionId);
  map.set(conversationId, ids);
}

function removeAttachment(map: Map<string, Set<string>>, conversationId: string, sessionId: string): void {
  if (!conversationId) return;
  const ids = map.get(conversationId);
  if (!ids) return;
  ids.delete(sessionId);
  if (ids.size === 0) map.delete(conversationId);
}

function workerParentOf(summary: SessionSummary): string | null {
  return summary.origin?.kind === 'worker' && summary.origin.fromSessionId
    ? summary.origin.fromSessionId
    : null;
}

function isGeminiRetainedSummary(summary: SessionSummary): boolean {
  if (!summary.conversationId || normalizeChatProvider(summary.provider) !== 'gemini') return false;
  return summary.endedAt === null || summary.activeTurnId !== null ||
    (summary.origin?.kind !== 'worker' && summary.origin?.kind !== 'helper');
}

function indexSummary(catalog: AttachmentCatalog, summary: SessionSummary): void {
  catalog.summaries.set(summary.id, {
    ...summary,
    chatIds: [...summary.chatIds],
    agents: [...summary.agents],
    ...(summary.geminiConversationSlots ? { geminiConversationSlots: { ...summary.geminiConversationSlots } } : {})
  });
  if (summary.conversationId) addAttachment(catalog.current, summary.conversationId, summary.id);
  for (const chatId of summary.chatIds) addAttachment(catalog.historical, chatId, summary.id);
  if (summary.geminiConversationSlots) {
    for (const convId of Object.keys(summary.geminiConversationSlots)) {
      addAttachment(catalog.geminiSlotConversations, convId, summary.id);
    }
  }
  const parentId = workerParentOf(summary);
  if (parentId) addAttachment(catalog.workerChildrenByParentSession, parentId, summary.id);
  if (isGeminiRetainedSummary(summary)) catalog.geminiRetainedIds.add(summary.id);
}

function unindexSummary(catalog: AttachmentCatalog, summary: SessionSummary): void {
  catalog.summaries.delete(summary.id);
  const orderedAt = catalog.orderedIds.indexOf(summary.id);
  if (orderedAt >= 0) catalog.orderedIds.splice(orderedAt, 1);
  if (summary.conversationId) removeAttachment(catalog.current, summary.conversationId, summary.id);
  for (const chatId of summary.chatIds) removeAttachment(catalog.historical, chatId, summary.id);
  if (summary.geminiConversationSlots) {
    for (const convId of Object.keys(summary.geminiConversationSlots)) {
      removeAttachment(catalog.geminiSlotConversations, convId, summary.id);
    }
  }
  const parentId = workerParentOf(summary);
  if (parentId) removeAttachment(catalog.workerChildrenByParentSession, parentId, summary.id);
  catalog.geminiRetainedIds.delete(summary.id);
}

function insertSummaryOrder(catalog: AttachmentCatalog, summary: SessionSummary): void {
  let low = 0;
  let high = catalog.orderedIds.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const other = catalog.summaries.get(catalog.orderedIds[middle]!);
    if (!other || compareSummariesNewestFirst(summary, other) < 0) high = middle;
    else low = middle + 1;
  }
  catalog.orderedIds.splice(low, 0, summary.id);
}

/** Refreshes only the summary projection; attachment ownership is unchanged. */
function publishCachedSummary(summary: SessionSummary, reorder: boolean): void {
  const catalog = attachmentCatalog;
  if (!catalog) return;
  const previous = catalog.summaries.get(summary.id);
  const prevParent = previous ? workerParentOf(previous) : null;
  const nextParent = workerParentOf(summary);
  if (prevParent !== nextParent) {
    if (prevParent) removeAttachment(catalog.workerChildrenByParentSession, prevParent, summary.id);
    if (nextParent) addAttachment(catalog.workerChildrenByParentSession, nextParent, summary.id);
  }
  const prevSlots = previous?.geminiConversationSlots;
  const nextSlots = summary.geminiConversationSlots;
  if (prevSlots !== nextSlots) {
    if (prevSlots) {
      for (const convId of Object.keys(prevSlots)) {
        if (!nextSlots || !Object.prototype.hasOwnProperty.call(nextSlots, convId)) {
          removeAttachment(catalog.geminiSlotConversations, convId, summary.id);
        }
      }
    }
    if (nextSlots) {
      for (const convId of Object.keys(nextSlots)) {
        addAttachment(catalog.geminiSlotConversations, convId, summary.id);
      }
    }
  }
  if (isGeminiRetainedSummary(summary)) catalog.geminiRetainedIds.add(summary.id);
  else catalog.geminiRetainedIds.delete(summary.id);
  const clone = {
    ...summary,
    chatIds: [...summary.chatIds],
    agents: [...summary.agents],
    ...(summary.geminiConversationSlots ? { geminiConversationSlots: { ...summary.geminiConversationSlots } } : {})
  };
  catalog.summaries.set(summary.id, clone);
  if (!reorder) return;
  const orderedAt = catalog.orderedIds.indexOf(summary.id);
  if (orderedAt >= 0) catalog.orderedIds.splice(orderedAt, 1);
  insertSummaryOrder(catalog, clone);
}

/** Update the derived index only after an attachment mutation is durable. */
function publishAttachmentSummary(summary: SessionSummary): void {
  attachmentEpoch += 1;
  bumpSessionAttachmentFence(summary.id);
  missingCurrentConversations.delete(summary.conversationId ?? '');
  const catalog = attachmentCatalog;
  if (!catalog) return;
  const previous = catalog.summaries.get(summary.id);
  if (previous) unindexSummary(catalog, previous);
  indexSummary(catalog, summary);
  insertSummaryOrder(catalog, catalog.summaries.get(summary.id)!);
}

/** Remove one durable session from the derived ownership index. */
function publishAttachmentRemoval(sessionId: string): void {
  attachmentEpoch += 1;
  bumpSessionAttachmentFence(sessionId);
  const catalog = attachmentCatalog;
  if (!catalog) return;
  const previous = catalog.summaries.get(sessionId);
  if (previous) unindexSummary(catalog, previous);
}

/** A closing live session must become the durable ordered row before its live overlay vanishes. */
function publishClosedSummary(summary: SessionSummary): void {
  // If the first catalog pass already read this row before close, force that in-flight snapshot
  // to retry. Once a catalog exists, this is just one binary-positioned row update.
  attachmentEpoch += 1;
  bumpSessionAttachmentFence(summary.id);
  publishCachedSummary(summary, true);
}

function newAttachmentCatalog(): AttachmentCatalog {
  return {
    summaries: new Map(),
    orderedIds: [],
    current: new Map(),
    historical: new Map(),
    geminiSlotConversations: new Map(),
    workerChildrenByParentSession: new Map(),
    geminiRetainedIds: new Set(),
    complete: true
  };
}

/**
 * Builds the identity catalog from every valid session metadata folder, without the UI's
 * 5,000-session cap. If create/rebind/delete lands while the pass is reading disk, its epoch
 * change invalidates the pass and it is repeated, so a completed catalog is never a snapshot
 * that silently predates a concurrent ownership mutation.
 */
async function ensureAttachmentCatalog(): Promise<AttachmentCatalog> {
  if (attachmentCatalog) return attachmentCatalog;
  if (attachmentCatalogLoading) return attachmentCatalogLoading;
  const loading = (async () => {
    const startedAt = Date.now();
    for (;;) {
      assertReady();
      const epoch = attachmentEpoch;
      let names: string[];
      try {
        names = await fs.readdir(root);
      } catch (error) {
        // A fresh install legitimately has no sessions directory yet. Any other failure is not
        // evidence that the durable catalog is empty. Caching EBUSY/EACCES/IO errors here poisons
        // every ownership, retention and latest-handoff lookup for the rest of the process.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') names = [];
        else throw error;
      }
      const catalog = newAttachmentCatalog();
      const candidates = names.filter((name) => /^[0-9a-z-]{8,64}$/i.test(name));
      let unread = 0;
      for (let offset = 0; offset < candidates.length; offset += ATTACHMENT_CATALOG_READ_CONCURRENCY) {
        const summaries = await Promise.all(
          candidates.slice(offset, offset + ATTACHMENT_CATALOG_READ_CONCURRENCY).map(async (name) => {
            const live = open.get(name);
            if (live) return live.summary;
            try {
              return await readCatalogSummary(name);
            } catch (error) {
              // A folder this pass could not read is not a folder that holds nothing.
              unread += 1;
              logWarn(`session catalog: ${name} could not be read this pass: ${(error as Error).message}`);
              return null;
            }
          })
        );
        for (const summary of summaries) if (summary) indexSummary(catalog, summary);
      }
      catalog.orderedIds = [...catalog.summaries.values()]
        .sort(compareSummariesNewestFirst)
        .map((summary) => summary.id);
      if (attachmentEpoch !== epoch) continue;
      // The same reasoning the readdir failure above already follows, one level down: this
      // catalog is the process-lifetime authority for ownership, retention and the newest
      // resumable handoff, so caching a pass that lost folders to a lock storm or an exhausted
      // descriptor table would answer "no such session" about intact history until the app is
      // restarted. Serve this pass, keep nothing, and let the next call read disk again.
      if (unread > 0) {
        logWarn(`session catalog: ${unread} of ${candidates.length} folders unreadable; not caching this pass`);
        catalog.complete = false;
        return catalog;
      }
      attachmentCatalog = catalog;
      logInfo(`session catalog ready: ${catalog.summaries.size} sessions in ${Date.now() - startedAt} ms`);
      return catalog;
    }
  })();
  attachmentCatalogLoading = loading;
  try {
    return await loading;
  } finally {
    if (attachmentCatalogLoading === loading) attachmentCatalogLoading = null;
  }
}

/**
 * Every readable session, newest first. Live summaries win over what is on disk.
 *
 * Legacy/model-facing bounded list. Do not use this for correctness properties that promise
 * to see every retained session; identity, latest-handoff recovery and retention use the
 * uncapped process catalog instead.
 */
async function readAllSummaries(): Promise<SessionSummary[]> {
  assertReady();
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return [];
  }
  const summaries: SessionSummary[] = [];
  const candidates = names.filter(name => /^[0-9a-z-]{8,64}$/i.test(name));
  if (candidates.length > MAX_SCANNED_SESSIONS)
    logWarn(`session store: more than ${MAX_SCANNED_SESSIONS} session folders; older ones were not scanned`);
  for (let offset = 0; offset < Math.min(candidates.length, MAX_SCANNED_SESSIONS); offset += ATTACHMENT_CATALOG_READ_CONCURRENCY) {
    const rows = await Promise.all(candidates.slice(offset, Math.min(offset + ATTACHMENT_CATALOG_READ_CONCURRENCY, MAX_SCANNED_SESSIONS))
      .map(async name => open.get(name)?.summary ?? await readMeta(name)));
    for (const summary of rows) if (summary) summaries.push({ ...summary });
  }
  summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  return summaries;
}

/**
 * Every valid session summary, with no maintenance/UI scan cap.
 *
 * Most callers deliberately stop after 5,000 folders so a pathological history cannot make a
 * routine UI refresh unbounded. `latestHandoff()` is different: its answer is a recovery
 * authority. Missing the newest resumable handoff because `readdir()` happened to return that
 * folder after an arbitrary cap can resume the wrong work. Keep the expensive path explicit
 * and use it only where "every session" is part of the contract.
 */
async function readEverySummary(): Promise<SessionSummary[]> {
  const catalog = await ensureAttachmentCatalog();
  const summaries = new Map<string, SessionSummary>();
  for (const summary of catalog.summaries.values()) summaries.set(summary.id, summary);
  // Live projections are authoritative between debounced meta writes.
  for (const entry of open.values()) summaries.set(entry.summary.id, entry.summary);
  return [...summaries.values()].map((summary) => ({ ...summary })).sort(compareSummariesNewestFirst);
}

export interface SessionListCursor {
  updatedAt: number;
  id: string;
}

export interface SessionPage {
  sessions: SessionSummary[];
  total: number;
  nextCursor: SessionListCursor | null;
}

function compareSummariesNewestFirst(left: SessionSummary, right: SessionSummary): number {
  if (right.updatedAt !== left.updatedAt) return right.updatedAt - left.updatedAt;
  if (left.id === right.id) return 0;
  return left.id < right.id ? 1 : -1;
}

function comesAfterCursor(summary: SessionSummary, cursor: SessionListCursor): boolean {
  return summary.updatedAt < cursor.updatedAt || (summary.updatedAt === cursor.updatedAt && summary.id < cursor.id);
}

/**
 * One bounded UI page from a process-lifetime summary index.
 *
 * The first call pays the one metadata discovery pass that identity already needs. Every hot
 * refresh after that is memory-only in the number of retained summaries plus the tiny live
 * overlay; no coalesced recorder tick rereads thousands of meta.json files. The cursor is the
 * last visible sort key rather than an offset, so a live session moving to the front cannot make
 * history pagination duplicate/skip the boundary it already crossed.
 */
export async function listSessionPage(options: {
  limit?: number;
  cursor?: SessionListCursor;
  /** Only this project's sessions (#1190). `total` stays the whole retained history. */
  projectId?: string;
} = {}): Promise<SessionPage> {
  const catalog = await ensureAttachmentCatalog();
  const limit = Math.max(1, Math.min(MAX_LISTED_SESSIONS, Math.floor(options.limit ?? MAX_LISTED_SESSIONS)));
  const openIds = new Set(open.keys());
  const candidates: SessionSummary[] = [];

  // Open summaries are authoritative between debounced metadata writes. There are normally one
  // or a handful, so overlay them explicitly instead of rebuilding/sorting every retained row.
  for (const entry of open.values()) {
    if (entry.summary.origin?.kind === 'helper') continue;
    if (options.projectId && entry.summary.projectId !== options.projectId) continue;
    if (options.cursor && !comesAfterCursor(entry.summary, options.cursor)) continue;
    candidates.push({ ...entry.summary, chatIds: [...entry.summary.chatIds], agents: [...entry.summary.agents] });
  }

  // The durable order is already maintained incrementally. Collect only one page plus one
  // sentinel; a hot first-page refresh therefore stays O(page + open sessions), even with
  // thousands of retained sessions. Deep pages scan to their cursor only when the user asks.
  let durableEligible = 0;
  let durableHasMore = false;
  for (const id of catalog.orderedIds) {
    if (openIds.has(id)) continue;
    const summary = catalog.summaries.get(id);
    if (!summary || summary.origin?.kind === 'helper' || (options.cursor && !comesAfterCursor(summary, options.cursor))) continue;
    if (options.projectId && summary.projectId !== options.projectId) continue;
    if (durableEligible > limit) {
      durableHasMore = true;
      break;
    }
    candidates.push({ ...summary, chatIds: [...summary.chatIds], agents: [...summary.agents] });
    durableEligible += 1;
  }

  candidates.sort(compareSummariesNewestFirst);
  const sessions = candidates.slice(0, limit);
  const last = sessions.at(-1);
  const hasMore = durableHasMore || candidates.length > sessions.length;
  const nextCursor = hasMore && last ? { updatedAt: last.updatedAt, id: last.id } : null;
  let total = 0;
  for (const summary of catalog.summaries.values()) {
    if (!openIds.has(summary.id) && summary.origin?.kind !== 'helper') total += 1;
  }
  for (const entry of open.values()) if (entry.summary.origin?.kind !== 'helper') total += 1;
  return { sessions, total, nextCursor };
}

/** Newest first, capped for older internal/UI callers. */
export async function listSessions(): Promise<SessionSummary[]> {
  return (await listSessionPage({ limit: MAX_LISTED_SESSIONS })).sessions;
}

/** Full bounded compatibility/model-facing view. Never use it for retention or identity. */
/** Usage shares the live metadata index; it must not reopen every meta.json per visit. */
export async function listUsageSessions(): Promise<SessionSummary[]> {
  return readEverySummary();
}

export async function listAllSessions(): Promise<SessionSummary[]> {
  return readAllSummaries();
}

/** Uncapped authoritative catalog plus live projections, without reopening every metadata file. */
export async function indexedSessions(): Promise<SessionSummary[]> {
  return readEverySummary();
}

/**
 * Targeted slice of authoritative summaries for `browserTabPolicy`, resolved directly from
 * `attachmentCatalog` + the live `open` overlay without cloning or sorting closed historical
 * ChatGPT/AGY sessions.
 */
export async function summariesForBrowserTabPolicy(
  openConversations: ReadonlySet<string>,
  extraSessionId?: string | null,
): Promise<SessionSummary[]> {
  const catalog = await ensureAttachmentCatalog();
  const selected = new Map<string, SessionSummary>();
  const includeById = (id: string, requireOpenConversation = false): void => {
    if (!id || selected.has(id)) return;
    const summary = open.get(id)?.summary ?? catalog.summaries.get(id);
    if (!summary) return;
    if (requireOpenConversation && (!summary.conversationId || !openConversations.has(summary.conversationId))) return;
    selected.set(id, summary);
  };
  for (const conversationId of openConversations) {
    const ids = catalog.current.get(conversationId);
    if (!ids) continue;
    for (const id of ids) includeById(id, true);
  }
  if (extraSessionId) includeById(extraSessionId);
  for (const id of catalog.geminiRetainedIds) {
    if (selected.has(id)) continue;
    const summary = open.get(id)?.summary ?? catalog.summaries.get(id);
    if (summary && isGeminiRetainedSummary(summary)) selected.set(id, summary);
  }
  for (const entry of open.values()) {
    const summary = entry.summary;
    if (selected.has(summary.id)) continue;
    if ((summary.conversationId && openConversations.has(summary.conversationId)) ||
        isGeminiRetainedSummary(summary)) {
      selected.set(summary.id, summary);
    }
  }
  return [...selected.values()].map((summary) => ({ ...summary })).sort(compareSummariesNewestFirst);
}

/**
 * Breadth-first descendant worker sessions rooted at `rootSessionId`, using the incremental
 * `workerChildrenByParentSession` index plus the live `open` overlay (O(actual worker children)).
 * Matches `bridge.ts` `family.slice(1)` semantics (up to `limit` descendants, newest-first per level).
 */
export async function workerDescendantSessions(
  rootSessionId: string,
  limit = 50,
): Promise<Array<{ id: string; title: string }>> {
  const cap = Math.max(0, Math.floor(limit));
  if (!rootSessionId || cap === 0) return [];
  const catalog = await ensureAttachmentCatalog();
  const seen = new Set<string>([rootSessionId]);
  const family: string[] = [rootSessionId];
  const out: Array<{ id: string; title: string }> = [];
  for (let index = 0; index < family.length && out.length < cap; index++) {
    const parentId = family[index]!;
    const catalogIds = catalog.workerChildrenByParentSession.get(parentId);
    let childIds: Set<string> | undefined = catalogIds ? new Set(catalogIds) : undefined;
    for (const entry of open.values()) {
      const origin = entry.summary.origin;
      if (origin?.kind === 'worker' && origin.fromSessionId === parentId) {
        if (!childIds) childIds = new Set();
        childIds.add(entry.summary.id);
      }
    }
    if (!childIds || childIds.size === 0) continue;
    const children: SessionSummary[] = [];
    for (const childId of childIds) {
      if (seen.has(childId)) continue;
      const summary = open.get(childId)?.summary ?? catalog.summaries.get(childId);
      if (summary?.origin?.kind === 'worker' && summary.origin.fromSessionId === parentId) {
        children.push(summary);
      }
    }
    if (children.length > 1) children.sort(compareSummariesNewestFirst);
    for (const child of children) {
      if (out.length >= cap) break;
      seen.add(child.id);
      family.push(child.id);
      out.push({ id: child.id, title: child.title ?? '' });
    }
  }
  return out;
}

/**
 * Finds the durable session that owns one ChatGPT conversation id.
 *
 * `listSessions()` is intentionally capped for the UI and therefore must never be used as an
 * ownership index: once a chat falls outside the UI's current display cap, doing so silently turns "not in
 * the list" into "never existed" and can fork a second session for the same conversation.
 *
 * Page/browser reopen paths use the default current-only lookup. A proven late MCP request may
 * opt into `includeHistorical` so a conversation that was superseded by Compact & Resume still
 * resolves to the durable session whose `chatIds` lineage contains it. Ambiguity fails closed.
 */
export async function findSessionByConversation(
  conversationId: string,
  options: { includeHistorical?: boolean; requireUnique?: boolean } = {}
): Promise<SessionSummary | null> {
  if (!conversationId) return null;
  if (options.includeHistorical !== true && missingCurrentConversations.has(conversationId)) return null;
  const catalog = await ensureAttachmentCatalog();
  // A lookup that could not read something did not prove anything. `missingCurrentConversations`
  // is remembered for the life of the process and only a create or a rebind of this exact chat
  // clears it, so one unreadable moment used to make a recorded chat permanently unrecorded:
  // every later observation from it is treated as belonging to no session at all.
  let unreadable = !catalog.complete;
  const answer = async (id: string): Promise<SessionSummary | null> => {
    try {
      return await getSession(id);
    } catch {
      unreadable = true;
      return null;
    }
  };
  const currentIds = new Set(catalog.current.get(conversationId) ?? []);
  // A create is deliberately visible to this process from the moment its live entry exists.
  // That prevents a concurrent recorder batch from manufacturing a second session while the
  // first session's initial files are still being written. Rebinds never expose B here early:
  // they mutate the live summary only after durable meta says B.
  for (const [id, entry] of open) {
    if (entry.summary.conversationId === conversationId) currentIds.add(id);
  }
  const current = (await Promise.all([...currentIds].map(answer)))
    .filter((summary): summary is SessionSummary => summary?.conversationId === conversationId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (current.length === 1) return current[0] ?? null;
  if (current.length > 1) {
    if (options.requireUnique === true) {
      logWarn(`session store: conversation ${conversationId} is current on ${current.length} sessions; refusing safety-sensitive lookup`);
      return null;
    }
    // Browser/page reopen semantics historically used the newest current session. Keep that
    // deterministic choice rather than manufacturing a third session. Safety-sensitive
    // callers (orphan retirement) opt into requireUnique above.
    return current[0] ?? null;
  }
  if (options.includeHistorical !== true) {
    if (!unreadable) rememberMissingCurrentConversation(conversationId);
    return null;
  }
  const historicalIds = new Set(catalog.historical.get(conversationId) ?? []);
  for (const [id, entry] of open) {
    if (entry.summary.chatIds.includes(conversationId)) historicalIds.add(id);
  }
  const historical = (await Promise.all([...historicalIds].map(answer)))
    .filter((summary): summary is SessionSummary => summary?.chatIds.includes(conversationId) === true)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (historical.length === 1) return historical[0] ?? null;
  if (historical.length > 1) {
    logWarn(`session store: conversation ${conversationId} appears in ${historical.length} session lineages; refusing to guess`);
  }
  return null;
}

/**
 * Has this ChatGPT conversation already been replaced inside any durable session lineage?
 *
 * This is intentionally independent of current attachment. Opening an old source chat after
 * Compact & Resume may create a new recording epoch for genuinely new user activity there, but
 * it must never restore automation authority that the successful A->B handoff retired. The
 * lineage is the durable fact: if any retained session contains A while being attached to a
 * different conversation, A is historical for browser recovery, Goal and Loop forever.
 */
export async function conversationWasSuperseded(conversationId: string): Promise<boolean> {
  if (!conversationId) return false;
  const catalog = await ensureAttachmentCatalog();
  const sessionIds = new Set(catalog.historical.get(conversationId) ?? []);
  for (const [id, entry] of open) {
    if (entry.summary.chatIds.includes(conversationId)) sessionIds.add(id);
  }
  for (const id of sessionIds) {
    const summary = open.get(id)?.summary ?? catalog.summaries.get(id) ?? null;
    if (summary?.chatIds.includes(conversationId) && summary.conversationId !== conversationId) return true;
  }
  return false;
}

/**
 * Whether one ChatGPT frontend is still the session's executable attachment.
 *
 * Historical `chatIds` are transcript lineage, not continuing authority. Compact & Resume
 * deliberately keeps A there so old messages remain readable, while `conversationId` moves to
 * B. Every caller that has to decide whether new work from A is still admissible uses this one
 * store-owned verdict rather than reinterpreting lineage for itself.
 */
export async function conversationAttachment(
  conversationId: string,
  sessionId: string | null = null
): Promise<'current' | 'superseded' | 'unknown'> {
  if (!conversationId) return 'unknown';
  if (sessionId) {
    const exact = await getSession(sessionId);
    if (!exact || !exact.chatIds.includes(conversationId)) return 'unknown';
    return exact.conversationId === conversationId ? 'current' : 'superseded';
  }
  const current = await findSessionByConversation(conversationId, { requireUnique: true });
  if (current) return 'current';
  return (await conversationWasSuperseded(conversationId)) ? 'superseded' : 'unknown';
}

/**
 * Where the work of a replaced ChatGPT conversation continues: the current chat and title of the
 * session that left it. A chat left twice points at the newest chat, never the middle one, since
 * a session holds one current conversation. The placeholder title of a chat not yet named is no
 * name, so it comes back empty. Null when no retained session left this one.
 */
export async function replacementOf(
  conversationId: string,
  sessionId: string | null = null
): Promise<{ conversationId: string; title: string } | null> {
  if (!conversationId) return null;
  const from = (summary: SessionSummary | null | undefined) =>
    summary && summary.chatIds.includes(conversationId) && summary.conversationId && summary.conversationId !== conversationId
      ? { conversationId: summary.conversationId, title: summary.title === 'ChatGPT session' ? '' : summary.title }
      : null;
  if (sessionId) return from(await getSession(sessionId));
  const catalog = await ensureAttachmentCatalog();
  const sessionIds = new Set(catalog.historical.get(conversationId) ?? []);
  for (const [id, entry] of open) {
    if (entry.summary.chatIds.includes(conversationId)) sessionIds.add(id);
  }
  for (const id of sessionIds) {
    const found = from(open.get(id)?.summary ?? catalog.summaries.get(id));
    if (found) return found;
  }
  return null;
}

/**
 * Filesystem time of the newest durable mutation belonging to a session.
 *
 * Session event timestamps describe when an action happened, not when it finally reached
 * disk. A five-minute MCP call therefore appends today with a `startedAt` from five minutes
 * ago. Stale/orphan cleanup must not look only at that semantic clock and immediately retire
 * work that was just written. The max mtime of the three mutable session projections is the
 * durable inactivity clock it needs.
 */
export async function sessionDurableModifiedAt(id: string): Promise<number | null> {
  assertSessionId(id);
  let newest = 0;
  for (const name of ['events.jsonl', 'messages.json', 'messages', 'meta.json']) {
    try {
      const stat = await fs.stat(path.join(sessionDir(id), name));
      newest = Math.max(newest, stat.mtimeMs);
    } catch {
      // A session can legitimately predate messages.json or have no structured events yet.
    }
  }
  return newest > 0 ? newest : null;
}

export async function getSession(id: string): Promise<SessionSummary | null> {
  assertSessionId(id);
  const summary = await readAuthoritativeSummary(id);
  return summary
    ? {
        ...summary,
        ...(summary.geminiConversationSlots ? { geminiConversationSlots: { ...summary.geminiConversationSlots } } : {})
      }
    : null;
}

/** Positive absence check for session-owned work; unreadable metadata is never proof of deletion. */
export async function sessionDirectoryMissing(id: string): Promise<boolean> {
  assertSessionId(id);
  const dir = sessionDir(id);
  if (open.has(id) || opening.has(id)) return false;
  try {
    await fs.lstat(dir);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  // An unavailable history root is not evidence that the user removed this session.
  try {
    return (await fs.stat(root)).isDirectory() && !open.has(id) && !opening.has(id);
  } catch { return false; }
}

/**
 * A null summary proves deletion only when the session directory is absent. An existing
 * directory with missing or unreadable metadata must remain recoverable by its owner.
 */
export async function getSessionOrNullIfMissing(id: string): Promise<SessionSummary | null> {
  const summary = await getSession(id);
  if (summary) return summary;
  if (await sessionDirectoryMissing(id)) return null;
  throw new Error('The session exists but its metadata could not be read.');
}

/** A plan is one replaceable session document, not another execution queue. */
async function readPlanFile(id: string): Promise<AgentPlan | null> {
  let handle;
  try {
    handle = await fs.open(path.join(sessionDir(id), 'plan.json'), 'r');
    const buffer = Buffer.alloc(MAX_AGENT_PLAN_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_AGENT_PLAN_BYTES) return null;
    const parsed = agentPlanSchema.safeParse(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

function clonePlan(plan: AgentPlan | null): AgentPlan | null {
  return plan ? structuredClone(plan) : null;
}

export async function readSessionPlan(id: string): Promise<AgentPlan | null> {
  assertSessionId(id);
  await open.get(id)?.queue;
  const entry = open.get(id);
  const target = path.join(sessionDir(id), 'plan.json');
  if (entry?.planCache) {
    const currentStat = await statRegularFileStrict(target);
    if (currentStat !== 'error' && sameFileStat(currentStat, entry.planCache.stat)) {
      return clonePlan(entry.planCache.plan);
    }
  }
  const statBefore = entry ? await statRegularFileStrict(target) : 'error';
  const plan = await readPlanFile(id);
  if (entry && open.get(id) === entry && statBefore !== 'error') {
    const statAfter = await statRegularFileStrict(target);
    entry.planCache = statAfter !== 'error' && sameFileStat(statBefore, statAfter)
      ? { stat: statAfter, plan: clonePlan(plan) }
      : undefined;
  }
  return plan;
}

export async function updateSessionPlan(
  id: string, conversationId: string, input: AgentPlanUpdate, startedAt: number,
  recovery?: { storedAt: number }
): Promise<boolean> {
  const plan = agentPlanSchema.parse({ ...agentPlanUpdateSchema.parse(input), updatedAt: startedAt });
  const bytes = JSON.stringify(plan);
  if (Buffer.byteLength(bytes) > MAX_AGENT_PLAN_BYTES) throw new Error('Plan exceeds its storage budget');
  const entry = await ensureOpen(id);
  return enqueueSessionOperation(entry, 'plan', async () => {
    // Rebind and plan updates use this same queue. A delayed A call cannot overwrite
    // B's plan after Compact & Resume, even if A was current when the tool started.
    if (entry.summary.conversationId !== conversationId) {
      const retiredAt = entry.summary.retiredChatAt?.[conversationId];
      if (!recovery || !entry.summary.conversationId || !entry.summary.chatIds.includes(conversationId) ||
        typeof retiredAt !== 'number' || !Number.isFinite(recovery.storedAt) || recovery.storedAt < 0 ||
        Math.max(startedAt, recovery.storedAt) >= retiredAt) return false;
    }
    const target = path.join(sessionDir(id), 'plan.json');
    let previous: AgentPlan | null;
    if (entry.planCache) {
      const currentStat = await statRegularFileStrict(target);
      previous = currentStat !== 'error' && sameFileStat(currentStat, entry.planCache.stat)
        ? entry.planCache.plan
        : await readPlanFile(id);
    } else {
      previous = await readPlanFile(id);
    }
    if (previous && previous.updatedAt > startedAt) return false;
    const temporary = `${target}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      await fs.writeFile(temporary, bytes, 'utf8');
      await fs.rename(temporary, target);
      renamed = true;
    } finally {
      if (!renamed) await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
    const writtenStat = await statRegularFileStrict(target);
    entry.planCache = writtenStat !== 'error' ? { stat: writtenStat, plan: clonePlan(plan) } : undefined;
    return true;
  });
}

/**
 * Steps handed to the person (#1695): one small `requests.json` per session, like the plan. Keyed
 * by session, not by ChatGPT chat, so a chat continued by Compact & Resume can still check them.
 */
// A full file of the largest allowed steps, with JSON escaping, stays well under this (about 21 MB).
const MAX_USER_REQUESTS_BYTES = 32 * 1024 * 1024;

/**
 * `quarantine` only inside the session queue: a reader outside it could otherwise move aside a
 * valid file a queued write had just put in place, losing a step the tool already reported.
 * Outside the queue a damaged file reads as no steps and stays where it is.
 */
/** Sessions whose damaged steps file was already reported; the screen reads it every few hundred ms. */
const unreadableUserRequests = new Set<string>();

function cloneUserRequests(requests: UserRequest[]): UserRequest[] {
  return requests.length === 0 ? [] : structuredClone(requests);
}

async function readUserRequestsFile(id: string, quarantine = false): Promise<{ requests: UserRequest[]; unreadable: boolean; quarantined: boolean }> {
  const target = path.join(sessionDir(id), 'requests.json');
  let text: string;
  try {
    const stat = await fs.stat(target);
    if (stat.size > MAX_USER_REQUESTS_BYTES) throw new SyntaxError('too large');
    text = await fs.readFile(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { unreadableUserRequests.delete(id); return { requests: [], unreadable: false, quarantined: false }; }
    if (!(error instanceof SyntaxError)) throw error;
    text = '';
  }
  try {
    const parsed = userRequestsFileSchema.safeParse(JSON.parse(text));
    if (parsed.success) { unreadableUserRequests.delete(id); return { requests: parsed.data.requests, unreadable: false, quarantined: false }; }
  } catch { /* unreadable: kept aside below */ }
  if (!quarantine) {
    // Once per damaged file, not on every read (CodeRabbit on #2049).
    if (!unreadableUserRequests.has(id)) {
      if (unreadableUserRequests.size >= 256) unreadableUserRequests.delete(unreadableUserRequests.values().next().value!);
      unreadableUserRequests.add(id);
      logWarn(`session ${id}: steps for the person are unreadable; showing none until the next change keeps the file aside`);
    }
    return { requests: [], unreadable: true, quarantined: false };
  }
  // Kept aside rather than overwritten, so a damaged file can still be looked at. If it cannot be
  // moved, nothing new is written over it.
  const aside = `${target}.unreadable-${Date.now()}`;
  try {
    await fs.rename(target, aside);
  } catch (error) {
    logWarn(`session ${id}: steps for the person are unreadable and could not be kept aside (${(error as NodeJS.ErrnoException).code ?? 'error'}); not writing over them`);
    throw new Error('The saved steps for the person are damaged and could not be kept aside, so no new step was written.');
  }
  unreadableUserRequests.delete(id);
  logWarn(`session ${id}: steps for the person were unreadable; kept as ${path.basename(aside)} and started empty`);
  return { requests: [], unreadable: false, quarantined: true };
}

async function readCachedUserRequests(id: string, entry: OpenSession | undefined, quarantine: boolean): Promise<UserRequest[]> {
  const target = path.join(sessionDir(id), 'requests.json');
  if (entry?.userRequestsCache && (!quarantine || !entry.userRequestsCache.unreadable)) {
    const currentStat = await statRegularFileStrict(target);
    if (currentStat !== 'error' && sameFileStat(currentStat, entry.userRequestsCache.stat)) {
      return cloneUserRequests(entry.userRequestsCache.requests);
    }
  }
  const statBefore = entry ? await statRegularFileStrict(target) : 'error';
  const result = await readUserRequestsFile(id, quarantine);
  if (entry && open.get(id) === entry) {
    if (result.quarantined) {
      entry.userRequestsCache = { stat: null, requests: [], unreadable: false };
    } else if (statBefore !== 'error') {
      const statAfter = await statRegularFileStrict(target);
      entry.userRequestsCache = statAfter !== 'error' && sameFileStat(statBefore, statAfter)
        ? { stat: statAfter, requests: cloneUserRequests(result.requests), unreadable: result.unreadable }
        : undefined;
    } else {
      entry.userRequestsCache = undefined;
    }
  }
  return result.requests;
}

async function writeUserRequestsFile(id: string, requests: UserRequest[], entry?: OpenSession): Promise<void> {
  const target = path.join(sessionDir(id), 'requests.json');
  const temporary = `${target}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    await fs.writeFile(temporary, JSON.stringify({ version: 1, requests }), 'utf8');
    await fs.rename(temporary, target);
    renamed = true;
  } finally {
    if (!renamed) await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
  if (entry && open.get(id) === entry) {
    const writtenStat = await statRegularFileStrict(target);
    entry.userRequestsCache = writtenStat !== 'error'
      ? { stat: writtenStat, requests: cloneUserRequests(requests), unreadable: false }
      : undefined;
  }
}

function newUserRequestId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  // randomInt draws without the bias a byte modulo 36 would have (CodeQL on #2049).
  return `ur_${Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]).join('')}`;
}

export type FileUserRequestResult =
  | { request: UserRequest; existing: boolean }
  | { refused: 'open-limit' };

/** Records a step for the person; the same open step asked again returns the first one. */
export async function fileUserRequest(
  id: string,
  input: Omit<UserRequest, 'id' | 'state' | 'createdAt' | 'answeredAt'>,
  now = Date.now()
): Promise<FileUserRequestResult> {
  const entry = await ensureOpen(id);
  return enqueueSessionOperation(entry, 'user-request', async () => {
    const requests = await readCachedUserRequests(id, entry, true);
    const existing = requests.find(request => request.state === 'open' && sameUserRequest(request, input));
    if (existing) return { request: existing, existing: true };
    if (requests.filter(request => request.state === 'open').length >= USER_REQUEST_LIMITS.open) return { refused: 'open-limit' };
    const request = userRequestSchema.parse({ ...input, id: newUserRequestId(), state: 'open', createdAt: now });
    const kept = [...requests, request];
    // Answered steps make room, oldest first; open ones are never dropped (20 open < 60 kept).
    while (kept.length > USER_REQUEST_LIMITS.kept) {
      const oldest = kept.findIndex(row => row.state !== 'open');
      if (oldest < 0) break;
      kept.splice(oldest, 1);
    }
    await writeUserRequestsFile(id, kept, entry);
    return { request, existing: false };
  });
}

/** The person's answer. Null when the step is unknown; an answered step keeps its first answer. */
export async function answerUserRequest(
  id: string, requestId: string, answer: 'done' | 'skipped', now = Date.now()
): Promise<{ request: UserRequest; changed: boolean } | null> {
  const entry = await ensureOpen(id);
  return enqueueSessionOperation(entry, 'user-request', async () => {
    const requests = await readCachedUserRequests(id, entry, true);
    const index = requests.findIndex(request => request.id === requestId);
    const current = requests[index];
    if (!current) return null;
    if (current.state !== 'open') return { request: current, changed: false };
    const request: UserRequest = { ...current, state: answer, answeredAt: now };
    requests[index] = request;
    await writeUserRequestsFile(id, requests, entry);
    return { request, changed: true };
  });
}

export async function readSessionUserRequests(id: string): Promise<UserRequest[]> {
  assertSessionId(id);
  await open.get(id)?.queue;
  return readCachedUserRequests(id, open.get(id), false);
}

/**
 * Round outlines (shared/turn-trace.ts): one small file per local turn under `traces/`, beside
 * the log rather than in it, since an outline is presentation and never evidence. Each write
 * replaces the turn's whole outline; the newest reads are kept in memory.
 */
const TRACE_TURN_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_TRACE_FILE_BYTES = 512 * 1024;
const MAX_TRACE_CACHE_ENTRIES = 512;
const MAX_TRACE_CACHE_BYTES = 16 * 1024 * 1024;
const traceCache = new Map<string, { json: string; trace: TurnTrace; bytes: number } | null>();
let traceCacheBytes = 0;
function traceCacheKey(id: string, turnId: string): string { return `${id}\u0000${turnId}`; }
function deleteTraceCacheKey(key: string): void {
  const existing = traceCache.get(key);
  if (existing) traceCacheBytes = Math.max(0, traceCacheBytes - existing.bytes);
  traceCache.delete(key);
}
function clearTraceCache(): void {
  traceCache.clear();
  traceCacheBytes = 0;
}
function rememberTrace(key: string, value: { json: string; trace: TurnTrace } | null): void {
  deleteTraceCacheKey(key);
  const stored = value ? { ...value, bytes: Buffer.byteLength(value.json, 'utf8') } : null;
  traceCache.set(key, stored);
  if (stored) traceCacheBytes += stored.bytes;
  while (traceCache.size > MAX_TRACE_CACHE_ENTRIES || traceCacheBytes > MAX_TRACE_CACHE_BYTES) {
    const oldest = traceCache.keys().next().value;
    if (oldest === undefined || (traceCache.size === 1 && stored && stored.bytes > MAX_TRACE_CACHE_BYTES)) break;
    deleteTraceCacheKey(oldest);
  }
}
async function readTraceFile(id: string, turnId: string): Promise<{ json: string; trace: TurnTrace } | null> {
  const key = traceCacheKey(id, turnId);
  if (traceCache.has(key)) {
    const hit = traceCache.get(key)!;
    traceCache.delete(key);
    traceCache.set(key, hit);
    return hit;
  }
  let value: { json: string; trace: TurnTrace } | null = null;
  try {
    const json = await fs.readFile(path.join(sessionDir(id), 'traces', `${turnId}.json`), 'utf8');
    const trace = json.length <= MAX_TRACE_FILE_BYTES ? turnTrace(JSON.parse(json)) : null;
    value = trace ? { json, trace } : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  rememberTrace(key, value);
  return value;
}

/** Replaces one turn's outline. False when it is unchanged, invalid, or the session is gone. */
export async function writeTurnTrace(id: string, turnId: string, input: unknown, question?: string): Promise<boolean> {
  assertSessionId(id);
  const incoming = TRACE_TURN_ID.test(turnId) ? turnTrace(input) : null;
  if (!incoming) return false;
  const entry = await ensureOpen(id);
  return enqueueSessionOperation(entry, 'trace', async () => {
    // An outline read from a page turn another question opened is not this turn's (#1301): the
    // moment a message sent into a running answer switches turns, the page can still name the
    // earlier local turn as the newer answer's owner.
    const asked = entry.summary.timelineTurns?.[turnId]?.questionId;
    if (question && asked && asked !== question) return false;
    // When a call first showed is known only to the page that ran the turn live; a page reloaded
    // since reads the same calls without it. The earliest time recorded for a call id is kept.
    const seen = new Map((await readTraceFile(id, turnId))?.trace.flatMap(item => item.kind === 'call' && item.at ? [[item.id, item.at] as const] : []) ?? []);
    const trace = incoming.map(item => {
      if (item.kind !== 'call' || !seen.has(item.id)) return item;
      const at = Math.min(seen.get(item.id)!, item.at ?? Infinity);
      return { ...item, at };
    });
    const json = JSON.stringify(trace);
    if (Buffer.byteLength(json) > MAX_TRACE_FILE_BYTES) return false;
    if ((await readTraceFile(id, turnId))?.json === json) return false;
    const folder = path.join(sessionDir(id), 'traces');
    const target = path.join(folder, `${turnId}.json`);
    const temporary = `${target}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(temporary, json, 'utf8');
      await fs.rename(temporary, target);
      renamed = true;
    } finally {
      if (!renamed) await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
    rememberTrace(traceCacheKey(id, turnId), { json, trace });
    return true;
  });
}

/** The outlines recorded for these turns; turns without one are absent. */
export async function readTurnTraces(id: string, turnIds: Iterable<string>): Promise<Record<string, TurnTrace>> {
  assertSessionId(id);
  await open.get(id)?.queue;
  const out: Record<string, TurnTrace> = {};
  for (const turnId of new Set(turnIds)) {
    if (!TRACE_TURN_ID.test(turnId)) continue;
    const found = await readTraceFile(id, turnId);
    if (found) out[turnId] = found.trace;
  }
  return out;
}

export async function endSession(id: string, dismissBrowserRecovery = false, expectedConversationId?: string): Promise<void> {
  const entry = dismissBrowserRecovery ? await ensureOpen(id) : open.get(id);
  if (!entry) return;
  const ended = await enqueueSessionOperation(entry, 'end', async () => {
    // A source tab may close while Compact & Resume commits a different frontend.
    if (expectedConversationId !== undefined && entry.summary.conversationId !== expectedConversationId) return false;
    if (entry.metaTimer) {
      clearTimeout(entry.metaTimer);
      entry.metaTimer = null;
    }
    entry.summary.endedAt = Date.now();
    if (dismissBrowserRecovery) entry.summary.browserRecoveryDismissedAt = entry.summary.endedAt;
    await writeMeta(entry);
    publishClosedSummary(entry.summary);
    return true;
  });
  if (ended && open.get(id) === entry) {
    open.delete(id);
    latestQuestionCache.delete(id);
    verifiedPrimaryStat.delete(id);
    if (open.size === 0) stopIdleSessionEvictionTimer();
  }
}

/**
 * Marks a session live again.
 *
 * Closing a ChatGPT tab ends its session, and reopening the same conversation
 * continues it — deliberately, so a chat is one history rather than a fragment per
 * visit. Without this the reopened session kept the `endedAt` from the close, and
 * everything after it was appended to a session the UI still drew as finished.
 */
export async function reopenSession(id: string, pageObservedAt?: number): Promise<void> {
  const entry = await ensureOpen(id);
  await enqueueSessionOperation(entry, 'reopen', async () => {
    const dismissedAt = entry.summary.browserRecoveryDismissedAt;
    const returned = dismissedAt !== undefined && pageObservedAt !== undefined && pageObservedAt > dismissedAt;
    if (entry.summary.endedAt === null && !returned) return;
    if (returned) delete entry.summary.browserRecoveryDismissedAt;
    entry.summary.endedAt = null;
    entry.summary.updatedAt = Date.now();
    await writeMeta(entry);
  });
}

export async function renameSession(id: string, title: string, source: SessionSummary['titleSource'] = 'manual', conversationId?: string): Promise<void> {
  const entry = await ensureOpen(id);
  await enqueueSessionOperation(entry, 'rename', async () => {
    if (source !== 'manual' && entry.summary.titleSource === 'manual') {
      // The user's name stays; ChatGPT's newer title is kept for when the name is cleared.
      // The same rules as an unnamed chat: worker and helper chats keep their origin's title, a
      // chat this app opened is named by its request, and a project page title is never a name.
      if (source === undefined || (conversationId && entry.summary.conversationId !== conversationId)) return;
      if (entry.summary.origin && entry.summary.origin.kind !== 'desktop') return;
      const auto = entry.summary.autoTitle;
      if (source === 'fallback' && auto?.source === 'provider') return;
      if (source === 'provider' && (providerTitleIgnored(entry.summary) || projectPageTitle(title))) return;
      const next = { title: title.slice(0, 120), source };
      if (auto?.title === next.title && auto.source === next.source) return;
      entry.summary.autoTitle = next;
      await writeMeta(entry);
      return;
    }
    if (source === 'manual' && entry.summary.titleSource !== 'manual') {
      entry.summary.autoTitle = { title: entry.summary.title, source: entry.summary.titleSource === 'provider' ? 'provider' : 'fallback' };
    }
    if (source !== 'manual') {
      if (conversationId && entry.summary.conversationId !== conversationId) return;
      if (!automaticTitle(entry.summary, firstTitleMessage(entry.messages.values(), entry.summary.origin?.branchOf))) return;
      if (source === 'fallback' && entry.summary.titleSource === 'provider') return;
      if (source === 'provider' && (providerTitleIgnored(entry.summary) || projectPageTitle(title))) return;
    }
    if (entry.summary.title === title.slice(0, 120) && entry.summary.titleSource === source) return;
    entry.summary.title = title.slice(0, 120);
    entry.summary.titleSource = source;
    await writeMeta(entry);
  });
}

/**
 * Drops the user's own name for a chat and shows the title the app would show without it: ChatGPT's
 * current title when one was seen, else the one from the first message (#1107).
 */
export async function clearSessionName(id: string): Promise<void> {
  const entry = await ensureOpen(id);
  await enqueueSessionOperation(entry, 'rename', async () => {
    if (entry.summary.titleSource !== 'manual') return;
    const auto = entry.summary.autoTitle;
    const first = firstTitleMessage(entry.messages.values(), entry.summary.origin?.branchOf);
    entry.summary.title = auto?.title || (first ? userTitle(first.message.text, first.authoredText) : '') || 'ChatGPT session';
    entry.summary.titleSource = auto?.source ?? 'fallback';
    delete entry.summary.autoTitle;
    await writeMeta(entry);
  });
}

/** Persist current provider selection independently of recording/history replay. */
export async function observeSessionModel(
  id: string, conversationId: string, model: string, observedAt: number,
  reasoningEffort?: ReasoningEffort,
  fallbackInfo?: { fallback?: boolean; fallbackReason?: GeminiModelFallbackReason }
): Promise<void> {
  if (!/^[a-zA-Z0-9 ._-]{1,80}$/.test(model) || !Number.isFinite(observedAt)) return;
  const entry = await ensureOpen(id);
  await enqueueSessionOperation(entry, 'model-selection', async () => {
    // Late old-document reports cannot change the replacement's policy. Repeated observations
    // and delayed delivery receipts cannot overwrite a newer provider selection either.
    const previous = entry.summary.selectedModel;
    const latestObservedAt = Math.max(previous?.observedAt ?? 0, previous?.nativeObserved?.observedAt ?? 0);
    if (entry.summary.conversationId !== conversationId || observedAt < latestObservedAt) return;
    let selectedModel: NonNullable<SessionSummary['selectedModel']>;
    if (fallbackInfo?.fallback === true) {
      const nativeObserved: NativeObservedModel = {
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(fallbackInfo.fallbackReason ? { fallbackReason: fallbackInfo.fallbackReason } : {}),
        observedAt
      };
      selectedModel = previous?.conversationId === conversationId
        ? {
            conversationId,
            model: previous.model,
            observedAt,
            ...(previous.reasoningEffort ? { reasoningEffort: previous.reasoningEffort } : {}),
            nativeObserved
          }
        : {
            conversationId,
            model,
            observedAt,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            nativeObserved
          };
    } else {
      selectedModel = {
        conversationId,
        model,
        observedAt,
        ...(reasoningEffort ? { reasoningEffort } : {})
      };
    }
    if (JSON.stringify(entry.summary.selectedModel) === JSON.stringify(selectedModel)) return;
    const staged = { ...entry.summary, selectedModel };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishCachedSummary(staged, false);
  });
}

/** Bind once before publishing project work; a task never silently changes folders. */
export async function bindSessionProject(id: string, projectId: string): Promise<void> {
  if (!/^[a-f0-9-]{36}$/i.test(projectId)) throw new Error('Invalid project id');
  const entry = await ensureOpen(id);
  await enqueueSessionOperation(entry, 'project', async () => {
    if (entry.summary.projectId === projectId) return;
    if (entry.summary.projectId) throw new Error('Session already belongs to another project');
    const staged = { ...entry.summary, projectId, contextProjectEpoch: randomUUID() };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishAttachmentSummary(staged);
  });
}

/**
 * The person moves a chat to another project, or out of one (#1919): unlike the one-time binding
 * above, this replaces a project. Its commands then run in the new project's folder.
 */
export async function moveSessionProject(id: string, projectId: string | null): Promise<void> {
  if (projectId !== null && !/^[a-f0-9-]{36}$/i.test(projectId)) throw new Error('Invalid project id');
  const entry = await ensureOpen(id);
  await enqueueSessionOperation(entry, 'project move', async () => {
    const { projectId: _previous, projectNotePending: _note, ...rest } = entry.summary;
    // Into a project: the person's next message tells ChatGPT the folder, once (#1919). Not a
    // sub-agent's: an isolated worker keeps working in its own allocated workspace.
    const subAgent = rest.origin?.kind === 'worker' || rest.origin?.kind === 'helper';
    const staged: SessionSummary = { ...rest, ...(projectId ? { projectId, ...(subAgent ? {} : { projectNotePending: true as const }) } : {}), projectChosen: true,
      ...(entry.summary.projectId !== (projectId ?? undefined) ? { contextProjectEpoch: randomUUID() } : {}) };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishAttachmentSummary(staged);
  });
}

/**
 * The person changed this chat's project's related folders (#1689): their next message tells ChatGPT
 * the project folder and the related folders again, once, as after a move. Old messages stay as they are.
 */
export async function markProjectNote(id: string, projectId: string): Promise<boolean> {
  const entry = await ensureOpen(id);
  return enqueueSessionOperation(entry, 'project note', async () => {
    const subAgent = entry.summary.origin?.kind === 'worker' || entry.summary.origin?.kind === 'helper';
    if (entry.summary.projectId !== projectId || subAgent || entry.summary.projectNotePending) return false;
    const staged: SessionSummary = { ...entry.summary, projectNotePending: true };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishCachedSummary(staged, false);
    return true;
  });
}

/** The person's message that told ChatGPT a moved chat's folder was delivered. */
export async function clearProjectNote(id: string): Promise<void> {
  const entry = await ensureOpen(id);
  await enqueueSessionOperation(entry, 'project note', async () => {
    if (!entry.summary.projectNotePending) return;
    const { projectNotePending: _done, ...staged } = entry.summary;
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishCachedSummary(staged, false);
  });
}

/**
 * Records that this app opened the chat, and names the session accordingly.
 *
 * One write rather than a rename followed by a stamp, because the two are the same
 * fact: the origin is where the name came from, and a session that carried one without
 * the other would either show the bootstrap prompt as its name or claim a role the
 * name contradicts.
 */
export async function setSessionOrigin(id: string, origin: SessionOrigin, title: string): Promise<void> {
  const parentProject = async () => origin.fromSessionId ? (await getSession(origin.fromSessionId))?.projectId : undefined;
  const entry = await ensureOpen(id);
  let written: string | undefined;
  await enqueueSessionOperation(entry, 'origin write', async () => {
    // Read when the write happens, not before it waited its turn: the main chat may have moved.
    const inheritedProject = await parentProject();
    written = inheritedProject;
    if (inheritedProject && entry.summary.projectId && entry.summary.projectId !== inheritedProject) throw new Error('Session origin belongs to another project');
    // A name the user gave the chat stays; the origin's title becomes the one clearing it restores.
    const named = entry.summary.titleSource === 'manual';
    const staged = { ...entry.summary, origin, ...(named ? { autoTitle: { title: title.slice(0, 120), source: 'fallback' as const } } : { title: title.slice(0, 120) }),
      ...(inheritedProject ? { projectId: inheritedProject,
        ...(entry.summary.projectId !== inheritedProject ? { contextProjectEpoch: randomUUID() } : {}) } : {}) };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishAttachmentSummary(staged);
  });
  // A worker or helper follows its main chat: if that chat moved to another project while this was
  // written, follow it (#1919). The move itself also looks for such stragglers once it is done.
  const now = await parentProject();
  if (!origin.fromSessionId || (origin.kind !== 'worker' && origin.kind !== 'helper') || now === written) return;
  await enqueueSessionOperation(entry, 'origin project follow', async () => {
    if ((entry.summary.projectId ?? undefined) !== written) return;
    const { projectId: _previous, ...rest } = entry.summary;
    const staged: SessionSummary = { ...rest, ...(now ? { projectId: now } : {}), contextProjectEpoch: randomUUID() };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishAttachmentSummary(staged);
  });
}

/** Archive accepted broker presentation in the exact recorded worker session, never create one. */
export async function recordWorkerAssignment(assignment: WorkerAssignmentSummary): Promise<void> {
  if (!assignment.conversationId || !assignment.agentId || assignment.label.length > 60 ||
      assignment.task.length > 8200 || !Number.isFinite(assignment.recordedAt)) return;
  const summary = await findSessionByConversation(assignment.conversationId, { requireUnique: true });
  if (!summary) return;
  const entry = await ensureOpen(summary.id);
  await enqueueSessionOperation(entry, 'worker assignment projection', async () => {
    const current = entry.summary;
    if (current.conversationId !== assignment.conversationId || current.origin?.kind !== 'worker' ||
        current.origin.agentId !== assignment.agentId) return;
    const previous = current.workerAssignment;
    if (previous && (previous.recordedAt > assignment.recordedAt ||
        (previous.conversationId === assignment.conversationId && previous.label === assignment.label &&
         previous.task === assignment.task))) return;
    const staged = { ...current, workerAssignment: { ...assignment } };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishCachedSummary(staged, false);
  });
}

type SessionSummaryWithGeminiSlot = SessionSummary & {
  geminiSlotId?: string | null;
  geminiConversationSlots?: Record<string, string>;
};

/** Persist the paired Gemini account slot bound to this session (and optionally conversationId). */
export async function setSessionGeminiSlot(
  sessionId: string,
  conversationId: string | null,
  slotId: string
): Promise<void> {
  assertSessionId(sessionId);
  const trimmedSlot = typeof slotId === 'string' ? slotId.trim().slice(0, 64) : '';
  if (!trimmedSlot) return;
  const trimmedConv = typeof conversationId === 'string' && conversationId.trim()
    ? conversationId.trim().slice(0, 256)
    : null;
  await withOpenSessionOperation(sessionId, 'gemini-slot', async (entry) => {
    if (isSessionRemoving(sessionId)) return;
    const current = entry.summary as SessionSummaryWithGeminiSlot;
    const prevSlots = current.geminiConversationSlots ?? {};
    const sameSlot = current.geminiSlotId === trimmedSlot;
    const sameConvSlot = !trimmedConv || prevSlots[trimmedConv] === trimmedSlot;
    if (sameSlot && sameConvSlot) return;
    const nextSlots = trimmedConv
      ? { ...prevSlots, [trimmedConv]: trimmedSlot }
      : current.geminiConversationSlots
        ? { ...prevSlots }
        : undefined;
    const staged: SessionSummaryWithGeminiSlot = {
      ...current,
      geminiSlotId: trimmedSlot,
      ...(nextSlots ? { geminiConversationSlots: nextSlots } : {})
    };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    entry.summary = staged;
    clearPendingMetaFlush(entry);
    publishCachedSummary(staged, false);
  });
}

export type ReserveGeminiConversationSlotResult =
  | { ok: true; sessionId: string; ownerSlotId: string; createdReservation: boolean }
  | {
      ok: false;
      reason: 'slot_mismatch' | 'slot_revoked' | 'provider_mismatch' | 'ambiguous_sessions' | 'invalid_args' | 'deleted_history' | 'session_removing';
      ownerSlotId: string | null;
    };

async function withGeminiConversationReservationLock<T>(
  conversationId: string,
  operation: () => Promise<T>
): Promise<T> {
  const prior = geminiSlotReservationLocks.get(conversationId) ?? Promise.resolve();
  const work = prior.then(operation);
  const settled = work.then(() => undefined, () => undefined);
  geminiSlotReservationLocks.set(conversationId, settled);
  try {
    return await work;
  } finally {
    if (geminiSlotReservationLocks.get(conversationId) === settled) {
      geminiSlotReservationLocks.delete(conversationId);
    }
  }
}

interface DeletedGeminiHistory {
  ownerSlotId: string | null;
  deletedAt: number;
}

function deletedGeminiHistoryPath(conversationId: string): string {
  assertReady();
  return path.join(root, '.deleted-gemini', `${createHash('sha256').update(conversationId).digest('hex')}.json`);
}

/** Explicit local removal is different from closing a browser tab. Retain only the
 * deleted route's identity and former account slot, never its transcript or receipts.
 * Missing is the only result that authorizes ordinary first-sight import. */
export async function deletedGeminiHistory(conversationId: string): Promise<DeletedGeminiHistory | null> {
  try {
    const marker = JSON.parse(await fs.readFile(deletedGeminiHistoryPath(conversationId), 'utf8')) as DeletedGeminiHistory;
    if (!marker || !Number.isFinite(marker.deletedAt) ||
        !(marker.ownerSlotId === null || (typeof marker.ownerSlotId === 'string' && marker.ownerSlotId.length > 0 && marker.ownerSlotId.length <= 64))) {
      throw new Error('Deleted Gemini history marker is unreadable');
    }
    return marker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Called only by the explicit Remove IPC while its existing session removal fence is held.
 * Commit before detaching the recorder or removing any files; the reservation lock orders
 * the marker with in-flight first-sight imports. A failed write must leave the row intact. */
export async function rememberDeletedGeminiHistory(sessionId: string): Promise<string[]> {
  await settleSessionWrites(sessionId);
  const summary = await getSessionOrNullIfMissing(sessionId);
  if (!summary) return [];
  // A resumed session can have Gemini ancestors on different slots (and non-Gemini
  // ancestors). Only exact recorded Gemini slot bindings and the current Gemini route
  // prove provider identity; never treat every historical chatId as a Gemini route.
  const routes = new Map<string, string | null>(Object.entries(summary.geminiConversationSlots ?? {}));
  if (summary.conversationId && normalizeChatProvider(summary.provider) === 'gemini' && !routes.has(summary.conversationId)) {
    routes.set(summary.conversationId, summary.geminiSlotId ?? null);
  }
  const deletedAt = Date.now();
  for (const [conversationId, ownerSlotId] of routes) {
    await withGeminiConversationReservationLock(conversationId, async () => {
      const prior = await deletedGeminiHistory(conversationId);
      if (prior) return;
      const target = deletedGeminiHistoryPath(conversationId);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        const handle = await fs.open(temporary, 'wx');
        try {
          await handle.writeFile(JSON.stringify({ ownerSlotId, deletedAt }), 'utf8');
          await handle.sync();
        } finally { await handle.close(); }
        await fs.rename(temporary, target);
      } finally { await fs.rm(temporary, { force: true }); }
    });
  }
  return [...routes.keys()];
}

/** The recorder's ordinary first-sight creation shares the bridge reservation lock.
 * Re-resolve after entering it, since a reservation or deletion could win while the
 * recorder was looking up the title or waiting on a Compact & Resume commit. */
export async function createObservedConversationSession(
  conversationId: string, options: Parameters<typeof createSession>[0]
): Promise<{ summary: SessionSummary; created: boolean } | null> {
  return withGeminiConversationReservationLock(conversationId, async () => {
    if (await deletedGeminiHistory(conversationId)) return null;
    const existing = await findSessionByConversation(conversationId);
    if (existing) return isSessionRemoving(existing.id) ? null : { summary: existing, created: false };
    if (await conversationWasSuperseded(conversationId)) return null;
    return { summary: await createSession(options), created: true };
  });
}

/**
 * Durable pre-mutation reservation of a Gemini conversation's single owning account slot.
 *
 * Uses `session.geminiConversationSlots` as the sole durable ownership source (never a
 * parallel table). Serializes concurrent reservations for the same `conversationId`,
 * validates `options.isSlotCurrent` right at the linearization point before any durable write,
 * and atomically persists either an update to an existing Gemini session or a minimal
 * reserved Gemini session so ownership survives restarts before the first transcript write.
 */
export async function reserveDurableGeminiConversationSlot(
  conversationId: string,
  slotId: string,
  options?: {
    sessionId?: string | null;
    isSlotCurrent?: () => boolean;
    allowCreateReservation?: boolean;
    committedResumeDestination?: boolean;
    now?: number;
  }
): Promise<ReserveGeminiConversationSlotResult> {
  const trimmedConv = typeof conversationId === 'string' ? conversationId.trim() : '';
  const trimmedSlot = typeof slotId === 'string' ? slotId.trim() : '';
  if (!trimmedConv || trimmedConv.length > 256 || !trimmedSlot || trimmedSlot.length > 64) {
    return { ok: false, reason: 'invalid_args', ownerSlotId: null };
  }
  const explicitSessionId = options?.sessionId ?? null;
  if (explicitSessionId !== null && (typeof explicitSessionId !== 'string' || !/^[0-9a-z-]{8,64}$/i.test(explicitSessionId))) {
    return { ok: false, reason: 'invalid_args', ownerSlotId: null };
  }
  if (options?.now !== undefined && (typeof options.now !== 'number' || !Number.isFinite(options.now))) {
    return { ok: false, reason: 'invalid_args', ownerSlotId: null };
  }

  return withGeminiConversationReservationLock(trimmedConv, async (): Promise<ReserveGeminiConversationSlotResult> => {
    const deleted = await deletedGeminiHistory(trimmedConv);
    if (deleted) {
      return { ok: false, reason: deleted.ownerSlotId && deleted.ownerSlotId !== trimmedSlot ? 'slot_mismatch' : 'deleted_history', ownerSlotId: deleted.ownerSlotId };
    }
    const catalog = await ensureAttachmentCatalog();
    let unreadable = !catalog.complete;
    const candidateIds = new Set<string>();
    for (const id of catalog.current.get(trimmedConv) ?? []) candidateIds.add(id);
    for (const id of catalog.geminiSlotConversations.get(trimmedConv) ?? []) candidateIds.add(id);
    for (const id of catalog.historical.get(trimmedConv) ?? []) candidateIds.add(id);
    for (const [id, entry] of open) {
      const summary = entry.summary;
      if (
        summary.conversationId === trimmedConv ||
        Boolean(summary.geminiConversationSlots?.[trimmedConv]) ||
        summary.chatIds.includes(trimmedConv)
      ) {
        candidateIds.add(id);
      }
    }

    const resolved = (
      await Promise.all(
        [...candidateIds].map(async (id) => {
          try {
            return await getSession(id);
          } catch {
            unreadable = true;
            return null;
          }
        })
      )
    ).filter((summary): summary is SessionSummary => summary !== null);

    const currentOwners = resolved.filter((summary) => summary.conversationId === trimmedConv);
    const slotOwners = resolved.filter((summary) => Boolean(summary.geminiConversationSlots?.[trimmedConv]));
    const allOwners = resolved.filter(
      (summary) =>
        summary.conversationId === trimmedConv ||
        Boolean(summary.geminiConversationSlots?.[trimmedConv]) ||
        summary.chatIds.includes(trimmedConv)
    );

    let targetSession: SessionSummary | null = null;
    if (explicitSessionId !== null) {
      if (allOwners.some((summary) => summary.id !== explicitSessionId)) {
        return { ok: false, reason: 'ambiguous_sessions', ownerSlotId: null };
      }
      const explicit = await getSession(explicitSessionId);
      if (explicit) {
        targetSession = explicit;
      } else {
        if (options?.allowCreateReservation === false) {
          return { ok: false, reason: 'slot_mismatch', ownerSlotId: null };
        }
        return { ok: false, reason: 'invalid_args', ownerSlotId: null };
      }
    } else if (currentOwners.length > 1) {
      return { ok: false, reason: 'ambiguous_sessions', ownerSlotId: null };
    } else if (currentOwners.length === 1) {
      if (slotOwners.some((summary) => summary.id !== currentOwners[0]!.id)) {
        return { ok: false, reason: 'ambiguous_sessions', ownerSlotId: null };
      }
      targetSession = currentOwners[0]!;
    } else if (allOwners.length > 1) {
      return { ok: false, reason: 'ambiguous_sessions', ownerSlotId: null };
    } else if (allOwners.length === 1) {
      targetSession = allOwners[0]!;
    } else if (unreadable) {
      return { ok: false, reason: 'ambiguous_sessions', ownerSlotId: null };
    }

    if (targetSession !== null) {
      if (isSessionRemoving(targetSession.id)) return { ok: false, reason: 'session_removing', ownerSlotId: null };
      if (normalizeChatProvider(targetSession.provider) !== 'gemini') {
        return { ok: false, reason: 'provider_mismatch', ownerSlotId: null };
      }
      return withOpenSessionOperation(targetSession.id, 'gemini-slot-reserve', async (entry) => {
        if (isSessionRemoving(targetSession!.id)) return { ok: false, reason: 'session_removing', ownerSlotId: null };
        const current = entry.summary as SessionSummaryWithGeminiSlot;
        if (normalizeChatProvider(current.provider) !== 'gemini') {
          return { ok: false, reason: 'provider_mismatch', ownerSlotId: null };
        }
        const prevSlots = current.geminiConversationSlots ?? {};
        const existingConvOwner = prevSlots[trimmedConv] ?? null;
        const allowsCrossAccountResumeBind = Boolean(
          options?.committedResumeDestination === true &&
          !existingConvOwner &&
          current.conversationId === trimmedConv
        );
        const existingOwner =
          existingConvOwner ??
          (!allowsCrossAccountResumeBind && current.conversationId === trimmedConv ? current.geminiSlotId ?? null : null);
        if (existingOwner && existingOwner !== trimmedSlot) {
          return { ok: false, reason: 'slot_mismatch', ownerSlotId: existingOwner };
        }
        if (options?.isSlotCurrent && !options.isSlotCurrent()) {
          return { ok: false, reason: 'slot_revoked', ownerSlotId: existingOwner ?? null };
        }
        const shouldUpdateSessionSlot = !current.geminiSlotId || current.conversationId === trimmedConv;
        const nextSessionSlot = shouldUpdateSessionSlot ? trimmedSlot : current.geminiSlotId;
        if (existingConvOwner === trimmedSlot && current.geminiSlotId === nextSessionSlot) {
          return { ok: true, sessionId: current.id, ownerSlotId: trimmedSlot, createdReservation: false };
        }
        const staged: SessionSummaryWithGeminiSlot = {
          ...current,
          geminiSlotId: nextSessionSlot,
          geminiConversationSlots: { ...prevSlots, [trimmedConv]: trimmedSlot }
        };
        entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
        entry.summary = staged;
        clearPendingMetaFlush(entry);
        publishCachedSummary(staged, false);
        return { ok: true, sessionId: current.id, ownerSlotId: trimmedSlot, createdReservation: false };
      });
    }

    if (options?.allowCreateReservation === false) {
      return { ok: false, reason: 'slot_mismatch', ownerSlotId: null };
    }
    if (options?.isSlotCurrent && !options.isSlotCurrent()) {
      return { ok: false, reason: 'slot_revoked', ownerSlotId: null };
    }
    const created = await createSession({
      conversationId: trimmedConv,
      provider: 'gemini',
      titleSource: 'fallback',
      geminiSlotId: trimmedSlot,
      geminiConversationSlots: { [trimmedConv]: trimmedSlot },
      ...(options?.now !== undefined ? { now: options.now } : {})
    });
    return { ok: true, sessionId: created.id, ownerSlotId: trimmedSlot, createdReservation: true };
  });
}

/**
 * Attaches this durable session to a different ChatGPT conversation.
 *
 * The single canonical session-transfer primitive: Compact & Resume does not create a
 * second session and copy state into it, it moves the one session's frontend from chat A
 * to chat B. Everything the session owns — its recorded history, its title, its origin, its
 * handoffs, and by extension the workspace and swarm binding keyed off it — follows for
 * free, precisely because none of it was ever keyed on the ChatGPT conversation.
 *
 * `contextTokens` is the one figure that resets, and it is not an exception to that rule:
 * it measures what the *attached chat* is carrying, and chat B is carrying only the
 * handoff. `estimatedTokens` keeps counting the session's whole life.
 *
 * Refuses rather than guesses when the session is not attached where the caller thinks it
 * is. That check is what makes the commit safe to retry and impossible to apply twice.
 *
 * ## Commit on success, never before
 *
 * The move is staged on a *clone* and only published into the live summary once the durable
 * write has actually landed. Mutating the live summary first and writing afterwards looked
 * equivalent and was not: a failed `writeMeta` returned false while memory already said
 * chat B, and the next scheduled flush then wrote that state to disk anyway — so a commit
 * that reported failure completed itself a second later. The requirement is absolute in the
 * other direction: a failed A→B commit leaves the session attached to A, in memory and on
 * disk alike. Publishing is a field-by-field copy into the existing object, because callers
 * hold that reference.
 */
export async function rebindSession(
  id: string,
  fromConversationId: string | null,
  toConversationId: string,
  committedResumeHandoffId?: string,
  options?: { shouldCommit?: () => boolean; toProvider?: ChatProvider; preserveActiveTurn?: boolean }
): Promise<boolean> {
  if (!toConversationId || fromConversationId === toConversationId || isSessionRemoving(id)) return false;
  if (committedResumeHandoffId !== undefined && !/^[0-9a-z-]{8,64}$/i.test(committedResumeHandoffId)) return false;
  // Same rule as createSession: once a mutation may attach B, no pre-existing cached miss for
  // B is authoritative. Clearing it early is safe even if the move later refuses or fails.
  missingCurrentConversations.delete(toConversationId);
  const entry = await ensureOpen(id);
  return enqueueSessionOperation(entry, 'rebind', async () => {
    if (entry.summary.conversationId !== fromConversationId || isSessionRemoving(id)) return false;
    // Browser conversation ids are UUID-like (and AGY ids use the `agy-` prefix). A handful of
    // store unit tests deliberately use short symbolic ids and reuse them across retained temp
    // sessions; ownership safety applies to the real identity domain rather than test ids.
    if (/^(?:agy-[0-9a-z-]{4,60}|[0-9a-f-]{8,64})$/i.test(toConversationId)) {
      // Any existing owner is a collision witness. A unique-only lookup also returns
      // null for duplicate owners and would incorrectly admit a third local session.
      const target = await findSessionByConversation(toConversationId);
      if (target && target.id !== id) {
        logWarn(`session ${id} cannot move to ${toConversationId}: that chat already belongs to ${target.id}`);
        return false;
      }
    }
    if (await deletedGeminiHistory(toConversationId) || isSessionRemoving(id) || (options?.shouldCommit && !options.shouldCommit())) {
      return false;
    }
    const nextProvider = options?.toProvider ? normalizeChatProvider(options.toProvider) : entry.summary.provider;
    const staged: SessionSummary = {
      ...entry.summary,
      provider: nextProvider,
      conversationId: toConversationId,
      retiredChatAt: fromConversationId ? { ...entry.summary.retiredChatAt, [fromConversationId]: Date.now() } : entry.summary.retiredChatAt,
      chatIds: entry.summary.chatIds.includes(toConversationId)
        ? [...entry.summary.chatIds]
        : [...entry.summary.chatIds, toConversationId],
      contextTokens: 0,
      activeTurnId: options?.preserveActiveTurn === true ? entry.summary.activeTurnId : null,
      finishTurn: null,
      browserRecoveryDismissedAt: undefined,
      ...(committedResumeHandoffId !== undefined
        ? { lastCommittedResumeHandoffId: committedResumeHandoffId }
        : {}),
      // After Compact & Resume the person's next message tells the new chat its project folder and
      // the project's related folders as they are then (#1689), not as the old chat's brief knew them.
      ...(committedResumeHandoffId !== undefined && entry.summary.projectId &&
        entry.summary.origin?.kind !== 'worker' && entry.summary.origin?.kind !== 'helper'
        ? { projectNotePending: true as const }
        : {}),
      updatedAt: Date.now(),
      // A session whose chat was closed during the handover is live again the moment its new
      // chat is attached; leaving `endedAt` set would draw a visibly growing session as over.
      endedAt: null
    };

    const prevProvider = entry.summary.provider;
    try {
      await flushPendingMessageWritesNow(id, entry);
      await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    } catch (err) {
      logWarn(`session ${id} could not be moved to ${toConversationId}: ${(err as Error).message}`);
      return false;
    }

    // Past this point nothing can fail: the durable record already says chat B.
    Object.assign(entry.summary, staged);
    clearPendingMetaFlush(entry);
    missingCurrentConversations.delete(toConversationId);
    publishAttachmentSummary(entry.summary);
    // A new chat gets its first id here; "moved from conversation null" read like a fault in Activity.
    const labelFor = (p: ChatProvider | undefined): string => p === 'gemini' ? 'Gemini' : p === 'agy' ? 'AGY' : 'ChatGPT';
    const fromLabel = labelFor(prevProvider);
    const toLabel = labelFor(staged.provider);
    logInfo(fromConversationId
      ? (fromLabel === toLabel
        ? `session ${id} moved from ${toLabel} conversation ${fromConversationId} to ${toConversationId}`
        : `session ${id} moved from ${fromLabel} conversation ${fromConversationId} to ${toLabel} conversation ${toConversationId}`)
      : `session ${id} is now ${toLabel} conversation ${toConversationId}`);
    return true;
  });
}

/**
 * Repairs successful-resume provenance after recovery proves the A→B session move already landed.
 *
 * Normal continuation commit writes this id atomically inside {@link rebindSession}. A crash can
 * leave the continuation WAL in `committing` after that metadata write, and older builds could
 * move the session before this field existed. In either case, the durable continuation's handoff
 * id plus the session already being attached to B authorises this one-field repair. Any other
 * current attachment is refused rather than inferred.
 */
export async function ensureCommittedResumeHandoff(
  id: string,
  conversationId: string,
  handoffId: string
): Promise<boolean> {
  if (!conversationId || !/^[0-9a-z-]{8,64}$/i.test(handoffId)) return false;
  const entry = await ensureOpen(id);
  return enqueueSessionOperation(entry, 'committed resume provenance repair', async () => {
    if (entry.summary.conversationId !== conversationId) return false;
    if (entry.summary.lastCommittedResumeHandoffId === handoffId) return true;
    const staged: SessionSummary = {
      ...entry.summary,
      // This is recovery of an already-landed semantic move, not new user/session activity.
      // Preserve the original recency rather than making an app restart reorder old sessions.
      lastCommittedResumeHandoffId: handoffId
    };
    entry.lastWrittenMetaJson = await writeSummary(staged, entry.historySeq, entry.lastWrittenMetaJson);
    Object.assign(entry.summary, staged);
    clearPendingMetaFlush(entry);
    publishCachedSummary(entry.summary, false);
    return true;
  });
}

// ----------------------------------------------------------------- assets

/** G2 references bind to the project and the original admitted native request.
 * This provenance is written by the host, never from model arguments. */
export interface ToolDocumentContextScope {
  projectId: string | null;
  projectEpoch: string | null;
  /** Hash of the resolved native project root, not a model-supplied path.
   * A replacement project folder must not inherit archived output access. */
  projectRootSha256: string | null;
  conversationId: string;
  requestId: string;
  tool: string;
  surface?: 'core' | 'desktop' | 'plugins';
  /** Only set for the exact post-shield tool text, not arbitrary attachments
   * or combined tool/user/worker output. */
  shieldedOriginal?: true;
}

export interface ToolDocumentReference {
  attachmentId: string;
  sha256: string;
  chars: number;
  size: number;
  contextScope?: ToolDocumentContextScope;
}

const TOOL_DOCUMENT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function validToolDocumentContextScope(scope: unknown): scope is ToolDocumentContextScope {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return false;
  const value = scope as Record<string, unknown>;
  return (value.projectId === null || typeof value.projectId === 'string' && TOOL_DOCUMENT_ID.test(value.projectId)) &&
    (value.projectEpoch === null || typeof value.projectEpoch === 'string' && TOOL_DOCUMENT_ID.test(value.projectEpoch)) &&
    (value.projectId === null ? value.projectRootSha256 === null : typeof value.projectRootSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.projectRootSha256)) &&
    typeof value.conversationId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value.conversationId) &&
    typeof value.requestId === 'string' && /^cosmcp_[a-f0-9]{64}$/.test(value.requestId) &&
    typeof value.tool === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value.tool) &&
    (value.surface === undefined || value.surface === 'core' || value.surface === 'desktop' || value.surface === 'plugins') &&
    (value.shieldedOriginal === undefined || value.shieldedOriginal === true);
}

/** Session-owned membership, persisted before a tool result publishes its pointer.
 * No process-local eviction: deleting the session retires these references with its assets. */
const UNPAIRED_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Returns true iff `text` contains no lone UTF-16 surrogates (uses native ES2024 `isWellFormed` when available). */
export function isWellFormedUtf16(text: string): boolean {
  const fn = (text as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  return typeof fn === 'function' ? fn.call(text) : !UNPAIRED_SURROGATE_RE.test(text);
}

export async function writeToolDocument(sessionId: string, text: string,
  contextScope?: ToolDocumentContextScope, preEncodedBytes?: Buffer,
  options?: { knownSha256?: string; skipUtf16Check?: boolean }): Promise<ToolDocumentReference> {
  if (!options?.skipUtf16Check && !isWellFormedUtf16(text))
    throw new Error('Tool document text must be well-formed UTF-16');
  if (!await getSession(sessionId)) throw new Error('Tool document requires an existing session');
  if (contextScope && !validToolDocumentContextScope(contextScope)) throw new Error('Invalid tool document provenance');
  if (preEncodedBytes !== undefined && (!Buffer.isBuffer(preEncodedBytes) || preEncodedBytes.length !== Buffer.byteLength(text, 'utf8')))
    throw new Error('Tool document pre-encoded bytes length mismatch');
  const bytes = preEncodedBytes ?? Buffer.from(text, 'utf8');
  const sha256 = options?.knownSha256 && /^[0-9a-f]{64}$/.test(options.knownSha256)
    ? options.knownSha256
    : createHash('sha256').update(bytes).digest('hex');
  // Asset admission must finish before taking the session queue. Cleanup owns
  // asset -> session order; awaiting writeAsset inside that session would deadlock.
  const { asset, freshlyWritten, writtenStat } = await writeAssetWithMeta(sessionId, bytes, 'text/plain', sha256);
  return withSessionMutationFence(sessionId, async summary => {
    if (contextScope && ((summary.projectId ?? null) !== contextScope.projectId ||
        (summary.contextProjectEpoch ?? null) !== contextScope.projectEpoch ||
        summary.conversationId !== contextScope.conversationId || summary.provider !== 'gemini' ||
        summary.origin?.kind === 'worker' || summary.origin?.kind === 'helper'))
      throw new Error('Tool document project or Prime ownership changed');
    const matchesStat = (
      stat: SessionFileStatSnapshot | null,
      expected: SessionFileStatSnapshot | null
    ): boolean => Boolean(
      stat && expected && stat.dev === expected.dev && stat.size === bytes.length &&
      stat.ino === expected.ino && stat.mtimeNs === expected.mtimeNs && stat.ctimeNs === expected.ctimeNs
    );
    let baselineStat = writtenStat;
    if (freshlyWritten && baselineStat) {
      const preStat = await statSessionAsset(sessionId, asset.id);
      if (!matchesStat(preStat, baselineStat) || !admittedAssets(sessionId, [asset])?.length)
        throw new Error('Tool document asset verification failed or asset was retired');
    } else {
      const statBefore = await statSessionAsset(sessionId, asset.id);
      const verified = await readAsset(sessionId, asset.id, bytes.length);
      const statAfter = await statSessionAsset(sessionId, asset.id);
      if (!statBefore || !matchesStat(statAfter, statBefore) || !verified?.equals(bytes) || !admittedAssets(sessionId, [asset])?.length)
        throw new Error('Tool document asset verification failed or asset was retired');
      baselineStat = statAfter;
    }
    const reference: ToolDocumentReference = { attachmentId: randomUUID(), sha256, chars: text.length, size: bytes.length,
      ...(contextScope ? { contextScope: { ...contextScope } } : {}) };
    const directory = path.join(sessionDir(sessionId), 'tool-documents');
    await fs.mkdir(directory, { recursive: true });
    const target = path.join(directory, reference.attachmentId + '.json');
    const temporary = target + '.tmp';
    try {
      await writeFileDurably(temporary, JSON.stringify({ version: contextScope ? 2 : 1, ...reference }));
      await fs.rename(temporary, target);
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
    // This is the last awaited check before publication, including temporary-file
    // cleanup. The admission check and return are synchronous under the session
    // fence, so cleanup cannot select a retired asset across another await here.
    const postStat = await statSessionAsset(sessionId, asset.id);
    if (!matchesStat(postStat, baselineStat) || !admittedAssets(sessionId, [asset])?.length) {
      await fs.unlink(target);
      throw new Error('Tool document asset verification failed or asset was retired');
    }
    return reference;
  });
}

/** Only a persisted reference in this exact session grants access, never a supplied hash/path. */
export async function readToolDocumentReference(sessionId: string, attachmentId: string): Promise<ToolDocumentReference | null> {
  assertSessionId(sessionId);
  if (!TOOL_DOCUMENT_ID.test(attachmentId) || !await getSession(sessionId)) return null;
  try {
    const handle = await fs.open(path.join(sessionDir(sessionId), 'tool-documents', attachmentId + '.json'), 'r');
    let raw: string;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 1024) return null;
      const bytes = Buffer.alloc(1025);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > 1024) return null;
      raw = bytes.subarray(0, bytesRead).toString('utf8');
    } finally { await handle.close(); }
    const ref = JSON.parse(raw) as ToolDocumentReference & { version?: number };
    return (ref?.version === 1 && ref.contextScope === undefined ||
      ref?.version === 2 && validToolDocumentContextScope(ref.contextScope)) &&
      ref.attachmentId === attachmentId && /^[0-9a-f]{64}$/.test(ref.sha256) &&
      Number.isSafeInteger(ref.chars) && ref.chars > 0 && Number.isSafeInteger(ref.size) && ref.size > 0
      ? { attachmentId, sha256: ref.sha256, chars: ref.chars, size: ref.size,
        ...(ref.contextScope ? { contextScope: ref.contextScope } : {}) } : null;
  } catch { return null; }
}

/** Lists up to `maxCount` newest persisted tool-document attachment IDs in `sessionId` (descending mtime, deterministic tiebreak). */
export async function listSessionToolDocumentIds(sessionId: string, maxCount = 10): Promise<string[]> {
  assertSessionId(sessionId);
  if (maxCount <= 0 || !await getSession(sessionId)) return [];
  const directory = path.join(sessionDir(sessionId), 'tool-documents');
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch {
    return [];
  }
  const candidates = names
    .filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -'.json'.length))
    .filter(id => TOOL_DOCUMENT_ID.test(id));
  if (!candidates.length) return [];
  const stamped: Array<{ id: string; mtimeMs: number }> = [];
  for (const id of candidates) {
    try {
      const stat = await fs.lstat(path.join(directory, id + '.json'));
      if (stat.isFile()) stamped.push({ id, mtimeMs: stat.mtimeMs });
    } catch {
      // Skip vanished or unreadable entries.
    }
  }
  stamped.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
  return stamped.slice(0, maxCount).map(entry => entry.id);
}

/**
 * Stores a binary beside the log and returns a reference.
 *
 * Content-addressed, so a screenshot taken twice costs one file. This is the whole
 * reason the log stays readable: a 300 KB PNG never becomes a 400 KB base64 string
 * inside a line that a summary pass then has to skip over.
 */
async function writeAssetWithMeta(
  sessionId: string,
  data: Buffer,
  mimeType: string,
  sha256Hex?: string
): Promise<{
  asset: AssetRef;
  freshlyWritten: boolean;
  writtenStat: SessionFileStatSnapshot | null;
}> {
  assertSessionId(sessionId);
  if (data.length === 0 || data.length > MAX_ASSET_BYTES) throw new Error('Session asset exceeds the per-asset limit');
  const hash = (sha256Hex && /^[0-9a-f]{64}$/.test(sha256Hex)
    ? sha256Hex
    : createHash('sha256').update(data).digest('hex')).slice(0, 32);
  const extension =
    mimeType === 'image/png'
      ? '.png'
      : mimeType === 'image/jpeg'
        ? '.jpg'
        : mimeType === 'text/plain'
          ? '.txt'
          : '.bin';
  const id = `${hash}${extension}`;
  // Invocation time, rather than queue execution time, decides which side of an explicit
  // cleanup this write belongs to. A write already admitted when cleanup starts may finish,
  // but its late reference cannot resurrect the retired file.
  const admittedAt = assetMutationEpoch;
  return enqueueAssetOperation(async () => {
    const dir = path.join(sessionDir(sessionId), 'assets');
    await fs.mkdir(dir, { recursive: true });
    const target = path.join(dir, id);
    try {
      await fs.lstat(target);
      assetWrittenEpoch.set(localAssetKey(sessionId, id), admittedAt);
      return { asset: { id, mimeType, bytes: data.length }, freshlyWritten: false, writtenStat: null };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const used = await sessionAssetBytesOnDisk(sessionId);
    const globalUsed = await globalAssetBytesOnDisk();
    if (used + data.length > MAX_SESSION_ASSET_BYTES) throw new Error(SESSION_ASSET_QUOTA_EXCEEDED);
    if (globalUsed + data.length > globalAssetLimitBytes) {
      setRecordingStoreFull(true);
      throw new Error(GLOBAL_ASSET_QUOTA_EXCEEDED);
    }
    let freshlyWritten = false;
    let writtenStat: SessionFileStatSnapshot | null = null;
    try {
      const handle = await fs.open(target, 'wx');
      let fdStat: SessionFileStatSnapshot | null = null;
      try {
        await handle.writeFile(data);
        const rawStat = await handle.stat({ bigint: true });
        fdStat = regularUnlinkedStatSnapshot(rawStat);
        if (!fdStat || fdStat.size !== data.length) {
          throw new Error('Tool document asset verification failed or asset was retired');
        }
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await fs.unlink(target).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      freshlyWritten = true;
      writtenStat = fdStat;
      // A successful write, not merely an attempted write, re-arms the full-session warning.
      sessionOverflowQuotaWarned.delete(sessionId);
      sessionAssetUsage.set(sessionId, used + data.length);
      globalAssetUsage = globalUsed + data.length;
      setRecordingStoreFull(false);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    assetWrittenEpoch.set(localAssetKey(sessionId, id), admittedAt);
    return { asset: { id, mimeType, bytes: data.length }, freshlyWritten, writtenStat };
  });
}

export async function writeAsset(
  sessionId: string,
  data: Buffer,
  mimeType: string,
  options?: {
    sha256Hex?: string;
    onMeta?: (meta: { freshlyWritten: boolean; writtenStat: SessionFileStatSnapshot | null }) => void;
  }
): Promise<AssetRef> {
  const result = await writeAssetWithMeta(sessionId, data, mimeType, options?.sha256Hex);
  options?.onMeta?.({ freshlyWritten: result.freshlyWritten, writtenStat: result.writtenStat });
  return result.asset;
}

async function directoryFileBytes(dir: string): Promise<number> {
  let total = 0;
  let handle: Awaited<ReturnType<typeof fs.opendir>> | null = null;
  try {
    handle = await fs.opendir(dir);
    for await (const entry of handle) {
      if (!entry.isFile()) continue;
      try {
        total += (await fs.stat(path.join(dir, entry.name))).size;
      } catch {
        // A concurrent delete simply removes it from the durable total.
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return total;
}

async function sessionAssetBytesOnDisk(sessionId: string): Promise<number> {
  const cached = sessionAssetUsage.get(sessionId);
  if (cached !== undefined) return cached;
  const used = await directoryFileBytes(path.join(sessionDir(sessionId), 'assets'));
  sessionAssetUsage.set(sessionId, used);
  return used;
}

async function globalAssetBytesOnDisk(): Promise<number> {
  if (globalAssetUsage !== null) return globalAssetUsage;
  let total = 0;
  let handle: Awaited<ReturnType<typeof fs.opendir>> | null = null;
  try {
    handle = await fs.opendir(root);
    for await (const entry of handle) {
      if (!entry.isDirectory() || !/^[0-9a-z-]{8,64}$/i.test(entry.name)) continue;
      total += await sessionAssetBytesOnDisk(entry.name);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  } finally {
    await handle?.close().catch(() => undefined);
  }
  globalAssetUsage = total;
  return total;
}

interface StoredImageFile {
  sessionId: string;
  assetId: string;
  bytes: number;
  mtimeMs: number;
  dev: number;
  ino: number;
  /** A long text spilled by writeOverflowText rather than an image. */
  text?: true;
}

interface VerifiedAssetsDirectory {
  path: string;
  realPath: string;
}

function imageHeader(header: Buffer): boolean {
  return (
    (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ||
    (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) ||
    (header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP')
  );
}

function sameFilesystemPath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

async function verifiedAssetsDirectory(sessionId: string): Promise<VerifiedAssetsDirectory | null> {
  const expectedSession = sessionDir(sessionId);
  const expectedAssets = path.join(expectedSession, 'assets');
  try {
    const rootStat = await fs.lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    const rootReal = await fs.realpath(root);
    const sessionStat = await fs.lstat(expectedSession);
    if (!sessionStat.isDirectory() || sessionStat.isSymbolicLink()) return null;
    const sessionReal = await fs.realpath(expectedSession);
    if (!sameFilesystemPath(path.dirname(sessionReal), rootReal) || path.basename(sessionReal) !== sessionId) return null;
    const assetsStat = await fs.lstat(expectedAssets);
    if (!assetsStat.isDirectory() || assetsStat.isSymbolicLink()) return null;
    const assetsReal = await fs.realpath(expectedAssets);
    if (!sameFilesystemPath(path.dirname(assetsReal), sessionReal) || path.basename(assetsReal) !== 'assets') return null;
    return { path: expectedAssets, realPath: assetsReal };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

interface VerifiedAssetFile {
  bytes: number;
  mtimeMs: number;
  dev: number;
  ino: number;
  image: boolean;
}

async function inspectVerifiedAssetFile(directory: VerifiedAssetsDirectory, name: string): Promise<VerifiedAssetFile | null> {
  const target = path.join(directory.path, name);
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    const before = await fs.lstat(target);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    const real = await fs.realpath(target);
    if (!sameFilesystemPath(path.dirname(real), directory.realPath) || path.basename(real) !== name) return null;
    handle = await fs.open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) return null;
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const image = imageHeader(header.subarray(0, bytesRead));
    const after = await fs.lstat(target);
    if (!after.isFile() || after.isSymbolicLink() || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size) return null;
    return { bytes: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino, image };
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Exact physical quota inventory. Directory entries, not caller paths, define the scope. */
async function imageStorageInventory(collectImages = true): Promise<{ usedBytes: number; images: StoredImageFile[]; texts: StoredImageFile[] }> {
  assertReady();
  let usedBytes = 0;
  const images: StoredImageFile[] = [];
  const texts: StoredImageFile[] = [];
  const usage = new Map<string, number>();
  let sessions: Awaited<ReturnType<typeof fs.opendir>> | null = null;
  try {
    const rootStat = await fs.lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      sessionAssetUsage.clear();
      globalAssetUsage = 0;
      return { usedBytes: 0, images: [], texts: [] };
    }
    sessions = await fs.opendir(root);
    for await (const session of sessions) {
      if (!session.isDirectory() || !/^[0-9a-z-]{8,64}$/i.test(session.name)) continue;
      const assetsDir = await verifiedAssetsDirectory(session.name);
      if (!assetsDir) continue;
      let entries: Awaited<ReturnType<typeof fs.opendir>> | null = null;
      let sessionBytes = 0;
      try {
        entries = await fs.opendir(assetsDir.path);
        for await (const entry of entries) {
          // Symlinks and other special files neither consume the app's quota nor become cleanup targets.
          if (!entry.isFile() || !/^[0-9a-f]{8,64}\.(?:bin|png|jpg|txt)$/i.test(entry.name)) continue;
          // Usage needs metadata only. Opening every file to classify its contents belongs
          // to confirmed cleanup, not to displaying the quota (including a cold start).
          if (!collectImages) {
            try {
              const stat = await fs.lstat(path.join(assetsDir.path, entry.name));
              if (stat.isFile() && !stat.isSymbolicLink()) sessionBytes += stat.size;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
            continue;
          }
          const file = await inspectVerifiedAssetFile(assetsDir, entry.name);
          if (!file) continue;
          sessionBytes += file.bytes;
          const { image: _image, ...stored } = file;
          if (file.image) images.push({ sessionId: session.name, assetId: entry.name, ...stored });
          else if (entry.name.endsWith('.txt')) texts.push({ sessionId: session.name, assetId: entry.name, ...stored, text: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      } finally {
        await entries?.close().catch(() => undefined);
      }
      usage.set(session.name, sessionBytes);
      usedBytes += sessionBytes;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    await sessions?.close().catch(() => undefined);
  }
  sessionAssetUsage.clear();
  for (const [sessionId, bytes] of usage) sessionAssetUsage.set(sessionId, bytes);
  globalAssetUsage = usedBytes;
  return { usedBytes, images, texts };
}

function sameStoredImage(file: StoredImageFile, observed: VerifiedAssetFile): boolean {
  return observed.image === !file.text && observed.dev === file.dev && observed.ino === file.ino && observed.bytes === file.bytes;
}

/**
 * Atomically moves the selected directory entry aside, then verifies the moved object before
 * unlinking it. A path replacement can therefore make cleanup abstain, but cannot make it
 * delete the replacement. The app's asset queue excludes legitimate writers throughout.
 */
async function deleteSelectedImage(file: StoredImageFile): Promise<number> {
  const directory = await verifiedAssetsDirectory(file.sessionId);
  if (!directory) return 0;
  const observed = await inspectVerifiedAssetFile(directory, file.assetId);
  if (!observed || !sameStoredImage(file, observed)) return 0;
  const currentDirectory = await verifiedAssetsDirectory(file.sessionId);
  if (!currentDirectory || !sameFilesystemPath(currentDirectory.realPath, directory.realPath)) return 0;
  const target = path.join(currentDirectory.path, file.assetId);
  const quarantineName = `.cleanup-${process.pid}-${randomUUID()}.tmp`;
  const quarantine = path.join(currentDirectory.path, quarantineName);
  try {
    await fs.rename(target, quarantine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  try {
    const movedDirectory = await verifiedAssetsDirectory(file.sessionId);
    if (!movedDirectory || !sameFilesystemPath(movedDirectory.realPath, currentDirectory.realPath)) return 0;
    const moved = await inspectVerifiedAssetFile(movedDirectory, quarantineName);
    if (!moved || !sameStoredImage(file, moved)) return 0;
    // Retire UUID membership with the quarantined asset. Roll it back if physical
    // deletion fails; hash reuse must never reactivate an old reference.
    const references: Array<{ original: string; retired: string }> = [];
    let deleted = false;
    try {
      if (file.text) {
        const metadata = path.join(sessionDir(file.sessionId), 'tool-documents');
        const names = await fs.readdir(metadata).catch(error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
          throw error;
        });
        for (const name of names) {
          if (!name.endsWith('.json') || !TOOL_DOCUMENT_ID.test(name.slice(0, -5))) continue;
          const reference = await readToolDocumentReference(file.sessionId, name.slice(0, -5));
          if (!reference || reference.sha256.slice(0, 32) + '.txt' !== file.assetId) continue;
          const original = path.join(metadata, name);
          const retired = original + '.retired';
          await fs.rename(original, retired);
          references.push({ original, retired });
        }
      }
      await fs.unlink(quarantine);
      deleted = true;
    } finally {
      for (const reference of references) {
        if (!deleted) await fs.rename(reference.retired, reference.original);
        else await fs.unlink(reference.retired).catch(() => undefined);
      }
    }
    return moved.bytes;
  } finally {
    // A replacement is never deleted. Restore the selected directory entry when possible;
    // otherwise leave the quarantined file as forensic evidence outside future inventories.
    try {
      await fs.lstat(quarantine);
      try { await fs.lstat(target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') await fs.rename(quarantine, target);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function referencedAssetIds(event: SessionEvent): readonly AssetRef[] {
  if (event.kind === 'native_image') return event.asset ? [event.asset] : [];
  if (event.kind === 'user_message') return event.assets ?? [];
  if (event.kind === 'tool_call') return event.call.assets ?? [];
  return [];
}

function retireImageReferences(event: CanonicalEvent, selected: ReadonlySet<string>): CanonicalEvent | null {
  if (event.kind === 'native_image') {
    if (!event.asset || !selected.has(event.asset.id)) return null;
    const { asset: _asset, ...withoutAsset } = event;
    return { ...withoutAsset, previewStatus: 'unavailable', previewError: 'removed' };
  }
  if (event.kind === 'user_message') {
    const removed = (event.assets ?? []).filter((asset) => selected.has(asset.id));
    if (!removed.length) return null;
    const retiredImageAssetIds = [...new Set([...(event.retiredImageAssetIds ?? []), ...removed.map((asset) => asset.id)])];
    return { ...event, assets: retainedAssets(event.assets, retiredImageAssetIds), retiredImageAssetIds };
  }
  if (event.kind !== 'tool_call') return null;
  const removed = (event.call.assets ?? []).filter((asset) => selected.has(asset.id));
  if (!removed.length) return null;
  const retiredImageAssetIds = [...new Set([...(event.call.retiredImageAssetIds ?? []), ...removed.map((asset) => asset.id)])];
  return { ...event, call: { ...event.call, assets: retainedAssets(event.call.assets, retiredImageAssetIds), retiredImageAssetIds } };
}

/** Every long-text file name an event mentions anywhere, including in its prose. */
function mentionedTextAssetIds(event: SessionEvent): string[] {
  return JSON.stringify(event).match(/[0-9a-f]{8,64}\.txt/g) ?? [];
}

/** The head stays; the note says the rest was removed instead of naming a file that is gone. */
function retireStoredText(stored: StoredText, selected: ReadonlySet<string>): StoredText {
  if (!stored.assetId || !selected.has(stored.assetId)) return stored;
  const { assetId, ...rest } = stored;
  return { ...rest, text: stored.text.replace(`more characters stored in full as ${assetId}]`, 'more characters removed to free storage]') };
}

function retireTextReferences(event: CanonicalEvent, selected: ReadonlySet<string>): CanonicalEvent | null {
  if (event.kind === 'tool_call') {
    const args = retireStoredText(event.call.args, selected);
    const result = retireStoredText(event.call.result, selected);
    let changesTouched = false;
    const changes = event.call.changes?.map(change => {
      if (!change.reviewAssetId || !selected.has(change.reviewAssetId)) return change;
      changesTouched = true;
      const { reviewAssetId: _review, ...rest } = change;
      return rest;
    });
    if (args === event.call.args && result === event.call.result && !changesTouched) return null;
    return { ...event, call: { ...event.call, args, result, ...(changes ? { changes } : {}) } };
  }
  if (event.kind !== 'user_message' && event.kind !== 'assistant_message') return null;
  const message = retireStoredText(event.message, selected);
  const renderedHtml = event.kind === 'assistant_message' && event.renderedHtml ? retireStoredText(event.renderedHtml, selected) : undefined;
  if (message === event.message && (event.kind !== 'assistant_message' || renderedHtml === event.renderedHtml)) return null;
  return event.kind === 'assistant_message' ? { ...event, message, ...(renderedHtml ? { renderedHtml } : {}) } : { ...event, message };
}

/**
 * Retires every durable reference before physical deletion. Canonical shards overlay ordinary
 * journal tool rows, so history remains immutable while future reads cannot claim a removed file
 * is available. Unsupported unkeyed references veto deletion for their exact asset; a long text
 * also stays while any record, rewritten or not, still mentions its file.
 */
async function retireSessionAssets(sessionId: string, images: ReadonlySet<string>, texts: ReadonlySet<string> = new Set()): Promise<Set<string>> {
  const events = await readEvents(sessionId);
  const safe = new Set([...images, ...texts]);
  const keyed = new Map<string, CanonicalEvent>();
  for (const event of events) {
    const imageIds = referencedAssetIds(event).filter((asset) => images.has(asset.id)).map((asset) => asset.id);
    const textIds = texts.size ? mentionedTextAssetIds(event).filter((id) => texts.has(id)) : [];
    if (!imageIds.length && !textIds.length) continue;
    const key = messageKey(event);
    if (!key || !['user_message', 'native_image', 'tool_call'].includes(event.kind) && !(textIds.length && event.kind === 'assistant_message')) {
      for (const id of [...imageIds, ...textIds]) safe.delete(id);
      continue;
    }
    keyed.set(key, event as CanonicalEvent);
  }
  const entry = await ensureOpen(sessionId);
  await enqueueSessionOperation(entry, 'image storage cleanup', async () => {
    // Only files that will really go are retired. A text some rewritten record still names stays,
    // and then no record may lose its reference to it, so settle the kept set before writing.
    let rewritten: Array<[string, CanonicalEvent]> = [];
    for (let settled = false; !settled;) {
      settled = true;
      rewritten = [];
      const imageIds = new Set([...images].filter((id) => safe.has(id)));
      const textIds = new Set([...texts].filter((id) => safe.has(id)));
      for (const [key, observed] of keyed) {
        const current = entry.messages.get(key) ?? observed;
        const withoutImages = retireImageReferences(current, imageIds) ?? current;
        const retired = retireTextReferences(withoutImages, textIds) ?? withoutImages;
        for (const id of mentionedTextAssetIds(retired)) if (safe.delete(id)) settled = false;
        if (retired !== current) rewritten.push([key, retired]);
      }
    }
    for (const [key, retired] of rewritten) {
      const full = { ...retired, origin: retired.origin ?? retired.seq, seq: entry.nextSeq } as CanonicalEvent;
      await writeCanonicalMessage(sessionId, key, full);
      entry.messages.set(key, full);
      entry.nextSeq += 1;
      entry.historySeq = full.seq;
      if (full.kind === 'user_message') entry.questionRevision = allocateQuestionRevision();
    }
    if (rewritten.length) scheduleMeta(entry);
  });
  return safe;
}

/** Whole chats unused for a week, oldest first, until about 1 GiB is chosen. */
async function chooseFromOldChats(inventory: { images: StoredImageFile[]; texts: StoredImageFile[] }): Promise<StoredImageFile[]> {
  const cutoff = Date.now() - OLD_CHAT_AGE_MS;
  const bySession = new Map<string, StoredImageFile[]>();
  for (const file of [...inventory.images, ...inventory.texts]) {
    const files = bySession.get(file.sessionId) ?? [];
    files.push(file);
    bySession.set(file.sessionId, files);
  }
  const old = (await readEverySummary())
    .filter((summary) => bySession.has(summary.id) && summary.updatedAt < cutoff)
    .sort((left, right) => left.updatedAt - right.updatedAt || left.id.localeCompare(right.id));
  const chosen: StoredImageFile[] = [];
  let chosenBytes = 0;
  for (const summary of old) {
    if (chosenBytes >= CLEANUP_TARGET_BYTES) break;
    for (const file of bySession.get(summary.id)!) {
      chosen.push(file);
      chosenBytes += file.bytes;
    }
  }
  return chosen;
}

export function getImageStorage(): Promise<ImageStorageInfo> {
  return enqueueAssetOperation(async () => {
    assertReady();
    // Asset writes and cleanup already maintain this quota authority under the same queue.
    const usedBytes = globalAssetUsage ?? (await imageStorageInventory(false)).usedBytes;
    return { usedBytes, limitBytes: globalAssetLimitBytes };
  });
}

/** Explicit user cleanup. No automatic eviction and no alternate cache can bypass the chosen cap. */
export async function clearImageStorage(mode: ImageStorageClearMode): Promise<ImageStorageClearResult> {
  assertReady();
  // This synchronous edge separates already-admitted writers from writes initiated after the
  // explicit cleanup request, including callers that are still waiting on the asset queue.
  const cleanupEpoch = ++assetMutationEpoch;
  let announceSelection!: (files: StoredImageFile[]) => void;
  let rejectSelection!: (error: unknown) => void;
  let finishRetirement!: (files: Set<string>) => void;
  let rejectRetirement!: (error: unknown) => void;
  const selection = new Promise<StoredImageFile[]>((resolve, reject) => {
    announceSelection = resolve; rejectSelection = reject;
  });
  const retirement = new Promise<Set<string>>((resolve, reject) => {
    finishRetirement = resolve; rejectRetirement = reject;
  });

  // Claim the existing asset queue before inspecting disk. Prior writes finish first; later writes
  // wait until references are retired and selected files are gone.
  const cleanup = enqueueAssetOperation(async () => {
    try {
      const inventory = await imageStorageInventory();
      const chosen: StoredImageFile[] = [];
      if (mode === 'old-chats-gib') chosen.push(...await chooseFromOldChats(inventory));
      else {
        const ordered = [...inventory.images].sort((left, right) =>
          left.mtimeMs - right.mtimeMs || left.sessionId.localeCompare(right.sessionId) || left.assetId.localeCompare(right.assetId));
        let chosenBytes = 0;
        for (const file of ordered) {
          if (mode === 'oldest-gib' && chosenBytes >= CLEANUP_TARGET_BYTES) break;
          chosen.push(file);
          chosenBytes += file.bytes;
        }
      }
      for (const file of chosen) removedAssetEpoch.set(localAssetKey(file.sessionId, file.assetId), cleanupEpoch);
      announceSelection(chosen);
      const deletable = await retirement;
      let freedBytes = 0;
      let removedFiles = 0;
      for (const file of chosen) {
        const identity = `${file.sessionId}\u0000${file.assetId}`;
        if (!deletable.has(identity)) continue;
        const removed = await deleteSelectedImage(file);
        if (!removed) continue;
        freedBytes += removed;
        removedFiles += 1;
      }
      sessionAssetUsage.clear();
      globalAssetUsage = null;
      const after = await imageStorageInventory(false);
      if (after.usedBytes < globalAssetLimitBytes) setRecordingStoreFull(false);
      return { freedBytes, removedFiles, usedBytes: after.usedBytes, limitBytes: globalAssetLimitBytes };
    } catch (error) {
      rejectSelection(error);
      throw error;
    }
  });

  try {
    const chosen = await selection;
    const bySession = new Map<string, { images: Set<string>; texts: Set<string> }>();
    for (const file of chosen) {
      const ids = bySession.get(file.sessionId) ?? { images: new Set<string>(), texts: new Set<string>() };
      (file.text ? ids.texts : ids.images).add(file.assetId);
      bySession.set(file.sessionId, ids);
    }
    const deletable = new Set<string>();
    for (const [sessionId, ids] of bySession) {
      for (const assetId of await retireSessionAssets(sessionId, ids.images, ids.texts)) deletable.add(`${sessionId}\u0000${assetId}`);
    }
    finishRetirement(deletable);
  } catch (error) {
    rejectRetirement(error);
  }
  return cleanup;
}

function invalidateAssetUsage(sessionId: string): void {
  sessionAssetUsage.delete(sessionId);
  sessionOverflowQuotaWarned.delete(sessionId);
  globalAssetUsage = null;
}

/** Lightweight non-following file metadata snapshot for cache/publication verification. */
export interface SessionFileStatSnapshot {
  dev: bigint;
  size: number;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

function regularUnlinkedStatSnapshot(stat: {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  nlink: bigint;
  dev: bigint;
  size: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): SessionFileStatSnapshot | null {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return null;
  const size = Number(stat.size);
  if (!Number.isSafeInteger(size) || size < 0) return null;
  return { dev: stat.dev, size, ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
}

/** Lightweight metadata check for validating a bounded in-memory asset page cache. Rejects symlinks and hardlinks. */
export async function statSessionAsset(
  sessionId: string,
  assetId: string
): Promise<SessionFileStatSnapshot | null> {
  assertSessionId(sessionId);
  if (!/^[0-9a-f]{8,64}\.(png|jpg|txt|bin)$/.test(assetId)) return null;
  try {
    const stat = await fs.lstat(path.join(sessionDir(sessionId), 'assets', assetId), { bigint: true });
    return regularUnlinkedStatSnapshot(stat);
  } catch {
    return null;
  }
}

/** Strict metadata check for a regular unlinked file: `null` only on `ENOENT`, `'error'` on symlinks/hardlinks/I/O errors. */
async function statRegularFileStrict(file: string): Promise<EventsLogStat> {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    return regularUnlinkedStatSnapshot(stat) ?? 'error';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'error';
  }
}

/** Strict metadata check for `events.jsonl`: returns `null` only on `ENOENT`, `'error'` on symlinks/hardlinks/I/O errors. */
async function statSessionEventsLogStrict(sessionId: string): Promise<EventsLogStat> {
  assertSessionId(sessionId);
  return statRegularFileStrict(path.join(sessionDir(sessionId), 'events.jsonl'));
}

/** Lightweight metadata check for validating cached reads derived from a session's `events.jsonl`. */
export async function statSessionEventsLog(
  sessionId: string
): Promise<SessionFileStatSnapshot | null> {
  const result = await statSessionEventsLogStrict(sessionId);
  return result === 'error' ? null : result;
}

export async function readAsset(
  sessionId: string,
  assetId: string,
  maxBytes?: number,
  options?: { throwOnReadError?: boolean }
): Promise<Buffer | null> {
  assertSessionId(sessionId);
  if (!/^[0-9a-f]{8,64}\.(png|jpg|txt|bin)$/.test(assetId)) return null;
  try {
    const file = path.join(sessionDir(sessionId), 'assets', assetId);
    if (maxBytes === undefined) return await fs.readFile(file);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return null;
    const handle = await fs.open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) return null;
      // One bounded allocation and the same file handle throughout: an extra byte
      // detects growth after stat instead of letting readFile grow the allocation.
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) return buffer.subarray(0, length);
        length += bytesRead;
      }
      return null;
    } finally { await handle.close(); }
  } catch (err) {
    if (options?.throwOnReadError && (err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    return null;
  }
}

type OverflowTextResult =
  | { ok: true; assetId: string }
  | { ok: false; reason: 'too_large' | 'session_quota' | 'global_quota' | 'write_failed' };

/** Report why the full text was not saved without persisting a raw filesystem error. */
export async function writeOverflowTextResult(sessionId: string, text: string): Promise<OverflowTextResult> {
  if (text.length > MAX_OVERFLOW_ASSET_CHARS) return { ok: false, reason: 'too_large' };
  try {
    const data = Buffer.from(text, 'utf8');
    if (data.length > MAX_ASSET_BYTES) return { ok: false, reason: 'too_large' };
    const asset = await writeAsset(sessionId, data, 'text/plain');
    return { ok: true, assetId: asset.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : null;
    if (message === SESSION_ASSET_QUOTA_EXCEEDED) {
      // A long-lived session can reject thousands of overflows; log this full interval once.
      if (!sessionOverflowQuotaWarned.has(sessionId)) {
        sessionOverflowQuotaWarned.add(sessionId);
        logWarn(`session ${sessionId}: overflow text not stored: ${SESSION_ASSET_QUOTA_EXCEEDED}`);
      }
      return { ok: false, reason: 'session_quota' };
    }
    // Global capacity is already reported once as a state by writeAssetWithMeta.
    if (message === GLOBAL_ASSET_QUOTA_EXCEEDED) return { ok: false, reason: 'global_quota' };
    logWarn(`session ${sessionId}: overflow text not stored: storage write failed`);
    return { ok: false, reason: 'write_failed' };
  }
}

/** Compatibility entry point for callers that need only the asset id or null. */
export async function writeOverflowText(sessionId: string, text: string): Promise<string | null> {
  const result = await writeOverflowTextResult(sessionId, text);
  return result.ok ? result.assetId : null;
}

/** Reads back text spilled by writeOverflowText. */
export async function readOverflowText(sessionId: string, assetId: string): Promise<string | null> {
  const data = await readAsset(sessionId, assetId);
  return data ? data.toString('utf8') : null;
}

// --------------------------------------------------------------- handoffs

export async function saveHandoff(handoff: Handoff): Promise<void> {
  assertSessionId(handoff.sessionId);
  const dir = path.join(sessionDir(handoff.sessionId), 'handoffs');
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, `${handoff.id}.json`);
  const tmp = `${target}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(handoff, null, 2), 'utf8');
  await fs.rename(tmp, target);
}

export async function readHandoff(sessionId: string, handoffId: string): Promise<Handoff | null> {
  assertSessionId(sessionId);
  if (!/^[0-9a-z-]{8,64}$/i.test(handoffId)) return null;
  try {
    const raw = await fs.readFile(path.join(sessionDir(sessionId), 'handoffs', `${handoffId}.json`), 'utf8');
    const parsed = JSON.parse(raw) as Handoff;
    if (typeof parsed?.text !== 'string') return null;
    // Legacy files had no version/provenance and remain readable. New files fail closed if
    // identity metadata is malformed; recovery must never repair a transaction from guessed
    // provenance.
    if (parsed.version !== undefined || parsed.provenance !== undefined) {
      const provenance = parsed.provenance;
      if (
        parsed.version !== 1 ||
        parsed.id !== handoffId ||
        parsed.sessionId !== sessionId ||
        !provenance ||
        (provenance.sourceConversationId !== null &&
          (typeof provenance.sourceConversationId !== 'string' ||
            provenance.sourceConversationId.length === 0 ||
            provenance.sourceConversationId.length > 256)) ||
        (provenance.sourceGeneration !== null &&
          (!Number.isSafeInteger(provenance.sourceGeneration) || provenance.sourceGeneration < 1)) ||
        (provenance.sourceTurnId !== null &&
          (typeof provenance.sourceTurnId !== 'string' || provenance.sourceTurnId.length > 256)) ||
        (provenance.continuationId !== null &&
          (typeof provenance.continuationId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(provenance.continuationId)))
      ) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The newest handoff across every session — what a fresh chat asks for by default.
 *
 * Deliberately over every session rather than the capped UI list: the point of "the last
 * handoff" is that it is the last one, and "unless you happen to have more than two
 * hundred sessions" is not a property worth shipping.
 */
export async function latestHandoff(): Promise<Handoff | null> {
  const sessions = await readEverySummary();
  let best: Handoff | null = null;
  for (const summary of sessions) {
    if (!summary.lastHandoffId) continue;
    const handoff = await readHandoff(summary.id, summary.lastHandoffId);
    if (handoff && (!best || handoff.createdAt > best.createdAt)) best = handoff;
  }
  return best;
}

// ------------------------------------------------------------------ prune

/**
 * Compatibility seam for older callers. Age-based recording deletion was removed: only the
 * explicit delete-session and confirmed image-storage cleanup paths may remove history now.
 */
export async function pruneSessions(_retainDays: number): Promise<number> {
  return 0;
}

export async function deleteSession(id: string): Promise<void> {
  assertSessionId(id);
  const entry = open.get(id);
  if (entry) {
    if (entry.metaTimer) clearTimeout(entry.metaTimer);
    clearPendingMessageWrites(entry);
    await entry.queue.catch(() => undefined);
    open.delete(id);
    if (open.size === 0) stopIdleSessionEvictionTimer();
  }
  invalidateJournalOffsetIndex(id);
  latestQuestionCache.delete(id);
  verifiedPrimaryStat.delete(id);
  await fs.rm(sessionDir(id), { recursive: true, force: true });
  const sessionKeyPrefix = `${id}\u0000`;
  for (const key of [...traceCache.keys()]) if (key.startsWith(sessionKeyPrefix)) deleteTraceCacheKey(key);
  for (const key of [...assetWrittenEpoch.keys()]) if (key.startsWith(sessionKeyPrefix)) assetWrittenEpoch.delete(key);
  for (const key of [...removedAssetEpoch.keys()]) if (key.startsWith(sessionKeyPrefix)) removedAssetEpoch.delete(key);
  invalidateAssetUsage(id);
  publishAttachmentRemoval(id);
}

/** Test seam: forgets in-memory state without touching the files. */
export function resetSessionStoreForTests(): void {
  stopIdleSessionEvictionTimer();
  recentUnreadableWarned.clear();
  sessionOverflowQuotaWarned.clear();
  latestQuestionCache.clear();
  rejectedPromotedFinalLogRevision.clear();
  latestQuestionScans.clear();
  for (const entry of open.values()) {
    if (entry.metaTimer) clearTimeout(entry.metaTimer);
    clearPendingMessageWrites(entry);
  }
  open.clear();
  opening.clear();
  reconciling.clear();
  clearTraceCache();
  clearJournalOffsetIndex();
  sessionAssetUsage.clear();
  globalAssetUsage = null;
  recordingStoreFull = false;
  recordingStoreFullListeners.clear();
  globalAssetLimitBytes = MAX_GLOBAL_ASSET_BYTES;
  assetMutationEpoch = 0;
  assetWrittenEpoch.clear();
  removedAssetEpoch.clear();
  missingCurrentConversations.clear();
  geminiSlotReservationLocks.clear();
  verifiedPrimaryStat.clear();
  attachmentCatalog = null;
  attachmentCatalogLoading = null;
  attachmentEpoch = 0;
  resetSessionAttachmentFences();
}

/** Test seam: puts the store back to never having been told where to write. */
export function unsetSessionRootForTests(): void {
  stopIdleSessionEvictionTimer();
  root = '';
  recentUnreadableWarned.clear();
  sessionOverflowQuotaWarned.clear();
  sessionAssetUsage.clear();
  clearTraceCache();
  clearJournalOffsetIndex();
  globalAssetUsage = null;
  assetMutationEpoch = 0;
  assetWrittenEpoch.clear();
  removedAssetEpoch.clear();
  missingCurrentConversations.clear();
  geminiSlotReservationLocks.clear();
  verifiedPrimaryStat.clear();
  attachmentCatalog = null;
  attachmentCatalogLoading = null;
  attachmentEpoch = 0;
  resetSessionAttachmentFences();
}
