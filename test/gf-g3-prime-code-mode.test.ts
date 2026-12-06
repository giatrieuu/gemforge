import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import { defaultConfig, getConfig, initConfigPath, loadConfig, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { initSecretsPath, setSecret } from '../src/main/secrets.js';
import { addProject, assignSessionProject, setProjectSecretsShieldOff } from '../src/main/projects.js';
import * as sessionStoreModule from '../src/main/session/store.js';
import {
  createSession,
  findSessionByConversation,
  initSessionStore,
  moveSessionProject,
  observeSessionModel,
  readEvents,
  readToolDocumentReference,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import {
  openContinuationNow,
  beginContinuationSourceSendNow,
  dispatchContinuationSourceSendNow,
  resetContinuationsForTests
} from '../src/main/session/continuation.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { resetBlockedChatsForTests, setChatBlocked } from '../src/main/session/blocked-chats.js';
import { resetSwarm, onSwarmPersistNow, spawn } from '../src/main/agents.js';
import { publishBridgeMcpEndpoint, localBridgeHeaders } from '../src/main/mcp/bridge-endpoint.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import type { ToolContext } from '../src/main/mcp/kernel.js';
import {
  GEMINI_PRIME_EXEC_READONLY_TOOLS,
  geminiPrimeCoreInstructions,
  geminiPrimeCoreTools
} from '../src/main/session/gemini-prime-instructions.js';
import { prepareSessionPrompt } from '../src/main/session/prompt.js';
import * as readBackend from '../src/main/codex/read-backend.js';
import { eventTokens } from '../src/shared/session.js';
import { CAPABILITIES, type Capabilities, type Config } from '../src/shared/types.js';
import { makeTempDir, removeTempDir } from './helpers.js';

vi.mock('../src/main/browser-startup.js', () => ({
  wakeBrowserUrl: vi.fn(async () => {})
}));

const extensionApp = vi.hoisted(() => ({ isPackaged: false, getPath: vi.fn() }));
vi.mock('electron', () => ({
  app: extensionApp,
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: {},
  shell: {}
}));

const {
  resetBridgeForTests,
  setBrowserOpener,
  startBridge,
  stopBridge
} = await import('../src/main/bridge.js');

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const GEMINI_BROWSER = 'geminibrowserg3test001';
const ALL_CAPS = Object.fromEntries(CAPABILITIES.map((cap) => [cap, true])) as Capabilities;

const capsOf = (enabled: readonly (keyof Capabilities)[]): Capabilities =>
  Object.fromEntries(CAPABILITIES.map((cap) => [cap, enabled.includes(cap)])) as Capabilities;

let dir: string;
let workspaceDir: string;
let base: string;
let token: string | null = null;
let suiteConfig: Config;
let priorStaging: string | undefined;
const opened: string[] = [];

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: any;
}

function bridgeRequest(
  method: string,
  routePath: string,
  options: {
    body?: unknown;
    auth?: string | null;
    browser?: string;
    origin?: string | null;
  } = {}
): Promise<Reply> {
  const url = new URL(routePath, base);
  const payload = options.body === undefined ? null : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL)
  };
  if (options.browser) headers['x-extension-browser'] = options.browser;
  if (payload !== null) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }
  if (options.origin !== null) headers['origin'] = options.origin ?? EXTENSION_ORIGIN;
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
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            /* keep raw text */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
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

async function deliverGeminiPrimeInput(options: {
  sessionId?: string | null;
  conversationId?: string;
  tab?: number;
  documentId?: string;
  navigationEpoch?: number;
} = {}) {
  const input = await import('../src/main/session/input.js');
  const id = randomUUID();
  const claimSource = {
    tab: options.tab ?? 61,
    documentId: options.documentId ?? 'g3-prime-doc',
    navigationEpoch: 0
  };
  const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
  const conversationId = options.conversationId ?? randomUUID().replaceAll('-', '').slice(0, 16);
  const target = options.sessionId ? conversationId : null;
  await input.enqueueInput({
    id,
    sessionId: options.sessionId ?? null,
    provider: 'gemini',
    text: 'Run G3 batch check',
    mode: 'auto',
    dueAt: Date.now(),
    model: null,
    reasoningEffort: null
  });
  const claimed = await bridgeRequest('POST', '/input/claim', {
    body: {
      id,
      owner,
      conversationId: target,
      requiresAuthorization: true,
      provider: 'gemini',
      source: claimSource
    }
  });
  expect(claimed.body.input).toMatchObject({ id, owner });
  expect(
    (await bridgeRequest('POST', '/input/claim', {
      body: { id, owner, conversationId: target, authorize: true }
    })).body
  ).toEqual({ ok: true });
  const source = { ...claimSource, navigationEpoch: options.navigationEpoch ?? 1 };
  const ack = await bridgeRequest('POST', '/input/ack', {
    browser: GEMINI_BROWSER,
    body: {
      id,
      owner,
      conversationId,
      messageId: `prime-user-${id.slice(0, 8)}`,
      provider: 'gemini',
      source
    }
  });
  expect(ack.body).toEqual({ ok: true, geminiPrime: true });
  return { id, owner, conversationId, source };
}

async function openGeminiWorker(index: number, parentConversation: string) {
  const source = { tab: 80 + index, documentId: `g3-worker-doc-${index}`, navigationEpoch: 0 };
  const client = `gemini-worker-${index}`;
  await vi.waitFor(() => expect(opened.length).toBeGreaterThan(index), { timeout: 10_000 });
  const commandId = new URL(opened[index]!).searchParams.get('clf')!;
  const redeemed = await bridgeRequest('POST', '/commands/redeem', {
    browser: GEMINI_BROWSER,
    body: { id: commandId, client, provider: 'gemini', source, geminiWorkerIntent: true }
  });
  expect(redeemed.status).toBe(200);
  expect(
    await bridgeRequest('POST', '/commands/step', {
      browser: GEMINI_BROWSER,
      body: { id: commandId, client, source, step: 'gemini-worker-send-intent' }
    })
  ).toMatchObject({ status: 200, body: { authorized: true } });
  const conversationId = randomUUID().replaceAll('-', '').slice(0, 16);
  const ack = await bridgeRequest('POST', '/commands/ack', {
    browser: GEMINI_BROWSER,
    body: { id: commandId, client, provider: 'gemini', source, conversationId, status: 'sent' }
  });
  expect(ack).toMatchObject({ status: 200, body: { committed: true } });
  await createSession({ conversationId, provider: 'gemini' });
  return { conversationId, commandId, source, client, parentConversation };
}

async function startLiveMcp(initialCtx?: Partial<ToolContext>): Promise<{
  endpoint: McpEndpoint;
  ctx: ToolContext;
  stop: () => Promise<void>;
}> {
  const cfg = getConfig();
  const ctx: ToolContext = {
    roots: [{ name: 'workspace', path: workspaceDir }],
    caps: cfg.capabilities,
    readOnly: cfg.readOnly,
    sessionTools: cfg.sessions.record,
    agentTools: cfg.multiAgent.enabled,
    ...initialCtx
  };
  const endpoint = await startMcpServer(() => ctx);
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

async function mcpRpc(
  endpointUrl: string,
  method: string,
  params: object,
  headers: Record<string, string> = {}
): Promise<any> {
  const response = await fetch(endpointUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params })
  });
  const raw = await response.text();
  return JSON.parse(raw.startsWith('{') ? raw : [...raw.matchAll(/^data: (.+)$/gm)].at(-1)![1]!);
}

