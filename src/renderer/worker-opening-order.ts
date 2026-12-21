import { positionOf } from '../shared/chronology.js';
import type { SessionEvent, SessionSummary } from '../shared/session.js';
import { workerPromptPresentation } from '../shared/worker-prompt-presentation.js';

/**
 * GPT can publish the first detached worker user row only after tools start.
 * Its own position then sorts after the entire earlier anchored turn, even
 * after the final. Move the one identified assignment in the *display list*
 * only. Never modify a row, claim a turn, change the cursor or infer a reply.
 */
export function workerOpeningOrder(source: SessionEvent[], session: SessionSummary | null | undefined): SessionEvent[] {
  const origin = session?.origin;
  if (!session || session.provider !== 'chatgpt' || origin?.kind !== 'worker' || !origin.agentId ||
      session.userMessages !== 1 || !session.conversationId || session.chatIds?.length !== 1 ||
      session.chatIds[0] !== session.conversationId) return source;
  const native = session.nativeQuestion;
  const turns = Object.entries(session.timelineTurns ?? {});
  if (!native?.messageId || turns.length !== 1) return source;
  const [id, turn] = turns[0]!;
  if (!id || turn.responseTurnId || turn.continued || (turn.questionId && turn.questionId !== native.messageId) ||
      !Number.isSafeInteger(native.origin) || !Number.isSafeInteger(turn.origin) || turn.origin < 1 ||
      native.origin <= turn.origin || (turn.endOrigin !== undefined && native.origin >= turn.endOrigin)) return source;

  const questions = source.filter(row => row.kind === 'user_message');
  const question = questions[0];
  if (questions.length !== 1 || !question || question.agent !== origin.agentId ||
      question.messageId !== native.messageId || positionOf(question) !== native.origin ||
      question.turnId || question.turnOrigin !== null || question.message.truncated ||
      workerPromptPresentation(question, session).kind !== 'worker-assignment') return source;

  const starts = source.filter(row => row.kind === 'turn_start');
  const start = starts[0];
  if (starts.length !== 1 || !start || start.source !== 'extension' || start.turnId !== id ||
      positionOf(start) !== turn.origin || start.turnOrigin !== turn.origin) return source;
  const before = source.indexOf(start) + 1, at = source.indexOf(question);
  if (at <= before) return source;
  // Stay inside that exact projected turn. Never move past another chat,
  // an unowned row, a second opening or a different worker's activity.
  for (let i = before; i < at; i++) {
    const row = source[i]!;
    if (row.turnOrigin !== turn.origin || (row.turnId && row.turnId !== id)) return source;
    if (row.kind === 'agent_message') {
      if (row.from !== origin.agentId && row.to !== origin.agentId) return source;
    } else if (row.agent && row.agent !== origin.agentId) return source;
    if (row.kind === 'tool_call' && row.call.conversationId && row.call.conversationId !== session.conversationId) return source;
    if (!['agent_message', 'tool_call', 'page_tool', 'assistant_message', 'progress', 'turn_end'].includes(row.kind)) return source;
  }
  return [...source.slice(0, before), question, ...source.slice(before, at), ...source.slice(at + 1)];
}
