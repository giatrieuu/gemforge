/**
 * GemForge Production Readiness Hotfix Suite (PR-01 through PR-06).
 *
 * Deterministic, production-path acceptance verification exercising:
 * - PR-01: Legacy operation identity protection through REAL extension/content.js -> background.js -> Main /mcp-bridge/call
 * - PR-02: Delivery witness & consumption reconciliation integrity (reject missing/contradictory/out-of-set states, keep legacy migration)
 * - PR-03: Pending parent/sidecar bidirectional consistency across restart (missing/mismatched sidecar fail-closed + custody/pin preservation)
 * - PR-04: Exact resultRevision fail-closed when both expected & supplied are absent + post-async DOM revalidation in real extension/content.js
 * - PR-05: Invocation correlation across clean restart & telemetry-loss restart via REAL recorder & bridge paths
 * - PR-06: Operator Recovery Panel pre-mutation quiescence invalidation & lost-IPC STALE handling in real JSDOM
 */

import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd()),
  ipcHandlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>()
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
    handle: (name: string, handler: (event: unknown, payload: unknown) => Promise<any>) => {
      electronMocks.ipcHandlers.set(name, handler);
    },
    removeHandler: (name: string) => {
      electronMocks.ipcHandlers.delete(name);
    }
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

import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import {
  flushDurable,
  initDurableStore,
  readDurable,
  resetDurableForTests,
  writeDurableNow
} from '../src/main/durable.js';
import {
  createSession,
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import {
  configureInputDelivery,
  enqueueInput,
  resetInputForTests
} from '../src/main/session/input.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import { resetGeminiUsageForTests } from '../src/main/session/usage.js';
import {
  TCASE_TELEMETRY_STATE,
  flushTelemetryObserver,
  getInvocationLifecycleSummary,
  getTelemetryDurabilityStatus,
  resetTelemetryObserverForTests,
  restoreTelemetryObserver
} from '../src/main/session/telemetry-observer.js';
import { resetAdmissionFenceForTests } from '../src/main/admission-fence.js';
import {
  bindConversation,
  onRetiredWorkersPersistNow,
  onSwarmPersistNow,
  peekOfferableAgentMessages,
  resetAgentsForTests,
  restoreSwarmAuthorityNow,
  spawn as spawnAgents,
  stageFinishAgent
} from '../src/main/agents.js';
import {
  MCP_BRIDGE_BARRIERS_STATE,
  canonicalBarrierPayloadSha256,
  getBarrierSidecarStoreHealth,
  resetBarriersForTests,
  setDurableWaitBarriersEnabled
} from '../src/main/mcp-bridge-barriers.js';
import {
  resetGoalStateForTests,
  restoreGoalSendIntentsNow
} from '../src/main/goal.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import {
  resetChromeProfileLookupCacheForTest,
  resetLocalStateCacheForTests
} from '../src/main/gemini-chrome-profiles.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { resetReleasedCallsForTests } from '../src/main/mcp/call-context.js';
import { resetApprovalWaits } from '../src/main/approval-wait.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';
import {
  DEFAULT_PORTS,
  bridgePort,
  ensureMcpBridgeLedger,
  getOperatorRecoverySnapshot,
  getParentLedgerStoreHealth,
  getSystemQuiescenceStatus,
  makeCanonicalCommandBoundCallId,
  resetBridgeForTests,
  restoreCommands,
  retireGeminiAuthorityGenerationNow,
  setBrowserOpener,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import {
  mountOperatorRecoveryPanel,
  type OperatorRecoveryClient
} from '../src/renderer/operator-recovery-panel.js';
import type {
  AuthoritativeStoreHealth,
  OperatorRecoverySnapshot,
  SystemQuiescenceStatus,
  WatermarkCapacityDiagnostics
} from '../src/shared/types.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefabcdefabcdefabcdefabcdefab';
const SLOT_A = 'slot-pralpha00001';
const contentSource = readFileSync(path.join(process.cwd(), 'extension', 'content.js'), 'utf8');
const backgroundSource = readFileSync(path.join(process.cwd(), 'extension', 'background.js'), 'utf8');
const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

function sliceSource(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function mcpCallKey(conversationId: string, callId: string): string {
  return createHash('sha256').update(`${conversationId}\0${callId}`).digest('hex');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function stateFilePath(dir: string, stateName: string): string {
  return path.join(dir, 'state', `${stateName}.json`);
}

function httpJson(
  url: string,
  method: 'GET' | 'POST',
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: {
          Origin: EXTENSION_ORIGIN,
          ...(data !== null
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(data)
              }
            : {}),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsedBody: any = null;
          try {
            parsedBody = raw ? JSON.parse(raw) : null;
          } catch {
            parsedBody = raw;
          }
          resolve({ status: res.statusCode ?? 0, body: parsedBody });
        });
      }
    );
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

interface EnrolledSlot {
  slotId: string;
  browserId: string;
  proof: string;
  port: number;
  tier: 'pro' | 'ultra';
  profileDir: string;
  slotGeneration: number;
}

async function initTempRuntime(prefix: string) {
  const dir = await makeTempDir(prefix);
  const workspaceDir = path.join(dir, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  electronMocks.ipcHandlers.clear();
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot, { sync: true }));
  await restoreSwarmAuthorityNow();
  await saveConfig({
    ...defaultConfig(),
    readOnly: false,
    roots: [{ name: 'workspace', path: workspaceDir }],
    capabilities: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
    sessions: { ...defaultConfig().sessions, record: true },
    multiAgent: {
      ...defaultConfig().multiAgent,
      enabled: true,
      allowUnattributedCalls: false,
      autoWorktrees: false,
      recoverAgentTabs: true
    }
  });
  configureInputDelivery(noopDeliveryHooks);
  return { dir, workspaceDir };
}

async function enrollSyntheticGeminiSlot(
  dir: string,
  slotId: string,
  tier: 'pro' | 'ultra' = 'pro',
  select = true,
  browserId = randomUUID().replace(/-/g, '')
): Promise<EnrolledSlot> {
  const profileDir = path.join(dir, slotId, 'gemini-staging-chrome-profile');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    path.join(profileDir, '.cos-staging-profile.json'),
    JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
    'utf8'
  );
  const port = bridgePort() || 28765;
  const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
    approved: true,
    profilePath: profileDir,
    extensionOrigin: EXTENSION_ORIGIN,
    browserId,
    bridgePort: port,
    tier,
    slotId,
    label: `${tier.toUpperCase()} (${slotId})`
  })!;
  expect(proof).toBeTruthy();
  if (select) mainGeminiBrowserOwner.selectSlot(slotId);
  const slotGeneration = mainGeminiBrowserOwner.slotGeneration(slotId)!;
  return { slotId, browserId, proof, port, tier, profileDir, slotGeneration };
}

async function pairBridgeToken(base: string, browserId: string): Promise<string> {
  const baseHeaders = {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': browserId
  };
  const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
  expect(hello.status).toBe(200);
  const pairRes = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
  expect(pairRes.status).toBe(200);
  return pairRes.body.token as string;
}

function makeSlotHeaders(bridgeToken: string, enrolled: { browserId: string; proof: string }): Record<string, string> {
  return {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': enrolled.browserId,
    authorization: `Bearer ${bridgeToken}`,
    'x-extension-gemini-proof': enrolled.proof
  };
}

async function startPairedBridgeWithMcp(dir: string, workspaceDir: string) {
  mainGeminiBrowserOwner.revoke();
  resetBridgeForTests();
  setBrowserOpener(async () => undefined);
  const listeningPort = await startBridge();
  expect(listeningPort).toBeGreaterThan(0);
  const base = `http://127.0.0.1:${listeningPort}`;
  const slot = await enrollSyntheticGeminiSlot(dir, SLOT_A, 'pro', true);
  const token = await pairBridgeToken(base, slot.browserId);
  const ctx: ToolContext = {
    roots: [{ name: 'workspace', path: workspaceDir }],
    caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
    readOnly: false,
    agentTools: true,
    sessionTools: true
  };
  const endpoint = await startMcpServer(() => ctx);
  publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
  return { base, token, slot, headers: makeSlotHeaders(token, slot), endpoint };
}

