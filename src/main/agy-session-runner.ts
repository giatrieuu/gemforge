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

import { createHash, randomUUID } from 'node:crypto';
import {
  AGY_PENDING_CONVERSATION_PREFIX,
  agyModelRequiredEffort,
  agyModelSupportsEffort,
  fromAgyConversationId,
  isAgyEffort,
  normalizeAgyEffort,
  normalizeAgyMode,
  toAgyConversationId,
  type AgyEffort,
  type AgyMode
} from '../shared/agy.js';
import type { StoredText, ToolCallRecord, TurnOutcome } from '../shared/session.js';
import { admitAgyTurn, stopAgyTurn, type AgyTrackedToolStep } from './agy.js';
import { openAgyWorkerLease, type AgyWorkerLeaseHandle } from './agy-worker-broker.js';
import { beginPrimeTransfer, cancelPrimeTransfer, commitPrimeTransfer, freezePrimeTransfer, thawPrimeTransfer } from './agents.js';
import { effectiveCapabilities, getConfig } from './config.js';
import { moveGoalObjective, moveGoalSwitch, retireGoalDraftsFor } from './goal.js';
import { logInfo, logWarn } from './logger.js';
import { redactSecretText } from './redaction.js';
import { getProviderContextAdapter, unifiedContextEngineEnabled } from './context-engine.js';
import { formatProjectMemoryPrompt, readProjectMemory } from './project-memory.js';
import { agyDualBrainVerifyDirective } from './session/gemini-prime-instructions.js';
import { PROJECT_LOCK_PROMPT_NOTE } from './session/prompt.js';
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
  rebindSession,
  upsertMessageEvent
} from './session/store.js';

const STREAM_FLUSH_MS = 1_200;
const MAX_INLINE_TEXT = 32_000;
const AGY_PRIME_TIMEOUT_MS = 600_000;
const WIN32_MAX_WIRE_PROMPT = 28_000;
const POSIX_MAX_WIRE_PROMPT = 63_500;
const TRUNCATE_MARKER = '[…earlier handoff truncated to fit CLI limit]\n\n';

/**
 * Keeps the `-p` argv prompt inside OS spawn limits (`CreateProcessW` 32,767 UTF-16 chars on Windows)
 * while preserving the user's current request and the freshest tail of any handoff / directives.
 */
export function clampAgyWirePrompt(
  prefixParts: readonly string[],
  userText: string,
  platform: NodeJS.Platform = process.platform
): string {
  const limit = platform === 'win32' ? WIN32_MAX_WIRE_PROMPT : POSIX_MAX_WIRE_PROMPT;
  const nonEmptyPrefix = prefixParts.filter(Boolean);
  const full = nonEmptyPrefix.length ? `${nonEmptyPrefix.join('\n\n')}\n\n${userText}` : userText;
  if (full.length <= limit) return full;
  if (userText.length >= limit) {
    let cut = limit;
    const code = userText.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    return userText.slice(0, cut);
  }
  const prefixAll = nonEmptyPrefix.join('\n\n');
  const budget = limit - userText.length - 2 - TRUNCATE_MARKER.length;
  if (budget <= 0 || !prefixAll) return userText;
  let start = Math.max(0, prefixAll.length - budget);
  const lead = prefixAll.charCodeAt(start);
  if (lead >= 0xdc00 && lead <= 0xdfff && start < prefixAll.length) start += 1;
  return `${TRUNCATE_MARKER}${prefixAll.slice(start)}\n\n${userText}`;
}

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

