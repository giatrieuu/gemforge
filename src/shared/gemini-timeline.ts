import type { SessionEvent } from './session.js';
import { geminiCatalogStart, userPromptText } from './user-prompt.js';

type UserRow = Extract<SessionEvent, { kind: 'user_message' }>;
const documentKey = (row: UserRow) => /^gemini-turn-([a-z0-9]+)-\d+:message$/.exec(row.messageId ?? '')?.[1];
const collapsed = (text: string) => text.replace(/\r?\n/g, '');

/** Display only. Gemini rebuilds query IDs on reload and joins the query paragraphs.
 * Match an ordered replay of receipts once per document. Never infer ownership
 * from a marker alone or give these matches any recording or execution authority. */
export function geminiTimelineEchoes(events: readonly SessionEvent[]): Set<number> {
  const hidden = new Set<number>();
  const users = events.filter((e): e is UserRow => e.kind === 'user_message' &&
    !e.message.truncated && !e.attachments?.length && !!documentKey(e));
  if (!users.some(e => e.source === 'extension' && !e.inputId && !e.mcpResult &&
      /^(?:\[\[COS_CONTEXT:|`{3,}cos-mcp-result)/.test(e.message.text))) return hidden;
  const chats = new Set(users.map(e => e.conversationId).filter(Boolean));
  const receipts = new Map<string, UserRow[]>();
  const cursors = new Map<string, { seq: number; pending: number[] }>();
  for (const e of users.sort((a, b) => a.seq - b.seq)) {
    const doc = documentKey(e)!;
    const text = collapsed(e.message.text);
    if ((e.mcpResult && !e.inputId) || (e.inputId && e.inputDelivery === 'confirmed')) {
      const keys = new Set([text]);
      if (e.inputId && text.startsWith('[[COS_CONTEXT:')) {
        keys.add(e.message.text.replace(/(?:\r?\n)+/g, '  ').trimEnd());
      }
      for (const key of keys) {
        const rows = receipts.get(key) ?? [];
        rows.push(e);
        receipts.set(key, rows);
      }
      continue;
    }
    if (e.source !== 'extension' || e.inputId || e.authoredText !== undefined || e.authoredAt !== undefined ||
        !e.conversationId || e.messageId !== e.turnId + ':message') continue;
    const start = text.startsWith('[[COS_CONTEXT:') ? geminiCatalogStart(text) : -1;
    const key = e.conversationId + '/' + doc;
    const cursor = cursors.get(key) ?? { seq: 0, pending: [] };
    const receipt = receipts.get(start < 0 ? text : text.slice(0, start).trimEnd())?.find(r => {
      if (r.seq <= cursor.seq || (r.conversationId ? r.conversationId !== e.conversationId : chats.size !== 1)) return false;
      if (start >= 0) return !!r.inputId && typeof r.authoredText === 'string' && userPromptText(text, r.message.text) === r.authoredText;
      // Never suppress a standalone repeat of ordinary user text.
      return documentKey(r) !== doc && (r.mcpResult || cursor.seq > 0);
    });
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
