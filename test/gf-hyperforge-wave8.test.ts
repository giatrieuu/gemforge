/**
 * Wave 8 Extreme-Performance & Long-Session Soak Verification Suite:
 *  1. B1: Streaming Canonical Message Write Coalescing, `turn_end` Flush & `deleteSession` Timer Cancellation
 *  2. B3: O(M) Canonical Message Fast-Path, O(log E) Sparse Byte-Offset Index (`journalOffsetIndex`) & `hasActiveSessionWork`
 *  3. B5 + F1: Hybrid `node:sqlite` FTS5 Off-Thread Search Accelerator, `CACHE_CHARS <= 1_500_000` Bound & Staleness Safety
 *  4. G1 + G2: Direct In-Process `/mcp-bridge/call` Dispatch, Read-Only vs Mutating Ledger Fence & `hasMcpBridgeAttachmentRecord`
 *  5. C1–C4: Extension `domEpoch` Synchronous `takeRecords()` Invalidation & `fiber.js` `stampedFiberNodes` O(Stamped) Cleanup
 *  6. I2 + I4 + H1: Whole-Buffer Lezer `renderUnifiedDiff`, Live `addBoundedSet`, Zero `.answer-export` Listener Leak & Long-Session Soak
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd())
}));

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    once: vi.fn(),
    getPath: electronMocks.getPath,
    getAppPath: electronMocks.getAppPath,
    isPackaged: false,
    getVersion: () => '2.1.54'
  },
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn()
  },
  BrowserWindow: class {},
  dialog: {},
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  nativeTheme: { themeSource: 'system' }
}));

vi.mock('../src/main/browser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/browser.js')>()),
  isPreferredBrowserRunning: async () => true,
  openInPreferredBrowser: async () => 'chrome.exe'
}));

vi.mock('../src/main/browser-startup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/browser-startup.js')>()),
  wakeBrowserUrl: vi.fn(async () => true)
}));

vi.mock('../src/main/extension-path.js', () => ({
  extensionDir: () => process.cwd(),
  shippedExtensionBuild: () => null,
  extensionUpdateOffer: () => null,
  prepareExtensionUpdate: () => null,
  splitGeminiExtensionBuild: () => null
}));

vi.mock('../src/renderer/workspace-terminal.js', () => ({
  createWorkspaceTerminal: () => ({
    update: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    hasTabs: () => false,
    tabs: vi.fn(() => []),
    newTab: vi.fn(() => null),
    selectTab: vi.fn(),
    closeTab: vi.fn()
  })
}));

vi.mock('../src/renderer/pet.js', () => ({
  initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false })
}));

vi.mock('../src/renderer/file-code-editor.js', () => ({
  createProjectDiffViewer: async ({ parent }: { parent: HTMLElement }) => {
    const view = parent.ownerDocument.createElement('pre');
    parent.append(view);
    return { destroy: () => view.remove(), language: 'TypeScript' };
  }
}));

import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import * as sessionStore from '../src/main/session/store.js';
import {
  appendEvent,
  createSession,
  deleteSession,
  endSession,
  evictIdleOpenSessions,
  flushSessions,
  hasActiveSessionWork,
  initSessionStore,
  openSessionCount,
  peekCachedSessionSummary,
  readEvents,
  readRecentEvents,
  resetSessionStoreForTests,
  sessionSearchIndexPath,
  sessionsRoot,
  setSessionGeminiSlot,
  upsertMessageEvent
} from '../src/main/session/store.js';
import {
  resetSessionSearchForTests,
  searchIndexingSettled,
  searchSessions,
  sessionSearchCacheStats
} from '../src/main/session/search.js';
import { querySearchWorkerCandidates } from '../src/main/session/search-worker.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { configureInputDelivery, enqueueInput, resetInputForTests } from '../src/main/session/input.js';
import { resetGeminiUsageForTests } from '../src/main/session/usage.js';
import { onSwarmPersistNow, resetAgentsForTests } from '../src/main/agents.js';
import { observeGeminiModels, resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetReleasedCallsForTests } from '../src/main/mcp/call-context.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint, publishedMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  CHAT_SILENCE_MS,
  DEFAULT_PORTS,
  DELIBERATE_SILENCE_MS,
  hasMcpBridgeAttachmentRecord,
  pruneBridgeRuntimeCaches,
  resetBridgeForTests,
  selectGeminiEnrollment,
  shutdownBridge,
  startBridge,
  sweepStaleSwarm
} from '../src/main/bridge.js';
import { CHAT_ACTIVE_MS } from '../src/shared/session.js';
import { renderUnifiedDiff, unifiedDiffLines } from '../src/renderer/unified-diff.js';
import type { SessionEvent, SessionSummary, StoredText } from '../src/shared/session.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const chatgptDomSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

function stored(text: string): StoredText {
  return { text, chars: text.length, truncated: false };
}

function makeToolCallEvent(idx: number, conversationId: string | null, time: number, tool = 'read') {
  return {
    time,
    source: 'mcp' as const,
    kind: 'tool_call' as const,
    call: {
      callId: `w8-call-${idx}`,
      tool,
      attribution: 'request_id' as const,
      requestId: `w8-req-${idx}`,
      conversationId,
      attributionMethod: 'request_id' as const,
      args: stored(`{"paths":["/ws/mod-${idx}.ts"]}`),
      result: stored(`output-${idx}: ${'line-data-'.repeat(24)}`),
      outcome: 'ok' as const,
      durationMs: 2,
      summary: { title: `Read mod-${idx}.ts`, tone: 'neutral' as const, kind: 'read' as const },
      changes: [],
      assets: []
    }
  };
}

function httpJson(
  urlStr: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any; text: string }> {
  const url = new URL(urlStr);
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...(payload !== undefined
            ? {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'content-length': Buffer.byteLength(payload)
              }
            : {}),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: any = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, text });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function initTempRuntime(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  resetSessionSearchForTests();
  await saveConfig({
    ...defaultConfig(),
    sessions: { ...defaultConfig().sessions, record: true },
    multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
  });
  return dir;
}

async function teardownTempRuntime(dir: string | null): Promise<void> {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await searchIndexingSettled().catch(() => undefined);
  resetSessionSearchForTests();
  await flushDurable().catch(() => undefined);
  resetGeminiUsageForTests();
  resetInputForTests();
  configureInputDelivery(noopDeliveryHooks);
  onSwarmPersistNow(null);
  resetAgentsForTests();
  resetRecorderForTests();
  resetGeminiModelsForTests();
  resetBlockedChatsForTests();
  resetReleasedCallsForTests();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
}

// ============================================================================
// 1. B1 — Streaming Canonical Message Write Coalescing & Durability
// ============================================================================

describe('Wave 8 B1: Streaming canonical message write coalescing & durability', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('coalesces 25 streaming chunks while serving chunk 25 immediately with 0 ms lag, and persists durably on finalization', async () => {
    dir = await initTempRuntime('gf-w8-b1-coalesce-');
    const session = await createSession({
      conversationId: 'w8-b1-conv-0001',
      provider: 'gemini',
      title: 'B1 Streaming Coalescing'
    });
    await flushSessions();

    const messageDirToken = `${path.sep}messages${path.sep}`;
    let messageShardRenames = 0;
    const origRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (String(newPath).includes(messageDirToken) && String(newPath).endsWith('.json')) {
        messageShardRenames += 1;
      }
      return origRename(oldPath, newPath);
    });

    const baseTime = Date.now();
    const messageId = 'a-b1-stream-1';
    for (let chunk = 1; chunk <= 25; chunk++) {
      await upsertMessageEvent(session.id, {
        kind: 'assistant_message',
        source: 'extension',
        time: baseTime + chunk,
        turnId: 't-b1-1',
        messageId,
        state: 'streaming',
        final: false,
        message: stored(`Chunk #${chunk}: ${'streaming-payload-'.repeat(chunk)}`)
      });
    }

    // Immediate in-memory read with 0 ms lag sees chunk 25 right away
    const immediate = await readRecentEvents(session.id, 10, { kinds: ['assistant_message'] });
    expect(immediate).toHaveLength(1);
    expect(immediate[0]?.kind).toBe('assistant_message');
    if (immediate[0]?.kind === 'assistant_message') {
      expect(immediate[0].message.text).toContain('Chunk #25:');
      expect(immediate[0].state).toBe('streaming');
      expect(immediate[0].final).toBe(false);
    }

    // Disk shard renames are dramatically coalesced (<< 25; typically 0 within the 350ms window)
    const streamingRenames = messageShardRenames;
    expect(streamingRenames).toBeLessThan(5);

    // Finalize message -> immediately flushes canonical shard durably
    const finalText = `Finalized answer after 25 chunks (${'done-'.repeat(12)})`;
    await upsertMessageEvent(session.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: baseTime + 26,
      turnId: 't-b1-1',
      messageId,
      state: 'final',
      final: true,
      message: stored(finalText)
    });
    expect(messageShardRenames).toBeGreaterThan(streamingRenames);
    expect(messageShardRenames).toBeLessThan(8);
    await flushSessions();

    // Cold reopen proves 100% durability of finalized canonical message
    resetSessionStoreForTests();
    initSessionStore(dir);
    const coldEvents = await readEvents(session.id, { kinds: ['assistant_message'] });
    expect(coldEvents).toHaveLength(1);
    expect(coldEvents[0]?.kind).toBe('assistant_message');
    if (coldEvents[0]?.kind === 'assistant_message') {
      expect(coldEvents[0].message.text).toBe(finalText);
      expect(coldEvents[0].final).toBe(true);
      expect(coldEvents[0].state).toBe('final');
    }
  });

  it('flushes pending streaming shard immediately on turn_end and cancels timers cleanly on deleteSession with zero unhandled rejections', async () => {
    dir = await initTempRuntime('gf-w8-b1-lifecycle-');

    // Part A: `turn_end` flushes pending streaming shard to disk without waiting 350ms or calling flushSessions()
    const sTurnEnd = await createSession({
      conversationId: 'w8-b1-turnend-0001',
      provider: 'gemini',
      title: 'B1 TurnEnd Flush'
    });
    const now = Date.now();
    const messageId = 'a-b1-turnend-msg';
    const expectedShard = path.join(
      sessionsRoot(),
      sTurnEnd.id,
      'messages',
      `${createHash('sha256').update(`assistant_message\u0000${messageId}`).digest('hex')}.json`
    );

    await upsertMessageEvent(sTurnEnd.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: now,
      turnId: 't-end-1',
      messageId,
      state: 'streaming',
      final: false,
      message: stored('Partial text flushed by turn_end')
    });
    // Still debounced: shard has not been written yet
    await expect(fs.stat(expectedShard)).rejects.toMatchObject({ code: 'ENOENT' });

    await appendEvent(sTurnEnd.id, {
      kind: 'turn_end',
      source: 'extension',
      time: now + 5,
      turnId: 't-end-1',
      outcome: 'completed'
    });

    // Shard MUST now exist durably on disk immediately after turn_end
    const shardRaw = JSON.parse(await fs.readFile(expectedShard, 'utf8'));
    expect(shardRaw.message.text).toBe('Partial text flushed by turn_end');

    // Cold reopen without flushSessions() still recovers the flushed streaming shard cleanly
    resetSessionStoreForTests();
    initSessionStore(dir);
    const recovered = await readEvents(sTurnEnd.id, { kinds: ['assistant_message'] });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.kind === 'assistant_message' ? recovered[0].message.text : '').toBe(
      'Partial text flushed by turn_end'
    );

    // Part B: `deleteSession` cancels pending debounce timers with zero unhandled rejections
    const sDelete = await createSession({
      conversationId: 'w8-b1-delete-0001',
      provider: 'gemini',
      title: 'B1 Delete Timer Cancel'
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      await upsertMessageEvent(sDelete.id, {
        kind: 'assistant_message',
        source: 'extension',
        time: now + 10,
        turnId: 't-del-1',
        messageId: 'a-b1-del-msg',
        state: 'streaming',
        final: false,
        message: stored('Will be deleted before 350ms debounce fires')
      });

      let postDeleteWrites = 0;
      const origWriteFile = fs.writeFile.bind(fs);
      vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, opts) => {
        if (String(file).includes(sDelete.id)) postDeleteWrites += 1;
        return origWriteFile(file, data, opts as any);
      });

      await deleteSession(sDelete.id);
      await expect(fs.stat(path.join(sessionsRoot(), sDelete.id))).rejects.toMatchObject({ code: 'ENOENT' });

      // Wait comfortably past STREAMING_MESSAGE_WRITE_DEBOUNCE_MS (350ms)
      await new Promise((resolve) => setTimeout(resolve, 460));
      expect(postDeleteWrites).toBe(0);
      expect(unhandled).toEqual([]);
      await expect(fs.stat(path.join(sessionsRoot(), sDelete.id))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

// ============================================================================
// 2. B3 — O(M) Canonical Fast-Path, O(log E) Sparse Byte-Offset Index & hasActiveSessionWork
// ============================================================================

describe('Wave 8 B3: Canonical fast-path, sparse byte-offset index & hasActiveSessionWork', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('reads 20 canonical messages via O(M) fast-path without opening events.jsonl, seeks mid-history via journalOffsetIndex, recovers from external modification/truncation, and tracks hasActiveSessionWork', async () => {
    dir = await initTempRuntime('gf-w8-b3-');
    const conv = 'w8-b3-conv-0001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'B3 Long Session 1520'
    });

    // Build 1,500 tool_call events + 20 canonical user/assistant messages cleanly interleaved
    const baseTime = Date.now() - 2_000_000;
    const expectedCanonicalIds: string[] = [];
    let toolIdx = 0;
    let msgIdx = 0;
    for (let block = 0; block < 20; block++) {
      const isUser = block % 2 === 0;
      const messageId = `${isUser ? 'u' : 'a'}-b3-${String(block).padStart(2, '0')}`;
      expectedCanonicalIds.push(messageId);
      const t = baseTime + (block * 80 + 1) * 1000;
      if (isUser) {
        await upsertMessageEvent(session.id, {
          kind: 'user_message',
          source: 'app',
          time: t,
          messageId,
          message: stored(`Canonical user message #${msgIdx++}`)
        });
      } else {
        await upsertMessageEvent(session.id, {
          kind: 'assistant_message',
          source: 'extension',
          time: t,
          messageId,
          state: 'final',
          final: true,
          message: stored(`Canonical assistant message #${msgIdx++}`)
        });
      }
      for (let k = 0; k < 75; k++) {
        toolIdx += 1;
        await appendEvent(session.id, makeToolCallEvent(toolIdx, conv, t + k + 1));
      }
    }
    expect(toolIdx).toBe(1500);
    expect(expectedCanonicalIds).toHaveLength(20);
    await flushSessions();

    // Evict live session completely from RAM
    resetSessionStoreForTests();
    initSessionStore(dir);
    expect(openSessionCount()).toBe(0);

    // 1. O(M) Canonical Message Fast-Path: MUST NOT open `events.jsonl`
    const eventsPath = path.join(sessionsRoot(), session.id, 'events.jsonl');
    const origOpen = fs.open.bind(fs);
    const readStarts: number[] = [];
    let eventsOpenCount = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (filePath, flags, mode) => {
      const handle = await origOpen(filePath, flags as any, mode as any);
      if (path.resolve(String(filePath)) === path.resolve(eventsPath)) {
        eventsOpenCount += 1;
        const origRead = handle.read.bind(handle);
        handle.read = (async (...args: any[]) => {
          const position = typeof args[3] === 'number' ? args[3] : -1;
          readStarts.push(position);
          return (origRead as any)(...args);
        }) as typeof handle.read;
      }
      return handle;
    });

    const canonical = await readEvents(session.id, { kinds: ['user_message', 'assistant_message'] });
    expect(canonical).toHaveLength(20);
    expect(canonical.map((ev) => ('messageId' in ev ? ev.messageId : null))).toEqual(expectedCanonicalIds);
    // Exact proof that `tryReadCanonicalMessagesFastPath` bypassed `events.jsonl` completely!
    expect(eventsOpenCount).toBe(0);

    // 2. Mid-history paged readEvents(id, { from: 600, limit: 50 }) using `journalOffsetIndex`
    const eventsFileSize = (await fs.stat(eventsPath)).size;
    readStarts.length = 0;
    const expectedSeqs = Array.from({ length: 50 }, (_, i) => 600 + i);
    const firstPage = await readEvents(session.id, { from: 600, limit: 50 });
    expect(firstPage).toHaveLength(50);
    expect(firstPage.map((e) => e.seq)).toEqual(expectedSeqs);
    // Cold pass builds sparse checkpoints by scanning from byte 0 (after summary tail check)
    expect(readStarts).toContain(0);

    // Repeated read hits `journalOffsetIndex` and starts scanning strictly at a mid-file byteOffset > 0 (never byte 0)
    readStarts.length = 0;
    const secondPage = await readEvents(session.id, { from: 600, limit: 50 });
    expect(secondPage).toHaveLength(50);
    expect(secondPage.map((e) => e.seq)).toEqual(expectedSeqs);
    expect(readStarts).not.toContain(0);
    const midFileStarts = readStarts.filter((pos) => pos > 0 && pos < eventsFileSize - 10_000);
    expect(midFileStarts.length).toBeGreaterThan(0);
    const cachedSeekOffset = midFileStarts[0]!;

    // 3a. External in-place modification shifting byte offsets (cached offset now lands mid-line)
    const rawJournal = await fs.readFile(eventsPath, 'utf8');
    const lines = rawJournal.split('\n').filter(Boolean);
    const shiftedLine0 = `${lines[0]!.slice(0, -1)},"pad":"external-shift-1234567890"}`;
    const modifiedJournal = [shiftedLine0, ...lines.slice(1)].join('\n') + '\n';
    await fs.writeFile(eventsPath, modifiedJournal, 'utf8');

    readStarts.length = 0;
    const afterShift = await readEvents(session.id, { from: 600, limit: 50 });
    expect(afterShift).toHaveLength(50);
    expect(afterShift.map((e) => e.seq)).toEqual(expectedSeqs);
    // Detected mid-line seek failure and transparently fell back to offset 0!
    expect(readStarts).toContain(0);

    // Re-prime index on shifted file, then externally truncate below the cached byteOffset
    const rewarmed = await readEvents(session.id, { from: 600, limit: 50 });
    expect(rewarmed.map((e) => e.seq)).toEqual(expectedSeqs);

    const truncatedLines = lines.slice(0, 610);
    const truncatedBody = truncatedLines.join('\n') + '\n';
    // Ensure truncation shrinks past the cached seek offset OR trims the tail cleanly
    const lastTruncatedSeq = (JSON.parse(truncatedLines[truncatedLines.length - 1]!) as { seq: number }).seq;
    await fs.writeFile(eventsPath, truncatedBody, 'utf8');
    const truncatedStat = await fs.stat(eventsPath);
    if (truncatedStat.size <= cachedSeekOffset) {
      expect(truncatedStat.size).toBeLessThanOrEqual(cachedSeekOffset);
    }

    const afterTruncate = await readEvents(session.id, { from: 600, limit: 50 });
    expect(afterTruncate.length).toBeGreaterThan(0);
    expect(afterTruncate[0]!.seq).toBe(600);
    // Every returned event is valid and strictly ordered with no corrupted slices
    for (let i = 1; i < afterTruncate.length; i++) {
      expect(afterTruncate[i]!.seq).toBeGreaterThan(afterTruncate[i - 1]!.seq);
    }
    expect(afterTruncate.every((e) => typeof e.kind === 'string' && e.seq >= 600)).toBe(true);
    expect(lastTruncatedSeq).toBeGreaterThanOrEqual(600);

    // Even harder truncation: shrink events.jsonl to strictly < cachedSeekOffset (only 100 lines)
    const tinyBody = lines.slice(0, 100).join('\n') + '\n';
    await fs.writeFile(eventsPath, tinyBody, 'utf8');
    expect((await fs.stat(eventsPath)).size).toBeLessThan(cachedSeekOffset);
    const afterHardTruncate = await readEvents(session.id, { from: 50, limit: 20 });
    expect(afterHardTruncate).toHaveLength(20);
    expect(afterHardTruncate[0]!.seq).toBe(50);

    // 4. `hasActiveSessionWork()` without calling `listSessions()`
    const listSpy = vi.spyOn(sessionStore, 'listSessions');
    // Currently no open active session
    expect(hasActiveSessionWork()).toBe(false);

    const active = await createSession({
      conversationId: 'w8-b3-active-0002',
      provider: 'gemini',
      title: 'B3 Active Work'
    });
    await appendEvent(active.id, {
      kind: 'turn_start',
      source: 'extension',
      time: Date.now(),
      turnId: 't-active-1'
    });
    expect(hasActiveSessionWork()).toBe(true);

    await endSession(active.id);
    expect(hasActiveSessionWork()).toBe(false);
    expect(listSpy).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 3. B5 + F1 — Hybrid `node:sqlite` FTS5 Off-Thread Search Accelerator
// ============================================================================

describe('Wave 8 B5 + F1: Hybrid node:sqlite FTS5 off-thread search accelerator', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('indexes 30 sessions via node:sqlite FTS5 worker, matches infix/diacritic/title+body queries, enforces CACHE_CHARS <= 1_500_000, honors external search.txt edits, and hides superseded words while reindexing', async () => {
    dir = await initTempRuntime('gf-w8-b5-search-');
    const baseTime = Date.now() - 100_000;
    const ids: string[] = [];

    // 30 sessions (~65 KB each => > 1.9 MB raw text, > 3.8 MB text+lower if unbounded)
    const filler = 'workspace diagnostics telemetry module analysis record '.repeat(1200);
    let infixId = '';
    let diacriticId = '';
    let splitId = '';
    let externalEditId = '';
    let revisionId = '';

    for (let i = 0; i < 30; i++) {
      let title = `HyperForge Session ${String(i).padStart(2, '0')}`;
      let body = `commonwave8token session_${i} ${filler}`;
      if (i === 5) {
        body = `commonwave8token prefix_earlyneedle_suffix ${filler}`;
      } else if (i === 11) {
        title = 'Prüfung Notes';
        body = `commonwave8token Notizen zum Café in São Paulo ${filler}`;
      } else if (i === 17) {
        title = 'Quarterly Migration Roadmap';
        body = `commonwave8token contains splitbodyanchor_x99 inside transcript ${filler}`;
      } else if (i === 22) {
        body = `commonwave8token remember the lighthouse beacon ${filler}`;
      } else if (i === 27) {
        body = `commonwave8token obsolete_superseded_needle old content ${filler}`;
      }
      const s = await createSession({
        conversationId: `w8-search-conv-${i}`,
        provider: 'gemini',
        title
      });
      await upsertMessageEvent(s.id, {
        kind: 'user_message',
        source: 'app',
        time: baseTime + i * 100,
        messageId: `u-s-${i}`,
        message: stored(body)
      });
      ids.push(s.id);
      if (i === 5) infixId = s.id;
      if (i === 11) diacriticId = s.id;
      if (i === 17) splitId = s.id;
      if (i === 22) externalEditId = s.id;
      if (i === 27) revisionId = s.id;
    }
    await flushSessions();

    // Prime background indexing across all 30 sessions
    await searchSessions('');
    await searchIndexingSettled();

    // Prove node:sqlite FTS5 worker is live and matches infix/substring + folded diacritics directly
    const workerInfixHits = await querySearchWorkerCandidates(['rlyneed'], 50, 'and');
    expect(workerInfixHits).not.toBeNull();
    expect([...workerInfixHits!.keys()]).toEqual([infixId]);

    const workerDiacriticHits = await querySearchWorkerCandidates(['cafe'], 50, 'and');
    expect(workerDiacriticHits).not.toBeNull();
    expect([...workerDiacriticHits!.keys()]).toEqual([diacriticId]);

    // 1. Infix & substring queries via searchSessions()
    const fullNeedleReply = await searchSessions('earlyneedle');
    expect(fullNeedleReply.indexed).toBe(30);
    expect(fullNeedleReply.total).toBe(30);
    expect(fullNeedleReply.results.map((r) => r.id)).toEqual([infixId]);

    const infixReply = await searchSessions('rlyneed');
    expect(infixReply.results.map((r) => r.id)).toEqual([infixId]);

    // 2. Diacritics query (`Café` / `cafe` / `sao`)
    const cafeReply = await searchSessions('cafe sao');
    expect(cafeReply.results.map((r) => r.id)).toEqual([diacriticId]);
    const cafeSnippet = cafeReply.results[0]!.snippet!;
    expect(cafeSnippet.matches.map(([a, b]) => cafeSnippet.text.slice(a, b))).toEqual(['Café', 'São']);

    const accentQueryReply = await searchSessions('Café');
    expect(accentQueryReply.results.map((r) => r.id)).toEqual([diacriticId]);

    // 3. Multi-word title + body split query
    const splitReply = await searchSessions('migration splitbodyanchor_x99');
    expect(splitReply.results.map((r) => r.id)).toEqual([splitId]);
    expect(splitReply.results[0]!.titleMatches).toBeDefined();
    expect(splitReply.results[0]!.snippet?.text).toContain('splitbodyanchor_x99');

    // 4. Main-heap L1 cache bound (`CACHE_CHARS <= 1_500_000`) even when matching all 30 large sessions
    const allReply = await searchSessions('commonwave8token', 50);
    expect(allReply.results).toHaveLength(30);
    const cacheStats = sessionSearchCacheStats();
    expect(cacheStats.chars).toBeLessThanOrEqual(1_500_000);
    expect(cacheStats.entries).toBeLessThan(30);

    // 5. Honors external `search.txt` edits after `resetSessionSearchForTests()`
    const extPath = sessionSearchIndexPath(externalEditId);
    const storedText = await fs.readFile(extPath, 'utf8');
    expect(storedText).toContain('lighthouse');
    resetSessionSearchForTests();
    await fs.writeFile(extPath, storedText.replace('lighthouse', 'lightship_ext_edited'), 'utf8');
    await searchSessions('lightship_ext_edited');
    await searchIndexingSettled();
    const afterEdit = await searchSessions('lightship_ext_edited');
    expect(afterEdit.results.map((r) => r.id)).toEqual([externalEditId]);
    expect((await searchSessions('lighthouse')).results).toEqual([]);

    // 6. Does not return superseded words while a changed chat awaits reindexing
    expect((await searchSessions('obsolete_superseded_needle')).results.map((r) => r.id)).toEqual([revisionId]);
    const origRevision = (await readEvents(revisionId, { kinds: ['user_message'] }))[0]!;
    if (origRevision.kind !== 'user_message') throw new Error('Expected user_message');
    await upsertMessageEvent(revisionId, {
      ...origRevision,
      time: Math.max(Date.now(), origRevision.time) + 1_000,
      message: stored('commonwave8token fresh_replacement_phrase new content')
    });
    await flushSessions();

    // Immediately search BEFORE searchIndexingSettled(): superseded word MUST NOT appear!
    const staleSearch = await searchSessions('obsolete_superseded_needle');
    expect(staleSearch.results).toEqual([]);

    await searchIndexingSettled();
    expect((await searchSessions('obsolete_superseded_needle')).results).toEqual([]);
    expect((await searchSessions('fresh_replacement_phrase')).results.map((r) => r.id)).toEqual([revisionId]);
  });
});

// ============================================================================
// 4. G1 + G2 — Direct In-Process `/mcp-bridge/call` & Read-Only vs Mutating Ledger Fence
// ============================================================================

describe('Wave 8 G1 + G2: Direct in-process /mcp-bridge/call dispatch & ledger durability fence', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    publishBridgeMcpEndpoint(null);
    if (endpoint) {
      await endpoint.stop().catch(() => undefined);
      endpoint = null;
    }
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  async function bootPairedGeminiPrime(
    baseDir: string,
    workDir: string,
    conv: string,
    slotId: string,
    options: {
      reuseSessionId?: string;
      inputId?: string;
      source?: { tab: number; documentId: string; navigationEpoch: number };
      browserId?: string;
    } = {}
  ) {
    const port = await startBridge();
    expect(port).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${port}`;
    const profileDir = path.join(baseDir, slotId, 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );
    const browserId = options.browserId ?? randomUUID().replace(/-/g, '');
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: port!,
      tier: 'pro',
      slotId,
      label: 'Wave8 Pro'
    })!;
    expect(mainGeminiBrowserOwner.selectSlot(slotId)).toBe(true);
    await selectGeminiEnrollment(slotId);
    observeGeminiModels(
      { ok: true, state: 'open', modes: [{ modeId: 'neon-w8', label: '4 Neon', enabled: true, efforts: ['high'] }] },
      { slotId, accountTier: 'pro', passive: true }
    );

    const baseHeaders = {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': browserId
    };
    const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
    expect(hello.status).toBe(200);
    const paired = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
    expect(paired.status).toBe(200);
    const gHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${paired.body.token}`,
      'x-extension-gemini-proof': proof
    };

    const sessionId =
      options.reuseSessionId ??
      (await createSession({ conversationId: conv, provider: 'gemini', title: 'Wave 8 G1/G2 Prime' })).id;

    const inputId = options.inputId ?? randomUUID();
    const source = options.source ?? { tab: 81, documentId: `doc-w8-${inputId.slice(0, 8)}`, navigationEpoch: 1 };
    const owner = `${source.tab}:${source.documentId}:0`;
    await enqueueInput({
      id: inputId,
      sessionId,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Wave 8 Prime MCP test prompt',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    const claim1 = await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: inputId, owner, conversationId: conv, requiresAuthorization: true, provider: 'gemini', source },
      gHeaders
    );
    expect(claim1.status).toBe(200);
    const claim2 = await httpJson(
      `${base}/input/claim`,
      'POST',
      { id: inputId, owner, conversationId: conv, authorize: true },
      gHeaders
    );
    expect(claim2.status).toBe(200);
    const ack = await httpJson(
      `${base}/input/ack`,
      'POST',
      { id: inputId, owner, conversationId: conv, messageId: `u-${inputId.slice(0, 8)}`, provider: 'gemini', source },
      gHeaders
    );
    expect(ack.status).toBe(200);
    return { base, gHeaders, sessionId, inputId, source, workDir };
  }

  it('dispatches core.read directly in-process with 0 loopback HTTP fetches and 409 conflict checks, persists mutating core.apply_patch synchronously before dispatch and blocks post-restart replay, and maintains hasMcpBridgeAttachmentRecord across reset/restart', async () => {
    dir = await initTempRuntime('gf-w8-g1g2-');
    const workDir = path.join(dir, 'workspace');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'hello.txt'), 'hello wave8 direct dispatch\n', 'utf8');
    // Large file > MCP_BRIDGE_OVERFLOW_ARCHIVE_THRESHOLD (10,000 chars) to exercise overflow attachment index
    await fs.writeFile(path.join(workDir, 'large.txt'), `${'overflow-content-line-1234567890\n'.repeat(420)}`, 'utf8');

    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'ws', path: workDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, browse: true, search: true, read: true, metadata: true, create: true, edit: true },
      readOnly: false,
      sessions: { ...cfg.sessions, record: true },
      ui: { ...cfg.ui, geminiContextMode: false },
      multiAgent: { ...cfg.multiAgent, enabled: true, autoWorktrees: false, allowUnattributedCalls: false }
    });

    endpoint = await startMcpServer(() => {
      const live = getConfig();
      return {
        roots: live.roots,
        caps: { ...live.capabilities },
        readOnly: live.readOnly,
        sessionTools: live.sessions.record,
        agentTools: live.multiAgent.enabled
      };
    });

    // Verify automatic 2-arg registration resolves in-process callTool
    expect(endpoint.callTool).toBeTypeOf('function');
    const directDispatch = endpoint.callTool!;
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
    expect(publishedMcpEndpoint('core', endpoint.urls.core)?.callTool).toBe(directDispatch);

    // Wrap direct callTool to inspect direct in-process execution and on-disk crash fence
    const ledgerPath = path.join(dir, 'state', 'mcp-bridge-calls.json');
    let ledgerRenames = 0;
    const origRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (path.resolve(String(newPath)) === path.resolve(ledgerPath)) {
        ledgerRenames += 1;
      }
      return origRename(oldPath, newPath);
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const preDispatchSnapshots: Array<{
      name: string;
      renamesAtDispatch: number;
      diskStateAtDispatch: string | null;
    }> = [];
    const callToolSpy = vi.fn(async (surface, name, args, options) => {
      let diskStateAtDispatch: string | null = null;
      try {
        const raw = JSON.parse(await fs.readFile(ledgerPath, 'utf8')) as {
          calls: Array<{ requestId: string; state: string; mutating?: boolean }>;
        };
        const hit = raw.calls.find((c) => c.requestId === options.requestId);
        diskStateAtDispatch = hit ? `${hit.state}:mut=${String(hit.mutating)}` : null;
      } catch {
        diskStateAtDispatch = null;
      }
      preDispatchSnapshots.push({ name, renamesAtDispatch: ledgerRenames, diskStateAtDispatch });
      return directDispatch(surface, name, args, options);
    });
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication, callToolSpy);

    const conv = '8888777766665555';
    const slotId = 'slot-w8g1g2111111';
    const boot1 = await bootPairedGeminiPrime(dir, workDir, conv, slotId);

    // 1. Read-only `core.read` -> 200 ok:true via direct in-process path (0 loopback HTTP fetches to MCP server)
    ledgerRenames = 0;
    preDispatchSnapshots.length = 0;
    const readRes = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot1.inputId,
        callId: 'w8-read-001',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/hello.txt'] },
        source: boot1.source
      },
      boot1.gHeaders
    );
    expect(readRes.status).toBe(200);
    expect(readRes.body?.ok).toBe(true);
    expect(JSON.stringify(readRes.body?.content)).toContain('hello wave8 direct dispatch');
    expect(callToolSpy).toHaveBeenCalledTimes(1);
    expect(preDispatchSnapshots).toHaveLength(1);
    expect(preDispatchSnapshots[0]!.name).toBe('read');
    // Zero HTTP JSON-RPC fetch calls hit the local MCP HTTP URL!
    expect(
      fetchSpy.mock.calls.filter(([u]) => String(u).startsWith(endpoint!.urls.core!))
    ).toHaveLength(0);

    // Duplicate `callId` with conflicting args -> 409 call_id_conflict
    const conflictRes = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot1.inputId,
        callId: 'w8-read-001',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/large.txt'] },
        source: boot1.source
      },
      boot1.gHeaders
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body).toMatchObject({ error: 'call_id_conflict', executed: false });
    expect(callToolSpy).toHaveBeenCalledTimes(1);

    // 2. Large read triggers overflowDocument -> verifies `hasMcpBridgeAttachmentRecord` secondary index
    const largeRes = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot1.inputId,
        callId: 'w8-read-large-002',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/large.txt'] },
        source: boot1.source
      },
      boot1.gHeaders
    );
    expect(largeRes.status).toBe(200);
    const overflowAttachmentId = largeRes.body?.overflowDocument?.attachmentId as string | undefined;
    expect(overflowAttachmentId).toBeTruthy();
    expect(hasMcpBridgeAttachmentRecord(overflowAttachmentId!)).toBe(true);
    expect(hasMcpBridgeAttachmentRecord('00000000-0000-4000-8000-000000000000')).toBe(false);

    // 3. Mutating `core.apply_patch` (creates file) -> MUST synchronously persist `mcp-bridge-calls.json` BEFORE dispatch
    ledgerRenames = 0;
    preDispatchSnapshots.length = 0;
    const patchArgs = {
      patch: '*** Begin Patch\n*** Add File: /ws/created-by-wave8.txt\n+created durably by wave 8\n*** End Patch'
    };
    const mutateRes = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot1.inputId,
        callId: 'w8-mutate-create-003',
        surface: 'core',
        name: 'apply_patch',
        arguments: patchArgs,
        source: boot1.source
      },
      boot1.gHeaders
    );
    expect(mutateRes.status).toBe(200);
    expect(mutateRes.body?.ok).toBe(true);
    expect(await fs.readFile(path.join(workDir, 'created-by-wave8.txt'), 'utf8')).toContain(
      'created durably by wave 8'
    );
    expect(preDispatchSnapshots).toHaveLength(1);
    expect(preDispatchSnapshots[0]!.name).toBe('apply_patch');
    expect(preDispatchSnapshots[0]!.renamesAtDispatch).toBeGreaterThanOrEqual(1);
    expect(preDispatchSnapshots[0]!.diskStateAtDispatch).toBe('admitted:mut=true');

    // Pre-allocate boot2 lease identity so we can also inject a crashed `admitted` mutating entry with matching fingerprint
    const boot2InputId = randomUUID();
    const boot2Source = { tab: 81, documentId: `doc-w8-boot2-${boot2InputId.slice(0, 8)}`, navigationEpoch: 1 };

    // Also inject an uncompleted crashed `admitted` mutating entry into the persisted ledger before restart
    await shutdownBridge();
    const persistedBeforeRestart = JSON.parse(await fs.readFile(ledgerPath, 'utf8')) as {
      version: number;
      calls: Array<Record<string, any>>;
    };
    const crashedCallId = 'w8-mutate-crashed-004';
    const crashedKey = createHash('sha256').update(`${conv}\0${crashedCallId}`).digest('hex');
    const canonicalPatchArgs = `{"patch":${JSON.stringify(patchArgs.patch)}}`;
    const crashedReqFp = createHash('sha256')
      .update(`{"args":${canonicalPatchArgs},"name":"apply_patch","surface":"core"}`)
      .digest('hex');
    const boot2BrowserId = randomUUID().replace(/-/g, '');
    const crashedSourceCanonical = JSON.stringify({
      browserId: boot2BrowserId,
      documentId: boot2Source.documentId,
      navigationEpoch: boot2Source.navigationEpoch,
      tab: boot2Source.tab
    });
    const crashedFp = createHash('sha256')
      .update(
        `{"agentCommandId":${JSON.stringify(boot2InputId)},"args":${canonicalPatchArgs},"conversationId":${JSON.stringify(conv)},"name":"apply_patch","provider":"gemini","source":${crashedSourceCanonical},"surface":"core"}`
      )
      .digest('hex');
    persistedBeforeRestart.calls.push({
      key: crashedKey,
      fingerprint: crashedFp,
      callId: crashedCallId,
      requestId: `cosmcp_${crashedKey}`,
      state: 'admitted',
      conversationId: conv,
      sessionId: boot1.sessionId,
      mutating: true,
      requestFingerprint: crashedReqFp
    });
    await fs.writeFile(ledgerPath, JSON.stringify(persistedBeforeRestart), 'utf8');

    // Reset bridge clears secondary attachment index cleanly
    resetBridgeForTests();
    expect(hasMcpBridgeAttachmentRecord(overflowAttachmentId!)).toBe(false);

    // 4. Restart bridge -> replay of mutating callId MUST NOT re-execute tool, crashed admitted callId returns 409, and secondary attachment index rebuilds
    callToolSpy.mockClear();
    const boot2 = await bootPairedGeminiPrime(dir, workDir, conv, slotId, {
      reuseSessionId: boot1.sessionId,
      inputId: boot2InputId,
      source: boot2Source,
      browserId: boot2BrowserId
    });

    // Modify created file externally to prove replay does NOT overwrite/re-run `apply_patch`
    await fs.writeFile(path.join(workDir, 'created-by-wave8.txt'), 'sentinel-must-not-be-overwritten\n', 'utf8');
    const replayMutate = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot2.inputId,
        callId: 'w8-mutate-create-003',
        surface: 'core',
        name: 'apply_patch',
        arguments: patchArgs,
        source: boot2.source
      },
      boot2.gHeaders
    );
    // Durable post-restart ledger blocks replay with 409 call_id_conflict and 0 executions!
    expect(replayMutate.status).toBe(409);
    expect(replayMutate.body).toMatchObject({ error: 'call_id_conflict', executed: false });
    expect(callToolSpy).toHaveBeenCalledTimes(0);
    expect(await fs.readFile(path.join(workDir, 'created-by-wave8.txt'), 'utf8')).toBe(
      'sentinel-must-not-be-overwritten\n'
    );

    // Secondary attachment index rebuilt cleanly on cold ledger load!
    expect(hasMcpBridgeAttachmentRecord(overflowAttachmentId!)).toBe(true);

    // Crashed pre-dispatch admitted record MUST fail closed with 409 call_outcome_unknown and 0 executions
    const replayCrashed = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        agentCommandId: boot2.inputId,
        callId: crashedCallId,
        surface: 'core',
        name: 'apply_patch',
        arguments: patchArgs,
        source: boot2.source
      },
      boot2.gHeaders
    );
    expect(replayCrashed.status).toBe(409);
    expect(replayCrashed.body).toEqual({ error: 'call_outcome_unknown', callId: crashedCallId });
    expect(callToolSpy).toHaveBeenCalledTimes(0);
    // Verify the persisted ledger itself converted the crashed admitted entry into a terminal completed 409 call_outcome_unknown record!
    const recoveredDiskLedger = JSON.parse(await fs.readFile(ledgerPath, 'utf8')) as {
      calls: Array<{ callId: string; state: string; response?: { status: number; body?: { error?: string } } }>;
    };
    const recoveredCrashed = recoveredDiskLedger.calls.find((c) => c.callId === crashedCallId);
    expect(recoveredCrashed?.state).toBe('completed');
    expect(recoveredCrashed?.response).toMatchObject({
      status: 409,
      body: { error: 'call_outcome_unknown', callId: crashedCallId }
    });

    // Shutdown + reset leaves secondary index empty and clean
    await shutdownBridge();
    resetBridgeForTests();
    expect(hasMcpBridgeAttachmentRecord(overflowAttachmentId!)).toBe(false);
  });
});

// ============================================================================
// 5. C1–C4 — Extension `domEpoch` Synchronous `takeRecords()` & `fiber.js` `stampedFiberNodes`
// ============================================================================

describe('Wave 8 C1–C4: Extension domEpoch takeRecords() cache & fiber.js stampedFiberNodes cleanup', () => {
  it('caches turns()/composer()/errors() on unmutated 40-turn DOM and synchronously invalidates domEpoch via takeRecords() on appendChild', () => {
    const turnsHtml = Array.from({ length: 40 }, (_, i) => {
      const role = i % 2 === 0 ? 'user' : 'assistant';
      return `<article data-testid="conversation-turn-${i + 1}" data-turn-id="turn-${i + 1}">
        <div data-message-author-role="${role}" data-message-id="m-${i + 1}">
          <div class="${role === 'user' ? 'whitespace-pre-wrap' : 'markdown'}"><p>Turn ${i + 1} content</p></div>
        </div>
      </article>`;
    }).join('\n');

    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div data-app-shell-page-surface="true">
          <main><div id="thread">${turnsHtml}</div></main>
          <form><div id="prompt-textarea" contenteditable="true"></div><button data-testid="send-button" aria-label="Send"></button></form>
        </div>
      </body></html>`,
      {
        url: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
        runScripts: 'outside-only',
        pretendToBeVisual: true
      }
    );

    try {
      const win = dom.window as any;
      win.eval(chatgptDomSource);

      let qsaCount = 0;
      let styleCount = 0;
      const origDocQsa = win.document.querySelectorAll.bind(win.document);
      win.document.querySelectorAll = function (...args: any[]) {
        qsaCount += 1;
        return origDocQsa(...args);
      };
      const origElQsa = win.Element.prototype.querySelectorAll;
      win.Element.prototype.querySelectorAll = function (...args: any[]) {
        qsaCount += 1;
        return origElQsa.apply(this, args);
      };
      const origComputedStyle = win.getComputedStyle.bind(win);
      win.getComputedStyle = function (...args: any[]) {
        styleCount += 1;
        return origComputedStyle(...args);
      };

      // Cold pass populates domEpoch caches
      const coldTurns = win.CLF_DOM.turns();
      const coldComposer = win.CLF_DOM.composer();
      const coldErrors = win.CLF_DOM.errors(coldTurns);
      expect(coldTurns).toHaveLength(40);
      expect(coldComposer?.id).toBe('prompt-textarea');
      expect(coldErrors).toEqual([]);
      const coldQsa = qsaCount;
      const coldStyle = styleCount;
      expect(coldQsa).toBeGreaterThan(0);
      expect(coldStyle).toBeGreaterThan(0);

      // Repeated passes on unmutated DOM hit domEpoch cache with 0 QSA & 0 getComputedStyle
      const epochBefore = win.CLF_DOM.domEpoch();
      qsaCount = 0;
      styleCount = 0;
      for (let pass = 0; pass < 5; pass++) {
        const t = win.CLF_DOM.turns();
        const c = win.CLF_DOM.composer();
        const e = win.CLF_DOM.errors(t);
        expect(t).toHaveLength(40);
        expect(c).toBe(coldComposer);
        expect(e).toEqual([]);
      }
      expect(win.CLF_DOM.domEpoch()).toBe(epochBefore);
      expect(qsaCount).toBe(0);
      expect(styleCount).toBe(0);

      // Synchronous DOM appendChild (NO microtask/await yield!) MUST bump domEpoch immediately via takeRecords()
      const newTurn = win.document.createElement('article');
      newTurn.setAttribute('data-testid', 'conversation-turn-41');
      newTurn.setAttribute('data-turn-id', 'turn-41');
      newTurn.innerHTML =
        '<div data-message-author-role="user" data-message-id="m-41"><div class="whitespace-pre-wrap">Turn 41 live append</div></div>';
      win.document.getElementById('thread')!.appendChild(newTurn);

      const epochAfter = win.CLF_DOM.domEpoch();
      const updatedTurns = win.CLF_DOM.turns();
      expect(epochAfter).toBeGreaterThan(epochBefore);
      expect(updatedTurns).toHaveLength(41);
      expect(updatedTurns[40].id).toBe('turn-41');
      expect(updatedTurns[40].node).toBe(newTurn);

      win.CLF_DOM.dispose();
    } finally {
      dom.window.close();
    }
  });

  it('cleans stale data-clf-fiber* attributes in fiber.js via stampedFiberNodes without repeated full-document QSA sweeps', async () => {
    const THREAD = 'f0f00008-1111-4111-8111-111111111111';
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: `https://chatgpt.com/c/${THREAD}`,
      runScripts: 'outside-only',
      pretendToBeVisual: true
    });

    try {
      const win = dom.window as any;
      const doc = win.document;

      // Pre-existing orphan node with stale attributes left before scan #1
      const orphan = doc.createElement('div');
      orphan.setAttribute('data-clf-fiber-turn', 'orphan-scan:0');
      orphan.setAttribute('data-clf-fiber-message', 'orphan-scan:0:old-msg');
      orphan.setAttribute('data-clf-fiber', 'orphan-scan:0');
      doc.body.append(orphan);

      // Live assistant turn section + markdown + connector row with React Fiber props
      const turnMessages = [
        {
          id: 'msg-w8-1',
          author: { role: 'assistant' },
          recipient: 'all',
          status: 'finished_successfully',
          end_turn: true,
          content: { content_type: 'text', parts: ['Hello from Fiber Wave 8'] },
          metadata: { message_type: 'next' }
        }
      ];
      const section = doc.createElement('section');
      section.setAttribute('data-testid', 'conversation-turn-2');
      section.setAttribute('data-turn-id', 'turn-w8-1');
      (section as any).__reactFiber$w8 = {
        memoizedProps: {
          allMessages: turnMessages,
          allGroupedMessages: [turnMessages],
          conversation: { id: THREAD },
          turn: { id: 'turn-w8-1', messages: turnMessages },
          turnIndex: 1
        },
        return: null
      };
      const markdown = doc.createElement('div');
      markdown.className = 'markdown';
      markdown.setAttribute('data-message-id', 'msg-w8-1');
      markdown.textContent = 'Hello from Fiber Wave 8';
      section.append(markdown);
      doc.body.append(section);

      const connectorRow = doc.createElement('span');
      connectorRow.className = 'group/tool-message';
      const reqMsg = {
        id: 'req-w8-1',
        author: { role: 'assistant' },
        recipient: 'api_tool.call_tool',
        create_time: 1786873658.125,
        content: {
          content_type: 'code',
          language: 'json',
          text: '{"path":"/GemForge Core/link_11111111222233334444555555555555/read","args":{"paths":["/ws/a.ts"]}}'
        },
        metadata: {
          parent_id: 'parent-w8-0',
          request_id: 'wfr_w8_01',
          turn_exchange_id: 'exch_w8_01',
          tool_icons: ['api_tool']
        }
      };
      (connectorRow as any).__reactFiber$w8 = {
        memoizedProps: {
          messages: [reqMsg],
          collapsedSameToolCallCount: 0,
          clientThreadId: THREAD,
          turnIndex: 1,
          isLastMessageInTurn: false
        },
        return: null
      };
      doc.body.append(connectorRow);

      win.eval(fiberSource);

      const triggerScan = (nonce: string): Promise<any> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`fiber scan ${nonce} timed out`)), 2000);
          const onMsg = (event: any) => {
            if (!event.data || event.data.source !== 'clf-fiber-reply' || event.data.nonce !== nonce) return;
            clearTimeout(timer);
            win.removeEventListener('message', onMsg);
            resolve(event.data);
          };
          win.addEventListener('message', onMsg);
          win.dispatchEvent(
            new win.MessageEvent('message', {
              data: { source: 'clf-fiber-ask', nonce },
              source: win
            })
          );
        });

      const staleQsaSelectors: string[] = [];
      const origQsa = doc.querySelectorAll.bind(doc);
      doc.querySelectorAll = function (selector: string) {
        if (String(selector).includes('data-clf-fiber')) {
          staleQsaSelectors.push(String(selector));
        }
        return origQsa(selector);
      };

      // Scan #1: adopts & clears pre-existing orphan stamps once, and stamps live turn/message/connector
      const reply1 = await triggerScan('scan-1');
      expect(reply1.scanOk).toBe(true);
      expect(reply1.rows).toHaveLength(1);
      expect(reply1.turns).toHaveLength(1);
      expect(orphan.getAttribute('data-clf-fiber-turn')).toBeNull();
      expect(orphan.getAttribute('data-clf-fiber-message')).toBeNull();
      expect(orphan.getAttribute('data-clf-fiber')).toBeNull();
      expect(section.getAttribute('data-clf-fiber-turn')).toBe('scan-1:0');
      expect(markdown.getAttribute('data-clf-fiber-message')).toBe('scan-1:0:msg-w8-1');
      expect(connectorRow.getAttribute('data-clf-fiber')).toBe('scan-1:0');
      expect(staleQsaSelectors.length).toBeGreaterThanOrEqual(1);

      // Remove Fiber bindings so previously stamped live nodes become stale on scan #2
      delete (section as any).__reactFiber$w8;
      delete (connectorRow as any).__reactFiber$w8;
      staleQsaSelectors.length = 0;

      // Scan #2: cleans every stale `data-clf-fiber*` attribute strictly via `stampedFiberNodes` / `stampedConnectorRows`
      const reply2 = await triggerScan('scan-2');
      expect(reply2.scanOk).toBe(true);
      expect(reply2.rows).toHaveLength(0);
      expect(reply2.turns).toHaveLength(0);
      expect(section.getAttribute('data-clf-fiber-turn')).toBeNull();
      expect(markdown.getAttribute('data-clf-fiber-message')).toBeNull();
      expect(connectorRow.getAttribute('data-clf-fiber')).toBeNull();
      // ZERO full-document `[data-clf-fiber*]` QSA sweeps on scan #2!
      expect(staleQsaSelectors).toEqual([]);
    } finally {
      dom.window.close();
    }
  });
});

// ============================================================================
// 6. I2 + I4 + H1 — Whole-Buffer Lezer Diff, addBoundedSet, Zero .answer-export Leak & Long-Session Soak
// ============================================================================

describe('Wave 8 I2 + I4 + H1: Whole-buffer Lezer renderUnifiedDiff, addBoundedSet, zero .answer-export leak & soak', () => {
  let dir: string | null = null;
  let chatDom: JSDOM | null = null;
  const globalKeys = [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'DocumentFragment',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement'
  ] as const;
  const savedGlobals: Record<string, unknown> = {};

  afterEach(async () => {
    if (chatDom) {
      chatDom.window.close();
      chatDom = null;
      for (const key of globalKeys) {
        if (savedGlobals[key] === undefined) delete (globalThis as any)[key];
        else (globalThis as any)[key] = savedGlobals[key];
      }
      vi.resetModules();
    }
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('highlights multi-line /* ... */ block comment tokens on lines 2+ across added & context rows via whole-buffer Lezer parsing', async () => {
    const baseArr: string[] = [];
    for (let i = 1; i <= 120; i++) {
      if (i === 10) {
        baseArr.push('/* Multi-line Wave 8 block comment start');
      } else if (i === 11) {
        baseArr.push('   context line two inside block comment without slash star');
      } else if (i === 12) {
        baseArr.push('   context line three inside block comment without slash star');
      } else if (i === 13) {
        baseArr.push('*/');
      } else {
        baseArr.push(`export const line_${i}: number = ${i};`);
      }
    }
    const nextArr = [...baseArr];
    // Insert an added line inside the multi-line block comment (no `/*` or `//` on this line!)
    nextArr.splice(11, 0, '   added line inside block comment without slash star');
    // Plus another edit later in the 120-line file
    nextArr[80] = 'export const line_80_updated: number = 800;';

    const baseText = baseArr.join('\n') + '\n';
    const nextText = nextArr.join('\n') + '\n';
    const expectedDiff = unifiedDiffLines(baseText, nextText);

    const dom = new JSDOM('<!doctype html><html><body><div id="diffHost"></div></body></html>');
    for (const key of ['document', 'HTMLElement', 'Node'] as const) savedGlobals[key] = (globalThis as any)[key];
    Object.assign(globalThis, {
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Node: dom.window.Node
    });

    try {
      const host = dom.window.document.getElementById('diffHost')!;
      await renderUnifiedDiff(host, 'wave8-engine.ts', baseText, nextText, () => true);

      const rows = [...host.querySelectorAll('.diff-line')];
      expect(rows).toHaveLength(expectedDiff.lines.length);

      const addedCommentRow = rows.find(
        (r) =>
          r.classList.contains('is-added') &&
          r.querySelector('.diff-code')?.textContent?.includes('added line inside block comment without slash star')
      );
      expect(addedCommentRow).toBeDefined();
      const addedSpans = [...addedCommentRow!.querySelectorAll('.diff-code span')];
      expect(addedSpans.length).toBeGreaterThan(0);
      expect(addedSpans.some((s) => s.className.includes('tok-comment'))).toBe(true);

      const contextLine2Row = rows.find(
        (r) =>
          r.classList.contains('is-context') &&
          r.querySelector('.diff-code')?.textContent?.includes('context line two inside block comment without slash star')
      );
      expect(contextLine2Row).toBeDefined();
      const contextSpans = [...contextLine2Row!.querySelectorAll('.diff-code span')];
      expect(contextSpans.length).toBeGreaterThan(0);
      expect(contextSpans.some((s) => s.className.includes('tok-comment'))).toBe(true);
    } finally {
      for (const key of ['document', 'HTMLElement', 'Node'] as const) {
        if (savedGlobals[key] === undefined) delete (globalThis as any)[key];
        else (globalThis as any)[key] = savedGlobals[key];
      }
      dom.window.close();
    }
  });

  it('bounds openTools via addBoundedSet (512 cap) and registers only one delegated pointerdown listener across 20 .answer-export menus', async () => {
    for (const key of globalKeys) savedGlobals[key] = (globalThis as any)[key];
    const html = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');
    chatDom = new JSDOM(html, { url: 'https://local.test/', pretendToBeVisual: true });
    const w = chatDom.window;
    Object.assign(globalThis, {
      window: w,
      document: w.document,
      HTMLElement: w.HTMLElement,
      Element: w.Element,
      Node: w.Node,
      DocumentFragment: w.DocumentFragment,
      HTMLInputElement: w.HTMLInputElement,
      HTMLSelectElement: w.HTMLSelectElement,
      HTMLTextAreaElement: w.HTMLTextAreaElement,
      HTMLButtonElement: w.HTMLButtonElement
    });
    if (!(w.HTMLElement.prototype as any).scrollIntoView) {
      (w.HTMLElement.prototype as any).scrollIntoView = () => undefined;
    }

    let pointerdownCaptureCount = 0;
    const origAddDocListener = w.document.addEventListener.bind(w.document);
    w.document.addEventListener = function (type: string, listener: any, options?: any) {
      const capture = options === true || (typeof options === 'object' && options?.capture === true);
      if (type === 'pointerdown' && capture) pointerdownCaptureCount += 1;
      return origAddDocListener(type, listener, options);
    } as typeof w.document.addEventListener;

    const sessionId = '2026-12-08-w8ui0001';
    const convId = 'w8-ui-conv-0001';
    const baseTime = Date.now() - 600_000;
    const events: SessionEvent[] = [];
    let seq = 1;

    // 20 completed turns (80 events <= MAX_TIMELINE_ROWS=160 => all 20 `.answer-export` menus mount simultaneously)
    for (let i = 0; i < 20; i++) {
      const turnId = `t-exp-${i}`;
      events.push({
        seq: seq++,
        time: baseTime + i * 1000,
        source: 'extension',
        kind: 'turn_start',
        turnId
      });
      events.push({
        seq: seq++,
        time: baseTime + i * 1000 + 10,
        source: 'app',
        kind: 'user_message',
        turnId,
        messageId: `u-exp-${i}`,
        message: stored(`Prompt ${i}`)
      });
      events.push({
        seq: seq++,
        time: baseTime + i * 1000 + 20,
        source: 'extension',
        kind: 'assistant_message',
        turnId,
        messageId: `a-exp-${i}`,
        state: 'final',
        final: true,
        message: stored(`Final answer ${i}`)
      });
      events.push({
        seq: seq++,
        time: baseTime + i * 1000 + 30,
        source: 'extension',
        kind: 'turn_end',
        turnId,
        outcome: 'completed'
      });
    }

    const summary: SessionSummary = {
      id: sessionId,
      title: 'Wave 8 UI Leak & Bound Test',
      conversationId: convId,
      chatIds: [convId],
      provider: 'gemini',
      startedAt: baseTime,
      updatedAt: baseTime + 60_000,
      endedAt: null,
      events: events.length,
      timelineTurns: {},
      nativeQuestion: null,
      requestTurns: {},
      userMessages: 20,
      toolCalls: 0,
      lastToolCallAt: null,
      lastToolActivity: null,
      lastAssistantFinalAt: baseTime + 20_020,
      lastAnswerLine: 'Final answer 19',
      approvalWaitingAt: null,
      lastTurnEndAt: baseTime + 20_030,
      lastFinishReportAt: null,
      processExitNonzero: 0,
      toolRejected: 0,
      toolInternalErrors: 0,
      errors: 0,
      estimatedTokens: 2000,
      contextTokens: 2000,
      lastHandoffId: null,
      lastHandoffAt: null,
      lastCommittedResumeHandoffId: null,
      lastTurnOutcome: 'completed',
      activeTurnId: null,
      finishTurn: null,
      agents: [],
      origin: null
    };

    const ok = (data: any) => Promise.resolve({ ok: true as const, data });
    let onSessionChangedListener: (change?: unknown) => void = () => undefined;
    const baseApi: Record<string, any> = {
      listSessions: () => ok({ sessions: [summary], activeId: sessionId, pressure: [], total: 1, nextCursor: null }),
      getSession: (_id: string, opts?: { from?: number; limit?: number }) => {
        const from = opts?.from ?? 0;
        const matched = events.filter((e) => e.seq >= from);
        return ok({
          summary: { ...summary, events: events.length },
          events: matched,
          total: events.length,
          nextFrom: seq,
          truncated: false,
          hasOlder: false
        });
      },
      getSessionControls: () => ok({
        sessionId,
        conversationId: convId,
        plan: null,
        userRequests: [],
        activeTurnId: null,
        heldTurnId: null,
        finishHeld: false,
        recovery: [],
        queueAtFinish: false,
        canInject: false,
        canSendDirectly: true,
        finishGoalDraft: null,
        finishWaiting: false,
        goalDraft: null,
        goalWait: null,
        stopPending: false,
        objective: null,
        loopAfterTurn: false,
        proLoopDelivery: false,
        automation: 'off',
        blocked: false,
        job: null,
        lastSummary: null,
        pageless: false
      }),
      turnTraces: () => ok({}),
      listProjects: () => ok([]),
      listInputs: () => ok([]),
      listPausedHelpers: () => ok([]),
      listBookmarks: () => ok([]),
      getSwarm: () => ok({ running: false, runId: null, agents: [], maxWorkers: 2, pendingReports: 0 }),
      onSessionChanged: (listener: (change?: unknown) => void) => {
        onSessionChangedListener = listener;
        return () => undefined;
      },
      onSwarmChanged: () => () => undefined
    };
    const api = new Proxy(baseApi, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return (..._args: any[]) => ok(null);
      }
    });
    Object.defineProperty(w, 'api', { value: api, configurable: true });

    vi.resetModules();
    await import('../src/renderer/i18n.js');
    const chat = await import('../src/renderer/chat.js');
    chat.initChat({
      save: async () => true,
      state: () => ({
        config: {
          sessions: { record: true, limitTokens: 533_000 },
          compaction: { auto: true, autoTokens: 400_000 },
          ui: { developerMode: true, language: 'en' }
        }
      }) as any
    });
    chat.chatVisible(true);

    await vi.waitFor(() => {
      expect(w.document.querySelector(`#sessionList [data-id="${sessionId}"]`)).not.toBeNull();
    }, { timeout: 5_000 });

    // Capture baseline AFTER initChat + list paint, right before rendering the 20 `.answer-export` menus
    const beforeTimelineRender = pointerdownCaptureCount;
    (w.document.querySelector(`#sessionList [data-id="${sessionId}"]`) as HTMLElement).click();

    await vi.waitFor(() => {
      expect(w.document.querySelectorAll('details.answer-export').length).toBe(20);
    }, { timeout: 5_000 });

    // Zero per-row `.answer-export` document listener leak: exactly 1 delegated capture listener added across all 20 menus
    const addedByRender = pointerdownCaptureCount - beforeTimelineRender;
    expect(addedByRender).toBe(1);

    // Delegated capture listener closes open menus on outside pointerdown and preserves clicks inside
    const menus = [...w.document.querySelectorAll<HTMLDetailsElement>('details.answer-export')];
    menus[0]!.open = true;
    menus[1]!.open = true;
    menus[0]!.dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
    expect(menus[0]!.open).toBe(true);
    expect(menus[1]!.open).toBe(false);

    w.document.body.dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
    expect(menus[0]!.open).toBe(false);

    // Live `addBoundedSet` verification: stream 520 distinct tool_call rows across 4 incremental batches (4 x 130 <= MAX_TIMELINE_ROWS=160)
    const makeUiTool = (idx: number, durationMs = 1): SessionEvent => ({
      seq: seq++,
      time: baseTime + 50_000 + idx,
      source: 'mcp',
      kind: 'tool_call',
      call: {
        callId: `tool-cap-${idx}`,
        tool: 'exec_command',
        attribution: 'request_id',
        requestId: `req-cap-${idx}`,
        conversationId: convId,
        attributionMethod: 'request_id',
        args: stored(`{"cmd":"echo ${idx}"}`),
        result: stored(`ok ${idx}`),
        outcome: 'ok',
        durationMs,
        summary: { title: `Run echo ${idx}`, tone: 'neutral', kind: 'run' },
        changes: [],
        assets: []
      }
    });

    const indexToolBoxes = (): Map<string, HTMLDetailsElement> => {
      const map = new Map<string, HTMLDetailsElement>();
      for (const row of w.document.querySelectorAll<HTMLElement>('#timeline [data-timeline-key]')) {
        const key = row.dataset.timelineKey;
        if (!key) continue;
        const box = row.querySelector<HTMLDetailsElement>('details.tool');
        if (box) map.set(key, box);
      }
      return map;
    };
    const findToolBox = (idx: number): HTMLDetailsElement | null =>
      indexToolBoxes().get(`message:tool_call\u0000tool-cap-${idx}`) ?? null;

    for (let batch = 0; batch < 4; batch++) {
      const startIdx = batch * 130;
      const endIdx = startIdx + 130;
      for (let i = startIdx; i < endIdx; i++) {
        events.push(makeUiTool(i));
      }
      summary.updatedAt += 100;
      summary.toolCalls = endIdx;
      onSessionChangedListener({ sessionIds: [sessionId] });

      await vi.waitFor(() => {
        expect(findToolBox(endIdx - 1)).not.toBeNull();
      }, { timeout: 5_000 });

      const boxes = indexToolBoxes();
      for (let i = startIdx; i < endIdx; i++) {
        const box = boxes.get(`message:tool_call\u0000tool-cap-${i}`);
        expect(box).toBeDefined();
        box!.open = true;
        box!.dispatchEvent(new w.Event('toggle'));
      }
    }

    // Re-emit revised rows for boundary keys: 0 & 7 (evicted beyond 512) vs 8 & 519 (retained within 512)
    for (const idx of [0, 7, 8, 519]) {
      events.push(makeUiTool(idx, 9));
    }
    summary.updatedAt += 100;
    onSessionChangedListener({ sessionIds: [sessionId] });

    await vi.waitFor(() => {
      const boxes = indexToolBoxes();
      expect(boxes.get('message:tool_call\u0000tool-cap-0')).toBeDefined();
      expect(boxes.get('message:tool_call\u0000tool-cap-519')).toBeDefined();
    }, { timeout: 5_000 });

    const finalBoxes = indexToolBoxes();
    const box0 = finalBoxes.get('message:tool_call\u0000tool-cap-0');
    const box7 = finalBoxes.get('message:tool_call\u0000tool-cap-7');
    const box8 = finalBoxes.get('message:tool_call\u0000tool-cap-8');
    const box519 = finalBoxes.get('message:tool_call\u0000tool-cap-519');
    expect(box0?.open).toBe(false);
    expect(box7?.open).toBe(false);
    expect(box8?.open).toBe(true);
    expect(box519?.open).toBe(true);

    // Repainting across all 5 incremental batches still adds 0 additional delegated pointerdown listeners
    expect(pointerdownCaptureCount - beforeTimelineRender).toBe(1);
  });

  it('completes long-session soak (500 appendEvent + 100 streaming chunks + 20 searchSessions + pruneBridgeRuntimeCaches + flushSessions) with bounded caches and zero errors', async () => {
    dir = await initTempRuntime('gf-w8-soak-');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      // Seed 10 background sessions so searchSessions exercises the FTS5 worker (> 8 candidates)
      const now = Date.now() - 500_000;
      for (let b = 0; b < 10; b++) {
        const bg = await createSession({
          conversationId: `w8-soak-bg-${b}`,
          provider: 'gemini',
          title: `Soak Background ${b}`
        });
        await upsertMessageEvent(bg.id, {
          kind: 'user_message',
          source: 'app',
          time: now + b * 10,
          messageId: `bg-u-${b}`,
          message: stored(`soakbgmarker_${b} routine history content ${'note '.repeat(400)}`)
        });
      }

      const mainConv = 'w8-soak-primary-0001';
      const primary = await createSession({
        conversationId: mainConv,
        provider: 'gemini',
        title: 'Wave 8 Primary Soak Session'
      });

      // Interleave 500 appendEvent + 100 upsertMessageEvent streaming chunks + 20 searchSessions
      let appended = 0;
      let streamed = 0;
      let searched = 0;
      for (let round = 0; round < 20; round++) {
        // 25 appendEvent calls per round => 500 total
        for (let k = 0; k < 25; k++) {
          appended += 1;
          await appendEvent(primary.id, makeToolCallEvent(appended, mainConv, now + 10_000 + appended));
        }
        // 5 streaming upsertMessageEvent calls per round (finalizing every 20 chunks => 5 assistant answers = 100 chunks)
        const msgGroup = Math.floor(round / 4);
        const msgId = `soak-ans-${msgGroup}`;
        for (let c = 0; c < 5; c++) {
          streamed += 1;
          const isFinal = streamed % 20 === 0;
          await upsertMessageEvent(primary.id, {
            kind: 'assistant_message',
            source: 'extension',
            time: now + 50_000 + streamed,
            turnId: `soak-t-${msgGroup}`,
            messageId: msgId,
            state: isFinal ? 'final' : 'streaming',
            final: isFinal,
            message: stored(`Soak answer group ${msgGroup} chunk ${streamed} soakneedle_${msgGroup}`)
          });
        }
        // 1 searchSessions per round => 20 total
        searched += 1;
        const query = round % 2 === 0 ? `soakbgmarker_${round % 10}` : `soakneedle_${msgGroup}`;
        const reply = await searchSessions(query, 20);
        expect(reply.total).toBeGreaterThanOrEqual(11);
      }

      expect(appended).toBe(500);
      expect(streamed).toBe(100);
      expect(searched).toBe(20);

      await flushSessions();
      await searchIndexingSettled();
      const finalSearch = await searchSessions('soakneedle_4', 20);
      expect(finalSearch.results.map((r) => r.id)).toEqual([primary.id]);

      // Sweep bridge advisory runtime caches with future timestamp
      const pruned = pruneBridgeRuntimeCaches(Date.now() + 60 * 60_000);
      expect(pruned).toBeGreaterThanOrEqual(0);

      // Verify bounded search cache and clean idle open-session eviction
      expect(sessionSearchCacheStats().chars).toBeLessThanOrEqual(1_500_000);
      await flushSessions();
      await flushDurable();
      const evicted = evictIdleOpenSessions(0, Date.now() + 10);
      expect(evicted).toBeGreaterThanOrEqual(1);
      expect(openSessionCount()).toBe(0);

      // Cold reopen confirms full soak durability (500 tool calls + 5 finalized assistant messages)
      resetSessionStoreForTests();
      initSessionStore(dir);
      const coldTools = await readEvents(primary.id, { kinds: ['tool_call'] });
      const coldMsgs = await readEvents(primary.id, { kinds: ['assistant_message'] });
      expect(coldTools).toHaveLength(500);
      expect(coldMsgs).toHaveLength(5);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Wave 8 Red-Team Regression Guards (Agent F P1/P2)', () => {
  let dir: string | null = null;
  let mcpEndpoint: McpEndpoint | null = null;

  afterEach(async () => {
    vi.useRealTimers();
    if (mcpEndpoint) {
      await mcpEndpoint.stop({ forceAfterMs: 100 }).catch(() => undefined);
      mcpEndpoint = null;
    }
    publishBridgeMcpEndpoint(null);
    await shutdownBridge().catch(() => undefined);
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('bounds hasActiveSessionWork by CHAT_ACTIVE_MS & blocked filter (P1-1), flushes buffered streaming shards on direct writeSummary (P1-3), and exposes live peekCachedSessionSummary (P1-6)', async () => {
    dir = await initTempRuntime('gf-w8-rt-store-');
    const conv = 'w8-rt-store-0001';
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'RedTeam Store Guard' });
    const t0 = Date.now();

    // Open an active turn + buffer a non-final streaming assistant shard (350ms debounce)
    await appendEvent(session.id, { kind: 'turn_start', source: 'extension', time: t0, turnId: 'rt-turn-1' });
    await upsertMessageEvent(session.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: t0 + 10,
      turnId: 'rt-turn-1',
      messageId: 'rt-stream-msg-1',
      state: 'streaming',
      final: false,
      message: stored('Red-team buffered chunk before direct writeSummary')
    });

    // P1-1: Fresh active turn is active, blocked chat is excluded, abandoned turn past CHAT_ACTIVE_MS is false
    expect(hasActiveSessionWork(t0 + 1_000)).toBe(true);
    expect(hasActiveSessionWork(t0 + 1_000, (c) => c === conv)).toBe(false);
    expect(hasActiveSessionWork(t0 + CHAT_ACTIVE_MS + 60_000)).toBe(false);

    // P1-6: O(1) peekCachedSessionSummary tracks live mutations immediately
    const peeked = peekCachedSessionSummary(session.id);
    expect(peeked?.id).toBe(session.id);
    expect(peeked?.events).toBeGreaterThanOrEqual(2);

    // P1-3: Direct writeSummary caller (setSessionGeminiSlot) MUST flush pendingMessageWrites BEFORE advancing meta.json
    await setSessionGeminiSlot(session.id, conv, 'slot-rt-1');

    // Simulate sudden crash immediately (no flushSessions!) and cold reopen -> buffered streaming chunk MUST survive
    resetSessionStoreForTests();
    initSessionStore(dir);
    const coldMsgs = await readEvents(session.id, { kinds: ['assistant_message'] });
    expect(coldMsgs).toHaveLength(1);
    expect((coldMsgs[0] as any).message?.text).toContain('Red-team buffered chunk before direct writeSummary');
  });

  it('refuses silence reload on a manual follow-up turn with reconnecting:true in a previously app-leased Gemini Prime chat (P1-4)', async () => {
    dir = await initTempRuntime('gf-w8-rt-p14-');
    resetBridgeForTests();
    const port = await startBridge();
    expect(port).toBeGreaterThan(0);
    const baseUrl = `http://127.0.0.1:${port}`;
    const baseHeaders: Record<string, string> = {
      origin: EXTENSION_ORIGIN,
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-host': 'browser'
    };
    const pairReply = await httpJson(`${baseUrl}/pair`, 'POST', undefined, baseHeaders);
    expect(pairReply.status).toBe(200);
    const token = pairReply.body.token as string;

    const browserId = 'w8rtp14browser000001';
    const slotId = 'slot-w8rtp14000001';
    const profileDir = path.join(dir, slotId, 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: port!,
      tier: 'pro',
      slotId,
      label: 'Pro RT'
    })!;
    expect(mainGeminiBrowserOwner.selectSlot(slotId)).toBe(true);
    await selectGeminiEnrollment(slotId);
    observeGeminiModels(
      { ok: true, state: 'open', modes: [{ modeId: 'neon-rt', label: '4 Neon', enabled: true, efforts: ['high'] }] },
      { slotId, accountTier: 'pro', passive: true }
    );
    const authHeaders: Record<string, string> = {
      ...baseHeaders,
      authorization: `Bearer ${token}`,
      'x-extension-browser': browserId,
      'x-extension-gemini-proof': proof
    };

    const conv = 'e800000000000014';
    const inputId = randomUUID();
    await enqueueInput({
      id: inputId,
      sessionId: null,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'App-owned Turn 1',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    const source = { tab: 401, documentId: `doc-${conv}`, navigationEpoch: 0 };
    const owner = `${source.tab}:${source.documentId}:0`;
    expect((await httpJson(
      `${baseUrl}/input/claim`,
      'POST',
      { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source },
      authHeaders
    )).status).toBe(200);
    expect((await httpJson(
      `${baseUrl}/input/claim`,
      'POST',
      { id: inputId, owner, conversationId: null, authorize: true },
      authHeaders
    )).body).toEqual({ ok: true });
    const ackSource = { ...source, navigationEpoch: 1 };
    expect((await httpJson(
      `${baseUrl}/input/ack`,
      'POST',
      { id: inputId, owner, conversationId: conv, messageId: `u-app-${conv}`, provider: 'gemini', source: ackSource },
      authHeaders
    )).body).toEqual({ ok: true, geminiPrime: true });

    const t0 = Date.now();
    // Finish Turn 1, then user manually types a plain follow-up question in the same chat (Turn 2) with reconnecting:true
    expect((await httpJson(
      `${baseUrl}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId: 'rt-t1', time: t0 },
          { kind: 'assistant_message', messageId: 'a-rt-1', turnId: 'rt-t1', text: 'Done turn 1', state: 'final', final: true, time: t0 + 10 },
          { kind: 'turn_end', turnId: 'rt-t1', outcome: 'completed', time: t0 + 20 },
          { kind: 'user_message', messageId: 'u-manual-2', text: 'Manual follow-up question', authoredNow: true, time: t0 + 100 },
          { kind: 'turn_start', turnId: 'rt-t2-manual', time: t0 + 110 },
          { kind: 'assistant_message', messageId: 'a-rt-2', turnId: 'rt-t2-manual', text: '... Reconnecting', state: 'streaming', activeNow: true, reconnecting: true, time: t0 + 120 }
        ]
      },
      authHeaders
    )).status).toBe(200);

    // Advance past silence window and sweep -> manual follow-up turn MUST NOT queue a silence reload!
    const tAfter = t0 + Math.max(CHAT_SILENCE_MS, DELIBERATE_SILENCE_MS) + 5_000;
    await sweepStaleSwarm(tAfter);
    const statusReply = await httpJson(`${baseUrl}/status`, 'GET', undefined, authHeaders);
    const repairs: any[] = statusReply.body?.repairs ?? [];
    expect(repairs.find((r) => r.conversationId === conv)).toBeUndefined();
  });

  it('honors endpoint.stop({ forceAfterMs }) without hanging even when an in-flight direct call is still pending (P2-1)', async () => {
    dir = await initTempRuntime('gf-w8-rt-stop-');
    const rootDir = path.join(await fs.realpath(dir), 'ws');
    await fs.mkdir(rootDir, { recursive: true });
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'ws', path: rootDir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, command: true }
    });
    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: false, sessionTools: true, agentTools: false };
    });
    const startedAt = Date.now();
    // Kick off a direct call (long-running sleep command) and force-stop quickly
    const pendingCall = mcpEndpoint.callTool!(
      'core',
      'exec_command',
      { cmd: 'node -e "setTimeout(() => {}, 1500)"', yield_time_ms: 1500 },
      { requestId: `cosmcp_${'a'.repeat(64)}` }
    ).catch(() => ({ error: { code: -1, message: 'aborted' } }));
    await mcpEndpoint.stop({ forceAfterMs: 60 });
    const elapsed = Date.now() - startedAt;
    mcpEndpoint = null;
    expect(elapsed).toBeLessThan(1_500);
    await pendingCall;
  });
});
