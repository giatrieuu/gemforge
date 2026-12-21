import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { initSecretsPath, setSecret } from '../src/main/secrets.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import { formatProjectMemoryPrompt, initProjectMemoryPath, readProjectMemory } from '../src/main/project-memory.js';
import * as skillLibraryModule from '../src/main/skill-library.js';
import { pluginManager } from '../src/main/plugins/manager.js';
import * as sessionStoreModule from '../src/main/session/store.js';
import {
  clearImageStorage,
  createSession,
  findSessionByConversation,
  flushSessions,
  initSessionStore,
  isSessionAssetAdmitted,
  isWellFormedUtf16,
  moveSessionProject,
  readEvents,
  readToolDocumentReference,
  resetSessionStoreForTests,
  upsertMessageEvent,
  writeAsset,
  writeToolDocument
} from '../src/main/session/store.js';
import {
  archiveToolOverflowDocument,
  clearVerifiedToolOverflowCacheForTest,
  getVerifiedToolOverflowCacheStats,
  recordedLongText,
  recordedLongTextChunk,
  recordedLongTextFromEvents,
  recordedToolContextOriginal
} from '../src/main/session/input-history.js';
import { buildLocalHistoryBrief } from '../src/main/session/local-handoff.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  commitDeliveredFollowupDirective,
  prepareSessionPrompt,
  prepareSkillFollowup,
  resetFollowupDirectiveCacheForTest
} from '../src/main/session/prompt.js';
import {
  geminiPrimeCoreInstructions,
  geminiPrimeCoreTools,
  geminiPrimeExecAllowedTools
} from '../src/main/session/gemini-prime-instructions.js';
import {
  bindConversation,
  finishAgent,
  MAX_MESSAGE_CHARS,
  noteAgentContextTokens,
  onSwarmPersistNow,
  reactivateDormantRunForConversation,
  releaseQuiescentRun,
  resetAgentsForTests,
  spawn,
  stageMessages,
  swarmState,
  WORKER_AFFINITY_SOFT_CEILING_TOKENS,
  WORKER_CONTEXT_CEILING_TOKENS
} from '../src/main/agents.js';
import {
  captureWorkerGitPorcelainSnapshot,
  consumeDirtyWorktreeNotice,
  prepareDirtyWorktreeNotices,
  resetWorkerGitSnapshotsForTest
} from '../src/main/agent-admission.js';
import { setWorkspaceFor } from '../src/main/workspace.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import type { ToolContext } from '../src/main/mcp/kernel.js';
import { disposeCodeModePool } from '../src/main/mcp/code-mode-runtime.js';
import { CAPABILITIES, type Capabilities, type Config } from '../src/shared/types.js';
import { userPromptText } from '../src/shared/user-prompt.js';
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
  shell: { openExternal: async () => undefined }
}));

const {
  resetBridgeForTests,
  setBrowserOpener,
  startBridge,
  stopBridge
} = await import('../src/main/bridge.js');

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const GEMINI_BROWSER = 'geminibrowserv12test01';
const ALL_CAPS = Object.fromEntries(CAPABILITIES.map((cap) => [cap, true])) as Capabilities;
const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');

let dir: string;
let workspaceDir: string;
let base: string;
let token: string | null = null;
let suiteConfig: Config;
let priorStaging: string | undefined;
let openPage: JSDOM | null = null;

