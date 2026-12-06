import { randomUUID, webcrypto } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const gitSpawnLog = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[] }>,
  clear() {
    this.calls.length = 0;
  }
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const customPromisify = Symbol.for('nodejs.util.promisify.custom');
  const wrappedExecFile: any = function wrappedExecFile(file: string, args: any, ...rest: any[]) {
    const argList = Array.isArray(args) ? args.map(String) : [];
    gitSpawnLog.calls.push({ cmd: String(file), args: argList });
    return (actual.execFile as any)(file, args, ...rest);
  };
  wrappedExecFile[customPromisify] = function wrappedExecFileAsync(file: string, args: any, options?: any) {
    const argList = Array.isArray(args) ? args.map(String) : [];
    gitSpawnLog.calls.push({ cmd: String(file), args: argList });
    return (actual.execFile as any)[customPromisify](file, args, options);
  };
  const wrappedSpawn: any = function wrappedSpawn(file: string, args?: any, options?: any) {
    const argList = Array.isArray(args) ? args.map(String) : [];
    gitSpawnLog.calls.push({ cmd: String(file), args: argList });
    return (actual.spawn as any)(file, args, options);
  };
  return {
    ...actual,
    execFile: wrappedExecFile,
    spawn: wrappedSpawn
  };
});

vi.mock('../src/main/browser-startup.js', () => ({
  wakeBrowserUrl: vi.fn(async () => {})
}));

const mockApp = vi.hoisted(() => ({ isPackaged: false, getPath: vi.fn() }));
vi.mock('electron', () => ({
  app: mockApp,
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  desktopCapturer: { getSources: vi.fn(async () => []) },
  screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1 }) },
  BrowserWindow: { getAllWindows: () => [] }
}));

import { execFile } from 'node:child_process';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { initSecretsPath, setSecret } from '../src/main/secrets.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import {
  appendEvent,
  createSession,
  endSession,
  findSessionByConversation,
  flushSessions,
  getSession,
  initSessionStore,
  moveSessionProject,
  readActivityEvents,
  readEvents,
  readLatestUserMessage,
  readRecentEvents,
  rebindSession,
  resetSessionStoreForTests,
  setSessionTailCacheEnabledForTest,
  upsertMessageEvent
} from '../src/main/session/store.js';
import {
  archiveToolOverflowDocument,
  clearVerifiedToolOverflowCacheForTest,
  listValidToolDocumentReferences,
  sessionLineageIncludes
} from '../src/main/session/input-history.js';
import { buildLocalHistoryBrief } from '../src/main/session/local-handoff.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  bindConversation,
  finishAgent,
  onSwarmPersistNow,
  resetAgentsForTests,
  spawn
} from '../src/main/agents.js';
import {
  captureWorkerGitPorcelainSnapshot,
  prepareDirtyWorktreeNotices,
  resetWorkerGitSnapshotsForTest
} from '../src/main/agent-admission.js';
import { resetApprovalWaits } from '../src/main/approval-wait.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { createRegistrar, type ToolContext } from '../src/main/mcp/kernel.js';
import { registerCoreTools } from '../src/main/mcp/tools-core.js';
import { emptyEvidence, runInCallContext, type CallContext } from '../src/main/mcp/call-context.js';
import { extractStructuralOutline } from '../src/main/mcp/outline.js';
import { disposeCodeModePool } from '../src/main/mcp/code-mode-runtime.js';
import { maskSecrets } from '../src/main/secrets-shield.js';
import { searchOneFile } from '../src/main/search.js';
import { checkpointBeforePatch, restoreCheckpoint } from '../src/main/checkpoints/index.js';
import { listCheckpoints, resetCheckpointsForTests } from '../src/main/checkpoints/store.js';
import { readProjectGitSnapshot } from '../src/main/project-git.js';
import { CHECKPOINT_REF_PREFIX } from '../src/shared/project-git.js';
import { resetWorkspaces, setWorkspaceFor } from '../src/main/workspace.js';
import { rawPromises } from '../src/main/rawfs.js';
import {
  resetBridgeForTests,
  revealChatInBrowser,
  setBrowserOpener,
  startBridge,
  stopBridge
} from '../src/main/bridge.js';
import { onLog } from '../src/main/logger.js';
import { openBrowserSignIn, openInPreferredBrowser, resolveProviderChromeProfile } from '../src/main/browser.js';
import { queueWorkerArchives, resetWorkerArchiveForTests } from '../src/main/worker-archive.js';
import { externalBrowserProof, initBrowserProofPath, resetBrowserProofForTests } from '../src/main/browser-proof.js';
import {
  findChromeProfileForExtensionBrowserId,
  isAllowedChromeProfileDirectory,
  resetChromeProfileLookupCacheForTest
} from '../src/main/gemini-chrome-profiles.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { WebSocket } from 'ws';
import type { StoredText } from '../src/shared/session.js';
import { CAPABILITIES, type Capabilities, type Config } from '../src/shared/types.js';

const execFileAsync = promisify(execFile);
const ALL_CAPS = Object.fromEntries(CAPABILITIES.map(k => [k, true])) as Capabilities;
const GEMINI_BROWSER = 'geminibrowserv16test01';
const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const stored = (text: string): StoredText => ({ text, chars: text.length, truncated: false });

let dir: string;
let workspaceDir: string;
let workspaceDirB: string;
let base: string;
let token: string | null = null;
let suiteConfig: Config;
let priorStaging: string | undefined;
let openPage: JSDOM | null = null;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  return stdout;
}

async function bridgeRequest(
  method: string,
  route: string,
  options: { body?: unknown; browser?: string; auth?: boolean; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-version': APP_VERSION,
    ...(options.headers ?? {})
  };
  if (options.browser) headers['x-extension-browser'] = options.browser;
  if (options.auth !== false && token) headers['authorization'] = `Bearer ${token}`;
  let payload: string | undefined;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }
  const res = await fetch(`${base}${route}`, { method, headers, body: payload });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function pair(): Promise<void> {
  const r = await bridgeRequest('POST', '/pair', { auth: false, browser: GEMINI_BROWSER });
  expect(r.status).toBe(200);
  token = r.body.token as string;
}

async function deliverPrime(options: { conversationId?: string; tab?: number; text?: string; sessionId?: string | null } = {}) {
  const input = await import('../src/main/session/input.js');
  const id = randomUUID();
  const claimSource = { tab: options.tab ?? 91, documentId: `doc-${id.slice(0, 8)}`, navigationEpoch: 0 };
  const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
  const conversationId = options.conversationId ?? randomUUID().replaceAll('-', '').slice(0, 16);
  await input.enqueueInput({
    id,
    sessionId: options.sessionId ?? null,
    provider: 'gemini',
    text: options.text ?? 'v16 prime test',
    mode: 'auto',
    dueAt: Date.now(),
    model: null,
    reasoningEffort: null
  });
  await bridgeRequest('POST', '/input/claim', {
    body: { id, owner, conversationId: options.sessionId ? conversationId : null, requiresAuthorization: true, provider: 'gemini', source: claimSource }
  });
  await bridgeRequest('POST', '/input/claim', {
    body: { id, owner, conversationId: options.sessionId ? conversationId : null, authorize: true }
  });
  const source = { ...claimSource, navigationEpoch: 1 };
  const ack = await bridgeRequest('POST', '/input/ack', {
    browser: GEMINI_BROWSER,
    body: { id, owner, conversationId, messageId: `prime-msg-${id.slice(0, 8)}`, provider: 'gemini', source }
  });
  expect(ack.body).toEqual({ ok: true, geminiPrime: true });
  return { id, conversationId, source };
}

async function startLiveMcp(): Promise<{ endpoint: McpEndpoint; stop: () => Promise<void> }> {
  const ctx = (): ToolContext => {
    const cfg = getConfig();
    return {
      roots: cfg.roots,
      caps: { ...cfg.capabilities },
      readOnly: cfg.readOnly,
      sessionTools: cfg.sessions.record,
      agentTools: cfg.multiAgent.enabled
    };
  };
  const endpoint = await startMcpServer(ctx);
  publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication ?? null);
  return {
    endpoint,
    stop: async () => {
      publishBridgeMcpEndpoint(null);
      await endpoint.stop();
    }
  };
}

function makeCallCtx(sessionId: string | null = null): CallContext {
  return {
    startedAt: Date.now(),
    transportKey: null,
    agent: null,
    caller: { transportKey: null, requestId: null, conversationId: null, sessionId },
    outcome: null,
    evidence: emptyEvidence()
  };
}

function makeCoreRegistrar(caps: Capabilities = ALL_CAPS) {
  const ctx: ToolContext = {
    roots: getConfig().roots,
    caps: { ...caps },
    readOnly: false,
    sessionTools: true,
    agentTools: true
  };
  const handlers = new Map<string, (args: Record<string, unknown>, extra?: unknown) => Promise<any>>();
  const dummyServer = {
    registerTool(name: string, _cfg: unknown, wrapped: (args: Record<string, unknown>, extra?: unknown) => Promise<any>) {
      handlers.set(name, wrapped);
    }
  } as any;
  const registrar = createRegistrar(dummyServer, ctx, 'core');
  registerCoreTools(registrar);
  return {
    call: (name: string, args: Record<string, unknown>) => {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`Missing tool handler: ${name}`);
      return fn(args, {});
    }
  };
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
}

