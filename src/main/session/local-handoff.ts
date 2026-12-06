/**
 * Local-history Compact & Resume brief, synthesized from the durable session store.
 *
 * Ordinary Compact & Resume asks the source chat to write its own brief. That is impossible
 * when the source provider tab is the thing that failed — a Gemini Ultra/Pro account that hit
 * its quota cannot answer one more turn. GemForge already owns the whole session locally
 * (user prompts, final answers, tool outcomes, edits, worker messages and the saved plan), so
 * the brief is built deterministically from that record instead and persisted through the
 * same `prepareHandoff` writer as every other brief. One store, one writer: this module only
 * shapes the text; the handoff id, plan snapshot, open user steps and budget remain owned by
 * `handoff.ts`.
 *
 * Nothing here reads tool arguments or raw results: the recorder already redacted the
 * one-line activity summaries used below, and they say what happened without replaying
 * command output into a new provider account.
 */

import type { AgentPlan } from '../../shared/agent-plan.js';
import { continuationMarkerOf, normalizedToolOutcome, type Handoff, type SessionEvent, type StoredText } from '../../shared/session.js';
import { isInternalMcpResultMessage, MAX_CHATGPT_MESSAGE_CHARS, userPromptText } from '../../shared/user-prompt.js';
import { geminiLocalBriefBudget, prepareHandoff } from './handoff.js';
import { getSession, readEvents, readOverflowText, readRecentEvents, readSessionPlan } from './store.js';
import { listValidToolDocumentReferences, recordedLongTextFromEvents } from './input-history.js';
import { effectiveCapabilities, getConfig } from '../config.js';
import { swarmStateForCaller } from '../agents.js';
import { repositoryContext, runGit } from '../project-git.js';
import { redactSecretText } from '../redaction.js';

export type LocalHandoffReason = 'quota_failover' | 'manual' | 'auto_compaction';

export interface LocalHandoffOptions {
  reason?: LocalHandoffReason;
  /** Bound for the synthesized brief itself. The saved plan and open user steps follow it. */
  maxChars?: number;
  /** Include a bounded live `git status --short` snapshot when the session has a readable local Git project. Defaults to `true`. */
  includeGitStatus?: boolean;
  /**
   * The Compact & Resume transaction this brief is written for. `continuation.ts` passes it from
   * inside its single-flight capture so the one handoff file carries the replacement framing and
   * provenance of that transaction; the brief is never written twice.
   */
  continuation?: { token: string; sourceConversationId: string | null; sourceTurnId: string | null };
}

export interface LocalHandoffResult {
  handoffId: string;
  /** The exact persisted handoff text (brief plus the plan/user-step notices `prepareHandoff` froze). */
  summary: string;
  title: string;
  turnCount: number;
  handoff: Handoff;
}

export const DEFAULT_LOCAL_HANDOFF_CHARS = 24_000;
/** Below this the brief cannot carry its framing plus any evidence. */
const MIN_LOCAL_HANDOFF_CHARS = 1_500;
/** Leaves room for the resume framing, plan and user-step notices inside one message. */
const MAX_LOCAL_HANDOFF_CHARS = MAX_CHATGPT_MESSAGE_CHARS - 16_000;
const RECENT_ASSISTANT_MESSAGES = 40;
const RECENT_TOOL_CALLS = 300;
const RECENT_AGENT_MESSAGES = 40;
const GIT_STATUS_TIMEOUT_MS = 1_500;
const GIT_STATUS_MAX_BYTES = 64 * 1024;
const GIT_STATUS_MAX_LINES = 40;
const GIT_STATUS_MAX_CHARS = 1_200;
const GIT_STATUS_BUDGET_SHARE = 0.08;

type UserMessage = Extract<SessionEvent, { kind: 'user_message' }>;
type AssistantMessage = Extract<SessionEvent, { kind: 'assistant_message' }>;
type ToolCall = Extract<SessionEvent, { kind: 'tool_call' }>;
type AgentMessage = Extract<SessionEvent, { kind: 'agent_message' }>;

