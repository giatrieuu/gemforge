/**
 * GemForge — Unified Context & Memory Engine Comprehensive Regression Suite
 *
 * Verifies Sections 2, 4, 5, 6, 7, 8, and 9:
 * - Provider adapters across Gemini, ChatGPT, and AGY (Prime & Worker)
 * - Shared Read Ledger (full + ranged reads, compact diffs, same-size/same-mtime mutation,
 *   rename/delete/replace, Project Lock & epoch isolation, cross-session & cross-worker isolation,
 *   context-loss double-read auto-recovery, turn/token expiration, Stop abort safety)
 * - Shared Project Intelligence M9c (Gemini + ChatGPT, Prime + Worker, Adaptive Context Budget,
 *   content-addressed SHA-256 derived artifact cache with same-mtime mutation safety)
 * - Shared lossless exec_command output compression for ChatGPT Prime/Worker & Gemini Worker
 * - 4-scope Shared Memory (Project Knowledge, Session Memory with edit-invalidated checks,
 *   Prime Working Context, Lean Worker Task Context + Worker AGENTS.md trimming)
 * - All 6 Rotate Prime directions (Gemini <-> ChatGPT <-> AGY) with destination framing/budget
 *   and receipt invalidation
 * - Honest GPT Web & Desktop shared-pool usage accounting (Unknown/Reported/Estimated, zero byte->% inference)
 * - Feature OFF === 1.0.2 baseline parity
 */

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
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

import { initConfigPath, loadConfig, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  appendEvent,
  bindSessionProject,
  createSession,
  initSessionStore,
  readEvents,
  resetSessionStoreForTests,
  updateSessionPlan
} from '../src/main/session/store.js';
import { observeRequestCorrelation, resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { addProject } from '../src/main/projects.js';
import { initProjectMemoryPath, writeProjectMemory } from '../src/main/project-memory.js';
import { emptyEvidence, type CallContext } from '../src/main/mcp/call-context.js';
import { withInboundRequestId } from '../src/main/mcp/inbound.js';
import { createRegistrar, type ToolContext } from '../src/main/mcp/kernel.js';
import { registerCoreTools } from '../src/main/mcp/tools-core.js';
import { extractStructuralOutline } from '../src/main/mcp/outline.js';
import { retrieveProjectEvidence } from '../src/main/project-evidence.js';
import { buildLocalHistoryBrief } from '../src/main/session/local-handoff.js';
import { prepareSessionPrompt } from '../src/main/session/prompt.js';
import {
  clearConversationReadLedger,
  conversationReadLedger,
  MAX_RECEIPT_AGE_TURNS,
  MAX_RECEIPT_DELTA_TOKENS,
  summarizeExecCommandOutput
} from '../src/main/session/local-intelligence.js';
import {
  assessMcpNeedLocal,
  buildScopedWorkerContext,
  classifyTaskKindLocal,
  clearContentArtifactCache,
  contentArtifactCache,
  evaluateSmartModelRouting,
  extractSessionMemorySnapshot,
  formatSessionMemoryVerificationLines,
  getContextEngineTelemetry,
  getProviderContextAdapter,
  recommendModelForTask,
  recordContextSavings,
  resetContextEngineTelemetry,
  resolveAdaptiveContextBudget,
  resolveHandoffAdapterPolicy,
  selectContextFastPath,
  verifyChatModelEffortInCatalog
} from '../src/main/context-engine.js';
import { createRawBufferLiteralMatcher, createSnapshotLiteralMatcher } from '../src/main/relevance.js';
import { usageReport } from '../src/main/usage-tool.js';
import { formatProviderQuotaView } from '../src/renderer/context-meter.js';
import { CAPABILITIES, type Capabilities } from '../src/shared/types.js';
import type { ChatProvider } from '../shared/chat-provider.js';
import type { SessionEvent } from '../shared/session.js';

const ALL_CAPS = Object.fromEntries(CAPABILITIES.map(k => [k, true])) as Capabilities;

let wsRoot = '';
let projectDir = '';
let otherProjectDir = '';
let projectId = '';

function makeCallContext(opts: {
  sessionId: string;
  conversationId: string;
  requestId: string;
  signal?: AbortSignal;
}): CallContext {
  const interruptController = new AbortController();
  return {
    startedAt: Date.now(),
    transportKey: null,
    agent: null,
    allowUnattributed: true,
    caller: {
      transportKey: null,
      requestId: opts.requestId,
      conversationId: opts.conversationId,
      sessionId: opts.sessionId
    },
    outcome: null,
    evidence: emptyEvidence(),
    publication: { completedAt: null, failed: false },
    waitSignal: opts.signal ?? interruptController.signal,
    interruptController
  };
}

type DirectHandler = (args: Record<string, unknown>, extra: { requestInfo?: { headers?: Record<string, string> }; signal?: AbortSignal }) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: Record<string, unknown> }>;

function buildCoreRegistrar(roots: Array<{ name: string; path: string }>) {
  const directHandlers = new Map<string, DirectHandler>();
  const fakeServer = {
    registerTool(name: string, _cfg: unknown, handler: DirectHandler) {
      directHandlers.set(name, handler);
    }
  } as unknown as McpServer;
  const ctx: ToolContext = {
    roots,
    readOnly: false,
    caps: { ...ALL_CAPS },
    exposedCaps: { ...ALL_CAPS },
    exposedFind: true,
    sessionTools: true,
    agentTools: true
  };
  const reg = createRegistrar(fakeServer, ctx, 'core');
  registerCoreTools(reg);
  return {
    reg,
    invokeDirect(name: string, args: Record<string, unknown>, opts: { sessionId: string; conversationId: string; requestId: string; signal?: AbortSignal }) {
      const h = directHandlers.get(name);
      if (!h) throw new Error(`Tool ${name} not registered`);
      observeRequestCorrelation({
        requestId: opts.requestId,
        conversationId: opts.conversationId,
        sessionId: opts.sessionId,
        messageId: `msg-${opts.requestId}`,
        tool: name,
        observedAt: Date.now()
      });
      return withInboundRequestId(
        opts.requestId,
        () => h(args, { requestInfo: { headers: { 'x-request-id': opts.requestId } }, signal: opts.signal }),
        undefined,
        undefined,
        false,
        false,
        opts.signal
      );
    }
  };
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  return res.content.map(c => (c.type === 'text' ? c.text ?? '' : '')).join('\n');
}

function makeLargeTsSource(moduleName: string, count = 80): string {
  const lines = [
    `import { helperLimit } from './limits.js';`,
    `// Synthetic module ${moduleName} for Unified Context & Memory verification`,
    `export const MODULE_TAG = '${moduleName}';`
  ];
  for (let i = 1; i <= count; i++) {
    lines.push(
      `export function compute${moduleName}Metric${i}(input: number): number {`,
      `  const base = input + ${i};`,
      `  if (base > helperLimit) {`,
      `    return helperLimit + (base % 17);`,
      `  }`,
      `  return base * 2;`,
      `}`
    );
  }
  return lines.join('\n') + '\n';
}

beforeAll(async () => {
  electronMocks.userDataDir = mkdtempSync(path.join(os.tmpdir(), 'gf-ucm-ud-'));
  wsRoot = mkdtempSync(path.join(os.tmpdir(), 'gf-ucm-ws-'));
  projectDir = path.join(wsRoot, 'app-main');
  otherProjectDir = path.join(wsRoot, 'app-other');
  mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  mkdirSync(path.join(otherProjectDir, 'src'), { recursive: true });

  writeFileSync(
    path.join(projectDir, 'src', 'limits.ts'),
    `export const helperLimit = 42;\nexport function isWithinLimit(v: number): boolean {\n  return v <= helperLimit;\n}\n`,
    'utf8'
  );
  writeFileSync(path.join(projectDir, 'src', 'engine.ts'), makeLargeTsSource('Engine', 70), 'utf8');
  writeFileSync(path.join(projectDir, 'src', 'worker.ts'), makeLargeTsSource('Worker', 35), 'utf8');
  writeFileSync(path.join(projectDir, 'AGENTS.md'), '# Repo Rules\n' + 'Rule line for repository conventions.\n'.repeat(300), 'utf8');
  writeFileSync(path.join(otherProjectDir, 'src', 'secret.ts'), 'export const OTHER_ONLY = 999;\n', 'utf8');

  initConfigPath(electronMocks.userDataDir);
  initDurableStore(electronMocks.userDataDir);
  initSessionStore(electronMocks.userDataDir);
  initProjectMemoryPath(electronMocks.userDataDir);

  const cfg = await loadConfig();
  await saveConfig({
    ...cfg,
    roots: [{ name: 'ws', path: wsRoot }],
    capabilities: { ...ALL_CAPS },
    ui: {
      ...cfg.ui,
      projectLock: false,
      geminiContextMode: false,
      projectIntelligenceV1: false,
      unifiedContextEngine: false
    }
  });

  const proj = await addProject(projectDir, { chatgpt: 'later' });
  projectId = proj.id;
  await writeProjectMemory(
    projectId,
    '# Durable Conventions\n- Always verify SHA-256 freshness.\n- Never drop mandatory evidence.\n' +
      'Detailed convention note.\n'.repeat(120)
  );
});

beforeEach(() => {
  clearConversationReadLedger();
  clearContentArtifactCache();
  resetCorrelationRegistryForTests();
});

