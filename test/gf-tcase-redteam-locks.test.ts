/**
 * GEMFORGE OMEGA — Dedicated Red Team Regression Lock Suite.
 *
 * Permanently locks every confirmed Red Team (RT-A & RT-B) P0/P1/P2 remediation against
 * REAL production modules (`extension/content.js`, `extension/background.js`, `src/main/bridge.ts`,
 * `src/main/goal.ts`, `src/main/mcp-bridge-barriers.ts`, `src/main/gemini-main-browser-owner.ts`,
 * `src/main/agents.ts`, `src/main/mcp/code-mode-runtime.ts`, `src/main/mcp/code-mode-tool.ts`,
 * `src/main/mcp/error-evidence.ts`, `src/main/mcp/server.ts`, `src/main/session/local-intelligence.ts`).
 */
import { randomUUID, webcrypto } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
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

vi.mock('../src/renderer/workspace-terminal.js', () => ({
  createWorkspaceTerminal: () => ({
    update: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    newTab: vi.fn(() => null),
    tabs: vi.fn(() => []),
    selectTab: vi.fn(),
    closeTab: vi.fn()
  })
}));

vi.mock('../src/renderer/pet.js', () => ({
  initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false })
}));

import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { getSecret, initSecretsPath } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  flushSessions,
  getSession,
  initSessionStore,
  resetSessionStoreForTests,
  setSessionGeminiSlot
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import { configureInputDelivery, enqueueInput, resetInputForTests } from '../src/main/session/input.js';
import { openLocalHistoryResumeNow, resetContinuationsForTests } from '../src/main/session/continuation.js';
import { resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { resetRequestTracesForTests } from '../src/main/session/request-trace.js';
import { resetConnectorIdentityForTests } from '../src/main/connector-identity.js';
import { observeUsage, resetGeminiUsageForTests } from '../src/main/session/usage.js';
import {
  ackOfferableAgentMessages,
  agentInfoForOwnedConversation,
  bindConversation,
  completeWorkerGenerationClosure,
  onSwarmPersistNow,
  peekOfferableAgentMessages,
  resetAgentsForTests,
  restoreSwarm,
  snapshotSwarm,
  spawn as spawnAgents,
  stageFinishAgent,
  swarmState,
  type Caller
} from '../src/main/agents.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { GeminiMainBrowserOwner, mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import {
  resetChromeProfileLookupCacheForTest,
  resetLocalStateCacheForTests
} from '../src/main/gemini-chrome-profiles.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import {
  emptyEvidence,
  resetReleasedCallsForTests,
  runInCallContext,
  trackInFlight,
  type CallContext
} from '../src/main/mcp/call-context.js';
import {
  CODE_MODE_LIMITS,
  disposeCodeModePool,
  runCodeMode,
  type CodeModeStepRecord
} from '../src/main/mcp/code-mode-runtime.js';
import { codeModeHandler, readDurableCodeModeStepJournal } from '../src/main/mcp/code-mode-tool.js';
import {
  buildProactiveErrorEvidence,
  PROACTIVE_ERROR_EVIDENCE_HEADER
} from '../src/main/mcp/error-evidence.js';
import type { ToolResult } from '../src/main/mcp/kernel.js';
import { classifyDeterministicGoalShortCircuit } from '../src/main/session/local-intelligence.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  DEFAULT_PORTS,
  bridgePort,
  pendingCommands,
  queueResume,
  resetBridgeForTests,
  setBrowserOpener,
  shutdownBridge,
  startBridge,
  unpair
} from '../src/main/bridge.js';
import {
  DEFAULT_BARRIER_COALESCE_MS,
  getBarrierById,
  resetBarriersForTests
} from '../src/main/mcp-bridge-barriers.js';
import { resetApprovalWaits } from '../src/main/approval-wait.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import {
  acceptGoalReplyNow,
  goalSendRecordFor,
  goalViewFor,
  resetGoalStateForTests,
  setGoalObjectiveNow,
  setGoalSwitchNow,
  startGoalDraft,
  type GoalDraftSource
} from '../src/main/goal.js';
import { resetStepReviewsForTests } from '../src/main/goal-reviewer.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SLOT_A = 'slot-rtalpha00001';
const SLOT_B = 'slot-rtbeta000002';

const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');

function sliceSource(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

function okResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

function httpJson(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          ...headers,
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) })
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsedBody: any = null;
          try {
            parsedBody = text ? JSON.parse(text) : null;
          } catch {
            parsedBody = text;
          }
          resolve({ status: res.statusCode ?? 0, body: parsedBody, text });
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
  electronMocks.getPath.mockReturnValue(dir);
  electronMocks.ipcHandlers.clear();
  resetDurableForTests();
  initDurableStore(dir);
  initConfigPath(path.join(dir, 'config.json'));
  initSecretsPath(path.join(dir, 'secrets.bin'));
  await saveConfig({
    ...defaultConfig(),
    goal: { ...defaultConfig().goal, enabled: true, mode: 'goal', backend: 'templates', loopBackend: 'chatgpt' },
    multiAgent: { ...defaultConfig().multiAgent, enabled: true, autoWorktrees: false }
  });
  resetSessionStoreForTests();
  initSessionStore(dir);
  resetRecorderForTests();
  resetInputForTests();
  configureInputDelivery({
    applyAutomation: async () => undefined,
    changed: () => undefined
  });
  resetContinuationsForTests();
  resetCorrelationRegistryForTests();
  resetRequestTracesForTests();
  resetConnectorIdentityForTests();
  resetGeminiUsageForTests();
  resetGeminiModelsForTests();
  resetAgentsForTests();
  resetBarriersForTests();
  resetApprovalWaits();
  resetGoalStateForTests();
  resetStepReviewsForTests();
  resetBlockedChatsForTests();
  resetReleasedCallsForTests();
  resetChromeProfileLookupCacheForTest();
  resetLocalStateCacheForTests();
  observeUsage([], Date.now());
  onSwarmPersistNow(async (snap) => {
    await writeDurableNow('agents', snap ?? { version: 7, runs: [], dormantRuns: [] });
  });
  return dir;
}

async function teardownTempRuntime(dir: string | null): Promise<void> {
  await flushSessions().catch(() => undefined);
  await flushDurable().catch(() => undefined);
  resetDurableForTests();
  resetSessionStoreForTests();
  resetRecorderForTests();
  resetInputForTests();
  resetContinuationsForTests();
  resetCorrelationRegistryForTests();
  resetRequestTracesForTests();
  resetConnectorIdentityForTests();
  resetGeminiUsageForTests();
  resetGeminiModelsForTests();
  resetAgentsForTests();
  resetBarriersForTests();
  resetApprovalWaits();
  resetGoalStateForTests();
  resetStepReviewsForTests();
  resetBlockedChatsForTests();
  resetReleasedCallsForTests();
  if (dir) await removeTempDir(dir);
}

async function enrollGeminiSlot(
  baseDir: string,
  slotId: string,
  tier: 'pro' | 'ultra',
  label: string,
  select = true
): Promise<{ slotId: string; browserId: string; proof: string; profileDir: string; slotGeneration: number }> {
  const profileDir = path.join(baseDir, `chrome-profile-${slotId}`, 'gemini-staging-chrome-profile');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    path.join(profileDir, '.cos-staging-profile.json'),
    JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
    'utf8'
  );
  const browserId = randomUUID().replace(/-/g, '');
  const port = bridgePort() || 28765;
  const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
    approved: true,
    profilePath: profileDir,
    extensionOrigin: EXTENSION_ORIGIN,
    browserId,
    bridgePort: port,
    tier,
    slotId,
    label
  })!;
  expect(proof).toMatch(/^[a-f0-9]{64}$/);
  if (select) mainGeminiBrowserOwner.selectSlot(slotId);
  const slotGeneration = mainGeminiBrowserOwner.slotGeneration(slotId)!;
  return { slotId, browserId, proof, profileDir, slotGeneration };
}

async function startPairedBridgeWithMcp(baseDir: string, workspaceDir: string) {
  const ctx: ToolContext = {
    roots: [{ name: 'workspace', path: workspaceDir }],
    caps: {
      ...DEFAULT_CAPABILITIES,
      read: true,
      browse: true,
      metadata: true,
      search: true,
      edit: true,
      create: true,
      command: true
    },
    readOnly: false,
    agentTools: true,
    sessionTools: true
  };
  const endpoint = await startMcpServer(() => ctx);
  publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication, endpoint.callTool);
  setBrowserOpener(async () => undefined);
  const port = await startBridge();
  expect(port).toBeGreaterThan(0);
  const base = `http://127.0.0.1:${port}`;
  const slotA = await enrollGeminiSlot(baseDir, SLOT_A, 'pro', 'RT Alpha', true);
  const slotB = await enrollGeminiSlot(baseDir, SLOT_B, 'pro', 'RT Beta', false);

  const pairBase = {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': slotA.browserId
  };
  const hello = await httpJson(`${base}/hello`, 'GET', undefined, pairBase);
  expect(hello.status).toBe(200);
  const paired = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, pairBase);
  expect(paired.status).toBe(200);
  const bridgeToken = paired.body.token as string;

  const makeHeaders = (browserId: string, proof?: string) => ({
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': browserId,
    authorization: `Bearer ${bridgeToken}`,
    ...(proof ? { 'x-extension-gemini-proof': proof } : {})
  });

  const headersA = makeHeaders(slotA.browserId, slotA.proof);
  const headersB = makeHeaders(slotB.browserId, slotB.proof);
  const headersUnauth = makeHeaders(randomUUID().replace(/-/g, ''));

  return { base, port: port!, endpoint, slotA, slotB, headersA, headersB, headersUnauth };
}