function bridgeRequest(
  method: string,
  routePath: string,
  options: { body?: unknown; auth?: string | null; browser?: string } = {}
): Promise<{ status: number; body: any }> {
  const url = new URL(routePath, base);
  const payload = options.body === undefined ? null : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    origin: EXTENSION_ORIGIN
  };
  if (options.browser) headers['x-extension-browser'] = options.browser;
  if (payload !== null) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }
  const auth = options.auth === undefined ? token : options.auth;
  if (auth) headers['authorization'] = `Bearer ${auth}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = text;
          try { body = text ? JSON.parse(text) : null; } catch { /* raw */ }
          resolve({ status: res.statusCode ?? 0, body });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function pair(): Promise<string> {
  const reply = await bridgeRequest('POST', '/pair', { auth: null });
  expect(reply.status).toBe(200);
  token = reply.body.token as string;
  return token;
}

async function deliverPrime(options: { sessionId?: string | null; conversationId?: string } = {}) {
  const input = await import('../src/main/session/input.js');
  const id = randomUUID();
  const claimSource = { tab: 71, documentId: 'v12-prime-doc', navigationEpoch: 0 };
  const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
  const conversationId = options.conversationId ?? randomUUID().replaceAll('-', '').slice(0, 16);
  const target = options.sessionId ? conversationId : null;
  await input.enqueueInput({
    id,
    sessionId: options.sessionId ?? null,
    provider: 'gemini',
    text: 'Run v12 Arm A verification',
    mode: 'auto',
    dueAt: Date.now(),
    model: null,
    reasoningEffort: null
  });
  await bridgeRequest('POST', '/input/claim', {
    body: { id, owner, conversationId: target, requiresAuthorization: true, provider: 'gemini', source: claimSource }
  });
  await bridgeRequest('POST', '/input/claim', {
    body: { id, owner, conversationId: target, authorize: true }
  });
  const source = { ...claimSource, navigationEpoch: 1 };
  const ack = await bridgeRequest('POST', '/input/ack', {
    browser: GEMINI_BROWSER,
    body: { id, owner, conversationId, messageId: `prime-msg-${id.slice(0, 8)}`, provider: 'gemini', source }
  });
  expect(ack.body).toEqual({ ok: true, geminiPrime: true });
  return { id, conversationId, source };
}

async function startLiveMcp(): Promise<{ endpoint: McpEndpoint; ctx: ToolContext; stop: () => Promise<void> }> {
  const cfg = getConfig();
  const ctx: ToolContext = {
    roots: [{ name: 'workspace', path: workspaceDir }],
    caps: { ...cfg.capabilities },
    readOnly: cfg.readOnly,
    sessionTools: cfg.sessions.record,
    agentTools: cfg.multiAgent.enabled
  };
  const endpoint = await startMcpServer(() => ({
    ...ctx,
    caps: { ...getConfig().capabilities },
    readOnly: getConfig().readOnly,
    sessionTools: getConfig().sessions.record,
    agentTools: getConfig().multiAgent.enabled
  }));
  publishBridgeMcpEndpoint(endpoint.urls);
  return {
    endpoint,
    ctx,
    stop: async () => {
      publishBridgeMcpEndpoint(null);
      await endpoint.stop();
    }
  };
}

async function mcpRpc(endpointUrl: string, method: string, params: object): Promise<any> {
  const response = await fetch(endpointUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params })
  });
  const raw = await response.text();
  return JSON.parse(raw.startsWith('{') ? raw : [...raw.matchAll(/^data: (.+)$/gm)].at(-1)![1]!);
}

function startGeminiContentFixture(pathname: string, markup: string, options: {
  toolRows?: any[];
  catalogRows?: Array<{ surface: string; tool: any }>;
  mcpReply?: (message: any) => any;
} = {}) {
  openPage = new JSDOM(
    `<!doctype html><title>Gemini</title><nav><a aria-label="Google Account: Gemini v12 test" href="#account"></a></nav><main>${markup}</main>`,
    { url: `https://gemini.google.com${pathname}`, runScripts: 'outside-only', pretendToBeVisual: true }
  );
  const win = openPage.window as any;
  const sent: any[] = [];
  const bridgeCalls: any[] = [];
  let hook: any;
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
  win.postMessage = (data: unknown, targetOrigin: string) => queueMicrotask(() => {
    win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: targetOrigin === '*' ? win.location.origin : targetOrigin }));
  });
  win.CLF_TEST_HOOK = (value: unknown) => { hook = value; };
  win.setInterval = () => 0;
  win.chrome = {
    runtime: {
      id: 'gemini-v12-fixture',
      getManifest: () => ({ name: 'CoS Gemini Staging (isolated test)' }),
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage: async (message: any) => {
        sent.push(message);
        if (message.type === 'status') return { connected: true, paired: true, pending: 0 };
        if (message.type === 'correlate') return { ok: true, data: { conversationId: pathname.replace(/^\/app\/?/, '') || null, confirmed: [] } };
        if (message.type === 'activity') return { ok: true, data: { entries: [], stream: [], pendingTools: 0 } };
        if (message.type === 'desktop_input' && message.ack) return { ok: true, data: { ok: true, geminiPrime: true } };
        if (message.type === 'desktop_input' && message.authorize) return { ok: true, data: { ok: true } };
        if (message.type === 'mcp_bridge_tools') {
          return {
            ok: true,
            status: 200,
            data: {
              surfaces: [{ surface: 'core', tools: options.toolRows ?? [] }],
              tools: options.catalogRows ?? (options.toolRows ?? []).map((tool) => ({ surface: 'core', tool }))
            }
          };
        }
        if (message.type === 'gemini_mcp_result_intent') return { ok: true, authorized: true };
        if (message.type === 'mcp_bridge_call') {
          bridgeCalls.push(message);
          return options.mcpReply ? options.mcpReply(message) : { ok: true, status: 200, data: { ok: true, content: [{ type: 'text', text: 'ok' }] } };
        }
        return { ok: true, pending: 0, durable: true };
      }
    },
    storage: { onChanged: { addListener() {}, removeListener() {} } }
  };
  win.eval(domSource);
  win.eval(contentSource);
  return { win, sent, bridgeCalls, hook: () => hook };
}

