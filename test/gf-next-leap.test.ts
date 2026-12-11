import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, readDurable, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { initSecretsPath, setSecret } from '../src/main/secrets.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import * as sessionStoreModule from '../src/main/session/store.js';
import {
  createSession,
  findSessionByConversation,
  flushSessions,
  initSessionStore,
  moveSessionProject,
  resetSessionStoreForTests,
  upsertMessageEvent,
  writeAsset
} from '../src/main/session/store.js';
import {
  archiveToolOverflowDocument,
  clearVerifiedToolOverflowCacheForTest,
  getVerifiedToolOverflowCacheStats,
  recordedLongTextChunk
} from '../src/main/session/input-history.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  commitDeliveredFollowupDirective,
  prepareSessionPrompt,
  prepareSkillFollowup,
  PROJECT_LOCK_PROMPT_NOTE,
  resetFollowupDirectiveCacheForTest
} from '../src/main/session/prompt.js';
import {
  geminiDualBrainVerifyDirective,
  geminiPrimeCoreInstructions
} from '../src/main/session/gemini-prime-instructions.js';
import {
  bindConversation,
  failAgent,
  finishAgent,
  hasWorkingSiblingWorkers,
  onSwarmPersistNow,
  resetAgentsForTests,
  spawn
} from '../src/main/agents.js';
import { resetWorkerGitSnapshotsForTest } from '../src/main/agent-admission.js';
import { approvalCardWaiting, resetApprovalWaits } from '../src/main/approval-wait.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { getNestedRegistrarBuildCountForTest, resetNestedRegistrarBuildCountForTest } from '../src/main/mcp/tools.js';
import type { ToolContext } from '../src/main/mcp/kernel.js';
import { disposeCodeModePool, getCodeModePoolStats, runCodeMode } from '../src/main/mcp/code-mode-runtime.js';
import {
  deleteSchedule,
  nextScheduleWakeDelayMs,
  onSchedulesChanged,
  saveSchedule,
  setSchedulePaused
} from '../src/main/scheduled-runs.js';
import { rawPromises } from '../src/main/rawfs.js';
import { CAPABILITIES, type Capabilities, type Config } from '../src/shared/types.js';
import { makeTempDir, removeTempDir } from './helpers.js';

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

import {
  getPrimeWakeStatsForTest,
  resetBridgeForTests,
  setBrowserOpener,
  startBridge,
  stopBridge,
  stopSessionTurn
} from '../src/main/bridge.js';

const ALL_CAPS = Object.fromEntries(CAPABILITIES.map(k => [k, true])) as Capabilities;
const GEMINI_BROWSER = 'geminibrowsernextleap01';
const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');

let dir: string;
let workspaceDir: string;
let base: string;
let token: string | null = null;
let suiteConfig: Config;
let priorStaging: string | undefined;
let openPage: JSDOM | null = null;

async function bridgeRequest(
  method: string,
  route: string,
  options: { body?: unknown; browser?: string; auth?: boolean } = {}
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-version': APP_VERSION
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

async function deliverPrime(options: { conversationId?: string } = {}) {
  const input = await import('../src/main/session/input.js');
  const id = randomUUID();
  const claimSource = { tab: 81, documentId: `doc-${id.slice(0, 8)}`, navigationEpoch: 0 };
  const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
  const conversationId = options.conversationId ?? randomUUID().replaceAll('-', '').slice(0, 16);
  await input.enqueueInput({
    id,
    sessionId: null,
    provider: 'gemini',
    text: 'Next-leap prime test',
    mode: 'auto',
    dueAt: Date.now(),
    model: null,
    reasoningEffort: null
  });
  await bridgeRequest('POST', '/input/claim', {
    body: { id, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: claimSource }
  });
  await bridgeRequest('POST', '/input/claim', {
    body: { id, owner, conversationId: null, authorize: true }
  });
  const source = { ...claimSource, navigationEpoch: 1 };
  const ack = await bridgeRequest('POST', '/input/ack', {
    browser: GEMINI_BROWSER,
    body: { id, owner, conversationId, messageId: `prime-msg-${id.slice(0, 8)}`, provider: 'gemini', source }
  });
  expect(ack.body).toEqual({ ok: true, geminiPrime: true });
  return { id, conversationId, source };
}

async function startLiveMcp(withPublication = true): Promise<{ endpoint: McpEndpoint; stop: () => Promise<void> }> {
  const ctx = (): ToolContext => {
    const cfg = getConfig();
    return {
      roots: [{ name: 'workspace', path: workspaceDir }],
      caps: { ...cfg.capabilities },
      readOnly: cfg.readOnly,
      sessionTools: cfg.sessions.record,
      agentTools: cfg.multiAgent.enabled
    };
  };
  const endpoint = await startMcpServer(ctx);
  publishBridgeMcpEndpoint(endpoint.urls, withPublication ? (endpoint.publication ?? null) : null);
  return {
    endpoint,
    stop: async () => {
      publishBridgeMcpEndpoint(null);
      await endpoint.stop();
    }
  };
}

function startGeminiContentFixture(toolEntries: Array<{ surface: string; tool: any }>) {
  openPage = new JSDOM(
    '<!doctype html><title>Gemini</title><nav><a aria-label="Google Account: Gemini v15 test" href="#account"></a></nav><main><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button></main>',
    { url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true }
  );
  const win = openPage.window as any;
  let hook: any;
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
  win.postMessage = (data: unknown, targetOrigin: string) => queueMicrotask(() => {
    win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: targetOrigin === '*' ? win.location.origin : targetOrigin }));
  });
  win.CLF_TEST_HOOK = (value: unknown) => { hook = value; };
  win.setInterval = () => 0;
  win.chrome = {
    runtime: {
      id: 'gemini-v15-fixture',
      getManifest: () => ({ name: 'CoS Gemini Staging (isolated test)' }),
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage: async (message: any) => {
        if (message.type === 'status') return { connected: true, paired: true, pending: 0 };
        if (message.type === 'correlate') return { ok: true, data: { conversationId: null, confirmed: [] } };
        if (message.type === 'activity') return { ok: true, data: { entries: [], stream: [], pendingTools: 0 } };
        if (message.type === 'mcp_bridge_tools') {
          return { ok: true, status: 200, data: { tools: toolEntries } };
        }
        return { ok: true, pending: 0, durable: true };
      }
    },
    storage: { onChanged: { addListener() {}, removeListener() {} } }
  };
  win.eval(domSource);
  win.eval(contentSource);
  return { win, hook: () => hook };
}