async function mintGeminiPrime(
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  convId: string,
  tab = 31
) {
  const inputId = randomUUID();
  const source = { tab, documentId: `doc-rt-${convId}`, navigationEpoch: 0 };
  const owner = `${tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    text: `Prime kickoff for ${convId}`,
    mode: 'auto',
    dueAt: Date.now() - 1_000,
    model: 'neon',
    reasoningEffort: 'high'
  });
  expect(
    (
      await httpJson(
        `${base}/input/claim`,
        'POST',
        { id: inputId, owner, conversationId: convId, requiresAuthorization: true, provider: 'gemini', source },
        headers
      )
    ).status
  ).toBe(200);
  expect(
    (await httpJson(`${base}/input/claim`, 'POST', { id: inputId, owner, conversationId: convId, authorize: true }, headers)).body
  ).toEqual({ ok: true });
  const ackSource = { ...source, navigationEpoch: 1 };
  const ackRes = await httpJson(
    `${base}/input/ack`,
    'POST',
    { id: inputId, owner, conversationId: convId, messageId: `u-kickoff-${convId}`, provider: 'gemini', source: ackSource },
    headers
  );
  expect(ackRes.status).toBe(200);
  expect(ackRes.body).toMatchObject({ ok: true, geminiPrime: true });
  return {
    inputId,
    source: ackSource,
    authority: {
      conversationId: convId,
      provider: 'gemini' as const,
      agentCommandId: inputId,
      source: ackSource
    }
  };
}

// ============================================================================
// 1. RT-A P0-3 + P0-4 — Extension Goal Send (content.js + background.js)
// ============================================================================

describe('Lock 1 (RT-A P0-3 + P0-4): Extension Goal send_intent -> goal_ack & post-click SPA navigation', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  function createGoalSendHarness(options: {
    provider: 'chatgpt' | 'gemini';
    conversationId: string;
    token: string;
    reply: string;
    simulatePostClickNavigation?: boolean;
  }) {
    const maybeSendSrc = sliceSource(
      contentSource,
      '  async function maybeSendGoalReply() {',
      '  /** How long to wait for ChatGPT to actually stop'
    );
    const asked: any[] = [];
    const spentRecords: Array<{ conversationId: string; token: string; meta: any }> = [];

    const ctx: Record<string, any> = {
      console,
      Date,
      Math,
      JSON,
      String,
      Number,
      Boolean,
      Promise,
      Set,
      Map,
      Array,
      Object,
      crypto: { randomUUID },
      RUN_ID: 'rt-run',
      alive: true,
      epoch: 1,
      conversationId: options.conversationId,
      turnProgressRevision: 1,
      since: 0,
      goalBusy: false,
      goalTypingSince: 0,
      GOAL_TYPING_WINDOW_MS: 120_000,
      goalTurnId: 't-goal-1',
      goalTicketId: null,
      goalRetryWaitMs: 0,
      pendingTools: 0,
      nativeBusy: false,
      job: null,
      agent: null,
      agentCommandId: null,
      geminiMcpRole: null,
      geminiNativeMcpTurn: null,
      geminiMcpArmState: 'idle',
      goalConfig: {
        enabled: true,
        hasKey: true,
        own: true,
        afterTurn: false,
        sendIntentRequired: true,
        draft: {
          conversationId: options.conversationId,
          token: options.token,
          stage: 'ready',
          reply: options.reply,
          turnId: 't-goal-1'
        }
      },
      goalDraft: {
        conversationId: options.conversationId,
        token: options.token,
        stage: 'ready',
        reply: options.reply,
        turnId: 't-goal-1'
      },
      CLF_DOM: {
        conversationId: () => options.conversationId,
        generating: () => false,
        composerText: () => '',
        messages: () => [],
        insertPrompt: () => true,
        captureComposerDraft: () => ({ current: () => true, dispose: () => undefined })
      },
      isGeminiProvider: () => options.provider === 'gemini',
      goalWasSpent: () => false,
      goalUsable: () => true,
      goalSourceGenerating: () => false,
      deferGoalDraftForWork: async () => undefined,
      setGoalPhase: () => undefined,
      maybeReassertGeminiModelBeforeSend: async () => undefined,
      sendText: (v: string) => String(v || '').trim(),
      sleep: async () => undefined,
      rememberUserSend: () => undefined,
      rememberGoalSpent: (cid: string, tok: string, meta: any) => {
        spentRecords.push({ conversationId: cid, token: tok, meta });
      },
      matchesSubmittedBootstrap: () => true,
      matchesSubmittedUser: () => true,
      clearGeminiPrimeArmTimer: () => undefined,
      armGeminiNativeMcpTurn: () => false,
      reproveGeminiPrimeUserRemount: () => false,
      scheduleCommittedGeminiPrimeArmReproof: () => undefined,
      reportGeminiMcpDiag: () => undefined,
      renderControl: () => undefined,
      injectStage: () => undefined,
      t: (_k: string, fallback: string) => fallback,
      ask: async (msg: any) => {
        asked.push(msg);
        if (msg.type === 'activity') {
          return {
            ok: true,
            data: {
              pendingTools: 0,
              job: null,
              goal: ctx.goalConfig
            }
          };
        }
        if (msg.type === 'goal_send_intent') {
          return { ok: true, data: { authorized: true } };
        }
        return { ok: true, data: { acknowledged: true } };
      },
      sendSubmittedText: async (
        current: () => boolean,
        _allowAuto: boolean,
        beforeClick: (sendCurrent: () => boolean) => Promise<boolean>
      ) => {
        const proceed = await beforeClick(current);
        if (!proceed) return false;
        if (options.simulatePostClickNavigation) {
          // Simulate SPA navigation / document change AFTER native click already fired!
          ctx.epoch += 1;
          return false;
        }
        return true;
      }
    };

    vm.runInNewContext(`${maybeSendSrc}\nglobalThis.maybeSendGoalReply = maybeSendGoalReply;`, ctx);
    return { ctx, asked, spentRecords };
  }

  function createBackgroundGoalHandlers() {
    const goalHandlersSrc = sliceSource(
      backgroundSource,
      '  /** Pre-click abort of a durable SEND_INTENT (allowed ONLY when clicked === false). */',
      '\n  /**\n   * This chat\'s specific goal'
    );
    const bridgeCalls: Array<{ route: string; init: any; parsedBody: any }> = [];
    const bgCtx: Record<string, any> = {
      load: async () => undefined,
      ownsDocument: () => true,
      isGeminiUrl: (url: string) => typeof url === 'string' && url.startsWith('https://gemini.google.com/'),
      cleanConversationId: (id: unknown) => (typeof id === 'string' && id.trim() ? id.trim() : null),
      tabConversations: {},
      geminiProofHeaders: () => ({ 'x-extension-gemini-proof': 'proof-unused-for-chatgpt' }),
      call: async (route: string, init: any) => {
        const parsedBody = init?.body ? JSON.parse(init.body) : null;
        bridgeCalls.push({ route, init, parsedBody });
        return { ok: true, status: 200, data: { acknowledged: true } };
      },
      Number,
      String,
      JSON
    };
    vm.runInNewContext(`const handlers = {\n${goalHandlersSrc}\n};\nglobalThis.handlers = handlers;`, bgCtx);
    return { handlers: bgCtx.handlers, bridgeCalls };
  }

  it('RT-A P0-3: ChatGPT Goal send forwards sent:true + sendAttemptId through content.js -> background.js -> bridge /goal/ack without wedging in send_intent', async () => {
    dir = await initTempRuntime('gf-rt-p0-3-chatgpt-goal-');
    setBrowserOpener(async () => undefined);
    const port = await startBridge();
    const base = `http://127.0.0.1:${port}`;
    const browserId = randomUUID().replace(/-/g, '');
    const baseHeaders = {
      origin: EXTENSION_ORIGIN,
      'x-extension-host': 'browser',
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-browser': browserId
    };
    const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
    const paired = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
    const headers = { ...baseHeaders, authorization: `Bearer ${paired.body.token}` };

    const conv = '11111111-2222-4333-8444-555555555555';
    const session = await createSession({ conversationId: conv, provider: 'chatgpt', title: 'ChatGPT Goal Lock' });
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-goal-1',
      messageId: 'u-chatgpt-1',
      message: { text: 'Proceed with next step.', chars: 23, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-goal-1',
      messageId: 'a-chatgpt-1',
      final: true,
      message: { text: 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', chars: 34, truncated: false }
    });
    await setGoalObjectiveNow(conv, 'Finish task cleanly');
    await setGoalSwitchNow(conv, 'goal', true, true);
    await acceptGoalReplyNow({
      conversationId: conv,
      sessionId: session.id,
      replyId: 'turn:t-goal-1',
      turnId: 't-goal-1',
      eventSeq: 2,
      blocked: false
    });
    startGoalDraft({ conversationId: conv, sessionId: session.id, turnId: 't-goal-1', clientId: '19' });
    await vi.waitFor(() => expect(goalViewFor(conv, '19')?.stage).toBe('ready'), { timeout: 3_000 });
    const draft = goalViewFor(conv, '19')!;

    // 1. Run real content.js maybeSendGoalReply for ChatGPT
    const harness = createGoalSendHarness({
      provider: 'chatgpt',
      conversationId: conv,
      token: draft.token,
      reply: draft.reply!
    });
    await harness.ctx.maybeSendGoalReply();

    const intentMsg = harness.asked.find((m) => m.type === 'goal_send_intent');
    const ackMsg = harness.asked.find((m) => m.type === 'goal_ack');
    expect(intentMsg).toBeDefined();
    expect(ackMsg).toBeDefined();
    expect(ackMsg.sent).toBe(true);
    expect(ackMsg.sendAttemptId).toBe(intentMsg.sendAttemptId);

    // 2. Arm real bridge /goal/intent with that exact sendAttemptId -> state === 'send_intent'
    const armRes = await httpJson(
      `${base}/goal/intent`,
      'POST',
      {
        conversationId: conv,
        token: draft.token,
        clientId: '19',
        sendAttemptId: intentMsg.sendAttemptId
      },
      headers
    );
    expect(armRes.status).toBe(200);
    expect(goalSendRecordFor(conv)?.state).toBe('send_intent');

    // 3. Pipe exact content.js goal_ack into real background.js HANDLERS.goal_ack
    const bg = createBackgroundGoalHandlers();
    const bgReply = await bg.handlers.goal_ack(
      ackMsg,
      { tab: { url: `https://chatgpt.com/c/${conv}` } },
      { tab: 19, documentId: 'doc-chatgpt-19', navigationEpoch: 1 }
    );
    expect(bgReply.ok).toBe(true);
    expect(bg.bridgeCalls).toHaveLength(1);
    expect(bg.bridgeCalls[0]!.route).toBe('/goal/ack');
    expect(bg.bridgeCalls[0]!.parsedBody).toMatchObject({
      conversationId: conv,
      token: draft.token,
      clientId: '19',
      sent: true,
      sendAttemptId: intentMsg.sendAttemptId
    });

    // 4. Deliver that exact forwarded body to live bridge /goal/ack -> cleanly retires send_intent!
    const ackRes = await httpJson(`${base}/goal/ack`, 'POST', bg.bridgeCalls[0]!.parsedBody, headers);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toMatchObject({ acknowledged: true, draftRetired: true });
    expect(goalSendRecordFor(conv)?.state).toBe('draft_retired');
  });

  it('RT-A P0-4: post-click SPA navigation sends goal_ack(clicked:true, sent:false) instead of goal_send_intent_abort(clicked:false)', async () => {
    const conv = '22222222-3333-4444-8555-666666666666';
    const harness = createGoalSendHarness({
      provider: 'chatgpt',
      conversationId: conv,
      token: 'tok-nav-post-click',
      reply: 'Continue work.',
      simulatePostClickNavigation: true
    });
    await harness.ctx.maybeSendGoalReply();

    const intentMsg = harness.asked.find((m) => m.type === 'goal_send_intent');
    expect(intentMsg).toBeDefined();
    // MUST NEVER emit goal_send_intent_abort after click!
    expect(harness.asked.filter((m) => m.type === 'goal_send_intent_abort')).toHaveLength(0);

    const ackMsg = harness.asked.find((m) => m.type === 'goal_ack');
    expect(ackMsg).toMatchObject({
      type: 'goal_ack',
      conversationId: conv,
      token: 'tok-nav-post-click',
      sendAttemptId: intentMsg.sendAttemptId,
      clicked: true,
      sent: false,
      reason: 'post_click_document_changed'
    });

    // Background handler also refuses goal_send_intent_abort if clicked !== false
    const bg = createBackgroundGoalHandlers();
    const badAbort = await bg.handlers.goal_send_intent_abort(
      { conversationId: conv, token: 'tok-nav-post-click', sendAttemptId: intentMsg.sendAttemptId, clicked: true },
      { tab: { url: `https://chatgpt.com/c/${conv}` } },
      { tab: 19, documentId: 'doc-chatgpt-19', navigationEpoch: 1 }
    );
    expect(badAbort).toMatchObject({ ok: false, error: 'pre_click_proof_required' });
    expect(bg.bridgeCalls).toHaveLength(0);
  });
});

