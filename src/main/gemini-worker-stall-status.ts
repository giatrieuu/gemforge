/**
 * Read-only status evidence for a committed Gemini Web worker revival which stopped producing
 * visible progress. This module NEVER grants command, Send, MCP, ACK or worker-lifecycle authority.
 *
 * Ordinary `agents.status` used to show an affected worker as simply `active`, prompting a prime
 * to wait indefinitely or send the same task again. Cross-check the existing broker incarnation,
 * its durable native receipt and the exact owned session instead. No additional durable ledger,
 * browser command or retry is created just for a diagnosis.
 */
import type { AgentInfo, SessionEvent, SessionSummary } from '../shared/session.js';
import { readDurable } from './durable.js';
import { findSessionByConversation, readRecentEvents } from './session/store.js';

export interface GeminiRevivalReceiptForStatus {
  id: string;
  conversationId: string | null;
  completedAt: number;
  outcome: string;
  committed: boolean;
  geminiLease?: { agent: string; runId: string };
}

interface GeminiCommandSnapshotForStatus {
  receipts?: GeminiRevivalReceiptForStatus[];
}

export interface GeminiWorkerNoProgressStatus {
  code: 'gemini_native_no_progress_unacknowledged';
  worker_id: string;
  conversation_id: string;
  command_id: string;
  reported_at: number;
  native_send_committed: true;
  new_tool_calls: 0;
  no_replay: true;
  explanation: string;
}

/**
 * Pure, fail-closed decision. A real native Send is NOT proof of E2E success, and a stale
 * chat_error from the previous task must not be attached to the new worker assignment.
 */
export function detectGeminiWorkerNoProgress(
  worker: AgentInfo,
  receipt: GeminiRevivalReceiptForStatus | null,
  session: SessionSummary | null,
  events: readonly SessionEvent[]
): GeminiWorkerNoProgressStatus | null {
  if (worker.role !== 'worker' || worker.provider !== 'gemini' ||
      !['active', 'detached'].includes(worker.state) ||
      worker.pending !== 1 || worker.awaitingAck !== 1 || worker.result !== null ||
      !worker.id || !worker.runId || !worker.conversationId || !worker.lastRevivalCommandId) return null;
  if (!receipt || receipt.id !== worker.lastRevivalCommandId ||
      receipt.outcome !== 'committed' || receipt.committed !== true ||
      receipt.conversationId !== worker.conversationId ||
      !Number.isFinite(receipt.completedAt) || receipt.completedAt <= 0 ||
      receipt.geminiLease?.agent !== worker.id || receipt.geminiLease?.runId !== worker.runId) return null;
  if (!session || session.conversationId !== worker.conversationId ||
      session.origin?.kind !== 'worker' || session.origin.agentId !== worker.id ||
      !session.activeTurnId ||
      (typeof session.lastToolCallAt === 'number' && session.lastToolCallAt >= receipt.completedAt)) return null;

  const currentTurnId = session.activeTurnId;
  // Gemini's native user turn usually starts just before its Send receipt is committed. Keep
  // a short bounded pre-receipt look-back; a historical error must never identify a new task.
  const started = events.some(event => event.kind === 'turn_start' && event.turnId === currentTurnId &&
    event.time >= receipt.completedAt - 120_000 && event.time <= receipt.completedAt);
  if (!started) return null;

  const afterSend = events.filter(event => event.time >= receipt.completedAt);
  // Any new tool call or terminal turn invalidates a no-progress diagnosis, even if the later
  // report has not yet been delivered to Prime. Never infer E2E completion from status alone.
  if (afterSend.some(event => event.kind === 'tool_call' ||
      (event.kind === 'turn_end' && event.turnId === currentTurnId) ||
      event.kind === 'user_message')) return null;
  const error = [...afterSend].reverse().find(event => event.kind === 'chat_error' &&
    event.turnId === currentTurnId &&
    /^No visible progress for ten minutes\./.test(event.message.text));
  if (!error) return null;
  return {
    code: 'gemini_native_no_progress_unacknowledged',
    worker_id: worker.id,
    conversation_id: worker.conversationId,
    command_id: receipt.id,
    reported_at: error.time,
    native_send_committed: true,
    new_tool_calls: 0,
    no_replay: true,
    explanation:
      'Gemini native Send is committed and its latest turn recorded ten minutes without visible progress. ' +
      'No authenticated new tool call or worker ACK is established. This task is unresolved. ' +
      'Do not resend, Retry, Continue, regenerate, manually ACK, or wake this worker for different work. ' +
      'Inspect its exact conversation and durable receipts read-only.'
  };
}

/**
 * Called only inside caller-scoped, already authenticated `agents.status`. Reads one small
 * durable receipt snapshot for at most eight active Gemini workers and bounded session tails.
 * Missing, ambiguous or stale proof produces no alarm rather than a guessed status.
 */
export async function geminiWorkerNoProgressForStatus(agents: readonly AgentInfo[]): Promise<GeminiWorkerNoProgressStatus[]> {
  const eligible = agents.filter(agent => agent.role === 'worker' && agent.provider === 'gemini' &&
    (agent.state === 'active' || agent.state === 'detached') &&
    agent.pending === 1 && agent.awaitingAck === 1 && !agent.result &&
    Boolean(agent.lastRevivalCommandId && agent.conversationId && agent.runId)).slice(0, 8);
  if (!eligible.length) return [];
  let snapshot: GeminiCommandSnapshotForStatus | null;
  try { snapshot = await readDurable<GeminiCommandSnapshotForStatus>('bridge-commands'); }
  catch { return []; }
  if (!Array.isArray(snapshot?.receipts)) return [];
  const alerts = await Promise.all(eligible.map(async worker => {
    try {
      const matches = snapshot.receipts!.filter(item => item.id === worker.lastRevivalCommandId);
      if (matches.length !== 1) return null;
      const receipt = matches[0]!;
      const session = await findSessionByConversation(worker.conversationId!, { requireUnique: true });
      if (!session) return null;
      const events = await readRecentEvents(session.id, 128, {
        kinds: ['turn_start', 'turn_end', 'chat_error', 'tool_call', 'user_message'],
        after: receipt.completedAt - 120_000
      });
      return detectGeminiWorkerNoProgress(worker, receipt, session, events);
    } catch { return null; }
  }));
  return alerts.filter((entry): entry is GeminiWorkerNoProgressStatus => entry !== null);
}