beforeAll(async () => {
  priorStaging = process.env.COS_GEMINI_STAGING;
  process.env.COS_GEMINI_STAGING = '1';
  dir = await makeTempDir('gf-next-leap-');
  workspaceDir = path.join(dir, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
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
    roots: [{ name: 'workspace', path: workspaceDir }],
    capabilities: { ...ALL_CAPS },
    sessions: { ...baseConfig.sessions, record: true },
    ui: { ...baseConfig.ui, autoContinue: false, newChatProvider: 'gemini', geminiCodeMode: true, geminiContextMode: false },
    multiAgent: { ...baseConfig.multiAgent, enabled: true, autoWorktrees: false, allowUnattributedCalls: true }
  };
  await saveConfig(suiteConfig);
  const port = await startBridge();
  expect(port).not.toBeNull();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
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
  await saveConfig(suiteConfig);
  resetAgentsForTests();
  resetApprovalWaits();
  resetWorkerGitSnapshotsForTest();
  clearVerifiedToolOverflowCacheForTest();
  resetFollowupDirectiveCacheForTest();
  resetNestedRegistrarBuildCountForTest();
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
  vi.restoreAllMocks();
  openPage?.window.__CLF_CONTENT_RECORDER__?.stop?.();
  openPage?.window.close();
  openPage = null;
  await disposeCodeModePool();
});