/** Section weights of the evidence budget; they sum to 1. */
const WEIGHTS = { goal: 0.2, requests: 0.12, plan: 0.04, files: 0.1, tools: 0.17, agents: 0.09, conclusions: 0.28 } as const;
type WeightedSection = keyof typeof WEIGHTS;
const WEIGHT_ORDER: readonly WeightedSection[] = (Object.keys(WEIGHTS) as WeightedSection[]).sort(
  (a, b) => WEIGHTS[b] - WEIGHTS[a] || a.localeCompare(b)
);

/** Proportional water-filling over active sections (`needs[k] > 0`), capped at each section's natural length. */
function waterFill(needs: Record<WeightedSection, number>, budget: number): Record<WeightedSection, number> {
  const alloc: Record<WeightedSection, number> = {
    goal: 0, requests: 0, plan: 0, files: 0, tools: 0, agents: 0, conclusions: 0
  };
  let pool = Math.max(0, Math.floor(budget));
  while (pool > 0) {
    const unsatisfied = WEIGHT_ORDER.filter(key => alloc[key] < needs[key]);
    if (!unsatisfied.length) break;
    const totalWeight = unsatisfied.reduce((sum, key) => sum + WEIGHTS[key], 0);
    let granted = 0;
    for (const key of unsatisfied) {
      const share = Math.floor((pool * WEIGHTS[key]) / totalWeight);
      if (share <= 0) continue;
      const add = Math.min(share, needs[key] - alloc[key], pool - granted);
      alloc[key] += add;
      granted += add;
    }
    pool -= granted;
    if (granted === 0) {
      for (const key of unsatisfied) {
        if (pool <= 0) break;
        if (alloc[key] < needs[key]) {
          alloc[key] += 1;
          pool -= 1;
        }
      }
    }
  }
  return alloc;
}

function isUnsafeGitPath(segment: string): boolean {
  const clean = segment.trim().replace(/^"|"$/g, '');
  if (!clean || clean.startsWith('/') || clean.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(clean)) return true;
  return clean.split(/[\\/]/).some(part => part === '..');
}

async function readGitStatusLines(projectId: string | null | undefined, includeGitStatus: boolean | undefined): Promise<string[]> {
  if (includeGitStatus === false || !projectId || !effectiveCapabilities(getConfig()).read) return [];
  try {
    const deadline = Date.now() + GIT_STATUS_TIMEOUT_MS;
    const ctx = await repositoryContext(projectId, { timeoutMs: GIT_STATUS_TIMEOUT_MS });
    if (!ctx) return [];
    const remaining = deadline - Date.now();
    if (remaining <= 0) return [];
    const result = await runGit(
      ctx.projectReal,
      ['-c', 'core.quotepath=false', 'status', '--short', '--untracked-files=normal', '--', '.'],
      GIT_STATUS_MAX_BYTES,
      { timeoutMs: remaining }
    );
    if (result.code !== 0) return [];
    const caseInsensitive = process.platform === 'win32';
    const normalizeCase = (value: string) => (caseInsensitive ? value.toLowerCase() : value);
    const forbidden = [ctx.projectReal, ctx.root, ctx.projectReal.replaceAll('\\', '/'), ctx.root.replaceAll('\\', '/')]
      .filter(Boolean)
      .map(normalizeCase);
    const lines: string[] = [];
    for (const rawLine of result.stdout.toString('utf8').replaceAll('\r', '').split('\n')) {
      const line = rawLine.trimEnd();
      if (line.length < 4) continue;
      if (line.slice(3).split(' -> ').some(isUnsafeGitPath)) continue;
      const comparable = normalizeCase(line);
      if (forbidden.some(prefix => comparable.includes(prefix))) continue;
      lines.push(redactSecretText(line));
    }
    return lines;
  } catch {
    return [];
  }
}

function formatGitStatus(rawLines: readonly string[], maxChars: number): string {
  if (!rawLines.length || maxChars <= 0) return '';
  const head = rawLines.slice(0, GIT_STATUS_MAX_LINES);
  const kept: string[] = [];
  let used = 0;
  for (let index = 0; index < head.length; index++) {
    const line = head[index]!;
    const remaining = rawLines.length - (index + 1);
    const footer = remaining > 0 ? `\n- (${remaining} more paths omitted)` : '';
    const nextLen = (kept.length ? used + 1 : 0) + line.length;
    if (nextLen + footer.length > maxChars) break;
    kept.push(line);
    used = nextLen;
  }
  if (!kept.length) return clip(head[0]!, maxChars);
  const omittedCount = rawLines.length - kept.length;
  return omittedCount > 0 ? `${kept.join('\n')}\n- (${omittedCount} more paths omitted)` : kept.join('\n');
}

