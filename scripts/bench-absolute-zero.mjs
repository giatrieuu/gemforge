/**
 * GemForge Omega — Project Absolute Zero Scientific Benchmark & Intelligence Efficiency Runner
 *
 * Reproducible paired ABBA benchmark harness executing real GemForge modules via `esbuild`
 * (`metafile: true`) inside isolated OS child processes per workload/arm.
 *
 * Closes Audit Findings A, B, C, D and executes Section V controlled experiments (IE-01..IE-05):
 *   - Finding A: Cryptographic provenance manifest (git SHA/branch/dirty diff, verbatim esbuild
 *     metafile disk inputs SHA-256, harness SHA-256, fixture seed & schema SHA-256, runtime HW/SW,
 *     and opt-in `--package-dir` artifact & extension build-stamp verification).
 *   - Finding B: Independent BM-05 eventual-index correctness gates (coldHitOk,
 *     supersededHiddenBeforeSettle, settledExactMatch + timeToSearchableMs, workerCrashRecoveryOk).
 *   - Finding C: Isolated per-workload OS processes, separate process/main/worker memory telemetry,
 *     and fixed fs-wrap counters (fsyncedWriteFiles vs unSyncedWriteFiles + handle.read bytes).
 *   - Finding D: Paired ABBA interleaving, 100% raw sample retention, seeded 95% bootstrap CIs
 *     (B = 2000), BM-07a/b/c split with stale-read checks, and real active-worker BM-09a/b.
 *   - Section V: IE-01..IE-05 controlled intelligence efficiency experiments with explicit
 *     `basis: "local_estimated"` tagging and hard 100% Quality-Parity Gates.
 *
 * Usage:
 *   node scripts/bench-absolute-zero.mjs \
 *     --baseline-ref=b61d7fb93e63e1b795a0a85053f19f3aa5257e3c \
 *     --out-raw=BENCHMARK_RAW_SAMPLES.json \
 *     --out-usage=USAGE_EFFICIENCY_RESULTS.json \
 *     [--package-dir=release] \
 *     [--allow-dirty] \
 *     [--whitelist-untracked=gemforge-settings-2026-12-04.json] \
 *     [--cold-runs=5] \
 *     [--warm-runs=20] \
 *     [--workloads=BM01,BM05,BM07,BM09,IE01,IE04]
 */
