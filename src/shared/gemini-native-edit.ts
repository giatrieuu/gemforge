import type { SessionEvent, SessionSummary } from './session.js';
import { continuationMarkerOf } from './session.js';
import { geminiCatalogStart, isInternalMcpResultPrompt, userPromptText } from './user-prompt.js';
import { geminiSameDocumentAlias, geminiTimelineEchoes } from './gemini-timeline.js';

/** v1 is the historical latest-pair contract. v2 binds the complete active
 * native path, not an inferred suffix or a text match. The canonical receipt
 * id can differ from the observed DOM id only through a proven opening alias. */
export type GeminiNativeEdit = { provider: 'gemini'; conversationId: string; messageId: string; previousAssistantId: string;
  branchPath?: string[]; nativeMessageId?: string };
export type GeminiEditReceipt = { replaces: string; previousAssistantId: string; assistantMessageId: string; turnId: string;
  branchPath?: string[]; nativeMessageId?: string };
type MessageRow = Extract<SessionEvent, { kind: 'user_message' | 'assistant_message' }>;
export type GeminiActiveBranchRow = { event: MessageRow; nativeId: string };
export const GEMINI_NATIVE_BRANCH_MAX = 512;

/** The DOM's exact observed keys, never a position, text digest or guessed provider identity. */
export function geminiNativeMessageKey(id: string, role: 'user' | 'assistant'): boolean {
  return id.length <= 200 && (/^gemini-turn-[a-z0-9]+-\d+:message$/.test(id) ||
    (id.startsWith(role + ':') && id.length > role.length + 1 && !/[\r\n\x00-\x1f]/.test(id)));
}

export function geminiNativeQuestionTurn(messageId: string): string | null {
  if (!geminiNativeMessageKey(messageId, 'user')) return null;
  return messageId.startsWith('user:') ? 'gemini-turn:' + messageId.slice(5) : messageId.slice(0, -8);
}

export function isGeminiNativeEdit(edit: { messageId: string; provider?: string } | undefined): edit is GeminiNativeEdit {
  return edit?.provider === 'gemini';
}

/** The structural proof is deliberately bounded and exact. No position alone
 * or inferred text equivalence is sufficient to authorise a native Update. */
export function validGeminiBranchPath(path: unknown, question: string, answer: string): path is string[] {
  if (!Array.isArray(path) || path.length < 2 || path.length > GEMINI_NATIVE_BRANCH_MAX ||
      path.some(id => typeof id !== 'string' || (!geminiNativeMessageKey(id, 'user') && !geminiNativeMessageKey(id, 'assistant'))) ||
      new Set(path).size !== path.length) return false;
  const cut = path.indexOf(question);
  return cut >= 0 && path[cut + 1] === answer;
}

/** Exact ids archived by confirmed receipts. This is a read projection only;
 * all original events and tool effects remain in the durable audit log. */
export function geminiDisplacedMessageIds(events: readonly SessionEvent[]): Set<string> {
  const archived = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'user_message' || !event.replacesConfirmed || !event.geminiEditReceipt || !event.messageId) continue;
    const proof = event.geminiEditReceipt;
    if (event.replaces !== proof.replaces || !validGeminiEditReceipt({ provider: 'gemini', conversationId: event.conversationId ?? '',
      messageId: proof.replaces, previousAssistantId: proof.previousAssistantId,
      ...(proof.branchPath ? { branchPath: proof.branchPath } : {}), ...(proof.nativeMessageId ? { nativeMessageId: proof.nativeMessageId } : {})
    }, event.messageId, proof)) continue;
    archived.add(proof.replaces);
    archived.add(proof.previousAssistantId);
    if (proof.branchPath) {
      const cut = proof.branchPath.indexOf(proof.nativeMessageId ?? proof.replaces);
      for (const id of proof.branchPath.slice(cut)) archived.add(id);
    }
  }
  return archived;
}

/** Reconstruct only an unambiguous complete current message path. In particular,
 * legacy text-matched display echoes are NOT native identity proof. */