// ============================================================================
// 2. RT-A P0-5 / RT-B P0-1 / RT-B P2-5 — Extension pendingMcpBarrier Consumer
// ============================================================================

describe('Lock 2 (RT-A P0-5 / RT-B P0-1 / RT-B P2-5): Extension pendingMcpBarrier consumer & port-checked proof header', () => {
  function createBarrierConsumerHarness(options: {
    sendMode: 'success' | 'pre_click_abort' | 'post_click_unknown';
  }) {
    const hashHelpersSrc = sliceSource(
      contentSource,
      '  function stableGeminiMcpHash(value) {',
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
    const emitted: any[] = [];
    const inserted: string[] = [];
    const armedCalls: any[] = [];
    const conv = 'abcd1234abcd5678';
    const userNode = { isConnected: true };
    const assistantNode = { isConnected: true };
    const domMessages: Array<{ role: string; id: string; turnId?: string; node: { isConnected: boolean }; text: string }> = [
      { role: 'user', id: 'u-prior-1', node: userNode, text: 'start' },
      { role: 'assistant', id: 'a-prior-1', node: assistantNode, text: 'waiting on workers' }
    ];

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
      crypto: { randomUUID, subtle: webcrypto.subtle },
      RUN_ID: 'rt-barrier-run',
      alive: true,
      epoch: 3,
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
        conversationId: () => conv,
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
        captureComposerDraft: () => ({
          current: () => true,
          clear: async () => undefined,
          dispose: () => undefined
        }),
        send: async (sendOpts: any) => {
          if (options.sendMode === 'pre_click_abort') {
            sendOpts.explain?.('composer_busy');
            return false;
          }
          const okBefore = await sendOpts.beforeSend(() => true);
          if (!okBefore) return false;
          sendOpts.onSendClick?.();
          if (options.sendMode === 'post_click_unknown') {
            sendOpts.explain?.('receipt_timeout');
            return false;
          }
          const deliveredText = inserted[inserted.length - 1] ?? '';
          const deliveredNode = { isConnected: true };
          const deliveredRow = {
            role: 'user',
            id: 'u-barrier-delivered-1',
            turnId: 'turn-b-1',
            node: deliveredNode,
            text: deliveredText
          };
          domMessages.push(deliveredRow);
          const accepted = sendOpts.acceptUserReceipt(deliveredRow, conv);
          return accepted;
        }
      },
      sendText: (value: string) => String(value || '').trim(),
      fullGeminiMcpResult: (outputs: any[]) => `\`\`\`cos-mcp-result\n${JSON.stringify({ outputs })}\n\`\`\``,
      archivedGeminiMcpResult: async () => null,
      boundedGeminiMcpResult: (outputs: any[]) => `\`\`\`cos-mcp-result\n${JSON.stringify({ outputs })}\n\`\`\``,
      maybeReassertGeminiModelBeforeSend: async () => undefined,
      clearGeminiPrimeArmTimer: () => undefined,
      armGeminiMcpAfterAcceptedResultSend: (...args: any[]) => {
        armedCalls.push(args);
        return true;
      },
      armGeminiNativeMcpTurn: () => true,
      reproveGeminiPrimeUserRemount: () => false,
      reportGeminiMcpDiag: () => undefined,
      emit: (ev: any) => emitted.push(ev),
      ask: async (msg: any) => {
        asked.push(msg);
        if (msg.type === 'mcp_barrier_claim') {
          return {
            ok: true,
            status: 200,
            data: {
              ok: true,
              barrierId: msg.barrierId,
              callId: 'call-wait-1',
              agentCommandId: 'cmd-prime-1',
              resultRevision: 'rev-rt-1',
              sourceAssistantTurn: { messageId: 'a-prior-1', turnId: 't-prior-1', blocksSignature: 'sig' },
              priorOutputs: [],
              result: {
                ok: true,
                wakeReason: 'all_terminal',
                content: [{ type: 'text', text: 'workers finished cleanly' }]
              }
            }
          };
        }
        if (msg.type === 'mcp_barrier_delivery_intent') {
          return { ok: true, status: 200, data: { authorized: true, deliveryAttemptId: msg.deliveryAttemptId } };
        }
        if (msg.type === 'mcp_barrier_delivery_abort') {
          return { ok: true, status: 200, data: { ok: true } };
        }
        if (msg.type === 'mcp_barrier_delivery_ack') {
          return { ok: true, status: 200, data: { ok: true, phase: 'completed' } };
        }
        return { ok: false, status: 500 };
      }
    };

    vm.runInNewContext(
      `${hashHelpersSrc}\n${replyHelpersSrc}\n${failureHelperSrc}\n${barrierSrc}\nglobalThis.maybeDeliverPendingMcpBarrier = maybeDeliverPendingMcpBarrier;`,
      ctx
    );

    const trigger = () =>
      ctx.maybeDeliverPendingMcpBarrier({
        pendingMcpBarrier: {
          barrierId: 'barrier-rt-1',
          conversationId: conv,
          callId: 'call-wait-1',
          agentCommandId: 'cmd-prime-1',
          phase: 'result_ready'
        }
      });

    return { trigger, asked, emitted, inserted, armedCalls, conv };
  }

  it('RT-A P0-5 / RT-B P0-1: executes claim -> delivery_intent -> insert/send -> delivery_ack, pre-click delivery_abort, and post-click delivery_unknown', async () => {
    // 1. Happy path
    const happy = createBarrierConsumerHarness({ sendMode: 'success' });
    expect(await happy.trigger()).toBe(true);
    expect(happy.asked.map((m) => m.type)).toEqual([
      'mcp_barrier_claim',
      'mcp_barrier_delivery_intent',
      'mcp_barrier_delivery_ack'
    ]);
    const happyIntent = happy.asked[1];
    const happyAck = happy.asked[2];
    expect(happyIntent.resultRevision).toBe('rev-rt-1');
    expect(happyAck).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      barrierId: 'barrier-rt-1',
      conversationId: happy.conv,
      deliveryAttemptId: happyIntent.deliveryAttemptId,
      resultRevision: 'rev-rt-1',
      clicked: true,
      sent: true,
      acceptedUserMessageId: 'u-barrier-delivered-1',
      observedPriorAssistantId: 'a-prior-1',
      observedPriorUserRowId: 'u-prior-1',
      ambiguousManualDuplicate: false
    });
    expect(happyAck.observedPayloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(happy.inserted).toHaveLength(1);
    expect(happy.emitted.some((e) => e.kind === 'user_message' && e.mcpResult === true)).toBe(true);
    expect(happy.armedCalls).toHaveLength(1);

    // 2. Pre-click abort path -> mcp_barrier_delivery_abort (clicked: false), ZERO delivery_ack
    const preClick = createBarrierConsumerHarness({ sendMode: 'pre_click_abort' });
    expect(await preClick.trigger()).toBe(false);
    expect(preClick.asked.map((m) => m.type)).toEqual([
      'mcp_barrier_claim',
      'mcp_barrier_delivery_intent',
      'mcp_barrier_delivery_abort'
    ]);
    expect(preClick.asked[2]).toMatchObject({
      type: 'mcp_barrier_delivery_abort',
      barrierId: 'barrier-rt-1',
      deliveryAttemptId: preClick.asked[1].deliveryAttemptId,
      clicked: false
    });

    // 3. Post-click unknown path -> mcp_barrier_delivery_ack (clicked: true, sent: false), ZERO delivery_abort
    const postClick = createBarrierConsumerHarness({ sendMode: 'post_click_unknown' });
    expect(await postClick.trigger()).toBe(false);
    expect(postClick.asked.map((m) => m.type)).toEqual([
      'mcp_barrier_claim',
      'mcp_barrier_delivery_intent',
      'mcp_barrier_delivery_ack'
    ]);
    expect(postClick.asked[2]).toMatchObject({
      type: 'mcp_barrier_delivery_ack',
      barrierId: 'barrier-rt-1',
      deliveryAttemptId: postClick.asked[1].deliveryAttemptId,
      clicked: true,
      sent: false
    });
  });

  it('RT-B P2-5: extension/background.js call() enforces port-checked proof header and mcp_barrier_* handlers never bypass port gating', async () => {
    const fullCallSrc = sliceSource(
      backgroundSource,
      'function geminiProofHeaders() {',
      '\n/**\n * Gets this browser a bearer token'
    );
    const barrierHandlersSrc = sliceSource(
      backgroundSource,
      '  async mcp_barrier_claim(message, _sender, source) {',
      '\n  async settle_wake('
    );

    const fetchCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    let currentPort = 28765;
    const realProof = 'a'.repeat(64);
    const bgCtx: Record<string, any> = {
      REQUEST_TIMEOUT_MS: 5_000,
      token: 'bridge-tok-rt',
      disconnected: false,
      geminiMainGrant: { proof: realProof, port: 28765, browserId: 'b1' },
      mainGeminiGrantPresent: () => true,
      load: async () => undefined,
      discover: async () => ({ port: currentPort, compatible: true }),
      provision: async () => ({ ok: false, error: 'not_needed' }),
      versionHeaders: () => ({ 'x-extension-version': '2.1.54' }),
      latchAppDisconnect: async () => undefined,
      persist: async () => undefined,
      connectWakeSocket: () => undefined,
      ownsDocument: () => true,
      fetchBounded: async (url: string, init: any) => {
        fetchCalls.push({ url, headers: { ...(init?.headers ?? {}) } });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true })
        };
      },
      JSON,
      String,
      Number,
      Boolean,
      Object,
      Array,
      Math,
      Date
    };
    vm.runInNewContext(
      `${fullCallSrc}\nconst handlers = {\n${barrierHandlersSrc}\n};\nglobalThis.call = call;\nglobalThis.handlers = handlers;`,
      bgCtx
    );

    const source = { tab: 5, documentId: 'doc-5', navigationEpoch: 1 };

    // 1. Matching port (28765 === geminiMainGrant.port) -> attaches real proof AND overrides spoofed extraHeaders!
    currentPort = 28765;
    await bgCtx.handlers.mcp_barrier_claim({ barrierId: 'b1', conversationId: 'abcd1234abcd5678' }, {}, source);
    expect(fetchCalls[0]!.headers['x-extension-gemini-proof']).toBe(realProof);

    await bgCtx.call('/mcp-bridge/barrier/claim', {
      method: 'POST',
      headers: { 'x-extension-gemini-proof': 'f'.repeat(64) },
      body: '{}'
    });
    expect(fetchCalls[1]!.headers['x-extension-gemini-proof']).toBe(realProof);

    // 2. Mismatched port (29765 !== geminiMainGrant.port) -> mcp_barrier_* sends ZERO proof header!
    currentPort = 29765;
    await bgCtx.handlers.mcp_barrier_claim({ barrierId: 'b1', conversationId: 'abcd1234abcd5678' }, {}, source);
    await bgCtx.handlers.mcp_barrier_delivery_intent(
      { barrierId: 'b1', conversationId: 'abcd1234abcd5678', deliveryAttemptId: 'att-1', payloadText: 'ok' },
      {},
      source
    );
    await bgCtx.handlers.mcp_barrier_delivery_abort({ barrierId: 'b1', deliveryAttemptId: 'att-1', clicked: false }, {}, source);
    await bgCtx.handlers.mcp_barrier_delivery_ack(
      { barrierId: 'b1', conversationId: 'abcd1234abcd5678', deliveryAttemptId: 'att-1', sent: true, acceptedUserMessageId: 'u1' },
      {},
      source
    );
    await bgCtx.handlers.mcp_barrier_cancel({ conversationId: 'abcd1234abcd5678', kind: 'cancel_wait' }, {}, source);
    await bgCtx.handlers.mcp_barrier_reconcile_unknown(
      { barrierId: 'b1', conversationId: 'abcd1234abcd5678', observedMessageId: 'u1', observedText: 'ok' },
      {},
      source
    );
    for (const callEntry of fetchCalls.slice(2)) {
      expect(callEntry.headers['x-extension-gemini-proof']).toBeUndefined();
    }
  });
});