const MAX_DIRECTIVE_CACHE = 256;
const MAX_PENDING_HANDOFFS = 64;
const MAX_MODE_OVERRIDES = 64;
const activeBySession = new Map<string, ActiveAgySession>();
const pendingHandoffs = new Map<string, PendingAgyHandoff>();
const modeOverrides = new Map<string, AgyMode>();
const lastDeliveredDirectiveByConv = new Map<string, string>();
const lastDeliveredMemoryByConv = new Map<string, string>();
const deliveredBrokerNoteByConv = new Set<string>();
let quotaHook: QuotaExhaustedHook | null = null;
let changedHook: StateChangedHook | null = null;
let transcriptChangedHook: StateChangedHook | null = null;

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function rememberDirectiveHash(key: string, hash: string): void {
  setBoundedMap(lastDeliveredDirectiveByConv, key, hash, MAX_DIRECTIVE_CACHE);
}

function moveDirectiveCacheKey(sessionId: string, fromConvId: string, toConvId: string): void {
  const fromKey = `${sessionId}\0${fromConvId}`;
  const toKey = `${sessionId}\0${toConvId}`;
  const prevHash = lastDeliveredDirectiveByConv.get(fromKey);
  if (prevHash !== undefined) {
    lastDeliveredDirectiveByConv.delete(fromKey);
    rememberDirectiveHash(toKey, prevHash);
  }
  const prevMemHash = lastDeliveredMemoryByConv.get(fromKey);
  if (prevMemHash !== undefined) {
    lastDeliveredMemoryByConv.delete(fromKey);
    setBoundedMap(lastDeliveredMemoryByConv, toKey, prevMemHash, MAX_DIRECTIVE_CACHE);
  }
  if (deliveredBrokerNoteByConv.delete(fromKey)) {
    deliveredBrokerNoteByConv.add(toKey);
  }
}

export function setAgySessionHooks(hooks: {
  onQuotaExhausted?: QuotaExhaustedHook | null;
  onChanged?: StateChangedHook | null;
  onTranscriptChanged?: StateChangedHook | null;
}): void {
  if (hooks.onQuotaExhausted !== undefined) quotaHook = hooks.onQuotaExhausted;
  if (hooks.onChanged !== undefined) changedHook = hooks.onChanged;
  if (hooks.onTranscriptChanged !== undefined) transcriptChangedHook = hooks.onTranscriptChanged;
}

export function activeAgyTurnId(sessionId: string): string | null {
  return activeBySession.get(sessionId)?.turnId ?? null;
}

export function isAgySessionRunning(sessionId: string): boolean {
  return activeBySession.has(sessionId);
}

/** Saves a local-history handoff brief to prepend on the next user turn when rotating with `autoResume: false`. */
export function queuePendingAgyHandoff(sessionId: string, handoffId: string, text: string): void {
  setBoundedMap(pendingHandoffs, sessionId, { handoffId, text }, MAX_PENDING_HANDOFFS);
}

export function clearPendingAgyHandoff(sessionId: string): void {
  pendingHandoffs.delete(sessionId);
}

/** Optional one-shot mode override for an input id (e.g. set during Prime rotation). */
export function setAgyInputModeOverride(inputId: string, mode: AgyMode): void {
  setBoundedMap(modeOverrides, inputId, mode, MAX_MODE_OVERRIDES);
}

/** Clears an unused mode override when AGY resume dispatch fails before execution. */
export function clearAgyInputModeOverride(inputId: string): void {
  modeOverrides.delete(inputId);
}

/** Clears both one-shot handoff and mode-override entries when a session is discarded. */
export function clearAgySessionPendingState(sessionId: string, inputId?: string): void {
  pendingHandoffs.delete(sessionId);
  if (inputId) modeOverrides.delete(inputId);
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
    moveDirectiveCacheKey(sessionId, fromConvId, toConvId);
    const active = activeBySession.get(sessionId);
    if (active && active.conversationId === fromConvId) {
      active.conversationId = toConvId;
    }
    changedHook?.();
    return toConvId;
  };
  return lease ? lease.withConversationLock(run) : run();
}

