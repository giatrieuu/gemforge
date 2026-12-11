import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

type IpcHandler = (event: unknown, payload: unknown) => Promise<unknown>;

const electronMocks = vi.hoisted(() => ({
  isPackaged: false,
  getPath: vi.fn((_name: string) => ''),
  handlers: new Map<string, IpcHandler>(),
  dialogOpen: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
  dialogSave: vi.fn(async () => ({ canceled: true, filePath: '' }))
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => electronMocks.handlers.set(channel, handler),
    removeHandler: (channel: string) => electronMocks.handlers.delete(channel)
  },
  BrowserWindow: class {},
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {
    showOpenDialog: electronMocks.dialogOpen,
    showSaveDialog: electronMocks.dialogSave,
    showMessageBox: vi.fn(async () => ({ response: 0 }))
  },
  shell: { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() },
  nativeTheme: { themeSource: 'system' },
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  app: {
    on: vi.fn(),
    once: vi.fn(),
    isPackaged: electronMocks.isPackaged,
    getPath: electronMocks.getPath,
    getLocale: () => 'en-US',
    getVersion: vi.fn(() => '2.1.54'),
    getAppPath: () => process.cwd(),
    setLoginItemSettings: vi.fn()
  }
}));

vi.mock('../src/main/browser-startup.js', () => ({
  wakeBrowserUrl: vi.fn(async () => {})
}));

vi.mock('../src/main/extension-path.js', () => ({
  extensionDir: () => process.cwd(),
  shippedExtensionBuild: () => null,
  extensionUpdateOffer: () => null,
  prepareExtensionUpdate: () => null,
  splitGeminiExtensionBuild: () => null
}));

vi.mock('../src/main/browser.js', () => ({
  openInPreferredBrowser: vi.fn(async () => 'chrome.exe')
}));

vi.mock('../src/main/mcp/persistent-paths.js', () => ({
  loadSurfaceTokens: vi.fn(async () => ({})),
  rememberSurfaceTokens: vi.fn(async () => true),
  forgetSurfaceTokens: vi.fn(async () => undefined)
}));

const { BROWSER_PROVIDERS, CHAT_PROVIDERS } = await import('../src/shared/chat-provider.js');
const { resolveGeminiModel } = await import('../src/shared/gemini-models.js');
const { defaultConfig, getConfig, initConfigPath, loadConfig, saveConfig } = await import('../src/main/config.js');
const { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } = await import('../src/main/durable.js');
const { getSecret, initSecretsPath, resetSecretsCacheForTests } = await import('../src/main/secrets.js');
const sessionStore = await import('../src/main/session/store.js');
const {
  findSessionByConversation,
  flushSessions,
  getSession,
  initSessionStore,
  resetSessionStoreForTests
} = sessionStore;
const { mainGeminiBrowserOwner } = await import('../src/main/gemini-main-browser-owner.js');
const {
  getGeminiModels,
  observeGeminiModels,
  resetGeminiModelsForTests
} = await import('../src/main/gemini-models.js');
const {
  PRIME_ID,
  agentForOwnedConversation,
  primeConversation,
  primeFleetIn,
  repairPrimeConversationAfterRecovery,
  resetAgentsForTests,
  spawn
} = await import('../src/main/agents.js');
const { enqueueInput, resetInputForTests } = await import('../src/main/session/input.js');
const { isChatBlocked, resetBlockedChatsForTests, setChatBlocked } = await import('../src/main/session/blocked-chats.js');
const { resetWorkspaces, setWorkspaceFor, workspaceForChat } = await import('../src/main/workspace.js');
const {
  bumpSessionIntentRevisionNow,
  claimContinuationNow,
  commitContinuationResult,
  continuationByToken,
  continuationForSession,
  openLocalHistoryResumeNow,
  resetContinuationsForTests,
  restoreContinuations,
  sessionIntentRevision,
  setContinuationRecoveryHooks,
  snapshotContinuations
} = await import('../src/main/session/continuation.js');
const { resumeModelSelection, resetResumeModelForTests } = await import('../src/main/resume-model.js');
import type { McpEndpoint } from '../src/main/mcp/server.js';
const { publishBridgeMcpEndpoint } = await import('../src/main/mcp/bridge-endpoint.js');
const { startMcpServer } = await import('../src/main/mcp/server.js');
const { runningToolCalls } = await import('../src/main/mcp/call-context.js');
const { registerIpc } = await import('../src/main/ipc.js');
const { APP_VERSION, BRIDGE_PROTOCOL } = await import('../src/main/version.js');
const {
  DEFAULT_PORTS,
  bridgePort,
  cancelAutomaticResumesNow,
  cancelResume,
  cancelResumeNow,
  compactSession,
  pendingCommands,
  resetBridgeForTests,
  resetGeminiQuotaAutopilotForTests,
  resumeFromSavedSummary,
  selectGeminiEnrollment,
  sessionControlsFor,
  setBrowserOpener,
  startBridge,
  stopBridge,
  switchGeminiAndResume
} = await import('../src/main/bridge.js');

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const CHATGPT_DOM_SOURCE = readFileSync(path.join(process.cwd(), 'extension', 'chatgpt-dom.js'), 'utf8');
const CONTENT_SOURCE = readFileSync(path.join(process.cwd(), 'extension', 'content.js'), 'utf8');

interface Reply {
  status: number;
  body: any;
}

class DomProbeNode {
  tagName: string;
  textContent: string;
  innerText: string;
  isConnected = true;
  parentElement: DomProbeNode | null = null;
  attrs = new Map<string, string>();
  children = new Map<string, DomProbeNode[]>();

  constructor(tagName: string, text = '', attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    this.textContent = text;
    this.innerText = text;
    for (const [key, value] of Object.entries(attrs)) this.attrs.set(key, value);
  }

  get className(): string { return this.attrs.get('class') ?? ''; }
  get classList(): string[] { return this.className.split(/\s+/).filter(Boolean); }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  querySelectorAll(selector: string): DomProbeNode[] { return this.children.get(selector) || []; }
  querySelector(selector: string): DomProbeNode | null { return this.querySelectorAll(selector)[0] || null; }
  matches(): boolean { return false; }
  closest(): DomProbeNode | null { return null; }
  getClientRects(): Array<{ width: number; height: number }> { return [{ width: 20, height: 20 }]; }
}