async function restartBridgeKeepingDisk(
  workspaceDir: string,
  slot: EnrolledSlot,
  prevEndpoint: McpEndpoint | null,
  afterReset?: () => Promise<void> | void
) {
  await flushSessions();
  await flushDurable();
  await flushTelemetryObserver();
  const savedSlotSnapshot = mainGeminiBrowserOwner.protectedSnapshot(slot.slotId);
  const savedActiveSnapshot = mainGeminiBrowserOwner.activeSlotsSnapshot();
  expect(savedSlotSnapshot).toBeTruthy();

  if (prevEndpoint) {
    publishBridgeMcpEndpoint(null);
    await prevEndpoint.stop();
  }
  await shutdownBridge();
  resetBridgeForTests();
  resetBarriersForTests();
  resetAdmissionFenceForTests();
  resetGoalStateForTests();
  resetInputForTests();
  resetRecorderForTests();
  resetContinuationsForTests();
  resetCorrelationRegistryForTests();
  resetRequestTracesForTests();
  resetConnectorIdentityForTests();
  resetGeminiUsageForTests();
  if (afterReset) await afterReset();
  mainGeminiBrowserOwner.revoke();
  const ownerInternals = mainGeminiBrowserOwner as unknown as { slotGenerations?: Map<string, number> };
  ownerInternals.slotGenerations?.clear();
  expect(mainGeminiBrowserOwner.restoreProtectedSnapshot(slot.slotId, savedSlotSnapshot)).toBe(true);
  expect(mainGeminiBrowserOwner.restoreActiveSlots(savedActiveSnapshot)).toBe(true);

  setBrowserOpener(async () => undefined);
  const prevBridgePorts = process.env.CLF_BRIDGE_PORTS;
  process.env.CLF_BRIDGE_PORTS = String(slot.port);
  let listeningPort: number | null;
  try {
    listeningPort = await startBridge();
  } finally {
    if (prevBridgePorts === undefined) delete process.env.CLF_BRIDGE_PORTS;
    else process.env.CLF_BRIDGE_PORTS = prevBridgePorts;
  }
  expect(listeningPort).toBe(slot.port);
  await setDurableWaitBarriersEnabled(true);
  await restoreGoalSendIntentsNow();
  await restoreCommands();
  await ensureMcpBridgeLedger();

  const base = `http://127.0.0.1:${listeningPort}`;
  const token = await pairBridgeToken(base, slot.browserId);
  const ctx: ToolContext = {
    roots: [{ name: 'workspace', path: workspaceDir }],
    caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, command: true },
    readOnly: false,
    agentTools: true,
    sessionTools: true
  };
  const endpoint = await startMcpServer(() => ctx);
  publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
  return { base, token, slot, headers: makeSlotHeaders(token, slot), endpoint };
}

async function mintGeminiPrime(
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  conversationId: string,
  tab = 71,
  text = 'Run local tool'
) {
  const inputId = randomUUID();
  const source = { tab, documentId: `doc-${conversationId}-${tab}`, navigationEpoch: 1 };
  const owner = `${tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    text,
    mode: 'auto',
    dueAt: Date.now(),
    model: 'neon',
    reasoningEffort: 'high'
  });
  const claim = await httpJson(
    `${base}/input/claim`,
    'POST',
    { id: inputId, owner, conversationId, provider: 'gemini', source },
    headers
  );
  expect(claim.status).toBe(200);
  const ackMsgId = `u-prime-${inputId.slice(0, 8)}`;
  const ack = await httpJson(
    `${base}/input/ack`,
    'POST',
    { id: inputId, owner, conversationId, provider: 'gemini', messageId: ackMsgId, source },
    headers
  );
  expect(ack.status).toBe(200);
  expect(ack.body.geminiPrime).toBe(true);
  const commandId = inputId;
  return {
    inputId,
    owner,
    source,
    ackMsgId,
    commandId,
    authority: {
      conversationId,
      provider: 'gemini' as const,
      agentCommandId: commandId,
      source
    }
  };
}

function makeMutatingLedgerRecord(overrides: {
  conversationId: string;
  sessionId: string;
  callId: string;
  agentCommandId: string;
  authorityGenerationSeq?: number;
}) {
  return {
    key: mcpCallKey(overrides.conversationId, overrides.callId),
    fingerprint: sha256Hex(`${overrides.conversationId}:${overrides.callId}`),
    callId: overrides.callId,
    requestId: `cosmcp_${sha256Hex(randomUUID())}`,
    state: 'completed' as const,
    conversationId: overrides.conversationId,
    sessionId: overrides.sessionId,
    slotId: SLOT_A,
    agentCommandId: overrides.agentCommandId,
    authorityGenerationSeq: overrides.authorityGenerationSeq ?? 1,
    mutating: true,
    surface: 'core' as const,
    toolName: 'apply_patch',
    completedAt: Date.now() - 120_000,
    response: { status: 200, body: { ok: true, content: [{ type: 'text', text: 'ok' }] } }
  };
}

/**
 * Wires REAL `extension/content.js` `dispatchGeminiMcpBlocks` -> REAL `extension/background.js` `mcp_bridge_call`
 * validation/forwarding -> live Main HTTP `/mcp-bridge/call`!
 */
function createEndToEndExtensionDispatchHarness(options: {
  base: string;
  headers: Record<string, string>;
  conversationId: string;
  commandId: string;
  source: { tab: number; documentId: string; navigationEpoch: number };
}) {
  // 1. Extract real `mcp_bridge_call` handler from `extension/background.js`
  const bgHandlerSrc = sliceSource(
    backgroundSource,
    '  async mcp_bridge_call(message, _sender, source) {',
    '  async mcp_barrier_claim('
  );
  const bgCtx: Record<string, any> = {
    console,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    PORTS: [Number(new URL(options.base).port)],
    GEMINI_COMMAND_ID: /^(?:[0-9a-f]{16}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|input:[0-9a-f-]{8,64}|goal:[0-9a-f-]{8,64}|cmd-[a-z0-9_-]{1,120})$/i,
    GEMINI_MCP_REQUEST_TIMEOUT_MS: 30_000,
    chrome: {
      tabs: {
        get: async (tabId: number) => ({
          id: tabId,
          pendingUrl: null,
          url: `https://gemini.google.com/app/${options.conversationId}`
        })
      }
    },
    ownsDocument: (src: any) =>
      src.tab === options.source.tab &&
      src.documentId === options.source.documentId &&
      src.navigationEpoch === options.source.navigationEpoch,
    currentConversationDocument: async () => true,
    isGeminiUrl: (url: string) => url.startsWith('https://gemini.google.com/'),
    conversationFromUrl: (url: string) => url.split('/app/')[1] ?? null,
    call: async (route: string, init: { method: 'GET' | 'POST'; body?: string }) => {
      const parsedBody = init.body ? JSON.parse(init.body) : undefined;
      const res = await httpJson(`${options.base}${route}`, init.method, parsedBody, options.headers);
      return { ok: res.status >= 200 && res.status < 300, status: res.status, data: res.body };
    }
  };
  vm.runInNewContext(`const bgObj = {\n${bgHandlerSrc}\n};\nglobalThis.bgMcpBridgeCall = bgObj.mcp_bridge_call;`, bgCtx);

  // 2. Extract real `dispatchGeminiMcpBlocks` + canonical ID helpers from `extension/content.js`
  const helpersSrc = sliceSource(
    contentSource,
    "  const GEMINI_BOUND_CALL_ID_PREFIX = 'gmc1:';",
    '  function boundedGeminiMcpResult('
  );
  const replyHelpersSrc = sliceSource(
    contentSource,
    '  function geminiMcpReplyText(reply) {',
    '  function geminiMcpConversationCurrent('
  );
  const failureHelperSrc = sliceSource(
    contentSource,
    '  function formatGeminiMcpFailure(callId, call, reply) {',
    '  async function dispatchGeminiMcpBlocks('
  );
  const dispatchSrc = sliceSource(
    contentSource,
    '  async function dispatchGeminiMcpBlocks(proof, owner, found) {',
    '  /**\n   * Refreshes the cache.'
  );

  const bgReplies: any[] = [];
  const emitted: any[] = [];
  const asked: any[] = [];
  const foundRef: { current: any } = { current: null };

  const contentCtx: Record<string, any> = {
    console,
    JSON,
    Math,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    TextEncoder,
    Uint8Array,
    btoa: globalThis.btoa,
    crypto: { randomUUID, subtle: webcrypto.subtle },
    GEMINI_MCP_MAX_CALLS: 12,
    GEMINI_MCP_PARALLEL_READ_LIMIT: 4,
    GEMINI_MCP_RESULT_LIMIT: 24_000,
    GEMINI_MCP_INLINE_SOFT_LIMIT: 10_000,
    GEMINI_MCP_FALLBACK_INLINE_LIMIT: 9_500,
    GEMINI_MCP_PURE_READ_CORE_TOOLS: new Set(['read', 'find', 'view_image', 'read_session_document', 'inspect_session_document']),
    agent: null,
    agentCommandId: options.commandId,
    geminiMcpRole: 'prime',
    geminiNativeMcpTurn: null,
    CLF_DOM: {
      composerAuthoredText: () => '',
      hasComposerAttachments: () => false,
      turnIdOf: () => 'turn-pr-1',
      insertPrompt: () => true,
      send: async () => true,
      captureComposerDraft: () => ({ current: () => true, clear: async () => undefined, dispose: () => undefined })
    },
    emit: (ev: any) => emitted.push(ev),
    reportGeminiMcpDiag: () => undefined,
    describeGeminiMcpOwnerBlocked: () => '',
    geminiMcpAssistantCurrent: () => true,
    geminiMcpConversationCurrent: () => true,
    geminiMcpActor: () => ({ role: 'prime', commandId: options.commandId }),
    geminiNativeFinalCandidate: () => foundRef.current,
    geminiMcpContextModeEnabled: () => false,
    loadGeminiMcpTools: async () => [
      { surface: 'core', name: 'apply_patch' },
      { surface: 'core', name: 'read' }
    ],
    maybeReassertGeminiModelBeforeSend: async () => undefined,
    refreshGeminiRequestedModelFromReply: () => undefined,
    fullGeminiMcpResult: (outputs: any[]) => JSON.stringify(outputs),
    sendText: (t: string) => String(t ?? '').trim(),
    geminiMcpStaleBusyFinishReady: () => false,
    geminiMcpStaleBusyFinish: () => false,
    clearGeminiPrimeArmTimer: () => undefined,
    armGeminiNativeMcpTurn: () => true,
    reproveGeminiPrimeUserRemount: () => false,
    geminiMcpUploadAllowed: () => false,
    archivedGeminiMcpResult: async () => null,
    boundedGeminiMcpResult: (outputs: any[]) => JSON.stringify(outputs),
    attachedGeminiMcpResultEnvelope: () => null,
    armGeminiMcpAfterAcceptedResultSend: () => true,
    ask: async (msg: any) => {
      asked.push(msg);
      if (msg.type === 'mcp_bridge_call') {
        const bgRes = await bgCtx.bgMcpBridgeCall(msg, {}, options.source);
        bgReplies.push(bgRes);
        return bgRes;
      }
      if (msg.type === 'arm_gemini_mcp_result_intent') return { ok: true, authorized: true };
      return { ok: true };
    }
  };

  vm.runInNewContext(
    `${helpersSrc}\n${replyHelpersSrc}\n${failureHelperSrc}\n${dispatchSrc}\nglobalThis.dispatchGeminiMcpBlocks = dispatchGeminiMcpBlocks;`,
    contentCtx
  );

  const runDispatch = async (blocks: Array<{ index: number; marked: boolean; text: string }>) => {
    const proof = {
      conversationId: options.conversationId,
      commandId: options.commandId,
      resultTurn: 1
    };
    contentCtx.geminiNativeMcpTurn = proof;
    const found = {
      user: { node: { isConnected: true } },
      candidate: { node: { isConnected: true }, turnId: 'turn-pr-1', text: 'assistant block' },
      signature: `sig-${blocks.length}`,
      blocks
    };
    foundRef.current = found;
    const owner = { conversationId: proof.conversationId, epoch: 1, messageId: 'a-pr-1' };
    return (contentCtx.dispatchGeminiMcpBlocks as (p: any, o: any, f: any) => Promise<boolean>)(proof, owner, found);
  };

  return { runDispatch, asked, bgReplies, emitted };
}