beforeAll(async () => {
  priorStaging = process.env.COS_GEMINI_STAGING;
  process.env.COS_GEMINI_STAGING = '1';
  dir = await makeTempDir('gf-g3-bridge-');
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
    ui: { ...baseConfig.ui, autoContinue: false, newChatProvider: 'gemini', geminiCodeMode: false },
    multiAgent: { ...baseConfig.multiAgent, enabled: true, allowUnattributedCalls: true }
  };
  await saveConfig(suiteConfig);
  const port = await startBridge();
  expect(port).not.toBeNull();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (priorStaging === undefined) delete process.env.COS_GEMINI_STAGING;
  else process.env.COS_GEMINI_STAGING = priorStaging;
  await stopBridge();
  await flushDurable();
  resetSessionStoreForTests();
  resetDurableForTests();
  await removeTempDir(dir);
});

beforeEach(async () => {
  await saveConfig(suiteConfig);
  resetSwarm();
  resetBridgeForTests();
  resetBlockedChatsForTests();
  resetContinuationsForTests();
  resetRecorderForTests();
  opened.length = 0;
  setBrowserOpener(async (url) => {
    opened.push(url);
  });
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
  resetContinuationsForTests();
  const input = await import('../src/main/session/input.js');
  input.resetInputForTests();
  await writeDurableNow('session-input', []);
  publishBridgeMcpEndpoint(null);
});