export function geminiActiveBranchRows(events: readonly SessionEvent[], session: SessionSummary | null | undefined): GeminiActiveBranchRow[] | null {
  if (session?.provider !== 'gemini' || !session.conversationId) return null;
  const since = Math.max(0, ...Object.values(session.retiredChatAt ?? {}));
  // A rotated conversation without a known retirement boundary cannot prove
  // that its retained assistant rows belong to this native path.
  if (session.chatIds.length > 1 && !since) return null;
  const archived = geminiDisplacedMessageIds(events);
  const rows = events.filter((event): event is MessageRow => (event.kind === 'user_message' || event.kind === 'assistant_message') && event.time >= since)
    .sort((a,b) => (a.origin ?? a.seq) - (b.origin ?? b.seq));
  const echoes = geminiTimelineEchoes(rows, session);
  const aliases = new Map<string,string>();
  const nativeOrigins = new Map<string,number>();
  for (const row of rows) {
    if (row.kind !== 'user_message' || !row.messageId || !row.geminiObservedAlias || archived.has(row.messageId)) continue;
    const alias = row.geminiObservedAlias;
    const matching = rows.filter(other => other.kind === 'user_message' && other.messageId === alias && echoes.has(other.seq));
    if (!geminiSameDocumentAlias(row.messageId, alias) || matching.length !== 1 || aliases.has(alias) ||
        row.inputDelivery !== 'confirmed' || row.conversationId !== session.conversationId || !row.inputId || row.authoredText === undefined) return null;
    aliases.set(alias,row.messageId);
    nativeOrigins.set(row.messageId, matching[0]!.origin ?? matching[0]!.seq);
  }
  const result: GeminiActiveBranchRow[] = [], seen = new Set<string>();
  for (const row of rows) {
    if (!row.messageId) return null;
    if (archived.has(row.messageId) || (row.kind === 'user_message' && row.geminiObservedAlias && archived.has(row.geminiObservedAlias))) continue;
    if (aliases.has(row.messageId)) continue;
    // A display-only alias can never be used to prove a branch. Do not silently
    // omit it; the DOM will reject the full path if it isn't actually present.
    const nativeId = row.kind === 'user_message' && row.geminiObservedAlias ? row.geminiObservedAlias : row.messageId;
    if (!geminiNativeMessageKey(nativeId,row.kind === 'user_message' ? 'user' : 'assistant') || seen.has(nativeId) ||
        (row.kind === 'user_message' && row.conversationId !== session.conversationId) ||
        (row.kind === 'assistant_message' && (row.retracted || !row.final))) return null;
    seen.add(nativeId); result.push({event:row,nativeId});
  }
  // The opening receipt can be appended after the browser observed its first
  // answer. Place the canonical question at the proven native alias position.
  const at = (row: GeminiActiveBranchRow) => nativeOrigins.get(row.event.messageId!) ?? row.event.origin ?? row.event.seq;
  result.sort((a,b) => at(a)-at(b));
  if (new Set(result.map(at)).size !== result.length) return null;
  return result.length >= 2 && result.length <= GEMINI_NATIVE_BRANCH_MAX ? result : null;
}

/** Assistant lifecycle uses a separate local g-* identity; its recorded
 * questionId, not similarity of strings or adjacent positions, links the pair. */
export function geminiNativeAnswerOwnsQuestion(answer: Extract<SessionEvent, { kind: 'assistant_message' }>,
  questionId: string, session: SessionSummary, completed: boolean): boolean {
  if (!answer.turnId) return false;
  const owner = session.timelineTurns?.[answer.turnId];
  if (owner) return owner.questionId === questionId && (!completed || (owner.endOrigin !== undefined && !owner.continued));
  return answer.turnId === geminiNativeQuestionTurn(questionId);
}