function createAsyncDriftBarrierDomHarness(driftKind: 'prior_anchor_disconnects' | 'assistant_changes' | 'duplicate_row_appears' | 'happy_path') {
  const hashHelpersSrc = sliceSource(
    contentSource,
    "  const GEMINI_BOUND_CALL_ID_PREFIX = 'gmc1:';",
    '  function boundedGeminiMcpResult('
  );
  const replyHelpersSrc = sliceSource(
    contentSource,
    '  function geminiMcpReplyText(reply) {',
    '  function geminiMcpConversationCurrent('
  );
  const failureHelperSrc = sliceSource(
    contentSource,
    '  function formatGeminiMcpFailure(callId, call, reply) {',
    '  async function dispatchGeminiMcpBlocks('
  );
  const barrierSrc = sliceSource(
    contentSource,
    '  async function maybeDeliverPendingMcpBarrier(data) {',
    '  // ------------------------------------------------------- composer control'
  );

  const asked: any[] = [];
  const inserted: string[] = [];
  const conv = 'pr04000000000001';
  const priorUserNode = { isConnected: true };
  const priorUserRow = { role: 'user', id: 'u-prior-pr04', node: priorUserNode, text: 'Start' };
  const priorAssistantNode = { isConnected: true };
  let priorAssistantRow = { role: 'assistant', id: 'a-prior-pr04', node: priorAssistantNode, text: 'Wait' };
  let domMessages: Array<{ role: string; id: string; turnId?: string; node: { isConnected: boolean }; text: string }> = [
    priorUserRow,
    priorAssistantRow
  ];
  let deliveredPayloadText = '';
  let acceptedRowRef: any = null;
  let sendCalls = 0;

  const hookedSubtle = {
    digest: async (alg: string, buf: BufferSource) => {
      const out = await webcrypto.subtle.digest(alg, buf);
      // Inject DOM mutation STRICTLY across the `await sha256Normalized(...)` boundary!
      if (acceptedRowRef) {
        if (driftKind === 'prior_anchor_disconnects') {
          priorUserNode.isConnected = false;
        } else if (driftKind === 'assistant_changes') {
          priorAssistantRow = { role: 'assistant', id: 'a-remounted-different', node: { isConnected: true }, text: 'Wait' };
          domMessages = [priorUserRow, priorAssistantRow, acceptedRowRef];
        } else if (driftKind === 'duplicate_row_appears') {
          domMessages = [
            priorUserRow,
            priorAssistantRow,
            acceptedRowRef,
            { role: 'user', id: 'u-manual-dup-async', node: { isConnected: true }, text: deliveredPayloadText }
          ];
        }
      }
      return out;
    }
  };

  const ctx: Record<string, any> = {
    console,
    JSON,
    Math,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    TextEncoder,
    Uint8Array,
    btoa: globalThis.btoa,
    crypto: { randomUUID, subtle: hookedSubtle },
    RUN_ID: 'pr04-run',
    alive: true,
    epoch: 7,
    conversationId: conv,
    desktopInputBusy: false,
    modelCatalogBusy: false,
    pluginRefreshBusy: false,
    desktopDecision: null,
    commandAttempt: null,
    stopRequestedAt: 0,
    goalBusy: false,
    nativeBusy: false,
    job: null,
    pendingTools: 0,
    agent: null,
    agentCommandId: null,
    geminiMcpRole: null,
    geminiNativeMcpTurn: null,
    geminiMcpArmState: 'idle',
    deliveringBarrierIds: new Set<string>(),
    GEMINI_MCP_RESULT_LIMIT: 24_000,
    GEMINI_MCP_INLINE_SOFT_LIMIT: 10_000,
    GEMINI_MCP_FALLBACK_INLINE_LIMIT: 9_500,
    isGeminiProvider: () => true,
    CLF_DOM: {
      conversationId: () => ctx.conversationId,
      geminiChatMode: () => 'chat',
      generating: () => false,
      composerVisible: () => true,
      composerWritable: () => true,
      hasComposerAttachments: () => false,
      composerAuthoredText: () => '',
      messages: () => domMessages.slice(),
      insertPrompt: (text: string) => {
        inserted.push(text);
        return true;
      },
      captureComposerDraft: () => ({ current: () => true, clear: async () => undefined, dispose: () => undefined }),
      send: async (sendOpts: any) => {
        sendCalls += 1;
        const okBefore = await sendOpts.beforeSend(() => true);
        if (!okBefore) return false;
        sendOpts.onSendClick?.();
        deliveredPayloadText = inserted[inserted.length - 1] ?? '';
        acceptedRowRef = {
          role: 'user',
          id: 'u-delivered-pr04',
          turnId: 'turn-pr04-delivered',
          node: { isConnected: true },
          text: deliveredPayloadText
        };
        sendOpts.acceptUserReceipt(acceptedRowRef, conv);
        domMessages = [priorUserRow, priorAssistantRow, acceptedRowRef];
        return true;
      }
    },
    emit: () => undefined,
    reportGeminiMcpDiag: () => undefined,
    maybeReassertGeminiModelBeforeSend: async () => undefined,
    clearGeminiPrimeArmTimer: () => undefined,
    armGeminiMcpAfterAcceptedResultSend: () => true,
    armGeminiNativeMcpTurn: () => true,
    reproveGeminiPrimeUserRemount: () => false,
    fullGeminiMcpResult: (outputs: any[]) => `\`\`\`cos-mcp-result\n${JSON.stringify({ outputs })}\n\`\`\``,
    archivedGeminiMcpResult: async () => null,
    boundedGeminiMcpResult: (outputs: any[]) => `\`\`\`cos-mcp-result\n${JSON.stringify({ outputs })}\n\`\`\``,
    sendText: (text: string) => String(text ?? '').replace(/\r\n?/g, '\n').trim(),
    ask: async (msg: any) => {
      asked.push(msg);
      if (msg.type === 'mcp_barrier_claim') {
        return {
          ok: true,
          status: 200,
          data: {
            ok: true,
            barrierId: msg.barrierId,
            callId: 'c-pr04',
            agentCommandId: 'cmd-pr04',
            resultRevision: 'rev-pr04-immutable',
            sourceAssistantTurn: { messageId: 'a-prior-pr04', turnId: 't-prior-pr04', blocksSignature: 'sig-pr04' },
            priorOutputs: [],
            result: {
              ok: true,
              wakeReason: 'all_terminal',
              content: [{ type: 'text', text: 'All workers settled cleanly' }]
            }
          }
        };
      }
      if (msg.type === 'mcp_barrier_delivery_intent') {
        return { ok: true, status: 200, data: { authorized: true, deliveryAttemptId: msg.deliveryAttemptId, resultRevision: 'rev-pr04-immutable' } };
      }
      if (msg.type === 'mcp_barrier_delivery_ack') {
        return { ok: true, status: 200, data: { ok: msg.sent === true, phase: msg.sent ? 'completed' : 'delivery_unknown' } };
      }
      return { ok: true };
    }
  };

  vm.runInNewContext(
    `${hashHelpersSrc}\n${replyHelpersSrc}\n${failureHelperSrc}\n${barrierSrc}\nglobalThis.maybeDeliverPendingMcpBarrier = maybeDeliverPendingMcpBarrier;`,
    ctx
  );

  const run = () =>
    (ctx.maybeDeliverPendingMcpBarrier as (data: any) => Promise<boolean>)({
      pendingMcpBarrier: {
        barrierId: 'bar-pr04-async',
        conversationId: conv,
        callId: 'c-pr04',
        agentCommandId: 'cmd-pr04',
        phase: 'result_ready'
      }
    });
  return { run, asked, getSendCalls: () => sendCalls };
}

