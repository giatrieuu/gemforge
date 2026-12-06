/**
 * Local session runner for `provider === 'agy'` (Antigravity CLI Prime sessions).
 *
 * Single owner of AGY Prime turn execution:
 * - Drives `admitAgyTurn()` with `--mode <auto|plan> --sandbox --output-format stream-json`.
 * - Never touches Chrome profiles, browser bridge queues, or `wakeBrowserUrl`.
 * - Streams live `assistant_message` deltas, native `tool_call` steps, `turn_start`, `turn_end`,
 *   and `chat_error` directly into GemForge's durable session store (`events.jsonl`).
 * - Mints an ephemeral scoped loopback worker broker lease (`agy-worker-broker.ts`) in `auto`
 *   mode when multi-agent workers are enabled, so AGY Prime can delegate directly to ChatGPT Web
 *   (`Profile 2`) and Gemini Web (`Profile 8`) workers.
 * - Rebinds pending `agy-pending-<id>` to `agy-<rawConversationId>` atomically (carrying along
 *   any spawned swarm fleet via `beginPrimeTransfer` → `commitPrimeTransfer`).
 */

import { randomUUID } from 'node:crypto';
import {
  AGY_PENDING_CONVERSATION_PREFIX,
  fromAgyConversationId,
  isAgyEffort,
  normalizeAgyEffort,
  normalizeAgyMode,
  toAgyConversationId,
  type AgyEffort,
  type AgyMode,
  type AgyToolStep
} from '../shared/agy.js';
import type { StoredText, ToolCallRecord, TurnOutcome } from '../shared/session.js';
import { admitAgyTurn, stopAgyTurn } from './agy.js';
import { openAgyWorkerLease, type AgyWorkerLeaseHandle } from './agy-worker-broker.js';
import { beginPrimeTransfer, cancelPrimeTransfer, commitPrimeTransfer, freezePrimeTransfer, thawPrimeTransfer } from './agents.js';
import { getConfig } from './config.js';
import { moveGoalObjective, moveGoalSwitch, retireGoalDraftsFor } from './goal.js';
import { logInfo, logWarn } from './logger.js';
import { redactSecretText } from './redaction.js';
import { rebindConversation } from './session/recorder.js';
import { moveChatWorkspace } from './workspace.js';
import {
  acknowledgeLocalAgyInput,
  claimLocalAgyInput,
  failLocalAgyInput,
  type InputEntry
} from './session/input.js';
import {
  appendEvent,
  bindSessionProject,
  createSession,
  getSession,
  observeSessionModel,
  rebindSession
} from './session/store.js';

const STREAM_FLUSH_MS = 250;
const MAX_INLINE_TEXT = 32_000;
const AGY_PRIME_TIMEOUT_MS = 600_000;

interface ActiveAgySession {
  runId: string;
  turnId: string;
  sessionId: string;
  conversationId: string;
  stopRequested: boolean;
  abortController: AbortController;
}

interface PendingAgyHandoff {
  handoffId: string;
  text: string;
}

type QuotaExhaustedHook = (sessionId: string, conversationId: string, modelId: string | null) => void;
type StateChangedHook = () => void;

const activeBySession = new Map<string, ActiveAgySession>();
const pendingHandoffs = new Map<string, PendingAgyHandoff>();
const modeOverrides = new Map<string, AgyMode>();
let quotaHook: QuotaExhaustedHook | null = null;
let changedHook: StateChangedHook | null = null;

export function setAgySessionHooks(hooks: {
  onQuotaExhausted?: QuotaExhaustedHook | null;
  onChanged?: StateChangedHook | null;
}): void {
  if (hooks.onQuotaExhausted !== undefined) quotaHook = hooks.onQuotaExhausted;
  if (hooks.onChanged !== undefined) changedHook = hooks.onChanged;
}

export function activeAgyTurnId(sessionId: string): string | null {
  return activeBySession.get(sessionId)?.turnId ?? null;
}

export function isAgySessionRunning(sessionId: string): boolean {
  return activeBySession.has(sessionId);
}

/** Saves a local-history handoff brief to prepend on the next user turn when rotating with `autoResume: false`. */
export function queuePendingAgyHandoff(sessionId: string, handoffId: string, text: string): void {
  pendingHandoffs.set(sessionId, { handoffId, text });
}

export function clearPendingAgyHandoff(sessionId: string): void {
  pendingHandoffs.delete(sessionId);
}

/** Optional one-shot mode override for an input id (e.g. set during Prime rotation). */
export function setAgyInputModeOverride(inputId: string, mode: AgyMode): void {
  modeOverrides.set(inputId, mode);
}

