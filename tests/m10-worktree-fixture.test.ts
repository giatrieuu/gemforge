/**
 * GemForge 1.0.2 — M10 Worktree Fixture Offline Verification (Self-Contained)
 *
 * Verifies against the REAL src/main/worktrees/index.ts (zero Git mocking, zero runtime changes,
 * zero hardcoded workspace/outputs paths — portable across any developer PC):
 *  1. Untracked nested subdir inside a Git repo is STILL legitimately rejected
 *     with WORKTREE_PROJECT_NOT_IN_BASE (project isolation preserved).
 *  2. Standalone Git fixture repo passes all 6 checks:
 *     - Project discovery
 *     - Base revision resolution
 *     - Isolated worktree creation
 *     - Worker workspace resolution & lease validation
 *     - Exact byte-identical worker-check.ts availability (SHA-256 7afbf7dd..., 37 * 29 = 1073)
 *     - Full cleanup & branch removal with zero residue
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  allocWorkerWorkspace,
  finalizeWorkerWorkspace,
  prepareWorkerWorkspaceSource,
  resetWorkerWorktreeRegistryForTests,
  validateWorkerWorkspaceLease,
  WorkerWorktreeError
} from '../src/main/worktrees/index.js';

const WORKER_CHECK_SOURCE =
  '// M10 disposable worker lifecycle fixture; ASCII, no BOM.\n' +
  'export const M10_ROWS = 37;\n' +
  'export const M10_COLUMNS = 29;\n' +
  'export function m10CellCount(): number {\n' +
  '  return M10_ROWS * M10_COLUMNS;\n' +
  '}\n\n';
const EXPECTED_WORKER_CHECK_SHA = '7afbf7dd3128fe61608a731cecce6c0a7949eefd51c992ffa8179d735852c8fa';

const shaFile = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'GemForge Test',
      GIT_AUTHOR_EMAIL: 'test@gemforge.local',
      GIT_COMMITTER_NAME: 'GemForge Test',
      GIT_COMMITTER_EMAIL: 'test@gemforge.local'
    }
  }).trim();
}

describe('M10 Worktree Compatibility & Standalone Git Worker Fixture', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    resetWorkerWorktreeRegistryForTests();
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ignore */ }
    }
  });

  function mkTempRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-m10-wt-'));
    tempDirs.push(dir);
    return dir;
  }

  it('1. Preserves runtime isolation: untracked nested corpus-worker inside parent repo is still rejected with WORKTREE_PROJECT_NOT_IN_BASE', async () => {
    const root = mkTempRoot();
    const parentRepo = path.join(root, 'parent-repo');
    const untrackedChild = path.join(parentRepo, 'untracked-nested', 'corpus-worker');
    fs.mkdirSync(untrackedChild, { recursive: true });
    git(parentRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(parentRepo, 'README.md'), '# parent\n', 'utf8');
    git(parentRepo, ['add', 'README.md']);
    git(parentRepo, ['commit', '-m', 'init parent']);
    fs.writeFileSync(path.join(untrackedChild, 'worker-check.ts'), WORKER_CHECK_SOURCE, 'utf8');

    const approvedRoots = [{ name: 'project', path: root }];
    const runId = crypto.randomUUID();
    await expect(
      allocWorkerWorkspace({
        runId,
        agentId: 'worker-99',
        primeWorkspace: {
          real: untrackedChild,
          virtual: '/project/parent-repo/untracked-nested/corpus-worker'
        },
        approvedRoots
      })
    ).rejects.toSatisfy((err: unknown) => err instanceof WorkerWorktreeError && err.code === 'WORKTREE_PROJECT_NOT_IN_BASE');
  });

  it('2. Standalone Git fixture passes project discovery, base revision, worktree creation, workspace resolution, exact worker-check.ts availability, and clean teardown', async () => {
    const root = mkTempRoot();
    const fixtureRepo = path.join(root, 'worker-fixture-repo');
    fs.mkdirSync(fixtureRepo, { recursive: true });
    git(fixtureRepo, ['init', '-b', 'main']);
    git(fixtureRepo, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(fixtureRepo, 'worker-check.ts'), WORKER_CHECK_SOURCE, 'utf8');
    git(fixtureRepo, ['add', 'worker-check.ts']);
    git(fixtureRepo, ['commit', '-m', 'init worker fixture']);

    expect(fs.existsSync(path.join(fixtureRepo, '.git'))).toBe(true);
    expect(shaFile(path.join(fixtureRepo, 'worker-check.ts'))).toBe(EXPECTED_WORKER_CHECK_SHA);

    const approvedRoots = [{ name: 'project', path: root }];
    const primeWorkspace = {
      real: fixtureRepo,
      virtual: '/project/worker-fixture-repo'
    };

    const prepared = await prepareWorkerWorkspaceSource(primeWorkspace, approvedRoots);
    expect(path.resolve(prepared.source.root)).toBe(path.resolve(fixtureRepo));
    expect(path.resolve(prepared.source.cwd)).toBe(path.resolve(fixtureRepo));
    expect(prepared.sourceStatus.dirty).toBe(false);
    const headOid = git(fixtureRepo, ['rev-parse', 'HEAD']);
    expect(prepared.baseOid).toBe(headOid);

    const runId = crypto.randomUUID();
    const agentId = 'worker-1';
    const lease = await allocWorkerWorkspace({
      runId,
      agentId,
      primeWorkspace,
      approvedRoots,
      preparedSource: prepared
    });

    try {
      expect(lease.newlyCreated).toBe(true);
      expect(lease.baseOid).toBe(headOid);

      const validated = await validateWorkerWorkspaceLease(lease, approvedRoots);
      expect(validated.workspace.virtual.startsWith('/project/')).toBe(true);
      expect(fs.existsSync(validated.workspace.real)).toBe(true);

      const wtFile = path.join(validated.workspace.real, 'worker-check.ts');
      expect(fs.existsSync(wtFile)).toBe(true);
      expect(shaFile(wtFile)).toBe(EXPECTED_WORKER_CHECK_SHA);
      const src = fs.readFileSync(wtFile, 'utf8');
      expect(src).toContain('37');
      expect(src).toContain('29');
    } finally {
      const res = await finalizeWorkerWorkspace({
        lease,
        reason: 'cancelled',
        discardChanges: true,
        branch: { mode: 'discard' }
      });
      expect(res.removed).toBe(true);
      expect(res.branchRemoved).toBe(true);
      expect(fs.existsSync(lease.worktreePath)).toBe(false);
    }

    const branches = git(fixtureRepo, ['branch', '--list'])
      .split(/\r?\n/)
      .map(s => s.replace(/^\*?\s*/, '').trim())
      .filter(Boolean);
    expect(branches).toEqual(['main']);
  });
});