beforeAll(async () => {
  priorStaging = process.env.COS_GEMINI_STAGING;
  process.env.COS_GEMINI_STAGING = '1';
  dir = await makeTempDir('gf-v16-next-leap-');
  workspaceDir = path.join(dir, 'workspace');
  workspaceDirB = path.join(dir, 'workspace-b');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(workspaceDirB, { recursive: true });
  mockApp.getPath.mockReturnValue(dir);
  initConfigPath(dir);
  initSecretsPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot));
  const baseConfig = defaultConfig();
  suiteConfig = {
    ...baseConfig,
    readOnly: false,
    roots: [
      { name: 'workspace', path: workspaceDir },
      { name: 'workspace-b', path: workspaceDirB }
    ],
    capabilities: { ...ALL_CAPS },
    sessions: { ...baseConfig.sessions, record: true },
    ui: { ...baseConfig.ui, autoContinue: false, newChatProvider: 'gemini', geminiCodeMode: true, geminiContextMode: false, secretsShield: true },
    multiAgent: { ...baseConfig.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false, allowUnattributedCalls: true },
    projects: { codeCheckpoints: true }
  };
  await saveConfig(suiteConfig);
  const port = await startBridge();
  expect(port).not.toBeNull();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  setSessionTailCacheEnabledForTest(true);
  await disposeCodeModePool();
  if (priorStaging === undefined) delete process.env.COS_GEMINI_STAGING;
  else process.env.COS_GEMINI_STAGING = priorStaging;
  await stopBridge();
  await flushSessions();
  await flushDurable();
  resetSessionStoreForTests();
  resetDurableForTests();
  await removeTempDir(dir);
});

beforeEach(async () => {
  setSessionTailCacheEnabledForTest(true);
  gitSpawnLog.clear();
  await saveConfig(suiteConfig);
  resetAgentsForTests();
  resetApprovalWaits();
  resetCheckpointsForTests();
  resetWorkspaces();
  resetWorkerGitSnapshotsForTest();
  clearVerifiedToolOverflowCacheForTest();
  resetBridgeForTests();
  resetBlockedChatsForTests();
  resetContinuationsForTests();
  resetRecorderForTests();
  setBrowserOpener(async () => {});
  const input = await import('../src/main/session/input.js');
  input.resetInputForTests();
  await writeDurableNow('session-input', []);
  await writeDurableNow('bridge-commands', null);
  await writeDurableNow('mcp-bridge-calls', null);
  await writeDurableNow('scheduled-runs', null);
  publishBridgeMcpEndpoint(null);
  await flushDurable();
  await setSecret('bridgeToken', '');
  token = null;
});

afterEach(async () => {
  setSessionTailCacheEnabledForTest(true);
  vi.restoreAllMocks();
  openPage?.window.__CLF_CONTENT_RECORDER__?.stop?.();
  openPage?.window.close();
  openPage = null;
  await disposeCodeModePool();
});

