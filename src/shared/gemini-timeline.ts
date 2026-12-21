import type { SessionEvent, SessionSummary } from './session.js';
import { continuationMarkerOf } from './session.js';
import { geminiCatalogStart, isInternalMcpResultPrompt, stripDisplayedMcpToolBlocks, userPromptText } from './user-prompt.js';

type UserRow = Extract<SessionEvent, { kind: 'user_message' }>;
/** A copy is a new user Send, not authority to edit a native provider message. */
export function isGeminiCopySource(event: SessionEvent, chat: SessionSummary | null): event is UserRow {
  if (chat?.provider !== 'gemini' || !chat.conversationId || chat.origin?.kind === 'worker' || chat.origin?.kind === 'helper') return false;
  if (event.kind !== 'user_message' || !event.messageId || !event.inputId || event.inputDelivery !== 'confirmed' ||
      !event.authoredText?.trim() || event.automatic || event.mcpResult || event.scheduled ||
      event.attachments?.length || event.assets?.length || (event.agent && event.agent !== 'prime') ||
      continuationMarkerOf(event.message.text) || continuationMarkerOf(event.authoredText)) return false;
  if (event.conversationId ? event.conversationId !== chat.conversationId :
      chat.chatIds.length !== 1 || chat.chatIds[0] !== chat.conversationId) return false;
  return event.time >= Math.max(0, ...Object.values(chat.retiredChatAt ?? {}));
}
const documentKey = (row: UserRow) => /^gemini-turn-([a-z0-9]+)-\d+:message$/.exec(row.messageId ?? '')?.[1];
const collapsed = (text: string) => text.replace(/\r?\n/g, '');
const contextPrefix = /^\[\[(?:GF|COS)_CONTEXT:/;
// Native Angular query IDs have no document key. Do not invent one: the
// native case below is restricted to an exact, prior, unambiguous receipt.
const nativeQuery = (row: UserRow) => typeof row.messageId === 'string' && /^user:.{1,160}$/.test(row.messageId) &&
  (!row.turnId || row.turnId === 'gemini-turn:' + row.messageId.slice(5));
// prependUserPrompt normalizes CRLF/CR to LF on the wire. The receipt retains
// the original authored bytes for display/editing. Normalize only that known
// transport transformation, never arbitrary whitespace or the stored prompt.
const matchesFramedReceipt = (text: string, receipt: UserRow) => !!receipt.inputId &&
  receipt.inputDelivery === 'confirmed' && typeof receipt.authoredText === 'string' &&
  userPromptText(text, receipt.message.text) === receipt.authoredText.replace(/\r\n?/g, '\n');

/** Two distinct synthetic IDs from one content document; never a text identity. */
export function geminiSameDocumentAlias(receiptId: string, observedId: string): boolean {
  const document = /^gemini-turn-([a-z0-9]+)-\d+:message$/;
  const first = document.exec(receiptId)?.[1];
  return !!first && receiptId !== observedId && document.exec(observedId)?.[1] === first;
}

type GeminiScope = Pick<SessionSummary, 'provider' | 'conversationId' | 'chatIds'>;
function openingAliasCandidates(events: readonly SessionEvent[], session: GeminiScope | null | undefined, linked: boolean): Set<number> {
  const result = new Set<number>();
  if (session?.provider !== 'gemini' || !session.conversationId || session.chatIds.length !== 1 || session.chatIds[0] !== session.conversationId) return result;
  const rows = events.filter((e): e is UserRow => e.kind === 'user_message' && !e.message.truncated && !e.attachments?.length && !e.assets?.length);
  const receipts = rows.filter(r => (r.source === 'app' || (linked && r.source === 'extension')) && r.inputId && r.inputDelivery === 'confirmed' &&
    typeof r.authoredText === 'string' && !r.automatic && !r.mcpResult && !!r.messageId &&
    (linked ? r.conversationId === session.conversationId && !!r.geminiObservedAlias : !r.geminiObservedAlias && !r.conversationId));
  const pairs = new Map<number, UserRow[]>();
  for (const row of rows) {
    if (row.source !== 'extension' || !row.observedAuthored || row.inputId || row.authoredText !== undefined ||
        row.authoredAt !== undefined || row.mcpResult || row.automatic || row.conversationId !== session.conversationId ||
        !row.messageId || row.messageId !== row.turnId + ':message') continue;
    const text = collapsed(row.message.text);
    if (!contextPrefix.test(text) || geminiCatalogStart(text) < 0) continue;
    const candidates = receipts.filter(r => geminiSameDocumentAlias(r.messageId!, row.messageId!) &&
      (linked ? r.geminiObservedAlias === row.messageId : r.seq < row.seq && row.time <= r.time) &&
      (matchesFramedReceipt(text, r) || (linked && text === collapsed(r.message.text))));
    if (candidates.length) pairs.set(row.seq, candidates);
  }
  for (const [seq, candidates] of pairs) {
    if (candidates.length !== 1) continue;
    const receipt = candidates[0]!;
    if (linked && receipts.filter(r => r.geminiObservedAlias === receipt.geminiObservedAlias).length !== 1) continue;
    if ([...pairs.values()].filter(matches => matches.includes(receipt)).length === 1) result.add(seq);
  }
  return result;
}

/** Legacy RC10 evidence cannot prove an alias. Offer an inspectable disclosure only. */
export function geminiUnverifiedReceiptAliases(events: readonly SessionEvent[], session?: GeminiScope | null): Set<number> {
  return openingAliasCandidates(events, session, false);
}

/** Display only. Gemini rebuilds query IDs on reload and joins the query paragraphs.
 * Match an ordered replay of receipts once per document. Never infer ownership
 * from a marker alone or give these matches any recording or execution authority. */
export function geminiTimelineEchoes(events: readonly SessionEvent[], session?: Pick<SessionSummary, 'provider' | 'conversationId' | 'chatIds'> | null): Set<number> {
  const hidden = openingAliasCandidates(events, session, true);
  if (session && session.provider !== 'gemini') return hidden;
  const users = events.filter((e): e is UserRow => e.kind === 'user_message' &&
    !e.message.truncated && !e.attachments?.length && !e.assets?.length &&
    (!!documentKey(e) || nativeQuery(e) || (!!e.inputId && e.inputDelivery === 'confirmed')));
  if (!users.some(e => e.source === 'extension' && !e.inputId && !e.mcpResult &&
      /^(?:\[\[(?:GF|COS)_CONTEXT:|`{3,}cos-mcp-result)/.test(e.message.text))) return hidden;
  const chats = new Set(users.map(e => e.conversationId).filter(Boolean));
  const receipts = new Map<string, UserRow[]>();
  const cursors = new Map<string, { seq: number; pending: number[] }>();
  const consumedNative = new Set<number>();
  const exactReceiptChat = (receipt: UserRow, echo: UserRow) =>
    receipt.seq < echo.seq && receipt.messageId !== echo.messageId &&
    (receipt.conversationId === echo.conversationId || (!receipt.conversationId &&
      session?.provider === 'gemini' && session.conversationId === echo.conversationId &&
      session.chatIds.length === 1 && session.chatIds[0] === echo.conversationId));
  for (const e of users.sort((a, b) => a.seq - b.seq)) {
    const doc = documentKey(e);
    const text = collapsed(e.message.text);
    if ((e.mcpResult && !e.inputId) || (e.inputId && e.inputDelivery === 'confirmed')) {
      const keys = new Set([text]);
      if (e.inputId && contextPrefix.test(text)) {
        keys.add(e.message.text.replace(/(?:\r?\n)+/g, '  ').trimEnd());
      }
      for (const key of keys) {
        const rows = receipts.get(key) ?? [];
        rows.push(e);
        receipts.set(key, rows);
      }
      continue;
    }
    if (e.source !== 'extension' || e.inputId || e.authoredText !== undefined || e.authoredAt !== undefined || e.observedAuthored ||
        !e.conversationId) continue;
    const start = contextPrefix.test(text) ? geminiCatalogStart(text) : -1;
    if (!doc) {
      // A stable native ID is not proof of a reload. Match only the complete
      // framed opening and catalog against a single confirmed input in this
      // exact conversation; never fold an ordinary prompt or result by this
      // route. Ambiguous matches and witnessed authored text stay visible.
      if (!nativeQuery(e) || start < 0) continue;
      const candidates = receipts.get(text.slice(0, start).trimEnd())?.filter(r =>
        !consumedNative.has(r.seq) && exactReceiptChat(r, e) && matchesFramedReceipt(text, r)) ?? [];
      if (candidates.length === 1) {
        consumedNative.add(candidates[0]!.seq);
        hidden.add(e.seq);
      }
      continue;
    }
    if (e.messageId !== e.turnId + ':message') continue;
    const key = e.conversationId + '/' + doc;
    const cursor = cursors.get(key) ?? { seq: 0, pending: [] };
    const candidates = receipts.get(start < 0 ? text : text.slice(0, start).trimEnd())?.filter(r => {
      if (r.seq <= cursor.seq || (r.conversationId ? r.conversationId !== e.conversationId : chats.size !== 1)) return false;
      if (start >= 0) return exactReceiptChat(r, e) && matchesFramedReceipt(text, r);
      // Never suppress a standalone repeat of ordinary user text.
      return !!documentKey(r) && documentKey(r) !== doc && (r.mcpResult || cursor.seq > 0);
    }) ?? [];
    const receipt = start >= 0 && candidates.length !== 1 ? undefined : candidates[0];
    if (!receipt) { cursors.delete(key); continue; }
    cursor.seq = receipt.seq;
    cursors.set(key, cursor);
    // Only fold plain prompts between two verified transport echoes. The
    // trailing question after a reload could be a genuine manual repeat.
    if (!receipt.mcpResult && start < 0) { cursor.pending.push(e.seq); continue; }
    for (const seq of cursor.pending) hidden.add(seq);
    cursor.pending.length = 0;
    hidden.add(e.seq);
  }
  return hidden;
}

/** An actual, exactly placed local call already supplies the activity and its
 * outcome. Its pure tool-only assistant placeholder need not repeat that fact.
 * An unmatched request, mixed prose, partial answer or foreign turn stays visible.
 * This is a read projection only, not completion or MCP authority. */
export function geminiTimelineToolNoticeEchoes(events: readonly SessionEvent[], session?: Pick<SessionSummary, 'provider' | 'conversationId' | 'chatIds'> | null): Set<number> {
  const hidden = new Set<number>();
  if (session?.provider !== 'gemini' || !session.conversationId || session.chatIds.length !== 1 || session.chatIds[0] !== session.conversationId) return hidden;
  // A turn alone is not a call receipt. Only a sole, complete marked JSON
  // request with matching tool and arguments can be replaced by its visible call.
  const calls = events.filter((event): event is Extract<SessionEvent, { kind: 'tool_call' }> =>
    event.kind === 'tool_call' && event.source === 'mcp' && !!event.turnId && !event.call.nested &&
    event.call.attributionMethod === 'request_id' && event.call.conversationId === session.conversationId);
  for (const event of events) {
    if (event.kind !== 'assistant_message' || event.source !== 'extension' || !event.final || event.retracted ||
        event.message.truncated || event.references?.length || !event.turnId) continue;
    const stripped = stripDisplayedMcpToolBlocks(event.message.text);
    if (!stripped.stripped || stripped.text.trim()) continue;
    const candidates = calls.filter(call => call.turnId === event.turnId);
    if (candidates.length !== 1 || candidates[0]!.call.args.truncated || events.some(other =>
      other.kind === 'assistant_message' && other.seq !== event.seq && other.turnId === event.turnId &&
      stripDisplayedMcpToolBlocks(other.message.text).stripped)) continue;
    const block = /^(`{3,})(?:json|cos-mcp)[ \t]*\r?\n([\s\S]+?)\r?\n\1[ \t]*$/i.exec(event.message.text.trim());
    if (!block) continue;
    try {
      const request = JSON.parse(block[2]!);
      const call = candidates[0]!.call;
      if (request?.cos_mcp === true && typeof request.surface === 'string' && request.name === call.tool &&
          request.arguments && !Array.isArray(request.arguments) && typeof request.arguments === 'object' &&
          JSON.stringify(request.arguments) === JSON.stringify(JSON.parse(call.args.text))) hidden.add(event.seq);
    } catch { /* Unproven matching stays visible. */ }
  }
  return hidden;
}

/** A provider-only historical row has no receipt or local lifecycle. A
 * recognizable technical envelope is NOT proof it was an app payload: label it
 * unverified and retain the exact text in an expandable message, never hide it
 * or manufacture provenance. A witnessed/authored literal is ordinary text. */
export function geminiUnverifiedHistoricalText(event: SessionEvent, session?: Pick<SessionSummary,
  'provider' | 'conversationId' | 'chatIds' | 'origin'> | null): boolean {
  if (session?.provider !== 'gemini' || !session.conversationId || session.chatIds.length !== 1 ||
      session.chatIds[0] !== session.conversationId || session.origin !== null ||
      event.source !== 'extension' || event.authoredAt !== undefined || event.turnOrigin != null) return false;
  if (event.kind === 'assistant_message' && event.final && !event.turnId && !event.retracted && !event.message.truncated && !event.references?.length) {
    const stripped = stripDisplayedMcpToolBlocks(event.message.text);
    return stripped.stripped && !stripped.text.trim();
  }
  if (event.kind !== 'user_message' || event.conversationId !== session.conversationId || event.inputId ||
      event.authoredText !== undefined || event.observedAuthored || event.mcpResult || event.automatic || event.message.truncated ||
      event.attachments?.length || event.assets?.length) return false;
  const value = collapsed(event.message.text);
  const header = /^\[\[(GF|COS)_CONTEXT:\d{1,6}\]\]/.exec(value);
  const catalog = header ? geminiCatalogStart(value) : -1;
  const closing = header ? '[[/' + header[1] + '_CONTEXT]]' : '';
  return (catalog >= 0 && value.slice(header![0].length, catalog).includes(closing)) || isInternalMcpResultPrompt(event.message.text);
}
