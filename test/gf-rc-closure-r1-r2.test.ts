/**
 * GEMFORGE OMEGA — TCASE B+ Reliability Closure Acceptance Suite (Gates R1 & R2).
 *
 * Deterministic concurrency, fault-injection, authority, and crash-consistency verification
 * against REAL production modules:
 *   - `src/main/mcp-bridge-barriers.ts` (R1.1 atomic transactions, R1.2 op fence, R1.4 witness, R2.1 proof)
 *   - `src/main/bridge.ts` (R1.3 pendingCompletions overlay, R2.1/R2.2/R2.3 authority & Option B)
 *   - `src/main/agents.ts` (R1.5 exact report reconciliation & suppression, R2.4 staged durable closure)
 *   - `src/main/goal.ts` (R2.2 strict armed Goal Send authority)
 *   - `extension/content.js` (R2.1 local DOM source-turn supersession & identical-message ambiguity)
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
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

import * as configMod from '../src/main/config.js';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import {
  flushDurable,
  initDurableStore,
  readDurable,
  resetDurableForTests,
  writeDurableNow
} from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  flushSessions,
  getSession,
  initSessionStore,
  rebindSession,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { configureInputDelivery, enqueueInput, resetInputForTests } from '../src/main/session/input.js';
import {
  beginContinuationDestinationSendNow,
  openLocalHistoryResumeNow,
  resetContinuationsForTests
} from '../src/main/session/continuation.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import { resetGeminiUsageForTests } from '../src/main/session/usage.js';
import {
  agentInfoForOwnedConversation,
  bindConversation,
  completeWorkerGenerationClosureDurable,
  evaluateCallerBarrierStatus,
  fenceWorkerGenerationAdmission,
  onSwarmPersistNow,
  peekOfferableAgentMessages,
  reconcileOfferableAgentMessages,
  resetAgentsForTests,
  restoreSwarm,
  sendMessage as sendAgentMessage,
  setPinnedWorkerGenerationsProvider,
  snapshotSwarm,
  spawn as spawnAgents,
  stageFinishAgent,
  type Caller
} from '../src/main/agents.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { resetChromeProfileLookupCacheForTest, resetLocalStateCacheForTests } from '../src/main/gemini-chrome-profiles.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { resetReleasedCallsForTests } from '../src/main/mcp/call-context.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  getSystemQuiescenceStatus,
  reconcileOperatorPendingConsumptionsNow,
  resetBridgeForTests,
  retireGeminiAuthorityGenerationNow,
  selectGeminiEnrollment,
  setBrowserOpener,
  setMcpBridgeLedgerWriteFaultHookForTests,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import { destinationContinuationMarker } from '../src/main/session/handoff-prompt.js';
import {
  MCP_BRIDGE_BARRIERS_STATE,
  armBarrierDeliveryIntentNow,
  abortBarrierDeliveryPreClickNow,
  cancelBarrierForConversationNow,
  canonicalBarrierPayloadSha256,
  getBarrierById,
  markBarrierDeliveryUnknownNow,
  noteBarrierTabLifecycle,
  persistSuspendedBarrier,
  resetBarriersForTests,
  resolveUnknownBarrierByUserNow,
  setBarrierWriteFaultHookForTests,
  setDurableWaitBarriersEnabled,
  type DurableWaitBarrierSnapshot
} from '../src/main/mcp-bridge-barriers.js';
import {
  acceptGoalReplyNow,
  goalViewFor,
  resetGoalStateForTests,
  setGoalObjectiveNow,
  setGoalSwitchNow,
  startGoalDraft
} from '../src/main/goal.js';
import { resetAdmissionFenceForTests } from '../src/main/admission-fence.js';
import { resetApprovalWaits } from '../src/main/approval-wait.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

const EXTENSION_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SLOT_A = 'slot-rc12aaaaaaaa';
const SLOT_B = 'slot-rc12bbbbbbbb';

const contentSource = readFileSync(path.join(process.cwd(), 'extension', 'content.js'), 'utf8');

function httpJson(
  url: string,
  method: 'GET' | 'POST',
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsedBody: any = text;
          try {
            parsedBody = text ? JSON.parse(text) : null;
          } catch {
            // keep text
          }
          resolve({ status: res.statusCode ?? 0, body: parsedBody });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function mcpCallKey(conversationId: string, callId: string): string {
  return createHash('sha256').update(`${conversationId}\0${callId}`).digest('hex');
}

async function initTempRuntime(prefix: string): Promise<{ dir: string; workspaceDir: string }> {
  const dir = await makeTempDir(prefix);
  const workspaceDir = path.join(dir, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, 'hello.txt'), 'hello-rc-closure\n', 'utf8');
  electronMocks.getPath.mockImplementation((name: string) =>
    name === 'userData' ? dir : path.join(dir, name || 'app')
  );
  electronMocks.getAppPath.mockReturnValue(process.cwd());
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  await saveConfig({
    ...defaultConfig(),
    roots: [{ name: 'ws', path: workspaceDir }],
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
  configureInputDelivery({
    applyAutomation: async () => undefined,
    changed: () => undefined
  });
  return { dir, workspaceDir };
}

interface PairedSlot {
  slotId: string;
  browserId: string;
  proof: string;
  headers: Record<string, string>;
  protectedSnapshot: string;
}

async function bootPairedBridge(
  dir: string,
  workspaceDir: string,
  options: { reuseSlot?: PairedSlot; slotId?: string; enrollSecondSlot?: boolean } = {}
): Promise<{
  base: string;
  port: number;
  endpoint: McpEndpoint;
  slotA: PairedSlot;
  slotB?: PairedSlot;
}> {
  const ctx: ToolContext = {
    roots: [{ name: 'ws', path: workspaceDir }],
    caps: { ...DEFAULT_CAPABILITIES, read: true, create: true, edit: true, browse: true, metadata: true, search: true },
    readOnly: false,
    agentTools: true,
    sessionTools: true
  };
  const endpoint = await startMcpServer(() => ctx);
  publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
  setBrowserOpener(async () => undefined);
  const port = await startBridge();
  expect(port).toBeGreaterThan(0);
  const base = `http://127.0.0.1:${port}`;

  onSwarmPersistNow(async (snap) => {
    await writeDurableNow('agents-swarm', snap ?? { version: 1, runs: [] }, { sync: true });
  });

  let sharedPairToken: string | null = null;
  const makeSlot = async (slotId: string, label: string, reuse?: PairedSlot): Promise<PairedSlot> => {
    const profileDir = path.join(dir, slotId, 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );
    const browserId = reuse?.browserId ?? randomUUID().replace(/-/g, '');
    let proof: string;
    if (reuse) {
      const parsed = JSON.parse(reuse.protectedSnapshot) as Record<string, unknown>;
      parsed.bridgePort = port!;
      expect(mainGeminiBrowserOwner.restoreProtectedSnapshot(slotId, JSON.stringify(parsed))).toBe(true);
      proof = reuse.proof;
    } else {
      proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
        approved: true,
        profilePath: profileDir,
        extensionOrigin: EXTENSION_ORIGIN,
        browserId,
        bridgePort: port!,
        tier: 'pro',
        slotId,
        label
      })!;
    }
    const baseHeaders = {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': browserId
    };
    if (!sharedPairToken) {
      const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
      const paired = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
      sharedPairToken = paired.body.token as string;
    }
    return {
      slotId,
      browserId,
      proof,
      protectedSnapshot: mainGeminiBrowserOwner.protectedSnapshot(slotId)!,
      headers: {
        ...baseHeaders,
        authorization: `Bearer ${sharedPairToken}`,
        'x-extension-gemini-proof': proof
      }
    };
  };

  const slotA = await makeSlot(options.slotId ?? SLOT_A, 'Pro A', options.reuseSlot);
  mainGeminiBrowserOwner.selectSlot(slotA.slotId);
  await selectGeminiEnrollment(slotA.slotId);

  let slotB: PairedSlot | undefined;
  if (options.enrollSecondSlot) {
    slotB = await makeSlot(SLOT_B, 'Pro B');
  }
  return { base, port: port!, endpoint, slotA, slotB };
}

async function mintGeminiPrime(
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  conv: string,
  tab: number
): Promise<{
  inputId: string;
  source: { tab: number; documentId: string; navigationEpoch: number };
  authority: Record<string, unknown>;
}> {
  const inputId = randomUUID();
  const source = { tab, documentId: `doc-rc-${tab}-${inputId.slice(0, 6)}`, navigationEpoch: 1 };
  const owner = `${tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    geminiChatMode: 'chat',
    text: 'Run task and report',
    mode: 'auto',
    dueAt: Date.now(),
    model: 'neon',
    reasoningEffort: 'high'
  });
  await httpJson(`${base}/input/claim`, 'POST', { id: inputId, owner, conversationId: conv, requiresAuthorization: true, provider: 'gemini', source }, headers);
  await httpJson(`${base}/input/claim`, 'POST', { id: inputId, owner, conversationId: conv, authorize: true }, headers);
  const ack = await httpJson(`${base}/input/ack`, 'POST', { id: inputId, owner, conversationId: conv, messageId: `u-prime-${tab}`, provider: 'gemini', source }, headers);
  expect(ack.status).toBe(200);
  expect(ack.body.geminiPrime).toBe(true);
  return {
    inputId,
    source,
    authority: {
      conversationId: conv,
      provider: 'gemini',
      agentCommandId: inputId,
      source
    }
  };
}

async function finishWorkerCleanly(workerConv: string, runId: string, summary: string, assignmentSeq = 1): Promise<void> {
  const fenced = fenceWorkerGenerationAdmission(workerConv, assignmentSeq);
  expect(fenced?.fenced).toBe(true);
  const staged = stageFinishAgent({ requestId: null, conversationId: workerConv, runId }, summary, { deferClosure: true });
  expect(staged.repeat).toBe(false);
  expect(staged.report).not.toBeNull();
  const finishReceiptId = staged.info.finishReceiptId!;
  const reportId = staged.report!.id;
  staged.commit();
  const closed = await completeWorkerGenerationClosureDurable({
    conversationId: workerConv,
    assignmentSeq,
    inFlightAdmittedCount: 0,
    unknownOutcomeCount: 0,
    finishReceiptId,
    reportId
  });
  expect(closed.verifiedTerminal).toBe(true);
}

async function createReadyBarrier(
  base: string,
  headers: Record<string, string>,
  conv: string,
  tab: number,
  sourceAssistantId: string
): Promise<{
  sessionId: string;
  prime: Awaited<ReturnType<typeof mintGeminiPrime>>;
  barrierId: string;
  parentKey: string;
  runId: string;
  workerConv: string;
  caller: Caller;
}> {
  const session = await createSession({ conversationId: conv, provider: 'gemini', title: `Prime ${conv}` });
  const prime = await mintGeminiPrime(base, headers, session.id, conv, tab);
  const caller: Caller = { requestId: null, conversationId: conv, sessionId: session.id };
  const spawned = spawnAgents({
    caller,
    workers: [{ task: `Worker for ${conv}`, provider: 'chatgpt' }]
  });
  const workerConv = randomUUID();
  expect(bindConversation(spawned.created[0]!.id, workerConv, spawned.runId)).toBe(true);
  const callId = `wait-${tab}-${randomUUID().slice(0, 6)}`;
  const waitRes = await httpJson(
    `${base}/mcp-bridge/call`,
    'POST',
    {
      ...prime.authority,
      callId,
      surface: 'core',
      name: 'agents',
      arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
      capabilities: { durableWaitBarrier: 1 },
      fastPathMs: 10,
      sourceAssistantTurn: { messageId: sourceAssistantId, turnId: `t-${tab}`, blocksSignature: `sig-${tab}` }
    },
    headers
  );
  expect(waitRes.status).toBe(202);
  const barrierId = waitRes.body.barrierId as string;
  await finishWorkerCleanly(workerConv, spawned.runId, `Done for ${conv}`);
  await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 3_000, interval: 15 });
  return {
    sessionId: session.id,
    prime,
    barrierId,
    parentKey: mcpCallKey(conv, callId),
    runId: spawned.runId,
    workerConv,
    caller: { ...caller, runId: spawned.runId }
  };
}

let activeDir: string | null = null;
let activeEndpoints: McpEndpoint[] = [];

afterEach(async () => {
  setBarrierWriteFaultHookForTests(null);
  setMcpBridgeLedgerWriteFaultHookForTests(null);
  setPinnedWorkerGenerationsProvider(null);
  await setDurableWaitBarriersEnabled(true).catch(() => undefined);
  await shutdownBridge().catch(() => undefined);
  for (const ep of activeEndpoints) {
    await ep.stop().catch(() => undefined);
  }
  activeEndpoints = [];
  resetBridgeForTests();
  resetBarriersForTests();
  resetGoalStateForTests();
  resetAdmissionFenceForTests();
  resetAgentsForTests();
  resetInputForTests();
  resetContinuationsForTests();
  resetCorrelationRegistryForTests();
  resetRequestTracesForTests();
  resetConnectorIdentityForTests();
  resetGeminiUsageForTests();
  resetGeminiModelsForTests();
  resetRecorderForTests();
  resetSessionStoreForTests();
  resetReleasedCallsForTests();
  resetApprovalWaits();
  resetDurableForTests();
  resetChromeProfileLookupCacheForTest();
  resetLocalStateCacheForTests();
  onSwarmPersistNow(null);
  if (activeDir) {
    await removeTempDir(activeDir).catch(() => undefined);
    activeDir = null;
  }
});

describe('Gate R1 — Atomic Durability, Cross-Lane Arbitration & Delivery Witness', () => {
  it('R1.1: cross-key barrier transaction serialization prevents B snapshot from reverting A durable delivery_intent, and recovers after write error', async () => {
    const rt = await initTempRuntime('gf-rc-r11-');
    activeDir = rt.dir;
    const boot = await bootPairedBridge(rt.dir, rt.workspaceDir);
    activeEndpoints.push(boot.endpoint);

    const bA = await createReadyBarrier(boot.base, boot.slotA.headers, 'aa11000000000001', 11, 'a-src-A');
    const bB = await createReadyBarrier(boot.base, boot.slotA.headers, 'aa11000000000002', 12, 'a-src-B');

    const claimA = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bA.barrierId, conversationId: 'aa11000000000001', source: bA.prime.source }, boot.slotA.headers);
    const claimB = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bB.barrierId, conversationId: 'aa11000000000002', source: bB.prime.source }, boot.slotA.headers);
    expect(claimA.status).toBe(200);
    expect(claimB.status).toBe(200);

    // Hold barrier A's durable write inside the transaction while B concurrently initiates delivery_intent.
    let releaseAWrite!: () => void;
    let aEnteredWrite!: () => void;
    const aEnteredPromise = new Promise<void>((resolve) => { aEnteredWrite = resolve; });
    const aWriteGate = new Promise<void>((resolve) => { releaseAWrite = resolve; });
    let deliveryIntentWrites = 0;

    setBarrierWriteFaultHookForTests(async (stage) => {
      if (stage === 'delivery_intent') {
        deliveryIntentWrites += 1;
        if (deliveryIntentWrites === 1) {
          aEnteredWrite();
          await aWriteGate;
        }
      }
    });

    const intentAPromise = httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: bA.barrierId,
        conversationId: 'aa11000000000001',
        deliveryAttemptId: 'att-cross-A',
        payloadText: claimA.body.canonicalDeliveryText,
        resultRevision: claimA.body.resultRevision,
        priorRowAnchorId: 'a-src-A',
        observedPriorAssistantId: 'a-src-A',
        source: bA.prime.source
      },
      boot.slotA.headers
    );
    await aEnteredPromise;

    const intentBPromise = httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: bB.barrierId,
        conversationId: 'aa11000000000002',
        deliveryAttemptId: 'att-cross-B',
        payloadText: claimB.body.canonicalDeliveryText,
        resultRevision: claimB.body.resultRevision,
        priorRowAnchorId: 'a-src-B',
        observedPriorAssistantId: 'a-src-B',
        source: bB.prime.source
      },
      boot.slotA.headers
    );
    // Give B time to queue behind barrierWriteChain before releasing A.
    await new Promise((r) => setTimeout(r, 25));
    releaseAWrite();

    const [resA, resB] = await Promise.all([intentAPromise, intentBPromise]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    // On disk, BOTH A and B MUST be `delivery_intent` — B's transaction read fresh post-A state!
    const onDisk = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(onDisk?.barriers.find((b) => b.barrierId === bA.barrierId)?.phase).toBe('delivery_intent');
    expect(onDisk?.barriers.find((b) => b.barrierId === bB.barrierId)?.phase).toBe('delivery_intent');

    // Queue recovers cleanly after an injected write error (`EIO`):
    let failOnce = true;
    setBarrierWriteFaultHookForTests(async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('EIO: injected transient write failure');
      }
    });
    expect(await abortBarrierDeliveryPreClickNow(bA.barrierId, 'att-cross-A')).toBe(false);
    // Subsequent transition succeeds cleanly on the same writer lane (no stuck chain):
    expect(await markBarrierDeliveryUnknownNow(bA.barrierId, 'att-cross-A', 'post_error_recovery')).toBe(true);
    expect(getBarrierById(bA.barrierId)?.phase).toBe('delivery_unknown');
  });

  it('R1.2: per-barrier cross-lane fence arbitrates Cancel vs Arm, concurrent ACK vs Cancel, and Feature Disable vs Arm at real persistence boundaries', async () => {
    const rt = await initTempRuntime('gf-rc-r12-');
    activeDir = rt.dir;
    const boot = await bootPairedBridge(rt.dir, rt.workspaceDir);
    activeEndpoints.push(boot.endpoint);

    // (a) Concurrent Cancel vs Arm on same barrier gated at sidecar persistence boundary:
    //     mutually exclusive outcome (either cancel won OR arm won -> queued cancel leaves delivery_unknown)
    const conv1 = 'aa12000000000001';
    const b1 = await createReadyBarrier(boot.base, boot.slotA.headers, conv1, 21, 'a-r12-1');
    const c1 = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b1.barrierId, conversationId: conv1, source: b1.prime.source }, boot.slotA.headers);
    expect(c1.status).toBe(200);
    let releaseArm1Write!: () => void;
    let arm1EnteredWrite!: () => void;
    const arm1Entered = new Promise<void>((resolve) => { arm1EnteredWrite = resolve; });
    const arm1Gate = new Promise<void>((resolve) => { releaseArm1Write = resolve; });
    let arm1Gated = false;
    setBarrierWriteFaultHookForTests(async (stage) => {
      if (stage === 'delivery_intent' && !arm1Gated) {
        arm1Gated = true;
        arm1EnteredWrite();
        await arm1Gate;
      }
    });
    const arm1Promise = armBarrierDeliveryIntentNow({
      barrierId: b1.barrierId,
      conversationId: conv1,
      slotId: boot.slotA.slotId,
      slotGeneration: mainGeminiBrowserOwner.slotGeneration(boot.slotA.slotId),
      document: { browserId: boot.slotA.browserId, ...b1.prime.source },
      deliveryAttemptId: 'att-r12-race',
      payloadText: c1.body.canonicalDeliveryText,
      resultRevision: c1.body.resultRevision,
      priorRowAnchorId: 'a-r12-1',
      observedPriorAssistantId: 'a-r12-1'
    });
    await arm1Entered;
    let cancel1SettledBeforeRelease = false;
    const cancel1Promise = cancelBarrierForConversationNow(conv1, 'cancel_wait', 'race_cancel').then((r) => {
      cancel1SettledBeforeRelease = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 25));
    // `withBarrierOpFence(key)` MUST hold cancel queued while Arm is mid-fsync!
    expect(cancel1SettledBeforeRelease).toBe(false);
    setBarrierWriteFaultHookForTests(null);
    releaseArm1Write();
    const [armOutcome, cancelOutcome] = await Promise.all([arm1Promise, cancel1Promise]);
    expect(armOutcome.authorized).toBe(true);
    expect(cancelOutcome.cancelled).toBe(false);
    expect(cancelOutcome.blockedByPhase).toBe('delivery_unknown');
    expect(getBarrierById(b1.barrierId)?.phase).toBe('delivery_unknown');
    expect(getBarrierById(b1.barrierId)?.cancelAmbiguous).toBe(true);

    // (b) ACTUAL concurrent ACK vs Cancel race gated at parent ledger persistence boundary!
    const conv2 = 'aa12000000000002';
    const b2 = await createReadyBarrier(boot.base, boot.slotA.headers, conv2, 22, 'a-r12-2');
    const c2 = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b2.barrierId, conversationId: conv2, source: b2.prime.source }, boot.slotA.headers);
    expect(c2.status).toBe(200);
    const p2 = c2.body.canonicalDeliveryText as string;
    const rev2 = c2.body.resultRevision as string;
    const arm2 = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: b2.barrierId,
        conversationId: conv2,
        deliveryAttemptId: 'att-r12-2',
        payloadText: p2,
        resultRevision: rev2,
        priorRowAnchorId: 'a-r12-2',
        observedPriorAssistantId: 'a-r12-2',
        source: b2.prime.source
      },
      boot.slotA.headers
    );
    expect(arm2.status).toBe(200);

    let releaseAck2Write!: () => void;
    let ack2EnteredWrite!: () => void;
    const ack2Entered = new Promise<void>((resolve) => { ack2EnteredWrite = resolve; });
    const ack2Gate = new Promise<void>((resolve) => { releaseAck2Write = resolve; });
    let ack2Gated = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, includedKeys) => {
      if (includedKeys.has(b2.parentKey) && !ack2Gated) {
        ack2Gated = true;
        ack2EnteredWrite();
        await ack2Gate;
      }
    });

    const ack2Promise = httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b2.barrierId,
        conversationId: conv2,
        deliveryAttemptId: 'att-r12-2',
        resultRevision: rev2,
        sent: true,
        acceptedUserMessageId: 'u-r12-ack-won',
        observedPayloadSha256: canonicalBarrierPayloadSha256(p2),
        observedPriorAssistantId: 'a-r12-2',
        observedPriorUserRowId: 'a-r12-2',
        source: b2.prime.source
      },
      boot.slotA.headers
    );
    await ack2Entered;

    // While ACK holds `withBarrierOpFence(b2.parentKey)` mid-parent-fsync, fire competing Stop Cancel!
    let cancel2ResolvedEarly = false;
    const cancel2Promise = cancelBarrierForConversationNow(conv2, 'stop', 'concurrent_stop_during_ack').then((r) => {
      cancel2ResolvedEarly = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(cancel2ResolvedEarly).toBe(false);
    expect(getBarrierById(b2.barrierId)?.phase).toBe('delivery_intent');

    setMcpBridgeLedgerWriteFaultHookForTests(null);
    releaseAck2Write();
    const [ack2Res, cancel2Res] = await Promise.all([ack2Promise, cancel2Promise]);
    expect(ack2Res.status).toBe(200);
    expect(ack2Res.body).toMatchObject({ ok: true, phase: 'completed', consumedMessages: 1 });
    expect(cancel2Res.cancelled).toBe(false);
    expect(getBarrierById(b2.barrierId)).toBeNull();
    const diskB2 = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    const rowB2 = diskB2?.calls.find((c) => c.key === b2.parentKey);
    expect(rowB2?.state).toBe('completed');
    expect(rowB2?.deliveryWitness?.acceptedUserMessageId).toBe('u-r12-ack-won');

    // (c) ACTUAL concurrent Feature Disable vs Arm race gated at real persistence boundaries!
    const conv3 = 'aa12000000000003';
    const b3 = await createReadyBarrier(boot.base, boot.slotA.headers, conv3, 23, 'a-r12-3');
    const c3 = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b3.barrierId, conversationId: conv3, source: b3.prime.source }, boot.slotA.headers);
    expect(c3.status).toBe(200);
    // Also create an actively suspended barrier `bSusp` so feature-disable must wake it mid-race.
    const convSusp = 'aa12000000000004';
    const sessSusp = await createSession({ conversationId: convSusp, provider: 'gemini', title: 'R1.2 Susp' });
    const primeSusp = await mintGeminiPrime(boot.base, boot.slotA.headers, sessSusp.id, convSusp, 24);
    const spawnSusp = spawnAgents({ caller: { requestId: null, conversationId: convSusp, sessionId: sessSusp.id }, workers: [{ task: 'Stay active', provider: 'chatgpt' }] });
    expect(bindConversation(spawnSusp.created[0]!.id, randomUUID(), spawnSusp.runId)).toBe(true);
    const waitSusp = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...primeSusp.authority,
        callId: 'wait-r12-susp',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 10,
        sourceAssistantTurn: { messageId: 'a-r12-susp', turnId: 't-24', blocksSignature: 'sig-24' }
      },
      boot.slotA.headers
    );
    expect(waitSusp.status).toBe(202);
    const suspBarrierId = waitSusp.body.barrierId as string;

    let releaseArm3Write!: () => void;
    let arm3EnteredWrite!: () => void;
    const arm3Entered = new Promise<void>((resolve) => { arm3EnteredWrite = resolve; });
    const arm3Gate = new Promise<void>((resolve) => { releaseArm3Write = resolve; });
    let arm3Gated = false;
    setBarrierWriteFaultHookForTests(async (stage) => {
      if (stage === 'delivery_intent' && !arm3Gated) {
        arm3Gated = true;
        arm3EnteredWrite();
        await arm3Gate;
      }
    });
    const arm3Promise = httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: b3.barrierId,
        conversationId: conv3,
        deliveryAttemptId: 'att-r12-3',
        payloadText: c3.body.canonicalDeliveryText,
        resultRevision: c3.body.resultRevision,
        priorRowAnchorId: 'a-r12-3',
        observedPriorAssistantId: 'a-r12-3',
        source: b3.prime.source
      },
      boot.slotA.headers
    );
    await arm3Entered;
    // Concurrently disable durable wait barriers while `b3` Arm is mid-fsync!
    let disableSettledEarly = false;
    const disablePromise = setDurableWaitBarriersEnabled(false).then(() => {
      disableSettledEarly = true;
    });
    await new Promise((r) => setTimeout(r, 25));
    // Disable MUST drain `barrierWriteChain` before settling!
    expect(disableSettledEarly).toBe(false);
    setBarrierWriteFaultHookForTests(null);
    releaseArm3Write();
    const [arm3Res] = await Promise.all([arm3Promise, disablePromise]);
    expect(arm3Res.status).toBe(200);
    // `b3` remains cleanly armed in `delivery_intent`, while `bSusp` woke cleanly to `result_ready` (`feature_disabled_early_wake`)!
    expect(getBarrierById(b3.barrierId)?.phase).toBe('delivery_intent');
    expect(getBarrierById(suspBarrierId)?.phase).toBe('result_ready');
    expect(getBarrierById(suspBarrierId)?.resultPayload?.wakeReason).toBe('feature_disabled_early_wake');
    // New suspend admission while disabled fails closed!
    const blockedNewSuspend = await persistSuspendedBarrier({
      key: mcpCallKey('aa12000000000099', 'blocked-while-disabled'),
      callId: 'blocked-while-disabled',
      agentCommandId: 'cmd-dis',
      primeRunId: randomUUID(),
      sessionId: 'sess-dis',
      conversationId: 'aa12000000000099',
      slotId: boot.slotA.slotId,
      slotGeneration: mainGeminiBrowserOwner.slotGeneration(boot.slotA.slotId),
      document: { browserId: boot.slotA.browserId, tab: 99, documentId: 'doc-99', navigationEpoch: 1 },
      sourceAssistantTurn: { messageId: 'a-99', turnId: 't-99', blocksSignature: 'sig-99' },
      mode: 'all_terminal',
      targets: ['worker-1'],
      urgentPreempt: true,
      coalesceMs: 0,
      deadlineAt: Date.now() + 30_000,
      pinnedPriorBatchKeys: []
    });
    expect(blockedNewSuspend).toEqual({ ok: false, error: 'durable_wait_barriers_disabled' });

    // (d) Same-key competing abort vs unknown serialized cleanly (at most one wins)
    const [aborted, markedUnknown] = await Promise.all([
      abortBarrierDeliveryPreClickNow(b3.barrierId, 'att-r12-3'),
      markBarrierDeliveryUnknownNow(b3.barrierId, 'att-r12-3', 'competing_unknown')
    ]);
    expect(aborted !== markedUnknown).toBe(true);
    expect(getBarrierById(b3.barrierId)?.phase).toBe(aborted ? 'result_ready' : 'delivery_unknown');
    await setDurableWaitBarriersEnabled(true);
  });

  it('R1.3: pendingCompletions overlay hides provisional completion before fsync, coalesces independent keys, rejects conflicting completion, and fences ambiguous writes', async () => {
    const rt = await initTempRuntime('gf-rc-r13-');
    activeDir = rt.dir;
    const boot = await bootPairedBridge(rt.dir, rt.workspaceDir);
    activeEndpoints.push(boot.endpoint);

    // Prepare 3 distinct barriers across 3 independent conversations to prove:
    //  (1) provisional completion invisibility while parent fsync is held
    //  (2) independent-key write coalescing across distinct parent keys in a single drain write
    const conv1 = 'aa13000000000001';
    const conv2 = 'aa13000000000002';
    const conv3 = 'aa13000000000003';
    const b1 = await createReadyBarrier(boot.base, boot.slotA.headers, conv1, 31, 'a-r13-1');
    const b2 = await createReadyBarrier(boot.base, boot.slotA.headers, conv2, 32, 'a-r13-2');
    const b3 = await createReadyBarrier(boot.base, boot.slotA.headers, conv3, 33, 'a-r13-3');

    const claim1 = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b1.barrierId, conversationId: conv1, source: b1.prime.source }, boot.slotA.headers);
    const claim2 = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b2.barrierId, conversationId: conv2, source: b2.prime.source }, boot.slotA.headers);
    const claim3 = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b3.barrierId, conversationId: conv3, source: b3.prime.source }, boot.slotA.headers);
    expect(claim1.status).toBe(200);
    expect(claim2.status).toBe(200);
    expect(claim3.status).toBe(200);

    const p1 = claim1.body.canonicalDeliveryText as string;
    const p2 = claim2.body.canonicalDeliveryText as string;
    const p3 = claim3.body.canonicalDeliveryText as string;
    const rev1 = claim1.body.resultRevision as string;
    const rev2 = claim2.body.resultRevision as string;
    const rev3 = claim3.body.resultRevision as string;

    for (const [b, conv, att, payloadText, rev, anchor] of [
      [b1, conv1, 'att-r13-1', p1, rev1, 'a-r13-1'],
      [b2, conv2, 'att-r13-2', p2, rev2, 'a-r13-2'],
      [b3, conv3, 'att-r13-3', p3, rev3, 'a-r13-3']
    ] as const) {
      const armRes = await httpJson(
        `${boot.base}/mcp-bridge/barrier/delivery-intent`,
        'POST',
        {
          barrierId: b.barrierId,
          conversationId: conv,
          deliveryAttemptId: att,
          payloadText,
          resultRevision: rev,
          priorRowAnchorId: anchor,
          observedPriorAssistantId: anchor,
          source: b.prime.source
        },
        boot.slotA.headers
      );
      expect(armRes.status).toBe(200);
    }

    // Hold parent fsync on flight #1 (`b1.parentKey`) while concurrently launching ACKs for `b2` & `b3`!
    let releaseFlight1!: () => void;
    let flight1Entered!: () => void;
    const flight1EnteredPromise = new Promise<void>((resolve) => { flight1Entered = resolve; });
    const flight1Gate = new Promise<void>((resolve) => { releaseFlight1 = resolve; });
    const observedWriteBatches: Array<Set<string>> = [];
    let gatedFlight1 = false;

    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, includedKeys) => {
      observedWriteBatches.push(new Set(includedKeys));
      if (!gatedFlight1 && includedKeys.has(b1.parentKey)) {
        gatedFlight1 = true;
        flight1Entered();
        await flight1Gate;
      }
    });

    const ack1Promise = httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b1.barrierId,
        conversationId: conv1,
        deliveryAttemptId: 'att-r13-1',
        resultRevision: rev1,
        sent: true,
        acceptedUserMessageId: 'u-r13-1',
        observedPayloadSha256: canonicalBarrierPayloadSha256(p1),
        observedPriorAssistantId: 'a-r13-1',
        observedPriorUserRowId: 'a-r13-1',
        source: b1.prime.source
      },
      boot.slotA.headers
    );
    await flight1EnteredPromise;

    // 1. Provisional completion invisibility BEFORE parent fsync lands:
    //    - Disk parent ledger STILL shows `admitted` (NEVER prematurely `completed`!)
    //    - Sidecar STILL holds `delivery_intent`
    //    - Quiescence reports `pendingCompletionFlights >= 1`
    //    - Replay of `b1`'s callId blocks behind `mcpBridgePendingCompletions` until fsync settles!
    const diskMidFlight = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    expect(diskMidFlight?.calls.find((c) => c.key === b1.parentKey)?.state).toBe('admitted');
    expect(getBarrierById(b1.barrierId)?.phase).toBe('delivery_intent');
    expect(getSystemQuiescenceStatus().pendingCompletionFlights).toBeGreaterThanOrEqual(1);

    let replayResolvedEarly = false;
    const b1CallId = getBarrierById(b1.barrierId)!.callId;
    const replayWhileHeld = httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...b1.prime.authority,
        callId: b1CallId,
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 }
      },
      boot.slotA.headers
    ).then((r) => {
      replayResolvedEarly = true;
      return r;
    });

    // 2. Enqueue BOTH independent keys (`b2` & `b3`) while flight #1 is held so drain coalesces them in 1 batch!
    const ack2Promise = httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b2.barrierId,
        conversationId: conv2,
        deliveryAttemptId: 'att-r13-2',
        resultRevision: rev2,
        sent: true,
        acceptedUserMessageId: 'u-r13-2',
        observedPayloadSha256: canonicalBarrierPayloadSha256(p2),
        observedPriorAssistantId: 'a-r13-2',
        observedPriorUserRowId: 'a-r13-2',
        source: b2.prime.source
      },
      boot.slotA.headers
    );
    const ack3Promise = httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b3.barrierId,
        conversationId: conv3,
        deliveryAttemptId: 'att-r13-3',
        resultRevision: rev3,
        sent: true,
        acceptedUserMessageId: 'u-r13-3',
        observedPayloadSha256: canonicalBarrierPayloadSha256(p3),
        observedPriorAssistantId: 'a-r13-3',
        observedPriorUserRowId: 'a-r13-3',
        source: b3.prime.source
      },
      boot.slotA.headers
    );
    await new Promise((r) => setTimeout(r, 25));
    expect(replayResolvedEarly).toBe(false);

    releaseFlight1();
    const [ack1Res, ack2Res, ack3Res, replayRes] = await Promise.all([ack1Promise, ack2Promise, ack3Promise, replayWhileHeld]);
    setMcpBridgeLedgerWriteFaultHookForTests(null);

    expect(ack1Res.status).toBe(200);
    expect(ack2Res.status).toBe(200);
    expect(ack3Res.status).toBe(200);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.acceptedUserMessageId).toBe('u-r13-1');
    // Independent keys `b2.parentKey` AND `b3.parentKey` MUST have coalesced into a single drain write batch!
    expect(observedWriteBatches.some((batch) => batch.has(b2.parentKey) && batch.has(b3.parentKey))).toBe(true);

    // 3. Conflicting completion identity returns conflict & NEVER overwrites committed deliveryWitness:
    //    Fault Stage 4 cleanup so sidecar survives after Stage 1 commits `barrier_delivered`, mark it
    //    `delivery_unknown`, then attempt a conflicting `barrier_cancelled` dismiss via `resolveUnknownBarrierByUserNow`!
    const convConflict = 'aa13000000000004';
    const bConf = await createReadyBarrier(boot.base, boot.slotA.headers, convConflict, 34, 'a-r13-4');
    const cConf = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bConf.barrierId, conversationId: convConflict, source: bConf.prime.source }, boot.slotA.headers);
    const pConf = cConf.body.canonicalDeliveryText as string;
    const revConf = cConf.body.resultRevision as string;
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: bConf.barrierId,
            conversationId: convConflict,
            deliveryAttemptId: 'att-r13-conf',
            payloadText: pConf,
            resultRevision: revConf,
            priorRowAnchorId: 'a-r13-4',
            observedPriorAssistantId: 'a-r13-4',
            source: bConf.prime.source
          },
          boot.slotA.headers
        )
      ).status
    ).toBe(200);
    setBarrierWriteFaultHookForTests((stage) => {
      if (stage === 'cleanup') throw new Error('EIO: keep sidecar to test conflicting parent completion');
    });
    const ackConf = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: bConf.barrierId,
        conversationId: convConflict,
        deliveryAttemptId: 'att-r13-conf',
        resultRevision: revConf,
        sent: true,
        acceptedUserMessageId: 'u-r13-conf-delivered',
        observedPayloadSha256: canonicalBarrierPayloadSha256(pConf),
        observedPriorAssistantId: 'a-r13-4',
        observedPriorUserRowId: 'a-r13-4',
        source: bConf.prime.source
      },
      boot.slotA.headers
    );
    expect(ackConf.status).toBe(200);
    setBarrierWriteFaultHookForTests(null);
    // Sidecar still holds `delivery_intent`; move to `delivery_unknown` and attempt conflicting `dismiss` (`barrier_cancelled`)!
    expect(await markBarrierDeliveryUnknownNow(bConf.barrierId, 'att-r13-conf', 'test_conflict_path')).toBe(true);
    const conflictingDismiss = await resolveUnknownBarrierByUserNow({ barrierId: bConf.barrierId, action: 'dismiss' });
    expect(conflictingDismiss).toEqual({ ok: false, reason: 'dismiss_failed' });
    // Conflicting `delivery-ack` with a different deliveryAttemptId ALSO fails closed 409!
    const conflictingAck = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: bConf.barrierId,
        conversationId: convConflict,
        deliveryAttemptId: 'att-r13-conf-WRONG',
        resultRevision: revConf,
        sent: true,
        acceptedUserMessageId: 'u-r13-conf-wrong',
        observedPayloadSha256: canonicalBarrierPayloadSha256(pConf),
        observedPriorAssistantId: 'a-r13-4',
        observedPriorUserRowId: 'a-r13-4',
        source: bConf.prime.source
      },
      boot.slotA.headers
    );
    expect(conflictingAck.status).toBe(409);
    expect(conflictingAck.body.error).toBe('delivery_attempt_mismatch');
    const diskConf = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    expect(diskConf?.calls.find((c) => c.key === bConf.parentKey)?.deliveryWitness?.acceptedUserMessageId).toBe('u-r13-conf-delivered');

    // 4. Ambiguous parent ledger write failure during delivery-ack -> fences key (503) & NEVER cleans sidecar!
    const convAmbig = 'aa13000000000005';
    const bAmbig = await createReadyBarrier(boot.base, boot.slotA.headers, convAmbig, 35, 'a-r13-5');
    const claimAmbig = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bAmbig.barrierId, conversationId: convAmbig, source: bAmbig.prime.source }, boot.slotA.headers);
    const payloadAmbig = claimAmbig.body.canonicalDeliveryText as string;
    const revAmbig = claimAmbig.body.resultRevision as string;
    const intentAmbig = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: bAmbig.barrierId,
        conversationId: convAmbig,
        deliveryAttemptId: 'att-r13-ambig',
        payloadText: payloadAmbig,
        resultRevision: revAmbig,
        priorRowAnchorId: 'a-r13-5',
        observedPriorAssistantId: 'a-r13-5',
        source: bAmbig.prime.source
      },
      boot.slotA.headers
    );
    expect(intentAmbig.status).toBe(200);

    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, includedKeys) => {
      if (includedKeys.has(bAmbig.parentKey)) {
        throw new Error('EIO: parent completion write ambiguous');
      }
    });
    const failedAck = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: bAmbig.barrierId,
        conversationId: convAmbig,
        deliveryAttemptId: 'att-r13-ambig',
        resultRevision: revAmbig,
        sent: true,
        acceptedUserMessageId: 'u-r13-delivered',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadAmbig),
        observedPriorAssistantId: 'a-r13-5',
        observedPriorUserRowId: 'a-r13-5',
        source: bAmbig.prime.source
      },
      boot.slotA.headers
    );
    expect(failedAck.status).toBe(503);
    expect(failedAck.body.ok).toBe(false);
    // Sidecar MUST NOT have been cleaned up and parent MUST NOT have become durably completed!
    expect(getBarrierById(bAmbig.barrierId)).not.toBeNull();
    const diskAfterFail = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    expect(diskAfterFail?.calls.find((c) => c.key === bAmbig.parentKey)?.state).toBe('admitted');

    // Clear write fault: ambiguous key remains fenced against ordinary replay (503 call_outcome_unknown)
    setMcpBridgeLedgerWriteFaultHookForTests(null);
    const replayAfterAmbiguous = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...bAmbig.prime.authority,
        callId: getBarrierById(bAmbig.barrierId)!.callId,
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 }
      },
      boot.slotA.headers
    );
    expect(replayAfterAmbiguous.status).toBe(503);
    expect(replayAfterAmbiguous.body.error).toBe('call_outcome_unknown');
  });

  it('R1.4 & R1.5: 4-stage delivery witness enforces pending & ambiguous custody before consumption, survives Stage 1->2 crash, and reconciles idempotently across Compact & Resume', async () => {
    const rt = await initTempRuntime('gf-rc-r14-');
    activeDir = rt.dir;
    const boot1 = await bootPairedBridge(rt.dir, rt.workspaceDir);
    activeEndpoints.push(boot1.endpoint);

    // (A) Pending & ambiguous custody BEFORE consumption reconciliation:
    //     suppresses re-offer WITHOUT prematurely consuming reports until parent commits!
    const convCustody = 'aa14000000000002';
    const bCustody = await createReadyBarrier(boot1.base, boot1.slotA.headers, convCustody, 42, 'a-r14-custody');
    const claimCustody = await httpJson(`${boot1.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: bCustody.barrierId, conversationId: convCustody, source: bCustody.prime.source }, boot1.slotA.headers);
    expect(claimCustody.status).toBe(200);
    const payloadCustody = claimCustody.body.canonicalDeliveryText as string;
    const revCustody = claimCustody.body.resultRevision as string;
    expect(peekOfferableAgentMessages(bCustody.caller)).toHaveLength(1);

    const armCustody = await httpJson(
      `${boot1.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: bCustody.barrierId,
        conversationId: convCustody,
        deliveryAttemptId: 'att-r14-custody',
        payloadText: payloadCustody,
        resultRevision: revCustody,
        priorRowAnchorId: 'a-r14-custody',
        observedPriorAssistantId: 'a-r14-custody',
        source: bCustody.prime.source
      },
      boot1.slotA.headers
    );
    expect(armCustody.status).toBe(200);
    // Armed delivery_intent already suppresses re-offer without consuming report!
    expect(peekOfferableAgentMessages(bCustody.caller)).toHaveLength(0);

    let failCustodyParent!: () => void;
    let custodyEnteredParent!: () => void;
    const custodyEnteredPromise = new Promise<void>((resolve) => { custodyEnteredParent = resolve; });
    const custodyGate = new Promise<void>((resolve) => { failCustodyParent = resolve; });
    let custodyHooked = false;
    setMcpBridgeLedgerWriteFaultHookForTests(async (_rev, includedKeys) => {
      if (!custodyHooked && includedKeys.has(bCustody.parentKey)) {
        custodyHooked = true;
        custodyEnteredParent();
        await custodyGate;
        throw new Error('EIO: parent write failed ambiguously during custody test');
      }
    });

    const custodyAckPromise = httpJson(
      `${boot1.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: bCustody.barrierId,
        conversationId: convCustody,
        deliveryAttemptId: 'att-r14-custody',
        resultRevision: revCustody,
        sent: true,
        acceptedUserMessageId: 'u-r14-custody',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadCustody),
        observedPriorAssistantId: 'a-r14-custody',
        observedPriorUserRowId: 'a-r14-custody',
        source: bCustody.prime.source
      },
      boot1.slotA.headers
    );
    await custodyEnteredPromise;
    // While parent fsync is HELD (provisional pending completion):
    // report is suppressed from offerable view, AND reconciliation refuses to prematurely consume it!
    try {
      expect(peekOfferableAgentMessages(bCustody.caller)).toHaveLength(0);
      expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
        reconciled: 0,
        remaining: 0,
        pendingCustodyCount: 1,
        ambiguousCustodyCount: 0,
        allAuthoritativeStoresHealthy: true,
        completed: false,
        blocker: 'pending_custody_in_flight'
      });
      expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    } finally {
      failCustodyParent();
    }

    // Fail parent write -> moves into ambiguous completion overlay (`mcpBridgeAmbiguousCompletionOverlays`):
    // report MUST stay suppressed, AND reconciliation MUST STILL refuse premature consumption!
    const custodyAckRes = await custodyAckPromise;
    setMcpBridgeLedgerWriteFaultHookForTests(null);
    expect(custodyAckRes.status).toBe(503);
    expect(peekOfferableAgentMessages(bCustody.caller)).toHaveLength(0);
    expect(await reconcileOperatorPendingConsumptionsNow()).toMatchObject({
      reconciled: 0,
      remaining: 0,
      ambiguousCustodyCount: 1,
      allAuthoritativeStoresHealthy: false,
      completed: false,
      blocker: 'ambiguous_custody_unresolved'
    });
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);

    // While parentLedger is in `persistence_ambiguous`, new Gemini admissions fail closed (503 authoritative_store_unhealthy):
    const blockedWhileAmbig = await httpJson(
      `${boot1.base}/mcp-bridge/call`,
      'POST',
      {
        ...bCustody.prime.authority,
        callId: 'blocked-while-parent-ambiguous',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/hello.txt'] }
      },
      boot1.slotA.headers
    );
    expect(blockedWhileAmbig.status).toBe(503);
    expect(blockedWhileAmbig.body.error).toBe('authoritative_store_unhealthy');

    // An unrelated durable parent ledger commit (authority watermark persist) includes & promotes the ambiguous overlay
    // to committed consumption authority and heals parentLedger health; ONLY AFTER that revision commits may
    // reconciliation consume the report and clean up the sidecar!
    await retireGeminiAuthorityGenerationNow('sess-unrelated-promo', 'aa14000000000098', 'prime', 2, 'cmd-unrelated-promo');
    const afterPromotionRecon = await reconcileOperatorPendingConsumptionsNow();
    expect(afterPromotionRecon).toMatchObject({
      reconciled: 1,
      remaining: 0,
      committedPendingRemaining: 0,
      pendingCustodyCount: 0,
      ambiguousCustodyCount: 0,
      allAuthoritativeStoresHealthy: true,
      completed: true,
      blocker: null
    });
    expect(getBarrierById(bCustody.barrierId)).toBeNull();
    expect(peekOfferableAgentMessages(bCustody.caller)).toHaveLength(0);

    // (B) Stage 1 -> Stage 2 crash, cold restart boot reconciliation, and Compact & Resume lineage!
    const conv = 'aa14000000000001';
    const b = await createReadyBarrier(boot1.base, boot1.slotA.headers, conv, 41, 'a-r14-1');
    const claim = await httpJson(`${boot1.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b.barrierId, conversationId: conv, source: b.prime.source }, boot1.slotA.headers);
    const payloadText = claim.body.canonicalDeliveryText as string;
    const resultRevision = claim.body.resultRevision as string;
    const deliveredIds = claim.body.result.peekedMessageIds as string[];
    expect(deliveredIds.length).toBeGreaterThanOrEqual(1);

    const intent = await httpJson(
      `${boot1.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: b.barrierId,
        conversationId: conv,
        deliveryAttemptId: 'att-r14-1',
        payloadText,
        resultRevision,
        priorRowAnchorId: 'a-r14-1',
        observedPriorAssistantId: 'a-r14-1',
        source: b.prime.source
      },
      boot1.slotA.headers
    );
    expect(intent.status).toBe(200);

    // Fault swarm persistence during Stage 2 so Stage 1 (Parent deliveryWitness `pending`) commits durably,
    // while Stage 2 (swarm report consumption) fails!
    onSwarmPersistNow(async () => {
      throw new Error('EIO: simulated swarm persist failure at Stage 2');
    });

    const ackRes = await httpJson(
      `${boot1.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b.barrierId,
        conversationId: conv,
        deliveryAttemptId: 'att-r14-1',
        resultRevision,
        sent: true,
        acceptedUserMessageId: 'u-r14-delivered',
        observedPayloadSha256: canonicalBarrierPayloadSha256(payloadText),
        observedPriorAssistantId: 'a-r14-1',
        observedPriorUserRowId: 'a-r14-1',
        source: b.prime.source
      },
      boot1.slotA.headers
    );
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.ok).toBe(true);
    expect(ackRes.body.reconciliationPending).toBe(true);

    // Verify Stage 1 witness persisted durably on parent ledger with status: 'pending' and full immutable identity!
    const parentDisk = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    const parentRow = parentDisk?.calls.find((c) => c.key === b.parentKey);
    expect(parentRow?.state).toBe('completed');
    expect(parentRow?.deliveryWitness).toMatchObject({
      parentKey: b.parentKey,
      barrierId: b.barrierId,
      conversationId: conv,
      sessionId: b.sessionId,
      primeRunId: b.runId,
      deliveryAttemptId: 'att-r14-1',
      acceptedUserMessageId: 'u-r14-delivered',
      deliveredReportIds: deliveredIds
    });
    expect(parentRow?.consumptionReconciliation?.status).toBe('pending');

    // FC-03: Pending delivered report IDs MUST be suppressed from offerable messages AND quiescence MUST be false!
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(0);
    expect(getSystemQuiescenceStatus().quiescent).toBe(false);
    expect(getSystemQuiescenceStatus().pendingConsumptionReconciliations).toBeGreaterThanOrEqual(1);

    // Restore healthy swarm persistence and simulate cold restart -> boot reconciles pending consumption automatically!
    await flushSessions();
    await flushDurable();
    const savedSwarm = await readDurable<any>('agents-swarm');
    expect(savedSwarm).not.toBeNull();
    await shutdownBridge();
    resetBridgeForTests();
    resetBarriersForTests();
    resetAgentsForTests();
    (mainGeminiBrowserOwner as unknown as { slotGenerations?: Map<string, number> }).slotGenerations?.clear();
    restoreSwarm(savedSwarm);

    const boot2 = await bootPairedBridge(rt.dir, rt.workspaceDir, { reuseSlot: boot1.slotA });
    activeEndpoints.push(boot2.endpoint);

    // Boot reconciliation inside ensureMcpBridgeLedger() (invoked by reconcileOperatorPendingConsumptionsNow)
    // completes Stage 2 -> Stage 3 -> Stage 4 cleanly (remaining === 0)!
    const recOutcome = await reconcileOperatorPendingConsumptionsNow();
    expect(recOutcome.remaining).toBe(0);
    const parentAfterBoot = await readDurable<{ calls: any[] }>('mcp-bridge-calls');
    const reconciledRow = parentAfterBoot?.calls.find((c) => c.key === b.parentKey);
    expect(reconciledRow?.consumptionReconciliation?.status).toBe('reconciled');
    expect(peekOfferableAgentMessages(b.caller)).toHaveLength(0);
    expect(getBarrierById(b.barrierId)).toBeNull();
    expect(getSystemQuiescenceStatus().pendingConsumptionReconciliations).toBe(0);

    // Structured reconcileOfferableAgentMessages distinguishes `consumedNow`, `alreadyConsumed`, `unresolved`,
    // and works across legitimate Compact & Resume (`lineageConversationIds`)!
    const destConv = 'aa14000000000099';
    await rebindSession(b.sessionId, conv, destConv);
    const repeatReconcile = reconcileOfferableAgentMessages(
      { requestId: null, conversationId: destConv, sessionId: b.sessionId, runId: b.runId, lineageConversationIds: [conv] },
      [...deliveredIds, 'nonexistent-report-id']
    );
    expect(repeatReconcile.consumedNow).toEqual([]);
    expect(repeatReconcile.alreadyConsumed).toEqual(deliveredIds);
    expect(repeatReconcile.unresolved).toEqual([{ id: 'nonexistent-report-id', reason: 'missing' }]);
  });
});

describe('Gate R2 — Browser Boundary Proof, Goal Send Authority, Option B & Staged Closure', () => {
  it('R2.1: /events manual user interjection cancels result_ready barrier; strict proof rejects missing anchor, mismatched assistant/payload/document, and manual duplicate ambiguity', async () => {
    const rt = await initTempRuntime('gf-rc-r21-');
    activeDir = rt.dir;
    const boot = await bootPairedBridge(rt.dir, rt.workspaceDir);
    activeEndpoints.push(boot.endpoint);

    // (a) Manual user message via /events cancels a `result_ready` barrier (not just `suspended`!)
    const convInterject = 'aa21000000000001';
    const b1 = await createReadyBarrier(boot.base, boot.slotA.headers, convInterject, 51, 'a-r21-1');
    expect(getBarrierById(b1.barrierId)?.phase).toBe('result_ready');
    const evRes = await httpJson(
      `${boot.base}/events`,
      'POST',
      {
        conversationId: convInterject,
        provider: 'gemini',
        events: [{ kind: 'user_message', time: Date.now(), messageId: 'u-manual-interject', text: 'Stop waiting, do this instead', authoredNow: true }]
      },
      boot.slotA.headers
    );
    expect(evRes.status).toBe(200);
    expect(getBarrierById(b1.barrierId)).toBeNull();

    // (b) Strict delivery-intent & delivery-ack proof rejection + manual duplicate ambiguity -> delivery_unknown
    const convStrict = 'aa21000000000002';
    const b2 = await createReadyBarrier(boot.base, boot.slotA.headers, convStrict, 52, 'a-r21-strict');
    const claim2 = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b2.barrierId, conversationId: convStrict, source: b2.prime.source }, boot.slotA.headers);
    const payloadText = claim2.body.canonicalDeliveryText as string;
    const rev2 = claim2.body.resultRevision as string;

    // Missing priorRowAnchorId -> 409
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          { barrierId: b2.barrierId, conversationId: convStrict, deliveryAttemptId: 'att-no-anchor', payloadText, resultRevision: rev2, observedPriorAssistantId: 'a-r21-strict', source: b2.prime.source },
          boot.slotA.headers
        )
      ).status
    ).toBe(409);

    // Mismatched observedPriorAssistantId -> 409
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          { barrierId: b2.barrierId, conversationId: convStrict, deliveryAttemptId: 'att-bad-asst', payloadText, resultRevision: rev2, priorRowAnchorId: 'a-r21-strict', observedPriorAssistantId: 'a-WRONG-TURN', source: b2.prime.source },
          boot.slotA.headers
        )
      ).status
    ).toBe(409);

    // Mismatched document without explicit reproof -> 409
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: b2.barrierId,
            conversationId: convStrict,
            deliveryAttemptId: 'att-bad-doc',
            payloadText,
            resultRevision: rev2,
            priorRowAnchorId: 'a-r21-strict',
            observedPriorAssistantId: 'a-r21-strict',
            source: { ...b2.prime.source, navigationEpoch: 99 }
          },
          boot.slotA.headers
        )
      ).status
    ).toBe(409);

    // Valid arm succeeds:
    const validArm = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: b2.barrierId,
        conversationId: convStrict,
        deliveryAttemptId: 'att-strict-ok',
        payloadText,
        resultRevision: rev2,
        priorRowAnchorId: 'a-r21-strict',
        observedPriorAssistantId: 'a-r21-strict',
        source: b2.prime.source
      },
      boot.slotA.headers
    );
    expect(validArm.status).toBe(200);

    // Mismatched observedPayloadSha256 on delivery-ack -> refuses confirmation & enters delivery_unknown!
    const badHashAck = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b2.barrierId,
        conversationId: convStrict,
        deliveryAttemptId: 'att-strict-ok',
        resultRevision: rev2,
        sent: true,
        acceptedUserMessageId: 'u-wrong-payload',
        observedPayloadSha256: '0'.repeat(64),
        observedPriorAssistantId: 'a-r21-strict',
        observedPriorUserRowId: 'a-r21-strict',
        source: b2.prime.source
      },
      boot.slotA.headers
    );
    expect(badHashAck.status).toBe(409);
    expect(badHashAck.body.error).toBe('payload_hash_mismatch');
    expect(getBarrierById(b2.barrierId)?.phase).toBe('delivery_unknown');

    // Manual identical-text duplicate ambiguity on delivery-ack -> delivery_unknown (0 auto-resend)!
    const convDup = 'aa21000000000003';
    const b3 = await createReadyBarrier(boot.base, boot.slotA.headers, convDup, 53, 'a-r21-dup');
    const claim3 = await httpJson(`${boot.base}/mcp-bridge/barrier/claim`, 'POST', { barrierId: b3.barrierId, conversationId: convDup, source: b3.prime.source }, boot.slotA.headers);
    const p3 = claim3.body.canonicalDeliveryText as string;
    const rev3 = claim3.body.resultRevision as string;
    const armDup = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: b3.barrierId,
        conversationId: convDup,
        deliveryAttemptId: 'att-dup-1',
        payloadText: p3,
        resultRevision: rev3,
        priorRowAnchorId: 'a-r21-dup',
        observedPriorAssistantId: 'a-r21-dup',
        source: b3.prime.source
      },
      boot.slotA.headers
    );
    expect(armDup.status).toBe(200);
    const dupAck = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: b3.barrierId,
        conversationId: convDup,
        deliveryAttemptId: 'att-dup-1',
        resultRevision: rev3,
        sent: true,
        acceptedUserMessageId: 'u-ambig-dup',
        observedPayloadSha256: canonicalBarrierPayloadSha256(p3),
        observedPriorAssistantId: 'a-r21-dup',
        observedPriorUserRowId: 'a-r21-dup',
        ambiguousManualDuplicate: true,
        source: b3.prime.source
      },
      boot.slotA.headers
    );
    expect(dupAck.status).toBe(409);
    expect(dupAck.body.error).toBe('ambiguous_manual_duplicate');
    expect(getBarrierById(b3.barrierId)?.phase).toBe('delivery_unknown');
  });

  it('R2.1 (extension/content.js): local DOM consumer detects source-turn supersession before arming and marks identical duplicate user rows ambiguous', async () => {
    const startIdx = contentSource.indexOf('async function maybeDeliverPendingMcpBarrier(data)');
    expect(startIdx).toBeGreaterThan(0);
    const endIdx = contentSource.indexOf('\n  /**\n   * ', startIdx + 200);
    const fnSrc = contentSource.slice(startIdx, endIdx > startIdx ? endIdx : startIdx + 12_000);
    expect(fnSrc).toContain('ambiguousManualDuplicate');
    expect(fnSrc).toContain('checkLocalSourceTurn');
    expect(fnSrc).toContain('const priorAssistantId = priorAssistantRow?.id ?? null;');

    // Execute real local supersession check in an isolated VM context
    const askCalls: any[] = [];
    const targetConv = 'aa21000000000099';
    const ctx: any = {
      alive: true,
      conversationId: targetConv,
      epoch: 1,
      deliveringBarrierIds: new Set<string>(),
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
      RUN_ID: 'vm-r21',
      crypto: globalThis.crypto,
      TextEncoder,
      Uint8Array,
      Array,
      String,
      Date,
      Math,
      JSON,
      Set,
      Map,
      isGeminiProvider: () => true,
      sendText: (t: string) => String(t ?? '').trim(),
      CLF_DOM: {
        conversationId: () => targetConv,
        geminiChatMode: () => 'chat',
        generating: () => false,
        composerVisible: () => true,
        composerWritable: () => true,
        hasComposerAttachments: () => false,
        composerAuthoredText: () => '',
        messages: () => [
          { role: 'assistant', id: 'a-orig', text: 'Waiting on workers', node: { isConnected: true } },
          { role: 'user', id: 'u-manual-new', text: 'Manual user message arrived!', node: { isConnected: true } }
        ]
      },
      GEMINI_MCP_RESULT_LIMIT: 40_000,
      GEMINI_MCP_INLINE_SOFT_LIMIT: 24_000,
      GEMINI_MCP_FALLBACK_INLINE_LIMIT: 16_000,
      maybeReassertGeminiModelBeforeSend: async () => undefined,
      archivedGeminiMcpResult: async () => null,
      boundedGeminiMcpResult: (outputs: any[]) => JSON.stringify(outputs),
      fullGeminiMcpResult: (outputs: any[]) => JSON.stringify(outputs),
      geminiMcpReplyText: (r: any) => ({ ok: r.ok, text: JSON.stringify(r.data) }),
      formatGeminiMcpFailure: (callId: string) => ({ entry: { callId, ok: false, text: 'err' } }),
      formatGeminiMcpResult: (outputs: any[]) => JSON.stringify(outputs),
      emit: () => undefined,
      ask: async (msg: any) => {
        askCalls.push(msg);
        if (msg.type === 'mcp_barrier_claim') {
          return {
            ok: true,
            data: {
              ok: true,
              barrierId: 'bar-vm-1',
              callId: 'c-1',
              agentCommandId: 'cmd-1',
              sourceAssistantTurn: { messageId: 'a-orig', turnId: 't-1', blocksSignature: 'sig-1' },
              priorOutputs: [],
              result: { ok: true, content: [{ type: 'text', text: 'worker done' }] }
            }
          };
        }
        return { ok: true, data: { ok: true } };
      },
      reportGeminiMcpDiag: () => undefined,
      formatGeminiMcpResultPayload: (_callId: string, _surface: string, _name: string, r: any) => JSON.stringify(r),
      deliverGeminiMcpResultText: async () => ({ sent: true, clicked: true })
    };
    vm.runInNewContext(`${fnSrc}\nglobalThis.runBarrier = maybeDeliverPendingMcpBarrier;`, ctx);
    const delivered = await ctx.runBarrier({
      pendingMcpBarrier: {
        barrierId: 'bar-vm-1',
        callId: 'c-1',
        phase: 'result_ready',
        sourceAssistantTurn: { messageId: 'a-orig', turnId: 't-1', blocksSignature: 'sig-1' }
      }
    });
    expect(delivered).toBe(false);
    // Must have cancelled via `mcp_barrier_cancel` with `user_interjection` and NEVER called `mcp_barrier_delivery_intent`!
    expect(askCalls.some((m) => m.type === 'mcp_barrier_cancel' && m.kind === 'user_interjection')).toBe(true);
    expect(askCalls.some((m) => m.type === 'mcp_barrier_delivery_intent')).toBe(false);
  });

  it('R2.2: Goal Send authority rejects unarmed lease mint, bare sent:true, revoked old-generation ACK, and equal-timestamp command tie', async () => {
    const rt = await initTempRuntime('gf-rc-r22-');
    activeDir = rt.dir;
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' }
    });
    const boot = await bootPairedBridge(rt.dir, rt.workspaceDir);
    activeEndpoints.push(boot.endpoint);

    const conv = 'aa22000000000001';
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'R2.2 Goal' });
    await appendEvent(session.id, {
      time: Date.now() - 2000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-r22',
      messageId: 'u-r22-0',
      message: { text: 'Start', chars: 5, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-r22',
      messageId: 'a-r22-0',
      final: true,
      message: { text: 'Step 1.\n[[COS_GOAL:CONTINUE]]', chars: 30, truncated: false }
    });
    await setGoalObjectiveNow(conv, 'Finish task');
    await setGoalSwitchNow(conv, 'goal', true, true);
    await acceptGoalReplyNow({ conversationId: conv, sessionId: session.id, replyId: 'turn:t-r22', turnId: 't-r22', eventSeq: 1, blocked: false });
    const draft = startGoalDraft({ conversationId: conv, sessionId: session.id, turnId: 't-r22', clientId: '61' });
    await vi.waitFor(() => expect(goalViewFor(conv, '61')?.stage).toBe('ready'), { timeout: 3_000 });

    const source = { tab: 61, documentId: 'doc-r22-61', navigationEpoch: 1 };

    // 1. Unarmed Gemini ACK WITH valid messageId/sentAt retires draft but NEVER grants Prime lease!
    const unarmedAck = await httpJson(
      `${boot.base}/goal/ack`,
      'POST',
      {
        conversationId: conv,
        token: draft.token,
        clientId: '61',
        sent: true,
        provider: 'gemini',
        messageId: 'u-unarmed-goal',
        sentAt: Date.now(),
        sourceTurnId: 't-r22',
        source
      },
      boot.slotA.headers
    );
    expect(unarmedAck.status).toBe(200);
    expect(unarmedAck.body).toEqual({
      acknowledged: true,
      draftRetired: true,
      authorityOutcome: 'denied',
      outcome: 'draft_retired'
    });
    expect(unarmedAck.body.geminiPrime).toBeUndefined();

    // 2. Armed Goal intent + revoked slot before ACK -> 403 / no lease!
    const convRev = 'aa22000000000002';
    const sessRev = await createSession({ conversationId: convRev, provider: 'gemini', title: 'R2.2 Revoked' });
    await appendEvent(sessRev.id, { time: Date.now() - 2000, source: 'extension', kind: 'user_message', turnId: 't-rev', messageId: 'u-rev-0', message: { text: 'Go', chars: 2, truncated: false } });
    await appendEvent(sessRev.id, { time: Date.now() - 1000, source: 'extension', kind: 'assistant_message', turnId: 't-rev', messageId: 'a-rev-0', final: true, message: { text: 'Cont.\n[[COS_GOAL:CONTINUE]]', chars: 28, truncated: false } });
    await setGoalObjectiveNow(convRev, 'Rev test');
    await setGoalSwitchNow(convRev, 'goal', true, true);
    await acceptGoalReplyNow({ conversationId: convRev, sessionId: sessRev.id, replyId: 'turn:t-rev', turnId: 't-rev', eventSeq: 1, blocked: false });
    const draftRev = startGoalDraft({ conversationId: convRev, sessionId: sessRev.id, turnId: 't-rev', clientId: '62' });
    await vi.waitFor(() => expect(goalViewFor(convRev, '62')?.stage).toBe('ready'), { timeout: 3_000 });
    const revSource = { tab: 62, documentId: 'doc-r22-62', navigationEpoch: 1 };
    const armedRev = await httpJson(
      `${boot.base}/goal/intent`,
      'POST',
      { conversationId: convRev, token: draftRev.token, clientId: '62', sendAttemptId: 'att-rev-1', provider: 'gemini', priorRowAnchorId: 'a-rev-0', source: revSource },
      boot.slotA.headers
    );
    expect(armedRev.status).toBe(200);
    mainGeminiBrowserOwner.revoke(boot.slotA.slotId);
    const ackAfterRevoke = await httpJson(
      `${boot.base}/goal/ack`,
      'POST',
      { conversationId: convRev, token: draftRev.token, clientId: '62', sendAttemptId: 'att-rev-1', sent: true, provider: 'gemini', messageId: 'u-rev-1', sentAt: Date.now(), sourceTurnId: 't-rev', source: revSource },
      boot.slotA.headers
    );
    expect(ackAfterRevoke.status).toBe(403);
    expect(ackAfterRevoke.body.geminiPrime).toBeUndefined();
  });

  it('R2.3: app_sightings-only /events enforces slot ownership (403, 0 mutation) and Option B (sessions.record === false) fails closed on authority-bearing Gemini ops', async () => {
    const rt = await initTempRuntime('gf-rc-r23-');
    activeDir = rt.dir;
    const boot = await bootPairedBridge(rt.dir, rt.workspaceDir, { enrollSecondSlot: true });
    activeEndpoints.push(boot.endpoint);

    // (a) app_sightings-only payload from wrong slot (Slot B) on Slot A conversation -> 403!
    const convA = 'aa23000000000001';
    const sessA = await createSession({ conversationId: convA, provider: 'gemini', title: 'Owned by A' });
    await mintGeminiPrime(boot.base, boot.slotA.headers, sessA.id, convA, 71);
    const sightingsAttack = await httpJson(
      `${boot.base}/events`,
      'POST',
      {
        conversationId: convA,
        provider: 'gemini',
        events: [{ kind: 'app_sightings', time: Date.now(), apps: ['GemForge Core'] }]
      },
      boot.slotB!.headers
    );
    expect(sightingsAttack.status).toBe(403);
    expect(sightingsAttack.body.error).toBe('gemini_slot_mismatch');

    // (b) Recording-disabled Option B (`sessions.record === false`):
    //     Does NOT silently enable recording; fails closed with 403 `durable_ownership_required_recording_disabled`
    //     on Prime MCP calls, Goal intents, and Gemini continuation commits while allowing non-authoritative /status!
    const convOptB = 'aa23000000000002';
    const sessOptB = await createSession({ conversationId: convOptB, provider: 'gemini', title: 'OptB Prime' });
    const primeOptB = await mintGeminiPrime(boot.base, boot.slotA.headers, sessOptB.id, convOptB, 72);
    const origGetConfig = configMod.getConfig;
    const cfgSpy = vi.spyOn(configMod, 'getConfig').mockImplementation(() => {
      const base = origGetConfig();
      return { ...base, sessions: { ...base.sessions, record: false } };
    });
    try {
      expect(configMod.getConfig().sessions.record).toBe(false);

      // 1. Prime MCP tool call -> 403 durable_ownership_required_recording_disabled
      const mcpOptB = await httpJson(
        `${boot.base}/mcp-bridge/call`,
        'POST',
        {
          ...primeOptB.authority,
          callId: 'call-optb-1',
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/ws/hello.txt'] }
        },
        boot.slotA.headers
      );
      expect(mcpOptB.status).toBe(403);
      expect(mcpOptB.body.error).toBe('durable_ownership_required_recording_disabled');
      expect(mcpOptB.body.executed).toBe(false);

      // 2. Goal Send intent -> 403 durable_ownership_required_recording_disabled
      const goalIntentOptB = await httpJson(
        `${boot.base}/goal/intent`,
        'POST',
        {
          conversationId: convOptB,
          token: 'tok-optb',
          clientId: '72',
          sendAttemptId: 'att-optb-1',
          provider: 'gemini',
          priorRowAnchorId: 'a-0',
          source: primeOptB.source
        },
        boot.slotA.headers
      );
      expect(goalIntentOptB.status).toBe(403);
      expect(goalIntentOptB.body.error).toBe('durable_ownership_required_recording_disabled');

      // 3. Gemini continuation commit via /events RESUME marker -> 403 durable_ownership_required_recording_disabled
      const cont = await openLocalHistoryResumeNow(sessOptB.id, {
        reason: 'manual',
        targetProvider: 'gemini',
        targetSlotId: boot.slotA.slotId
      });
      expect(cont).not.toBeNull();
      await beginContinuationDestinationSendNow(cont!.token);
      const destConv = 'aa23000000000099';
      const contCommitOptB = await httpJson(
        `${boot.base}/events`,
        'POST',
        {
          conversationId: destConv,
          provider: 'gemini',
          events: [{ kind: 'user_message', time: Date.now(), messageId: 'u-resume-optb', text: `${destinationContinuationMarker(cont!.token)}\n\nResume brief`, authoredNow: true }]
        },
        boot.slotA.headers
      );
      expect(contCommitOptB.status).toBe(403);
      expect(contCommitOptB.body.error).toBe('durable_ownership_required_recording_disabled');

      // 4. Permitted non-authoritative /status remains 200 and recording remains strictly false!
      const statusRes = await httpJson(`${boot.base}/status`, 'GET', undefined, boot.slotA.headers);
      expect(statusRes.status).toBe(200);
      expect(configMod.getConfig().sessions.record).toBe(false);
      expect((await getSession(sessOptB.id))?.conversationId).toBe(convOptB);
    } finally {
      cfgSpy.mockRestore();
    }
  });

  it('R2.4: staged durable worker generation closure prevents false G+1 satisfaction, blocks revival on write failure, and restores staged closed snapshot after crash', async () => {
    const rt = await initTempRuntime('gf-rc-r24-');
    activeDir = rt.dir;
    const primeConv = 'aa24000000000001';
    const workerConv = randomUUID();
    const caller: Caller = { requestId: null, conversationId: primeConv };

    // Wire failing swarm persistence BEFORE commit so staged durable closure exercises the real failure path!
    onSwarmPersistNow(async () => {
      throw new Error('EIO: simulated closure persist failure');
    });

    const spawned = spawnAgents({
      caller,
      workers: [{ task: 'Generation 1 task', provider: 'chatgpt' }]
    });
    const workerId = spawned.created[0]!.id;
    expect(bindConversation(workerId, workerConv, spawned.runId)).toBe(true);

    // 1. Failed closure persistence MUST NOT publish `verified_terminal` in-memory and MUST set `closureWriteAmbiguous`!
    expect(fenceWorkerGenerationAdmission(workerConv, 1)?.fenced).toBe(true);
    const staged1 = stageFinishAgent(
      { requestId: null, conversationId: workerConv, runId: spawned.runId },
      'Gen 1 deliverable',
      { deferClosure: true }
    );
    expect(staged1.repeat).toBe(false);
    expect(staged1.report).not.toBeNull();
    const finishReceiptId = staged1.info.finishReceiptId!;
    const reportId = staged1.report!.id;
    staged1.commit();

    const failedClose = await completeWorkerGenerationClosureDurable({
      conversationId: workerConv,
      assignmentSeq: 1,
      inFlightAdmittedCount: 0,
      unknownOutcomeCount: 0,
      finishReceiptId,
      reportId
    });
    expect(failedClose).toEqual({ verifiedTerminal: false, reason: 'closure_persist_failed' });
    const afterFail = agentInfoForOwnedConversation(workerConv)!;
    expect(afterFail.generationState).toBe('closing');
    expect(afterFail.terminalClassification).not.toBe('verified_terminal');
    expect(afterFail.closureWriteAmbiguous).toBe(true);

    // 2. Revival (`sendAgentMessage` to worker) MUST be blocked while `closureWriteAmbiguous` is set!
    expect(() =>
      sendAgentMessage({ ...caller, runId: spawned.runId }, workerId, 'Try reviving during ambiguous closure')
    ).toThrow(/closing|ambiguous|durable|fenced/i);

    // 3. Staged durable snapshot includes `closed` + `verified_terminal` BEFORE memory publication;
    //    simulate crash right after durable write completes but before memory publication!
    let capturedStagedSnapshot: ReturnType<typeof snapshotSwarm> = null;
    onSwarmPersistNow(async (snap) => {
      capturedStagedSnapshot = snap;
      await writeDurableNow('agents-swarm', snap ?? { version: 1, runs: [] }, { sync: true });
      // Verify the disk snapshot ALREADY has `closed` + `verified_terminal` + `durable: true` receipt,
      // while live in-memory `agentInfoForOwnedConversation` has NOT published `closed` yet!
      const liveMidWrite = agentInfoForOwnedConversation(workerConv)!;
      expect(liveMidWrite.generationState).toBe('closing');
    });
    const okClose = await completeWorkerGenerationClosureDurable({
      conversationId: workerConv,
      assignmentSeq: 1,
      inFlightAdmittedCount: 0,
      unknownOutcomeCount: 0,
      finishReceiptId,
      reportId
    });
    expect(okClose).toEqual({ verifiedTerminal: true, reason: 'verified_terminal' });
    expect(capturedStagedSnapshot).toBeTruthy();

    // Restore from the captured pre-publication durable snapshot (crash between fsync and memory publish):
    resetAgentsForTests();
    restoreSwarm(capturedStagedSnapshot!);
    const restored = agentInfoForOwnedConversation(workerConv)!;
    expect(restored.generationState).toBe('closed');
    expect(restored.terminalClassification).toBe('verified_terminal');
    expect(restored.generationReceipts?.some((r) => r.assignmentSeq === 1 && r.outcome === 'verified_terminal' && r.durable)).toBe(true);

    // 4. Advance worker to G+1 (assignmentSeq 2):
    //    - A barrier waiting for exact G=1 STILL sees G=1 satisfied via its durable receipt, AND does NOT leak G=2 reports!
    //    - A barrier waiting for a missing-receipt superseded G=0 fails closed (`superseded_without_terminal_receipt`)!
    const reviveMsg = sendAgentMessage({ ...caller, runId: spawned.runId }, workerId, 'Generation 2 work');
    expect(reviveMsg.id).toBeTruthy();
    const evalG1 = evaluateCallerBarrierStatus(
      { ...caller, runId: spawned.runId },
      {
        mode: 'all_terminal',
        targets: [workerId],
        targetGenerations: { [workerId]: { workerId, assignmentSeq: 1, commandId: null } }
      }
    );
    expect(evalG1.ready).toBe(true);
    expect(evalG1.workers[0]?.terminalClassification).toBe('verified_terminal');

    // Suppose G=1 had NO durable receipt while worker is already at G=2 -> waiting on G=1 MUST fail closed!
    const snapWithoutG1Receipt = structuredClone(snapshotSwarm()!);
    for (const runSnap of snapWithoutG1Receipt.activeRuns ?? []) {
      for (const a of runSnap.agents ?? []) {
        if (a.info?.id === workerId) {
          a.info.assignmentSeq = 2;
          a.info.generationReceipts = [];
        }
      }
    }
    for (const a of snapWithoutG1Receipt.agents ?? []) {
      if (a.info?.id === workerId) {
        a.info.assignmentSeq = 2;
        a.info.generationReceipts = [];
      }
    }
    resetAgentsForTests();
    restoreSwarm(snapWithoutG1Receipt);
    const evalMissingGen = evaluateCallerBarrierStatus(
      { ...caller, runId: spawned.runId },
      {
        mode: 'all_terminal',
        targets: [workerId],
        targetGenerations: { [workerId]: { workerId, assignmentSeq: 1, commandId: null } }
      }
    );
    // Seq 1 is < currentSeq (2) and has NO durable receipt -> MUST NOT satisfy via `currentSeq > capturedSeq`!
    expect(evalMissingGen.workers[0]?.terminalClassification).toBe('superseded_without_terminal_receipt');
    expect(evalMissingGen.workers[0]?.verifiedTerminal).toBe(false);

    // 5. Fence check: fencing G=2 blocks admission on G=2 immediately.
    expect(fenceWorkerGenerationAdmission(workerConv, 2)?.fenced).toBe(true);
  });

  it('Red-Team Locks (P0-2, P1-1, P1-3, P1-4): client reprovedDocument rejected, ambiguous sidecar write tainted, Stage 1->2 awaiting_consumption non-retryable, strict HTTP ack proof & delivery_intent manual interjection', async () => {
    const rt = await initTempRuntime('gf-rc-rt-locks-');
    activeDir = rt.dir;
    const boot = await bootPairedBridge(rt.dir, rt.workspaceDir);
    activeEndpoints.push(boot.endpoint);

    // 1. P0-2: Client-supplied `reprovedDocument: true` NEVER bypasses document/assistant provenance!
    const convP02 = 'aa99000000000001';
    const bP02 = await createReadyBarrier(boot.base, boot.slotA.headers, convP02, 91, 'a-rt-p02');
    const spoofDoc = { ...bP02.prime.source, documentId: 'doc-spoof-tab', navigationEpoch: 9 };
    const spoofClaim = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: bP02.barrierId, conversationId: convP02, source: spoofDoc, reprovedDocument: true },
      boot.slotA.headers
    );
    expect(spoofClaim.status).toBe(409);
    const legClaim = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: bP02.barrierId, conversationId: convP02, source: bP02.prime.source },
      boot.slotA.headers
    );
    expect(legClaim.status).toBe(200);
    const spoofIntent = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: bP02.barrierId,
        conversationId: convP02,
        deliveryAttemptId: 'att-spoof-p02',
        payloadText: legClaim.body.canonicalDeliveryText,
        resultRevision: legClaim.body.resultRevision,
        priorRowAnchorId: 'a-rt-p02',
        observedPriorAssistantId: 'a-WRONG',
        source: spoofDoc,
        reprovedDocument: true
      },
      boot.slotA.headers
    );
    expect(spoofIntent.status).toBe(409);
    expect(getBarrierById(bP02.barrierId)?.document.documentId).toBe(bP02.prime.source.documentId);

    // 2. P1-1: Ambiguous sidecar write during `delivery_intent` taints barrier fail-closed to `delivery_unknown`
    //    so a subsequent unrelated barrier write NEVER reverts disk back to `result_ready`!
    const convOther = 'aa99000000000002';
    const bOther = await createReadyBarrier(boot.base, boot.slotA.headers, convOther, 92, 'a-rt-other');
    let failP02Once = true;
    setBarrierWriteFaultHookForTests(async (stage) => {
      if (stage === 'delivery_intent' && failP02Once) {
        failP02Once = false;
        throw new Error('EIO: ambiguous sidecar write after rename');
      }
    });
    const ambigIntent = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: bP02.barrierId,
        conversationId: convP02,
        deliveryAttemptId: 'att-ambig-p11',
        payloadText: legClaim.body.canonicalDeliveryText,
        resultRevision: legClaim.body.resultRevision,
        priorRowAnchorId: 'a-rt-p02',
        observedPriorAssistantId: 'a-rt-p02',
        source: bP02.prime.source
      },
      boot.slotA.headers
    );
    expect(ambigIntent.status).toBe(503);
    expect(getBarrierById(bP02.barrierId)?.phase).toBe('delivery_unknown');
    // Gate FP-E1: While barrierSidecar is `persistence_ambiguous`, new claims fail closed (503 authoritative_store_unhealthy).
    setBarrierWriteFaultHookForTests(null);
    const claimWhileAmbig = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: bOther.barrierId, conversationId: convOther, source: bOther.prime.source },
      boot.slotA.headers
    );
    expect(claimWhileAmbig.status).toBe(503);
    expect(claimWhileAmbig.body.error).toBe('authoritative_store_unhealthy');
    // Subsequent unrelated sidecar write for bOther persists bP02 as `delivery_unknown` (NEVER `result_ready`!) and heals sidecar health:
    await noteBarrierTabLifecycle(convOther, 'discarded');
    const diskP11 = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(diskP11?.barriers.find((b) => b.barrierId === bP02.barrierId)?.phase).toBe('delivery_unknown');
    const otherClaim = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: bOther.barrierId, conversationId: convOther, source: bOther.prime.source },
      boot.slotA.headers
    );
    expect(otherClaim.status).toBe(200);
    const otherIntent = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: bOther.barrierId,
        conversationId: convOther,
        deliveryAttemptId: 'att-other-ok',
        payloadText: otherClaim.body.canonicalDeliveryText,
        resultRevision: otherClaim.body.resultRevision,
        priorRowAnchorId: 'a-rt-other',
        observedPriorAssistantId: 'a-rt-other',
        source: bOther.prime.source
      },
      boot.slotA.headers
    );
    expect(otherIntent.status).toBe(200);
    const diskP11After = await readDurable<DurableWaitBarrierSnapshot>(MCP_BRIDGE_BARRIERS_STATE);
    expect(diskP11After?.barriers.find((b) => b.barrierId === bP02.barrierId)?.phase).toBe('delivery_unknown');

    // 3. P1-4(a): Omitting proof fields on HTTP `/mcp-bridge/barrier/delivery-ack` fails closed 409 -> `delivery_unknown`!
    const bareAck = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: bOther.barrierId,
        conversationId: convOther,
        deliveryAttemptId: 'att-other-ok',
        sent: true,
        acceptedUserMessageId: 'u-bare-no-proof'
      },
      boot.slotA.headers
    );
    expect(bareAck.status).toBe(409);
    expect(getBarrierById(bOther.barrierId)?.phase).toBe('delivery_unknown');

    // 4. P1-4(b): Manual user interjection via `/events` during `delivery_intent` transitions durably to `delivery_unknown`!
    const convInterjIntent = 'aa99000000000003';
    const bIntent = await createReadyBarrier(boot.base, boot.slotA.headers, convInterjIntent, 93, 'a-rt-intent');
    const cIntent = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: bIntent.barrierId, conversationId: convInterjIntent, source: bIntent.prime.source },
      boot.slotA.headers
    );
    const armIntent = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId: bIntent.barrierId,
        conversationId: convInterjIntent,
        deliveryAttemptId: 'att-interj-intent',
        payloadText: cIntent.body.canonicalDeliveryText,
        resultRevision: cIntent.body.resultRevision,
        priorRowAnchorId: 'a-rt-intent',
        observedPriorAssistantId: 'a-rt-intent',
        source: bIntent.prime.source
      },
      boot.slotA.headers
    );
    expect(armIntent.status).toBe(200);
    const manualEv = await httpJson(
      `${boot.base}/events`,
      'POST',
      {
        conversationId: convInterjIntent,
        provider: 'gemini',
        events: [{ kind: 'user_message', time: Date.now(), messageId: 'u-manual-during-intent', text: 'Manual interrupt', authoredNow: true }]
      },
      boot.slotA.headers
    );
    expect(manualEv.status).toBe(200);
    expect(getBarrierById(bIntent.barrierId)?.phase).toBe('delivery_unknown');

    // 5. P1-3: Stage 1->2 failure moves sidecar into non-retryable `awaiting_consumption` (NOT `delivery_intent`/`delivery_unknown`)!
    const convStage12 = 'aa99000000000004';
    const bStage12 = await createReadyBarrier(boot.base, boot.slotA.headers, convStage12, 94, 'a-rt-s12');
    const cStage12 = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId: bStage12.barrierId, conversationId: convStage12, source: bStage12.prime.source },
      boot.slotA.headers
    );
    const pStage12 = cStage12.body.canonicalDeliveryText as string;
    const revStage12 = cStage12.body.resultRevision as string;
    expect(
      (
        await httpJson(
          `${boot.base}/mcp-bridge/barrier/delivery-intent`,
          'POST',
          {
            barrierId: bStage12.barrierId,
            conversationId: convStage12,
            deliveryAttemptId: 'att-s12',
            payloadText: pStage12,
            resultRevision: revStage12,
            priorRowAnchorId: 'a-rt-s12',
            observedPriorAssistantId: 'a-rt-s12',
            source: bStage12.prime.source
          },
          boot.slotA.headers
        )
      ).status
    ).toBe(200);
    onSwarmPersistNow(async () => {
      throw new Error('EIO: swarm persist failed during Stage 2');
    });
    const ackS12 = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      {
        barrierId: bStage12.barrierId,
        conversationId: convStage12,
        deliveryAttemptId: 'att-s12',
        resultRevision: revStage12,
        sent: true,
        acceptedUserMessageId: 'u-s12-ok',
        observedPayloadSha256: canonicalBarrierPayloadSha256(pStage12),
        observedPriorAssistantId: 'a-rt-s12',
        observedPriorUserRowId: 'a-rt-s12',
        source: bStage12.prime.source
      },
      boot.slotA.headers
    );
    expect(ackS12.status).toBe(200);
    expect(ackS12.body.reconciliationPending).toBe(true);
    expect(getBarrierById(bStage12.barrierId)?.phase).toBe('awaiting_consumption');
  });
});