describe('Slice 1: Journal tail fast-path, stat invalidation, questionRevision, nested exec', () => {
  it('serves readRecentEvents and readEvents from verified OpenSession.tail with 0 journal file opens, and invalidates immediately on out-of-band append', async () => {
    const session = await createSession({ conversationId: 'v16-tail-conv-1', title: 'Tail cache test', provider: 'gemini' });
    await upsertMessageEvent(session.id, {
      kind: 'user_message',
      source: 'extension',
      time: 1_000,
      messageId: 'u1',
      message: stored('Initial prompt')
    });
    for (let i = 0; i < 12; i++) {
      await appendEvent(session.id, {
        kind: 'tool_call',
        source: 'mcp',
        time: 1_100 + i,
        call: {
          callId: `tc-${i}`,
          tool: 'read',
          attribution: 'agent',
          requestId: null,
          conversationId: 'v16-tail-conv-1',
          attributionMethod: 'request_id',
          args: stored('{}'),
          result: stored(`ok-${i}`),
          outcome: 'ok',
          durationMs: 1,
          summary: { kind: 'read', tone: 'neutral', title: `Read file ${i}` }
        }
      });
    }
    await flushSessions();

    const rawOpenSpy = vi.spyOn(rawPromises, 'open');
    const fsOpenSpy = vi.spyOn(fs, 'open');
    const rawReadSpy = vi.spyOn(rawPromises, 'readFile');
    const isJournal = (p: unknown) => typeof p === 'string' && (p.endsWith('events.jsonl') || p.endsWith('messages.jsonl'));

    const recent = await readRecentEvents(session.id, 5, { kinds: ['tool_call'] });
    expect(recent).toHaveLength(5);
    expect((recent[4] as any).call.callId).toBe('tc-11');

    const allEvents = await readEvents(session.id, { kinds: ['tool_call'] });
    expect(allEvents).toHaveLength(12);

    const opensOnTailHit = [
      ...rawOpenSpy.mock.calls.filter(c => isJournal(c[0])),
      ...fsOpenSpy.mock.calls.filter(c => isJournal(c[0])),
      ...rawReadSpy.mock.calls.filter(c => isJournal(c[0]))
    ];
    expect(opensOnTailHit).toHaveLength(0);

    // Out-of-band external append to events.jsonl must invalidate stat snapshot immediately.
    const eventsPath = path.join(dir, 'sessions', session.id, 'events.jsonl');
    const externalRow = JSON.stringify({
      seq: 99,
      kind: 'tool_call',
      source: 'mcp',
      time: 9_999,
      call: {
        callId: 'tc-external',
        tool: 'read',
        attribution: 'agent',
        requestId: null,
        conversationId: 'v16-tail-conv-1',
        attributionMethod: 'request_id',
        args: stored('{}'),
        result: stored('external'),
        outcome: 'ok',
        durationMs: 1,
        summary: { kind: 'read', tone: 'neutral', title: 'External row' }
      }
    });
    await fs.appendFile(eventsPath, `${externalRow}\n`, 'utf8');

    const afterAppend = await readRecentEvents(session.id, 3, { kinds: ['tool_call'] });
    expect(afterAppend.some(e => e.kind === 'tool_call' && e.call.callId === 'tc-external')).toBe(true);
  });

  it('preserves legacy user_message rows in events.jsonl under Buffer kind prefilter and flags corrupt torn lines', async () => {
    const session = await createSession({ conversationId: 'v16-legacy-conv', title: 'Legacy scan', provider: 'gemini' });
    await flushSessions();
    const eventsPath = path.join(dir, 'sessions', session.id, 'events.jsonl');
    const legacyUser = JSON.stringify({
      seq: 1,
      kind: 'user_message',
      source: 'extension',
      time: 2_000,
      messageId: 'legacy-u1',
      message: stored('Legacy events.jsonl question')
    });
    // Realistic crash-truncated line WITH `"kind":"tool_call"` must still reach JSON.parse for damaged accounting.
    await fs.writeFile(eventsPath, `${legacyUser}\n{"kind":"tool_call","seq":2,"truncated\n`, 'utf8');

    setSessionTailCacheEnabledForTest(false);
    const warnings: string[] = [];
    const unsubscribe = onLog((entry) => {
      if (entry.level === 'warn') warnings.push(entry.message);
    });
    try {
      const users = await readEvents(session.id, { kinds: ['user_message'] });
      expect(users).toHaveLength(1);
      expect((users[0] as any).messageId).toBe('legacy-u1');
      expect(warnings.some(w => w.includes('skipped 1 unreadable event line'))).toBe(true);
      // Confirm readRecentEvents also returns the legacy user_message row without losing it.
      const recentUsers = await readRecentEvents(session.id, 5, { kinds: ['user_message'] });
      expect(recentUsers.map(u => (u as any).messageId)).toEqual(['legacy-u1']);
    } finally {
      unsubscribe();
    }
  });

  it('keeps latestAuthoredQuestion cached across 20 tool_call appends and invalidates on a new user_message', async () => {
    const session = await createSession({ conversationId: 'v16-qrev-conv', title: 'Question rev', provider: 'gemini' });
    await upsertMessageEvent(session.id, {
      kind: 'user_message',
      source: 'extension',
      time: 1_000,
      messageId: 'q1',
      message: stored('First question')
    });
    const first = await readLatestUserMessage(session.id);
    expect(first?.messageId).toBe('q1');

    const rawOpenSpy = vi.spyOn(rawPromises, 'open');
    const fsOpenSpy = vi.spyOn(fs, 'open');
    const isJournal = (p: unknown) => typeof p === 'string' && (p.endsWith('events.jsonl') || p.endsWith('messages.jsonl'));

    for (let i = 0; i < 20; i++) {
      await appendEvent(session.id, {
        kind: 'tool_call',
        source: 'mcp',
        time: 2_000 + i,
        call: {
          callId: `qtc-${i}`,
          tool: 'read',
          attribution: 'agent',
          requestId: null,
          conversationId: 'v16-qrev-conv',
          attributionMethod: 'request_id',
          args: stored('{}'),
          result: stored('ok'),
          outcome: 'ok',
          durationMs: 1,
          summary: { kind: 'read', tone: 'neutral', title: `Read ${i}` }
        }
      });
      const again = await readLatestUserMessage(session.id);
      expect(again?.messageId).toBe('q1');
    }
    const journalReadOpens = [
      ...rawOpenSpy.mock.calls.filter(c => isJournal(c[0]) && c[1] === 'r'),
      ...fsOpenSpy.mock.calls.filter(c => isJournal(c[0]) && c[1] === 'r')
    ];
    expect(journalReadOpens).toHaveLength(0);

    await upsertMessageEvent(session.id, {
      kind: 'user_message',
      source: 'extension',
      time: 5_000,
      messageId: 'q2',
      message: stored('Second question')
    });
    const second = await readLatestUserMessage(session.id);
    expect(second?.messageId).toBe('q2');
  });

  it('persists nested core.exec tool_call rows durably in exact causal call order when outer exec resolves', async () => {
    await pair();
    const mcp = await startLiveMcp();
    try {
      for (let i = 0; i < 6; i++) {
        await fs.writeFile(path.join(workspaceDir, `seq-${i}.txt`), `content-${i}\n`, 'utf8');
      }
      const prime = await deliverPrime({ conversationId: '1111222233334444' });
      const callRes = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'exec-order-1',
          conversationId: prime.conversationId,
          agentCommandId: prime.id,
          provider: 'gemini',
          source: prime.source,
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const out = [];
              for (let i = 0; i < 6; i++) {
                const r = await tools.read({ paths: ['/workspace/seq-' + i + '.txt'] });
                out.push(unwrap(r).trim());
              }
              text(out.join(','));
            `
          }
        }
      });
      expect(callRes.status).toBe(200);
      expect(callRes.body.ok).toBe(true);
      await flushSessions();

      const session = await findSessionByConversation(prime.conversationId, { requireUnique: true });
      expect(session).toBeTruthy();
      const events = await readEvents(session!.id, { kinds: ['tool_call'] });
      const nestedReads = events
        .filter((e): e is Extract<typeof e, { kind: 'tool_call' }> => e.kind === 'tool_call' && e.call.tool === 'read' && e.call.nested === true)
        .map(e => e.call.summary.title);
      expect(nestedReads).toHaveLength(6);
      for (let i = 0; i < 6; i++) {
        expect(nestedReads[i]).toContain(`seq-${i}.txt`);
      }
    } finally {
      await mcp.stop();
    }
  });
});

describe('Slice 2: Structural outline mode, bounded parallel read, multi-query find, 3-gate Secrets Shield', () => {
  it('reduces a 1,500-line TS fixture by >15x with accurate line spans, returns short files verbatim, and still masks secrets in signatures', async () => {
    const blocks: string[] = [];
    for (let i = 0; i < 50; i++) {
      blocks.push([
        `export function computeWidget${i}(input: number): number {`,
        ...Array.from({ length: 28 }, (_, j) => `  const accumulatorStep_${j} = Math.imul(input + ${i * 31 + j}, 2654435761) >>> 0;`),
        `  return accumulatorStep_27;`,
        `}`
      ].join('\n'));
    }
    const bigTs = `export const SECRET_KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890ABCDEF";\n\n` + blocks.join('\n\n') + '\n';
    const bigPath = path.join(workspaceDir, 'big-module.ts');
    await fs.writeFile(bigPath, bigTs, 'utf8');

    const shortPath = path.join(workspaceDir, 'short.ts');
    const shortTs = 'export const a = 1;\nexport function hi() { return "hi"; }\n';
    await fs.writeFile(shortPath, shortTs, 'utf8');

    // Also test Python, Rust, Go, Markdown parsers directly.
    const pyOutline = extractStructuralOutline(
      Array.from({ length: 45 }, (_, i) => i === 0 ? 'class Engine:' : i === 1 ? '    def run(self, x):' : `        v_${i} = ${i}`).join('\n'),
      '/workspace/app.py'
    );
    expect(pyOutline).toContain('class Engine');
    expect(pyOutline).toContain('def run');

    const rsOutline = extractStructuralOutline(
      ['pub struct Worker {', '    id: usize,', '}', 'impl Worker {', '    pub fn tick(&self) -> usize {', ...Array.from({ length: 42 }, (_, i) => `        let x${i} = ${i};`), '        self.id', '    }', '}'].join('\n'),
      '/workspace/lib.rs'
    );
    expect(rsOutline).toContain('struct Worker');
    expect(rsOutline).toContain('fn tick');

    const goOutline = extractStructuralOutline(
      ['package main', 'type Runner struct { ID int }', 'func (r *Runner) Start() error {', ...Array.from({ length: 42 }, (_, i) => `  _ = ${i}`), '  return nil', '}'].join('\n'),
      '/workspace/main.go'
    );
    expect(goOutline).toContain('type Runner');
    expect(goOutline).toContain('Start');

    const mdOutline = extractStructuralOutline(
      ['# Top Title', ...Array.from({ length: 25 }, () => 'body paragraph line'), '## Second Section', ...Array.from({ length: 25 }, () => 'more text')].join('\n'),
      '/workspace/README.md'
    );
    expect(mdOutline).toContain('# Top Title');
    expect(mdOutline).toContain('## Second Section');

    const reg = makeCoreRegistrar();
    const outRes = await runInCallContext(makeCallCtx(), () =>
      reg.call('read', { paths: ['/workspace/big-module.ts'], mode: 'outline' })
    );
    expect(outRes.isError).not.toBe(true);
    const outText = resultText(outRes);
    expect(bigTs.length / outText.length).toBeGreaterThan(15);
    expect(outText).toMatch(/L\d+-L\d+:.*computeWidget0/);
    expect(outText).toMatch(/L\d+-L\d+:.*computeWidget49/);
    // Secrets Shield MUST mask embedded secret literal even in outline mode!
    expect(outText).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz1234567890ABCDEF');

    const shortRes = await runInCallContext(makeCallCtx(), () =>
      reg.call('read', { paths: ['/workspace/short.ts'], mode: 'outline' })
    );
    expect(resultText(shortRes)).toContain('export function hi()');
  });

  it('supports outline mode inside nested core.exec, deterministic multi-target parallel read, and multi-query find (dir + single file)', async () => {
    const orderedNames = Array.from({ length: 10 }, (_, i) => `ord-${String(i).padStart(2, '0')}.ts`);
    for (let i = 0; i < orderedNames.length; i++) {
      await fs.writeFile(
        path.join(workspaceDir, orderedNames[i]!),
        `export const MARKER_${i} = "val_${i}";\n${Array.from({ length: 45 }, (_, j) => `// pad ${j}`).join('\n')}\n`,
        'utf8'
      );
    }

    const reg = makeCoreRegistrar();
    const multiRes = await runInCallContext(makeCallCtx(), () =>
      reg.call('read', { paths: orderedNames.map(n => `/workspace/${n}`) })
    );
    const multiText = resultText(multiRes);
    let lastPos = -1;
    for (let i = 0; i < orderedNames.length; i++) {
      const pos = multiText.indexOf(`MARKER_${i}`);
      expect(pos).toBeGreaterThan(lastPos);
      lastPos = pos;
    }

    // Directory listing preserves sorted deterministic order.
    const dirRes = await runInCallContext(makeCallCtx(), () => reg.call('read', { paths: ['/workspace'] }));
    const dirText = resultText(dirRes);
    expect(dirText.indexOf('ord-00.ts')).toBeLessThan(dirText.indexOf('ord-09.ts'));

    // Multi-query find over directory (single rg invocation).
    const findReg = makeCoreRegistrar({ ...ALL_CAPS, command: false });
    gitSpawnLog.clear();
    const dirFind = await runInCallContext(makeCallCtx(), () =>
      findReg.call('find', { path: '/workspace', mode: 'content', queries: ['MARKER_1', 'MARKER_5', 'MARKER_9'] })
    );
    const dirFindText = resultText(dirFind);
    expect(dirFindText).toContain('MARKER_1');
    expect(dirFindText).toContain('MARKER_5');
    expect(dirFindText).toContain('MARKER_9');

    // Multi-query searchOneFile (both content and name modes).
    const singleFile = path.join(workspaceDir, 'multi-single.ts');
    await fs.writeFile(singleFile, 'alphaToken = 1\nbetaToken = 2\ngammaToken = 3\n', 'utf8');
    const oneContent = await searchOneFile(singleFile, '/workspace/multi-single.ts', {
      query: 'alphaToken',
      queries: ['alphaToken', 'gammaToken'],
      mode: 'content',
      caseSensitive: true,
      regex: false,
      maxResults: 20
    });
    expect(oneContent.hits.map(h => h.line)).toEqual([1, 3]);
    const oneName = await searchOneFile(singleFile, '/workspace/multi-single.ts', {
      query: 'nope',
      queries: ['nope', 'multi-single'],
      mode: 'name',
      caseSensitive: false,
      regex: false,
      maxResults: 5
    });
    expect(oneName.hits).toHaveLength(1);

    // Outline inside nested core.exec over /mcp-bridge/call.
    await pair();
    const mcp = await startLiveMcp();
    try {
      const prime = await deliverPrime({ conversationId: '2222333344445555' });
      const res = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'exec-outline-1',
          conversationId: prime.conversationId,
          agentCommandId: prime.id,
          provider: 'gemini',
          source: prime.source,
          surface: 'core',
          name: 'exec',
          arguments: { code: `text(unwrap(await tools.read({ paths: ['/workspace/ord-00.ts'], mode: 'outline' })));` }
        }
      });
      expect(res.status).toBe(200);
      expect(res.body.content?.[0]?.text).toContain('MARKER_0');
    } finally {
      await mcp.stop();
    }
  });

  it('3-gate Secrets Shield masks real credential families, keeps TAP PASS: exemption, and skips unclosed PEM markers', () => {
    const samples = [
      'key=sk-proj-abcdefghijklmnopqrstuvwxyz1234567890ABCD',
      'anth=sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890',
      'gh=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'bearer: Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'OPENAI_API_KEY=super_secret_value_1234567890',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----'
    ];
    for (const s of samples) {
      const out = maskSecrets(s);
      expect(out.masked.length, `expected mask for: ${s.slice(0, 24)}`).toBeGreaterThan(0);
      expect(out.text).not.toBe(s);
    }
    // Unclosed PEM header with no END marker should exit fast without masking.
    const unclosedPem = 'const banner = "-----BEGIN PRIVATE KEY-----";\nconst plain = 42;\n';
    expect(maskSecrets(unclosedPem).masked).toEqual([]);

    // TAP test log PASS: exemption stays intact.
    const tap = 'PASS: suite/alpha_test_12345678901234567890\nFAIL: none\n';
    expect(maskSecrets(tap).masked).toEqual([]);

    // P1.1 regression: ACCESS_KEY_ID paired with a token prefix must still trigger settingHits().
    const accessKeyPlusToken =
      'AWS_ACCESS_KEY_ID=LTAI5tAbCdEfGhIjKlMnOpQr\nNOTE=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const maskedPair = maskSecrets(accessKeyPlusToken);
    expect(maskedPair.masked).toContain('secret setting');
    expect(maskedPair.masked).toContain('GitHub token');
    expect(maskedPair.text).not.toContain('LTAI5tAbCdEfGhIjKlMnOpQr');
    expect(maskedPair.text).not.toContain('ghp_1234567890');
  });
});