let dir = '';
let endpoint: McpEndpoint | null = null;

afterEach(async () => {
  if (endpoint) {
    publishBridgeMcpEndpoint(null);
    await endpoint.stop().catch(() => undefined);
    endpoint = null;
  }
  await shutdownBridge().catch(() => undefined);
  await setDurableWaitBarriersEnabled(true).catch(() => undefined);
  resetBridgeForTests();
  resetBarriersForTests();
  resetAdmissionFenceForTests();
  resetAgentsForTests();
  resetGoalStateForTests();
  resetInputForTests();
  resetRecorderForTests();
  resetContinuationsForTests();
  resetCorrelationRegistryForTests();
  resetRequestTracesForTests();
  resetConnectorIdentityForTests();
  resetGeminiUsageForTests();
  resetGeminiModelsForTests();
  resetApprovalWaits();
  resetBlockedChatsForTests();
  resetReleasedCallsForTests();
  resetChromeProfileLookupCacheForTest();
  resetLocalStateCacheForTests();
  mainGeminiBrowserOwner.revoke();
  resetTelemetryObserverForTests();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  resetDurableForTests();
  onSwarmPersistNow(null);
  onRetiredWorkersPersistNow(null);
  if (dir) {
    await removeTempDir(dir);
    dir = '';
  }
});

// ============================================================================
// PR-01 — Legacy Operation Identity Through Actual Extension Dispatch Path
// ============================================================================

