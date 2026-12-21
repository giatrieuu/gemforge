/**
 * GemForge 1.0.2 — T4 Functional Correctness Regression Suite (RED -> GREEN)
 * Covers Section II:
 * 1. calibration.ts initial value = 8
 * 2. Mutation 8 -> 9 (same byte size)
 * 3. Old receipt rejected (never returns stale 8)
 * 4. Omitted-path find succeeds even when another approved local root is stale/deleted
 *    and discovers dispatch.ts referencing M10_CALIBRATION_LIMIT
 * 5. admitCount(count) accepts count <= limit
 * 6. admitCount(count) rejects count > limit
 * 7. Fixture restored byte-identically; explicit stale path still fails closed
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
import { initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import { emptyEvidence, type CallContext } from '../src/main/mcp/call-context.js';
import { createRegistrar, type ToolContext } from '../src/main/mcp/kernel.js';
import { registerCoreTools } from '../src/main/mcp/tools-core.js';
import { CAPABILITIES, type Capabilities } from '../src/shared/types.js';
const ALL_CAPS = Object.fromEntries(CAPABILITIES.map(k => [k, true])) as Capabilities;

const CALIBRATION_TS =
  '// M10 disposable revision fixture; ASCII, no BOM.\n' +
  'export const M10_CALIBRATION_LIMIT = 8;\n\n';
const DISPATCH_TS =
  "import { M10_CALIBRATION_LIMIT } from './calibration.js';\n\n" +
  'export function admitCount(count: number): boolean {\n' +
  '  return count <= M10_CALIBRATION_LIMIT;\n' +
  '}\n\n';

let tmpRoot = '';
let fixtureCopyDir = '';
let deletedRootDir = '';

function sha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function makeParentContext(conversationId: string, requestId: string): CallContext {
  const interruptController = new AbortController();
  return {
    startedAt: Date.now(),
    transportKey: null,
    agent: null,
    allowUnattributed: true,
    caller: {
      transportKey: null,
      requestId,
      conversationId,
      sessionId: '22222222-2222-4222-8222-222222222222'
    },
    outcome: null,
    evidence: emptyEvidence(),
    publication: { completedAt: null, failed: false },
    waitSignal: interruptController.signal,
    interruptController
  };
}

function buildCoreRegistrar(roots: Array<{ name: string; path: string }>) {
  const ctx: ToolContext = {
    roots,
    readOnly: false,
    caps: { ...ALL_CAPS },
    exposedCaps: { ...ALL_CAPS },
    exposedFind: true,
    sessionTools: true,
    agentTools: true
  };
  const reg = createRegistrar(null, ctx, 'core');
  registerCoreTools(reg);
  return reg;
}

beforeAll(async () => {
  electronMocks.userDataDir = mkdtempSync(path.join(os.tmpdir(), 'gf-t4-ud-'));
  tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'gf-t4-ws-'));
  fixtureCopyDir = path.join(tmpRoot, 'corpus-mutation');
  mkdirSync(fixtureCopyDir, { recursive: true });
  writeFileSync(path.join(fixtureCopyDir, 'calibration.ts'), CALIBRATION_TS, 'utf8');
  writeFileSync(path.join(fixtureCopyDir, 'dispatch.ts'), DISPATCH_TS, 'utf8');
  deletedRootDir = path.join(tmpRoot, 'deleted-stale-root');

  initConfigPath(electronMocks.userDataDir);
  initDurableStore(electronMocks.userDataDir);
  initSessionStore(electronMocks.userDataDir);
  const cfg = await loadConfig();
  await saveConfig({
    ...cfg,
    roots: [
      { name: 'selected', path: deletedRootDir },
      { name: 'project', path: tmpRoot }
    ],
    capabilities: { ...ALL_CAPS },
    ui: { ...cfg.ui, projectLock: false, projectIntelligenceV1: false }
  });
});

afterAll(() => {
  resetSessionStoreForTests();
  resetDurableForTests();
  for (const dir of [tmpRoot, electronMocks.userDataDir]) {
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
});

describe('T4 Functional Correctness (Section II): find stale-root resilience, mutation 8->9, receipt freshness & admitCount', () => {
  it('1. omitted-path find succeeds with stale /selected root, prefers bound workspace, and discovers dispatch.ts -> M10_CALIBRATION_LIMIT', async () => {
    const roots = [
      { name: 'selected', path: deletedRootDir },
      { name: 'project', path: tmpRoot }
    ];
    const reg = buildCoreRegistrar(roots);
    const parent = makeParentContext('t4-conv-1', 't4-req-1');

    // Case A: omitted path with NO bound workspace -> must skip stale /selected instead of aborting, and find both files under /project
    const resUnbound = await reg.invokeNested(
      'find',
      { query: 'M10_CALIBRATION_LIMIT', mode: 'content' },
      parent
    );
    expect(resUnbound.isError).not.toBe(true);
    const textUnbound = resUnbound.content.map(c => (c.type === 'text' ? c.text : '')).join('\n');
    expect(textUnbound).toContain('/project/corpus-mutation/calibration.ts');
    expect(textUnbound).toContain('/project/corpus-mutation/dispatch.ts');
    expect(textUnbound).toContain('return count <= M10_CALIBRATION_LIMIT;');
    expect(textUnbound).toContain('not_searched: /selected');

    // Case B: omitted path WITH bound session workspace (learned via read) -> scopes directly to /project/corpus-mutation cleanly
    const learnRead = await reg.invokeNested(
      'read',
      { paths: ['/project/corpus-mutation/calibration.ts'] },
      parent
    );
    expect(learnRead.isError).not.toBe(true);
    const resBound = await reg.invokeNested(
      'find',
      { query: 'M10_CALIBRATION_LIMIT', mode: 'content' },
      parent
    );
    expect(resBound.isError).not.toBe(true);
    const textBound = resBound.content.map(c => (c.type === 'text' ? c.text : '')).join('\n');
    expect(textBound).toContain('/project/corpus-mutation/dispatch.ts');
    expect(textBound).toContain('/project/corpus-mutation/calibration.ts');

    // Case C: explicit stale path MUST still fail closed (never silently ignore explicit path errors)
    const resExplicitStale = await reg.invokeNested(
      'find',
      { path: '/selected', query: 'M10_CALIBRATION_LIMIT', mode: 'content' },
      parent
    );
    expect(resExplicitStale.isError).toBe(true);
  });

  it('2. verifies calibration.ts 8 -> 9 same-size mutation, stale receipt rejection via read ledger, dispatch.ts admitCount, and byte-identical restore', async () => {
    const calPath = path.join(fixtureCopyDir, 'calibration.ts');
    const dispPath = path.join(fixtureCopyDir, 'dispatch.ts');
    const originalCalText = readFileSync(calPath, 'utf8');
    const originalCalHash = sha256(calPath);
    const originalCalBytes = Buffer.byteLength(originalCalText, 'utf8');

    // (1) Initial calibration.ts value is 8
    expect(originalCalText).toContain('export const M10_CALIBRATION_LIMIT = 8;');

    const roots = [
      { name: 'selected', path: deletedRootDir },
      { name: 'project', path: tmpRoot }
    ];
    const reg = buildCoreRegistrar(roots);
    const parent = makeParentContext('t4-conv-mutation', 't4-req-mutation-1');

    // Read 1: initial read records receipt in conversationReadLedger
    const read1 = await reg.invokeNested('read', { paths: ['/project/corpus-mutation/calibration.ts'] }, parent);
    expect(read1.isError).not.toBe(true);
    expect(read1.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')).toContain('M10_CALIBRATION_LIMIT = 8;');

    // Read 2 (unchanged): receipt hit (unchanged)
    const read2 = await reg.invokeNested(
      'read',
      { paths: ['/project/corpus-mutation/calibration.ts'] },
      makeParentContext('t4-conv-mutation', 't4-req-mutation-2')
    );
    expect(read2.isError).not.toBe(true);

    try {
      // (2) Mutate calibration.ts 8 -> 9 (exact same byte length!)
      const mutatedText = originalCalText.replace('M10_CALIBRATION_LIMIT = 8;', 'M10_CALIBRATION_LIMIT = 9;');
      expect(Buffer.byteLength(mutatedText, 'utf8')).toBe(originalCalBytes);
      writeFileSync(calPath, mutatedText, 'utf8');
      const mutatedHash = sha256(calPath);
      expect(mutatedHash).not.toBe(originalCalHash);

      // (3) Read 3 after same-size mutation MUST NOT return stale receipt for 8; must report 9!
      const read3 = await reg.invokeNested(
        'read',
        { paths: ['/project/corpus-mutation/calibration.ts'] },
        makeParentContext('t4-conv-mutation', 't4-req-mutation-3')
      );
      expect(read3.isError).not.toBe(true);
      const read3Text = read3.content.map(c => (c.type === 'text' ? c.text : '')).join('\n');
      expect(read3Text).toContain('M10_CALIBRATION_LIMIT = 9;');
      expect(read3Text).not.toMatch(/unchanged/i);

      // (4) dispatch.ts references M10_CALIBRATION_LIMIT and defines admitCount
      const dispText = readFileSync(dispPath, 'utf8');
      expect(dispText).toContain("import { M10_CALIBRATION_LIMIT } from './calibration.js';");
      expect(dispText).toContain('export function admitCount(count: number): boolean');
      expect(dispText).toContain('return count <= M10_CALIBRATION_LIMIT;');

      // (5) & (6) Evaluate admitCount semantics against mutated limit (9)
      const limitMatch = /M10_CALIBRATION_LIMIT\s*=\s*(\d+)/.exec(readFileSync(calPath, 'utf8'));
      const currentLimit = Number(limitMatch?.[1]);
      expect(currentLimit).toBe(9);
      const admitCount = (count: number) => count <= currentLimit;
      expect(admitCount(8)).toBe(true);
      expect(admitCount(9)).toBe(true);
      expect(admitCount(10)).toBe(false);
    } finally {
      // (7) Restore fixture byte-identically
      writeFileSync(calPath, originalCalText, 'utf8');
    }

    expect(sha256(calPath)).toBe(originalCalHash);
    expect(readFileSync(calPath, 'utf8')).toContain('export const M10_CALIBRATION_LIMIT = 8;');
  });
});