describe('Slice 3: wireBytes crash fix, fast cos-mcp settle, and createGeminiDom WeakMap cache', () => {
  function bootGeminiPage(options: {
    upload?: boolean;
    mcpResultText?: string;
    contextMode?: boolean;
    contextDocument?: boolean;
    extraMarkup?: string;
  } = {}) {
    const conv = '4f8a9b2c1d3e5f60';
    const inputId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    openPage = new JSDOM(
      `<!doctype html><title>Gemini</title><nav><a aria-label="Google Account: Gemini v16" href="#account"></a></nav><main>` +
      `<user-query><div class="query-text">Run local check.</div></user-query>` +
      `${options.extraMarkup ?? ''}` +
      `<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>` +
      `${options.upload ? '<input type="file">' : ''}` +
      `<button class="send-button" data-testid="send-button" aria-label="Send"></button></input-area-v2></main>`,
      { url: `https://gemini.google.com/app/${conv}`, runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const win = openPage.window as any;
    win.TextEncoder = TextEncoder;
    Object.defineProperty(win.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
    win.postMessage = (data: unknown, targetOrigin: string) => queueMicrotask(() => {
      win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: targetOrigin === '*' ? win.location.origin : targetOrigin }));
    });
    let hook: any;
    const sent: any[] = [];
    const bridgeCalls: any[] = [];
    const uncaught: unknown[] = [];
    win.addEventListener('error', (ev: any) => uncaught.push(ev.error ?? ev.message));
    win.CLF_TEST_HOOK = (value: unknown) => { hook = value; };
    win.setInterval = () => 0;
    win.chrome = {
      runtime: {
        id: 'gemini-v16-fixture',
        getManifest: () => ({ name: 'CoS Gemini Staging (isolated test)' }),
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async (message: any) => {
          sent.push(message);
          if (message.type === 'status') return { connected: true, paired: true, pending: 0 };
          if (message.type === 'correlate') return { ok: true, data: { conversationId: conv, confirmed: [] } };
          if (message.type === 'activity') return { ok: true, data: { entries: [], stream: [], pendingTools: 0 } };
          if (message.type === 'mcp_bridge_tools') {
            return { ok: true, status: 200, data: { surfaces: [{ surface: 'core', tools: [{ name: 'read', inputSchema: { type: 'object' } }] }], tools: [{ surface: 'core', tool: { name: 'read', inputSchema: { type: 'object' } } }] } };
          }
          if (message.type === 'gemini_context_delivery_check') return { ok: true, authorized: true };
          if (message.type === 'gemini_mcp_result_intent') return { ok: true, authorized: true };
          if (message.type === 'mcp_bridge_call') {
            bridgeCalls.push(message);
            return {
              ok: true,
              status: 200,
              data: {
                ok: true,
                content: [{ type: 'text', text: options.mcpResultText ?? 'ok' }],
                ...(options.contextMode ? { contextMode: true } : {}),
                ...(options.contextDocument ? { contextDocument: true } : {})
              }
            };
          }
          return { ok: true, pending: 0, durable: true };
        }
      },
      storage: { onChanged: { addListener() {}, removeListener() {} } }
    };
    win.eval(domSource);
    win.eval(contentSource);
    const doc = win.document;
    const host = doc.querySelector('input-area-v2')!;
    const editor = doc.querySelector('.ql-editor')!;
    let files: any[] = [];
    let file: any = null;
    if (options.upload) {
      const fileInput = host.querySelector('input[type="file"]') as any;
      Object.defineProperty(fileInput, 'files', { configurable: true, get: () => files, set: v => { files = v; } });
      win.DataTransfer = class {
        files: any[] = [];
        items = { add: (v: any) => { this.files.push(v); } };
      };
      fileInput.addEventListener('change', () => {
        file = files[0];
        const tile = doc.createElement('file-preview');
        tile.setAttribute('data-file-name', file.name);
        host.append(tile);
      });
    }
    host.querySelector('.send-button')!.addEventListener('click', () => {
      const text = editor.textContent || '';
      const fileName = file && host.querySelector('file-preview') ? file.name : null;
      win.setTimeout(() => {
        const user = doc.createElement('user-query');
        const q = doc.createElement('div');
        q.className = 'query-text';
        q.textContent = text;
        user.append(q);
        if (fileName) {
          const att = doc.createElement('user-query-file-preview');
          att.setAttribute('data-file-name', fileName);
          user.append(att);
        }
        doc.querySelector('main')!.append(user);
        host.querySelector('file-preview')?.remove();
        editor.textContent = '';
        editor.innerText = '';
      }, 0);
    });
    return { win, doc, sent, bridgeCalls, uncaught, hook: () => hook, conv, inputId };
  }

  it('delivers Context Mode .txt attachment without ReferenceError (wireBytes fix) and arms next resultTurn', async () => {
    const bigScoped = 'CTX_HEAD\n' + '0123456789abcdef\n'.repeat(1_000) + 'CTX_TAIL';
    const fx = bootGeminiPage({ upload: true, mcpResultText: bigScoped, contextMode: true, contextDocument: true });
    await vi.waitFor(() => expect(fx.hook()).toBeTruthy());
    fx.hook().observe();
    const priorUser = fx.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
    expect(fx.hook().armGeminiPrimeMcpTurnForTest(fx.conv, fx.inputId, priorUser.id)).toBe(true);

    const assistant = fx.doc.createElement('model-response');
    const mc = fx.doc.createElement('message-content');
    const pre = fx.doc.createElement('pre');
    const code = fx.doc.createElement('code');
    code.className = 'language-cos-mcp';
    code.textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read', arguments: { path: '/workspace/a.ts' } });
    pre.append(code);
    mc.append(pre);
    assistant.append(mc);
    fx.doc.querySelector('main')!.append(assistant);
    fx.hook().observe();

    await vi.waitFor(() => {
      const diag = fx.sent.find(m => m.type === 'trace' && m.kind === 'result-context-delivery' ||
        (m.type === 'events' && m.entries?.some((e: any) => e.event?.kind === 'user_message' && e.event?.mcpResult === true)));
      expect(diag).toBeTruthy();
    }, { timeout: 5_000 });

    // Confirm zero ReferenceError / uncaught error and no result-arm-fail.
    expect(fx.uncaught).toEqual([]);
    const events = fx.sent.filter(m => m.type === 'events').flatMap(m => m.entries.map((e: any) => e.event));
    expect(events.some(e => e.kind === 'chat_error')).toBe(false);
    expect(events.some(e => e.kind === 'user_message' && e.mcpResult === true)).toBe(true);
  });

  it('settles valid cos-mcp fences in <600ms while holding invalid JSON fences for >=1200ms', async () => {
    const fxValid = bootGeminiPage({ mcpResultText: 'fast' });
    await vi.waitFor(() => expect(fxValid.hook()).toBeTruthy());
    fxValid.hook().observe();
    const u1 = fxValid.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
    expect(fxValid.hook().armGeminiPrimeMcpTurnForTest(fxValid.conv, fxValid.inputId, u1.id)).toBe(true);

    const mr1 = fxValid.doc.createElement('model-response');
    mr1.innerHTML = '<message-content><pre><code class="language-cos-mcp">{"cos_mcp":true,"surface":"core","name":"read","arguments":{}}</code></pre></message-content>';
    const t0 = performance.now();
    fxValid.doc.querySelector('main')!.append(mr1);
    fxValid.hook().observe();
    await vi.waitFor(() => expect(fxValid.bridgeCalls.length).toBe(1), { timeout: 1_500, interval: 15 });
    const validElapsed = performance.now() - t0;
    expect(validElapsed).toBeLessThan(600);

    openPage?.window.close();
    openPage = null;

    // Invalid JSON cos-mcp block must NOT dispatch/reject before 1,200 ms.
    const fxInvalid = bootGeminiPage();
    await vi.waitFor(() => expect(fxInvalid.hook()).toBeTruthy());
    fxInvalid.hook().observe();
    const u2 = fxInvalid.win.CLF_DOM.messages().find((row: any) => row.role === 'user');
    expect(fxInvalid.hook().armGeminiPrimeMcpTurnForTest(fxInvalid.conv, fxInvalid.inputId, u2.id)).toBe(true);

    const mr2 = fxInvalid.doc.createElement('model-response');
    mr2.innerHTML = '<message-content><pre><code class="language-cos-mcp">{"cos_mcp":true,"surface":"core","name":"read"</code></pre></message-content>';
    fxInvalid.doc.querySelector('main')!.append(mr2);
    fxInvalid.hook().observe();
    await new Promise(r => setTimeout(r, 700));
    const earlyResultEvents = fxInvalid.sent.filter(m => m.type === 'events').flatMap(m => m.entries.map((e: any) => e.event))
      .filter(e => e.kind === 'user_message' && e.mcpResult === true);
    expect(fxInvalid.bridgeCalls.length).toBe(0);
    expect(earlyResultEvents).toHaveLength(0);
  });

  it('caches historical Gemini turn text via WeakMap and invalidates synchronously via MutationObserver.takeRecords()', async () => {
    const turns = Array.from({ length: 20 }, (_, i) =>
      `<user-query data-turn-key="u-${i}"><div class="query-text">User prompt ${i}</div></user-query>` +
      `<model-response data-turn-key="a-${i}"><message-content><p>Assistant answer ${i}</p></message-content></model-response>`
    ).join('');
    openPage = new JSDOM(`<!doctype html><main>${turns}</main>`, {
      url: 'https://gemini.google.com/app/cachetest01',
      runScripts: 'outside-only',
      pretendToBeVisual: true
    });
    const win = openPage.window as any;
    win.eval(domSource);

    const firstAssistantContent = win.document.querySelector('model-response[data-turn-key="a-0"] message-content');
    let textReads = 0;
    const origDesc = Object.getOwnPropertyDescriptor(win.Node.prototype, 'textContent')!;
    Object.defineProperty(firstAssistantContent, 'innerText', {
      configurable: true,
      get() {
        textReads++;
        return origDesc.get!.call(this);
      }
    });

    const m1 = win.CLF_DOM.messages();
    expect(m1).toHaveLength(40);
    const readsAfterFirst = textReads;
    expect(readsAfterFirst).toBeGreaterThanOrEqual(1);

    // Second poll without DOM mutation must hit WeakMap cache (0 extra innerText reads).
    const m2 = win.CLF_DOM.messages();
    expect(m2[1].text).toContain('Assistant answer 0');
    expect(textReads).toBe(readsAfterFirst);

    // Synchronous DOM mutation followed immediately by messages() (no microtask yield!) must invalidate via takeRecords().
    firstAssistantContent.querySelector('p').textContent = 'Assistant answer 0 UPDATED';
    const m3 = win.CLF_DOM.messages();
    expect(m3[1].text).toContain('Assistant answer 0 UPDATED');
    expect(textReads).toBeGreaterThan(readsAfterFirst);
  });
});