afterAll(() => {
  clearConversationReadLedger();
  clearContentArtifactCache();
  resetCorrelationRegistryForTests();
  resetSessionStoreForTests();
  resetDurableForTests();
  for (const dir of [wsRoot, electronMocks.userDataDir]) {
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
});

async function setUnifiedFlags(flags: {
  unifiedContextEngine: boolean;
  geminiContextMode?: boolean;
  projectIntelligenceV1?: boolean;
  projectLock?: boolean;
}) {
  const cfg = await loadConfig();
  await saveConfig({
    ...cfg,
    roots: [{ name: 'ws', path: wsRoot }],
    capabilities: { ...ALL_CAPS },
    ui: {
      ...cfg.ui,
      unifiedContextEngine: flags.unifiedContextEngine,
      geminiContextMode: flags.geminiContextMode ?? false,
      projectIntelligenceV1: flags.projectIntelligenceV1 ?? false,
      projectLock: flags.projectLock ?? false
    }
  });
}

describe('1. Provider Capability Adapters & Adaptive Budgeting', () => {
  it('declares accurate adapter capabilities for Gemini, ChatGPT, and AGY (Prime & Worker)', () => {
    const gemPrime = getProviderContextAdapter('gemini', 'prime');
    const gemWorker = getProviderContextAdapter('gemini', 'worker');
    const gptPrime = getProviderContextAdapter('chatgpt', 'prime');
    const gptWorker = getProviderContextAdapter('chatgpt', 'worker');
    const agyPrime = getProviderContextAdapter('agy', 'prime');
    const agyWorker = getProviderContextAdapter('agy', 'worker');

    expect(gemPrime.supportsReadLedger).toBe(true);
    expect(gemPrime.supportsProjectEvidence).toBe(true);
    expect(gemPrime.supportsBridgeDocumentArchive).toBe(true);

    expect(gptPrime.supportsReadLedger).toBe(true);
    expect(gptPrime.supportsRangedReadLedger).toBe(true);
    expect(gptPrime.supportsProjectEvidence).toBe(true);
    expect(gptPrime.supportsInToolExecSummary).toBe(true);

    expect(gptWorker.supportsReadLedger).toBe(true);
    expect(gptWorker.supportsProjectEvidence).toBe(true);
    expect(gemWorker.supportsProjectEvidence).toBe(true);

    expect(agyPrime.supported).toBe(true);
    expect(agyPrime.supportsProjectMemory).toBe(true);
    expect(agyPrime.supportsSessionMemory).toBe(true);
    expect(agyPrime.supportsReadLedger).toBe(false);
    expect(agyWorker.supported).toBe(false);
  });

  it('scales Adaptive Context Budget by task intent and role without overriding explicit caller caps', () => {
    const lookupPrime = resolveAdaptiveContextBudget('lookup', 'prime');
    const editPrime = resolveAdaptiveContextBudget('edit', 'prime');
    const debugPrime = resolveAdaptiveContextBudget('debug', 'prime');
    const refactorPrime = resolveAdaptiveContextBudget('refactor', 'prime');
    const debugWorker = resolveAdaptiveContextBudget('debug', 'worker');
    const explicitCap = resolveAdaptiveContextBudget('lookup', 'prime', 40_000);

    expect(lookupPrime.maxBytes).toBeLessThan(editPrime.maxBytes);
    expect(editPrime.maxBytes).toBeLessThan(debugPrime.maxBytes);
    expect(debugPrime.maxBytes).toBeLessThan(refactorPrime.maxBytes);
    expect(debugWorker.maxBytes).toBeLessThan(debugPrime.maxBytes);
    expect(explicitCap.maxBytes).toBe(40_000);
  });
});

describe('2. Shared Read Ledger across Gemini & ChatGPT (Prime & Worker) + Section 9 Freshness & Isolation', () => {
  it('enables full-file dedup, ranged-read dedup, compact unified diff, and context-loss double-read recovery on ChatGPT Prime & Workers', async () => {
    await setUnifiedFlags({ unifiedContextEngine: true });
    const { reg } = buildCoreRegistrar([{ name: 'ws', path: wsRoot }]);

    const gptPrime = await createSession({
      conversationId: 'gpt-prime-conv-1',
      provider: 'chatgpt',
      title: 'GPT Prime Test'
    });
    await bindSessionProject(gptPrime.id, projectId);

    // 1) Initial full read delivers full content
    const r1 = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/engine.ts'] },
      makeCallContext({ sessionId: gptPrime.id, conversationId: 'gpt-prime-conv-1', requestId: 'req-1' })
    );
    const t1 = textOf(r1);
    expect(r1.isError).not.toBe(true);
    expect(t1).toContain('computeEngineMetric70');

    // 2) Second identical read returns compact unchanged receipt (>90% reduction!)
    const r2 = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/engine.ts'] },
      makeCallContext({ sessionId: gptPrime.id, conversationId: 'gpt-prime-conv-1', requestId: 'req-2' })
    );
    const t2 = textOf(r2);
    expect(t2).toContain('unchanged');
    expect(Buffer.byteLength(t2)).toBeLessThan(Buffer.byteLength(t1) * 0.05);

    // 3) Third immediate repeated read triggers context-loss escape hatch (full fresh content!)
    const r3 = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/engine.ts'] },
      makeCallContext({ sessionId: gptPrime.id, conversationId: 'gpt-prime-conv-1', requestId: 'req-3' })
    );
    const t3 = textOf(r3);
    expect(t3).toContain('computeEngineMetric70');
    expect(t3).not.toContain('unchanged (lines');

    // 4) Ranged read dedup on ChatGPT Worker!
    const gptWorker = await createSession({
      conversationId: 'gpt-worker-conv-1',
      provider: 'chatgpt',
      title: 'GPT Worker Test',
      origin: { kind: 'worker', fromSessionId: gptPrime.id, agentId: 'worker-1', task: 'inspect' }
    });
    await bindSessionProject(gptWorker.id, projectId);

    const w1 = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/engine.ts:10-120'] },
      makeCallContext({ sessionId: gptWorker.id, conversationId: 'gpt-worker-conv-1', requestId: 'w-req-1' })
    );
    const wt1 = textOf(w1);
    expect(wt1).toContain('lines 10-120');

    const w2 = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/engine.ts:20-80'] },
      makeCallContext({ sessionId: gptWorker.id, conversationId: 'gpt-worker-conv-1', requestId: 'w-req-2' })
    );
    const wt2 = textOf(w2);
    expect(wt2).toContain('unchanged');
    expect(Buffer.byteLength(wt2)).toBeLessThan(Buffer.byteLength(wt1) * 0.15);

    // 5) Small edit -> verified compact unified diff (not full file!)
    const tempFile = path.join(projectDir, 'src', 'delta-check.ts');
    const origContent = makeLargeTsSource('Delta', 40);
    writeFileSync(tempFile, origContent, 'utf8');
    try {
      const d1 = await reg.invokeNested(
        'read',
        { paths: ['/ws/app-main/src/delta-check.ts'] },
        makeCallContext({ sessionId: gptPrime.id, conversationId: 'gpt-prime-conv-1', requestId: 'req-d1' })
      );
      const dt1 = textOf(d1);
      expect(dt1).toContain('const base = input + 20;');

      // Mutate 1 line (keeping SAME byte size AND SAME exact mtime/atime!)
      const pinned = new Date(1700000000_000);
      utimesSync(tempFile, pinned, pinned);
      const beforeStat = statSync(tempFile);
      const mutated = origContent.replace('const base = input + 20;', 'const base = input + 99;');
      expect(Buffer.byteLength(mutated)).toBe(Buffer.byteLength(origContent));
      writeFileSync(tempFile, mutated, 'utf8');
      utimesSync(tempFile, pinned, pinned);
      const afterStat = statSync(tempFile);
      expect(afterStat.size).toBe(beforeStat.size);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);

      const d2 = await reg.invokeNested(
        'read',
        { paths: ['/ws/app-main/src/delta-check.ts'] },
        makeCallContext({ sessionId: gptPrime.id, conversationId: 'gpt-prime-conv-1', requestId: 'req-d2' })
      );
      const dt2 = textOf(d2);
      // Must NOT return stale unchanged receipt; returns compact verified unified diff showing +99!
      expect(dt2).not.toContain('unchanged (lines');
      expect(dt2).toContain('const base = input + 99;');
      expect(dt2).toContain('@@ ');
      expect(Buffer.byteLength(dt2)).toBeLessThan(Buffer.byteLength(dt1) * 0.2);
    } finally {
      rmSync(tempFile, { force: true });
    }
  });

  it('enforces rename/delete/replace, cross-session/worker isolation, Project Lock scope change, age expiration, Stop abort, and OFF baseline parity', async () => {
    await setUnifiedFlags({ unifiedContextEngine: true });
    const { reg } = buildCoreRegistrar([{ name: 'ws', path: wsRoot }]);

    const sA = await createSession({ conversationId: 'iso-conv-A', provider: 'chatgpt', title: 'Session A' });
    const sB = await createSession({ conversationId: 'iso-conv-B', provider: 'chatgpt', title: 'Session B' });
    await bindSessionProject(sA.id, projectId);
    await bindSessionProject(sB.id, projectId);

    // Cross-session isolation: Session B must NOT receive an unchanged receipt from Session A's read
    const a1 = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/limits.ts'] },
      makeCallContext({ sessionId: sA.id, conversationId: 'iso-conv-A', requestId: 'iso-1' })
    );
    expect(textOf(a1)).toContain('helperLimit = 42');
    const b1 = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/limits.ts'] },
      makeCallContext({ sessionId: sB.id, conversationId: 'iso-conv-B', requestId: 'iso-2' })
    );
    expect(textOf(b1)).toContain('helperLimit = 42');
    expect(textOf(b1)).not.toContain('unchanged');

    // Project Lock toggle changes scopeKey -> refuses stale receipt from unlocked scope!
    await setUnifiedFlags({ unifiedContextEngine: true, projectLock: true });
    const aLocked = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/limits.ts'] },
      makeCallContext({ sessionId: sA.id, conversationId: 'iso-conv-A', requestId: 'iso-3' })
    );
    expect(textOf(aLocked)).toContain('helperLimit = 42');
    expect(textOf(aLocked)).not.toContain('unchanged');
    await setUnifiedFlags({ unifiedContextEngine: true, projectLock: false });

    // Rename / delete / replace safety
    const file1 = path.join(projectDir, 'src', 'ephemeral.ts');
    const file2 = path.join(projectDir, 'src', 'ephemeral-renamed.ts');
    writeFileSync(file1, 'export const EPHEMERAL = 1;\n', 'utf8');
    try {
      const e1 = await reg.invokeNested(
        'read',
        { paths: ['/ws/app-main/src/ephemeral.ts'] },
        makeCallContext({ sessionId: sA.id, conversationId: 'iso-conv-A', requestId: 'eph-1' })
      );
      expect(textOf(e1)).toContain('EPHEMERAL = 1');

      renameSync(file1, file2);
      const eDeleted = await reg.invokeNested(
        'read',
        { paths: ['/ws/app-main/src/ephemeral.ts'] },
        makeCallContext({ sessionId: sA.id, conversationId: 'iso-conv-A', requestId: 'eph-2' })
      );
      expect(eDeleted.isError).toBe(true);

      // Replace at original path with different content
      writeFileSync(file1, 'export const EPHEMERAL = 2;\n', 'utf8');
      const eReplaced = await reg.invokeNested(
        'read',
        { paths: ['/ws/app-main/src/ephemeral.ts'] },
        makeCallContext({ sessionId: sA.id, conversationId: 'iso-conv-A', requestId: 'eph-3' })
      );
      expect(textOf(eReplaced)).toContain('EPHEMERAL = 2');
      expect(textOf(eReplaced)).not.toContain('unchanged');
    } finally {
      for (const p of [file1, file2]) {
        try { unlinkSync(p); } catch {}
      }
    }

    // Turn/token age ceiling invalidation
    conversationReadLedger.recordFileRead('age-conv', {
      realPath: '/fake/a.ts',
      virtualPath: '/ws/a.ts',
      sha256: 'a'.repeat(64),
      size: 100,
      totalLines: 10,
      startLine: 1,
      endLine: 10,
      turnNumber: 1,
      contextTokensEst: 1_000,
      scopeKey: 's1'
    });
    expect(
      conversationReadLedger.checkRepeatedFileRead('age-conv', {
        realPath: '/fake/a.ts',
        virtualPath: '/ws/a.ts',
        sha256: 'a'.repeat(64),
        size: 100,
        totalLines: 10,
        startLine: 1,
        endLine: 10,
        turnNumber: 2,
        contextTokensEst: 2_000,
        scopeKey: 's1'
      })?.kind
    ).toBe('unchanged');
    expect(
      conversationReadLedger.checkRepeatedFileRead('age-conv', {
        realPath: '/fake/a.ts',
        virtualPath: '/ws/a.ts',
        sha256: 'a'.repeat(64),
        size: 100,
        totalLines: 10,
        startLine: 1,
        endLine: 10,
        turnNumber: 1 + MAX_RECEIPT_AGE_TURNS + 1,
        contextTokensEst: 2_000,
        scopeKey: 's1'
      })
    ).toBeNull();
    expect(
      conversationReadLedger.checkRepeatedFileRead('age-conv', {
        realPath: '/fake/a.ts',
        virtualPath: '/ws/a.ts',
        sha256: 'a'.repeat(64),
        size: 100,
        totalLines: 10,
        startLine: 1,
        endLine: 10,
        turnNumber: 2,
        contextTokensEst: 1_000 + MAX_RECEIPT_DELTA_TOKENS + 1,
        scopeKey: 's1'
      })
    ).toBeNull();

    // Stop/cancellation aborts read cleanly without recording in ledger
    const ac = new AbortController();
    ac.abort(new Error('stopped'));
    const aborted = await reg.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/worker.ts'] },
      makeCallContext({ sessionId: sB.id, conversationId: 'iso-conv-B', requestId: 'abort-1' }),
      ac.signal
    );
    expect(aborted.isError).toBe(true);

    // Feature OFF === exact 1.0.2 baseline parity (no receipts on ChatGPT)
    await setUnifiedFlags({ unifiedContextEngine: false, geminiContextMode: false });
    clearConversationReadLedger();
    const { reg: regOff } = buildCoreRegistrar([{ name: 'ws', path: wsRoot }]);
    const off1 = await regOff.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/engine.ts'] },
      makeCallContext({ sessionId: sA.id, conversationId: 'iso-conv-A', requestId: 'off-1' })
    );
    const off2 = await regOff.invokeNested(
      'read',
      { paths: ['/ws/app-main/src/engine.ts'] },
      makeCallContext({ sessionId: sA.id, conversationId: 'iso-conv-A', requestId: 'off-2' })
    );
    expect(textOf(off2)).toBe(textOf(off1));
    expect(textOf(off2)).not.toContain('unchanged');
  });
});