const position = (event: SessionEvent): number =>
  'origin' in event && typeof event.origin === 'number' ? event.origin : event.seq;

/** Chronological, one row per canonical message (its latest revision). */
function canonical<T extends SessionEvent>(events: readonly T[], key: (event: T) => string | undefined): T[] {
  const latest = new Map<string, T>();
  for (const event of events) {
    const id = key(event) ?? `seq:${position(event)}`;
    const previous = latest.get(id);
    if (!previous || event.seq >= previous.seq) latest.set(id, event);
  }
  return [...latest.values()].sort((a, b) => position(a) - position(b) || a.seq - b.seq);
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** A surrogate-safe prefix with an explicit omission count, never longer than `max`. */
function clip(text: string, max: number): string {
  const value = text.trim();
  if (value.length <= max) return value;
  if (max <= 0) return '';
  const notice = (cut: number) => ` […${cut} chars omitted]`;
  let keep = Math.max(0, max - notice(value.length).length);
  if (keep > 0 && /[\uD800-\uDBFF]/.test(value[keep - 1]!)) keep--;
  return (value.slice(0, keep).trimEnd() + notice(value.length - keep)).slice(0, max);
}

/** Newest-first admission under `max`, presented oldest-first with an omission line. */
function boundedList(lines: readonly string[], max: number, noun: string): string {
  if (!lines.length || max <= 0) return '';
  const all = lines.join('\n');
  if (all.length <= max) return all;
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    const omittedReserve = index > 0 ? `- (${index} earlier ${noun} omitted)\n`.length : 0;
    const line = lines[index]!;
    const nextUsed = (kept.length ? used + 1 : 0) + line.length;
    if (nextUsed + omittedReserve > max) break;
    kept.unshift(line);
    used = nextUsed;
  }
  const omitted = lines.length - kept.length;
  if (!kept.length) return clip(lines[lines.length - 1]!, max);
  return (omitted ? `- (${omitted} earlier ${noun} omitted)\n` : '') + kept.join('\n');
}

async function fullText(sessionId: string, stored: StoredText, max: number): Promise<string> {
  // Only spill back from the overflow asset when the inline cap actually hid text we have room for.
  if (stored.truncated && stored.assetId && stored.text.length < max) {
    const whole = await readOverflowText(sessionId, stored.assetId).catch(() => null);
    if (whole) return whole;
  }
  return stored.text;
}

function authoredText(event: UserMessage, text: string): string {
  const prompt = event.authoredText ?? (event.inputId ? userPromptText(text) : null) ?? text;
  const marker = continuationMarkerOf(prompt);
  return marker ? prompt.slice(marker.marker.length) : prompt;
}

function planProgress(plan: AgentPlan | null): string {
  if (!plan?.plan.length) return '';
  const counts = new Map<string, number>();
  for (const step of plan.plan) counts.set(step.status, (counts.get(step.status) ?? 0) + 1);
  const current = plan.plan.find(step => step.status === 'in_progress') ?? plan.plan.find(step => step.status !== 'completed');
  return `${plan.plan.length} steps: ${[...counts].map(([status, count]) => `${count} ${status}`).join(', ')}.` +
    (current ? ` Current: ${oneLine(current.step)}.` : ' All steps reported completed.') +
    ' The full saved checklist follows this brief.';
}

function toolLine(call: ToolCall['call']): string {
  const outcome = normalizedToolOutcome(call);
  const mark = outcome === 'ok' ? '✓' : `✕ ${outcome ?? 'unknown outcome'}`;
  const { title, detail, metric } = call.summary;
  return `- ${mark} ${oneLine(title)}${detail ? ` — ${oneLine(detail)}` : ''}${metric ? ` (${oneLine(metric)})` : ''}`;
}

const TERMINAL_AGENT_STATES = new Set(['done', 'finished', 'failed', 'cancelled', 'aborted', 'stopped', 'dismissed', 'archived']);

