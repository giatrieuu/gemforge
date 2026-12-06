/**
 * Candidate-v13 verification tests:
 * 1. P2: native worker finish (`reconcileWorkerFinish`) and orphan quiescence finish in `bridge.ts`
 *    invoke `captureWorkerGitPorcelainSnapshot` when transitioning a worker to `sleeping`.
 * 2. `scripts/gf-live-canary.mjs --dry-run` validates CLI parsing, receipt pin validation,
 *    fixture verification, and cumulative send-budget ledger without launching the app.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

describe('candidate-v13 P2 porcelain snapshot & live canary harness', () => {
  it('captures worker git porcelain snapshots on both native-settle and orphan-quiescence sleep paths in bridge.ts', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'main', 'bridge.ts'), 'utf8');
    expect(src).toMatch(/import\s*\{\s*captureWorkerGitPorcelainSnapshot\s*\}\s*from\s*'\.\/agent-admission\.js'/);
    expect(src).toMatch(/staged\.commit\(\);\s*if\s*\(staged\.info\.state\s*===\s*'sleeping'\)\s*\{\s*await\s+captureWorkerGitPorcelainSnapshot\(staged\.info\);\s*\}/s);
    expect(src).toMatch(/if\s*\(finished\?\.report\)\s*\{\s*if\s*\(finished\.info\.state\s*===\s*'sleeping'\)\s*\{\s*await\s+captureWorkerGitPorcelainSnapshot\(finished\.info\);\s*\}/s);
  });

  it('passes node --check and --dry-run cleanly against a valid candidate receipt', async () => {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'gf-live-canary.mjs');
    execFileSync(process.execPath, ['--check', scriptPath], { cwd: REPO_ROOT, stdio: 'pipe' });

    const candidateDir = path.join(REPO_ROOT, 'outputs', 'gf-takeover-20261204', 'candidate-v12', 'win-unpacked');
    const receiptPath = path.join(REPO_ROOT, 'outputs', 'gf-takeover-20261204', 'receipts', 'g7-1-candidate-v12-receipt.json');
    const probePath = path.join(REPO_ROOT, 'outputs', 'gf-t0-t7-live-20261204', 'verify-candidate-t7.mjs');
    const fixturesPath = path.join(REPO_ROOT, 'outputs', 'gf-t0-t7-live-20261204', 'fixtures', 'fixtures-manifest.json');
    if (!fs.existsSync(candidateDir) || !fs.existsSync(receiptPath) || !fs.existsSync(probePath) || !fs.existsSync(fixturesPath)) {
      return;
    }

    const tmpOut = await makeTempDir('gf-canary-dry-');
    try {
      const stdout = execFileSync(
        process.execPath,
        [
          scriptPath,
          '--dry-run',
          '--candidate', candidateDir,
          '--receipt', receiptPath,
          '--out-dir', tmpOut,
          '--max-gemini-sends', '12',
          '--max-gpt-sends', '1',
          '--with-gpt-worker',
          '--enable-control-api',
          '--restore-config-flags'
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
      const parsed = JSON.parse(stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.candidate).toBe('candidate-v12');
      expect(parsed.plannedSteps).toEqual(['T0', 'T1', 'T2', 'T3b', 'T5b', 'T5c', 'T7']);
      expect(parsed.budget).toMatchObject({
        geminiSendsUsed: 0,
        geminiSendsMax: 12,
        gptSendsUsed: 0,
        gptSendsMax: 1,
        estimatedNormalPassGeminiSends: 5,
        estimatedNormalPassGptSends: 1
      });
      expect(parsed.privacyBoundary).toEqual({
        secretsBinRead: false,
        cosAppDataRead: false,
        tokenLogged: false,
        captchaBypass: false
      });
      // --dry-run must never write the ledger file or mutate disk.
      expect(fs.existsSync(path.join(tmpOut, 'send-budget-ledger.json'))).toBe(false);
    } finally {
      await removeTempDir(tmpOut);
    }
  });

  it('refuses targeting a chat-on-steroids userData directory', () => {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'gf-live-canary.mjs');
    let stderr = '';
    let status = 0;
    try {
      execFileSync(
        process.execPath,
        [
          scriptPath,
          '--dry-run',
          '--candidate', 'cand',
          '--receipt', 'rec.json',
          '--app-data-dir', path.join('C:', 'tmp', 'chat-on-steroids')
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      status = e.status ?? 1;
      stderr = String(e.stderr ?? '');
    }
    expect(status).toBe(2);
    expect(stderr).toContain('FORBIDDEN_COS_APPDATA_PATH');
  });
});
