/**
 * The Goal step reviewer at work (#1832, Haz's review). When a Goal step that edited files ends,
 * the Goal chat's reviewer worker is asked to read the step's changes; its answer goes into the
 * next step's message. The brief is `goal-review.ts`; the worker, its hold on the chat and its
 * reviewer chat (no edits, no workers) are the broker's and the kernel's (`agents.ts`, `mcp/kernel.ts`).
 *
 * One reviewer per Goal chat, reused: a sleeping one is woken with the next step's brief, and a
 * new one starts only when there is none, it can no longer be woken, or the chosen model changed.
 * It waits for a free worker slot at most REVIEW_MAX_MS, and a review never blocks Goal for good:
 * the hold ends with the reviewer's answer or that limit, whichever comes first.
 */

import type { AgentInfo, SessionEvent, SessionSummary } from '../shared/session.js';
import type { GoalMode } from '../shared/types.js';
import { normalizeChatProvider, type ChatProvider } from '../shared/chat-provider.js';
import { resolveChatModel, type ChatModelOption } from '../shared/chat-models.js';
import { logInfo, logWarn } from './logger.js';
import { reviewBrief, type ReviewFile } from './goal-review.js';
import { unifiedDiff } from './text-diff.js';
import { netTurnChanges, netTurnFileDiff, turnFileEdits, type ReviewReader } from './session/turn-changes.js';
import { REVIEW_MAX_MS, clearAgent, occupiesSlot, onSwarmChange, persistAgentAuthorityNow, requestWorkerBootstraps, requestWorkerRevivals, reviewerFor, stageMessages, type Caller } from './agents.js';
import { getChatModels } from './chat-models.js';
import { getConfig } from './config.js';
import { isAdmissionsPaused } from './admission-fence.js';
import { goalDrivingMode, goalObjectiveFor } from './goal.js';
import { GEMINI_QUOTA_CRITICAL_PERCENT, resolveAuthoritativeGeminiQuota } from './session/usage.js';
import {
  findUniqueRetainedReviewerByCausalIdentity,
  inspectRetainedCanonicalTurnIdentity,
  joinRetainedInvocationByDedupKey,
  lookupRetainedInvocationState,
  reconcileTelemetryFromDurableEvents,
  recordInvocationLifecycle,
  recordOrchestrationDecision,
  type InvocationLifecycleState,
  type TelemetryProvider
} from './session/telemetry-observer.js';

export { GEMINI_QUOTA_CRITICAL_PERCENT };

/** How often the next step's draft looks again for a review still in progress. */
const DRAFT_POLL_MS = 1_000;
/** Maximum wait before retrying when every worker slot is busy (wakes early on swarm change). */
const SLOT_RETRY_MS = 15_000;
/** The reviewer's answer in the next step's message, at most. */
const NOTE_CHARS = 4_000;

/** Paths touching security, authority, storage, or runtime surfaces that warrant mandatory review even when quota is critical. */
const HIGH_RISK_REVIEW_PATH_RE =
  /(?:^|[\\/])(?:auth|security|secret|secrets|sandbox|proof|permission|authority|admission|durable|store|storage|session|bridge|kernel|mcp|runtime|isolation|redaction|shield|owner|continuation|handoff|config|preload|csp|ipc|goal|agents|background|content|workspace|policy|approval|package\.json|manifest\.json)(?:[\\/._-]|$)/i;

export function hasHighRiskReviewChanges(files: readonly ReviewFile[]): boolean {
  return files.some(file => HIGH_RISK_REVIEW_PATH_RE.test(file.path));
}

/**
 * Checks whether the active Gemini slot has verified fresh >= 90% usage on EITHER the 5-hour
 * (18,000s) OR weekly (604,800s) non-expired quota window via the single authoritative resolver.
 * Unknown, stale, expired, or unbound-ambiguous quota always returns false.
 */
export function isActiveGeminiQuotaCritical(
  session?: Pick<SessionSummary, 'conversationId' | 'geminiSlotId' | 'geminiConversationSlots'> | null,
  now = Date.now()
): boolean {
  return resolveAuthoritativeGeminiQuota(session, now).critical;
}

/**
 * Event-driven wait used by default `deps.wait`: resolves immediately when `onSwarmChange`
 * fires (a worker freed a slot or finished its review) or when `ms` elapses, whichever comes first.
 * Always cleans up both the timer and the swarm subscription in `finally`.
 */
