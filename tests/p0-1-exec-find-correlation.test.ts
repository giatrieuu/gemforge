/**
 * GemForge 1.0.2 — P0-1 Regression Suite (RED -> GREEN)
 * Exec / child-tool ownership, late completion drain, cancellation propagation,
 * requestCorrelation immutability, document/turn change revocation, and concurrency.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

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

import { initConfigPath, loadConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import {
  currentCall,
  emptyEvidence,
  runningToolCalls,
  runInCallContext,
  trackInFlight,
  type CallContext
} from '../src/main/mcp/call-context.js';
import {
  CODE_MODE_LIMITS,
  disposeCodeModePool,
  runCodeMode,
  type CodeModeTool
} from '../src/main/mcp/code-mode-runtime.js';
import { dispatch } from '../src/main/mcp/kernel.js';
import {
  observeRequestCorrelation,
  requestCorrelation,
  resetCorrelationRegistryForTests
} from '../src/main/session/correlation.js';

const ROOT = path.resolve(__dirname, '..');

function makeParentContext(conversationId: string, requestId: string, signal?: AbortSignal): CallContext {
  const interruptController = new AbortController();
  return {
    startedAt: Date.now(),
    transportKey: null,
    agent: null,
    allowUnattributed: false,
    caller: {
      transportKey: null,
      requestId,
      conversationId,
      sessionId: '11111111-1111-4111-8111-111111111111'
    },
    outcome: null,
    evidence: emptyEvidence(),
    publication: { completedAt: null, failed: false },
    signal,
    waitSignal: interruptController.signal,
    interruptController
  };
}

const FIND_TOOL: CodeModeTool = { name: 'find', description: 'Search files' };
const READ_TOOL: CodeModeTool = { name: 'read', description: 'Read files' };

beforeAll(async () => {
  electronMocks.userDataDir = mkdtempSync(path.join(os.tmpdir(), 'gf-p01-test-'));
  initConfigPath(electronMocks.userDataDir);
  initDurableStore(electronMocks.userDataDir);
  initSessionStore(electronMocks.userDataDir);
  await loadConfig();
});

afterEach(async () => {
  resetCorrelationRegistryForTests();
  await disposeCodeModePool();
});

afterAll(() => {
  resetSessionStoreForTests();
  resetDurableForTests();
  if (electronMocks.userDataDir) {
    try { rmSync(electronMocks.userDataDir, { recursive: true, force: true }); } catch {}
  }
});

describe('P0-1: exec / child-tool correlation, late completion drain & cancellation propagation', () => {
  it('1. child completes normally: preserves parent exec requestCorrelation and drains runningToolCalls to 0', async () => {
    const conv = 'aaaa1111bbbb2222';
    const reqId = 'cosmcp_' + 'a'.repeat(64);
    observeRequestCorrelation({
      requestId: reqId,
      conversationId: conv,
      sessionId: '11111111-1111-4111-8111-111111111111',
      messageId: 'cos-mcp:call-normal',
      tool: 'exec',
      observedAt: Date.now()
    });
    const parent = makeParentContext(conv, reqId);
    const result = await trackInFlight(parent, () =>
      runInCallContext(parent, () =>
        runCodeMode(
          `const r = await tools.find({ query: 'admission' }); text(r.content[0].text);`,
          [FIND_TOOL],
          async (name, args) =>
            dispatch(
              name,
              args,
              parent.caller.transportKey,
              parent.caller.requestId,
              'core',
              async () => ({ content: [{ type: 'text', text: 'found:admission-fence.ts' }] }),
              parent
            )
        )
      )
    );
    expect(result.content).toEqual([{ type: 'text', text: 'found:admission-fence.ts' }]);
    expect(result.isError).not.toBe(true);
    expect(runningToolCalls(conv)).toBe(0);
    expect(requestCorrelation(reqId)?.tool).toBe('exec');
    expect(requestCorrelation(reqId)?.conversationId).toBe(conv);
  });

  it('2. Test 1 exact repro — CALL_LIMIT with in-flight find calls drains cleanly before exec returns so runningToolCalls === 0', async () => {
    const conv = '4811a5f5f13626cc';
    const reqId = 'cosmcp_' + 'b'.repeat(64);
    observeRequestCorrelation({
      requestId: reqId,
      conversationId: conv,
      sessionId: '264d102f-dcdb-4a0e-a3d8-e4a7b47f2414',
      messageId: 'cos-mcp:call-t1-repro',
      tool: 'exec',
      observedAt: Date.now()
    });
    const parent = makeParentContext(conv, reqId);
    const smallLimits = { ...CODE_MODE_LIMITS, calls: 10, concurrentCalls: 4 };
    let dispatchedCount = 0;

    // Launch 6 concurrent find calls against concurrentCalls=4 -> triggers CALL_LIMIT while 4 finds are in flight!
    const code = `
      const ps = [];
      for (let i = 0; i < 6; i++) {
        ps.push(tools.find({ query: 'sym_' + i }));
      }
      await Promise.all(ps);
      text('done');
    `;

    const result = await trackInFlight(parent, () =>
      runInCallContext(parent, () =>
        runCodeMode(
          code,
          [FIND_TOOL],
          async (name, args) => {
            dispatchedCount += 1;
            return dispatch(
              name,
              args,
              parent.caller.transportKey,
              parent.caller.requestId,
              'core',
              async () => {
                await new Promise(r => setTimeout(r, 80));
                return { content: [{ type: 'text', text: `ok:${JSON.stringify(args)}` }] };
              },
              parent
            );
          },
          smallLimits,
          { drainPendingMs: 1500, abortChildrenOnStop: true } as any
        )
      )
    );

    expect(result.isError).toBe(true);
    expect(result.content.some(c => c.type === 'text' && c.text.includes('CODE_MODE_CALL_LIMIT'))).toBe(true);
    expect(dispatchedCount).toBeLessThanOrEqual(4);
    // KEY ASSERTION (RED BEFORE FIX): runningToolCalls(conv) MUST already be 0 when exec returns!
    expect(runningToolCalls(conv)).toBe(0);
    // Parent correlation must remain intact ('exec', never overwritten by child 'find')
    expect(requestCorrelation(reqId)?.tool).toBe('exec');
    expect(requestCorrelation(reqId)?.conversationId).toBe(conv);
  });

  it('3. late child completing AFTER bounded drain timeout never mutates settled parent CallContext or requestCorrelation', async () => {
    const conv = 'cccc3333dddd4444';
    const reqId = 'cosmcp_' + 'c'.repeat(64);
    observeRequestCorrelation({
      requestId: reqId,
      conversationId: conv,
      sessionId: '33333333-3333-4333-8333-333333333333',
      messageId: 'cos-mcp:call-late-overflow',
      tool: 'exec',
      observedAt: Date.now()
    });
    const parent = makeParentContext(conv, reqId);
    parent.contextReadShielded = true;
    let releaseLateChild!: () => void;
    const lateChildGate = new Promise<void>(resolve => { releaseLateChild = resolve; });
    const smallLimits = { ...CODE_MODE_LIMITS, concurrentCalls: 1 };

    const code = `
      const p1 = tools.find({ query: 'slow' });
      const p2 = tools.find({ query: 'overflow' });
      await Promise.all([p1, p2]);
    `;

    const result = await trackInFlight(parent, () =>
      runInCallContext(parent, () =>
        runCodeMode(
          code,
          [FIND_TOOL],
          async (name, args) =>
            dispatch(
              name,
              args,
              parent.caller.transportKey,
              parent.caller.requestId,
              'core',
              async () => {
                await lateChildGate;
                const ctx = currentCall();
                if (ctx) ctx.contextShieldBypassed = true;
                return { content: [{ type: 'text', text: 'late-finished' }] };
              },
              parent
            ),
          smallLimits,
          { drainPendingMs: 40, abortChildrenOnStop: true } as any
        )
      )
    );

    // Parent marks itself completed before the orphaned child settles
    parent.publication!.completedAt = Date.now();
    expect(result.isError).toBe(true);
    expect(result.content.some(c => c.type === 'text' && c.text.includes('CODE_MODE_CALL_LIMIT'))).toBe(true);
    expect(result.content.some(c => c.type === 'text' && c.text.includes('CODE_MODE_UNAWAITED_CALLS'))).toBe(true);

    // Now let the late child complete after parent settled
    releaseLateChild();
    await new Promise(r => setTimeout(r, 60));

    // KEY ASSERTION (RED BEFORE FIX): Late child MUST NOT mutate settled parent's shield flags!
    expect(parent.contextShieldBypassed).toBeUndefined();
    expect(parent.contextReadShielded).toBe(true);
    expect(requestCorrelation(reqId)?.tool).toBe('exec');
    expect(runningToolCalls(conv)).toBe(0);
  });

  it('4. child error does not corrupt parent ownership and child abort controller is isolated from parent', async () => {
    const conv = 'eeee5555ffff6666';
    const reqId = 'cosmcp_' + 'd'.repeat(64);
    observeRequestCorrelation({
      requestId: reqId,
      conversationId: conv,
      sessionId: '44444444-4444-4444-8444-444444444444',
      messageId: 'cos-mcp:call-child-err',
      tool: 'exec',
      observedAt: Date.now()
    });
    const parent = makeParentContext(conv, reqId);
    let childCtrlWasSeparate = false;

    const result = await trackInFlight(parent, () =>
      runInCallContext(parent, () =>
        runCodeMode(
          `const r = await tools.find({ query: 'bad' }); text(r.isError ? 'handled-err' : 'ok');`,
          [FIND_TOOL],
          async (name, args) =>
            dispatch(
              name,
              args,
              parent.caller.transportKey,
              parent.caller.requestId,
              'core',
              async () => {
                const ctx = currentCall();
                childCtrlWasSeparate = Boolean(ctx?.interruptController && ctx.interruptController !== parent.interruptController);
                ctx?.interruptController?.abort();
                return { isError: true, content: [{ type: 'text', text: 'Root "/selected" not available' }] };
              },
              parent
            )
        )
      )
    );

    // KEY ASSERTION (RED BEFORE FIX): child must have isolated interruptController!
    expect(childCtrlWasSeparate).toBe(true);
    expect(parent.interruptController?.signal.aborted).toBe(false);
    expect(result.isError).not.toBe(true);
    expect(result.content[0]).toEqual({ type: 'text', text: 'handled-err' });
    expect(requestCorrelation(reqId)?.tool).toBe('exec');
    expect(runningToolCalls(conv)).toBe(0);
  });

  it('5. Stop during exec propagates cancellation to child AbortSignal and blocks further dispatches', async () => {
    const conv = '1234567890abcdef';
    const reqId = 'cosmcp_' + 'e'.repeat(64);
    const parentAbort = new AbortController();
    const parent = makeParentContext(conv, reqId, parentAbort.signal);
    let childSawAbort = false;
    let callsDispatched = 0;

    const code = `
      await tools.find({ query: 'first' });
      await tools.read({ paths: ['/a'] });
      text('should-not-emit');
    `;

    const runPromise = trackInFlight(parent, () =>
      runInCallContext(parent, () =>
        runCodeMode(
          code,
          [FIND_TOOL, READ_TOOL],
          async (name, args, childSignal?: AbortSignal) => {
            callsDispatched += 1;
            return dispatch(
              name,
              args,
              parent.caller.transportKey,
              parent.caller.requestId,
              'core',
              async () => {
                const ctx = currentCall();
                const sig = childSignal ?? ctx?.signal;
                return await new Promise(resolve => {
                  if (sig?.aborted) {
                    childSawAbort = true;
                    resolve({ isError: true, content: [{ type: 'text', text: 'aborted' }] });
                    return;
                  }
                  const onAbort = () => {
                    childSawAbort = true;
                    resolve({ isError: true, content: [{ type: 'text', text: 'aborted' }] });
                  };
                  sig?.addEventListener('abort', onAbort, { once: true });
                  // Trigger Stop deterministically once the child tool is genuinely in-flight.
                  setTimeout(() => parentAbort.abort(), 15);
                  setTimeout(() => {
                    sig?.removeEventListener('abort', onAbort);
                    resolve({ content: [{ type: 'text', text: 'late-ok' }] });
                  }, 1200);
                });
              },
              parent,
              null,
              childSignal
            );
          },
          CODE_MODE_LIMITS,
          { signal: parentAbort.signal, drainPendingMs: 1500, abortChildrenOnStop: true } as any
        )
      )
    );

    const result = await runPromise;

    expect(result.isError).toBe(true);
    expect(result.content.some(c => c.type === 'text' && c.text.includes('CODE_MODE_ABORTED'))).toBe(true);
    expect(childSawAbort).toBe(true);
    expect(callsDispatched).toBe(1);
    expect(runningToolCalls(conv)).toBe(0);
  });

  it('6. document/turn change mid-exec revokes new children via policy guard without weakening validation', async () => {
    let documentCurrent = true;
    let callsExecuted = 0;

    const result = await runCodeMode(
      `
        const a = await tools.find({ query: 'one' });
        const b = await tools.find({ query: 'two' });
        text(JSON.stringify([a.isError ?? false, b.isError ?? false, b.content[0].text]));
      `,
      [FIND_TOOL],
      async (name, args) => {
        if (!documentCurrent) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'GEMINI_PRIME_EXEC_CHILD_REVOKED: Gemini document lease is no longer valid.' }]
          };
        }
        callsExecuted += 1;
        documentCurrent = false;
        return { content: [{ type: 'text', text: `ok:${name}:${JSON.stringify(args)}` }] };
      }
    );

    expect(callsExecuted).toBe(1);
    expect(result.content.some(c => c.type === 'text' && c.text.includes('GEMINI_PRIME_EXEC_CHILD_REVOKED'))).toBe(true);
  });

  it('7. concurrent exec requests on distinct conversations remain fully isolated', async () => {
    const convA = 'aaaa000011112222';
    const convB = 'bbbb000033334444';
    const reqA = 'cosmcp_' + '1'.repeat(64);
    const reqB = 'cosmcp_' + '2'.repeat(64);
    observeRequestCorrelation({
      requestId: reqA, conversationId: convA,
      sessionId: 'aaaa1111-1111-4111-8111-111111111111', messageId: 'mA', tool: 'exec', observedAt: Date.now()
    });
    observeRequestCorrelation({
      requestId: reqB, conversationId: convB,
      sessionId: 'bbbb2222-2222-4222-8222-222222222222', messageId: 'mB', tool: 'exec', observedAt: Date.now()
    });

    const parentA = makeParentContext(convA, reqA);
    const parentB = makeParentContext(convB, reqB);
    const runOne = (parent: CallContext, tag: string) =>
      trackInFlight(parent, () =>
        runInCallContext(parent, () =>
          runCodeMode(
            `const [r1, r2] = await Promise.all([tools.find({ query: '${tag}1' }), tools.find({ query: '${tag}2' })]); text(r1.content[0].text + '|' + r2.content[0].text);`,
            [FIND_TOOL],
            async (name, args) =>
              dispatch(
                name,
                args,
                parent.caller.transportKey,
                parent.caller.requestId,
                'core',
                async () => {
                  await new Promise(r => setTimeout(r, 30));
                  const ctx = currentCall();
                  return { content: [{ type: 'text', text: `${ctx?.caller.conversationId}:${(args as any).query}` }] };
                },
                parent
              )
          )
        )
      );

    const [resA, resB] = await Promise.all([runOne(parentA, 'A'), runOne(parentB, 'B')]);
    expect(resA.content[0]).toEqual({ type: 'text', text: `${convA}:A1|${convA}:A2` });
    expect(resB.content[0]).toEqual({ type: 'text', text: `${convB}:B1|${convB}:B2` });
    expect(runningToolCalls(convA)).toBe(0);
    expect(runningToolCalls(convB)).toBe(0);
    expect(requestCorrelation(reqA)?.tool).toBe('exec');
    expect(requestCorrelation(reqB)?.tool).toBe('exec');
  });

  it('8. content.js separates transient pendingTools drain from actual Main context-delivery revocation', () => {
    const contentSrc = readFileSync(path.join(ROOT, 'extension/content.js'), 'utf8');
    expect(contentSrc).toContain('waitGeminiPendingToolsDrain');
    expect(contentSrc).toContain('context-delivery-revoked');
  });
});