/** Clears an unused mode override when AGY resume dispatch fails before execution. */
export function clearAgyInputModeOverride(inputId: string): void {
  modeOverrides.delete(inputId);
}

function toStoredText(raw: string, cap = MAX_INLINE_TEXT, scrub?: (text: string) => string): StoredText {
  const masked = scrub ? scrub(String(raw ?? '')) : String(raw ?? '');
  const safe = redactSecretText(masked);
  if (safe.length <= cap) {
    return { text: safe, truncated: false, chars: safe.length };
  }
  let cut = cap;
  const code = safe.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return { text: safe.slice(0, cut), truncated: true, chars: safe.length };
}

function makePendingConversationId(seed: string): string {
  const clean = seed.toLowerCase().replace(/[^0-9a-z-]/g, '').slice(0, 36) || randomUUID();
  return `${AGY_PENDING_CONVERSATION_PREFIX}${clean}`.slice(0, 64);
}

async function rebindAgyConversationAtomically(
  sessionId: string,
  fromConvId: string,
  toConvId: string,
  lease: AgyWorkerLeaseHandle | null
): Promise<string> {
  if (!toConvId || toConvId === fromConvId) return fromConvId;
  const run = async (): Promise<string> => {
    const startedTransfer = beginPrimeTransfer(fromConvId);
    const frozen = startedTransfer ? freezePrimeTransfer(fromConvId, toConvId) : 'absent';
    if (frozen === 'unavailable' || frozen === 'destination-taken') {
      if (startedTransfer) cancelPrimeTransfer(fromConvId);
      return fromConvId;
    }
    let moved = false;
    try {
      moved = await rebindSession(sessionId, fromConvId, toConvId, undefined, {
        toProvider: 'agy',
        preserveActiveTurn: true
      });
    } catch (err) {
      logWarn(`agy-runner: failed to rebind ${sessionId} to ${toConvId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!moved) {
      if (frozen === 'frozen') thawPrimeTransfer(fromConvId);
      if (startedTransfer) cancelPrimeTransfer(fromConvId);
      return fromConvId;
    }
    rebindConversation(sessionId, fromConvId, toConvId);
    moveChatWorkspace(fromConvId, toConvId);
    moveGoalObjective(fromConvId, toConvId);
    moveGoalSwitch(fromConvId, toConvId);
    retireGoalDraftsFor(fromConvId);
    if (frozen === 'frozen') {
      commitPrimeTransfer(fromConvId, toConvId, 'agy');
    } else {
      // Defensive re-check in case a swarm fleet attached to `fromConvId` concurrently without the lease lock.
      const lateStarted = beginPrimeTransfer(fromConvId);
      if (lateStarted) {
        const lateFrozen = freezePrimeTransfer(fromConvId, toConvId);
        if (lateFrozen === 'frozen') commitPrimeTransfer(fromConvId, toConvId, 'agy');
        else cancelPrimeTransfer(fromConvId);
      }
    }
    lease?.updateConversationId(toConvId);
    const active = activeBySession.get(sessionId);
    if (active && active.conversationId === fromConvId) {
      active.conversationId = toConvId;
    }
    changedHook?.();
    return toConvId;
  };
  return lease ? lease.withConversationLock(run) : run();
}

function buildToolCallRecord(runId: string, conversationId: string, step: AgyToolStep): ToolCallRecord {
  const durationMs = step.durationSeconds !== null ? Math.max(0, Math.round(step.durationSeconds * 1000)) : 0;
  const outcome = step.hasError ? 'tool_execution_error' : 'ok';
  return {
    callId: `agy-${runId.slice(0, 12)}-${step.stepIndex}`,
    tool: `agy:${step.name}`,
    requestId: runId,
    conversationId,
    attribution: 'request_id',
    attributionMethod: 'request_id',
    args: toStoredText('{}', 512),
    result: toStoredText(step.hasError ? 'AGY tool reported an error.' : 'Completed in AGY CLI.', 512),
    outcome,
    durationMs,
    summary: {
      kind: 'other',
      tone: step.hasError ? 'warn' : 'good',
      title: step.hasError ? `AGY ${step.name} failed` : `AGY ${step.name}`
    }
  };
}

/** Stops an active AGY Prime turn in `sessionId` cleanly (including during preflight) and waits for child exit. */
export async function stopAgySessionTurn(sessionId: string, expectedTurnId?: string | null): Promise<boolean> {
  const active = activeBySession.get(sessionId);
  if (!active) return false;
  if (expectedTurnId && active.turnId !== expectedTurnId) return false;
  active.stopRequested = true;
  if (!active.abortController.signal.aborted) {
    active.abortController.abort(new Error('Stopped by user.'));
  }
  changedHook?.();
  const res = await stopAgyTurn(active.runId);
  return res.found || active.stopRequested;
}

/**
 * Executes an admitted `provider === 'agy'` desktop/control-API input end-to-end against `agy`
 * CLI, streaming directly into the durable local session store.
 */
export async function executeAgySessionInput(entry: InputEntry, signal?: AbortSignal): Promise<void> {
  const sessionId = entry.sessionId ?? entry.id;
  const modeOverride = modeOverrides.get(entry.id);
  modeOverrides.delete(entry.id);

  if (signal?.aborted) {
    await failLocalAgyInput(entry.id, 'Input cancelled');
    return;
  }
  if (activeBySession.has(sessionId)) {
    await failLocalAgyInput(entry.id, 'An AGY turn is already running in this chat.');
    return;
  }

  const cfg = getConfig();
  if (cfg.ui.agyEnabled !== true) {
    await failLocalAgyInput(entry.id, 'Antigravity CLI (AGY) is disabled in Settings.');
    return;
  }
  if (entry.text.trimStart().startsWith('/')) {
    await failLocalAgyInput(entry.id, 'Leading slash commands (/goal, /swarm, /boost) are blocked in GemForge AGY runs.');
    return;
  }

  let existing = await getSession(sessionId);
  const initialConvId = existing?.conversationId && existing.provider === 'agy'
    ? existing.conversationId
    : makePendingConversationId(entry.id);

  const claimed = await claimLocalAgyInput(entry.id, initialConvId);
  if (!claimed) return;

  existing = await getSession(sessionId);
  if (!existing) {
    existing = await createSession({
      reservedId: sessionId,
      conversationId: initialConvId,
      provider: 'agy',
      title: entry.text.replace(/\s+/g, ' ').trim().slice(0, 72) || 'AGY session',
      titleSource: 'fallback',
      origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
    });
    if (entry.projectId) {
      await bindSessionProject(existing.id, entry.projectId).catch(() => undefined);
      existing = await getSession(sessionId) ?? existing;
    }
  } else if (!existing.conversationId) {
    await rebindSession(sessionId, null, initialConvId, undefined, { toProvider: 'agy' }).catch(() => undefined);
    existing = await getSession(sessionId) ?? existing;
  }

  const effectiveProjectId = existing.projectId ?? entry.projectId ?? null;
  let currentConvId = existing.conversationId || initialConvId;
  const resumeRawConvId = fromAgyConversationId(currentConvId);
  const mode: AgyMode = modeOverride ?? normalizeAgyMode(cfg.ui.agyMode);
  const requestedModel = String(entry.model ?? cfg.ui.agyModel ?? '').trim() || null;
  const requestedEffort: AgyEffort = isAgyEffort(entry.reasoningEffort)
    ? entry.reasoningEffort
    : normalizeAgyEffort(cfg.ui.agyEffort);

  const runId = entry.id;
  const turnId = `agy-${runId}`;
  const userMessageId = `agy-u-${runId}`;
  const assistantMessageId = `agy-a-${runId}`;

  const abortController = new AbortController();
  const activeState: ActiveAgySession = {
    runId,
    turnId,
    sessionId,
    conversationId: currentConvId,
    stopRequested: false,
    abortController
  };
  activeBySession.set(sessionId, activeState);
  changedHook?.();

  let lease: AgyWorkerLeaseHandle | null = null;
  let flushTimer: NodeJS.Timeout | null = null;
  let pendingDeltaText: string | null = null;
  let rebindChain = Promise.resolve();
  const recordedToolSteps = new Set<number>();
  let streamSeqChain = Promise.resolve();
  let turnStarted = false;
  const scrubText = (text: string): string => (lease ? lease.scrub(text) : text);
  const stoppedBeforeSpawn = (): boolean => activeState.stopRequested || abortController.signal.aborted || signal?.aborted === true;

  const scheduleAssistantFlush = (text: string) => {
    pendingDeltaText = text;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const snapshot = pendingDeltaText;
      pendingDeltaText = null;
      if (!snapshot) return;
      streamSeqChain = streamSeqChain.then(async () => {
        await appendEvent(sessionId, {
          time: Date.now(),
          source: 'app',
          turnId,
          kind: 'assistant_message',
          messageId: assistantMessageId,
          message: toStoredText(snapshot, MAX_INLINE_TEXT, scrubText),
          state: 'streaming',
          final: false
        }).catch(() => undefined);
        changedHook?.();
      });
    }, STREAM_FLUSH_MS);
    flushTimer.unref();
  };

  const onAbort = () => {
    void stopAgySessionTurn(sessionId, turnId);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (stoppedBeforeSpawn()) {
      await failLocalAgyInput(entry.id, 'Stopped by user.');
      return;
    }

    // Only mint a scoped browser-worker broker lease in `auto` mode when multi-agent is enabled.
    if (mode === 'auto' && cfg.multiAgent.enabled) {
      lease = await openAgyWorkerLease({
        runId,
        sessionId,
        conversationId: currentConvId,
        projectId: effectiveProjectId
      }).catch(err => {
        logWarn(`agy-runner: could not open worker lease for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
    }
    if (stoppedBeforeSpawn()) {
      await failLocalAgyInput(entry.id, 'Stopped by user.');
      return;
    }

    // Build prompt delivered to `agy`: prepend any pending local-history handoff brief once, and
    // attach the short worker-broker instruction on the first turn of a new AGY conversation.
    const parts: string[] = [];
    const pendingHandoff = pendingHandoffs.get(sessionId);
    if (pendingHandoff) {
      pendingHandoffs.delete(sessionId);
      parts.push(pendingHandoff.text);
    }
    if (lease && !resumeRawConvId) {
      parts.push(lease.promptNote);
    }
    parts.push(entry.text);
    let wirePrompt = parts.join('\n\n');
    // Respect `agy.ts`'s 64,000 char boundary while always preserving the user's current request.
    if (wirePrompt.length > 63_500) {
      const reserve = Math.min(entry.text.length, 32_000) + 120;
      const prefix = parts.slice(0, -1).join('\n\n').slice(0, Math.max(0, 63_500 - reserve));
      wirePrompt = prefix ? `${prefix}\n\n[…earlier handoff truncated to fit CLI limit]\n\n${entry.text}` : entry.text.slice(0, 63_500);
    }

    const extraEnv = lease
      ? { GF_WORKER_TICKET: lease.ticketPath, GF_WORKER_HELPER: lease.helperPath }
      : undefined;

    const admitted = await admitAgyTurn(
      {
        id: runId,
        prompt: wirePrompt,
        projectId: effectiveProjectId,
        conversationId: resumeRawConvId,
        model: requestedModel,
        effort: requestedEffort,
        mode,
        timeoutMs: AGY_PRIME_TIMEOUT_MS
      },
      {
        ...(extraEnv ? { extraEnv } : {}),
        signal: abortController.signal,
        callbacks: {
          onInit(info) {
            if (info.conversationId) {
              const targetConv = toAgyConversationId(info.conversationId);
              if (targetConv !== currentConvId) {
                rebindChain = rebindChain.then(async () => {
                  currentConvId = await rebindAgyConversationAtomically(sessionId, currentConvId, targetConv, lease);
                });
              }
            }
            if (info.model) {
              const observedModel = info.model;
              rebindChain = rebindChain.then(async () => {
                await observeSessionModel(sessionId, currentConvId, observedModel, Date.now(), requestedEffort).catch(() => undefined);
              });
            }
          },
          onTextDelta(_delta, accumulated) {
            scheduleAssistantFlush(accumulated);
          },
          onToolStep(step) {
            if (step.state !== 'DONE' || recordedToolSteps.has(step.stepIndex)) return;
            recordedToolSteps.add(step.stepIndex);
            streamSeqChain = streamSeqChain.then(async () => {
              await appendEvent(sessionId, {
                time: Date.now(),
                source: 'app',
                turnId,
                kind: 'tool_call',
                call: buildToolCallRecord(runId, currentConvId, step)
              }).catch(() => undefined);
              changedHook?.();
            });
          }
        }
      }
    );

    // Preflight refusal or preflight stop before spawn (e.g. disabled, missing_binary, auth_required, project_lock_active, preset_unconfirmed, stopped).
    if (!admitted.replayed && (admitted.state === 'failed' || admitted.state === 'stopped') && admitted.result) {
      const reasonText = scrubText(admitted.result.error || `AGY could not start (${admitted.result.reason ?? 'error'}).`);
      await failLocalAgyInput(entry.id, reasonText);
      if (pendingHandoff) pendingHandoffs.set(sessionId, pendingHandoff);
      changedHook?.();
      return;
    }
    if (stoppedBeforeSpawn() && admitted.state === 'running') {
      void stopAgyTurn(runId);
    }

    const now = Date.now();
    await acknowledgeLocalAgyInput(entry.id, currentConvId, sessionId, userMessageId);
    await appendEvent(sessionId, {
      time: now,
      source: 'app',
      turnId,
      kind: 'user_message',
      messageId: userMessageId,
      inputId: entry.id,
      conversationId: currentConvId,
      authoredText: entry.text,
      message: toStoredText(entry.text),
      ...(requestedModel ? { model: requestedModel } : {}),
      reasoningEffort: requestedEffort
    });
    await appendEvent(sessionId, {
      time: now + 1,
      source: 'app',
      turnId,
      kind: 'turn_start'
    });
    turnStarted = true;
    changedHook?.();

    const result = await admitted.promise;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
      pendingDeltaText = null;
    }
    await rebindChain;
    if (result.conversationId) {
      const finalConv = toAgyConversationId(result.conversationId);
      if (finalConv !== currentConvId) {
        currentConvId = await rebindAgyConversationAtomically(sessionId, currentConvId, finalConv, lease);
      }
    }
    await streamSeqChain;

    // Record any completed tool steps not yet emitted via streaming callback.
    for (const step of result.toolSteps) {
      if (step.state === 'DONE' && !recordedToolSteps.has(step.stepIndex)) {
        recordedToolSteps.add(step.stepIndex);
        await appendEvent(sessionId, {
          time: Date.now(),
          source: 'app',
          turnId,
          kind: 'tool_call',
          call: buildToolCallRecord(runId, currentConvId, step)
        }).catch(() => undefined);
      }
    }

    const finalModel = result.confirmedPreset.model ?? requestedModel;
    if (finalModel) {
      await observeSessionModel(sessionId, currentConvId, finalModel, Date.now(), requestedEffort).catch(() => undefined);
    }

    if (result.response) {
      await appendEvent(sessionId, {
        time: Date.now(),
        source: 'app',
        turnId,
        kind: 'assistant_message',
        messageId: assistantMessageId,
        message: toStoredText(result.response, MAX_INLINE_TEXT, scrubText),
        state: 'final',
        final: true,
        ...(finalModel ? { model: finalModel, resolvedModel: finalModel } : {}),
        reasoningEffort: requestedEffort
      });
    }

    const isQuota = result.reason === 'quota_exhausted';
    if (!result.ok && result.reason !== 'stopped') {
      await appendEvent(sessionId, {
        time: Date.now(),
        source: 'app',
        turnId,
        kind: 'chat_error',
        message: toStoredText(result.error || `AGY turn failed (${result.reason ?? 'error'}).`, 2000, scrubText),
        recoverable: !isQuota && result.reason !== 'auth_required' && result.reason !== 'missing_binary',
        blocking: false,
        ...(isQuota ? { reason: 'agy_quota_exhausted' as const } : {})
      });
    }

    const outcome: TurnOutcome = result.ok
      ? 'completed'
      : result.reason === 'stopped'
        ? 'stopped'
        : 'failed';
    await appendEvent(sessionId, {
      time: Date.now(),
      source: 'app',
      turnId,
      kind: 'turn_end',
      outcome,
      ...(result.error && !result.ok ? { detail: redactSecretText(scrubText(result.error)).slice(0, 300) } : {})
    });
    logInfo(`agy-runner: session ${sessionId} turn ${outcome} in ${result.durationMs}ms (mode=${mode}, model=${finalModel ?? 'default'}, tools=${result.toolSteps.length})`);

    if (isQuota && quotaHook) {
      const exhaustedModel = finalModel ?? requestedModel;
      queueMicrotask(() => {
        try {
          quotaHook?.(sessionId, currentConvId, exhaustedModel);
        } catch { /* ignore */ }
      });
    }
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const message = redactSecretText(scrubText(rawMsg));
    logWarn(`agy-runner: unexpected error in session ${sessionId}: ${message}`);
    if (!turnStarted) {
      await failLocalAgyInput(entry.id, message).catch(() => undefined);
    } else {
      await appendEvent(sessionId, {
        time: Date.now(),
        source: 'app',
        turnId,
        kind: 'chat_error',
        message: toStoredText(message, 2000),
        recoverable: true,
        blocking: false
      }).catch(() => undefined);
      await appendEvent(sessionId, {
        time: Date.now(),
        source: 'app',
        turnId,
        kind: 'turn_end',
        outcome: 'failed',
        detail: message.slice(0, 300)
      }).catch(() => undefined);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (flushTimer) clearTimeout(flushTimer);
    if (activeBySession.get(sessionId)?.runId === runId) {
      activeBySession.delete(sessionId);
    }
    if (lease) {
      await lease.close().catch(() => undefined);
    }
    changedHook?.();
  }
}

export function resetAgySessionRunnerForTests(): void {
  activeBySession.clear();
  pendingHandoffs.clear();
  modeOverrides.clear();
}
