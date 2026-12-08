/**
 * PROJECT ABSOLUTE ZERO — Section III Intelligence & Efficiency Verification Suite.
 *
 * Verifies BOTH efficiency metrics AND 100% quality / recall / safety / schema parity
 * across all 6 Section III pillars against real production modules:
 *   1. `automaticLogOutline` (`src/main/session/context-inspection.ts`)
 *   2. `summarizeExecCommandOutput` + live Bridge `/mcp-bridge/call` `core.exec_command` G2 projection
 *   3. `ConversationReadLedger` + live `core.read` dedup/diff + compaction/rebind reset
 *   4. `local-handoff.ts` 11-element fidelity, tier budget scaling & determinism
 *   5. `compaction-advisor.ts` 4-policy replay evaluator, Bridge 6 safety barriers & default 2s sibling wake coalescing
 *   6. `goal.ts` structured evidence packet + pre-LLM short-circuit + 5h/weekly quota fence,
 *      `prompt.ts` durable follow-up directive dedup, & `goal-reviewer.ts` critical-quota skip + event-driven wakeup.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd())
}));

const agyMocks = vi.hoisted(() => ({
  probeAgyStatus: vi.fn(async () => ({ state: 'ready' as const, authenticated: true, models: [] })),
  admitAgyTurn: vi.fn(async () => ({
    promise: Promise.resolve({
      ok: true as const,
      response: '{"action":"continue","reply":"Proceed via AGY offload"}',
      reason: undefined
    })
  }))
}));

const browserDecisionMock = vi.hoisted(() => ({
  requestBrowserDecision: vi.fn(async () => '{"action":"continue","reply":"Proceed via browser helper"}')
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
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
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

vi.mock('../src/main/agy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/agy.js')>()),
  probeAgyStatus: agyMocks.probeAgyStatus,
  admitAgyTurn: agyMocks.admitAgyTurn
}));

vi.mock('../src/main/session/input.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/session/input.js')>();
  return {
    ...actual,
    requestBrowserDecision: browserDecisionMock.requestBrowserDecision
  };
});

import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath, setSecret } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  fileUserRequest,
  flushSessions,
  getSession,
  initSessionStore,
  readEvents,
  readHandoff,
  resetSessionStoreForTests,
  setSessionGeminiSlot,
  updateSessionPlan
} from '../src/main/session/store.js';
import { recordChatObservations, resetRecorderForTests } from '../src/main/session/recorder.js';
import { configureInputDelivery, enqueueInput, resetInputForTests } from '../src/main/session/input.js';
import { recordedToolContextOriginal } from '../src/main/session/input-history.js';
import { resetContinuationsForTests } from '../src/main/session/continuation.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import { automaticLogOutline, geminiContextWireBytes } from '../src/main/session/context-inspection.js';
import {
  classifyTrivialStepDiff,
  clearConversationReadLedger,
  conversationReadLedger,
  summarizeExecCommandOutput
} from '../src/main/session/local-intelligence.js';
import {
  buildLocalHistoryBrief,
  GEMINI_PAID_LOCAL_HANDOFF_CHARS,
  resolveGeminiLocalBriefBudget,
  synthesizeLocalHistoryBrief
} from '../src/main/session/local-handoff.js';
import {
  adviseSessionCompaction,
  checkCompactionSafetyBarriers,
  COMPACTION_TOKEN_BASIS,
  evaluateCompactionReplayPolicies,
  type CompactionSafetyState
} from '../src/main/session/compaction-advisor.js';
import {
  observeGeminiUsage,
  resetGeminiUsageForTests
} from '../src/main/session/usage.js';
import {
  commitDeliveredFollowupDirective,
  prepareSessionPrompt,
  prepareSkillFollowup,
  PROJECT_LOCK_PROMPT_NOTE,
  resetFollowupDirectiveCacheForTest
} from '../src/main/session/prompt.js';
import {
  isActiveGeminiQuotaCritical,
  resetStepReviewsForTests,
  startStepReview,
  waitForSwarmChangeOrTimeout,
  type StepReviewDeps
} from '../src/main/goal-reviewer.js';
import {
  activeGeminiFiveHourUsedPercent,
  activeGeminiQuotaPressure,
  buildGoalJudgeContextForSession,
  conversationMessages,
  goalSwitchFor,
  goalViewFor,
  resetGoalStateForTests,
  setGoalSwitchNow,
  startGoalDraft
} from '../src/main/goal.js';
import {
  bindConversation,
  finishAgent,
  onSwarmPersistNow,
  resetAgentsForTests,
  spawn as spawnAgents
} from '../src/main/agents.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { resetLocalStateCacheForTests } from '../src/main/gemini-chrome-profiles.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { emptyEvidence, resetReleasedCallsForTests, trackInFlight } from '../src/main/mcp/call-context.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  bridgePort,
  DEFAULT_PORTS,
  evaluateGeminiCompactionSafety,
  getPrimeWakeStatsForTest,
  hasPendingGeminiBridgeCalls,
  resetBridgeForTests,
  setBrowserOpener,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { ToolCallRecord } from '../src/shared/session.js';
import type { ToolContext } from '../src/main/mcp/tools.js';

function makeToolCall(
  conversationId: string,
  partial: Pick<ToolCallRecord, 'callId' | 'tool' | 'outcome' | 'summary'> & Pick<Partial<ToolCallRecord>, 'changes'>
): ToolCallRecord {
  return {
    attribution: 'request_id',
    requestId: `req-${partial.callId}`,
    conversationId,
    attributionMethod: 'request_id',
    args: { text: '{}', chars: 2, truncated: false },
    result: { text: 'ok', chars: 2, truncated: false },
    durationMs: 12,
    ...partial
  };
}

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SLOT_A = 'slot-prointel0001';
const SLOT_B = 'slot-prointel0002';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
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

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

async function initTempRuntime(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  await saveConfig({
    ...defaultConfig(),
    sessions: { ...defaultConfig().sessions, record: true },
    multiAgent: {
      ...defaultConfig().multiAgent,
      enabled: true,
      maxWorkers: 6,
      waitForSubAgents: false,
      allowUnattributedCalls: false,
      autoWorktrees: false
    }
  });
  return dir;
}

async function teardownTempRuntime(dir: string | null): Promise<void> {
  vi.useRealTimers();
  vi.clearAllMocks();
  resetGoalStateForTests();
  resetStepReviewsForTests();
  resetFollowupDirectiveCacheForTest();
  clearConversationReadLedger();
  resetContinuationsForTests();
  await new Promise((resolve) => setTimeout(resolve, 15));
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

async function enrollGeminiSlot(
  dir: string,
  slotId: string,
  tier: 'pro' | 'ultra' = 'pro',
  select = true
) {
  const profileMeta = tier === 'ultra'
    ? { directory: 'gemini-ultra-chrome-profile', marker: '.cos-gemini-ultra-profile.json', owner: 'cos-gemini-ultra-v1' }
    : { directory: 'gemini-staging-chrome-profile', marker: '.cos-staging-profile.json', owner: 'cos-gemini-smoke-v1' };
  const profileDir = path.join(dir, slotId, profileMeta.directory);
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    path.join(profileDir, profileMeta.marker),
    JSON.stringify({ owner: profileMeta.owner, profile: profileDir }),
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
    label: `${tier.toUpperCase()} (${slotId})`
  })!;
  expect(proof).toBeTruthy();
  if (select) mainGeminiBrowserOwner.selectSlot(slotId);
  return { slotId, browserId, proof, port, tier };
}

async function startPairedBridge(dir: string, slotId = SLOT_A, tier: 'pro' | 'ultra' = 'pro') {
  mainGeminiBrowserOwner.revoke();
  resetBridgeForTests();
  setBrowserOpener(async () => undefined);
  const listeningPort = await startBridge();
  expect(listeningPort).toBeGreaterThan(0);
  const base = `http://127.0.0.1:${listeningPort}`;
  const slot = await enrollGeminiSlot(dir, slotId, tier, true);
  const baseHeaders = {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': slot.browserId
  };
  const hello = await httpJson(`${base}/hello`, 'GET', undefined, baseHeaders);
  expect(hello.status).toBe(200);
  const pairRes = await httpJson(`${base}/pair`, 'POST', { nonce: hello.body.pairNonce }, baseHeaders);
  expect(pairRes.status).toBe(200);
  const bridgeToken = pairRes.body.token as string;
  const headers = {
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': APP_VERSION,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    'x-extension-browser': slot.browserId,
    authorization: `Bearer ${bridgeToken}`,
    'x-extension-gemini-proof': slot.proof
  };
  return { base, bridgeToken, slot, headers };
}

async function mintGeminiPrime(
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  conversationId: string,
  tab = 31
) {
  const source = { tab, documentId: `doc-prime-${tab}`, navigationEpoch: 1 };
  const inputId = randomUUID();
  const owner = `${source.tab}:${source.documentId}:0`;
  await enqueueInput({
    id: inputId,
    sessionId,
    provider: 'gemini',
    text: 'Run verification and inspect results',
    mode: 'auto',
    dueAt: Date.now(),
    model: null,
    reasoningEffort: null
  });
  const claim = await httpJson(`${base}/input/claim`, 'POST', {
    id: inputId,
    owner,
    conversationId,
    requiresAuthorization: true,
    provider: 'gemini',
    source
  }, headers);
  expect(claim.status).toBe(200);
  const auth = await httpJson(`${base}/input/claim`, 'POST', {
    id: inputId,
    owner,
    conversationId,
    authorize: true
  }, headers);
  expect(auth.body).toEqual({ ok: true });
  const ack = await httpJson(`${base}/input/ack`, 'POST', {
    id: inputId,
    owner,
    conversationId,
    messageId: `u-prime-${randomUUID().slice(0, 8)}`,
    provider: 'gemini',
    source
  }, headers);
  expect(ack.status).toBe(200);
  expect(ack.body).toEqual({ ok: true, geminiPrime: true });
  return {
    agentCommandId: inputId,
    source,
    authority: { conversationId, provider: 'gemini', agentCommandId: inputId, source }
  };
}

// ============================================================================
// Pillar 1 — automaticLogOutline (120-file passing Vitest vs dense errors)
// ============================================================================

describe('Pillar 1: automaticLogOutline (Vitest passing log vs dense error log)', () => {
  it('projects a 120-file passing Vitest log to < 2.5 KB with errorLikeLines === 0 and preserves head/tail/summary', () => {
    const lines = [
      ' RUN  v5.0.5 E:/Project/gemforge',
      '',
      ...Array.from({ length: 120 }, (_, i) => ` ✓ test/subsystems/suite-${String(i + 1).padStart(3, '0')}.test.ts (12 tests) ${140 + i}ms — passed cleanly`),
      '',
      ' Test Files  120 passed (120)',
      '      Tests  1440 passed (1440)',
      '   Start at  10:00:00',
      '   Duration  18.42s'
    ];
    const text = lines.join('\n');
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(7_000);
    const attachmentId = randomUUID();
    const outline = automaticLogOutline(
      {
        attachmentId,
        sha256: sha256Hex(text),
        totalChars: text.length,
        totalBytes: Buffer.byteLength(text, 'utf8'),
        text
      },
      (value) => geminiContextWireBytes('call-vitest-120', 'core', 'read', JSON.stringify(value))
    );
    expect(outline).not.toBeNull();
    expect(outline!.errorLikeLines).toBe(0);
    expect(outline!.omittedErrorLikeLines).toBe(0);
    expect(outline!.sourceFullyReturned).toBe(false);
    expect(outline!.summaryLinesCount).toBeGreaterThanOrEqual(2);
    const serializedBytes = Buffer.byteLength(JSON.stringify(outline), 'utf8');
    expect(serializedBytes).toBeLessThan(2_500);
    const joined = outline!.excerpts.map(e => e.text).join('\n');
    expect(joined).toContain('RUN  v5.0.5');
    expect(joined).toContain('Test Files  120 passed (120)');
    expect(joined).toContain('Tests  1440 passed (1440)');
  });

  it('returns null (100% fail-closed error recall) on a dense real-error log with >12 distinct errors', () => {
    const dense = [
      'Starting verification suite',
      ...Array.from({ length: 30 }, (_, i) => `AssertionError: planted failure #${i + 1} expected ${i} received ${i + 1}`),
      ...Array.from({ length: 120 }, (_, i) => `info progress line ${i}: normal execution log padding 0123456789`),
      'Process exited with code 1'
    ].join('\n');
    const outline = automaticLogOutline(
      {
        attachmentId: randomUUID(),
        sha256: sha256Hex(dense),
        totalChars: dense.length,
        totalBytes: Buffer.byteLength(dense, 'utf8'),
        text: dense
      },
      (value) => geminiContextWireBytes('call-dense-log', 'core', 'read', JSON.stringify(value))
    );
    expect(outline).toBeNull();
  });
});

// ============================================================================
// Pillar 2 — summarizeExecCommandOutput + Live Bridge G2 exec_command Projection
// ============================================================================

describe('Pillar 2: summarizeExecCommandOutput & live Bridge G2 exec_command projection', () => {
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

  it('achieves >= 50% char reduction on noisy vitest/tsc/git-diff outputs with 100% error recall, and returns null on >40 errors', () => {
    const attachmentId = randomUUID();

    // 1. Vitest noisy output with 2 planted failing assertions
    const vitestRaw = [
      ' RUN  v5.0.5 E:/Project/gemforge',
      ...Array.from({ length: 110 }, (_, i) => ` ✓ test/pass-${i}.test.ts (10 tests) ${50 + i}ms — verbose runner metadata`),
      ' FAIL  test/critical-auth.test.ts > rejects expired proof',
      ' AssertionError: PLANTED_VITEST_FAIL_ALPHA expected 403 received 200',
      ' FAIL  test/critical-quota.test.ts > isolates multi-slot usage',
      ' AssertionError: PLANTED_VITEST_FAIL_BETA expected null received 85',
      ' Test Files  2 failed | 110 passed (112)',
      '      Tests  2 failed | 1100 passed (1102)',
      '   Duration  14.21s'
    ].join('\n');
    const vitestPacket = summarizeExecCommandOutput({
      command: 'npx vitest run',
      output: vitestRaw,
      exitCode: 1,
      attachmentId,
      sha256: sha256Hex(vitestRaw)
    });
    expect(vitestPacket).not.toBeNull();
    expect(vitestPacket!.parser).toBe('vitest');
    expect(vitestPacket!.exitCode).toBe(1);
    expect(vitestPacket!.summaryChars).toBeLessThanOrEqual(vitestRaw.length * 0.5);
    expect(vitestPacket!.formattedText).toContain('PLANTED_VITEST_FAIL_ALPHA');
    expect(vitestPacket!.formattedText).toContain('PLANTED_VITEST_FAIL_BETA');
    expect(vitestPacket!.formattedText).toContain(`attachment_id=${attachmentId}`);
    expect(vitestPacket!.formattedText).toContain(`sha256=${sha256Hex(vitestRaw)}`);

    // 2. tsc --noEmit noisy output with 3 planted TS errors
    const tscRaw = [
      ...Array.from({ length: 90 }, (_, i) => `[tsc] checking module src/main/module-${i}.ts — ok (cached declaration)`),
      "src/main/bridge.ts(9823,14): error TS2339: Property 'PLANTED_TSC_ERR_1' does not exist on type 'SessionSummary'.",
      "src/main/goal.ts(2138,9): error TS2345: Argument of type 'PLANTED_TSC_ERR_2' is not assignable to parameter.",
      "  Type 'undefined' is not assignable to type 'number'.",
      "src/main/session/usage.ts(412,5): error TS2322: Type 'PLANTED_TSC_ERR_3' is not assignable to type 'boolean'.",
      'Found 3 errors in 3 files.'
    ].join('\n');
    const tscPacket = summarizeExecCommandOutput({
      command: 'node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json',
      output: tscRaw,
      exitCode: 2,
      attachmentId,
      sha256: sha256Hex(tscRaw)
    });
    expect(tscPacket).not.toBeNull();
    expect(tscPacket!.parser).toBe('tsc');
    expect(tscPacket!.counts.errorCount).toBe(3);
    expect(tscPacket!.summaryChars).toBeLessThanOrEqual(tscRaw.length * 0.5);
    expect(tscPacket!.formattedText).toContain('PLANTED_TSC_ERR_1');
    expect(tscPacket!.formattedText).toContain('PLANTED_TSC_ERR_2');
    expect(tscPacket!.formattedText).toContain('PLANTED_TSC_ERR_3');
    expect(tscPacket!.formattedText).toContain('Found 3 errors in 3 files.');

    // 3. Large git diff
    const gitDiffRaw = Array.from({ length: 6 }, (_, f) => [
      `diff --git a/src/file-${f}.ts b/src/file-${f}.ts`,
      `--- a/src/file-${f}.ts`,
      `+++ b/src/file-${f}.ts`,
      '@@ -1,20 +1,20 @@',
      ...Array.from({ length: 20 }, (_, l) => ` const unchangedContextLine_${f}_${l} = 'padding context text for diff sizing';`),
      `-const oldVal_${f} = 1;`,
      `+const newVal_${f} = 2;`
    ].join('\n')).join('\n');
    const diffPacket = summarizeExecCommandOutput({
      command: 'git diff',
      output: gitDiffRaw,
      exitCode: 0,
      attachmentId,
      sha256: sha256Hex(gitDiffRaw)
    });
    expect(diffPacket).not.toBeNull();
    expect(diffPacket!.parser).toBe('git_diff');
    expect(diffPacket!.counts).toMatchObject({ filesChanged: 6, insertions: 6, deletions: 6 });
    expect(diffPacket!.summaryChars).toBeLessThanOrEqual(gitDiffRaw.length * 0.5);

    // 4. Dense >40 errors -> returns null (fail closed)
    const denseErrorsRaw = [
      ...Array.from({ length: 45 }, (_, i) => `src/f${i}.ts(${i + 1},1): error TS2322: Dense error #${i + 1} detail`),
      ...Array.from({ length: 60 }, (_, i) => `extra padding log line ${i} to ensure length > 2500 chars`),
      'Found 45 errors in 45 files.'
    ].join('\n');
    expect(summarizeExecCommandOutput({
      command: 'tsc --noEmit',
      output: denseErrorsRaw,
      exitCode: 2,
      attachmentId,
      sha256: sha256Hex(denseErrorsRaw)
    })).toBeNull();
  });

  it('projects core.exec_command via /mcp-bridge/call when geminiContextMode=true, archives lossless original for read/inspect_session_document, and stays raw when off', async () => {
    dir = await initTempRuntime('gf-az-p2-exec-');
    const projectPath = path.join(dir, 'exec-proj');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.writeFile(
      path.join(projectPath, 'emit-vitest.mjs'),
      [
        "console.log(' RUN  v5.0.5 E:/Project/gemforge');",
        "for (let i = 1; i <= 90; i++) console.log(` ✓ test/mod-${String(i).padStart(3, '0')}.test.ts (8 tests) ${100 + i}ms verbose-padding`);",
        "console.log(' FAIL  test/planted.test.ts > detects planted exec error');",
        "console.log(' AssertionError: PLANTED_EXEC_BRIDGE_FAILURE expected 1 received 2');",
        "console.log(' Test Files  1 failed | 90 passed (91)');",
        "console.log('      Tests  1 failed | 720 passed (721)');",
        'process.exit(1);'
      ].join('\n'),
      'utf8'
    );

    const { base, headers } = await startPairedBridge(dir, SLOT_A, 'pro');
    const baseCfg = getConfig();
    await saveConfig({
      ...baseCfg,
      roots: [{ name: 'workspace', path: dir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, browse: true, command: true },
      ui: { ...baseCfg.ui, geminiContextMode: true, secretsShield: true }
    });
    const project = await addProject(projectPath);
    const convId = randomUUID().replace(/-/g, '').slice(0, 16);
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Exec Projection' });
    await assignSessionProject(session.id, project.id);

    const ctx: ToolContext = {
      roots: [{ name: 'workspace', path: dir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true, command: true },
      readOnly: false,
      agentTools: false,
      sessionTools: true
    };
    endpoint = await startMcpServer(() => ctx);
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);

    const prime = await mintGeminiPrime(base, headers, session.id, convId, 41);
    const cmd = 'node emit-vitest.mjs';

    const execRes = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'exec-g2-on',
      surface: 'core',
      name: 'exec_command',
      arguments: { cmd, workdir: '/workspace/exec-proj' }
    }, headers);
    expect(execRes.status).toBe(200);
    expect(execRes.body.ok).toBe(true);
    const packetText = execRes.body.content[0].text as string;
    expect(packetText).toContain('[GemForge Exec Summary |');
    expect(packetText).toContain('PLANTED_EXEC_BRIDGE_FAILURE');
    const idMatch = /attachment_id=([0-9a-f-]{36})/.exec(packetText);
    const shaMatch = /sha256=([0-9a-f]{64})/.exec(packetText);
    expect(idMatch).not.toBeNull();
    expect(shaMatch).not.toBeNull();
    const attachmentId = idMatch![1]!;
    const expectedSha = shaMatch![1]!;

    // Verify lossless archive is readable via both inspect_session_document and read_session_document!
    const archived = await recordedToolContextOriginal(session.id, attachmentId);
    expect(archived).not.toBeNull();
    expect(archived!.sha256).toBe(expectedSha);
    expect(packetText.length).toBeLessThan(archived!.text.length * 0.5);

    const inspectRes = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'exec-g2-inspect',
      surface: 'core',
      name: 'inspect_session_document',
      arguments: { attachment_id: attachmentId, mode: 'search', queries: ['PLANTED_EXEC_BRIDGE_FAILURE'] }
    }, headers);
    expect(inspectRes.status).toBe(200);
    expect(inspectRes.body.ok).toBe(true);
    expect(JSON.parse(inspectRes.body.content[0].text).excerpts[0].text).toContain('PLANTED_EXEC_BRIDGE_FAILURE');

    const readDocRes = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'exec-g2-read',
      surface: 'core',
      name: 'read_session_document',
      arguments: { attachment_id: attachmentId, offset: 0 }
    }, headers);
    expect(readDocRes.status).toBe(200);
    expect(readDocRes.body.ok).toBe(true);
    expect(JSON.parse(readDocRes.body.content[0].text).sha256).toBe(expectedSha);

    // Turning geminiContextMode OFF preserves raw exec_command output 100%.
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiContextMode: false } });
    const rawRes = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'exec-g2-off',
      surface: 'core',
      name: 'exec_command',
      arguments: { cmd, workdir: '/workspace/exec-proj' }
    }, headers);
    expect(rawRes.status).toBe(200);
    expect(rawRes.body.ok).toBe(true);
    const rawText = rawRes.body.content[0].text as string;
    expect(rawText).not.toContain('[GemForge Exec Summary |');
    expect(rawText).toContain('test/mod-001.test.ts');
    expect(rawText).toContain('test/mod-090.test.ts');
  });
});

// ============================================================================
// Pillar 3 — ConversationReadLedger + Live core.read + Reset on Compaction
// ============================================================================

describe('Pillar 3: ConversationReadLedger + core.read dedup, unified diff & reset on compaction', () => {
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

  it('deduplicates unchanged repeated reads (-90%+), emits compact unified diff on small edits (<40%), resets on clearConversationReadLedger, and has ZERO effect when geminiContextMode=false', async () => {
    dir = await initTempRuntime('gf-az-p3-read-');
    const projectPath = path.join(dir, 'read-proj');
    await fs.mkdir(projectPath, { recursive: true });
    const filePath = path.join(projectPath, 'service.ts');
    const originalLines = Array.from({ length: 140 }, (_, i) => `export const value_${i + 1} = 'service-implementation-line-${i + 1}';`);
    const originalText = originalLines.join('\n') + '\n';
    await fs.writeFile(filePath, originalText, 'utf8');

    const { base, headers } = await startPairedBridge(dir, SLOT_A, 'pro');
    const cfg = getConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'workspace', path: dir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, browse: true },
      ui: { ...cfg.ui, geminiContextMode: true, secretsShield: true }
    });
    const project = await addProject(projectPath);
    const convId = randomUUID().replace(/-/g, '').slice(0, 16);
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Read Ledger' });
    await assignSessionProject(session.id, project.id);

    const ctx: ToolContext = {
      roots: [{ name: 'workspace', path: dir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true },
      readOnly: false,
      agentTools: false,
      sessionTools: true
    };
    endpoint = await startMcpServer(() => ctx);
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
    const prime = await mintGeminiPrime(base, headers, session.id, convId, 42);

    // 1. First read -> full content
    const r1 = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'read-1',
      surface: 'core',
      name: 'read',
      arguments: { paths: ['/workspace/read-proj/service.ts'] }
    }, headers);
    expect(r1.status).toBe(200);
    const text1 = r1.body.content[0].text as string;
    expect(text1).toContain('value_1');
    expect(text1).toContain('value_140');
    expect(conversationReadLedger.stats().conversations).toBe(1);

    // 2. Second unchanged read -> compact receipt (-90%+ chars!)
    const r2 = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'read-2',
      surface: 'core',
      name: 'read',
      arguments: { paths: ['/workspace/read-proj/service.ts'] }
    }, headers);
    expect(r2.status).toBe(200);
    const text2 = r2.body.content[0].text as string;
    expect(text2).toContain('unchanged');
    expect(text2).toContain('sha256:');
    expect(text2.length).toBeLessThan(text1.length * 0.1);

    // 3. Small edit (1 line changed) -> compact unified diff (<40% of full size)
    const editedLines = [...originalLines];
    editedLines[70] = "export const value_71 = 'UPDATED_SMALL_DELTA_LINE';";
    await fs.writeFile(filePath, editedLines.join('\n') + '\n', 'utf8');

    const r3 = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'read-3',
      surface: 'core',
      name: 'read',
      arguments: { paths: ['/workspace/read-proj/service.ts'] }
    }, headers);
    expect(r3.status).toBe(200);
    const text3 = r3.body.content[0].text as string;
    expect(text3).toContain('@@ ');
    expect(text3).toContain("-export const value_71 = 'service-implementation-line-71';");
    expect(text3).toContain("+export const value_71 = 'UPDATED_SMALL_DELTA_LINE';");
    expect(text3.length).toBeLessThan(originalText.length * 0.4);

    // 4. Clearing ledger (as invoked on compaction/rebind) restores full read verbatim
    clearConversationReadLedger(convId);
    expect(conversationReadLedger.stats().conversations).toBe(0);
    const r4 = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'read-4',
      surface: 'core',
      name: 'read',
      arguments: { paths: ['/workspace/read-proj/service.ts'] }
    }, headers);
    expect(r4.status).toBe(200);
    const text4 = r4.body.content[0].text as string;
    expect(text4).toContain('value_1');
    expect(text4).toContain('UPDATED_SMALL_DELTA_LINE');
    expect(text4).toContain('value_140');

    // 5. geminiContextMode: false -> ZERO dedup effect!
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, geminiContextMode: false } });
    const r5 = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
      ...prime.authority,
      callId: 'read-5-off',
      surface: 'core',
      name: 'read',
      arguments: { paths: ['/workspace/read-proj/service.ts'] }
    }, headers);
    expect(r5.status).toBe(200);
    const text5 = r5.body.content[0].text as string;
    expect(text5).not.toContain('unchanged (lines');
    expect(text5).toContain('value_1');
    expect(text5).toContain('value_140');
  });
});

// ============================================================================
// Pillar 4 — local-handoff.ts 11-Element Fidelity, Tier Scaling & Determinism
// ============================================================================

describe('Pillar 4: local-handoff.ts 11-element fidelity, tier budget scaling & determinism', () => {
  let dir: string | null = null;

  afterEach(async () => {
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('preserves all 11 handoff elements across 40 follow-ups & 200 read calls, scales Pro/Ultra budget to 24k vs unknown 12k, and is byte-identical deterministic', async () => {
    dir = await initTempRuntime('gf-az-p4-handoff-');
    const projectPath = path.join(dir, 'handoff-repo');
    await fs.mkdir(projectPath, { recursive: true });
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'repo', path: dir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, edit: true, command: true },
      multiAgent: { ...getConfig().multiAgent, enabled: true }
    });
    const project = await addProject(projectPath);

    const convId = randomUUID().replace(/-/g, '').slice(0, 16);
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Omega Handoff Fidelity' });
    await assignSessionProject(session.id, project.id);

    // 1. Unknown/unverified slot budget (~12k ceiling) vs verified Pro slot (~24k ceiling)
    const unverifiedBudget = await resolveGeminiLocalBriefBudget(session.id);
    const proSlot = await enrollGeminiSlot(dir, SLOT_A, 'pro', true);
    await setSessionGeminiSlot(session.id, convId, proSlot.slotId);
    const proBudget = await resolveGeminiLocalBriefBudget(session.id, { targetGeminiSlotId: proSlot.slotId });
    expect(proBudget - unverifiedBudget).toBeGreaterThanOrEqual(GEMINI_PAID_LOCAL_HANDOFF_CHARS - 12_000 - 10);
    expect(proBudget).toBeGreaterThan(16_000);
    expect(unverifiedBudget).toBeLessThanOrEqual(12_000);

    let t = Date.now() - 100_000;
    // Original goal with standing constraints
    const goalText = [
      'Implement Project Absolute Zero across bridge and goal subsystems.',
      '- NEVER touch existing Chat On Steroids AppData or ports.',
      '- Always keep strict TypeScript checks passing with zero errors.'
    ].join('\n');
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'user_message',
      messageId: 'u-0',
      message: { text: goalText, chars: goalText.length, truncated: false }
    });

    // 40 follow-up user messages (constraints from u-0 must still survive!)
    for (let i = 1; i <= 40; i++) {
      const msg = `Follow-up checkpoint #${i}: refine module part ${i}.`;
      await appendEvent(session.id, {
        time: t++,
        source: 'extension',
        kind: 'user_message',
        messageId: `u-${i}`,
        message: { text: msg, chars: msg.length, truncated: false }
      });
    }

    // Saved plan
    await updateSessionPlan(session.id, convId, {
      explanation: 'Executing Phase 3',
      plan: [
        { step: 'Fix P2-04 worker finish bug', status: 'completed' },
        { step: 'Wire compaction safety barriers', status: 'in_progress' },
        { step: 'Run full verification suite', status: 'pending' }
      ]
    }, t++);

    // Verification receipts BEFORE 200 read calls (must survive the 200 reads!)
    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall(convId, {
        callId: 'tc-verify-tsc',
        tool: 'exec_command',
        outcome: 'ok',
        summary: { kind: 'run', tone: 'good', title: 'Ran tsc --noEmit -p tsconfig.json', detail: '0 errors', metric: 'exit 0' }
      })
    });
    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall(convId, {
        callId: 'tc-verify-vitest',
        tool: 'exec_command',
        outcome: 'ok',
        summary: { kind: 'run', tone: 'good', title: 'Ran vitest run test/gf-absolute-zero-authority.test.ts', detail: '18 passed', metric: 'exit 0' }
      })
    });

    // File edits
    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall(convId, {
        callId: 'tc-edit-bridge',
        tool: 'apply_patch',
        outcome: 'ok',
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/main/bridge.ts' },
        changes: [{ path: 'src/main/bridge.ts', added: 42, removed: 4, approximate: false }]
      })
    });

    // 200 read calls (pushes older ordinary tool calls out, but verification receipts & key read files survive!)
    for (let i = 1; i <= 200; i++) {
      const target = i === 200 ? 'src/main/session/compaction-advisor.ts' : `src/main/read-file-${i}.ts`;
      await appendEvent(session.id, {
        time: t++,
        source: 'mcp',
        kind: 'tool_call',
        call: makeToolCall(convId, {
          callId: `tc-read-${i}`,
          tool: 'read',
          outcome: 'ok',
          summary: { kind: 'read', tone: 'good', title: `Read ${target}` }
        })
      });
    }

    // Unresolved failure + chat_error
    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall(convId, {
        callId: 'tc-fail-lint',
        tool: 'exec_command',
        outcome: 'process_exit_nonzero',
        summary: { kind: 'run', tone: 'bad', title: 'Command failed eslint src/main/goal.ts', detail: '1 unresolved lint error' }
      })
    });
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'chat_error',
      reason: 'gemini_quota_exhausted',
      message: { text: 'Gemini Ultra rate limit reached on current slot.', chars: 48, truncated: false }
    });

    // Assistant conclusion with decisions & rejected approaches
    const conclusion = [
      'Decided to use bounded Myers O(ND) diff for ConversationReadLedger instead of naive LCS.',
      'Rejected automatic AGY offload without explicit opt-in privacy toggle.',
      'Ready to finish remaining verification steps after resume.'
    ].join('\n');
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-final-1',
      final: true,
      message: { text: conclusion, chars: conclusion.length, truncated: false }
    });

    // Sleeping revivable worker with task + last result
    const spawned = spawnAgents({
      caller: { conversationId: convId, provider: 'gemini' },
      workers: [{ label: 'Auditor', task: 'Audit compaction safety barriers across bridge.ts', provider: 'gemini', model: 'neon', reasoning_effort: 'high' }]
    });
    const workerConv = randomUUID().replace(/-/g, '').slice(0, 16);
    expect(bindConversation(spawned.created[0]!.id, workerConv, spawned.runId)).toBe(true);
    finishAgent({ conversationId: workerConv }, 'Verified all 6 barriers pass locally.');

    const brief1 = await buildLocalHistoryBrief(session.id, {
      reason: 'quota_failover',
      includeGitStatus: false,
      targetGeminiSlotId: proSlot.slotId
    });
    const brief2 = await buildLocalHistoryBrief(session.id, {
      reason: 'quota_failover',
      includeGitStatus: false,
      targetGeminiSlotId: proSlot.slotId
    });

    // Determinism: exact byte-identical output!
    expect(brief1.text).toBe(brief2.text);

    // Verify all 11 fidelity elements are present!
    expect(brief1.text).toContain(`Project: ${project.id}`);
    expect(brief1.text).toContain('## Standing constraints');
    expect(brief1.text).toContain('NEVER touch existing Chat On Steroids AppData or ports.');
    expect(brief1.text).toContain('Always keep strict TypeScript checks passing with zero errors.');
    expect(brief1.text).toContain('## Plan progress');
    expect(brief1.text).toContain('Wire compaction safety barriers');
    expect(brief1.text).toContain('## Files changed (successful edits)');
    expect(brief1.text).toContain('src/main/bridge.ts (+42 −4)');
    expect(brief1.text).toContain('## Key files read');
    expect(brief1.text).toContain('src/main/session/compaction-advisor.ts');
    expect(brief1.text).toContain('## Verification receipts');
    expect(brief1.text).toContain('tsc --noEmit -p tsconfig.json');
    expect(brief1.text).toContain('vitest run test/gf-absolute-zero-authority.test.ts');
    expect(brief1.text).toContain('## Unresolved failures & risks');
    expect(brief1.text).toContain('eslint src/main/goal.ts');
    expect(brief1.text).toContain('Gemini Ultra rate limit reached on current slot.');
    expect(brief1.text).toContain('## Decisions & rejected approaches');
    expect(brief1.text).toContain('Decided to use bounded Myers O(ND) diff');
    expect(brief1.text).toContain('Rejected automatic AGY offload');
    expect(brief1.text).toContain('## Sub-agent activity');
    expect(brief1.text).toContain('Sleeping worker');
    expect(brief1.text).toContain('Audit compaction safety barriers');
    expect(brief1.text).toContain('Verified all 6 barriers pass locally.');
  });
});

// ============================================================================
// Pillar 5 — compaction-advisor.ts, Bridge 6 Barriers & Default 2s Wake Coalescing
// ============================================================================

describe('Pillar 5: compaction-advisor.ts, Bridge 6 safety barriers & default sibling wake coalescing', () => {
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

  it('evaluates all 4 replay policies strictly on local_estimated_replay basis and checks all 6 safety barriers individually', () => {
    const replay = evaluateCompactionReplayPolicies({
      totalTurns: 60,
      initialTokens: 15_000,
      avgDeltaPerTurn: 9_000,
      briefTokens: 4_000,
      bootstrapTokens: 3_000,
      fixedThreshold: 400_000,
      adaptiveSoftThreshold: 120_000,
      phaseBoundaryTurns: [15, 30, 45]
    });
    expect(replay.basis).toBe(COMPACTION_TOKEN_BASIS);
    expect(replay.policies).toHaveLength(4);
    for (const row of replay.policies) {
      expect(row.basis).toBe('local_estimated_replay');
    }
    expect(replay.byPolicy.adaptive.cumulativeReplayTokensEst).toBeLessThan(replay.byPolicy.continuous.cumulativeReplayTokensEst);
    expect(replay.byPolicy.adaptive.cumulativeReplayTokensEst).toBeLessThan(replay.byPolicy.fixed.cumulativeReplayTokensEst);
    expect(replay.byPolicy.adaptive.savingsVsContinuousRatio).toBeGreaterThan(0.4);
    expect(replay.byPolicy.adaptive.savingsVsFixedRatio).toBeGreaterThan(0.15);
    expect(replay.rationale).toContain('local_estimated_replay');

    const cleanState: CompactionSafetyState = {
      runningToolCalls: 0,
      pendingGeminiBridgeCalls: 0,
      approvalCardWaiting: false,
      pendingUserActionRequest: false,
      hasOfferableAgentMessages: false,
      hasWakingWorkerIntent: false,
      goalDraftBusy: false,
      reviewInFlight: false,
      continuationInFlight: false,
      navigationOrAuthorityTransition: false
    };
    expect(checkCompactionSafetyBarriers(cleanState).safeToAutoCompact).toBe(true);

    const advisory = adviseSessionCompaction({
      safety: cleanState,
      currentContextTokens: 160_000,
      atPhaseBoundary: true
    });
    expect(advisory.basis).toBe('local_estimated_replay');
    expect(advisory.safeToAutoCompact).toBe(true);
    expect(advisory.shouldRecommendCompact).toBe(true);
    expect(advisory.estimatedLocalSavingsPct).toBeGreaterThan(50);

    const barrierCases: Array<{ name: keyof ReturnType<typeof checkCompactionSafetyBarriers>['barriers']; patch: Partial<CompactionSafetyState> }> = [
      { name: 'noRunningTools', patch: { runningToolCalls: 1 } },
      { name: 'noPendingGeminiBridgeCalls', patch: { pendingGeminiBridgeCalls: 1 } },
      { name: 'noPendingApprovalCard', patch: { approvalCardWaiting: true } },
      { name: 'noPendingUserActionRequest', patch: { pendingUserActionRequest: true } },
      { name: 'noUnconfirmedWorkerHandoff', patch: { hasOfferableAgentMessages: true } },
      { name: 'noActiveTransition', patch: { goalDraftBusy: true } }
    ];
    for (const testCase of barrierCases) {
      const res = checkCompactionSafetyBarriers({ ...cleanState, ...testCase.patch });
      expect(res.safeToAutoCompact, testCase.name).toBe(false);
      expect(res.barriers[testCase.name], testCase.name).toBe(false);
      expect(res.blockingReasons.some(r => r.startsWith(`${testCase.name}:`))).toBe(true);
    }
  });

  it('enforces all 6 compaction safety barriers live in Bridge before automatic Gemini compaction', async () => {
    dir = await initTempRuntime('gf-az-p5-barriers-');
    const { base, headers } = await startPairedBridge(dir, SLOT_A, 'pro');
    await saveConfig({
      ...getConfig(),
      compaction: { ...getConfig().compaction, auto: true },
      multiAgent: { ...getConfig().multiAgent, enabled: true }
    });
    const convId = randomUUID().replace(/-/g, '').slice(0, 16);
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Barrier Check' });
    await setSessionGeminiSlot(session.id, convId, SLOT_A);

    // Baseline clean -> all 6 barriers pass
    const cleanEval = await evaluateGeminiCompactionSafety(session.id, convId);
    expect(cleanEval.safeToAutoCompact).toBe(true);

    // 1. noRunningTools
    await trackInFlight(
      {
        startedAt: Date.now(),
        transportKey: null,
        agent: null,
        caller: { transportKey: null, requestId: 'req-running-1', conversationId: convId, sessionId: session.id },
        outcome: null,
        evidence: emptyEvidence()
      },
      async () => {
        const evalTools = await evaluateGeminiCompactionSafety(session.id, convId);
        expect(evalTools.safeToAutoCompact).toBe(false);
        expect(evalTools.barriers.noRunningTools).toBe(false);
      }
    );

    // 2. noPendingGeminiBridgeCalls (live in-flight /mcp-bridge/call)
    let releaseCall!: () => void;
    let enteredCall!: () => void;
    const callEntered = new Promise<void>(r => { enteredCall = r; });
    const callGate = new Promise<void>(r => { releaseCall = r; });
    const stubServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown };
        enteredCall();
        void callGate.then(() => {
          const payload = JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? '1', result: { content: [{ type: 'text', text: 'ok' }] } });
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), connection: 'close' });
          res.end(payload);
        });
      });
    });
    await new Promise<void>(resolve => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = (stubServer.address() as { port: number }).port;
    publishBridgeMcpEndpoint({
      core: `http://127.0.0.1:${stubPort}/mcp/core/core-token`,
      desktop: `http://127.0.0.1:${stubPort}/mcp/desktop/desktop-token`,
      plugins: `http://127.0.0.1:${stubPort}/mcp/plugins/plugins-token`
    });
    try {
      const prime = await mintGeminiPrime(base, headers, session.id, convId, 51);
      const inFlightReq = httpJson(`${base}/mcp-bridge/call`, 'POST', {
        ...prime.authority,
        callId: 'barrier-inflight-1',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/repo/a.ts'] }
      }, headers);
      await callEntered;
      expect(hasPendingGeminiBridgeCalls(convId)).toBe(true);
      const evalBridge = await evaluateGeminiCompactionSafety(session.id, convId);
      expect(evalBridge.safeToAutoCompact).toBe(false);
      expect(evalBridge.barriers.noPendingGeminiBridgeCalls).toBe(false);
      releaseCall();
      await inFlightReq;
      expect(hasPendingGeminiBridgeCalls(convId)).toBe(false);
    } finally {
      publishBridgeMcpEndpoint(null);
      stubServer.closeAllConnections?.();
      await new Promise<void>(resolve => stubServer.close(() => resolve()));
    }

    // 3. noPendingApprovalCard
    const approvalEv = await httpJson(`${base}/activity?conversationId=${convId}&approval=1`, 'GET', undefined, headers);
    expect(approvalEv.status).toBe(200);
    const evalApproval = await evaluateGeminiCompactionSafety(session.id, convId);
    expect(evalApproval.safeToAutoCompact).toBe(false);
    expect(evalApproval.barriers.noPendingApprovalCard).toBe(false);
    // Clear approval wait by reporting approval=0
    await httpJson(`${base}/activity?conversationId=${convId}&approval=0`, 'GET', undefined, headers);

    // 4. noPendingUserActionRequest
    await fileUserRequest(session.id, {
      purpose: 'Confirm deployment',
      folder: '/repo',
      remote: false,
      command: 'echo ok',
      expected: [],
      conversationId: convId
    });
    const evalUserReq = await evaluateGeminiCompactionSafety(session.id, convId);
    expect(evalUserReq.safeToAutoCompact).toBe(false);
    expect(evalUserReq.barriers.noPendingUserActionRequest).toBe(false);

    // Automatic /compact MUST refuse with 409 compaction_safety_barrier while barrier is active!
    const blockedAutoCompact = await httpJson(`${base}/compact`, 'POST', {
      conversationId: convId,
      ticket: true,
      automatic: true
    }, headers);
    expect(blockedAutoCompact.status).toBe(409);
    expect(blockedAutoCompact.body.error).toBe('compaction_safety_barrier');

    // 5. noUnconfirmedWorkerHandoff (fresh session with unacked finished worker message)
    const convWorker = randomUUID().replace(/-/g, '').slice(0, 16);
    const sessWorker = await createSession({ conversationId: convWorker, provider: 'gemini', title: 'Worker Handoff Barrier' });
    const spawned = spawnAgents({
      caller: { conversationId: convWorker, provider: 'gemini' },
      workers: [{ label: 'W-Handoff', task: 'Do task' }]
    });
    const wConv = randomUUID().replace(/-/g, '').slice(0, 16);
    bindConversation(spawned.created[0]!.id, wConv, spawned.runId);
    finishAgent({ conversationId: wConv }, 'Unacknowledged worker result');
    const evalHandoff = await evaluateGeminiCompactionSafety(sessWorker.id, convWorker);
    expect(evalHandoff.safeToAutoCompact).toBe(false);
    expect(evalHandoff.barriers.noUnconfirmedWorkerHandoff).toBe(false);

    // 6. noActiveTransition (pending goal draft busy)
    const convDraft = randomUUID().replace(/-/g, '').slice(0, 16);
    const sessDraft = await createSession({ conversationId: convDraft, provider: 'gemini', title: 'Transition Barrier' });
    startGoalDraft({ conversationId: convDraft, sessionId: sessDraft.id, turnId: 't-busy', clientId: 'c1', deferStart: true });
    const evalTransition = await evaluateGeminiCompactionSafety(sessDraft.id, convDraft);
    expect(evalTransition.safeToAutoCompact).toBe(false);
    expect(evalTransition.barriers.noActiveTransition).toBe(false);
  });

  it('coalesces sibling worker finishes under waitForSubAgents=false with a 2s window and 0ms delay for single/final workers', async () => {
    dir = await initTempRuntime('gf-az-p5-wake-');
    onSwarmPersistNow((snapshot) => writeDurableNow('swarm', snapshot));
    const { base, headers } = await startPairedBridge(dir, SLOT_A, 'pro');
    await saveConfig({
      ...getConfig(),
      multiAgent: { ...getConfig().multiAgent, enabled: true, maxWorkers: 6, waitForSubAgents: false }
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: false });
    try {
      // 1. Single-worker swarm: 0ms immediate wake!
      const primeSingleConv = randomUUID().replace(/-/g, '').slice(0, 16);
      const sessSingle = await createSession({ conversationId: primeSingleConv, provider: 'gemini', title: 'Single Worker Prime' });
      await mintGeminiPrime(base, headers, sessSingle.id, primeSingleConv, 61);
      const singleSpawn = spawnAgents({
        caller: { conversationId: primeSingleConv, provider: 'gemini' },
        workers: [{ label: 'Solo', task: 'Solo task' }]
      });
      const soloConv = randomUUID().replace(/-/g, '').slice(0, 16);
      bindConversation(singleSpawn.created[0]!.id, soloConv, singleSpawn.runId);
      const beforeSolo = getPrimeWakeStatsForTest();
      finishAgent({ conversationId: soloConv }, 'Solo done');
      expect(getPrimeWakeStatsForTest()).toEqual({
        fired: beforeSolo.fired + 1,
        coalesced: beforeSolo.coalesced,
        pendingPrimes: 0
      });

      // 2. Two-worker swarm: W1 enters 2s window, W2 finishes -> 0ms combined wake (2 -> 1)!
      const primePairConv = randomUUID().replace(/-/g, '').slice(0, 16);
      const sessPair = await createSession({ conversationId: primePairConv, provider: 'gemini', title: 'Pair Worker Prime' });
      await mintGeminiPrime(base, headers, sessPair.id, primePairConv, 62);
      const pairSpawn = spawnAgents({
        caller: { conversationId: primePairConv, provider: 'gemini' },
        workers: [{ label: 'P1', task: 'Task 1' }, { label: 'P2', task: 'Task 2' }]
      });
      const p1Conv = randomUUID().replace(/-/g, '').slice(0, 16);
      const p2Conv = randomUUID().replace(/-/g, '').slice(0, 16);
      bindConversation(pairSpawn.created[0]!.id, p1Conv, pairSpawn.runId);
      bindConversation(pairSpawn.created[1]!.id, p2Conv, pairSpawn.runId);

      const beforePair = getPrimeWakeStatsForTest();
      finishAgent({ conversationId: p1Conv }, 'P1 done');
      expect(getPrimeWakeStatsForTest()).toEqual({
        fired: beforePair.fired,
        coalesced: beforePair.coalesced + 1,
        pendingPrimes: 1
      });
      // Finishing final sibling P2 immediately fires with 0ms delay!
      finishAgent({ conversationId: p2Conv }, 'P2 done');
      expect(getPrimeWakeStatsForTest()).toEqual({
        fired: beforePair.fired + 1,
        coalesced: beforePair.coalesced + 1,
        pendingPrimes: 0
      });

      // 3. Two-worker swarm where W2 keeps running past 2_000ms -> timer fires cleanly at 2s!
      const primeTimerConv = randomUUID().replace(/-/g, '').slice(0, 16);
      const sessTimer = await createSession({ conversationId: primeTimerConv, provider: 'gemini', title: 'Timer Worker Prime' });
      await mintGeminiPrime(base, headers, sessTimer.id, primeTimerConv, 63);
      const timerSpawn = spawnAgents({
        caller: { conversationId: primeTimerConv, provider: 'gemini' },
        workers: [{ label: 'T1', task: 'Fast task' }, { label: 'T2', task: 'Long task' }]
      });
      const t1Conv = randomUUID().replace(/-/g, '').slice(0, 16);
      const t2Conv = randomUUID().replace(/-/g, '').slice(0, 16);
      bindConversation(timerSpawn.created[0]!.id, t1Conv, timerSpawn.runId);
      bindConversation(timerSpawn.created[1]!.id, t2Conv, timerSpawn.runId);

      const beforeTimer = getPrimeWakeStatsForTest();
      finishAgent({ conversationId: t1Conv }, 'T1 done');
      expect(getPrimeWakeStatsForTest().fired).toBe(beforeTimer.fired);
      expect(getPrimeWakeStatsForTest().pendingPrimes).toBe(1);
      await vi.advanceTimersByTimeAsync(2_050);
      expect(getPrimeWakeStatsForTest().fired).toBe(beforeTimer.fired + 1);
      expect(getPrimeWakeStatsForTest().pendingPrimes).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ============================================================================
// Pillar 6 — goal.ts + goal-reviewer.ts + prompt.ts
// ============================================================================

describe('Pillar 6: goal.ts (evidence packet, pre-LLM short-circuit, 5h/weekly quota fence) + prompt.ts + goal-reviewer.ts', () => {
  let dir: string | null = null;
  const originalFetch = globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('Goal Judge structured evidence packet slashes >80 KB raw history to < 20 KB while preserving goal, constraints, update_plan & receipts', async () => {
    dir = await initTempRuntime('gf-az-p6-packet-');
    await setSecret('openRouterApiKey', 'test-or-key');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'api', model: 'test/model' }
    });

    const convId = 'g6-packet-conv';
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Large Goal Session' });
    let t = Date.now() - 60_000;

    const goalPrompt = [
      'Implement full Project Absolute Zero Goal Judge evidence packet.',
      '- NEVER drop pinned user constraints.',
      '- Always verify with vitest before claiming done.'
    ].join('\n');
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'user_message',
      messageId: 'u-goal-0',
      message: { text: goalPrompt, chars: goalPrompt.length, truncated: false }
    });

    // Generate > 80 KB of raw multi-turn prose
    for (let i = 1; i <= 10; i++) {
      const assistantProse = `Turn ${i} progress: ` + `detailed exploration prose block ${i} `.repeat(240);
      await appendEvent(session.id, {
        time: t++,
        source: 'extension',
        kind: 'assistant_message',
        messageId: `a-goal-${i}`,
        final: true,
        message: { text: assistantProse, chars: assistantProse.length, truncated: false }
      });
      const userFollowup = `Follow-up ${i}: continue to step ${i + 1}.`;
      await appendEvent(session.id, {
        time: t++,
        source: 'extension',
        kind: 'user_message',
        messageId: `u-goal-${i}`,
        message: { text: userFollowup, chars: userFollowup.length, truncated: false }
      });
    }

    await updateSessionPlan(session.id, convId, {
      explanation: 'Tracking Goal Judge packet',
      plan: [
        { step: 'Build local-intelligence packetizer', status: 'completed' },
        { step: 'Wire into goal.ts run()', status: 'in_progress' }
      ]
    }, t++);

    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall(convId, {
        callId: 'tc-goal-verify',
        tool: 'exec_command',
        outcome: 'ok',
        summary: { kind: 'run', tone: 'good', title: 'Ran vitest run test/goal.test.ts', detail: '178 passed', metric: 'exit 0' }
      })
    });

    const rawMessages = await conversationMessages(session.id);
    const rawChars = rawMessages.reduce((sum, m) => sum + m.content.length, 0);
    expect(rawChars).toBeGreaterThan(80_000);

    const ctxResult = await buildGoalJudgeContextForSession(session.id, convId, rawMessages);
    expect(ctxResult.usedPacket).toBe(true);
    expect(ctxResult.packet).not.toBeNull();
    expect(ctxResult.packet!.packetChars).toBeLessThan(20_000);
    expect(ctxResult.packet!.text).toContain('Implement full Project Absolute Zero Goal Judge evidence packet.');
    expect(ctxResult.packet!.text).toContain('NEVER drop pinned user constraints.');
    expect(ctxResult.packet!.text).toContain('Build local-intelligence packetizer');
    expect(ctxResult.packet!.text).toContain('Wire into goal.ts run()');
    expect(ctxResult.packet!.text).toContain('vitest run test/goal.test.ts');

    // End-to-end startGoalDraft sends the compact packet (< 22 KB) to the Goal Judge API
    let capturedBody = '';
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      capturedBody = String(init.body);
      return Response.json({
        choices: [{ message: { content: '{"action":"continue","reply":"Finish wiring goal.ts and run tests."}' } }]
      });
    }) as never;

    await setGoalSwitchNow(convId, 'goal', true, true);
    startGoalDraft({ conversationId: convId, sessionId: session.id, turnId: 't-packet-1', clientId: 'c1' });
    await vi.waitFor(() => expect(goalViewFor(convId, 'c1')?.stage).toBe('ready'), { timeout: 3_000 });
    expect(capturedBody.length).toBeLessThan(24_000);
    expect(capturedBody).toContain('NEVER drop pinned user constraints.');
    expect(capturedBody).toContain('vitest run test/goal.test.ts');
  });

  it('pre-LLM repeat short-circuit prevents wasted Goal Judge LLM calls on repeated 0-tool replies, while keeping templates [[COS_GOAL:...]] intact', async () => {
    dir = await initTempRuntime('gf-az-p6-shortcircuit-');
    await setSecret('openRouterApiKey', 'test-or-key');
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'api', model: 'test/model' }
    });

    const convId = 'g6-repeat-conv';
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Repeat Short-Circuit' });
    let t = 1_000;
    const addMsg = (kind: 'user_message' | 'assistant_message', text: string, idx: number) =>
      appendEvent(session.id, {
        time: t++,
        source: 'extension',
        ...(kind === 'assistant_message' ? { kind, messageId: `a-${idx}`, final: true as const } : { kind, messageId: `u-${idx}` }),
        message: { text, chars: text.length, truncated: false }
      });

    await addMsg('user_message', 'Create report.md and verify it.', 0);
    await addMsg('assistant_message', 'All done and verified.', 1);
    await addMsg('user_message', 'Please double-check.', 2);
    await addMsg('assistant_message', 'All done and verified!', 3);
    await addMsg('user_message', 'Are you sure?', 4);
    await addMsg('assistant_message', 'All done and verified.', 5);

    const fetchSpy = vi.fn(async () => Response.json({
      choices: [{ message: { content: '{"action":"continue","reply":"Should never be called"}' } }]
    }));
    globalThis.fetch = fetchSpy as never;

    await setGoalSwitchNow(convId, 'goal', true, true);
    startGoalDraft({ conversationId: convId, sessionId: session.id, turnId: 't-rep-1', clientId: 'c1' });
    await vi.waitFor(() => expect(goalViewFor(convId, 'c1')?.stage).toBe('no-reply'), { timeout: 3_000 });

    // ZERO wasted Goal Judge LLM calls!
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(goalSwitchFor(convId).enabled).toBe(false);

    // Templates backend still preserves exact [[COS_GOAL:COMPLETE]] / [[COS_GOAL:CONTINUE]] tokens
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'templates' }
    });
    const tplConv = 'g6-tpl-conv';
    const tplSess = await createSession({ conversationId: tplConv, provider: 'gemini', title: 'Templates Protocol' });
    await appendEvent(tplSess.id, { time: 1, source: 'extension', kind: 'user_message', messageId: 'tu-1', message: { text: 'Work.', chars: 5, truncated: false } });
    await appendEvent(tplSess.id, { time: 2, source: 'extension', kind: 'assistant_message', messageId: 'ta-1', final: true, message: { text: 'Step 1 done.\n[[COS_GOAL:CONTINUE]]', chars: 33, truncated: false } });
    await setGoalSwitchNow(tplConv, 'goal', true, true);
    startGoalDraft({ conversationId: tplConv, sessionId: tplSess.id, turnId: 't-tpl-1', clientId: 'c1' });
    await vi.waitFor(() => expect(goalViewFor(tplConv, 'c1')?.stage).toBe('ready'), { timeout: 3_000 });
    expect(goalViewFor(tplConv, 'c1')?.reply).toContain('[[COS_GOAL:');
  });

  it('evaluates BOTH 5h and weekly >= 80% Gemini quota pressure and strictly honors ui.goalAgyHighQuotaOffload opt-in fence', async () => {
    dir = await initTempRuntime('gf-az-p6-quota-');
    const slotA = await enrollGeminiSlot(dir, SLOT_A, 'pro', true);
    const slotB = await enrollGeminiSlot(dir, SLOT_B, 'pro', false);
    const now = Date.now();

    // Slot A: 5h is LOW (15%), weekly is HIGH (84%)!
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now,
        windows: [
          { kind: 'five_hour', usedPercent: 15, resetAt: now + 3_600_000, resetLabel: 'in 1h' },
          { kind: 'weekly', usedPercent: 84, resetAt: now + 86_400_000, resetLabel: 'in 1d' }
        ]
      },
      { slotId: slotA.slotId, accountLabel: 'Pro A', tier: 'pro' }
    );

    const convA = 'g6-quota-a';
    const sessA = await createSession({ conversationId: convA, provider: 'gemini', title: 'Quota A' });
    await setSessionGeminiSlot(sessA.id, convA, slotA.slotId);
    const convB = 'g6-quota-b';
    const sessB = await createSession({ conversationId: convB, provider: 'gemini', title: 'Quota B' });
    await setSessionGeminiSlot(sessB.id, convB, slotB.slotId);

    const pressureA = activeGeminiQuotaPressure(await getSession(sessA.id), now + 1_000);
    expect(pressureA).toMatchObject({
      slotId: slotA.slotId,
      fiveHourUsedPercent: 15,
      weeklyUsedPercent: 84,
      maxUsedPercent: 84,
      high: true,
      critical: false
    });
    expect(activeGeminiFiveHourUsedPercent(await getSession(sessA.id), now + 1_000)).toBe(15);
    // Slot B stays isolated (null)
    expect(activeGeminiQuotaPressure(await getSession(sessB.id), now + 1_000)).toBeNull();

    // Seed short conversation on sessA
    await appendEvent(sessA.id, { time: now, source: 'extension', kind: 'user_message', messageId: 'qa-u1', message: { text: 'Implement X', chars: 11, truncated: false } });
    await appendEvent(sessA.id, { time: now + 1, source: 'extension', kind: 'assistant_message', messageId: 'qa-a1', final: true, message: { text: 'Started X', chars: 9, truncated: false } });
    await setGoalSwitchNow(convA, 'goal', true, true);

    // 1. Privacy fence OFF by default (goalAgyHighQuotaOffload !== true): ZERO AGY calls even when agyEnabled=true!
    await saveConfig({
      ...getConfig(),
      goal: { ...getConfig().goal, enabled: true, mode: 'goal', backend: 'chatgpt' },
      ui: { ...getConfig().ui, agyEnabled: true, goalTemporaryProvider: 'prime', goalAgyHighQuotaOffload: false }
    });
    agyMocks.admitAgyTurn.mockClear();
    browserDecisionMock.requestBrowserDecision.mockClear();
    startGoalDraft({ conversationId: convA, sessionId: sessA.id, turnId: 't-fence-off', clientId: 'c1' });
    await vi.waitFor(() => expect(goalViewFor(convA, 'c1')?.stage).toBe('ready'), { timeout: 3_000 });
    expect(agyMocks.admitAgyTurn).not.toHaveBeenCalled();
    expect(browserDecisionMock.requestBrowserDecision).toHaveBeenCalledTimes(1);

    // 2. Privacy fence explicitly opted IN (goalAgyHighQuotaOffload: true): weekly 84% triggers AGY offload!
    await saveConfig({
      ...getConfig(),
      ui: { ...getConfig().ui, agyEnabled: true, goalTemporaryProvider: 'prime', goalAgyHighQuotaOffload: true }
    });
    agyMocks.admitAgyTurn.mockClear();
    browserDecisionMock.requestBrowserDecision.mockClear();
    startGoalDraft({ conversationId: convA, sessionId: sessA.id, turnId: 't-fence-on', clientId: 'c1' });
    await vi.waitFor(() => expect(goalViewFor(convA, 'c1')?.stage).toBe('ready'), { timeout: 3_000 });
    expect(agyMocks.admitAgyTurn).toHaveBeenCalledTimes(1);
    expect(browserDecisionMock.requestBrowserDecision).not.toHaveBeenCalled();
  });

  it('prompt.ts follow-up directive deduplication persists durably across app restart', async () => {
    dir = await initTempRuntime('gf-az-p6-prompt-');
    await saveConfig({
      ...getConfig(),
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, edit: true, command: true },
      ui: { ...getConfig().ui, projectLock: true, dualBrainVerify: true }
    });
    const convId = 'g6-prompt-dedup';
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Prompt Dedup' });

    const opening = await prepareSessionPrompt('Start feature work', {
      id: 'in-open-1',
      sessionId: session.id,
      conversationId: convId,
      provider: 'gemini'
    });
    expect(opening).toContain(PROJECT_LOCK_PROMPT_NOTE);
    expect(commitDeliveredFollowupDirective('in-open-1', session.id, convId, opening)).toBe(true);

    // Flush to disk and simulate cold process restart (wipe in-memory cache ONLY, keep durable file!)
    await flushDurable();
    resetFollowupDirectiveCacheForTest({ clearDurable: false });

    const followupAfterRestart = await prepareSkillFollowup(
      'Now run the tests',
      'Now run the tests',
      undefined,
      {
        id: 'in-follow-2',
        sessionId: session.id,
        conversationId: convId,
        provider: 'gemini'
      }
    );
    expect(followupAfterRestart).toBe('Now run the tests');
    expect(followupAfterRestart).not.toContain(PROJECT_LOCK_PROMPT_NOTE);
  });

  it('goal-reviewer.ts skips optional AI step review at >= 90% critical quota (5h or weekly) and wakes immediately via event-driven waitForSwarmChangeOrTimeout', async () => {
    dir = await initTempRuntime('gf-az-p6-reviewer-');
    const slot = await enrollGeminiSlot(dir, SLOT_A, 'pro', true);
    const now = Date.now();
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now,
        windows: [
          { kind: 'five_hour', usedPercent: 20, resetAt: now + 3_600_000, resetLabel: 'in 1h' },
          { kind: 'weekly', usedPercent: 92, resetAt: now + 86_400_000, resetLabel: 'in 1d' }
        ]
      },
      { slotId: slot.slotId, accountLabel: 'Pro A', tier: 'pro' }
    );
    const convId = 'g6-review-conv';
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Reviewer Quota' });
    await setSessionGeminiSlot(session.id, convId, slot.slotId);
    expect(isActiveGeminiQuotaCritical(await getSession(session.id), now + 1_000)).toBe(true);

    const spawnSpy = vi.fn(async () => 'worker-rev-1');
    const deps: StepReviewDeps = {
      settings: () => ({ reviewerModel: 'gpt-6-thinking', workersOn: true, profileId: 'default' }),
      mode: () => 'goal',
      objective: () => 'Ship feature',
      facts: async () => ({
        files: [{ path: 'src/ui/widget.ts', state: 'edited', added: 5, removed: 1, approximate: false, edits: 1, diff: '+a', unavailable: null }],
        more: 0,
        step: 'Update widget',
        firstRequest: 'Ship feature',
        chatModel: 'neon'
      }),
      offered: () => [],
      reviewer: () => null,
      spawn: spawnSpy,
      wake: async () => undefined,
      cancel: async () => undefined,
      now: () => now + 1_000,
      wait: async () => undefined,
      geminiQuotaCritical: () => isActiveGeminiQuotaCritical({ conversationId: convId, geminiSlotId: slot.slotId }, now + 1_000),
      provider: () => 'gemini'
    };

    const result = await startStepReview({ conversationId: convId, sessionId: session.id, turnId: 't-rev-1' }, deps);
    expect(result).toBe('quota-critical');
    expect(spawnSpy).not.toHaveBeenCalled();

    // Event-driven wakeup resolves immediately on swarm change (NOT waiting 15_000ms) and cleans up subscription!
    let unsubscribed = false;
    let triggerSwarmChange!: () => void;
    const tStart = Date.now();
    const waitPromise = waitForSwarmChangeOrTimeout(15_000, (listener) => {
      triggerSwarmChange = listener;
      return () => { unsubscribed = true; };
    });
    setTimeout(() => triggerSwarmChange(), 10);
    await waitPromise;
    expect(Date.now() - tStart).toBeLessThan(2_000);
    expect(unsubscribed).toBe(true);
  });
});

// ============================================================================
// Agent F & G Independent Red-Team Regression Guards (Intelligence & Compaction)
// ============================================================================

describe('Agent F & G Independent Red-Team Regression Guards (Intelligence & Compaction)', () => {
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
    resetLocalStateCacheForTests();
    await teardownTempRuntime(dir);
    dir = null;
  });

  function postMcpCore(
    coreUrl: string,
    body: unknown,
    extraHeaders: Record<string, string> = {}
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const url = new URL(coreUrl);
      const payload = JSON.stringify(body);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'content-length': Buffer.byteLength(payload),
            ...extraHeaders
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8').trim();
            const frame = text.startsWith('{')
              ? text
              : ([...text.matchAll(/^data:\s*(.*)$/gm)].at(-1)?.[1] ?? '{}');
            try {
              resolve(JSON.parse(frame));
            } catch {
              resolve({ raw: text });
            }
          });
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  it('F-P1-4: preserves >16k Pro/Ultra local-history brief end-to-end through prepareHandoff without middle truncation and clamps Pro -> Education failover to <= 12k', async () => {
    dir = await initTempRuntime('gf-rt-f-p1-4-');
    const projectPath = path.join(dir, 'handoff-24k-repo');
    await fs.mkdir(projectPath, { recursive: true });
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'repo', path: dir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, edit: true, command: true }
    });
    const project = await addProject(projectPath);

    const convId = randomUUID().replace(/-/g, '').slice(0, 16);
    const session = await createSession({
      conversationId: convId,
      provider: 'gemini',
      title: 'Red-Team 24k Local Handoff Fidelity'
    });
    await assignSessionProject(session.id, project.id);

    const proSlot = await enrollGeminiSlot(dir, SLOT_A, 'pro', true);
    await setSessionGeminiSlot(session.id, convId, proSlot.slotId);

    // Seed a rich session (>30k natural brief material) so verified Pro uses >16k chars end-to-end.
    let t = Date.now() - 120_000;
    const goalText = [
      'Deliver Project Absolute Zero Phase 4 handoff hardening across bridge, session store, and goal subsystems.',
      '- NEVER touch existing Chat On Steroids AppData, ports, or Chrome profiles.',
      '- Always run strict tsc --noEmit and vitest before marking a milestone done.',
      '- Must preserve exact verification receipts and standing constraints across quota failover.',
      'Background context: ' + 'detailed architectural invariant specification covering local-history synthesis, WAL provenance, and multi-slot isolation. '.repeat(28)
    ].join('\n');
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'user_message',
      messageId: 'rt-u-0',
      message: { text: goalText, chars: goalText.length, truncated: false }
    });

    for (let i = 1; i <= 30; i++) {
      const msg = `Follow-up milestone #${i}: refine subsystem ${i} contract, validate deterministic handoff section budgets, and verify slot isolation boundary #${i}.`;
      await appendEvent(session.id, {
        time: t++,
        source: 'extension',
        kind: 'user_message',
        messageId: `rt-u-${i}`,
        message: { text: msg, chars: msg.length, truncated: false }
      });
    }

    await updateSessionPlan(session.id, convId, {
      explanation: 'Hardening 24k local-history resume pipeline',
      plan: [
        { step: 'Thread geminiPrefixChars through prepareHandoff', status: 'completed' },
        { step: 'Verify Pro -> Education 12k clamp', status: 'in_progress' },
        { step: 'Lock Red-Team regression tests', status: 'pending' }
      ]
    }, t++);

    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall(convId, {
        callId: 'rt-verify-tsc',
        tool: 'exec_command',
        outcome: 'ok',
        summary: { kind: 'run', tone: 'good', title: 'Ran tsc --noEmit -p tsconfig.json', detail: '0 errors', metric: 'exit 0' }
      })
    });
    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      call: makeToolCall(convId, {
        callId: 'rt-verify-vitest',
        tool: 'exec_command',
        outcome: 'ok',
        summary: { kind: 'run', tone: 'good', title: 'Ran vitest run test/gf-absolute-zero-intelligence.test.ts', detail: 'all passed', metric: 'exit 0' }
      })
    });

    for (let i = 1; i <= 25; i++) {
      await appendEvent(session.id, {
        time: t++,
        source: 'mcp',
        kind: 'tool_call',
        call: makeToolCall(convId, {
          callId: `rt-edit-${i}`,
          tool: 'apply_patch',
          outcome: 'ok',
          summary: { kind: 'edit', tone: 'good', title: `Edited src/main/subsystem/module-${i}.ts`, detail: `updated handler ${i}` },
          changes: [{ path: `src/main/subsystem/module-${i}.ts`, added: 15 + i, removed: 3, approximate: false }]
        })
      });
    }

    for (let i = 1; i <= 80; i++) {
      await appendEvent(session.id, {
        time: t++,
        source: 'mcp',
        kind: 'tool_call',
        call: makeToolCall(convId, {
          callId: `rt-tool-${i}`,
          tool: 'read',
          outcome: 'ok',
          summary: {
            kind: 'read',
            tone: 'good',
            title: `Read src/main/subsystem/inspected-file-${String(i).padStart(3, '0')}.ts`,
            detail: `verified section boundaries and invariants for target ${i}`
          }
        })
      });
    }

    for (let i = 1; i <= 15; i++) {
      const answer = [
        `Checkpoint ${i}: Decided to enforce tier-aware prefix ceilings end-to-end instead of static 12k clipping.`,
        `Rejected silent fallback to unverified slots during failover iteration ${i}.`,
        'Summary notes: ' + `completed verification pass ${i} with full provenance and zero data loss across handoff boundaries. `.repeat(9)
      ].join('\n');
      await appendEvent(session.id, {
        time: t++,
        source: 'extension',
        kind: 'assistant_message',
        messageId: `rt-a-${i}`,
        final: true,
        message: { text: answer, chars: answer.length, truncated: false }
      });
    }

    const latestAnswer = [
      'Final checkpoint: verified prepareHandoff respects verified Pro/Ultra 24,000-char ceiling while clamping Education/unverified failover targets to 12,000 chars.',
      'Detailed handoff notes: ' + 'preserving verification receipts, standing constraints, changed files, and plan progress across local-history synthesis. '.repeat(45)
    ].join('\n');
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'rt-a-final',
      final: true,
      message: { text: latestAnswer, chars: latestAnswer.length, truncated: false }
    });

    // 1. Verified Pro slot -> persisted handoff preserves >16k (>12.5k, <=24k) with ZERO middle truncation
    const proRes = await synthesizeLocalHistoryBrief(session.id, {
      reason: 'quota_failover',
      includeGitStatus: false,
      targetSlotId: proSlot.slotId
    });
    const proPersisted = await readHandoff(session.id, proRes.handoffId);
    expect(proPersisted).not.toBeNull();
    expect(proPersisted!.text.length).toBeGreaterThan(16_000);
    expect(proPersisted!.text.length).toBeGreaterThan(12_500);
    expect(proPersisted!.text.length).toBeLessThanOrEqual(24_000);
    expect(proPersisted!.text).not.toContain('[… the middle of this brief was longer');
    expect(proPersisted!.text).toContain('## Verification receipts');
    expect(proPersisted!.text).toContain('tsc --noEmit -p tsconfig.json');
    expect(proPersisted!.text).toContain('vitest run test/gf-absolute-zero-intelligence.test.ts');
    expect(proPersisted!.text).toContain('## Standing constraints');
    expect(proPersisted!.text).toContain('NEVER touch existing Chat On Steroids AppData, ports, or Chrome profiles.');

    // 2. Pro -> Education failover (explicit verified 'education' targetSlotId) clamps cleanly to <= 12,000 chars
    const eduEnvBase = path.join(dir, 'edu-chrome-env');
    const chromeUserData =
      process.platform === 'win32'
        ? path.join(eduEnvBase, 'Google', 'Chrome', 'User Data')
        : process.platform === 'darwin'
          ? path.join(eduEnvBase, 'Library', 'Application Support', 'Google', 'Chrome')
          : path.join(eduEnvBase, 'google-chrome');
    const eduProfileDir = path.join(chromeUserData, 'Profile 14');
    await fs.mkdir(eduProfileDir, { recursive: true });
    await fs.writeFile(
      path.join(chromeUserData, 'Local State'),
      JSON.stringify({ profile: { info_cache: { 'Profile 14': { user_name: 'student@university.edu' } } } }),
      'utf8'
    );

    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    if (process.platform === 'win32') process.env.LOCALAPPDATA = eduEnvBase;
    else if (process.platform === 'darwin') process.env.HOME = eduEnvBase;
    else process.env.XDG_CONFIG_HOME = eduEnvBase;
    resetLocalStateCacheForTests();
    try {
      const eduSlotId = 'slot-eduintel0001';
      const eduProof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
        approved: true,
        profilePath: eduProfileDir,
        extensionOrigin: EXTENSION_ORIGIN,
        browserId: randomUUID().replace(/-/g, ''),
        bridgePort: bridgePort() || 28765,
        tier: 'education',
        slotId: eduSlotId,
        label: 'Education Failover Slot'
      });
      expect(eduProof).toBeTruthy();
      expect(mainGeminiBrowserOwner.listSlots().find(s => s.id === eduSlotId)).toMatchObject({
        tier: 'education',
        valid: true
      });

      const eduRes = await synthesizeLocalHistoryBrief(session.id, {
        reason: 'quota_failover',
        includeGitStatus: false,
        targetSlotId: eduSlotId
      });
      const eduPersisted = await readHandoff(session.id, eduRes.handoffId);
      expect(eduPersisted).not.toBeNull();
      expect(eduPersisted!.text.length).toBeLessThanOrEqual(12_000);
      expect(eduPersisted!.text).not.toContain('[… the middle of this brief was longer');
      expect(eduPersisted!.text).toContain('## Verification receipts');
      expect(eduPersisted!.text).toContain('## Standing constraints');
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      resetLocalStateCacheForTests();
    }
  });

  it('F-P1-5: enforces ConversationReadLedger stage-then-commit on partial multi-target failure, zero raw fs.readFile TOCTOU, and Gemini-only scoping', async () => {
    dir = await initTempRuntime('gf-rt-f-p1-5-');
    const projectPath = path.join(dir, 'rt-read-proj');
    await fs.mkdir(projectPath, { recursive: true });
    const fileA = path.join(projectPath, 'alpha.ts');
    const alphaLines = Array.from({ length: 120 }, (_, i) => `export const alphaToken_${i + 1} = 'payload-line-${i + 1}';`);
    await fs.writeFile(fileA, alphaLines.join('\n') + '\n', 'utf8');

    const { base, headers } = await startPairedBridge(dir, SLOT_A, 'pro');
    const cfg = getConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'workspace', path: dir }],
      capabilities: { ...DEFAULT_CAPABILITIES, read: true, browse: true },
      ui: { ...cfg.ui, geminiContextMode: true, secretsShield: true }
    });
    const project = await addProject(projectPath);

    const gemConvId = randomUUID().replace(/-/g, '').slice(0, 16);
    const gemSession = await createSession({ conversationId: gemConvId, provider: 'gemini', title: 'Gemini Stage-Then-Commit' });
    await assignSessionProject(gemSession.id, project.id);

    const ctx: ToolContext = {
      roots: [{ name: 'workspace', path: dir }],
      caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true },
      readOnly: false,
      agentTools: false,
      sessionTools: true
    };
    endpoint = await startMcpServer(() => ctx);
    publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
    const prime = await mintGeminiPrime(base, headers, gemSession.id, gemConvId, 71);

    const readFileSpy = vi.spyOn(fs, 'readFile');
    try {
      // 1. Multi-target core.read where target 2 is missing -> stage-then-commit MUST NOT record target 1!
      const partialRes = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
        ...prime.authority,
        callId: 'rt-read-partial-1',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/rt-read-proj/alpha.ts', '/workspace/rt-read-proj/does-not-exist.ts'] }
      }, headers);
      expect(partialRes.status).toBe(200);
      expect(partialRes.body.ok).toBe(true);
      const partialText = partialRes.body.content[0].text as string;
      expect(partialText).toContain('alphaToken_1');
      expect(partialText).toContain('alphaToken_120');
      expect(partialText).toContain('/workspace/rt-read-proj/does-not-exist.ts — ERROR');
      expect(conversationReadLedger.stats().files).toBe(0);

      // Subsequent core.read of target 1 MUST return full text (NOT unchanged!)
      const secondRes = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
        ...prime.authority,
        callId: 'rt-read-full-2',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/rt-read-proj/alpha.ts'] }
      }, headers);
      expect(secondRes.status).toBe(200);
      const secondText = secondRes.body.content[0].text as string;
      expect(secondText).not.toContain('unchanged');
      expect(secondText).toContain('alphaToken_1');
      expect(secondText).toContain('alphaToken_120');
      expect(conversationReadLedger.stats().files).toBe(1);

      // Sanity check: third clean read on Gemini DOES deduplicate -> proves ledger is active
      const thirdRes = await httpJson(`${base}/mcp-bridge/call`, 'POST', {
        ...prime.authority,
        callId: 'rt-read-dedup-3',
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/rt-read-proj/alpha.ts'] }
      }, headers);
      expect(thirdRes.status).toBe(200);
      expect(thirdRes.body.content[0].text as string).toContain('unchanged');

      // Zero raw fs.readFile TOCTOU on alpha.ts (ledger hashes bytes from readOne's single stream read)
      const rawTargetReads = readFileSpy.mock.calls.filter(
        ([target]) => typeof target === 'string' && path.resolve(target).toLowerCase() === path.resolve(fileA).toLowerCase()
      );
      expect(rawTargetReads).toHaveLength(0);
    } finally {
      readFileSpy.mockRestore();
    }

    // 2. ChatGPT session (provider: 'chatgpt') with geminiContextMode: true is NOT deduplicated
    clearConversationReadLedger();
    const gptConvId = randomUUID().replace(/-/g, '').slice(0, 16);
    const gptSession = await createSession({ conversationId: gptConvId, provider: 'chatgpt', title: 'ChatGPT No-Dedup' });
    await assignSessionProject(gptSession.id, project.id);

    const callGptRead = async (reqIndex: number): Promise<string> => {
      const requestId = `wfr_rt_gpt_read_${reqIndex}`;
      await recordChatObservations(
        gptConvId,
        [
          { kind: 'turn_start', time: Date.now(), turnId: `t-gpt-${reqIndex}` },
          {
            kind: 'tool_evidence',
            time: Date.now(),
            turnId: `t-gpt-${reqIndex}`,
            calls: [{ messageId: `m-gpt-${reqIndex}`, tool: 'read', order: 0, answered: false, requestId }]
          }
        ],
        null,
        'chatgpt'
      );
      const reply = await postMcpCore(
        endpoint!.urls.core,
        {
          jsonrpc: '2.0',
          id: 100 + reqIndex,
          method: 'tools/call',
          params: { name: 'read', arguments: { paths: ['/workspace/rt-read-proj/alpha.ts'] } }
        },
        { 'x-request-id': `${requestId}/relay` }
      );
      return ((reply.result?.content ?? []) as Array<{ text?: string }>).map(part => part.text ?? '').join('\n');
    };

    const gptText1 = await callGptRead(1);
    expect(gptText1).toContain('alphaToken_1');
    expect(gptText1).toContain('alphaToken_120');
    expect(conversationReadLedger.stats().conversations).toBe(0);

    const gptText2 = await callGptRead(2);
    expect(gptText2).not.toContain('unchanged');
    expect(gptText2).toContain('alphaToken_1');
    expect(gptText2).toContain('alphaToken_120');
    expect(conversationReadLedger.stats().conversations).toBe(0);

    // Prove both ChatGPT calls were genuinely attributed to gptSession (not vacuously unattributed)
    const gptToolEvents = await readEvents(gptSession.id, { kinds: ['tool_call'] });
    expect(gptToolEvents.filter(ev => ev.kind === 'tool_call' && ev.call.tool === 'read').length).toBeGreaterThanOrEqual(2);
  });

  it('F-P1-6: captures trailing Vite error on compound tsc ; electron-vite build and fails closed (returns null) on non-zero exit with zero recognizable failure lines', () => {
    const attachmentId = randomUUID();

    // 1. Compound PowerShell command `tsc --noEmit ; electron-vite build`: 0 TS errors + Vite bundler error
    const compoundOutput = [
      ...Array.from(
        { length: 90 },
        (_, i) => `[tsc] checked module src/main/sub-${String(i + 1).padStart(3, '0')}.ts — ok (0 diagnostics)`
      ),
      'vite v6.0.0 building SSR bundle for main...',
      'transforming (42) src/main/index.ts',
      'ERROR: Could not resolve "./missing.js"',
      'Build finished with unresolved entry import.'
    ].join('\n');
    const compoundPacket = summarizeExecCommandOutput({
      command: 'tsc --noEmit ; electron-vite build',
      output: compoundOutput,
      exitCode: 1,
      attachmentId,
      sha256: sha256Hex(compoundOutput)
    });
    expect(compoundPacket).not.toBeNull();
    expect(compoundPacket!.parser).toBe('tsc');
    expect(compoundPacket!.exitCode).toBe(1);
    expect(compoundPacket!.failureExcerpts.some(line => line.includes('ERROR: Could not resolve "./missing.js"'))).toBe(true);
    expect(compoundPacket!.formattedText).toContain('ERROR: Could not resolve "./missing.js"');

    // 2. Non-zero exit (exitCode: 1) with ZERO recognizable failure lines MUST fail closed (return null)
    const silentNonZeroOutput = Array.from(
      { length: 95 },
      (_, i) => `step ${String(i + 1).padStart(3, '0')}: bundling chunk artifact-${i + 1}.mjs (14ms elapsed, 4.2 KiB)`
    ).join('\n');
    expect(silentNonZeroOutput.length).toBeGreaterThan(4_000);

    expect(
      summarizeExecCommandOutput({
        command: 'tsc --noEmit ; electron-vite build',
        output: silentNonZeroOutput,
        exitCode: 1,
        attachmentId,
        sha256: sha256Hex(silentNonZeroOutput)
      })
    ).toBeNull();

    expect(
      summarizeExecCommandOutput({
        command: 'node scripts/custom-check.mjs',
        output: silentNonZeroOutput,
        exitCode: 1,
        attachmentId,
        sha256: sha256Hex(silentNonZeroOutput)
      })
    ).toBeNull();
  });

  it('F-P1-7: Goal Judge evidence packet preserves non-exec edit/agents receipts and non-zero toolCallCount markers on turns that ran tools', async () => {
    dir = await initTempRuntime('gf-rt-f-p1-7-');
    const convId = 'rt-f-p1-7-goal-conv';
    const session = await createSession({ conversationId: convId, provider: 'gemini', title: 'Goal Judge Receipts & Tool Counts' });
    let t = Date.now() - 80_000;

    const goalPrompt = [
      'Refactor bridge admission and spawn verification sub-agent.',
      '- NEVER skip edit or sub-agent evidence in Goal Judge packets.'
    ].join('\n');
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'user_message',
      messageId: 'rt-g-u0',
      message: { text: goalPrompt, chars: goalPrompt.length, truncated: false }
    });

    // Turn 1 (earlier turn): ran apply_patch + edit (2 tools)
    const turnEditId = 'turn-rt-edit-1';
    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      turnId: turnEditId,
      call: makeToolCall(convId, {
        callId: 'rt-tc-apply-patch',
        tool: 'apply_patch',
        outcome: 'ok',
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/main/feature-admission.ts', detail: '+24 -4' },
        changes: [{ path: 'src/main/feature-admission.ts', added: 24, removed: 4, approximate: false }]
      })
    });
    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      turnId: turnEditId,
      call: makeToolCall(convId, {
        callId: 'rt-tc-edit',
        tool: 'edit',
        outcome: 'ok',
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/main/feature-helper.ts', detail: '+8 -1' },
        changes: [{ path: 'src/main/feature-helper.ts', added: 8, removed: 1, approximate: false }]
      })
    });
    const editAnswer = 'Applied both patches to feature-admission.ts and feature-helper.ts. ' + 'Detailed diff review commentary. '.repeat(260);
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'rt-g-a1',
      turnId: turnEditId,
      final: true,
      message: { text: editAnswer, chars: editAnswer.length, truncated: false }
    });

    // Intermediate turns without tools so session exceeds 20 KB and pushes Turn 1 into Earlier Turns digest
    for (let i = 2; i <= 5; i++) {
      const uText = `Follow-up check ${i}: review remaining tasks.`;
      await appendEvent(session.id, {
        time: t++,
        source: 'extension',
        kind: 'user_message',
        messageId: `rt-g-u${i}`,
        message: { text: uText, chars: uText.length, truncated: false }
      });
      const aText = `Status update ${i}: ` + `reviewing architecture notes and validating constraints block ${i}. `.repeat(90);
      await appendEvent(session.id, {
        time: t++,
        source: 'extension',
        kind: 'assistant_message',
        messageId: `rt-g-a${i}`,
        turnId: `turn-rt-notool-${i}`,
        final: true,
        message: { text: aText, chars: aText.length, truncated: false }
      });
    }

    // Final recent turn: ran `agents` tool (1 tool)
    const followUpFinal = 'Spawn the verification worker now.';
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'user_message',
      messageId: 'rt-g-u6',
      message: { text: followUpFinal, chars: followUpFinal.length, truncated: false }
    });
    const turnAgentsId = 'turn-rt-agents-6';
    await appendEvent(session.id, {
      time: t++,
      source: 'mcp',
      kind: 'tool_call',
      turnId: turnAgentsId,
      call: makeToolCall(convId, {
        callId: 'rt-tc-agents',
        tool: 'agents',
        outcome: 'ok',
        summary: { kind: 'agent', tone: 'good', title: 'Spawned worker Verifier (neon)', detail: 'run-rt-agents' }
      })
    });
    const agentsAnswer = 'Spawned worker Verifier to audit feature-admission.ts and feature-helper.ts.';
    await appendEvent(session.id, {
      time: t++,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'rt-g-a6',
      turnId: turnAgentsId,
      final: true,
      message: { text: agentsAnswer, chars: agentsAnswer.length, truncated: false }
    });

    const rawMessages = await conversationMessages(session.id);
    const rawChars = rawMessages.reduce((sum, m) => sum + m.content.length, 0);
    expect(rawChars).toBeGreaterThan(20_000);

    const ctxResult = await buildGoalJudgeContextForSession(session.id, convId, rawMessages);
    expect(ctxResult.usedPacket).toBe(true);
    expect(ctxResult.packet).not.toBeNull();
    expect(ctxResult.packet!.includedReceipts).toBeGreaterThanOrEqual(3);

    const packetText = ctxResult.packet!.text;
    // Non-exec edit (`apply_patch` / `edit`) and `agents` receipts MUST be preserved
    expect(packetText).toContain('## Verification Receipts');
    expect(packetText).toContain('Edited src/main/feature-admission.ts');
    expect(packetText).toContain('Edited src/main/feature-helper.ts');
    expect(packetText).toContain('Spawned worker Verifier (neon)');

    // Non-zero toolCallCount markers MUST be preserved on BOTH earlier and recent tool-using assistant turns
    expect(packetText).toContain('[assistant tools=2]');
    expect(packetText).toContain('(assistant tools=1)');
  });

  it('G-P2-10: classifyTrivialStepDiff allows small Markdown/comment-only diffs and fails closed on protected paths and @ts-ignore directives', () => {
    // 1. Pure Markdown diff (<= 25 lines) -> trivial: true
    expect(
      classifyTrivialStepDiff([
        { path: 'docs/architecture-notes.md', added: 8, removed: 3 }
      ])
    ).toEqual({ trivial: true, reason: 'docs_only_small_diff' });

    // 2. Pure comment-only diff on an unprotected source file (<= 25 lines) -> trivial: true
    expect(
      classifyTrivialStepDiff([
        {
          path: 'src/renderer/components/StatusPill.ts',
          added: 2,
          removed: 1,
          diff: [
            '@@ -10,3 +10,4 @@',
            ' export function statusPillLabel(ok: boolean): string {',
            '-  // old description',
            '+  // Clarified pill status comment',
            '+  // Safe documentation-only wording'
          ].join('\n')
        }
      ])
    ).toEqual({ trivial: true, reason: 'comment_or_whitespace_only_small_diff' });

    // 3. Even a 1-line comment-only edit to any protected core/extension/config path MUST return trivial: false
    const harmlessOneLineDiff = '@@ -1,1 +1,2 @@\n+// harmless 1-line comment';
    const protectedPaths = [
      'src/main/bridge.ts',
      'src/main/goal.ts',
      'src/main/session/store.ts',
      'extension/background.js',
      'src/main/config.ts'
    ];
    for (const filePath of protectedPaths) {
      const verdict = classifyTrivialStepDiff([
        { path: filePath, added: 1, removed: 0, diff: harmlessOneLineDiff }
      ]);
      expect(verdict.trivial, filePath).toBe(false);
      expect(verdict.reason, filePath).toBe(`protected_file:${filePath}`);
    }

    // 4. Even a 1-line `@ts-ignore` directive on an unprotected file MUST return trivial: false
    const tsIgnoreVerdict = classifyTrivialStepDiff([
      {
        path: 'src/renderer/components/StatusPill.ts',
        added: 1,
        removed: 0,
        diff: '@@ -12,1 +12,2 @@\n+// @ts-ignore bypass type check'
      }
    ]);
    expect(tsIgnoreVerdict.trivial).toBe(false);
    expect(tsIgnoreVerdict.reason).toBe('runtime_logic_change:src/renderer/components/StatusPill.ts');
  });
});