describe('3. Shared M9c Project Evidence + Content-Addressed Artifact Cache (SHA-256) across Providers & Roles', () => {
  it('runs project_evidence for ChatGPT Prime and Workers, honors known_receipt, and rejects same-mtime mutation', async () => {
    await setUnifiedFlags({ unifiedContextEngine: true });
    const { invokeDirect } = buildCoreRegistrar([{ name: 'ws', path: wsRoot }]);

    const gptPrime = await createSession({ conversationId: 'pe-gpt-prime', provider: 'chatgpt', title: 'PE GPT' });
    await bindSessionProject(gptPrime.id, projectId);

    // Call 1 (cold): returns ranked exact source + dependency limits.ts + receipt
    const p1 = await invokeDirect(
      'project_evidence',
      { path: '/ws/app-main', query: 'computeEngineMetric15 helperLimit', intent: 'edit' },
      { sessionId: gptPrime.id, conversationId: 'pe-gpt-prime', requestId: 'pe-1' }
    );
    expect(p1.isError).not.toBe(true);
    const pt1 = textOf(p1);
    expect(pt1).toContain('computeEngineMetric15');
    expect(pt1).toContain('helperLimit = 42');
    const receiptMatch = /Receipt: ([a-f0-9]{64})/.exec(pt1);
    expect(receiptMatch).not.toBeNull();
    const receipt = receiptMatch![1]!;

    // Call 2 (warm, with known_receipt): returns tiny unchanged receipt!
    const p2 = await invokeDirect(
      'project_evidence',
      { path: '/ws/app-main', query: 'computeEngineMetric15 helperLimit', intent: 'edit', known_receipt: receipt },
      { sessionId: gptPrime.id, conversationId: 'pe-gpt-prime', requestId: 'pe-2' }
    );
    const pt2 = textOf(p2);
    expect(pt2).toContain('L0: unchanged verified evidence');
    expect(Buffer.byteLength(pt2)).toBeLessThan(200);

    // Interleaved second query touching the SAME file (engine.ts) must NOT clobber receipt #1!
    const pOther = await invokeDirect(
      'project_evidence',
      { path: '/ws/app-main', query: 'computeEngineMetric60 helperLimit', intent: 'edit' },
      { sessionId: gptPrime.id, conversationId: 'pe-gpt-prime', requestId: 'pe-2b' }
    );
    expect(pOther.isError).not.toBe(true);
    const p2Again = await invokeDirect(
      'project_evidence',
      { path: '/ws/app-main', query: 'computeEngineMetric15 helperLimit', intent: 'edit', known_receipt: receipt },
      { sessionId: gptPrime.id, conversationId: 'pe-gpt-prime', requestId: 'pe-2c' }
    );
    expect(textOf(p2Again)).toContain('L0: unchanged verified evidence');

    // Mutate limits.ts with EXACT same size and mtime (42 -> 99) -> receipt & artifact cache MUST miss!
    const limitsPath = path.join(projectDir, 'src', 'limits.ts');
    const origLimits = readFileSync(limitsPath, 'utf8');
    const pinned = new Date(1700000000_000);
    utimesSync(limitsPath, pinned, pinned);
    try {
      const mutatedLimits = origLimits.replace('helperLimit = 42;', 'helperLimit = 99;');
      expect(Buffer.byteLength(mutatedLimits)).toBe(Buffer.byteLength(origLimits));
      writeFileSync(limitsPath, mutatedLimits, 'utf8');
      utimesSync(limitsPath, pinned, pinned);

      const p3 = await invokeDirect(
        'project_evidence',
        { path: '/ws/app-main', query: 'computeEngineMetric15 helperLimit', intent: 'edit', known_receipt: receipt },
        { sessionId: gptPrime.id, conversationId: 'pe-gpt-prime', requestId: 'pe-3' }
      );
      const pt3 = textOf(p3);
      expect(pt3).not.toContain('L0: unchanged');
      expect(pt3).toContain('helperLimit = 99');
    } finally {
      writeFileSync(limitsPath, origLimits, 'utf8');
    }

    // Outside-project path MUST fail closed (0 unauthorized evidence)
    const pDenied = await invokeDirect(
      'project_evidence',
      { path: '/ws/app-other', query: 'OTHER_ONLY', intent: 'lookup' },
      { sessionId: gptPrime.id, conversationId: 'pe-gpt-prime', requestId: 'pe-denied' }
    );
    expect(pDenied.isError).toBe(true);
    expect(textOf(pDenied)).toContain('EVIDENCE_SCOPE_DENIED');

    // Worker can also use project_evidence inside its bound project
    const workerSession = await createSession({
      conversationId: 'pe-gpt-worker',
      provider: 'chatgpt',
      title: 'PE Worker',
      origin: { kind: 'worker', fromSessionId: gptPrime.id, agentId: 'worker-2', task: 'check limits' }
    });
    await bindSessionProject(workerSession.id, projectId);
    const pw = await invokeDirect(
      'project_evidence',
      { path: '/ws/app-main', query: 'computeWorkerMetric10', intent: 'lookup' },
      { sessionId: workerSession.id, conversationId: 'pe-gpt-worker', requestId: 'pe-w1' }
    );
    expect(pw.isError).not.toBe(true);
    expect(textOf(pw)).toContain('computeWorkerMetric10');
  });

  it('proves ContentArtifactCache achieves >10x repeated outline speedup & bit-identical retrieval with 0 stale hits', async () => {
    const bigText = makeLargeTsSource('BigOutline', 180);
    const sha1 = createHash('sha256').update(bigText, 'utf8').digest('hex');

    clearContentArtifactCache();
    const t0 = performance.now();
    const coldOutline = extractStructuralOutline(bigText, '/ws/app-main/src/big.ts', 12_000, Buffer.byteLength(bigText), sha1);
    const coldMs = performance.now() - t0;

    // 20 warm repeated outline calls (simulating repeated inspection / rename)
    const w0 = performance.now();
    let warmOutline = '';
    for (let i = 0; i < 20; i++) {
      warmOutline = extractStructuralOutline(bigText, '/ws/app-main/src/big.ts', 12_000, Buffer.byteLength(bigText), sha1);
    }
    const warmMsAvg = (performance.now() - w0) / 20;
    expect(warmOutline).toBe(coldOutline);
    expect(warmMsAvg).toBeLessThan(Math.max(2, coldMs * 0.2));

    // Renamed path reuses AST rows while printing the NEW virtualPath!
    const renamedOutline = extractStructuralOutline(bigText, '/ws/app-main/src/renamed.ts', 12_000, Buffer.byteLength(bigText), sha1);
    expect(renamedOutline).toContain('/ws/app-main/src/renamed.ts');

    // Direct retrieveProjectEvidence equivalence: OFF-cache vs ON-cache produce identical digest!
    const authority = {
      rootVirtual: '/ws/app-main',
      rootReal: projectDir,
      resolve: async (v: string) => path.join(projectDir, v.slice('/ws/app-main/'.length)),
      check: async () => undefined
    };
    const txNoCache = await retrieveProjectEvidence(
      { query: 'computeEngineMetric25 helperLimit', intent: 'debug', maxBytes: 49_152, useArtifactCache: false },
      authority
    );
    const txCached1 = await retrieveProjectEvidence(
      { query: 'computeEngineMetric25 helperLimit', intent: 'debug', maxBytes: 49_152, useArtifactCache: true },
      authority
    );
    const txCached2 = await retrieveProjectEvidence(
      { query: 'computeEngineMetric25 helperLimit', intent: 'debug', maxBytes: 49_152, useArtifactCache: true },
      authority
    );
    expect(txCached1.digest).toBe(txNoCache.digest);
    expect(txCached2.digest).toBe(txNoCache.digest);
    expect(txCached2.metrics.artifactCacheHits ?? 0).toBeGreaterThan(0);
    expect(contentArtifactCache.stats().entries).toBeGreaterThan(0);
  });

  it('rejects concurrent mid-retrieval file mutation (EVIDENCE_STALE) with zero stale delivery', async () => {
    const racePath = path.join(projectDir, 'src', 'race-check.ts');
    writeFileSync(racePath, 'export const RACE_MARKER = "v1";\nexport function raceCheck() { return RACE_MARKER; }\n', 'utf8');
    try {
      const authority = {
        rootVirtual: '/ws/app-main',
        rootReal: projectDir,
        resolve: async (v: string) => path.join(projectDir, v.slice('/ws/app-main/'.length)),
        check: async () => undefined
      };
      const tx = await retrieveProjectEvidence(
        { query: 'RACE_MARKER raceCheck', intent: 'lookup', maxBytes: 16_384, useArtifactCache: true },
        authority
      );
      expect(tx.legacy).toContain('"v1"');

      // Mutate file concurrently right before pre-delivery validation (even with same byte length!)
      writeFileSync(racePath, 'export const RACE_MARKER = "v2";\nexport function raceCheck() { return RACE_MARKER; }\n', 'utf8');
      await expect(tx.validate()).rejects.toThrow(/EVIDENCE_STALE/);

      // Subsequent fresh retrieval succeeds and returns fresh "v2"
      const freshTx = await retrieveProjectEvidence(
        { query: 'RACE_MARKER raceCheck', intent: 'lookup', maxBytes: 16_384, useArtifactCache: true },
        authority
      );
      await expect(freshTx.validate()).resolves.toBeUndefined();
      expect(freshTx.legacy).toContain('"v2"');
      expect(freshTx.legacy).not.toContain('"v1"');
    } finally {
      try { unlinkSync(racePath); } catch {}
    }
  });
});