describe('Slice 4: Cross-account Compact & Resume lineage, local handoff roster/docs, and Git batching', () => {
  it('allows destConv to read sourceConv G2 & overflow documents and replay >15KB mutating exec_command, while failing closed on sourceConv, project move, and secretsShield flip', async () => {
    await saveConfig({
      ...suiteConfig,
      ui: { ...suiteConfig.ui, geminiContextMode: true, secretsShield: true }
    });
    const projA = await addProject(workspaceDir);
    const projB = await addProject(workspaceDirB);
    await pair();
    const mcp = await startLiveMcp();
    try {
      // Create a large log file to trigger Context Mode archive on sourceConv.
      const bigLog = Array.from({ length: 600 }, (_, i) => `2026-12-06T12:00:${String(i % 60).padStart(2, '0')}Z INFO line_${i} payload_abcdef0123456789`).join('\n');
      await fs.writeFile(path.join(workspaceDir, 'server.log'), bigLog, 'utf8');

      const sourceConv = 'aaaa1111bbbb2222';
      const destConv = 'cccc3333dddd4444';
      const p1 = await deliverPrime({ conversationId: sourceConv, tab: 101 });
      const sess = await findSessionByConversation(sourceConv, { requireUnique: true });
      expect(sess).toBeTruthy();
      await assignSessionProject(sess!.id, projA.id);

      // 1) Context Mode read on sourceConv -> creates scoped ToolDocumentReference.
      const readRes = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'g2-read-log',
          conversationId: sourceConv,
          agentCommandId: p1.id,
          provider: 'gemini',
          source: p1.source,
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/workspace/server.log'] }
        }
      });
      expect(readRes.status).toBe(200);
      const docAttachmentId: string | undefined =
        readRes.body.overflowDocument?.attachmentId ??
        JSON.parse(readRes.body.content?.[0]?.text ?? '{}')?.attachmentId;
      expect(typeof docAttachmentId).toBe('string');

      // 2) >15KB mutating exec_command on sourceConv with a side-effect counter file.
      const counterFile = path.join(workspaceDir, 'mut-count.txt');
      const runnerFile = path.join(workspaceDir, 'mut-runner.cjs');
      await fs.writeFile(
        runnerFile,
        `const fs = require('node:fs');\nconst p = ${JSON.stringify(counterFile)};\nconst n = fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf8')) + 1 : 1;\nfs.writeFileSync(p, String(n));\nprocess.stdout.write('MUT_OUT_' + 'x'.repeat(18000) + '_RUN_' + n);\n`,
        'utf8'
      );
      const cmdScript = 'node mut-runner.cjs';
      const mutRes = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'mut-exec-18k',
          conversationId: sourceConv,
          agentCommandId: p1.id,
          provider: 'gemini',
          source: p1.source,
          surface: 'core',
          name: 'exec_command',
          arguments: { cmd: cmdScript, workdir: '/workspace' }
        }
      });
      expect(mutRes.status).toBe(200);
      expect(await fs.readFile(counterFile, 'utf8')).toBe('1');

      // 3) Commit Compact & Resume failover sourceConv -> destConv.
      const rebound = await rebindSession(sess!.id, sourceConv, destConv, 'handoff-v16-0001');
      expect(rebound).toBe(true);
      const updatedSess = await getSession(sess!.id);
      expect(sessionLineageIncludes(updatedSess, sourceConv)).toBe(true);
      expect(sessionLineageIncludes(updatedSess, destConv)).toBe(true);
      expect(sessionLineageIncludes(updatedSess, 'unrelated9999999')).toBe(false);

      // Authorize destConv as Gemini Prime on the same local session.
      const p2 = await deliverPrime({ conversationId: destConv, tab: 102, sessionId: sess!.id });

      // 4) destConv can read_session_document & inspect_session_document for sourceConv's document!
      const destRead = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'dest-read-doc',
          conversationId: destConv,
          agentCommandId: p2.id,
          provider: 'gemini',
          source: p2.source,
          surface: 'core',
          name: 'read_session_document',
          arguments: { attachment_id: docAttachmentId, offset: 0 }
        }
      });
      expect(destRead.status).toBe(200);
      expect(destRead.body.ok).toBe(true);

      const destInspect = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'dest-inspect-doc',
          conversationId: destConv,
          agentCommandId: p2.id,
          provider: 'gemini',
          source: p2.source,
          surface: 'core',
          name: 'inspect_session_document',
          arguments: { attachment_id: docAttachmentId, mode: 'search', queries: ['line_42'] }
        }
      });
      expect(destInspect.status).toBe(200);
      expect(destInspect.body.ok).toBe(true);

      // 5) destConv replaying the >15KB mutating exec_command gets 200 cached replay WITHOUT re-running!
      const replayRes = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'mut-exec-18k',
          conversationId: destConv,
          agentCommandId: p2.id,
          provider: 'gemini',
          source: p2.source,
          surface: 'core',
          name: 'exec_command',
          arguments: { cmd: cmdScript, workdir: '/workspace' }
        }
      });
      expect(replayRes.status).toBe(200);
      expect(await fs.readFile(counterFile, 'utf8')).toBe('1');

      // 6) Superseded sourceConv fails closed (409 or 403).
      const staleRes = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'stale-source-read',
          conversationId: sourceConv,
          agentCommandId: p1.id,
          provider: 'gemini',
          source: p1.source,
          surface: 'core',
          name: 'read_session_document',
          arguments: { attachment_id: docAttachmentId, offset: 0 }
        }
      });
      expect([403, 409]).toContain(staleRes.status);

      // 7) secretsShield flip revokes destConv immediately (403).
      await saveConfig({
        ...getConfig(),
        ui: { ...getConfig().ui, geminiContextMode: true, secretsShield: false }
      });
      const afterShieldFlip = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'dest-read-after-shield-flip',
          conversationId: destConv,
          agentCommandId: p2.id,
          provider: 'gemini',
          source: p2.source,
          surface: 'core',
          name: 'read_session_document',
          arguments: { attachment_id: docAttachmentId, offset: 0 }
        }
      });
      expect(afterShieldFlip.status).toBe(403);

      // Restore secretsShield -> verify moveSessionProject also revokes permanently (403).
      await saveConfig({
        ...getConfig(),
        ui: { ...getConfig().ui, geminiContextMode: true, secretsShield: true }
      });
      await moveSessionProject(sess!.id, projB.id);
      const afterProjectMove = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'dest-read-after-move',
          conversationId: destConv,
          agentCommandId: p2.id,
          provider: 'gemini',
          source: p2.source,
          surface: 'core',
          name: 'read_session_document',
          arguments: { attachment_id: docAttachmentId, offset: 0 }
        }
      });
      expect(afterProjectMove.status).toBe(403);
    } finally {
      await mcp.stop();
    }
  });

  it('allows destConv to read sourceConv non-Context-Mode scoped overflow document after failover', async () => {
    await saveConfig({
      ...suiteConfig,
      ui: { ...suiteConfig.ui, geminiContextMode: false, secretsShield: true }
    });
    const projA = await addProject(workspaceDir);
    await pair();
    const mcp = await startLiveMcp();
    try {
      const bigTxt = 'OVF_LINE\n'.repeat(2_000);
      await fs.writeFile(path.join(workspaceDir, 'ovf.txt'), bigTxt, 'utf8');
      const sourceConv = 'eeee5555ffff6666';
      const destConv = '7777888899990000';
      const p1 = await deliverPrime({ conversationId: sourceConv, tab: 103 });
      const sess = await findSessionByConversation(sourceConv, { requireUnique: true });
      await assignSessionProject(sess!.id, projA.id);

      const readRes = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'ovf-read-1',
          conversationId: sourceConv,
          agentCommandId: p1.id,
          provider: 'gemini',
          source: p1.source,
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/workspace/ovf.txt'] }
        }
      });
      expect(readRes.status).toBe(200);
      const attId = readRes.body.overflowDocument?.attachmentId;
      expect(typeof attId).toBe('string');

      expect(await rebindSession(sess!.id, sourceConv, destConv, 'handoff-ovf-0001')).toBe(true);
      const p2 = await deliverPrime({ conversationId: destConv, tab: 104, sessionId: sess!.id });
      const destRead = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'ovf-dest-read',
          conversationId: destConv,
          agentCommandId: p2.id,
          provider: 'gemini',
          source: p2.source,
          surface: 'core',
          name: 'read_session_document',
          arguments: { attachment_id: attId, offset: 0 }
        }
      });
      expect(destRead.status).toBe(200);
      expect(destRead.body.ok).toBe(true);
    } finally {
      await mcp.stop();
    }
  });

  it('includes caller-scoped active/sleeping worker roster, valid tool document IDs, and created/deleted file markers in buildLocalHistoryBrief without cross-chat leakage', async () => {
    const convA = 'conv-handoff-prime-a';
    const convB = 'conv-handoff-prime-b';
    const sessionA = await createSession({ conversationId: convA, title: 'Handoff Rich', provider: 'gemini' });
    await upsertMessageEvent(sessionA.id, {
      kind: 'user_message',
      source: 'extension',
      time: 1_000,
      messageId: 'u1',
      message: stored('Coordinate swarm and refactor modules.')
    });
    await appendEvent(sessionA.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: 1_100,
      call: {
        callId: 'c-add',
        tool: 'apply_patch',
        attribution: 'agent',
        requestId: null,
        conversationId: convA,
        attributionMethod: 'request_id',
        args: stored('{}'),
        result: stored('ok'),
        outcome: 'ok',
        durationMs: 2,
        summary: { kind: 'create', tone: 'good', title: 'Created src/fresh.ts' },
        changes: [{ path: 'src/fresh.ts', added: 25, removed: 0, approximate: false }]
      }
    });
    await appendEvent(sessionA.id, {
      kind: 'tool_call',
      source: 'mcp',
      time: 1_200,
      call: {
        callId: 'c-del',
        tool: 'apply_patch',
        attribution: 'agent',
        requestId: null,
        conversationId: convA,
        attributionMethod: 'request_id',
        args: stored('{}'),
        result: stored('ok'),
        outcome: 'ok',
        durationMs: 2,
        summary: { kind: 'delete', tone: 'warn', title: 'Deleted src/obsolete.ts' },
        changes: [{ path: 'src/obsolete.ts', added: 0, removed: 19, approximate: false }]
      }
    });
    const archived = await archiveToolOverflowDocument(sessionA.id, 'ARCHIVED_TOOL_BODY_' + 'z'.repeat(1200));
    expect(archived).toBeTruthy();
    const listed = await listValidToolDocumentReferences(sessionA.id, 8);
    expect(listed.some(d => d.attachmentId === archived!.attachmentId)).toBe(true);

    // Spawn worker in convA (own) and convB (foreign — must NOT leak!).
    const spawnedA = spawn({
      caller: { conversationId: convA, provider: 'gemini' },
      workers: [{ label: 'Parser Auditor', provider: 'chatgpt', task: 'Audit parser bounds' }]
    });
    const workerAId = spawnedA.created[0]!.id;
    bindConversation(workerAId, 'worker-conv-a1', spawnedA.runId);
    finishAgent({ conversationId: 'worker-conv-a1' }, 'Parser clean');

    spawn({
      caller: { conversationId: convB, provider: 'gemini' },
      workers: [{ label: 'FOREIGN_SECRET_WORKER', provider: 'chatgpt', task: 'FOREIGN_TASK_DO_NOT_LEAK' }]
    });

    const brief = await buildLocalHistoryBrief(sessionA.id, { reason: 'quota_failover' });
    expect(brief.text).toContain('src/fresh.ts (+25 −0, created)');
    expect(brief.text).toContain('src/obsolete.ts (+0 −19, deleted)');
    expect(brief.text).toContain(archived!.attachmentId);
    expect(brief.text).toContain(workerAId);
    expect(brief.text).toContain('Parser Auditor');
    expect(brief.text).not.toContain('FOREIGN_SECRET_WORKER');
    expect(brief.text).not.toContain('FOREIGN_TASK_DO_NOT_LEAK');
  });

  it('coalesces git status --porcelain to 1 spawn across 4 sleeping workers sharing one cwd, and restores 24 checkpoint files with <=2 ls-tree spawns', async () => {
    const repoDir = path.join(workspaceDir, 'shared-git-repo');
    await fs.mkdir(repoDir, { recursive: true });
    await git(repoDir, 'init');
    await git(repoDir, 'config', 'user.email', 'test@example.com');
    await git(repoDir, 'config', 'user.name', 'GF Test');
    await git(repoDir, 'config', 'core.autocrlf', 'false');
    for (let i = 0; i < 24; i++) {
      await fs.writeFile(path.join(repoDir, `f-${String(i).padStart(2, '0')}.txt`), `orig-${i}\n`, 'utf8');
    }
    await git(repoDir, 'add', '.');
    await git(repoDir, 'commit', '-m', 'init');

    // 1) prepareDirtyWorktreeNotices with 4 sleeping workers on shared repoDir -> 1 git status spawn.
    const primeConv = 'prime-shared-git-conv';
    setWorkspaceFor(`chat:${primeConv}`, { real: repoDir, virtual: '/workspace/shared-git-repo' });
    const spawned = spawn({
      caller: { conversationId: primeConv, provider: 'gemini' },
      workers: [
        { label: 'W1', task: 't1' },
        { label: 'W2', task: 't2' },
        { label: 'W3', task: 't3' },
        { label: 'W4', task: 't4' }
      ]
    });
    const workers = spawned.created;
    for (let i = 0; i < workers.length; i++) {
      const wConv = `worker-shared-conv-${i}`;
      bindConversation(workers[i]!.id, wConv, spawned.runId);
      setWorkspaceFor(`chat:${wConv}`, { real: repoDir, virtual: '/workspace/shared-git-repo' });
      const done = finishAgent({ conversationId: wConv }, `done-${i}`);
      expect(done.info.state).toBe('sleeping');
      await captureWorkerGitPorcelainSnapshot({ ...done.info, primeConversationId: primeConv });
    }

    await fs.writeFile(path.join(repoDir, 'f-00.txt'), 'dirty-change\n', 'utf8');
    gitSpawnLog.clear();
    const prepared = await prepareDirtyWorktreeNotices(
      { conversationId: primeConv, provider: 'gemini' },
      workers.map(w => ({ to: w.id, text: 'follow up' }))
    );
    const statusCalls = gitSpawnLog.calls.filter(c => c.cmd === 'git' && c.args.includes('status'));
    expect(statusCalls).toHaveLength(1);
    expect(prepared.items.every(item => item.text.includes('f-00.txt'))).toBe(true);
    prepared.commit();

    // 2) Checkpoint restore of 24 modified files uses <=2 ls-tree spawns (fromTree + guardTree).
    await fs.writeFile(path.join(repoDir, 'f-00.txt'), 'orig-0\n', 'utf8');
    const proj = await addProject(repoDir);
    const cpSession = await createSession({ conversationId: 'cp-conv-1', title: 'CP batch', provider: 'gemini' });
    await assignSessionProject(cpSession.id, proj.id);
    await runInCallContext({
      ...makeCallCtx(cpSession.id),
      caller: { transportKey: null, requestId: 'cp-req-1', conversationId: 'cp-conv-1', sessionId: cpSession.id }
    }, () => checkpointBeforePatch([path.join(repoDir, 'f-00.txt')]));
    const cps = await listCheckpoints(proj.id);
    expect(cps.length).toBeGreaterThanOrEqual(1);
    const cpId = cps[0]!.id;

    for (let i = 0; i < 24; i++) {
      await fs.writeFile(path.join(repoDir, `f-${String(i).padStart(2, '0')}.txt`), `modified-${i}\n`, 'utf8');
    }
    const snap = await readProjectGitSnapshot(proj.id, `${CHECKPOINT_REF_PREFIX}${cpId}`);
    expect(snap.state).toBe('ready');
    expect(snap.changes).toHaveLength(24);

    gitSpawnLog.clear();
    const restored = await restoreCheckpoint(proj.id, cpId, null, snap.revision!, async () => true);
    expect(restored.confirmed).toBe(true);
    expect(restored.restored).toHaveLength(24);
    expect(restored.skipped).toHaveLength(0);
    const lsTreeCalls = gitSpawnLog.calls.filter(c => c.cmd.includes('git') && c.args.includes('ls-tree'));
    expect(lsTreeCalls.length).toBeLessThanOrEqual(2);
    expect(await fs.readFile(path.join(repoDir, 'f-23.txt'), 'utf8')).toBe('orig-23\n');
  });
});

