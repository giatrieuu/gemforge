import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers.js';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, flushDurable, resetDurableForTests } from '../src/main/durable.js';
import { createSession, getSession, initSessionStore, resetSessionStoreForTests, flushSessions,
  readEvents, rebindSession, upsertMessageEvent, clearImageStorage } from '../src/main/session/store.js';
import { stageInputAttachment, readStagedLongText, validateInputAttachments } from '../src/main/session/input-attachments.js';
import { recordDeliveredInput, recordedLongText, recordedLongTextChunk, EXPANDED_LONG_TEXT_CHUNK_CHARS, GEMINI_CONTEXT_PAGE_ENVELOPE_LIMIT } from '../src/main/session/input-history.js';
import { buildLocalHistoryBrief, synthesizeLocalHistoryBrief } from '../src/main/session/local-handoff.js';
import { resumeBootstrapText } from '../src/main/session/handoff.js';
import { GEMINI_RESUME_PREFIX_CHARS } from '../src/shared/user-prompt.js';
import { enqueueInput, claimBrowserInput, authorizeBrowserInput, acknowledgeBrowserInput, listInputs,
  resetInputForTests, configureInputDelivery, failBrowserInput, recoverUnsentLongText, outboxRetainsAttachment } from '../src/main/session/input.js';
import { GEMINI_LONG_TEXT_MAX_BYTES, longTextInstruction } from '../src/shared/input.js';

let dir: string;
const original = '  \r\n' + 'Tiếng Việt 🎈 中文\r\n\t\u0000'.repeat(1000) + '\n  LAST SENTINEL  ';
const owner = '61:long-text-fixture:0';
const document = { browserId: 'fixture-gemini-browser', tab: 61, documentId: 'long-text-fixture', navigationEpoch: 0 };
const stage = (text = original) => stageInputAttachment({ text, automaticLongText: true }, new Set());
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const stored = (text: string) => ({ text, chars: text.length, truncated: false });

beforeEach(async () => {
  dir = await makeTempDir('gf-long-text-');
  initConfigPath(dir);
  await saveConfig({ ...defaultConfig(), readOnly: false, capabilities: { ...defaultConfig().capabilities, read: true } });
  initDurableStore(dir); initSessionStore(dir); resetInputForTests();
  configureInputDelivery({ changed: () => {}, applyAutomation: async () => {}, recordDelivered: recordDeliveredInput });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await flushSessions(); await flushDurable(); resetInputForTests(); resetSessionStoreForTests(); resetDurableForTests();
  await removeTempDir(dir);
});

async function newInput(text = original) {
  const conversationId = randomUUID().replaceAll('-', '').slice(0, 16);
  const session = await createSession({ conversationId, title: 'Long text fixture', provider: 'gemini' });
  const file = await stage(text);
  const id = randomUUID();
  const args = { id, sessionId: session.id, provider: 'gemini' as const, text: longTextInstruction(file),
    mode: 'auto' as const, dueAt: 0, model: null, reasoningEffort: null, attachments: [file] };
  return { session, conversationId, file, id, args };
}

it('preserves exact UTF-8, validates digest and refuses invalid or oversized Unicode', async () => {
  const file = await stage();
  expect(file.longText).toMatchObject({ sha256: digest(original), chars: original.length });
  expect(file.size).toBe(Buffer.byteLength(original));
  expect((await readStagedLongText(file)).toString('utf8')).toBe(original);
  await expect(validateInputAttachments([{ ...file, longText: { ...file.longText!, sha256: '0'.repeat(64) } }])).rejects.toThrow();
  await expect(stage('x'.repeat(12000) + '\uD800')).rejects.toThrow('valid Unicode');
  await expect(stage('🎈'.repeat(Math.floor(GEMINI_LONG_TEXT_MAX_BYTES / 4) + 1))).rejects.toThrow('8 MiB');
  const corrupted = Buffer.from(original); corrupted[0] = corrupted[0]! ^ 1;
  await fs.writeFile(path.join(dir, 'input-attachments', file.id), corrupted);
  await expect(readStagedLongText(file)).rejects.toThrow('integrity');
});