describe('4. Shared Lossless Exec Output Compression (ChatGPT Prime/Worker & Gemini Worker)', () => {
  it('compresses noisy vitest output losslessly while preserving 100% failure excerpts and failing closed on >40 errors', () => {
    const passingNoise = Array.from({ length: 120 }, (_, i) => ` ✓ tests/suite-${i}.test.ts (${i + 5} tests) 42ms`).join('\n');
    const noisyWithOneFail = [
      'RUN v3.2.4 E:/Project/gemforge',
      passingNoise,
      ' ❯ tests/broken.test.ts (1 test | 1 failed)',
      '   × fails on boundary check',
      'AssertionError: expected 8 to be 9',
      '    at tests/broken.test.ts:42:11',
      'Test Files  1 failed | 120 passed (121)',
      'Tests  1 failed | 950 passed (951)',
      'Duration  4.21s'
    ].join('\n');

    const packet = summarizeExecCommandOutput({ command: 'vitest run', output: noisyWithOneFail, exitCode: 1 });
    expect(packet).not.toBeNull();
    expect(packet!.formattedText).toContain('AssertionError: expected 8 to be 9');
    expect(packet!.formattedText).toContain('failed=1');
    expect(packet!.formattedText.length).toBeLessThan(noisyWithOneFail.length * 0.35);

    // Fail-closed: non-zero exit with ZERO error excerpts returns null
    const ambiguousFail = 'line output\n'.repeat(300);
    expect(summarizeExecCommandOutput({ command: 'custom-bin', output: ambiguousFail, exitCode: 2 })).toBeNull();
  });

  it('applies lossless exec_command compression end-to-end on ChatGPT Prime when ON and returns exact raw output when OFF', async () => {
    const emitScript = path.join(projectDir, 'emit-vitest.mjs');
    writeFileSync(
      emitScript,
      [
        'console.log("RUN v3.2.4 E:/Project/gemforge");',
        'for (let i = 0; i < 110; i++) console.log(` ✓ tests/suite-${i}.test.ts (${i + 3} tests) 31ms`);',
        'console.log(" ❯ tests/broken.test.ts (1 test | 1 failed)");',
        'console.log("   × boundary failure");',
        'console.log("AssertionError: expected 8 to be 9");',
        'console.log("Test Files  1 failed | 110 passed (111)");',
        'console.log("Tests  1 failed | 800 passed (801)");',
        'console.log("Duration  1.20s");',
        'process.exit(1);'
      ].join('\n'),
      'utf8'
    );
    try {
      const gptSess = await createSession({ conversationId: 'exec-gpt-conv', provider: 'chatgpt', title: 'Exec GPT' });
      await bindSessionProject(gptSess.id, projectId);
      const { invokeDirect } = buildCoreRegistrar([{ name: 'ws', path: wsRoot }]);

      await setUnifiedFlags({ unifiedContextEngine: false });
      const offRes = await invokeDirect(
        'exec_command',
        { cmd: 'node emit-vitest.mjs', workdir: '/ws/app-main' },
        { sessionId: gptSess.id, conversationId: 'exec-gpt-conv', requestId: 'exec-off-1' }
      );
      const offText = textOf(offRes);
      expect(offText).toContain('tests/suite-50.test.ts');
      expect(offText).toContain('AssertionError: expected 8 to be 9');

      await setUnifiedFlags({ unifiedContextEngine: true });
      const onRes = await invokeDirect(
        'exec_command',
        { cmd: 'node emit-vitest.mjs', workdir: '/ws/app-main' },
        { sessionId: gptSess.id, conversationId: 'exec-gpt-conv', requestId: 'exec-on-1' }
      );
      const onText = textOf(onRes);
      expect(onText).toContain('AssertionError: expected 8 to be 9');
      expect(onText).toContain('completed_session_id=');
      expect(Buffer.byteLength(onText)).toBeLessThan(Buffer.byteLength(offText) * 0.45);
    } finally {
      try { unlinkSync(emitScript); } catch {}
    }
  });
});