describe('Audit regressions (P1.2, P1.4, P2.5)', () => {
  it('appendEvent does not bless an externally appended events.jsonl and reopen avoids questionRevision ABA', async () => {
    const session = await createSession({ conversationId: 'v16-ext-edit-conv', title: 'Ext edit', provider: 'gemini' });
    const eventsPath = path.join(dir, 'sessions', session.id, 'events.jsonl');
    await appendEvent(session.id, {
      kind: 'note',
      source: 'app',
      time: 1_000,
      message: stored('initial')
    });
    // Out-of-band external append of a legacy user_message row before next appendEvent.
    const extRow = JSON.stringify({
      seq: 2,
      kind: 'user_message',
      source: 'extension',
      time: 1_500,
      messageId: 'ext-u2',
      message: stored('Externally appended question')
    });
    await fs.appendFile(eventsPath, `${extRow}\n`, 'utf8');
    // Subsequent in-process append must detect the size delta mismatch and NOT hide `ext-u2`.
    await appendEvent(session.id, {
      kind: 'note',
      source: 'app',
      time: 2_000,
      message: stored('after-external')
    });
    const all = await readEvents(session.id, { kinds: ['user_message'] });
    expect(all.some(ev => (ev as any).messageId === 'ext-u2')).toBe(true);
    const latest = await readLatestUserMessage(session.id);
    expect(latest?.messageId).toBe('ext-u2');

    // Close session, mutate events.jsonl while closed, reopen -> must observe new question (no ABA hit).
    await endSession(session.id);
    const closedRow = JSON.stringify({
      seq: 4,
      kind: 'user_message',
      source: 'extension',
      time: 3_000,
      messageId: 'reopened-u4',
      message: stored('Question written while closed')
    });
    await fs.appendFile(eventsPath, `${closedRow}\n`, 'utf8');
    await readActivityEvents(session.id, 0);
    const reopenedLatest = await readLatestUserMessage(session.id);
    expect(reopenedLatest?.messageId).toBe('reopened-u4');
  });

  it('invalidates outer Gemini turn WeakMap cache when a nested data-test-id="model-response" mutates', () => {
    const page = new JSDOM(
      '<!doctype html><main><model-response><div data-test-id="model-response"><message-content><p id="chunk">chunk-1</p></message-content></div></model-response></main>',
      { url: 'https://gemini.google.com/app/abcdef0123456789', runScripts: 'outside-only', pretendToBeVisual: true }
    );
    try {
      const win = page.window as any;
      win.eval(domSource);
      const first = win.CLF_DOM.messages();
      expect(first).toHaveLength(1);
      expect(first[0].text).toContain('chunk-1');
      win.document.getElementById('chunk').textContent = 'chunk-2-streamed';
      const second = win.CLF_DOM.messages();
      expect(second).toHaveLength(1);
      expect(second[0].text).toContain('chunk-2-streamed');
    } finally {
      page.window.close();
    }
  });
});