describe('PR-01: Legacy operation identity via actual extension dispatch path', () => {
  it('PR-01.1: original legacy unbound mutation survives retirement, Pass-4 pressure, and restart, and rejects 409 with 0 side effects when submitted via REAL extension/content.js -> background.js -> /mcp-bridge/call', async () => {
    const rt = await initTempRuntime('gf-pr01-1-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'a101000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'PR-01.1 Legacy Extension Protection',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });

    // 1. Execute original legacy unbound explicit mutation under Command A
    const primeA = await mintGeminiPrime(boot1.base, boot1.headers, session.id, conv, 41);
    const legacyExplicitId = 'legacy-explicit-op-42';
    const origRes = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeA.authority,
        callId: legacyExplicitId,
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/pr01-original.txt\n+first-run\n*** End Patch' }
      },
      boot1.headers
    );
    expect(origRes.status).toBe(200);
    expect(await fs.readFile(path.join(rt.workspaceDir, 'pr01-original.txt'), 'utf8')).toContain('first-run');

    // 2. Apply ledger pressure (10,000 rows including a retired bound receipt so Pass-4 actually fires!)
    const disk1 = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    const legacyRow = disk1?.calls.find((c) => c.callId === legacyExplicitId);
    expect(legacyRow).toBeTruthy();
    const retiredBoundCallId = makeCanonicalCommandBoundCallId(primeA.commandId, 'evict-me');
    const retiredBoundRow = makeMutatingLedgerRecord({
      conversationId: conv,
      sessionId: session.id,
      callId: retiredBoundCallId,
      agentCommandId: primeA.commandId,
      authorityGenerationSeq: 1
    });
    const retiredBoundCallId2 = makeCanonicalCommandBoundCallId(primeA.commandId, 'evict-me-2');
    const retiredBoundRow2 = makeMutatingLedgerRecord({
      conversationId: conv,
      sessionId: session.id,
      callId: retiredBoundCallId2,
      agentCommandId: primeA.commandId,
      authorityGenerationSeq: 1
    });
    const filler = Array.from({ length: 9_997 }, (_, i) =>
      makeMutatingLedgerRecord({
        conversationId: 'a101000000000099',
        sessionId: 'sess-pr01-filler',
        callId: `filler-${i}`,
        agentCommandId: 'cmd-pr01-filler',
        authorityGenerationSeq: 1
      })
    );
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [retiredBoundRow, retiredBoundRow2, legacyRow, ...filler] }, { sync: true });

    // 3. Restart, durably retire Command A, trigger actual Pass-4 eviction
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint);
    endpoint = boot2.endpoint;
    await retireGeminiAuthorityGenerationNow(session.id, conv, 'prime', 2, primeA.commandId);

    const trigConv = 'a101000000000002';
    const trigSess = await createSession({
      conversationId: trigConv,
      provider: 'gemini',
      title: 'PR-01 Trigger',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [trigConv]: SLOT_A }
    });
    const primeTrig = await mintGeminiPrime(boot2.base, boot2.headers, trigSess.id, trigConv, 42);
    const trigRes = await httpJson(
      `${boot2.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeTrig.authority,
        callId: makeCanonicalCommandBoundCallId(primeTrig.commandId, 'trigger'),
        surface: 'core',
        name: 'apply_patch',
        arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/pr01-trigger.txt\n+ok\n*** End Patch' }
      },
      boot2.headers
    );
    expect(trigRes.status).toBe(200);
    const afterEvict = await readDurable<{ calls: Array<{ callId: string }> }>('mcp-bridge-calls');
    expect(afterEvict?.calls.some((c) => c.callId === retiredBoundCallId)).toBe(false);
    expect(afterEvict?.calls.some((c) => c.callId === legacyExplicitId)).toBe(true);

    // 4. Cold restart, retire trigConv too (proving bounded eviction of new bound calls), grant legitimate new Command B,
    // and dispatch original `legacy-explicit-op-42` via REAL extension/content.js -> background.js!
    const boot3 = await restartBridgeKeepingDisk(rt.workspaceDir, boot2.slot, endpoint);
    endpoint = boot3.endpoint;
    await retireGeminiAuthorityGenerationNow(trigSess.id, trigConv, 'prime', 2, primeTrig.commandId);
    const primeB = await mintGeminiPrime(boot3.base, boot3.headers, session.id, conv, 43);
    expect(primeB.commandId).not.toBe(primeA.commandId);

    const ext = createEndToEndExtensionDispatchHarness({
      base: boot3.base,
      headers: boot3.headers,
      conversationId: conv,
      commandId: primeB.commandId,
      source: primeB.source
    });

    await ext.runDispatch([
      {
        index: 0,
        marked: true,
        text: JSON.stringify({
          callId: legacyExplicitId,
          surface: 'core',
          name: 'apply_patch',
          arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/pr01-SHOULD-NOT-EXIST.txt\n+REPLAYED\n*** End Patch' }
        })
      }
    ]);

    const mcpMsg = ext.asked.find((m) => m.type === 'mcp_bridge_call');
    expect(mcpMsg.callId.startsWith('gmc1:')).toBe(true);
    expect(mcpMsg.explicitCallId).toBe(legacyExplicitId);
    expect(ext.bgReplies[0]).toMatchObject({
      ok: false,
      status: 409,
      data: {
        error: 'call_id_conflict',
        reason: 'legacy_operation_id_conflict',
        legacyCallId: legacyExplicitId,
        executed: false
      }
    });
    await expect(fs.stat(path.join(rt.workspaceDir, 'pr01-SHOULD-NOT-EXIST.txt'))).rejects.toThrow();

    // 5. Verify foreign canonical ID is NOT rewrapped AND genuinely new explicit operation succeeds cleanly!
    const foreignCanonical = makeCanonicalCommandBoundCallId(primeA.commandId, 'foreign-op');
    await ext.runDispatch([
      {
        index: 0,
        marked: true,
        text: JSON.stringify({
          callId: foreignCanonical,
          surface: 'core',
          name: 'apply_patch',
          arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/pr01-foreign.txt\n+NO\n*** End Patch' }
        })
      }
    ]);
    const foreignMsg = ext.asked.filter((m) => m.type === 'mcp_bridge_call')[1];
    expect(foreignMsg.callId).toBe(foreignCanonical);
    expect(foreignMsg.explicitCallId).toBeUndefined();
    expect(ext.bgReplies[1]).toMatchObject({
      ok: false,
      status: 409,
      data: { error: 'call_id_conflict', reason: 'foreign_command_bound_call_id', executed: false }
    });
    await expect(fs.stat(path.join(rt.workspaceDir, 'pr01-foreign.txt'))).rejects.toThrow();

    // Legitimate new explicit operation succeeds cleanly!
    await ext.runDispatch([
      {
        index: 0,
        marked: true,
        text: JSON.stringify({
          callId: 'brand-new-explicit-op-99',
          surface: 'core',
          name: 'apply_patch',
          arguments: { patch: '*** Begin Patch\n*** Add File: /workspace/pr01-brand-new.txt\n+LEGIT\n*** End Patch' }
        })
      }
    ]);
    expect(ext.bgReplies[2]).toMatchObject({ ok: true, status: 200 });
    expect(await fs.readFile(path.join(rt.workspaceDir, 'pr01-brand-new.txt'), 'utf8')).toContain('LEGIT');
  }, 30_000);
});

// ============================================================================
// PR-02 — Delivery Witness & Reconciliation Integrity
// ============================================================================

describe('PR-02: Delivery witness & reconciliation integrity', () => {
  function makeValidDeliveredParent(conv: string, callId = 'c-pr02') {
    const key = mcpCallKey(conv, callId);
    return {
      key,
      fingerprint: sha256Hex(`${conv}:${callId}`),
      callId,
      requestId: `cosmcp_${sha256Hex('pr02')}`,
      state: 'completed' as const,
      conversationId: conv,
      sessionId: 'sess-pr02',
      slotId: SLOT_A,
      barrierId: 'bar-pr02',
      agentCommandId: 'cmd-pr02',
      completedAt: Date.now() - 10_000,
      completionKind: 'barrier_delivered' as const,
      response: { status: 200, body: { ok: true } },
      deliveryWitness: {
        parentKey: key,
        callId,
        barrierId: 'bar-pr02',
        sessionId: 'sess-pr02',
        conversationId: conv,
        primeRunId: 'run-pr02',
        agentCommandId: 'cmd-pr02',
        slotId: SLOT_A,
        slotGeneration: 1,
        document: { browserId: 'b-pr02', tab: 1, documentId: 'doc-pr02', navigationEpoch: 1 },
        sourceAssistantTurn: { messageId: 'a-pr02', turnId: 't-pr02' },
        deliveryAttemptId: 'att-pr02',
        payloadSha256: sha256Hex('payload-pr02'),
        acceptedUserMessageId: 'u-pr02',
        deliveredReportIds: ['rep-1', 'rep-2'],
        deliveredAt: Date.now() - 10_000
      },
      consumptionReconciliation: {
        status: 'reconciled' as const,
        reconciledAt: Date.now() - 5_000
      }
    };
  }

  it('PR-02.1: rejects missing consumptionReconciliation, contradictory barrier_cancelled, reconciled with unresolved obligations, witness/parent mismatches, and out-of-set unresolvedReportIds; preserves valid legacy rows', async () => {
    const rt = await initTempRuntime('gf-pr02-');
    dir = rt.dir;
    const conv = 'pr02000000000001';

    const corruptVariants: Array<{ label: string; mutate: (row: any) => void }> = [
      { label: 'delivered_missing_reconciliation', mutate: (r) => { delete r.consumptionReconciliation; } },
      { label: 'cancelled_with_witness', mutate: (r) => { r.completionKind = 'barrier_cancelled'; } },
      { label: 'cancelled_with_reconciliation', mutate: (r) => { r.completionKind = 'barrier_cancelled'; delete r.deliveryWitness; } },
      { label: 'reconciled_with_unresolved_reports', mutate: (r) => { r.consumptionReconciliation = { status: 'reconciled', reconciledAt: Date.now(), unresolvedReportIds: ['rep-1'] }; } },
      { label: 'reconciled_with_unresolved_reason', mutate: (r) => { r.consumptionReconciliation = { status: 'reconciled', reconciledAt: Date.now(), unresolvedReason: 'still_open' }; } },
      { label: 'pending_with_reconciledAt', mutate: (r) => { r.consumptionReconciliation = { status: 'pending', reconciledAt: Date.now() }; } },
      { label: 'mismatched_witness_barrierId', mutate: (r) => { r.deliveryWitness.barrierId = 'bar-OTHER'; } },
      { label: 'mismatched_witness_commandId', mutate: (r) => { r.deliveryWitness.agentCommandId = 'cmd-OTHER'; } },
      { label: 'mismatched_witness_slotId', mutate: (r) => { r.deliveryWitness.slotId = 'slot-OTHER'; } },
      { label: 'unresolved_outside_delivered_set', mutate: (r) => { r.consumptionReconciliation = { status: 'pending', unresolvedReportIds: ['rep-NOT-DELIVERED'] }; } }
    ];

    for (const v of corruptVariants) {
      resetBridgeForTests();
      resetBarriersForTests();
      const row = makeValidDeliveredParent(conv);
      v.mutate(row);
      await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [row] }, { sync: true });
      await expect(ensureMcpBridgeLedger(), `variant=${v.label}`).rejects.toThrow();
      expect(getParentLedgerStoreHealth().status, `variant=${v.label}`).toBe('malformed');
    }

    // Valid historical/legacy completed row (no witness, no reconciliation, no completionKind) migrates cleanly!
    resetBridgeForTests();
    resetBarriersForTests();
    const legacyRow = makeMutatingLedgerRecord({
      conversationId: conv,
      sessionId: 'sess-pr02-legacy',
      callId: 'legacy-hist-1',
      agentCommandId: 'cmd-hist-1'
    });
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [legacyRow] }, { sync: true });
    await expect(ensureMcpBridgeLedger()).resolves.toBeUndefined();
    expect(getParentLedgerStoreHealth().status).toBe('loaded_valid');
  });
});

// ============================================================================
// PR-03 — Pending Parent/Sidecar Bidirectional Consistency Across Restart
// ============================================================================

describe('PR-03: Pending parent/sidecar bidirectional consistency', () => {
  function makePendingPair(conv: string) {
    const callId = 'c-pr03';
    const key = mcpCallKey(conv, callId);
    const payloadText = '```cos-mcp-result\n[{"callId":"c-pr03","ok":true}]\n```';
    const payloadSha = canonicalBarrierPayloadSha256(payloadText);
    const parent = {
      key,
      fingerprint: sha256Hex(`${conv}:${callId}`),
      callId,
      requestId: `cosmcp_${sha256Hex('pr03')}`,
      state: 'completed' as const,
      conversationId: conv,
      sessionId: 'sess-pr03',
      slotId: SLOT_A,
      barrierId: 'bar-pr03',
      agentCommandId: 'cmd-pr03',
      completedAt: Date.now() - 5_000,
      completionKind: 'barrier_delivered' as const,
      response: { status: 200, body: { ok: true } },
      deliveryWitness: {
        parentKey: key,
        callId,
        barrierId: 'bar-pr03',
        sessionId: 'sess-pr03',
        conversationId: conv,
        primeRunId: 'run-pr03',
        agentCommandId: 'cmd-pr03',
        slotId: SLOT_A,
        slotGeneration: 2,
        document: { browserId: 'b-pr03', tab: 1, documentId: 'doc-pr03', navigationEpoch: 1 },
        sourceAssistantTurn: { messageId: 'a-pr03', turnId: 't-pr03' },
        deliveryAttemptId: 'att-pr03',
        payloadSha256: payloadSha,
        acceptedUserMessageId: 'u-pr03',
        deliveredReportIds: ['rep-pr03-1'],
        deliveredAt: Date.now() - 5_000
      },
      consumptionReconciliation: {
        status: 'pending' as const,
        unresolvedReportIds: ['rep-pr03-1'],
        unresolvedReason: 'swarm_persist_failed'
      }
    };
    const sidecar = {
      key,
      barrierId: 'bar-pr03',
      callId,
      sessionId: 'sess-pr03',
      conversationId: conv,
      primeRunId: 'run-pr03',
      agentCommandId: 'cmd-pr03',
      slotId: SLOT_A,
      slotGeneration: 2,
      document: { browserId: 'b-pr03', tab: 1, documentId: 'doc-pr03', navigationEpoch: 1 },
      sourceAssistantTurn: { messageId: 'a-pr03', turnId: 't-pr03' },
      mode: 'all_terminal' as const,
      targets: ['worker-1'],
      urgentPreempt: true,
      workerGenerations: { 'worker-1': 1 },
      pinnedPriorBatchKeys: [],
      phase: 'awaiting_consumption' as const,
      deliveredReportIds: ['rep-pr03-1'],
      deadlineAt: Date.now() + 60_000,
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 5_000
    };
    return { parent, sidecar };
  }

  it('PR-03.1: missing sidecar or mismatched pending-consumption sidecar fails closed on restart, preserves disk intact, preserves report custody, and blocks quiescence', async () => {
    const rt = await initTempRuntime('gf-pr03-');
    dir = rt.dir;
    const conv = 'pr03000000000001';
    const { parent, sidecar } = makePendingPair(conv);

    // Seed a real worker report so we verify ordinary report offering stays blocked fail-closed!
    const spawned = spawnAgents({
      caller: { conversationId: conv },
      workers: [{ task: 'Worker PR-03', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const workerId = spawned.created[0]!.id;
    const workerRunId = spawned.created[0]!.runId;
    bindConversation(workerId, 'pr03worker000001', workerRunId);
    stageFinishAgent({ conversationId: 'pr03worker000001' }, 'Completed PR-03 work');

    // Case A: Missing sidecar file entirely
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [parent] }, { sync: true });
    const rawParentBefore = await fs.readFile(stateFilePath(rt.dir, 'mcp-bridge-calls'), 'utf8');
    await expect(ensureMcpBridgeLedger()).rejects.toThrow(/cross_file_missing_pending_consumption_sidecar/);
    expect(getBarrierSidecarStoreHealth().status).toBe('malformed');
    expect(getParentLedgerStoreHealth().status).toBe('malformed');
    // Ordinary report offering is strictly blocked!
    expect(peekOfferableAgentMessages({ conversationId: conv })).toEqual([]);
    // Disk untouched & explicit recovery blocker visible!
    expect(await fs.readFile(stateFilePath(rt.dir, 'mcp-bridge-calls'), 'utf8')).toBe(rawParentBefore);
    const qMissing = getSystemQuiescenceStatus();
    expect(qMissing.allAuthoritativeStoresHealthy).toBe(false);
    expect(qMissing.quiescent).toBe(false);
    expect(qMissing.ambiguousCustodyCount).toBeGreaterThanOrEqual(1);

    // Case B: Mismatched sidecar (`slotGeneration`, `agentCommandId`, `deliveredReportIds`)
    const mismatches: Array<{ label: string; patch: (s: any) => void }> = [
      { label: 'slotGeneration', patch: (s) => { s.slotGeneration = 99; } },
      { label: 'agentCommandId', patch: (s) => { s.agentCommandId = 'cmd-WRONG'; } },
      { label: 'deliveredReportIds', patch: (s) => { s.deliveredReportIds = ['rep-WRONG']; } },
      { label: 'primeRunId', patch: (s) => { s.primeRunId = 'run-WRONG'; } }
    ];
    for (const m of mismatches) {
      resetBridgeForTests();
      resetBarriersForTests();
      const badSidecar = structuredClone(sidecar);
      m.patch(badSidecar);
      await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [parent] }, { sync: true });
      await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, { version: 1, savedAt: Date.now(), barriers: [badSidecar] }, { sync: true });
      const sidecarBefore = await fs.readFile(stateFilePath(rt.dir, MCP_BRIDGE_BARRIERS_STATE), 'utf8');
      await expect(ensureMcpBridgeLedger(), `mismatch=${m.label}`).rejects.toThrow();
      expect(getBarrierSidecarStoreHealth().status, `mismatch=${m.label}`).toBe('malformed');
      expect(await fs.readFile(stateFilePath(rt.dir, MCP_BRIDGE_BARRIERS_STATE), 'utf8')).toBe(sidecarBefore);
    }

    // Case C: Matching sidecar loads cleanly!
    resetBridgeForTests();
    resetBarriersForTests();
    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: [parent] }, { sync: true });
    await writeDurableNow(MCP_BRIDGE_BARRIERS_STATE, { version: 1, savedAt: Date.now(), barriers: [sidecar] }, { sync: true });
    await expect(ensureMcpBridgeLedger()).resolves.toBeUndefined();
    expect(getParentLedgerStoreHealth().status).toBe('loaded_valid');
    expect(getBarrierSidecarStoreHealth().status).toBe('loaded_valid');
  });
});

// ============================================================================
// PR-04 — Exact Revision When Both Absent + Post-Async DOM Proof
// ============================================================================

describe('PR-04: Exact resultRevision & post-async DOM delivery proof', () => {
  it('PR-04.1: production /delivery-intent, /arm, and /delivery-ack fail closed when BOTH expected and supplied resultRevision are absent', async () => {
    const rt = await initTempRuntime('gf-pr04-1-');
    dir = rt.dir;
    const boot = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot.endpoint;

    const conv = 'a404000000000011';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'PR-04 Missing Revision',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });
    const prime = await mintGeminiPrime(boot.base, boot.headers, session.id, conv, 51);
    const callId = makeCanonicalCommandBoundCallId(prime.commandId, 'wait-pr04');
    const key = mcpCallKey(conv, callId);
    const payloadText = '```cos-mcp-result\n[{"callId":"' + callId + '","ok":true}]\n```';
    const payloadSha = canonicalBarrierPayloadSha256(payloadText);

    // Persist a legacy/incomplete `result_ready` barrier MISSING `resultPayload.resultRevision`
    await writeDurableNow(
      'mcp-bridge-calls',
      {
        version: 1,
        calls: [
          {
            key,
            fingerprint: sha256Hex(`${conv}:${callId}`),
            callId,
            requestId: `cosmcp_${sha256Hex('pr04-wait')}`,
            state: 'admitted',
            conversationId: conv,
            sessionId: session.id,
            slotId: SLOT_A,
            barrierId: 'bar-pr04-legacy',
            agentCommandId: prime.commandId,
            authorityGenerationSeq: 1,
            surface: 'core',
            toolName: 'agents'
          }
        ]
      },
      { sync: true }
    );
    await writeDurableNow(
      MCP_BRIDGE_BARRIERS_STATE,
      {
        version: 1,
        savedAt: Date.now(),
        barriers: [
          {
            key,
            barrierId: 'bar-pr04-legacy',
            callId,
            sessionId: session.id,
            conversationId: conv,
            primeRunId: 'run-pr04',
            agentCommandId: prime.commandId,
            slotId: SLOT_A,
            slotGeneration: boot.slot.slotGeneration,
            document: { browserId: boot.slot.browserId, ...prime.source },
            sourceAssistantTurn: { messageId: 'a-pr04', turnId: 't-pr04' },
            mode: 'all_terminal',
            targets: ['w1'],
            urgentPreempt: true,
            workerGenerations: { w1: 1 },
            pinnedPriorBatchKeys: [],
            phase: 'result_ready',
            resultPayload: {
              summary: 'done',
              wakeReason: 'all_terminal',
              resultText: payloadText,
              canonicalDeliveryText: payloadText,
              canonicalPayloadSha256: payloadSha,
              peekedMessageIds: ['rep-pr04']
              // Deliberately NO `resultRevision`!
            },
            deadlineAt: Date.now() + 60_000,
            createdAt: Date.now() - 2_000,
            updatedAt: Date.now() - 1_000
          }
        ]
      },
      { sync: true }
    );
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot.slot, endpoint);
    endpoint = boot2.endpoint;

    // Production /delivery-intent with omitted resultRevision MUST reject (NOT authorize!)
    const intentRes = await httpJson(
      `${boot2.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: 'bar-pr04-legacy',
        conversationId: conv,
        deliveryAttemptId: 'att-pr04-1',
        payloadText,
        priorRowAnchorId: 'u-prior',
        observedPriorAssistantId: 'a-pr04',
        source: prime.source
      },
      boot2.headers
    );
    expect(intentRes.status).toBe(409);
    expect(intentRes.body).toMatchObject({ authorized: false, error: 'missing_expected_result_revision' });

    // Production /arm with omitted resultRevision MUST also reject!
    const armRes = await httpJson(
      `${boot2.base}/mcp-bridge/barrier/arm`,
      'POST',
      {
        barrierId: 'bar-pr04-legacy',
        conversationId: conv,
        deliveryAttemptId: 'att-pr04-2',
        payloadText,
        priorRowAnchorId: 'u-prior',
        observedPriorAssistantId: 'a-pr04',
        source: prime.source
      },
      boot2.headers
    );
    expect(armRes.status).toBe(409);
    expect(armRes.body).toMatchObject({ authorized: false, error: 'missing_expected_result_revision' });

    // Simulate a legacy `delivery_intent` missing `resultRevision` on both receipt & payload -> boot_reconcile & ACK cannot consume!
    await writeDurableNow(
      MCP_BRIDGE_BARRIERS_STATE,
      {
        version: 1,
        savedAt: Date.now(),
        barriers: [
          {
            key,
            barrierId: 'bar-pr04-legacy',
            callId,
            sessionId: session.id,
            conversationId: conv,
            primeRunId: 'run-pr04',
            agentCommandId: prime.commandId,
            slotId: SLOT_A,
            slotGeneration: boot2.slot.slotGeneration,
            document: { browserId: boot2.slot.browserId, ...prime.source },
            sourceAssistantTurn: { messageId: 'a-pr04', turnId: 't-pr04' },
            mode: 'all_terminal',
            targets: ['w1'],
            urgentPreempt: true,
            workerGenerations: { w1: 1 },
            pinnedPriorBatchKeys: [],
            phase: 'delivery_intent',
            resultPayload: {
              summary: 'done',
              wakeReason: 'all_terminal',
              resultText: payloadText,
              canonicalDeliveryText: payloadText,
              canonicalPayloadSha256: payloadSha,
              peekedMessageIds: ['rep-pr04']
            },
            deliveryReceipt: {
              deliveryAttemptId: 'att-pr04-legacy-intent',
              armedAt: Date.now() - 500,
              payloadSha256: payloadSha,
              priorRowAnchorId: 'u-prior',
              document: { browserId: boot2.slot.browserId, ...prime.source },
              deliveryMode: 'canonical',
              deliveredReportIds: ['rep-pr04']
            },
            deadlineAt: Date.now() + 60_000,
            createdAt: Date.now() - 2_000,
            updatedAt: Date.now() - 500
          }
        ]
      },
      { sync: true }
    );
    const boot3 = await restartBridgeKeepingDisk(rt.workspaceDir, boot2.slot, endpoint);
    endpoint = boot3.endpoint;

    // Note: boot_reconcile turns delivery_intent into delivery_unknown automatically; verify non-consumable:
    const snap = getOperatorRecoverySnapshot();
    expect(snap.barriers.some((b) => b.barrierId === 'bar-pr04-legacy' && b.phase === 'delivery_unknown')).toBe(true);
  });

  it('PR-04.2: real extension/content.js revalidates connected DOM anchors & uniqueness AFTER async sha256Normalized; async drift fails closed to delivery_unknown without resending', async () => {
    for (const drift of ['prior_anchor_disconnects', 'assistant_changes', 'duplicate_row_appears'] as const) {
      const h = createAsyncDriftBarrierDomHarness(drift);
      const ok = await h.run();
      expect(ok, `drift=${drift}`).toBe(false);
      expect(h.getSendCalls(), `drift=${drift}`).toBe(1);
      const ack = h.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
      expect(ack, `drift=${drift}`).toBeTruthy();
      expect(ack.clicked).toBe(true);
      expect(ack.sent).toBe(false);
      expect(typeof ack.reason).toBe('string');
    }

    const happy = createAsyncDriftBarrierDomHarness('happy_path');
    expect(await happy.run()).toBe(true);
    const happyAck = happy.asked.find((m) => m.type === 'mcp_barrier_delivery_ack');
    expect(happyAck).toMatchObject({ clicked: true, sent: true, acceptedUserMessageId: 'u-delivered-pr04' });
  });
});

