import type { SessionEvent, SessionSummary } from '../shared/session.js';
import { connectorName } from '../shared/connector-names.js';
import { workerOpeningProtocol } from '../shared/worker-brief.js';

type UserRow = Extract<SessionEvent, { kind: 'user_message' }>;
const header = '## Local GemForge MCP tools (cos-mcp v1)';
const available = 'Available tools (JSON):';

// The worker producer (content.js withGeminiMcpBootstrap) can append the long
// protocol before the JSON array. A heading or an arbitrary JSON example alone
// is not a catalog. Unrecognised tails remain part of the ordinary message.
function workerCatalog(tail: string, lf: string): boolean {
  if (!tail) return true;
  const start = lf + lf + header + lf;
  if (!tail.startsWith(start)) return false;
  const split = tail.indexOf(available, start.length);
  if (split === -1) return false;
  const guide = tail.slice(start.length, split);
  if (guide && guide !== [
    'Use only the listed local tools when useful. Every request MUST have an explicit GemForge MCP protocol marker: either a `json` fenced code block with the literal top-level `"cos_mcp":true`, or a `cos-mcp` fenced block. Plain JSON, an unmarked code block, or prose mentioning a tool is NOT executed. After one complete marked tool request, CLOSE the fence and END your assistant response immediately. GemForge will deliver the real `cos-mcp-result` in a NEW user turn; do not wait inside the same response or claim success beforehand.',
    'Preferred request format (copy the marker literally):', '```json', '{"cos_mcp":true,"surface":"core","name":"tool_name","arguments":{}}', '```',
    'Alternative format:', '```cos-mcp', '{"surface":"core","name":"tool_name","arguments":{}}', '```',
    ''
  ].join(lf)) return false;
  try {
    const tools: unknown = JSON.parse(tail.slice(split + available.length));
    return Array.isArray(tools) && tools.length > 0 && tools.every(tool =>
      typeof tool?.surface === 'string' && !!tool.surface && typeof tool?.name === 'string' && !!tool.name);
  } catch { return false; }
}

/** Renderer only. The independent worker assignment is not a Send receipt.
 * Gemini may flatten every line, so never slice out a task by declared offset
 * or by searching for a heading inside a person's brief. Keep the whole capture. */
export function geminiWorkerOpening(event: UserRow, session: SessionSummary | null | undefined) {
  const owner = session?.origin;
  if (session?.provider !== 'gemini' || owner?.kind !== 'worker' || !owner.agentId || !owner.task.trim() ||
      event.source !== 'extension' || event.agent !== owner.agentId || !event.messageId ||
      !event.conversationId || event.conversationId !== session.chatIds[0] || event.conversationId !== session.conversationId ||
      event.inputId || event.inputDelivery || event.authoredText !== undefined || event.authoredAt !== undefined ||
      event.mcpResult || event.replaces || event.automatic || event.scheduled || event.via ||
      event.message.truncated || event.attachments?.length || event.assets?.length ||
      !event.message.text.startsWith('[[GF_CONTEXT:')) return null;

  // nativeQuestion is the latest row and often points to a tool result. Require
  // the unique first recorded turn, not whatever entry loaded first in the UI.
  const turns = Object.values(session.timelineTurns ?? {});
  const first = turns.reduce((n, t) => Math.min(n, t.origin), Infinity);
  const roots = turns.filter(t => t.origin === first);
  if (roots.length !== 1 || roots[0]?.questionId !== event.messageId) return null;

  const raw = event.message.text;
  const wire = raw.replace(/\r\n?/g, '\n');
  const lf = wire.includes('\n') ? '\n' : '';
  const frame = /^\[\[GF_CONTEXT:([1-9]\d{0,5})\]\]/.exec(wire);
  if (!frame || !wire.startsWith(lf + '# Gemini worker in GemForge' + lf +
      'You are a collaborating worker, not the prime.', frame[0].length)) return null;
  const bodyAt = frame[0].length + lf.length;
  const close = lf + '[[/GF_CONTEXT]]' + lf + lf;
  const end = lf ? bodyAt + Number(frame[1]) : wire.indexOf(close, bodyAt);
  // Lost line breaks make length verification impossible. Only show the
  // independently recorded brief when the remaining body agrees in full.
  if (end < bodyAt || end - bodyAt > Number(frame[1]) || !wire.startsWith(close, end)) return null;
  const task = owner.task.replace(/\r\n?|\n/g, lf);
  const at = end + close.length;
  if (!wire.startsWith(task + lf + lf, at)) return null;
  const body = wire.slice(at + task.length + 2 * lf.length);
  const hint = /^\(GemForge: you are [^,\r\n]+, a worker\. Report to prime through the agents tool of GemForge Core \(([^()\r\n]{1,32})\)/.exec(body);
  const protocol = workerOpeningProtocol(owner.agentId, hint ? ' of ' + connectorName('core', hint[1]) : '', false);
  if (!body.startsWith(protocol) || !workerCatalog(body.slice(protocol.length), lf)) return null;
  return { kind: 'worker-assignment' as const, text: owner.task, originalText: raw,
    label: 'Opening details · Show original' };
}