function agyToolKind(name: string): ToolCallRecord['summary']['kind'] {
  const n = name.toLowerCase();
  if (/(read|view|open|cat|list|stat)/.test(n)) return 'read';
  if (/(edit|replace|patch|update)/.test(n)) return 'edit';
  if (/(write|create|mkdir)/.test(n)) return 'create';
  if (/(delete|remove|rm)/.test(n)) return 'delete';
  if (/(move|rename)/.test(n)) return 'move';
  if (/(search|grep|find|glob)/.test(n)) return 'search';
  if (/(run|exec|command|shell|bash|terminal)/.test(n)) return 'run';
  if (/(agent|subagent|worker|swarm)/.test(n)) return 'agent';
  if (/(web|browser|fetch|url)/.test(n)) return 'browse';
  return 'other';
}

function toolStepKey(step: AgyTrackedToolStep): string {
  return `${step.attempt ?? 0}:${step.stepIndex}`;
}

function buildToolCallRecord(
  runId: string,
  conversationId: string,
  step: AgyTrackedToolStep,
  scrub?: (text: string) => string
): ToolCallRecord {
  const durationMs = step.durationSeconds !== null ? Math.max(0, Math.round(step.durationSeconds * 1000)) : 0;
  const outcome = step.hasError ? 'tool_execution_error' : 'ok';
  const safeDetail = step.detail ? toStoredText(step.detail, 160, scrub).text : '';
  const attemptSuffix = (step.attempt ?? 0) > 0 ? `-r${step.attempt}` : '';
  return {
    callId: `agy-${runId.slice(0, 12)}-${step.stepIndex}${attemptSuffix}`,
    tool: `agy:${step.name}`,
    requestId: runId,
    conversationId,
    attribution: 'request_id',
    attributionMethod: 'request_id',
    args: toStoredText(safeDetail ? JSON.stringify({ target: safeDetail }) : '{}', 512, scrub),
    result: toStoredText(step.hasError ? 'AGY tool reported an error.' : 'Completed in AGY CLI.', 512),
    outcome,
    durationMs,
    summary: {
      kind: agyToolKind(step.name),
      tone: step.hasError ? 'warn' : 'good',
      title: step.hasError ? `AGY ${step.name} failed` : `AGY ${step.name}`,
      ...(safeDetail ? { detail: safeDetail } : {})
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

  if (!existing || claimed.opening) {
    existing = await getSession(sessionId);
  }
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
  const pinnedEffort = agyModelRequiredEffort(requestedModel);
  const requestedEffort: AgyEffort = isAgyEffort(entry.reasoningEffort)
    ? entry.reasoningEffort
    : pinnedEffort === 'high' || pinnedEffort === 'xhigh'
      ? pinnedEffort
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
  const recordedToolSteps = new Set<string>();
  let releaseTurnStartGate!: () => void;
  const turnStartGate = new Promise<void>(resolve => { releaseTurnStartGate = resolve; });
  let streamSeqChain = turnStartGate;
  let turnStarted = false;
  const notifyTranscript = () => { (transcriptChangedHook ?? changedHook)?.(); };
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
        if (!turnStarted) return;
        await upsertMessageEvent(sessionId, {
          time: Date.now(),
          source: 'app',
          turnId,
          kind: 'assistant_message',
          messageId: assistantMessageId,
          message: toStoredText(snapshot, MAX_INLINE_TEXT, scrubText),
          state: 'streaming',
          final: false
        }).catch(() => undefined);
        notifyTranscript();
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

    // Build prompt delivered to `agy`: prepend any pending local-history handoff brief once,
    // attach the worker-broker note the first time this conversation gets a lease (including
    // mid-session `plan` -> `auto` switches), and inject Dual-Brain / Project Lock directives
    // whenever enabled or changed mid-session.
    const parts: string[] = [];
    const pendingHandoff = pendingHandoffs.get(sessionId);
    if (pendingHandoff) {
      pendingHandoffs.delete(sessionId);
      parts.push(pendingHandoff.text);
    }
    const convKeyAtStart = `${sessionId}\0${currentConvId}`;
    const shouldIncludeBrokerNote = Boolean(lease && (!resumeRawConvId || !deliveredBrokerNoteByConv.has(convKeyAtStart)));
    if (lease && shouldIncludeBrokerNote) {
      parts.push(lease.promptNote);
    }
    const directiveParts: string[] = [];
    const dualBrain = agyDualBrainVerifyDirective({
      capabilities: effectiveCapabilities(cfg),
      multiAgentEnabled: cfg.multiAgent.enabled === true,
      dualBrainVerify: cfg.ui.dualBrainVerify === true,
      mode,
      helperPath: lease?.helperPath ?? null
    });
    if (dualBrain) directiveParts.push(dualBrain);
    if (cfg.ui.projectLock === true) directiveParts.push(PROJECT_LOCK_PROMPT_NOTE);
    const directiveText = directiveParts.join('\n\n');
    const directiveHash = directiveText
      ? createHash('sha256').update(directiveText, 'utf8').digest('hex')
      : null;
    if (directiveHash && lastDeliveredDirectiveByConv.get(convKeyAtStart) !== directiveHash) {
      parts.push(directiveText);
    }
    // Shared Project Knowledge (/memory/MEMORY.md) for AGY Prime when Unified Context Engine is ON
    // (hash-deduplicated per conversation so unchanged project memory is injected once).
    let projectMemoryHash: string | null = null;
    if (unifiedContextEngineEnabled(cfg) && effectiveProjectId && effectiveCapabilities(cfg).read) {
      const memoryShadowed = cfg.roots.some(root => root.name.toLowerCase() === 'memory');
      if (!memoryShadowed) {
        const mem = await readProjectMemory(effectiveProjectId).catch(() => null);
        if (mem && mem.updatedAt !== null && mem.content.trim()) {
          const agyAdapter = getProviderContextAdapter('agy', 'prime');
          const memBlock = formatProjectMemoryPrompt(
            mem.content.slice(0, agyAdapter.projectMemoryPromptMaxChars),
            true
          );
          projectMemoryHash = createHash('sha256').update(memBlock, 'utf8').digest('hex');
          if (lastDeliveredMemoryByConv.get(convKeyAtStart) !== projectMemoryHash) {
            parts.push(memBlock);
          }
        }
      }
    }
    const wirePrompt = clampAgyWirePrompt(parts, entry.text);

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
              const observedEffort = agyModelSupportsEffort(observedModel) ? requestedEffort : undefined;
              rebindChain = rebindChain.then(async () => {
                await observeSessionModel(sessionId, currentConvId, observedModel, Date.now(), observedEffort).catch(() => undefined);
              });
            }
          },
          onTextDelta(_delta, accumulated) {
            scheduleAssistantFlush(accumulated);
          },
          onToolStep(step) {
            const key = toolStepKey(step);
            if (step.state !== 'DONE' || recordedToolSteps.has(key)) return;
            recordedToolSteps.add(key);
            streamSeqChain = streamSeqChain.then(async () => {
              if (!turnStarted) return;
              await appendEvent(sessionId, {
                time: Date.now(),
                source: 'app',
                turnId,
                kind: 'tool_call',
                call: buildToolCallRecord(runId, currentConvId, step, scrubText)
              }).catch(() => undefined);
              notifyTranscript();
            });
          }
        }
      }
    );

    // Preflight refusal or preflight stop before spawn (e.g. disabled, missing_binary, auth_required, project_lock_active, preset_unconfirmed, stopped).
    if (!admitted.replayed && (admitted.state === 'failed' || admitted.state === 'stopped') && admitted.result) {
      const reasonText = scrubText(admitted.result.error || `AGY could not start (${admitted.result.reason ?? 'error'}).`);
      await failLocalAgyInput(entry.id, reasonText);
      if (pendingHandoff) setBoundedMap(pendingHandoffs, sessionId, pendingHandoff, MAX_PENDING_HANDOFFS);
      changedHook?.();
      return;
    }
    if (stoppedBeforeSpawn() && admitted.state === 'running') {
      void stopAgyTurn(runId);
    }

    const now = Date.now();
    await acknowledgeLocalAgyInput(entry.id, currentConvId, sessionId, userMessageId);
    const activeConvKey = `${sessionId}\0${currentConvId}`;
    if (shouldIncludeBrokerNote) {
      if (deliveredBrokerNoteByConv.size >= MAX_DIRECTIVE_CACHE) {
        const oldest = deliveredBrokerNoteByConv.values().next().value;
        if (oldest !== undefined) deliveredBrokerNoteByConv.delete(oldest);
      }
      deliveredBrokerNoteByConv.add(activeConvKey);
    }
    if (directiveHash) {
      rememberDirectiveHash(activeConvKey, directiveHash);
    } else {
      lastDeliveredDirectiveByConv.delete(activeConvKey);
      lastDeliveredDirectiveByConv.delete(convKeyAtStart);
    }
    if (projectMemoryHash) {
      setBoundedMap(lastDeliveredMemoryByConv, activeConvKey, projectMemoryHash, MAX_DIRECTIVE_CACHE);
    }
    // Persist canonical user_message BEFORE turn_start (and without `turnId`, which marks
    // mid-turn injected messages in chronology.ts). When `acknowledgeLocalAgyInput`'s async
    // `recordDeliveredInput` listener later runs `upsertMessageEvent` for the same
    // `userMessageId`, it updates this shard in place preserving `origin < turn_start.seq`.
    const includeUserEffort = agyModelSupportsEffort(requestedModel);
    await upsertMessageEvent(sessionId, {
      time: now,
      source: 'app',
      kind: 'user_message',
      messageId: userMessageId,
      inputId: entry.id,
      inputDelivery: 'confirmed',
      conversationId: currentConvId,
      authoredText: entry.text,
      message: toStoredText(entry.text),
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(includeUserEffort ? { reasoningEffort: requestedEffort } : {})
    });
    await appendEvent(sessionId, {
      time: now + 1,
      source: 'app',
      turnId,
      kind: 'turn_start'
    });
    turnStarted = true;
    releaseTurnStartGate();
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
      const key = toolStepKey(step as AgyTrackedToolStep);
      if (step.state === 'DONE' && !recordedToolSteps.has(key)) {
        recordedToolSteps.add(key);
        await appendEvent(sessionId, {
          time: Date.now(),
          source: 'app',
          turnId,
          kind: 'tool_call',
          call: buildToolCallRecord(runId, currentConvId, step as AgyTrackedToolStep, scrubText)
        }).catch(() => undefined);
      }
    }

    const finalModel = result.confirmedPreset.model ?? requestedModel;
    const includeFinalEffort = agyModelSupportsEffort(finalModel);
    if (finalModel) {
      await observeSessionModel(sessionId, currentConvId, finalModel, Date.now(), includeFinalEffort ? requestedEffort : undefined).catch(() => undefined);
    }

    if (result.response) {
      await upsertMessageEvent(sessionId, {
        time: Date.now(),
        source: 'app',
        turnId,
        kind: 'assistant_message',
        messageId: assistantMessageId,
        message: toStoredText(result.response, MAX_INLINE_TEXT, scrubText),
        state: 'final',
        final: true,
        ...(finalModel ? { model: finalModel, resolvedModel: finalModel } : {}),
        ...(includeFinalEffort ? { reasoningEffort: requestedEffort } : {})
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
        recoverable: !isQuota &&
          result.reason !== 'auth_required' &&
          result.reason !== 'missing_binary' &&
          result.reason !== 'preset_unconfirmed' &&
          result.reason !== 'permission_denied',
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
    releaseTurnStartGate();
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
  lastDeliveredDirectiveByConv.clear();
  deliveredBrokerNoteByConv.clear();
}