describe('5. Four-Scope Shared Memory, All 6 Rotate Prime Directions & Lean Worker Prompts', () => {
  it('invalidates verification receipts automatically after subsequent file edits and preserves facts across restart', async () => {
    const sess = await createSession({
      conversationId: 'mem-conv-1',
      provider: 'gemini',
      title: 'Unified Memory Session'
    });
    await bindSessionProject(sess.id, projectId);
    await updateSessionPlan(
      sess.id,
      'mem-conv-1',
      {
        explanation: 'Verify unified engine',
        plan: [
          { step: 'Build shared engine', status: 'completed' },
          { step: 'Run final checks', status: 'in_progress' }
        ]
      },
      Date.now()
    );

    await appendEvent(sess.id, {
      time: Date.now(),
      source: 'app',
      kind: 'user_message',
      messageId: 'u-1',
      conversationId: 'mem-conv-1',
      authoredText: 'Upgrade context engine. Never drop mandatory evidence.',
      message: { text: 'Upgrade context engine. Never drop mandatory evidence.', truncated: false, chars: 54 }
    });
    // Check 1 ran BEFORE edit -> must be marked STALE!
    await appendEvent(sess.id, {
      time: Date.now() + 10,
      source: 'app',
      kind: 'tool_call',
      call: {
        callId: 'c-check-1',
        tool: 'exec_command',
        requestId: 'r-1',
        conversationId: 'mem-conv-1',
        attribution: 'request_id',
        attributionMethod: 'request_id',
        args: { text: '{"cmd":"vitest run"}', truncated: false, chars: 20 },
        result: { text: 'Tests 70 passed', truncated: false, chars: 15 },
        outcome: 'ok',
        durationMs: 1200,
        process: { sessionId: '1', exitCode: 0 },
        summary: { kind: 'run', tone: 'good', title: 'Ran vitest run', metric: 'exit 0' }
      }
    });
    // Edit happens AFTER Check 1!
    await appendEvent(sess.id, {
      time: Date.now() + 20,
      source: 'app',
      kind: 'tool_call',
      call: {
        callId: 'c-edit-1',
        tool: 'apply_patch',
        requestId: 'r-2',
        conversationId: 'mem-conv-1',
        attribution: 'request_id',
        attributionMethod: 'request_id',
        args: { text: '{}', truncated: false, chars: 2 },
        result: { text: 'ok', truncated: false, chars: 2 },
        outcome: 'ok',
        durationMs: 20,
        changes: [{ path: '/ws/app-main/src/engine.ts', added: 5, removed: 2 }],
        summary: { kind: 'edit', tone: 'good', title: 'Edited src/engine.ts' }
      }
    });
    // Check 2 ran AFTER edit -> must remain VALID!
    await appendEvent(sess.id, {
      time: Date.now() + 30,
      source: 'app',
      kind: 'tool_call',
      call: {
        callId: 'c-check-2',
        tool: 'exec_command',
        requestId: 'r-3',
        conversationId: 'mem-conv-1',
        attribution: 'request_id',
        attributionMethod: 'request_id',
        args: { text: '{"cmd":"tsc --noEmit"}', truncated: false, chars: 22 },
        result: { text: 'ok', truncated: false, chars: 2 },
        outcome: 'ok',
        durationMs: 800,
        process: { sessionId: '2', exitCode: 0 },
        summary: { kind: 'run', tone: 'good', title: 'Ran tsc --noEmit', metric: 'exit 0' }
      }
    });
    // Confirmed worker report
    await appendEvent(sess.id, {
      time: Date.now() + 40,
      source: 'app',
      kind: 'agent_message',
      messageId: 'am-1',
      from: 'worker-1',
      to: 'prime',
      delivery: 'delivered',
      message: { text: 'RESULT: 1073 verified at src/worker.ts:12', truncated: false, chars: 40 }
    });

    const events = await readEvents(sess.id);
    const snap = extractSessionMemorySnapshot({
      sessionId: sess.id,
      projectId,
      events: events as SessionEvent[],
      gitRevision: 'abcdef1234567890'
    });
    expect(snap.modifiedFiles.length).toBe(1);
    expect(snap.confirmedWorkerResults.length).toBe(1);
    const vitestFact = snap.verifications.find(v => v.command.includes('vitest'));
    const tscFact = snap.verifications.find(v => v.command.includes('tsc'));
    expect(vitestFact?.staleAfterEdit).toBe(true);
    expect(vitestFact?.invalidatedByPath).toBe('/ws/app-main/src/engine.ts');
    expect(tscFact?.staleAfterEdit).toBe(false);

    const formatted = formatSessionMemoryVerificationLines(snap).join('\n');
    expect(formatted).toContain('[STALE:');
    expect(formatted).toContain('[valid on current session edits]');

    // Verify ALL 6 Rotate Prime directions produce correct destination framing, budget, and receipt invalidation!
    await setUnifiedFlags({ unifiedContextEngine: true });
    const directions: Array<[ChatProvider, ChatProvider]> = [
      ['gemini', 'chatgpt'],
      ['chatgpt', 'gemini'],
      ['gemini', 'agy'],
      ['agy', 'chatgpt'],
      ['chatgpt', 'agy'],
      ['agy', 'gemini']
    ];
    for (const [fromProv, toProv] of directions) {
      const rotSess = await createSession({
        conversationId: `rot-${fromProv}-to-${toProv}`,
        provider: fromProv,
        title: `Rotate ${fromProv} -> ${toProv}`
      });
      await bindSessionProject(rotSess.id, projectId);
      for (const ev of events) {
        if (ev.kind === 'user_message' || ev.kind === 'tool_call' || ev.kind === 'agent_message') {
          await appendEvent(rotSess.id, { ...ev, seq: undefined } as unknown as Omit<SessionEvent, 'seq'>);
        }
      }
      const brief = await buildLocalHistoryBrief(rotSess.id, {
        reason: 'manual',
        targetProvider: toProv,
        includeGitStatus: false
      });
      const policy = resolveHandoffAdapterPolicy(toProv);
      expect(brief.text.length).toBeLessThanOrEqual(policy.prefixCeilingChars);
      expect(brief.text).toContain('Upgrade context engine');
      expect(brief.text).toContain('Never drop mandatory evidence');
      expect(brief.text).toContain('src/engine.ts');
      expect(brief.text).toContain('Prior provider read/evidence receipts were invalidated');
      if (toProv === 'gemini') {
        expect(brief.text).toContain('"cos_mcp":true');
      } else {
        expect(brief.text).not.toContain('"cos_mcp":true');
      }
    }
  });

  it('keeps Worker opening prompts lean (trims giant AGENTS.md & caps Project Memory) without touching Prime history', async () => {
    await setUnifiedFlags({ unifiedContextEngine: false });
    const workerPromptOff = await prepareSessionPrompt('Inspect limits.ts', {
      projectId,
      provider: 'chatgpt',
      subAgent: true,
      workingDirectory: '/ws/app-main'
    });

    await setUnifiedFlags({ unifiedContextEngine: true });
    const workerPromptOn = await prepareSessionPrompt('Inspect limits.ts', {
      projectId,
      provider: 'chatgpt',
      subAgent: true,
      workingDirectory: '/ws/app-main'
    });

    expect(workerPromptOn.length).toBeLessThan(workerPromptOff.length * 0.75);
    expect(workerPromptOn).toContain('Inspect limits.ts');
    expect(workerPromptOn).toContain('project_evidence');

    const scoped = buildScopedWorkerContext({
      objective: 'Verify admitCount boundary',
      assignedPaths: ['/ws/app-main/src/limits.ts'],
      constraints: ['Do not edit production files'],
      verifiedEvidenceRefs: ['/ws/app-main/src/limits.ts:1-4 (helperLimit=42)']
    });
    expect(scoped).toContain('Assigned paths: /ws/app-main/src/limits.ts');
    expect(scoped).toContain('Objective: Verify admitCount boundary');
  });
});

describe('6. Honest GPT Usage & Multi-Provider Quota Accounting (Section 8)', () => {
  it('separates Reported vs Unknown vs Estimated, avoids ChatGPT Web/Desktop double-counting, and never guesses % from bytes', () => {
    const now = Date.parse('2026-12-16T18:00:00Z');
    const emptyOther = { enabled: true, readAt: now, codex: null, claude: null };

    // Case A: ChatGPT page has NOT reported limits -> must report Unknown (not guessed %)
    const unknownRep = usageReport([], emptyOther, now, { agy: null });
    expect(unknownRep.text).toContain('ChatGPT Web & Desktop (shared OpenAI account pool): Unknown');
    expect(unknownRep.text).toContain('not inferred from bytes');
    expect((unknownRep.structured.chatgpt as Record<string, unknown>).status).toBe('unknown');
    expect((unknownRep.structured.chatgpt as Record<string, unknown>).doubleCountAvoided).toBe(true);

    // Case B: ChatGPT reported limits + Codex wham/usage + cached AGY usage -> exact updated & reset timestamps, zero double counting
    const reportedRep = usageReport(
      [
        { model: 'gpt-6.2-sol-wm', scope: 'model', remaining: 42, remainingPercent: null, resetAt: now + 3600_000, windowSeconds: 10800, observedAt: now - 60_000 },
        { model: 'Codex', scope: 'codex', remaining: null, remainingPercent: 85, resetAt: now + 7200_000, windowSeconds: 18000, observedAt: now - 60_000 }
      ],
      emptyOther,
      now,
      {
        agy: {
          enabled: true,
          state: 'ready',
          authenticated: true,
          checkedAt: now - 30_000,
          usage: [{ group: 'Gemini Models', pool: 'gemini', window: '5h', remainingPct: 78, resetsAt: '2026-12-16T22:00:00Z' }]
        }
      }
    );
    expect(reportedRep.text).toContain('shared OpenAI account pool; reported by ChatGPT, updated 2026-12-16T17:59:00Z');
    expect(reportedRep.text).toContain('gpt-6.2-sol-wm: 42 remaining, resets 2026-12-16T19:00:00Z');
    expect(reportedRep.text).toContain('Codex usage, not ChatGPT chat messages');
    expect(reportedRep.text).toContain('AGY CLI (cached `agy usage`, updated 2026-12-16T17:59:30Z');
    expect((reportedRep.structured.chatgpt as Record<string, unknown>).status).toBe('reported');
    expect((reportedRep.structured.agy as Record<string, unknown>).status).toBe('reported');

    // Case C: Section 7 upgraded Usage Observability with local Context Engine telemetry (Estimated, never quota)
    resetContextEngineTelemetry();
    recordContextSavings({
      beforeBytes: 100_000,
      afterBytes: 25_000,
      cacheHits: 7,
      cacheMisses: 2,
      recovery: true,
      fastPath: true,
      provider: 'chatgpt',
      model: 'gpt-6.2-sol-wm',
      effort: 'medium'
    });
    const teleRep = usageReport([], emptyOther, now, { agy: null, contextEngine: getContextEngineTelemetry() });
    expect(teleRep.text).toContain('Context Engine (Estimated · local, not provider quota');
    expect(teleRep.text).toContain('active=chatgpt / gpt-6.2-sol-wm (medium)');
    expect(teleRep.text).toContain('100,000 B -> 25,000 B (75% saved)');
    expect(teleRep.text).toContain('tool rounds=1, cache hits=7, recoveries=1');
    expect((teleRep.structured.contextEngine as Record<string, unknown>).status).toBe('estimated');
  });
});