describe('Slice 5: Multi-Profile & Tab Isolation (Profile 8 Gemini vs Profile 2 ChatGPT)', () => {
  it('validates allowed Chrome profile directory names and rejects CoS Profile 3 / Profile 7', () => {
    expect(isAllowedChromeProfileDirectory('Default')).toBe(true);
    expect(isAllowedChromeProfileDirectory('Profile 2')).toBe(true);
    expect(isAllowedChromeProfileDirectory('Profile 8')).toBe(true);
    expect(isAllowedChromeProfileDirectory('Profile 3')).toBe(false);
    expect(isAllowedChromeProfileDirectory('Profile 7')).toBe(false);
    expect(isAllowedChromeProfileDirectory('../Profile 2')).toBe(false);
    expect(isAllowedChromeProfileDirectory('')).toBe(false);
    expect(isAllowedChromeProfileDirectory('Profile 0')).toBe(false);
  });

  it('findChromeProfileForExtensionBrowserId resolves Profile 2, ignores Profile 3/7 & excluded Profile 8, and fails closed on ambiguity', async () => {
    resetChromeProfileLookupCacheForTest();
    const fakeLocal = await makeTempDir('gf-chrome-lookup-');
    try {
      const extId = 'abcdefghijklmnopabcdefghijklmnop';
      const origin = `chrome-extension://${extId}`;
      const gptBrowserId = 'gptprofile2browserid12345678';
      const userData = path.join(fakeLocal, 'Google', 'Chrome', 'User Data');
      await fs.mkdir(userData, { recursive: true });
      await fs.writeFile(path.join(userData, 'Local State'), JSON.stringify({
        profile: {
          info_cache: {
            'Profile 2': { user_name: 'gpt@example.com' },
            'Profile 3': { user_name: 'cos3@example.com' },
            'Profile 7': { user_name: 'cos7@example.com' },
            'Profile 8': { user_name: 'gem@example.com' },
            'Profile 9': { user_name: 'extra@example.com' }
          }
        }
      }), 'utf8');
      const writeExtLog = async (profileDir: string, content: string) => {
        const store = path.join(userData, profileDir, 'Local Extension Settings', extId);
        await fs.mkdir(store, { recursive: true });
        await fs.writeFile(path.join(store, '000003.log'), content, 'utf8');
      };
      // Plant the same browserId in protected CoS profiles and excluded Profile 8 — only Profile 2 should match.
      await writeExtLog('Profile 2', `browserId:${JSON.stringify(gptBrowserId)}`);
      await writeExtLog('Profile 3', `browserId:${JSON.stringify(gptBrowserId)}`);
      await writeExtLog('Profile 7', `browserId:${JSON.stringify(gptBrowserId)}`);
      await writeExtLog('Profile 8', `browserId:${JSON.stringify(gptBrowserId)}`);

      const env = { platform: 'win32' as const, localAppData: fakeLocal };
      expect(findChromeProfileForExtensionBrowserId(origin, gptBrowserId, ['Profile 8'], env)).toBe('Profile 2');
      // Without excluding Profile 8, both Profile 2 and Profile 8 match -> fail closed (`null`).
      expect(findChromeProfileForExtensionBrowserId(origin, gptBrowserId, [], env)).toBeNull();
      // Adding another allowed non-excluded profile (Profile 9) -> fail closed (`null`).
      await writeExtLog('Profile 9', `browserId:${JSON.stringify(gptBrowserId)}`);
      expect(findChromeProfileForExtensionBrowserId(origin, gptBrowserId, ['Profile 8'], env)).toBeNull();
    } finally {
      await removeTempDir(fakeLocal);
    }
  });

  it('openInPreferredBrowser passes --profile-directory for Profile 2/8 and rejects Profile 3/7', async () => {
    const launched: Array<{ exe: string; args: readonly string[] }> = [];
    const fakeChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const launch = vi.fn(async (exe: string, args: readonly string[], _cwd: string) => {
      launched.push({ exe, args });
      return { pid: 1234 };
    });
    const usable = (candidate: string) => candidate === fakeChrome;
    const env = { ProgramFiles: 'C:\\Program Files' };

    await openInPreferredBrowser('https://chatgpt.com/', {
      browser: 'chrome',
      platform: 'win32',
      env,
      usable,
      launch,
      chromeProfileDirectory: 'Profile 2'
    });
    await openInPreferredBrowser('https://gemini.google.com/app', {
      browser: 'chrome',
      platform: 'win32',
      env,
      usable,
      launch,
      chromeProfileDirectory: 'Profile 8'
    });
    expect(launched[0]?.args).toContain('--profile-directory=Profile 2');
    expect(launched[1]?.args).toContain('--profile-directory=Profile 8');

    await expect(openInPreferredBrowser('https://chatgpt.com/', {
      browser: 'chrome',
      platform: 'win32',
      env,
      usable,
      launch,
      chromeProfileDirectory: 'Profile 3'
    })).rejects.toThrow(/protected Chrome profile/i);
    await expect(openInPreferredBrowser('https://chatgpt.com/', {
      browser: 'chrome',
      platform: 'win32',
      env,
      usable,
      launch,
      chromeProfileDirectory: 'Profile 7'
    })).rejects.toThrow(/protected Chrome profile/i);
  });

  it('blocks cold-boot Profile 8 from ChatGPT work/proof overwrite and isolates Gemini reveals from Profile 2', async () => {
    const savedStaging = process.env.COS_GEMINI_STAGING;
    const savedLocalAppData = process.env.LOCALAPPDATA;
    const fakeLocal = await makeTempDir('gf-slice5-bridge-');
    let ws: WebSocket | null = null;
    try {
      delete process.env.COS_GEMINI_STAGING;
      process.env.LOCALAPPDATA = fakeLocal;
      resetChromeProfileLookupCacheForTest();
      initBrowserProofPath(dir);

      const extId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const extOrigin = `chrome-extension://${extId}`;
      const profile8Browser = 'profile8geminibrowser1234567';
      const profile2Browser = 'profile2chatgptbrowser123456';
      const userData = path.join(fakeLocal, 'Google', 'Chrome', 'User Data');
      const profile8Dir = path.join(userData, 'Profile 8');
      const profile2Store = path.join(userData, 'Profile 2', 'Local Extension Settings', extId);
      await fs.mkdir(profile8Dir, { recursive: true });
      await fs.mkdir(profile2Store, { recursive: true });
      await fs.writeFile(path.join(userData, 'Local State'), JSON.stringify({
        profile: {
          info_cache: {
            'Profile 2': { user_name: 'gpt2@example.com' },
            'Profile 8': { user_name: 'gem8@example.com' }
          }
        }
      }), 'utf8');
      await fs.writeFile(path.join(profile2Store, '000001.log'), `browserId:${JSON.stringify(profile2Browser)}`, 'utf8');

      await pair();
      const portNum = Number(new URL(base).port);
      const proof8 = mainGeminiBrowserOwner.enrollAfterNativeApproval({
        approved: true,
        profilePath: profile8Dir,
        extensionOrigin: extOrigin,
        browserId: profile8Browser,
        bridgePort: portNum,
        tier: 'pro',
        slotId: 'pro',
        label: 'Pro 8'
      });
      expect(proof8).toMatch(/^[a-f0-9]{64}$/);
      expect(mainGeminiBrowserOwner.hasEnrolledChromeProfile()).toBe(true);
      expect(resolveProviderChromeProfile('gemini')).toBe('Profile 8');

      // Queue a ChatGPT desktop input + model catalog request.
      const inputMod = await import('../src/main/session/input.js');
      const chatModelsMod = await import('../src/main/chat-models.js');
      const gptInputId = randomUUID();
      await inputMod.enqueueInput({
        id: gptInputId,
        sessionId: null,
        provider: 'chatgpt',
        text: 'only for profile 2',
        mode: 'auto',
        dueAt: Date.now(),
        model: null,
        reasoningEffort: null
      });
      chatModelsMod.requestChatModels();

      // 1) Profile 2 (ChatGPT) polls first -> auto-learns 'Profile 2' into browser-proof.
      const p2Poll = await bridgeRequest('POST', '/status', {
        browser: profile2Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser' },
        body: { openConversations: [], stalledConversations: [], canReveal: true }
      });
      expect(p2Poll.status).toBe(200);
      expect(p2Poll.body.dedicatedGemini).toBe(false);
      expect(externalBrowserProof()?.browserId).toBe(profile2Browser);
      expect(externalBrowserProof()?.chromeProfile).toBe('Profile 2');
      expect(resolveProviderChromeProfile('chatgpt')).toBe('Profile 2');
      expect(p2Poll.body.modelCatalogRequest).not.toBeNull();
      expect((p2Poll.body.inputs as any[]).some(row => row.id === gptInputId)).toBe(true);

      // 2) Cold-boot Profile 8 polls WITHOUT x-extension-gemini-proof: must get 0 ChatGPT inputs,
      //    no ChatGPT modelCatalogRequest, no placement, and MUST NOT overwrite Profile 2's proof.
      const p8Cold = await bridgeRequest('POST', '/status', {
        browser: profile8Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser' },
        body: { openConversations: [], stalledConversations: [], canReveal: true }
      });
      expect(p8Cold.status).toBe(200);
      expect(p8Cold.body.dedicatedGemini).toBe(true);
      expect(p8Cold.body.modelCatalogRequest).toBeNull();
      expect(p8Cold.body.placement).toBeNull();
      expect((p8Cold.body.inputs as any[]).filter(row => row.id === gptInputId)).toHaveLength(0);
      expect(externalBrowserProof()?.browserId).toBe(profile2Browser);
      expect(externalBrowserProof()?.chromeProfile).toBe('Profile 2');

      // 3) Connect wake socket & register authenticated Profile 8 for Gemini reveals.
      ws = new WebSocket(`${base.replace('http://', 'ws://')}/wake?host=browser`, {
        headers: { origin: extOrigin }
      });
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => ws!.send(token!));
        ws!.once('message', () => resolve());
        ws!.once('error', reject);
      });
      const p8AuthInit = await bridgeRequest('POST', '/status', {
        browser: profile8Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser', 'x-extension-gemini-proof': proof8! },
        body: { openConversations: [], stalledConversations: [], canReveal: true }
      });
      expect(p8AuthInit.status).toBe(200);

      // Request reveal for a Gemini conversation: Profile 2 MUST NOT receive it; authenticated Profile 8 MUST.
      const gemConv = 'abcdef0123456789';
      const revealPromise = revealChatInBrowser(gemConv, 'gemini');
      const p2After = await bridgeRequest('POST', '/status', {
        browser: profile2Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser' },
        body: { openConversations: [], stalledConversations: [], canReveal: true }
      });
      expect(p2After.body.reveals ?? []).not.toContain(gemConv);
      expect(p2After.body.geminiReveals).toBeUndefined();

      const p8After = await bridgeRequest('POST', '/status', {
        browser: profile8Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser', 'x-extension-gemini-proof': proof8! },
        body: { openConversations: [], stalledConversations: [], canReveal: true }
      });
      expect(p8After.body.geminiReveals).toEqual([gemConv]);
      expect(p8After.body.reveals).toBeUndefined();
      expect(await revealPromise).toBe(true);

      // 4) /browser-control and /worker-archive/next ignore dedicated Profile 8 while serving Profile 2.
      const ctrlId = randomUUID();
      const p8CtrlPoll = await bridgeRequest('POST', '/browser-control', {
        browser: profile8Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser' },
        body: { browserId: ctrlId, action: 'poll', name: 'Chrome P8', enabled: true }
      });
      expect(p8CtrlPoll.status).toBe(200);
      expect(p8CtrlPoll.body).toEqual({ command: null, policy: { read: false, write: false } });
      const p8CtrlClaim = await bridgeRequest('POST', '/browser-control', {
        browser: profile8Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser' },
        body: { browserId: ctrlId, action: 'claim', id: 'cmd-1', epoch: 'ep-1' }
      });
      expect(p8CtrlClaim.status).toBe(409);

      const archConv = '11111111-2222-4333-8444-555555555555';
      const prevCfg = getConfig();
      await saveConfig({ ...prevCfg, multiAgent: { ...prevCfg.multiAgent, archiveWorkerChats: true } });
      resetWorkerArchiveForTests();
      queueWorkerArchives([archConv], Date.now() - 10_000, 0);
      const p8Arch = await bridgeRequest('POST', '/worker-archive/next', {
        browser: profile8Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser' },
        body: {}
      });
      expect(p8Arch.status).toBe(200);
      expect(p8Arch.body.conversationId).toBeNull();
      const p2Arch = await bridgeRequest('POST', '/worker-archive/next', {
        browser: profile2Browser,
        headers: { origin: extOrigin, 'x-extension-host': 'browser' },
        body: {}
      });
      expect(p2Arch.status).toBe(200);
      expect(p2Arch.body.conversationId).toBe(archConv);

      // 5) openBrowserSignIn passes --profile-directory=Profile 2 when known, and refuses unprofiled launch when unknown.
      const fakeChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
      const signInLaunches: Array<readonly string[]> = [];
      const launchSignIn = vi.fn(async (_exe: string, args: readonly string[], _cwd: string) => {
        signInLaunches.push(args);
        return { pid: 4321 };
      });
      await openBrowserSignIn('chrome', {
        platform: 'win32',
        env: { ProgramFiles: 'C:\\Program Files' },
        usable: candidate => candidate === fakeChrome,
        launch: launchSignIn
      });
      expect(signInLaunches[0]).toContain('--profile-directory=Profile 2');

      resetBrowserProofForTests();
      await expect(openBrowserSignIn('chrome', {
        platform: 'win32',
        env: { ProgramFiles: 'C:\\Program Files' },
        usable: candidate => candidate === fakeChrome,
        launch: launchSignIn
      })).rejects.toThrow(/ChatGPT Chrome profile is unknown/i);
    } finally {
      ws?.terminate();
      resetWorkerArchiveForTests();
      mainGeminiBrowserOwner.revoke();
      resetBrowserProofForTests();
      resetChromeProfileLookupCacheForTest();
      if (savedStaging === undefined) delete process.env.COS_GEMINI_STAGING;
      else process.env.COS_GEMINI_STAGING = savedStaging;
      if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = savedLocalAppData;
      await removeTempDir(fakeLocal);
    }
  });

  it('extension createChatTab hard-refuses chatgpt.com when cosGeminiProfileChallenge is present (v15->v16 upgrade)', async () => {
    const vm = await import('node:vm');
    const bgSrc = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
    const helperStart = bgSrc.indexOf('function isDedicatedGeminiCompanion(');
    const helperEnd = bgSrc.indexOf('\n}', helperStart) + 2;
    const gateStart = bgSrc.indexOf('function assertTabCreationAllowedForProfile(');
    const gateEnd = bgSrc.indexOf('\n}', gateStart) + 2;
    const chatStart = bgSrc.indexOf('async function createChatTab(');
    const chatEnd = bgSrc.indexOf('\n}', chatStart) + 2;
    expect(helperStart).toBeGreaterThan(0);
    expect(gateStart).toBeGreaterThan(0);
    expect(chatStart).toBeGreaterThan(0);
    expect(bgSrc).toContain("'cosGeminiProfileChallenge'");

    const storedChallenge = 'a'.repeat(64);
    const ctx = {
      PORTS: [28765],
      geminiMainGrant: null,
      dedicatedGeminiProfile: /^[a-f0-9]{64}$/.test(storedChallenge),
      mainGeminiGrantPresent: () => false,
      isProviderChatUrl: (u: string, p: string) => p === 'gemini' ? u.startsWith('https://gemini.google.com/') : u.startsWith('https://chatgpt.com/'),
      createUserWindowTab: vi.fn(async () => ({ id: 1 })),
      inBackgroundWindow: vi.fn(async (fn: any) => fn())
    };
    const createChatTabFn = vm.runInNewContext(
      `${bgSrc.slice(helperStart, helperEnd)}\n${bgSrc.slice(gateStart, gateEnd)}\n${bgSrc.slice(chatStart, chatEnd)}\ncreateChatTab`,
      ctx
    );
    await expect(createChatTabFn('https://chatgpt.com/', false)).rejects.toThrow('dedicated_gemini_profile_refused_chatgpt');
    await expect(createChatTabFn('https://chatgpt.com/?cos-model-catalog=1', true)).rejects.toThrow('dedicated_gemini_profile_refused_chatgpt');
    expect(ctx.createUserWindowTab).not.toHaveBeenCalled();

    // Round-3 P2.1: failed wrong-profile gemini_enroll_claim removes stale cosGeminiProfileChallenge
    // so an ordinary ChatGPT profile is never bricked as dedicated Gemini.
    const claimStart = bgSrc.indexOf('async gemini_enroll_claim(message, sender) {');
    const claimEnd = bgSrc.indexOf('/** The trusted extension popup', claimStart);
    expect(claimStart).toBeGreaterThan(0);
    expect(claimEnd).toBeGreaterThan(claimStart);
    const localRemove = vi.fn(async (_k: unknown) => undefined);
    const localSet = vi.fn(async (_v: unknown) => undefined);
    const claimCtx: any = {
      chrome: {
        runtime: { id: 'ext-id' },
        storage: {
          local: { set: localSet, remove: localRemove },
          session: { set: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) }
        }
      },
      disconnected: false,
      connectionEpoch: 1,
      browserId: 'profile2browserid1234567890',
      port: 28765,
      geminiMainGrant: null,
      dedicatedGeminiProfile: false,
      dedicatedGeminiFromLegacyChallenge: false,
      geminiOwnedWindowId: null,
      geminiOwnedTabIds: [],
      browserController: null,
      call: vi.fn(async () => ({ ok: true, data: { challenge: 'c'.repeat(64) } })),
      verifyMainGeminiProfile: vi.fn(async (challenge: string) => {
        await localSet({ cosGeminiProfileChallenge: challenge });
        return { ok: false, data: { error: 'gemini_profile_challenge_unverified' } };
      })
    };
    const handlers = vm.runInNewContext(`({ ${bgSrc.slice(claimStart, claimEnd)} })`, claimCtx);
    const failed = await handlers.gemini_enroll_claim({ code: '0123456789abcdef' }, { id: 'ext-id' });
    expect(failed).toEqual({ ok: false, error: 'gemini_profile_challenge_unverified' });
    expect(claimCtx.dedicatedGeminiProfile).toBe(false);
    expect(localRemove).toHaveBeenCalledWith('cosGeminiProfileChallenge');
    // And verify source reconciles legacy challenge against server-authoritative reply.data.dedicatedGemini === false.
    expect(bgSrc).toContain('dedicatedGeminiFromLegacyChallenge && reply.data.dedicatedGemini === false');
  });
});