// ============================================================================
// 3. RT-A P0-1 / RT-B P0-2 — Route Auth & Native IPC Fence
// ============================================================================

describe('Lock 3 (RT-A P0-1 / RT-B P0-2): Barrier & Goal route slot auth (403) + native_ipc_required fence', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    if (endpoint) {
      publishBridgeMcpEndpoint(null);
      await endpoint.stop().catch(() => undefined);
      endpoint = null;
    }
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('rejects wrong-slot and unauthenticated requests with 403 on all 6 barrier routes + /goal/intent/abort, and locks both resolve-unknown HTTP routes to 403 native_ipc_required', async () => {
    dir = await initTempRuntime('gf-rt-p0-1-auth-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    // Seed a Slot A Gemini Prime conversation with a single finished worker so barrier enters result_ready
    const primeConv = 'b001000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Lock 3 Prime' });
    await setSessionGeminiSlot(primeSession.id, primeConv, boot.slotA.slotId);
    const prime = await mintGeminiPrime(boot.base, boot.headersA, primeSession.id, primeConv, 31);

    const primeCaller: Caller = { conversationId: primeConv, sessionId: primeSession.id, requestId: 'req-lock3' };
    const spawned = spawnAgents({
      caller: primeCaller,
      workers: [{ label: 'w1', task: 'Lock3 worker', provider: 'chatgpt' }]
    });
    const w1Conv = 'b001000000000011';
    expect(bindConversation('worker-1', w1Conv, spawned.runId)).toBe(true);

    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-lock3-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 15
      },
      boot.headersA
    );
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;

    const staged = stageFinishAgent({ conversationId: w1Conv, runId: spawned.runId }, 'W1 done');
    staged.commit();
    await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 3_000, interval: 20 });

    // (1) Wrong-slot (Slot B) & unauthenticated browser get 403 on /barrier/claim, /delivery-intent, /cancel
    for (const badHeaders of [boot.headersB, boot.headersUnauth]) {
      expect(
        (
          await httpJson(
            `${boot.base}/mcp-bridge/barrier/claim`,
            'POST',
            { barrierId, conversationId: primeConv, source: prime.source },
            badHeaders
          )
        ).status
      ).toBe(403);
      expect(
        (
          await httpJson(
            `${boot.base}/mcp-bridge/barrier/delivery-intent`,
            'POST',
            { barrierId, conversationId: primeConv, deliveryAttemptId: 'att-bad', payloadText: 'x', source: prime.source },
            badHeaders
          )
        ).status
      ).toBe(403);
      expect(
        (
          await httpJson(
            `${boot.base}/mcp-bridge/barrier/cancel`,
            'POST',
            { conversationId: primeConv, kind: 'cancel_wait', reason: 'spoof' },
            badHeaders
          )
        ).status
      ).toBe(403);
    }

    // Legitimate Slot A claims and arms delivery_intent
    const claimA = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.source },
      boot.headersA
    );
    expect(claimA.status).toBe(200);
    const payloadText = claimA.body.canonicalDeliveryText as string;
    const resultRevision = claimA.body.resultRevision as string;

    const intentA = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId: 'att-a-1',
        payloadText,
        resultRevision,
        priorRowAnchorId: 'a-lock3-turn',
        source: prime.source
      },
      boot.headersA
    );
    expect(intentA.status).toBe(200);

    // (2) Wrong-slot (Slot B) & unauthenticated get 403 on /delivery-abort and /delivery-ack
    for (const badHeaders of [boot.headersB, boot.headersUnauth]) {
      expect(
        (
          await httpJson(
            `${boot.base}/mcp-bridge/barrier/delivery-abort`,
            'POST',
            { barrierId, deliveryAttemptId: 'att-a-1', clicked: false },
            badHeaders
          )
        ).status
      ).toBe(403);
      expect(
        (
          await httpJson(
            `${boot.base}/mcp-bridge/barrier/delivery-ack`,
            'POST',
            { barrierId, conversationId: primeConv, deliveryAttemptId: 'att-a-1', clicked: true, sent: false },
            badHeaders
          )
        ).status
      ).toBe(403);
    }

    // Legitimate Slot A transitions barrier to delivery_unknown
    const unknownA = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-ack`,
      'POST',
      { barrierId, conversationId: primeConv, deliveryAttemptId: 'att-a-1', clicked: true, sent: false },
      boot.headersA
    );
    expect(unknownA.status).toBe(200);
    expect(getBarrierById(barrierId)?.phase).toBe('delivery_unknown');

    // (3) Wrong-slot (Slot B) & unauthenticated get 403 on /reconcile-unknown
    for (const badHeaders of [boot.headersB, boot.headersUnauth]) {
      expect(
        (
          await httpJson(
            `${boot.base}/mcp-bridge/barrier/reconcile-unknown`,
            'POST',
            {
              barrierId,
              conversationId: primeConv,
              source: prime.source,
              priorRowAnchorId: 'u-1',
              observedMessageId: 'u-2',
              observedText: payloadText,
              observedAt: Date.now()
            },
            badHeaders
          )
        ).status
      ).toBe(403);
    }

    // (4) /mcp-bridge/barrier/resolve-unknown returns 403 native_ipc_required EVEN for legitimate Slot A!
    const barrierResolveHttp = await httpJson(
      `${boot.base}/mcp-bridge/barrier/resolve-unknown`,
      'POST',
      { barrierId, action: 'retry', userConfirmedDuplicateRisk: true },
      boot.headersA
    );
    expect(barrierResolveHttp.status).toBe(403);
    expect(barrierResolveHttp.body).toEqual({ ok: false, error: 'native_ipc_required' });

    // (5) Goal intent abort auth (403 for Slot B & unauthenticated) + /goal/resolve-unknown 403 native_ipc_required
    const goalConv = 'b001000000000002';
    const goalSess = await createSession({ conversationId: goalConv, provider: 'gemini', title: 'Lock 3 Goal' });
    await setSessionGeminiSlot(goalSess.id, goalConv, boot.slotA.slotId);
    await appendEvent(goalSess.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-l3',
      messageId: 'u-l3',
      message: { text: 'Work.', chars: 5, truncated: false }
    });
    await appendEvent(goalSess.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-l3',
      messageId: 'a-l3',
      final: true,
      message: { text: 'Done step.\n[[COS_GOAL:CONTINUE]]', chars: 32, truncated: false }
    });
    await setGoalObjectiveNow(goalConv, 'Finish lock 3');
    await setGoalSwitchNow(goalConv, 'goal', true, true);
    await acceptGoalReplyNow({
      conversationId: goalConv,
      sessionId: goalSess.id,
      replyId: 'turn:t-l3',
      turnId: 't-l3',
      eventSeq: 2,
      blocked: false
    });
    const goalSource: GoalDraftSource = {
      tab: 55,
      documentId: 'doc-l3-goal',
      navigationEpoch: 1,
      browserId: boot.slotA.browserId,
      slotId: boot.slotA.slotId
    };
    startGoalDraft({ conversationId: goalConv, sessionId: goalSess.id, turnId: 't-l3', clientId: '55', source: goalSource });
    await vi.waitFor(() => expect(goalViewFor(goalConv, '55')?.stage).toBe('ready'), { timeout: 3_000 });
    const draft = goalViewFor(goalConv, '55')!;
    expect(
      (
        await httpJson(
          `${boot.base}/goal/intent`,
          'POST',
          {
            conversationId: goalConv,
            token: draft.token,
            clientId: '55',
            sendAttemptId: 'goal-att-l3',
            provider: 'gemini',
            source: goalSource
          },
          boot.headersA
        )
      ).status
    ).toBe(200);

    for (const badHeaders of [boot.headersB, boot.headersUnauth]) {
      expect(
        (
          await httpJson(
            `${boot.base}/goal/intent/abort`,
            'POST',
            {
              conversationId: goalConv,
              token: draft.token,
              sendAttemptId: 'goal-att-l3',
              clicked: false,
              provider: 'gemini'
            },
            badHeaders
          )
        ).status
      ).toBe(403);
    }

    const goalResolveHttp = await httpJson(
      `${boot.base}/goal/resolve-unknown`,
      'POST',
      { conversationId: goalConv, action: 'retry', userConfirmedDuplicateRisk: true },
      boot.headersA
    );
    expect(goalResolveHttp.status).toBe(403);
    expect(goalResolveHttp.body).toMatchObject({ ok: false, error: 'native_ipc_required' });
  });
});

// ============================================================================
// 4. RT-A P0-2 + P1-1 — Same-Account Resume Hijack & Persistent slotGenerations
// ============================================================================

describe('Lock 4 (RT-A P0-2 + P1-1): Same-account resume hijack blocked (403) & monotonic slotGenerations persistence', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    if (endpoint) {
      publishBridgeMcpEndpoint(null);
      await endpoint.stop().catch(() => undefined);
      endpoint = null;
    }
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('RT-A P0-2: Slot B CANNOT hijack Slot A same-account resume via POST /events RESUME marker (403 gemini_slot_mismatch)', async () => {
    dir = await initTempRuntime('gf-rt-p0-2-resume-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    const srcConv = 'c004000000000001';
    const session = await createSession({ conversationId: srcConv, provider: 'gemini', title: 'Slot A Same-Account Resume' });
    await setSessionGeminiSlot(session.id, srcConv, boot.slotA.slotId);
    await appendEvent(session.id, {
      time: Date.now() - 2_000,
      source: 'extension',
      kind: 'user_message',
      turnId: 't-r1',
      messageId: 'u-r1',
      message: { text: 'Analyze architecture', chars: 20, truncated: false }
    });
    await appendEvent(session.id, {
      time: Date.now() - 1_000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 't-r1',
      messageId: 'a-r1',
      final: true,
      message: { text: 'Analysis complete.', chars: 18, truncated: false }
    });

    // Open same-account Gemini resume (no targetSlotId -> bound strictly to Slot A!)
    const opened = await openLocalHistoryResumeNow(session.id, { targetProvider: 'gemini' });
    expect(opened).not.toBeNull();
    queueResume(session.id, opened!.token);

    // Slot B attempts to hijack the continuation by posting a RESUME marker on a fresh conversationId
    const hijackConv = 'c004000000000099';
    const hijackRes = await httpJson(
      `${boot.base}/events`,
      'POST',
      {
        conversationId: hijackConv,
        provider: 'gemini',
        events: [
          {
            kind: 'user_message',
            messageId: 'u-hijack-1',
            text: `[[CLF-RESUME:${opened!.token}]]\nContinue session`,
            authoredNow: true,
            time: Date.now()
          }
        ]
      },
      boot.headersB
    );
    expect(hijackRes.status).toBe(403);
    expect(hijackRes.body).toEqual({ error: 'gemini_slot_mismatch' });

    // Original session MUST remain strictly bound to Slot A's original conversationId!
    const intact = await getSession(session.id);
    expect(intact?.conversationId).toBe(srcConv);
    expect(intact?.geminiSlotId).toBe(boot.slotA.slotId);
  });

  it('RT-A P1-1: slotGenerationsSnapshot() + restoreSlotGenerations() prevents generation reuse across revoke + restart + re-enroll (1 -> 2 -> 3)', async () => {
    dir = await initTempRuntime('gf-rt-p1-1-gens-');
    const profileDir = path.join(dir, 'gen-profile', 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );

    const owner1 = new GeminiMainBrowserOwner();
    const browserId = randomUUID().replace(/-/g, '');
    const slotId = 'slot-genpersist01';

    // 1. First enrollment -> slotGeneration === 1
    const proof1 = owner1.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: 28765,
      tier: 'pro',
      slotId,
      label: 'Gen Test'
    });
    expect(proof1).toMatch(/^[a-f0-9]{64}$/);
    expect(owner1.slotGeneration(slotId)).toBe(1);
    expect(owner1.isSlotGenerationCurrent(slotId, 1)).toBe(true);

    // 2. Revoke -> high-water mark advances to 2
    owner1.revoke(slotId);
    expect(owner1.slotGeneration(slotId)).toBeNull();
    const snap = owner1.slotGenerationsSnapshot();
    expect(snap[slotId]).toBe(2);

    // 3. Simulated process restart with fresh GeminiMainBrowserOwner restoring persisted slotGenerations
    const owner2 = new GeminiMainBrowserOwner();
    owner2.restoreSlotGenerations(snap);
    const proof2 = owner2.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: 28765,
      tier: 'pro',
      slotId,
      label: 'Gen Test'
    });
    expect(proof2).toMatch(/^[a-f0-9]{64}$/);
    expect(owner2.slotGeneration(slotId)).toBe(3);
    expect(owner2.isSlotGenerationCurrent(slotId, 1)).toBe(false);
    expect(owner2.isSlotGenerationCurrent(slotId, 2)).toBe(false);
    expect(owner2.isSlotGenerationCurrent(slotId, 3)).toBe(true);
  });
});

// ============================================================================
// 5. RT-A P0-6 + P1-6 — Atomic Fence-Then-Drain & Drain Watcher
// ============================================================================

describe('Lock 5 (RT-A P0-6 + P1-6): Atomic Fence-Then-Drain auto-closure & missing-report guard', () => {
  let dir: string | null = null;

  afterEach(async () => {
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('RT-A P0-6: finishing a worker while an in-flight tool is running holds generationState="closing" (terminalClassification=null) and auto-drains to "closed"/"verified_terminal" on tool completion', async () => {
    dir = await initTempRuntime('gf-rt-p0-6-drain-');
    const primeConv = 'd005000000000001';
    const primeSess = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Drain Prime' });
    const primeCaller: Caller = { conversationId: primeConv, sessionId: primeSess.id, requestId: 'req-drain' };

    const spawned = spawnAgents({
      caller: primeCaller,
      workers: [{ label: 'w-drain', task: 'Do work', provider: 'chatgpt' }]
    });
    const wConv = 'd005000000000011';
    expect(bindConversation('worker-1', wConv, spawned.runId)).toBe(true);

    // Hold a live in-flight tool on worker conversation via real trackInFlight
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const workerCallCtx: CallContext = {
      startedAt: Date.now(),
      transportKey: null,
      agent: 'worker-1',
      caller: { transportKey: null, requestId: 'req-w-inflight', conversationId: wConv, runId: spawned.runId },
      outcome: null,
      evidence: emptyEvidence()
    };
    const runningPromise = trackInFlight(workerCallCtx, () => toolGate);

    // Worker calls finish while its in-flight tool is still running
    const staged = stageFinishAgent({ conversationId: wConv, runId: spawned.runId }, 'Finished report');
    staged.commit();

    const closingWorker = swarmState().agents.find((a) => a.conversationId === wConv)!;
    expect(closingWorker.generationState).toBe('closing');
    expect(closingWorker.terminalClassification).toBeNull();
    expect(closingWorker.generationFenced).toBe(true);

    // Complete the in-flight tool -> onRunningToolChange -> retryClosingWorkerGenerations auto-closes with zero deadlock!
    releaseTool();
    await runningPromise;

    await vi.waitFor(() => {
      const drainedWorker = swarmState().agents.find((a) => a.conversationId === wConv)!;
      expect(drainedWorker.generationState).toBe('closed');
      expect(drainedWorker.terminalClassification).toBe('verified_terminal');
    }, { timeout: 2_000, interval: 10 });
  });

  it('RT-A P1-6: completeWorkerGenerationClosure rejects missing finish report even when prime.info.delivered > 0', async () => {
    dir = await initTempRuntime('gf-rt-p1-6-report-');
    const primeConv = 'd005000000000002';
    const primeSess = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Report Guard Prime' });
    const primeCaller: Caller = { conversationId: primeConv, sessionId: primeSess.id, requestId: 'req-repguard' };

    const spawned = spawnAgents({
      caller: primeCaller,
      workers: [
        { label: 'w1', task: 'Worker 1', provider: 'chatgpt' },
        { label: 'w2', task: 'Worker 2', provider: 'chatgpt' }
      ]
    });
    const w1Conv = 'd005000000000021';
    const w2Conv = 'd005000000000022';
    expect(bindConversation('worker-1', w1Conv, spawned.runId)).toBe(true);
    expect(bindConversation('worker-2', w2Conv, spawned.runId)).toBe(true);

    // Finish & ack w2's report so prime.info.delivered === 1 (> 0!)
    stageFinishAgent({ conversationId: w2Conv, runId: spawned.runId }, 'W2 done').commit();
    const w2Offers = peekOfferableAgentMessages(primeCaller);
    expect(w2Offers).toHaveLength(1);
    ackOfferableAgentMessages(primeCaller, [w2Offers[0]!.id]);

    // Finish w1 with deferred closure so w1 stays in generationState: 'closing'
    stageFinishAgent({ conversationId: w1Conv, runId: spawned.runId }, 'W1 done', {
      deferClosure: true,
      inFlightToolCount: 1
    }).commit();

    const snapBefore = snapshotSwarm()!;
    const runSnap = snapBefore.activeRuns![0]!;
    const primeEntry = runSnap.agents.find((a) => a.info.role === 'prime')!;
    const w1Entry = runSnap.agents.find((a) => a.info.conversationId === w1Conv)!;
    expect(primeEntry.info.delivered).toBeGreaterThan(0);
    expect(w1Entry.info.generationState).toBe('closing');
    const finishReceiptId = w1Entry.info.finishReceiptId!;
    const finishReportId = w1Entry.info.finishReportId!;

    // Simulate missing finishReportId from prime.queue while prime.info.delivered > 0 (only w2's msg is in deliveredMessageIds)
    const tamperedSnap = structuredClone(snapBefore);
    const tamperedPrimeActive = tamperedSnap.activeRuns![0]!.agents.find((a) => a.info.role === 'prime')!;
    tamperedPrimeActive.queue = tamperedPrimeActive.queue.filter((m) => m.id !== finishReportId);
    const tamperedPrimeTop = tamperedSnap.agents.find((a) => a.info.role === 'prime');
    if (tamperedPrimeTop) {
      tamperedPrimeTop.queue = tamperedPrimeTop.queue.filter((m) => m.id !== finishReportId);
    }
    expect(tamperedPrimeActive.info.delivered).toBeGreaterThan(0);
    restoreSwarm(tamperedSnap);

    const closureRejected = completeWorkerGenerationClosure({
      conversationId: w1Conv,
      assignmentSeq: 1,
      inFlightAdmittedCount: 0,
      unknownOutcomeCount: 0,
      finishReceiptId,
      reportId: finishReportId
    });
    expect(closureRejected).toEqual({ verifiedTerminal: false, reason: 'finish_report_missing' });
    const w1AfterReject = [
      ...swarmState().agents,
      ...(swarmState().retainedWorkers ?? [])
    ].find((a) => a.conversationId === w1Conv)!;
    expect(w1AfterReject.generationState).toBe('closing');
    expect(w1AfterReject.terminalClassification).toBeNull();

    // Restoring intact snapshot (report present in prime.queue) -> closure succeeds!
    restoreSwarm(snapBefore);
    const closureOk = completeWorkerGenerationClosure({
      conversationId: w1Conv,
      assignmentSeq: 1,
      inFlightAdmittedCount: 0,
      unknownOutcomeCount: 0,
      finishReceiptId,
      reportId: finishReportId
    });
    expect(closureOk).toEqual({ verifiedTerminal: true, reason: 'verified_terminal' });
  });
});

// ============================================================================
// 6. RT-B P1-1 + P1-2 + P1-3 + P1-4 + P1-6 + P1-7 + P1-10
// ============================================================================

describe('Lock 6 (RT-B P1-1/2/3/4/6/7/10): CodeMode, exec_command caps.read, Evidence hardening, Pre-Check & Fast-Wake', () => {
  let dir: string | null = null;
  let endpoint: McpEndpoint | null = null;

  afterEach(async () => {
    await disposeCodeModePool();
    if (endpoint) {
      publishBridgeMcpEndpoint(null);
      await endpoint.stop().catch(() => undefined);
      endpoint = null;
    }
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('RT-B P1-1 & P1-2: runCodeMode rejects agents(status, wait_ms:5000), halts on call_outcome_unknown past 350-char preamble, and codeModeHandler persists code-mode-step-journal', async () => {
    dir = await initTempRuntime('gf-rt-p1-12-codemode-');
    const limits = { ...CODE_MODE_LIMITS, wallMs: 5_000, cpuMs: 2_000 };

    // 1. Rejects agents({ action: 'status', wait_ms: 5000 }) with CODE_MODE_SUSPEND_UNSUPPORTED
    const invokeWait = vi.fn(async () => okResult('never'));
    const waitRes = await runCodeMode(
      'await tools.agents({ action: "status", wait_ms: 5000 });',
      [{ name: 'agents', description: 'Agents tool' }],
      invokeWait,
      limits
    );
    expect(waitRes.isError).toBe(true);
    expect(waitRes.content[0]?.type === 'text' ? waitRes.content[0].text : '').toContain('CODE_MODE_SUSPEND_UNSUPPORTED');
    expect(invokeWait).not.toHaveBeenCalled();

    // 2. Halts dependent steps when error carries 350-char preamble before `call_outcome_unknown` (> 240 char truncation boundary)
    const called: string[] = [];
    const invokeLongUnknown = vi.fn(async (name: string): Promise<ToolResult> => {
      called.push(name);
      if (name === 'step_one') {
        const preamble = 'X'.repeat(350);
        return {
          isError: true,
          content: [{ type: 'text', text: `${preamble} — transport aborted with call_outcome_unknown` }]
        };
      }
      return okResult('step_two_ok');
    });
    const unknownRes = await runCodeMode(
      'await tools.step_one({}); await tools.step_two({});',
      [
        { name: 'step_one', description: 'Step 1' },
        { name: 'step_two', description: 'Step 2' }
      ],
      invokeLongUnknown,
      limits
    );
    expect(unknownRes.isError).toBe(true);
    expect(called).toEqual(['step_one']);
    const steps = (unknownRes.structuredContent as { steps: CodeModeStepRecord[] }).steps;
    expect(steps).toHaveLength(1);
    expect(steps[0]!.status).toBe('unknown_outcome');

    // 3. codeModeHandler persists steps to durable `code-mode-step-journal`
    const handler = codeModeHandler(
      () => [{ name: 'ping', description: 'Ping' }],
      async () => okResult('pong'),
      { surface: 'core' }
    );
    const callCtx: CallContext = {
      startedAt: Date.now(),
      transportKey: null,
      agent: null,
      allowUnattributed: false,
      caller: {
        transportKey: null,
        requestId: 'req-cm-journal',
        conversationId: 'e006000000000001',
        sessionId: 'sess-cm-journal'
      },
      outcome: null,
      evidence: emptyEvidence()
    };
    const cmRes = await runInCallContext(callCtx, () =>
      handler({ code: 'const r = await tools.ping({ k: 1 }); text(r.content[0].text);' })
    );
    expect(cmRes.isError).toBeUndefined();
    const journal = await readDurableCodeModeStepJournal();
    expect(journal.some((e) => e.tool === 'ping' && e.status === 'completed' && e.conversationId === 'e006000000000001')).toBe(
      true
    );
  });

  it('RT-B P1-3: exec_command respects live caps.read = false and omits proactive source context', async () => {
    dir = await initTempRuntime('gf-rt-p1-3-capsread-');
    const workspaceDir = path.join(dir, 'ws');
    const projDir = path.join(workspaceDir, 'proj');
    await fs.mkdir(path.join(projDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, 'src', 'broken.ts'),
      'export function secretReadBlocked(): number {\n  return "SHOULD_NOT_BE_READ_WHEN_CAPS_READ_FALSE" as any;\n}\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(projDir, 'fail.mjs'),
      'console.error("src/broken.ts(2,10): error TS2322: Type string is not assignable to type number.");\nprocess.exit(1);\n',
      'utf8'
    );

    const ctx: ToolContext = {
      roots: [{ name: 'workspace', path: workspaceDir }],
      caps: { ...DEFAULT_CAPABILITIES, command: true, read: false, browse: false, metadata: false, search: false },
      readOnly: false,
      agentTools: false,
      sessionTools: false
    };
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...ctx.caps },
      multiAgent: { ...getConfig().multiAgent, allowUnattributedCalls: true }
    });
    endpoint = await startMcpServer(() => ctx);
    const rpc = await endpoint.callTool!('core', 'exec_command', { cmd: 'node fail.mjs', workdir: '/workspace/proj' }, {
      requestId: 'req-caps-read-false'
    });
    const toolResult = (rpc.result ?? rpc) as ToolResult;
    const outText = (toolResult.content ?? []).map((c: any) => (c.type === 'text' ? c.text : '')).join('\n');
    expect(outText).toContain('error TS2322');
    expect(outText).not.toContain(PROACTIVE_ERROR_EVIDENCE_HEADER);
    expect(outText).not.toContain('SHOULD_NOT_BE_READ_WHEN_CAPS_READ_FALSE');
    expect((toolResult.structuredContent as any)?.proactive_source_context).toBeUndefined();
  });

  it('RT-B P1-4 & P1-6: buildProactiveErrorEvidence refuses prod.env, config/auth.json, CON.ts, camelCase apiKey, and finishes 20,000-nested parens in <100ms', async () => {
    dir = await initTempRuntime('gf-rt-p1-46-evidence-');
    const projDir = path.join(dir, 'proj');
    await fs.mkdir(path.join(projDir, 'config'), { recursive: true });
    await fs.mkdir(path.join(projDir, 'src'), { recursive: true });

    await fs.writeFile(path.join(projDir, 'prod.env'), 'DB_PASS=SUPER_SECRET_PROD_ENV\n', 'utf8');
    await fs.writeFile(path.join(projDir, 'config', 'auth.json'), '{"token":"AUTH_JSON_SECRET"}\n', 'utf8');
    await fs.writeFile(
      path.join(projDir, 'src', 'leaky.ts'),
      'export function cfg() {\n  const apiKey = "sk_secret_val_987654321";\n  return apiKey;\n}\n',
      'utf8'
    );

    const refusedOutput = [
      'prod.env:1:1: error: bad env',
      'config/auth.json:1:1: error: bad auth',
      'CON.ts(1,1): error TS1000: windows reserved device name',
      'src/leaky.ts(2,9): error TS2322: secret assignment inside ts'
    ].join('\n');

    const refusedRes = await buildProactiveErrorEvidence({
      commandOutput: refusedOutput,
      projectRoot: projDir,
      virtualRoot: '/workspace/proj'
    });
    expect(refusedRes.slices).toEqual([]);
    expect(refusedRes.text).toBeNull();
    expect(refusedRes.omittedReasons).toEqual(
      expect.arrayContaining(['protected_secret', 'reserved_device_name'])
    );

    // Pathological deeply nested parens -> incremental @lezer budget fallback finishes in < 100ms
    const nestedSource = `export const x = ${'('.repeat(20_000)}1${')'.repeat(20_000)};\n`;
    await fs.writeFile(path.join(projDir, 'src', 'deep-parens.ts'), nestedSource, 'utf8');
    const started = performance.now();
    const deepRes = await buildProactiveErrorEvidence({
      commandOutput: 'src/deep-parens.ts(1,1): error TS1005: deeply nested expression',
      projectRoot: projDir,
      virtualRoot: '/workspace/proj',
      budgets: { targetCpuMs: 15 }
    });
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(100);
    expect(deepRes.elapsedMs).toBeLessThan(100);
  });

  it('RT-B P1-7: classifyDeterministicGoalShortCircuit fails closed when requiresSemanticAcceptance is omitted, when 100% steps are skipped, and honors expectedNegativeTest:true', () => {
    const baseInput = {
      planSteps: [
        { step: 'Implement change', status: 'completed' },
        { step: 'Verify tests', status: 'completed' }
      ],
      activeWorkers: 0,
      openUserRequests: 0,
      lastVerificationExitCode: 0,
      consecutiveNoToolFollowups: 0,
      latestAssistantText: 'All work complete and verified.',
      previousAssistantText: null
    };

    // 1. Omitting requiresSemanticAcceptance fails closed to CALL_JUDGE
    const omittedSemantic = classifyDeterministicGoalShortCircuit(baseInput);
    expect(omittedSemantic.verdict).toBe('CALL_JUDGE');
    expect(omittedSemantic.reason).toBe('requires_semantic_acceptance');

    // Explicit requiresSemanticAcceptance: false permits VERIFIED_COMPLETE
    expect(
      classifyDeterministicGoalShortCircuit({ ...baseInput, requiresSemanticAcceptance: false }).verdict
    ).toBe('VERIFIED_COMPLETE');

    // 2. 100% skipped steps NEVER returns VERIFIED_COMPLETE even with requiresSemanticAcceptance: false
    const allSkipped = classifyDeterministicGoalShortCircuit({
      ...baseInput,
      planSteps: [
        { step: 'Step A', status: 'skipped' },
        { step: 'Step B', status: 'skipped' }
      ],
      requiresSemanticAcceptance: false
    });
    expect(allSkipped.verdict).toBe('CALL_JUDGE');

    // 3. expectedNegativeTest: true with non-zero exit code returns CALL_JUDGE (NEVER NOT_READY)
    const negTest = classifyDeterministicGoalShortCircuit({
      ...baseInput,
      lastVerificationExitCode: 1,
      mandatoryVerificationPending: true,
      expectedNegativeTest: true
    });
    expect(negTest.verdict).toBe('CALL_JUDGE');
    expect(negTest.reason).toBe('expected_negative_test_exit');
  });

  it('RT-B P1-10: zero-pending-worker barrier (W01-style single worker) wakes in <200ms without 750ms idle coalesce sleep', async () => {
    expect(DEFAULT_BARRIER_COALESCE_MS).toBe(750);
    dir = await initTempRuntime('gf-rt-p1-10-fastwake-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    const primeConv = 'f010000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Fast Wake Prime' });
    await setSessionGeminiSlot(primeSession.id, primeConv, boot.slotA.slotId);
    const prime = await mintGeminiPrime(boot.base, boot.headersA, primeSession.id, primeConv, 61);

    const primeCaller: Caller = { conversationId: primeConv, sessionId: primeSession.id, requestId: 'req-fastwake' };
    const spawned = spawnAgents({
      caller: primeCaller,
      workers: [{ label: 'w-only', task: 'Single worker', provider: 'chatgpt' }]
    });
    const wConv = 'f010000000000011';
    expect(bindConversation('worker-1', wConv, spawned.runId)).toBe(true);

    // Suspend on the single worker with default 750ms coalesceMs
    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-fastwake-1',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 15
      },
      boot.headersA
    );
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;
    expect(getBarrierById(barrierId)?.phase).toBe('suspended');

    // Finish the ONLY worker -> pendingWorkers.length === 0 -> MUST wake into result_ready in < 200ms (no 750ms sleep!)
    const tFinish = performance.now();
    stageFinishAgent({ conversationId: wConv, runId: spawned.runId }, 'Single worker done').commit();
    await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 1_000, interval: 5 });
    const wakeMs = performance.now() - tFinish;
    expect(wakeMs).toBeLessThan(200);
  });

  it('Signoff P0-1: real Gemini worker calling agents(action=finish) over /mcp-bridge/call drains cleanly to closed/verified_terminal and wakes suspended Prime barrier (zero closing deadlock)', async () => {
    dir = await initTempRuntime('gf-rt-signoff-p01-gemworker-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }]
    });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    const primeConv = 'f011000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Signoff P0-1 Prime' });
    await setSessionGeminiSlot(primeSession.id, primeConv, boot.slotA.slotId);
    const prime = await mintGeminiPrime(boot.base, boot.headersA, primeSession.id, primeConv, 71);

    // Spawn a real Gemini worker through Prime `/mcp-bridge/call` so bridge creates a real worker bootstrap command!
    const spawnRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-signoff-p01-spawn',
        surface: 'core',
        name: 'agents',
        arguments: {
          action: 'spawn',
          workers: [{ label: 'gem-finisher', provider: 'gemini', model: 'neon', reasoning_effort: 'high', task: 'Finish cleanly over /mcp-bridge/call' }]
        }
      },
      boot.headersA
    );
    expect(spawnRes.status).toBe(200);
    await vi.waitFor(() => expect(pendingCommands().length).toBeGreaterThanOrEqual(1), { timeout: 5_000, interval: 25 });

    // Redeem + send-intent + ACK the worker command on Gemini so the worker holds an authentic Gemini worker bridge lease!
    const workerCmdId = pendingCommands()[0]!.id;
    expect(workerCmdId).toBeTruthy();
    const workerSource = { tab: 72, documentId: 'doc-gem-worker-72', navigationEpoch: 0 };
    const workerClient = 'c-72';
    const redeemRes = await httpJson(
      `${boot.base}/commands/redeem`,
      'POST',
      { id: workerCmdId, client: workerClient, provider: 'gemini', source: workerSource, geminiWorkerIntent: true },
      boot.headersA
    );
    expect(redeemRes.status).toBe(200);
    const stepRes = await httpJson(
      `${boot.base}/commands/step`,
      'POST',
      { id: workerCmdId, client: workerClient, source: workerSource, step: 'gemini-worker-send-intent' },
      boot.headersA
    );
    expect(stepRes.status).toBe(200);
    const workerConv = 'f011000000000072';
    const ackWorker = await httpJson(
      `${boot.base}/commands/ack`,
      'POST',
      {
        id: workerCmdId,
        client: workerClient,
        status: 'sent',
        conversationId: workerConv,
        provider: 'gemini',
        source: workerSource
      },
      boot.headersA
    );
    expect(ackWorker.status).toBe(200);
    await createSession({ conversationId: workerConv, provider: 'gemini', title: 'Signoff P0-1 Worker' });

    // Prime suspends on `all_terminal` HTTP 202 barrier waiting on the Gemini worker.
    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-signoff-p01-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 15
      },
      boot.headersA
    );
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;
    expect(getBarrierById(barrierId)?.phase).toBe('suspended');

    // Gemini worker calls `agents(action: 'finish')` through REAL `/mcp-bridge/call`!
    const finishRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        conversationId: workerConv,
        provider: 'gemini',
        agentCommandId: workerCmdId,
        source: workerSource,
        callId: 'call-signoff-p01-finish',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'finish', result: 'RESULT: Gemini worker finished over /mcp-bridge/call' }
      },
      boot.headersA
    );
    expect(finishRes.status).toBe(200);
    expect(finishRes.body?.ok).toBe(true);

    // Worker MUST drain to `generationState: 'closed'` + `terminalClassification: 'verified_terminal'` (NOT wedged in 'closing'!)
    const workerAfter = agentInfoForOwnedConversation(workerConv);
    expect(workerAfter?.generationState).toBe('closed');
    expect(workerAfter?.terminalClassification).toBe('verified_terminal');

    // Suspended Prime barrier MUST wake into `result_ready` immediately!
    await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 1_500, interval: 10 });
  });

  it('Signoff P0-2 & P1-1: browser HTTP POST /mcp-bridge/barrier/cancel cannot bypass native_ipc_required via compact_handoff and cannot erase active delivery_intent', async () => {
    dir = await initTempRuntime('gf-rt-signoff-p02-p11-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;

    const primeConv = 'f012000000000001';
    const primeSession = await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Signoff P0-2 Prime' });
    await setSessionGeminiSlot(primeSession.id, primeConv, boot.slotA.slotId);
    const prime = await mintGeminiPrime(boot.base, boot.headersA, primeSession.id, primeConv, 75);

    const primeCaller: Caller = { conversationId: primeConv, sessionId: primeSession.id, requestId: 'req-p02' };
    const spawned = spawnAgents({
      caller: primeCaller,
      workers: [{ label: 'w-p02', task: 'Produce result', provider: 'chatgpt' }]
    });
    const wConv = 'f012000000000011';
    expect(bindConversation('worker-1', wConv, spawned.runId)).toBe(true);

    const waitRes = await httpJson(
      `${boot.base}/mcp-bridge/call`,
      'POST',
      {
        ...prime.authority,
        callId: 'call-signoff-p02-wait',
        surface: 'core',
        name: 'agents',
        arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 60_000 },
        capabilities: { durableWaitBarrier: 1 },
        fastPathMs: 15
      },
      boot.headersA
    );
    expect(waitRes.status).toBe(202);
    const barrierId = waitRes.body.barrierId as string;

    stageFinishAgent({ conversationId: wConv, runId: spawned.runId }, 'Report ready').commit();
    await vi.waitFor(() => expect(getBarrierById(barrierId)?.phase).toBe('result_ready'), { timeout: 1_500, interval: 10 });

    // Claim canonical envelope and arm durable `delivery_intent` (click authorized!)
    const claimRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/claim`,
      'POST',
      { barrierId, conversationId: primeConv, source: prime.authority.source },
      boot.headersA
    );
    expect(claimRes.status).toBe(200);

    const intentRes = await httpJson(
      `${boot.base}/mcp-bridge/barrier/delivery-intent`,
      'POST',
      {
        barrierId,
        conversationId: primeConv,
        deliveryAttemptId: 'att-signoff-p11',
        payloadText: claimRes.body.canonicalDeliveryText as string,
        resultRevision: claimRes.body.resultRevision as string,
        priorRowAnchorId: 'u-prior-75',
        source: prime.authority.source
      },
      boot.headersA
    );
    expect(intentRes.status).toBe(200);
    expect(getBarrierById(barrierId)?.phase).toBe('delivery_intent');

    // P1-1: Calling POST /mcp-bridge/barrier/cancel during `delivery_intent` MUST NOT erase the sidecar —
    // it MUST transition durably to `delivery_unknown` and return 409 `delivery_outcome_unknown`!
    const cancelDuringIntent = await httpJson(
      `${boot.base}/mcp-bridge/barrier/cancel`,
      'POST',
      { conversationId: primeConv, kind: 'cancel_delivery', reason: 'tab_cancel_race' },
      boot.headersA
    );
    expect(cancelDuringIntent.status).toBe(409);
    expect(cancelDuringIntent.body?.error).toBe('delivery_outcome_unknown');
    expect(getBarrierById(barrierId)?.phase).toBe('delivery_unknown');

    // P0-2: Browser HTTP POST /mcp-bridge/barrier/cancel with `kind: 'compact_handoff'` MUST fail closed 403 `native_ipc_required`!
    const bypassCompact = await httpJson(
      `${boot.base}/mcp-bridge/barrier/cancel`,
      'POST',
      { conversationId: primeConv, kind: 'compact_handoff', reason: 'bypass_attempt' },
      boot.headersA
    );
    expect(bypassCompact.status).toBe(403);
    expect(bypassCompact.body).toEqual({ ok: false, error: 'native_ipc_required' });
    expect(getBarrierById(barrierId)?.phase).toBe('delivery_unknown');

    // Calling cancel_wait while in `delivery_unknown` also returns 409 and preserves the anti-replay fence.
    const cancelUnknown = await httpJson(
      `${boot.base}/mcp-bridge/barrier/cancel`,
      'POST',
      { conversationId: primeConv, kind: 'cancel_wait', reason: 'retry_cancel' },
      boot.headersA
    );
    expect(cancelUnknown.status).toBe(409);
    expect(getBarrierById(barrierId)?.phase).toBe('delivery_unknown');
  });

  it('Signoff P1-2: global unpair() persists bumped geminiOwner:generations high-water mark so restart + re-enroll never reuses slotGeneration 1', async () => {
    dir = await initTempRuntime('gf-rt-signoff-p12-unpair-');
    const workspaceDir = path.join(dir, 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await saveConfig({ ...getConfig(), roots: [{ name: 'workspace', path: workspaceDir }] });

    const boot = await startPairedBridgeWithMcp(dir, workspaceDir);
    endpoint = boot.endpoint;
    const slotId = boot.slotA.slotId;
    const genBefore = mainGeminiBrowserOwner.slotGeneration(slotId)!;
    expect(genBefore).toBeGreaterThanOrEqual(1);

    // Trigger global unpair() — MUST bump and persist `geminiOwner:generations` BEFORE clearing grants!
    await unpair();
    const persistedRaw = await getSecret('geminiOwner:generations');
    expect(persistedRaw).toBeTruthy();
    const persistedMap = JSON.parse(persistedRaw!) as Record<string, number>;
    expect(persistedMap[slotId]).toBeGreaterThanOrEqual(genBefore + 1);

    // Simulate fresh cold restart restoring persisted `geminiOwner:generations` into a fresh owner instance.
    const coldOwner = new GeminiMainBrowserOwner();
    coldOwner.restoreSlotGenerations(persistedMap);
    const reProfile = path.join(dir, 're-enroll', 'gemini-staging-chrome-profile');
    await fs.mkdir(reProfile, { recursive: true });
    await fs.writeFile(
      path.join(reProfile, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: reProfile }),
      'utf8'
    );
    coldOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: reProfile,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId: randomUUID().replace(/-/g, ''),
      bridgePort: bridgePort() ?? 28765,
      tier: 'pro',
      slotId,
      label: 'Re-enrolled after unpair'
    });
    // Must NEVER reuse genBefore (must advance >= genBefore + 2 across revoke + re-enroll)!
    expect(coldOwner.slotGeneration(slotId)).toBeGreaterThanOrEqual(genBefore + 2);
    expect(coldOwner.isSlotGenerationCurrent(slotId, genBefore)).toBe(false);
  });
});