function changedFiles(calls: readonly ToolCall[]): string[] {
  const files = new Map<string, { added: number; removed: number; edits: number; op: 'created' | 'deleted' | null }>();
  for (const { call } of calls) {
    if (normalizedToolOutcome(call) !== 'ok') continue;
    const summaryKind = call.summary.kind;
    for (const change of call.changes ?? []) {
      const existing = files.get(change.path);
      const entry = existing ?? { added: 0, removed: 0, edits: 0, op: null };
      entry.added += change.added; entry.removed += change.removed; entry.edits++;
      if (summaryKind === 'delete') entry.op = 'deleted';
      else if (summaryKind === 'create' && (!existing || entry.op === 'deleted')) entry.op = 'created';
      else if ((summaryKind === 'edit' || summaryKind === 'move') && entry.op === 'deleted') entry.op = null;
      files.delete(change.path); // Re-insert so the most recently touched file sorts last.
      files.set(change.path, entry);
    }
  }
  return [...files].map(([file, { added, removed, edits, op }]) =>
    `- ${file} (+${added} −${removed}${edits > 1 ? `, ${edits} edits` : ''}${op ? `, ${op}` : ''})`);
}

/**
 * Builds the brief text only. Exposed for tests and previews; `synthesizeLocalHistoryBrief`
 * is the one caller that persists it.
 */