beforeAll(async () => {
  priorStaging = process.env.COS_GEMINI_STAGING;
  process.env.COS_GEMINI_STAGING = '1';
  dir = await makeTempDir('gf-v12-arm-a-');
  workspaceDir = path.join(dir, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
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
  resetWorkerGitSnapshotsForTest();
  clearVerifiedToolOverflowCacheForTest();
  resetFollowupDirectiveCacheForTest();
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

describe('GemForge candidate-v12 (Arm A Minimal Single-Owner Redesign)', () => {
  it('Canary B: measures full Prime turn-1 with 22 desktop tools and a bounded approved Skill catalog', async () => {
    const cfg = getConfig();
    const ui = { ...cfg.ui, projectLock: false, geminiWorkerFirst: true, dualBrainVerify: true,
      geminiCodeMode: true, geminiContextMode: true, autoSelectSkills: false };
    await saveConfig({ ...cfg, ui, sessions: { ...cfg.sessions, record: true } });
    const projectDir = path.join(workspaceDir, 'canary-b');
    await fs.mkdir(projectDir, { recursive: true });
    const project = await addProject(projectDir, { chatgpt: 'later' });
    vi.spyOn(skillLibraryModule, 'listSkillLibrary').mockResolvedValue({
      skills: [{ id: 'code-review', name: 'code-review', description: 'Review the actual diff and verify evidence.',
        path: '/skills/code-review/SKILL.md', scope: 'managed', source: 'managed', managed: true, allowImplicitInvocation: true }],
      errors: [], roots: [], includeInstructions: true, maxContextTokens: 500
    });
    const plugin = { name: 'fixture_plugin', description: 'A deliberately verbose plugin description for a separately authorized tool. '.repeat(3),
      inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } }, required: ['query'] } };
    vi.spyOn(pluginManager, 'tools').mockReturnValue([plugin]);
    const options = { capabilities: ALL_CAPS, multiAgentEnabled: true, activePluginToolsCount: 1,
      workerFirst: true, dualBrainVerify: true, codeMode: true, contextMode: true,
      defaultReviewerModel: cfg.multiAgent.defaultModel, defaultReviewerEffort: cfg.multiAgent.defaultReasoning };
    const core = geminiPrimeCoreInstructions(options);
    // Measured on the same fixture at the pre-Canary-B commit 69c317c.
    expect(4795 - core.length).toBeGreaterThanOrEqual(500);
    const r10Sha256 = createHash('sha256').update(geminiPrimeCoreInstructions({ ...options, workerFirst: false })).digest('hex');
    expect(r10Sha256).toBe('b0697adbf0aa22376eef837d07d960511386d133cac3a4420be95e33d62e812b');
    const coreTools = geminiPrimeCoreTools(ALL_CAPS, true, true, true);
    const parameterSchema = { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] };
    const emptySchema = { type: 'object', properties: {}, required: [] };
    const rows = [
      ...coreTools.map(name => ({ surface: 'core', tool: { name, description: 'Core fixture ' + name, inputSchema: parameterSchema } })),
      ...Array.from({ length: 22 }, (_, i) => ({ surface: 'desktop', tool: {
        name: i === 0 ? 'read_clipboard' : 'desktop_tool_' + i,
        description: 'Observe the target and validate the exact desktop action before proceeding. '.repeat(3),
        inputSchema: i === 0 ? emptySchema : parameterSchema
      } })),
      { surface: 'plugins', tool: plugin }
    ];
    const fixture = startGeminiContentFixture('/app', '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button>', { catalogRows: rows });
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    const authored = 'Review this Electron app.';
    const scope = { provider: 'gemini' as const, projectId: project.id };
    const opening = await prepareSessionPrompt(authored, scope);
    expect(userPromptText(opening)).toBe(authored);
    expect(opening).toContain(core);
    expect(opening).not.toContain('# Installed skills');
    expect(opening).not.toContain('# Advisory Project Skill Pack:');
    const emptyMemory = formatProjectMemoryPrompt('', false);
    expect(emptyMemory.length).toBeLessThanOrEqual(220);
    expect(emptyMemory).toContain('no memory yet');
    expect(emptyMemory).toContain('Add File: /memory/MEMORY.md');
    const primeDedup = await fixture.hook().withGeminiMcpBootstrapForTest(opening, 'canary-b-prime', () => true, { scope: 'prime' }, 64_000);
    expect(primeDedup).not.toBeNull();
    expect(primeDedup).toContain('## Local GemForge MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n');
    expect(primeDedup.length).toBeLessThan(12279);
    const catalog = JSON.parse(primeDedup.split('Available tools (JSON):\n')[1]);
    expect(catalog.map((row: any) => [row.surface, row.name])).toEqual(rows.map(row => [row.surface, row.tool.name]));
    expect(catalog.filter((row: any) => row.surface === 'desktop')).toHaveLength(22);
    for (const row of catalog) {
      if (row.surface === 'plugins') {
        expect(row.description).toBe(plugin.description.slice(0, 60));
        expect(row.inputSchema.required).toEqual(['query']);
      } else {
        expect(row).not.toHaveProperty('description');
        if (row.name === 'read_clipboard') expect(row).not.toHaveProperty('inputSchema');
        else expect(row.inputSchema.required).toEqual(['target']);
      }
    }
    await saveConfig({ ...getConfig(), ui: { ...ui, autoSelectSkills: true } });
    const skillsOn = await prepareSessionPrompt(authored, scope);
    expect(skillsOn).toContain('# Installed skills');
    expect(skillsOn).toContain('# Advisory Project Skill Pack: Software / app');
    expect(userPromptText(skillsOn)).toBe(authored);
    const skillsOnBoot = await fixture.hook().withGeminiMcpBootstrapForTest(skillsOn, 'canary-b-skills', () => true, { scope: 'prime' }, 64_000);
    expect(skillsOnBoot.length).toBeGreaterThan(primeDedup.length);
    // The measured baseline did not initialize project memory. Keep that
    // comparison unchanged, then exercise real empty-memory injection separately
    // using a case-local userData root rather than the mocked Electron app path.
    initProjectMemoryPath(path.join(dir, 'canary-b-userData'));
    let memoryOpeningTotal: number;
    try {
      await saveConfig({ ...getConfig(), ui });
      expect(await readProjectMemory(project.id)).toMatchObject({ content: '', updatedAt: null, byteLength: 0 });
      const withMemory = await prepareSessionPrompt(authored, scope);
      expect(withMemory).toContain(emptyMemory);
      expect(userPromptText(withMemory)).toBe(authored);
      const memoryBoot = await fixture.hook().withGeminiMcpBootstrapForTest(withMemory, 'canary-b-memory', () => true, { scope: 'prime' }, 64_000);
      expect(memoryBoot).not.toBeNull();
      memoryOpeningTotal = memoryBoot.length;
    } finally {
      initProjectMemoryPath(null);
    }
    console.log('CANARY_B_SIZE', JSON.stringify({ core: core.length, opening: opening.length,
      bootstrap: primeDedup.length - opening.length, total: primeDedup.length, skillsOnTotal: skillsOnBoot.length,
      emptyMemory: emptyMemory.length, memoryOpeningTotal, r10Sha256,
      desktop: 22, tools: catalog.length }));
  });

  it('Slice 1a (H13): non-contextMode Gemini Prime overflow archives stamp version-2 contextScope and revoke on project/epoch change', async () => {
    await pair();
    const projADir = path.join(workspaceDir, 'proj-a');
    const projBDir = path.join(workspaceDir, 'proj-b');
    await fs.mkdir(projADir, { recursive: true });
    await fs.mkdir(projBDir, { recursive: true });
    const huge = 'H13_HEAD\n' + 'line payload Tiếng Việt 🐢 0123456789\n'.repeat(450) + 'H13_TAIL';
    await fs.writeFile(path.join(projADir, 'big.txt'), huge, 'utf8');
    const projA = await addProject(projADir, { chatgpt: 'later' });
    const projB = await addProject(projBDir, { chatgpt: 'later' });

    const convId = '4f8a9b2c1d3e5f70';
    const prime = await deliverPrime({ conversationId: convId });
    const session = (await findSessionByConversation(convId, { requireUnique: true }))!;
    await assignSessionProject(session.id, projA.id);
    const mcp = await startLiveMcp();
    try {
      const auth = { conversationId: prime.conversationId, provider: 'gemini', agentCommandId: prime.id, source: prime.source };
      const readReply = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...auth, callId: 'h13-read-1', surface: 'core', name: 'read', arguments: { paths: ['/workspace/proj-a/big.txt'] } }
      });
      expect(readReply.status).toBe(200);
      expect(readReply.body.ok).toBe(true);
      expect(readReply.body.contextMode).toBeUndefined();
      expect(readReply.body.contextDocument).toBeUndefined();
      const attachmentId = readReply.body.overflowDocument?.attachmentId as string;
      expect(attachmentId).toMatch(/^[0-9a-f-]{36}$/);

      // Persisted tool-document metadata MUST be version 2 with project/epoch/conversation provenance.
      const diskMeta = JSON.parse(await fs.readFile(path.join(dir, 'sessions', session.id, 'tool-documents', `${attachmentId}.json`), 'utf8'));
      expect(diskMeta.version).toBe(2);
      expect(diskMeta.contextScope).toMatchObject({
        projectId: projA.id,
        conversationId: convId,
        tool: 'read',
        surface: 'core'
      });
      expect(typeof diskMeta.contextScope.projectRootSha256).toBe('string');

      // In-epoch read_session_document succeeds while inspect_session_document remains blocked (403).
      const pageOk = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...auth, callId: 'h13-page-ok', surface: 'core', name: 'read_session_document', arguments: { attachment_id: attachmentId, offset: 0 } }
      });
      expect(pageOk.status).toBe(200);
      expect(pageOk.body.ok).toBe(true);
      expect(JSON.parse(pageOk.body.content[0].text).text).toContain('H13_HEAD');

      const inspectDenied = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...auth, callId: 'h13-inspect-denied', surface: 'core', name: 'inspect_session_document', arguments: { attachment_id: attachmentId, mode: 'outline' } }
      });
      expect(inspectDenied.status).toBe(403);

      // Moving to projB revokes both HTTP read_session_document and direct recordedLongTextChunk.
      await moveSessionProject(session.id, projB.id);
      const pageAfterMove = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...auth, callId: 'h13-page-moved', surface: 'core', name: 'read_session_document', arguments: { attachment_id: attachmentId, offset: 0 } }
      });
      expect(pageAfterMove.status).toBe(403);
      expect(await recordedLongTextChunk(session.id, attachmentId, 0)).toBeNull();

      // Moving back to projA bumps contextProjectEpoch -> still revoked!
      await moveSessionProject(session.id, projA.id);
      const pageMovedBack = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...auth, callId: 'h13-page-back', surface: 'core', name: 'read_session_document', arguments: { attachment_id: attachmentId, offset: 0 } }
      });
      expect(pageMovedBack.status).toBe(403);
      expect(await readToolDocumentReference(session.id, attachmentId)).not.toBeNull();
    } finally {
      await mcp.stop();
    }
  });

  it('Slice 1b: rejects lone UTF-16 surrogates, enforces preEncodedBytes length, and bounds verified UTF-16 page cache with invalidation', async () => {
    expect(isWellFormedUtf16('hello 🐢')).toBe(true);
    expect(isWellFormedUtf16('bad \uD800 surrogate')).toBe(false);
    expect(isWellFormedUtf16('bad \uDC00 surrogate')).toBe(false);

    const session = await createSession({ title: 'Cache test', provider: 'gemini', conversationId: 'v12cache0001' });
    expect(await archiveToolOverflowDocument(session.id, 'lone \uD800 high')).toBeNull();
    await expect(writeToolDocument(session.id, 'lone \uDC00 low')).rejects.toThrow(/well-formed UTF-16/i);
    await expect(writeToolDocument(session.id, 'abc', undefined, Buffer.from('ab', 'utf8'))).rejects.toThrow(/length mismatch/i);

    const doc1Text = 'DOC1_' + 'x'.repeat(9_000) + '_🐢_END1';
    const doc2Text = 'DOC2_' + 'y'.repeat(9_000) + '_END2';
    const doc3Text = 'DOC3_' + 'z'.repeat(9_000) + '_END3';
    const r1 = (await archiveToolOverflowDocument(session.id, doc1Text))!;
    const r2 = (await archiveToolOverflowDocument(session.id, doc2Text))!;
    const r3 = (await archiveToolOverflowDocument(session.id, doc3Text))!;
    expect(isSessionAssetAdmitted(session.id, `${r1.sha256.slice(0, 32)}.txt`)).toBe(true);

    clearVerifiedToolOverflowCacheForTest();
    const c1a = await recordedLongTextChunk(session.id, r1.attachmentId, 0);
    const c1b = await recordedLongTextChunk(session.id, r1.attachmentId, 4000);
    expect(c1a?.text.startsWith('DOC1_')).toBe(true);
    expect(c1b?.text.length).toBe(4000);
    expect(getVerifiedToolOverflowCacheStats()).toMatchObject({ entries: 1, hits: 1, misses: 1 });

    // Bounded to at most 2 entries (LRU eviction on 3rd document) even under concurrent cache-hit/miss interleaving.
    await Promise.all([
      recordedLongTextChunk(session.id, r1.attachmentId, 0),
      recordedLongTextChunk(session.id, r2.attachmentId, 0),
      recordedLongTextChunk(session.id, r3.attachmentId, 0),
      recordedLongTextChunk(session.id, r1.attachmentId, 4000)
    ]);
    const stats = getVerifiedToolOverflowCacheStats();
    expect(stats.entries).toBeLessThanOrEqual(2);
    expect(stats.bytes).toBeGreaterThanOrEqual(0);
    expect(stats.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(stats.evictions).toBeGreaterThanOrEqual(1);
    // Ensure r3 is loaded before testing unlink invalidation.
    await recordedLongTextChunk(session.id, r3.attachmentId, 0);

    // Disk asset unlink invalidates cached entry immediately.
    const asset3Path = path.join(dir, 'sessions', session.id, 'assets', `${r3.sha256.slice(0, 32)}.txt`);
    await fs.unlink(asset3Path);
    expect(await recordedLongTextChunk(session.id, r3.attachmentId, 0)).toBeNull();

    // Scoped recordedToolContextOriginal always bypasses cache on same-tick in-place tamper.
    const scopedRef = await archiveToolOverflowDocument(session.id, 'SCOPED_ORIGINAL_DATA', {
      projectId: null,
      projectEpoch: null,
      projectRootSha256: null,
      conversationId: 'v12cache0001',
      requestId: `cosmcp_${'a'.repeat(64)}`,
      tool: 'read',
      surface: 'core'
    });
    expect(scopedRef).not.toBeNull();
    expect((await recordedLongTextChunk(session.id, scopedRef!.attachmentId, 0))?.text).toBe('SCOPED_ORIGINAL_DATA');
    const scopedAsset = path.join(dir, 'sessions', session.id, 'assets', `${scopedRef!.sha256.slice(0, 32)}.txt`);
    await fs.writeFile(scopedAsset, Buffer.alloc(scopedRef!.totalBytes, 65));
    expect(await recordedToolContextOriginal(session.id, scopedRef!.attachmentId)).toBeNull();

    // Verify cleanup retirement of an aged session updates isSessionAssetAdmitted and evicts cached pages.
    const realNow = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(realNow - 14 * 24 * 60 * 60 * 1000);
      const oldSession = await createSession({ title: 'Aged cache test', provider: 'gemini', conversationId: '4f8a9b2c1d3e5f99' });
      const oldRef = (await archiveToolOverflowDocument(oldSession.id, 'OLD_DOC_' + 'q'.repeat(5_000)))!;
      vi.setSystemTime(realNow);
      const oldAssetId = `${oldRef.sha256.slice(0, 32)}.txt`;
      expect((await recordedLongTextChunk(oldSession.id, oldRef.attachmentId, 0))?.text.startsWith('OLD_DOC_')).toBe(true);
      expect(isSessionAssetAdmitted(oldSession.id, oldAssetId)).toBe(true);
      await clearImageStorage('old-chats-gib');
      expect(isSessionAssetAdmitted(oldSession.id, oldAssetId)).toBe(false);
      expect(await recordedLongTextChunk(oldSession.id, oldRef.attachmentId, 0)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Slice 1c: recordedLongTextFromEvents matches recordedLongText and avoids O(D) log rescans in buildLocalHistoryBrief', async () => {
    const session = await createSession({ title: 'Multi-doc handoff', provider: 'gemini', conversationId: 'v12handoff01' });
    const docs = [
      { id: randomUUID(), name: 'req-1.txt', text: 'First long requirement '.repeat(80) },
      { id: randomUUID(), name: 'req-2.txt', text: 'Second long requirement '.repeat(80) },
      { id: randomUUID(), name: 'req-3.txt', text: 'Third long requirement '.repeat(80) }
    ];
    for (let i = 0; i < docs.length; i++) {
      const d = docs[i]!;
      const bytes = Buffer.from(d.text, 'utf8');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const asset = await writeAsset(session.id, bytes, 'text/plain');
      await upsertMessageEvent(session.id, {
        time: 1_000 + i * 100,
        source: 'app',
        kind: 'user_message',
        messageId: `u-doc-${i}`,
        inputId: `in-doc-${i}`,
        inputDelivery: 'confirmed',
        message: { text: `Prompt ${i}`, truncated: false, chars: `Prompt ${i}`.length },
        attachments: [{ id: d.id, name: d.name, size: bytes.length, mimeType: 'text/plain', longText: { sha256, chars: d.text.length, excerpt: d.text.slice(0, 80) } }],
        assets: [asset]
      });
    }
    const events = await readEvents(session.id, { kinds: ['user_message'] });
    for (const d of docs) {
      const fromEvents = await recordedLongTextFromEvents(session.id, d.id, events);
      const direct = await recordedLongText(session.id, d.id);
      expect(fromEvents?.text).toBe(d.text);
      expect(fromEvents).toEqual(direct);
    }

    const readEventsSpy = vi.spyOn(sessionStoreModule, 'readEvents');
    const brief = await buildLocalHistoryBrief(session.id, { reason: 'quota_failover' });
    expect(brief.preservesDocuments).toBe(true);
    for (const d of docs) expect(brief.text).toContain(d.id);
    // Single user_message scan in buildLocalHistoryBrief (not 1 + 3 = 4).
    const userMessageReads = readEventsSpy.mock.calls.filter(
      ([sid, opts]) => sid === session.id && Array.isArray(opts?.kinds) && opts.kinds.includes('user_message')
    );
    expect(userMessageReads).toHaveLength(1);
  });

  it('Slice 2a & 2b: deduplicates Gemini Prime bootstrap prose (>=500 chars) and trips per-conversation .txt upload circuit breaker', async () => {
    const toolRows = [
      { name: 'read', description: 'Read files', inputSchema: { type: 'object', properties: { paths: { type: 'array' } }, required: ['paths'] } }
    ];
    const bootFixture = startGeminiContentFixture(
      '/app',
      '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button>',
      { toolRows }
    );
    await vi.waitFor(() => expect(bootFixture.hook()).toBeTruthy());

    const withProtocol = '# Gemini Prime in GemForge\n\n# cos-mcp protocol\nUse fenced JSON.\n\nTask body';
    const withoutProtocol = '# Plain prompt without protocol header\n\nTask body';
    const primeDedup = await bootFixture.hook().withGeminiMcpBootstrapForTest(withProtocol, 'k-prime', () => true, { scope: 'prime' }, 64_000);
    const primeFull = await bootFixture.hook().withGeminiMcpBootstrapForTest(withoutProtocol, 'k-prime', () => true, { scope: 'prime' }, 64_000);
    const workerFull = await bootFixture.hook().withGeminiMcpBootstrapForTest(withProtocol, 'k-worker', () => true, null, 64_000);

    expect(primeDedup).toContain('## Local GemForge MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n');
    expect(primeDedup).not.toContain('Preferred request format');
    expect(workerFull).toContain('Preferred request format');
    expect(primeFull).toContain('Preferred request format');
    const savedChars = (workerFull.length - withProtocol.length) - (primeDedup.length - withProtocol.length);
    expect(savedChars).toBeGreaterThanOrEqual(500);
    expect(JSON.parse(primeDedup.split('Available tools (JSON):\n')[1])).toHaveLength(1);
    bootFixture.win.__CLF_CONTENT_RECORDER__?.stop?.();
    openPage?.window.close();
    openPage = null;

    // Slice 2b: .txt upload circuit breaker + 2.5s timeout when overflowDocument.attachmentId is present.
    const convId = '4f8a9b2c1d3e5f61';
    const inputId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const bigPayload = 'BIG_START\n' + '0123456789abcdefghij\n'.repeat(1000) + 'BIG_END';
    const overflowId = '11111111-2222-4333-8444-555555555555';
    const cbFixture = startGeminiContentFixture(
      `/app/${convId}`,
      `<main><user-query><div class="query-text">Start</div></user-query></main>
       <input-area-v2>
         <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
         <button class="send-button" aria-label="Send"></button>
       </input-area-v2>`,
      {
        toolRows,
        mcpReply: () => ({
          ok: true,
          status: 200,
          data: {
            ok: true,
            content: [{ type: 'text', text: bigPayload }],
            overflowDocument: { attachmentId: overflowId, totalChars: bigPayload.length }
          }
        })
      }
    );
    await vi.waitFor(() => expect(cbFixture.hook()).toBeTruthy());
    const uploadTimeouts: number[] = [];
    cbFixture.win.CLF_DOM.uploadImages = async (_imgs: unknown, _cur: unknown, _draft: unknown, _files: unknown, timeoutMs: number) => {
      uploadTimeouts.push(timeoutMs);
      return false;
    };
    const doc = cbFixture.win.document;
    const editor = doc.querySelector('.ql-editor')!;
    const submitted: string[] = [];
    doc.querySelector('.send-button')!.addEventListener('click', () => {
      const value = editor.textContent || '';
      submitted.push(value);
      cbFixture.win.setTimeout(() => {
        const user = doc.createElement('user-query');
        const q = doc.createElement('div');
        q.className = 'query-text';
        q.textContent = value;
        user.append(q);
        doc.querySelector('main')!.append(user);
        editor.textContent = '';
        editor.innerText = '';
        editor.dispatchEvent(new cbFixture.win.InputEvent('input', { bubbles: true }));
      }, 0);
    });

    cbFixture.hook().observe();
    const initialUser = cbFixture.win.CLF_DOM.messages()[0];
    expect(cbFixture.hook().armGeminiPrimeMcpTurnForTest(convId, inputId, initialUser.id)).toBe(true);

    const emitToolTurn = (pathArg: string) => {
      const mr = doc.createElement('model-response');
      mr.innerHTML = '<message-content><code-block><div class="code-block-decoration"><span>JSON</span></div><code class="code-container formatted"></code></code-block></message-content>';
      mr.querySelector('code')!.textContent = JSON.stringify({ cos_mcp: true, surface: 'core', name: 'read', arguments: { paths: [pathArg] } });
      doc.querySelector('main')!.append(mr);
      cbFixture.hook().observe();
    };

    emitToolTurn('/workspace/a.txt');
    await vi.waitFor(() => {
      expect(submitted.length).toBe(1);
      expect(cbFixture.win.__CLF_CONTENT_RECORDER__?.geminiMcpDiagnostic?.()).toMatchObject({
        armed: true,
        dispatched: false,
        userRows: 2
      });
    }, { timeout: 5_000 });
    expect(uploadTimeouts).toEqual([2_500]);
    expect(submitted[0]!.length).toBeLessThanOrEqual(9_500);
    expect(submitted[0]).toContain(overflowId);
    // `reportGeminiMcpDiag` suppresses network telemetry under TEST_MODE; verify source emits circuitOpen tag
    // and prove the runtime circuit breaker directly by ensuring turn 2 skips uploadImages completely.
    expect(contentSource).toContain('circuitOpen=${circuitOpen}');

    // Second large result in same conversation MUST skip uploadImages completely.
    emitToolTurn('/workspace/b.txt');
    await vi.waitFor(() => expect(submitted.length).toBe(2), { timeout: 5_000 });
    expect(uploadTimeouts).toEqual([2_500]);
    expect(submitted[1]!.length).toBeLessThanOrEqual(9_500);
    expect(submitted[1]).toContain(overflowId);
  });

  it('Slice 2c: prepareSkillFollowup suppresses duplicate Prime directive only after confirmed sent delivery and re-injects on retry or change', async () => {
    const cfg = getConfig();
    await saveConfig({ ...cfg, ui: { ...cfg.ui, geminiWorkerFirst: true, projectLock: false } });
    const session = await createSession({ title: 'Followup dedup', provider: 'gemini', conversationId: 'conv-f-1' });

    const turn1 = await prepareSkillFollowup('First follow-up', 'First follow-up', undefined, {
      id: 'in-f-1',
      sessionId: session.id,
      conversationId: 'conv-f-1',
      provider: 'gemini'
    });
    expect(turn1).toContain('# GemForge Prime playbook');

    // Before confirmed delivery (`sent`), retries / re-preparations MUST retain the directive (P1 regression guard).
    const turn1Retry = await prepareSkillFollowup('First follow-up retry', 'First follow-up retry', undefined, {
      id: 'in-f-1',
      sessionId: session.id,
      conversationId: 'conv-f-1',
      provider: 'gemini'
    });
    expect(turn1Retry).toContain('# GemForge Prime playbook');

    // Once native Send is confirmed (`sent`), identical follow-ups are suppressed.
    expect(commitDeliveredFollowupDirective('in-f-1', session.id, 'conv-f-1', turn1Retry)).toBe(true);
    const turn2 = await prepareSkillFollowup('Second follow-up', 'Second follow-up', undefined, {
      id: 'in-f-2',
      sessionId: session.id,
      conversationId: 'conv-f-1',
      provider: 'gemini'
    });
    expect(turn2).toBe('Second follow-up');

    // Toggle change immediately re-injects (and stays uncommitted until sent).
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiWorkerFirst: true, projectLock: true } });
    const turn3 = await prepareSkillFollowup('Third follow-up', 'Third follow-up', undefined, {
      id: 'in-f-3',
      sessionId: session.id,
      conversationId: 'conv-f-1',
      provider: 'gemini'
    });
    expect(turn3).toContain('# Project Lock ON');
    expect(commitDeliveredFollowupDirective('in-f-3', session.id, 'conv-f-1', turn3)).toBe(true);
    const turn3Repeat = await prepareSkillFollowup('Third repeat', 'Third repeat', undefined, {
      id: 'in-f-3b',
      sessionId: session.id,
      conversationId: 'conv-f-1',
      provider: 'gemini'
    });
    expect(turn3Repeat).toBe('Third repeat');

    // New conversationId immediately re-injects.
    const turn4 = await prepareSkillFollowup('Fourth follow-up', 'Fourth follow-up', undefined, {
      id: 'in-f-4',
      sessionId: session.id,
      conversationId: 'conv-f-2',
      provider: 'gemini'
    });
    expect(turn4).toContain('# GemForge Prime playbook');

    // Stateless call without id/conversationId remains unchanged (always injects).
    const statelessA = await prepareSkillFollowup('Stateless A', 'Stateless A', undefined, { sessionId: session.id, provider: 'gemini' });
    const statelessB = await prepareSkillFollowup('Stateless B', 'Stateless B', undefined, { sessionId: session.id, provider: 'gemini' });
    expect(statelessA).toContain('# GemForge Prime playbook');
    expect(statelessB).toContain('# GemForge Prime playbook');
  });

  it('Slice 2d: /mcp-bridge/tools memoizes 200 responses for 5s and invalidates when config toggles change', async () => {
    await pair();
    let listRpcCount = 0;
    const stubServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed.method === 'tools/list') listRpcCount++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          result: {
            tools: [
              { name: 'read', description: 'Read files', inputSchema: { type: 'object', properties: {} } },
              { name: 'exec', description: 'Exec code', inputSchema: { type: 'object', properties: {} } }
            ]
          }
        }));
      });
    });
    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
    const stubPort = (stubServer.address() as { port: number }).port;
    publishBridgeMcpEndpoint({
      core: `http://127.0.0.1:${stubPort}/mcp/core/v12`,
      desktop: `http://127.0.0.1:${stubPort}/mcp/desktop/v12`,
      plugins: `http://127.0.0.1:${stubPort}/mcp/plugins/v12`
    });
    try {
      const first = await bridgeRequest('GET', '/mcp-bridge/tools?surface=core', { browser: GEMINI_BROWSER });
      const second = await bridgeRequest('GET', '/mcp-bridge/tools?surface=core', { browser: GEMINI_BROWSER });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(listRpcCount).toBe(1);

      // Flip geminiCodeMode -> cache key shifts -> upstream tools/list called again.
      const cfg = getConfig();
      await saveConfig({ ...cfg, ui: { ...cfg.ui, geminiCodeMode: !cfg.ui.geminiCodeMode } });
      const third = await bridgeRequest('GET', '/mcp-bridge/tools?surface=core', { browser: GEMINI_BROWSER });
      expect(third.status).toBe(200);
      expect(listRpcCount).toBe(2);
    } finally {
      publishBridgeMcpEndpoint(null);
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }
  });

  it('Slice 3: exposes tools.find inside Gemini Prime read-only core.exec even when command is ON without changing top-level tools/list', async () => {
    await pair();
    expect(geminiPrimeCoreTools(ALL_CAPS, true, false, true)).not.toContain('find');
    expect(geminiPrimeExecAllowedTools(ALL_CAPS, false).has('find')).toBe(true);
    const instructions = geminiPrimeCoreInstructions({ capabilities: ALL_CAPS, multiAgentEnabled: true, codeMode: true });
    expect(instructions).toContain('tools.find');

    await fs.writeFile(path.join(workspaceDir, 'needle.ts'), 'export const V12_FIND_TOKEN = "arm-a-ok";\n', 'utf8');
    const prime = await deliverPrime();
    const mcp = await startLiveMcp();
    try {
      // Top-level MCP catalog (ChatGPT surface) still omits `find` when `command` is ON.
      const topList = await mcpRpc(mcp.endpoint.urls.core, 'tools/list', {});
      const topNames = (topList.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(topNames).not.toContain('find');
      expect(topNames).toContain('exec');

      // Non-bridge (ChatGPT) direct exec also does NOT gain extraLocalBridgeTools `find`.
      const directExec = await mcpRpc(mcp.endpoint.urls.core, 'tools/call', {
        name: 'exec',
        arguments: { code: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)));' }
      });
      expect(JSON.parse(directExec.result.content[0].text)).not.toContain('find');

      // Gemini Prime read-only core.exec HAS `tools.find` and executes find + read in 1 turn.
      const auth = { conversationId: prime.conversationId, provider: 'gemini', agentCommandId: prime.id, source: prime.source };
      const execReply = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...auth,
          callId: 'v12-exec-find-1',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const names = ALL_TOOLS.map(t => t.name);
              const found = await tools.find({ query: 'V12_FIND_TOKEN', path: '/workspace', mode: 'content' });
              const read = await tools.read({ paths: ['/workspace/needle.ts'] });
              text(JSON.stringify({ names, found: found.content[0]?.text ?? '', read: read.content[0]?.text ?? '' }));
            `
          }
        }
      });
      expect(execReply.status).toBe(200);
      expect(execReply.body.ok).toBe(true);
      const parsed = JSON.parse(execReply.body.content[0].text);
      expect(parsed.names).toContain('find');
      expect(parsed.found).toContain('needle.ts');
      expect(parsed.read).toContain('arm-a-ok');

      // Turning `search` off immediately revokes `tools.find`.
      const cfg = getConfig();
      await saveConfig({ ...cfg, capabilities: { ...cfg.capabilities, search: false } });
      const revoked = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...auth,
          callId: 'v12-exec-find-revoked',
          surface: 'core',
          name: 'exec',
          arguments: { code: 'text(JSON.stringify({ hasFind: typeof tools.find, names: ALL_TOOLS.map(t => t.name) }));' }
        }
      });
      expect(revoked.status).toBe(200);
      const revokedData = JSON.parse(revoked.body.content[0].text);
      expect(revokedData.hasFind).toBe('undefined');
      expect(revokedData.names).not.toContain('find');
    } finally {
      await mcp.stop();
    }
  });

  it('Slice 4 (H04): enforces SELF_REVIEW_FORBIDDEN, 280k soft affinity ceiling for reviews, affinityReusable flag, and dirty worktree notices', async () => {
    expect(WORKER_AFFINITY_SOFT_CEILING_TOKENS).toBe(280_000);
    const primeCaller = { conversationId: 'v12-prime-swarm-1' };
    const spawned = spawn({
      caller: primeCaller,
      workers: [
        { label: 'Implementer', task: 'Edit module A' },
        { label: 'Dual-Brain Reviewer', task: 'Review diff', reviewer: true }
      ]
    });
    const authorId = spawned.created[0]!.id;
    const reviewerId = spawned.created[1]!.id;
    expect(bindConversation(authorId, 'v12-author-chat-1', spawned.runId)).toBe(true);
    expect(bindConversation(reviewerId, 'v12-reviewer-chat-1', spawned.runId)).toBe(true);

    noteAgentContextTokens('v12-author-chat-1', WORKER_AFFINITY_SOFT_CEILING_TOKENS);
    noteAgentContextTokens('v12-reviewer-chat-1', WORKER_AFFINITY_SOFT_CEILING_TOKENS);
    const authorDone = finishAgent({ conversationId: 'v12-author-chat-1' }, 'Implemented A');
    finishAgent({ conversationId: 'v12-reviewer-chat-1' }, 'Initial review done');

    const atCeiling = swarmState(spawned.runId).agents;
    expect(atCeiling.find((a) => a.id === authorId)?.affinityReusable).toBe(true);
    expect(atCeiling.find((a) => a.id === reviewerId)?.affinityReusable).toBe(true);

    // Author worker CANNOT be repurposed for independent or Dual-Brain review.
    expect(() => stageMessages(primeCaller, [{ to: authorId, text: 'Review your own code' }], { review: true }))
      .toThrow(/SELF_REVIEW_FORBIDDEN/);
    expect(() => stageMessages(primeCaller, [{ to: authorId, text: 'Audit your diff', label: 'Dual-Brain Reviewer' }]))
      .toThrow(/SELF_REVIEW_FORBIDDEN/);

    // Dedicated reviewer at 280k tokens CAN be woken for review (roll back staging to keep sleeping).
    const okReview = stageMessages(primeCaller, [{ to: reviewerId, text: 'Review commit 2' }], { review: true });
    okReview.rollback();

    // Above 280k: affinityReusable flips false and review wake is blocked, while ordinary wake <400k still passes.
    noteAgentContextTokens('v12-reviewer-chat-1', WORKER_AFFINITY_SOFT_CEILING_TOKENS + 1);
    noteAgentContextTokens('v12-author-chat-1', WORKER_CONTEXT_CEILING_TOKENS - 1);
    const overCeiling = swarmState(spawned.runId).agents;
    expect(overCeiling.find((a) => a.id === reviewerId)?.affinityReusable).toBe(false);
    expect(overCeiling.find((a) => a.id === authorId)?.affinityReusable).toBe(false);

    expect(() => stageMessages(primeCaller, [{ to: reviewerId, text: 'Review commit 3' }], { review: true }))
      .toThrow(/WORKER_CONTEXT_ABOVE_AFFINITY_CEILING/);
    const ordinaryWake = stageMessages(primeCaller, [{ to: authorId, text: 'Continue normal follow-up below 400k' }]);
    ordinaryWake.rollback();

    // Dirty git worktree notice on sleeping worker reuse.
    const repoDir = path.join(dir, 'git-dirty-notice-repo');
    await fs.mkdir(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@gemforge.local'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'GemForge Test'], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, 'a.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true });

    setWorkspaceFor(`agent:${spawned.runId}:${authorId}`, { virtual: '/workspace/repo', real: repoDir });
    await captureWorkerGitPorcelainSnapshot({ ...authorDone.info, runId: spawned.runId });

    // Clean repo -> no notice (don't commit consumption yet).
    const cleanPrep = await prepareDirtyWorktreeNotices(primeCaller, [{ to: authorId, text: 'Check a.txt' }]);
    expect(cleanPrep.items[0]!.text).toBe('Check a.txt');

    // Modify repo while worker is asleep -> notice appended, kept if uncommitted, consumed after commit.
    await fs.writeFile(path.join(repoDir, 'b.txt'), 'new file\n', 'utf8');
    const uncommitted = await prepareDirtyWorktreeNotices(primeCaller, [{ to: authorId, text: 'Check b.txt' }]);
    expect(uncommitted.items[0]!.text).toContain('[GemForge workspace notice: files changed since your previous turn (b.txt)');

    // Oversized message near MAX_MESSAGE_CHARS must NOT be pushed over MAX_MESSAGE_CHARS.
    const maxText = 'x'.repeat(MAX_MESSAGE_CHARS - 5);
    const bounded = await prepareDirtyWorktreeNotices(primeCaller, [{ to: authorId, text: maxText }]);
    expect(bounded.items[0]!.text).toBe(maxText);

    // Parking a quiescent non-worktree run and reactivating under a fresh runId MUST retain the snapshot via conversationId.
    expect(releaseQuiescentRun()).toBe(true);
    expect(reactivateDormantRunForConversation('v12-author-chat-1')).toBe(true);
    const reactivatedAuthor = swarmState().agents.find((a) => a.id === authorId);
    expect(reactivatedAuthor?.runId).not.toBe(spawned.runId);

    const consumed = await consumeDirtyWorktreeNotice(primeCaller, [{ to: authorId, text: 'Now wake' }]);
    expect(consumed[0]!.text).toContain('b.txt');
    const afterConsume = await consumeDirtyWorktreeNotice(primeCaller, [{ to: authorId, text: 'Second wake' }]);
    expect(afterConsume[0]!.text).toBe('Second wake');
  });

  it('Slice 5: disposeCodeModePool resolves cleanly and index.ts parallelizes goal readDurable + disposes pool on shutdown', async () => {
    await expect(disposeCodeModePool()).resolves.toBeUndefined();
    const indexSource = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
    expect(indexSource).toContain('await Promise.all([');
    expect(indexSource).toContain('GOAL_OBJECTIVES_STATE');
    expect(indexSource).toContain('GOAL_HELPER_SIZE_STATE');
    expect(indexSource).toContain('disposeCodeModePool()');
  });
});