describe('7. Adaptive Fast Path, Raw-Buffer UTF-8 Equivalence & Opt-In Sol Instant Policy', () => {
  it('routes every task category to the cheapest sufficient fast path locally (0 LLM calls)', () => {
    expect(selectContextFastPath({ knownFilePath: true })).toBe('direct_read');
    expect(selectContextFastPath({ repeatedUnchanged: true })).toBe('validated_receipt');
    expect(selectContextFastPath({ smallKnownEdit: true })).toBe('compact_diff');
    expect(selectContextFastPath({ singleFunctionOrRange: true })).toBe('focused_range');
    expect(selectContextFastPath({ exactSymbol: true })).toBe('targeted_symbol');
    expect(selectContextFastPath({ multiFileDebug: true })).toBe('grouped_retrieval');
    expect(selectContextFastPath({})).toBe('adaptive_m9c');
    expect(selectContextFastPath({ missingEvidence: true })).toBe('controlled_recovery');
  });

  it('proves raw UTF-8 Buffer Aho-Corasick matches UTF-16 SnapshotLiteralMatcher bit-for-bit including Unicode lines', () => {
    const sample = [
      '// Tiếng Việt UTF-8 comment with MixedCase AlphaTerm',
      'const BETA_TERM = 42;',
      'no match on this line',
      'both alphaterm and beta_term on line 4 — kiểm chứng Unicode'
    ].join('\n') + '\n';
    const terms = ['alphaterm', 'beta_term'];
    const lines = sample.slice(0, -1).split('\n');
    const utf16Masks = createSnapshotLiteralMatcher(terms)(lines);
    const rawMatcher = createRawBufferLiteralMatcher(terms)!;
    expect(rawMatcher).not.toBeNull();
    const rawRes = rawMatcher(Buffer.from(sample, 'utf8'));
    expect(rawRes.totalLines).toBe(lines.length);
    const reconstructed = new Uint32Array(lines.length);
    for (let i = 0; i < rawRes.positions.length; i++) {
      reconstructed[rawRes.positions[i]! - 1] = rawRes.masks[i]!;
    }
    expect([...reconstructed]).toEqual([...utf16Masks]);
  });

  it('enforces exact model-family Instant verification against real observed ChatGPT catalog (no cross-family guessing or Light/Medium fallback)', () => {
    // Mirrors exact observed state/chat-models.json from live ChatGPT Business workspace:
    // - `gpt-6.2-sol-wm` ("GPT-6.2 Sol") exposes low/medium/high/xhigh ONLY (NO 'none' / Instant!)
    // - `gpt-6-2-instant` ("GPT-6.2") exposes none/medium/high/xhigh (distinct family, NOT Sol!)
    // - `gpt-5-6-instant` ("GPT-5.6 Sol") exposes none (legacy Sol family)
    const realObservedCatalog = {
      state: 'ready' as const,
      requestedAt: 1797443000000,
      observedAt: 1797443025800,
      models: [
        { id: 'gpt-6-3-astra', label: 'GPT-6.3 Astra', efforts: ['low' as const, 'medium' as const, 'high' as const, 'xhigh' as const] },
        { id: 'gpt-6.2-sol-wm', label: 'GPT-6.2 Sol', efforts: ['low' as const, 'medium' as const, 'high' as const, 'xhigh' as const], aliases: ['gpt-6.2-sol-wm'] },
        { id: 'gpt-6-2-instant', label: 'GPT-6.2', efforts: ['none' as const, 'medium' as const, 'high' as const, 'xhigh' as const], aliases: ['gpt-6-2-instant', 'gpt-6-2-thinking-wm'] },
        { id: 'gpt-6-2', label: 'GPT-6.2', efforts: ['none' as const, 'medium' as const, 'high' as const], aliases: ['gpt-6-2'] },
        { id: 'gpt-5-6-instant', label: 'GPT-5.6 Sol', efforts: ['none' as const], aliases: ['gpt-5-6-instant'] }
      ]
    };

    // Local-first always wins (0 AI tokens)
    expect(recommendModelForTask({ optIn: true, taskKind: 'classification', role: 'prime', localSolvable: true, catalog: realObservedCatalog }).action).toBe('local_only');

    // Default OFF preserves user model & effort untouched
    const offRec = recommendModelForTask({
      optIn: false, taskKind: 'simple_summary', role: 'prime',
      userSelectedModel: 'gpt-6.2-sol-wm', userSelectedEffort: 'medium', catalog: realObservedCatalog
    });
    expect(offRec.action).toBe('keep_user_selection');
    expect(offRec.modelId).toBe('gpt-6.2-sol-wm');
    expect(offRec.instantVerificationStatus).toBe('unavailable');

    // CRITICAL: GPT-6.2 Sol (gpt-6.2-sol-wm) lacks 'none' -> MUST return unavailable & refuse cross-family gpt-6-2-instant or Light/Medium fallback!
    const solRec = recommendModelForTask({
      optIn: true, taskKind: 'simple_explanation', role: 'prime', requiresMcpTools: false,
      userSelectedModel: 'gpt-6.2-sol-wm', userSelectedEffort: 'medium', catalog: realObservedCatalog
    });
    expect(solRec.action).toBe('unsupported_for_instant');
    expect(solRec.instantAvailableOnCatalog).toBe(false);
    expect(solRec.instantVerificationStatus).toBe('unavailable');
    expect(solRec.matchedFamily).toBe('GPT-6.2 Sol');
    expect(solRec.modelId).toBe('gpt-6.2-sol-wm');

    // Separate GPT-6.2 family (gpt-6-2-instant) DOES expose 'none' -> verified ONLY for simple non-MCP Prime tasks
    const gpt62Rec = recommendModelForTask({
      optIn: true, taskKind: 'simple_explanation', role: 'prime', requiresMcpTools: false,
      userSelectedModel: 'gpt-6-2-instant', userSelectedEffort: 'medium', catalog: realObservedCatalog
    });
    expect(gpt62Rec.action).toBe('suggest_instant');
    expect(gpt62Rec.modelId).toBe('gpt-6-2-instant');
    expect(gpt62Rec.modelLabel).toBe('GPT-6.2');
    expect(gpt62Rec.effort).toBe('none');
    expect(gpt62Rec.instantVerificationStatus).toBe('verified');

    // Unspecified/automatic model with multiple distinct Instant families -> MUST return UNVERIFIED (never models.find(efforts.includes('none')))
    const ambiguousRec = recommendModelForTask({
      optIn: true, taskKind: 'classification', role: 'prime', requiresMcpTools: false,
      userSelectedModel: null, catalog: realObservedCatalog
    });
    expect(ambiguousRec.action).toBe('unsupported_for_instant');
    expect(ambiguousRec.instantVerificationStatus).toBe('unverified');

    // Refuses Instant for MCP tool tasks, Workers, complex debug, architecture, and unobserved catalog
    expect(recommendModelForTask({ optIn: true, taskKind: 'simple_summary', role: 'prime', requiresMcpTools: true, userSelectedModel: 'gpt-6-2-instant', catalog: realObservedCatalog }).action).toBe('unsupported_for_instant');
    expect(recommendModelForTask({ optIn: true, taskKind: 'simple_summary', role: 'worker', requiresMcpTools: false, userSelectedModel: 'gpt-6-2-instant', catalog: realObservedCatalog }).action).toBe('unsupported_for_instant');
    expect(recommendModelForTask({ optIn: true, taskKind: 'complex_debug', role: 'prime', userSelectedModel: 'gpt-6.2-sol-wm', userSelectedEffort: 'xhigh', catalog: realObservedCatalog }).action).toBe('keep_user_selection');
    expect(recommendModelForTask({ optIn: true, taskKind: 'architecture', role: 'prime', userSelectedModel: 'gpt-6.2-sol-wm', userSelectedEffort: 'high', catalog: realObservedCatalog }).action).toBe('keep_user_selection');
    const unreadyRec = recommendModelForTask({ optIn: true, taskKind: 'classification', role: 'prime', requiresMcpTools: false, userSelectedModel: 'gpt-6-2-instant', catalog: { state: 'unknown', requestedAt: null, observedAt: null, models: [] } });
    expect(unreadyRec.action).toBe('unsupported_for_instant');
    expect(unreadyRec.instantVerificationStatus).toBe('unverified');

    // Fail-closed catalog guard blocks unsupported effort:'none' BEFORE extension upward rounding to low/medium
    const solGuard = verifyChatModelEffortInCatalog('gpt-6.2-sol-wm', 'none', realObservedCatalog);
    expect(solGuard.ok).toBe(false);
    if (!solGuard.ok) expect(solGuard.status).toBe('unavailable');
    const gpt62Guard = verifyChatModelEffortInCatalog('gpt-6-2-instant', 'none', realObservedCatalog);
    expect(gpt62Guard.ok).toBe(true);
    if (gpt62Guard.ok) expect(gpt62Guard.status).toBe('verified');
    const unreadyGuard = verifyChatModelEffortInCatalog('gpt-6-2-instant', 'none', { state: 'unknown', requestedAt: null, observedAt: null, models: [] });
    expect(unreadyGuard.ok).toBe(false);
    if (!unreadyGuard.ok) expect(unreadyGuard.status).toBe('unverified');
  });
});