export async function waitForSwarmChangeOrTimeout(
  ms: number,
  subscribe: (listener: () => void) => () => void = onSwarmChange
): Promise<void> {
  const delay = Math.max(0, Math.floor(ms));
  let resolveWait!: () => void;
  const waiter = new Promise<void>(resolve => {
    resolveWait = resolve;
  });
  let settled = false;
  const done = (): void => {
    if (settled) return;
    settled = true;
    resolveWait();
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
  try {
    unsubscribe = subscribe(done);
    if (!settled) {
      timer = setTimeout(done, delay);
      timer.unref?.();
    }
    await waiter;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (unsubscribe !== null) {
      try { unsubscribe(); } catch { /* ignore unsubscribe errors */ }
    }
  }
}

export interface StepFacts {
  files: ReviewFile[];
  more: number;
  /** The message that started the step. */
  step: string;
  /** The first request in the chat, for a Goal chat without its own objective. */
  firstRequest: string;
  /** The model the Goal chat's own messages were sent with, when recorded. */
  chatModel: string | null;
}

export interface StepReviewDeps {
  settings(): { reviewerModel: string; workersOn: boolean; profileId: string };
  mode(conversationId: string): GoalMode;
  objective(conversationId: string): string;
  facts(sessionId: string, turnId: string): Promise<StepFacts>;
  offered(): readonly ChatModelOption[];
  reviewer(conversationId: string): AgentInfo | null;
  spawn(caller: Caller, brief: string, model: string | null): Promise<string>;
  wake(caller: Caller, workerId: string, brief: string): Promise<void>;
  /** Ends a working reviewer's review; its chat stays as history. */
  cancel(info: AgentInfo): Promise<void>;
  now(): number;
  wait(ms: number): Promise<void>;
  /** Optional override: true when the active Gemini slot's 5h or weekly quota is critical (>= 90%). */
  geminiQuotaCritical?: () => boolean;
  /** Optional provider lookup for the Goal chat so ChatGPT Goal chats ignore Gemini quota limits. */
  provider?: (sessionId: string) => ChatProvider | null | Promise<ChatProvider | null>;
}

export type StepReviewStart = 'asked' | 'off' | 'repeat' | 'loop' | 'no-workers' | 'no-edits' | 'busy' | 'no-slot' | 'quota-critical' | 'paused' | 'failed';
export type DraftReview = { text: string } | { timedOut: true } | { unavailable: true } | { pending: true } | null;

interface ReviewTelemetryContext {
  invocationAttemptId: string;
  lineageCommandId: string;
  runId?: string;
  commandId?: string;
  generationSeq?: number;
  conversationId: string;
  sessionId: string;
  provider: TelemetryProvider;
  slotId?: string;
  workerId?: string;
  isRetry: boolean;
  configuredModel: string;
  configuredEffort: string;
  queued: boolean;
  acceptedObserved: boolean;
  settled: boolean;
}

interface ReviewRow {
  sessionId: string;
  turnId: string;
  askedAt: number;
  workerId: string | null;
  telemetry?: ReviewTelemetryContext;
  timeoutDecisionRecorded?: boolean;
}
/** The step each Goal chat's reviewer was last asked about. In memory: after a restart Goal just goes on. */
const reviews = new Map<string, ReviewRow>();
/** Monotonic per-step attempt counter so retries of the same `(conversationId, turnId)` keep distinct stable attempt IDs. */
const reviewAttemptSeqByStep = new Map<string, number>();
const MAX_REVIEW_ATTEMPT_SEQ_KEYS = 512;

function nextReviewAttemptSeq(conversationId: string, turnId: string): number {
  const key = `${conversationId}\0${turnId}`;
  const next = (reviewAttemptSeqByStep.get(key) ?? 0) + 1;
  reviewAttemptSeqByStep.delete(key);
  reviewAttemptSeqByStep.set(key, next);
  while (reviewAttemptSeqByStep.size > MAX_REVIEW_ATTEMPT_SEQ_KEYS) {
    const oldest = reviewAttemptSeqByStep.keys().next().value;
    if (oldest === undefined) break;
    reviewAttemptSeqByStep.delete(oldest);
  }
  return next;
}

function buildCanonicalDurableReviewerAttemptId(parts: {
  runId: string;
  workerId: string;
  generationSeq: number;
  commandId: string;
}): string {
  return `reviewer:${parts.runId.trim()}:${parts.workerId.trim()}:gen-${parts.generationSeq}:cmd-${parts.commandId.trim()}`;
}

function buildReviewerAttemptId(parts: {
  conversationId: string;
  turnId: string;
  runId?: string | null;
  workerId?: string | null;
  commandId?: string | null;
  attemptSeq: number;
  generationSeq?: number | null;
}): string {
  // R03: Unify live and post-restart reviewer invocation identity whenever all four exact
  // durable causal fields `(runId, workerId, generationSeq, commandId)` are available.
  if (
    parts.runId?.trim() &&
    parts.workerId?.trim() &&
    parts.commandId?.trim() &&
    typeof parts.generationSeq === 'number' &&
    Number.isSafeInteger(parts.generationSeq) &&
    parts.generationSeq >= 0
  ) {
    return buildCanonicalDurableReviewerAttemptId({
      runId: parts.runId,
      workerId: parts.workerId,
      generationSeq: parts.generationSeq,
      commandId: parts.commandId
    });
  }
  const workerPart = parts.workerId?.trim() ? `:${parts.workerId.trim()}` : '';
  const genPart =
    typeof parts.generationSeq === 'number' && Number.isSafeInteger(parts.generationSeq) && parts.generationSeq >= 0
      ? `:gen-${parts.generationSeq}`
      : '';
  return `reviewer:${parts.conversationId}:${parts.turnId}${workerPart}${genPart}:attempt-${parts.attemptSeq}`;
}

/**
 * R03: Checks whether `info` causally matches every pinned identity dimension of `ctx`
 * (`workerId`, `runId`, `generationSeq`, `commandId`, `provider`, Gemini `slotId`).
 * Prevents late settlement or polling from importing metadata from a later assignment of the same worker.
 */
function infoMatchesPinnedReviewerContext(ctx: ReviewTelemetryContext, info: AgentInfo | null | undefined): boolean {
  if (!info) return false;
  if (ctx.workerId && info.id !== ctx.workerId) return false;
  const infoRunId = extractWorkerRunId(info);
  if (ctx.runId && infoRunId && infoRunId !== ctx.runId) return false;
  const infoGenSeq = extractWorkerGenerationSeq(info);
  if (ctx.generationSeq !== undefined && infoGenSeq !== undefined && infoGenSeq !== ctx.generationSeq) return false;
  const infoCmdId = extractWorkerCommandId(info);
  if (ctx.commandId && infoCmdId && infoCmdId !== ctx.commandId) return false;
  const infoProvider = normalizeReviewerTelemetryProvider(info.provider);
  if (ctx.provider !== 'unknown' && infoProvider && infoProvider !== ctx.provider) return false;
  const infoSlot = extractWorkerOwnGeminiSlot(info);
  if (infoSlot) {
    const effProv = ctx.provider !== 'unknown' ? ctx.provider : (infoProvider ?? 'unknown');
    if (effProv !== 'gemini' && effProv !== 'unknown') return false;
    if (ctx.slotId && infoSlot !== ctx.slotId) return false;
  }
  return true;
}

/**
 * R03: Positive current-assignment acceptance proof for `reviewForDraft()` polling.
 * Bare `info.state === 'active'`, matching `workerId`, or passage of time MUST NEVER
 * certify provider acceptance; require exact command-bound durable acceptance evidence.
 */
function hasPositivePollingAcceptanceEvidence(ctx: ReviewTelemetryContext, info: AgentInfo): boolean {
  if (!infoMatchesPinnedReviewerContext(ctx, info)) return false;
  // 1. Exact revival command acceptance witness (`lastRevivalCommandId` is only stamped once the
  //    browser confirms provider accepted the revival user message for this exact command).
  //    C02: Also require exact pinned generation match when `ctx.generationSeq` is pinned.
  if (
    ctx.commandId &&
    info.lastRevivalCommandId &&
    info.lastRevivalCommandId === ctx.commandId &&
    (ctx.generationSeq === undefined || extractWorkerGenerationSeq(info) === ctx.generationSeq)
  ) {
    return true;
  }
  // 2. Exact matching verified_terminal generation receipt for this exact assignment.
  if (Array.isArray(info.generationReceipts) && ctx.workerId && (ctx.commandId || ctx.generationSeq !== undefined)) {
    const matchedReceipt = info.generationReceipts.some(
      (r) =>
        r.workerId === ctx.workerId &&
        (!ctx.runId || r.runId === ctx.runId) &&
        (ctx.generationSeq === undefined || r.assignmentSeq === ctx.generationSeq) &&
        (!ctx.commandId || r.commandId === ctx.commandId) &&
        r.outcome === 'verified_terminal'
    );
    if (matchedReceipt) return true;
  }
  return false;
}

function normalizeReviewerTelemetryProvider(
  provider: TelemetryProvider | ChatProvider | null | undefined
): TelemetryProvider | undefined {
  if (provider === 'gemini' || provider === 'chatgpt' || provider === 'local') return provider;
  if (provider === 'agy') return 'local';
  return undefined;
}

type AgentInfoWithRuntimeTelemetry = AgentInfo & {
  observedModel?: string | null;
  observedEffort?: string | null;
  geminiSlotId?: string | null;
  slotId?: string | null;
  generationSeq?: number | null;
};

function extractWorkerOwnGeminiSlot(info: AgentInfo | null | undefined): string | undefined {
  const ext = info as AgentInfoWithRuntimeTelemetry | null | undefined;
  const raw = ext?.geminiSlotId ?? ext?.slotId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function extractWorkerGenerationSeq(info: AgentInfo | null | undefined): number | undefined {
  const ext = info as AgentInfoWithRuntimeTelemetry | null | undefined;
  const raw = ext?.assignmentSeq ?? ext?.generationSeq;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function extractWorkerCommandId(info: AgentInfo | null | undefined): string | undefined {
  const raw = info?.activeCommandId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function extractWorkerRunId(info: AgentInfo | null | undefined): string | undefined {
  const raw = info?.runId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function inferReviewerProvider(
  model: string | null | undefined,
  agentProvider?: ChatProvider | null,
  sessionProvider?: ChatProvider | null
): TelemetryProvider {
  if (agentProvider === 'gemini' || agentProvider === 'chatgpt') return agentProvider;
  const normalized = (model ?? '').trim().toLowerCase();
  if (normalized) {
    if (
      normalized === 'neon' ||
      normalized === 'hydrogen' ||
      normalized === 'carbon' ||
      normalized === 'argon' ||
      normalized.startsWith('gemini') ||
      /^(?:pro|ultra|education)-g\d+-/.test(normalized)
    ) {
      return 'gemini';
    }
    if (/^(?:gpt|o[134]|5\.|6)/.test(normalized)) {
      return 'chatgpt';
    }
  }
  if (sessionProvider === 'gemini' || sessionProvider === 'chatgpt') return sessionProvider;
  return 'unknown';
}

function emitReviewerLifecycle(
  ctx: ReviewTelemetryContext,
  state: InvocationLifecycleState,
  observedAt: number,
  extra?: {
    workerId?: string;
    canonicalTurnId?: string;
    observedModel?: string | null;
    observedEffort?: string | null;
    evidencedAcceptance?: boolean;
    evidencedUncertain?: boolean;
    evidencedTerminal?: boolean;
  }
): void {
  try {
    const workerId = extra?.workerId ?? ctx.workerId;
    const slotId = ctx.provider === 'gemini' && ctx.slotId ? ctx.slotId : undefined;
    recordInvocationLifecycle(
      {
        role: 'reviewer',
        state,
        provider: ctx.provider,
        sessionId: ctx.sessionId,
        ...(slotId ? { slotId } : {}),
        ...(workerId ? { workerId } : {}),
        scopeId: ctx.conversationId,
        conversationId: ctx.conversationId,
        invocationAttemptId: ctx.invocationAttemptId,
        ...(extra?.canonicalTurnId ? { canonicalTurnId: extra.canonicalTurnId } : {}),
        lineageCommandId: ctx.commandId ?? ctx.lineageCommandId,
        ...(ctx.isRetry ? { isRetry: true } : {}),
        configuredModel: ctx.configuredModel,
        configuredEffort: ctx.configuredEffort,
        observedModel: extra?.observedModel ?? 'unknown',
        observedEffort: extra?.observedEffort ?? 'unknown',
        ...(extra?.evidencedAcceptance !== undefined ? { evidencedAcceptance: extra.evidencedAcceptance } : {}),
        ...(extra?.evidencedUncertain !== undefined ? { evidencedUncertain: extra.evidencedUncertain } : {}),
        ...(extra?.evidencedTerminal !== undefined ? { evidencedTerminal: extra.evidencedTerminal } : {}),
        observedAt
      },
      observedAt
    );
  } catch {
    /* observation-only telemetry never disrupts Goal review */
  }
}

function recordReviewerDecision(
  kind: 'reviewer_busy_or_paused' | 'reviewer_cancelled_while_queued' | 'goal_pre_dispatch_rejected' | 'other',
  fields: {
    conversationId: string;
    sessionId: string;
    provider?: TelemetryProvider;
    workerId?: string;
    lineageCommandId?: string;
    invocationAttemptId?: string;
    reasonCode: string;
    observedAt?: number;
  }
): void {
  try {
    recordOrchestrationDecision(
      {
        kind,
        role: 'reviewer',
        ...(fields.provider ? { provider: fields.provider } : {}),
        sessionId: fields.sessionId,
        conversationId: fields.conversationId,
        ...(fields.workerId ? { workerId: fields.workerId } : {}),
        ...(fields.lineageCommandId ? { lineageCommandId: fields.lineageCommandId } : {}),
        ...(fields.invocationAttemptId ? { invocationAttemptId: fields.invocationAttemptId } : {}),
        reasonCode: fields.reasonCode,
        ...(fields.observedAt !== undefined ? { observedAt: fields.observedAt } : {})
      },
      fields.observedAt
    );
  } catch {
    /* observation-only telemetry never disrupts Goal review */
  }
}

export interface ObserveReviewerAcceptedOptions {
  observedAt?: number;
  canonicalTurnId?: string;
  observedModel?: string | null;
  observedEffort?: string | null;
  runId?: string | null;
  slotId?: string | null;
  provider?: TelemetryProvider | ChatProvider | null;
  commandId?: string | null;
  generationSeq?: number | null;
}

/**
 * Records genuine provider/worker acceptance for an active queued reviewer attempt ONLY when
 * observable worker execution progress arrives (distinct from local broker queue admission).
 * Enforces strict immutable causal identity across workerId, runId, generationSeq, commandId,
 * provider, and Gemini slotId (rejects stale, future, or conflicting identity without mutating
 * already-pinned fields).
 */
export function observeReviewerAccepted(
  conversationId: string,
  workerId?: string,
  options?: ObserveReviewerAcceptedOptions
): boolean {
  const row = reviews.get(conversationId);
  const ctx = row?.telemetry;
  if (!row || !ctx || !ctx.queued || ctx.settled) return false;

  const pinnedWorkerId = ctx.workerId ?? row.workerId ?? undefined;
  const incomingWorkerId = typeof workerId === 'string' && workerId.trim() ? workerId.trim() : undefined;
  if (incomingWorkerId && pinnedWorkerId && pinnedWorkerId !== incomingWorkerId) {
    return false;
  }

  const incomingRunId =
    typeof options?.runId === 'string' && options.runId.trim() ? options.runId.trim() : undefined;
  if (incomingRunId !== undefined && ctx.runId !== undefined && incomingRunId !== ctx.runId) {
    return false;
  }

  const incomingGen =
    typeof options?.generationSeq === 'number' && Number.isSafeInteger(options.generationSeq) && options.generationSeq >= 0
      ? options.generationSeq
      : undefined;
  // Reject BOTH stale (<) AND future (>) generations once pinned on this attempt.
  if (incomingGen !== undefined && ctx.generationSeq !== undefined && incomingGen !== ctx.generationSeq) {
    return false;
  }

  const incomingCommandId =
    typeof options?.commandId === 'string' && options.commandId.trim() ? options.commandId.trim() : undefined;
  if (incomingCommandId !== undefined && ctx.commandId !== undefined && incomingCommandId !== ctx.commandId) {
    return false;
  }

  const incomingProvider = normalizeReviewerTelemetryProvider(options?.provider);
  if (incomingProvider !== undefined && ctx.provider !== 'unknown' && incomingProvider !== ctx.provider) {
    return false;
  }

  const effectiveProvider: TelemetryProvider =
    ctx.provider !== 'unknown' ? ctx.provider : (incomingProvider ?? 'unknown');
  const incomingSlot =
    typeof options?.slotId === 'string' && options.slotId.trim() ? options.slotId.trim() : undefined;
  if (incomingSlot !== undefined) {
    if (effectiveProvider !== 'gemini' && effectiveProvider !== 'unknown') {
      return false;
    }
    if (ctx.slotId !== undefined && incomingSlot !== ctx.slotId) {
      return false;
    }
  }

  // Only enrich previously unset / `'unknown'` metadata after all causal checks pass.
  if (ctx.runId === undefined && incomingRunId !== undefined) {
    ctx.runId = incomingRunId;
  }
  if (ctx.generationSeq === undefined && incomingGen !== undefined) {
    ctx.generationSeq = incomingGen;
  }
  if (ctx.commandId === undefined && incomingCommandId !== undefined) {
    ctx.commandId = incomingCommandId;
  }
  if (ctx.provider === 'unknown' && incomingProvider !== undefined) {
    ctx.provider = incomingProvider;
  }
  if (ctx.provider === 'gemini') {
    if (ctx.slotId === undefined && incomingSlot !== undefined) {
      ctx.slotId = incomingSlot;
    }
  } else {
    delete ctx.slotId;
  }

  const observedAt = options?.observedAt ?? Date.now();
  ctx.acceptedObserved = true;
  emitReviewerLifecycle(ctx, 'accepted', observedAt, {
    workerId: incomingWorkerId ?? pinnedWorkerId,
    canonicalTurnId: options?.canonicalTurnId,
    observedModel: options?.observedModel ?? 'unknown',
    observedEffort: options?.observedEffort ?? 'unknown',
    evidencedAcceptance: true
  });
  return true;
}

/**
 * Strictly observation-only handler for provider turn-end events on a reviewer worker chat.
 * - NEVER settles, cancels, wakes, or releases a reviewer, and NEVER advances Goal review completion
 *   (`reviewForDraft` remains the sole owner of Goal review task settlement).
 * - Joins active live reviewer attempt when all causal fields match.
 * - On late/mismatched events while another review row is active: joins an already-retained matching
 *   canonicalTurnId if present, otherwise leaves unattributed without touching the live row.
 * - After restart (when RAM `reviews` map is empty): uses exact durable `(runId, workerId, assignmentSeq, activeCommandId)`
 *   or existing retained `canonicalTurnId` when available; otherwise marks incomplete observation
 *   without fabricating a retry index from retained counts.
 */
export interface ObserveReviewerTurnEndOptions {
  provider?: TelemetryProvider | ChatProvider | null;
  slotId?: string | null;
  /**
   * R03: Observation-bound causal proof resolved by bridge `/events` from command delivery
   * receipts / user-message anchors (distinct from mutable current `AgentInfo` owner metadata).
   */
  causalEvidence?: {
    provedCommandId?: string | null;
    provedGenerationSeq?: number | null;
    provedOlderAssignment?: boolean;
    unattributedReason?: string | null;
  };
}

export function observeReviewerTurnEnd(
  primeConversationId: string,
  workerInfo: AgentInfo,
  turn: {
    turnId: string;
    observedAt: number;
    sessionId?: string | null;
    model?: string | null;
    effort?: string | null;
  },
  options?: ObserveReviewerTurnEndOptions
): boolean {
  const conv = primeConversationId.trim();
  const turnId = turn.turnId.trim();
  if (!conv || !turnId) return false;

  const workerId = workerInfo.id?.trim() || undefined;
  const runId = extractWorkerRunId(workerInfo);
  const causal = options?.causalEvidence;
  const generationSeq =
    causal?.provedOlderAssignment
      ? (typeof causal.provedGenerationSeq === 'number' && Number.isSafeInteger(causal.provedGenerationSeq) && causal.provedGenerationSeq >= 0
          ? causal.provedGenerationSeq
          : undefined)
      : (typeof causal?.provedGenerationSeq === 'number' && Number.isSafeInteger(causal.provedGenerationSeq) && causal.provedGenerationSeq >= 0
          ? causal.provedGenerationSeq
          : extractWorkerGenerationSeq(workerInfo));
  const commandId =
    causal?.provedOlderAssignment
      ? (typeof causal.provedCommandId === 'string' && causal.provedCommandId.trim() ? causal.provedCommandId.trim() : undefined)
      : (typeof causal?.provedCommandId === 'string' && causal.provedCommandId.trim()
          ? causal.provedCommandId.trim()
          : extractWorkerCommandId(workerInfo));
  const provider: TelemetryProvider =
    normalizeReviewerTelemetryProvider(options?.provider ?? workerInfo.provider) ?? 'unknown';
  const rawSlot =
    typeof options?.slotId === 'string' && options.slotId.trim()
      ? options.slotId.trim()
      : extractWorkerOwnGeminiSlot(workerInfo);
  const slotId = provider === 'gemini' ? rawSlot : undefined;

  // R03 / C02 Priority 1: Existing exact canonical turn association takes precedence ONLY when
  // its causal identity `(provider, workerId, scopeId, lineageCommandId, slotId)` does NOT conflict.
  const retainedTurn = inspectRetainedCanonicalTurnIdentity({
    role: 'reviewer',
    conversationId: conv,
    canonicalTurnId: turnId,
    provider,
    ...(workerId ? { workerId } : {}),
    scopeId: conv,
    ...(commandId ? { lineageCommandId: commandId } : {}),
    ...(slotId ? { slotId } : {})
  });
  if (retainedTurn.status === 'conflict') {
    reconcileTelemetryFromDurableEvents([], turn.observedAt, {
      markIncompleteGap: true,
      incompleteReason: 'reviewer_canonical_turn_causal_conflict'
    });
    return false;
  }
  if (retainedTurn.status === 'match') {
    return joinRetainedInvocationByDedupKey({
      dedupKey: retainedTurn.dedupKey,
      role: 'reviewer',
      provider: provider !== 'unknown' ? provider : retainedTurn.provider,
      conversationId: conv,
      canonicalTurnId: turnId,
      state: 'accepted',
      observedModel: turn.model ?? 'unknown',
      observedEffort: turn.effort ?? 'unknown',
      evidencedAcceptance: true,
      observedAt: turn.observedAt
    });
  }

  // R03 Fail-closed gate: If the caller established that observation-bound assignment causality
  // is missing or ambiguous (e.g. unanchored late event on a reused worker), DO NOT use current
  // `AgentInfo` to certify acceptance; leave unattributed and mark incomplete.
  if (causal?.unattributedReason) {
    reconcileTelemetryFromDurableEvents([], turn.observedAt, {
      markIncompleteGap: true,
      incompleteReason: causal.unattributedReason
    });
    return false;
  }

  const liveRow = reviews.get(conv);
  if (liveRow && !causal?.provedOlderAssignment) {
    const matchedLive = observeReviewerAccepted(conv, workerId, {
      observedAt: turn.observedAt,
      canonicalTurnId: turnId,
      observedModel: turn.model ?? 'unknown',
      observedEffort: turn.effort ?? 'unknown',
      ...(runId ? { runId } : {}),
      ...(provider !== 'unknown' ? { provider } : {}),
      ...(slotId ? { slotId } : {}),
      ...(commandId ? { commandId } : {}),
      ...(generationSeq !== undefined ? { generationSeq } : {})
    });
    if (matchedLive) return true;
  }

  // R03: Exact older assignment (while a newer live row is active) OR post-restart path (RAM empty).
  // Step 1: Check unified canonical durable attempt ID if all four durable fields are present.
  if (workerId && runId && generationSeq !== undefined && commandId) {
    const canonicalAttemptId = buildCanonicalDurableReviewerAttemptId({
      runId,
      workerId,
      generationSeq,
      commandId
    });
    const retainedCanonical = lookupRetainedInvocationState({
      provider,
      role: 'reviewer',
      scopeId: conv,
      conversationId: conv,
      invocationAttemptId: canonicalAttemptId
    });
    if (retainedCanonical.seen) {
      recordInvocationLifecycle(
        {
          role: 'reviewer',
          provider,
          origin: 'app_dispatch',
          state: 'accepted',
          evidencedAcceptance: true,
          scopeId: conv,
          conversationId: conv,
          ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
          workerId,
          ...(slotId ? { slotId } : {}),
          invocationAttemptId: canonicalAttemptId,
          lineageCommandId: commandId,
          canonicalTurnId: turnId,
          observedModel: turn.model ?? 'unknown',
          observedEffort: turn.effort ?? 'unknown',
          observedAt: turn.observedAt
        },
        turn.observedAt
      );
      return true;
    }
  }

  // Step 2: Check whether telemetry already retains a UNIQUE reviewer record matching exact
  // `(workerId, lineageCommandId)` with compatible provider/slot (covers fallback-format live IDs
  // persisted without `canonicalTurnId`). Never select the first candidate on ambiguity; reject conflicts.
  if (workerId && commandId) {
    const retainedMatch = findUniqueRetainedReviewerByCausalIdentity({
      provider,
      workerId,
      lineageCommandId: commandId,
      conversationId: conv,
      scopeId: conv,
      canonicalTurnId: turnId,
      ...(slotId ? { slotId } : {})
    });
    if (retainedMatch.status === 'unique') {
      return joinRetainedInvocationByDedupKey({
        dedupKey: retainedMatch.dedupKey,
        role: 'reviewer',
        provider: provider !== 'unknown' ? provider : retainedMatch.provider,
        conversationId: conv,
        canonicalTurnId: turnId,
        state: 'accepted',
        observedModel: turn.model ?? 'unknown',
        observedEffort: turn.effort ?? 'unknown',
        evidencedAcceptance: true,
        observedAt: turn.observedAt
      });
    }
    if (retainedMatch.status === 'ambiguous') {
      reconcileTelemetryFromDurableEvents([], turn.observedAt, {
        markIncompleteGap: true,
        incompleteReason: 'reviewer_ambiguous_retained_candidate'
      });
      return false;
    }
    if (retainedMatch.status === 'conflict') {
      reconcileTelemetryFromDurableEvents([], turn.observedAt, {
        markIncompleteGap: true,
        incompleteReason: 'reviewer_causal_provider_or_slot_conflict'
      });
      return false;
    }
  }

  // If a newer live row is active and this was an unretained late/mismatched event, do NOT create
  // a new record or contaminate the active live review row.
  if (liveRow) {
    return false;
  }

  // Post-restart with complete durable causal identity and zero conflicting/ambiguous retained matches:
  // record deterministically under the unified canonical attempt ID.
  if (workerId && runId && generationSeq !== undefined && commandId) {
    const canonicalAttemptId = buildCanonicalDurableReviewerAttemptId({
      runId,
      workerId,
      generationSeq,
      commandId
    });
    recordInvocationLifecycle(
      {
        role: 'reviewer',
        provider,
        origin: 'app_dispatch',
        state: 'accepted',
        evidencedAcceptance: true,
        scopeId: conv,
        conversationId: conv,
        ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
        workerId,
        ...(slotId ? { slotId } : {}),
        invocationAttemptId: canonicalAttemptId,
        lineageCommandId: commandId,
        canonicalTurnId: turnId,
        configuredModel: workerInfo.model ?? 'unknown',
        configuredEffort: workerInfo.reasoningEffort ?? 'unknown',
        observedModel: turn.model ?? 'unknown',
        observedEffort: turn.effort ?? 'unknown',
        observedAt: turn.observedAt
      },
      turn.observedAt
    );
    return true;
  }

  // Neither RAM context nor full durable identity exists: mark incomplete honestly (zero fabricated continuity).
  reconcileTelemetryFromDurableEvents([], turn.observedAt, {
    markIncompleteGap: true,
    incompleteReason: 'reviewer_restart_missing_durable_identity'
  });
  return false;
}

function settleRowTelemetry(
  row: ReviewRow,
  state: InvocationLifecycleState,
  observedAt: number,
  info?: AgentInfo | null,
  preDispatchReasonCode = 'reviewer_cancelled_while_queued'
): void {
  const ctx = row.telemetry;
  if (!ctx || !ctx.queued || ctx.settled) return;
  ctx.settled = true;

  // R03: Require full pinned causal identity match (workerId, runId, generationSeq, commandId,
  // provider, slotId) so late settlement NEVER imports observed model/effort, command, or generation
  // from a later assignment of the same worker!
  const matchingAssignmentInfo = infoMatchesPinnedReviewerContext(ctx, info) ? info! : null;

  // Counterexample E: A reviewer still strictly queued (never dispatched/accepted AND no terminal
  // result produced) must NEVER emit `'stopped'`/`'failed'`/`'unknown'` on `invocationAttemptId`;
  // record a non-AI orchestration decision so actual AI invocation count remains 0.
  const hasTerminalResult = state === 'terminal';
  if (!ctx.acceptedObserved && !hasTerminalResult) {
    recordReviewerDecision('reviewer_cancelled_while_queued', {
      conversationId: ctx.conversationId,
      sessionId: ctx.sessionId,
      provider: ctx.provider,
      workerId: matchingAssignmentInfo?.id ?? ctx.workerId ?? row.workerId ?? undefined,
      lineageCommandId: ctx.commandId ?? ctx.lineageCommandId,
      invocationAttemptId: ctx.invocationAttemptId,
      reasonCode: preDispatchReasonCode,
      observedAt
    });
    return;
  }

  // Counterexample F / A04 / R03: Enrich only previously unset / `'unknown'` metadata from the SAME
  // causally matching assignment; NEVER mutate pinned fields or import from a reassigned generation.
  const workerProvider = normalizeReviewerTelemetryProvider(matchingAssignmentInfo?.provider);
  if (ctx.provider === 'unknown' && workerProvider) {
    ctx.provider = workerProvider;
  }
  const workerRunId = extractWorkerRunId(matchingAssignmentInfo);
  if (workerRunId && !ctx.runId) {
    ctx.runId = workerRunId;
  }
  const workerGenSeq = extractWorkerGenerationSeq(matchingAssignmentInfo);
  if (workerGenSeq !== undefined && ctx.generationSeq === undefined) {
    ctx.generationSeq = workerGenSeq;
  }
  const workerCommandId = extractWorkerCommandId(matchingAssignmentInfo);
  if (workerCommandId && !ctx.commandId) {
    ctx.commandId = workerCommandId;
  }
  const observed = matchingAssignmentInfo as AgentInfoWithRuntimeTelemetry | null | undefined;
  if (ctx.provider === 'gemini') {
    const workerSlot = extractWorkerOwnGeminiSlot(matchingAssignmentInfo);
    if (workerSlot && !ctx.slotId) {
      ctx.slotId = workerSlot;
    }
  } else {
    delete ctx.slotId;
  }

  // Never copy configured `info.model` / `info.reasoningEffort` into observedModel / observedEffort.
  emitReviewerLifecycle(ctx, state, observedAt, {
    workerId: matchingAssignmentInfo?.id ?? ctx.workerId ?? row.workerId ?? undefined,
    observedModel: observed?.observedModel ?? 'unknown',
    observedEffort: observed?.observedEffort ?? 'unknown',
    ...(state === 'terminal' ? { evidencedAcceptance: true, evidencedTerminal: true } : {}),
    ...(state === 'unknown' ? { evidencedUncertain: true } : {})
  });
}

const textOf = (event: SessionEvent): string => event.kind === 'user_message' ? event.authoredText ?? event.message.text : '';

/** The step's facts from the chat's recording: its instruction, the first request, the model, and each changed file's net diff. */
export async function stepFacts(events: readonly SessionEvent[], turnId: string, read: ReviewReader): Promise<StepFacts> {
  const start = events.find(event => event.kind === 'turn_start' && event.turnId === turnId)?.seq ??
    events.find(event => event.turnId === turnId)?.seq ?? Number.MAX_SAFE_INTEGER;
  const questions = events.filter(event => event.kind === 'user_message');
  const before = questions.filter(event => event.seq < start);
  const files = turnFileEdits(events, turnId);
  const changes = await netTurnChanges(files, read);
  const reviewed: ReviewFile[] = [];
  for (const change of changes) {
    const ends = change.diff === 'kept' && change.state !== 'unchanged' ? await netTurnFileDiff(files, change.path, read) : null;
    reviewed.push({ path: change.path, state: change.state, added: change.added, removed: change.removed, approximate: change.approximate,
      edits: change.edits, diff: change.state === 'unchanged' ? '' : ends ? unifiedDiff(ends.before, ends.after) : null,
      unavailable: change.diff === 'kept' ? null : change.diff });
  }
  return {
    files: reviewed,
    more: Math.max(0, files.length - changes.length),
    step: before.length ? textOf(before.at(-1)!) : '',
    firstRequest: questions.length ? textOf(questions[0]!) : '',
    chatModel: [...before].reverse().find(event => event.model)?.model ?? null
  };
}

function reviewerModel(setting: string, chatModel: string | null, offered: readonly ChatModelOption[]): string | null {
  if (setting === 'same') return chatModel;
  const match = resolveChatModel([...offered], setting);
  if (match) return match.id;
  logInfo(`goal review: the reviewer model ${setting} is not offered; using the Goal chat's model`);
  return chatModel;
}

const slotTaken = (error: unknown): boolean =>
  /live workers|NO_FREE_SLOT|GLOBAL_WORKER_LIMIT|SPAWN_IN_PROGRESS/.test(error instanceof Error ? error.message : String(error));

/** Asks the Goal chat's reviewer to review the step that just ended. Never throws; Goal goes on either way. */
export async function startStepReview(input: { conversationId: string; sessionId: string; turnId: string }, deps?: StepReviewDeps): Promise<StepReviewStart> {
  if (isAdmissionsPaused()) {
    logInfo(`goal review: not started for ${input.conversationId}: admissions are paused`);
    recordReviewerDecision('reviewer_busy_or_paused', {
      conversationId: input.conversationId,
      sessionId: input.sessionId,
      reasonCode: 'admissions_paused'
    });
    return 'paused';
  }
  const useDefaultDeps = deps === undefined;
  const resolvedDeps = deps ?? defaultDeps();
  const { conversationId, sessionId, turnId } = input;
  const settings = resolvedDeps.settings();
  if (!settings.reviewerModel) return 'off';
  if (reviews.get(conversationId)?.turnId === turnId) return 'repeat';
  if (resolvedDeps.mode(conversationId) !== 'goal') { logInfo(`goal review: not started for ${conversationId}: Loop is not reviewed`); return 'loop'; }
  if (!settings.workersOn) { logInfo(`goal review: not started for ${conversationId}: Sub-agents are off`); return 'no-workers'; }
  const row: ReviewRow = { sessionId, turnId, askedAt: resolvedDeps.now(), workerId: null };
  reviews.set(conversationId, row);
  try {
    const facts = await resolvedDeps.facts(sessionId, turnId);
    if (!facts.files.length) {
      logInfo(`goal review: step ${turnId} in ${conversationId} changed no files with the edit tools; nothing to review`);
      reviews.delete(conversationId);
      return 'no-edits';
    }
    let skipForGeminiQuota = false;
    let sessionProvider: ChatProvider | null = null;
    if (useDefaultDeps) {
      const { getSession } = await import('./session/store.js');
      const session = await getSession(sessionId).catch(() => null);
      sessionProvider = session ? normalizeChatProvider(session.provider) : null;
      if (sessionProvider === 'gemini') {
        skipForGeminiQuota = isActiveGeminiQuotaCritical(session, resolvedDeps.now());
      }
    } else if (resolvedDeps.geminiQuotaCritical) {
      sessionProvider = resolvedDeps.provider ? await resolvedDeps.provider(sessionId) : null;
      const allowGeminiQuotaSkip = resolvedDeps.provider
        ? sessionProvider === 'gemini'
        : true;
      if (allowGeminiQuotaSkip) {
        skipForGeminiQuota = resolvedDeps.geminiQuotaCritical() === true;
      }
    } else if (resolvedDeps.provider) {
      sessionProvider = await resolvedDeps.provider(sessionId);
    }
    if (skipForGeminiQuota) {
      const highRisk = hasHighRiskReviewChanges(facts.files);
      if (highRisk) {
        logInfo(
          `goal review: preserving mandatory reviewer for step ${turnId} in ${conversationId} (touches security/authority/storage/runtime files) despite critical active Gemini quota (>= ${GEMINI_QUOTA_CRITICAL_PERCENT}%)`
        );
      } else {
        logInfo(
          `goal review: skipped optional reviewer for step ${turnId} in ${conversationId}: active Gemini quota is critical (>= ${GEMINI_QUOTA_CRITICAL_PERCENT}%)`
        );
        if (reviews.get(conversationId) === row) reviews.delete(conversationId);
        return 'quota-critical';
      }
    }
    const brief = reviewBrief({ objective: resolvedDeps.objective(conversationId) || facts.firstRequest, step: facts.step, files: facts.files, more: facts.more });
    const model = reviewerModel(settings.reviewerModel, facts.chatModel, resolvedDeps.offered());
    const caller: Caller = { conversationId, sessionId, setupProfileId: settings.profileId };
    const started = resolvedDeps.now();
    const lineageCommandId = `goal-review:${conversationId}:${turnId}`;
    for (;;) {
      if (reviews.get(conversationId) !== row) return 'failed';
      if (isAdmissionsPaused()) {
        logInfo(`goal review: aborted start for step ${turnId} in ${conversationId}: admissions are paused`);
        recordReviewerDecision('reviewer_busy_or_paused', {
          conversationId,
          sessionId,
          lineageCommandId,
          reasonCode: 'admissions_paused',
          observedAt: resolvedDeps.now()
        });
        if (reviews.get(conversationId) === row) reviews.delete(conversationId);
        return 'paused';
      }
      const current = resolvedDeps.reviewer(conversationId);
      if (current && occupiesSlot(current.state)) {
        logInfo(`goal review: ${current.id} is still reviewing an earlier step in ${conversationId}; step ${turnId} is not reviewed`);
        recordReviewerDecision('reviewer_busy_or_paused', {
          conversationId,
          sessionId,
          lineageCommandId,
          reasonCode: 'reviewer_busy',
          observedAt: resolvedDeps.now()
        });
        reviews.delete(conversationId);
        return 'busy';
      }
      const reusedSleepingWorker = Boolean(
        current && current.state === 'sleeping' && current.revivable !== false && (current.model ?? null) === model
      );
      const estimatedProvider = inferReviewerProvider(
        model,
        reusedSleepingWorker ? current?.provider : undefined,
        undefined
      );
      try {
        if (reusedSleepingWorker) {
          await resolvedDeps.wake(caller, current!.id, brief);
          row.workerId = current!.id;
        } else {
          row.workerId = await resolvedDeps.spawn(caller, brief, model);
        }
        const postStartInfo = resolvedDeps.reviewer(conversationId);
        const freshWorkerInfo = postStartInfo && postStartInfo.id === row.workerId ? postStartInfo : null;
        // N4-T5 / A04: A newly spawned reviewer MUST NEVER inherit an old reviewer's
        // provider, runId, generationSeq, commandId, model, effort, or slotId.
        // Missing fresh metadata remains `'unknown'` / unset.
        const ownWorkerInfo = freshWorkerInfo ?? (reusedSleepingWorker && current?.id === row.workerId ? current : null);
        const resolvedProvider = inferReviewerProvider(
          model,
          ownWorkerInfo?.provider,
          undefined
        );
        const workerRunId = extractWorkerRunId(ownWorkerInfo);
        const workerGenSeq = extractWorkerGenerationSeq(freshWorkerInfo);
        const workerCommandId = extractWorkerCommandId(freshWorkerInfo);
        // Counterexample F / A04: NEVER copy Prime's or an old worker's Gemini slot onto a reviewer.
        const workerOwnSlotId =
          resolvedProvider === 'gemini' ? extractWorkerOwnGeminiSlot(ownWorkerInfo) : undefined;
        const attemptSeq = nextReviewAttemptSeq(conversationId, turnId);
        const attemptCtx: ReviewTelemetryContext = {
          invocationAttemptId: buildReviewerAttemptId({
            conversationId,
            turnId,
            runId: workerRunId,
            workerId: row.workerId,
            commandId: workerCommandId,
            attemptSeq,
            generationSeq: workerGenSeq
          }),
          lineageCommandId,
          ...(workerRunId ? { runId: workerRunId } : {}),
          ...(workerCommandId ? { commandId: workerCommandId } : {}),
          ...(workerGenSeq !== undefined ? { generationSeq: workerGenSeq } : {}),
          conversationId,
          sessionId,
          provider: resolvedProvider,
          ...(workerOwnSlotId ? { slotId: workerOwnSlotId } : {}),
          workerId: row.workerId ?? undefined,
          isRetry: attemptSeq > 1,
          configuredModel: model ?? ownWorkerInfo?.model ?? 'unknown',
          configuredEffort: ownWorkerInfo?.reasoningEffort ?? 'unknown',
          queued: true,
          acceptedObserved: false,
          settled: false
        };
        row.telemetry = attemptCtx;
        // Goal stopped while the reviewer was being started: the stop could not cancel it yet, so this does.
        if (reviews.get(conversationId) !== row) {
          const info = resolvedDeps.reviewer(conversationId);
          if (info && info.id === row.workerId && occupiesSlot(info.state)) await resolvedDeps.cancel(info);
          settleRowTelemetry(row, 'stopped', resolvedDeps.now(), info, 'goal_stopped_while_starting');
          logInfo(`goal review: Goal stopped in ${conversationId} while ${row.workerId} was being asked; its review was cancelled, its chat stays`);
          return 'failed';
        }
        if (useDefaultDeps && attemptCtx.provider === 'gemini' && !attemptCtx.slotId && freshWorkerInfo?.conversationId) {
          const { findSessionByConversation } = await import('./session/store.js');
          const workerSession = await findSessionByConversation(freshWorkerInfo.conversationId, { requireUnique: true }).catch(() => null);
          const boundWorkerSlot = workerSession
            ? (workerSession.geminiConversationSlots?.[freshWorkerInfo.conversationId] ??
               (workerSession.conversationId === freshWorkerInfo.conversationId ? workerSession.geminiSlotId : undefined) ??
               undefined)
            : undefined;
          if (boundWorkerSlot) {
            attemptCtx.slotId = boundWorkerSlot;
          }
          if (reviews.get(conversationId) !== row) {
            const info = resolvedDeps.reviewer(conversationId);
            if (info && info.id === row.workerId && occupiesSlot(info.state)) await resolvedDeps.cancel(info);
            settleRowTelemetry(row, 'stopped', resolvedDeps.now(), info, 'goal_stopped_while_starting');
            logInfo(`goal review: Goal stopped in ${conversationId} while ${row.workerId} was being asked; its review was cancelled, its chat stays`);
            return 'failed';
          }
        }
        row.askedAt = resolvedDeps.now();
        // Broker spawn/wake only queues local work — emit `'queued'` (NOT `'accepted'`) until
        // observable worker execution progress or terminal completion arrives.
        emitReviewerLifecycle(attemptCtx, 'queued', row.askedAt, { workerId: row.workerId ?? undefined });
        const count = facts.files.length + facts.more;
        logInfo(`goal review: asked ${row.workerId} to review step ${turnId} in ${conversationId} (${count} file${count === 1 ? '' : 's'})`);
        return 'asked';
      } catch (error) {
        if (slotTaken(error)) {
          recordReviewerDecision('reviewer_busy_or_paused', {
            conversationId,
            sessionId,
            provider: estimatedProvider,
            lineageCommandId,
            reasonCode: 'no_free_slot',
            observedAt: resolvedDeps.now()
          });
          if (resolvedDeps.now() - started + SLOT_RETRY_MS > REVIEW_MAX_MS) {
            logInfo(`goal review: no worker slot came free for step ${turnId} in ${conversationId} within 10 minutes; not reviewed`);
            reviews.delete(conversationId);
            return 'no-slot';
          }
          await resolvedDeps.wait(SLOT_RETRY_MS);
          continue;
        }
        recordReviewerDecision('goal_pre_dispatch_rejected', {
          conversationId,
          sessionId,
          provider: estimatedProvider,
          lineageCommandId,
          reasonCode: 'reviewer_spawn_failed',
          observedAt: resolvedDeps.now()
        });
        throw error;
      }
    }
  } catch (error) {
    settleRowTelemetry(row, 'failed', resolvedDeps.now(), null, 'reviewer_start_error_while_queued');
    logWarn(`goal review: could not ask for a review of step ${turnId} in ${conversationId}: ${error instanceof Error ? error.message : String(error)}`);
    if (reviews.get(conversationId) === row) reviews.delete(conversationId);
    return 'failed';
  }
}

const REPORT_HEADER = /^[ \t]*(?:\*\*)?(RESULT|CHANGES|VALIDATION|BLOCKERS)(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*/gim;

/**
 * The review in a reviewer's answer. Workers finish under RESULT / CHANGES / VALIDATION / BLOCKERS
 * (the agents tool asks for it), and the brief puts the review in RESULT; any other answer is the review.
 */
export function reviewAnswer(text: string): string {
  const headers = [...text.matchAll(REPORT_HEADER)];
  const result = headers.findIndex(match => match[1]!.toUpperCase() === 'RESULT');
  if (result < 0) return text.trim();
  const start = headers[result]!.index! + headers[result]![0].length;
  const end = headers[result + 1]?.index ?? text.length;
  return text.slice(start, end).trim() || text.trim();
}

/** The review of exactly this step for its next message: the answer, a timeout, still pending, or none asked. */
export function reviewForDraft(conversationId: string, turnId: string, deps: Pick<StepReviewDeps, 'reviewer' | 'now'> = defaultDeps()): DraftReview {
  const row = reviews.get(conversationId);
  if (!row || row.turnId !== turnId) return null;
  // Still reading the step or waiting for a worker slot: startStepReview drops the row when it gives up.
  if (!row.workerId) {
    if (deps.now() - row.askedAt >= REVIEW_MAX_MS) {
      if (row.telemetry) {
        settleRowTelemetry(row, 'failed', deps.now(), null, 'reviewer_timed_out_before_spawn');
      } else if (!row.timeoutDecisionRecorded) {
        row.timeoutDecisionRecorded = true;
        recordReviewerDecision('reviewer_cancelled_while_queued', {
          conversationId,
          sessionId: row.sessionId,
          lineageCommandId: `goal-review:${conversationId}:${turnId}`,
          reasonCode: 'reviewer_timed_out_before_spawn',
          observedAt: deps.now()
        });
      }
      return { timedOut: true };
    }
    return { pending: true };
  }
  const info = deps.reviewer(conversationId);
  const fresh = !!info && info.id === row.workerId;
  if (fresh && info.result?.trim() && (info.sleptAt ?? info.finishedAt ?? 0) >= row.askedAt) {
    settleRowTelemetry(row, 'terminal', deps.now(), info);
    return { text: reviewAnswer(info.result) };
  }
  // The reviewer stopped (failed, cleared, or slept) without answering this step: nothing more will come.
  if (!fresh || !occupiesSlot(info.state)) {
    settleRowTelemetry(row, 'failed', deps.now(), info, 'reviewer_unavailable_while_queued');
    return { unavailable: true };
  }
  // R03: Polling MUST NOT certify provider acceptance merely from `info.state === 'active'`,
  // matching `workerId`, or elapsed time. Require positive current-assignment acceptance proof
  // matching the pinned causal identity (e.g. exact `lastRevivalCommandId === ctx.commandId`).
  if (
    fresh &&
    info.state === 'active' &&
    row.telemetry &&
    row.telemetry.queued &&
    !row.telemetry.settled &&
    !row.telemetry.acceptedObserved &&
    hasPositivePollingAcceptanceEvidence(row.telemetry, info)
  ) {
    const observed = info as AgentInfoWithRuntimeTelemetry;
    const workerProvider = normalizeReviewerTelemetryProvider(info.provider);
    const effectiveProvider = workerProvider ?? row.telemetry.provider;
    const workerSlot = effectiveProvider === 'gemini' ? extractWorkerOwnGeminiSlot(info) : undefined;
    const workerCommandId = extractWorkerCommandId(info);
    const workerGenSeq = extractWorkerGenerationSeq(info);
    const workerRunId = extractWorkerRunId(info);
    observeReviewerAccepted(conversationId, info.id, {
      observedAt: deps.now(),
      observedModel: observed.observedModel ?? 'unknown',
      observedEffort: observed.observedEffort ?? 'unknown',
      ...(workerRunId ? { runId: workerRunId } : {}),
      ...(workerProvider ? { provider: workerProvider } : {}),
      ...(workerSlot ? { slotId: workerSlot } : {}),
      ...(workerCommandId ? { commandId: workerCommandId } : {}),
      ...(workerGenSeq !== undefined ? { generationSeq: workerGenSeq } : {})
    });
  }
  if (deps.now() - row.askedAt >= REVIEW_MAX_MS) {
    settleRowTelemetry(
      row,
      row.telemetry?.acceptedObserved ? 'unknown' : 'failed',
      deps.now(),
      info,
      'reviewer_timed_out_while_queued'
    );
    return { timedOut: true };
  }
  return { pending: true };
}

/**
 * Until when the next step waits for this chat's review in progress, or null when none is: from
 * reading the step and finding a worker slot to the reviewer's answer. The reviewer's own hold
 * (`reviewerHoldUntil`) shows only a reviewer that already has its slot.
 */
export function reviewWaitUntil(conversationId: string, deps: Pick<StepReviewDeps, 'reviewer' | 'now'> = defaultDeps()): number | null {
  const row = reviews.get(conversationId);
  if (!row) return null;
  const review = reviewForDraft(conversationId, row.turnId, deps);
  return review && 'pending' in review ? row.askedAt + REVIEW_MAX_MS : null;
}

/**
 * The review of this step once it is in, for the draft of the next step: the draft waits for a review
 * still in progress (at most until REVIEW_MAX_MS from when it was asked), and stops waiting, with no
 * review, as soon as `wanted` says the draft is no longer needed.
 */
export async function awaitStepReview(conversationId: string, turnId: string, wanted: () => boolean,
  deps: Pick<StepReviewDeps, 'reviewer' | 'now' | 'wait'> = defaultDeps()): Promise<DraftReview> {
  let logged = false;
  for (;;) {
    const review = reviewForDraft(conversationId, turnId, deps);
    if (!review || !('pending' in review)) return review;
    if (!wanted()) return null;
    if (!logged) { logInfo(`goal review: the next step in ${conversationId} waits for the review of step ${turnId}`); logged = true; }
    await deps.wait(DRAFT_POLL_MS);
  }
}

/** The line the next step's message gets; nothing for "No problems found" or no review. */
export function reviewNote(review: DraftReview): string {
  if (!review || 'pending' in review) return '';
  if ('timedOut' in review) return 'Reviewer did not answer in time.';
  if ('unavailable' in review) return 'Reviewer could not review this step.';
  const text = review.text.trim();
  if (/^no problems found\.?$/i.test(text)) return '';
  return `Reviewer: ${text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS - 1)}…` : text}`;
}

/** Whether the reviewer said Goal cannot safely go on. */
export function reviewBlocks(review: DraftReview): boolean {
  return !!review && 'text' in review && /^BLOCKING:/i.test(review.text.trim());
}

/** The Goal stopped (switched off): a review in progress is cancelled, its chat stays as history. True when one was. */
export async function cancelStepReview(
  conversationId: string,
  deps: Pick<StepReviewDeps, 'reviewer' | 'cancel'> & Partial<Pick<StepReviewDeps, 'now'>> = defaultDeps()
): Promise<boolean> {
  const row = reviews.get(conversationId);
  reviews.delete(conversationId);
  const info = deps.reviewer(conversationId);
  const cancelAt = typeof deps.now === 'function' ? deps.now() : Date.now();
  if (row) settleRowTelemetry(row, 'stopped', cancelAt, info, 'goal_stopped_while_queued');
  if (!info || !occupiesSlot(info.state)) return false;
  await deps.cancel(info);
  logInfo(`goal review: Goal stopped in ${conversationId}; the review by ${info.id} was cancelled, its chat stays`);
  return true;
}

export function resetStepReviewsForTests(): void {
  reviews.clear();
  reviewAttemptSeqByStep.clear();
}

function defaultDeps(): StepReviewDeps {
  return {
    settings: () => {
      const config = getConfig();
      return { reviewerModel: config.goal.reviewerModel ?? '', workersOn: config.multiAgent.enabled, profileId: config.tunnel.profileId ?? 'default' };
    },
    mode: conversationId => goalDrivingMode(conversationId),
    objective: conversationId => goalObjectiveFor(conversationId),
    facts: async (sessionId, turnId) => {
      const { readEvents, readEditReviewAsset } = await import('./session/store.js');
      const events = await readEvents(sessionId, { kinds: ['user_message', 'turn_start', 'turn_end', 'tool_call'] });
      return stepFacts(events, turnId, at => at.assetId ? readEditReviewAsset(sessionId, at.assetId) : Promise.resolve(null));
    },
    offered: () => getChatModels().models,
    reviewer: conversationId => reviewerFor(conversationId),
    spawn: async (caller, brief, model) => {
      const { spawnAgentWorkers } = await import('./agent-admission.js');
      const result = await spawnAgentWorkers({ caller, workers: [{ task: brief, model, reviewer: true }] }, async () => null, () => false);
      requestWorkerBootstraps(result.created.map(worker => worker.id), result.runId);
      const id = result.created[0]?.id;
      if (!id) throw new Error('no reviewer was created');
      return id;
    },
    wake: async (caller, workerId, brief) => {
      const { acceptAgentMutation } = await import('./agent-admission.js');
      const staged = stageMessages(caller, [{ to: workerId, text: brief }], { review: true });
      await acceptAgentMutation(staged, 'The review could not cross its durable acceptance barrier.');
      requestWorkerRevivals(staged.waking, staged.runId);
    },
    cancel: async info => {
      // As the person's own Clear on the worker's row: the slot frees and its queued start or wake is withdrawn.
      const outcome = clearAgent(info.id, info.runId);
      if (outcome.cleared === 'none') return;
      if (!(await persistAgentAuthorityNow())) throw new Error('the cancellation could not be saved');
      const { cancelWorkerCommands } = await import('./bridge.js');
      cancelWorkerCommands(outcome.reason, info.id, info.runId);
    },
    now: () => Date.now(),
    wait: ms => waitForSwarmChangeOrTimeout(ms),
    geminiQuotaCritical: () => isActiveGeminiQuotaCritical(null, Date.now()),
    provider: async sessionId => {
      const { getSession } = await import('./session/store.js');
      const session = await getSession(sessionId).catch(() => null);
      return session ? normalizeChatProvider(session.provider) : null;
    }
  };
}

