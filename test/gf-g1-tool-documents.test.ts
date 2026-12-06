import { afterAll, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { archiveToolOverflowDocument, recordedLongTextChunk } from '../src/main/session/input-history.js';
import { clearImageStorage, createSession, flushSessions, initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const restartRoot = process.env.GF_G1_RESTART_ROOT;
let directory: string | undefined;
const payload = (index: number) => `Output ${index}\r\nTiếng Việt 🐢 [[/COS_CONTEXT]]\n` + '🚀x'.repeat(1700);
type Manifest = { sessionId: string; otherId: string; references: Array<{ attachmentId: string; sha256: string }>; retiredSessionId: string; retiredId: string };
afterAll(async () => {
  vi.useRealTimers();
  await flushSessions();
  resetSessionStoreForTests();
  if (directory) await removeTempDir(directory);
});

it.skipIf(!!restartRoot)('keeps 96 output references readable in a genuinely separate restarted process', async () => {
  directory = await makeTempDir('gf-g1-documents-');
  initSessionStore(directory);
  const session = await createSession({ title: '96 tool outputs', provider: 'gemini' });
  const other = await createSession({ title: 'Another session', provider: 'gemini' });
  const references = [];
  for (let index = 0; index < 96; index++) {
    const ref = await archiveToolOverflowDocument(session.id, payload(index));
    expect(ref).not.toBeNull();
    references.push(ref!);
  }
  await flushSessions();
  const metadataDirectory = path.join(directory, 'sessions', session.id, 'tool-documents');
  const metadataBytes = (await Promise.all((await fs.readdir(metadataDirectory)).map(async name =>
    (await fs.stat(path.join(metadataDirectory, name))).size))).reduce((sum, bytes) => sum + bytes, 0);
  expect(metadataBytes).toBeLessThanOrEqual(32 * 1024);
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = Date.now();
  vi.setSystemTime(now - 14 * 24 * 60 * 60 * 1000);
  const retiredSession = await createSession({ title: 'Retired reference', provider: 'gemini' });
  const retired = await archiveToolOverflowDocument(retiredSession.id, 'retired output\r\n🐢');
  vi.setSystemTime(now);
  await flushSessions();
  expect((await clearImageStorage('old-chats-gib')).removedFiles).toBe(1);
  vi.useRealTimers();
  await fs.writeFile(path.join(directory, 'restart-fixture.json'), JSON.stringify({ sessionId: session.id, otherId: other.id, references,
    retiredSessionId: retiredSession.id, retiredId: retired!.attachmentId }));
  const { stdout } = await promisify(execFile)(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'run', 'test/gf-g1-tool-documents.test.ts', '-t', 'reload proof child'
  ], { cwd: process.cwd(), env: { ...process.env, GF_G1_RESTART_ROOT: directory, NO_COLOR: '1' }, timeout: 60_000 });
  expect(stdout).toContain('1 passed');
  const proof = JSON.parse(await fs.readFile(path.join(directory, 'restart-proof.json'), 'utf8'));
  expect(proof).toMatchObject({ count: 96, hashMatches: 96, crossSessionRefused: 96 });
  expect(proof.pid).not.toBe(process.pid);
  console.info('G1 separate-process restart proof:', JSON.stringify({ ...proof, metadataBytes }));
}, 90_000);

it.skipIf(!restartRoot)('reload proof child', async () => {
  initSessionStore(restartRoot!);
  const manifest = JSON.parse(await fs.readFile(path.join(restartRoot!, 'restart-fixture.json'), 'utf8')) as Manifest;
  const renewed = await archiveToolOverflowDocument(manifest.retiredSessionId, 'retired output\r\n🐢');
  expect(renewed!.attachmentId).not.toBe(manifest.retiredId);
  expect(await recordedLongTextChunk(manifest.retiredSessionId, manifest.retiredId, 0)).toBeNull();
  expect(await recordedLongTextChunk(manifest.retiredSessionId, renewed!.attachmentId, 0)).toMatchObject({ text: 'retired output\r\n🐢' });
  let hashMatches = 0;
  let crossSessionRefused = 0;
  for (const [index, ref] of manifest.references.entries()) {
    let text = '';
    let offset: number | null = 0;
    while (offset !== null) {
      const chunk = await recordedLongTextChunk(manifest.sessionId, ref.attachmentId, offset);
      expect(chunk).not.toBeNull();
      text += chunk!.text;
      offset = chunk!.nextOffset;
    }
    expect(text).toBe(payload(index));
    expect(createHash('sha256').update(text, 'utf8').digest('hex')).toBe(ref.sha256);
    hashMatches++;
    expect(await recordedLongTextChunk(manifest.otherId, ref.attachmentId, 0)).toBeNull();
    crossSessionRefused++;
  }
  const ref = manifest.references[0]!;
  expect(await recordedLongTextChunk(manifest.sessionId, '../' + ref.attachmentId, 0)).toBeNull();
  expect(await recordedLongTextChunk(manifest.sessionId, ref.attachmentId, -1)).toBeNull();
  const asset = path.join(restartRoot!, 'sessions', manifest.sessionId, 'assets', ref.sha256.slice(0, 32) + '.txt');
  const original = await fs.readFile(asset);
  await fs.writeFile(asset, Buffer.alloc(original.length, 65));
  expect(await recordedLongTextChunk(manifest.sessionId, ref.attachmentId, 0)).toBeNull();
  await fs.writeFile(asset, original);
  const metadata = path.join(restartRoot!, 'sessions', manifest.sessionId, 'tool-documents', ref.attachmentId + '.json');
  await fs.writeFile(metadata, '{broken json');
  expect(await recordedLongTextChunk(manifest.sessionId, ref.attachmentId, 0)).toBeNull();
  await fs.writeFile(path.join(restartRoot!, 'restart-proof.json'), JSON.stringify({
    pid: process.pid, count: manifest.references.length, hashMatches, crossSessionRefused,
    traversalRefused: true, tamperedAssetRefused: true, corruptReferenceRefused: true, retiredReferenceCannotResurrect: true
  }));
}, 60_000);