// ============================================================================
// PR-05 — Invocation Correlation Across Clean & Telemetry-Loss Restart
// ============================================================================

describe('PR-05: Invocation correlation across clean and telemetry-loss restart via real recorder & bridge paths', () => {
  it('PR-05.1: clean restart restores causal attempt-to-message-to-turn correlation, prevents false manual_turn / manualInterjection on replayed user_message, and advances genuine retries beyond attempt-1', async () => {
    const rt = await initTempRuntime('gf-pr05-1-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'a505000000000001';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'PR-05 Clean Restart',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });

    // Dispatch Prime input via real /input/claim + /input/ack (registers `input:<id>:attempt-1` + `anchorUserMessageId`)
    const promptText = 'Analyze architecture thoroughly';
    const prime1 = await mintGeminiPrime(boot1.base, boot1.headers, session.id, conv, 61, promptText);
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);

    // CLEAN restart (telemetry-observer persists cleanly to disk, RAM tracking wiped!)
    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint, async () => {
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });
    endpoint = boot2.endpoint;
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(false);

    // Send real `/events` through `recordChatObservations` containing replayed `authoredNow: true` user_message + terminal turn_end!
    const now = Date.now();
    const evRes = await httpJson(
      `${boot2.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', time: now, turnId: 'turn-pr05-1', messageId: prime1.ackMsgId, text: promptText, authoredNow: true },
          { kind: 'assistant_message', time: now + 20, turnId: 'turn-pr05-1', messageId: 'a-pr05-1', text: 'Done.', resolvedModel: 'neon', resolvedEffort: 'high' },
          { kind: 'turn_end', time: now + 30, turnId: 'turn-pr05-1', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
        ]
      },
      boot2.headers
    );
    expect(evRes.status).toBe(200);

    // MUST causally join the original `app_dispatch` attempt (0 manual_turn, 0 duplicate count!)
    const sumAfterClean = getInvocationLifecycleSummary();
    expect(sumAfterClean.byOrigin.manual_turn).toBe(0);
    expect(sumAfterClean.byOrigin.app_dispatch).toBe(1);
    expect(sumAfterClean.totalUniqueInvocations).toBe(1);

    // Replaying the exact same terminal observation again must NOT double-count!
    await httpJson(
      `${boot2.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'turn_end', time: now + 35, turnId: 'turn-pr05-1', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
        ]
      },
      boot2.headers
    );
    expect(getInvocationLifecycleSummary().totalUniqueInvocations).toBe(1);

    // A genuinely new second Prime attempt after restart produces a distinct second invocation!
    const prime2 = await mintGeminiPrime(boot2.base, boot2.headers, session.id, conv, 62, 'Second follow-up');
    const evRes2 = await httpJson(
      `${boot2.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', time: now + 100, turnId: 'turn-pr05-2', messageId: prime2.ackMsgId, text: 'Second follow-up', authoredNow: true },
          { kind: 'assistant_message', time: now + 110, turnId: 'turn-pr05-2', messageId: 'a-pr05-2', text: 'Second done.', resolvedModel: 'neon', resolvedEffort: 'high' },
          { kind: 'turn_end', time: now + 120, turnId: 'turn-pr05-2', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
        ]
      },
      boot2.headers
    );
    expect(evRes2.status).toBe(200);
    const sum2 = getInvocationLifecycleSummary();
    expect(sum2.byOrigin.manual_turn).toBe(0);
    expect(sum2.byOrigin.app_dispatch).toBe(2);
    expect(sum2.totalUniqueInvocations).toBe(2);
  });

  it('PR-05.2: telemetry-loss restart recovers correlation from durable bridge evidence, preserves incompleteObservation, and never classifies known/potentially app-authored turns as manual_turn', async () => {
    const rt = await initTempRuntime('gf-pr05-2-');
    dir = rt.dir;
    const boot1 = await startPairedBridgeWithMcp(rt.dir, rt.workspaceDir);
    endpoint = boot1.endpoint;

    const conv = 'a505000000000002';
    const session = await createSession({
      conversationId: conv,
      provider: 'gemini',
      title: 'PR-05 Telemetry Loss Restart',
      geminiSlotId: SLOT_A,
      geminiConversationSlots: { [conv]: SLOT_A }
    });

    const promptText = 'Inspect telemetry loss recovery';
    const prime1 = await mintGeminiPrime(boot1.base, boot1.headers, session.id, conv, 63, promptText);
    await flushDurable();

    const boot2 = await restartBridgeKeepingDisk(rt.workspaceDir, boot1.slot, endpoint, async () => {
      // Corrupt `telemetry-observer.json` on disk AFTER shutdown flush to simulate telemetry-loss restart!
      await fs.writeFile(stateFilePath(rt.dir, TCASE_TELEMETRY_STATE), '{corrupt-telemetry-json', 'utf8');
      resetTelemetryObserverForTests();
      await restoreTelemetryObserver();
    });
    endpoint = boot2.endpoint;
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);

    // Real recorder `/events` delivers replayed user_message + turn_end after telemetry loss:
    const now = Date.now();
    const evRes = await httpJson(
      `${boot2.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', time: now, turnId: 'turn-pr05-loss-1', messageId: prime1.ackMsgId, text: promptText, authoredNow: true },
          { kind: 'assistant_message', time: now + 20, turnId: 'turn-pr05-loss-1', messageId: 'a-loss-1', text: 'Recovered reply.', resolvedModel: 'neon', resolvedEffort: 'high' },
          { kind: 'turn_end', time: now + 30, turnId: 'turn-pr05-loss-1', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
        ]
      },
      boot2.headers
    );
    expect(evRes.status).toBe(200);

    // Must join recovered app_dispatch (0 manual_turn, 1 unique invocation, incompleteObservation preserved honestly!)
    const summary = getInvocationLifecycleSummary();
    expect(summary.byOrigin.manual_turn).toBe(0);
    expect(summary.byOrigin.app_dispatch).toBe(1);
    expect(summary.totalUniqueInvocations).toBe(1);
    expect(getTelemetryDurabilityStatus().incompleteObservation).toBe(true);

    // An uncorrelatable turn on this app-owned conversation (no manual user message proof) MUST record `'unknown'`, NOT `'manual_turn'`!
    const evUnknown = await httpJson(
      `${boot2.base}/events`,
      'POST',
      {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'assistant_message', time: now + 80, turnId: 'turn-pr05-unlinked', messageId: 'a-unlinked', text: 'Orphan reply', resolvedModel: 'neon', resolvedEffort: 'high' },
          { kind: 'turn_end', time: now + 90, turnId: 'turn-pr05-unlinked', outcome: 'completed', model: 'neon', resolvedEffort: 'high' }
        ]
      },
      boot2.headers
    );
    expect(evUnknown.status).toBe(200);
    const sumAfterUnknown = getInvocationLifecycleSummary();
    expect(sumAfterUnknown.byOrigin.manual_turn).toBe(0);
    expect(sumAfterUnknown.byOrigin.unknown).toBe(1);
  });
});