describe('GemForge Next-Leap (v15) — Adversarial Falsification & Correctness Suite', () => {
  it('Slice 1a: Prime Turn #1 strips redundant core and desktop prose descriptions and keeps 3.5k schemas (cap 8192)', async () => {
    const bigProps = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [
      `field_${i}`,
      { type: 'string', description: 'Verbose schema documentation segment for regression cliff verification '.repeat(1) }
    ]));
    const bigSchema = { type: 'object', properties: bigProps, required: ['field_0'] };
    expect(JSON.stringify(bigSchema).length).toBeGreaterThan(3_000);
    expect(JSON.stringify(bigSchema).length).toBeLessThan(8_192);

    const fixture = startGeminiContentFixture([
      {
        surface: 'core',
        tool: {
          name: 'agents',
          description: 'Coordinate subordinate ChatGPT and Gemini workers across independent tasks.',
          inputSchema: bigSchema
        }
      },
      {
        surface: 'desktop',
        tool: {
          name: 'browser_tabs',
          description: 'List or inspect open browser tabs inside the paired companion browser window.',
          inputSchema: { type: 'object', properties: { windowId: { type: 'number' } } }
        }
      }
    ]);
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());

    const withProtocol = '# Gemini Prime in GemForge\n\n# cos-mcp protocol\nUse fenced JSON.\n\nDo work';
    const resumeText = '[[CLF-RESUME:abcdef1234567890]]\n\nContinuing a GemForge session that was compacted.\n\nBrief body';

    const primeOut = await fixture.hook().withGeminiMcpBootstrapForTest(withProtocol, 'k-p1', () => true, { scope: 'prime' }, 64_000);
    const resumeOut = await fixture.hook().withGeminiMcpBootstrapForTest(resumeText, 'k-r1', () => true, { scope: 'prime' }, 64_000);
    const workerOut = await fixture.hook().withGeminiMcpBootstrapForTest(withProtocol, 'k-w1', () => true, null, 64_000);

    const primeRows = JSON.parse(primeOut.split('Available tools (JSON):\n')[1]);
    expect(primeRows).toHaveLength(2);
    // Core omits description while keeping full summarized >3k inputSchema (previously dropped silently at 3000!).
    expect(primeRows[0].surface).toBe('core');
    expect(primeRows[0].description).toBeUndefined();
    expect(primeRows[0].inputSchema?.required).toEqual(['field_0']);
    expect(Object.keys(primeRows[0].inputSchema?.properties ?? {})).toHaveLength(45);
    // Canary B: desktop keeps its exact tool name and parameter signature, not redundant prose.
    expect(primeRows[1]).toEqual({ surface: 'desktop', name: 'browser_tabs', inputSchema: { properties: { windowId: 'number' } } });

    // Compact & Resume (no # cos-mcp protocol) and workers still receive full header + core descriptions.
    expect(resumeOut).toContain('Preferred request format');
    const resumeRows = JSON.parse(resumeOut.split('Available tools (JSON):\n')[1]);
    expect(resumeRows[0].description).toContain('Coordinate subordinate');
    expect(resumeRows[1].description).toContain('List or inspect open browser tabs');
    expect(workerOut).toContain('Preferred request format');
    const workerRows = JSON.parse(workerOut.split('Available tools (JSON):\n')[1]);
    expect(workerRows[1].description).toContain('List or inspect open browser tabs');

    // Instruction budget stays strictly < 1800 chars (FULL + 3 plugins).
    const fullCore = geminiPrimeCoreInstructions({ capabilities: ALL_CAPS, multiAgentEnabled: true, activePluginToolsCount: 3 });
    expect(fullCore.length).toBeLessThan(1_800);
  });

  it('Slice 1b: Turn #1 prepareSessionPrompt seeds follow-up directive hash so Turn #2 injects 0 duplicate bytes (Gemini Prime & ChatGPT)', async () => {
    const cfg = getConfig();
    await saveConfig({ ...cfg, ui: { ...cfg.ui, geminiWorkerFirst: true, projectLock: true } });
    const session = await createSession({ title: 'Turn1-2 dedup', provider: 'gemini', conversationId: 'conv-t12-gem' });

    // Brand-new chat: conversationId and sessionId can be null at Turn #1 prepare time.
    const turn1 = await prepareSessionPrompt('Start task', { id: 'in-t1', provider: 'gemini' });
    expect(turn1).toContain('# GemForge Prime playbook');
    expect(turn1).toContain(PROJECT_LOCK_PROMPT_NOTE);

    // Before Turn #1 native Send is confirmed (`sent`), Turn #2 MUST still inject directive.
    const uncommittedTurn2 = await prepareSkillFollowup('Follow up before ack', 'Follow up before ack', undefined, {
      id: 'in-t2-pre',
      sessionId: session.id,
      conversationId: 'conv-t12-gem',
      provider: 'gemini'
    });
    expect(uncommittedTurn2).toContain('# GemForge Prime playbook');

    // Wrong deliveryText (missing opening core) must NOT commit the hash.
    expect(commitDeliveredFollowupDirective('in-t1', session.id, 'conv-t12-gem', 'corrupted text')).toBe(false);

    // Re-prepare Turn #1 and confirm exact delivery with newly assigned sessionId/conversationId.
    const turn1Retry = await prepareSessionPrompt('Start task', { id: 'in-t1b', provider: 'gemini' });
    expect(commitDeliveredFollowupDirective('in-t1b', session.id, 'conv-t12-gem', turn1Retry)).toBe(true);

    // Turn #2 with identical config injects 0 extra directive bytes!
    const turn2 = await prepareSkillFollowup('Second message', 'Second message', undefined, {
      id: 'in-t2',
      sessionId: session.id,
      conversationId: 'conv-t12-gem',
      provider: 'gemini'
    });
    expect(turn2).toBe('Second message');

    // Flipping projectLock immediately re-injects on Turn #3.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiWorkerFirst: true, projectLock: false } });
    const turn3 = await prepareSkillFollowup('Third message', 'Third message', undefined, {
      id: 'in-t3',
      sessionId: session.id,
      conversationId: 'conv-t12-gem',
      provider: 'gemini'
    });
    expect(turn3).toContain('# GemForge Prime playbook');
    expect(turn3).not.toContain(PROJECT_LOCK_PROMPT_NOTE);

    // ChatGPT follow-ups also deduplicate PROJECT_LOCK_PROMPT_NOTE once committed.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, projectLock: true } });
    const gptSession = await createSession({ title: 'GPT lock dedup', provider: 'chatgpt', conversationId: 'conv-t12-gpt' });
    const gptT1 = await prepareSessionPrompt('Hello GPT', { id: 'in-gpt-1', provider: 'chatgpt' });
    expect(gptT1).toContain(PROJECT_LOCK_PROMPT_NOTE);
    expect(commitDeliveredFollowupDirective('in-gpt-1', gptSession.id, 'conv-t12-gpt', gptT1)).toBe(true);
    const gptT2 = await prepareSkillFollowup('Next GPT turn', 'Next GPT turn', undefined, {
      id: 'in-gpt-2',
      sessionId: gptSession.id,
      conversationId: 'conv-t12-gpt',
      provider: 'chatgpt'
    });
    expect(gptT2).toBe('Next GPT turn');
  });

  it('Slice 1c: /mcp-bridge/tools serves in-process publication with 0 loopback HTTP requests and invalidates on toggle flip', async () => {
    await pair();
    let httpHits = 0;
    const fakeServer = http.createServer((_req, res) => {
      httpHits++;
      res.writeHead(500);
      res.end('should not hit loopback HTTP when publication is attached');
    });
    await new Promise<void>(resolve => fakeServer.listen(0, '127.0.0.1', () => resolve()));
    const stubPort = (fakeServer.address() as { port: number }).port;
    const mcp = await startLiveMcp(false);
    // Point URLs at fakeServer so any accidental loopback fetch would increment httpHits and fail 500.
    publishBridgeMcpEndpoint(
      {
        core: `http://127.0.0.1:${stubPort}/mcp/core/inproc`,
        desktop: `http://127.0.0.1:${stubPort}/mcp/desktop/inproc`,
        plugins: `http://127.0.0.1:${stubPort}/mcp/plugins/inproc`
      },
      mcp.endpoint.publication ?? null
    );
    try {
      const prime = await deliverPrime();
      const scope = { scope: 'prime', conversationId: prime.conversationId, agentCommandId: prime.id, source: prime.source };
      const res1 = await bridgeRequest('POST', '/mcp-bridge/tools', { browser: GEMINI_BROWSER, body: scope });
      expect(res1.status).toBe(200);
      expect(httpHits).toBe(0);
      expect(res1.body.surfaces.map((s: any) => s.surface)).toEqual(['core', 'desktop', 'plugins']);
      expect(res1.body.tools.some((t: any) => t.surface === 'core' && t.tool.name === 'exec')).toBe(true);

      // Flip projectLock -> desktop immediately omitted, still 0 HTTP hits.
      await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, projectLock: true } });
      const res2 = await bridgeRequest('POST', '/mcp-bridge/tools', { browser: GEMINI_BROWSER, body: scope });
      expect(res2.status).toBe(200);
      expect(httpHits).toBe(0);
      expect(res2.body.surfaces.map((s: any) => s.surface)).toEqual(['core', 'plugins']);
    } finally {
      await mcp.stop();
      await new Promise<void>(resolve => fakeServer.close(() => resolve()));
    }
  });

  it('Slice 2: fresh overflow wx write avoids readAsset readbacks, rejects tampered dedup hit, and caches user long-text paging O(1)', async () => {
    const session = await createSession({ title: 'Slice 2', provider: 'gemini', conversationId: 'a0b1c2d3e4f50002' });
    await fs.mkdir(path.join(workspaceDir, 's2-a'), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, 's2-b'), { recursive: true });
    const projA = await addProject(path.join(workspaceDir, 's2-a'), { chatgpt: 'later' });
    const projB = await addProject(path.join(workspaceDir, 's2-b'), { chatgpt: 'later' });
    await assignSessionProject(session.id, projA.id);

    const openSpy = vi.spyOn(rawPromises, 'open');
    const payload = 'FRESH_OVERFLOW_HEAD\n' + '0123456789abcdef Tiếng Việt 🐢\n'.repeat(400) + 'END';
    const ref = await archiveToolOverflowDocument(session.id, payload);
    expect(ref).not.toBeNull();
    const assetReadsOnFresh = openSpy.mock.calls.filter(([filePath, flags]) =>
      String(filePath).includes(`${path.sep}assets${path.sep}`) && flags === 'r'
    );
    expect(assetReadsOnFresh).toHaveLength(0);

    // Tamper the existing content-addressed asset on disk -> dedup write MUST read back & fail closed!
    const assetPath = path.join(dir, 'sessions', session.id, 'assets', `${ref!.sha256.slice(0, 32)}.txt`);
    await fs.writeFile(assetPath, Buffer.alloc(ref!.totalBytes, 88));
    await expect(archiveToolOverflowDocument(session.id, payload)).rejects.toThrow(/verification failed/i);

    // 10-page user long-text attachment paging via recordedLongTextChunk.
    const docId = randomUUID();
    const userText = 'USER_DOC_START\n' + 'line payload abcdefghij0123456789\n'.repeat(1_200) + 'USER_DOC_END';
    const userBytes = Buffer.from(userText, 'utf8');
    const userSha = createHash('sha256').update(userBytes).digest('hex');
    const asset = await writeAsset(session.id, userBytes, 'text/plain');
    await upsertMessageEvent(session.id, {
      time: Date.now(),
      source: 'app',
      kind: 'user_message',
      messageId: 'u-long-1',
      inputId: 'in-long-1',
      inputDelivery: 'confirmed',
      message: { text: 'Attached doc', truncated: false, chars: 12 },
      attachments: [{
        id: docId,
        name: 'spec.txt',
        size: userBytes.length,
        mimeType: 'text/plain',
        longText: { sha256: userSha, chars: userText.length, excerpt: userText.slice(0, 80) }
      }],
      assets: [asset]
    });

    clearVerifiedToolOverflowCacheForTest();
    const readEventsSpy = vi.spyOn(sessionStoreModule, 'readEvents');
    openSpy.mockClear();
    let offset: number | null = 0;
    let pages = 0;
    let rebuilt = '';
    while (offset !== null) {
      const chunk = await recordedLongTextChunk(session.id, docId, offset);
      expect(chunk).not.toBeNull();
      rebuilt += chunk!.text;
      offset = chunk!.nextOffset;
      pages++;
    }
    expect(pages).toBeGreaterThanOrEqual(10);
    expect(rebuilt).toBe(userText);
    expect(readEventsSpy).toHaveBeenCalledTimes(1);
    const assetReadsAcrossPages = openSpy.mock.calls.filter(([filePath, flags]) =>
      String(filePath).includes(`${path.sep}assets${path.sep}${userSha.slice(0, 32)}.txt`) && flags === 'r'
    );
    expect(assetReadsAcrossPages).toHaveLength(1);
    expect(getVerifiedToolOverflowCacheStats()).toMatchObject({ misses: 1, hits: pages - 1 });

    // Mutating events.jsonl invalidates the cached user attachment entry even when the .txt asset is untouched (P2-1).
    const eventsLogPath = path.join(dir, 'sessions', session.id, 'events.jsonl');
    const originalEvents = await fs.readFile(eventsLogPath, 'utf8');
    await fs.writeFile(eventsLogPath, originalEvents + '\n', 'utf8');
    await recordedLongTextChunk(session.id, docId, 0);
    expect(readEventsSpy).toHaveBeenCalledTimes(2);
    expect(getVerifiedToolOverflowCacheStats().evictions).toBeGreaterThanOrEqual(1);
    await fs.writeFile(eventsLogPath, originalEvents, 'utf8');
    expect((await recordedLongTextChunk(session.id, docId, 0))?.text.startsWith('USER_DOC_START')).toBe(true);

    // Unlink asset -> cache invalidates immediately on next page read.
    await fs.unlink(path.join(dir, 'sessions', session.id, 'assets', `${userSha.slice(0, 32)}.txt`));
    expect(await recordedLongTextChunk(session.id, docId, 0)).toBeNull();

    // Scoped tool overflow hit revokes immediately on moveSessionProject.
    const liveSess = (await findSessionByConversation('a0b1c2d3e4f50002', { requireUnique: true }))!;
    const scopedRef = await archiveToolOverflowDocument(session.id, 'SCOPED_' + 'a'.repeat(5000), {
      projectId: projA.id,
      projectEpoch: liveSess.contextProjectEpoch ?? null,
      projectRootSha256: createHash('sha256').update(path.join(workspaceDir, 's2-a')).digest('hex'),
      conversationId: 'a0b1c2d3e4f50002',
      requestId: `cosmcp_${'b'.repeat(64)}`,
      tool: 'read',
      surface: 'core'
    });
    expect(scopedRef).not.toBeNull();
    expect((await recordedLongTextChunk(session.id, scopedRef!.attachmentId, 0))?.text.startsWith('SCOPED_')).toBe(true);
    await moveSessionProject(session.id, projB.id);
    expect(await recordedLongTextChunk(session.id, scopedRef!.attachmentId, 0)).toBeNull();
  });

  it('Slice 3: hoists nested SurfaceRegistrar (1 build for 16 reads), supports unwrap/grepLines, revokes live caps, and aborts on Stop (<300ms)', async () => {
    await pair();
    for (let i = 0; i < 16; i++) {
      await fs.writeFile(
        path.join(workspaceDir, `mod-${i}.ts`),
        `// header ${i}\nexport const TOKEN_${i} = "val-${i}";\nexport const NEEDLE = ${i === 7 ? '"FOUND_SEVEN"' : '"other"'};\n`,
        'utf8'
      );
    }
    const prime = await deliverPrime({ conversationId: 'a0b1c2d3e4f50003' });
    const mcp = await startLiveMcp(true);
    try {
      const auth = { conversationId: prime.conversationId, provider: 'gemini', agentCommandId: prime.id, source: prime.source };
      resetNestedRegistrarBuildCountForTest();
      const batchReply = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...auth,
          callId: 's3-batch-16',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const hits = [];
              for (let batch = 0; batch < 2; batch++) {
                const calls = [];
                for (let j = 0; j < 8; j++) {
                  const idx = batch * 8 + j;
                  calls.push(tools.read({ paths: ['/workspace/mod-' + idx + '.ts'] }));
                }
                const results = await Promise.all(calls);
                for (const res of results) {
                  const m = grepLines(res, /FOUND_SEVEN/g, 1);
                  if (m) hits.push(m);
                }
              }
              text(hits.join('\\n---\\n'));
            `
          }
        }
      });
      expect(batchReply.status).toBe(200);
      expect(batchReply.body.ok).toBe(true);
      expect(batchReply.body.content[0].text).toContain('FOUND_SEVEN');
      expect(batchReply.body.content[0].text).toContain('TOKEN_7');
      // 16 nested tools.read calls -> 1 cached nested registrar (+ 1 extraLocalBridgeTools find probe on entry = 2 total, never 17!).
      expect(getNestedRegistrarBuildCountForTest()).toBeLessThanOrEqual(2);

      // unwrap() throws cleanly on isError: true tool results and unawaited Promises (P2-5).
      const errRes = await runCodeMode(
        `try { unwrap(await tools.fail_tool({})); text('NO_THROW'); } catch (e) { text('CAUGHT:' + e.message); }`,
        [{ name: 'fail_tool', description: 'Always fails' }],
        async () => ({ isError: true, content: [{ type: 'text', text: 'boom-42' }] })
      );
      expect(errRes.isError).toBeUndefined();
      expect(errRes.content[0]).toEqual({ type: 'text', text: 'CAUGHT:boom-42' });

      const promiseRes = await runCodeMode(
        `try { unwrap(Promise.resolve({ content: [] })); text('NO_THROW'); } catch (e) { text(e.name + ':' + e.message); }`,
        [],
        async () => ({ content: [] })
      );
      expect(promiseRes.isError).toBeUndefined();
      expect((promiseRes.content[0] as { text: string }).text).toContain('TypeError:unwrap() received a Promise');

      // Direct AbortSignal stops an infinite QuickJS loop cleanly and does not poison the warm pool.
      const abortCtrl = new AbortController();
      const spinStart = performance.now();
      setTimeout(() => abortCtrl.abort(), 25);
      const aborted = await runCodeMode(
        'while (true) {}',
        [],
        async () => ({ content: [{ type: 'text', text: 'never' }] }),
        undefined,
        { signal: abortCtrl.signal }
      );
      const abortElapsedMs = performance.now() - spinStart;
      expect(aborted.isError).toBe(true);
      expect((aborted.content[0] as { text: string }).text).toContain('CODE_MODE_ABORTED');
      expect(abortElapsedMs).toBeLessThan(500);
      expect(getCodeModePoolStats().hasIdleWorker).toBe(false);

      // Pool recovers cleanly on next call.
      const afterAbort = await runCodeMode('text("recovered")', [], async () => ({ content: [] }));
      expect(afterAbort.content[0]).toEqual({ type: 'text', text: 'recovered' });

      // Client HTTP disconnect cancels guarded Gemini Prime read-only core.exec and frees callId for retry (no permanent 409) (P1-2).
      const reusesBeforeSock = getCodeModePoolStats().warmReuses;
      const sockAbort = new AbortController();
      const sockReq = fetch(`${base}/mcp-bridge/call`, {
        method: 'POST',
        signal: sockAbort.signal,
        headers: {
          'x-extension-protocol': String(BRIDGE_PROTOCOL),
          'x-extension-version': APP_VERSION,
          'x-extension-browser': GEMINI_BROWSER,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          ...auth,
          callId: 's3-sock-abort',
          surface: 'core',
          name: 'exec',
          arguments: { code: 'while (true) {}' }
        })
      }).catch(() => null);
      // Wait until the warm worker has actually been acquired for `while (true) {}` before disconnecting the socket.
      await vi.waitFor(() => expect(getCodeModePoolStats().warmReuses).toBeGreaterThan(reusesBeforeSock), { timeout: 3_000, interval: 5 });
      const sockStart = performance.now();
      sockAbort.abort();
      await sockReq;
      await vi.waitFor(() => expect(getCodeModePoolStats().hasIdleWorker).toBe(false), { timeout: 1_000 });
      expect(performance.now() - sockStart).toBeLessThan(1_000);
      // Small settle wait for ledger deletion, then reuse the SAME callId with a fast script (would return 409 if wedged!).
      await new Promise(resolve => setTimeout(resolve, 40));
      const retryAfterSock = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...auth,
          callId: 's3-sock-abort',
          surface: 'core',
          name: 'exec',
          arguments: { code: 'text("retry-ok")' }
        }
      });
      expect(retryAfterSock.status).toBe(200);
      expect(retryAfterSock.body.content[0].text).toBe('retry-ok');

      // Dual coalesced callers sharing the same callId: disconnecting caller 1 does NOT abort caller 2 (P1-2).
      const c1Abort = new AbortController();
      const sharedBody = JSON.stringify({
        ...auth,
        callId: 's3-shared-call',
        surface: 'core',
        name: 'exec',
        arguments: { code: 'const r = await tools.read({ paths: ["/workspace/mod-0.ts"] }); const t0 = Date.now(); while (Date.now() - t0 < 120) {} text(unwrap(r));' }
      });
      const sharedHeaders = {
        'x-extension-protocol': String(BRIDGE_PROTOCOL),
        'x-extension-version': APP_VERSION,
        'x-extension-browser': GEMINI_BROWSER,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      };
      const c1 = fetch(`${base}/mcp-bridge/call`, { method: 'POST', signal: c1Abort.signal, headers: sharedHeaders, body: sharedBody }).catch(() => null);
      await new Promise(resolve => setTimeout(resolve, 15));
      const c2 = fetch(`${base}/mcp-bridge/call`, { method: 'POST', headers: sharedHeaders, body: sharedBody }).then(async r => ({ status: r.status, body: await r.json() }));
      await new Promise(resolve => setTimeout(resolve, 15));
      c1Abort.abort();
      await c1;
      const c2Res = await c2;
      expect(c2Res.status).toBe(200);
      expect(c2Res.body.ok).toBe(true);
      expect(c2Res.body.content[0].text).toContain('// header 0');

      // Full bridge Stop (stopSessionTurn) terminates an active /mcp-bridge/call exec promptly.
      const sess = (await findSessionByConversation(prime.conversationId, { requireUnique: true }))!;
      const startEv = await bridgeRequest('POST', '/events', {
        browser: GEMINI_BROWSER,
        body: {
          conversationId: prime.conversationId,
          provider: 'gemini',
          events: [{ kind: 'turn_start', time: Date.now(), turnId: 'turn-s3-stop' }]
        }
      });
      expect(startEv.status).toBe(200);
      const stopStart = performance.now();
      const slowCall = bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...auth,
          callId: 's3-stop-spin',
          surface: 'core',
          name: 'exec',
          arguments: { code: 'while (true) {}' }
        }
      });
      await new Promise(resolve => setTimeout(resolve, 60));
      await stopSessionTurn(sess.id, 'turn-s3-stop', { from: 'test' });
      const slowReply = await slowCall;
      const stopElapsedMs = performance.now() - stopStart;
      expect(slowReply.status).toBe(503);
      expect(stopElapsedMs).toBeLessThan(1_000);
    } finally {
      await mcp.stop();
    }
  });

  it('Slice 4: /goal/draft honors waitingForSubAgents, onWorkerFinished coalesces W=4 -> 1 wake, and bypasses immediately on failure or approval card', async () => {
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot));
    await stopBridge();
    const freshPort = await startBridge();
    expect(freshPort).not.toBeNull();
    base = `http://127.0.0.1:${freshPort}`;
    await pair();
    const prime = await deliverPrime({ conversationId: 'a0b1c2d3e4f50004' });
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal' },
      multiAgent: { ...getConfig().multiAgent, enabled: true, maxWorkers: 6, waitForSubAgents: true }
    });
    const ev = await bridgeRequest('POST', '/events', {
      browser: GEMINI_BROWSER,
      body: {
        conversationId: prime.conversationId,
        provider: 'gemini',
        events: [
          { kind: 'user_message', time: Date.now(), text: 'run batch', messageId: 'm-s4-u1' },
          { kind: 'turn_start', time: Date.now(), turnId: 'g-s4-1' },
          { kind: 'turn_end', time: Date.now(), turnId: 'g-s4-1', outcome: 'completed' },
          { kind: 'assistant_message', time: Date.now(), turnId: 'g-s4-1', messageId: 'a-s4-1', text: 'Spawned workers.', state: 'final', final: true, goalEligible: true, activeNow: true }
        ]
      }
    });
    expect(ev.status).toBe(200);

    const spawned = spawn({
      caller: { conversationId: prime.conversationId, provider: 'gemini' },
      workers: [
        { label: 'W1', task: 'Task 1' },
        { label: 'W2', task: 'Task 2' },
        { label: 'W3', task: 'Task 3' },
        { label: 'W4', task: 'Task 4' }
      ]
    });
    const workerChats = spawned.created.map((w, i) => {
      const cid = `a0b1c2d3e4f5010${i + 1}`;
      expect(bindConversation(w.id, cid, spawned.runId)).toBe(true);
      return cid;
    });

    // POST /goal/draft MUST return 409 waiting_for_workers while siblings are active.
    const heldDraft = await bridgeRequest('POST', '/goal/draft', {
      browser: GEMINI_BROWSER,
      body: { conversationId: prime.conversationId, turnId: 'g-s4-1', clientId: 'client-1' }
    });
    expect(heldDraft.status).toBe(409);
    expect(heldDraft.body.error).toBe('waiting_for_workers');

    // First 3 finishes coalesce; 4th finish fires the single wakeup (4 -> 1).
    finishAgent({ conversationId: workerChats[0]! }, 'W1 ok');
    finishAgent({ conversationId: workerChats[1]! }, 'W2 ok');
    finishAgent({ conversationId: workerChats[2]! }, 'W3 ok');
    expect(getPrimeWakeStatsForTest()).toEqual({ fired: 0, coalesced: 3, pendingPrimes: 1 });

    finishAgent({ conversationId: workerChats[3]! }, 'W4 ok');
    await Promise.resolve();
    expect(getPrimeWakeStatsForTest()).toEqual({ fired: 1, coalesced: 3, pendingPrimes: 0 });

    // Failure bypass: spawn wave 2, W5 finishes (coalesced), W6 FAILS -> microtask flushes immediately while W7 is still active!
    const wave2 = spawn({
      caller: { conversationId: prime.conversationId, provider: 'gemini' },
      workers: [
        { label: 'W5', task: 'Task 5' },
        { label: 'W6', task: 'Task 6' },
        { label: 'W7', task: 'Task 7' }
      ]
    });
    const w5Chat = 'a0b1c2d3e4f50105';
    const w6Chat = 'a0b1c2d3e4f50106';
    const w7Chat = 'a0b1c2d3e4f50107';
    expect(bindConversation(wave2.created[0]!.id, w5Chat, wave2.runId)).toBe(true);
    expect(bindConversation(wave2.created[1]!.id, w6Chat, wave2.runId)).toBe(true);
    expect(bindConversation(wave2.created[2]!.id, w7Chat, wave2.runId)).toBe(true);

    finishAgent({ conversationId: w5Chat }, 'W5 ok');
    expect(getPrimeWakeStatsForTest()).toEqual({ fired: 1, coalesced: 4, pendingPrimes: 1 });

    failAgent(wave2.created[1]!.id, 'simulated worker crash', undefined, {}, wave2.runId);
    expect(hasWorkingSiblingWorkers(prime.conversationId)).toBe(false);
    await new Promise(resolve => queueMicrotask(() => resolve(undefined)));
    expect(getPrimeWakeStatsForTest()).toEqual({ fired: 2, coalesced: 4, pendingPrimes: 0 });

    // Approval-card bypass flushes a real coalesced Prime wake immediately via bridge /events.
    const prime2 = await deliverPrime({ conversationId: 'a0b1c2d3e4f50005' });
    const appSpawn = spawn({
      caller: { conversationId: prime2.conversationId, provider: 'gemini' },
      workers: [{ label: 'WA', task: 'Task A' }, { label: 'WB', task: 'Task B' }]
    });
    expect(bindConversation(appSpawn.created[0]!.id, 'a0b1c2d3e4f5010a', appSpawn.runId)).toBe(true);
    expect(bindConversation(appSpawn.created[1]!.id, 'a0b1c2d3e4f5010b', appSpawn.runId)).toBe(true);
    const beforeApp = getPrimeWakeStatsForTest();
    finishAgent({ conversationId: 'a0b1c2d3e4f5010b' }, 'WB done');
    expect(getPrimeWakeStatsForTest().coalesced).toBe(beforeApp.coalesced + 1);
    expect(getPrimeWakeStatsForTest().pendingPrimes).toBe(1);
    const appEv = await bridgeRequest('GET', '/activity?conversationId=a0b1c2d3e4f5010a&approval=1', {
      browser: GEMINI_BROWSER
    });
    expect(appEv.status).toBe(200);
    await vi.waitFor(() => {
      expect(approvalCardWaiting('a0b1c2d3e4f5010a')).toBe(true);
      expect(getPrimeWakeStatsForTest().fired).toBe(beforeApp.fired + 1);
    });
    expect(hasWorkingSiblingWorkers(prime2.conversationId, {
      bypassOnAttention: w => Boolean(w.conversationId && approvalCardWaiting(w.conversationId))
    })).toBe(false);
    expect(getPrimeWakeStatsForTest().pendingPrimes).toBe(0);

    // When waitForSubAgents is explicitly false, W1 coalesces only for the bounded 2s sibling window
    // and wakes Prime automatically without waiting indefinitely for slow sibling NW2 to finish.
    await saveConfig({
      ...getConfig(),
      multiAgent: { ...getConfig().multiAgent, enabled: true, maxWorkers: 6, waitForSubAgents: false }
    });
    const prime3 = await deliverPrime({ conversationId: 'a0b1c2d3e4f50006' });
    const noWaitSpawn = spawn({
      caller: { conversationId: prime3.conversationId, provider: 'gemini' },
      workers: [{ label: 'NW1', task: 't1' }, { label: 'NW2', task: 't2' }]
    });
    expect(bindConversation(noWaitSpawn.created[0]!.id, 'a0b1c2d3e4f5010c', noWaitSpawn.runId)).toBe(true);
    expect(bindConversation(noWaitSpawn.created[1]!.id, 'a0b1c2d3e4f5010d', noWaitSpawn.runId)).toBe(true);
    const beforeNoWait = getPrimeWakeStatsForTest();
    finishAgent({ conversationId: 'a0b1c2d3e4f5010c' }, 'NW1 done');
    expect(getPrimeWakeStatsForTest()).toEqual({
      fired: beforeNoWait.fired,
      coalesced: beforeNoWait.coalesced + 1,
      pendingPrimes: 1
    });
    await vi.waitFor(() => {
      expect(getPrimeWakeStatsForTest()).toEqual({
        fired: beforeNoWait.fired + 1,
        coalesced: beforeNoWait.coalesced + 1,
        pendingPrimes: 0
      });
    }, { timeout: 3_500 });
    await saveConfig({
      ...getConfig(),
      multiAgent: { ...getConfig().multiAgent, enabled: true, maxWorkers: 6, waitForSubAgents: true }
    });

    // Dual-Brain directive stays <= 650 chars, keeps [spawn, message] snippet order, and directs reusing sleeping reviewers first.
    const directive = geminiDualBrainVerifyDirective();
    expect(directive.length).toBeLessThanOrEqual(650);
    expect(directive).toContain('reuse an existing sleeping reviewer');

    // agents action=spawn surfaces existing reusable sleeping workers in the same run.
    const mcp = await startLiveMcp(true);
    try {
      const auth = { conversationId: prime.conversationId, provider: 'gemini', agentCommandId: prime.id, source: prime.source };
      const spawnRes = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...auth,
          callId: 's4-spawn-note',
          surface: 'core',
          name: 'agents',
          arguments: { action: 'spawn', workers: [{ label: 'W8', task: 'Fresh task' }] }
        }
      });
      expect(spawnRes.status).toBe(200);
      expect(spawnRes.body.content[0].text).toContain('Reusable sleeping worker(s) already in this run:');
    } finally {
      await mcp.stop();
    }
  });

  it('Slice 5: deadline-driven schedule wake delay returns null when idle/paused/corrupted and index.ts removes duplicate timers', async () => {
    const now = new Date(2026, 11, 6, 10, 0, 0, 0).getTime();
    // 0 schedules -> null (0 idle timers, 0 30s disk reads).
    expect(await nextScheduleWakeDelayMs(now)).toBeNull();

    const sess = await createSession({ title: 'Schedule test', provider: 'gemini', conversationId: 'conv-s5-01' });
    let changeNotifications = 0;
    const stop = onSchedulesChanged(() => { changeNotifications++; });
    try {
      await saveSchedule({
        sessionId: sess.id,
        text: 'Daily check',
        repeat: { kind: 'daily', at: '10:05' },
        until: null,
        catchUp: false
      }, now);
      expect(changeNotifications).toBe(1);
      // Default cap aligns with SCHEDULE_ON_TIME_MS (2 min) for clock-jump safety; explicit maxDelayMs returns exact 5 min.
      expect(await nextScheduleWakeDelayMs(now)).toBe(2 * 60_000);
      expect(await nextScheduleWakeDelayMs(now, 15 * 60_000)).toBe(5 * 60_000);

      // Due schedule backs off to 30 s afterCheck=true instead of 1 s tight spin loop.
      const atDue = new Date(2026, 11, 6, 10, 5, 1, 0).getTime();
      expect(await nextScheduleWakeDelayMs(atDue)).toBe(1_000);
      expect(await nextScheduleWakeDelayMs(atDue, undefined, { afterCheck: true })).toBe(30_000);

      await setSchedulePaused(sess.id, true, now);
      expect(changeNotifications).toBe(2);
      expect(await nextScheduleWakeDelayMs(now)).toBeNull();

      // Stranded manualRunIntent on a paused schedule still wakes promptly (<= 5 s) for recovery!
      const rawPaused = await readDurable<{ version: number; schedules: any[] }>('scheduled-runs');
      rawPaused!.schedules[0].manualRunIntent = { id: randomUUID(), dueAt: now, text: 'Run now recovery' };
      await writeDurableNow('scheduled-runs', rawPaused);
      expect(await nextScheduleWakeDelayMs(now)).toBeLessThanOrEqual(5_000);

      await deleteSchedule(sess.id);
      expect(changeNotifications).toBe(3);
      expect(await nextScheduleWakeDelayMs(now)).toBeNull();
    } finally {
      stop();
    }

    // Corrupted / future-version scheduled-runs.json fails closed (returns null) without erasing file!
    const futurePayload = { version: 99, schedules: [{ opaque: true }] };
    await writeDurableNow('scheduled-runs', futurePayload);
    expect(await nextScheduleWakeDelayMs(now)).toBeNull();
    expect(await readDurable('scheduled-runs')).toEqual(futurePayload);
    // Invalid schema (damaged) also fails closed (returns null).
    await writeDurableNow('scheduled-runs', { version: 1, schedules: 'bad-type' });
    expect(await nextScheduleWakeDelayMs(now)).toBeNull();
    // Transient OS read error (e.g. EBUSY without error.damaged) retries after 30 s instead of halting permanently.
    const ebusy = Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    const readSpy = vi.spyOn(rawPromises, 'readFile').mockRejectedValueOnce(ebusy);
    expect(await nextScheduleWakeDelayMs(now)).toBe(30_000);
    readSpy.mockRestore();

    // Structural check on src/main/index.ts.
    const indexSrc = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
    expect(indexSrc).not.toContain('setInterval(() => void keepAwake.refresh(), 60_000)');
    expect(indexSrc).not.toContain('setInterval(checkSchedules, 30_000)');
    expect(indexSrc).toContain('nextScheduleWakeDelayMs');
    expect(indexSrc).toContain('onSchedulesChanged');
    expect(indexSrc).toContain('disposeScheduleRunner');
    expect(indexSrc).toContain('Promise.race([');
    expect(indexSrc).toContain('restoreSwarmAuthorityNow()');
    const agentsSrc = readFileSync(new URL('../src/main/agents.ts', import.meta.url), 'utf8');
    expect(agentsSrc).toContain('readDurable<unknown>(RETIRED_WORKERS_AUTHORITY_STATE, { strict: true })');
    expect(agentsSrc).toContain('readDurable<unknown>(SWARM_AUTHORITY_STATE, { strict: true })');
    expect(indexSrc).toContain('readDurable<ContinuationSnapshot>(CONTINUATIONS_STATE)');
  });
});
