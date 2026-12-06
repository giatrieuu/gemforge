import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import asar from '@electron/asar';
// @ts-expect-error untyped ESM script
import { extensionStamp } from '../scripts/write-extension-stamp.mjs';
import {
  analyzeAppLogShutdown,
  parseCliArgs,
  runCandidateProbe
// @ts-expect-error untyped ESM probe script
} from '../outputs/gf-t0-t7-live-20261204/verify-candidate-t7.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PROBE_PATH = path.join(REPO_ROOT, 'outputs', 'gf-t0-t7-live-20261204', 'verify-candidate-t7.mjs');
const V1_CAND = path.join(REPO_ROOT, 'outputs', 'gf-takeover-20261204', 'candidate-v1', 'win-unpacked');
const V1_RECEIPT = path.join(REPO_ROOT, 'outputs', 'gf-takeover-20261204', 'receipts', 'g7-1-candidate-receipt.json');
const V9_CAND = path.join(REPO_ROOT, 'outputs', 'gf-takeover-20261204', 'candidate-v9', 'win-unpacked');
const V9_RECEIPT = path.join(REPO_ROOT, 'outputs', 'gf-takeover-20261204', 'receipts', 'g7-1-candidate-v9-receipt.json');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(p: string): { bytes: number; sha256: string } {
  const buf = fs.readFileSync(p);
  return { bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
}

function buildValidShutdownLog(stamp: string, opts: { prevStamp?: string; reopenSameBuild?: boolean; dropComplete?: boolean } = {}): string {
  const lines: string[] = [];
  if (opts.prevStamp) {
    lines.push(
      '2026-12-04T11:00:00.000Z  info   app started',
      '2026-12-04T11:00:00.050Z  info   bridge listening on 127.0.0.1:28765',
      `2026-12-04T11:00:01.000Z  info   bridge: browser extension 2.1.54 connected (build ${opts.prevStamp})`,
      '2026-12-04T11:10:00.000Z  info   shutdown admission/drain starting',
      '2026-12-04T11:10:00.001Z  info   server stopping: draining 0 accepted response(s)',
      '2026-12-04T11:10:00.002Z  info   server stopped',
      '2026-12-04T11:10:00.010Z  info   bridge stopped',
      '2026-12-04T11:10:00.050Z  info   shutdown admission/drain done',
      '2026-12-04T11:10:00.050Z  info   shutdown process cleanup starting',
      '2026-12-04T11:10:00.090Z  info   shutdown process cleanup done',
      '2026-12-04T11:10:00.091Z  info   shutdown recorder flush done',
      '2026-12-04T11:10:00.092Z  info   shutdown durable flush done',
      '2026-12-04T11:10:00.093Z  info   shutdown sequence complete'
    );
  }
  lines.push(
    '2026-12-04T12:19:11.654Z  info   session catalog ready: 4 sessions in 5 ms',
    '2026-12-04T12:19:11.687Z  info   multi-agent: restored no active run with 2 dormant owner histories and 0 active undelivered message(s)',
    '2026-12-04T12:19:12.050Z  info   worktrees: restored 1 worker workspace(s); refused 0 invalid marker(s)',
    '2026-12-04T12:19:12.180Z  info   app started',
    '2026-12-04T12:19:12.217Z  info   bridge listening on 127.0.0.1:28765',
    '2026-12-04T12:19:12.609Z  info   startup: usable after 2.12 s (Electron ready 1.0 s)',
    `2026-12-04T12:19:14.425Z  info   bridge: browser extension 2.1.54 connected (build ${stamp})`,
    '2026-12-04T12:25:55.222Z  info   shutdown admission/drain starting',
    '2026-12-04T12:25:55.222Z  info   server stopping: draining 0 accepted response(s)',
    '2026-12-04T12:25:55.224Z  info   server stopped',
    '2026-12-04T12:25:55.236Z  info   bridge stopped',
    '2026-12-04T12:25:55.413Z  info   disconnected',
    '2026-12-04T12:25:55.414Z  info   shutdown admission/drain done',
    '2026-12-04T12:25:55.414Z  info   shutdown process cleanup starting',
    '2026-12-04T12:25:55.414Z  info   desktop helper 16216 retired alone: apps it launched keep running',
    '2026-12-04T12:25:55.531Z  info   shutdown process cleanup done',
    '2026-12-04T12:25:55.531Z  info   shutdown recorder flush done',
    '2026-12-04T12:25:55.531Z  info   shutdown durable flush done',
    '2026-12-04T12:25:55.531Z  info   shutdown update handoff done'
  );
  if (!opts.dropComplete) {
    lines.push('2026-12-04T12:25:55.531Z  info   shutdown sequence complete');
  }
  if (opts.reopenSameBuild) {
    lines.push(
      '2026-12-04T12:30:00.000Z  info   session catalog ready: 4 sessions in 4 ms',
      '2026-12-04T12:30:00.100Z  info   app started',
      '2026-12-04T12:30:00.120Z  info   bridge listening on 127.0.0.1:28765',
      `2026-12-04T12:30:00.500Z  info   bridge: browser extension 2.1.54 connected (build ${stamp})`,
      '2026-12-04T12:31:00.000Z  info   shutdown admission/drain starting',
      '2026-12-04T12:31:00.001Z  info   server stopped',
      '2026-12-04T12:31:00.002Z  info   bridge stopped',
      '2026-12-04T12:31:00.003Z  info   shutdown admission/drain done',
      '2026-12-04T12:31:00.004Z  info   shutdown process cleanup starting',
      '2026-12-04T12:31:00.005Z  info   shutdown process cleanup done',
      '2026-12-04T12:31:00.006Z  info   shutdown recorder flush done',
      '2026-12-04T12:31:00.007Z  info   shutdown durable flush done',
      '2026-12-04T12:31:00.008Z  info   shutdown sequence complete'
    );
  }
  return lines.join('\n') + '\n';
}

async function createSyntheticCandidate(root: string, name = 'candidate-synth') {
  const unpackedDir = path.join(root, 'outputs', name, 'win-unpacked');
  const resDir = path.join(unpackedDir, 'resources');
  const extDir = path.join(resDir, 'extension');
  const srcExtDir = path.join(root, 'extension');
  const isoDir = path.join(root, 'outputs', 'isolated-build-synth');
  const asarStage = path.join(root, '_asar-stage');

  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(srcExtDir, { recursive: true });
  fs.mkdirSync(path.join(isoDir, 'main'), { recursive: true });
  fs.mkdirSync(path.join(asarStage, 'out', 'main'), { recursive: true });

  const mainJs = 'console.log("gemforge-synth");\n';
  fs.writeFileSync(path.join(isoDir, 'main', 'index.js'), mainJs, 'utf8');
  fs.writeFileSync(path.join(asarStage, 'out', 'main', 'index.js'), mainJs, 'utf8');
  fs.writeFileSync(path.join(asarStage, 'package.json'), JSON.stringify({ name: 'gemforge', version: '2.1.54' }), 'utf8');

  const asarPath = path.join(resDir, 'app.asar');
  await asar.createPackage(asarStage, asarPath);

  const exePath = path.join(unpackedDir, 'GemForge.exe');
  fs.writeFileSync(exePath, Buffer.from('MZ-synthetic-gemforge-exe-payload'));

  const manifest = JSON.stringify({
    manifest_version: 3,
    name: 'GemForge',
    version: '2.1.54',
    host_permissions: ['http://127.0.0.1:28765/*', 'https://gemini.google.com/*']
  }, null, 2);
  const bgJs = 'const BRIDGE_PROTOCOL = 15;\n';
  const contentJs = '// synthetic content script\n';
  for (const dir of [srcExtDir, extDir]) {
    fs.writeFileSync(path.join(dir, 'manifest.json'), manifest, 'utf8');
    fs.writeFileSync(path.join(dir, 'background.js'), bgJs, 'utf8');
    fs.writeFileSync(path.join(dir, 'content.js'), contentJs, 'utf8');
  }
  const stamp = extensionStamp(srcExtDir);
  fs.writeFileSync(path.join(srcExtDir, 'build-stamp.txt'), `${stamp}\n`, 'utf8');
  fs.writeFileSync(path.join(extDir, 'build-stamp.txt'), `${stamp}\n`, 'utf8');

  const exePin = sha256File(exePath);
  const asarPin = sha256File(asarPath);
  const receiptPath = path.join(root, 'outputs', 'receipts', `g7-1-${name}-receipt.json`);
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  const receipt = {
    schema: 1,
    kind: 'g7-1-isolated-candidate-receipt',
    candidate: name,
    createdUtc: '2026-12-04T12:00:00.000Z',
    version: '2.1.54',
    bridgeProtocol: 15,
    artifacts: {
      unpackedDir: path.relative(root, unpackedDir).replace(/\\/g, '/'),
      executable: path.relative(root, exePath).replace(/\\/g, '/'),
      appAsar: path.relative(root, asarPath).replace(/\\/g, '/'),
      extensionDir: path.relative(root, extDir).replace(/\\/g, '/'),
      isolatedBuild: path.relative(root, isoDir).replace(/\\/g, '/')
    },
    checks: {
      exeSizeBytes: exePin.bytes,
      exeSha256: exePin.sha256,
      asarSizeBytes: asarPin.bytes,
      asarSha256: asarPin.sha256,
      asarEntryCount: asar.listPackage(asarPath, { isPack: false }).length,
      extStamp: stamp,
      contentJsSha256: sha256File(path.join(extDir, 'content.js')).sha256
    }
  };
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');

  const appDataDir = path.join(root, 'appdata-gemforge');
  fs.mkdirSync(path.join(appDataDir, 'extension'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'sessions', 'sess-1'), { recursive: true });
  fs.writeFileSync(path.join(appDataDir, 'extension', 'build-stamp.txt'), `${stamp}\n`, 'utf8');
  fs.writeFileSync(path.join(appDataDir, 'sessions', 'sess-1', 'meta.json'), JSON.stringify({ id: 'sess-1', provider: 'gemini' }), 'utf8');
  fs.writeFileSync(path.join(appDataDir, 'sessions', 'sess-1', 'events.jsonl'), '{"seq":1,"kind":"session_start"}\n', 'utf8');

  const appLogPath = path.join(appDataDir, 'app.log');
  fs.writeFileSync(appLogPath, buildValidShutdownLog(stamp, { prevStamp: '850abab53021' }), 'utf8');

  return { unpackedDir, receiptPath, srcExtDir, isoDir, appDataDir, appLogPath, stamp, exePath, asarPath, extDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('verify-candidate-t7 successor probe (Section B)', () => {
  it('refuses implicit invocation without explicit --candidate and --receipt (no auto-latest)', () => {
    expect(() => parseCliArgs(['--phase', 'post'])).toThrow(/REQUIRED_FLAG_MISSING:--candidate/);
    expect(() => parseCliArgs(['--phase', 'post', '--candidate', 'x'])).toThrow(/REQUIRED_FLAG_MISSING:--receipt/);
    expect(() => parseCliArgs(['--candidate', 'x', '--receipt', 'y'])).toThrow(/REQUIRED_FLAG_MISSING:--phase/);

    const r = spawnSync(process.execPath, [PROBE_PATH, '--phase', 'post', '--no-write'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('REQUIRED_FLAG_MISSING');
  });

  it('rejects forbidden CoS port probing (8765-8769 / 18765-18769 / 38765-38769)', async () => {
    const root = makeTempDir('gf-t7-cos-');
    const synth = await createSyntheticCandidate(root);
    await expect(runCandidateProbe({
      phase: 'post',
      candidateDir: synth.unpackedDir,
      receiptPath: synth.receiptPath,
      repoRoot: root,
      appLogPath: synth.appLogPath,
      ports: [8765]
    })).rejects.toThrow(/FORBIDDEN_COS_PORT/);
  });

  it('rejects intact candidate-v1 when verifying candidate-v9 receipt (Codex cross-candidate false-PASS regression)', async () => {
    // Runs the real CLI subprocess with real candidate-v1 root paired against real candidate-v9 receipt.
    if (!fs.existsSync(V1_CAND) || !fs.existsSync(V9_RECEIPT)) return;
    const r = spawnSync(process.execPath, [
      PROBE_PATH,
      '--phase', 'post',
      '--candidate', V1_CAND,
      '--receipt', V9_RECEIPT,
      '--ports', '59871',
      '--no-write'
    ], { encoding: 'utf8', timeout: 20000 });
    expect(r.status).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(out.ok).toBe(false);
    expect(out.proofSeparation.artifactProofOk).toBe(false);
    expect(out.refusalReasons).toEqual(expect.arrayContaining([
      'CANDIDATE_DIR_MISMATCH',
      'EXE_SHA256_MISMATCH',
      'ASAR_SHA256_MISMATCH',
      'EXT_STAMP_FILE_MISMATCH'
    ]));
  });

  it('rejects legacy v1 receipt schema when handed candidate-v9 (no silent v1 fallback)', async () => {
    if (!fs.existsSync(V9_CAND) || !fs.existsSync(V1_RECEIPT)) return;
    const result = await runCandidateProbe({
      phase: 'post',
      candidateDir: V9_CAND,
      receiptPath: V1_RECEIPT,
      repoRoot: REPO_ROOT,
      ports: [59872]
    }, {
      inspectProcesses: () => ({ ok: true, error: null, items: [] }),
      checkPort: async () => false
    });
    expect(result.ok).toBe(false);
    expect(result.refusalReasons).toContain('UNSUPPORTED_LEGACY_V1_RECEIPT_SCHEMA');
  });

  it('rejects 1-byte tamper in packaged extension even when build-stamp.txt stays unchanged', async () => {
    const root = makeTempDir('gf-t7-ext-');
    const synth = await createSyntheticCandidate(root);
    // Tamper packaged content.js WITHOUT touching build-stamp.txt
    fs.writeFileSync(path.join(synth.extDir, 'content.js'), '// TAMPERED content script\n', 'utf8');

    const res = await runCandidateProbe({
      phase: 'post',
      candidateDir: synth.unpackedDir,
      receiptPath: synth.receiptPath,
      repoRoot: root,
      sourceExtensionDir: synth.srcExtDir,
      appLogPath: synth.appLogPath,
      appDataDir: synth.appDataDir,
      ports: [59873]
    }, {
      inspectProcesses: () => ({ ok: true, error: null, items: [] }),
      checkPort: async () => false
    });
    expect(res.ok).toBe(false);
    expect(res.artifactProof.ok).toBe(false);
    expect(res.refusalReasons).toEqual(expect.arrayContaining([
      'EXT_RECOMPUTED_STAMP_DRIFT',
      'EXT_RECOMPUTED_STAMP_MISMATCH',
      'EXT_FILE_PIN_MISMATCH:content.js',
      'SOURCE_EXTENSION_PARITY_MISMATCH'
    ]));
  });

  it('separates artifact proof PASS from wrong-build app.log shutdown failure', async () => {
    const root = makeTempDir('gf-t7-log-');
    const synth = await createSyntheticCandidate(root);
    // Overwrite app.log with a clean shutdown from an OLDER candidate build (850abab53021)
    fs.writeFileSync(synth.appLogPath, buildValidShutdownLog('850abab53021'), 'utf8');

    const res = await runCandidateProbe({
      phase: 'post',
      candidateDir: synth.unpackedDir,
      receiptPath: synth.receiptPath,
      repoRoot: root,
      appLogPath: synth.appLogPath,
      appDataDir: synth.appDataDir,
      ports: [59874]
    }, {
      inspectProcesses: () => ({ ok: true, error: null, items: [] }),
      checkPort: async () => false
    });
    expect(res.ok).toBe(false);
    expect(res.artifactProof.ok).toBe(true);
    expect(res.processAndPortProof.ok).toBe(true);
    expect(res.shutdownProof.ok).toBe(false);
    expect(res.shutdownProof.status).toBe('UNVERIFIED_OTHER_BUILD');
  });

  it('fails closed when a real loopback port is still bound or process inspection fails, while keeping artifactProof ok', async () => {
    const root = makeTempDir('gf-t7-port-');
    const synth = await createSyntheticCandidate(root);

    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const boundPort = (server.address() as net.AddressInfo).port;
    try {
      const boundRes = await runCandidateProbe({
        phase: 'post',
        candidateDir: synth.unpackedDir,
        receiptPath: synth.receiptPath,
        repoRoot: root,
        appLogPath: synth.appLogPath,
        appDataDir: synth.appDataDir,
        ports: [boundPort]
      }, {
        inspectProcesses: () => ({ ok: true, error: null, items: [] })
      });
      expect(boundRes.ok).toBe(false);
      expect(boundRes.artifactProof.ok).toBe(true);
      expect(boundRes.processAndPortProof.ok).toBe(false);
      expect(boundRes.refusalReasons).toContain(`GF_PORTS_STILL_LISTENING:${boundPort}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const inspectFail = await runCandidateProbe({
      phase: 'post',
      candidateDir: synth.unpackedDir,
      receiptPath: synth.receiptPath,
      repoRoot: root,
      appLogPath: synth.appLogPath,
      ports: [59875]
    }, {
      inspectProcesses: () => ({ ok: false, error: 'SIMULATED_WMI_DENIED', items: [] }),
      checkPort: async () => false
    });
    expect(inspectFail.ok).toBe(false);
    expect(inspectFail.processAndPortProof.processInspectionOk).toBe(false);
    expect(inspectFail.refusalReasons).toContain('PROCESS_INSPECTION_FAILED:SIMULATED_WMI_DENIED');
  });

  it('passes cleanly on intact synthetic candidate + matching shutdown log, and honestly reports postQuitSameBuildReopen', async () => {
    const root = makeTempDir('gf-t7-pass-');
    const synth = await createSyntheticCandidate(root);

    const res = await runCandidateProbe({
      phase: 'post',
      candidateDir: synth.unpackedDir,
      receiptPath: synth.receiptPath,
      repoRoot: root,
      sourceExtensionDir: synth.srcExtDir,
      isolatedBuildDir: synth.isoDir,
      appLogPath: synth.appLogPath,
      appDataDir: synth.appDataDir,
      ports: [59876]
    }, {
      inspectProcesses: () => ({ ok: true, error: null, items: [] }),
      checkPort: async () => false
    });
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe('PASS_TEARDOWN_AND_PINS_REOPEN_PENDING');
    expect(res.artifactProof.sourceExtensionParity?.ok).toBe(true);
    expect(res.artifactProof.isolatedBuildParity?.ok).toBe(true);
    expect(res.shutdownProof.status).toBe('VERIFIED_GRACEFUL_SHUTDOWN');
    expect(res.shutdownProof.lastRun.drainDurationMs).toBe(309);
    expect(res.durabilityProof.priorCrossBuildRestartObserved).toBe(true);
    expect(res.durabilityProof.postQuitSameBuildReopen).toBe('NOT_RUN');
    expect(res.privacyBoundary.cosPortsProbed).toBe(false);
    expect(res.privacyBoundary.secretsBinRead).toBe(false);

    // Requiring same-build reopen before it happens MUST fail closed.
    const strictReopen = await runCandidateProbe({
      phase: 'post',
      candidateDir: synth.unpackedDir,
      receiptPath: synth.receiptPath,
      repoRoot: root,
      appLogPath: synth.appLogPath,
      appDataDir: synth.appDataDir,
      ports: [59876],
      requireDurabilityReopen: true
    }, {
      inspectProcesses: () => ({ ok: true, error: null, items: [] }),
      checkPort: async () => false
    });
    expect(strictReopen.ok).toBe(false);
    expect(strictReopen.refusalReasons).toContain('POST_QUIT_SAME_BUILD_REOPEN_NOT_OBSERVED');

    // After a same-build reopen + second graceful shutdown, analyzeAppLogShutdown reports OBSERVED.
    const reopened = analyzeAppLogShutdown(buildValidShutdownLog(synth.stamp, { reopenSameBuild: true }), synth.stamp);
    expect(reopened.ok).toBe(true);
    expect(reopened.postQuitSameBuildReopen).toBe('OBSERVED');

    // Incomplete shutdown (missing terminal line) is rejected even if process count is 0.
    const incomplete = analyzeAppLogShutdown(buildValidShutdownLog(synth.stamp, { dropComplete: true }), synth.stamp);
    expect(incomplete.ok).toBe(false);
    expect(incomplete.status).toBe('INCOMPLETE_OR_UNRECORDED_SHUTDOWN');
  });

  it('refuses to overwrite an existing receipt file via CLI --out', async () => {
    const root = makeTempDir('gf-t7-nowrite-');
    const synth = await createSyntheticCandidate(root);
    const existing = path.join(root, 'existing.json');
    fs.writeFileSync(existing, '{"frozen":true}\n', 'utf8');
    const r = spawnSync(process.execPath, [
      PROBE_PATH,
      '--phase', 'post',
      '--candidate', synth.unpackedDir,
      '--receipt', synth.receiptPath,
      '--repo-root', root,
      '--out', existing
    ], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('REFUSE_OVERWRITE_EXISTING_RECEIPT');
    expect(fs.readFileSync(existing, 'utf8')).toBe('{"frozen":true}\n');
  });
});
