import { describe, expect, it } from 'vitest';
import { detectGeminiWorkerNoProgress, type GeminiRevivalReceiptForStatus } from '../src/main/gemini-worker-stall-status.js';
import type { AgentInfo, SessionEvent, SessionSummary } from '../src/shared/session.js';

const CONVERSATION = '22f18210a257c4a9';
const RUN = 'db20cb0e-3232-44f9-bc03-736b49a8c9d4';
const COMMIT_AT = 1_795_156_187_662;
const TURN = 'g-2wudtckrzukc-0-10';

const worker = (changes: Partial<AgentInfo> = {}): AgentInfo => ({
  id: 'worker-30', role: 'worker', provider: 'gemini', state: 'active',
  conversationId: CONVERSATION, runId: RUN, primeConversationId: '6affe7a1-d694-83ec-8b1f-f03d6981d61c',
  lastRevivalCommandId: 'd419cbd7638cfdf1', pending: 1, awaitingAck: 1,
  result: null, model: 'neon', reasoningEffort: 'high',
  ...changes
} as AgentInfo);

const receipt = (changes: Partial<GeminiRevivalReceiptForStatus> = {}): GeminiRevivalReceiptForStatus => ({
  id: 'd419cbd7638cfdf1', conversationId: CONVERSATION, completedAt: COMMIT_AT,
  outcome: 'committed', committed: true,
  geminiLease: { agent: 'worker-30', runId: RUN },
  ...changes
});

const session = (changes: Partial<SessionSummary> = {}): SessionSummary => ({
  id: '2026-11-20-7fef8a6a', conversationId: CONVERSATION,
  activeTurnId: TURN, lastTurnOutcome: 'interrupted',
  origin: { kind: 'worker', agentId: 'worker-30', fromSessionId: 'source-prime', task: 'read-only acceptance' },
  lastToolCallAt: COMMIT_AT - 60_000,
  ...changes
} as SessionSummary);

const event = (kind: SessionEvent['kind'], time: number, changes: Record<string, unknown> = {}) =>
  ({ kind, time, source: 'extension', turnId: TURN, ...changes } as SessionEvent);

const evidence = (): SessionEvent[] => [
  event('turn_start', COMMIT_AT - 4_000),
  event('chat_error', COMMIT_AT + 620_000, {
    recoverable: true,
    message: { text: 'No visible progress for ten minutes. The app could not confirm that this turn finished.', truncated: false, chars: 87 }
  }),
  event('progress', COMMIT_AT + 625_000, {
    message: { text: 'Reopened chat to recover an interrupted response.', truncated: false, chars: 49 }
  })
];

describe('Gemini worker no-progress status, pure read-only classification', () => {
  it('reports committed native revival with 10m no-progress and zero authenticated tools', () => {
    const alert = detectGeminiWorkerNoProgress(worker(), receipt(), session(), evidence());
    expect(alert).toMatchObject({
      code: 'gemini_native_no_progress_unacknowledged',
      worker_id: 'worker-30',
      conversation_id: CONVERSATION,
      command_id: 'd419cbd7638cfdf1',
      reported_at: COMMIT_AT + 620_000,
      native_send_committed: true,
      new_tool_calls: 0,
      no_replay: true
    });
    expect(alert?.explanation).toContain('Do not resend');
    expect(alert?.explanation).not.toMatch(/recovered|finished successfully/i);
  });

  it('never classifies queued browser custody or a foreign/mismatched lease as committed', () => {
    expect(detectGeminiWorkerNoProgress(worker(), receipt({ committed: false }), session(), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt({ outcome: 'terminal-failure' }), session(), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt({ conversationId: 'foreign' }), session(), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt({ geminiLease: { agent: 'worker-29', runId: RUN } }), session(), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt({ geminiLease: { agent: 'worker-30', runId: 'old-run' } }), session(), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker({ lastRevivalCommandId: 'different' }), receipt(), session(), evidence())).toBeNull();
  });

  it('does not warn on another turn, another session, missing recorder or a non-Gemini worker', () => {
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), null, evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session({ conversationId: 'foreign' }), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session({ origin: { kind: 'worker', agentId: 'worker-29', fromSessionId: 'x', task: 'unrelated' } }), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session({ activeTurnId: 'new-turn' }), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker({ provider: 'chatgpt' }), receipt(), session(), evidence())).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session(), evidence().filter(e => e.kind !== 'turn_start'))).toBeNull();
  });

  it('clears alert when tools, turn completion, ACK or result are known; never authorizes retry', () => {
    const events = evidence();
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session(), [...events, event('tool_call', COMMIT_AT + 1000)])).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session({ lastToolCallAt: COMMIT_AT + 1000 }), events)).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session(), [...events, event('turn_end', COMMIT_AT + 626_000, { outcome: 'completed' })])).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker({ pending: 0, awaitingAck: 0 }), receipt(), session(), events)).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker({ state: 'sleeping' }), receipt(), session(), events)).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker({ result: 'done' }), receipt(), session(), events)).toBeNull();
  });

  it('rejects stale error from a previous committed turn and missing exact no-progress evidence', () => {
    const events = evidence();
    const earlier = events.map(e => ({ ...e, time: e.time - 900_000 }));
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session(), earlier)).toBeNull();
    expect(detectGeminiWorkerNoProgress(worker(), receipt(), session(), [
      event('turn_start', COMMIT_AT - 4000),
      event('chat_error', COMMIT_AT + 620_000, { message: { text: 'Unknown error occurred.' } })
    ])).toBeNull();
  });
});
