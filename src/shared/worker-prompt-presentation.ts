import type { SessionEvent, SessionSummary } from './session.js';
import { authoredUserMessageText, userPromptText } from './user-prompt.js';
import { connectorName } from './connector-names.js';
import { workerOpeningProtocol } from './worker-brief.js';

type UserMessage = Extract<SessionEvent, { kind: 'user_message' }>;
type WorkerSummary = Pick<SessionSummary, 'provider' | 'origin' | 'chatIds' | 'conversationId' | 'timelineTurns' | 'nativeQuestion' | 'userMessages'>;

export type WorkerPromptPresentation =
  | { kind: 'message'; text: string }
  | { kind: 'worker-assignment'; text: string; originalText: string; verifiedMessage: false };

/** Recognize the entire currently emitted worker bootstrap body, not a task
 * prefix or a free-form marker. See bridge.ts bootstrapText(); a changed wire
 * protocol fails closed here until it is explicitly supported. The connector
 * suffix is presentation history, not evidence of current connector authority. */
function matchesCompleteWorkerOpening(raw: string, brief: string, agent: string): boolean {
  const decoded = userPromptText(raw.trimStart()) ?? raw.trimStart().replace(/\r\n?/g, '\n');
  const task = brief.replace(/\r\n?/g, '\n');
  const prefix = `${task}\n\n(GemForge: you are ${agent}, a worker. Report to prime through the agents tool`;
  if (!decoded.startsWith(prefix)) return false;
  const end = decoded.indexOf(' — action=message', prefix.length);
  if (end < 0) return false;
  const hint = decoded.slice(prefix.length, end);
  if (hint) {
    const named = /^ of GemForge Core \(([^\r\n]+)\)$/.exec(hint);
    if (!named || hint !== ` of ${connectorName('core', named[1])}`) return false;
  }
  return [false, true].some(final => decoded === `${task}\n\n${workerOpeningProtocol(agent, hint, final)}`);
}

/** A legacy worker opening may retain only the clamped, collapsed setup preview.
 * The assignment is an independent fact from the app's worker-origin record;
 * do not claim that its bytes are the authored content of the observed row. */
export function workerPromptPresentation(event: UserMessage, summary: WorkerSummary | null | undefined): WorkerPromptPresentation {
  const ordinary: WorkerPromptPresentation = { kind: 'message', text: authoredUserMessageText(event) };
  const assignment = summary?.origin;
  const position = event.origin ?? event.seq;
  if (!summary || (summary.provider !== undefined && summary.provider !== 'chatgpt') ||
      assignment?.kind !== 'worker' || !assignment.agentId || !assignment.task.trim() ||
      event.source !== 'extension' || (event.agent !== undefined && event.agent !== assignment.agentId) ||
      !event.conversationId || event.conversationId !== summary.chatIds?.[0] ||
      !event.messageId || event.inputId || event.authoredText !== undefined ||
      event.replaces || event.automatic || event.mcpResult || event.scheduled) return ordinary;

  // A fixed row number isn't opening identity: activity can precede the first
  // question, the broker binding can land later, and the native root can have
  // its own id. Require an independent durable question anchor; never infer it
  // from the first row of a loaded/paginated transcript.
  const firstTurn = Object.values(summary.timelineTurns ?? {}).reduce<
    NonNullable<WorkerSummary['timelineTurns']>[string] | undefined
  >((first, turn) => !first || turn.origin < first.origin ? turn : first, undefined);
  if (firstTurn?.questionId !== event.messageId &&
      !(summary.userMessages === 1 && summary.nativeQuestion?.messageId === event.messageId &&
        summary.nativeQuestion.origin === position && !firstTurn?.questionId)) return ordinary;

  // The legacy damaged preview can be recognized without guessing its missing
  // suffix. For a complete frame, require the entire parsed body to match the
  // independently recorded brief and producer's worker protocol. Neither case
  // proves a native Send receipt; the original always remains inspectable.
  const raw = event.message.text, candidate = raw.trimStart();
  const header = /^\[\[(?:GF|COS)_CONTEXT:(\d{1,6})\]\](?:\r?\n)?(?=You are a coding agent working with the user through (?:GemForge|Chat On Steroids)\.)/.exec(candidate);
  const incomplete = !!header && Number(header[1]) > candidate.length - header[0].length;
  if (!incomplete && (event.message.truncated || !matchesCompleteWorkerOpening(raw, assignment.task, assignment.agentId))) return ordinary;
  return { kind: 'worker-assignment', text: assignment.task, originalText: raw, verifiedMessage: false };
}