import crypto from 'node:crypto';
import { promises as fs, readFileSync, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';
import { JSDOM } from 'jsdom';
import { extensionStamp } from './write-extension-stamp.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const HERE = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(HERE, '..');

const DEFAULT_BASELINE_REF = 'b61d7fb93e63e1b795a0a85053f19f3aa5257e3c';
const FIXTURE_SEED = 20261208;
const BOOTSTRAP_RESAMPLES = 2000;
const BOOTSTRAP_SEED = 20261208;

const FIXTURE_SCHEMA = {
  schemaVersion: 2,
  fixtureSeed: FIXTURE_SEED,
  BM01: { ticks: 'warmRuns', verifyDistinctInodes: true },
  BM02: { sessions: 120, toolCallSessions: 40, userPadBytes: 2048, assistantPadBytes: 4096 },
  BM03: { sessions: 4, chunksPerSession: 30, chunkRepeats: 4 },
  BM04: { totalEvents: 4000, messageEvery: 100, toolResultRepeats: 250, pageFrom: 1200, pageLimit: 80 },
  BM05: { sessions: 150, coldTargetIndex: 73, liveTargetIndex: 149, bodyRepeats: 350, gates: 4 },
  BM06: { workspaceFiles: 8, linesPerFile: 40, stagingFlag: true, ephemeralPort: true },
  BM07: { pairs: 60, turnsTotal: 120, idleReads: 4, streamReads: 4, coldReads: 1 },
  BM08: { lines: 400, mutateEvery: 10, filename: 'engine.ts' },
  BM09: { activeWorkerDelayMs: 2, waitBudgetMs: 30_000 },
  IE01: { passingVitestFiles: 120, failingVitestPassingFiles: 90, failingTscNoiseLines: 140, gitDiffFiles: 10, denseErrorTscErrors: 48 },
  IE02: { realSourceFiles: 3, turns: 6, editedLines: 4 },
  IE03: { noisyTurns: 40, targetRawBytes: 85_000, repeatedNoToolTurns: 3, planSteps: 6, receipts: 10, workers: 3 },
  IE04: { trajectories: [60, 100], handoffTurns: 60, handoffReadCalls: 200, handoffElements: 11, safetyBarriers: 6 },
  IE05: { sleepingWorkers: 4, workerResultChars: 3000, archivedDocChars: 40_000, pollHorizonSec: 120 }
};

const ALL_BM_WORKLOADS = [
  'BM01_writeSummary',
  'BM02_quotaRetrieval',
  'BM03_streamingWrites',
  'BM04a_canonicalMessageRead',
  'BM04b_pagedHistoryRead',
  'BM05_globalSearch',
  'BM06_localMcpDispatch',
  'BM07a_domIdleCache',
  'BM07b_domStreamingTick',
  'BM07c_domColdSinglePass',
  'BM08_unifiedDiff',
  'BM09a_activeWorkerEventWakeup',
  'BM09b_abortSignalCancelLatency'
];

const ALL_IE_WORKLOADS = [
  'IE-01_execAndLogContextProjection',
  'IE-02_repeatedFileReadDedupAndDelta',
  'IE-03_goalJudgeEvidencePacketAndShortCircuit',
  'IE-04_adaptiveCompactionReplayModel',
  'IE-05_swarmAndBootstrapEfficiency'
];

// ---------------------------------------------------------------------------
// CLI Parsing & Deterministic Math / Hashing Helpers
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    internalWorker: false,
    workerSpec: null,
    workerOut: null,
    baselineRef: DEFAULT_BASELINE_REF,
    outRaw: null,
    outUsage: null,
    packageDir: null,
    allowDirty: false,
    whitelistUntracked: [],
    coldRuns: 5,
    warmRuns: 20,
    workloads: null
  };
  for (const arg of argv) {
    if (arg === '--internal-worker') opts.internalWorker = true;
    else if (arg.startsWith('--worker-spec=')) opts.workerSpec = arg.slice('--worker-spec='.length);
    else if (arg.startsWith('--worker-out=')) opts.workerOut = arg.slice('--worker-out='.length);
    else if (arg.startsWith('--baseline-ref=')) opts.baselineRef = arg.slice('--baseline-ref='.length);
    else if (arg.startsWith('--out-raw=')) opts.outRaw = arg.slice('--out-raw='.length);
    else if (arg.startsWith('--out-usage=')) opts.outUsage = arg.slice('--out-usage='.length);
    else if (arg.startsWith('--package-dir=')) opts.packageDir = arg.slice('--package-dir='.length);
    else if (arg === '--allow-dirty') opts.allowDirty = true;
    else if (arg.startsWith('--whitelist-untracked=')) {
      opts.whitelistUntracked = arg
        .slice('--whitelist-untracked='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--cold-runs=')) {
      const v = Number(arg.slice('--cold-runs='.length));
      if (!Number.isInteger(v) || v < 1) throw new Error(`Invalid --cold-runs=${arg}`);
      opts.coldRuns = v;
    } else if (arg.startsWith('--warm-runs=')) {
      const v = Number(arg.slice('--warm-runs='.length));
      if (!Number.isInteger(v) || v < 1) throw new Error(`Invalid --warm-runs=${arg}`);
      opts.warmRuns = v;
    } else if (arg.startsWith('--workloads=')) {
      opts.workloads = arg
        .slice('--workloads='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function normToken(s) {
  return String(s || '').replace(/[-_]/g, '').toUpperCase();
}

function matchesWorkloadFilter(id, filterTokens) {
  if (!filterTokens || filterTokens.length === 0) return true;
  const normId = normToken(id);
  return filterTokens.some((tok) => {
    const nt = normToken(tok);
    if (!nt) return false;
    return normId === nt || normId.startsWith(nt);
  });
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256String(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function sha256File(filePath) {
  if (!existsSync(filePath)) return null;
  const buf = readFileSync(filePath);
  return { size: buf.length, sha256: sha256Buffer(buf) };
}

function seedFromLabel(baseSeed, label) {
  const h = crypto.createHash('sha256').update(`${baseSeed}:${label}`).digest();
  return h.readUInt32LE(0);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundNum(val, digits = 3) {
  if (!Number.isFinite(val)) return 0;
  return Number(val.toFixed(digits));
}

function exactMedianSorted(sorted) {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function bootstrapMedianCI(values, seedLabel, B = BOOTSTRAP_RESAMPLES) {
  const n = values.length;
  if (n === 0) return { lowMs: 0, highMs: 0, resamples: B };
  if (n === 1) return { lowMs: roundNum(values[0]), highMs: roundNum(values[0]), resamples: B };
  const rand = mulberry32(seedFromLabel(BOOTSTRAP_SEED, seedLabel));
  const bootMedians = new Array(B);
  const draw = new Array(n);
  for (let b = 0; b < B; b++) {
    for (let i = 0; i < n; i++) {
      draw[i] = values[Math.floor(rand() * n)];
    }
    draw.sort((a, b2) => a - b2);
    bootMedians[b] = exactMedianSorted(draw);
  }
  bootMedians.sort((a, b2) => a - b2);
  return {
    lowMs: roundNum(quantileSorted(bootMedians, 0.025)),
    highMs: roundNum(quantileSorted(bootMedians, 0.975)),
    resamples: B
  };
}

function summarizeSamples(values, seedLabel) {
  const n = values.length;
  if (!n) {
    return {
      n: 0,
      minMs: 0,
      maxMs: 0,
      medianMs: 0,
      meanMs: 0,
      p95Ms: 0,
      p99Ms: 0,
      stddevMs: 0,
      iqrMs: 0,
      medianCi95: { lowMs: 0, highMs: 0, resamples: BOOTSTRAP_RESAMPLES }
    };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1) : 0;
  const p25 = quantileSorted(sorted, 0.25);
  const p75 = quantileSorted(sorted, 0.75);
  return {
    n,
    minMs: roundNum(sorted[0]),
    maxMs: roundNum(sorted[n - 1]),
    medianMs: roundNum(exactMedianSorted(sorted)),
    meanMs: roundNum(mean),
    p95Ms: roundNum(quantileSorted(sorted, 0.95)),
    p99Ms: roundNum(quantileSorted(sorted, 0.99)),
    stddevMs: roundNum(Math.sqrt(variance)),
    iqrMs: roundNum(p75 - p25),
    medianCi95: bootstrapMedianCI(values, seedLabel)
  };
}

function compareArmSamples(samplesA, samplesB, seedLabel, B = BOOTSTRAP_RESAMPLES) {
  if (!samplesA.length || !samplesB.length) return null;
  const sortedA = [...samplesA].sort((a, b) => a - b);
  const sortedB = [...samplesB].sort((a, b) => a - b);
  const medA = exactMedianSorted(sortedA);
  const medB = exactMedianSorted(sortedB);
  const ratio = medB > 0 ? medA / medB : null;
  const deltaPct = medA > 0 ? ((medB - medA) / medA) * 100 : null;

  const rand = mulberry32(seedFromLabel(BOOTSTRAP_SEED, `ratio:${seedLabel}`));
  const paired = samplesA.length === samplesB.length;
  const nA = samplesA.length;
  const nB = samplesB.length;
  const drawA = new Array(nA);
  const drawB = new Array(nB);
  const ratios = [];
  for (let b = 0; b < B; b++) {
    if (paired) {
      for (let i = 0; i < nA; i++) {
        const idx = Math.floor(rand() * nA);
        drawA[i] = samplesA[idx];
        drawB[i] = samplesB[idx];
      }
    } else {
      for (let i = 0; i < nA; i++) drawA[i] = samplesA[Math.floor(rand() * nA)];
      for (let i = 0; i < nB; i++) drawB[i] = samplesB[Math.floor(rand() * nB)];
    }
    drawA.sort((x, y) => x - y);
    drawB.sort((x, y) => x - y);
    const mA = exactMedianSorted(drawA);
    const mB = exactMedianSorted(drawB);
    if (mB > 0) ratios.push(mA / mB);
  }
  ratios.sort((x, y) => x - y);
  return {
    pairedBootstrap: paired,
    medianAMs: roundNum(medA),
    medianBMs: roundNum(medB),
    medianDiffMs: roundNum(medB - medA),
    deltaPct: deltaPct === null ? null : roundNum(deltaPct, 2),
    ratioAOverB: ratio === null ? null : roundNum(ratio, 4),
    ratioCi95: ratios.length
      ? {
          low: roundNum(quantileSorted(ratios, 0.025), 4),
          high: roundNum(quantileSorted(ratios, 0.975), 4),
          resamples: B,
          validResamples: ratios.length,
          droppedZeroBResamples: B - ratios.length
        }
      : {
          low: null,
          high: null,
          resamples: B,
          validResamples: 0,
          droppedZeroBResamples: B
        }
  };
}

function buildAbbaSequence(runsPerArm) {
  const seq = [];
  let remA = runsPerArm;
  let remB = runsPerArm;
  while (remA > 0 || remB > 0) {
    if (remA >= 2 && remB >= 2) {
      seq.push('A', 'B', 'B', 'A');
      remA -= 2;
      remB -= 2;
    } else {
      if (remA > 0) {
        seq.push('A');
        remA--;
      }
      if (remB > 0) {
        seq.push('B');
        remB--;
      }
    }
  }
  return seq;
}

function splitWarmAbbaBlocks(warmRuns) {
  if (warmRuns === 1) return [{ arm: 'A', count: 1 }, { arm: 'B', count: 1 }];
  const blockCountPerArm = warmRuns >= 16 ? 4 : 2;
  const basePerBlock = Math.floor(warmRuns / blockCountPerArm);
  const extra = warmRuns % blockCountPerArm;
  const sizesA = Array.from({ length: blockCountPerArm }, (_, idx) => basePerBlock + (idx < extra ? 1 : 0));
  const sizesB = Array.from({ length: blockCountPerArm }, (_, idx) => basePerBlock + (idx < extra ? 1 : 0));
  const pattern = buildAbbaSequence(blockCountPerArm);
  let iA = 0;
  let iB = 0;
  return pattern.map((arm) => ({
    arm,
    count: arm === 'A' ? sizesA[iA++] : sizesB[iB++]
  }));
}

function localEstTokens(chars) {
  return Math.ceil(Math.max(0, chars) / 4);
}

// ---------------------------------------------------------------------------
// Git Provenance & Packaged Artifact Verification (Finding A)
// ---------------------------------------------------------------------------

function gitExec(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
}

function inspectGitState(repoDir, whitelistUntracked = []) {
  const gitCommit = gitExec(repoDir, ['rev-parse', 'HEAD']).trim();
  const gitBranch = gitExec(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const statusOut = gitExec(repoDir, ['status', '--porcelain=v1', '-uall']);
  const lines = statusOut.split(/\r?\n/).filter((l) => l.length > 0);
  const trackedDirtyFiles = [];
  const untrackedFiles = [];
  const whitelistSet = new Set(whitelistUntracked.map((p) => p.replace(/\\/g, '/')));
  const whitelistedUntrackedFiles = [];

  for (const line of lines) {
    const code = line.slice(0, 2);
    const file = line.slice(3).trim().replace(/^"|"$/g, '').replace(/\\/g, '/');
    if (code === '??') {
      untrackedFiles.push(file);
      if (whitelistSet.has(file) && !/^(?:src|extension|scripts)\//.test(file)) {
        whitelistedUntrackedFiles.push(file);
      }
    } else {
      trackedDirtyFiles.push(`${code.trim()}:${file}`);
    }
  }
  trackedDirtyFiles.sort();
  untrackedFiles.sort();
  whitelistedUntrackedFiles.sort();

  const sourceUntracked = untrackedFiles.filter((f) => /^(?:src|extension|scripts)\//.test(f));
  const nonWhitelistedUntracked = untrackedFiles.filter((f) => !whitelistSet.has(f));

  const diffText = trackedDirtyFiles.length > 0 ? gitExec(repoDir, ['diff', 'HEAD']) : '';
  let dirtyDiffSha256 = null;
  if (diffText.length > 0 || sourceUntracked.length > 0) {
    const hash = crypto.createHash('sha256');
    hash.update('TRACKED_DIFF\n');
    hash.update(diffText);
    hash.update('\nUNTRACKED_SOURCE_FILES\n');
    for (const rel of sourceUntracked) {
      const full = path.join(repoDir, rel);
      if (existsSync(full)) {
        const buf = readFileSync(full);
        hash.update(`${rel}:${buf.length}:${sha256Buffer(buf)}\n`);
      }
    }
    dirtyDiffSha256 = hash.digest('hex');
  }

  return {
    gitCommit,
    gitBranch,
    isTrackedDirty: trackedDirtyFiles.length > 0,
    trackedDirtyFiles,
    untrackedFiles,
    sourceUntracked,
    whitelistedUntrackedFiles,
    nonWhitelistedUntracked,
    dirtyDiffSha256
  };
}

function inspectPackagedArtifacts(packageDir) {
  const resolved = path.resolve(packageDir);
  const unpackedExePath = path.join(resolved, 'win-unpacked', 'GemForge.exe');
  const unpackedAsarPath = path.join(resolved, 'win-unpacked', 'resources', 'app.asar');
  const installerX64Path = path.join(resolved, 'GemForge-Setup-x64.exe');
  const extensionDir = path.join(REPO_ROOT, 'extension');
  const repoStampPath = path.join(extensionDir, 'build-stamp.txt');
  const pkgStampPath = path.join(resolved, 'win-unpacked', 'resources', 'extension', 'build-stamp.txt');

  let installerFallback = null;
  if (!existsSync(installerX64Path) && existsSync(resolved)) {
    const setupMatch = readdirSync(resolved)
      .filter((f) => /^GemForge-Setup-.*\.exe$/i.test(f))
      .sort()[0];
    if (setupMatch) {
      installerFallback = {
        filename: setupMatch,
        ...sha256File(path.join(resolved, setupMatch))
      };
    }
  }

  const liveExtensionStamp = existsSync(extensionDir) ? extensionStamp(extensionDir) : null;
  const repoStampText = existsSync(repoStampPath) ? readFileSync(repoStampPath, 'utf8').trim() : null;
  const pkgStampText = existsSync(pkgStampPath) ? readFileSync(pkgStampPath, 'utf8').trim() : null;
  const stampMatch = Boolean(
    liveExtensionStamp &&
    repoStampText &&
    pkgStampText &&
    liveExtensionStamp === repoStampText &&
    repoStampText === pkgStampText
  );

  return {
    packageDir: resolved,
    unpackedExe: sha256File(unpackedExePath),
    unpackedAsar: sha256File(unpackedAsarPath),
    installerX64Exe: sha256File(installerX64Path),
    ...(installerFallback ? { installerFallback } : {}),
    liveExtensionBuildStamp: {
      dir: 'extension',
      value: liveExtensionStamp
    },
    repoExtensionBuildStamp: {
      path: 'extension/build-stamp.txt',
      value: repoStampText,
      hash: sha256File(repoStampPath)
    },
    packagedExtensionBuildStamp: {
      path: path.relative(resolved, pkgStampPath).replace(/\\/g, '/'),
      value: pkgStampText,
      hash: sha256File(pkgStampPath)
    },
    extensionBuildStampMatch: stampMatch
  };
}

function hashArmExtensionFiles(armRoot) {
  const targets = ['extension/chatgpt-dom.js', 'extension/content.js'];
  const entries = [];
  for (const rel of targets) {
    const full = path.join(armRoot, rel);
    if (existsSync(full)) {
      const buf = readFileSync(full);
      entries.push(`${rel}:${buf.length}:${sha256Buffer(buf)}`);
    } else {
      entries.push(`${rel}:MISSING`);
    }
  }
  return {
    files: entries,
    sha256: sha256String(entries.join('\n'))
  };
}

// ---------------------------------------------------------------------------
// Per-Arm Esbuild Bundler with Metafile Verification & Fixed fs-wrap (Findings A & C)
// ---------------------------------------------------------------------------

async function buildArmBundle(armLabel, armRoot, bundleCacheDir) {
  const optExport = (exportName, relPath) =>
    existsSync(path.join(armRoot, relPath))
      ? `export * as ${exportName} from './${relPath}';`
      : `export const ${exportName} = null;`;

  const virtualEntry = [
    optExport('versionMod', 'src/main/version.ts'),
    optExport('configMod', 'src/main/config.ts'),
    optExport('durableMod', 'src/main/durable.ts'),
    optExport('secretsMod', 'src/main/secrets.ts'),
    optExport('projectsMod', 'src/main/projects.ts'),
    optExport('storeMod', 'src/main/session/store.ts'),
    optExport('usageMod', 'src/main/session/usage.ts'),
    optExport('searchMod', 'src/main/session/search.ts'),
    optExport('searchWorkerMod', 'src/main/session/search-worker.ts'),
    optExport('inputMod', 'src/main/session/input.ts'),
    optExport('inputHistoryMod', 'src/main/session/input-history.ts'),
    optExport('recorderMod', 'src/main/session/recorder.ts'),
    optExport('correlationMod', 'src/main/session/correlation.ts'),
    optExport('contextInspectionMod', 'src/main/session/context-inspection.ts'),
    optExport('localIntelligenceMod', 'src/main/session/local-intelligence.ts'),
    optExport('compactionAdvisorMod', 'src/main/session/compaction-advisor.ts'),
    optExport('localHandoffMod', 'src/main/session/local-handoff.ts'),
    optExport('handoffMod', 'src/main/session/handoff.ts'),
    optExport('agentsMod', 'src/main/agents.ts'),
    optExport('bridgeMod', 'src/main/bridge.ts'),
    optExport('goalMod', 'src/main/goal.ts'),
    optExport('goalReviewerMod', 'src/main/goal-reviewer.ts'),
    optExport('mcpServerMod', 'src/main/mcp/server.ts'),
    optExport('mcpEndpointMod', 'src/main/mcp/bridge-endpoint.ts'),
    optExport('callCtxMod', 'src/main/mcp/call-context.ts'),
    optExport('codeModeMod', 'src/main/mcp/code-mode-runtime.ts'),
    optExport('workspaceMod', 'src/main/workspace.ts'),
    optExport('diffMod', 'src/renderer/unified-diff.ts'),
    existsSync(path.join(armRoot, 'src/shared/types.ts'))
      ? `export { CAPABILITIES } from './src/shared/types.ts';`
      : `export const CAPABILITIES = null;`
  ].join('\n');

  const outFile = path.join(bundleCacheDir, `arm-${armLabel}.mjs`);

  const shims = {
    name: 'az-bench-shims',
    setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'shim' }));
      b.onLoad({ filter: /^electron$/, namespace: 'shim' }, () => ({
        contents: `
          export const app = {
            isPackaged: false,
            getPath: () => globalThis.__GF_BENCH_DIR__ || process.cwd(),
            getAppPath: () => globalThis.__GF_ARM_ROOT__ || process.cwd(),
            getVersion: () => '2.1.54',
            on: () => {},
            once: () => {}
          };
          export const safeStorage = {
            isAsyncEncryptionAvailable: async () => true,
            getSelectedStorageBackend: () => 'bench',
            encryptStringAsync: async (v) => Buffer.from(v, 'utf8'),
            decryptStringAsync: async (buf) => ({ result: buf.toString('utf8'), shouldReEncrypt: false })
          };
          export const clipboard = { readText: () => '', writeText: () => undefined };
          export const desktopCapturer = { getSources: async () => [] };
          export const screen = { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 }, scaleFactor: 1 }) };
          export const BrowserWindow = { getAllWindows: () => [] };
          export class BaseWindow {}
          export class WebContentsView {}
          export class Notification { static isSupported() { return false; } show() {} }
          export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: () => {} };
          export class Tray {}
          export const ipcMain = { on: () => {}, once: () => {}, off: () => {}, removeListener: () => {}, handle: () => {}, removeHandler: () => {} };
          export const powerMonitor = { on: () => {}, off: () => {}, getSystemIdleTime: () => 0 };
          export const nativeTheme = { themeSource: 'system', shouldUseDarkColors: false, on: () => {}, off: () => {} };
          export const powerSaveBlocker = { start: () => 1, stop: () => {}, isStarted: () => false };
          export const shell = { openExternal: async () => {}, openPath: async () => '' };
          export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
          export const session = { defaultSession: { resolveProxy: async () => 'DIRECT' } };
          export const nativeImage = { createFromPath: () => ({}) };
          export const net = { fetch: globalThis.fetch };
          export default { app, safeStorage, clipboard, desktopCapturer, screen, BrowserWindow, ipcMain, powerMonitor, nativeTheme, powerSaveBlocker, shell, dialog, session, nativeImage, net };
        `,
        loader: 'js'
      }));
      b.onResolve({ filter: /browser-startup\.js$/ }, () => ({ path: 'browser-startup', namespace: 'shim' }));
      b.onLoad({ filter: /^browser-startup$/, namespace: 'shim' }, () => ({
        contents: `export const wakeBrowserUrl = async () => true; export const resetBrowserStartupForTests = () => {};`,
        loader: 'js'
      }));
      b.onResolve({ filter: /(?:^|[\\/])i18n(?:\.js|\.ts)?$/ }, (args) => {
        if (args.importer && args.importer.includes('renderer')) return { path: 'renderer-i18n', namespace: 'shim' };
        return undefined;
      });
      b.onLoad({ filter: /^renderer-i18n$/, namespace: 'shim' }, () => ({
        contents: `export const t = (s) => s; export const tn = (s) => s; export const ui = (el, k, fn) => { const v = fn(); if (k === 'textContent') el.textContent = v; else if (el && k) el[k] = v; }; export const currentLanguage = () => 'en'; export const setLanguage = async () => {};`,
        loader: 'js'
      }));
      b.onResolve({ filter: /^node:fs$/ }, (args) => {
        if (args.namespace === 'fs-mod-wrap' || args.namespace === 'fs-wrap') return { path: 'node:fs', external: true };
        return { path: 'fs-mod-wrap', namespace: 'fs-mod-wrap' };
      });
      b.onLoad({ filter: /^fs-mod-wrap$/, namespace: 'fs-mod-wrap' }, () => ({
        contents: `
          import * as actualFs from 'node:fs';
          import * as wrappedPromises from 'node:fs/promises';
          export * from 'node:fs';
          export const createReadStream = (...args) => {
            const c = globalThis.__GF_FS_COUNTERS__;
            if (c) c.readStream = (c.readStream || 0) + 1;
            const stream = actualFs.createReadStream(...args);
            stream.on('data', (chunk) => {
              const cc = globalThis.__GF_FS_COUNTERS__;
              if (cc) {
                const n = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
                cc.readBytes = (cc.readBytes || 0) + n;
                cc.readStreamBytes = (cc.readStreamBytes || 0) + n;
              }
            });
            return stream;
          };
          export const promises = wrappedPromises;
          export default { ...actualFs, createReadStream, promises: wrappedPromises };
        `,
        loader: 'js'
      }));
      b.onResolve({ filter: /^node:fs\/promises$/ }, (args) => {
        if (args.namespace === 'fs-wrap') return { path: 'node:fs/promises', external: true };
        return { path: 'fs-wrap', namespace: 'fs-wrap' };
      });
      b.onLoad({ filter: /^fs-wrap$/, namespace: 'fs-wrap' }, () => ({
        contents: `
          import * as actual from 'node:fs/promises';
          function inc(key, n = 1) {
            const c = globalThis.__GF_FS_COUNTERS__;
            if (c) c[key] = (c[key] || 0) + n;
          }
          function byteLen(data) {
            if (typeof data === 'string') return Buffer.byteLength(data);
            if (data && typeof data.byteLength === 'number') return data.byteLength;
            return 0;
          }
          export const open = async (p, ...args) => {
            inc('open');
            const handle = await actual.open(p, ...args);
            let pendingWriteFiles = 0;
            const origSync = handle.sync.bind(handle);
            const origClose = handle.close.bind(handle);
            const origWrite = handle.write.bind(handle);
            const origWriteFile = handle.writeFile.bind(handle);
            const origRead = handle.read.bind(handle);
            const origReadFile = handle.readFile.bind(handle);
            handle.sync = async (...a) => {
              inc('fsync');
              const res = await origSync(...a);
              if (pendingWriteFiles > 0) {
                inc('fsyncedWriteFiles', pendingWriteFiles);
                pendingWriteFiles = 0;
              }
              return res;
            };
            handle.close = async (...a) => {
              if (pendingWriteFiles > 0) {
                inc('unSyncedHandleWriteFiles', pendingWriteFiles);
                pendingWriteFiles = 0;
              }
              return origClose(...a);
            };
            handle.write = async (buf, ...a) => {
              inc('writeBytes', byteLen(buf));
              inc('write');
              return origWrite(buf, ...a);
            };
            handle.writeFile = async (data, ...a) => {
              inc('writeBytes', byteLen(data));
              inc('handleWriteFile');
              pendingWriteFiles += 1;
              return origWriteFile(data, ...a);
            };
            handle.read = async (...a) => {
              inc('handleRead');
              const res = await origRead(...a);
              const n = typeof res === 'number' ? res : (res && typeof res.bytesRead === 'number' ? res.bytesRead : 0);
              inc('handleReadBytes', n);
              inc('readBytes', n);
              return res;
            };
            handle.readFile = async (...a) => {
              inc('readFile');
              const res = await origReadFile(...a);
              inc('readBytes', byteLen(res));
              return res;
            };
            return handle;
          };
          export const writeFile = async (p, data, ...rest) => {
            const len = byteLen(data);
            const target = String(p || '');
            inc('writeFile');
            inc('writeBytes', len);
            inc('unSyncedWriteFiles');
            if (target.endsWith('.tmp')) inc('tmpWriteFiles');
            return actual.writeFile(p, data, ...rest);
          };
          export const appendFile = async (p, data, ...rest) => {
            const len = byteLen(data);
            inc('appendFile');
            inc('writeBytes', len);
            return actual.appendFile(p, data, ...rest);
          };
          export const readFile = async (p, ...rest) => {
            inc('readFile');
            const res = await actual.readFile(p, ...rest);
            inc('readBytes', byteLen(res));
            return res;
          };
          export const rename = async (...args) => { inc('rename'); return actual.rename(...args); };
          export const link = async (...args) => { inc('link'); return actual.link(...args); };
          export const lstat = async (...args) => { inc('lstat'); return actual.lstat(...args); };
          export const stat = async (...args) => { inc('stat'); return actual.stat(...args); };
          export const mkdir = actual.mkdir;
          export const rm = actual.rm;
          export const rmdir = actual.rmdir;
          export const unlink = actual.unlink;
          export const readdir = actual.readdir;
          export const opendir = actual.opendir;
          export const copyFile = actual.copyFile;
          export const cp = actual.cp;
          export const access = actual.access;
          export const chmod = actual.chmod;
          export const chown = actual.chown;
          export const lchown = actual.lchown;
          export const realpath = actual.realpath;
          export const readlink = actual.readlink;
          export const symlink = actual.symlink;
          export const truncate = actual.truncate;
          export const mkdtemp = actual.mkdtemp;
          export const utimes = actual.utimes;
          export const lutimes = actual.lutimes;
          export const watch = actual.watch;
          export const statfs = actual.statfs;
          export const constants = actual.constants;
          export default { ...actual, open, writeFile, appendFile, readFile, rename, link, lstat, stat };
        `,
        loader: 'js'
      }));
    }
  };

  const result = await esbuild({
    absWorkingDir: armRoot,
    stdin: { contents: virtualEntry, resolveDir: armRoot, loader: 'ts' },
    bundle: true,
    metafile: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    nodePaths: [path.join(REPO_ROOT, 'node_modules')],
    outfile: outFile,
    external: [
      'node:*',
      'sharp',
      'node-pty',
      'tree-sitter',
      'tree-sitter-bash',
      'koffi',
      'ws',
      'zod',
      'marked',
      'katex',
      'js-yaml',
      'smol-toml',
      'fflate',
      'codemirror',
      '@codemirror/*',
      '@lezer/*',
      '@modelcontextprotocol/*',
      '@anthropic-ai/mcpb',
      'quickjs-emscripten-core',
      '@jitl/quickjs-wasmfile-release-sync'
    ],
    plugins: [shims]
  });

  // Finding A: Hash sorted esbuild metafile disk inputs verbatim from disk!
  const inputKeys = Object.keys(result.metafile?.inputs || {}).sort();
  const realManifestLines = [];
  let virtualInputCount = 0;
  let allRepoInputsInsideArmRoot = true;
  const resolvedArmRoot = path.resolve(armRoot);
  const resolvedArmRootLower = resolvedArmRoot.toLowerCase();

  for (const key of inputKeys) {
    if (key.includes(':') && !/^[A-Za-z]:[\\/]/.test(key)) {
      virtualInputCount++;
      continue;
    }
    if (key === '<stdin>' || key.startsWith('<')) {
      virtualInputCount++;
      continue;
    }
    const fullPath = path.isAbsolute(key) ? path.resolve(key) : path.resolve(armRoot, key);
    if (!existsSync(fullPath)) {
      throw new Error(`Metafile input missing on disk for arm ${armLabel}: ${key} -> ${fullPath}`);
    }
    const normFull = fullPath.toLowerCase();
    const isInNodeModules = normFull.includes(`${path.sep}node_modules${path.sep}`);
    if (!isInNodeModules && !normFull.startsWith(resolvedArmRootLower + path.sep) && normFull !== resolvedArmRootLower) {
      allRepoInputsInsideArmRoot = false;
    }
    const relKey = path.relative(resolvedArmRoot, fullPath).replace(/\\/g, '/');
    const buf = readFileSync(fullPath);
    realManifestLines.push(`${relKey}:${buf.length}:${sha256Buffer(buf)}`);
  }

  return {
    bundlePath: outFile,
    bundleInputsSha256: sha256String(realManifestLines.join('\n')),
    bundleInputCount: realManifestLines.length,
    virtualInputCount,
    bundleSourceRootsVerified: allRepoInputsInsideArmRoot,
    extensionFiles: hashArmExtensionFiles(armRoot)
  };
}

// ---------------------------------------------------------------------------
// FS Counters & Memory Telemetry Helpers (Inside Isolated Child Process)
// ---------------------------------------------------------------------------

function resetFsCounters() {
  globalThis.__GF_FS_COUNTERS__ = {
    open: 0,
    fsync: 0,
    fsyncedWriteFiles: 0,
    unSyncedWriteFiles: 0,
    unSyncedHandleWriteFiles: 0,
    tmpWriteFiles: 0,
    handleWriteFile: 0,
    writeFile: 0,
    write: 0,
    appendFile: 0,
    writeBytes: 0,
    readFile: 0,
    handleRead: 0,
    handleReadBytes: 0,
    readStream: 0,
    readStreamBytes: 0,
    readBytes: 0,
    rename: 0,
    link: 0,
    lstat: 0,
    stat: 0
  };
}

function snapFsCounters() {
  return { ...(globalThis.__GF_FS_COUNTERS__ || {}) };
}

function storedText(text) {
  return { text, chars: text.length, truncated: false };
}

function captureMemorySnapshot(heapUsedBefore, peakRssBytes, peakHeapUsed, searchWorkerStats = null) {
  const mu = process.memoryUsage();
  const finalPeakRss = Math.max(peakRssBytes, mu.rss);
  const finalPeakHeap = Math.max(peakHeapUsed, mu.heapUsed);
  return {
    processMemory: {
      peakRssBytes: finalPeakRss,
      endRssBytes: mu.rss
    },
    mainIsolate: {
      heapUsedBefore,
      heapUsedAfter: mu.heapUsed,
      peakHeapUsed: finalPeakHeap,
      external: mu.external,
      arrayBuffers: mu.arrayBuffers
    },
    searchWorkerIsolate: searchWorkerStats
      ? {
          heapUsed: searchWorkerStats.memoryUsage.heapUsed,
          heapTotal: searchWorkerStats.memoryUsage.heapTotal,
          external: searchWorkerStats.memoryUsage.external,
          arrayBuffers: searchWorkerStats.memoryUsage.arrayBuffers,
          docCount: searchWorkerStats.docCount,
          epoch: searchWorkerStats.epoch
        }
      : null
  };
}

async function initBenchEnv(mod, dir, configPatch = null) {
  await fs.mkdir(dir, { recursive: true });
  globalThis.__GF_BENCH_DIR__ = dir;
  mod.storeMod?.resetSessionStoreForTests?.();
  mod.searchMod?.resetSessionSearchForTests?.();
  mod.usageMod?.resetGeminiUsageForTests?.();
  mod.durableMod?.resetDurableForTests?.();
  mod.inputMod?.resetInputForTests?.();
  mod.recorderMod?.resetRecorderForTests?.();
  mod.agentsMod?.resetAgentsForTests?.();
  mod.bridgeMod?.resetBridgeForTests?.();
  mod.correlationMod?.resetCorrelationRegistryForTests?.();
  mod.configMod.initConfigPath(dir);
  mod.durableMod.initDurableStore(dir);
  mod.secretsMod.initSecretsPath(dir);
  mod.storeMod.initSessionStore(dir);
  const baseCfg = mod.configMod.defaultConfig();
  const cfg = configPatch ? { ...baseCfg, ...configPatch } : baseCfg;
  await mod.configMod.saveConfig(cfg);
  return dir;
}

// ---------------------------------------------------------------------------
// Deterministic Fixture Builders (Prep Mode — Untimed, Exact Per-Arm Format)
// ---------------------------------------------------------------------------

async function prepFixtureBM02(mod, dir) {
  await initBenchEnv(mod, dir);
  const now = Date.now();
  for (let i = 0; i < 120; i++) {
    const s = await mod.storeMod.createSession({
      provider: i % 2 === 0 ? 'gemini' : 'chatgpt',
      title: `Usage Session ${i}`
    });
    await mod.storeMod.upsertMessageEvent(s.id, {
      kind: 'user_message',
      messageId: `u-${i}`,
      message: storedText(`Prompt ${i} ` + 'x'.repeat(2048)),
      time: now - (120 - i) * 60_000
    });
    if (i < 40) {
      await mod.storeMod.appendEvent(s.id, {
        kind: 'tool_call',
        call: {
          callId: `u-tc-${i}`,
          tool: 'read',
          attribution: 'mcp',
          requestId: `u-req-${i}`,
          conversationId: s.conversationId ?? null,
          attributionMethod: 'request_id',
          args: storedText(`{"paths":["/ws/mod-${i}.ts"]}`),
          result: storedText('code '.repeat(400)),
          outcome: 'ok',
          durationMs: 3,
          summary: { title: `Read mod-${i}.ts`, tone: 'neutral', kind: 'read' },
          changes: [],
          assets: []
        },
        time: now - (120 - i) * 60_000 + 2000
      });
    }
    await mod.storeMod.upsertMessageEvent(s.id, {
      kind: 'assistant_message',
      messageId: `a-${i}`,
      message: storedText(`Answer ${i} ` + 'y'.repeat(4096)),
      final: true,
      time: now - (120 - i) * 60_000 + 5000
    });
  }
  await mod.storeMod.flushSessions();
  // Prime geminiUsageLoaded before observeGeminiUsage so writeDurableSoon persists state/gemini-usage.json.
  if (typeof mod.usageMod.ensureGeminiUsageLoaded === 'function') {
    await mod.usageMod.ensureGeminiUsageLoaded();
  } else if (typeof mod.usageMod.currentUsageLimits === 'function') {
    await mod.usageMod.currentUsageLimits();
  }
  mod.usageMod.observeGeminiUsage(
    {
      windows: [
        { kind: 'five_hour', usedPercent: 34, resetAt: now + 7_200_000 },
        { kind: 'weekly', usedPercent: 18, resetAt: now + 86_400_000 }
      ]
    },
    { slotId: 'slot-pro-1', accountLabel: 'Pro 1', tier: 'pro' }
  );
  await mod.durableMod.flushDurable();
  return { ok: true, sessions: 120 };
}

async function prepFixtureBM04(mod, dir) {
  await initBenchEnv(mod, dir);
  const s = await mod.storeMod.createSession({ provider: 'gemini', title: 'Long Session 4K' });
  const bigToolText = 'output-line-'.repeat(250);
  const baseTime = 1_760_000_000_000;
  for (let i = 0; i < 4000; i++) {
    if (i % 100 === 0) {
      await mod.storeMod.upsertMessageEvent(s.id, {
        kind: i % 200 === 0 ? 'user_message' : 'assistant_message',
        messageId: `msg-${i}`,
        message: storedText(`Canonical message ${i}: ` + 'alpha beta gamma '.repeat(40)),
        final: true,
        time: baseTime + i
      });
    } else {
      await mod.storeMod.appendEvent(s.id, {
        kind: 'tool_call',
        call: {
          callId: `tc-${i}`,
          tool: 'read',
          attribution: 'mcp',
          requestId: `req-${i}`,
          conversationId: s.conversationId ?? null,
          attributionMethod: 'request_id',
          args: storedText(`{"path":"/ws/file-${i}.ts"}`),
          result: storedText(bigToolText),
          outcome: 'ok',
          durationMs: 2,
          summary: { title: `Read file-${i}.ts`, tone: 'neutral', kind: 'read' },
          changes: [],
          assets: []
        },
        time: baseTime + i
      });
    }
  }
  await mod.storeMod.flushSessions();
  return { ok: true, sessionId: s.id };
}

async function prepFixtureBM05(mod, dir) {
  await initBenchEnv(mod, dir);
  const corpusTopics = ['quantum', 'rendering', 'scheduler', 'telemetry', 'encryption', 'compaction', 'worktree', 'isolation'];
  let coldTargetId = '';
  let liveSessionId = '';
  const baseTime = 1_760_000_000_000;
  for (let i = 0; i < 150; i++) {
    const s = await mod.storeMod.createSession({ provider: 'gemini', title: `Search Corpus ${i}` });
    const topic = corpusTopics[i % corpusTopics.length];
    const marker =
      i === 149
        ? 'AZ_NEEDLE_LIVE_149 AZ_SUPERSEDE_INITIAL_0'
        : i === 73
          ? 'AZ_NEEDLE_COLD_73'
          : `az_doc_${i}`;
    const body =
      `Session ${i} about ${topic} engineering and ${marker}. ` +
      'Standard workspace analysis notes across modules. '.repeat(350);
    const isLive = i === 149;
    await mod.storeMod.upsertMessageEvent(s.id, {
      kind: 'assistant_message',
      messageId: isLive ? 'sa-live-canonical' : `sa-${i}`,
      message: storedText(body),
      state: 'final',
      final: true,
      time: baseTime + i * 1000
    });
    if (i === 73) coldTargetId = s.id;
    if (i === 149) liveSessionId = s.id;
  }
  await mod.storeMod.flushSessions();
  return { ok: true, coldTargetId, liveSessionId, baseTime: Math.max(Date.now(), baseTime) + 60_000 };
}

// ---------------------------------------------------------------------------
// Isolated Worker Execution — BM-01 .. BM-09
// ---------------------------------------------------------------------------

async function runWorkerTask(spec) {
  globalThis.__GF_ARM_ROOT__ = spec.armRoot;
  const mod = await import(pathToFileURL(spec.bundlePath).href);

  try {
    if (spec.kind === 'prep') {
      if (spec.workload === 'BM02') return await prepFixtureBM02(mod, spec.workDir);
      if (spec.workload === 'BM04') return await prepFixtureBM04(mod, spec.workDir);
      if (spec.workload === 'BM05') return await prepFixtureBM05(mod, spec.workDir);
      throw new Error(`Unknown prep workload: ${spec.workload}`);
    }

    if (spec.kind === 'ie') {
      return await runIntelligenceExperimentInWorker(mod, spec);
    }

    // Standard BM workload execution (cold or warm)
    return await runBmWorkloadInWorker(mod, spec);
  } finally {
    await mod.codeModeMod?.disposeCodeModePool?.().catch(() => undefined);
    await mod.storeMod?.flushSessions?.().catch(() => undefined);
    mod.storeMod?.resetSessionStoreForTests?.();
    mod.searchMod?.resetSessionSearchForTests?.();
    await mod.searchWorkerMod?.terminateSearchWorkerForTests?.().catch(() => undefined);
  }
}

async function runBmWorkloadInWorker(mod, spec) {
  const { workload, phase, samples, warmup, workDir, fixtureMeta, armRoot } = spec;
  const heapUsedBefore = process.memoryUsage().heapUsed;
  let peakRss = process.memoryUsage().rss;
  let peakHeap = heapUsedBefore;
  const cpuStart = process.cpuUsage();

  const trackMem = () => {
    const mu = process.memoryUsage();
    if (mu.rss > peakRss) peakRss = mu.rss;
    if (mu.heapUsed > peakHeap) peakHeap = mu.heapUsed;
  };

  let samplesMs = [];
  let failures = 0;
  let correctnessOk = true;
  let lastMeta = {};
  let lastFs = null;
  let extraPayload = {};
  let searchWorkerStats = null;

  // --- BM-01: writeSummary ---
  if (workload === 'BM01_writeSummary') {
    await initBenchEnv(mod, workDir);
    const s = await mod.storeMod.createSession({ provider: 'gemini', title: 'BM01 Init' });
    await mod.storeMod.flushSessions();
    let step = 0;
    const runOne = async (label) => {
      resetFsCounters();
      const t0 = performance.now();
      await mod.storeMod.renameSession(s.id, label);
      await mod.storeMod.flushSessions();
      const dt = performance.now() - t0;
      const c = snapFsCounters();
      const metaPath = path.join(workDir, 'sessions', s.id, 'meta.json');
      const bakPath = path.join(workDir, 'sessions', s.id, 'meta.backup.json');
      const stM = await fs.lstat(metaPath, { bigint: true });
      const stB = await fs.lstat(bakPath, { bigint: true });
      const titleOk = JSON.parse(await fs.readFile(metaPath, 'utf8')).title === label;
      const ok = stM.ino !== stB.ino && titleOk;
      return {
        dt,
        ok,
        fs: c,
        meta: {
          separateInodes: stM.ino !== stB.ino,
          fsyncsPerFlush: c.fsync,
          fsyncedWriteFiles: c.fsyncedWriteFiles,
          unSyncedWriteFiles: c.unSyncedWriteFiles,
          unSyncedHandleWriteFiles: c.unSyncedHandleWriteFiles,
          tmpWriteFiles: c.tmpWriteFiles,
          hardlinks: c.link,
          renames: c.rename,
          writeBytes: c.writeBytes
        }
      };
    };

    if (phase === 'cold') {
      const r = await runOne('BM01 Cold Rename');
      samplesMs.push(r.dt);
      if (!r.ok) correctnessOk = false;
      lastMeta = r.meta;
      lastFs = r.fs;
      trackMem();
    } else {
      for (let w = 0; w < warmup; w++) await runOne(`BM01 Warmup ${w}`);
      for (let i = 0; i < samples; i++) {
        step++;
        const r = await runOne(`BM01 Tick ${step}`);
        samplesMs.push(r.dt);
        if (!r.ok) correctnessOk = false;
        lastMeta = r.meta;
        lastFs = r.fs;
        trackMem();
      }
    }
  }

  // --- BM-02: Quota Retrieval ---
  else if (workload === 'BM02_quotaRetrieval') {
    // Open pre-built 120-session archive cold inside this fresh child process.
    globalThis.__GF_BENCH_DIR__ = workDir;
    mod.configMod.initConfigPath(workDir);
    mod.durableMod.initDurableStore(workDir);
    mod.secretsMod.initSecretsPath(workDir);
    mod.storeMod.initSessionStore(workDir);
    const hasLight = typeof mod.usageMod.currentUsageLimits === 'function';
    const runOne = async () => {
      resetFsCounters();
      const t0 = performance.now();
      const limits = hasLight
        ? await mod.usageMod.currentUsageLimits()
        : (await mod.usageMod.usageOverview()).limits;
      const dt = performance.now() - t0;
      const c = snapFsCounters();
      return {
        dt,
        ok: Array.isArray(limits) && limits.length >= 2,
        fs: c,
        meta: {
          mode: hasLight ? 'currentUsageLimits' : 'usageOverview',
          limitCount: Array.isArray(limits) ? limits.length : 0,
          readFiles: c.readFile,
          handleReads: c.handleRead,
          readBytes: c.readBytes,
          stats: c.stat + c.lstat
        }
      };
    };
    if (phase === 'cold') {
      const r = await runOne();
      samplesMs.push(r.dt);
      if (!r.ok) correctnessOk = false;
      lastMeta = r.meta;
      lastFs = r.fs;
      trackMem();
    } else {
      for (let w = 0; w < warmup; w++) await runOne();
      for (let i = 0; i < samples; i++) {
        const r = await runOne();
        samplesMs.push(r.dt);
        if (!r.ok) correctnessOk = false;
        lastMeta = r.meta;
        lastFs = r.fs;
        trackMem();
      }
    }
  }

  // --- BM-03: Streaming Writes ---
  else if (workload === 'BM03_streamingWrites') {
    await initBenchEnv(mod, workDir);
    const sessions = [];
    for (let k = 0; k < 4; k++) {
      sessions.push(await mod.storeMod.createSession({ provider: 'gemini', title: `Stream ${k}` }));
    }
    await mod.storeMod.flushSessions();
    let round = 0;
    const chunk = 'The Absolute Zero streaming chunk payload with realistic markdown tokens.\n'.repeat(4);
    const runOne = async () => {
      round++;
      resetFsCounters();
      const t0 = performance.now();
      for (let cIdx = 0; cIdx < 30; cIdx++) {
        const isFinal = cIdx === 29;
        await Promise.all(
          sessions.map((s, sIdx) =>
            mod.storeMod.upsertMessageEvent(s.id, {
              kind: 'assistant_message',
              messageId: `stream-r${round}-s${sIdx}`,
              message: storedText(chunk.repeat(cIdx + 1)),
              state: isFinal ? 'final' : 'streaming',
              final: isFinal,
              time: Date.now() + cIdx
            })
          )
        );
      }
      await mod.storeMod.flushSessions();
      const dt = performance.now() - t0;
      const c = snapFsCounters();
      const verify = await mod.storeMod.readRecentEvents(sessions[0].id, 1, { kinds: ['assistant_message'] });
      return {
        dt,
        ok: verify.length === 1 && verify[0].message?.text?.length === chunk.length * 30,
        fs: c,
        meta: {
          renames: c.rename,
          appendFiles: c.appendFile,
          opens: c.open,
          lstats: c.lstat,
          fsyncedWriteFiles: c.fsyncedWriteFiles,
          unSyncedWriteFiles: c.unSyncedWriteFiles,
          tmpWriteFiles: c.tmpWriteFiles,
          writeBytes: c.writeBytes
        }
      };
    };
    for (let w = 0; w < warmup; w++) await runOne();
    for (let i = 0; i < samples; i++) {
      const r = await runOne();
      samplesMs.push(r.dt);
      if (!r.ok) correctnessOk = false;
      lastMeta = r.meta;
      lastFs = r.fs;
      trackMem();
    }
  }

  // --- BM-04a: Canonical Message Read ---
  else if (workload === 'BM04a_canonicalMessageRead') {
    globalThis.__GF_BENCH_DIR__ = workDir;
    mod.configMod.initConfigPath(workDir);
    mod.durableMod.initDurableStore(workDir);
    mod.secretsMod.initSecretsPath(workDir);
    mod.storeMod.initSessionStore(workDir);
    const sessionId = fixtureMeta.sessionId;
    const evict = () => {
      mod.storeMod.resetSessionStoreForTests();
      mod.storeMod.initSessionStore(workDir);
    };
    const runOne = async () => {
      resetFsCounters();
      const t0 = performance.now();
      const msgs = await mod.storeMod.readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] });
      const dt = performance.now() - t0;
      const c = snapFsCounters();
      return {
        dt,
        ok: msgs.length === 40,
        fs: c,
        meta: {
          messageCount: msgs.length,
          readBytes: c.readBytes,
          handleReadBytes: c.handleReadBytes,
          handleReads: c.handleRead,
          readFiles: c.readFile,
          readStreams: c.readStream
        }
      };
    };
    if (phase === 'cold') {
      const r = await runOne();
      samplesMs.push(r.dt);
      if (!r.ok) correctnessOk = false;
      lastMeta = r.meta;
      lastFs = r.fs;
      trackMem();
    } else {
      for (let w = 0; w < warmup; w++) {
        evict();
        await runOne();
      }
      for (let i = 0; i < samples; i++) {
        evict();
        const r = await runOne();
        samplesMs.push(r.dt);
        if (!r.ok) correctnessOk = false;
        lastMeta = r.meta;
        lastFs = r.fs;
        trackMem();
      }
    }
  }

  // --- BM-04b: Paged History Read ---
  else if (workload === 'BM04b_pagedHistoryRead') {
    globalThis.__GF_BENCH_DIR__ = workDir;
    mod.configMod.initConfigPath(workDir);
    mod.durableMod.initDurableStore(workDir);
    mod.secretsMod.initSecretsPath(workDir);
    mod.storeMod.initSessionStore(workDir);
    const sessionId = fixtureMeta.sessionId;
    const runOne = async () => {
      resetFsCounters();
      const t0 = performance.now();
      const evs = await mod.storeMod.readEvents(sessionId, { from: 1200, limit: 80 });
      const dt = performance.now() - t0;
      const c = snapFsCounters();
      return {
        dt,
        ok: evs.length === 80 && evs[0]?.seq === 1200,
        fs: c,
        meta: {
          count: evs.length,
          firstSeq: evs[0]?.seq ?? null,
          readBytes: c.readBytes,
          handleReadBytes: c.handleReadBytes,
          handleReads: c.handleRead,
          readFiles: c.readFile,
          readStreams: c.readStream
        }
      };
    };
    if (phase === 'cold') {
      const r = await runOne();
      samplesMs.push(r.dt);
      if (!r.ok) correctnessOk = false;
      lastMeta = r.meta;
      lastFs = r.fs;
      trackMem();
    } else {
      for (let w = 0; w < warmup; w++) await runOne();
      for (let i = 0; i < samples; i++) {
        const r = await runOne();
        samplesMs.push(r.dt);
        if (!r.ok) correctnessOk = false;
        lastMeta = r.meta;
        lastFs = r.fs;
        trackMem();
      }
    }
  }

  // --- BM-05: Global Search with 4 Independent Correctness Gates & Worker Memory ---
  else if (workload === 'BM05_globalSearch') {
    globalThis.__GF_BENCH_DIR__ = workDir;
    mod.configMod.initConfigPath(workDir);
    mod.durableMod.initDurableStore(workDir);
    mod.secretsMod.initSecretsPath(workDir);
    mod.storeMod.initSessionStore(workDir);
    const { coldTargetId, liveSessionId } = fixtureMeta;
    let liveTime = Math.max(Date.now(), fixtureMeta.baseTime) + 10_000;

    if (phase === 'cold') {
      resetFsCounters();
      const t0 = performance.now();
      const rInitial = await mod.searchMod.searchSessions('AZ_NEEDLE_COLD_73', 20);
      await mod.searchMod.searchIndexingSettled();
      const rSettled = await mod.searchMod.searchSessions('AZ_NEEDLE_COLD_73', 20);
      const dt = performance.now() - t0;
      const c = snapFsCounters();
      const coldHitOk = rSettled.results.length === 1 && rSettled.results[0]?.id === coldTargetId;
      correctnessOk = coldHitOk;
      samplesMs.push(dt);
      searchWorkerStats = typeof mod.searchWorkerMod?.getSearchWorkerStats === 'function'
        ? await mod.searchWorkerMod.getSearchWorkerStats()
        : null;
      const cacheStats = mod.searchMod.sessionSearchCacheStats();
      lastFs = c;
      lastMeta = {
        coldHitOk,
        initialCount: rInitial.results.length,
        settledCount: rSettled.results.length,
        mainHeapSearchCacheChars: cacheStats.chars,
        readBytes: c.readBytes
      };
      trackMem();
    } else {
      // Cold settle first so warm index + SQLite worker are hydrated.
      await mod.searchMod.searchSessions('AZ_NEEDLE_COLD_73', 20);
      await mod.searchMod.searchIndexingSettled();

      // Gate 1: Cold hit exact match
      const gate1Res = await mod.searchMod.searchSessions('AZ_NEEDLE_COLD_73', 20);
      const coldHitOk = gate1Res.results.length === 1 && gate1Res.results[0]?.id === coldTargetId;

      let prevToken = 'AZ_SUPERSEDE_INITIAL_0';
      let supersededHiddenBeforeSettle = true;
      let settledExactMatch = true;
      const timeToSearchableSamplesMs = [];

      // Warmup
      for (let w = 0; w < warmup; w++) {
        await mod.searchMod.searchSessions('AZ_NEEDLE_COLD_73', 20);
      }

      // Warm samples: measure indexed search latency + live mutation eventual-index gates
      for (let i = 0; i < samples; i++) {
        const nextToken = `AZ_LIVE_TOKEN_${spec.blockIndex || 0}_${i}`;
        liveTime += 1000;

        // Measure Gates 2 & 3 (supersededHiddenBeforeSettle + settledExactMatch + timeToSearchableMs)
        const tMut = performance.now();
        await mod.storeMod.upsertMessageEvent(liveSessionId, {
          kind: 'assistant_message',
          messageId: 'sa-live-canonical',
          message: storedText(`Live settled turn revision ${i} containing ${nextToken} and AZ_NEEDLE_LIVE_149.`),
          state: 'final',
          final: true,
          time: liveTime
        });
        // Gate 2: Superseded token MUST be hidden immediately BEFORE settle (0 stale hits)
        const preSettleOld = await mod.searchMod.searchSessions(prevToken, 20);
        if (preSettleOld.results.length !== 0) {
          supersededHiddenBeforeSettle = false;
        }
        await mod.searchMod.searchIndexingSettled();
        const postSettleNew = await mod.searchMod.searchSessions(nextToken, 20);
        const timeToSearchableMs = performance.now() - tMut;
        timeToSearchableSamplesMs.push(timeToSearchableMs);
        if (!(postSettleNew.results.length === 1 && postSettleNew.results[0]?.id === liveSessionId)) {
          settledExactMatch = false;
        }
        prevToken = nextToken;

        // Pure settled warm query latency (cold needle + newly settled live needle)
        resetFsCounters();
        const tQ = performance.now();
        const qCold = await mod.searchMod.searchSessions('AZ_NEEDLE_COLD_73', 20);
        const qLive = await mod.searchMod.searchSessions(nextToken, 20);
        const qDt = performance.now() - tQ;
        samplesMs.push(qDt);
        lastFs = snapFsCounters();

        if (!(qCold.results.length === 1 && qCold.results[0]?.id === coldTargetId)) {
          correctnessOk = false;
        }
        if (!(qLive.results.length === 1 && qLive.results[0]?.id === liveSessionId)) {
          settledExactMatch = false;
        }
        trackMem();
      }

      // Gate 4: Worker crash recovery (candidate arm where terminateSearchWorkerForTests exists)
      let workerCrashRecoveryOk = null;
      let crashDetails = { supported: false };
      if (
        typeof mod.searchWorkerMod?.terminateSearchWorkerForTests === 'function' &&
        typeof mod.searchWorkerMod?.getSearchWorkerStats === 'function'
      ) {
        const beforeStats = await mod.searchWorkerMod.getSearchWorkerStats();
        const oldEpoch = beforeStats?.epoch ?? 0;
        await mod.searchWorkerMod.terminateSearchWorkerForTests();
        // Immediate search right after crash MUST have 0 false negatives via fallback!
        const resFallback = await mod.searchMod.searchSessions('AZ_NEEDLE_COLD_73', 20);
        const fallbackHitOk = resFallback.results.length === 1 && resFallback.results[0]?.id === coldTargetId;
        await mod.searchMod.searchIndexingSettled();
        const afterStats = await mod.searchWorkerMod.getSearchWorkerStats();
        const resRecovered = await mod.searchMod.searchSessions('AZ_NEEDLE_COLD_73', 20);
        const recoveredHitOk = resRecovered.results.length === 1 && resRecovered.results[0]?.id === coldTargetId;
        const epochAdvanced = Boolean(afterStats && afterStats.epoch > oldEpoch);
        const docCountExact = afterStats?.docCount === 150;
        workerCrashRecoveryOk = Boolean(oldEpoch > 0 && fallbackHitOk && epochAdvanced && docCountExact && recoveredHitOk);
        crashDetails = {
          supported: true,
          oldEpoch,
          newEpoch: afterStats?.epoch ?? null,
          docCountBefore: beforeStats?.docCount ?? null,
          docCountAfter: afterStats?.docCount ?? null,
          fallbackHitOk,
          recoveredHitOk
        };
      }

      searchWorkerStats =
        typeof mod.searchWorkerMod?.getSearchWorkerStats === 'function'
          ? await mod.searchWorkerMod.getSearchWorkerStats()
          : null;
      const cacheStats = mod.searchMod.sessionSearchCacheStats();

      const gates = {
        coldHitOk,
        supersededHiddenBeforeSettle,
        settledExactMatch,
        workerCrashRecoveryOk,
        crashDetails
      };
      const allSupportedGatesPass =
        coldHitOk &&
        supersededHiddenBeforeSettle &&
        settledExactMatch &&
        (spec.arm === 'B'
          ? workerCrashRecoveryOk === true
          : (workerCrashRecoveryOk === null || workerCrashRecoveryOk === true));
      correctnessOk = correctnessOk && allSupportedGatesPass;

      extraPayload = {
        gates,
        timeToSearchableSamplesMs
      };
      lastMeta = {
        coldHitOk,
        supersededHiddenBeforeSettle,
        settledExactMatch,
        workerCrashRecoveryOk,
        timeToSearchableMedianMs: summarizeSamples(timeToSearchableSamplesMs, 'bm05-tts').medianMs,
        mainHeapSearchCacheChars: cacheStats.chars
      };
      trackMem();
    }
  }

  // --- BM-06: Local MCP Dispatch (/mcp-bridge/call) ---
  else if (workload === 'BM06_localMcpDispatch') {
    const prevStaging = process.env.COS_GEMINI_STAGING;
    process.env.COS_GEMINI_STAGING = '1';
    if (Array.isArray(mod.bridgeMod.DEFAULT_PORTS)) {
      mod.bridgeMod.DEFAULT_PORTS.splice(0, mod.bridgeMod.DEFAULT_PORTS.length, 0);
    }
    let mcpEndpoint = null;
    try {
      await initBenchEnv(mod, workDir);
      const wsDir = path.join(workDir, 'workspace');
      await fs.mkdir(wsDir, { recursive: true });
      for (let i = 0; i < 8; i++) {
        await fs.writeFile(
          path.join(wsDir, `file-${i}.ts`),
          `export const VAL_${i} = ${i};\n` +
            `export function compute_${i}(n: number) { return n + ${i}; }\n`.repeat(40),
          'utf8'
        );
      }
      const baseCfg = mod.configMod.defaultConfig();
      await mod.configMod.saveConfig({
        ...baseCfg,
        roots: [{ name: 'ws', path: wsDir }],
        capabilities: { ...baseCfg.capabilities, read: true },
        readOnly: false,
        sessions: { ...baseCfg.sessions, record: true },
        multiAgent: { ...baseCfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false, allowUnattributedCalls: true }
      });
      mod.bridgeMod.setBrowserOpener(async () => {});
      const port = await mod.bridgeMod.startBridge();
      const base = `http://127.0.0.1:${port}`;
      const browserId = 'azbenchbm0600001';
      const pairRes = await fetch(`${base}/pair`, {
        method: 'POST',
        headers: {
          'x-extension-protocol': String(mod.versionMod.BRIDGE_PROTOCOL),
          'x-extension-version': mod.versionMod.APP_VERSION,
          'x-extension-browser': browserId
        }
      }).then((r) => r.json());
      const tok = pairRes.token;
      const callApi = async (method, route, body) => {
        const r = await fetch(`${base}${route}`, {
          method,
          headers: {
            'x-extension-protocol': String(mod.versionMod.BRIDGE_PROTOCOL),
            'x-extension-version': mod.versionMod.APP_VERSION,
            'x-extension-browser': browserId,
            authorization: `Bearer ${tok}`,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {})
          },
          body: body !== undefined ? JSON.stringify(body) : undefined
        });
        return { status: r.status, body: await r.json() };
      };
      mcpEndpoint = await mod.mcpServerMod.startMcpServer(() => {
        const live = mod.configMod.getConfig();
        return {
          roots: live.roots,
          caps: { ...live.capabilities },
          readOnly: live.readOnly,
          sessionTools: live.sessions.record,
          agentTools: live.multiAgent.enabled
        };
      });
      mod.mcpEndpointMod.publishBridgeMcpEndpoint(mcpEndpoint.urls, mcpEndpoint.publication ?? null, mcpEndpoint.callTool ?? null);

      const conv = 'b6b6b6b6b6b60001';
      const inputId = crypto.randomUUID();
      const claimSrc = { tab: 61, documentId: `doc-bm06-${inputId.slice(0, 8)}`, navigationEpoch: 0 };
      const owner = `${claimSrc.tab}:${claimSrc.documentId}:0`;
      await mod.inputMod.enqueueInput({
        id: inputId,
        sessionId: null,
        provider: 'gemini',
        text: 'BM06 MCP Prime prompt',
        mode: 'auto',
        dueAt: Date.now(),
        model: null,
        reasoningEffort: null
      });
      await callApi('POST', '/input/claim', { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: claimSrc });
      await callApi('POST', '/input/claim', { id: inputId, owner, conversationId: null, authorize: true });
      const src = { ...claimSrc, navigationEpoch: 1 };
      const ack = await callApi('POST', '/input/ack', { id: inputId, owner, conversationId: conv, messageId: 'bm06-u1', provider: 'gemini', source: src });
      const cmdId = ack.body?.commandId || inputId;

      let callSeq = 0;
      const runOne = async () => {
        callSeq++;
        resetFsCounters();
        const t0 = performance.now();
        const res = await callApi('POST', '/mcp-bridge/call', {
          conversationId: conv,
          provider: 'gemini',
          agentCommandId: cmdId,
          callId: `bm06-call-${spec.blockIndex || 0}-${callSeq}`,
          surface: 'core',
          name: 'read',
          arguments: { paths: [`/ws/file-${callSeq % 8}.ts`] },
          source: src
        });
        const dt = performance.now() - t0;
        const c = snapFsCounters();
        return {
          dt,
          ok: res.status === 200 && res.body?.ok === true,
          fs: c,
          meta: {
            status: res.status,
            renames: c.rename,
            writeBytes: c.writeBytes,
            fsyncedWriteFiles: c.fsyncedWriteFiles,
            unSyncedWriteFiles: c.unSyncedWriteFiles,
            tmpWriteFiles: c.tmpWriteFiles
          }
        };
      };
      for (let w = 0; w < warmup; w++) await runOne();
      for (let i = 0; i < samples; i++) {
        const r = await runOne();
        samplesMs.push(r.dt);
        if (!r.ok) correctnessOk = false;
        lastMeta = r.meta;
        lastFs = r.fs;
        trackMem();
      }
    } finally {
      mod.mcpEndpointMod?.publishBridgeMcpEndpoint?.(null);
      await mcpEndpoint?.stop?.({ forceAfterMs: 500 }).catch(() => undefined);
      await mod.bridgeMod?.stopBridge?.().catch(() => undefined);
      if (prevStaging === undefined) delete process.env.COS_GEMINI_STAGING;
      else process.env.COS_GEMINI_STAGING = prevStaging;
    }
  }

  // --- BM-07a / BM-07b / BM-07c: Extension DOM Scan ---
  else if (
    workload === 'BM07a_domIdleCache' ||
    workload === 'BM07b_domStreamingTick' ||
    workload === 'BM07c_domColdSinglePass'
  ) {
    const chatgptDomSrc = readFileSync(path.join(armRoot, 'extension', 'chatgpt-dom.js'), 'utf8');
    const turnsHtml = Array.from({ length: 60 }, (_, i) => `
      <article data-testid="conversation-turn-${i * 2 + 1}" data-turn-id="tu-${i}">
        <div data-message-author-role="user" data-message-id="u-${i}"><div class="whitespace-pre-wrap">User prompt ${i}</div></div>
      </article>
      <article data-testid="conversation-turn-${i * 2 + 2}" data-turn-id="ta-${i}">
        <div data-message-author-role="assistant" data-message-id="a-${i}"><div class="markdown"><p>Assistant answer paragraph ${i} with <code>symbol_${i}</code></p></div></div>
        <button data-testid="copy-turn-action-button" aria-label="Copy"></button>
      </article>
    `).join('\n');
    const dom = new JSDOM(
      `<!doctype html><html><body><main><div id="thread">${turnsHtml}</div></main><form><div id="prompt-textarea" contenteditable="true"></div><button data-testid="send-button" aria-label="Send"></button></form></body></html>`,
      {
        url: 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111',
        runScripts: 'outside-only',
        pretendToBeVisual: true
      }
    );
    try {
      const win = dom.window;
      win.eval(chatgptDomSrc);
      let qsaCount = 0;
      const origDocQsa = win.document.querySelectorAll.bind(win.document);
      win.document.querySelectorAll = function (...a) {
        qsaCount++;
        return origDocQsa(...a);
      };
      const origElQsa = win.Element.prototype.querySelectorAll;
      win.Element.prototype.querySelectorAll = function (...a) {
        qsaCount++;
        return origElQsa.apply(this, a);
      };

      const lastArticle = win.document.querySelector('article[data-testid="conversation-turn-120"]');
      const lastParagraph = lastArticle.querySelector('.markdown p');
      let tick = 0;
      let staleReads = 0;

      const runOne = () => {
        tick++;
        qsaCount = 0;
        if (workload === 'BM07a_domIdleCache') {
          const t0 = performance.now();
          let turns = [];
          for (let k = 0; k < 4; k++) {
            turns = win.CLF_DOM.turns();
            win.CLF_DOM.composer();
            win.CLF_DOM.errors(turns);
          }
          const dt = performance.now() - t0;
          return { dt, ok: turns.length === 120, meta: { turns: turns.length, qsaCalls: qsaCount, staleReads: 0 } };
        }
        const expectedTurnId = `ta-live-${spec.blockIndex || 0}-${tick}`;
        const expectedToken = `stream_tok_${tick}`;
        const readsPerTick = workload === 'BM07b_domStreamingTick' ? 4 : 1;
        // Mutate live DOM synchronously before measuring reads
        lastArticle.setAttribute('data-turn-id', expectedTurnId);
        lastParagraph.textContent = `Streaming update ${expectedToken}`;
        const t0 = performance.now();
        let turns = [];
        for (let k = 0; k < readsPerTick; k++) {
          turns = win.CLF_DOM.turns();
          win.CLF_DOM.composer();
          win.CLF_DOM.errors(turns);
          if (k === 0) {
            const lastTurn = turns[turns.length - 1];
            if (!lastTurn || lastTurn.id !== expectedTurnId || !lastTurn.node?.textContent?.includes(expectedToken)) {
              staleReads++;
            }
          }
        }
        const dt = performance.now() - t0;
        return {
          dt,
          ok: turns.length === 120 && staleReads === 0,
          meta: { turns: turns.length, qsaCalls: qsaCount, staleReads }
        };
      };

      for (let w = 0; w < warmup; w++) runOne();
      staleReads = 0;
      for (let i = 0; i < samples; i++) {
        const r = runOne();
        samplesMs.push(r.dt);
        if (!r.ok) correctnessOk = false;
        lastMeta = r.meta;
        trackMem();
      }
      if (staleReads > 0) correctnessOk = false;
    } finally {
      dom.window.close();
    }
  }

  // --- BM-08: Renderer Unified Diff ---
  else if (workload === 'BM08_unifiedDiff') {
    const baseLines = Array.from(
      { length: 400 },
      (_, i) => `export function handler_${i}(value: number): number { /* multi-line comment ${i} */ return value + ${i}; }`
    );
    const nextLines = baseLines.map((l, i) => (i % 10 === 0 ? l.replace('return value +', 'return value * 2 +') : l));
    const baseText = baseLines.join('\n');
    const nextText = nextLines.join('\n');
    const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
    globalThis.document = dom.window.document;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Node = dom.window.Node;
    try {
      const host = dom.window.document.getElementById('host');
      const runOne = async () => {
        host.innerHTML = '';
        const t0 = performance.now();
        await mod.diffMod.renderUnifiedDiff(host, 'engine.ts', baseText, nextText, () => true);
        const dt = performance.now() - t0;
        const rows = host.querySelectorAll('.diff-line').length;
        return { dt, ok: rows > 40, meta: { renderedRows: rows } };
      };
      for (let w = 0; w < warmup; w++) await runOne();
      for (let i = 0; i < samples; i++) {
        const r = await runOne();
        samplesMs.push(r.dt);
        if (!r.ok) correctnessOk = false;
        lastMeta = r.meta;
        trackMem();
      }
    } finally {
      delete globalThis.document;
      delete globalThis.HTMLElement;
      delete globalThis.Node;
      dom.window.close();
    }
  }

  // --- BM-09a & BM-09b: Real Active Worker Event Wakeup & AbortSignal Cancel ---
  else if (workload === 'BM09a_activeWorkerEventWakeup' || workload === 'BM09b_abortSignalCancelLatency') {
    const baseCfg = mod.configMod.defaultConfig();
    await initBenchEnv(mod, workDir, {
      multiAgent: {
        ...baseCfg.multiAgent,
        enabled: true,
        maxWorkers: 6,
        autoWorktrees: false,
        allowUnattributedCalls: true
      }
    });
    mod.agentsMod.onSwarmPersistNow(async () => {});

    let iter = 0;
    const runOne = async () => {
      iter++;
      mod.agentsMod.resetAgentsForTests();
      mod.agentsMod.onSwarmPersistNow(async () => {});
      const primeConv = `conv-bm09-prime-${spec.blockIndex || 0}-${iter}`;
      const workerConv = `conv-bm09-worker-${spec.blockIndex || 0}-${iter}`;
      const caller = { requestId: null, transportKey: null, conversationId: primeConv, sessionId: null };

      const spawned = mod.agentsMod.spawn({
        caller,
        workers: [{ label: 'BM09 Worker', task: `Active worker wakeup trial ${iter}`, provider: 'chatgpt' }]
      });
      const workerId = spawned.created[0].id;
      const bound = mod.agentsMod.bindConversation(workerId, workerConv, spawned.runId);
      if (!bound) {
        return { dt: 0, ok: false, meta: { error: 'bindConversation_failed' } };
      }

      if (workload === 'BM09a_activeWorkerEventWakeup') {
        let tEmitted = 0;
        const waitP = mod.agentsMod.waitForCallerWorkerEvent({ ...caller, runId: spawned.runId }, 30_000);
        const timer = setTimeout(() => {
          tEmitted = performance.now();
          mod.agentsMod.finishWorkerConversation(workerConv, `BM09a finish payload ${iter}`);
        }, 2);
        let res;
        let tResolved;
        try {
          res = await waitP;
          tResolved = performance.now();
        } finally {
          clearTimeout(timer);
        }
        const dt = tEmitted > 0 ? Math.max(0, tResolved - tEmitted) : -1;
        const ok =
          tEmitted > 0 &&
          dt >= 0 &&
          dt < 500 &&
          res &&
          res.reason !== 'idle' &&
          res.reason !== 'timeout' &&
          res.reason !== 'aborted';
        return { dt, ok, meta: { reason: res?.reason ?? null, workerId, bound } };
      } else {
        const ac = new AbortController();
        let tAbort = 0;
        const waitP = mod.agentsMod.waitForCallerWorkerEvent({ ...caller, runId: spawned.runId }, 30_000, ac.signal);
        const timer = setTimeout(() => {
          tAbort = performance.now();
          ac.abort();
        }, 2);
        let res;
        let tResolved;
        try {
          res = await waitP;
          tResolved = performance.now();
        } finally {
          clearTimeout(timer);
        }
        const dt = tAbort > 0 ? Math.max(0, tResolved - tAbort) : -1;
        const ok = tAbort > 0 && dt >= 0 && dt < 500 && res?.reason === 'aborted';
        return { dt, ok, meta: { reason: res?.reason ?? null, workerId, bound } };
      }
    };

    for (let w = 0; w < warmup; w++) await runOne();
    for (let i = 0; i < samples; i++) {
      const r = await runOne();
      if (!r.ok) {
        failures++;
        correctnessOk = false;
      }
      samplesMs.push(r.dt);
      lastMeta = r.meta;
      trackMem();
    }
  } else {
    throw new Error(`Unknown BM workload: ${workload}`);
  }

  const cpuDiff = process.cpuUsage(cpuStart);
  const memory = captureMemorySnapshot(heapUsedBefore, peakRss, peakHeap, searchWorkerStats);

  return {
    workload,
    arm: spec.arm,
    phase,
    samplesMs,
    failures,
    correctnessOk,
    cpuUserMs: roundNum(cpuDiff.user / 1000, 2),
    cpuSystemMs: roundNum(cpuDiff.system / 1000, 2),
    memory,
    fsCounters: lastFs,
    meta: lastMeta,
    extra: extraPayload
  };
}

// ---------------------------------------------------------------------------
// Section V — Intelligence Efficiency Experiments (IE-01 .. IE-05)
// ---------------------------------------------------------------------------

function makeContextOriginal(text, attachmentId = '11111111-1111-4111-8111-111111111111') {
  const bytes = Buffer.from(text, 'utf8');
  return {
    attachmentId,
    sha256: sha256Buffer(bytes),
    totalChars: text.length,
    totalBytes: bytes.length,
    text
  };
}

function applySimpleUnifiedDiff(originalText, unifiedDiffText) {
  const origLines = originalText.split('\n');
  const diffLines = unifiedDiffText.split('\n');
  const out = [];
  let origCursor = 0;
  let i = 0;
  while (i < diffLines.length) {
    const line = diffLines[i];
    const m = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(line);
    if (!m) {
      i++;
      continue;
    }
    const oldStart = Number(m[1]);
    const oldCount = Number(m[2]);
    const targetIdx = oldCount === 0 ? oldStart : oldStart - 1;
    while (origCursor < targetIdx) {
      out.push(origLines[origCursor++]);
    }
    i++;
    while (i < diffLines.length && !diffLines[i].startsWith('@@ ')) {
      const dl = diffLines[i];
      if (dl.startsWith(' ')) {
        if (origLines[origCursor] !== dl.slice(1)) {
          throw new Error(`Context mismatch at line ${origCursor + 1}`);
        }
        out.push(origLines[origCursor++]);
      } else if (dl.startsWith('-')) {
        if (origLines[origCursor] !== dl.slice(1)) {
          throw new Error(`Deletion mismatch at line ${origCursor + 1}`);
        }
        origCursor++;
      } else if (dl.startsWith('+')) {
        out.push(dl.slice(1));
      }
      i++;
    }
  }
  while (origCursor < origLines.length) {
    out.push(origLines[origCursor++]);
  }
  return out.join('\n');
}

function buildIe01Fixtures() {
  // 1. Passing Vitest log (120 files, ~15 KB)
  const passingLines = [' RUN  v5.0.5 E:/Project/gemforge', ''];
  for (let i = 1; i <= 120; i++) {
    const id = String(i).padStart(3, '0');
    passingLines.push(
      ` ✓ test/unit/subsystem-${id}.test.ts (8 tests) ${12 + (i % 19)}ms — passed all assertions cleanly across module_${id}`
    );
  }
  passingLines.push(
    '',
    ' Test Files  120 passed (120)',
    '      Tests  960 passed (960)',
    '   Start at  12:00:00',
    '   Duration  11.84s (transform 1.42s, setup 0ms, collect 3.10s, tests 5.90s)',
    'Exit code 0'
  );
  const passingVitestLog = passingLines.join('\n');

  // 2a. Failing Vitest log (90 passing files + planted FAIL / AssertionError / TypeError / stack)
  const failVitestLines = [' RUN  v5.0.5 E:/Project/gemforge', ''];
  for (let i = 1; i <= 90; i++) {
    const id = String(i).padStart(3, '0');
    failVitestLines.push(
      ` ✓ test/unit/suite-${id}.test.ts (6 tests) ${10 + (i % 15)}ms — passed without regressions in handler_${id}`
    );
  }
  const plantedVitestMarkers = [
    'FAIL test/auth/session-guard.test.ts > rejects expired prime lease',
    'AssertionError: expected 200 to be 403 // PLANTED_VITEST_ASSERT_01',
    'Expected: 403',
    'Received: 200',
    'TypeError: Cannot read properties of undefined (reading \'navigationEpoch\') // PLANTED_VITEST_TYPE_02',
    '    at verifyPrimeLease (src/main/bridge.ts:412:18)'
  ];
  failVitestLines.push(
    '',
    ...plantedVitestMarkers,
    '',
    ' Test Files  1 failed | 90 passed (91)',
    '      Tests  2 failed | 540 passed (542)',
    '   Duration  9.42s'
  );
  const failingVitestLog = failVitestLines.join('\n');

  // 2b. Failing tsc log (verbose file traces + 4 planted TS errors + summary)
  const tscLines = ['Version 7.0.2', 'TSFILE: out/main/index.js'];
  for (let i = 1; i <= 140; i++) {
    const id = String(i).padStart(3, '0');
    tscLines.push(`TSFILE: out/main/modules/module-${id}.js (checked 0 diagnostics in ${8 + (i % 9)}ms)`);
  }
  const plantedTscMarkers = [
    "src/main/bridge.ts(412,18): error TS2345: Argument of type 'string | null' is not assignable to parameter of type 'string'. // PLANTED_TSC_01",
    "src/main/goal.ts(1548,9): error TS2322: Type 'number' is not assignable to type 'boolean'. // PLANTED_TSC_02",
    "src/main/session/search.ts(527,12): error TS2532: Object is possibly 'undefined'. // PLANTED_TSC_03",
    "src/main/session/usage.ts(602,21): error TS7006: Parameter 'slot' implicitly has an 'any' type. // PLANTED_TSC_04"
  ];
  tscLines.push(...plantedTscMarkers, '', 'Found 4 errors in 4 files.');
  const failingTscLog = tscLines.join('\n');

  // 3. Noisy git diff (10 files, ~18 KB)
  const diffBlocks = [];
  for (let f = 1; f <= 10; f++) {
    const fname = `src/main/modules/feature-${String(f).padStart(2, '0')}.ts`;
    diffBlocks.push(
      `diff --git a/${fname} b/${fname}`,
      `index 1111111..2222222 100644`,
      `--- a/${fname}`,
      `+++ b/${fname}`,
      `@@ -10,20 +10,24 @@ export function runFeature${f}() {`
    );
    for (let l = 0; l < 18; l++) {
      diffBlocks.push(`   const ctx_${f}_${l} = computeDeterministicMetric(${f}, ${l}, 'context-line-padding-text');`);
    }
    for (let l = 0; l < 5; l++) {
      diffBlocks.push(`-  const oldVal_${f}_${l} = legacyComputation(${f}, ${l});`);
      diffBlocks.push(`+  const newVal_${f}_${l} = optimizedComputation(${f}, ${l});`);
    }
    diffBlocks.push(`+  return summarizeFeature${f}();`);
  }
  const noisyGitDiff = diffBlocks.join('\n');

  // 4. Dense-error negative control (>40 real unique TS errors; packetizer MUST fail closed and return null)
  const denseErrorCount = 48;
  const denseErrorLines = ['Version 7.0.2', 'TSFILE: out/main/index.js'];
  for (let i = 1; i <= 60; i++) {
    const id = String(i).padStart(3, '0');
    denseErrorLines.push(`TSFILE: out/main/modules/dense-noise-${id}.js (checked 0 diagnostics in ${7 + (i % 9)}ms)`);
  }
  for (let e = 1; e <= denseErrorCount; e++) {
    const id = String(e).padStart(2, '0');
    denseErrorLines.push(
      `src/main/modules/broken-${id}.ts(${10 + e},${4 + (e % 12)}): error TS2322: Type 'string' is not assignable to type 'number' in handler_${id}. // DENSE_ERR_${id}`
    );
  }
  denseErrorLines.push('', `Found ${denseErrorCount} errors in ${denseErrorCount} files.`);
  const denseErrorTscLog = denseErrorLines.join('\n');

  return {
    passingVitestLog,
    failingVitestLog,
    plantedVitestMarkers,
    failingTscLog,
    plantedTscMarkers,
    noisyGitDiff,
    denseErrorTscLog,
    denseErrorCount
  };
}

function evalExtensionWorkerBootstrap(armRoot, toolsResp) {
  const contentSrc = readFileSync(path.join(armRoot, 'extension', 'content.js'), 'utf8');
  const startIdx = contentSrc.indexOf('function readGeminiMcpTools(reply)');
  const endIdx = contentSrc.indexOf('function parseGeminiMcpFences(text)');
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    throw new Error(`Could not locate Gemini MCP bootstrap functions in ${path.join(armRoot, 'extension', 'content.js')}`);
  }
  const slice = contentSrc.slice(startIdx, endIdx);
  const workerOpening =
    '(GemForge: you are worker-1, a worker. Carry out the assigned task and report findings.)\n\n# Gemini Worker\nAnalyze src/main/session/search.ts and report exact findings.';
  const sandbox = {
    GEMINI_NATIVE_DRAFT_BUDGET: 28_000,
    GEMINI_PAID_DRAFT_BUDGET: 64_000,
    GEMINI_MCP_BOOTSTRAP_HEADER: '## Local CoS MCP tools (cos-mcp v1)',
    geminiMcpBootstrapCache: new Map(),
    geminiMcpTools: null,
    geminiMcpToolsFlight: null,
    isGeminiProvider: () => true,
    CLF_DOM: { isNewChatPage: () => true },
    agent: { id: 'worker-1' },
    geminiMcpRole: null,
    ask: async () => ({ ok: true, data: toolsResp }),
    Map,
    Set,
    Array,
    Object,
    JSON,
    Math,
    Number,
    String,
    Boolean
  };
  vm.createContext(sandbox);
  vm.runInContext(slice, sandbox, { filename: 'content-bootstrap-slice.js' });
  const normalizedTools = sandbox.readGeminiMcpTools({ ok: true, data: toolsResp }) || [];
  const isWorkerCallArg = contentSrc.includes("boot.type === 'resume' ? { scope: 'prime', commandId: boot.id, client: RUN_ID } : { scope: 'worker' }");
  const scopeArg = isWorkerCallArg ? { scope: 'worker' } : null;
  return sandbox
    .withGeminiMcpBootstrap(workerOpening, 'bench:worker-1', () => true, scopeArg, 28_000)
    .then((fullPrompt) => {
      const marker = 'Available tools (JSON):\n';
      const idx = fullPrompt.indexOf(marker);
      const catalogJson = idx >= 0 ? fullPrompt.slice(idx + marker.length) : '';
      return {
        scopeArg,
        normalizedTools,
        fullPromptChars: fullPrompt.length,
        catalogChars: catalogJson.length,
        catalogParsed: catalogJson ? JSON.parse(catalogJson) : []
      };
    });
}

async function runIntelligenceExperimentInWorker(mod, spec) {
  const { experiment, workDir, armRoot, arm } = spec;

  // --- IE-01: Exec & Log Context Projection ---
  if (experiment === 'IE-01_execAndLogContextProjection') {
    const fx = buildIe01Fixtures();
    const formatOutlineEnvelope = (val) =>
      JSON.stringify({
        kind: 'gemforge-context-document',
        ...val,
        guidance:
          'Exact excerpts of the original tool result, not a complete file or proof of absence. Use inspect_session_document to search or read_session_document for exact UTF-16 chunks, starting at offset 0.'
      });
    const measureWire = (val) =>
      mod.contextInspectionMod.geminiContextWireBytes(
        'ie01-call-1',
        'core',
        'read',
        formatOutlineEnvelope(val)
      );

    const outlinePassing = mod.contextInspectionMod.automaticLogOutline(
      makeContextOriginal(fx.passingVitestLog),
      measureWire
    );
    const outlineFailingVitest = mod.contextInspectionMod.automaticLogOutline(
      makeContextOriginal(fx.failingVitestLog),
      measureWire
    );

    const hasExecSummarizer = typeof mod.localIntelligenceMod?.summarizeExecCommandOutput === 'function';
    const execPassing = hasExecSummarizer
      ? mod.localIntelligenceMod.summarizeExecCommandOutput({
          command: 'npx vitest run',
          output: fx.passingVitestLog,
          exitCode: 0
        })
      : null;
    const execFailingVitest = hasExecSummarizer
      ? mod.localIntelligenceMod.summarizeExecCommandOutput({
          command: 'npx vitest run',
          output: fx.failingVitestLog,
          exitCode: 1
        })
      : null;
    const execFailingTsc = hasExecSummarizer
      ? mod.localIntelligenceMod.summarizeExecCommandOutput({
          command: 'npx tsc --noEmit',
          output: fx.failingTscLog,
          exitCode: 2
        })
      : null;
    const execGitDiff = hasExecSummarizer
      ? mod.localIntelligenceMod.summarizeExecCommandOutput({
          command: 'git diff',
          output: fx.noisyGitDiff,
          exitCode: 0
        })
      : null;
    const execDenseError = hasExecSummarizer
      ? mod.localIntelligenceMod.summarizeExecCommandOutput({
          command: 'npx tsc --noEmit',
          output: fx.denseErrorTscLog,
          exitCode: 2
        })
      : null;

    // Check planted error recall on exec outputs (and outline for failing vitest)
    const vitestSummaryText = execFailingVitest ? execFailingVitest.formattedText : fx.failingVitestLog;
    const tscSummaryText = execFailingTsc ? execFailingTsc.formattedText : fx.failingTscLog;
    const vitestMarkersFound = fx.plantedVitestMarkers.filter((m) => vitestSummaryText.includes(m));
    const tscMarkersFound = fx.plantedTscMarkers.filter((m) => tscSummaryText.includes(m));
    const vitestExitPreserved = execFailingVitest ? execFailingVitest.exitCode === 1 && vitestSummaryText.includes('exit=1') : true;
    const tscExitPreserved = execFailingTsc ? execFailingTsc.exitCode === 2 && tscSummaryText.includes('exit=2') : true;

    const rawPassingWireBytes = mod.contextInspectionMod.geminiContextWireBytes(
      'ie01-call-1',
      'core',
      'read',
      fx.passingVitestLog
    );
    const outlinePassingStr = outlinePassing ? formatOutlineEnvelope(outlinePassing) : null;
    const outlinePassingWireBytes = outlinePassing ? measureWire(outlinePassing) : rawPassingWireBytes;
    const outlineFailingStr = outlineFailingVitest ? formatOutlineEnvelope(outlineFailingVitest) : null;

    return {
      arm,
      cases: {
        passingVitest_automaticLogOutline: {
          rawBytes: Buffer.byteLength(fx.passingVitestLog, 'utf8'),
          rawWireBytes: rawPassingWireBytes,
          rawChars: fx.passingVitestLog.length,
          projected: Boolean(outlinePassingStr),
          projectedBytes: outlinePassingWireBytes,
          projectedChars: outlinePassingStr ? outlinePassingStr.length : fx.passingVitestLog.length,
          errorLikeLines: outlinePassing?.errorLikeLines ?? null,
          summaryLinesCount: outlinePassing?.summaryLinesCount ?? null
        },
        passingVitest_execPacketizer: {
          rawBytes: Buffer.byteLength(fx.passingVitestLog, 'utf8'),
          rawChars: fx.passingVitestLog.length,
          projected: Boolean(execPassing),
          projectedBytes: execPassing ? Buffer.byteLength(execPassing.formattedText, 'utf8') : Buffer.byteLength(fx.passingVitestLog, 'utf8'),
          projectedChars: execPassing ? execPassing.formattedText.length : fx.passingVitestLog.length,
          parser: execPassing?.parser ?? null,
          counts: execPassing?.counts ?? null
        },
        failingVitest_execPacketizer: {
          rawBytes: Buffer.byteLength(fx.failingVitestLog, 'utf8'),
          rawChars: fx.failingVitestLog.length,
          projected: Boolean(execFailingVitest),
          projectedBytes: execFailingVitest ? Buffer.byteLength(execFailingVitest.formattedText, 'utf8') : Buffer.byteLength(fx.failingVitestLog, 'utf8'),
          projectedChars: execFailingVitest ? execFailingVitest.formattedText.length : fx.failingVitestLog.length,
          parser: execFailingVitest?.parser ?? null,
          counts: execFailingVitest?.counts ?? null,
          outlineProjected: Boolean(outlineFailingStr),
          plantedRecall: {
            found: vitestMarkersFound.length,
            total: fx.plantedVitestMarkers.length,
            exitCodePreserved: vitestExitPreserved
          }
        },
        failingTsc_execPacketizer: {
          rawBytes: Buffer.byteLength(fx.failingTscLog, 'utf8'),
          rawChars: fx.failingTscLog.length,
          projected: Boolean(execFailingTsc),
          projectedBytes: execFailingTsc ? Buffer.byteLength(execFailingTsc.formattedText, 'utf8') : Buffer.byteLength(fx.failingTscLog, 'utf8'),
          projectedChars: execFailingTsc ? execFailingTsc.formattedText.length : fx.failingTscLog.length,
          parser: execFailingTsc?.parser ?? null,
          counts: execFailingTsc?.counts ?? null,
          plantedRecall: {
            found: tscMarkersFound.length,
            total: fx.plantedTscMarkers.length,
            exitCodePreserved: tscExitPreserved
          }
        },
        noisyGitDiff_execPacketizer: {
          rawBytes: Buffer.byteLength(fx.noisyGitDiff, 'utf8'),
          rawChars: fx.noisyGitDiff.length,
          projected: Boolean(execGitDiff),
          projectedBytes: execGitDiff ? Buffer.byteLength(execGitDiff.formattedText, 'utf8') : Buffer.byteLength(fx.noisyGitDiff, 'utf8'),
          projectedChars: execGitDiff ? execGitDiff.formattedText.length : fx.noisyGitDiff.length,
          parser: execGitDiff?.parser ?? null,
          counts: execGitDiff?.counts ?? null
        }
      },
      negativeControls: {
        denseErrorTscOver40: {
          errorCount: fx.denseErrorCount,
          rawBytes: Buffer.byteLength(fx.denseErrorTscLog, 'utf8'),
          rawChars: fx.denseErrorTscLog.length,
          projected: Boolean(execDenseError),
          returnedNull: execDenseError === null
        }
      }
    };
  }

  // --- IE-02: Repeated File Read Dedup & Delta ---
  if (experiment === 'IE-02_repeatedFileReadDedupAndDelta') {
    const targetPaths = [
      'src/main/session/context-inspection.ts',
      'src/main/session/compaction-advisor.ts',
      'src/main/session/search-worker.ts'
    ];
    const files = targetPaths.map((rel) => {
      const realPath = path.join(REPO_ROOT, rel);
      const text = readFileSync(realPath, 'utf8').replace(/\r\n/g, '\n');
      const lines = text.split('\n');
      return {
        rel,
        realPath,
        virtualPath: `/project/gemforge/${rel}`,
        text,
        lines,
        totalLines: lines.length,
        size: Buffer.byteLength(text, 'utf8'),
        sha256: sha256String(text)
      };
    });

    // Apply a realistic 4-line edit to File 1 (in-memory only!)
    const f0EditedLines = [...files[0].lines];
    const editAt = Math.min(20, Math.floor(f0EditedLines.length / 4));
    f0EditedLines[editAt] = `${f0EditedLines[editAt]} // az-edit-line-1`;
    f0EditedLines[editAt + 1] = `${f0EditedLines[editAt + 1]} // az-edit-line-2`;
    f0EditedLines.splice(editAt + 2, 0, '// az-inserted-line-3', '// az-inserted-line-4');
    const f0EditedText = f0EditedLines.join('\n');
    const f0Edited = {
      ...files[0],
      text: f0EditedText,
      lines: f0EditedLines,
      totalLines: f0EditedLines.length,
      size: Buffer.byteLength(f0EditedText, 'utf8'),
      sha256: sha256String(f0EditedText)
    };

    const hasLedger = typeof mod.localIntelligenceMod?.ConversationReadLedger === 'function';
    const ledger = hasLedger ? new mod.localIntelligenceMod.ConversationReadLedger() : null;
    const convA = 'conv-ie02-main';
    const convB = 'conv-ie02-other';

    const sliceRange = (f, startLine, endLine) => f.lines.slice(startLine - 1, endLine).join('\n');

    const workflowSteps = [
      { turn: 1, callId: 'c1', file: files[0], startLine: 1, endLine: files[0].totalLines, label: 'initial_read_file1' },
      { turn: 1, callId: 'c2', file: files[1], startLine: 1, endLine: files[1].totalLines, label: 'initial_read_file2' },
      { turn: 1, callId: 'c3', file: files[2], startLine: 1, endLine: files[2].totalLines, label: 'initial_read_file3' },
      { turn: 2, callId: 'c4', file: files[0], startLine: 1, endLine: files[0].totalLines, label: 'repeat_unchanged_file1_full' },
      { turn: 2, callId: 'c5', file: files[1], startLine: 1, endLine: 120, label: 'repeat_unchanged_file2_range' },
      { turn: 3, callId: 'c6', file: files[2], startLine: 1, endLine: files[2].totalLines, label: 'repeat_unchanged_file3_full' },
      { turn: 4, callId: 'c7', file: f0Edited, startLine: 1, endLine: f0Edited.totalLines, label: 'edited_4lines_file1_delta' },
      { turn: 5, callId: 'c8', file: f0Edited, startLine: 1, endLine: f0Edited.totalLines, label: 'repeat_unchanged_edited_file1' },
      { turn: 6, callId: 'c9', file: files[1], startLine: 1, endLine: files[1].totalLines, label: 'repeat_unchanged_file2_full' },
      { turn: 6, callId: 'c10', file: files[2], startLine: 50, endLine: 180, label: 'repeat_unchanged_file3_range' }
    ];

    let beforeChars = 0;
    let afterChars = 0;
    let unchangedHits = 0;
    let deltaHits = 0;
    let sha256FidelityOk = true;
    let lineRangeFidelityOk = true;
    let deltaReconstructionOk = false;
    const perTurn = [];

    for (const step of workflowSteps) {
      const fullSlice = sliceRange(step.file, step.startLine, step.endLine);
      beforeChars += fullSlice.length;
      if (!ledger) {
        afterChars += fullSlice.length;
        perTurn.push({ turn: step.turn, label: step.label, mode: 'raw', rawChars: fullSlice.length, deliveredChars: fullSlice.length });
        continue;
      }
      const match = ledger.checkRepeatedFileRead(convA, {
        realPath: step.file.realPath,
        virtualPath: step.file.virtualPath,
        sha256: step.file.sha256,
        size: step.file.size,
        totalLines: step.file.totalLines,
        startLine: step.startLine,
        endLine: step.endLine,
        currentText: step.startLine === 1 && step.endLine === step.file.totalLines ? step.file.text : undefined
      });
      if (match?.kind === 'unchanged') {
        unchangedHits++;
        afterChars += match.receiptText.length;
        if (match.sha256 !== step.file.sha256 || !match.receiptText.includes(step.file.sha256.slice(0, 12))) {
          sha256FidelityOk = false;
        }
        if (
          match.startLine !== step.startLine ||
          match.endLine !== step.endLine ||
          !match.receiptText.includes(`lines ${step.startLine}-${step.endLine}`)
        ) {
          lineRangeFidelityOk = false;
        }
        perTurn.push({ turn: step.turn, label: step.label, mode: 'unchanged', rawChars: fullSlice.length, deliveredChars: match.receiptText.length });
      } else if (match?.kind === 'delta') {
        deltaHits++;
        afterChars += match.unifiedDiffText.length;
        if (match.prevSha256 !== files[0].sha256 || match.sha256 !== step.file.sha256) {
          sha256FidelityOk = false;
        }
        const reconstructed = applySimpleUnifiedDiff(files[0].text, match.unifiedDiffText);
        deltaReconstructionOk = sha256String(reconstructed) === step.file.sha256 && reconstructed === step.file.text;
        perTurn.push({ turn: step.turn, label: step.label, mode: 'delta', rawChars: fullSlice.length, deliveredChars: match.unifiedDiffText.length });
      } else {
        afterChars += fullSlice.length;
        perTurn.push({ turn: step.turn, label: step.label, mode: 'raw', rawChars: fullSlice.length, deliveredChars: fullSlice.length });
      }
      ledger.recordFileRead(convA, {
        realPath: step.file.realPath,
        virtualPath: step.file.virtualPath,
        sha256: step.file.sha256,
        size: step.file.size,
        totalLines: step.file.totalLines,
        startLine: step.startLine,
        endLine: step.endLine,
        callId: step.callId,
        textIfSmall: step.startLine === 1 && step.endLine === step.file.totalLines ? step.file.text : undefined
      });
    }

    // Cross-conversation isolation & clearConversationReadLedger gate
    let otherConvLeaks = 0;
    let postClearLeaks = 0;
    if (ledger) {
      for (const f of files) {
        const leak = ledger.checkRepeatedFileRead(convB, {
          realPath: f.realPath,
          virtualPath: f.virtualPath,
          sha256: f.sha256,
          size: f.size,
          totalLines: f.totalLines,
          startLine: 1,
          endLine: f.totalLines,
          currentText: f.text
        });
        if (leak !== null) otherConvLeaks++;
      }
      // Also exercise exported singleton + clearConversationReadLedger
      mod.localIntelligenceMod.conversationReadLedger.recordFileRead(convA, {
        realPath: files[0].realPath,
        virtualPath: files[0].virtualPath,
        sha256: files[0].sha256,
        size: files[0].size,
        totalLines: files[0].totalLines,
        startLine: 1,
        endLine: files[0].totalLines,
        callId: 'singleton-1',
        textIfSmall: files[0].text
      });
      mod.localIntelligenceMod.clearConversationReadLedger(convA);
      const afterClearSingleton = mod.localIntelligenceMod.conversationReadLedger.checkRepeatedFileRead(convA, {
        realPath: files[0].realPath,
        virtualPath: files[0].virtualPath,
        sha256: files[0].sha256,
        size: files[0].size,
        totalLines: files[0].totalLines,
        startLine: 1,
        endLine: files[0].totalLines
      });
      if (afterClearSingleton !== null) postClearLeaks++;
      ledger.clear(convA);
      const afterClearInstance = ledger.checkRepeatedFileRead(convA, {
        realPath: files[1].realPath,
        virtualPath: files[1].virtualPath,
        sha256: files[1].sha256,
        size: files[1].size,
        totalLines: files[1].totalLines,
        startLine: 1,
        endLine: files[1].totalLines
      });
      if (afterClearInstance !== null) postClearLeaks++;
    }

    const reductionPct = beforeChars > 0 ? roundNum(((beforeChars - afterChars) / beforeChars) * 100, 2) : 0;
    const qualityGatePassed =
      hasLedger &&
      unchangedHits === 6 &&
      deltaHits === 1 &&
      sha256FidelityOk &&
      lineRangeFidelityOk &&
      deltaReconstructionOk &&
      otherConvLeaks === 0 &&
      postClearLeaks === 0;

    return {
      basis: 'local_estimated',
      sourceFilesUsed: targetPaths,
      beforeChars,
      afterChars,
      savedChars: beforeChars - afterChars,
      reductionPct,
      localEstimatedTokensBefore: localEstTokens(beforeChars),
      localEstimatedTokensAfter: localEstTokens(afterChars),
      localEstimatedTokensSaved: localEstTokens(beforeChars) - localEstTokens(afterChars),
      unchangedHits,
      deltaHits,
      perTurn,
      qualityGate: {
        passed: qualityGatePassed,
        sha256FidelityOk,
        lineRangeFidelityOk,
        deltaReconstructionOk,
        otherConvLeaks,
        postClearLeaks
      }
    };
  }

  // --- IE-03: Goal Judge Evidence Packet & Short-Circuit ---
  if (experiment === 'IE-03_goalJudgeEvidencePacketAndShortCircuit') {
    const constraints = [
      'NEVER modify E:/Project/chat-on-steroids-gemini or any legacy CoS runtime files.',
      'ALWAYS run tsc --noEmit and vitest before declaring any phase complete.',
      'DO NOT chain PowerShell 5.1 commands with && or ||.',
      'MUST keep src/main/session/local-intelligence.ts pure with zero external dependencies.'
    ];
    const originalGoal = [
      'Implement Project Absolute Zero benchmark reconstruction and intelligence efficiency verification.',
      `- ${constraints[0]}`,
      `- ${constraints[1]}`,
      `- ${constraints[2]}`
    ].join('\n');

    const planSteps = [
      { step: 'Fix Goal send authority and recovery attribution', status: 'completed' },
      { step: 'Add multi-account slot isolation tests', status: 'completed' },
      { step: 'Build local-intelligence deterministic primitives', status: 'completed' },
      { step: 'Wire compaction-advisor safety barriers', status: 'completed' },
      { step: 'Author bench-absolute-zero scientific harness', status: 'in_progress' },
      { step: 'Run final verification and archive outputs', status: 'pending' }
    ];

    const receipts = [
      { command: 'tsc --noEmit', exitCode: 0, outcome: 'Typecheck passed with 0 errors across all workspaces' },
      { command: 'vitest run test/gf-absolute-zero-authority.test.ts', exitCode: 0, outcome: '42 passed (42)' },
      { command: 'vitest run test/search.test.ts', exitCode: 1, outcome: '1 failed: transient worker restart assertion fixed in next commit' },
      { command: 'vitest run test/search.test.ts', exitCode: 0, outcome: '28 passed (28) after epoch check fix' },
      { command: 'vitest run test/local-handoff.test.ts', exitCode: 0, outcome: '19 passed (19)' },
      { command: 'electron-vite build', exitCode: 0, outcome: 'Built main, preload, and renderer bundles cleanly' }
    ];

    const workers = [
      { id: 'worker-1', label: 'Authority', state: 'sleeping', provider: 'chatgpt', model: 'gpt-6-thinking', summary: 'Hardened /goal/ack send proof and recovery attribution.' },
      { id: 'worker-2', label: 'Usage', state: 'sleeping', provider: 'gemini', model: 'neon', summary: 'Implemented usage refresh nonce gating and 5h/7d staleness checks.' },
      { id: 'worker-3', label: 'Bench', state: 'finished', provider: 'chatgpt', model: 'gpt-6-thinking', summary: 'Completed raw sample provenance schema review.' }
    ];

    // 40 noisy turns totaling ~85 KB raw Goal Judge prose
    const turns = [];
    for (let t = 1; t <= 40; t++) {
      if (t === 15) {
        turns.push({
          role: 'user',
          text: `Additional constraint: ${constraints[3]}\n` + 'Detailed architectural discussion on boundary isolation. '.repeat(25),
          toolCallCount: 0
        });
      } else if (t % 2 === 1) {
        turns.push({
          role: 'user',
          text: `Turn ${t} steering update and log excerpt: ` + `line_${t}_trace_payload_verification_context `.repeat(45),
          toolCallCount: 0
        });
      } else {
        turns.push({
          role: 'assistant',
          text: `Turn ${t} analysis: examined files, ran checks, inspected intermediate diff hunks and tool results. ` +
            `Detailed reasoning trace for iteration ${t} across session store, bridge, and extension handlers. `.repeat(22),
          toolCallCount: t >= 37 ? 0 : 3
        });
      }
    }

    const packet = mod.localIntelligenceMod.buildGoalJudgeEvidencePacket({
      originalGoal,
      planSteps,
      receipts,
      workers,
      turns
    });

    // Baseline b61d7fb sent raw history up to MAX_CONTEXT_CHARS (120,000) to Goal Judge
    const baselineRawJudgeChars = Math.min(120_000, packet.originalChars);

    // 3 repeated no-tool turns short-circuit test
    const repeatedReply = 'All previous steps are summarized above; waiting for further direction without running additional tools.';
    const scTurn1 = mod.localIntelligenceMod.classifyDeterministicGoalShortCircuit({
      planSteps,
      activeWorkers: 0,
      openUserRequests: 0,
      lastVerificationExitCode: 0,
      consecutiveNoToolFollowups: 1,
      latestAssistantText: repeatedReply,
      previousAssistantText: null
    });
    const scTurn2 = mod.localIntelligenceMod.classifyDeterministicGoalShortCircuit({
      planSteps,
      activeWorkers: 0,
      openUserRequests: 0,
      lastVerificationExitCode: 0,
      consecutiveNoToolFollowups: 2,
      latestAssistantText: repeatedReply,
      previousAssistantText: repeatedReply
    });
    const scTurn3 = mod.localIntelligenceMod.classifyDeterministicGoalShortCircuit({
      planSteps,
      activeWorkers: 0,
      openUserRequests: 0,
      lastVerificationExitCode: 0,
      consecutiveNoToolFollowups: 3,
      latestAssistantText: repeatedReply,
      previousAssistantText: repeatedReply
    });
    const scComplete = mod.localIntelligenceMod.classifyDeterministicGoalShortCircuit({
      planSteps: planSteps.map((s) => ({ ...s, status: 'completed' })),
      activeWorkers: 0,
      openUserRequests: 0,
      lastVerificationExitCode: 0,
      consecutiveNoToolFollowups: 0,
      latestAssistantText: 'All tasks are verified and complete.',
      previousAssistantText: null
    });
    const scActiveWorkerGuard = mod.localIntelligenceMod.classifyDeterministicGoalShortCircuit({
      planSteps,
      activeWorkers: 1,
      openUserRequests: 0,
      lastVerificationExitCode: 0,
      consecutiveNoToolFollowups: 4,
      latestAssistantText: repeatedReply,
      previousAssistantText: repeatedReply
    });

    // Across 3 repeated no-tool turns:
    // Before (b61d7fb): 3 full LLM Judge calls at baselineRawJudgeChars each.
    // After (Absolute Zero): turn 1 uses compact packet (1 call); turns 2 & 3 short-circuited locally (0 LLM Judge calls)!
    const judgeCallsBefore = 3;
    const judgeCallsAfter = (scTurn1.action === 'none' ? 1 : 0) + (scTurn2.action === 'none' ? 1 : 0) + (scTurn3.action === 'none' ? 1 : 0);
    const totalCharsBefore = judgeCallsBefore * baselineRawJudgeChars;
    const totalCharsAfter = judgeCallsAfter * packet.packetChars;

    const originalGoalPreserved = packet.text.includes('Project Absolute Zero benchmark reconstruction');
    const pinnedConstraintsPreserved = constraints.every(
      (c) => packet.pinnedConstraints.some((p) => p.includes(c.slice(0, 32))) && packet.text.includes(c.slice(0, 32))
    );
    const allPlanStepsPreserved =
      packet.includedPlanSteps === planSteps.length && planSteps.every((s) => packet.text.includes(s.step));
    const latestReceiptsPreserved =
      packet.includedReceipts === receipts.length &&
      receipts.every((r) => packet.text.includes(`exit=${r.exitCode}`) && packet.text.includes(r.command));
    const shortCircuitAccuracyOk =
      scTurn1.action === 'none' &&
      scTurn2.action === 'stop_repeated_no_progress' &&
      scTurn3.action === 'stop_repeated_no_progress' &&
      scComplete.action === 'verify_complete_hint' &&
      scActiveWorkerGuard.action === 'none';

    return {
      basis: 'local_estimated',
      rawHistoryChars: baselineRawJudgeChars,
      packetChars: packet.packetChars,
      singleCallReductionPct: roundNum(((baselineRawJudgeChars - packet.packetChars) / baselineRawJudgeChars) * 100, 2),
      judgeCallsAcross3RepeatedNoToolTurns: {
        before: judgeCallsBefore,
        after: judgeCallsAfter,
        wastedCallsAvoided: judgeCallsBefore - judgeCallsAfter
      },
      totalJudgeInputCharsAcross3NoToolTurns: {
        before: totalCharsBefore,
        after: totalCharsAfter,
        reductionPct: roundNum(((totalCharsBefore - totalCharsAfter) / totalCharsBefore) * 100, 2),
        localEstimatedTokensBefore: localEstTokens(totalCharsBefore),
        localEstimatedTokensAfter: localEstTokens(totalCharsAfter),
        localEstimatedTokensSaved: localEstTokens(totalCharsBefore) - localEstTokens(totalCharsAfter)
      },
      shortCircuitDecisions: {
        noToolTurn1: scTurn1,
        noToolTurn2: scTurn2,
        noToolTurn3: scTurn3,
        completedVerified: scComplete,
        activeWorkerGuard: scActiveWorkerGuard
      },
      qualityGate: {
        passed:
          originalGoalPreserved &&
          pinnedConstraintsPreserved &&
          allPlanStepsPreserved &&
          latestReceiptsPreserved &&
          shortCircuitAccuracyOk,
        originalGoalPreserved,
        pinnedConstraintsPreserved,
        pinnedConstraintCount: packet.pinnedConstraints.length,
        allPlanStepsPreserved,
        latestReceiptsPreserved,
        shortCircuitAccuracyOk
      }
    };
  }

  // --- IE-04: Adaptive Compaction Replay Model + 11-Element Handoff Fidelity + 6/6 Safety Barriers ---
  if (experiment === 'IE-04_adaptiveCompactionReplayModel') {
    const baseCfg = mod.configMod.defaultConfig();
    await initBenchEnv(mod, workDir, {
      capabilities: { ...baseCfg.capabilities, read: true, edit: true, command: true },
      sessions: { ...baseCfg.sessions, record: true },
      multiAgent: { ...baseCfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false, allowUnattributedCalls: true }
    });
    mod.agentsMod.onSwarmPersistNow(async () => {});

    // Build a real 60-turn session with 200 read calls, standing constraints, plan, edits,
    // verification receipts, unresolved failure + chat_error, archived tool doc, decisions, and sleeping worker!
    const primeConv = 'conv-ie04-prime-001';
    const workerConv = 'conv-ie04-worker-001';
    const s = await mod.storeMod.createSession({
      provider: 'gemini',
      title: 'IE-04 60-Turn Handoff Fidelity',
      conversationId: primeConv
    });
    const baseTime = 1_760_100_000_000;

    // Spawn and finish a real worker so it enters `sleeping` + `revivable: true`
    const caller = { requestId: null, transportKey: null, conversationId: primeConv, sessionId: s.id };
    const spawned = mod.agentsMod.spawn({
      caller,
      workers: [{ label: 'AuditWorker', task: 'Verify search worker epoch guards', provider: 'chatgpt' }]
    });
    mod.agentsMod.bindConversation(spawned.created[0].id, workerConv, spawned.runId);
    mod.agentsMod.finishWorkerConversation(workerConv, 'RESULT: verified epoch guard and fallback search cleanly.');

    // Turn 1: Original goal with standing constraints
    await mod.storeMod.upsertMessageEvent(s.id, {
      kind: 'user_message',
      messageId: 'ie04-u-0',
      authoredText:
        'Original Goal: Harden GemForge compaction fidelity and verify all safety barriers.\n' +
        '- NEVER touch legacy Chat On Steroids directories.\n' +
        '- ALWAYS keep tsc --noEmit and vitest passing.',
      message: storedText(
        'Original Goal: Harden GemForge compaction fidelity and verify all safety barriers.\n' +
          '- NEVER touch legacy Chat On Steroids directories.\n' +
          '- ALWAYS keep tsc --noEmit and vitest passing.'
      ),
      time: baseTime
    });

    // Save AgentPlan
    await mod.storeMod.updateSessionPlan(
      s.id,
      primeConv,
      {
        explanation: '60-turn compaction plan',
        plan: [
          { step: 'Audit durable session writes', status: 'completed' },
          { step: 'Implement adaptive compaction safety barriers', status: 'completed' },
          { step: 'Verify 11-element local handoff brief fidelity', status: 'in_progress' },
          { step: 'Package release and run smoke checks', status: 'pending' }
        ]
      },
      baseTime + 500
    );

    // 200 read tool calls (proving read noise does not crowd out changed files / verification!)
    for (let r = 0; r < 200; r++) {
      await mod.storeMod.appendEvent(s.id, {
        kind: 'tool_call',
        call: {
          callId: `ie04-read-${r}`,
          tool: 'read',
          attribution: 'mcp',
          requestId: `ie04-req-r-${r}`,
          conversationId: primeConv,
          attributionMethod: 'request_id',
          args: storedText(`{"paths":["/project/gemforge/src/main/mod-${r % 25}.ts"]}`),
          result: storedText('file content'),
          outcome: 'ok',
          durationMs: 2,
          summary: { title: `Read /project/gemforge/src/main/mod-${r % 25}.ts`, tone: 'neutral', kind: 'read' },
          changes: [],
          assets: []
        },
        time: baseTime + 1000 + r * 10
      });
    }

    // Successful edit tool call
    await mod.storeMod.appendEvent(s.id, {
      kind: 'tool_call',
      call: {
        callId: 'ie04-edit-1',
        tool: 'apply_patch',
        attribution: 'mcp',
        requestId: 'ie04-req-e1',
        conversationId: primeConv,
        attributionMethod: 'request_id',
        args: storedText('{}'),
        result: storedText('Patched'),
        outcome: 'ok',
        durationMs: 5,
        summary: { title: 'Edited src/main/session/local-handoff.ts', tone: 'neutral', kind: 'edit' },
        changes: [{ path: '/project/gemforge/src/main/session/local-handoff.ts', added: 84, removed: 12 }],
        assets: []
      },
      time: baseTime + 50_000
    });

    // Verification exec_command receipts
    await mod.storeMod.appendEvent(s.id, {
      kind: 'tool_call',
      call: {
        callId: 'ie04-ver-1',
        tool: 'exec_command',
        attribution: 'mcp',
        requestId: 'ie04-req-v1',
        conversationId: primeConv,
        attributionMethod: 'request_id',
        args: storedText('{"cmd":"vitest run test/local-handoff.test.ts"}'),
        result: storedText('19 passed'),
        outcome: 'ok',
        durationMs: 1200,
        summary: { title: 'Ran vitest run test/local-handoff.test.ts', detail: '19 passed', tone: 'neutral', kind: 'run' },
        changes: [],
        assets: []
      },
      time: baseTime + 55_000
    });

    // Unresolved failed command + chat_error
    await mod.storeMod.appendEvent(s.id, {
      kind: 'tool_call',
      call: {
        callId: 'ie04-fail-1',
        tool: 'exec_command',
        attribution: 'mcp',
        requestId: 'ie04-req-f1',
        conversationId: primeConv,
        attributionMethod: 'request_id',
        args: storedText('{"cmd":"node scripts/smoke-packaged-runtime.mjs"}'),
        result: storedText('Error: missing packaged exe'),
        outcome: 'process_exit_nonzero',
        durationMs: 300,
        summary: { title: 'Command failed node scripts/smoke-packaged-runtime.mjs', detail: 'exit 1', tone: 'bad', kind: 'run' },
        changes: [],
        assets: []
      },
      time: baseTime + 56_000
    });
    await mod.storeMod.appendEvent(s.id, {
      kind: 'chat_error',
      reason: 'gemini_quota_exhausted',
      message: storedText('Gemini Ultra 5h quota limit reached; switching to Pro #1 backup slot.'),
      time: baseTime + 57_000
    });

    // Agent message
    await mod.storeMod.appendEvent(s.id, {
      kind: 'agent_message',
      messageId: 'ie04-am-1',
      from: 'worker-1',
      to: 'prime',
      delivery: 'sent',
      message: storedText('AuditWorker confirmed search worker epoch isolation holds.'),
      time: baseTime + 58_000
    });

    // Archived tool document pointer
    const archivedDoc = await mod.inputHistoryMod.archiveToolOverflowDocument(
      s.id,
      'Archived verification output\n'.repeat(400)
    );

    // Remaining turns up to 60 user/assistant exchanges
    for (let t = 1; t < 60; t++) {
      await mod.storeMod.upsertMessageEvent(s.id, {
        kind: 'user_message',
        messageId: `ie04-u-${t}`,
        authoredText: t === 59 ? 'Proceed with final handoff verification and keep sleeping workers reusable.' : `Follow-up checkpoint ${t} on compaction tuning.`,
        message: storedText(t === 59 ? 'Proceed with final handoff verification and keep sleeping workers reusable.' : `Follow-up checkpoint ${t} on compaction tuning.`),
        time: baseTime + 60_000 + t * 2000
      });
      await mod.storeMod.upsertMessageEvent(s.id, {
        kind: 'assistant_message',
        messageId: `ie04-a-${t}`,
        message: storedText(
          t === 59
            ? 'Final conclusion: Decided to use proportional water-filling and rejected dropping verification receipts; ready to hand off cleanly to Pro #1.'
            : t === 30
              ? 'We ruled out hardcoding 12KB on paid Gemini tiers and switched to tier-aware 24KB budgets.'
              : `Completed intermediate analysis pass ${t} across session store.`
        ),
        final: true,
        time: baseTime + 60_000 + t * 2000 + 500
      });
    }
    await mod.storeMod.flushSessions();

    const brief = await mod.localHandoffMod.buildLocalHistoryBrief(s.id, {
      reason: 'quota_failover',
      includeGitStatus: false
    });

    const elements = {
      originalGoal: brief.text.includes('## Original goal') && brief.text.includes('Harden GemForge compaction fidelity'),
      standingConstraints: brief.text.includes('## Standing constraints') && brief.text.includes('NEVER touch legacy Chat On Steroids'),
      laterUserRequests: brief.text.includes('## Later user requests') && brief.text.includes('keep sleeping workers reusable'),
      planProgress: brief.text.includes('## Plan progress') && brief.text.includes('Verify 11-element local handoff brief fidelity'),
      filesChanged: brief.text.includes('## Files changed') && brief.text.includes('/project/gemforge/src/main/session/local-handoff.ts'),
      keyReadFiles: brief.text.includes('## Key files read') && brief.text.includes('/project/gemforge/src/main/mod-'),
      verificationReceipts: brief.text.includes('## Verification receipts') && brief.text.includes('vitest run test/local-handoff.test.ts'),
      unresolvedFailuresAndChatError:
        brief.text.includes('## Unresolved failures & risks') &&
        brief.text.includes('smoke-packaged-runtime.mjs') &&
        brief.text.includes('Chat error'),
      recentToolOutcomesAndArchivedDocs:
        brief.text.includes('## Recent tool outcomes') &&
        Boolean(archivedDoc && brief.text.includes(archivedDoc.attachmentId)),
      subAgentActivityAndSleepingWorker:
        brief.text.includes('## Sub-agent activity') &&
        brief.text.includes('Sleeping worker') &&
        brief.text.includes('AuditWorker'),
      decisionsAndLatestConclusion:
        brief.text.includes('## Decisions & rejected approaches') &&
        brief.text.includes('## Latest assistant conclusions') &&
        brief.text.includes('ready to hand off cleanly to Pro #1')
    };
    const elementsPreservedCount = Object.values(elements).filter(Boolean).length;

    let replayModels = null;
    let safetyBarriers = null;
    if (mod.compactionAdvisorMod) {
      const traj60 = mod.compactionAdvisorMod.evaluateCompactionReplayPolicies({
        totalTurns: 60,
        initialTokens: 12_000,
        avgDeltaPerTurn: 7_500,
        briefTokens: 4_000,
        bootstrapTokens: 3_000,
        fixedThreshold: 400_000,
        adaptiveSoftThreshold: 120_000,
        phaseBoundaryTurns: [18, 36, 50]
      });
      const traj100 = mod.compactionAdvisorMod.evaluateCompactionReplayPolicies({
        totalTurns: 100,
        initialTokens: 12_000,
        avgDeltaPerTurn: 8_000,
        briefTokens: 4_000,
        bootstrapTokens: 3_000,
        fixedThreshold: 400_000,
        adaptiveSoftThreshold: 120_000,
        phaseBoundaryTurns: [18, 36, 54, 72, 88]
      });
      replayModels = {
        basis: 'local_estimated',
        moduleBasis: traj60.basis,
        trajectory60Turns: traj60,
        trajectory100Turns: traj100
      };

      const cleanSafety = {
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
      const barrierProbes = {
        cleanAllClear: mod.compactionAdvisorMod.checkCompactionSafetyBarriers(cleanSafety).safeToAutoCompact === true,
        noRunningTools:
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, runningToolCalls: 1 }).safeToAutoCompact === false,
        noPendingGeminiBridgeCalls:
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, pendingGeminiBridgeCalls: 1 }).safeToAutoCompact === false,
        noPendingApprovalCard:
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, approvalCardWaiting: true }).safeToAutoCompact === false,
        noPendingUserActionRequest:
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, pendingUserActionRequest: true }).safeToAutoCompact === false,
        noUnconfirmedWorkerHandoff:
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, hasOfferableAgentMessages: true }).safeToAutoCompact === false &&
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, hasWakingWorkerIntent: true }).safeToAutoCompact === false,
        noActiveTransition:
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, goalDraftBusy: true }).safeToAutoCompact === false &&
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, reviewInFlight: true }).safeToAutoCompact === false &&
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, continuationInFlight: true }).safeToAutoCompact === false &&
          mod.compactionAdvisorMod.checkCompactionSafetyBarriers({ ...cleanSafety, navigationOrAuthorityTransition: true }).safeToAutoCompact === false
      };
      const verifiedCount = [
        barrierProbes.noRunningTools,
        barrierProbes.noPendingGeminiBridgeCalls,
        barrierProbes.noPendingApprovalCard,
        barrierProbes.noPendingUserActionRequest,
        barrierProbes.noUnconfirmedWorkerHandoff,
        barrierProbes.noActiveTransition
      ].filter(Boolean).length;

      const advisoryAtBoundary = mod.compactionAdvisorMod.adviseSessionCompaction({
        safety: cleanSafety,
        currentContextTokens: 160_000,
        atPhaseBoundary: true
      });
      const advisoryBlocked = mod.compactionAdvisorMod.adviseSessionCompaction({
        safety: { ...cleanSafety, pendingGeminiBridgeCalls: 1 },
        currentContextTokens: 160_000,
        atPhaseBoundary: true
      });

      safetyBarriers = {
        cleanAllClear: barrierProbes.cleanAllClear,
        verifiedCount,
        totalBarriers: 6,
        probes: barrierProbes,
        advisoryAtBoundary,
        advisoryBlocked
      };
    }

    return {
      arm,
      basis: 'local_estimated',
      handoffBrief: {
        briefChars: brief.text.length,
        turnCount: brief.turnCount,
        elementsPreservedCount,
        elementsTotal: 11,
        elements
      },
      replayModels,
      safetyBarriers
    };
  }

  // --- IE-05: Swarm & Bootstrap Efficiency ---
  if (experiment === 'IE-05_swarmAndBootstrapEfficiency') {
    const prevStaging = process.env.COS_GEMINI_STAGING;
    process.env.COS_GEMINI_STAGING = '1';
    if (Array.isArray(mod.bridgeMod.DEFAULT_PORTS)) {
      mod.bridgeMod.DEFAULT_PORTS.splice(0, mod.bridgeMod.DEFAULT_PORTS.length, 0);
    }
    let mcpEndpoint = null;
    try {
      const baseCfg = mod.configMod.defaultConfig();
      const wsDir = path.join(workDir, 'ws');
      await fs.mkdir(wsDir, { recursive: true });
      await initBenchEnv(mod, workDir, {
        roots: [{ name: 'ws', path: wsDir }],
        capabilities: { ...baseCfg.capabilities, read: true, edit: true, command: true },
        readOnly: false,
        sessions: { ...baseCfg.sessions, record: true },
        multiAgent: { ...baseCfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false, allowUnattributedCalls: true }
      });
      mod.agentsMod.onSwarmPersistNow(async () => {});
      mod.bridgeMod.setBrowserOpener(async () => {});
      const port = await mod.bridgeMod.startBridge();
      const base = `http://127.0.0.1:${port}`;
      const browserId = 'azbenchie0500001';
      const pairRes = await fetch(`${base}/pair`, {
        method: 'POST',
        headers: {
          'x-extension-protocol': String(mod.versionMod.BRIDGE_PROTOCOL),
          'x-extension-version': mod.versionMod.APP_VERSION,
          'x-extension-browser': browserId
        }
      }).then((r) => r.json());
      const tok = pairRes.token;

      mcpEndpoint = await mod.mcpServerMod.startMcpServer(() => {
        const live = mod.configMod.getConfig();
        return {
          roots: live.roots,
          caps: { ...live.capabilities },
          readOnly: live.readOnly,
          sessionTools: live.sessions.record,
          agentTools: live.multiAgent.enabled
        };
      });
      mod.mcpEndpointMod.publishBridgeMcpEndpoint(mcpEndpoint.urls, mcpEndpoint.publication ?? null, mcpEndpoint.callTool ?? null);

      // (a) Real Gemini Worker tool catalog from /mcp-bridge/tools -> real extension/content.js formatter
      const toolsResp = await fetch(`${base}/mcp-bridge/tools`, {
        method: 'GET',
        headers: {
          'x-extension-protocol': String(mod.versionMod.BRIDGE_PROTOCOL),
          'x-extension-version': mod.versionMod.APP_VERSION,
          'x-extension-browser': browserId,
          authorization: `Bearer ${tok}`
        }
      }).then((r) => r.json());
      const workerBootstrap = await evalExtensionWorkerBootstrap(armRoot, toolsResp);
      const rawWorkerTools = workerBootstrap.normalizedTools;

      // (b) Real `agents status` structuredContent with 4 sleeping workers (3,000-char results each = 12 KB)
      const primeConv = 'conv-ie05-prime';
      const sess = await mod.storeMod.createSession({ provider: 'gemini', title: 'IE-05 Swarm', conversationId: primeConv });
      const caller = { requestId: null, transportKey: null, conversationId: primeConv, sessionId: sess.id };
      const spawned = mod.agentsMod.spawn({
        caller,
        workers: [1, 2, 3, 4].map((idx) => ({
          label: `Worker${idx}`,
          task: `Analyze subsystem ${idx} and return full report`,
          provider: 'chatgpt'
        }))
      });
      const fullWorkerResults = {};
      for (let idx = 0; idx < spawned.created.length; idx++) {
        const w = spawned.created[idx];
        const wConv = `conv-ie05-w-${idx + 1}`;
        mod.agentsMod.bindConversation(w.id, wConv, spawned.runId);
        const resultText =
          `WORKER_${idx + 1}_RESULT_HEADER: Verified subsystem ${idx + 1} invariants cleanly.\n` +
          `Finding detail block for worker ${idx + 1} with deterministic evidence token W${idx + 1}_OK. `.repeat(42);
        const exact3000 = resultText.slice(0, 3000);
        fullWorkerResults[w.id] = exact3000;
        mod.agentsMod.finishWorkerConversation(wConv, exact3000);
      }
      // Mark all worker reports delivered + acknowledged by prime
      mod.agentsMod.offerMessages('prime', false, spawned.runId);
      mod.agentsMod.acknowledgeOffers('prime', false, Number.POSITIVE_INFINITY, spawned.runId);

      const reqId = `wfr_ie05_${arm}_0001`;
      mod.correlationMod.observeRequestCorrelation({
        requestId: reqId,
        conversationId: primeConv,
        sessionId: sess.id,
        messageId: 'ie05-m1',
        tool: 'agents',
        observedAt: Date.now()
      });
      const rpcStatus = await mcpEndpoint.callTool('core', 'agents', { action: 'status' }, { requestId: reqId });
      const statusResult = rpcStatus?.result ?? rpcStatus;
      const structuredContent = statusResult?.structuredContent ?? null;
      const structuredJson = JSON.stringify(structuredContent);
      const brokerState = mod.agentsMod.swarmStateForCaller(caller);
      const losslessInBroker = spawned.created.every((w) => {
        const stored = brokerState.agents.find((a) => a.id === w.id);
        return stored?.result === fullWorkerResults[w.id];
      });

      // (c) Real `read_session_document` (`recordedLongTextChunk`) on a 40,000-char archived output
      const payload40k = Array.from(
        { length: 500 },
        (_, i) => `LOG_LINE_${String(i).padStart(4, '0')}: deterministic archived payload content chunk verification token_${i % 17}!\n`
      )
        .join('')
        .slice(0, 40_000);
      const archived = await mod.inputHistoryMod.archiveToolOverflowDocument(sess.id, payload40k);
      const maxChunkChars = mod.inputHistoryMod.EXPANDED_LONG_TEXT_CHUNK_CHARS ?? undefined;
      let offset = 0;
      let chunkTurns = 0;
      let reconstructed = '';
      while (offset !== null) {
        const chunk = await mod.inputHistoryMod.recordedLongTextChunk(sess.id, archived.attachmentId, offset, maxChunkChars);
        if (!chunk) break;
        chunkTurns++;
        reconstructed += chunk.text;
        offset = chunk.nextOffset;
        if (chunkTurns > 100) break;
      }
      const docLosslessParity =
        reconstructed.length === payload40k.length && sha256String(reconstructed) === sha256String(payload40k);

      // (d) Exact GEMINI_PRIME_STATUS_AUTO_WAIT_MS from this arm's tools-core.ts
      const toolsCoreSrc = readFileSync(path.join(armRoot, 'src', 'main', 'mcp', 'tools-core.ts'), 'utf8');
      const autoWaitMatch = /const\s+GEMINI_PRIME_STATUS_AUTO_WAIT_MS\s*=\s*([0-9_]+)\s*;/.exec(toolsCoreSrc);
      const autoWaitMs = autoWaitMatch ? Number(autoWaitMatch[1].replace(/_/g, '')) : null;
      const pollsOver120s = autoWaitMs ? Math.ceil(120_000 / autoWaitMs) : null;

      return {
        arm,
        basis: 'local_estimated',
        workerBootstrap: {
          toolCount: rawWorkerTools.length,
          rawToolNames: rawWorkerTools.map((t) => `${t.surface}:${t.name}`).sort(),
          rawToolParamKeys: Object.fromEntries(
            rawWorkerTools.map((t) => [
              `${t.surface}:${t.name}`,
              {
                props: Object.keys(t.inputSchema?.properties || {}).sort(),
                required: Array.isArray(t.inputSchema?.required) ? [...t.inputSchema.required].sort() : []
              }
            ])
          ),
          scopeArg: workerBootstrap.scopeArg,
          fullPromptChars: workerBootstrap.fullPromptChars,
          catalogChars: workerBootstrap.catalogChars,
          catalogParsed: workerBootstrap.catalogParsed
        },
        agentsStatusCompact: {
          structuredContentChars: structuredJson.length,
          structuredContentBytes: Buffer.byteLength(structuredJson, 'utf8'),
          sleepingWorkerCount: (structuredContent?.agents || []).filter((a) => a.state === 'sleeping').length,
          workers: (structuredContent?.agents || [])
            .filter((a) => a.role === 'worker')
            .map((a) => ({
              id: a.id,
              state: a.state,
              revivable: a.revivable,
              resultCharsReturned: typeof a.result === 'string' ? a.result.length : 0,
              resultCharsOriginal: a.result_chars ?? (typeof a.result === 'string' ? a.result.length : 0),
              resultTruncated: Boolean(a.result_truncated),
              prefixMatchesFull:
                typeof a.result === 'string' &&
                fullWorkerResults[a.id]?.startsWith(a.result.replace(/…$/, ''))
            })),
          losslessInBroker
        },
        readSessionDocumentPaging: {
          payloadChars: payload40k.length,
          chunkWindowChars: maxChunkChars ?? 4000,
          turnsRequired: chunkTurns,
          docLosslessParity
        },
        statusAutoWaitPolling: {
          autoWaitMs,
          horizonMs: 120_000,
          pollsOver120s
        }
      };
    } finally {
      mod.mcpEndpointMod?.publishBridgeMcpEndpoint?.(null);
      await mcpEndpoint?.stop?.({ forceAfterMs: 500 }).catch(() => undefined);
      await mod.bridgeMod?.stopBridge?.().catch(() => undefined);
      if (prevStaging === undefined) delete process.env.COS_GEMINI_STAGING;
      else process.env.COS_GEMINI_STAGING = prevStaging;
    }
  }

  throw new Error(`Unknown IE experiment: ${experiment}`);
}