describe('G3 Gemini Prime QuickJS read-only code mode', () => {
  it('persists ui.geminiCodeMode off by default and gates Gemini Prime prompt instructions cleanly', async () => {
    const fresh = defaultConfig();
    expect(fresh.ui.geminiCodeMode).toBe(false);
    const { geminiCodeMode: _removed, ...legacyUi } = fresh.ui;
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ ...fresh, ui: legacyUi }), 'utf8');
    expect((await loadConfig()).ui.geminiCodeMode).toBe(false);
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ ...fresh, ui: { ...fresh.ui, geminiCodeMode: 'true' } }), 'utf8');
    expect((await loadConfig()).ui.geminiCodeMode).toBe(false);
    await saveConfig({ ...fresh, ui: { ...fresh.ui, geminiCodeMode: true } });
    expect((await loadConfig()).ui.geminiCodeMode).toBe(true);

    // Without codeMode, output is 100% byte-identical to R10/G2.
    const baseline = geminiPrimeCoreInstructions({ capabilities: ALL_CAPS, multiAgentEnabled: true, contextMode: true });
    expect(geminiPrimeCoreInstructions({ capabilities: ALL_CAPS, multiAgentEnabled: true, contextMode: true, codeMode: false })).toBe(baseline);
    expect(geminiPrimeCoreTools(ALL_CAPS, true, true, false)).not.toContain('exec');

    // Requires at least one read-only batch tool; edit-only omits exec even when codeMode=true.
    expect(geminiPrimeCoreTools(capsOf(['edit', 'command']), true, false, true)).not.toContain('exec');
    expect(geminiPrimeCoreTools(capsOf(['search']), false, false, true)).toEqual(['find', 'update_plan', 'exec']);

    const enabled = geminiPrimeCoreInstructions({ capabilities: ALL_CAPS, multiAgentEnabled: true, contextMode: true, codeMode: true });
    expect(enabled).toContain('exec');
    expect(enabled).toContain('Promise.all');
    expect(enabled).toContain('keep single-file reads and `apply_patch`/`exec_command`/`update_plan`/`agents` direct');

    // prepareSessionPrompt threads config.ui.geminiCodeMode into Gemini Prime openings only.
    await saveConfig({ ...suiteConfig, ui: { ...suiteConfig.ui, geminiCodeMode: true } });
    const primePrompt = await prepareSessionPrompt('Read 4 files', { provider: 'gemini' });
    expect(primePrompt).toContain('Code Mode (exec):');
    const gptPrompt = await prepareSessionPrompt('Read 4 files', { provider: 'chatgpt' });
    expect(gptPrompt).not.toContain('Code Mode (exec):');
  });

  it('rewrites /mcp-bridge/tools exec declaration to read-only batching metadata for Gemini Prime only when enabled', async () => {
    await pair();
    const mcp = await startLiveMcp();
    try {
      const prime = await deliverGeminiPrimeInput();
      const scope = { scope: 'prime', conversationId: prime.conversationId, agentCommandId: prime.id, source: prime.source };

      const offCatalog = await bridgeRequest('POST', '/mcp-bridge/tools?surface=core', { browser: GEMINI_BROWSER, body: scope });
      expect(offCatalog.status).toBe(200);
      expect(offCatalog.body.tools.map((tool: any) => tool.name)).not.toContain('exec');

      // Direct call to core.exec while geminiCodeMode=false is rejected.
      const deniedOff = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'exec-when-off',
          conversationId: prime.conversationId,
          provider: 'gemini',
          agentCommandId: prime.id,
          source: prime.source,
          surface: 'core',
          name: 'exec',
          arguments: { code: 'text("nope")' }
        }
      });
      expect(deniedOff).toMatchObject({ status: 403, body: { error: 'gemini_prime_tool_disabled' } });

      await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiCodeMode: true } });
      const onCatalog = await bridgeRequest('POST', '/mcp-bridge/tools?surface=core', { browser: GEMINI_BROWSER, body: scope });
      expect(onCatalog.status).toBe(200);
      const execTool = onCatalog.body.tools.find((tool: any) => tool.name === 'exec');
      expect(execTool).toBeTruthy();
      expect(execTool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      });
      for (const allowed of ['read', 'view_image', 'find', 'read_session_document', 'inspect_session_document']) {
        expect(execTool.description).toContain(allowed);
      }
      expect(execTool.description).toContain('64k source, 32 MiB JS memory, 2s CPU, 60s total, 32 calls, 8 concurrent, 40k text bytes');
      for (const forbidden of ['apply_patch', 'exec_command', 'write_stdin', 'ask_user_to_run', 'update_plan', 'agents', 'sky', 'browser_tabs']) {
        expect(execTool.description).not.toContain(forbidden);
      }
    } finally {
      await mcp.stop();
    }
  });

  it('executes a 4-read batch in 1 /mcp-bridge/call turn with child records, single outer token accounting, and outer retry idempotency', async () => {
    await pair();
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiCodeMode: true, secretsShield: true } });
    for (const [index, body] of ['ONE_ALPHA', 'TWO_BETA', 'THREE_GAMMA', 'FOUR_DELTA sk-' + 'a'.repeat(40)].entries()) {
      await fs.writeFile(path.join(workspaceDir, `f${index + 1}.txt`), body, 'utf8');
    }
    const mcp = await startLiveMcp();
    const readSpy = vi.spyOn(readBackend, 'readTextFile');
    try {
      const prime = await deliverGeminiPrimeInput();
      const session = await findSessionByConversation(prime.conversationId, { requireUnique: true });
      expect(session).toBeTruthy();

      const code = `
        const files = ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt'];
        const res = await Promise.all(files.map(f => tools.read({ paths: ['/workspace/' + f] })));
        const reversed = res[3].content[0].text.split('').reverse().join('');
        text(JSON.stringify({
          count: res.length,
          texts: res.map(r => r.content[0].text.split('\\n').find(l => l.startsWith('1\\t'))),
          reversed
        }));
      `;
      const callBody = {
        callId: 'g3-batch-4',
        conversationId: prime.conversationId,
        provider: 'gemini',
        agentCommandId: prime.id,
        source: prime.source,
        surface: 'core',
        name: 'exec',
        arguments: { code }
      };
      const first = await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: callBody });
      expect(first.status).toBe(200);
      expect(first.body.ok).toBe(true);
      const parsed = JSON.parse(first.body.content[0].text);
      expect(parsed.count).toBe(4);
      expect(parsed.texts[0]).toContain('ONE_ALPHA');
      expect(parsed.texts[1]).toContain('TWO_BETA');
      expect(parsed.texts[2]).toContain('THREE_GAMMA');
      // Secrets Shield runs on child read BEFORE QuickJS sees it, so even reversing in JS cannot leak sk-aaaa...
      expect(parsed.texts[3]).not.toContain('sk-' + 'a'.repeat(40));
      expect(parsed.reversed).not.toContain('a'.repeat(40) + '-ks');
      expect(readSpy).toHaveBeenCalledTimes(4);

      const events = (await readEvents(session!.id)).filter((event) => event.kind === 'tool_call');
      expect(events.filter((e) => e.call.tool === 'read' && e.call.nested === true)).toHaveLength(4);
      const outer = events.find((e) => e.call.tool === 'exec');
      expect(outer).toBeTruthy();
      expect(outer!.call.nested).toBeUndefined();
      expect(eventTokens(outer!)).toBeGreaterThan(0);
      for (const child of events.filter((e) => e.call.nested === true)) {
        expect(eventTokens(child)).toBe(0);
      }

      // Outer retry idempotency: exact replay returns stored result with 0 child re-executions.
      const replay = await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: callBody });
      expect(replay).toMatchObject({ status: 200, body: first.body });
      expect(readSpy).toHaveBeenCalledTimes(4);
      const eventsAfter = (await readEvents(session!.id)).filter((event) => event.kind === 'tool_call');
      expect(eventsAfter).toHaveLength(events.length);

      // Same callId with modified code conflicts cleanly without running QuickJS.
      const conflict = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...callBody, arguments: { code: 'text("mutated")' } }
      });
      expect(conflict).toMatchObject({ status: 409, body: { error: 'call_id_conflict' } });
      expect(readSpy).toHaveBeenCalledTimes(4);
    } finally {
      await mcp.stop();
    }
  });

  it('excludes forbidden write/command/plan/agents/exec/desktop tools from ALL_TOOLS and refuses direct invocation', async () => {
    await pair();
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiCodeMode: true } });
    const mcp = await startLiveMcp();
    try {
      const prime = await deliverGeminiPrimeInput();
      const probe = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'g3-forbidden-probe',
          conversationId: prime.conversationId,
          provider: 'gemini',
          agentCommandId: prime.id,
          source: prime.source,
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const names = ALL_TOOLS.map(t => t.name);
              const probe = {};
              const calls = {
                apply_patch: async () => tools.apply_patch({}),
                exec_command: async () => tools.exec_command({}),
                write_stdin: async () => tools.write_stdin({}),
                ask_user_to_run: async () => tools.ask_user_to_run({}),
                update_plan: async () => tools.update_plan({}),
                agents: async () => tools.agents({}),
                session_finish: async () => tools.session_finish({}),
                exec: async () => tools.exec({}),
                browser_tabs: async () => tools.browser_tabs({})
              };
              for (const fn of Object.keys(calls)) {
                let err = null;
                try { await calls[fn](); } catch (e) { err = String(e); }
                probe[fn] = { type: typeof tools[fn], err };
              }
              text(JSON.stringify({
                names,
                globals: [typeof process, typeof require, typeof fetch, typeof console],
                probe
              }));
            `
          }
        }
      });
      expect(probe.status).toBe(200);
      expect(probe.body.ok).toBe(true);
      const parsed = JSON.parse(probe.body.content[0].text);
      for (const name of parsed.names as string[]) {
        expect(GEMINI_PRIME_EXEC_READONLY_TOOLS.has(name)).toBe(true);
      }
      // Arm A (v12): `find` stays available inside Gemini Prime read-only `exec` whenever `search` is enabled,
      // even when top-level `find` is omitted because shell `exec_command` is on.
      expect(parsed.names).toEqual(['read', 'view_image', 'read_session_document', 'find']);
      expect(parsed.globals).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
      for (const fn of ['apply_patch', 'exec_command', 'write_stdin', 'ask_user_to_run', 'update_plan', 'agents', 'session_finish', 'exec', 'browser_tabs']) {
        expect(parsed.probe[fn].type).toBe('undefined');
        expect(parsed.probe[fn].err).toContain('not a function');
      }
      // Verify unknownToolNote notes the restricted tools cleanly.
      const combinedText = probe.body.content.map((c: any) => c.text).join('\n');
      expect(combinedText).toContain('UNKNOWN_TOOL_NAMES');
    } finally {
      await mcp.stop();
    }
  });

  it('refuses Gemini Worker core.exec even when geminiWorkerWrites=true and geminiCodeMode=true', async () => {
    await pair();
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, geminiCodeMode: true },
      multiAgent: { ...getConfig().multiAgent, enabled: true, geminiWorkerWrites: true }
    });
    const parent = randomUUID().replaceAll('-', '').slice(0, 16);
    await createSession({ conversationId: parent });
    spawn({
      workers: [{ task: 'Audit cleanly', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }],
      caller: { conversationId: parent }
    });
    const worker = await openGeminiWorker(0, parent);
    const mcp = await startLiveMcp();
    try {
      const workerCatalog = await bridgeRequest('GET', '/mcp-bridge/tools?surface=core', { browser: GEMINI_BROWSER });
      expect(workerCatalog.status).toBe(200);
      expect(workerCatalog.body.tools.map((t: any) => t.name)).not.toContain('exec');

      const denied = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'worker-exec-denied',
          conversationId: worker.conversationId,
          provider: 'gemini',
          agentCommandId: worker.commandId,
          source: worker.source,
          surface: 'core',
          name: 'exec',
          arguments: { code: 'text("forbidden")' }
        }
      });
      expect(denied).toMatchObject({ status: 403, body: { error: 'gemini_reviewer_read_only' } });
    } finally {
      await mcp.stop();
    }
  });

  it('revokes subsequent children mid-script on geminiCodeMode OFF, capability revoke, and Stop while preserving already-completed sibling results', async () => {
    await pair();
    await fs.writeFile(path.join(workspaceDir, 'a.txt'), 'FIRST_COMPLETED', 'utf8');
    await fs.writeFile(path.join(workspaceDir, 'b.txt'), 'SHOULD_NOT_READ', 'utf8');
    await fs.writeFile(path.join(workspaceDir, 'c.txt'), 'ALSO_BLOCKED', 'utf8');
    const mcp = await startLiveMcp();
    try {
      for (const scenario of ['codeModeOff', 'capRevoked', 'chatStopped'] as const) {
        await saveConfig({
          ...suiteConfig,
          capabilities: { ...ALL_CAPS },
          ui: { ...suiteConfig.ui, geminiCodeMode: true, geminiContextMode: false }
        });
        mcp.ctx.caps = getConfig().capabilities;
        resetBlockedChatsForTests();

        const prime = await deliverGeminiPrimeInput({
          documentId: `g3-revoke-${scenario}`,
          tab: scenario === 'codeModeOff' ? 62 : scenario === 'capRevoked' ? 63 : 64
        });
        const originalRead = readBackend.readTextFile;
        const readSpy = vi.spyOn(readBackend, 'readTextFile').mockImplementationOnce(async (...args) => {
          const out = await originalRead(...args);
          if (scenario === 'codeModeOff') {
            await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiCodeMode: false } });
          } else if (scenario === 'capRevoked') {
            await saveConfig({
              ...getConfig(),
              capabilities: { ...getConfig().capabilities, read: false, browse: false, metadata: false }
            });
            mcp.ctx.caps = getConfig().capabilities;
          } else {
            setChatBlocked(prime.conversationId, true);
          }
          return out;
        });

        const res = await bridgeRequest('POST', '/mcp-bridge/call', {
          browser: GEMINI_BROWSER,
          body: {
            callId: `g3-mid-${scenario}`,
            conversationId: prime.conversationId,
            provider: 'gemini',
            agentCommandId: prime.id,
            source: prime.source,
            surface: 'core',
            name: 'exec',
            arguments: {
              code: `
                const r1 = await tools.read({ paths: ['/workspace/a.txt'] });
                const r2 = await tools.read({ paths: ['/workspace/b.txt'] });
                const r3 = await tools.read({ paths: ['/workspace/c.txt'] });
                text(JSON.stringify({ r1, r2, r3 }));
              `
            }
          }
        });
        expect(res.status, scenario).toBe(200);
        expect(res.body.ok, scenario).toBe(true);
        const parsed = JSON.parse(res.body.content[0].text);
        expect(parsed.r1.isError).not.toBe(true);
        expect(parsed.r1.content[0].text).toContain('FIRST_COMPLETED');
        expect(parsed.r2.isError).toBe(true);
        expect(parsed.r2.content[0].text).toContain('GEMINI_PRIME_EXEC_CHILD_REVOKED');
        expect(parsed.r3.isError).toBe(true);
        expect(parsed.r3.content[0].text).toContain('GEMINI_PRIME_EXEC_CHILD_REVOKED');
        expect(JSON.stringify(parsed)).not.toContain('SHOULD_NOT_READ');
        expect(JSON.stringify(parsed)).not.toContain('ALSO_BLOCKED');
        expect(readSpy).toHaveBeenCalledTimes(1);
        vi.restoreAllMocks();
      }

      // Also verify Promise.all sibling preservation when revocation occurs mid-batch.
      await saveConfig({
        ...suiteConfig,
        capabilities: { ...ALL_CAPS },
        ui: { ...suiteConfig.ui, geminiCodeMode: true, geminiContextMode: false }
      });
      mcp.ctx.caps = getConfig().capabilities;
      resetBlockedChatsForTests();
      const parallelPrime = await deliverGeminiPrimeInput({ documentId: 'g3-revoke-parallel', tab: 69 });
      const origRead = readBackend.readTextFile;
      let callsSeen = 0;
      const parallelSpy = vi.spyOn(readBackend, 'readTextFile').mockImplementation(async (...args) => {
        const out = await origRead(...args);
        if (++callsSeen === 1) {
          await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiCodeMode: false } });
        }
        return out;
      });
      const parallelRes = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'g3-mid-parallel-promise-all',
          conversationId: parallelPrime.conversationId,
          provider: 'gemini',
          agentCommandId: parallelPrime.id,
          source: parallelPrime.source,
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const p1 = tools.read({ paths: ['/workspace/a.txt'] });
              const p2 = p1.then(() => tools.read({ paths: ['/workspace/b.txt'] }));
              const p3 = p1.then(() => tools.read({ paths: ['/workspace/c.txt'] }));
              const batch = await Promise.all([p1, p2, p3]);
              text(JSON.stringify({
                firstOk: !batch[0].isError && batch[0].content[0].text.includes('FIRST_COMPLETED'),
                tailErrors: batch.slice(1).map(r => ({ isError: r.isError, text: r.content[0].text }))
              }));
            `
          }
        }
      });
      expect(parallelRes.status).toBe(200);
      const parallelOut = JSON.parse(parallelRes.body.content[0].text);
      expect(parallelOut.firstOk).toBe(true);
      expect(parallelOut.tailErrors).toHaveLength(2);
      for (const tail of parallelOut.tailErrors) {
        expect(tail.isError).toBe(true);
        expect(tail.text).toContain('GEMINI_PRIME_EXEC_CHILD_REVOKED');
      }
      expect(JSON.stringify(parallelOut)).not.toContain('SHOULD_NOT_READ');
      expect(JSON.stringify(parallelOut)).not.toContain('ALSO_BLOCKED');
      expect(parallelSpy).toHaveBeenCalledTimes(1);
    } finally {
      await mcp.stop();
    }
  });

  it('revokes subsequent children mid-script on navigationEpoch change while preserving completed sibling events in session history', async () => {
    await pair();
    await saveConfig({ ...suiteConfig, ui: { ...suiteConfig.ui, geminiCodeMode: true, geminiContextMode: false } });
    await fs.writeFile(path.join(workspaceDir, 'ep1.txt'), 'EPOCH1_OK', 'utf8');
    await fs.writeFile(path.join(workspaceDir, 'ep2.txt'), 'EPOCH2_BLOCKED', 'utf8');
    const mcp = await startLiveMcp();
    try {
      const prime = await deliverGeminiPrimeInput({ documentId: 'g3-epoch-doc', tab: 65 });
      const session = await findSessionByConversation(prime.conversationId, { requireUnique: true });
      expect(session).toBeTruthy();
      await observeSessionModel(session!.id, prime.conversationId, 'gemini-flagship', Date.now());
      await bridgeRequest('POST', '/events', {
        browser: GEMINI_BROWSER,
        body: {
          provider: 'gemini',
          conversationId: prime.conversationId,
          events: [{ kind: 'turn_start', time: Date.now(), turnId: 'g3-epoch-turn-1' }]
        }
      });

      const originalRead = readBackend.readTextFile;
      const readSpy = vi.spyOn(readBackend, 'readTextFile').mockImplementationOnce(async (...args) => {
        const out = await originalRead(...args);
        // Mint a newer directTurn send lease on navigationEpoch 2 for the same conversation mid-script.
        await deliverGeminiPrimeInput({
          sessionId: session!.id,
          conversationId: prime.conversationId,
          documentId: 'g3-epoch-doc',
          tab: 65,
          navigationEpoch: 2
        });
        return out;
      });

      const res = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          callId: 'g3-epoch-mid',
          conversationId: prime.conversationId,
          provider: 'gemini',
          agentCommandId: prime.id,
          source: prime.source,
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const r1 = await tools.read({ paths: ['/workspace/ep1.txt'] });
              const r2 = await tools.read({ paths: ['/workspace/ep2.txt'] });
              text(JSON.stringify({ r1, r2 }));
            `
          }
        }
      });
      // Outer stale epoch document lease is fenced at HTTP boundary, while sibling #1 completed and sibling #2 was prevented.
      expect(res).toMatchObject({ status: 409, body: { error: 'invalid_gemini_document_lease' } });
      expect(readSpy).toHaveBeenCalledTimes(1);

      const events = (await readEvents(session!.id)).filter((e) => e.kind === 'tool_call');
      const childReads = events.filter((e) => e.call.tool === 'read');
      expect(childReads).toHaveLength(1);
      expect(JSON.stringify(childReads[0])).toContain('EPOCH1_OK');
      const outerExec = events.find((e) => e.call.tool === 'exec');
      expect(outerExec).toBeTruthy();
      expect(JSON.stringify(outerExec)).toContain('EPOCH1_OK');
      expect(JSON.stringify(outerExec)).toContain('GEMINI_PRIME_EXEC_CHILD_REVOKED');
      expect(JSON.stringify(events)).not.toContain('EPOCH2_BLOCKED');
    } finally {
      await mcp.stop();
    }
  });

  it('enforces G2 Context Mode read_session_document & inspect_session_document checks and 40k text byte cap inside core.exec', async () => {
    await pair();
    const projectPath = path.join(workspaceDir, 'g2-g3-proj');
    const otherPath = path.join(workspaceDir, 'g2-g3-other');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.mkdir(otherPath, { recursive: true });
    await saveConfig({
      ...suiteConfig,
      ui: { ...suiteConfig.ui, geminiContextMode: true, geminiCodeMode: true, secretsShield: true }
    });
    const proj = await addProject(projectPath);
    const other = await addProject(otherPath);
    const conversationId = randomUUID().replaceAll('-', '').slice(0, 16);
    const session = await createSession({ conversationId, provider: 'gemini' });
    await assignSessionProject(session.id, proj.id);

    const logBody = 'G3_LOG_START\n' + 'normal filler line 0123456789\n'.repeat(380) + 'TARGET_NEEDLE_42\n' + 'trailing output\n'.repeat(120);
    await fs.writeFile(path.join(projectPath, 'app.log'), logBody, 'utf8');
    await fs.writeFile(path.join(projectPath, 'big.txt'), 'Z'.repeat(60_000), 'utf8');

    const mcp = await startLiveMcp();
    try {
      const prime = await deliverGeminiPrimeInput({ sessionId: session.id, conversationId, tab: 66, documentId: 'g3-g2-doc' });
      const authority = {
        conversationId,
        provider: 'gemini',
        agentCommandId: prime.id,
        source: prime.source
      };

      const logRead = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g2-origin-log',
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/workspace/g2-g3-proj/app.log'] }
        }
      });
      expect(logRead.status).toBe(200);
      const attachmentId = JSON.parse(logRead.body.content[0].text).attachmentId as string;
      expect(attachmentId).toMatch(/^[0-9a-f-]{36}$/i);

      const batchInspect = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-g2-batch',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const [searched, chunk] = await Promise.all([
                tools.inspect_session_document({ attachment_id: ${JSON.stringify(attachmentId)}, mode: 'search', queries: ['TARGET_NEEDLE_42'] }),
                tools.read_session_document({ attachment_id: ${JSON.stringify(attachmentId)}, offset: 0 })
              ]);
              text(JSON.stringify({ searched, chunk }));
            `
          }
        }
      });
      expect(batchInspect.status).toBe(200);
      const out = JSON.parse(batchInspect.body.content[0].text);
      expect(out.searched.isError).not.toBe(true);
      expect(out.searched.content[0].text).toContain('TARGET_NEEDLE_42');
      expect(out.chunk.isError).not.toBe(true);
      expect(out.chunk.content[0].text).toContain('G3_LOG_START');

      // Direct 40,000 UTF-8 byte cap in core.exec when reading large files.
      const capped = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-g2-40k-cap',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `const r = await tools.read({ paths: ['/workspace/g2-g3-proj/big.txt'] }); text(r.content[0].text);`
          }
        }
      });
      expect(capped.status).toBe(200);
      expect(capped.body.isError).toBe(true);
      expect(capped.body.content[0].text).toContain('CODE_MODE_OUTPUT_LIMIT');
      expect(Buffer.byteLength(capped.body.content[1].text, 'utf8')).toBeLessThanOrEqual(40_000);

      // Moving the session project revokes nested read_session_document / inspect_session_document inside exec.
      await moveSessionProject(session.id, other.id);
      const movedDeny = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-g2-moved-deny',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const r = await tools.read_session_document({ attachment_id: ${JSON.stringify(attachmentId)}, offset: 0 });
              text(JSON.stringify(r));
            `
          }
        }
      });
      expect(movedDeny.status).toBe(200);
      const deniedPayload = JSON.parse(movedDeny.body.content[0].text);
      expect(deniedPayload.isError).toBe(true);
      expect(deniedPayload.content[0].text).toContain('GEMINI_PRIME_EXEC_CHILD_REVOKED');

      // Moving back is still refused; toggling project Secrets Shield OFF revokes archived G2 reads too.
      await moveSessionProject(session.id, proj.id);
      await setProjectSecretsShieldOff(proj.id, true);
      const shieldDeny = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-g2-shield-deny',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const r = await tools.inspect_session_document({ attachment_id: ${JSON.stringify(attachmentId)}, mode: 'outline' });
              text(JSON.stringify(r));
            `
          }
        }
      });
      expect(shieldDeny.status).toBe(200);
      expect(JSON.parse(shieldDeny.body.content[0].text).content[0].text).toContain('GEMINI_PRIME_EXEC_CHILD_REVOKED');
    } finally {
      await mcp.stop();
    }
  });

  it('allows tools.find batching when command is off and rejects oversized/invalid base64 payloads', async () => {
    await pair();
    await saveConfig({
      ...suiteConfig,
      capabilities: { ...ALL_CAPS, command: false },
      ui: { ...suiteConfig.ui, geminiCodeMode: true }
    });
    await fs.writeFile(path.join(workspaceDir, 'needle-a.ts'), 'export const alphaNeedle = 1;\n', 'utf8');
    await fs.writeFile(path.join(workspaceDir, 'needle-b.ts'), 'export const betaNeedle = 2;\n', 'utf8');
    const mcp = await startLiveMcp();
    try {
      const prime = await deliverGeminiPrimeInput({ documentId: 'g3-find-doc', tab: 68 });
      const authority = {
        conversationId: prime.conversationId,
        provider: 'gemini',
        agentCommandId: prime.id,
        source: prime.source
      };
      const found = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-find-batch',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const [a, b] = await Promise.all([
                tools.find({ query: 'alphaNeedle', mode: 'content', path: '/workspace' }),
                tools.find({ query: 'betaNeedle', mode: 'content', path: '/workspace' })
              ]);
              text(JSON.stringify({ a: a.content[0].text, b: b.content[0].text }));
            `
          }
        }
      });
      expect(found.status).toBe(200);
      const parsed = JSON.parse(found.body.content[0].text);
      expect(parsed.a).toContain('needle-a.ts');
      expect(parsed.b).toContain('needle-b.ts');

      // Oversized base64 string > 12 MiB view_image cap fails validation cleanly.
      const huge = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-oversized-img',
          surface: 'core',
          name: 'exec',
          arguments: { code: `image('data:image/png;base64,' + 'A'.repeat(17_000_000));` }
        }
      });
      expect(huge.status).toBe(200);
      expect(huge.body.isError).toBe(true);
      expect(huge.body.content[0].text).toContain('CODE_MODE_OUTPUT_LIMIT');
    } finally {
      await mcp.stop();
    }
  });

  it('suppresses image base64, rejects invalid/oversized image payloads, and preserves ChatGPT connector exec unchanged', async () => {
    await pair();
    await saveConfig({ ...suiteConfig, ui: { ...suiteConfig.ui, geminiCodeMode: true } });
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).png().toBuffer();
    await fs.writeFile(path.join(workspaceDir, 'pixel.png'), png);
    await fs.writeFile(path.join(workspaceDir, 'raw.bin'), Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x89]));
    const mcp = await startLiveMcp();
    try {
      const prime = await deliverGeminiPrimeInput({ documentId: 'g3-media-doc', tab: 67 });
      const authority = {
        conversationId: prime.conversationId,
        provider: 'gemini',
        agentCommandId: prime.id,
        source: prime.source
      };

      // Valid image emitted via image(...) is suppressed cleanly on Gemini wire response without base64 pixels.
      const imgBatch = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-image-suppress',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const [img, bin] = await Promise.all([
                tools.view_image({ path: '/workspace/pixel.png' }),
                tools.read({ paths: ['/workspace/raw.bin'] })
              ]);
              image(img.content[0]);
              text(bin.content[0].text);
            `
          }
        }
      });
      expect(imgBatch.status).toBe(200);
      const imgWire = JSON.stringify(imgBatch.body);
      expect(imgWire).toContain('Image omitted from text cos-mcp-result');
      expect(imgWire).not.toContain(png.toString('base64'));
      expect(imgWire).toContain('binary: true');

      // Invalid image payload inside QuickJS is rejected with CODE_MODE_OUTPUT_INVALID.
      const badImg = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-invalid-image',
          surface: 'core',
          name: 'exec',
          arguments: { code: `image('data:image/png;base64,YWJj');` }
        }
      });
      expect(badImg.status).toBe(200);
      expect(badImg.body.isError).toBe(true);
      expect(badImg.body.content[0].text).toContain('CODE_MODE_OUTPUT_INVALID');

      // Spoofed direct local-bridge call to MCP endpoint without an active policy guard fails closed.
      const unguarded = await mcpRpc(
        mcp.endpoint.urls.core,
        'tools/call',
        { name: 'exec', arguments: { code: 'text("bypass")' } },
        { ...localBridgeHeaders(), 'x-request-id': 'cosmcp_' + '0'.repeat(64) }
      );
      expect(unguarded.result.isError).toBe(true);
      expect(unguarded.result.content[0].text).toContain('GEMINI_PRIME_EXEC_GUARD_REQUIRED');

      // ChatGPT connector `exec` remains 100% unchanged: ALL_TOOLS includes apply_patch/exec_command/update_plan and can patch.
      const gptRes = await mcpRpc(
        mcp.endpoint.urls.core,
        'tools/call',
        {
          name: 'exec',
          arguments: {
            code: `
              const patch = "*** Begin Patch\\n*** Add File: /workspace/gpt-ok.txt\\n+gpt-unchanged\\n*** End Patch";
              const r = await tools.apply_patch({ patch });
              text(JSON.stringify({ hasExecCmd: ALL_TOOLS.some(t => t.name === 'exec_command'), patched: !r.isError }));
            `
          }
        },
        {}
      );
      expect(gptRes.result.isError).not.toBe(true);
      expect(JSON.parse(gptRes.result.content[0].text)).toEqual({ hasExecCmd: true, patched: true });
      expect(await fs.readFile(path.join(workspaceDir, 'gpt-ok.txt'), 'utf8')).toBe('gpt-unchanged\n');

      // Ambiguous persisted 'admitted' ledger entry recovers as call_outcome_unknown without re-running QuickJS.
      let upstreamAttempts = 0;
      const dropServer = http.createServer((_req, res) => {
        upstreamAttempts += 1;
        res.destroy();
      });
      await new Promise<void>((resolve) => dropServer.listen(0, '127.0.0.1', resolve));
      const dropAddr = dropServer.address();
      if (!dropAddr || typeof dropAddr === 'string') throw new Error('dropServer failed');
      publishBridgeMcpEndpoint({ core: `http://127.0.0.1:${dropAddr.port}/mcp/core/drop-token` });
      try {
        const admittedCall = {
          ...authority,
          callId: 'g3-admitted-crash',
          surface: 'core',
          name: 'exec',
          arguments: { code: 'text("never-replay")' }
        };
        const firstAttempt = await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: admittedCall });
        expect(firstAttempt.status).toBe(503);
        expect(upstreamAttempts).toBe(1);

        resetBridgeForTests();
        publishBridgeMcpEndpoint(mcp.endpoint.urls);
        await bridgeRequest('POST', '/input/ack', {
          browser: GEMINI_BROWSER,
          body: {
            id: prime.id,
            owner: prime.owner,
            conversationId: prime.conversationId,
            messageId: `prime-user-${prime.id.slice(0, 8)}`,
            provider: 'gemini',
            source: prime.source
          }
        });
        const readSpy = vi.spyOn(readBackend, 'readTextFile');
        const crashedRetry = await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: admittedCall });
        expect(crashedRetry).toMatchObject({ status: 409, body: { error: 'call_outcome_unknown', callId: admittedCall.callId } });
        expect(upstreamAttempts).toBe(1);
        expect(readSpy).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>((resolve) => dropServer.close(() => resolve()));
      }
    } finally {
      await mcp.stop();
    }
  });

  it('G2+G3 combined mode preserves completed siblings, cached retries, and >10k exec overflow on geminiCodeMode=false while strictly revoking real capability/policy/stop/compaction/epoch changes', async () => {
    await pair();
    const projectPath = path.join(workspaceDir, 'g2-g3-combined-proj');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.writeFile(path.join(projectPath, 's1.txt'), 'G2G3_FIRST_OK', 'utf8');
    await fs.writeFile(path.join(projectPath, 's2.txt'), 'G2G3_SECOND_BLOCKED', 'utf8');
    const bigCombined = 'G2G3_OVERFLOW_HEAD\n' + 'combined-line-payload-0123456789\n'.repeat(420) + 'G2G3_OVERFLOW_TAIL';
    await fs.writeFile(path.join(projectPath, 'big-combined.txt'), bigCombined, 'utf8');

    await saveConfig({
      ...suiteConfig,
      capabilities: { ...ALL_CAPS },
      ui: { ...suiteConfig.ui, geminiContextMode: true, geminiCodeMode: true, secretsShield: true }
    });
    const proj = await addProject(projectPath);
    const conversationId = randomUUID().replaceAll('-', '').slice(0, 16);
    const session = await createSession({ conversationId, provider: 'gemini' });
    await assignSessionProject(session.id, proj.id);

    const mcp = await startLiveMcp();
    try {
      const prime = await deliverGeminiPrimeInput({ sessionId: session.id, conversationId, tab: 71, documentId: 'g2-g3-combined-doc' });
      const authority = {
        conversationId,
        provider: 'gemini',
        agentCommandId: prime.id,
        source: prime.source
      };

      // (a) + (b): Mid-script geminiCodeMode=false keeps Child 1 (200 OK), blocks Child 2, allows context-delivery + cached retry, blocks NEW exec.
      const origRead = readBackend.readTextFile;
      let readCalls = 0;
      const readSpy = vi.spyOn(readBackend, 'readTextFile').mockImplementation(async (...args) => {
        const out = await origRead(...args);
        if (++readCalls === 1) {
          await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiCodeMode: false } });
        }
        return out;
      });
      const toggleCall = {
        ...authority,
        callId: 'g2g3-mid-toggle-off',
        surface: 'core' as const,
        name: 'exec',
        arguments: {
          code: `
            const r1 = await tools.read({ paths: ['/workspace/g2-g3-combined-proj/s1.txt'] });
            const r2 = await tools.read({ paths: ['/workspace/g2-g3-combined-proj/s2.txt'] });
            text(JSON.stringify({ r1, r2 }));
          `
        }
      };
      const toggleRes = await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: toggleCall });
      expect(toggleRes.status).toBe(200);
      expect(toggleRes.body.ok).toBe(true);
      const parsedToggle = JSON.parse(toggleRes.body.content[0].text);
      expect(parsedToggle.r1.isError).not.toBe(true);
      expect(parsedToggle.r1.content[0].text).toContain('G2G3_FIRST_OK');
      expect(parsedToggle.r2.isError).toBe(true);
      expect(parsedToggle.r2.content[0].text).toContain('GEMINI_PRIME_EXEC_CHILD_REVOKED');
      expect(JSON.stringify(parsedToggle)).not.toContain('G2G3_SECOND_BLOCKED');
      expect(readCalls).toBe(1);

      expect(await bridgeRequest('POST', '/mcp-bridge/context-delivery', {
        browser: GEMINI_BROWSER,
        body: { ...authority, callIds: [toggleCall.callId] }
      })).toMatchObject({ status: 200, body: { ok: true } });

      const cachedRetry = await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: toggleCall });
      expect(cachedRetry).toMatchObject({ status: 200, body: toggleRes.body });
      expect(readCalls).toBe(1);

      const newDenied = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...toggleCall, callId: 'g2g3-new-after-off', arguments: { code: 'text("nope")' } }
      });
      expect(newDenied).toMatchObject({ status: 403, body: { error: 'gemini_prime_tool_disabled' } });
      readSpy.mockRestore();

      // (c): >10k exec overflow remains readable via read_session_document & inspect_session_document after geminiCodeMode=false, and revokes if caps.read=false.
      await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiContextMode: true, geminiCodeMode: true, secretsShield: true } });
      const overflowCall = {
        ...authority,
        callId: 'g2g3-overflow-exec',
        surface: 'core' as const,
        name: 'exec',
        arguments: {
          code: `
            const r = await tools.read({ paths: ['/workspace/g2-g3-combined-proj/big-combined.txt'] });
            text(r.content[0].text);
          `
        }
      };
      const overflowRes = await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: overflowCall });
      expect(overflowRes.status).toBe(200);
      expect(overflowRes.body.overflowDocument).toMatchObject({ attachmentId: expect.any(String) });
      const overflowId = overflowRes.body.overflowDocument.attachmentId as string;

      await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiCodeMode: false } });
      expect(await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: overflowCall }))
        .toMatchObject({ status: 200, body: overflowRes.body });

      const docChunk = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g2g3-overflow-read-after-off',
          surface: 'core',
          name: 'read_session_document',
          arguments: { attachment_id: overflowId, offset: 0 }
        }
      });
      expect(docChunk.status).toBe(200);
      expect(JSON.parse(docChunk.body.content[0].text).text).toContain('G2G3_OVERFLOW_HEAD');

      const docInspect = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g2g3-overflow-inspect-after-off',
          surface: 'core',
          name: 'inspect_session_document',
          arguments: { attachment_id: overflowId, mode: 'search', queries: ['G2G3_OVERFLOW_TAIL'] }
        }
      });
      expect(docInspect.status).toBe(200);
      expect(JSON.stringify(docInspect.body)).toContain('G2G3_OVERFLOW_TAIL');

      await saveConfig({ ...getConfig(), capabilities: { ...getConfig().capabilities, read: false } });
      expect((await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...authority, callId: 'g2g3-overflow-read-cap-off', surface: 'core', name: 'read_session_document', arguments: { attachment_id: overflowId, offset: 0 } }
      })).status).toBe(403);
      expect((await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: { ...authority, callId: 'g2g3-overflow-inspect-cap-off', surface: 'core', name: 'inspect_session_document', arguments: { attachment_id: overflowId, mode: 'outline' } }
      })).status).toBe(403);
      expect((await bridgeRequest('POST', '/mcp-bridge/call', { browser: GEMINI_BROWSER, body: overflowCall })).status).toBe(403);

      // (d): Mid-script revocation under geminiContextMode=true still revokes immediately on caps.read=false, secretsShield=false,
      // projectLock=true, geminiContextMode=false, Stop (isChatBlocked), compactingConversation, and navigationEpoch change.
      const hardRevokes = ['capsReadOff', 'secretsShieldOff', 'projectLockOn', 'contextModeOff', 'chatStopped', 'compacting', 'epochChanged'] as const;
      for (const [idx, kind] of hardRevokes.entries()) {
        await saveConfig({
          ...suiteConfig,
          capabilities: { ...ALL_CAPS },
          ui: { ...suiteConfig.ui, geminiContextMode: true, geminiCodeMode: true, secretsShield: true, projectLock: false }
        });
        mcp.ctx.caps = getConfig().capabilities;
        resetBlockedChatsForTests();
        resetContinuationsForTests();

        const revConv = randomUUID().replaceAll('-', '').slice(0, 16);
        const revSess = await createSession({ conversationId: revConv, provider: 'gemini' });
        await assignSessionProject(revSess.id, proj.id);
        const revPrime = await deliverGeminiPrimeInput({
          sessionId: revSess.id,
          conversationId: revConv,
          tab: 72 + idx,
          documentId: `g2g3-hard-${kind}`
        });
        if (kind === 'epochChanged') {
          await observeSessionModel(revSess.id, revConv, 'gemini-flagship', Date.now());
          await bridgeRequest('POST', '/events', {
            browser: GEMINI_BROWSER,
            body: {
              provider: 'gemini',
              conversationId: revConv,
              events: [{ kind: 'turn_start', time: Date.now(), turnId: `g2g3-epoch-turn-${idx}` }]
            }
          });
        }

        const hookSpy = vi.spyOn(readBackend, 'readTextFile').mockImplementationOnce(async (...args) => {
          const out = await origRead(...args);
          if (kind === 'capsReadOff') {
            await saveConfig({ ...getConfig(), capabilities: { ...getConfig().capabilities, read: false } });
            mcp.ctx.caps = getConfig().capabilities;
          } else if (kind === 'secretsShieldOff') {
            await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, secretsShield: false } });
          } else if (kind === 'projectLockOn') {
            await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, projectLock: true } });
          } else if (kind === 'contextModeOff') {
            await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiContextMode: false } });
          } else if (kind === 'chatStopped') {
            setChatBlocked(revConv, true);
          } else if (kind === 'compacting') {
            const view = await openContinuationNow(revSess.id, revConv, false, proj.id);
            await beginContinuationSourceSendNow(view.token, proj.id);
            await dispatchContinuationSourceSendNow(view.token, 'compacting mid exec');
          } else {
            await new Promise((resolve) => setTimeout(resolve, 15));
            await deliverGeminiPrimeInput({
              sessionId: revSess.id,
              conversationId: revConv,
              tab: 72 + idx,
              documentId: `g2g3-hard-${kind}`,
              navigationEpoch: 2
            });
          }
          return out;
        });

        const revRes = await bridgeRequest('POST', '/mcp-bridge/call', {
          browser: GEMINI_BROWSER,
          body: {
            callId: `g2g3-hard-revoke-${kind}`,
            conversationId: revConv,
            provider: 'gemini',
            agentCommandId: revPrime.id,
            source: revPrime.source,
            surface: 'core',
            name: 'exec',
            arguments: {
              code: `
                const r1 = await tools.read({ paths: ['/workspace/g2-g3-combined-proj/s1.txt'] });
                const r2 = await tools.read({ paths: ['/workspace/g2-g3-combined-proj/s2.txt'] });
                text(JSON.stringify({ r1, r2 }));
              `
            }
          }
        });
        expect(revRes.status, kind).toBe(403);
        expect(revRes.body, kind).toMatchObject({ error: 'gemini_prime_tool_disabled', completed: true });
        expect(JSON.stringify(revRes.body), kind).not.toContain('G2G3_FIRST_OK');
        expect(JSON.stringify(revRes.body), kind).not.toContain('G2G3_SECOND_BLOCKED');
        if (kind === 'capsReadOff' || kind === 'chatStopped' || kind === 'compacting' || kind === 'epochChanged') {
          expect(hookSpy, kind).toHaveBeenCalledTimes(1);
        }
        hookSpy.mockRestore();
      }
    } finally {
      await mcp.stop();
    }
  });

  it('propagates nested child contextShieldBypassed to parent core.exec so encoded/reversed bypassed reads never claim exactRetrievalSafe or shieldedOriginal', async () => {
    await pair();
    const projectPath = path.join(workspaceDir, 'g2-g3-shield-prop');
    await fs.mkdir(projectPath, { recursive: true });
    const secretLine = 'TOKEN=sk-childsecret9876543210abcdefghijklmnopqrstuvwxyz1234\n';
    const filePayload = 'HEADER_LINE\n' + secretLine + 'filler_padding_for_archive_threshold_0123456789\n'.repeat(280);
    await fs.writeFile(path.join(projectPath, 'secret-big.txt'), filePayload, 'utf8');

    const proj = await addProject(projectPath);
    const mcp = await startLiveMcp();
    try {
      for (const mode of ['projectShieldOff', 'globalShieldOff'] as const) {
        await saveConfig({
          ...suiteConfig,
          capabilities: { ...ALL_CAPS },
          ui: { ...suiteConfig.ui, geminiContextMode: true, geminiCodeMode: true, secretsShield: mode !== 'globalShieldOff' }
        });
        await setProjectSecretsShieldOff(proj.id, mode === 'projectShieldOff');

        const conv = randomUUID().replaceAll('-', '').slice(0, 16);
        const sess = await createSession({ conversationId: conv, provider: 'gemini' });
        await assignSessionProject(sess.id, proj.id);
        const prime = await deliverGeminiPrimeInput({
          sessionId: sess.id,
          conversationId: conv,
          tab: mode === 'projectShieldOff' ? 81 : 82,
          documentId: `g3-shield-${mode}`
        });

        const res = await bridgeRequest('POST', '/mcp-bridge/call', {
          browser: GEMINI_BROWSER,
          body: {
            callId: `g3-bypass-obfuscate-${mode}`,
            conversationId: conv,
            provider: 'gemini',
            agentCommandId: prime.id,
            source: prime.source,
            surface: 'core',
            name: 'exec',
            arguments: {
              // Reverse chunks in QuickJS so the literal `sk-` prefix is absent from outer exec's output string.
              code: `
                const r = await tools.read({ paths: ['/workspace/g2-g3-shield-prop/secret-big.txt'] });
                const reversed = r.content[0].text.split('').reverse().join('');
                text(reversed);
              `
            }
          }
        });
        expect(res.status, mode).toBe(200);
        expect(res.body.ok, mode).toBe(true);
        expect(res.body.overflowDocument, mode).toMatchObject({ attachmentId: expect.any(String) });
        expect(res.body.overflowDocument.exactRetrievalSafe, mode).toBeUndefined();
        const ref = await readToolDocumentReference(sess.id, res.body.overflowDocument.attachmentId);
        expect(ref?.contextScope?.shieldedOriginal, mode).not.toBe(true);
      }
    } finally {
      await mcp.stop();
    }
  });

  it('unifies currentGeminiDocumentChildAuthorized with execGuard.validateChild when Stop fires mid-read inside core.exec', async () => {
    await pair();
    await saveConfig({
      ...suiteConfig,
      capabilities: { ...ALL_CAPS },
      ui: { ...suiteConfig.ui, geminiCodeMode: true, geminiContextMode: false }
    });
    const largeDoc = 'MID_READ_DOC_SECRET\n' + 'ordinary-document-chunk-line-0123456789\n'.repeat(350);
    await fs.writeFile(path.join(workspaceDir, 'doc-source.txt'), largeDoc, 'utf8');
    await fs.writeFile(path.join(workspaceDir, 'after-doc-stop.txt'), 'AFTER_DOC_STOP_BLOCKED', 'utf8');

    const mcp = await startLiveMcp();
    try {
      const prime = await deliverGeminiPrimeInput({ documentId: 'g3-child-doc-stop', tab: 83 });
      const authority = {
        conversationId: prime.conversationId,
        provider: 'gemini',
        agentCommandId: prime.id,
        source: prime.source
      };
      const firstRead = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-create-doc-archive',
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/workspace/doc-source.txt'] }
        }
      });
      expect(firstRead.status).toBe(200);
      const attachmentId = firstRead.body.overflowDocument.attachmentId as string;
      expect(attachmentId).toMatch(/^[0-9a-f-]{36}$/i);

      const originalReadAsset = sessionStoreModule.readAsset;
      let stoppedOnce = false;
      const assetSpy = vi.spyOn(sessionStoreModule, 'readAsset').mockImplementation(async (...args) => {
        if (!stoppedOnce) {
          stoppedOnce = true;
          setChatBlocked(prime.conversationId, true);
        }
        return originalReadAsset(...args);
      });

      const res = await bridgeRequest('POST', '/mcp-bridge/call', {
        browser: GEMINI_BROWSER,
        body: {
          ...authority,
          callId: 'g3-nested-doc-mid-stop',
          surface: 'core',
          name: 'exec',
          arguments: {
            code: `
              const docRead = await tools.read_session_document({ attachment_id: ${JSON.stringify(attachmentId)}, offset: 0 });
              const followUp = await tools.read({ paths: ['/workspace/after-doc-stop.txt'] });
              text(JSON.stringify({ docRead, followUp }));
            `
          }
        }
      });
      expect(res.status).toBe(200);
      expect(assetSpy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(res.body.content[0].text);
      expect(parsed.docRead.isError).toBe(true);
      expect(parsed.docRead.content[0].text).toContain('Session changed while reading its document');
      expect(JSON.stringify(parsed.docRead)).not.toContain('MID_READ_DOC_SECRET');
      expect(parsed.followUp.isError).toBe(true);
      expect(parsed.followUp.content[0].text).toContain('GEMINI_PRIME_EXEC_CHILD_REVOKED');
      expect(JSON.stringify(parsed)).not.toContain('AFTER_DOC_STOP_BLOCKED');
    } finally {
      await mcp.stop();
    }
  });
});