/** Exact current pair. Imported histories without a proven shared turn cannot be edited. */
export function geminiNativeEditSource(events: readonly SessionEvent[], session: SessionSummary | null | undefined,
  edit: GeminiNativeEdit): boolean {
  if (edit.branchPath !== undefined) {
    const expected = geminiNativeEditForQuestion(events, session, edit.messageId, false);
    return !!expected && expected.conversationId === edit.conversationId &&
      expected.previousAssistantId === edit.previousAssistantId && expected.nativeMessageId === edit.nativeMessageId &&
      !!expected.branchPath && validGeminiBranchPath(edit.branchPath, edit.nativeMessageId ?? edit.messageId, edit.previousAssistantId) &&
      JSON.stringify(expected.branchPath) === JSON.stringify(edit.branchPath);
  }
  if (edit.nativeMessageId !== undefined) return false;
  // Once v2 has archived a suffix, no unbound latest-pair edit can bypass
  // the active path proof, including after restart or a late re-observation.
  if (events.some(event => event.kind === 'user_message' && event.conversationId === edit.conversationId &&
      event.replacesConfirmed && event.geminiEditReceipt?.branchPath !== undefined)) return false;
  if (!session || session.provider !== 'gemini' || session.conversationId !== edit.conversationId ||
      session.activeTurnId || session.origin?.kind === 'worker' || session.origin?.kind === 'helper' ||
      !geminiNativeMessageKey(edit.messageId, 'user') || !geminiNativeMessageKey(edit.previousAssistantId, 'assistant') ||
      edit.messageId === edit.previousAssistantId) return false;
  const since = Math.max(0, ...Object.values(session.retiredChatAt ?? {}));
  const rows = events.filter(e => (e.kind === 'user_message' || e.kind === 'assistant_message') && e.time >= since)
    .sort((a, b) => ('origin' in a ? a.origin ?? a.seq : a.seq) - ('origin' in b ? b.origin ?? b.seq : b.seq));
  const question = rows.at(-2), answer = rows.at(-1);
  if (question?.kind !== 'user_message' || answer?.kind !== 'assistant_message' ||
      question.messageId !== edit.messageId || answer.messageId !== edit.previousAssistantId ||
      question.conversationId !== edit.conversationId ||
      (question.turnId !== undefined && question.turnId !== geminiNativeQuestionTurn(edit.messageId)) ||
      !geminiNativeAnswerOwnsQuestion(answer, edit.messageId, session, true) ||
      (session.lastTurnOutcome != null && session.lastTurnOutcome !== 'completed') ||
      question.message.truncated || answer.message.truncated || !answer.final || answer.retracted ||
      !answer.message.text.trim() || !question.message.text.trim() || question.automatic || question.mcpResult ||
      question.scheduled || question.attachments?.length || question.assets?.length ||
      (question.agent && question.agent !== 'prime') || (answer.agent && answer.agent !== 'prime') ||
      (question.source !== 'extension' && question.inputDelivery !== 'confirmed') ||
      continuationMarkerOf(question.message.text) || isInternalMcpResultPrompt(question.message.text) ||
      userPromptText(question.message.text) !== null || /^\[\[(?:GF|COS)_CONTEXT:/.test(question.message.text) ||
      geminiCatalogStart(question.message.text) >= 0 ||
      (question.authoredText !== undefined && question.authoredText.trim() !== question.message.text.trim())) return false;
  return !rows.some(row => row.kind === 'user_message' && row.replaces === edit.messageId);
}

/** Resolve an authored question on the currently proven branch, including the
 * first framed prompt only when a confirmed input preserves its authored text.
 * Old branches are inspectable but not editable until native branch selection
 * itself has an independently verified receipt. */
export function geminiNativeEditForQuestion(events: readonly SessionEvent[], session: SessionSummary | null | undefined,
  canonicalId: string, legacyLatest = true): GeminiNativeEdit | null {
  if (!session || session.provider !== 'gemini' || !session.conversationId || session.activeTurnId ||
      session.origin?.kind === 'worker' || session.origin?.kind === 'helper' ||
      (session.lastTurnOutcome != null && session.lastTurnOutcome !== 'completed')) return null;
  const path = geminiActiveBranchRows(events, session);
  const index = path?.findIndex(row => row.event.kind === 'user_message' && row.event.messageId === canonicalId) ?? -1;
  if (path && index >= 0) {
    const q = path[index]!, a = path[index+1], question = q.event, answer = a?.event;
    if (question.kind === 'user_message' && answer?.kind === 'assistant_message' && a &&
        !question.message.truncated && !answer.message.truncated && answer.final && !answer.retracted &&
        answer.message.text.trim() && question.message.text.trim() && !question.automatic && !question.mcpResult &&
        !question.scheduled && !question.attachments?.length && !question.assets?.length &&
        (!question.agent || question.agent === 'prime') && (!answer.agent || answer.agent === 'prime') &&
        (question.source === 'extension' || question.inputDelivery === 'confirmed') &&
        (geminiNativeAnswerOwnsQuestion(answer,q.nativeId,session,true) ||
          (q.nativeId !== canonicalId && geminiNativeAnswerOwnsQuestion(answer,canonicalId,session,true))) &&
        !continuationMarkerOf(question.message.text) && !isInternalMcpResultPrompt(question.message.text)) {
      const framed = userPromptText(question.message.text);
      const technical = framed !== null || /^\[\[(?:GF|COS)_CONTEXT:/.test(question.message.text) || geminiCatalogStart(question.message.text) >= 0;
      const knownAuthored = question.inputDelivery === 'confirmed' && !!question.inputId && !!question.authoredText?.trim() &&
        (framed === question.authoredText.replace(/\r\n?/g,'\n') || question.message.text.trim() === question.authoredText.trim());
      // A complete stored frame is transport history; the revised text is the
      // authored prompt only, not a replay of its old catalog or lease.
      if ((!technical && (question.authoredText === undefined || question.authoredText.trim() === question.message.text.trim())) || knownAuthored) {
        const branchPath = path.map(row=>row.nativeId);
        if (validGeminiBranchPath(branchPath,q.nativeId,a.nativeId)) return {
          provider:'gemini', conversationId:session.conversationId, messageId:canonicalId, previousAssistantId:a.nativeId, branchPath,
          ...(q.nativeId !== canonicalId ? { nativeMessageId:q.nativeId } : {})
        };
      }
    }
  }
  if (!legacyLatest) return null;
  // Retain RC11's existing latest-pair capability for old sessions without
  // full branch custody. Never use this fallback for a historical target.
  const since = Math.max(0, ...Object.values(session.retiredChatAt ?? {}));
  const rows = events.filter(e=>(e.kind==='user_message'||e.kind==='assistant_message')&&e.time>=since)
    .sort((a,b)=>(('origin' in a ? a.origin : undefined)??a.seq)-(('origin' in b ? b.origin : undefined)??b.seq));
  const q=rows.at(-2), a=rows.at(-1);
  if (q?.kind!=='user_message'||q.messageId!==canonicalId||a?.kind!=='assistant_message'||!a.messageId) return null;
  const legacy:GeminiNativeEdit={provider:'gemini',conversationId:session.conversationId,messageId:canonicalId,previousAssistantId:a.messageId};
  return geminiNativeEditSource(events,session,legacy)?legacy:null;
}

export function validGeminiEditReceipt(edit: GeminiNativeEdit, messageId: string | undefined, receipt: GeminiEditReceipt): boolean {
  if (edit.branchPath !== undefined) {
    if (!validGeminiBranchPath(edit.branchPath,edit.nativeMessageId??edit.messageId,edit.previousAssistantId) ||
        JSON.stringify(receipt.branchPath) !== JSON.stringify(edit.branchPath) || receipt.nativeMessageId !== edit.nativeMessageId ||
        (edit.nativeMessageId !== undefined && !geminiSameDocumentAlias(edit.messageId,edit.nativeMessageId)) ||
        edit.branchPath.includes(messageId??'') || edit.branchPath.includes(receipt.assistantMessageId)) return false;
  } else if (receipt.branchPath !== undefined || receipt.nativeMessageId !== undefined || edit.nativeMessageId !== undefined) return false;
  return !!messageId && receipt.replaces === edit.messageId && receipt.previousAssistantId === edit.previousAssistantId &&
    geminiNativeMessageKey(messageId, 'user') && geminiNativeMessageKey(receipt.assistantMessageId, 'assistant') &&
    receipt.turnId === geminiNativeQuestionTurn(messageId) &&
    new Set([messageId, receipt.replaces, receipt.previousAssistantId, receipt.assistantMessageId]).size === 4;
}