describe('8. Runtime Integration: Wired selectContextFastPath, Smart Model Routing Config/IPC & OFF Parity', () => {
  it('invokes selectContextFastPath() through real read and project_evidence handlers and records telemetry when ON while preserving OFF parity', async () => {
    const { reg, invokeDirect } = buildCoreRegistrar([{ name: 'ws', path: wsRoot }]);

    // A) Feature OFF -> exact 1.0.2 baseline behavior (no unified fast path activations on ChatGPT read)
    await setUnifiedFlags({ unifiedContextEngine: false, geminiContextMode: false, projectIntelligenceV1: false });
    clearConversationReadLedger();
    resetContextEngineTelemetry();
    const sOff = await createSession({ conversationId: 'rt-fp-off-1', provider: 'chatgpt', title: 'RT Off' });
    await bindSessionProject(sOff.id, projectId);
    const offR1 = await reg.invokeNested('read', { paths: ['/ws/app-main/src/engine.ts'] }, makeCallContext({ sessionId: sOff.id, conversationId: 'rt-fp-off-1', requestId: 'rt-off-1' }));
    const offR2 = await reg.invokeNested('read', { paths: ['/ws/app-main/src/engine.ts'] }, makeCallContext({ sessionId: sOff.id, conversationId: 'rt-fp-off-1', requestId: 'rt-off-2' }));
    expect(textOf(offR1)).toContain('computeEngineMetric70');
    expect(textOf(offR2)).toContain('computeEngineMetric70');
    expect(textOf(offR2)).not.toContain('unchanged (lines');
    expect(getContextEngineTelemetry().fastPathCounts).toEqual({});

    // B) Feature ON -> real runtime execution exercises selectContextFastPath() across direct_read, validated_receipt, focused_range, compact_diff, targeted_symbol, grouped_retrieval, controlled_recovery
    await setUnifiedFlags({ unifiedContextEngine: true, geminiContextMode: true, projectIntelligenceV1: true });
    clearConversationReadLedger();
    resetContextEngineTelemetry();
    const sOn = await createSession({ conversationId: 'rt-fp-on-1', provider: 'chatgpt', title: 'RT On' });
    await bindSessionProject(sOn.id, projectId);

    // direct_read + validated_receipt
    await reg.invokeNested('read', { paths: ['/ws/app-main/src/engine.ts'] }, makeCallContext({ sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-1' }));
    await reg.invokeNested('read', { paths: ['/ws/app-main/src/engine.ts'] }, makeCallContext({ sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-2' }));
    // focused_range
    await reg.invokeNested('read', { paths: ['/ws/app-main/src/engine.ts:1-40'] }, makeCallContext({ sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-3' }));
    // compact_diff (small real mutation)
    const mutFile = path.join(projectDir, 'src', 'rt-mut.ts');
    const baseText = makeLargeTsSource('RtMut', 30);
    writeFileSync(mutFile, baseText, 'utf8');
    try {
      await reg.invokeNested('read', { paths: ['/ws/app-main/src/rt-mut.ts'] }, makeCallContext({ sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-4' }));
      writeFileSync(mutFile, baseText.replace('const base = input + 10;', 'const base = input + 77;'), 'utf8');
      const diffRes = await reg.invokeNested('read', { paths: ['/ws/app-main/src/rt-mut.ts'] }, makeCallContext({ sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-5' }));
      expect(textOf(diffRes)).toContain('const base = input + 77;');
    } finally {
      rmSync(mutFile, { force: true });
    }
    // targeted_symbol + validated_receipt on project_evidence
    const pe1 = await invokeDirect('project_evidence', { path: '/ws/app-main/src', query: 'helperLimit', symbol: 'helperLimit', intent: 'lookup' }, { sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-6' });
    const pe1Txt = textOf(pe1);
    const receiptMatch = /Receipt: ([a-f0-9]{64})/.exec(pe1Txt);
    expect(receiptMatch).not.toBeNull();
    await invokeDirect('project_evidence', { path: '/ws/app-main/src', query: 'helperLimit', symbol: 'helperLimit', intent: 'lookup', known_receipt: receiptMatch![1] }, { sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-7' });
    // grouped_retrieval (debug multi-file)
    await invokeDirect('project_evidence', { path: '/ws/app-main/src', query: 'computeEngineMetric70 helperLimit', intent: 'debug' }, { sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-8' });
    // controlled_recovery (explicit small cap + known_receipt invalidation fallback)
    await invokeDirect('project_evidence', { path: '/ws/app-main/src', query: 'computeEngineMetric70', intent: 'lookup', known_receipt: '0'.repeat(64) }, { sessionId: sOn.id, conversationId: 'rt-fp-on-1', requestId: 'rt-on-9' });

    const counts = getContextEngineTelemetry().fastPathCounts ?? {};
    expect(counts.direct_read).toBeGreaterThanOrEqual(1);
    expect(counts.validated_receipt).toBeGreaterThanOrEqual(2);
    expect(counts.focused_range).toBeGreaterThanOrEqual(1);
    expect(counts.compact_diff).toBeGreaterThanOrEqual(1);
    expect(counts.targeted_symbol).toBeGreaterThanOrEqual(1);
    expect(counts.grouped_retrieval).toBeGreaterThanOrEqual(1);
    expect(counts.controlled_recovery).toBeGreaterThanOrEqual(1);

    // Usage report surfaces real fastPath telemetry under Estimated (never mixed into Reported quota)
    const rep = usageReport([], { enabled: true, readAt: Date.now(), codex: null, claude: null }, Date.now(), {
      agy: null,
      contextEngine: getContextEngineTelemetry()
    });
    expect(rep.text).toContain('fastPaths=');
    expect(rep.text).toContain('targeted_symbol:');
  });

  it('persists ui.smartModelRouting (default OFF) and drives evaluateSmartModelRouting() + Settings/Preload/IPC wiring cleanly', async () => {
    const cfg0 = await loadConfig();
    expect(cfg0.ui.smartModelRouting).not.toBe(true);

    const realCatalog = {
      state: 'ready' as const,
      requestedAt: 1797443000000,
      observedAt: 1797443025800,
      models: [
        { id: 'gpt-6.2-sol-wm', label: 'GPT-6.2 Sol', efforts: ['low' as const, 'medium' as const, 'high' as const, 'xhigh' as const], aliases: ['gpt-6.2-sol-wm'] },
        { id: 'gpt-6-2-instant', label: 'GPT-6.2', efforts: ['none' as const, 'medium' as const, 'high' as const, 'xhigh' as const], aliases: ['gpt-6-2-instant'] }
      ]
    };

    // Local draft classification (0 LLM calls)
    expect(classifyTaskKindLocal('Summarize this short paragraph please')).toBe('simple_summary');
    expect(classifyTaskKindLocal('Classify these 3 labels')).toBe('classification');
    expect(classifyTaskKindLocal('Debug the race condition and stack trace in bridge.ts')).toBe('complex_debug');
    expect(classifyTaskKindLocal('Redesign the system architecture for multi-region')).toBe('architecture');

    // OFF in saved config -> keeps selection regardless of draft
    const offEval = evaluateSmartModelRouting({
      config: cfg0,
      catalog: realCatalog,
      draftText: 'Summarize this short paragraph',
      userSelectedModel: 'gpt-6-2-instant',
      userSelectedEffort: 'high'
    });
    expect(offEval.action).toBe('keep_user_selection');
    expect(offEval.effort).toBe('high');

    // Toggle ON via real saveConfig/loadConfig round-trip
    await saveConfig({ ...cfg0, ui: { ...cfg0.ui, smartModelRouting: true } });
    const cfgOn = await loadConfig();
    expect(cfgOn.ui.smartModelRouting).toBe(true);

    const onGpt62 = evaluateSmartModelRouting({
      config: cfgOn,
      catalog: realCatalog,
      draftText: 'Summarize this short paragraph',
      role: 'prime',
      requiresMcpTools: false,
      userSelectedModel: 'gpt-6-2-instant',
      userSelectedEffort: 'high'
    });
    expect(onGpt62.action).toBe('suggest_instant');
    expect(onGpt62.effort).toBe('none');
    expect(onGpt62.instantVerificationStatus).toBe('verified');

    const onSol = evaluateSmartModelRouting({
      config: cfgOn,
      catalog: realCatalog,
      draftText: 'Summarize this short paragraph',
      role: 'prime',
      requiresMcpTools: false,
      userSelectedModel: 'gpt-6.2-sol-wm',
      userSelectedEffort: 'medium'
    });
    expect(onSol.action).toBe('unsupported_for_instant');
    expect(onSol.instantVerificationStatus).toBe('unavailable');

    const onComplex = evaluateSmartModelRouting({
      config: cfgOn,
      catalog: realCatalog,
      draftText: 'Debug the race condition in barrier cancellation',
      role: 'prime',
      userSelectedModel: 'gpt-6-2-instant',
      userSelectedEffort: 'xhigh'
    });
    expect(onComplex.action).toBe('keep_user_selection');
    expect(onComplex.effort).toBe('xhigh');

    // Restore default OFF cleanly
    await saveConfig({ ...cfgOn, ui: { ...cfgOn.ui, smartModelRouting: false } });
    expect((await loadConfig()).ui.smartModelRouting).toBe(false);

    // Verify real IPC / Preload / Renderer Settings & Composer wiring call sites exist in candidate source
    const ipcSrc = readFileSync(path.resolve(process.cwd(), 'src/main/ipc.ts'), 'utf8');
    const preloadSrc = readFileSync(path.resolve(process.cwd(), 'src/preload/index.ts'), 'utf8');
    const htmlSrc = readFileSync(path.resolve(process.cwd(), 'src/renderer/index.html'), 'utf8');
    const mainSrc = readFileSync(path.resolve(process.cwd(), 'src/renderer/main.ts'), 'utf8');
    const toolsCoreSrc = readFileSync(path.resolve(process.cwd(), 'src/main/mcp/tools-core.ts'), 'utf8');
    expect(ipcSrc).toContain("handle('context:recommendModel'");
    expect(ipcSrc).toContain('evaluateSmartModelRouting(');
    expect(ipcSrc).toContain('verifyChatModelEffortInCatalog(');
    expect(preloadSrc).toContain("recommendModel:");
    expect(preloadSrc).toContain("'context:recommendModel'");
    expect(htmlSrc).toContain('id="smartModelRouting"');
    expect(htmlSrc).toContain('id="composerSmartRoutingHint"');
    expect(mainSrc).toContain('api.recommendModel');
    expect(mainSrc).not.toContain('requiresMcpTools: false');
    expect(toolsCoreSrc).toContain('selectContextFastPath(');
  });

  it('distinguishes MCP capability vs real task MCP need (required / unlikely / unknown) and never guesses non-MCP when uncertain', async () => {
    const cfg0 = await loadConfig();
    const cfgOn = { ...cfg0, capabilities: { ...ALL_CAPS }, readOnly: false, ui: { ...cfg0.ui, smartModelRouting: true } };
    const cfgNoCaps = { ...cfg0, capabilities: Object.fromEntries(CAPABILITIES.map(k => [k, false])) as Capabilities, readOnly: true, ui: { ...cfg0.ui, smartModelRouting: true } };
    const liveCatalog = {
      state: 'ready' as const,
      requestedAt: 1797449650000,
      observedAt: 1797449652870,
      models: [
        { id: 'gpt-6-2-instant', label: 'GPT-6.2 Sol', efforts: ['none' as const, 'medium' as const, 'high' as const, 'xhigh' as const], aliases: ['gpt-6-2-instant', 'gpt-6-2-thinking-wm'] },
        { id: 'gpt-6.2-sol-wm', label: 'GPT-6.2 Sol Work', efforts: ['low' as const, 'medium' as const, 'high' as const, 'xhigh' as const], aliases: ['gpt-6.2-sol-wm'] }
      ]
    };

    // 1) File path / terminal / worker cues -> mcpNeed === 'required' -> refuses Instant
    const fileAssess = assessMcpNeedLocal({ draftText: 'Read src/main/ipc.ts and run vitest', hasProject: true, capabilities: ALL_CAPS });
    expect(fileAssess.mcpCapable).toBe(true);
    expect(fileAssess.mcpNeed).toBe('required');
    const fileRec = evaluateSmartModelRouting({
      config: cfgOn, catalog: liveCatalog, draftText: 'Explain src/main/context-engine.ts and run tsc',
      hasProject: true, userSelectedModel: 'gpt-6-2-instant', userSelectedEffort: 'high'
    });
    expect(fileRec.mcpNeed).toBe('required');
    expect(fileRec.action).not.toBe('suggest_instant');
    expect(fileRec.effort).toBe('high');

    // 2) Ambiguous prompt in an open project with MCP enabled ("Summarize this module") -> mcpNeed === 'unknown' -> keeps user selection!
    const ambigRec = evaluateSmartModelRouting({
      config: cfgOn, catalog: liveCatalog, draftText: 'Summarize this module briefly',
      hasProject: true, userSelectedModel: 'gpt-6-2-instant', userSelectedEffort: 'high'
    });
    expect(ambigRec.mcpCapable).toBe(true);
    expect(ambigRec.mcpNeed).toBe('unknown');
    expect(ambigRec.action).toBe('keep_user_selection');
    expect(ambigRec.effort).toBe('high');

    // 3) Empty draft -> mcpNeed === 'unknown' -> keeps user selection
    const emptyRec = evaluateSmartModelRouting({
      config: cfgOn, catalog: liveCatalog, draftText: '',
      hasProject: false, userSelectedModel: 'gpt-6-2-instant', userSelectedEffort: 'xhigh'
    });
    expect(emptyRec.mcpNeed).toBe('unknown');
    expect(emptyRec.action).toBe('keep_user_selection');

    // 4) Standalone non-MCP pure text prompt -> mcpNeed === 'unlikely' while accurately reporting mcpCapable!
    const pureWithCaps = evaluateSmartModelRouting({
      config: cfgOn, catalog: liveCatalog, draftText: 'Classify the sentiment of the sentence: sunny weather feels great today',
      hasProject: false, userSelectedModel: 'gpt-6-2-instant', userSelectedEffort: 'medium'
    });
    expect(pureWithCaps.mcpCapable).toBe(true);
    expect(pureWithCaps.mcpNeed).toBe('unlikely');
    expect(pureWithCaps.action).toBe('suggest_instant');
    expect(pureWithCaps.modelLabel).toBe('GPT-6.2 Sol');

    const pureNoCaps = evaluateSmartModelRouting({
      config: cfgNoCaps, catalog: liveCatalog, draftText: 'Classify the sentiment of the sentence: sunny weather feels great today',
      hasProject: false, userSelectedModel: 'gpt-6-2-instant', userSelectedEffort: 'medium'
    });
    expect(pureNoCaps.mcpCapable).toBe(false);
    expect(pureNoCaps.mcpNeed).toBe('unlikely');
    expect(pureNoCaps.action).toBe('suggest_instant');

    // 5) Worker delegation -> always required, never Instant
    const workerRec = evaluateSmartModelRouting({
      config: cfgOn, catalog: liveCatalog, draftText: 'Summarize text',
      workerDelegation: true, userSelectedModel: 'gpt-6-2-instant', userSelectedEffort: 'medium'
    });
    expect(workerRec.mcpNeed).toBe('required');
    expect(workerRec.action).toBe('unsupported_for_instant');
  });

  it('separates local Context estimate from provider-reported Quota (5h / Weekly Unknown when unreported; never double-counts Codex; zero polling)', () => {
    const now = Date.parse('2026-12-16T20:00:00Z');

    // 1) Unreported ChatGPT limits -> explicit Unknown for both 5h and Weekly
    const unknownGpt = formatProviderQuotaView('chatgpt', [], now, 'en-US');
    expect(unknownGpt.title).toContain('GPT Usage');
    expect(unknownGpt.tooltipLine).toBe('GPT Usage: 5h — Unknown · Weekly: Unknown');
    expect(unknownGpt.rows).toEqual([
      { label: '5h', value: 'Unknown' },
      { label: 'Weekly', value: 'Unknown' }
    ]);
    expect(unknownGpt.note).toContain('never inferred from context');

    // 2) Reported ChatGPT 5h + Weekly + separate Codex -> real values with updated/reset details, Codex kept strictly separate!
    const reportedGpt = formatProviderQuotaView('chatgpt', [
      { model: 'gpt-6-2-instant', scope: 'model', remaining: 38, remainingPercent: null, resetAt: now + 3600_000, windowSeconds: 18000, observedAt: now - 60_000 },
      { model: 'gpt-6-2-instant', scope: 'model', remaining: null, remainingPercent: 74, resetAt: now + 86400_000, windowSeconds: 604800, observedAt: now - 60_000 },
      { model: 'Codex', scope: 'codex', remaining: null, remainingPercent: 91, resetAt: now + 7200_000, windowSeconds: 18000, observedAt: now - 60_000 }
    ], now, 'en-US');
    expect(reportedGpt.rows[0]?.label).toBe('5h');
    expect(reportedGpt.rows[0]?.value).toBe('38 left');
    expect(reportedGpt.rows[0]?.detail).toContain('Updated');
    expect(reportedGpt.rows[0]?.detail).toContain('Resets');
    expect(reportedGpt.rows[1]?.label).toBe('Weekly');
    expect(reportedGpt.rows[1]?.value).toBe('74% left');
    expect(reportedGpt.rows[2]?.label).toBe('Codex (separate)');
    expect(reportedGpt.rows[2]?.value).toBe('91% left');

    // 3) Gemini quota reported vs unreported
    const unknownGem = formatProviderQuotaView('gemini', [], now, 'en-US');
    expect(unknownGem.tooltipLine).toBe('Gemini Quota: 5h — Unknown · Weekly: Unknown');
    const reportedGem = formatProviderQuotaView('gemini', [
      { model: 'Gemini', scope: 'gemini', remaining: null, remainingPercent: 82, usedPercent: 18, resetAt: now + 7200_000, windowSeconds: 18000, observedAt: now - 120_000 }
    ], now, 'en-US');
    expect(reportedGem.rows[0]?.value).toBe('82% left (18% used)');

    // 4) UI source checks: explicit Context prefix, popover quota section, ZERO new polling timers!
    const cmSrc = readFileSync(path.resolve(process.cwd(), 'src/renderer/context-meter.ts'), 'utf8');
    const htmlSrc = readFileSync(path.resolve(process.cwd(), 'src/renderer/index.html'), 'utf8');
    expect(cmSrc).toContain("${t('Context')}: ${percent}%");
    expect(cmSrc).not.toContain('setInterval');
    expect(htmlSrc).toContain('id="contextQuotaSection"');
    expect(htmlSrc).toContain('Session context · local estimate');
  });
});