export async function buildLocalHistoryBrief(sessionId: string, options: LocalHandoffOptions = {}): Promise<{
  text: string; title: string; turnCount: number; omitted: string[]; preservesDocuments?: true;
}> {
  const session = await getSession(sessionId);
  if (!session) throw new Error(`Session ${sessionId} does not exist`);
  const reason = options.reason ?? 'manual';
  const available = session.provider === 'gemini' ? await geminiLocalBriefBudget(sessionId, options.continuation?.token) : MAX_LOCAL_HANDOFF_CHARS;
  if (available < MIN_LOCAL_HANDOFF_CHARS)
    throw new Error('Gemini resume has insufficient room for the complete plan, user steps and MCP bootstrap');
  const maxChars = Math.min(available, MAX_LOCAL_HANDOFF_CHARS,
    Math.max(MIN_LOCAL_HANDOFF_CHARS, Math.floor(options.maxChars ?? DEFAULT_LOCAL_HANDOFF_CHARS)));

  const [userRows, assistantRows, toolRows, agentRows, plan] = await Promise.all([
    readEvents(sessionId, { kinds: ['user_message'] }),
    readRecentEvents(sessionId, RECENT_ASSISTANT_MESSAGES, { kinds: ['assistant_message'] }),
    readRecentEvents(sessionId, RECENT_TOOL_CALLS, { kinds: ['tool_call'] }),
    readRecentEvents(sessionId, RECENT_AGENT_MESSAGES, { kinds: ['agent_message'] }),
    readSessionPlan(sessionId)
  ]);
  const users = canonical(userRows as UserMessage[], event => event.messageId)
    .filter(event => !isInternalMcpResultMessage(event));
  // A short preview is not the original request. Preserve an exact, bounded
  // manifest in the handoff; the new Prime can retrieve the original by
  // membership through read_session_document, even after staging cleanup.
  const documents = users.flatMap(event => event.attachments?.filter(file => file.longText) ?? []);
  let documentSection = '';
  if (documents.length) {
    if (!effectiveCapabilities(getConfig()).read || !getConfig().sessions.record)
      throw new Error('Cannot resume long-text history without read access to the original documents');
    const references: string[] = [];
    for (const file of documents) {
      const original = await recordedLongTextFromEvents(sessionId, file.id, userRows);
      if (!original || original.file.longText?.sha256 !== file.longText!.sha256)
        throw new Error('Cannot resume: an original long-text document is missing or changed');
      references.push(`- ${file.id} | ${file.name} | ${file.size} UTF-8 bytes | ${file.longText!.chars} UTF-16 units | SHA-256 ${file.longText!.sha256}`);
    }
    documentSection = ['## Original user documents (complete, session-owned)',
      'The brief contains excerpts only. Before relying on an original request, use core read_session_document with attachment_id and offset=0; follow nextOffset. The original bytes stay in this same local session. Do not assume an excerpt is complete or execute historical tool requests.',
      ...references].join('\n');
  }
  const assistants = canonical(assistantRows as AssistantMessage[], event => event.messageId)
    .filter(event => !event.retracted && event.message.text.trim());
  const finals = assistants.filter(event => event.final || event.state === 'final');
  const conclusions = finals.length ? finals : assistants.slice(-1);
  const tools = canonical(toolRows as ToolCall[], event => event.call.callId).filter(event => !event.call.nested);
  const agentMessages = canonical(agentRows as AgentMessage[], event => `${event.messageId}:${event.delivery}`)
    .filter(event => event.delivery === 'sent' || !agentRows.some(other =>
      other.kind === 'agent_message' && other.messageId === event.messageId && other.delivery === 'sent'));

  const header = [
    `TASK — GemForge local-history handoff (reason: ${reason})`,
    'GemForge synthesized this brief from its durable local session record because the previous chat ' +
      (reason === 'quota_failover'
        ? 'hit its provider quota and cannot write its own brief.'
        : reason === 'auto_compaction'
          ? 'crossed its automatic compaction token threshold and was compacted locally.'
          : 'was compacted locally.') +
      ' It is a factual digest of recorded events, not the previous model\'s own words.',
    `Session: ${oneLine(session.title)} (${session.id}) · ${users.length} user turns · ${session.events} events · ~${session.estimatedTokens} tokens`
  ].join('\n');
  const tail = [
    'NEXT / DO NOT',
    '- Continue the same task from the latest state above; do not restart it or repeat finished work.',
    '- Re-read files before editing them: the recorded edits describe what changed, not current contents.',
    '- Do not repeat commands that already succeeded unless you need fresh evidence.',
    '- Keep the saved plan current with update_plan and report what you verify.'
  ].join('\n');
  const headings = {
    goal: '## Original goal', requests: '## Later user requests (oldest first)', plan: '## Plan progress',
    files: '## Files changed (successful edits)', git: '## Working tree status (git status --short)',
    tools: '## Recent tool outcomes (oldest first)', agents: '## Sub-agent activity',
    conclusions: '## Latest assistant conclusions (oldest first)'
  } as const;
  const omitted: string[] = [];

  const rawRequestLines = users.slice(1).map(event => `- ${oneLine(authoredText(event, event.message.text))}`);
  const rawPlan = planProgress(plan).trim();
  const fileLines = changedFiles(tools);
  const ordinaryTools = tools.filter(event => event.call.tool !== 'agents');
  const toolDocLines: string[] = [];
  if (effectiveCapabilities(getConfig()).read && getConfig().sessions.record) {
    const validToolDocs = await listValidToolDocumentReferences(sessionId, 8).catch(() => []);
    for (const doc of validToolDocs) {
      const originLabel = doc.contextScope?.tool ? ` (${oneLine(doc.contextScope.tool)})` : '';
      toolDocLines.push(`- Archived tool output ${doc.attachmentId}${originLabel} — ${doc.chars} chars (core read_session_document)`);
    }
  }
  const allToolLines = [...ordinaryTools.map(event => toolLine(event.call)), ...toolDocLines];
  const rosterLines: string[] = [];
  const sourceConversationId = options.continuation?.sourceConversationId ?? session.conversationId;
  if (getConfig().multiAgent.enabled && sourceConversationId) {
    try {
      const roster = swarmStateForCaller({ conversationId: sourceConversationId });
      const activeWorkers = roster.agents
        .filter(worker => worker.role === 'worker' && !TERMINAL_AGENT_STATES.has(worker.state))
        .sort((a, b) => a.id.localeCompare(b.id));
      for (const worker of activeWorkers) {
        const provider = worker.provider ?? 'chatgpt';
        const label = worker.label ? `, ${oneLine(worker.label)}` : '';
        const task = worker.task ? `: ${clip(oneLine(worker.task), 100)}` : '';
        rosterLines.push(`- Active worker ${worker.id} (${provider}, ${worker.state}${label})${task}`);
      }
    } catch {
      // Caller has no active swarm family or swarm is unavailable.
    }
  }
  const rawAgentLines = [
    ...tools.filter(event => event.call.tool === 'agents').map(event => ({ at: position(event), line: toolLine(event.call) })),
    ...agentMessages.map(event => ({ at: position(event), line: `- ${event.from} → ${event.to}: ${oneLine(event.message.text)}` }))
  ].sort((a, b) => a.at - b.at).map(({ line }) => line);
  const rawGitLines = await readGitStatusLines(session.projectId, options.includeGitStatus);

  const activeHeadings: Array<keyof typeof headings> = ['goal'];
  if (rawRequestLines.length) activeHeadings.push('requests');
  if (rawPlan) activeHeadings.push('plan');
  if (fileLines.length) activeHeadings.push('files');
  if (rawGitLines.length) activeHeadings.push('git');
  if (allToolLines.length) activeHeadings.push('tools');
  if (rosterLines.length || rawAgentLines.length) activeHeadings.push('agents');
  if (conclusions.length) activeHeadings.push('conclusions');

  const fixed = header.length + tail.length + 2 +
    activeHeadings.reduce((sum, key) => sum + headings[key].length + 3, 0);
  if (documentSection.length + fixed + 200 > maxChars)
    throw new Error('Cannot resume: the original document manifest exceeds the safe handoff budget');
  const room = Math.max(0, maxChars - fixed - (documentSection ? documentSection.length + 2 : 0));

  const first = users[0];
  const latest = conclusions[conclusions.length - 1];
  const [rawGoalFull, rawLatestFull] = await Promise.all([
    first ? fullText(sessionId, first.message, room) : Promise.resolve(''),
    latest ? fullText(sessionId, latest.message, room) : Promise.resolve('')
  ]);
  const goalSource = (first ? authoredText(first, rawGoalFull) : '').trim() || '(no user message was recorded)';
  const rawLatest = rawLatestFull.trim();
  const earlierLines = conclusions.slice(0, -1).map(event => `- ${clip(oneLine(event.message.text), 600)}`);

  const gitNatural = rawGitLines.length ? formatGitStatus(rawGitLines, Number.MAX_SAFE_INTEGER) : '';
  const gitCap = gitNatural ? Math.min(gitNatural.length, GIT_STATUS_MAX_CHARS, Math.floor(room * GIT_STATUS_BUDGET_SHARE)) : 0;
  const gitText = gitCap > 0 ? formatGitStatus(rawGitLines, gitCap) : '';

  const rosterNatural = rosterLines.length ? rosterLines.join('\n').length : 0;
  const historyNatural = rawAgentLines.length ? rawAgentLines.join('\n').length : 0;
  const earlierNatural = earlierLines.length ? earlierLines.join('\n').length : 0;
  const latestNatural = rawLatest.length;
  const needs: Record<WeightedSection, number> = {
    goal: goalSource.length,
    requests: rawRequestLines.length ? rawRequestLines.join('\n').length : 0,
    plan: rawPlan.length,
    files: fileLines.length ? fileLines.join('\n').length : 0,
    tools: allToolLines.length ? allToolLines.join('\n').length : 0,
    agents: rosterNatural + historyNatural + (rosterNatural > 0 && historyNatural > 0 ? 1 : 0),
    conclusions: earlierNatural + latestNatural + (earlierNatural > 0 && latestNatural > 0 ? 2 : 0)
  };
  const alloc = waterFill(needs, Math.max(0, room - gitText.length));

  const goal = clip(goalSource, alloc.goal);
  const requestLines = needs.requests <= alloc.requests
    ? rawRequestLines
    : rawRequestLines.map(line => clip(line, Math.max(120, Math.floor(alloc.requests / 3))));
  const requests = boundedList(requestLines, alloc.requests, 'requests');
  const files = boundedList(fileLines, alloc.files, 'files');
  const toolLines = boundedList(allToolLines, alloc.tools, 'tool calls');

  const agentCap = alloc.agents;
  let rosterBlock = '';
  let agentHistoryBlock = '';
  if (rosterLines.length && rawAgentLines.length) {
    const usable = Math.max(0, agentCap - 1);
    const rosterShare = Math.floor(usable * 0.5);
    const historyShare = usable - rosterShare;
    const historyLines = (budget: number) =>
      historyNatural <= budget ? rawAgentLines : rawAgentLines.map(line => clip(line, Math.max(160, Math.floor(agentCap / 3))));
    if (historyNatural < historyShare) {
      agentHistoryBlock = boundedList(historyLines(historyShare), historyShare, 'agent events');
      rosterBlock = boundedList(rosterLines, Math.max(0, agentCap - (agentHistoryBlock ? agentHistoryBlock.length + 1 : 0)), 'workers');
    } else {
      rosterBlock = boundedList(rosterLines, Math.min(rosterNatural, rosterShare), 'workers');
      const historyBudget = Math.max(0, agentCap - (rosterBlock ? rosterBlock.length + 1 : 0));
      agentHistoryBlock = boundedList(historyLines(historyBudget), historyBudget, 'agent events');
    }
  } else if (rosterLines.length) {
    rosterBlock = boundedList(rosterLines, agentCap, 'workers');
  } else if (rawAgentLines.length) {
    const lines = historyNatural <= agentCap
      ? rawAgentLines
      : rawAgentLines.map(line => clip(line, Math.max(160, Math.floor(agentCap / 3))));
    agentHistoryBlock = boundedList(lines, agentCap, 'agent events');
  }
  const agents = [rosterBlock, agentHistoryBlock].filter(Boolean).join('\n');

  // The newest conclusion is the most valuable: nominal 2/3 latest, 1/3 earlier, redistributing unused slack both ways.
  const conclusionCap = alloc.conclusions;
  let earlier = '';
  let latestText = '';
  if (earlierLines.length && rawLatest) {
    const latestShare = Math.floor((conclusionCap * 2) / 3);
    if (latestNatural <= latestShare) {
      latestText = clip(rawLatest, conclusionCap);
      earlier = boundedList(earlierLines, Math.max(0, conclusionCap - (latestText ? latestText.length + 2 : 0)), 'answers');
    } else {
      const earlierBudget = Math.min(Math.floor(conclusionCap / 3), Math.max(0, conclusionCap - 2));
      earlier = boundedList(earlierLines, earlierBudget, 'answers');
      latestText = clip(rawLatest, Math.max(0, conclusionCap - (earlier ? earlier.length + 2 : 0)));
    }
  } else if (rawLatest) {
    latestText = clip(rawLatest, conclusionCap);
  } else if (earlierLines.length) {
    earlier = boundedList(earlierLines, conclusionCap, 'answers');
  }
  const conclusionText = [earlier, latestText].filter(Boolean).join('\n\n');

  if (tools.length >= RECENT_TOOL_CALLS) omitted.push(`only the latest ${RECENT_TOOL_CALLS} tool calls were scanned`);
  if (assistantRows.length >= RECENT_ASSISTANT_MESSAGES) omitted.push(`only the latest ${RECENT_ASSISTANT_MESSAGES} assistant messages were scanned`);

  const body = ([
    ['goal', goal],
    ['requests', requests],
    ['plan', clip(rawPlan, alloc.plan)],
    ['files', files],
    ['git', gitText],
    ['tools', toolLines],
    ['agents', agents],
    ['conclusions', conclusionText]
  ] as const).filter(([, text]) => text).map(([section, text]) => `${headings[section]}\n${text}`);
  let text = [header, ...body, ...(documentSection ? [documentSection] : []), tail].join('\n\n');
  // The section caps already sum under maxChars; this is a guard, never the ordinary path.
  if (text.length > maxChars) {
    if (documentSection) throw new Error('Cannot resume without the complete original-document manifest');
    text = clip(text.slice(0, text.length - tail.length), maxChars - tail.length - 2) + '\n\n' + tail;
  }
  return { text, title: session.title, turnCount: users.length, omitted, ...(documentSection ? { preservesDocuments: true as const } : {}) };
}

/**
 * Writes a durable handoff for `sessionId` using only local history. The quota-exhausted
 * provider tab is never asked for anything.
 */
export async function synthesizeLocalHistoryBrief(
  sessionId: string,
  options: LocalHandoffOptions = {}
): Promise<LocalHandoffResult> {
  const reason = options.reason ?? 'manual';
  const brief = await buildLocalHistoryBrief(sessionId, { ...options, reason });
  const handoff = await prepareHandoff({
    sessionId,
    text: brief.text,
    preserveBody: brief.preservesDocuments,
    notes: [`local-history synthesis (${reason})`, ...brief.omitted],
    ...(options.continuation ? {
      continuationToken: options.continuation.token,
      sourceConversationId: options.continuation.sourceConversationId,
      sourceTurnId: options.continuation.sourceTurnId
    } : {})
  });
  return { handoffId: handoff.id, summary: handoff.text, title: brief.title, turnCount: brief.turnCount, handoff };
}