it('commits only the owned authorized document and keeps exact bytes after cleanup, cold restore and rebind', async () => {
  const { session, conversationId, file, id, args } = await newInput();
  await enqueueInput(args);
  expect(await claimBrowserInput(id, owner, conversationId, true)).toBeNull();
  const claim = await claimBrowserInput(id, owner, conversationId, true, { document });
  expect(claim).toMatchObject({ id, geminiClaimDocument: document });
  expect(await claimBrowserInput(id, owner, conversationId, true, { document: { ...document, browserId: 'other' } })).toBeNull();
  expect(await acknowledgeBrowserInput(id, owner, conversationId, 'user-1')).toBe(false);
  expect(await authorizeBrowserInput(id, owner, conversationId)).toBe(true);
  expect(await acknowledgeBrowserInput(id, owner, conversationId, 'user-1')).toBe(true);
  expect(await acknowledgeBrowserInput(id, owner, conversationId, 'user-1')).toBe(true);
  expect(await acknowledgeBrowserInput(id, owner, conversationId, 'different-user')).toBe(false);
  expect((await listInputs()).find(row => row.id === id)).toMatchObject({ historyRecorded: true, state: 'sent' });
  const first = (await readEvents(session.id)).find(row => row.kind === 'user_message')!;
  expect(first).toMatchObject({ inputId: id, inputDelivery: 'confirmed',
    wireTokenEstimate: expect.any(Number), assets: [{ id: digest(original).slice(0, 32) + '.txt', bytes: file.size }] });
  expect((await getSession(session.id))!.contextTokens).toBeGreaterThanOrEqual(Math.ceil(original.length / 4));
  // A sparse native echo with empty assets and a false estimate cannot remove the archive.
  await upsertMessageEvent(session.id, { source: 'extension', kind: 'user_message', time: Date.now(), messageId: 'user-1',
    message: stored(args.text), assets: [], wireTokenEstimate: 1, authoredText: 'short echo' });
  const users = (await readEvents(session.id)).filter(row => row.kind === 'user_message');
  expect(users).toHaveLength(1);
  expect(users[0]).toMatchObject({ attachments: [file], wireTokenEstimate: (first as any).wireTokenEstimate, authoredText: (first as any).authoredText });
  expect(outboxRetainsAttachment(file.id)).toBe(false);
  await fs.utimes(path.join(dir, 'input-attachments', file.id), new Date(0), new Date(0));
  await stageInputAttachment({ text: 'next' }, { has: outboxRetainsAttachment });
  await expect(fs.stat(path.join(dir, 'input-attachments', file.id))).rejects.toMatchObject({ code: 'ENOENT' });
  const brief = await buildLocalHistoryBrief(session.id);
  expect(brief.text).toContain(file.id);
  expect(brief.text).toContain(digest(original));
  expect(brief.text).toContain('read_session_document');
  expect(brief.preservesDocuments).toBe(true);
  const newConversation = randomUUID().replaceAll('-', '').slice(0, 16);
  expect(await rebindSession(session.id, conversationId, newConversation)).toBe(true);
  await flushSessions(); resetSessionStoreForTests(); initSessionStore(dir);
  expect((await getSession(session.id))?.conversationId).toBe(newConversation);
  expect((await recordedLongText(session.id, file.id))?.text).toBe(original);
  const chunks: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const chunk = await recordedLongTextChunk(session.id, file.id, offset);
    expect(chunk).not.toBeNull();
    expect(chunk!.sha256).toBe(digest(original));
    expect(chunk!.offset).toBe(offset);
    expect(JSON.stringify(chunk!.text).length).toBeLessThanOrEqual(7000);
    chunks.push(chunk!.text);
    offset = chunk!.nextOffset;
  }
  expect(chunks.join('')).toBe(original);
  expect(await recordedLongTextChunk(session.id, file.id, original.indexOf('🎈') + 1)).toBeNull();
  const other = await createSession({ title: 'Another session', provider: 'gemini' });
  expect(await recordedLongText(other.id, file.id)).toBeNull();
  expect(await recordedLongText(session.id, '../config')).toBeNull();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 30 * 24 * 3600000);
  await clearImageStorage('old-chats-gib');
  expect((await recordedLongText(session.id, file.id))?.text).toBe(original);
});

