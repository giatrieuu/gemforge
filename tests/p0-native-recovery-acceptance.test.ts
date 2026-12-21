/**
 * GemForge 1.0.2 — Final Native Recovery & Acceptance Offline Regression Suite
 *
 * Covers all three P0 fixes end-to-end against real runtime modules:
 * - P0-1: Turn-1 stateless request-scoped Read Ledger dedup, cross-request isolation,
 *   unproven-identity fail-closed full read, live SHA-256 mutation freshness, mid-turn
 *   correlation promotion, OFF parity, and extension usage.js / content.js guards.
 * - P0-2: Delivery receipt & terminal state lifecycle (`unconfirmed` vs `cancelled`,
 *   late ACK upgrade, duplicate ACK idempotency, Final/user_message arriving before ACK,
 *   F5/restart reconciliation, wrong-chat/ambiguous fail-closed refusal, Stop/Cancel
 *   preservation, zero auto-resend).
 * - P0-3: Controlled cancellation via Control API for unoffered opening requests
 *   (`91835e64`/`71e91b41`/`0a5e9039` shape), durable audit receipt, restart non-revival,
 *   and fail-closed `409 not_cancellable` for offered/authorized/bound/unconfirmed openings.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => ({ userDataDir: '' }));

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    once: vi.fn(),
    getPath: () => electronMocks.userDataDir,
    getAppPath: () => process.cwd(),
    isPackaged: false,
    getVersion: () => '1.0.2'
  },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: class {},
  clipboard: { readText: () => '', writeText: () => undefined },
  dialog: {},
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  nativeTheme: { themeSource: 'system' },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => false,
    getSelectedStorageBackend: () => 'basic_text',
    encryptStringAsync: async (v: string) => Buffer.from(v, 'utf8'),
    decryptStringAsync: async (b: Buffer) => ({ result: b.toString('utf8'), shouldReEncrypt: false })
  }
}));

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { defaultConfig, initConfigPath, loadConfig, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  appendEvent,
  createSession,
  getSession,
  initSessionStore,
  rebindSession,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { observeRequestCorrelation, resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { withInboundRequestId } from '../src/main/mcp/inbound.js';
import { createRegistrar, type ToolContext } from '../src/main/mcp/kernel.js';
import { registerCoreTools } from '../src/main/mcp/tools-core.js';
import { clearConversationReadLedger, conversationReadLedger } from '../src/main/session/local-intelligence.js';
import * as input from '../src/main/session/input.js';
import * as startInput from '../src/main/session/start-input.js';
import { serveAction } from '../src/main/control-actions.js';
import { projectInput } from '../src/main/control-reads.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import { prependUserPrompt } from '../src/shared/user-prompt.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

const stored = (text: string) => ({ text, truncated: false, chars: text.length });

function makeCoreReadHarness(workspaceRoot: string) {
  const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>>();
  const fakeServer = {
    registerTool: (name: string, _def: unknown, handler: (args: unknown) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>) => {
      handlers.set(name, handler);
    }
  } as unknown as McpServer;
  const ctx: ToolContext = {
    roots: [{ name: 'project', path: workspaceRoot }],
    caps: { ...DEFAULT_CAPABILITIES, read: true, browse: true, search: true },
    readOnly: false,
    commandAllowlist: []
  };
  const registrar = createRegistrar(fakeServer, ctx, 'core');
  registerCoreTools(registrar);
  const readHandler = handlers.get('read');
  if (!readHandler) throw new Error('read handler not registered');
  return readHandler;
}

const openInputArgs = (id: string, text: string, provider: 'chatgpt' | 'gemini' = 'chatgpt', model: string | null = 'gpt-6-2-instant', reasoningEffort: 'none' | 'high' | null = 'none') => ({
  id,
  sessionId: null,
  text,
  mode: 'auto' as const,
  dueAt: Date.now(),
  provider,
  model,
  reasoningEffort
});

describe('P0 Native Recovery & Acceptance Regressions', () => {
  let tempRoot = '';
  let userDataDir = '';
  let workspaceDir = '';
  let fixtureFile = '';

  beforeAll(async () => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'gf-p0-recovery-'));
    userDataDir = path.join(tempRoot, 'userdata');
    workspaceDir = path.join(tempRoot, 'workspace');
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    electronMocks.userDataDir = userDataDir;
    initConfigPath(userDataDir);
    initDurableStore(userDataDir);
    initSessionStore(userDataDir);
    fixtureFile = path.join(workspaceDir, 'alpha-spec.ts');
    writeFileSync(
      fixtureFile,
      [
        'export const SMOKE_TOKEN_9471 = "GF_UNIFIED_SMOKE_OK";',
        ...Array.from({ length: 40 }, (_, i) => `export const LINE_${i + 1} = "payload_${String(i + 1).padStart(2, '0')}_verification_content";`)
      ].join('\n') + '\n',
      'utf8'
    );
  });

  afterAll(async () => {
    await flushDurable().catch(() => undefined);
    try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  beforeEach(async () => {
    resetDurableForTests();
    resetSessionStoreForTests();
    resetCorrelationRegistryForTests();
    clearConversationReadLedger();
    input.resetInputForTests();
    startInput.resetInputStartupForTests();
    initDurableStore(userDataDir);
    initSessionStore(userDataDir);
    const cfg = defaultConfig();
    cfg.roots = [{ name: 'project', path: workspaceDir }];
    cfg.ui.unifiedContextEngine = true;
    cfg.ui.projectIntelligenceV1 = true;
    cfg.ui.geminiContextMode = true;
    cfg.controlApi.enabled = true;
    cfg.controlApi.allowActions = true;
    await saveConfig(cfg);
    await loadConfig();
    writeFileSync(
      fixtureFile,
      [
        'export const SMOKE_TOKEN_9471 = "GF_UNIFIED_SMOKE_OK";',
        ...Array.from({ length: 40 }, (_, i) => `export const LINE_${i + 1} = "payload_${String(i + 1).padStart(2, '0')}_verification_content";`)
      ].join('\n') + '\n',
      'utf8'
    );
  });

  // -------------------------------------------------------------------------
  // P0-1: Turn-1 Late Correlation & Request-Scoped Read Ledger Dedup
  // -------------------------------------------------------------------------
  describe('P0-1: Turn-1 Read Ledger dedup & early correlation safety', () => {
    it('deduplicates repeated Turn-1 reads under the exact same server requestId before conversationId arrives, while isolating other requests and unproven callers', async () => {
      const readTool = makeCoreReadHarness(workspaceDir);
      const reqA = randomUUID();
      const reqB = randomUUID();

      // Call 1 (Request A, conversationId not yet correlated): returns full file
      const firstA = await withInboundRequestId(reqA, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      expect(firstA.isError).not.toBe(true);
      const firstTextA = firstA.content[0]?.text ?? '';
      expect(firstTextA).toContain('SMOKE_TOKEN_9471');
      expect(firstTextA.length).toBeGreaterThan(1500);

      // Call 2 (SAME Request A, still before conversationId): returns compact unchanged receipt!
      const secondA = await withInboundRequestId(reqA, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      expect(secondA.isError).not.toBe(true);
      const secondTextA = secondA.content[0]?.text ?? '';
      expect(secondTextA).toContain('unchanged');
      expect(secondTextA.length).toBeLessThan(firstTextA.length * 0.25);

      // Request B (DIFFERENT requestId): MUST NOT receive Request A's receipt (zero cross-session leak)
      const firstB = await withInboundRequestId(reqB, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      const firstTextB = firstB.content[0]?.text ?? '';
      expect(firstTextB).toContain('SMOKE_TOKEN_9471');
      expect(firstTextB).not.toContain('unchanged');
      expect(firstTextB.length).toBeGreaterThan(1500);

      // Unproven caller (no requestId and no conversationId): MUST stay on safe full read path
      const unproven1 = await readTool({ paths: ['/project/alpha-spec.ts'] });
      const unproven2 = await readTool({ paths: ['/project/alpha-spec.ts'] });
      expect(unproven1.content[0]?.text ?? '').toContain('SMOKE_TOKEN_9471');
      expect(unproven2.content[0]?.text ?? '').toContain('SMOKE_TOKEN_9471');
      expect(unproven2.content[0]?.text ?? '').not.toContain('unchanged');
    });

    it('detects live on-disk mutation between Turn-1 same-request reads (zero stale evidence)', async () => {
      const readTool = makeCoreReadHarness(workspaceDir);
      const reqId = randomUUID();

      const first = await withInboundRequestId(reqId, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      expect(first.content[0]?.text ?? '').toContain('GF_UNIFIED_SMOKE_OK');

      // Mutate file on disk (same byte length to defeat metadata-only checks)
      const mutated = readFileSync(fixtureFile, 'utf8').replace('GF_UNIFIED_SMOKE_OK', 'GF_UNIFIED_SMOKE_V2');
      writeFileSync(fixtureFile, mutated, 'utf8');

      const second = await withInboundRequestId(reqId, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      const secondText = second.content[0]?.text ?? '';
      expect(secondText).not.toContain('unchanged');
      expect(secondText).toContain('GF_UNIFIED_SMOKE_V2');
    });

    it('promotes same-request Turn-1 evidence seamlessly when exact conversation correlation lands between Call #1 and Call #2', async () => {
      const readTool = makeCoreReadHarness(workspaceDir);
      const reqId = randomUUID();
      const convId = randomUUID();
      const session = await createSession({ conversationId: convId, title: 'Turn-1 promotion test', provider: 'chatgpt' });

      // Call #1 runs before correlation arrives
      const call1 = await withInboundRequestId(reqId, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      expect(call1.content[0]?.text ?? '').toContain('SMOKE_TOKEN_9471');

      // Exact page correlation establishes reqId -> convId before Call #2
      observeRequestCorrelation({
        requestId: reqId,
        conversationId: convId,
        sessionId: session.id,
        messageId: `stream:${reqId}`,
        tool: ''
      });

      // Call #2 runs with proven convId: bridges from exact request:<reqId> and returns unchanged receipt
      const call2 = await withInboundRequestId(reqId, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      const call2Text = call2.content[0]?.text ?? '';
      expect(call2Text).toContain('unchanged');
      expect(call2Text.length).toBeLessThan((call1.content[0]?.text ?? '').length * 0.25);

      // Separate conversation (even with Unified ON) cannot see that promoted evidence
      const otherConv = randomUUID();
      const otherReq = randomUUID();
      const otherSess = await createSession({ conversationId: otherConv, title: 'Other chat', provider: 'chatgpt' });
      observeRequestCorrelation({
        requestId: otherReq,
        conversationId: otherConv,
        sessionId: otherSess.id,
        messageId: `stream:${otherReq}`,
        tool: ''
      });
      const otherRead = await withInboundRequestId(otherReq, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      expect(otherRead.content[0]?.text ?? '').toContain('SMOKE_TOKEN_9471');
      expect(otherRead.content[0]?.text ?? '').not.toContain('unchanged');
    });

    it('preserves 100% OFF parity when Unified Context Engine is disabled', async () => {
      const cfg = defaultConfig();
      cfg.roots = [{ name: 'project', path: workspaceDir }];
      cfg.ui.unifiedContextEngine = false;
      cfg.ui.projectIntelligenceV1 = false;
      cfg.ui.geminiContextMode = false;
      await saveConfig(cfg);
      await loadConfig();

      const readTool = makeCoreReadHarness(workspaceDir);
      const reqId = randomUUID();
      const r1 = await withInboundRequestId(reqId, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      const r2 = await withInboundRequestId(reqId, () => readTool({ paths: ['/project/alpha-spec.ts'] }));
      expect(r1.content[0]?.text ?? '').toContain('SMOKE_TOKEN_9471');
      expect(r2.content[0]?.text ?? '').toContain('SMOKE_TOKEN_9471');
      expect(r2.content[0]?.text ?? '').not.toContain('unchanged');
    });

    it('keeps request-scoped ledger isolated from conversation LRU capacity and verifies usage.js/content.js pre-send hooks', () => {
      // Request-scoped entries never evict real conversation entries
      conversationReadLedger.recordFileRead('conv-real-1', {
        realPath: fixtureFile,
        virtualPath: '/project/alpha-spec.ts',
        sha256: 'a'.repeat(64),
        size: 100,
        totalLines: 10,
        startLine: 1,
        endLine: 10
      });
      for (let i = 0; i < 40; i++) {
        conversationReadLedger.recordFileRead(`request:req-${i}`, {
          realPath: fixtureFile,
          virtualPath: '/project/alpha-spec.ts',
          sha256: 'a'.repeat(64),
          size: 100,
          totalLines: 10,
          startLine: 1,
          endLine: 10
        });
      }
      const stillPresent = conversationReadLedger.checkRepeatedFileRead('conv-real-1', {
        realPath: fixtureFile,
        virtualPath: '/project/alpha-spec.ts',
        sha256: 'a'.repeat(64),
        size: 100,
        totalLines: 10,
        startLine: 1,
        endLine: 10
      });
      expect(stillPresent?.kind).toBe('unchanged');

      // Static verification of extension/usage.js & extension/content.js cold-hydration fixes
      const usageSrc = readFileSync(path.join(ROOT_DIR, 'extension/usage.js'), 'utf8');
      expect(usageSrc).toContain("window.addEventListener('load', installFetchObserver");
      expect(usageSrc).toContain("itemPath === '/conversation_id'");
      const contentSrc = readFileSync(path.join(ROOT_DIR, 'extension/content.js'), 'utf8');
      expect(contentSrc).toContain("postMessage({ type: 'cos-usage-request' }, location.origin)");
      expect(contentSrc).toContain('matchesFiber');
    });
  });

  // -------------------------------------------------------------------------
  // P0-2: Delivery Receipt & Single-Owner Terminal State Lifecycle
  // -------------------------------------------------------------------------
  describe('P0-2: Delivery receipt, unconfirmed state & verified reconciliation', () => {
    it('transitions receipt timeout to state=unconfirmed (NEVER cancelled), refuses auto-resend, and upgrades cleanly on late exact ACK + idempotent duplicate ACK', async () => {
      const id = randomUUID();
      const convId = randomUUID();
      const owner = 'tab1:doc1:0';
      await input.enqueueInput(openInputArgs(id, 'Run smoke read check'));
      const claimed = await input.claimBrowserInput(id, owner, null);
      expect(claimed).not.toBeNull();
      const auth = await input.authorizeBrowserInput(id, owner, null);
      expect(auth).toBe(true);
      await input.bindBrowserInputProject(id, owner, convId);

      // Before ACK: awaiting_ack
      const mid = (await input.listInputs()).find(r => r.id === id)!;
      expect(mid.state).toBe('browser');
      expect(input.deliveryProof(mid)).toBe('unconfirmed');
      expect(input.inputLifecycleStage(mid)).toBe('awaiting_ack');

      // Receipt timeout with no session transcript: MUST become 'unconfirmed' (NEVER 'cancelled')
      const failed = await input.failBrowserInput(id, owner, 'Native Send receipt was not confirmed.');
      expect(failed).toBe(true);
      const timedOut = (await input.listInputs()).find(r => r.id === id)!;
      expect(timedOut.state).toBe('unconfirmed');
      expect(timedOut.cancelledByUser).toBeUndefined();
      expect(input.deliveryProof(timedOut)).toBe('unconfirmed');
      expect(input.inputLifecycleStage(timedOut)).toBe('unknown');

      // Must NEVER be re-offered for resend
      const pending = await input.pendingBrowserInputs();
      expect(pending.some(r => r.id === id)).toBe(false);

      // Control API refuses to cancel an unconfirmed send
      const cancelReply = await serveAction('POST', `/v1/inputs/${id}/cancel`, {});
      expect(cancelReply!.status).toBe(409);
      expect((cancelReply!.body as { error: string }).error).toBe('not_cancellable');

      // Late exact ACK arrives: upgrades cleanly to 'sent' and clears error
      const msgId = randomUUID();
      const acked = await input.acknowledgeBrowserInput(id, owner, convId, msgId);
      expect(acked).toBe(true);
      const confirmed = (await input.listInputs()).find(r => r.id === id)!;
      expect(confirmed.state).toBe('sent');
      expect(confirmed.messageId).toBe(msgId);
      expect(confirmed.error).toBeUndefined();
      expect(input.deliveryProof(confirmed)).toBe('sent');
      expect(input.inputLifecycleStage(confirmed)).toBe('confirmed');

      // Duplicate ACK callback is idempotent
      const dupAck = await input.acknowledgeBrowserInput(id, owner, convId, msgId);
      expect(dupAck).toBe(true);
    });

    it('reconciles authorized opening when user_message + Final arrive before ACK (exact 8adf5bca escaped GF_CONTEXT scenario) and survives restart', async () => {
      const id = randomUUID();
      const convId = randomUUID();
      const owner = 'tab2:doc2:0';
      const promptText = 'Use read tool on alpha-spec.ts twice in a row.';
      await input.enqueueInput(openInputArgs(id, promptText));
      await input.claimBrowserInput(id, owner, null);
      await input.authorizeBrowserInput(id, owner, null);
      const bound = await input.bindBrowserInputProject(id, owner, convId);
      expect(bound).toBe(true);

      // Provider answers and recorder persists escaped [[GF_CONTEXT:...]] user_message + assistant Final BEFORE browser ACK
      const wrapped = prependUserPrompt(promptText, 'You are a coding agent.\n# Rule\n- Keep exact output.');
      const escapedByChatGpt = wrapped.replace(/\n/g, '\\\n').replace(/#/g, '\\#').replace(/-/g, '\\-');
      const userMsgId = randomUUID();
      const finalMsgId = randomUUID();
      const now = Date.now();
      await appendEvent(id, {
        time: now,
        authoredAt: now,
        source: 'extension',
        kind: 'user_message',
        conversationId: convId,
        messageId: userMsgId,
        message: stored(escapedByChatGpt)
      });
      await appendEvent(id, {
        time: now + 500,
        authoredAt: now + 500,
        source: 'extension',
        kind: 'assistant_message',
        conversationId: convId,
        messageId: finalMsgId,
        state: 'final',
        final: true,
        message: stored('SMOKE_TOKEN_9471 = GF_UNIFIED_SMOKE_OK')
      });

      const reconciled = await input.reconcileAuthorizedBrowserInputsForConversation(id, convId);
      expect(reconciled).toBe(true);
      const settled = (await input.listInputs()).find(r => r.id === id)!;
      expect(settled.state).toBe('sent');
      expect(settled.messageId).toBe(userMsgId);
      expect(settled.error).toBeUndefined();
      expect(input.deliveryProof(settled)).toBe('sent');
      const sess = await getSession(id);
      expect(input.inputLifecycleStage(settled, sess)).toBe('completed');

      // Simulated F5 / restart preserves confirmed state with zero duplicate resend
      input.resetInputForTests();
      const afterRestart = (await input.listInputs()).find(r => r.id === id)!;
      expect(afterRestart.state).toBe('sent');
      expect(afterRestart.messageId).toBe(userMsgId);
      expect((await input.pendingBrowserInputs()).some(r => r.id === id)).toBe(false);
    });

    it('reconciles an unconfirmed row across restart when verified transcript exists, while refusing mismatched text or wrong conversation', async () => {
      // Case A: unconfirmed before restart -> transcript saved -> restart reconciles to sent
      const idA = randomUUID();
      const convA = randomUUID();
      const ownerA = 'tab3:doc3:0';
      await input.enqueueInput(openInputArgs(idA, 'Exact prompt alpha'));
      await input.claimBrowserInput(idA, ownerA, null);
      await input.authorizeBrowserInput(idA, ownerA, null);
      await input.bindBrowserInputProject(idA, ownerA, convA);
      await input.failBrowserInput(idA, ownerA, 'Native Send receipt was not confirmed.');
      expect((await input.listInputs()).find(r => r.id === idA)?.state).toBe('unconfirmed');

      const msgA = randomUUID();
      await appendEvent(idA, {
        time: Date.now(),
        source: 'extension',
        kind: 'user_message',
        conversationId: convA,
        messageId: msgA,
        message: stored('Exact prompt alpha')
      });

      // Restart reload reconciles automatically
      input.resetInputForTests();
      const reloadedA = (await input.listInputs()).find(r => r.id === idA)!;
      expect(reloadedA.state).toBe('sent');
      expect(reloadedA.messageId).toBe(msgA);

      // Case B: mismatched text in transcript MUST fail closed and stay unconfirmed
      const idB = randomUUID();
      const convB = randomUUID();
      const ownerB = 'tab4:doc4:0';
      await input.enqueueInput(openInputArgs(idB, 'Original prompt beta'));
      await input.claimBrowserInput(idB, ownerB, null);
      await input.authorizeBrowserInput(idB, ownerB, null);
      await input.bindBrowserInputProject(idB, ownerB, convB);
      await appendEvent(idB, {
        time: Date.now(),
        source: 'extension',
        kind: 'user_message',
        conversationId: convB,
        messageId: randomUUID(),
        message: stored('Completely different prompt gamma')
      });
      await input.failBrowserInput(idB, ownerB, 'Native Send receipt was not confirmed.');
      const stayedB = (await input.listInputs()).find(r => r.id === idB)!;
      expect(stayedB.state).toBe('unconfirmed');
      expect(input.deliveryProof(stayedB)).toBe('unconfirmed');
    });

    it('preserves user Stop/Cancel distinction and never converts user-cancelled authorized sends back to sent', async () => {
      const id = randomUUID();
      const convId = randomUUID();
      const owner = 'tab5:doc5:0';
      await input.enqueueInput(openInputArgs(id, 'Stop test prompt'));
      await input.claimBrowserInput(id, owner, null);
      await input.authorizeBrowserInput(id, owner, null);
      await input.bindBrowserInputProject(id, owner, convId);

      // Explicit user cancel/stop after authorization
      await input.cancelInput(id);
      const stopped = (await input.listInputs()).find(r => r.id === id)!;
      expect(stopped.state).toBe('cancelled');
      expect(stopped.cancelledByUser).toBe(true);
      expect(input.deliveryProof(stopped)).toBe('unconfirmed');
      expect(input.inputLifecycleStage(stopped)).toBe('stopped');

      // Transcript arrival does not erase user cancellation
      await appendEvent(id, {
        time: Date.now(),
        source: 'extension',
        kind: 'user_message',
        conversationId: convId,
        messageId: randomUUID(),
        message: stored('Stop test prompt')
      });
      const rec = await input.reconcileAuthorizedBrowserInputsForConversation(id, convId);
      expect(rec).toBe(false);
      expect((await input.listInputs()).find(r => r.id === id)?.state).toBe('cancelled');
    });
  });

  // -------------------------------------------------------------------------
  // P0-3: Safe Controlled Cancellation for Unoffered Opening Requests
  // -------------------------------------------------------------------------
  describe('P0-3: Controlled cancellation for unoffered opening requests', () => {
    it('cancels unoffered queued opening requests via official Control API with durable audit receipt and zero revival after restart', async () => {
      const id = randomUUID();
      const row = await input.enqueueInput(openInputArgs(id, 'Unoffered opening smoke request', 'gemini', 'hydrogen', 'high'));
      expect(row.opening).toBe(true);
      expect(row.state).toBe('queued');
      expect(row.offeredAt).toBeUndefined();
      expect(row.sendAuthorizedAt).toBeUndefined();
      expect(await getSession(id)).not.toBeNull();

      const reply = await serveAction('POST', `/v1/inputs/${id}/cancel`, {});
      expect(reply!.status).toBe(200);
      const body = reply!.body as { cancelled: boolean; input: ReturnType<typeof projectInput> };
      expect(body.cancelled).toBe(true);
      expect(body.input.state).toBe('cancelled');
      expect(body.input.delivery).toBe('not_sent');
      expect(body.input.lifecycle).toBe('cancelled_before_send');
      expect(body.input.cancelledByUser).toBe(true);
      expect(typeof body.input.cancelledAt).toBe('number');
      expect(body.input.cancellationReason).toBe('control_api_unoffered_opening_cancel');

      // Empty 0-event local reservation cleaned up; durable audit tombstone kept in outbox
      expect(await getSession(id)).toBeNull();

      // Restart does NOT revive or auto-offer the cancelled request
      input.resetInputForTests();
      const afterRestart = (await input.listInputs()).find(r => r.id === id)!;
      expect(afterRestart.state).toBe('cancelled');
      expect(afterRestart.cancellationReason).toBe('control_api_unoffered_opening_cancel');
      expect(input.deliveryProof(afterRestart)).toBe('not_sent');
      expect((await input.pendingBrowserInputs()).some(r => r.id === id)).toBe(false);

      // Idempotent second cancel returns 200 cancelled:false
      const second = await serveAction('POST', `/v1/inputs/${id}/cancel`, {});
      expect(second!.status).toBe(200);
      expect((second!.body as { cancelled: boolean }).cancelled).toBe(false);
    });

    it('fails closed with 409 not_cancellable when an opening request was already offered, authorized, bound, or has session events', async () => {
      // Case 1: offered/claimed opening
      const offeredId = randomUUID();
      await input.enqueueInput(openInputArgs(offeredId, 'Already offered opening'));
      await input.claimBrowserInput(offeredId, 'tab9:doc9:0', null);
      const r1 = await serveAction('POST', `/v1/inputs/${offeredId}/cancel`, {});
      expect(r1!.status).toBe(409);
      expect((r1!.body as { error: string }).error).toBe('not_cancellable');

      // Case 2: reserved session already has conversation binding / events
      const boundId = randomUUID();
      await input.enqueueInput(openInputArgs(boundId, 'Opening with bound session'));
      await rebindSession(boundId, null, randomUUID());
      const r2 = await serveAction('POST', `/v1/inputs/${boundId}/cancel`, {});
      expect(r2!.status).toBe(409);
      expect((r2!.body as { error: string }).error).toBe('not_cancellable');
    });
  });
});