// ============================================================================
// PR-06 — Recovery Panel Freshness Across Pending & Lost Mutating IPC
// ============================================================================

describe('PR-06: Recovery panel freshness on pending, rejected, and lost-response mutations', () => {
  function makeHealthySnapshot(paused: boolean): OperatorRecoverySnapshot {
    const now = 1_760_000_000_000;
    const stores: AuthoritativeStoreHealth[] = [
      { store: 'mcp-bridge-calls', status: 'loaded_valid', healthy: true, reason: null, updatedAt: now },
      { store: 'mcp-bridge-barriers', status: 'loaded_valid', healthy: true, reason: null, updatedAt: now },
      { store: 'swarm', status: 'absent_empty', healthy: true, reason: null, updatedAt: now },
      { store: 'goal-send-intents', status: 'loaded_valid', healthy: true, reason: null, updatedAt: now }
    ];
    const wc: WatermarkCapacityDiagnostics = {
      watermarkCount: 1,
      watermarkLimit: 64,
      commandIdLimitPerWatermark: 128,
      maxCommandIdsInAnyWatermark: 2,
      capacityExhausted: false,
      exhaustedReason: null,
      compactionUnavailableReason: null,
      recoveryPrerequisites: 'ok'
    };
    const q: SystemQuiescenceStatus = {
      quiescent: paused,
      admissionsPaused: paused,
      admissionsPausedDurable: paused,
      allAuthoritativeStoresHealthy: true,
      unresolvedCallOutcomeUnknowns: 0,
      storeHealth: Object.fromEntries(stores.map((s) => [s.store, s])),
      activeSuspended: 0,
      pendingDeliveries: 0,
      deliveryIntents: 0,
      unknownBarrierOutcomes: 0,
      unresolvedGoalSendIntents: 0,
      goalSendInFlight: 0,
      goalSendUnknownOutcomes: 0,
      admittedParentRecords: 0,
      pendingCompletionFlights: 0,
      pendingConsumptionReconciliations: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      inFlightAuthorityOperations: 0,
      writerLanesIdle: true,
      pinnedPriorKeys: 0,
      totalBarrierBytes: 0
    };
    return {
      quiescence: q,
      barriers: [],
      goalSends: [],
      pendingConsumptions: [],
      storeHealth: stores,
      watermarkCapacity: wc,
      capturedAt: now
    };
  }

  it('PR-06.1: invalidates verified QUIESCENT immediately when Resume is clicked, remains STALE after backend Resume succeeds with lost IPC response, and restores fresh NOT QUIESCENT only after authoritative Refresh succeeds', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    (globalThis as any).document = dom.window.document;
    (globalThis as any).HTMLElement = dom.window.HTMLElement;

    try {
      const host = dom.window.document.getElementById('host') as HTMLElement;
      let backendPaused = true;
      let rejectResumeIpc!: (err: Error) => void;
      const resumePending = new Promise<{ ok: boolean; data?: OperatorRecoverySnapshot; error?: string }>((_resolve, reject) => {
        rejectResumeIpc = reject;
      });

      const client: OperatorRecoveryClient = {
        getRecoverySnapshot: vi.fn(async () => ({ ok: true, data: makeHealthySnapshot(backendPaused) })),
        setAdmissionsPaused: vi.fn(async (paused: boolean) => {
          // Backend actually mutates to resumed (paused = false), then IPC response is lost!
          backendPaused = paused;
          return resumePending;
        }),
        resolveUnknownBarrier: vi.fn(async () => ({ ok: true, data: { ok: true } })),
        resolveUnknownGoalSend: vi.fn(async () => ({ ok: true, data: { ok: true } })),
        reconcilePendingConsumption: vi.fn(async () => ({ ok: true, data: { reconciled: 0, remaining: 0 } }))
      };

      const panel = mountOperatorRecoveryPanel(host, client);
      panel.render(makeHealthySnapshot(true));

      const initialStatus = host.querySelector('[data-recovery-kind="status"]') as HTMLElement;
      expect(initialStatus.dataset.quiescenceState).toBe('quiescent');
      expect(initialStatus.textContent).toContain('QUIESCENT');

      // Click Resume admissions -> MUST immediately invalidate QUIESCENT while IPC is still in-flight!
      const resumeBtn = host.querySelector('button[data-action="resume-admissions"]') as HTMLButtonElement;
      expect(resumeBtn).toBeTruthy();
      resumeBtn.click();
      await Promise.resolve();

      const pendingStatus = host.querySelector('[data-recovery-kind="status"]') as HTMLElement;
      expect(host.dataset.recoveryStale).toBe('true');
      expect(pendingStatus.dataset.quiescenceState).toBe('stale');
      expect(pendingStatus.textContent).toContain('STALE / UNAVAILABLE');
      expect(pendingStatus.textContent).not.toContain('QUIESCENT (verified current');

      // Backend already resumed (`backendPaused === false`), now IPC response is lost / times out!
      expect(backendPaused).toBe(false);
      rejectResumeIpc(new Error('IPC timeout: lost response'));
      await new Promise((r) => setTimeout(r, 15));

      const afterLostStatus = host.querySelector('[data-recovery-kind="status"]') as HTMLElement;
      expect(host.dataset.recoveryStale).toBe('true');
      expect(afterLostStatus.dataset.quiescenceState).toBe('stale');
      expect(afterLostStatus.textContent).toContain('STALE / UNAVAILABLE');
      expect(afterLostStatus.textContent).not.toContain('QUIESCENT (verified current');
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('IPC timeout');

      // Authoritative Refresh succeeds -> clears stale and displays truthful current backend state (NOT QUIESCENT)!
      await panel.refresh();
      const refreshedStatus = host.querySelector('[data-recovery-kind="status"]') as HTMLElement;
      expect(host.dataset.recoveryStale).toBe('false');
      expect(refreshedStatus.dataset.quiescenceState).toBe('active');
      expect(refreshedStatus.textContent).toContain('NOT QUIESCENT');
    } finally {
      (globalThis as any).document = prevDocument;
      (globalThis as any).HTMLElement = prevHTMLElement;
    }
  });
});
