import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { archiveToolOverflowDocument, recordedLongTextChunk } from '../src/main/session/input-history.js';
import { clearImageStorage, createSession, indexedSessions, initSessionStore, readAsset, resetSessionStoreForTests, writeAsset } from '../src/main/session/store.js';
import { faultGate, makeTempDir, removeTempDir } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDZkAAAAASUVORK5CYII=', 'base64');
const output = 'Fixture output\r\nTiếng Việt 🐢\n';

it.each(['metadata', 'asset'] as const)('preserves reference and bytes when cleanup %s I/O fails', async phase => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now - 14 * 24 * 60 * 60 * 1000);
  const session = await createSession({ title: 'Failed cleanup', provider: 'gemini' });
  const reference = await archiveToolOverflowDocument(session.id, output);
  vi.setSystemTime(now);
  const rename = fs.rename.bind(fs);
  const unlink = fs.unlink.bind(fs);
  const failure = Object.assign(new Error('fixture I/O failure'), { code: 'EACCES' });
  if (phase === 'metadata') vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to).endsWith('.json.retired')) throw failure;
    return rename(from, to);
  });
  else vi.spyOn(fs, 'unlink').mockImplementation(async file => {
    if (path.basename(String(file)).startsWith('.cleanup-')) throw failure;
    return unlink(file);
  });
  await expect(clearImageStorage('old-chats-gib')).rejects.toThrow('fixture I/O failure');
  vi.restoreAllMocks();
  expect(await recordedLongTextChunk(session.id, reference!.attachmentId, 0)).toMatchObject({ text: output });
});
let directory: string;

beforeEach(async () => {
  directory = await makeTempDir('gf-g1-archive-cleanup-');
  initSessionStore(directory);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetSessionStoreForTests();
  await removeTempDir(directory);
});

it.each([
  { mode: 'all', bytes: PNG, mime: 'image/png' },
  { mode: 'old-chats-gib', bytes: Buffer.from(output), mime: 'text/plain' }
] as const)('publishes a readable result when $mode cleanup owns the same session’s asset queue', async ({ mode, bytes, mime }) => {
  const now = Date.UTC(2026, 10, 30);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now - 14 * 24 * 60 * 60 * 1000);
  const session = await createSession({ title: 'Archive and cleanup', provider: 'gemini' });
  const prior = await writeAsset(session.id, bytes, mime);
  vi.setSystemTime(now);

  const inventory = faultGate();
  const sessionsDirectory = path.join(directory, 'sessions');
  const opendir = fs.opendir.bind(fs);
  let held = false;
  const spy = vi.spyOn(fs, 'opendir').mockImplementation(async (name, options) => {
    if (!held && name === sessionsDirectory) {
      held = true;
      await inventory.hold();
    }
    return opendir(name, options);
  });

  try {
    const cleanup = clearImageStorage(mode);
    await inventory.entered;
    // Cleanup already owns the asset queue. Let archive reach its first queue boundary
    // before the cleanup scans the same session and tries to retire an actual file.
    const archive = archiveToolOverflowDocument(session.id, output);
    await setImmediate();
    inventory.release();

    const [removed, reference] = await Promise.all([cleanup, archive]);
    expect(removed).toMatchObject({ removedFiles: 1, freedBytes: bytes.length });
    expect(reference).not.toBeNull();
    const sha256 = createHash('sha256').update(output).digest('hex');
    expect(reference).toMatchObject({ sha256, totalBytes: Buffer.byteLength(output) });
    expect(await recordedLongTextChunk(session.id, reference!.attachmentId, 0)).toMatchObject({
      sha256, text: output, nextOffset: null
    });
    // Old-chat cleanup removes the old identical text. The later archive stores it again.
    expect(await readAsset(session.id, prior.id)).toEqual(mode === 'all' ? null : Buffer.from(output));
  } finally {
    inventory.release();
    spy.mockRestore();
  }
}, 10_000);

it.each(['rename', 'temporary-cleanup'] as const)('refuses a retired pointer selected during metadata %s', async (phase) => {
  const now = Date.UTC(2026, 10, 30);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now - 14 * 24 * 60 * 60 * 1000);
  const session = await createSession({ title: 'Cleanup during publication', provider: 'gemini' });
  await writeAsset(session.id, Buffer.from(output), 'text/plain');
  vi.setSystemTime(now);
  // Warm the attachment catalog so cleanup selects immediately after inventory.
  await indexedSessions();

  const publication = faultGate();
  const scanned = faultGate();
  const sessionsDirectory = path.join(directory, 'sessions');
  const metadataDirectory = path.join(sessionsDirectory, session.id, 'tool-documents');
  const rename = fs.rename.bind(fs);
  const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (phase === 'rename' && path.dirname(String(to)) === metadataDirectory) await publication.hold();
    return rename(from, to);
  });
  const unlink = fs.unlink.bind(fs);
  const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async file => {
    if (phase === 'temporary-cleanup' && path.dirname(String(file)) === metadataDirectory && String(file).endsWith('.json.tmp'))
      await publication.hold();
    return unlink(file);
  });
  const opendir = fs.opendir.bind(fs);
  let held = false;
  const scanSpy = vi.spyOn(fs, 'opendir').mockImplementation(async (name, options) => {
    const handle = await opendir(name, options);
    if (!held && name === sessionsDirectory) {
      held = true;
      const iterate = handle[Symbol.asyncIterator].bind(handle);
      handle[Symbol.asyncIterator] = async function* () {
        yield* iterate();
        await scanned.hold();
        return undefined;
      };
    }
    return handle;
  });

  try {
    const archive = archiveToolOverflowDocument(session.id, output);
    await publication.entered;
    const cleanup = clearImageStorage('old-chats-gib');
    await scanned.entered;
    scanned.release();
    await setImmediate();
    publication.release();

    const [saved, removed] = await Promise.allSettled([archive, cleanup]);
    expect(removed).toMatchObject({ status: 'fulfilled' });
    if (saved.status === 'fulfilled') {
      expect(saved.value).not.toBeNull();
      expect(await recordedLongTextChunk(session.id, saved.value!.attachmentId, 0)).toMatchObject({ text: output });
    } else {
      expect(saved.reason).toEqual(expect.objectContaining({ message: expect.stringMatching(/retired|verification/i) }));
      expect(await fs.readdir(metadataDirectory)).toEqual([]);
    }
  } finally {
    scanned.release();
    publication.release();
    scanSpy.mockRestore();
    renameSpy.mockRestore();
    unlinkSpy.mockRestore();
  }
}, 10_000);