function loadGeminiDom(alertTexts: string[], assistantText = ''): any {
  const root = new DomProbeNode('body');
  const alerts = alertTexts.map(text => new DomProbeNode('div', text, { role: 'alert' }));
  root.children.set('[role="alert"]', alerts);
  const pageLocation = { hostname: 'gemini.google.com', pathname: '/app/abc123def4567890', search: '', href: 'https://gemini.google.com/app/abc123def4567890' };
  const turns: DomProbeNode[] = [];
  if (assistantText) {
    const assistant = new DomProbeNode('model-response', assistantText, { 'data-test-id': 'model-response' });
    turns.push(assistant);
  }
  const document = {
    title: 'Gemini',
    activeElement: null as DomProbeNode | null,
    querySelectorAll(selector: string) {
      if (selector === 'user-query, [data-test-id="user-query"], model-response, [data-test-id="model-response"]') {
        return turns;
      }
      return selector.includes('[role="alert"]') ? alerts : [];
    },
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; },
    execCommand: () => false
  };
  const windowObject = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    postMessage: () => undefined
  };
  const context = vm.createContext({
    document,
    location: pageLocation,
    window: windowObject,
    Date,
    URL,
    Event: class { type: string; constructor(type: string) { this.type = type; } },
    InputEvent: class { type: string; constructor(type: string) { this.type = type; } },
    Element: DomProbeNode,
    HTMLElement: DomProbeNode,
    Node: { ELEMENT_NODE: 1 },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vm.runInContext(CHATGPT_DOM_SOURCE, context, { filename: 'chatgpt-dom.js' });
  return (context as unknown as { CLF_DOM: any }).CLF_DOM;
}

describe('Stage 2 Step 3.1 (G5 & G6 Multi-Backend / Preset Confirmation & Prime Handoff Hardening)', () => {
  let dir: string;
  let workspaceDir: string;
  let base: string;
  let token: string;
  let mcpEndpoint: McpEndpoint | null = null;
  let activeDom: JSDOM | null = null;
  const savedStaging = process.env.COS_GEMINI_STAGING;

  function request(
    method: string,
    routePath: string,
    options: {
      auth?: string | null;
      body?: unknown;
      browser?: string;
      geminiProof?: string;
    } = {}
  ): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const data = options.body === undefined ? undefined : JSON.stringify(options.body);
      const url = new URL(routePath, base);
      const authHeader = options.auth === null ? undefined : `Bearer ${options.auth ?? token}`;
      const headers: Record<string, string> = {
        origin: EXTENSION_ORIGIN,
        'x-extension-version': APP_VERSION,
        'x-extension-protocol': String(BRIDGE_PROTOCOL),
        'x-extension-host': 'browser',
        ...(authHeader ? { authorization: authHeader } : {}),
        ...(options.browser ? { 'x-extension-browser': options.browser } : {}),
        ...(options.geminiProof ? { 'x-extension-gemini-proof': options.geminiProof } : {}),
        ...(data ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {})
      };
      const req = http.request(url, { method, headers }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async function enrollSlot(options: {
    slotId: string;
    tier: 'pro' | 'ultra';
    label: string;
    browserId: string;
    select?: boolean;
  }): Promise<string> {
    const directory = options.tier === 'ultra' ? 'gemini-ultra-chrome-profile' : 'gemini-staging-chrome-profile';
    const marker = options.tier === 'ultra' ? '.cos-gemini-ultra-profile.json' : '.cos-staging-profile.json';
    const owner = options.tier === 'ultra' ? 'cos-gemini-ultra-v1' : 'cos-gemini-smoke-v1';
    const profileDir = path.join(dir, options.slotId, directory);
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(path.join(profileDir, marker), JSON.stringify({ owner, profile: profileDir }), 'utf8');
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId: options.browserId,
      bridgePort: bridgePort()!,
      tier: options.tier,
      slotId: options.slotId,
      label: options.label
    });
    expect(proof).toBeTruthy();
    if (options.select) {
      expect(mainGeminiBrowserOwner.selectSlot(options.slotId)).toBe(true);
      await selectGeminiEnrollment(options.slotId);
    }
    return proof!;
  }

  async function startPrimeSession(options: {
    browserId: string;
    proof: string;
    conversationId: string;
    docId?: string;
    model?: string;
  }) {
    const inputId = randomUUID();
    await enqueueInput({
      id: inputId,
      sessionId: null,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Drive G5/G6 prime handoff verification',
      mode: 'auto',
      dueAt: Date.now(),
      model: options.model ?? 'neon',
      reasoningEffort: 'high'
    });
    const source = { tab: 101, documentId: options.docId ?? `doc-${options.conversationId}`, navigationEpoch: 0 };
    const owner = `${source.tab}:${source.documentId}:0`;
    expect((await request('POST', '/input/claim', {
      browser: options.browserId,
      geminiProof: options.proof,
      body: { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source }
    })).status).toBe(200);
    expect((await request('POST', '/input/claim', {
      browser: options.browserId,
      geminiProof: options.proof,
      body: { id: inputId, owner, conversationId: null, authorize: true }
    })).body).toEqual({ ok: true });
    const ackSource = { ...source, navigationEpoch: 1 };
    const ack = await request('POST', '/input/ack', {
      browser: options.browserId,
      geminiProof: options.proof,
      body: {
        id: inputId,
        owner,
        conversationId: options.conversationId,
        messageId: `u-${options.conversationId}`,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(ack.body).toEqual({ ok: true, geminiPrime: true });
    const session = await findSessionByConversation(options.conversationId, { requireUnique: true });
    expect(session).toBeTruthy();
    return { session: session!, inputId, ackSource };
  }

  async function redeemPlacement(
    commandId: string,
    browserId: string,
    proof: string,
    client: string,
    docId: string
  ) {
    const openingSource = { tab: 202, documentId: docId, navigationEpoch: 0 };
    const redeem = await request('POST', '/commands/redeem', {
      browser: browserId,
      geminiProof: proof,
      body: { id: commandId, client, provider: 'gemini', source: openingSource }
    });
    return { redeem, openingSource };
  }

  async function completeDestinationAck(options: {
    token: string;
    commandId: string;
    browserId: string;
    proof: string;
    client: string;
    destConv: string;
    openingSource: { tab: number; documentId: string; navigationEpoch: number };
  }) {
    const checkpoint = {
      token: options.token,
      commandId: options.commandId,
      client: options.client,
      provider: 'gemini',
      source: options.openingSource
    };
    const attempt = await request('POST', '/compact', {
      browser: options.browserId,
      geminiProof: options.proof,
      body: { ...checkpoint, destinationAttempt: true }
    });
    const dispatch = await request('POST', '/compact', {
      browser: options.browserId,
      geminiProof: options.proof,
      body: { ...checkpoint, destinationDispatch: true }
    });
    const destSource = { ...options.openingSource, navigationEpoch: options.openingSource.navigationEpoch + 1 };
    const ack = await request('POST', '/commands/ack', {
      browser: options.browserId,
      geminiProof: options.proof,
      body: {
        id: options.commandId,
        client: options.client,
        status: 'sent',
        conversationId: options.destConv,
        provider: 'gemini',
        source: destSource
      }
    });
    return { attempt, dispatch, ack, destSource };
  }

  beforeEach(async () => {
    delete process.env.COS_GEMINI_STAGING;
    electronMocks.handlers.clear();
    electronMocks.dialogOpen.mockReset();
    electronMocks.dialogSave.mockReset();
    dir = await makeTempDir('gf-g5-g6-');
    workspaceDir = path.join(dir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    electronMocks.getPath.mockImplementation(() => dir);
    initConfigPath(dir);
    initDurableStore(dir);
    initSecretsPath(dir);
    initSessionStore(dir);
    resetSecretsCacheForTests();
    resetGeminiModelsForTests();
    resetContinuationsForTests();
    resetAgentsForTests();
    resetInputForTests();
    resetBlockedChatsForTests();
    resetWorkspaces();
    resetResumeModelForTests();
    resetGeminiQuotaAutopilotForTests();
    setContinuationRecoveryHooks({ repairPrimeTransfer: repairPrimeConversationAfterRecovery, hasPrimeFleet: primeFleetIn });
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await writeDurableNow('session-input', []);

    const cfg = defaultConfig();
    const allCaps = Object.fromEntries(Object.keys(cfg.capabilities).map(k => [k, true])) as typeof cfg.capabilities;
    await saveConfig({
      ...cfg,
      readOnly: false,
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: allCaps,
      multiAgent: { ...cfg.multiAgent, enabled: true }
    });

    setBrowserOpener(async () => undefined);
    const listeningPort = await startBridge();
    expect(listeningPort).toBeGreaterThan(0);
    base = `http://127.0.0.1:${listeningPort}`;
    const hello = await request('GET', '/hello', { auth: null });
    const paired = await request('POST', '/pair', {
      auth: null,
      body: { nonce: hello.body.pairNonce }
    });
    token = paired.body.token;
    registerIpc(() => null, () => undefined);
  });

  afterEach(async () => {
    activeDom?.window.close();
    activeDom = null;
    if (mcpEndpoint) {
      publishBridgeMcpEndpoint(null);
      await mcpEndpoint.stop();
      mcpEndpoint = null;
    }
    vi.restoreAllMocks();
    await stopBridge();
    resetBridgeForTests();
    resetGeminiQuotaAutopilotForTests();
    mainGeminiBrowserOwner.revoke();
    resetGeminiModelsForTests();
    resetContinuationsForTests();
    resetAgentsForTests();
    resetInputForTests();
    resetBlockedChatsForTests();
    resetWorkspaces();
    setContinuationRecoveryHooks({});
    await flushSessions();
    await flushDurable();
    resetSessionStoreForTests();
    resetDurableForTests();
    resetSecretsCacheForTests();
    if (savedStaging === undefined) delete process.env.COS_GEMINI_STAGING;
    else process.env.COS_GEMINI_STAGING = savedStaging;
    await removeTempDir(dir);
  });

  it('keeps ui.geminiQuotaAutopilot opt-in by default, keeps BROWSER_PROVIDERS limited to chatgpt/gemini, and permits manual failover when unexhausted or disabled', async () => {
    expect(BROWSER_PROVIDERS).toEqual(['chatgpt', 'gemini']);
    expect(CHAT_PROVIDERS).toEqual(['chatgpt', 'gemini', 'agy']);
    expect(defaultConfig().ui.geminiQuotaAutopilot).toBe(false);
    expect(defaultConfig().ui.primeRotationAutopilot).toBe(false);

    // Omitted field parses to false on upgrade; explicit true stays opt-in.
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ ...defaultConfig(), ui: { theme: 'dark' } }), 'utf8');
    expect((await loadConfig()).ui.geminiQuotaAutopilot).toBe(false);
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiQuotaAutopilot: true } });
    expect((await loadConfig()).ui.geminiQuotaAutopilot).toBe(true);
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiQuotaAutopilot: false } });

    const browserA = 'prooptinbrowser00001';
    const browserB = 'prooptinbrowser00002';
    const proofA = await enrollSlot({ slotId: 'slot-proaaaaaaaaa', tier: 'pro', label: 'Pro A', browserId: browserA, select: true });
    await enrollSlot({ slotId: 'slot-probbbbbbbbb', tier: 'pro', label: 'Pro B', browserId: browserB, select: false });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-a', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: 'slot-proaaaaaaaaa', accountTier: 'pro', passive: true });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-b', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: 'slot-probbbbbbbbb', accountTier: 'pro', passive: true });

    const sourceConv = 'a100000000000001';
    const { session } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceConv });
    await request('POST', '/status', { browser: browserA, geminiProof: proofA, body: { openConversations: [sourceConv] } });

    // Quota exhaustion arrives while geminiQuotaAutopilot is false -> MUST NOT auto-switch.
    const quotaEvent = await request('POST', '/events', {
      browser: browserA,
      geminiProof: proofA,
      body: {
        conversationId: sourceConv,
        provider: 'gemini',
        events: [{ kind: 'chat_error', time: Date.now(), text: "You've reached your usage limit.", reason: 'gemini_quota_exhausted', blocking: true, recoverable: false }]
      }
    });
    expect(quotaEvent.status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(continuationForSession(session.id)).toBeNull();
    expect(JSON.parse((await getSecret('geminiOwner:active')) ?? '{}').selected).toBe('slot-proaaaaaaaaa');

    // Manual switch succeeds when unexhausted AND while geminiQuotaAutopilot === false.
    const sourceConv2 = 'a100000000000002';
    const { session: session2 } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceConv2, docId: 'doc-manual-unexhausted' });
    expect((await sessionControlsFor(session2.id)).geminiQuotaExhausted).toBe(false);
    const manualSwitched = await switchGeminiAndResume(session2.id, 'slot-probbbbbbbbb');
    expect(manualSwitched.job).toMatchObject({ stage: 'opening' });
    expect(JSON.parse((await getSecret('geminiOwner:active')) ?? '{}').selected).toBe('slot-probbbbbbbbb');
  });

  it('excludes transient rate-limit phrases from quota exhaustion and never fires quota autopilot on non-quota errors', async () => {
    for (const transientText of [
      'Too many requests. Please slow down.',
      'HTTP 429: rate limit exceeded, try again in a few seconds.',
      'Quá nhiều yêu cầu, vui lòng thử lại sau.'
    ]) {
      const dom = loadGeminiDom([transientText], transientText);
      expect(dom.errors()).toEqual([]);
      expect(dom.nativeResponseFailure()).toBeNull();
    }

    for (const genuineQuota of [
      "You've reached your usage limit for 4 Neon.",
      'Bạn đã hết hạn mức sử dụng hôm nay.'
    ]) {
      const dom = loadGeminiDom([genuineQuota]);
      expect(dom.errors()).toHaveLength(1);
      expect(dom.errors()[0]).toMatchObject({ reason: 'gemini_quota_exhausted', code: 'gemini_quota_exhausted' });
      expect(dom.nativeResponseFailure()).toMatchObject({ reason: 'gemini_quota_exhausted', code: 'gemini_quota_exhausted' });
    }

    // Bridge never triggers runGeminiQuotaAutopilot on timeout, permission-denied, auth, Stop, or transient rate errors even when autopilot=true.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiQuotaAutopilot: true } });
    const browserA = 'proerrbrowser0000001';
    const browserB = 'proerrbrowser0000002';
    const proofA = await enrollSlot({ slotId: 'slot-proerr111111', tier: 'pro', label: 'Pro Err A', browserId: browserA, select: true });
    await enrollSlot({ slotId: 'slot-proerr222222', tier: 'pro', label: 'Pro Err B', browserId: browserB, select: false });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-a', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: 'slot-proerr111111', accountTier: 'pro', passive: true });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-b', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: 'slot-proerr222222', accountTier: 'pro', passive: true });

    const sourceConv = 'b100000000000001';
    const { session } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceConv });
    await request('POST', '/status', { browser: browserA, geminiProof: proofA, body: { openConversations: [sourceConv] } });

    await request('POST', '/events', {
      browser: browserA,
      geminiProof: proofA,
      body: {
        conversationId: sourceConv,
        provider: 'gemini',
        events: [
          { kind: 'chat_error', time: Date.now(), text: 'Too many requests', reason: 'rate_limit', blocking: false, recoverable: true },
          { kind: 'chat_error', time: Date.now(), text: 'Request timed out', reason: 'timeout', blocking: false, recoverable: true },
          { kind: 'chat_error', time: Date.now(), text: 'Permission denied', reason: 'permission_denied', blocking: false, recoverable: false },
          { kind: 'chat_error', time: Date.now(), text: 'Authentication required', reason: 'auth_required', blocking: true, recoverable: false },
          { kind: 'chat_error', time: Date.now(), text: 'Stopped by user', reason: 'stopped', blocking: false, recoverable: false }
        ]
      }
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(continuationForSession(session.id)).toBeNull();
    expect(JSON.parse((await getSecret('geminiOwner:active')) ?? '{}').selected).toBe('slot-proerr111111');
  });

  it('rejects missing high effort and unverified task mode before mutating leases/enrollment and enforces strictModelConfirmation in content.js', async () => {
    const browserA = 'propresetbrowser0001';
    const browserLow = 'propresetbrowser0002';
    const browserTask = 'propresetbrowser0003';
    const slotA = 'slot-propreset111';
    const slotLow = 'slot-prolow222222';
    const slotTask = 'slot-protask33333';

    const proofA = await enrollSlot({ slotId: slotA, tier: 'pro', label: 'Pro High', browserId: browserA, select: true });
    await enrollSlot({ slotId: slotLow, tier: 'pro', label: 'Pro Low Only', browserId: browserLow, select: false });
    await enrollSlot({ slotId: slotTask, tier: 'pro', label: 'Pro Task Mode', browserId: browserTask, select: false });

    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-high', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotA, accountTier: 'pro', passive: true });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-low-only', label: '4 Neon', enabled: true, efforts: ['low'] }] }, { slotId: slotLow, accountTier: 'pro', passive: true });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'task', label: '4 Neon', enabled: true }] }, { slotId: slotTask, accountTier: 'pro', passive: true });

    // resolveGeminiModel must not claim confirmed efforts on unverified task mode.
    expect(resolveGeminiModel('neon', getGeminiModels(), { activeTier: 'pro', availableTiers: ['pro'], slotId: slotTask })?.efforts).toEqual([]);

    // resumeModelSelection never falls back to efforts[0] ('low') on Gemini.
    expect(resumeModelSelection({ model: 'neon', reasoningEffort: null }, 't-1', 'gemini', { activeTier: 'pro', availableTiers: ['pro'], slotId: slotLow })).toEqual({ model: null, reasoningEffort: null });
    expect(resumeModelSelection({ model: 'neon', reasoningEffort: 'high' }, 't-2', 'gemini', { activeTier: 'pro', availableTiers: ['pro'], slotId: slotLow })).toEqual({ model: null, reasoningEffort: null });

    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: true };
    });
    publishBridgeMcpEndpoint(mcpEndpoint.urls);

    const sourceConv = 'c100000000000001';
    const { session, inputId, ackSource } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceConv });

    await expect(switchGeminiAndResume(session.id, slotLow)).rejects.toThrow(/thinking effort/i);
    await expect(switchGeminiAndResume(session.id, slotTask)).rejects.toThrow(/task mode|thinking effort/i);
    await expect(switchGeminiAndResume(session.id, slotLow, { requestedModel: { model: 'neon', reasoningEffort: 'high' } })).rejects.toThrow(/thinking effort/i);

    // Failed preflight MUST NOT mutate active enrollment or revoke source Prime lease!
    expect(JSON.parse((await getSecret('geminiOwner:active')) ?? '{}').selected).toBe(slotA);
    expect(continuationForSession(session.id)).toBeNull();
    const toolsCheck = await request('POST', '/mcp-bridge/tools', {
      browser: browserA,
      geminiProof: proofA,
      body: { scope: 'prime', conversationId: sourceConv, agentCommandId: inputId, source: ackSource }
    });
    expect(toolsCheck.status).toBe(200);

    // Also prove content.js fails closed when boot.strictModelConfirmation is true (vs legacy resume without strict flag).
    const runStrictCase = async (strict: boolean) => {
      const cmdId = strict ? 'cmd-strict-resume' : 'cmd-legacy-resume';
      const dom = new JSDOM(`<!doctype html><html><body><main id="thread"></main><form id="composer-form"><div id="prompt-textarea" contenteditable="true"></div><button type="button" data-testid="send-button"></button></form></body></html>`, {
        url: `https://chatgpt.com/?clf=${cmdId}`,
        runScripts: 'outside-only',
        pretendToBeVisual: true
      });
      activeDom = dom;
      const win = dom.window as any;
      win.HTMLElement.prototype.getClientRects = function () {
        return this.id === 'prompt-textarea' ? [{ width: 400, height: 60 }] : [];
      };
      win.document.execCommand = (command: string, _ui?: boolean, value?: string) => {
        const box = win.document.querySelector('#prompt-textarea');
        if (!box) return false;
        if (command === 'selectAll') return true;
        if (command === 'delete') { box.textContent = ''; return true; }
        if (command === 'insertHTML') {
          const tpl = win.document.createElement('template');
          tpl.innerHTML = value || '';
          box.appendChild(tpl.content);
          return true;
        }
        return false;
      };
      const sent: Array<Record<string, any>> = [];
      let domApi: any;
      Object.defineProperty(win.document.defaultView, 'CLF_DOM', {
        configurable: true,
        get: () => domApi,
        set: (value) => {
          domApi = value;
          domApi.selectModelSettings = vi.fn(async (_m, _e, _c, report) => { report({ phase: 'select-effort', outcome: 'pending' }); return false; });
        }
      });
      win.chrome = {
        runtime: {
          id: 'gf-ext',
          async sendMessage(msg: Record<string, any>) {
            sent.push(msg);
            if (msg.type === 'register_document' || msg.type === 'events' || msg.type === 'bind' || msg.type === 'poll' || msg.type === 'closed') return { ok: true };
            if (msg.type === 'status') return { connected: true, paired: true, port: 28765, pending: 0 };
            if (msg.type === 'redeem') {
              return {
                ok: true,
                command: {
                  id: cmdId,
                  type: 'resume',
                  text: '[[CLF-RESUME:0123456789abcdef0123456789abcdef]]\nStrict handoff',
                  agent: null,
                  model: 'gpt-6-thinking',
                  reasoningEffort: 'xhigh',
                  ...(strict ? { strictModelConfirmation: true } : {})
                }
              };
            }
            if (msg.type === 'compact' && (msg.destinationAttempt || msg.destinationDispatch)) {
              return { ok: true, data: msg.destinationDispatch ? { armed: true } : { allowed: true } };
            }
            return { ok: true };
          },
          onMessage: { addListener: () => undefined, removeListener: () => undefined }
        },
        storage: { onChanged: { addListener: () => undefined, removeListener: () => undefined } }
      };
      win.setInterval = () => 0;
      let clock = 1_700_000_000_000;
      let closed = false;
      const nativeTimeout = win.setTimeout.bind(win);
      win.setTimeout = (fn: () => void, ms?: number) => {
        if (closed || ms === 30000 || ms === 120_000) return 0;
        clock += Number(ms) || 0;
        nativeTimeout(() => { if (!closed) fn(); }, 0);
        return 0;
      };
      win.Date.now = () => clock;
      win.eval(CHATGPT_DOM_SOURCE);
      win.eval(CONTENT_SOURCE);
      for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 15));
      closed = true;
      dom.window.close();
      activeDom = null;
      return sent;
    };

    const strictSent = await runStrictCase(true);
    expect(strictSent.some(m => m.type === 'command_step' && m.step === 'model-unconfirmed')).toBe(false);
    expect(strictSent.some(m => m.type === 'ack' && String(m.error ?? '').includes('model or reasoning'))).toBe(true);

    const legacySent = await runStrictCase(false);
    expect(legacySent.some(m => m.type === 'command_step' && m.step === 'model-unconfirmed')).toBe(true);
  });

  it('rejects running tools before mutating state, lets manual switch supersede undispatched auto, refuses claimed dispatch, and enforces cancelAutomaticResumesNow via IPC save & importApply', async () => {
    const browserA = 'proracebrowser000001';
    const browserB = 'proracebrowser000002';
    const browserC = 'proracebrowser000003';
    const slotA = 'slot-prorace11111';
    const slotB = 'slot-prorace22222';
    const slotC = 'slot-prorace33333';
    const proofA = await enrollSlot({ slotId: slotA, tier: 'pro', label: 'Pro Race A', browserId: browserA, select: true });
    const proofB = await enrollSlot({ slotId: slotB, tier: 'pro', label: 'Pro Race B', browserId: browserB, select: false });
    const proofC = await enrollSlot({ slotId: slotC, tier: 'pro', label: 'Pro Race C', browserId: browserC, select: false });
    for (const [idx, s] of [slotA, slotB, slotC].entries()) {
      observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: `neon-${idx}`, label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: s, accountTier: 'pro', passive: true });
    }

    // Start real MCP server so an open tool call holds runningToolCalls(sourceConv) > 0.
    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: true };
    });
    publishBridgeMcpEndpoint(mcpEndpoint.urls);

    const sourceConv = 'd100000000000001';
    const { session, inputId, ackSource } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceConv });

    // Start a real delayed exec_command on sourceConv so runningToolCalls(sourceConv) === 1.
    const slowCmd = process.platform === 'win32' ? 'Start-Sleep -Milliseconds 700' : 'sleep 0.7';
    const slowCall = request('POST', '/mcp-bridge/call', {
      browser: browserA,
      geminiProof: proofA,
      body: {
        callId: 'slow-preflight-check',
        conversationId: sourceConv,
        surface: 'core',
        name: 'exec_command',
        arguments: { cmd: slowCmd, workdir: '/workspace', yield_time_ms: 1500 },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    await vi.waitFor(() => expect(runningToolCalls(sourceConv)).toBeGreaterThan(0), { timeout: 5000 });
    await expect(switchGeminiAndResume(session.id, slotB)).rejects.toThrow(/running tool calls/i);
    // Source enrollment & Prime lease remain completely intact after rejected preflight!
    expect(JSON.parse((await getSecret('geminiOwner:active')) ?? '{}').selected).toBe(slotA);
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: browserA, geminiProof: proofA, body: { scope: 'prime', conversationId: sourceConv, agentCommandId: inputId, source: ackSource }
    })).status).toBe(200);
    expect((await slowCall).status).toBe(200);
    const spawnedRun = spawn({ caller: { conversationId: sourceConv }, workers: [{ label: 'Swarm Worker', task: 'Verify prime ownership persists', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }] });

    // Enable quota autopilot -> automatic failover opens on slotB without redeeming it yet.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiQuotaAutopilot: true } });
    await request('POST', '/status', { browser: browserA, geminiProof: proofA, body: { openConversations: [sourceConv] } });
    await request('POST', '/events', {
      browser: browserA,
      geminiProof: proofA,
      body: {
        conversationId: sourceConv,
        provider: 'gemini',
        events: [{ kind: 'chat_error', time: Date.now(), text: "You've reached your usage limit.", reason: 'gemini_quota_exhausted', blocking: true, recoverable: false }]
      }
    });
    await vi.waitFor(() => {
      expect(continuationForSession(session.id)?.automatic).toBe(true);
      expect(pendingCommands().find(cmd => cmd.what === `resume:${session.id}`)).toBeTruthy();
    }, { timeout: 5000 });
    const autoCont = continuationForSession(session.id)!;
    const autoCmd = pendingCommands().find(cmd => cmd.what === `resume:${session.id}`)!;
    expect(autoCmd).toBeTruthy();

    // Manual switch while auto continuation is STILL UNDISPATCHED supersedes it and increments intentRevision.
    const switchFailure = await vi.waitFor(async () => {
      try {
        await switchGeminiAndResume(session.id, slotC);
        return null;
      } catch (error) {
        if (error instanceof Error && error.message === 'gemini_switch_in_progress') throw error;
        // Return other failures so waitFor cannot retry them.
        return { error };
      }
    }, { timeout: 5000, interval: 25 });
    if (switchFailure) throw switchFailure.error;
    const manualCont = continuationForSession(session.id)!;
    expect(manualCont.token).not.toBe(autoCont.token);
    expect(manualCont.automatic).toBe(false);
    expect(manualCont.intentRevision).toBeGreaterThan(autoCont.intentRevision);
    expect(continuationByToken(autoCont.token)?.state).toBe('aborted');
    expect((await redeemPlacement(autoCmd.id, browserB, proofB, 'stale-b', 'doc-stale-b')).redeem.status).toBe(404);

    // Redeem manual command -> claimedAt !== null -> another manual switch must refuse with 'resume_dispatch_in_flight'.
    const manualCmd = pendingCommands().find(cmd => cmd.what === `resume:${session.id}`)!;
    const redeemedManual = await redeemPlacement(manualCmd.id, browserC, proofC, 'manual-c', 'doc-manual-c');
    expect(redeemedManual.redeem.status).toBe(200);
    await expect(switchGeminiAndResume(session.id, slotB)).rejects.toThrow('resume_dispatch_in_flight');

    // Commit manual switch so session is clean again on destConvC.
    const destConvC = 'd200000000000003';
    const ackC = await completeDestinationAck({
      token: manualCont.token, commandId: manualCmd.id, browserId: browserC, proof: proofC,
      client: 'manual-c', destConv: destConvC, openingSource: redeemedManual.openingSource
    });
    expect(ackC.ack.body).toMatchObject({ committed: true, geminiPrime: true });

    // Test IPC settings:save true -> false transition across undispatched auto, dispatched auto, and already-committed Prime!
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiQuotaAutopilot: true } });
    const { session: sUndispatched } = await startPrimeSession({ browserId: browserC, proof: proofC, conversationId: 'd100000000000011', docId: 'doc-u1' });
    const { session: sDispatched } = await startPrimeSession({ browserId: browserC, proof: proofC, conversationId: 'd100000000000012', docId: 'doc-d1' });

    await switchGeminiAndResume(sUndispatched.id, slotB, { automatic: true });
    const cmdUndispatched = pendingCommands().find(c => c.what === `resume:${sUndispatched.id}`)!;
    await switchGeminiAndResume(sDispatched.id, slotB, { automatic: true });
    const cmdDispatched = pendingCommands().find(c => c.what === `resume:${sDispatched.id}`)!;

    const undispatchedTok = continuationForSession(sUndispatched.id)!.token;
    const dispatchedTok = continuationForSession(sDispatched.id)!.token;
    const redeemedDisp = await redeemPlacement(cmdDispatched.id, browserB, proofB, 'auto-disp-client', 'doc-disp');
    expect(redeemedDisp.redeem.status).toBe(200);
    await expect(switchGeminiAndResume(sDispatched.id, slotC)).rejects.toThrow('resume_dispatch_in_flight');
    await expect(compactSession(sDispatched.id)).rejects.toThrow('resume_dispatch_in_flight');
    const dispCheckpoint = {
      token: dispatchedTok,
      commandId: cmdDispatched.id,
      client: 'auto-disp-client',
      provider: 'gemini',
      source: redeemedDisp.openingSource
    };
    expect((await request('POST', '/compact', {
      browser: browserB,
      geminiProof: proofB,
      body: { ...dispCheckpoint, destinationAttempt: true }
    })).status).toBe(200);
    expect((await request('POST', '/compact', {
      browser: browserB,
      geminiProof: proofB,
      body: { ...dispCheckpoint, destinationDispatch: true }
    })).status).toBe(200);

    // Trigger IPC settings:save geminiQuotaAutopilot true -> false!
    const baseCfg = getConfig();
    const saveRes = await electronMocks.handlers.get('settings:save')!(null, {
      base: baseCfg,
      patch: { ...baseCfg, ui: { ...baseCfg.ui, geminiQuotaAutopilot: false } }
    }) as { ok: boolean };
    expect(saveRes).toMatchObject({ ok: true });
    expect(getConfig().ui.geminiQuotaAutopilot).toBe(false);

    // Undispatched automatic continuation was aborted & its queued command retired.
    expect(continuationByToken(undispatchedTok)?.state).toBe('aborted');
    expect(pendingCommands().some(c => c.id === cmdUndispatched.id)).toBe(false);
    // Already-committed Prime on destConvC stays committed and functional!
    expect((await getSession(session.id))?.conversationId).toBe(destConvC);
    expect(continuationByToken(manualCont.token)?.state).toBe('committed');
    expect(agentForOwnedConversation(destConvC)).toBe(PRIME_ID);
    expect(primeConversation(spawnedRun.runId)).toBe(destConvC);
    await selectGeminiEnrollment(slotC);
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: browserC,
      geminiProof: proofC,
      body: { scope: 'prime', conversationId: destConvC, agentCommandId: manualCmd.id, source: ackC.destSource }
    })).status).toBe(200);
    await selectGeminiEnrollment(slotB);
    // Already-dispatched automatic continuation keeps its command id in queue for receipt settling,
    // bumps intentRevision, and blocks late ACK from publishing Prime!
    expect(continuationByToken(dispatchedTok)!.intentRevision).toBeLessThan(sessionIntentRevision(sDispatched.id));
    const lateAck = await request('POST', '/commands/ack', {
      browser: browserB,
      geminiProof: proofB,
      body: {
        id: cmdDispatched.id,
        client: 'auto-disp-client',
        status: 'sent',
        conversationId: 'd999999999999999',
        provider: 'gemini',
        source: { ...redeemedDisp.openingSource, navigationEpoch: 1 }
      }
    });
    expect(lateAck.status).toBe(200);
    expect(lateAck.body).toMatchObject({ ok: true, committed: false, outcome: 'terminal-failure' });
    expect(lateAck.body.geminiPrime).not.toBe(true);
    expect((await getSession(sDispatched.id))?.conversationId).not.toBe('d999999999999999');

    // Verify settings:importApply also triggers cancelAutomaticResumesNow on true -> false!
    expect(mainGeminiBrowserOwner.selectSlot(slotC)).toBe(true);
    await selectGeminiEnrollment(slotC);
    const backupFile = path.join(dir, 'disable-autopilot-backup.json');
    expect(getConfig().ui.geminiQuotaAutopilot).toBe(false);
    electronMocks.dialogSave.mockResolvedValueOnce({ canceled: false, filePath: backupFile });
    const exported = await electronMocks.handlers.get('settings:export')!(null, { includeKeys: false }) as { ok: boolean };
    expect(exported).toMatchObject({ ok: true });

    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiQuotaAutopilot: true } });
    const { session: sImport } = await startPrimeSession({ browserId: browserC, proof: proofC, conversationId: 'd100000000000022', docId: 'doc-imp' });
    await switchGeminiAndResume(sImport.id, slotB, { automatic: true });
    const importTok = continuationForSession(sImport.id)!.token;
    electronMocks.dialogOpen.mockResolvedValueOnce({ canceled: false, filePaths: [backupFile] });
    const pick = await electronMocks.handlers.get('settings:importPick')!(null, undefined) as { ok: boolean; data: { token: string } };
    expect(pick).toMatchObject({ ok: true });
    const applied = await electronMocks.handlers.get('settings:importApply')!(null, { token: pick.data.token, includeKeys: false }) as { ok: boolean };
    expect(applied).toMatchObject({ ok: true });
    expect(getConfig().ui.geminiQuotaAutopilot).toBe(false);
    expect(continuationByToken(importTok)?.state).toBe('aborted');
  });

  it('enforces durable Stop, intentRevision, and autopilot-off commit fences (including post-I/O & crash recovery) without restoring old source grants', async () => {
    const browserA = 'profencebrowser00001';
    const browserB = 'profencebrowser00002';
    const slotA = 'slot-profence1111';
    const slotB = 'slot-profence2222';
    const proofA = await enrollSlot({ slotId: slotA, tier: 'pro', label: 'Pro Fence A', browserId: browserA, select: true });
    const proofB = await enrollSlot({ slotId: slotB, tier: 'pro', label: 'Pro Fence B', browserId: browserB, select: false });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-a', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotA, accountTier: 'pro', passive: true });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-b', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotB, accountTier: 'pro', passive: true });

    // Also exercise direct cancelAutomaticResumesNow() call on an undispatched quota continuation.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiQuotaAutopilot: true } });
    const { session: sDirectCancel } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: 'e100000000000099', docId: 'doc-direct-cancel' });
    await switchGeminiAndResume(sDirectCancel.id, slotB, { automatic: true });
    const directTok = continuationForSession(sDirectCancel.id)!.token;
    expect(await cancelAutomaticResumesNow()).toBe(1);
    expect(continuationByToken(directTok)?.state).toBe('aborted');
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiQuotaAutopilot: false } });
    await selectGeminiEnrollment(slotA);

    // Case A: Durable Stop / setChatBlocked(sourceConv, true) before ACK blocks commit & Prime activation, and never restores old source grants.
    const sourceA = 'e100000000000001';
    const { session: sessA, inputId: inputA, ackSource: srcDocA } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceA });
    const spawned = spawn({ caller: { conversationId: sourceA }, workers: [{ task: 'Keep swarm on source until committed', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }] });
    await switchGeminiAndResume(sessA.id, slotB);
    const contA = continuationForSession(sessA.id)!;
    const cmdA = pendingCommands().find(c => c.what === `resume:${sessA.id}`)!;
    const redeemedA = await redeemPlacement(cmdA.id, browserB, proofB, 'client-fence-a', 'doc-fence-a');
    expect(redeemedA.redeem.status).toBe(200);

    setChatBlocked(sourceA, true);
    const destA = 'e200000000000001';
    const resA = await completeDestinationAck({
      token: contA.token, commandId: cmdA.id, browserId: browserB, proof: proofB,
      client: 'client-fence-a', destConv: destA, openingSource: redeemedA.openingSource
    });
    expect(resA.ack.status).toBe(200);
    expect(resA.ack.body).toMatchObject({ ok: true, committed: false, outcome: 'terminal-failure' });
    expect(resA.ack.body.geminiPrime).not.toBe(true);
    expect((await getSession(sessA.id))?.conversationId).toBe(sourceA);
    expect(primeConversation(spawned.runId)).not.toBe(destA);
    // Old source MCP Prime lease was revoked at failover freeze and MUST NOT be restored!
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: browserA, geminiProof: proofA, body: { scope: 'prime', conversationId: sourceA, agentCommandId: inputA, source: srcDocA }
    })).status).toBe(409);

    // Case B1: Pre-writeSummary fence trips shouldCommit() -> aborts cleanly without touching meta.json or projections.
    await selectGeminiEnrollment(slotA);
    const sourceB1 = 'e100000000000012';
    const { session: sessB1 } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceB1, docId: 'doc-src-b1' });
    setWorkspaceFor(`chat:${sourceB1}`, { virtual: '/workspace', real: workspaceDir });
    const spawnedB1 = spawn({ caller: { conversationId: sourceB1 }, workers: [{ task: 'Pre-write swarm stays on sourceB1', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }] });
    const realRebind = sessionStore.rebindSession;
    await switchGeminiAndResume(sessB1.id, slotB);
    const contB1 = continuationForSession(sessB1.id)!;
    const cmdB1 = pendingCommands().find(c => c.what === `resume:${sessB1.id}`)!;
    const redeemedB1 = await redeemPlacement(cmdB1.id, browserB, proofB, 'client-fence-b1', 'doc-fence-b1');
    expect(redeemedB1.redeem.status).toBe(200);

    const spyPreWrite = vi.spyOn(sessionStore, 'rebindSession').mockImplementationOnce(async (sid, from, to, handoffId, options) => {
      await bumpSessionIntentRevisionNow(sid);
      return realRebind(sid, from, to, handoffId, options);
    });
    const destB1 = 'e200000000000012';
    const resB1 = await completeDestinationAck({
      token: contB1.token, commandId: cmdB1.id, browserId: browserB, proof: proofB,
      client: 'client-fence-b1', destConv: destB1, openingSource: redeemedB1.openingSource
    });
    spyPreWrite.mockRestore();
    expect(resB1.ack.status).toBe(200);
    expect(resB1.ack.body).toMatchObject({ ok: true, committed: false, outcome: 'terminal-failure' });
    expect(resB1.ack.body.geminiPrime).not.toBe(true);
    expect((await getSession(sessB1.id))?.conversationId).toBe(sourceB1);
    expect(primeConversation(spawnedB1.runId)).toBe(sourceB1);
    expect(agentForOwnedConversation(sourceB1)).toBe(PRIME_ID);
    expect(agentForOwnedConversation(destB1)).toBeNull();
    expect(workspaceForChat(sourceB1)?.real).toBe(workspaceDir);
    expect(workspaceForChat(destB1)).toBeNull();

    // Case B2: Post-writeSummary mid-I/O fence (after meta.json wrote destB2) -> converges all projections onto destB2,
    // propagates durable Stop block onto destB2, and withholds Gemini Prime lease on destB2!
    await selectGeminiEnrollment(slotA);
    const sourceB2 = 'e100000000000002';
    const { session: sessB2 } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceB2, docId: 'doc-src-b2' });
    setWorkspaceFor(`chat:${sourceB2}`, { virtual: '/workspace', real: workspaceDir });
    const spawnedB2 = spawn({ caller: { conversationId: sourceB2 }, workers: [{ task: 'Converge swarm cleanly on destB2', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }] });
    await switchGeminiAndResume(sessB2.id, slotB);
    const contB2 = continuationForSession(sessB2.id)!;
    const cmdB2 = pendingCommands().find(c => c.what === `resume:${sessB2.id}`)!;
    const redeemedB2 = await redeemPlacement(cmdB2.id, browserB, proofB, 'client-fence-b2', 'doc-fence-b2');
    expect(redeemedB2.redeem.status).toBe(200);

    const spyPostWrite = vi.spyOn(sessionStore, 'rebindSession').mockImplementationOnce(async (sid, from, to, handoffId, options) => {
      const moved = await realRebind(sid, from, to, handoffId, options);
      await bumpSessionIntentRevisionNow(sid);
      setChatBlocked(from!, true);
      return moved;
    });
    const destB2 = 'e200000000000002';
    const resB2 = await completeDestinationAck({
      token: contB2.token, commandId: cmdB2.id, browserId: browserB, proof: proofB,
      client: 'client-fence-b2', destConv: destB2, openingSource: redeemedB2.openingSource
    });
    spyPostWrite.mockRestore();
    expect(resB2.ack.status).toBe(200);
    expect(resB2.ack.body).toMatchObject({ ok: true, committed: true });
    expect(resB2.ack.body.geminiPrime).not.toBe(true);
    expect(continuationByToken(contB2.token)?.state).toBe('committed');
    expect((await getSession(sessB2.id))?.conversationId).toBe(destB2);
    expect(workspaceForChat(destB2)?.real).toBe(workspaceDir);
    expect(primeConversation(spawnedB2.runId)).toBe(destB2);
    expect(agentForOwnedConversation(destB2)).toBe(PRIME_ID);
    expect(isChatBlocked(destB2)).toBe(true);
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: browserB, geminiProof: proofB, body: { scope: 'prime', conversationId: destB2, agentCommandId: cmdB2.id, source: resB2.destSource }
    }))).toMatchObject({ status: 403, body: { error: 'gemini_prime_scope_unverified' } });

    // Case C1: Crash recovery on persisted `committing` record still attached to sourceC whose intentRevision is stale aborts cleanly.
    await selectGeminiEnrollment(slotA);
    const sourceC = 'e100000000000003';
    const { session: sessC } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceC, docId: 'doc-src-c' });
    await switchGeminiAndResume(sessC.id, slotB);
    const contC = continuationForSession(sessC.id)!;
    await claimContinuationNow(contC.token, 'crash-claim');
    const snap = snapshotContinuations();
    const crashedEntry = snap.entries.find(e => e.token === contC.token)!;
    crashedEntry.state = 'committing';
    crashedEntry.to = 'e200000000000003';
    snap.intentRevisions = { ...(snap.intentRevisions ?? {}), [sessC.id]: (crashedEntry.intentRevision ?? 0) + 1 };
    await restoreContinuations(snap);
    expect(continuationByToken(contC.token)?.state).toBe('aborted');
    expect(await commitContinuationResult(contC.token, 'e200000000000003')).toMatchObject({ status: 'rejected' });

    // Case C2: Crash recovery after rebindSession ALREADY wrote destC2 while Stop & intentRevision fence tripped
    // must still converge projections (workspace & primeConversation) and propagate durable Stop onto destC2 without activating Prime!
    await selectGeminiEnrollment(slotA);
    const sourceC2 = 'e100000000000004';
    const destC2 = 'e200000000000004';
    const { session: sessC2 } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceC2, docId: 'doc-src-c2' });
    setWorkspaceFor(`chat:${sourceC2}`, { virtual: '/workspace', real: workspaceDir });
    const spawnedC2 = spawn({ caller: { conversationId: sourceC2 }, workers: [{ task: 'Crash recovery swarm on destC2', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }] });
    await switchGeminiAndResume(sessC2.id, slotB);
    const contC2 = continuationForSession(sessC2.id)!;
    await claimContinuationNow(contC2.token, 'crash-claim-2');
    expect(await realRebind(sessC2.id, sourceC2, destC2, contC2.handoffId ?? undefined)).toBe(true);
    setChatBlocked(sourceC2, true);
    const snapC2 = snapshotContinuations();
    const crashedC2 = snapC2.entries.find(e => e.token === contC2.token)!;
    crashedC2.state = 'committing';
    crashedC2.to = destC2;
    snapC2.intentRevisions = { ...(snapC2.intentRevisions ?? {}), [sessC2.id]: (crashedC2.intentRevision ?? 0) + 1 };
    await restoreContinuations(snapC2);
    expect(continuationByToken(contC2.token)?.state).toBe('committed');
    expect(workspaceForChat(destC2)?.real).toBe(workspaceDir);
    expect(primeConversation(spawnedC2.runId)).toBe(destC2);
    expect(agentForOwnedConversation(destC2)).toBe(PRIME_ID);
    expect(isChatBlocked(destC2)).toBe(true);
    const retryC2 = await commitContinuationResult(contC2.token, destC2);
    expect(retryC2).toMatchObject({ status: 'already-committed', conversationId: destC2 });
    expect((retryC2 as { activationFenced?: string }).activationFenced).toBeTruthy();
  });

  it('prevents cross-conversation mutating tool replay across G6 switch, enforces call_id_conflict & call_outcome_unknown, and allows read-only tools', async () => {
    const browserA = 'proreplaybrowser0001';
    const browserB = 'proreplaybrowser0002';
    const slotA = 'slot-prorep111111';
    const slotB = 'slot-prorep222222';
    const proofA = await enrollSlot({ slotId: slotA, tier: 'pro', label: 'Pro Rep A', browserId: browserA, select: true });
    const proofB = await enrollSlot({ slotId: slotB, tier: 'pro', label: 'Pro Rep B', browserId: browserB, select: false });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-a', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotA, accountTier: 'pro', passive: true });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-b', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotB, accountTier: 'pro', passive: true });

    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: true };
    });
    // Point core to live MCP server and desktop to an unreachable port to create an in-ledger unresolved ('admitted') mutating call!
    publishBridgeMcpEndpoint({ core: mcpEndpoint.urls.core, desktop: 'http://127.0.0.1:1/mcp/desktop/dead' });

    const sourceConv = 'f100000000000001';
    const { session, inputId, ackSource } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceConv });
    const targetFile = path.join(workspaceDir, 'idempotent.txt');
    const patchV1 = '*** Begin Patch\n*** Add File: /workspace/idempotent.txt\n+original-from-conv-a\n*** End Patch';

    // 1. Execute mutating tool (`apply_patch`) on sourceConv with callId 'mut-g6-1'.
    const firstMut = await request('POST', '/mcp-bridge/call', {
      browser: browserA,
      geminiProof: proofA,
      body: {
        callId: 'mut-g6-1',
        conversationId: sourceConv,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: patchV1 },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(firstMut.status).toBe(200);
    expect(firstMut.body.ok).toBe(true);
    expect(await fs.readFile(targetFile, 'utf8')).toBe('original-from-conv-a\n');

    // Overwrite file locally to prove subsequent cross-conv replay returns cached result without re-executing!
    await fs.writeFile(targetFile, 'post-execution-sentinel\n', 'utf8');

    // 2. Execute mutating desktop call (`write_clipboard`) that admits then fails transport -> stays 'admitted' (unknown outcome)!
    const unknownCall = await request('POST', '/mcp-bridge/call', {
      browser: browserA,
      geminiProof: proofA,
      body: {
        callId: 'mut-unknown-cross-1',
        conversationId: sourceConv,
        surface: 'desktop',
        name: 'write_clipboard',
        arguments: { text: 'ambiguous clipboard write' },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(unknownCall).toMatchObject({ status: 503, body: { error: 'call_outcome_unknown', callId: 'mut-unknown-cross-1' } });

    // 3. Execute read-only tool on sourceConv with callId 'read-g6-1'.
    const firstRead = await request('POST', '/mcp-bridge/call', {
      browser: browserA,
      geminiProof: proofA,
      body: {
        callId: 'read-g6-1',
        conversationId: sourceConv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/idempotent.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(firstRead.status).toBe(200);

    // 4. G6 switch sourceConv -> destConv and commit Prime.
    await switchGeminiAndResume(session.id, slotB);
    const cont = continuationForSession(session.id)!;
    const cmd = pendingCommands().find(c => c.what === `resume:${session.id}`)!;
    const redeemed = await redeemPlacement(cmd.id, browserB, proofB, 'client-rep', 'doc-rep');
    const destConv = 'f200000000000002';
    const acked = await completeDestinationAck({
      token: cont.token, commandId: cmd.id, browserId: browserB, proof: proofB,
      client: 'client-rep', destConv, openingSource: redeemed.openingSource
    });
    expect(acked.ack.body).toMatchObject({ committed: true, geminiPrime: true });

    // 5. Replay exact same mutating callId & requestFingerprint from destConv -> cached 200 without re-executing!
    const replayMut = await request('POST', '/mcp-bridge/call', {
      browser: browserB,
      geminiProof: proofB,
      body: {
        callId: 'mut-g6-1',
        conversationId: destConv,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: patchV1 },
        agentCommandId: cmd.id,
        provider: 'gemini',
        source: acked.destSource
      }
    });
    expect(replayMut.status).toBe(200);
    expect(replayMut.body).toEqual(firstMut.body);
    expect(await fs.readFile(targetFile, 'utf8')).toBe('post-execution-sentinel\n');

    // 6. Same mutating callId on destConv with DIFFERENT args -> 409 call_id_conflict!
    const conflictMut = await request('POST', '/mcp-bridge/call', {
      browser: browserB,
      geminiProof: proofB,
      body: {
        callId: 'mut-g6-1',
        conversationId: destConv,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/other.txt\n+changed\n*** End Patch' },
        agentCommandId: cmd.id,
        provider: 'gemini',
        source: acked.destSource
      }
    });
    expect(conflictMut).toMatchObject({ status: 409, body: { error: 'call_id_conflict' } });

    // 7. Retry unresolved/unknown mutating callId from destConv -> 409 call_outcome_unknown!
    const unknownReplay = await request('POST', '/mcp-bridge/call', {
      browser: browserB,
      geminiProof: proofB,
      body: {
        callId: 'mut-unknown-cross-1',
        conversationId: destConv,
        surface: 'desktop',
        name: 'write_clipboard',
        arguments: { text: 'ambiguous clipboard write' },
        agentCommandId: cmd.id,
        provider: 'gemini',
        source: acked.destSource
      }
    });
    expect(unknownReplay).toMatchObject({ status: 409, body: { error: 'call_outcome_unknown', callId: 'mut-unknown-cross-1' } });

    // 8. Read-only calls keep executing fresh across conversations without cross-conversation mutating lock!
    const freshRead = await request('POST', '/mcp-bridge/call', {
      browser: browserB,
      geminiProof: proofB,
      body: {
        callId: 'read-g6-1',
        conversationId: destConv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/idempotent.txt'] },
        agentCommandId: cmd.id,
        provider: 'gemini',
        source: acked.destSource
      }
    });
    expect(freshRead.status).toBe(200);
    expect(JSON.stringify(freshRead.body)).toContain('post-execution-sentinel');
  });

  it('preserves targetSlotId & strictModelConfirmation on destinationLost / resumeFromSavedSummary and prefers open continuation over stale sessionTokens cache', async () => {
    const browserA = 'proretrybrowser00001';
    const browserB = 'proretrybrowser00002';
    const slotA = 'slot-proretry1111';
    const slotB = 'slot-proretry2222';
    const proofA = await enrollSlot({ slotId: slotA, tier: 'pro', label: 'Pro Retry A', browserId: browserA, select: true });
    const proofB = await enrollSlot({ slotId: slotB, tier: 'pro', label: 'Pro Retry B', browserId: browserB, select: false });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-a', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotA, accountTier: 'pro', passive: true });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-b', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotB, accountTier: 'pro', passive: true });

    // [P1-1a] /compact destinationLost:true preserves targetSlotId and strictModelConfirmation:true.
    const { session } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: 'a710000000000001', docId: 'doc-p1-1a' });
    await switchGeminiAndResume(session.id, slotB);
    const cont = continuationForSession(session.id)!;
    expect(cont.handoffId).toBeTruthy();
    const firstCmd = pendingCommands().find(c => c.what === `resume:${session.id}`)!;

    const redeemed = await redeemPlacement(firstCmd.id, browserB, proofB, 'lost-client', 'doc-lost');
    expect(redeemed.redeem.status).toBe(200);
    expect(redeemed.redeem.body.command).toMatchObject({ strictModelConfirmation: true });
    const attempt = await request('POST', '/compact', {
      browser: browserB, geminiProof: proofB,
      body: { token: cont.token, commandId: firstCmd.id, client: 'lost-client', provider: 'gemini', source: redeemed.openingSource, destinationAttempt: true }
    });
    expect(attempt.status).toBe(200);
    const lost = await request('POST', '/compact', {
      browser: browserB, geminiProof: proofB,
      body: { token: cont.token, commandId: firstCmd.id, client: 'lost-client', provider: 'gemini', source: redeemed.openingSource, destinationLost: true }
    });
    expect(lost).toMatchObject({ status: 200, body: { released: true } });

    const requeuedCmd = pendingCommands().find(c => c.what === `resume:${session.id}`)!;
    expect(requeuedCmd.id).not.toBe(firstCmd.id);
    // Even if slotA becomes active on disk, preserved targetSlotId === slotB still rejects slotA hijack (409)!
    expect(mainGeminiBrowserOwner.selectSlot(slotA)).toBe(true);
    await selectGeminiEnrollment(slotA);
    expect((await redeemPlacement(requeuedCmd.id, browserA, proofA, 'hijack-a', 'doc-hijack-a')).redeem.status).toBe(409);
    expect(mainGeminiBrowserOwner.selectSlot(slotB)).toBe(true);
    await selectGeminiEnrollment(slotB);
    const redeemedRequeued = await redeemPlacement(requeuedCmd.id, browserB, proofB, 'requeued-client', 'doc-requeued');
    expect(redeemedRequeued.redeem.status).toBe(200);
    expect(redeemedRequeued.redeem.body.command).toMatchObject({ strictModelConfirmation: true });

    // [P1-1b] Cancel then resumeFromSavedSummary on Gemini keeps strictModelConfirmation:true.
    expect(await cancelResumeNow(session.id)).toBe(true);
    await resumeFromSavedSummary(session.id, cont.handoffId!);
    const reopenedCmd = pendingCommands().find(c => c.what === `resume:${session.id}`)!;

    // Commit reopenedCmd so sessionTokens now caches its committed token (`oldTok`).
    const redeemed2 = await redeemPlacement(reopenedCmd.id, browserB, proofB, 'client-commit-1', 'doc-commit-1');
    expect(redeemed2.redeem.status).toBe(200);
    expect(redeemed2.redeem.body.command).toMatchObject({ strictModelConfirmation: true });
    const reopenedCont = continuationForSession(session.id)!;
    const ack1 = await completeDestinationAck({
      token: reopenedCont.token, commandId: reopenedCmd.id, browserId: browserB, proof: proofB,
      client: 'client-commit-1', destConv: 'a720000000000001', openingSource: redeemed2.openingSource
    });
    expect(ack1.ack.body).toMatchObject({ committed: true, geminiPrime: true });
    expect(continuationByToken(reopenedCont.token)?.state).toBe('committed');

    // [P1-2] Second handoff opens a NEW continuation BEFORE queueResumeCommand updates sessionTokens;
    // cancelResume & cancelResumeNow must cancel the newly opened continuation rather than reading stale `oldTok`!
    const secondOpenedA = await openLocalHistoryResumeNow(session.id, {
      reason: 'quota_failover', requestedModel: { model: 'neon-a', reasoningEffort: 'high' }
    });
    expect(secondOpenedA).toBeTruthy();
    expect(continuationForSession(session.id)?.token).toBe(secondOpenedA!.token);
    expect(cancelResume(session.id)).toBe(true);
    expect(continuationByToken(secondOpenedA!.token)?.state).toBe('aborted');
    expect(continuationByToken(reopenedCont.token)?.state).toBe('committed');

    const secondOpenedB = await openLocalHistoryResumeNow(session.id, {
      reason: 'quota_failover', requestedModel: { model: 'neon-b', reasoningEffort: 'high' }
    });
    expect(secondOpenedB).toBeTruthy();
    expect(continuationForSession(session.id)?.token).toBe(secondOpenedB!.token);
    expect(await cancelResumeNow(session.id)).toBe(true);
    expect(continuationByToken(secondOpenedB!.token)?.state).toBe('aborted');
    expect(continuationForSession(session.id)).toBeNull();
  });

  it('revokes cross-conversation mutating replay when projectLock or secretsShield changes under geminiContextMode without re-executing', async () => {
    const browserA = 'procontextrep000001';
    const browserB = 'procontextrep000002';
    const slotA = 'slot-proctxrep111';
    const slotB = 'slot-proctxrep222';
    const proofA = await enrollSlot({ slotId: slotA, tier: 'pro', label: 'Pro Ctx Rep A', browserId: browserA, select: true });
    const proofB = await enrollSlot({ slotId: slotB, tier: 'pro', label: 'Pro Ctx Rep B', browserId: browserB, select: false });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-a', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotA, accountTier: 'pro', passive: true });
    observeGeminiModels({ ok: true, state: 'open', modes: [{ modeId: 'neon-b', label: '4 Neon', enabled: true, efforts: ['high'] }] }, { slotId: slotB, accountTier: 'pro', passive: true });

    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, geminiContextMode: true, secretsShield: false, projectLock: false }
    });
    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: true };
    });
    publishBridgeMcpEndpoint({ core: mcpEndpoint.urls.core });

    const sourceConv = 'b810000000000001';
    const destConv = 'b820000000000002';
    const { session, inputId, ackSource } = await startPrimeSession({ browserId: browserA, proof: proofA, conversationId: sourceConv });
    const secretFile = path.join(workspaceDir, 'p2-secret.txt');
    const patchSecret = '*** Begin Patch\n*** Add File: /workspace/p2-secret.txt\n+from-context-conv-a\n*** End Patch';

    const firstMut = await request('POST', '/mcp-bridge/call', {
      browser: browserA,
      geminiProof: proofA,
      body: {
        callId: 'mut-p2-1',
        conversationId: sourceConv,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: patchSecret },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(firstMut.status).toBe(200);
    await fs.writeFile(secretFile, 'edited-sentinel\n', 'utf8');

    // G6 switch to destConv and commit Prime.
    await switchGeminiAndResume(session.id, slotB);
    const cont = continuationForSession(session.id)!;
    const cmd = pendingCommands().find(c => c.what === `resume:${session.id}`)!;
    const redeemed = await redeemPlacement(cmd.id, browserB, proofB, 'client-ctx-rep', 'doc-ctx-rep');
    const acked = await completeDestinationAck({
      token: cont.token, commandId: cmd.id, browserId: browserB, proof: proofB,
      client: 'client-ctx-rep', destConv, openingSource: redeemed.openingSource
    });
    expect(acked.ack.body).toMatchObject({ committed: true, geminiPrime: true });

    // Before revocation: same scope across G6 allows cached replay without re-executing.
    const unrevokedReplay = await request('POST', '/mcp-bridge/call', {
      browser: browserB,
      geminiProof: proofB,
      body: {
        callId: 'mut-p2-1',
        conversationId: destConv,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: patchSecret },
        agentCommandId: cmd.id,
        provider: 'gemini',
        source: acked.destSource
      }
    });
    expect(unrevokedReplay.status).toBe(200);
    expect(unrevokedReplay.body).toEqual(firstMut.body);
    expect(await fs.readFile(secretFile, 'utf8')).toBe('edited-sentinel\n');

    // Revoke scope via secretsShield & projectLock -> replay MUST return revokedContextResult without re-executing!
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, geminiContextMode: true, secretsShield: true, projectLock: true }
    });
    const revokedReplay = await request('POST', '/mcp-bridge/call', {
      browser: browserB,
      geminiProof: proofB,
      body: {
        callId: 'mut-p2-1',
        conversationId: destConv,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: patchSecret },
        agentCommandId: cmd.id,
        provider: 'gemini',
        source: acked.destSource
      }
    });
    expect(revokedReplay).toMatchObject({
      status: 403,
      body: { error: 'gemini_prime_tool_disabled', callId: 'mut-p2-1', completed: true }
    });
    expect(await fs.readFile(secretFile, 'utf8')).toBe('edited-sentinel\n');
  });
});