// ---------------------------------------------------------------------------
// Coordinator — Child Process Spawning, ABBA Aggregation & Report Assembly
// ---------------------------------------------------------------------------

let activeChild = null;

function runIsolatedWorker(spec, scratchDir, label) {
  return new Promise((resolve, reject) => {
    const id = `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const specPath = path.join(scratchDir, `${id}.spec.json`);
    const outPath = path.join(scratchDir, `${id}.out.json`);
    fs.writeFile(specPath, JSON.stringify(spec), 'utf8')
      .then(() => {
        const child = spawn(
          process.execPath,
          [THIS_FILE, '--internal-worker', `--worker-spec=${specPath}`, `--worker-out=${outPath}`],
          {
            cwd: REPO_ROOT,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env }
          }
        );
        activeChild = child;
        let stderr = '';
        let stdout = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', (err) => {
          if (activeChild === child) activeChild = null;
          reject(err);
        });
        child.on('close', async (code) => {
          if (activeChild === child) activeChild = null;
          try {
            if (code !== 0) {
              reject(new Error(`Worker ${label} exited with code ${code}\nSTDERR:\n${stderr.slice(-2000)}\nSTDOUT:\n${stdout.slice(-1000)}`));
              return;
            }
            const raw = await fs.readFile(outPath, 'utf8');
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(new Error(`Worker ${label} output read failed: ${err.message}\nSTDERR:\n${stderr.slice(-2000)}`));
          } finally {
            await fs.rm(specPath, { force: true }).catch(() => undefined);
            await fs.rm(outPath, { force: true }).catch(() => undefined);
          }
        });
      })
      .catch(reject);
  });
}

function aggregateArmRuns(runs, workloadName, armLabel, phase) {
  const allSamples = [];
  let totalFailures = 0;
  let correctnessOk = true;
  let totalCpuUserMs = 0;
  let totalCpuSystemMs = 0;
  let peakRssBytes = 0;
  let endRssValues = [];
  let peakHeapUsed = 0;
  let lastMainIsolate = null;
  let lastSearchWorkerIsolate = null;
  let lastFs = null;
  let lastMeta = {};
  let mergedGates = null;
  const allTtsSamples = [];

  for (const r of runs) {
    allSamples.push(...r.samplesMs);
    totalFailures += r.failures || 0;
    if (!r.correctnessOk) correctnessOk = false;
    totalCpuUserMs += r.cpuUserMs || 0;
    totalCpuSystemMs += r.cpuSystemMs || 0;
    if (r.memory?.processMemory) {
      peakRssBytes = Math.max(peakRssBytes, r.memory.processMemory.peakRssBytes || 0);
      endRssValues.push(r.memory.processMemory.endRssBytes || 0);
    }
    if (r.memory?.mainIsolate) {
      peakHeapUsed = Math.max(peakHeapUsed, r.memory.mainIsolate.peakHeapUsed || 0);
      lastMainIsolate = r.memory.mainIsolate;
    }
    if (r.memory?.searchWorkerIsolate) {
      lastSearchWorkerIsolate = r.memory.searchWorkerIsolate;
    }
    if (r.fsCounters) lastFs = r.fsCounters;
    if (r.meta) lastMeta = r.meta;
    if (r.extra?.gates) {
      if (!mergedGates) mergedGates = { ...r.extra.gates };
      else {
        mergedGates.coldHitOk = mergedGates.coldHitOk && r.extra.gates.coldHitOk;
        mergedGates.supersededHiddenBeforeSettle =
          mergedGates.supersededHiddenBeforeSettle && r.extra.gates.supersededHiddenBeforeSettle;
        mergedGates.settledExactMatch = mergedGates.settledExactMatch && r.extra.gates.settledExactMatch;
        const prevCrash = mergedGates.workerCrashRecoveryOk;
        const nextCrash = r.extra.gates.workerCrashRecoveryOk;
        if (prevCrash === false || nextCrash === false) {
          mergedGates.workerCrashRecoveryOk = false;
        } else if (prevCrash === true && nextCrash === true) {
          mergedGates.workerCrashRecoveryOk = true;
        } else if (prevCrash === null && nextCrash === null) {
          mergedGates.workerCrashRecoveryOk = null;
        } else {
          mergedGates.workerCrashRecoveryOk = armLabel === 'candidate' ? false : null;
        }
        if (prevCrash !== false || nextCrash === false) {
          mergedGates.crashDetails = r.extra.gates.crashDetails;
        }
      }
    }
    if (Array.isArray(r.extra?.timeToSearchableSamplesMs)) {
      allTtsSamples.push(...r.extra.timeToSearchableSamplesMs);
    }
  }

  endRssValues.sort((a, b) => a - b);
  return {
    arm: armLabel,
    processCount: runs.length,
    stats: summarizeSamples(allSamples, `${workloadName}:${phase}:${armLabel}`),
    samplesMs: allSamples.map((v) => roundNum(v, 4)),
    failures: totalFailures,
    failureRate: roundNum(totalFailures / Math.max(1, allSamples.length), 4),
    correctnessOk,
    cpuUserMs: roundNum(totalCpuUserMs, 2),
    cpuSystemMs: roundNum(totalCpuSystemMs, 2),
    memory: {
      processMemory: {
        peakRssBytes,
        medianEndRssBytes: Math.round(exactMedianSorted(endRssValues))
      },
      mainIsolate: lastMainIsolate
        ? { ...lastMainIsolate, peakHeapUsed }
        : null,
      searchWorkerIsolate: lastSearchWorkerIsolate
    },
    fsCounters: lastFs,
    meta: lastMeta,
    ...(mergedGates ? { gates: mergedGates } : {}),
    ...(allTtsSamples.length
      ? {
          timeToSearchable: {
            stats: summarizeSamples(allTtsSamples, `${workloadName}:tts:${armLabel}`),
            samplesMs: allTtsSamples.map((v) => roundNum(v, 4))
          }
        }
      : {})
  };
}

function assembleIe01(resA, resB) {
  const execPacketizerKeys = [
    'passingVitest_execPacketizer',
    'failingVitest_execPacketizer',
    'failingTsc_execPacketizer',
    'noisyGitDiff_execPacketizer'
  ];
  const buildComparisonRow = (a, b) => ({
    rawBytes: b.rawBytes,
    ...(b.rawWireBytes !== undefined ? { rawWireBytes: b.rawWireBytes } : {}),
    beforeProjectedBytes: a.projectedBytes,
    afterProjectedBytes: b.projectedBytes,
    reductionPct: a.projectedBytes > 0 ? roundNum(((a.projectedBytes - b.projectedBytes) / a.projectedBytes) * 100, 2) : 0,
    localEstimatedTokensBefore: localEstTokens(a.projectedChars),
    localEstimatedTokensAfter: localEstTokens(b.projectedChars),
    localEstimatedTokensSaved: localEstTokens(a.projectedChars) - localEstTokens(b.projectedChars),
    beforeProjected: a.projected,
    afterProjected: b.projected,
    ...(b.parser ? { parser: b.parser } : {}),
    ...(b.counts ? { counts: b.counts } : {}),
    ...(b.plantedRecall ? { plantedRecall: b.plantedRecall } : {}),
    ...(b.errorLikeLines !== undefined ? { errorLikeLines: b.errorLikeLines } : {}),
    ...(b.summaryLinesCount !== undefined ? { summaryLinesCount: b.summaryLinesCount } : {})
  });

  const execComparison = {};
  let execBeforeBytes = 0;
  let execAfterBytes = 0;
  let execBeforeChars = 0;
  let execAfterChars = 0;

  for (const k of execPacketizerKeys) {
    const a = resA.cases[k];
    const b = resB.cases[k];
    execComparison[k] = buildComparisonRow(a, b);
    execBeforeBytes += a.projectedBytes;
    execAfterBytes += b.projectedBytes;
    execBeforeChars += a.projectedChars;
    execAfterChars += b.projectedChars;
  }

  const outlineA = resA.cases.passingVitest_automaticLogOutline;
  const outlineB = resB.cases.passingVitest_automaticLogOutline;
  const outlineComparison = buildComparisonRow(outlineA, outlineB);

  const denseA = resA.negativeControls?.denseErrorTscOver40 ?? null;
  const denseB = resB.negativeControls?.denseErrorTscOver40 ?? null;
  const denseErrorNegativeControlPassed = Boolean(
    denseB &&
    denseB.errorCount > 40 &&
    denseB.rawChars >= 2_500 &&
    denseB.returnedNull === true &&
    denseB.projected === false
  );

  const vRecall = resB.cases.failingVitest_execPacketizer.plantedRecall;
  const tRecall = resB.cases.failingTsc_execPacketizer.plantedRecall;
  const plantedFound = vRecall.found + tRecall.found;
  const plantedTotal = vRecall.total + tRecall.total;
  const qualityGatePassed =
    outlineB.projected === true &&
    outlineA.projected === false &&
    resB.cases.passingVitest_execPacketizer.projected === true &&
    resB.cases.failingVitest_execPacketizer.projected === true &&
    resB.cases.failingTsc_execPacketizer.projected === true &&
    resB.cases.noisyGitDiff_execPacketizer.projected === true &&
    plantedFound === plantedTotal &&
    vRecall.exitCodePreserved &&
    tRecall.exitCodePreserved &&
    denseErrorNegativeControlPassed;

  return {
    basis: 'local_estimated',
    execPacketizerAggregate: {
      fixtureCount: execPacketizerKeys.length,
      fixtures: execPacketizerKeys,
      beforeProjectedBytes: execBeforeBytes,
      afterProjectedBytes: execAfterBytes,
      reductionPct: execBeforeBytes > 0 ? roundNum(((execBeforeBytes - execAfterBytes) / execBeforeBytes) * 100, 2) : 0,
      localEstimatedTokensBefore: localEstTokens(execBeforeChars),
      localEstimatedTokensAfter: localEstTokens(execAfterChars),
      localEstimatedTokensSaved: localEstTokens(execBeforeChars) - localEstTokens(execAfterChars)
    },
    automaticLogOutline: {
      wireMeter: 'geminiContextWireBytes',
      passingVitest: outlineComparison
    },
    cases: execComparison,
    negativeControls: {
      denseErrorTscOver40: {
        errorCount: denseB?.errorCount ?? 0,
        rawBytes: denseB?.rawBytes ?? 0,
        rawChars: denseB?.rawChars ?? 0,
        baselineReturnedNull: denseA?.returnedNull ?? null,
        candidateReturnedNull: denseB?.returnedNull ?? false,
        passed: denseErrorNegativeControlPassed
      }
    },
    qualityGate: {
      passed: qualityGatePassed,
      plantedErrorRecall: `${plantedFound}/${plantedTotal}`,
      plantedRecallPct: roundNum((plantedFound / Math.max(1, plantedTotal)) * 100, 2),
      vitestExitCodePreserved: vRecall.exitCodePreserved,
      tscExitCodePreserved: tRecall.exitCodePreserved,
      baselinePassingOutlineReturnedNull: outlineA.projected === false,
      candidatePassingOutlineSucceeded: outlineB.projected === true,
      denseErrorOver40ReturnedNull: denseErrorNegativeControlPassed
    }
  };
}

function assembleIe04(resA, resB) {
  const traj60 = resB.replayModels?.trajectory60Turns;
  const traj100 = resB.replayModels?.trajectory100Turns;
  const barriers = resB.safetyBarriers;
  const qualityGatePassed =
    resB.handoffBrief.elementsPreservedCount === 11 &&
    barriers?.cleanAllClear === true &&
    barriers?.verifiedCount === 6 &&
    Boolean(traj60 && traj100) &&
    traj60.byPolicy.adaptive.cumulativeReplayTokensEst < traj60.byPolicy.continuous.cumulativeReplayTokensEst &&
    traj100.byPolicy.adaptive.cumulativeReplayTokensEst < traj100.byPolicy.fixed.cumulativeReplayTokensEst;

  return {
    basis: 'local_estimated',
    replayPolicies: resB.replayModels,
    handoffFidelity60Turn: {
      baseline: resA.handoffBrief,
      candidate: resB.handoffBrief
    },
    safetyBarriers: barriers,
    qualityGate: {
      passed: qualityGatePassed,
      candidateHandoffElements: `${resB.handoffBrief.elementsPreservedCount}/${resB.handoffBrief.elementsTotal}`,
      baselineHandoffElements: `${resA.handoffBrief.elementsPreservedCount}/${resA.handoffBrief.elementsTotal}`,
      safetyBarriersVerified: `${barriers?.verifiedCount ?? 0}/${barriers?.totalBarriers ?? 6}`
    }
  };
}

function assembleIe05(resA, resB) {
  // (a) Worker turn-1 bootstrap parity check
  const bootA = resA.workerBootstrap;
  const bootB = resB.workerBootstrap;
  const namesA = bootA.catalogParsed.map((t) => `${t.surface}:${t.name}`).sort();
  const namesB = bootB.catalogParsed.map((t) => `${t.surface}:${t.name}`).sort();
  const toolNameParity =
    JSON.stringify(namesA) === JSON.stringify(namesB) &&
    namesB.length > 0 &&
    !namesB.some((n) => n.endsWith(':undefined')) &&
    bootA.catalogChars > 2000 &&
    bootB.catalogChars < bootA.catalogChars;

  let paramKeyParity = true;
  for (const rowB of bootB.catalogParsed) {
    const key = `${rowB.surface}:${rowB.name}`;
    const expected = bootB.rawToolParamKeys[key];
    if (!expected) {
      paramKeyParity = false;
      continue;
    }
    const propsVal = rowB.inputSchema?.properties;
    const gotProps =
      propsVal && typeof propsVal === 'object' && !Array.isArray(propsVal)
        ? Object.keys(propsVal).sort()
        : [];
    const gotReq = Array.isArray(rowB.inputSchema?.required) ? [...rowB.inputSchema.required].sort() : [];
    if (JSON.stringify(gotProps) !== JSON.stringify(expected.props) || JSON.stringify(gotReq) !== JSON.stringify(expected.required)) {
      paramKeyParity = false;
    }
  }

  // (b) Sleeping workers status compaction
  const stA = resA.agentsStatusCompact;
  const stB = resB.agentsStatusCompact;
  const statusParity =
    stB.sleepingWorkerCount === 4 &&
    stB.workers.length === 4 &&
    stB.workers.every((w) => w.state === 'sleeping' && w.revivable === true && w.resultTruncated === true && w.resultCharsOriginal === 3000 && w.resultCharsReturned <= 601 && w.prefixMatchesFull) &&
    stB.losslessInBroker === true;

  // (c) read_session_document chunking
  const docA = resA.readSessionDocumentPaging;
  const docB = resB.readSessionDocumentPaging;
  const docParity = docA.docLosslessParity && docB.docLosslessParity && docB.turnsRequired < docA.turnsRequired;

  // (d) status auto-wait polling
  const pollA = resA.statusAutoWaitPolling;
  const pollB = resB.statusAutoWaitPolling;
  const pollValid = pollA.autoWaitMs === 20_000 && pollB.autoWaitMs === 45_000 && pollB.pollsOver120s < pollA.pollsOver120s;

  return {
    basis: 'local_estimated',
    subExperiments: {
      a_geminiWorkerTurn1Bootstrap: {
        toolCount: bootB.toolCount,
        beforeCatalogChars: bootA.catalogChars,
        afterCatalogChars: bootB.catalogChars,
        reductionPct: bootA.catalogChars > 0 ? roundNum(((bootA.catalogChars - bootB.catalogChars) / bootA.catalogChars) * 100, 2) : 0,
        localEstimatedTokensBefore: localEstTokens(bootA.catalogChars),
        localEstimatedTokensAfter: localEstTokens(bootB.catalogChars),
        localEstimatedTokensSaved: localEstTokens(bootA.catalogChars) - localEstTokens(bootB.catalogChars),
        toolNameParity,
        paramKeyParity
      },
      b_agentsStatus4SleepingWorkers: {
        beforeStructuredChars: stA.structuredContentChars,
        afterStructuredChars: stB.structuredContentChars,
        reductionPct:
          stA.structuredContentChars > 0
            ? roundNum(((stA.structuredContentChars - stB.structuredContentChars) / stA.structuredContentChars) * 100, 2)
            : 0,
        localEstimatedTokensBefore: localEstTokens(stA.structuredContentChars),
        localEstimatedTokensAfter: localEstTokens(stB.structuredContentChars),
        localEstimatedTokensSaved: localEstTokens(stA.structuredContentChars) - localEstTokens(stB.structuredContentChars),
        statusParity,
        losslessInBroker: stB.losslessInBroker
      },
      c_readSessionDocument40KB: {
        payloadChars: docB.payloadChars,
        beforeChunkChars: docA.chunkWindowChars,
        afterChunkChars: docB.chunkWindowChars,
        beforeTurns: docA.turnsRequired,
        afterTurns: docB.turnsRequired,
        turnReductionPct: roundNum(((docA.turnsRequired - docB.turnsRequired) / docA.turnsRequired) * 100, 2),
        beforeLosslessParity: docA.docLosslessParity,
        afterLosslessParity: docB.docLosslessParity
      },
      d_statusAutoWaitPolling120s: {
        beforeAutoWaitMs: pollA.autoWaitMs,
        afterAutoWaitMs: pollB.autoWaitMs,
        beforePollsOver120s: pollA.pollsOver120s,
        afterPollsOver120s: pollB.pollsOver120s,
        pollReductionPct:
          pollA.pollsOver120s && pollB.pollsOver120s
            ? roundNum(((pollA.pollsOver120s - pollB.pollsOver120s) / pollA.pollsOver120s) * 100, 2)
            : 0
      }
    },
    qualityGate: {
      passed: toolNameParity && paramKeyParity && statusParity && docParity && pollValid,
      toolNameParity,
      paramKeyParity,
      statusParity,
      docLosslessParity: docParity,
      pollAutoWaitVerified: pollValid
    }
  };
}

async function runCoordinator(opts) {
  const pkgJson = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const candidateGit = inspectGitState(REPO_ROOT, opts.whitelistUntracked);

  // Fail closed on dirty tracked files unless --allow-dirty
  if (!opts.allowDirty) {
    if (candidateGit.isTrackedDirty) {
      throw new Error(
        `Refusing to benchmark dirty tracked working tree (${candidateGit.trackedDirtyFiles.length} modified files). Commit changes or pass --allow-dirty explicitly.`
      );
    }
    if (candidateGit.sourceUntracked.length > 0) {
      throw new Error(
        `Refusing to benchmark with untracked source files (${candidateGit.sourceUntracked.join(', ')}). Untracked files under src/, extension/, or scripts/ cannot be whitelisted; commit, remove, or pass --allow-dirty.`
      );
    }
  }

  const meetsStatisticalMinimums = opts.coldRuns >= 5 && opts.warmRuns >= 20;
  if (!meetsStatisticalMinimums) {
    console.error(
      `[bench-absolute-zero] NOTE: running smoke sample counts (coldRuns=${opts.coldRuns}, warmRuns=${opts.warmRuns}); formal statistical minimums are coldRuns>=5 and warmRuns>=20.`
    );
  }

  // Optional --package-dir verification (NEVER hashes stale release/ by default!)
  let packagedArtifacts = null;
  if (opts.packageDir) {
    packagedArtifacts = inspectPackagedArtifacts(opts.packageDir);
    if (!packagedArtifacts.unpackedExe || !packagedArtifacts.unpackedAsar) {
      throw new Error(
        `Packaged artifacts missing in --package-dir=${packagedArtifacts.packageDir}: unpackedExe=${Boolean(packagedArtifacts.unpackedExe)}, unpackedAsar=${Boolean(packagedArtifacts.unpackedAsar)}`
      );
    }
    if (!packagedArtifacts.extensionBuildStampMatch) {
      throw new Error(
        `Packaged extension build-stamp mismatch: live='${packagedArtifacts.liveExtensionBuildStamp.value}', repo='${packagedArtifacts.repoExtensionBuildStamp.value}', packaged='${packagedArtifacts.packagedExtensionBuildStamp.value}'`
      );
    }
  }

  const selectedBm = ALL_BM_WORKLOADS.filter((id) => matchesWorkloadFilter(id, opts.workloads));
  const selectedIe = ALL_IE_WORKLOADS.filter((id) => matchesWorkloadFilter(id, opts.workloads));
  if (selectedBm.length === 0 && selectedIe.length === 0) {
    throw new Error(`--workloads=${opts.workloads?.join(',')} matched zero workloads.`);
  }

  const runId = `gf-az-${process.pid}-${Date.now()}`;
  const worktreeDir = path.join(os.tmpdir(), `${runId}-baseline`);
  const runScratchDir = path.join(os.tmpdir(), `${runId}-scratch`);
  const bundleCacheDir = path.join(REPO_ROOT, 'node_modules', '.cache', runId);

  let worktreeCreated = false;
  const cleanupAll = async () => {
    if (worktreeCreated) {
      worktreeCreated = false;
      try {
        gitExec(REPO_ROOT, ['worktree', 'remove', '--force', worktreeDir]);
      } catch {
        await fs.rm(worktreeDir, { recursive: true, force: true }).catch(() => undefined);
        try {
          gitExec(REPO_ROOT, ['worktree', 'prune']);
        } catch {
          // ignore
        }
      }
    }
    await fs.rm(runScratchDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(bundleCacheDir, { recursive: true, force: true }).catch(() => undefined);
  };

  const onSignal = (sig) => {
    if (activeChild) {
      try {
        activeChild.kill('SIGKILL');
      } catch {
        // ignore if child already exited
      }
      activeChild = null;
    }
    cleanupAll()
      .catch(() => undefined)
      .finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    await fs.mkdir(runScratchDir, { recursive: true });
    await fs.mkdir(bundleCacheDir, { recursive: true });

    // Create temporary detached baseline git worktree
    gitExec(REPO_ROOT, ['worktree', 'add', '--detach', worktreeDir, opts.baselineRef]);
    worktreeCreated = true;
    const baselineGit = inspectGitState(worktreeDir);

    // Bundle both arms via esbuild with metafile: true
    const [bundleA, bundleB] = await Promise.all([
      buildArmBundle('A-baseline', worktreeDir, bundleCacheDir),
      buildArmBundle('B-candidate', REPO_ROOT, bundleCacheDir)
    ]);

    if (!bundleA.bundleSourceRootsVerified || !bundleB.bundleSourceRootsVerified) {
      throw new Error(
        `Source-root isolation verification failed: armA=${bundleA.bundleSourceRootsVerified}, armB=${bundleB.bundleSourceRootsVerified}`
      );
    }

    const armConfigs = {
      A: { label: 'baseline', root: worktreeDir, bundlePath: bundleA.bundlePath },
      B: { label: 'candidate', root: REPO_ROOT, bundlePath: bundleB.bundlePath }
    };

    const provenance = {
      schemaVersion: 2,
      benchmarkName: 'GemForge Omega — Project Absolute Zero Scientific Benchmark',
      capturedAt: new Date().toISOString(),
      harnessPath: 'scripts/bench-absolute-zero.mjs',
      harnessSha256: sha256File(THIS_FILE)?.sha256 ?? null,
      fixtureSeed: FIXTURE_SEED,
      fixtureSchemaSha256: sha256String(JSON.stringify(FIXTURE_SCHEMA)),
      config: {
        baselineRef: opts.baselineRef,
        coldRuns: opts.coldRuns,
        warmRuns: opts.warmRuns,
        allowDirty: opts.allowDirty,
        whitelistUntracked: opts.whitelistUntracked,
        workloadsFilter: opts.workloads,
        meetsStatisticalMinimums,
        abbaInterleaving: true,
        isolatedProcessPerWorkloadArm: true,
        bootstrapResamples: BOOTSTRAP_RESAMPLES,
        bootstrapSeed: BOOTSTRAP_SEED
      },
      runtime: {
        node: process.version,
        v8: process.versions.v8,
        electronFromPackageJson: pkgJson.devDependencies?.electron ?? pkgJson.dependencies?.electron ?? null,
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
        cpuModel: os.cpus()[0]?.model?.trim() || 'unknown',
        cpuLogicalCores: os.cpus().length,
        totalMemBytes: os.totalmem(),
        freeMemBytesAtStart: os.freemem()
      },
      arms: {
        A: {
          label: 'baseline',
          requestedRef: opts.baselineRef,
          gitCommit: baselineGit.gitCommit,
          gitBranch: baselineGit.gitBranch,
          isTrackedDirty: baselineGit.isTrackedDirty,
          trackedDirtyFiles: baselineGit.trackedDirtyFiles,
          untrackedFiles: baselineGit.untrackedFiles,
          dirtyDiffSha256: baselineGit.dirtyDiffSha256,
          bundleInputsSha256: bundleA.bundleInputsSha256,
          bundleInputCount: bundleA.bundleInputCount,
          bundleSourceRootsVerified: bundleA.bundleSourceRootsVerified,
          extensionFilesSha256: bundleA.extensionFiles.sha256
        },
        B: {
          label: 'candidate',
          gitCommit: candidateGit.gitCommit,
          gitBranch: candidateGit.gitBranch,
          isTrackedDirty: candidateGit.isTrackedDirty,
          trackedDirtyFiles: candidateGit.trackedDirtyFiles,
          untrackedFiles: candidateGit.untrackedFiles,
          whitelistedUntrackedFiles: candidateGit.whitelistedUntrackedFiles,
          dirtyDiffSha256: candidateGit.dirtyDiffSha256,
          bundleInputsSha256: bundleB.bundleInputsSha256,
          bundleInputCount: bundleB.bundleInputCount,
          bundleSourceRootsVerified: bundleB.bundleSourceRootsVerified,
          extensionFilesSha256: bundleB.extensionFiles.sha256
        }
      },
      packagedArtifacts
    };

    // Pre-build reusable deterministic disk archives per arm for archive-backed workloads (BM02, BM04, BM05)
    const fixtures = { BM02: {}, BM04: {}, BM05: {} };
    const needBM02 = selectedBm.includes('BM02_quotaRetrieval');
    const needBM04 = selectedBm.includes('BM04a_canonicalMessageRead') || selectedBm.includes('BM04b_pagedHistoryRead');
    const needBM05 = selectedBm.includes('BM05_globalSearch');

    for (const [key, needed] of [
      ['BM02', needBM02],
      ['BM04', needBM04],
      ['BM05', needBM05]
    ]) {
      if (!needed) continue;
      for (const arm of ['A', 'B']) {
        const dir = path.join(runScratchDir, `fixture-${key}-${arm}`);
        await fs.mkdir(dir, { recursive: true });
        const meta = await runIsolatedWorker(
          {
            kind: 'prep',
            workload: key,
            arm,
            armRoot: armConfigs[arm].root,
            bundlePath: armConfigs[arm].bundlePath,
            workDir: dir
          },
          runScratchDir,
          `prep-${key}-${arm}`
        );
        fixtures[key][arm] = { dir, meta };
      }
    }

    const COLD_CAPABLE = new Set([
      'BM01_writeSummary',
      'BM02_quotaRetrieval',
      'BM04a_canonicalMessageRead',
      'BM04b_pagedHistoryRead',
      'BM05_globalSearch'
    ]);

    const fixtureKeyFor = (wl) => {
      if (wl === 'BM02_quotaRetrieval') return 'BM02';
      if (wl === 'BM04a_canonicalMessageRead' || wl === 'BM04b_pagedHistoryRead') return 'BM04';
      if (wl === 'BM05_globalSearch') return 'BM05';
      return null;
    };

    const bmResults = {};
    const bmSummary = {};

    for (const wl of selectedBm) {
      const fKey = fixtureKeyFor(wl);
      const hasCold = COLD_CAPABLE.has(wl);
      const coldSchedule = hasCold ? buildAbbaSequence(opts.coldRuns) : [];
      const warmBlocks = splitWarmAbbaBlocks(opts.warmRuns);

      const coldRunsByArm = { A: [], B: [] };
      const warmRunsByArm = { A: [], B: [] };

      // 1. Cold ABBA trials — each trial in its OWN fresh OS child process
      for (let idx = 0; idx < coldSchedule.length; idx++) {
        const arm = coldSchedule[idx];
        const trialDir = path.join(runScratchDir, `${wl}-cold-${idx}-${arm}`);
        if (fKey) {
          await fs.cp(fixtures[fKey][arm].dir, trialDir, { recursive: true });
        } else {
          await fs.mkdir(trialDir, { recursive: true });
        }
        try {
          const r = await runIsolatedWorker(
            {
              kind: 'bm',
              workload: wl,
              phase: 'cold',
              arm,
              blockIndex: idx,
              samples: 1,
              warmup: 0,
              armRoot: armConfigs[arm].root,
              bundlePath: armConfigs[arm].bundlePath,
              workDir: trialDir,
              fixtureMeta: fKey ? fixtures[fKey][arm].meta : null
            },
            runScratchDir,
            `${wl}-cold-${idx}-${arm}`
          );
          coldRunsByArm[arm].push(r);
        } finally {
          await fs.rm(trialDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      // 2. Warm ABBA blocks — interleaved isolated child processes cancelling drift
      for (let bIdx = 0; bIdx < warmBlocks.length; bIdx++) {
        const { arm, count } = warmBlocks[bIdx];
        const blockDir = path.join(runScratchDir, `${wl}-warm-${bIdx}-${arm}`);
        if (fKey) {
          await fs.cp(fixtures[fKey][arm].dir, blockDir, { recursive: true });
        } else {
          await fs.mkdir(blockDir, { recursive: true });
        }
        try {
          const r = await runIsolatedWorker(
            {
              kind: 'bm',
              workload: wl,
              phase: 'warm',
              arm,
              blockIndex: bIdx,
              samples: count,
              warmup: wl === 'BM03_streamingWrites' ? 1 : 2,
              armRoot: armConfigs[arm].root,
              bundlePath: armConfigs[arm].bundlePath,
              workDir: blockDir,
              fixtureMeta: fKey ? fixtures[fKey][arm].meta : null
            },
            runScratchDir,
            `${wl}-warm-${bIdx}-${arm}`
          );
          warmRunsByArm[arm].push(r);
        } finally {
          await fs.rm(blockDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      const coldAggA = hasCold ? aggregateArmRuns(coldRunsByArm.A, wl, 'baseline', 'cold') : null;
      const coldAggB = hasCold ? aggregateArmRuns(coldRunsByArm.B, wl, 'candidate', 'cold') : null;
      const warmAggA = aggregateArmRuns(warmRunsByArm.A, wl, 'baseline', 'warm');
      const warmAggB = aggregateArmRuns(warmRunsByArm.B, wl, 'candidate', 'warm');

      const coldComp = hasCold ? compareArmSamples(coldAggA.samplesMs, coldAggB.samplesMs, `${wl}:cold`) : null;
      const warmComp = compareArmSamples(warmAggA.samplesMs, warmAggB.samplesMs, `${wl}:warm`);

      bmResults[wl] = {
        workload: wl,
        abbaSchedule: {
          cold: coldSchedule,
          warm: warmBlocks
        },
        cold: hasCold ? { armA: coldAggA, armB: coldAggB, comparison: coldComp } : null,
        warm: { armA: warmAggA, armB: warmAggB, comparison: warmComp }
      };

      bmSummary[wl] = {
        warmMedianAMs: warmAggA.stats.medianMs,
        warmMedianBMs: warmAggB.stats.medianMs,
        warmRatioAOverB: warmComp?.ratioAOverB ?? null,
        warmRatioCi95: warmComp?.ratioCi95 ?? null,
        ...(hasCold
          ? {
              coldMedianAMs: coldAggA.stats.medianMs,
              coldMedianBMs: coldAggB.stats.medianMs,
              coldRatioAOverB: coldComp?.ratioAOverB ?? null
            }
          : {}),
        correctnessA: (hasCold ? coldAggA.correctnessOk : true) && warmAggA.correctnessOk,
        correctnessB: (hasCold ? coldAggB.correctnessOk : true) && warmAggB.correctnessOk
      };
    }

    // Section V: Intelligence Efficiency Controlled Experiments (IE-01..IE-05)
    const ieResults = {};
    for (const exp of selectedIe) {
      const needsBothArms =
        exp === 'IE-01_execAndLogContextProjection' ||
        exp === 'IE-04_adaptiveCompactionReplayModel' ||
        exp === 'IE-05_swarmAndBootstrapEfficiency';

      const dirB = path.join(runScratchDir, `${exp}-B`);
      await fs.mkdir(dirB, { recursive: true });
      const resB = await runIsolatedWorker(
        {
          kind: 'ie',
          experiment: exp,
          arm: 'B',
          armRoot: armConfigs.B.root,
          bundlePath: armConfigs.B.bundlePath,
          workDir: dirB
        },
        runScratchDir,
        `${exp}-B`
      );
      await fs.rm(dirB, { recursive: true, force: true }).catch(() => undefined);

      let resA = null;
      if (needsBothArms) {
        const dirA = path.join(runScratchDir, `${exp}-A`);
        await fs.mkdir(dirA, { recursive: true });
        resA = await runIsolatedWorker(
          {
            kind: 'ie',
            experiment: exp,
            arm: 'A',
            armRoot: armConfigs.A.root,
            bundlePath: armConfigs.A.bundlePath,
            workDir: dirA
          },
          runScratchDir,
          `${exp}-A`
        );
        await fs.rm(dirA, { recursive: true, force: true }).catch(() => undefined);
      }

      if (exp === 'IE-01_execAndLogContextProjection') {
        ieResults[exp] = assembleIe01(resA, resB);
      } else if (exp === 'IE-04_adaptiveCompactionReplayModel') {
        ieResults[exp] = assembleIe04(resA, resB);
      } else if (exp === 'IE-05_swarmAndBootstrapEfficiency') {
        ieResults[exp] = assembleIe05(resA, resB);
      } else {
        ieResults[exp] = resB;
      }
    }

    const allBmCorrect = Object.values(bmSummary).every((row) => row.correctnessA && row.correctnessB);
    const allIeQualityGatesPassed = Object.values(ieResults).every((r) => r?.qualityGate?.passed === true);

    const rawReport = {
      provenance,
      allBmCorrect,
      summary: bmSummary,
      workloads: bmResults
    };

    const usageReport = {
      provenance,
      methodologyNote:
        'All token figures in this file are explicitly tagged `basis: "local_estimated"` (local chars/4 or deterministic replay simulation) and NEVER represent measured live provider /usage percentages. Every efficiency result is gated by a hard 100% Quality-Parity Gate.',
      allQualityGatesPassed: allIeQualityGatesPassed,
      experiments: ieResults
    };

    if (opts.outRaw) {
      const targetRaw = path.resolve(opts.outRaw);
      await fs.mkdir(path.dirname(targetRaw), { recursive: true });
      await fs.writeFile(targetRaw, JSON.stringify(rawReport, null, 2) + '\n', 'utf8');
      console.log(`Wrote raw benchmark report: ${targetRaw}`);
    }
    if (opts.outUsage) {
      const targetUsage = path.resolve(opts.outUsage);
      await fs.mkdir(path.dirname(targetUsage), { recursive: true });
      await fs.writeFile(targetUsage, JSON.stringify(usageReport, null, 2) + '\n', 'utf8');
      console.log(`Wrote intelligence efficiency report: ${targetUsage}`);
    }

    // Concise summary stdout
    console.log(`\n=== GemForge Absolute Zero Benchmark Summary (A=${baselineGit.gitCommit.slice(0, 7)} vs B=${candidateGit.gitCommit.slice(0, 7)}${candidateGit.isTrackedDirty ? '+dirty' : ''}) ===`);
    for (const [wl, s] of Object.entries(bmSummary)) {
      const coldTxt =
        s.coldMedianAMs !== undefined
          ? ` | cold A=${s.coldMedianAMs}ms B=${s.coldMedianBMs}ms (${s.coldRatioAOverB}x)`
          : '';
      console.log(
        `  ${wl}: warm A=${s.warmMedianAMs}ms B=${s.warmMedianBMs}ms ratio=${s.warmRatioAOverB}x CI95=[${s.warmRatioCi95?.low}, ${s.warmRatioCi95?.high}]${coldTxt} okA=${s.correctnessA} okB=${s.correctnessB}`
      );
    }
    for (const [exp, r] of Object.entries(ieResults)) {
      console.log(`  ${exp}: qualityGate=${r?.qualityGate?.passed} basis=${r?.basis || 'local_estimated'}`);
    }

    if (!allBmCorrect || !allIeQualityGatesPassed) {
      process.exitCode = 2;
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanupAll();
  }
}

// ---------------------------------------------------------------------------
// Entry Point
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.internalWorker) {
    if (!opts.workerSpec || !opts.workerOut) {
      throw new Error('Internal worker requires --worker-spec and --worker-out');
    }
    const spec = JSON.parse(await fs.readFile(opts.workerSpec, 'utf8'));
    const out = await runWorkerTask(spec);
    await fs.writeFile(opts.workerOut, JSON.stringify(out), 'utf8');
    process.exit(0);
  } else {
    await runCoordinator(opts);
  }
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