it('fits four lossless context document pages into a native MCP draft', async () => {
  const text = original + '"\\\r\n\t\u0000\u{1F388}'.repeat(4000);
  const { session, conversationId, file, id, args } = await newInput(text);
  await enqueueInput(args);
  expect(await claimBrowserInput(id, owner, conversationId, true, { document })).not.toBeNull();
  expect(await authorizeBrowserInput(id, owner, conversationId)).toBe(true);
  expect(await acknowledgeBrowserInput(id, owner, conversationId, 'user-context-pages')).toBe(true);
  const chunks: string[] = [], envelopes: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await recordedLongTextChunk(session.id, file.id, offset, EXPANDED_LONG_TEXT_CHUNK_CHARS, GEMINI_CONTEXT_PAGE_ENVELOPE_LIMIT);
    expect(page).not.toBeNull();
    expect(page!.sha256).toBe(digest(text));
    expect(page!.offset).toBe(offset);
    expect(page!.nextOffset === null || page!.nextOffset > offset).toBe(true);
    const envelope = JSON.stringify({ callId: 'gemini-' + 'a'.repeat(64), name: 'read_session_document', ok: true, result: JSON.stringify(page) });
    expect(JSON.stringify(JSON.stringify(page)).length).toBeLessThanOrEqual(GEMINI_CONTEXT_PAGE_ENVELOPE_LIMIT);
    envelopes.push(envelope); chunks.push(page!.text);
    offset = page!.nextOffset;
  }
  expect(chunks.join('')).toBe(text);
  expect(envelopes.length).toBeGreaterThanOrEqual(4);
  for (let i = 0; i < envelopes.length; i += 4)
    expect(envelopes.slice(i, i + 4).join('\n\n').length + 512).toBeLessThan(24000);
});

it('keeps every archived document in the bounded Gemini resume prefix', async () => {
  const { session, conversationId, args } = await newInput();
  const documents = [];
  for (const [i, size] of [30000, 64000, 128000].entries()) {
    const text = `DOCUMENT-${i}\r\n` + 'Tiếng Việt 🎈 '.repeat(size) + `\nEND-${i}`;
    const file = await stage(text);
    const id = randomUUID();
    await enqueueInput({ ...args, id, attachments: [file], text: longTextInstruction(file) });
    expect(await claimBrowserInput(id, owner, conversationId, true, { document })).not.toBeNull();
    expect(await authorizeBrowserInput(id, owner, conversationId)).toBe(true);
    expect(await acknowledgeBrowserInput(id, owner, conversationId, `user-${i}`)).toBe(true);
    documents.push({ file, text });
  }
  const result = await synthesizeLocalHistoryBrief(session.id);
  expect(resumeBootstrapText(result.summary, 'x'.repeat(64)).length).toBeLessThanOrEqual(GEMINI_RESUME_PREFIX_CHARS);
  for (const { file, text } of documents) {
    expect(result.summary).toContain(file.id);
    expect(result.summary).toContain(digest(text));
    expect((await recordedLongText(session.id, file.id))?.text).toBe(text);
  }
});

it('fails closed for missing or corrupt archive, and does not replay ambiguous authorized Send', async () => {
  const { session, conversationId, file, id, args } = await newInput();
  await enqueueInput(args);
  await claimBrowserInput(id, owner, conversationId, true, { document });
  expect(await authorizeBrowserInput(id, owner, conversationId)).toBe(true);
  expect(await failBrowserInput(id, owner, 'Native Send receipt was not confirmed.')).toBe(true);
  expect(await claimBrowserInput(id, owner, conversationId, true, { document })).toBeNull();
  expect(await recoverUnsentLongText(id)).toBeNull();
  expect(outboxRetainsAttachment(file.id)).toBe(true);
  // A late exact receipt confirms the same Send only, never a replay.
  expect(await acknowledgeBrowserInput(id, owner, conversationId, 'late-user')).toBe(true);
  const asset = path.join(dir, 'sessions', session.id, 'assets', digest(original).slice(0, 32) + '.txt');
  await fs.writeFile(asset, Buffer.alloc(file.size, 65));
  expect(await recordedLongText(session.id, file.id)).toBeNull();
  await expect(buildLocalHistoryBrief(session.id)).rejects.toThrow('missing or changed');
  await fs.unlink(asset);
  expect(await recordedLongTextChunk(session.id, file.id, 0)).toBeNull();
});

it('refuses Task, image mixes, invalid original and an unverified Send; retains proved-unsent bytes for recovery', async () => {
  const { conversationId, file, id, args } = await newInput();
  await expect(enqueueInput({ ...args, geminiChatMode: 'task' })).rejects.toThrow('Automatic long text');
  await expect(enqueueInput({ ...args, text: 'not the original document instruction' })).rejects.toThrow('Automatic long text');
  await enqueueInput(args);
  await claimBrowserInput(id, owner, conversationId, true, { document });
  await failBrowserInput(id, owner, 'Attachment upload was not confirmed.');
  expect(await recoverUnsentLongText(id)).toBe(original);
  expect(outboxRetainsAttachment(file.id)).toBe(true);
  expect(await authorizeBrowserInput(id, owner, conversationId)).toBe(false);
  expect(getConfig().sessions.record).toBe(true);
});
