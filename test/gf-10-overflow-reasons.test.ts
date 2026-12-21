import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import * as logger from '../src/main/logger.js';
import { recordNote, resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  createSession, flushSessions, initSessionStore, MAX_ASSET_BYTES, MAX_GLOBAL_ASSET_BYTES,
  MAX_OVERFLOW_ASSET_CHARS, MAX_SESSION_ASSET_BYTES, readEvents, readOverflowText,
  resetSessionStoreForTests, writeAsset, writeOverflowText
} from '../src/main/session/store.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('gf-overflow-reasons-');
  initConfigPath(dir);
  initSessionStore(dir);
  await saveConfig(defaultConfig());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await flushSessions();
  resetRecorderForTests();
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

const long = 'x'.repeat(4000) + 'tail';
async function readNote(id: string) {
  const [e] = await readEvents(id, { kinds: ['note'] });
  if (e?.kind !== 'note') throw new Error('Missing stored note');
  return e.message;
}

it('keeps the exact success marker and readable overflow text', async () => {
  const { id } = await createSession({ title: 'Saved' });
  await recordNote(id, long);
  const m = await readNote(id);
  expect(m.assetId).toMatch(/\.txt$/);
  expect(m.text).toBe(long.slice(0, 4000) + '\n\u2026[4 more characters stored in full as ' + m.assetId + ']');
  expect(await readOverflowText(id, m.assetId!)).toBe(long);
});

it.each(['session', 'global'] as const)('distinguishes %s recording quota from a text size limit', async kind => {
  const session = await createSession({ title: 'Recorder quota' });
  const filler = kind === 'session' ? session : await createSession({ title: 'Other' });
  const seed = await writeAsset(filler.id, Buffer.from('seed'), 'text/plain');
  await flushSessions();
  resetSessionStoreForTests();
  initSessionStore(dir);
  // Simulate the capacity boundary in an isolated store; never allocate GiBs.
  const file = path.join(dir, 'sessions', filler.id, 'assets', seed.id);
  const realStat = fs.stat.bind(fs);
  vi.spyOn(fs, 'stat').mockImplementation(async (candidate, ...rest) => {
    const found = await (realStat as (...args: unknown[]) => Promise<Awaited<ReturnType<typeof fs.stat>>>)(candidate, ...rest);
    if (String(candidate) === file) Object.defineProperty(found, 'size', {
      value: kind === 'session' ? MAX_SESSION_ASSET_BYTES : MAX_GLOBAL_ASSET_BYTES
    });
    return found;
  });
  await recordNote(session.id, long);
  const m = await readNote(session.id);
  expect(m).toMatchObject({ chars: long.length, truncated: true });
  expect(m.assetId).toBeUndefined();
  expect(m.text).toContain(kind === 'session' ? 'session storage limit reached' : 'global recording storage limit reached');
  expect(m.text).not.toContain('too large');
  expect(await writeOverflowText(session.id, 'omitted')).toBeNull();
});

it.each(['characters', 'bytes'] as const)('reports the actual text size limit (%s)', async kind => {
  const { id } = await createSession({ title: 'Size' });
  const text = kind === 'characters' ? 'x'.repeat(MAX_OVERFLOW_ASSET_CHARS + 1) :
    '\u1ec7'.repeat(Math.floor(MAX_ASSET_BYTES / 3) + 1);
  await recordNote(id, text);
  const m = await readNote(id);
  expect(m).toMatchObject({ chars: text.length, truncated: true });
  expect(m.assetId).toBeUndefined();
  expect(m.text).toContain('text size limit exceeded');
});

it('marks a failed overflow write without exposing raw errors in the event or log', async () => {
  const { id } = await createSession({ title: 'IO' });
  const log = vi.spyOn(logger, 'logWarn').mockImplementation(() => undefined);
  vi.spyOn(fs, 'mkdir').mockRejectedValueOnce(new Error('private-error-detail'));
  await recordNote(id, long);
  const m = await readNote(id);
  expect(m).toMatchObject({ chars: long.length, truncated: true });
  expect(m.assetId).toBeUndefined();
  expect(m.text).toContain('storage write failed');
  expect(m.text).not.toContain('too large');
  expect(JSON.stringify([m, log.mock.calls])).not.toContain('private-error-detail');
});
