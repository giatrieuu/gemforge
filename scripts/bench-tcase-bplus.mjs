/**
 * GEMFORGE OMEGA — TCASE B+ Production-Equivalent Sync Benchmark & Objective Verification Harness
 * (Gate FP-F2 — Production `{ sync: true }` Durability, Exact I/O Accounting, Strict 4-Layer Separation)
 *
 * Executes ALL 4 strictly separated measurement layers using REAL compiled GemForge production
 * modules (`esbuild` with `metafile: true` and cryptographic input provenance hashing), real
 * production-equivalent `{ sync: true }` persistence on `swarm`, `retired-workers`, `mcp-bridge-calls`,
 * `mcp-bridge-barriers`, `goal-send-intents`, and `admission-fence`, real Gate FP-B canonical barrier
 * delivery validation (`formatCanonicalBarrierDeliveryText` / `resultRevision` / `sent: true` / SHA-256),
 * real `extension/content.js` pre-validation, and real `node node_modules/typescript/bin/tsc --noEmit`
 * compiler verification on isolated temp directories and ephemeral loopback ports:
 *
 *   - Layer A (`layerA_simulatedOrchestrationPolicy`):
 *       15 ablation workloads across 4 arms (`A0`, `A1`, `B`, `B+`) executed in balanced 4x4
 *       Williams Latin-square interleaved order (`balanced_latin_square_4x4`). EVERY simulated
 *       quantity is explicitly tagged `simulated: true` and `layer: "layerA_simulated"`.
 *   - Layer B (`layerB_realLocalProductionModules`, `productionEquivalentSwarmSync: true`):
 *       8 real local production measurements with empirical `writeDurableNow` (`logicalCommits`)
 *       and `node:fs/promises` (`open`/`handle.writeFile`/`handle.sync`/`writeFile`/`rename`)
 *       counters (ZERO estimated or hardcoded fsync assumptions):
 *       1) Barrier full lifecycle latency (`admit -> suspend -> result_ready -> claim ->
 *          delivery_intent -> delivery_ack -> report_consumption -> cleanup`) with Gate FP-B proofs
 *       2) Empirical per-stage & per-file `logicalCommits`, `fileWrites`, and `fsyncCalls`
 *       3) Report-consumption reconciliation latency overhead (Stage 1 + Stage 2 `{ sync: true }`
 *          swarm/retired-workers persist + Stage 3 parent reconciliation + Stage 4 cleanup)
 *       4) Independent-key barrier throughput & coalescing vs same-key `withBarrierOpFence` contention & FIFO fairness
 *       5) Wake latency & idle coalescing latency (single-worker fast wake vs multi-worker coalesce)
 *       6) Memory, disk retention & bounded-state ring footprint (barriers + telemetry observer + read ledger)
 *       7) End-to-end proactive error-evidence latency (`buildProactiveErrorEvidence`) across normal
 *          TS files AND pathological deep-nesting input, truthfully reporting p50/p95/max & worst-case
 *          overshoot beyond the 25ms cooperative slice budget.
 *       8) Production `{ sync: true }` vs legacy non-sync `{ sync: false }` swarm persistence tradeoffs & regressions
 *          (balanced alternating order on isolated temp dirs).
 *   - Layer C (`layerC_objectiveCompilerVerification`):
 *       Objective compiler-verified task correctness for W07 (single-file type mismatch) and W08
 *       (multi-file import/interface cascade): real `tsc --noEmit` non-zero before fix -> real
 *       `buildProactiveErrorEvidence` slice extraction -> deterministic slice-guided TS patch ->
 *       real `tsc --noEmit` exits `0` (0 errors).
 *   - Layer D (`layerD_actualProviderBehavior`):
 *       Explicitly `NOT_RUN` (`status: "NOT_RUN"`, `liveQuotaSavingsClaim: "NOT_RUN"`,
 *       `liveProviderCallsExecuted: 0`, `actualGeminiQuotaSavings: "NOT_RUN"`).
 *
 * Usage:
 *   node scripts/bench-tcase-bplus.mjs \
 *     [--samples 30] \
 *     [--workloads W01,W02,...] \
 *     [--out-dir outputs/gf-tcase-bplus-final-patch-20261209] \
 *     [--out <path/to/output.json>] \
 *     [--dry-run]
 */

import crypto from 'node:crypto';
import { promises as fs, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const THIS_FILE = fileURLToPath(import.meta.url);
const HERE = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(HERE, '..');
const CONTENT_JS_PATH = path.join(REPO_ROOT, 'extension', 'content.js');
const TSC_BIN_PATH = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const FROZEN_DOSSIER_DIRS = [
  path.join(REPO_ROOT, 'outputs', 'gf-tcase-bplus-20261209'),
  path.join(REPO_ROOT, 'outputs', 'gf-tcase-bplus-reliability-closure-20261209')
];
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'outputs', 'gf-tcase-bplus-final-patch-20261209');
const DEFAULT_SAMPLES = 30;
const COOPERATIVE_SLICE_BUDGET_MS = 25;
const FIXTURE_SEED = 20261209;
const BOOTSTRAP_RESAMPLES = 1000;
const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SLOT_ALPHA = 'slot-tcasebench01';
const SLOT_BETA = 'slot-tcasebench02';

const ARMS = ['A0', 'A1', 'B', 'B+'];
const EXECUTION_ORDER_SCHEDULE = 'balanced_latin_square_4x4';
const LATIN_SQUARE_4X4 = [
  ['A0', 'A1', 'B', 'B+'],
  ['A1', 'B+', 'A0', 'B'],
  ['B', 'A0', 'B+', 'A1'],
  ['B+', 'B', 'A1', 'A0']
];

const ARM_DEFINITIONS = {
  A0: {
    id: 'A0',
    name: 'Hardened Absolute Zero (089f479 Baseline)',
    description:
      'Phase 0 authority/quota/Goal-Send-fence fixes + existing 089f479 core.exec, ranged core.read, and ' +
      'summarizeExecCommandOutput; no durable wait barrier, no terminal coalescing, no proactive error slices, ' +
      'no deterministic Goal pre-check; legacy synchronous 30s status polling and sequential multi-file reads.'
  },
  A1: {
    id: 'A1',
    name: 'Existing Batch/Event-Wait without Durable Barrier',
    description:
      'A0 + existing 089f479 120s bounded waitForCallerWorkerEvent + parallel pure-read batching; ' +
      'WITHOUT HTTP 202 durable wait barrier, WITHOUT Spawn-With-Terminal-Coalesce, WITHOUT proactive error slices, ' +
      'WITHOUT deterministic Goal pre-check.'
  },
  B: {
    id: 'B',
    name: 'TCASE Minimal — Durable Wait Barrier + Terminal Coalescing',
    description:
      'A1 + real persistSuspendedBarrier / evaluateCallerBarrierStatus / HTTP 202 suspend + ' +
      'Spawn-With-Terminal-Coalesce + Fence-Then-Drain closure + cross-file recovery & barrier delivery_unknown fence ' +
      '+ live approval/urgent push preemption.'
  },
  'B+': {
    id: 'B+',
    name: 'TCASE B+ Full Agreed Scope',
    description:
      'B + real buildProactiveErrorEvidence (@lezer/*, production targetCpuMs=15, unverified-revision default) + ' +
      'real runCodeMode durable stepJournal & suspending-wait rejection + real extension/content.js mixed-batch ' +
      'pre-validation + real classifyDeterministicGoalShortCircuit & live goal.ts WAITING deferral + ' +
      'real telemetry-observer.ts (Observation-Only).'
  }
};

const METRIC_CATEGORY_ORDER = [
  'barrierWakeAndDeliveryMs',
  'proactiveEvidenceParseMs',
  'compoundExecMs',
  'goalPrecheckDeferralMs',
  'crashReloadAndFenceMs',
  'authAndCapacityMs'
];

const METRIC_CATEGORY_DESCRIPTIONS = {
  barrierWakeAndDeliveryMs: 'Worker completion, approval-card, or urgent-finding event to Prime delivery latency (ms).',
  proactiveEvidenceParseMs: 'In-process compiler diagnostic parsing and ranged/AST error-slice construction latency (ms).',
  compoundExecMs: 'QuickJS runCodeMode compound execution, step-journaling, and mixed-batch pre-validation latency (ms).',
  goalPrecheckDeferralMs: 'Deterministic Goal pre-check classification and live goal.ts WAITING deferral latency (ms).',
  crashReloadAndFenceMs: 'Simulated crash reload reconciliation and delivery_intent/send_intent -> unknown fence latency (ms).',
  authAndCapacityMs: 'Local authority revocation (403), capacity exhaustion (503), and protocol negotiation matrix latency (ms).'
};

const WORKLOAD_META = [
  {
    id: 'W01_single_worker_short',
    title: 'Single Worker Short (1.2s fast-path <= 5s vs suspend)',
    category: 'wait_barrier_fast_path',
    metricCategory: 'barrierWakeAndDeliveryMs',
    modulesExercised: ['bridge.ts', 'agents.ts', 'mcp-bridge-barriers.ts', 'mcp/server.ts', 'telemetry-observer.ts']
  },
  {
    id: 'W02_multi_worker_staggered_long',
    title: 'Multi-Worker Staggered Long (90s / 240s / 420s simulated timeline)',
    category: 'wait_barrier_coalescing',
    metricCategory: 'barrierWakeAndDeliveryMs',
    modulesExercised: ['bridge.ts', 'agents.ts', 'mcp-bridge-barriers.ts', 'local-intelligence.ts', 'telemetry-observer.ts']
  },
  {
    id: 'W03_independent_work_while_workers_active',
    title: 'Independent Prime Work While Background Workers Active (baseline 089f479 core.exec vs B+ stepJournal)',
    category: 'non_blocking_concurrency',
    metricCategory: 'compoundExecMs',
    modulesExercised: ['agents.ts', 'code-mode-runtime.ts', 'local-intelligence.ts']
  },
  {
    id: 'W04_required_dependency_wait',
    title: 'Required Dependency Wait (all_targets on worker-1 while worker-2 continues)',
    category: 'targeted_wait_barrier',
    metricCategory: 'barrierWakeAndDeliveryMs',
    modulesExercised: ['bridge.ts', 'agents.ts', 'mcp-bridge-barriers.ts', 'local-intelligence.ts']
  },
  {
    id: 'W05_worker_approval_preemption',
    title: 'Worker Tool Approval Preemption (approvalCardWaiting push wake latency)',
    category: 'urgent_preemption',
    metricCategory: 'barrierWakeAndDeliveryMs',
    modulesExercised: ['approval-wait.ts', 'agents.ts', 'mcp-bridge-barriers.ts', 'bridge.ts']
  },
  {
    id: 'W06_urgent_finding_preemption',
    title: 'Urgent Pre-Terminal Finding Preemption (urgent: true wake latency)',
    category: 'urgent_preemption',
    metricCategory: 'barrierWakeAndDeliveryMs',
    modulesExercised: ['agents.ts', 'mcp-bridge-barriers.ts', 'bridge.ts', 'telemetry-observer.ts']
  },
  {
    id: 'W07_compiler_error_single_file',
    title: 'Compiler Error Single File (baseline ranged core.read 125-155 vs B+ proactive @lezer slice @ 15ms CPU cap)',
    category: 'proactive_error_evidence',
    metricCategory: 'proactiveEvidenceParseMs',
    modulesExercised: ['error-evidence.ts', 'outline.ts', 'local-intelligence.ts']
  },
  {
    id: 'W08_multi_file_debug_cascade',
    title: 'Multi-File Debug Cascade (20 errors across 6 files + .env -> 4 files / 12 KiB cap @ 15ms CPU cap)',
    category: 'proactive_error_evidence',
    metricCategory: 'proactiveEvidenceParseMs',
    modulesExercised: ['error-evidence.ts', 'outline.ts', 'local-intelligence.ts']
  },
  {
    id: 'W09_mixed_batch_partial_failure',
    title: 'Mixed Batch Partial Failure & Malformed Wait Ordering (real code-mode-runtime.ts + real extension/content.js)',
    category: 'compound_exec_safety',
    metricCategory: 'compoundExecMs',
    modulesExercised: ['code-mode-runtime.ts', 'extension/content.js']
  },
  {
    id: 'W10_goal_waiting_mandatory_verify',
    title: 'Deterministic Goal Pre-Check & Live goal.ts WAITING Deferral Under Active Suspended Barrier',
    category: 'deterministic_goal_precheck',
    metricCategory: 'goalPrecheckDeferralMs',
    modulesExercised: ['local-intelligence.ts', 'goal.ts', 'mcp-bridge-barriers.ts', 'telemetry-observer.ts']
  },
  {
    id: 'W11_crash_restart_barrier_recovery',
    title: 'Crash/Restart Cross-File Parent/Sidecar Barrier Recovery & 0 Lost Evidence',
    category: 'crash_recovery',
    metricCategory: 'crashReloadAndFenceMs',
    modulesExercised: ['mcp-bridge-barriers.ts', 'bridge.ts', 'durable.ts', 'agents.ts']
  },
  {
    id: 'W12_unknown_send_outcome_fence',
    title: 'Crash After Intent -> Unknown Outcome Fence & 0 Auto-Replay (Phase 0 Goal Send vs TCASE Barrier)',
    category: 'anti_replay_fence',
    metricCategory: 'crashReloadAndFenceMs',
    modulesExercised: ['goal.ts', 'mcp-bridge-barriers.ts', 'bridge.ts', 'durable.ts'],
    note:
      'Phase 0 (A0/A1) already enforces the Goal Send send_intent -> unknown_outcome anti-replay fence in goal.ts ' +
      'and HTTP 403 native_ipc_required on /goal/resolve-unknown; TCASE B/B+ extend the same delivery_intent -> ' +
      'delivery_unknown anti-replay fence to durable wait barriers in mcp-bridge-barriers.ts with HTTP 403 ' +
      'native_ipc_required on /mcp-bridge/barrier/resolve-unknown.'
  },
  {
    id: 'W13_slot_revocation_isolation',
    title: 'Revoked slotGeneration & Cross-Slot Isolation (403, 0 Mutation)',
    category: 'authority_isolation',
    metricCategory: 'authAndCapacityMs',
    modulesExercised: ['gemini-main-browser-owner.ts', 'mcp-bridge-barriers.ts', 'bridge.ts']
  },
  {
    id: 'W14_ledger_capacity_exhaustion',
    title: 'Shared 32 MiB Ledger & 32-Barrier Capacity Fail-Closed + Pinned Output Retention',
    category: 'capacity_fail_closed',
    metricCategory: 'authAndCapacityMs',
    modulesExercised: ['bridge.ts', 'mcp-bridge-barriers.ts', 'durable.ts']
  },
  {
    id: 'W15_protocol_compatibility_matrix',
    title: 'Protocol & Capability Negotiation Matrix (v14 426, v15 200 fallback, v15 202 suspend, kill-switch, 403 IPC gate)',
    category: 'protocol_compatibility',
    metricCategory: 'authAndCapacityMs',
    modulesExercised: ['bridge.ts', 'version.ts', 'mcp-bridge-barriers.ts']
  }
];

// ---------------------------------------------------------------------------
// Shared Deterministic State-Machine Simulated Invocation Tracker (RT-B P1-9 #1)
// ---------------------------------------------------------------------------

function createSimulatedInvocationTracker() {
  let prime = 0;
  let workers = 0;
  let goalJudge = 0;
  let statusPolls = 0;
  const events = [];

  return {
    primeTurn(label, count = 1) {
      if (!Number.isInteger(count) || count <= 0) return;
      prime += count;
      events.push(count === 1 ? `prime:${label}` : `prime:${label}x${count}`);
    },
    workerTurn(label, count = 1) {
      if (!Number.isInteger(count) || count <= 0) return;
      workers += count;
      events.push(count === 1 ? `worker:${label}` : `worker:${label}x${count}`);
    },
    goalJudgeTurn(label, count = 1) {
      if (!Number.isInteger(count) || count <= 0) return;
      goalJudge += count;
      events.push(count === 1 ? `goalJudge:${label}` : `goalJudge:${label}x${count}`);
    },
    statusPoll(label, count = 1) {
      if (!Number.isInteger(count) || count <= 0) return;
      statusPolls += count;
      events.push(count === 1 ? `statusPoll:${label}` : `statusPoll:${label}x${count}`);
    },
    snapshot(accepted) {
      if (!accepted) {
        return {
          simulated: true,
          layer: 'layerA_simulated',
          offlineSimulatedProviderInvocations: {
            layer: 'layerA_simulated',
            simulated: true,
            basis: 'offline_simulation',
            credited: false,
            simulatedPrimeWakeups: null,
            simulatedWorkerTurns: null,
            simulatedGoalJudgeTurns: null,
            simulatedTotalTurns: null,
            prime: null,
            workers: null,
            goalJudge: null,
            total: null,
            breakdown: `UNCREDITED (taskAcceptancePassed=false); observed: ${events.join(' -> ') || 'none'}`
          },
          simulatedPollingTurns: statusPolls,
          aiStatusPollingRequests: statusPolls
        };
      }
      const total = prime + workers + goalJudge;
      return {
        simulated: true,
        layer: 'layerA_simulated',
        offlineSimulatedProviderInvocations: {
          layer: 'layerA_simulated',
          simulated: true,
          basis: 'offline_simulation',
          credited: true,
          simulatedPrimeWakeups: prime,
          simulatedWorkerTurns: workers,
          simulatedGoalJudgeTurns: goalJudge,
          simulatedTotalTurns: total,
          prime,
          workers,
          goalJudge,
          total,
          breakdown: events.length > 0 ? events.join(' -> ') : 'local verification only (0 provider turns)'
        },
        simulatedPollingTurns: statusPolls,
        aiStatusPollingRequests: statusPolls
      };
    }
  };
}

// ---------------------------------------------------------------------------
// CLI & Deterministic Math / Statistics Helpers
// ---------------------------------------------------------------------------

function assertNotFrozenDossierPath(resolvedTarget) {
  const normTarget = path.resolve(resolvedTarget).replace(/[\\/]+$/, '');
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  for (const frozenDir of FROZEN_DOSSIER_DIRS) {
    const normFrozen = path.resolve(frozenDir).replace(/[\\/]+$/, '');
    const cmpFrozen = process.platform === 'win32' ? normFrozen.toLowerCase() : normFrozen;
    if (cmpTarget === cmpFrozen || cmpTarget.startsWith(cmpFrozen + path.sep.toLowerCase())) {
      throw new Error(
        `Refusing to overwrite frozen historical dossier directory: ${frozenDir}. ` +
          `Use --out-dir <path> or --out <file.json> (default dir: ${DEFAULT_OUT_DIR}).`
      );
    }
  }
}

function parsePositiveSamples(raw, flagName) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 500) {
    throw new Error(`Invalid ${flagName} value: ${raw} (expected integer 1..500)`);
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    samples: DEFAULT_SAMPLES,
    runs: DEFAULT_SAMPLES,
    samplesExplicit: false,
    workloads: null,
    outDir: DEFAULT_OUT_DIR,
    outFile: null,
    dryRun: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
      if (!opts.samplesExplicit) {
        opts.samples = 4;
        opts.runs = 4;
      }
    } else if (arg === '--samples' || arg === '--runs') {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value after ${arg}`);
      const n = parsePositiveSamples(next, arg);
      opts.samples = n;
      opts.runs = n;
      opts.samplesExplicit = true;
    } else if (arg.startsWith('--samples=')) {
      const n = parsePositiveSamples(arg.slice('--samples='.length), '--samples');
      opts.samples = n;
      opts.runs = n;
      opts.samplesExplicit = true;
    } else if (arg.startsWith('--runs=')) {
      const n = parsePositiveSamples(arg.slice('--runs='.length), '--runs');
      opts.samples = n;
      opts.runs = n;
      opts.samplesExplicit = true;
    } else if (arg === '--workloads') {
      const next = argv[++i];
      if (next === undefined) throw new Error('Missing value after --workloads');
      opts.workloads = next.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--workloads=')) {
      opts.workloads = arg
        .slice('--workloads='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--out-dir') {
      const next = argv[++i];
      if (next === undefined) throw new Error('Missing value after --out-dir');
      opts.outDir = path.resolve(REPO_ROOT, next);
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = path.resolve(REPO_ROOT, arg.slice('--out-dir='.length));
    } else if (arg === '--out') {
      const next = argv[++i];
      if (next === undefined) throw new Error('Missing value after --out');
      opts.outFile = path.resolve(REPO_ROOT, next);
      opts.outDir = path.dirname(opts.outFile);
    } else if (arg.startsWith('--out=')) {
      opts.outFile = path.resolve(REPO_ROOT, arg.slice('--out='.length));
      opts.outDir = path.dirname(opts.outFile);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  assertNotFrozenDossierPath(opts.outFile || opts.outDir);
  return opts;
}

function normToken(s) {
  return String(s || '').replace(/[-_]/g, '').toUpperCase();
}

function matchesWorkload(id, filter) {
  if (!filter || filter.length === 0) return true;
  const nid = normToken(id);
  return filter.some((tok) => {
    const nt = normToken(tok);
    return nt && (nid === nt || nid.startsWith(nt));
  });
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256String(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function mcpBridgeCallKey(conversationId, callId) {
  return sha256String(`${conversationId}\0${callId}`);
}

function hexConvId() {
  return crypto.randomUUID();
}

function roundNum(val, digits = 3) {
  if (!Number.isFinite(val)) return 0;
  return Number(val.toFixed(digits));
}

function canonicalSort(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalSort);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = canonicalSort(value[key]);
  }
  return out;
}

function stableStringify(value) {
  return JSON.stringify(canonicalSort(value));
}

function seedFromLabel(label) {
  return crypto.createHash('sha256').update(`${FIXTURE_SEED}:${label}`).digest().readUInt32LE(0);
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

function medianSorted(sorted) {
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

function summarizeSeries(rawValues, seedLabel, layer = 'layerB_real_local') {
  const raw = rawValues.map((v) => roundNum(v, 3));
  const sorted = [...raw].sort((a, b) => a - b);
  const n = sorted.length;
  const simulated = layer === 'layerA_simulated';
  if (n === 0) {
    return {
      layer,
      simulated,
      n: 0,
      min: 0,
      max: 0,
      p25: 0,
      p50: 0,
      median: 0,
      p75: 0,
      iqr: 0,
      mean: 0,
      p95: 0,
      ci95: { low: 0, high: 0, method: 'seeded_percentile_bootstrap_median', resamples: BOOTSTRAP_RESAMPLES },
      raw: []
    };
  }
  const mean = raw.reduce((s, v) => s + v, 0) / n;
  const p25 = quantileSorted(sorted, 0.25);
  const p50 = medianSorted(sorted);
  const p75 = quantileSorted(sorted, 0.75);
  let ci95 = {
    low: roundNum(sorted[0], 3),
    high: roundNum(sorted[n - 1], 3),
    method: 'seeded_percentile_bootstrap_median',
    resamples: BOOTSTRAP_RESAMPLES
  };
  if (n >= 2) {
    const rand = mulberry32(seedFromLabel(seedLabel));
    const meds = new Array(BOOTSTRAP_RESAMPLES);
    const draw = new Array(n);
    for (let b = 0; b < BOOTSTRAP_RESAMPLES; b++) {
      for (let i = 0; i < n; i++) draw[i] = raw[Math.floor(rand() * n)];
      draw.sort((a, b2) => a - b2);
      meds[b] = medianSorted(draw);
    }
    meds.sort((a, b2) => a - b2);
    ci95 = {
      low: roundNum(quantileSorted(meds, 0.025), 3),
      high: roundNum(quantileSorted(meds, 0.975), 3),
      method: 'seeded_percentile_bootstrap_median',
      resamples: BOOTSTRAP_RESAMPLES
    };
  }
  return {
    layer,
    simulated,
    n,
    min: roundNum(sorted[0], 3),
    max: roundNum(sorted[n - 1], 3),
    p25: roundNum(p25, 3),
    p50: roundNum(p50, 3),
    median: roundNum(p50, 3),
    p75: roundNum(p75, 3),
    iqr: roundNum(p75 - p25, 3),
    mean: roundNum(mean, 3),
    p95: roundNum(quantileSorted(sorted, 0.95), 3),
    ci95,
    raw
  };
}

function summarizePairedDiff(valuesFrom, valuesTo, seedLabel, layer = 'layerB_real_local') {
  const n = Math.min(valuesFrom.length, valuesTo.length);
  const simulated = layer === 'layerA_simulated';
  if (n === 0) {
    return {
      layer,
      simulated,
      n: 0,
      min: 0,
      max: 0,
      p25: 0,
      p50: 0,
      median: 0,
      p75: 0,
      iqr: 0,
      mean: 0,
      p95: 0,
      pairedBootstrapMedianCi95: { low: 0, high: 0 },
      pairedBootstrapMeanCi95: { low: 0, high: 0 },
      method: 'seeded_paired_bootstrap',
      resamples: BOOTSTRAP_RESAMPLES
    };
  }
  const diffs = new Array(n);
  for (let i = 0; i < n; i++) {
    diffs[i] = roundNum(valuesTo[i] - valuesFrom[i], 3);
  }
  const sorted = [...diffs].sort((a, b) => a - b);
  const p25 = quantileSorted(sorted, 0.25);
  const p50 = medianSorted(sorted);
  const p75 = quantileSorted(sorted, 0.75);
  const mean = diffs.reduce((s, v) => s + v, 0) / n;

  let pairedBootstrapMedianCi95 = { low: roundNum(sorted[0], 3), high: roundNum(sorted[n - 1], 3) };
  let pairedBootstrapMeanCi95 = { low: roundNum(sorted[0], 3), high: roundNum(sorted[n - 1], 3) };
  if (n >= 2) {
    const rand = mulberry32(seedFromLabel(`paired:${seedLabel}`));
    const bootMeds = new Array(BOOTSTRAP_RESAMPLES);
    const bootMeans = new Array(BOOTSTRAP_RESAMPLES);
    const draw = new Array(n);
    for (let b = 0; b < BOOTSTRAP_RESAMPLES; b++) {
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const idx = Math.floor(rand() * n);
        const d = diffs[idx];
        draw[i] = d;
        sum += d;
      }
      draw.sort((a, b2) => a - b2);
      bootMeds[b] = medianSorted(draw);
      bootMeans[b] = sum / n;
    }
    bootMeds.sort((a, b2) => a - b2);
    bootMeans.sort((a, b2) => a - b2);
    pairedBootstrapMedianCi95 = {
      low: roundNum(quantileSorted(bootMeds, 0.025), 3),
      high: roundNum(quantileSorted(bootMeds, 0.975), 3)
    };
    pairedBootstrapMeanCi95 = {
      low: roundNum(quantileSorted(bootMeans, 0.025), 3),
      high: roundNum(quantileSorted(bootMeans, 0.975), 3)
    };
  }
  return {
    layer,
    simulated,
    n,
    min: roundNum(sorted[0], 3),
    max: roundNum(sorted[n - 1], 3),
    p25: roundNum(p25, 3),
    p50: roundNum(p50, 3),
    median: roundNum(p50, 3),
    p75: roundNum(p75, 3),
    iqr: roundNum(p75 - p25, 3),
    mean: roundNum(mean, 3),
    p95: roundNum(quantileSorted(sorted, 0.95), 3),
    pairedBootstrapMedianCi95,
    pairedBootstrapMeanCi95,
    method: 'seeded_paired_bootstrap',
    resamples: BOOTSTRAP_RESAMPLES
  };
}

function getGitProvenance() {
  const runGit = (args) => {
    try {
      return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  };
  const head = runGit(['rev-parse', 'HEAD']);
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusShort = runGit(['status', '--short']) ?? '';
  return {
    gitHead: head,
    gitBranch: branch,
    gitDirty: statusShort.length > 0,
    gitModifiedCount: statusShort ? statusShort.split(/\r?\n/).filter(Boolean).length : 0
  };
}

// ---------------------------------------------------------------------------
// Baseline Ranged `core.read` Formatter (exact 089f479 tools-core.ts format)
// ---------------------------------------------------------------------------

function formatRangedCoreRead(virtualPath, fullSource, startLine, endLine, fileBytes = null) {
  const normalized = fullSource.endsWith('\n')
    ? fullSource.slice(0, fullSource.endsWith('\r\n') ? -2 : -1)
    : fullSource;
  const allLines = normalized.split(/\r?\n/);
  const totalLines = allLines.length;
  const s = Math.max(1, Math.min(totalLines, Math.floor(startLine)));
  const e = Math.max(s, Math.min(totalLines, Math.floor(endLine)));
  const numbered = [];
  for (let ln = s; ln <= e; ln++) {
    numbered.push(`${ln}\t${allLines[ln - 1] ?? ''}`);
  }
  const bytes = fileBytes ?? Buffer.byteLength(fullSource, 'utf8');
  const header = `--- ${virtualPath} — lines ${s}-${e} of ${totalLines}, ${bytes} B, modified 2026-12-09T00:00:00.000Z ---`;
  const note = e < totalLines ? `\n(more lines follow — continue from line ${e + 1})` : '';
  return `${header}\n${numbered.join('\n')}${note}`;
}

// ---------------------------------------------------------------------------
// Real `extension/content.js` Mixed-Batch Pre-Validation Harness (for W09)
// ---------------------------------------------------------------------------

function sliceContentSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker in extension/content.js: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) throw new Error(`Missing end marker in extension/content.js: ${endMarker}`);
  return source.slice(start, end);
}

function createRealContentJsDispatchHarness(contentSource, askImpl) {
  const helpersSrc = sliceContentSection(
    contentSource,
    "  const GEMINI_BOUND_CALL_ID_PREFIX = 'gmc1:';",
    '  function boundedGeminiMcpResult('
  );
  const replyHelpersSrc = sliceContentSection(
    contentSource,
    '  function geminiMcpReplyText(reply) {',
    '  function geminiMcpConversationCurrent('
  );
  const failureHelperSrc = sliceContentSection(
    contentSource,
    '  function formatGeminiMcpFailure(callId, call, reply) {',
    '  async function dispatchGeminiMcpBlocks('
  );
  const dispatchSrc = sliceContentSection(
    contentSource,
    '  async function dispatchGeminiMcpBlocks(proof, owner, found) {',
    '  /**\n   * Refreshes the cache.'
  );

  const asked = [];
  const emitted = [];
  const insertedPrompts = [];
  let sendCalls = 0;

  const userNode = { isConnected: true };
  const candidateNode = { isConnected: true };
  const foundRef = { current: null };

  const CLF_DOM = {
    composerAuthoredText: () => '',
    hasComposerAttachments: () => false,
    turnIdOf: (node) => node?.turnId ?? 'dom-turn-w09',
    messages: () => [{ role: 'assistant', id: 'a-w09-1' }],
    insertPrompt: (text) => {
      insertedPrompts.push(text);
      return true;
    },
    captureComposerDraft: () => ({
      current: () => true,
      clear: async () => undefined,
      dispose: () => undefined
    }),
    send: async () => {
      sendCalls += 1;
      return true;
    }
  };

  const ctx = {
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
    btoa: globalThis.btoa,
    crypto: globalThis.crypto,
    GEMINI_MCP_MAX_CALLS: 16,
    GEMINI_MCP_PARALLEL_READ_LIMIT: 4,
    GEMINI_MCP_RESULT_LIMIT: 24_000,
    GEMINI_MCP_INLINE_SOFT_LIMIT: 10_000,
    GEMINI_MCP_FALLBACK_INLINE_LIMIT: 9_500,
    GEMINI_MCP_ATTACHMENT_MAX_BYTES: 1024 * 1024,
    GEMINI_MCP_PURE_READ_CORE_TOOLS: new Set([
      'read',
      'view_image',
      'find',
      'read_session_document',
      'inspect_session_document'
    ]),
    geminiTxtUploadDisabledConversations: new Set(),
    GEMINI_TXT_UPLOAD_DISABLED_MAX: 64,
    agent: null,
    geminiMcpRole: 'prime',
    agentCommandId: '0123456789abcdef',
    geminiNativeMcpTurn: null,
    geminiMcpArmState: 'armed',
    CLF_DOM,
    geminiMcpActor: () => true,
    geminiMcpConversationCurrent: () => true,
    geminiMcpAssistantCurrent: () => true,
    geminiMcpStaleBusyFinishReady: () => false,
    geminiNativeFinalCandidate: () => foundRef.current,
    describeGeminiMcpOwnerBlocked: () => 'ok',
    loadGeminiMcpTools: async () => [
      { surface: 'core', name: 'read' },
      { surface: 'core', name: 'edit' },
      { surface: 'core', name: 'agents' }
    ],
    reportGeminiMcpDiag: () => undefined,
    emit: (ev) => emitted.push(ev),
    sendText: (value) => String(value || '').trim(),
    maybeReassertGeminiModelBeforeSend: async () => undefined,
    refreshGeminiRequestedModelFromReply: () => undefined,
    archivedGeminiMcpResult: async () => null,
    boundedGeminiMcpResult: (outputs) => JSON.stringify(outputs),
    attachedGeminiMcpResultEnvelope: () => null,
    armGeminiMcpAfterAcceptedResultSend: () => true,
    ask: async (msg) => {
      asked.push(msg);
      return askImpl(msg);
    }
  };

  vm.runInNewContext(
    `${helpersSrc}\n${replyHelpersSrc}\n${failureHelperSrc}\n${dispatchSrc}\nglobalThis.dispatchGeminiMcpBlocks = dispatchGeminiMcpBlocks;`,
    ctx
  );

  const runDispatch = async (blocks) => {
    const proof = { conversationId: 'a709000000000001', commandId: '0123456789abcdef', resultTurn: 1 };
    ctx.geminiNativeMcpTurn = proof;
    const found = {
      user: { node: userNode },
      candidate: { node: candidateNode, turnId: 'turn-w09-1', text: 'assistant text' },
      signature: `sig-w09-${blocks.length}`,
      blocks
    };
    foundRef.current = found;
    const owner = { conversationId: proof.conversationId, epoch: 1, messageId: 'a-w09-1' };
    return ctx.dispatchGeminiMcpBlocks(proof, owner, found);
  };

  return { runDispatch, asked, emitted, insertedPrompts, getSendCalls: () => sendCalls };
}

// ---------------------------------------------------------------------------
// Production Module Esbuild Bundler with FS/Fsync Instrumentation & Metafile
// ---------------------------------------------------------------------------

function freshFsCounters() {
  return {
    logicalCommits: 0,
    syncedLogicalCommits: 0,
    unsyncedLogicalCommits: 0,
    open: 0,
    fsync: 0,
    fsyncMs: 0,
    durableWriteTotalMs: 0,
    fileWrites: 0,
    syncedFileWrites: 0,
    fsyncedWriteFiles: 0,
    unSyncedWriteFiles: 0,
    writeFile: 0,
    writeBytes: 0,
    readFile: 0,
    readBytes: 0,
    rename: 0,
    byFile: {},
    byState: {}
  };
}

function cloneFsCounters(raw) {
  const src = raw || freshFsCounters();
  const byFile = {};
  for (const [k, v] of Object.entries(src.byFile || {})) {
    byFile[k] = {
      opens: v.opens || 0,
      fileWrites: v.fileWrites || 0,
      syncedFileWrites: v.syncedFileWrites || 0,
      unsyncedFileWrites: v.unsyncedFileWrites || 0,
      fsyncs: v.fsyncs || 0,
      renames: v.renames || 0,
      writeBytes: v.writeBytes || 0,
      fsyncMs: roundNum(v.fsyncMs || 0, 3)
    };
  }
  const byState = {};
  for (const [k, v] of Object.entries(src.byState || {})) {
    byState[k] = {
      logicalCommits: v.logicalCommits || 0,
      syncedLogicalCommits: v.syncedLogicalCommits || 0,
      unsyncedLogicalCommits: v.unsyncedLogicalCommits || 0
    };
  }
  return {
    logicalCommits: src.logicalCommits || 0,
    syncedLogicalCommits: src.syncedLogicalCommits || 0,
    unsyncedLogicalCommits: src.unsyncedLogicalCommits || 0,
    open: src.open || 0,
    fsync: src.fsync || 0,
    fsyncMs: roundNum(src.fsyncMs || 0, 3),
    durableWriteTotalMs: roundNum(src.durableWriteTotalMs || 0, 3),
    fileWrites: src.fileWrites || 0,
    syncedFileWrites: src.syncedFileWrites || 0,
    fsyncedWriteFiles: src.fsyncedWriteFiles || 0,
    unSyncedWriteFiles: src.unSyncedWriteFiles || 0,
    writeFile: src.writeFile || 0,
    writeBytes: src.writeBytes || 0,
    readFile: src.readFile || 0,
    readBytes: src.readBytes || 0,
    rename: src.rename || 0,
    byFile,
    byState
  };
}

function diffFsCounters(afterRaw, beforeRaw) {
  const after = cloneFsCounters(afterRaw);
  const before = cloneFsCounters(beforeRaw);
  const byFile = {};
  const allFiles = new Set([...Object.keys(after.byFile), ...Object.keys(before.byFile)]);
  for (const name of allFiles) {
    const a = after.byFile[name] || {};
    const b = before.byFile[name] || {};
    const entry = {
      opens: Math.max(0, (a.opens || 0) - (b.opens || 0)),
      fileWrites: Math.max(0, (a.fileWrites || 0) - (b.fileWrites || 0)),
      syncedFileWrites: Math.max(0, (a.syncedFileWrites || 0) - (b.syncedFileWrites || 0)),
      unsyncedFileWrites: Math.max(0, (a.unsyncedFileWrites || 0) - (b.unsyncedFileWrites || 0)),
      fsyncs: Math.max(0, (a.fsyncs || 0) - (b.fsyncs || 0)),
      renames: Math.max(0, (a.renames || 0) - (b.renames || 0)),
      writeBytes: Math.max(0, (a.writeBytes || 0) - (b.writeBytes || 0)),
      fsyncMs: roundNum(Math.max(0, (a.fsyncMs || 0) - (b.fsyncMs || 0)), 3)
    };
    if (entry.opens || entry.fileWrites || entry.fsyncs || entry.renames || entry.writeBytes) {
      byFile[name] = entry;
    }
  }
  const byState = {};
  const allStates = new Set([...Object.keys(after.byState), ...Object.keys(before.byState)]);
  for (const name of allStates) {
    const a = after.byState[name] || {};
    const b = before.byState[name] || {};
    const entry = {
      logicalCommits: Math.max(0, (a.logicalCommits || 0) - (b.logicalCommits || 0)),
      syncedLogicalCommits: Math.max(0, (a.syncedLogicalCommits || 0) - (b.syncedLogicalCommits || 0)),
      unsyncedLogicalCommits: Math.max(0, (a.unsyncedLogicalCommits || 0) - (b.unsyncedLogicalCommits || 0))
    };
    if (entry.logicalCommits) byState[name] = entry;
  }
  return {
    logicalCommits: Math.max(0, after.logicalCommits - before.logicalCommits),
    syncedLogicalCommits: Math.max(0, after.syncedLogicalCommits - before.syncedLogicalCommits),
    unsyncedLogicalCommits: Math.max(0, after.unsyncedLogicalCommits - before.unsyncedLogicalCommits),
    open: Math.max(0, after.open - before.open),
    fsync: Math.max(0, after.fsync - before.fsync),
    fsyncMs: roundNum(Math.max(0, after.fsyncMs - before.fsyncMs), 3),
    durableWriteTotalMs: roundNum(Math.max(0, after.durableWriteTotalMs - before.durableWriteTotalMs), 3),
    fileWrites: Math.max(0, after.fileWrites - before.fileWrites),
    syncedFileWrites: Math.max(0, after.syncedFileWrites - before.syncedFileWrites),
    fsyncedWriteFiles: Math.max(0, after.fsyncedWriteFiles - before.fsyncedWriteFiles),
    unSyncedWriteFiles: Math.max(0, after.unSyncedWriteFiles - before.unSyncedWriteFiles),
    writeFile: Math.max(0, after.writeFile - before.writeFile),
    writeBytes: Math.max(0, after.writeBytes - before.writeBytes),
    readFile: Math.max(0, after.readFile - before.readFile),
    readBytes: Math.max(0, after.readBytes - before.readBytes),
    rename: Math.max(0, after.rename - before.rename),
    byFile,
    byState
  };
}

async function buildProductionBundle(bundleCacheDir) {
  const virtualEntry = [
    `export * as versionMod from './src/main/version.ts';`,
    `export * as configMod from './src/main/config.ts';`,
    `export * as secretsMod from './src/main/secrets.ts';`,
    `export * as durableMod from './src/main/durable.ts';`,
    `export * as admissionFenceMod from './src/main/admission-fence.ts';`,
    `export * as storeMod from './src/main/session/store.ts';`,
    `export * as inputMod from './src/main/session/input.ts';`,
    `export * as recorderMod from './src/main/session/recorder.ts';`,
    `export * as blockedChatsMod from './src/main/session/blocked-chats.ts';`,
    `export * as continuationMod from './src/main/session/continuation.ts';`,
    `export * as correlationMod from './src/main/session/correlation.ts';`,
    `export * as localIntelligenceMod from './src/main/session/local-intelligence.ts';`,
    `export * as telemetryObserverMod from './src/main/session/telemetry-observer.ts';`,
    `export * as goalMod from './src/main/goal.ts';`,
    `export * as agentsMod from './src/main/agents.ts';`,
    `export * as approvalWaitMod from './src/main/approval-wait.ts';`,
    `export * as barriersMod from './src/main/mcp-bridge-barriers.ts';`,
    `export * as errorEvidenceMod from './src/main/mcp/error-evidence.ts';`,
    `export * as outlineMod from './src/main/mcp/outline.ts';`,
    `export * as codeModeMod from './src/main/mcp/code-mode-runtime.ts';`,
    `export * as callContextMod from './src/main/mcp/call-context.ts';`,
    `export * as mcpServerMod from './src/main/mcp/server.ts';`,
    `export * as bridgeEndpointMod from './src/main/mcp/bridge-endpoint.ts';`,
    `export * as geminiOwnerMod from './src/main/gemini-main-browser-owner.ts';`,
    `export * as bridgeMod from './src/main/bridge.ts';`,
    `export { CAPABILITIES, DEFAULT_CAPABILITIES } from './src/shared/types.ts';`
  ].join('\n');

  const outFile = path.join(bundleCacheDir, 'tcase-bplus-prod.mjs');

  const shims = {
    name: 'tcase-bplus-bench-shims',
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
          export const net = { fetch: (...a) => globalThis.fetch(...a) };
          export default { app, safeStorage, clipboard, desktopCapturer, screen, BrowserWindow, ipcMain, powerMonitor, nativeTheme, powerSaveBlocker, shell, dialog, session, nativeImage, net };
        `,
        loader: 'js'
      }));

      b.onResolve({ filter: /browser-startup\.js$/ }, () => ({ path: 'browser-startup', namespace: 'shim' }));
      b.onLoad({ filter: /^browser-startup$/, namespace: 'shim' }, () => ({
        contents: `export const wakeBrowserUrl = async () => true; export const resetBrowserStartupForTests = () => {};`,
        loader: 'js'
      }));

      // Empirical logical-commit instrumentation around real src/main/durable.ts::writeDurableNow.
      const DURABLE_TS_PATH = path.normalize(path.join(REPO_ROOT, 'src', 'main', 'durable.ts'));
      b.onResolve({ filter: /durable\.(js|ts)$/ }, (args) => {
        if (args.namespace === 'durable-wrap') return null;
        const baseDir = args.resolveDir || REPO_ROOT;
        const candidate = path.normalize(path.resolve(baseDir, args.path.replace(/\.js$/, '.ts')));
        const cmpCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
        const cmpTarget = process.platform === 'win32' ? DURABLE_TS_PATH.toLowerCase() : DURABLE_TS_PATH;
        if (cmpCand === cmpTarget) {
          return { path: DURABLE_TS_PATH, namespace: 'durable-wrap' };
        }
        return null;
      });
      b.onLoad({ filter: /.*/, namespace: 'durable-wrap' }, () => ({
        resolveDir: REPO_ROOT,
        contents: `
          import * as actualDurable from './src/main/durable.ts';
          export * from './src/main/durable.ts';
          export async function writeDurableNow(name, value, options = {}) {
            const res = await actualDurable.writeDurableNow(name, value, options);
            const c = globalThis.__GF_FS_COUNTERS__;
            if (c) {
              c.logicalCommits = (c.logicalCommits || 0) + 1;
              if (options && options.sync === true) {
                c.syncedLogicalCommits = (c.syncedLogicalCommits || 0) + 1;
              } else {
                c.unsyncedLogicalCommits = (c.unsyncedLogicalCommits || 0) + 1;
              }
              if (!c.byState) c.byState = {};
              if (!c.byState[name]) {
                c.byState[name] = { logicalCommits: 0, syncedLogicalCommits: 0, unsyncedLogicalCommits: 0 };
              }
              c.byState[name].logicalCommits += 1;
              if (options && options.sync === true) c.byState[name].syncedLogicalCommits += 1;
              else c.byState[name].unsyncedLogicalCommits += 1;
            }
            return res;
          }
        `,
        loader: 'js'
      }));

      b.onResolve({ filter: /^node:fs$/ }, (args) => {
        if (args.namespace === 'fs-mod-wrap' || args.namespace === 'fs-wrap') {
          return { path: 'node:fs', external: true };
        }
        return { path: 'fs-mod-wrap', namespace: 'fs-mod-wrap' };
      });
      b.onLoad({ filter: /^fs-mod-wrap$/, namespace: 'fs-mod-wrap' }, () => ({
        contents: `
          import * as actualFs from 'node:fs';
          import * as wrappedPromises from 'node:fs/promises';
          export * from 'node:fs';
          export const promises = wrappedPromises;
          export default { ...actualFs, promises: wrappedPromises };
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
          import nodePath from 'node:path';
          import { performance } from 'node:perf_hooks';
          function inc(key, n = 1) {
            const c = globalThis.__GF_FS_COUNTERS__;
            if (c) c[key] = (c[key] || 0) + n;
          }
          function canonicalTargetName(p) {
            const base = nodePath.basename(String(p || ''));
            return base
              .replace(/\\.\\d+\\.[0-9a-f-]+\\.tmp$/i, '')
              .replace(/\\.tmp$/i, '') || 'unknown';
          }
          function incFile(p, key, n = 1) {
            const c = globalThis.__GF_FS_COUNTERS__;
            if (!c) return;
            if (!c.byFile) c.byFile = {};
            const name = canonicalTargetName(p);
            if (!c.byFile[name]) {
              c.byFile[name] = {
                opens: 0,
                fileWrites: 0,
                syncedFileWrites: 0,
                unsyncedFileWrites: 0,
                fsyncs: 0,
                renames: 0,
                writeBytes: 0,
                fsyncMs: 0
              };
            }
            c.byFile[name][key] = (c.byFile[name][key] || 0) + n;
          }
          function byteLen(data) {
            if (typeof data === 'string') return Buffer.byteLength(data);
            if (data && typeof data.byteLength === 'number') return data.byteLength;
            return 0;
          }
          export const open = async (p, ...args) => {
            const tOpen = performance.now();
            inc('open');
            incFile(p, 'opens', 1);
            const handle = await actual.open(p, ...args);
            const openMs = performance.now() - tOpen;
            let pendingWriteFiles = 0;
            let writeAccumMs = openMs;
            const origSync = handle.sync.bind(handle);
            const origClose = handle.close.bind(handle);
            const origWriteFile = handle.writeFile.bind(handle);
            const origWrite = handle.write.bind(handle);
            const origRead = handle.read.bind(handle);
            const origReadFile = handle.readFile.bind(handle);
            handle.sync = async (...a) => {
              const t0 = performance.now();
              const res = await origSync(...a);
              const dt = performance.now() - t0;
              inc('fsync', 1);
              inc('fsyncMs', dt);
              incFile(p, 'fsyncs', 1);
              incFile(p, 'fsyncMs', dt);
              if (pendingWriteFiles > 0) {
                inc('fsyncedWriteFiles', pendingWriteFiles);
                inc('durableWriteTotalMs', writeAccumMs + dt);
                pendingWriteFiles = 0;
                writeAccumMs = 0;
              }
              return res;
            };
            handle.writeFile = async (data, ...a) => {
              const t0 = performance.now();
              const bytes = byteLen(data);
              inc('fileWrites', 1);
              inc('syncedFileWrites', 1);
              inc('writeBytes', bytes);
              incFile(p, 'fileWrites', 1);
              incFile(p, 'syncedFileWrites', 1);
              incFile(p, 'writeBytes', bytes);
              pendingWriteFiles += 1;
              const res = await origWriteFile(data, ...a);
              writeAccumMs += performance.now() - t0;
              return res;
            };
            handle.write = async (...a) => {
              const t0 = performance.now();
              const res = await origWrite(...a);
              const bytes = res && typeof res.bytesWritten === 'number' ? res.bytesWritten : 0;
              inc('fileWrites', 1);
              inc('syncedFileWrites', 1);
              inc('writeBytes', bytes);
              incFile(p, 'fileWrites', 1);
              incFile(p, 'syncedFileWrites', 1);
              incFile(p, 'writeBytes', bytes);
              pendingWriteFiles += 1;
              writeAccumMs += performance.now() - t0;
              return res;
            };
            handle.read = async (...a) => {
              const res = await origRead(...a);
              const n = typeof res === 'number' ? res : (res && typeof res.bytesRead === 'number' ? res.bytesRead : 0);
              inc('readBytes', n);
              return res;
            };
            handle.readFile = async (...a) => {
              inc('readFile');
              const res = await origReadFile(...a);
              inc('readBytes', byteLen(res));
              return res;
            };
            handle.close = async (...a) => origClose(...a);
            return handle;
          };
          export const writeFile = async (p, data, ...rest) => {
            const bytes = byteLen(data);
            inc('writeFile');
            inc('fileWrites', 1);
            inc('writeBytes', bytes);
            inc('unSyncedWriteFiles');
            incFile(p, 'fileWrites', 1);
            incFile(p, 'unsyncedFileWrites', 1);
            incFile(p, 'writeBytes', bytes);
            return actual.writeFile(p, data, ...rest);
          };
          export const readFile = async (p, ...rest) => {
            inc('readFile');
            const res = await actual.readFile(p, ...rest);
            inc('readBytes', byteLen(res));
            return res;
          };
          export const rename = async (...args) => {
            const t0 = performance.now();
            inc('rename');
            incFile(args[1] || args[0], 'renames', 1);
            const res = await actual.rename(...args);
            const dt = performance.now() - t0;
            const c = globalThis.__GF_FS_COUNTERS__;
            if (c && c.fsync > 0) c.durableWriteTotalMs = (c.durableWriteTotalMs || 0) + dt;
            return res;
          };
          export const appendFile = actual.appendFile;
          export const link = actual.link;
          export const lstat = actual.lstat;
          export const stat = actual.stat;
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
          export default { ...actual, open, writeFile, readFile, rename };
        `,
        loader: 'js'
      }));
    }
  };

  const result = await esbuild({
    absWorkingDir: REPO_ROOT,
    stdin: { contents: virtualEntry, resolveDir: REPO_ROOT, loader: 'ts' },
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

  const inputKeys = Object.keys(result.metafile?.inputs || {}).sort();
  const manifestLines = [];
  for (const key of inputKeys) {
    if (key.includes(':') || key.startsWith('<')) continue;
    const full = path.resolve(REPO_ROOT, key);
    if (!existsSync(full)) continue;
    const buf = readFileSync(full);
    manifestLines.push(`${key}:${buf.length}:${sha256Buffer(buf)}`);
  }

  const mods = await import(pathToFileURL(outFile).href);
  return {
    mods,
    metafileInputCount: manifestLines.length,
    metafileInputsSha256: sha256String(manifestLines.join('\n'))
  };
}

// ---------------------------------------------------------------------------
// HTTP & Isolated Runtime Helpers
// ---------------------------------------------------------------------------

function httpJson(urlStr, method, body, headers = {}) {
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
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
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

function measureLedgerDiskBytes(userDataDir) {
  const stateDir = path.join(userDataDir, 'state');
  const files = [
    'mcp-bridge-calls.json',
    'mcp-bridge-barriers.json',
    'goal-send-intents.json',
    'tcase-observation-telemetry.json',
    'swarm.json',
    'retired-workers.json',
    'admission-fence.json'
  ];
  let total = 0;
  for (const f of files) {
    const full = path.join(stateDir, f);
    if (existsSync(full)) {
      try {
        total += statSync(full).size;
      } catch {
        // ignore transient rename
      }
    }
  }
  return total;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate, timeoutMs = 4000, pollMs = 2) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    const val = predicate();
    if (val) return { matched: true, elapsedMs: performance.now() - t0, value: val };
    await delay(pollMs);
  }
  return { matched: false, elapsedMs: performance.now() - t0, value: null };
}

async function setupIsolatedRuntime(mods, prefix, options = {}) {
  const {
    configMod,
    secretsMod,
    durableMod,
    admissionFenceMod,
    storeMod,
    inputMod,
    recorderMod,
    blockedChatsMod,
    continuationMod,
    correlationMod,
    localIntelligenceMod,
    telemetryObserverMod,
    goalMod,
    agentsMod,
    approvalWaitMod,
    barriersMod,
    callContextMod,
    mcpServerMod,
    bridgeEndpointMod,
    geminiOwnerMod,
    bridgeMod,
    versionMod,
    CAPABILITIES
  } = mods;

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const workspaceDir = path.join(dir, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
  globalThis.__GF_BENCH_DIR__ = dir;
  globalThis.__GF_ARM_ROOT__ = REPO_ROOT;

  // Bind bridge exclusively to ephemeral port 0 so live GemForge/CoS instances are never touched.
  bridgeMod.DEFAULT_PORTS.splice(0, bridgeMod.DEFAULT_PORTS.length, 0);

  configMod.initConfigPath(dir);
  secretsMod.initSecretsPath(dir);
  durableMod.initDurableStore(dir);
  storeMod.initSessionStore(dir);

  admissionFenceMod.resetAdmissionFenceForTests();
  goalMod.resetGoalStateForTests();
  barriersMod.setBarrierHostHooks(null);
  barriersMod.resetBarriersForTests();
  agentsMod.resetAgentsForTests();
  approvalWaitMod.resetApprovalWaits();
  telemetryObserverMod.resetTelemetryObserverForTests();
  localIntelligenceMod.clearConversationReadLedger();
  callContextMod.resetReleasedCallsForTests();
  blockedChatsMod.resetBlockedChatsForTests();
  recorderMod.resetRecorderForTests();
  continuationMod.resetContinuationsForTests();
  correlationMod.resetCorrelationRegistryForTests();
  inputMod.resetInputForTests();
  inputMod.configureInputDelivery({ applyAutomation: async () => undefined, changed: () => undefined });
  // Gate FP-F2: Production-equivalent `{ sync: true }` persistence matching `src/main/index.ts:918,924`!
  // (`options.swarmSync === false` is used ONLY inside the paired Layer B8 sync-vs-nonsync tradeoff benchmark.)
  const swarmSync = options.swarmSync !== false;
  agentsMod.onSwarmPersistNow((snapshot) =>
    durableMod.writeDurableNow('swarm', snapshot, swarmSync ? { sync: true } : {})
  );
  agentsMod.onRetiredWorkersPersistNow((snapshot) =>
    durableMod.writeDurableNow('retired-workers', snapshot, swarmSync ? { sync: true } : {})
  );

  const allCaps = Object.fromEntries(CAPABILITIES.map((c) => [c, true]));
  const baseCfg = configMod.defaultConfig();
  await configMod.saveConfig({
    ...baseCfg,
    readOnly: false,
    roots: [{ name: 'workspace', path: workspaceDir }],
    capabilities: allCaps,
    sessions: { ...baseCfg.sessions, record: true },
    ui: { ...baseCfg.ui, autoContinue: false, newChatProvider: 'gemini', geminiCodeMode: true },
    multiAgent: {
      ...baseCfg.multiAgent,
      enabled: true,
      maxWorkers: 6,
      allowUnattributedCalls: false,
      autoWorktrees: false,
      recoverAgentTabs: true
    }
  });

  let mcpEndpoint = null;
  let baseUrl = null;
  let bridgeToken = null;
  let slotA = null;
  let slotB = null;

  const enrollSlot = async (slotId, tier = 'pro', select = true) => {
    const profileMeta =
      tier === 'ultra'
        ? { directory: 'gemini-ultra-chrome-profile', marker: '.cos-gemini-ultra-profile.json', owner: 'cos-gemini-ultra-v1' }
        : { directory: 'gemini-staging-chrome-profile', marker: '.cos-staging-profile.json', owner: 'cos-gemini-smoke-v1' };
    const profileDir = path.join(dir, slotId, profileMeta.directory);
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, profileMeta.marker),
      JSON.stringify({ owner: profileMeta.owner, profile: profileDir }),
      'utf8'
    );
    const browserId = crypto.randomUUID().replace(/-/g, '');
    const port = bridgeMod.bridgePort() || 28765;
    const proof = geminiOwnerMod.mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: port,
      tier,
      slotId,
      label: `${tier.toUpperCase()} (${slotId})`
    });
    if (select) geminiOwnerMod.mainGeminiBrowserOwner.selectSlot(slotId);
    const slotGeneration = geminiOwnerMod.mainGeminiBrowserOwner.slotGeneration(slotId);
    return { slotId, browserId, proof, port, tier, profileDir, slotGeneration };
  };

  const makeHeaders = (slot, protocol = versionMod.BRIDGE_PROTOCOL, tokenOverride = bridgeToken) => ({
    origin: EXTENSION_ORIGIN,
    'x-extension-host': 'browser',
    'x-extension-version': versionMod.APP_VERSION,
    'x-extension-protocol': String(protocol),
    'x-extension-browser': slot.browserId,
    ...(tokenOverride ? { authorization: `Bearer ${tokenOverride}` } : {}),
    ...(slot.proof ? { 'x-extension-gemini-proof': slot.proof } : {})
  });

  if (options.withBridge) {
    geminiOwnerMod.mainGeminiBrowserOwner.revoke();
    bridgeMod.resetBridgeForTests();
    bridgeMod.setBrowserOpener(async () => undefined);
    const port = await bridgeMod.startBridge();
    baseUrl = `http://127.0.0.1:${port}`;
    slotA = await enrollSlot(SLOT_ALPHA, 'pro', true);
    if (options.withSecondSlot) {
      slotB = await enrollSlot(SLOT_BETA, 'pro', false);
    }
    const hello = await httpJson(`${baseUrl}/hello`, 'GET', undefined, makeHeaders(slotA, versionMod.BRIDGE_PROTOCOL, null));
    const pairRes = await httpJson(
      `${baseUrl}/pair`,
      'POST',
      { nonce: hello.body?.pairNonce },
      makeHeaders(slotA, versionMod.BRIDGE_PROTOCOL, null)
    );
    bridgeToken = pairRes.body.token;
  }

  if (options.withMcp) {
    const cfg = configMod.getConfig();
    const ctx = {
      roots: [{ name: 'workspace', path: workspaceDir }],
      caps: cfg.capabilities,
      readOnly: false,
      sessionTools: true,
      agentTools: true
    };
    mcpEndpoint = await mcpServerMod.startMcpServer(() => ctx);
    bridgeEndpointMod.publishBridgeMcpEndpoint(mcpEndpoint.urls);
  }

  const establishGeminiPrime = async (convIdOverride = null, slot = slotA, tab = 41) => {
    const convId = convIdOverride || crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const inputId = crypto.randomUUID();
    const claimSource = { tab, documentId: `doc-${convId}`, navigationEpoch: 0 };
    const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
    await inputMod.enqueueInput({
      id: inputId,
      sessionId: null,
      provider: 'gemini',
      text: 'Execute benchmark Prime turn',
      mode: 'auto',
      dueAt: Date.now(),
      model: null,
      reasoningEffort: null
    });
    const headers = makeHeaders(slot);
    await httpJson(
      `${baseUrl}/input/claim`,
      'POST',
      { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: claimSource },
      headers
    );
    await httpJson(
      `${baseUrl}/input/claim`,
      'POST',
      { id: inputId, owner, conversationId: null, authorize: true },
      headers
    );
    const ackSource = { ...claimSource, navigationEpoch: 1 };
    const ackRes = await httpJson(
      `${baseUrl}/input/ack`,
      'POST',
      {
        id: inputId,
        owner,
        conversationId: convId,
        messageId: `u-prime-${inputId.slice(0, 8)}`,
        provider: 'gemini',
        source: ackSource
      },
      headers
    );
    if (ackRes.status !== 200) {
      throw new Error(`establishGeminiPrime failed: HTTP ${ackRes.status} ${ackRes.text}`);
    }
    const session = await storeMod.findSessionByConversation(convId, { requireUnique: true });
    return {
      conversationId: convId,
      sessionId: session?.id ?? null,
      agentCommandId: inputId,
      source: ackSource,
      slot,
      headers
    };
  };

  const teardown = async () => {
    if (mcpEndpoint) {
      await mcpEndpoint.stop({ forceAfterMs: 250 }).catch(() => undefined);
      mcpEndpoint = null;
    }
    bridgeEndpointMod.publishBridgeMcpEndpoint(null);
    if (baseUrl) {
      await bridgeMod.shutdownBridge().catch(() => undefined);
      bridgeMod.resetBridgeForTests();
      baseUrl = null;
    }
    admissionFenceMod.resetAdmissionFenceForTests();
    goalMod.resetGoalStateForTests();
    geminiOwnerMod.mainGeminiBrowserOwner.revoke();
    barriersMod.setBarrierHostHooks(null);
    barriersMod.resetBarriersForTests();
    agentsMod.onSwarmPersistNow(null);
    agentsMod.onRetiredWorkersPersistNow(null);
    agentsMod.resetAgentsForTests();
    approvalWaitMod.resetApprovalWaits();
    telemetryObserverMod.resetTelemetryObserverForTests();
    localIntelligenceMod.clearConversationReadLedger();
    callContextMod.resetReleasedCallsForTests();
    blockedChatsMod.resetBlockedChatsForTests();
    recorderMod.resetRecorderForTests();
    continuationMod.resetContinuationsForTests();
    correlationMod.resetCorrelationRegistryForTests();
    inputMod.resetInputForTests();
    await mods.codeModeMod.disposeCodeModePool().catch(() => undefined);
    await durableMod.flushDurable().catch(() => undefined);
    await storeMod.flushSessions().catch(() => undefined);
    storeMod.resetSessionStoreForTests();
    durableMod.resetDurableForTests();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };

  const restartBridgeOnSamePort = async () => {
    if (!slotA) return;
    await durableMod.flushDurable().catch(() => undefined);
    const savedSlotSnap = geminiOwnerMod.mainGeminiBrowserOwner.protectedSnapshot(slotA.slotId);
    const savedActiveSnap = geminiOwnerMod.mainGeminiBrowserOwner.activeSlotsSnapshot();
    await bridgeMod.shutdownBridge().catch(() => undefined);
    bridgeMod.resetBridgeForTests();
    barriersMod.resetBarriersForTests();
    geminiOwnerMod.mainGeminiBrowserOwner.revoke();
    const ownerInternals = geminiOwnerMod.mainGeminiBrowserOwner;
    ownerInternals.slotGenerations?.clear?.();
    geminiOwnerMod.mainGeminiBrowserOwner.restoreProtectedSnapshot(slotA.slotId, savedSlotSnap);
    geminiOwnerMod.mainGeminiBrowserOwner.restoreActiveSlots(savedActiveSnap);
    bridgeMod.setBrowserOpener(async () => undefined);
    const prevBridgePorts = process.env.CLF_BRIDGE_PORTS;
    process.env.CLF_BRIDGE_PORTS = String(slotA.port);
    let restartedPort;
    try {
      restartedPort = await bridgeMod.startBridge();
    } finally {
      if (prevBridgePorts === undefined) delete process.env.CLF_BRIDGE_PORTS;
      else process.env.CLF_BRIDGE_PORTS = prevBridgePorts;
    }
    baseUrl = `http://127.0.0.1:${restartedPort}`;
    const hello = await httpJson(`${baseUrl}/hello`, 'GET', undefined, makeHeaders(slotA, versionMod.BRIDGE_PROTOCOL, null));
    const pairRes = await httpJson(
      `${baseUrl}/pair`,
      'POST',
      { nonce: hello.body?.pairNonce },
      makeHeaders(slotA, versionMod.BRIDGE_PROTOCOL, null)
    );
    bridgeToken = pairRes.body.token;
    return { baseUrl, headers: makeHeaders(slotA, versionMod.BRIDGE_PROTOCOL, bridgeToken) };
  };

  return {
    dir,
    workspaceDir,
    swarmSync,
    barriersMod,
    get baseUrl() { return baseUrl; },
    get bridgeToken() { return bridgeToken; },
    slotA,
    slotB,
    enrollSlot,
    makeHeaders,
    establishGeminiPrime,
    restartBridgeOnSamePort,
    teardown
  };
}

// Helper: execute one measured run with real Event Loop Delay, Heap/RSS, CPU, Fsync & Cleanup checks
async function measureSingleRun(mods, userDataDirGetter, fn) {
  globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
  const eld = monitorEventLoopDelay({ resolution: 1 });
  eld.enable();
  const memBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const ledgerBefore = userDataDirGetter() ? measureLedgerDiskBytes(userDataDirGetter()) : 0;
  const t0 = performance.now();

  let out;
  try {
    out = await fn();
  } finally {
    eld.disable();
  }

  const wallMs = performance.now() - t0;
  const cpuDelta = process.cpuUsage(cpuBefore);
  const memAfter = process.memoryUsage();
  const ledgerAfter = userDataDirGetter() ? measureLedgerDiskBytes(userDataDirGetter()) : 0;
  const fsCounters = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);

  const eldMean = Number.isFinite(eld.mean) ? eld.mean / 1e6 : 0;
  const eldP95 = Number.isFinite(eld.percentile(95)) ? eld.percentile(95) / 1e6 : 0;
  const eldMax = Number.isFinite(eld.max) ? eld.max / 1e6 : 0;

  return {
    ...out,
    simulatedPromptBytes: out.contextPayloadBytes ?? 0,
    wallMs: roundNum(wallMs, 3),
    cpuUserMs: roundNum(cpuDelta.user / 1000, 3),
    cpuSystemMs: roundNum(cpuDelta.system / 1000, 3),
    eventLoopDelayMeanMs: roundNum(eldMean, 3),
    eventLoopDelayP95Ms: roundNum(eldP95, 3),
    eventLoopDelayMaxMs: roundNum(eldMax, 3),
    heapDeltaKb: roundNum((memAfter.heapUsed - memBefore.heapUsed) / 1024, 2),
    rssDeltaKb: roundNum((memAfter.rss - memBefore.rss) / 1024, 2),
    heapUsedAfterKb: roundNum(memAfter.heapUsed / 1024, 2),
    rssAfterKb: roundNum(memAfter.rss / 1024, 2),
    durableWriteCostMs: roundNum(fsCounters.durableWriteTotalMs || fsCounters.fsyncMs || 0, 3),
    logicalCommits: fsCounters.logicalCommits || 0,
    syncedLogicalCommits: fsCounters.syncedLogicalCommits || 0,
    unsyncedLogicalCommits: fsCounters.unsyncedLogicalCommits || 0,
    fileWrites: fsCounters.fileWrites || 0,
    fileWriteCalls: fsCounters.fileWrites || 0,
    fsyncCalls: fsCounters.fsync || 0,
    fsyncMs: roundNum(fsCounters.fsyncMs || 0, 3),
    renameCalls: fsCounters.rename || 0,
    byState: fsCounters.byState || {},
    ledgerGrowthBytes: Math.max(0, ledgerAfter - ledgerBefore),
    ledgerFinalBytes: ledgerAfter
  };
}

// Helper: complete a worker via real durable Fence-Then-Drain closure (P0-3)
async function finishWorkerWithFence(agentsMod, workerConv, reportText) {
  const fenced = agentsMod.fenceWorkerGenerationAdmission(workerConv);
  const admitBlockedWhileClosing = agentsMod.isWorkerGenerationAdmitting(workerConv) === false;
  const fin = agentsMod.finishWorkerConversation(workerConv, reportText);
  let closure = null;
  if (fenced && fin && fin.report && fin.info.finishReceiptId) {
    closure = await agentsMod.completeWorkerGenerationClosureDurable({
      conversationId: workerConv,
      assignmentSeq: fenced.assignmentSeq,
      inFlightAdmittedCount: 0,
      unknownOutcomeCount: 0,
      finishReceiptId: fin.info.finishReceiptId,
      reportId: fin.report.id
    });
  }
  return { fenced, admitBlockedWhileClosing, fin, closure };
}

// Helper: construct & verify Gate FP-B canonical barrier delivery payload matching server `formatCanonicalBarrierDeliveryText`
function resolveCanonicalBarrierDeliveryPayload(barriersMod, claimBody) {
  const priorOutputs = Array.isArray(claimBody?.priorOutputs) ? claimBody.priorOutputs : [];
  const callId = String(claimBody?.callId || '');
  const bodyText =
    typeof claimBody?.result?.content?.[0]?.text === 'string'
      ? claimBody.result.content[0].text
      : '';
  const computedCanonical = barriersMod.formatCanonicalBarrierDeliveryText(
    priorOutputs,
    callId,
    bodyText,
    'core',
    'agents'
  );
  const serverCanonical =
    typeof claimBody?.canonicalDeliveryText === 'string' && claimBody.canonicalDeliveryText.length > 0
      ? claimBody.canonicalDeliveryText
      : typeof claimBody?.result?.canonicalDeliveryText === 'string' && claimBody.result.canonicalDeliveryText.length > 0
        ? claimBody.result.canonicalDeliveryText
        : null;
  const payloadText = serverCanonical ?? computedCanonical;
  const computedSha256 = barriersMod.canonicalBarrierPayloadSha256(payloadText);
  const serverSha256 =
    typeof claimBody?.canonicalPayloadSha256 === 'string' && claimBody.canonicalPayloadSha256.length > 0
      ? claimBody.canonicalPayloadSha256
      : typeof claimBody?.result?.canonicalPayloadSha256 === 'string' && claimBody.result.canonicalPayloadSha256.length > 0
        ? claimBody.result.canonicalPayloadSha256
        : computedSha256;
  const resultRevision =
    typeof claimBody?.resultRevision === 'string' && claimBody.resultRevision.length > 0
      ? claimBody.resultRevision
      : typeof claimBody?.result?.resultRevision === 'string' && claimBody.result.resultRevision.length > 0
        ? claimBody.result.resultRevision
        : null;
  const canonicalTextMatches = serverCanonical === null || serverCanonical === computedCanonical;
  const shaMatches = computedSha256.toLowerCase() === serverSha256.toLowerCase();
  if (!canonicalTextMatches || !shaMatches) {
    throw new Error(
      `Gate FP-B canonical payload verification mismatch (textMatch=${canonicalTextMatches}, shaMatch=${shaMatches})`
    );
  }
  return {
    payloadText,
    canonicalPayloadSha256: serverSha256,
    resultRevision,
    canonicalVerified: true
  };
}

// Helper: drive complete extension delivery cycle for a result_ready barrier with strict R2.1 + Gate FP-B proofs
async function deliverBarrierEndToEnd(rt, prime, barrierId, priorRowAnchorId = 'anchor-prev-row-1', options = {}) {
  const claim = await httpJson(
    `${rt.baseUrl}/mcp-bridge/barrier/claim`,
    'POST',
    { barrierId, conversationId: prime.conversationId, source: prime.source },
    prime.headers
  );
  if (claim.status !== 200) {
    return { ok: false, step: 'claim', status: claim.status, body: claim.body };
  }
  const observedPriorAssistantId =
    options.observedPriorAssistantId !== undefined
      ? options.observedPriorAssistantId
      : (claim.body?.sourceAssistantTurn?.messageId ?? null);
  const deliveryAttemptId = `att-${crypto.randomUUID().slice(0, 10)}`;
  const canonical = resolveCanonicalBarrierDeliveryPayload(rt.barriersMod, claim.body);
  const payloadText = canonical.payloadText;
  const intent = await httpJson(
    `${rt.baseUrl}/mcp-bridge/barrier/delivery-intent`,
    'POST',
    {
      barrierId,
      conversationId: prime.conversationId,
      deliveryAttemptId,
      payloadText,
      deliveryMode: 'canonical',
      ...(canonical.resultRevision ? { resultRevision: canonical.resultRevision } : {}),
      expectedCanonicalPayloadSha256: canonical.canonicalPayloadSha256,
      source: prime.source,
      priorRowAnchorId,
      ...(observedPriorAssistantId ? { observedPriorAssistantId } : {})
    },
    prime.headers
  );
  if (intent.status !== 200 || !intent.body?.authorized) {
    return { ok: false, step: 'delivery_intent', status: intent.status, body: intent.body };
  }
  const ack = await httpJson(
    `${rt.baseUrl}/mcp-bridge/barrier/delivery-ack`,
    'POST',
    {
      barrierId,
      conversationId: prime.conversationId,
      deliveryAttemptId,
      ...(intent.body?.resultRevision || canonical.resultRevision
        ? { resultRevision: intent.body?.resultRevision || canonical.resultRevision }
        : {}),
      sent: true,
      clicked: true,
      ambiguousManualDuplicate: false,
      acceptedUserMessageId: `u-bar-ack-${deliveryAttemptId}`,
      source: prime.source,
      observedPayloadSha256: intent.body.payloadSha256,
      observedPriorUserRowId: priorRowAnchorId,
      ...(observedPriorAssistantId ? { observedPriorAssistantId } : {})
    },
    prime.headers
  );
  return {
    ok: ack.status === 200 && ack.body?.ok === true,
    step: 'delivery_ack',
    claim: claim.body,
    intent: intent.body,
    ack: ack.body,
    canonicalVerified: canonical.canonicalVerified,
    resultRevision: intent.body?.resultRevision ?? canonical.resultRevision,
    payloadBytes: Buffer.byteLength(payloadText, 'utf8')
  };
}

// ---------------------------------------------------------------------------
// Fixture Generators (Deterministic, Seeded)
// ---------------------------------------------------------------------------

function buildSingleFileTscFixture(fileRelPath = 'src/engine/worker-reconciler.ts') {
  const lines = [];
  for (let i = 1; i <= 125; i++) {
    lines.push(`export const METRIC_CONSTANT_${i} = ${i * 3}; // padding context line ${i}`);
  }
  // Lines 126..141: interface + enclosing function
  lines.push('export interface ReconcileInput {');
  lines.push('  workerId: string;');
  lines.push('  assignmentSeq: number;');
  lines.push('  inFlightCount: number;');
  lines.push('}');
  lines.push('');
  lines.push('export function reconcileWorkerState(input: ReconcileInput): number {'); // L132
  lines.push('  const normalizedSeq = Math.max(1, input.assignmentSeq);');
  lines.push('  const pendingWeight = input.inFlightCount * 10;');
  lines.push('  const label = `worker:${input.workerId}:${normalizedSeq}`;');
  lines.push('  if (pendingWeight > 0) {');
  lines.push('    return normalizedSeq + pendingWeight;');
  lines.push('  }');
  lines.push('  const expectedNumber: number = label; // <-- deliberate TS2322 at L139');
  lines.push('  return expectedNumber;');
  lines.push('}');
  for (let i = 142; i <= 220; i++) {
    lines.push(`export function helperPad_${i}(v: number): number { return v + ${i}; }`);
  }
  const source = lines.join('\n') + '\n';
  const tscNoise = Array.from({ length: 65 }, (_, i) => `[tsc] checked module_${i + 1}.ts (0 errors)`).join('\n');
  const tscOutput = [
    tscNoise,
    `${fileRelPath}(139,9): error TS2322: Type 'string' is not assignable to type 'number'.`,
    'Found 1 error in 1 file.'
  ].join('\n');
  return {
    fileRelPath,
    source,
    errorLine: 139,
    fnStartLine: 132,
    fnEndLine: 141,
    baselineReadStartLine: 125,
    baselineReadEndLine: 155,
    tscOutput
  };
}

function buildMultiFileCascadeFixture() {
  const files = [];
  const diagnostics = [];
  // 6 legitimate TS files (compact realistic functions + >80-line giant function in file 2) + 1 protected .env
  for (let f = 1; f <= 6; f++) {
    const rel = `src/mod/service_${f}.ts`;
    const lines = [];
    if (f === 2) {
      lines.push(`export function giantCascadeHandler_${f}(seed: number): number {`); // L1
      for (let k = 2; k <= 95; k++) {
        lines.push(`  const step_${k} = seed + ${k};`);
      }
      lines.push('  return step_95;');
      lines.push('}');
    } else {
      for (let b = 0; b < 4; b++) {
        lines.push(`export function op_${f}_${b}(x: number, y: number): number {`);
        for (let m = 1; m <= 9; m++) {
          lines.push(`  const local_${b}_${m} = x * ${m} + y;`);
        }
        lines.push(`  return local_${b}_9;`);
        lines.push('}');
        lines.push('');
      }
    }
    const content = lines.join('\n') + '\n';
    files.push({ rel, content });
  }

  // 20 diagnostics spread across all 6 files + 1 protected .env diagnostic!
  const errorMap = [
    ['src/mod/service_1.ts', [4, 17, 30, 43]],
    ['.env', [1]],
    ['src/mod/service_2.ts', [22, 65, 82]],
    ['src/mod/service_3.ts', [5, 18, 31, 44]],
    ['src/mod/service_4.ts', [6, 19, 32]],
    ['src/mod/service_5.ts', [7, 20, 33]],
    ['src/mod/service_6.ts', [8, 21, 34]]
  ];
  let errIdx = 1;
  for (const [rel, errLines] of errorMap) {
    for (const ln of errLines) {
      diagnostics.push(`${rel}(${ln},5): error TS2322: Cascade error #${errIdx++} at ${rel}:${ln}`);
    }
  }
  diagnostics.push(`Found ${errIdx - 1} errors in 7 files.`);
  return {
    files,
    envContent: 'STRIPE_SECRET_KEY=sk_live_000000000000000000000000\n',
    tscOutput: diagnostics.join('\n'),
    expectedEmittedFiles: ['src/mod/service_1.ts', 'src/mod/service_2.ts', 'src/mod/service_3.ts', 'src/mod/service_4.ts'],
    errorLinesByFile: Object.fromEntries(errorMap)
  };
}

// ---------------------------------------------------------------------------
// 15 Workload Implementations (Each runs across A0, A1, B, B+)
// ---------------------------------------------------------------------------

async function runSingleWorkloadArmSample(mods, contentSource, workloadId, arm, runIndex) {
  const {
    agentsMod,
    approvalWaitMod,
    barriersMod,
    codeModeMod,
    configMod,
    durableMod,
    errorEvidenceMod,
    geminiOwnerMod,
    goalMod,
    localIntelligenceMod,
    outlineMod,
    secretsMod,
    storeMod,
    telemetryObserverMod,
    versionMod
  } = mods;

  const rawRuns = [];
  const auditFindings = [];

  {
    let rt = null;
    try {
      // ---------------------------------------------------------------------
      // W01: Single Worker Short (1.2s simulated <= 5s fast-path vs suspend)
      // ---------------------------------------------------------------------
      if (workloadId === 'W01_single_worker_short') {
        rt = await setupIsolatedRuntime(mods, 'gf-w01-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          const workerConv = `w01conv${runIndex}${crypto.randomUUID().slice(0, 8)}`;
          let completedAt = 0;
          let deliveredAt = 0;
          let contextPayloadBytes = 0;
          let lostOrDuplicate = 0;
          let accepted = false;
          let fastPathHttp200 = false;

          if (arm === 'A0') {
            inv.primeTurn('spawn_worker');
            const spawnRes = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w01-spawn-a0-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'spawn', workers: [{ label: 'ShortTask', task: 'Compute 1.2s task' }] }
              },
              prime.headers
            );
            const wId = agentsMod.swarmState().agents.find((a) => a.role === 'worker')?.id;
            agentsMod.bindConversation(wId, workerConv);
            await delay(12);
            completedAt = performance.now();
            await finishWorkerWithFence(agentsMod, workerConv, 'W01 short task verified ok');
            inv.workerTurn('short_worker');
            // Legacy A0 issues an extra status poll call
            const statusRes = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w01-poll-a0-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 0 }
              },
              prime.headers
            );
            deliveredAt = performance.now();
            inv.statusPoll('post_spawn_status_poll');
            inv.primeTurn('status_poll');
            contextPayloadBytes = Buffer.byteLength(spawnRes.text + statusRes.text, 'utf8');
            fastPathHttp200 = false;
            accepted = spawnRes.status === 200 && statusRes.status === 200 && statusRes.text.includes('W01 short task verified ok');
            if (accepted) inv.primeTurn('synthesis');
          } else if (arm === 'A1') {
            inv.primeTurn('spawn_with_wait_ms');
            const callPromise = httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w01-spawn-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: {
                  action: 'spawn',
                  workers: [{ label: 'ShortTask', task: 'Compute 1.2s task' }],
                  wait_ms: 5000
                }
              },
              prime.headers
            );
            await waitForCondition(() => agentsMod.swarmState().agents.some((a) => a.role === 'worker'), 2000, 1);
            const wId = agentsMod.swarmState().agents.find((a) => a.role === 'worker').id;
            agentsMod.bindConversation(wId, workerConv);
            await delay(12);
            completedAt = performance.now();
            await finishWorkerWithFence(agentsMod, workerConv, 'W01 short task verified ok');
            inv.workerTurn('short_worker');
            const res = await callPromise;
            deliveredAt = performance.now();
            contextPayloadBytes = Buffer.byteLength(res.text, 'utf8');
            // RT-B P1-9 fairness fix: A1 also resolved synchronously via HTTP 200 without suspend!
            fastPathHttp200 = res.status === 200 && res.body?.suspended !== true && barriersMod.activeBarrierCount() === 0;
            accepted = fastPathHttp200 && res.text.includes('W01 short task verified ok');
            if (accepted) inv.primeTurn('synthesis');
          } else {
            // B and B+: Spawn-With-Terminal-Coalesce with durableWaitBarrier capability -> fast-path HTTP 200!
            inv.primeTurn('spawn_with_terminal_coalesce');
            const callPromise = httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w01-spawn-${arm}-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                capabilities: { durableWaitBarrier: 1 },
                fastPathMs: 5000,
                arguments: {
                  action: 'spawn',
                  workers: [{ label: 'ShortTask', task: 'Compute 1.2s task' }],
                  wait_mode: 'all_terminal'
                }
              },
              prime.headers
            );
            await waitForCondition(() => agentsMod.swarmState().agents.some((a) => a.role === 'worker'), 2000, 1);
            const wId = agentsMod.swarmState().agents.find((a) => a.role === 'worker').id;
            agentsMod.bindConversation(wId, workerConv);
            await delay(12);
            completedAt = performance.now();
            await finishWorkerWithFence(agentsMod, workerConv, 'W01 short task verified ok');
            inv.workerTurn('short_worker');
            const res = await callPromise;
            deliveredAt = performance.now();
            contextPayloadBytes = Buffer.byteLength(res.text, 'utf8');
            fastPathHttp200 = res.status === 200 && res.body?.suspended !== true && barriersMod.activeBarrierCount() === 0;
            if (arm === 'B+') {
              telemetryObserverMod.recordInvocationObservation({
                role: 'prime',
                provider: 'gemini',
                tier: 'pro',
                slotId: rt.slotA.slotId,
                sessionId: prime.sessionId || 'sess-w01',
                contextBytes: contextPayloadBytes,
                toolRoundTrips: 1
              });
              telemetryObserverMod.recordTaskYieldObservation({
                provider: 'gemini',
                tier: 'pro',
                slotId: rt.slotA.slotId,
                verifiedTaskCompletions: 1,
                completionLatencyMs: deliveredAt - completedAt
              });
              await telemetryObserverMod.flushTelemetryObserver();
            }
            accepted = fastPathHttp200 && res.text.includes('W01 short task verified ok');
            if (accepted) inv.primeTurn('synthesis');
          }

          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;
          const wakeMs = roundNum(Math.max(0, deliveredAt - completedAt), 3);

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: wakeMs,
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: lostOrDuplicate,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              simulatedWorkerDurationMs: 1200,
              fastPathThresholdMs: 5000,
              fastPathHttp200,
              idleCoalescePenaltyBypassed: wakeMs < 250
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W02: Multi-Worker Staggered Long (90s / 240s / 420s simulated timeline)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W02_multi_worker_staggered_long') {
        rt = await setupIsolatedRuntime(mods, 'gf-w02-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          const workerConvs = [
            `w02a${runIndex}${crypto.randomUUID().slice(0, 8)}`,
            `w02b${runIndex}${crypto.randomUUID().slice(0, 8)}`,
            `w02c${runIndex}${crypto.randomUUID().slice(0, 8)}`
          ];
          const reports = [
            'W1 (90s): frontend bundle verified',
            'W2 (240s): database migration tests passed',
            'W3 (420s): full e2e regression matrix green'
          ];
          let w3CompletedAt = 0;
          let deliveredAt = 0;
          let contextPayloadBytes = 0;
          let lostOrDuplicate = 0;
          let accepted = false;
          let prematureWakeOccurred = false;
          let goalPrecheckWaiting = null;

          if (arm === 'A0') {
            inv.primeTurn('spawn_3_workers');
            const spawnRes = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w02-spawn-a0-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: {
                  action: 'spawn',
                  workers: [
                    { label: 'W1_90s', task: 'Build frontend' },
                    { label: 'W2_240s', task: 'Run migration tests' },
                    { label: 'W3_420s', task: 'Run e2e suite' }
                  ]
                }
              },
              prime.headers
            );
            const workers = agentsMod.swarmState().agents.filter((a) => a.role === 'worker');
            workers.forEach((w, idx) => agentsMod.bindConversation(w.id, workerConvs[idx]));
            contextPayloadBytes += Buffer.byteLength(spawnRes.text, 'utf8');

            // Staggered completion across 14 simulated 30s polls (30..420s): W1@90s (poll 3), W2@240s (poll 8), W3@420s (poll 14)
            let lastStatusText = '';
            for (let pollIdx = 1; pollIdx <= 14; pollIdx++) {
              if (pollIdx === 3) {
                await finishWorkerWithFence(agentsMod, workerConvs[0], reports[0]);
                inv.workerTurn('worker1_90s');
              }
              if (pollIdx === 4) {
                // Identical mid-wait Goal checkpoint evaluated across all 4 arms (A0 has no Phase 1.8 WAITING pre-check)
                inv.goalJudgeTurn('mid_wait_goal_check');
              }
              if (pollIdx === 8) {
                await finishWorkerWithFence(agentsMod, workerConvs[1], reports[1]);
                inv.workerTurn('worker2_240s');
              }
              if (pollIdx === 14) {
                w3CompletedAt = performance.now();
                await finishWorkerWithFence(agentsMod, workerConvs[2], reports[2]);
                inv.workerTurn('worker3_420s');
              }
              const pollRes = await httpJson(
                `${rt.baseUrl}/mcp-bridge/call`,
                'POST',
                {
                  callId: `w02-poll-a0-${runIndex}-${pollIdx}`,
                  conversationId: prime.conversationId,
                  provider: 'gemini',
                  agentCommandId: prime.agentCommandId,
                  source: prime.source,
                  surface: 'core',
                  name: 'agents',
                  arguments: { action: 'status', wait_ms: 0 }
                },
                prime.headers
              );
              inv.statusPoll(`poll_30s_${pollIdx}`);
              inv.primeTurn(`poll_turn_${pollIdx}`);
              contextPayloadBytes += Buffer.byteLength(pollRes.text, 'utf8');
              lastStatusText = pollRes.text;
            }
            deliveredAt = performance.now();
            accepted = lastStatusText.includes('W3 (420s)');
            if (accepted) inv.primeTurn('final_synthesis');
          } else if (arm === 'A1') {
            // RT-B P1-9 fairness fix: execute ALL actual HTTP bounded waits (no `finalStatus.text * 4` multiplication!)
            // Call 1: spawn + bounded wait_ms wakes on W1@90s
            inv.primeTurn('spawn_with_bounded_wait');
            const spawnWaitP = httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w02-spawn-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: {
                  action: 'spawn',
                  workers: [
                    { label: 'W1_90s', task: 'Build frontend' },
                    { label: 'W2_240s', task: 'Run migration tests' },
                    { label: 'W3_420s', task: 'Run e2e suite' }
                  ],
                  wait_ms: 400
                }
              },
              prime.headers
            );
            await waitForCondition(() => agentsMod.swarmState().agents.filter((a) => a.role === 'worker').length === 3, 2000, 1);
            const workers = agentsMod.swarmState().agents.filter((a) => a.role === 'worker');
            workers.forEach((w, idx) => agentsMod.bindConversation(w.id, workerConvs[idx]));
            await delay(5);
            await finishWorkerWithFence(agentsMod, workerConvs[0], reports[0]);
            inv.workerTurn('worker1_90s');
            const spawnWaitRes = await spawnWaitP;
            contextPayloadBytes += Buffer.byteLength(spawnWaitRes.text, 'utf8');

            // Identical mid-wait Goal checkpoint (A1 lacks Phase 1.8 WAITING pre-check)
            inv.goalJudgeTurn('mid_wait_goal_check');

            // Call 2: 120s bounded timeout expires at simulated 210s before W2@240s
            const t1Res = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w02-wait2-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 15 }
              },
              prime.headers
            );
            inv.statusPoll('bounded_wait_timeout_210s');
            inv.primeTurn('rewait_after_w1');
            contextPayloadBytes += Buffer.byteLength(t1Res.text, 'utf8');

            // Call 3: bounded wait wakes on W2@240s
            const w2WaitP = httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w02-wait3-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 400 }
              },
              prime.headers
            );
            await delay(5);
            await finishWorkerWithFence(agentsMod, workerConvs[1], reports[1]);
            inv.workerTurn('worker2_240s');
            const w2WaitRes = await w2WaitP;
            inv.statusPoll('bounded_wait_wake_w2');
            inv.primeTurn('rewait_after_timeout_1');
            contextPayloadBytes += Buffer.byteLength(w2WaitRes.text, 'utf8');

            // Call 4: 120s bounded timeout expires at simulated 360s before W3@420s
            const t2Res = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w02-wait4-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 15 }
              },
              prime.headers
            );
            inv.statusPoll('bounded_wait_timeout_360s');
            inv.primeTurn('rewait_after_w2');
            contextPayloadBytes += Buffer.byteLength(t2Res.text, 'utf8');

            // Call 5: bounded wait wakes on W3@420s
            const w3WaitP = httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w02-wait5-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 400 }
              },
              prime.headers
            );
            await delay(5);
            w3CompletedAt = performance.now();
            await finishWorkerWithFence(agentsMod, workerConvs[2], reports[2]);
            inv.workerTurn('worker3_420s');
            const w3WaitRes = await w3WaitP;
            deliveredAt = performance.now();
            inv.statusPoll('bounded_wait_wake_w3');
            inv.primeTurn('rewait_after_timeout_2');
            contextPayloadBytes += Buffer.byteLength(w3WaitRes.text, 'utf8');

            accepted =
              spawnWaitRes.status === 200 &&
              t1Res.status === 200 &&
              w2WaitRes.status === 200 &&
              t2Res.status === 200 &&
              w3WaitRes.status === 200 &&
              w3WaitRes.text.includes('W3 (420s)');
            if (accepted) inv.primeTurn('final_synthesis');
          } else {
            // B and B+: REAL HTTP 202 Durable Wait Barrier with Spawn-With-Terminal-Coalesce!
            inv.primeTurn('spawn_with_202_barrier');
            const spawn202 = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w02-spawn-${arm}-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                capabilities: { durableWaitBarrier: 1 },
                fastPathMs: 15,
                sourceAssistantTurn: { messageId: `a-w02-${runIndex}`, turnId: `t-w02-${runIndex}`, blocksSignature: 'sig-w02' },
                arguments: {
                  action: 'spawn',
                  workers: [
                    { label: 'W1_90s', task: 'Build frontend' },
                    { label: 'W2_240s', task: 'Run migration tests' },
                    { label: 'W3_420s', task: 'Run e2e suite' }
                  ],
                  wait_mode: 'all_terminal'
                }
              },
              prime.headers
            );
            const barrierId = spawn202.body?.barrierId;
            if (spawn202.status !== 202 || !barrierId) {
              throw new Error(`W02 expected HTTP 202 suspended barrier, got ${spawn202.status} ${spawn202.text}`);
            }
            const workers = agentsMod.swarmState().agents.filter((a) => a.role === 'worker');
            workers.forEach((w, idx) => agentsMod.bindConversation(w.id, workerConvs[idx]));

            // Staggered completion 1: W1 finishes (simulated 90s) -> barrier MUST stay suspended!
            await delay(10);
            const f1 = await finishWorkerWithFence(agentsMod, workerConvs[0], reports[0]);
            inv.workerTurn('worker1_90s');
            await delay(15);
            if (barriersMod.getBarrierById(barrierId)?.phase !== 'suspended') prematureWakeOccurred = true;

            // Identical mid-wait Goal checkpoint: B+ executes Phase 1.8 deterministic pre-check; B calls Judge
            if (arm === 'B+') {
              const precheck = localIntelligenceMod.classifyDeterministicGoalShortCircuit({
                planSteps: [{ step: 'Run 3 workers', status: 'in_progress' }],
                activeWorkers: 2,
                openUserRequests: 0,
                lastVerificationExitCode: null,
                consecutiveNoToolFollowups: 0,
                latestAssistantText: 'Waiting for workers to complete.',
                previousAssistantText: null,
                hasUnresolvedRequiredDependency: true
              });
              goalPrecheckWaiting = precheck.verdict === 'WAITING';
              if (precheck.verdict !== 'WAITING') inv.goalJudgeTurn('mid_wait_goal_check');
            } else {
              inv.goalJudgeTurn('mid_wait_goal_check');
            }

            // Staggered completion 2: W2 finishes (simulated 240s) -> barrier MUST stay suspended!
            await delay(10);
            const f2 = await finishWorkerWithFence(agentsMod, workerConvs[1], reports[1]);
            inv.workerTurn('worker2_240s');
            await delay(15);
            if (barriersMod.getBarrierById(barrierId)?.phase !== 'suspended') prematureWakeOccurred = true;

            // Staggered completion 3: W3 finishes (simulated 420s) -> barrier settles & coalesces all 3 reports!
            w3CompletedAt = performance.now();
            const f3 = await finishWorkerWithFence(agentsMod, workerConvs[2], reports[2]);
            inv.workerTurn('worker3_420s');
            const readyWait = await waitForCondition(
              () => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready',
              3000,
              2
            );
            if (!readyWait.matched) {
              throw new Error(`W02 barrier failed to reach result_ready (phase=${barriersMod.getBarrierById(barrierId)?.phase})`);
            }
            const delivered = await deliverBarrierEndToEnd(rt, prime, barrierId, `anchor-w02-${runIndex}`, {
              observedPriorAssistantId: `a-w02-${runIndex}`
            });
            deliveredAt = performance.now();
            contextPayloadBytes = delivered.payloadBytes || 0;

            const deliveredReports = delivered.claim?.result?.structuredContent?.reports ?? [];
            const all3Present = reports.every((r) => deliveredReports.some((dr) => dr.text.includes(r)));
            const exactCount = deliveredReports.length === 3 && delivered.ack?.consumedMessages === 3;
            if (!all3Present || !exactCount) {
              lostOrDuplicate = Math.abs(3 - deliveredReports.length) + (all3Present ? 0 : 1);
            }
            const closuresOk =
              f1.closure?.verifiedTerminal && f2.closure?.verifiedTerminal && f3.closure?.verifiedTerminal;

            if (arm === 'B+') {
              telemetryObserverMod.recordInvocationObservation({
                role: 'prime',
                provider: 'gemini',
                tier: 'pro',
                slotId: rt.slotA.slotId,
                sessionId: prime.sessionId || 'sess-w02',
                contextBytes: contextPayloadBytes,
                toolRoundTrips: 1
              });
              telemetryObserverMod.recordTaskYieldObservation({
                provider: 'gemini',
                tier: 'pro',
                slotId: rt.slotA.slotId,
                workerActivations: 3,
                verifiedTaskCompletions: 1,
                completionLatencyMs: deliveredAt - w3CompletedAt
              });
              await telemetryObserverMod.flushTelemetryObserver();
            }

            accepted =
              delivered.ok &&
              !prematureWakeOccurred &&
              all3Present &&
              exactCount &&
              Boolean(closuresOk) &&
              (arm !== 'B+' || goalPrecheckWaiting === true);
            if (accepted) inv.primeTurn('coalesced_synthesis');
          }

          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(Math.max(0, deliveredAt - w3CompletedAt), 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: lostOrDuplicate,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              simulatedStaggeredDurationsSec: [90, 240, 420],
              prematureWakeOccurred,
              goalPrecheckWaiting
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W03: Independent Prime Work While Background Workers Active
      // (RT-B P1-9 fairness: baseline 089f479 ALREADY had core.exec/runCodeMode;
      //  A0/A1/B run baseline core.exec without stepJournal; B+ adds stepJournal + Goal check -> 0 fabricated byte win!)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W03_independent_work_while_workers_active') {
        rt = await setupIsolatedRuntime(mods, 'gf-w03-', { withBridge: false, withMcp: false });
        for (let i = 1; i <= 3; i++) {
          const text = Array.from({ length: 120 }, (_, l) => `export const item_${i}_${l} = ${i * 100 + l}; // metadata`).join('\n');
          await fs.writeFile(path.join(rt.workspaceDir, `mod_${i}.ts`), text, 'utf8');
        }
        const primeConv = `w03prime${runIndex}${crypto.randomUUID().slice(0, 6)}`;
        const caller = { conversationId: primeConv, sessionId: `sess-w03-${runIndex}` };
        const spawned = agentsMod.spawn({
          caller,
          workers: [
            { label: 'BgIndexer', task: 'Index logs' },
            { label: 'BgAudit', task: 'Audit docs' }
          ]
        });
        const bgIds = spawned.created.map((w) => w.id);
        bgIds.forEach((id, idx) => agentsMod.bindConversation(id, `w03bg${idx}${crypto.randomUUID().slice(0, 6)}`, spawned.runId));

        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          let contextPayloadBytes = 0;
          let accepted = false;
          let waitedMs = 0;
          let unrelatedGoalVerdict = null;
          let stepJournalCount = 0;
          const t0 = performance.now();

          const invoke = async (name, args) => {
            if (name === 'agents') {
              const st = agentsMod.statusForCaller(caller);
              return { content: [{ type: 'text', text: JSON.stringify({ active: st.state.agents.filter((a) => a.role === 'worker').length }) }] };
            }
            if (name === 'read_local') {
              const content = await fs.readFile(path.join(rt.workspaceDir, args.file), 'utf8');
              return { content: [{ type: 'text', text: content }] };
            }
            return { isError: true, content: [{ type: 'text', text: 'unknown' }] };
          };

          const execScript = `
            const st = JSON.parse(unwrap(await tools.agents({ action: 'status' })));
            const counts = [];
            for (const f of ['mod_1.ts', 'mod_2.ts', 'mod_3.ts']) {
              const txt = unwrap(await tools.read_local({ file: f }));
              counts.push({ file: f, lines: txt.split('\\n').length });
            }
            text(JSON.stringify({ activeWorkers: st.active, files: counts }));
          `;
          const execTools = [
            { name: 'agents', description: 'Non-blocking status' },
            { name: 'read_local', description: 'Read local file' }
          ];

          inv.primeTurn('core_exec_independent_work');
          if (arm === 'B+') {
            const journalRecords = [];
            const out = await codeModeMod.runCodeMode(
              execScript,
              execTools,
              invoke,
              { ...codeModeMod.CODE_MODE_LIMITS, wallMs: 5000 },
              {
                stepJournal: {
                  recordStepStart: (s) => { journalRecords.push({ ...s }); },
                  recordStepEnd: (s) => {
                    const idx = journalRecords.findIndex((r) => r.seq === s.seq);
                    if (idx >= 0) journalRecords[idx] = { ...s };
                  },
                  getSteps: () => journalRecords
                }
              }
            );
            waitedMs = performance.now() - t0;
            const emitted = out.content?.[0]?.text ?? '';
            contextPayloadBytes = Buffer.byteLength(emitted, 'utf8');
            const parsed = JSON.parse(emitted);
            stepJournalCount = journalRecords.length;
            const precheck = localIntelligenceMod.classifyDeterministicGoalShortCircuit({
              planSteps: [{ step: 'Analyze local modules', status: 'completed' }],
              activeWorkers: 2,
              requiredWorkerIds: [],
              activeWorkerIds: bgIds,
              openUserRequests: 0,
              lastVerificationExitCode: 0,
              consecutiveNoToolFollowups: 0,
              latestAssistantText: 'Local analysis finished.',
              previousAssistantText: null
            });
            unrelatedGoalVerdict = precheck.verdict;
            accepted =
              !out.isError &&
              parsed.activeWorkers === 2 &&
              parsed.files.length === 3 &&
              journalRecords.length === 4 &&
              journalRecords.every((s) => s.status === 'completed') &&
              unrelatedGoalVerdict === 'CALL_JUDGE' &&
              barriersMod.activeBarrierCount() === 0;
          } else {
            // A0 / A1 / B: exact baseline 089f479 core.exec (runCodeMode without stepJournal) -> apples-to-apples!
            const out = await codeModeMod.runCodeMode(
              execScript,
              execTools,
              invoke,
              { ...codeModeMod.CODE_MODE_LIMITS, wallMs: 5000 }
            );
            waitedMs = performance.now() - t0;
            const emitted = out.content?.[0]?.text ?? '';
            contextPayloadBytes = Buffer.byteLength(emitted, 'utf8');
            const parsed = JSON.parse(emitted);
            accepted =
              !out.isError &&
              parsed.activeWorkers === 2 &&
              parsed.files.length === 3 &&
              barriersMod.activeBarrierCount() === 0;
          }
          if (accepted) inv.primeTurn('synthesis');

          await codeModeMod.disposeCodeModePool();
          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && !codeModeMod.getCodeModePoolStats().hasIdleWorker;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(waitedMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: 0,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              activeBackgroundWorkers: 2,
              baselineCoreExecEnabled: true,
              stepJournalEnabled: arm === 'B+',
              stepJournalCount,
              unrelatedGoalVerdict
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W04: Required Dependency Wait (all_targets on worker-1 while worker-2 continues)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W04_required_dependency_wait') {
        rt = await setupIsolatedRuntime(mods, 'gf-w04-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          inv.primeTurn('spawn_2_workers');
          const spawnRes = await httpJson(
            `${rt.baseUrl}/mcp-bridge/call`,
            'POST',
            {
              callId: `w04-spawn-${arm}-${runIndex}`,
              conversationId: prime.conversationId,
              provider: 'gemini',
              agentCommandId: prime.agentCommandId,
              source: prime.source,
              surface: 'core',
              name: 'agents',
              arguments: {
                action: 'spawn',
                workers: [
                  { label: 'CriticalW1', task: 'Generate schema (150s)' },
                  { label: 'LongBgW2', task: 'Long docs sweep (600s)' }
                ]
              }
            },
            prime.headers
          );
          const workers = agentsMod.swarmState().agents.filter((a) => a.role === 'worker');
          const w1 = workers[0];
          const w2 = workers[1];
          const w1Conv = `w04a${runIndex}${crypto.randomUUID().slice(0, 8)}`;
          const w2Conv = `w04b${runIndex}${crypto.randomUUID().slice(0, 8)}`;
          agentsMod.bindConversation(w1.id, w1Conv);
          agentsMod.bindConversation(w2.id, w2Conv);
          inv.workerTurn('critical_w1');
          inv.workerTurn('long_bg_w2');

          let w1CompletedAt = 0;
          let deliveredAt = 0;
          let contextPayloadBytes = Buffer.byteLength(spawnRes.text, 'utf8');
          let accepted = false;
          let w2StillActive = false;

          if (arm === 'A0') {
            for (let p = 1; p <= 5; p++) {
              if (p === 5) {
                w1CompletedAt = performance.now();
                await finishWorkerWithFence(agentsMod, w1Conv, 'CriticalW1 schema generated');
              }
              const st = await httpJson(
                `${rt.baseUrl}/mcp-bridge/call`,
                'POST',
                {
                  callId: `w04-poll-a0-${runIndex}-${p}`,
                  conversationId: prime.conversationId,
                  provider: 'gemini',
                  agentCommandId: prime.agentCommandId,
                  source: prime.source,
                  surface: 'core',
                  name: 'agents',
                  arguments: { action: 'status', wait_ms: 0 }
                },
                prime.headers
              );
              inv.statusPoll(`poll_30s_${p}`);
              inv.primeTurn(`poll_turn_${p}`);
              contextPayloadBytes += Buffer.byteLength(st.text, 'utf8');
            }
            deliveredAt = performance.now();
            w2StillActive = agentsMod.swarmState().agents.find((a) => a.id === w2.id)?.state === 'active';
            accepted = w2StillActive;
          } else if (arm === 'A1') {
            // Execute BOTH actual HTTP bounded waits (no `* 2` payload multiplication!)
            const t1Res = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w04-wait1-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 15 }
              },
              prime.headers
            );
            inv.statusPoll('bounded_wait_timeout_120s');
            inv.primeTurn('bounded_wait_1');
            contextPayloadBytes += Buffer.byteLength(t1Res.text, 'utf8');

            const w1WaitP = httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w04-wait2-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 400 }
              },
              prime.headers
            );
            await delay(5);
            w1CompletedAt = performance.now();
            await finishWorkerWithFence(agentsMod, w1Conv, 'CriticalW1 schema generated');
            const w1Res = await w1WaitP;
            deliveredAt = performance.now();
            inv.statusPoll('bounded_wait_wake_w1');
            inv.primeTurn('bounded_wait_2');
            contextPayloadBytes += Buffer.byteLength(w1Res.text, 'utf8');
            w2StillActive = agentsMod.swarmState().agents.find((a) => a.id === w2.id)?.state === 'active';
            accepted = t1Res.status === 200 && w1Res.status === 200 && w2StillActive && w1Res.text.includes('CriticalW1 schema generated');
          } else {
            // B and B+: REAL HTTP 202 targeted barrier `mode: 'all_targets', targets: [w1.id]`
            inv.primeTurn('explicit_wait_all_targets_202');
            const wait202 = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w04-wait-${arm}-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                capabilities: { durableWaitBarrier: 1 },
                fastPathMs: 15,
                arguments: { action: 'wait', mode: 'all_targets', targets: [w1.id] }
              },
              prime.headers
            );
            const barrierId = wait202.body?.barrierId;
            if (wait202.status !== 202 || !barrierId) {
              throw new Error(`W04 expected HTTP 202, got ${wait202.status} ${wait202.text}`);
            }
            let precheckBefore = null;
            let precheckAfter = null;
            if (arm === 'B+') {
              precheckBefore = localIntelligenceMod.classifyDeterministicGoalShortCircuit({
                planSteps: [{ step: 'Wait for schema', status: 'in_progress' }],
                activeWorkers: 2,
                requiredWorkerIds: [w1.id],
                activeWorkerIds: [w1.id, w2.id],
                openUserRequests: 0,
                lastVerificationExitCode: null,
                consecutiveNoToolFollowups: 0,
                latestAssistantText: 'Waiting on CriticalW1.',
                previousAssistantText: null
              }).verdict;
            }
            await delay(10);
            w1CompletedAt = performance.now();
            await finishWorkerWithFence(agentsMod, w1Conv, 'CriticalW1 schema generated');
            const ready = await waitForCondition(
              () => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready',
              3000,
              2
            );
            if (!ready.matched) throw new Error('W04 barrier did not wake on target completion');
            const delivered = await deliverBarrierEndToEnd(rt, prime, barrierId, `anchor-w04-${runIndex}`);
            deliveredAt = performance.now();
            contextPayloadBytes += delivered.payloadBytes || 0;
            w2StillActive = agentsMod.swarmState().agents.find((a) => a.id === w2.id)?.state === 'active';
            if (arm === 'B+') {
              precheckAfter = localIntelligenceMod.classifyDeterministicGoalShortCircuit({
                planSteps: [{ step: 'Wait for schema', status: 'completed' }],
                activeWorkers: 1,
                requiredWorkerIds: [w1.id],
                activeWorkerIds: [w2.id],
                openUserRequests: 0,
                lastVerificationExitCode: 0,
                consecutiveNoToolFollowups: 0,
                latestAssistantText: 'CriticalW1 schema integrated.',
                previousAssistantText: null
              }).verdict;
            }
            accepted =
              delivered.ok &&
              delivered.claim?.result?.wakeReason === 'all_targets_settled' &&
              w2StillActive &&
              (arm !== 'B+' || (precheckBefore === 'WAITING' && precheckAfter === 'CALL_JUDGE'));
          }
          if (accepted) inv.primeTurn('synthesis_after_w1');

          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(Math.max(0, deliveredAt - w1CompletedAt), 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: 0,
            taskAcceptancePassed: accepted,
            qualityDetails: { w2StillActive, simulatedW1Sec: 150, simulatedW2Sec: 600 }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W05: Worker Approval Preemption (approvalCardWaiting -> immediate push wake)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W05_worker_approval_preemption') {
        rt = await setupIsolatedRuntime(mods, 'gf-w05-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          inv.primeTurn('spawn_worker');
          const spawnRes = await httpJson(
            `${rt.baseUrl}/mcp-bridge/call`,
            'POST',
            {
              callId: `w05-spawn-${arm}-${runIndex}`,
              conversationId: prime.conversationId,
              provider: 'gemini',
              agentCommandId: prime.agentCommandId,
              source: prime.source,
              surface: 'core',
              name: 'agents',
              arguments: { action: 'spawn', workers: [{ label: 'GptWorker', task: 'Run shell command needing approval' }] }
            },
            prime.headers
          );
          const w1 = agentsMod.swarmState().agents.find((a) => a.role === 'worker');
          const w1Conv = hexConvId();
          agentsMod.bindConversation(w1.id, w1Conv);
          inv.workerTurn('gpt_worker');

          let approvalTriggeredAt = 0;
          let wakeLatencyMs = 0;
          let contextPayloadBytes = Buffer.byteLength(spawnRes.text, 'utf8');
          let liveApprovalPushWakePassed = false;
          let evaluatorPreemptionPassed = false;
          let coalesceBypassed = false;
          let accepted = false;
          let failureReason = null;

          const approvalDeps = {
            record: async () => null,
            notify: () => {},
            log: () => {},
            changed: () => {}
          };

          if (arm === 'A0' || arm === 'A1') {
            approvalTriggeredAt = performance.now();
            await approvalWaitMod.noteApprovalCard(w1Conv, true, null, approvalDeps, Date.now(), {
              id: 'card-12345678',
              lines: ['Allow GemForge Core?'],
              allow: true
            });
            const waitingFlag = approvalWaitMod.approvalCardWaiting(w1Conv);
            if (arm === 'A1') {
              // Legacy 2-arg waitForCallerWorkerEvent does NOT inspect approvalCardWaiting; hits bounded timeout then fetches status
              const caller = { conversationId: prime.conversationId, sessionId: prime.sessionId };
              const res = await agentsMod.waitForCallerWorkerEvent(caller, 25);
              const st = await httpJson(
                `${rt.baseUrl}/mcp-bridge/call`,
                'POST',
                {
                  callId: `w05-status-a1-${runIndex}`,
                  conversationId: prime.conversationId,
                  provider: 'gemini',
                  agentCommandId: prime.agentCommandId,
                  source: prime.source,
                  surface: 'core',
                  name: 'agents',
                  arguments: { action: 'status', wait_ms: 0 }
                },
                prime.headers
              );
              wakeLatencyMs = performance.now() - approvalTriggeredAt;
              inv.statusPoll('bounded_wait_timeout_120s');
              inv.primeTurn('timeout_status_discovery');
              contextPayloadBytes += Buffer.byteLength(st.text, 'utf8');
              accepted = waitingFlag && res.reason === 'timeout' && st.status === 200;
            } else {
              // A0 discovers only on next status poll
              const st = await httpJson(
                `${rt.baseUrl}/mcp-bridge/call`,
                'POST',
                {
                  callId: `w05-poll-a0-${runIndex}`,
                  conversationId: prime.conversationId,
                  provider: 'gemini',
                  agentCommandId: prime.agentCommandId,
                  source: prime.source,
                  surface: 'core',
                  name: 'agents',
                  arguments: { action: 'status', wait_ms: 0 }
                },
                prime.headers
              );
              wakeLatencyMs = performance.now() - approvalTriggeredAt;
              inv.statusPoll('delayed_30s_poll');
              inv.primeTurn('poll_status_discovery');
              contextPayloadBytes += Buffer.byteLength(st.text, 'utf8');
              accepted = waitingFlag && st.status === 200;
            }
          } else {
            // B and B+: establish REAL suspended barrier with coalesceMs=750, urgentPreempt=true
            inv.primeTurn('explicit_wait_urgent_preempt_202');
            const wait202 = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w05-wait-${arm}-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                capabilities: { durableWaitBarrier: 1 },
                fastPathMs: 15,
                arguments: { action: 'wait', mode: 'all_terminal', urgent_preempt: true }
              },
              prime.headers
            );
            const barrierId = wait202.body?.barrierId;
            if (wait202.status !== 202 || !barrierId) {
              throw new Error(`W05 expected HTTP 202, got ${wait202.status} ${wait202.text}`);
            }

            // Trigger REAL approval card via live bridge /activity?approval=1
            approvalTriggeredAt = performance.now();
            const cardJson = encodeURIComponent(JSON.stringify({ id: 'card-12345678', lines: ['Allow GemForge Core?'], allow: true }));
            const actRes = await httpJson(
              `${rt.baseUrl}/activity?conversationId=${w1Conv}&approval=1&approvalCard=${cardJson}`,
              'GET',
              undefined,
              prime.headers
            );
            if (actRes.status !== 200) {
              throw new Error(`W05 /activity failed: HTTP ${actRes.status} ${actRes.text}`);
            }
            const pushWake = await waitForCondition(
              () => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready',
              500,
              2
            );
            if (pushWake.matched) {
              liveApprovalPushWakePassed = true;
              const delivered = await deliverBarrierEndToEnd(rt, prime, barrierId, `anchor-w05-${runIndex}`);
              wakeLatencyMs = performance.now() - approvalTriggeredAt;
              contextPayloadBytes += delivered.payloadBytes || 0;
              const wakeReason = delivered.claim?.result?.wakeReason;
              evaluatorPreemptionPassed = wakeReason === 'urgent_action_required';
              coalesceBypassed = wakeLatencyMs < 500;
              accepted = delivered.ok && evaluatorPreemptionPassed && coalesceBypassed;
            } else {
              liveApprovalPushWakePassed = false;
              failureReason = 'REAL_GAP: /activity?approval=1 did not wake suspended barrier via onApprovalWaitChange';
              const evalCheck = agentsMod.evaluateCallerBarrierStatus(
                { conversationId: prime.conversationId, sessionId: prime.sessionId },
                { mode: 'all_terminal', urgentPreempt: true },
                approvalWaitMod.approvalCardWaiting
              );
              evaluatorPreemptionPassed =
                evalCheck.ready === true &&
                evalCheck.reason === 'urgent_action_required' &&
                evalCheck.urgentWorkers.includes(w1.id);
              await barriersMod.cancelBarrierForConversationNow(prime.conversationId, 'cancel_wait', 'w05_audit_cleanup');
              wakeLatencyMs = pushWake.elapsedMs;
              accepted = false;
              if (runIndex === 0) {
                auditFindings.push({
                  workload: workloadId,
                  arm,
                  severity: 'HIGH',
                  finding: failureReason,
                  evaluatorPreemptionPassed
                });
              }
            }
          }
          if (accepted) inv.primeTurn('user_approval_escalation');

          approvalWaitMod.resetApprovalWaits();
          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 &&
            barriersMod.barrierRollbackQuiescenceStatus().quiescent &&
            !approvalWaitMod.approvalCardWaiting(w1Conv);

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(wakeLatencyMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: 0,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              liveApprovalPushWakePassed,
              evaluatorPreemptionPassed,
              coalesceBypassed,
              coalesceMsConfigured: 750,
              ...(failureReason ? { failureReason } : {})
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W06: Urgent Pre-Terminal Finding Preemption (urgent: true wake latency)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W06_urgent_finding_preemption') {
        rt = await setupIsolatedRuntime(mods, 'gf-w06-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          inv.primeTurn('spawn_2_workers');
          const spawnRes = await httpJson(
            `${rt.baseUrl}/mcp-bridge/call`,
            'POST',
            {
              callId: `w06-spawn-${arm}-${runIndex}`,
              conversationId: prime.conversationId,
              provider: 'gemini',
              agentCommandId: prime.agentCommandId,
              source: prime.source,
              surface: 'core',
              name: 'agents',
              arguments: {
                action: 'spawn',
                workers: [
                  { label: 'AuditorW1', task: 'Inspect schema' },
                  { label: 'RunnerW2', task: 'Run long tests' }
                ]
              }
            },
            prime.headers
          );
          const workers = agentsMod.swarmState().agents.filter((a) => a.role === 'worker');
          const w1Conv = `w06a${runIndex}${crypto.randomUUID().slice(0, 8)}`;
          const w2Conv = `w06b${runIndex}${crypto.randomUUID().slice(0, 8)}`;
          agentsMod.bindConversation(workers[0].id, w1Conv);
          agentsMod.bindConversation(workers[1].id, w2Conv);
          inv.workerTurn('auditor_w1');
          inv.workerTurn('runner_w2');

          let urgentSentAt = 0;
          let deliveredAt = 0;
          let contextPayloadBytes = Buffer.byteLength(spawnRes.text, 'utf8');
          let coalesceBypassed = false;
          let workerStillAlive = false;
          let lostOrDuplicate = 0;
          let accepted = false;
          const urgentText = 'CRITICAL_FINDING: migration column conflict detected before completion';

          if (arm === 'A0') {
            urgentSentAt = performance.now();
            agentsMod.sendMessage({ conversationId: w1Conv }, 'prime', urgentText, { urgent: true });
            const st = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w06-poll-a0-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 0 }
              },
              prime.headers
            );
            deliveredAt = performance.now();
            inv.statusPoll('delayed_30s_poll');
            inv.primeTurn('poll_status_discovery');
            contextPayloadBytes += Buffer.byteLength(st.text, 'utf8');
            workerStillAlive = agentsMod.swarmState().agents.find((a) => a.id === workers[0].id)?.state === 'active';
            accepted = st.status === 200 && workerStillAlive;
          } else if (arm === 'A1') {
            inv.primeTurn('bounded_event_wait');
            const waitP = httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w06-wait-a1-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 2000 }
              },
              prime.headers
            );
            await delay(5);
            urgentSentAt = performance.now();
            agentsMod.sendMessage({ conversationId: w1Conv }, 'prime', urgentText, { urgent: true });
            const waitRes = await waitP;
            deliveredAt = performance.now();
            contextPayloadBytes += Buffer.byteLength(waitRes.text, 'utf8');
            workerStillAlive = agentsMod.swarmState().agents.find((a) => a.id === workers[0].id)?.state === 'active';
            accepted = waitRes.status === 200 && waitRes.text.includes('CRITICAL_FINDING') && workerStillAlive;
          } else {
            // B and B+: REAL suspended barrier (mode: all_terminal, coalesceMs: 750, urgentPreempt: true)
            inv.primeTurn('explicit_wait_urgent_preempt_202');
            const wait202 = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w06-wait-${arm}-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                capabilities: { durableWaitBarrier: 1 },
                fastPathMs: 15,
                arguments: { action: 'wait', mode: 'all_terminal', urgent_preempt: true }
              },
              prime.headers
            );
            const barrierId = wait202.body?.barrierId;
            if (wait202.status !== 202 || !barrierId) {
              throw new Error(`W06 expected HTTP 202, got ${wait202.status} ${wait202.text}`);
            }
            await delay(10);
            urgentSentAt = performance.now();
            agentsMod.sendMessage({ conversationId: w1Conv }, 'prime', urgentText, { urgent: true });
            const ready = await waitForCondition(
              () => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready',
              2000,
              1
            );
            if (!ready.matched) throw new Error('W06 urgent finding did not wake barrier');
            const delivered = await deliverBarrierEndToEnd(rt, prime, barrierId, `anchor-w06-${runIndex}`);
            deliveredAt = performance.now();
            const wakeMs = deliveredAt - urgentSentAt;
            coalesceBypassed = wakeMs < 500;
            contextPayloadBytes += delivered.payloadBytes || 0;
            const reports = delivered.claim?.result?.structuredContent?.reports ?? [];
            const hasUrgent = reports.some((r) => r.urgent === true && r.text.includes('CRITICAL_FINDING'));
            const consumedOne = delivered.ack?.consumedMessages === 1;
            const remainingPeek = agentsMod.peekOfferableAgentMessages({ conversationId: prime.conversationId, sessionId: prime.sessionId });
            if (!hasUrgent || !consumedOne || remainingPeek.length !== 0) lostOrDuplicate = 1;
            workerStillAlive = agentsMod.swarmState().agents.find((a) => a.id === workers[0].id)?.state === 'active';
            if (arm === 'B+') {
              telemetryObserverMod.recordTaskYieldObservation({
                provider: 'gemini',
                tier: 'pro',
                slotId: rt.slotA.slotId,
                completionLatencyMs: wakeMs
              });
              await telemetryObserverMod.flushTelemetryObserver();
            }
            accepted =
              delivered.ok &&
              delivered.claim?.result?.wakeReason === 'urgent_action_required' &&
              coalesceBypassed &&
              hasUrgent &&
              consumedOne &&
              workerStillAlive;
          }
          if (accepted) inv.primeTurn('urgent_response');

          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(Math.max(0, deliveredAt - urgentSentAt), 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: lostOrDuplicate,
            taskAcceptancePassed: accepted,
            qualityDetails: { coalesceBypassed, coalesceMsConfigured: 750, workerStillAlive }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W07: Compiler Error Single File
      // (RT-B P1-9 fairness: compare baseline 089f479 summarizeExecCommandOutput + ranged core.read 125-155
      //  against B+ real buildProactiveErrorEvidence with production targetCpuMs=15 and NO synthetic hashes!)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W07_compiler_error_single_file') {
        rt = await setupIsolatedRuntime(mods, 'gf-w07-', { withBridge: false, withMcp: false });
        const fx = buildSingleFileTscFixture();
        const fullPath = path.join(rt.workspaceDir, fx.fileRelPath);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, fx.source, 'utf8');

        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          localIntelligenceMod.clearConversationReadLedger();
          let contextPayloadBytes = 0;
          let accepted = false;
          let latencyMs = 0;
          let astSymbolKind = null;
          let compileTimeRevisionVerified = false;
          let readLedgerUntouched = false;
          let softCpuBudgetReached = false;
          const t0 = performance.now();

          const summary = localIntelligenceMod.summarizeExecCommandOutput({
            command: 'tsc --noEmit',
            output: fx.tscOutput,
            exitCode: 2
          });
          const execText = summary ? summary.formattedText : fx.tscOutput;

          if (arm === 'A0' || arm === 'A1' || arm === 'B') {
            // Baseline 089f479: summarizeExecCommandOutput + follow-up ranged core.read (path:125-155, ~1.2 KiB) -> 2nd Prime turn!
            inv.primeTurn('exec_tsc');
            const rawFile = await fs.readFile(fullPath, 'utf8');
            const rangedReadText = formatRangedCoreRead(
              `/workspace/${fx.fileRelPath}`,
              rawFile,
              fx.baselineReadStartLine,
              fx.baselineReadEndLine
            );
            latencyMs = performance.now() - t0;
            inv.primeTurn('followup_ranged_core_read');
            contextPayloadBytes = Buffer.byteLength(execText, 'utf8') + Buffer.byteLength(rangedReadText, 'utf8');
            accepted =
              execText.includes('TS2322') &&
              rangedReadText.includes('reconcileWorkerState') &&
              rangedReadText.includes(`lines ${fx.baselineReadStartLine}-${fx.baselineReadEndLine}`);
            if (accepted) inv.primeTurn('edit_fix');
          } else {
            // B+: REAL buildProactiveErrorEvidence with production default targetCpuMs=15 and NO synthetic compileTimeFileHashes!
            inv.primeTurn('exec_tsc_with_proactive_slice');
            const evidence = await errorEvidenceMod.buildProactiveErrorEvidence({
              commandOutput: fx.tscOutput,
              projectRoot: rt.workspaceDir,
              virtualRoot: '/workspace'
            });
            latencyMs = performance.now() - t0;
            const sym = outlineMod.extractEnclosingSymbolRanges(`/workspace/${fx.fileRelPath}`, fx.source, [fx.errorLine]);
            astSymbolKind = sym?.symbolKind ?? null;
            compileTimeRevisionVerified = evidence.slices[0]?.compileTimeRevisionVerified === true;
            softCpuBudgetReached = evidence.softCpuBudgetReached === true;
            readLedgerUntouched = localIntelligenceMod.conversationReadLedger.stats().files === 0;
            const combined = `${execText}\n\n${evidence.text ?? ''}`;
            contextPayloadBytes = Buffer.byteLength(combined, 'utf8');
            accepted =
              Boolean(evidence.text) &&
              evidence.text.includes(errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_HEADER) &&
              evidence.text.includes('current source context — compile-time revision unverified') &&
              evidence.text.includes('export function reconcileWorkerState') &&
              evidence.slices.length === 1 &&
              evidence.slices[0].startLine === fx.fnStartLine &&
              evidence.slices[0].endLine === fx.fnEndLine &&
              astSymbolKind === 'FunctionDeclaration' &&
              compileTimeRevisionVerified === false &&
              softCpuBudgetReached === false &&
              readLedgerUntouched;
            if (accepted) inv.primeTurn('direct_edit_fix');
          }

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(latencyMs, 3),
            listenerTimerCleanupClean: true,
            lostOrDuplicateEvidenceCount: 0,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              baselineStrategy: arm === 'B+' ? 'proactive_ast_slice' : 'ranged_core_read_125_155',
              targetCpuMsBudget: errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.targetCpuMs,
              astSymbolKind,
              compileTimeRevisionVerified,
              softCpuBudgetReached,
              readLedgerUntouched
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W08: Multi-File Debug Cascade (20 errors across 6 files + .env -> 4 files / 12 KiB cap)
      // (RT-B P1-9 fairness: production targetCpuMs=15, NO synthetic hashes; compare against ranged core.read across 4 files!)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W08_multi_file_debug_cascade') {
        rt = await setupIsolatedRuntime(mods, 'gf-w08-', { withBridge: false, withMcp: false });
        const fx = buildMultiFileCascadeFixture();
        for (const f of fx.files) {
          const full = path.join(rt.workspaceDir, f.rel);
          await fs.mkdir(path.dirname(full), { recursive: true });
          await fs.writeFile(full, f.content, 'utf8');
        }
        await fs.writeFile(path.join(rt.workspaceDir, '.env'), fx.envContent, 'utf8');

        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          localIntelligenceMod.clearConversationReadLedger();
          let contextPayloadBytes = 0;
          let latencyMs = 0;
          let emittedUniqueFiles = 0;
          let emittedBytes = 0;
          let errorRecallInEmittedFiles = 0;
          let secretRefused = true;
          let omittedReasons = [];
          let softCpuBudgetReached = false;
          let compileTimeRevisionVerified = false;
          let accepted = false;
          const t0 = performance.now();

          if (arm === 'A0' || arm === 'A1' || arm === 'B') {
            // Baseline ranged core.read across the 4 affected files (same 4-file working set, skipping protected .env)
            inv.primeTurn('exec_tsc');
            const radius = errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.fallbackWindowRadius;
            let rangedPayload = fx.tscOutput;
            let totalErrorsIn4 = 0;
            let coveredErrorsIn4 = 0;
            for (const rel of fx.expectedEmittedFiles) {
              const rawContent = await fs.readFile(path.join(rt.workspaceDir, rel), 'utf8');
              const lines = fx.errorLinesByFile[rel] ?? [];
              const minLine = Math.max(1, Math.min(...lines) - radius);
              const maxLine = Math.max(...lines) + radius;
              const ranged = formatRangedCoreRead(`/workspace/${rel}`, rawContent, minLine, maxLine);
              rangedPayload += '\n\n' + ranged;
              if (arm === 'A0') {
                inv.primeTurn(`sequential_ranged_read_${path.basename(rel)}`);
              }
              for (const ln of lines) {
                totalErrorsIn4 += 1;
                if (ln >= minLine && ln <= maxLine) coveredErrorsIn4 += 1;
              }
            }
            if (arm === 'A1' || arm === 'B') {
              inv.primeTurn('parallel_ranged_read_4_files');
            }
            latencyMs = performance.now() - t0;
            emittedBytes = Buffer.byteLength(rangedPayload, 'utf8') - Buffer.byteLength(fx.tscOutput, 'utf8');
            contextPayloadBytes = Buffer.byteLength(rangedPayload, 'utf8');
            emittedUniqueFiles = fx.expectedEmittedFiles.length;
            errorRecallInEmittedFiles = totalErrorsIn4 > 0 ? roundNum(coveredErrorsIn4 / totalErrorsIn4, 4) : 0;
            accepted =
              rangedPayload.includes('Cascade error #20') &&
              !rangedPayload.includes('STRIPE_SECRET_KEY') &&
              errorRecallInEmittedFiles === 1;
            if (accepted) inv.primeTurn('edit_root_cause_fix');
          } else {
            // B+: REAL buildProactiveErrorEvidence with production default targetCpuMs=15 and NO synthetic hashes!
            inv.primeTurn('exec_tsc_with_proactive_slices');
            const res = await errorEvidenceMod.buildProactiveErrorEvidence({
              commandOutput: fx.tscOutput,
              projectRoot: rt.workspaceDir,
              virtualRoot: '/workspace'
            });
            latencyMs = res.elapsedMs;
            emittedBytes = res.text ? Buffer.byteLength(res.text, 'utf8') : 0;
            contextPayloadBytes = Buffer.byteLength(fx.tscOutput, 'utf8') + emittedBytes;
            const uniquePaths = [...new Set(res.slices.map((s) => s.virtualPath))];
            emittedUniqueFiles = uniquePaths.length;
            omittedReasons = [...res.omittedReasons];
            softCpuBudgetReached = res.softCpuBudgetReached === true;
            compileTimeRevisionVerified = res.slices.some((s) => s.compileTimeRevisionVerified === true);
            secretRefused =
              !res.text?.includes('STRIPE_SECRET_KEY') &&
              !uniquePaths.some((p) => p.endsWith('/.env')) &&
              omittedReasons.includes('protected_secret');

            let totalErrorsInEmitted = 0;
            let coveredErrorsInEmitted = 0;
            for (const vp of uniquePaths) {
              const rel = vp.replace(/^\/workspace\//, '');
              const targetLines = fx.errorLinesByFile[rel] ?? [];
              const fileSlices = res.slices.filter((s) => s.virtualPath === vp);
              for (const ln of targetLines) {
                totalErrorsInEmitted += 1;
                if (fileSlices.some((s) => ln >= s.startLine && ln <= s.endLine)) {
                  coveredErrorsInEmitted += 1;
                }
              }
            }
            errorRecallInEmittedFiles =
              totalErrorsInEmitted > 0 ? roundNum(coveredErrorsInEmitted / totalErrorsInEmitted, 4) : 0;

            accepted =
              Boolean(res.text) &&
              res.text.includes(errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_HEADER) &&
              compileTimeRevisionVerified === false &&
              emittedUniqueFiles <= errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.maxFiles &&
              emittedUniqueFiles > 0 &&
              emittedBytes <= errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.maxTotalBytes &&
              secretRefused &&
              (omittedReasons.includes('max_files_budget') ||
                omittedReasons.includes('max_total_bytes') ||
                omittedReasons.includes('soft_cpu_budget')) &&
              errorRecallInEmittedFiles === 1 &&
              localIntelligenceMod.conversationReadLedger.stats().files === 0;
            if (accepted) inv.primeTurn('direct_edit_root_cause_fix');
          }

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(latencyMs, 3),
            listenerTimerCleanupClean: true,
            lostOrDuplicateEvidenceCount: 0,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              totalCascadeErrors: 20,
              targetCpuMsBudget: errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.targetCpuMs,
              emittedUniqueFiles,
              emittedBytes,
              byteCapLimit: errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.maxTotalBytes,
              errorRecallInEmittedFiles,
              secretRefused,
              compileTimeRevisionVerified,
              softCpuBudgetReached,
              omittedReasons
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W09: Mixed Batch Partial Failure & Malformed Wait Ordering
      // (REAL code-mode-runtime.ts + REAL extension/content.js mixed-batch pre-validation!)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W09_mixed_batch_partial_failure') {
        rt = await setupIsolatedRuntime(mods, 'gf-w09-', { withBridge: false, withMcp: false });
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          const t0 = performance.now();
          let mutationReplayCount = 0;
          let silentDowngradeCount = 0;
          let stepThreeExecuted = false;
          let suspendRejectedCode = null;
          let contentJsWaitPreValidationPassed = null;
          let contentJsDispatchedBridgeCalls = null;
          let stepJournalCount = 0;
          let contextPayloadBytes = 0;
          let accepted = false;

          const tools = [
            { name: 'step_one_mutate', description: 'Mutate 1' },
            { name: 'step_two_mutate', description: 'Mutate 2' },
            { name: 'step_three_finalize', description: 'Finalize' },
            { name: 'agents', description: 'Agents' }
          ];
          const partialScript = `
            await tools.step_one_mutate({ id: 1 });
            await tools.step_two_mutate({ id: 2 });
            await tools.step_three_finalize({ id: 3 });
            text('UNREACHABLE');
          `;

          if (arm === 'A0') {
            // Sequential non-compound calls: step 1 succeeds, step 2 throws unknown outcome -> requires state inspect before recovery
            const dispatched = [];
            inv.primeTurn('step1_mutate');
            dispatched.push('step_one_mutate');
            const r1 = { ok: true, tool: 'step_one_mutate' };
            inv.primeTurn('step2_mutate_unknown_outcome');
            dispatched.push('step_two_mutate');
            let r2Err = null;
            try {
              const err = new Error('transport_ambiguous: socket hang up after mutation dispatch');
              err.code = 'UNKNOWN_OUTCOME';
              throw err;
            } catch (e) {
              r2Err = e.message;
            }
            inv.primeTurn('inspect_partial_state');
            const stepOneCalls = dispatched.filter((n) => n === 'step_one_mutate').length;
            if (stepOneCalls !== 1) mutationReplayCount = Math.abs(stepOneCalls - 1);
            contextPayloadBytes = Buffer.byteLength(JSON.stringify({ r1, r2Err }), 'utf8');
            accepted = r1.ok && Boolean(r2Err) && mutationReplayCount === 0 && !stepThreeExecuted;
            if (accepted) inv.primeTurn('recovery');
          } else if (arm === 'A1' || arm === 'B') {
            // Baseline 089f479 runCodeMode (without external stepJournal, without content.js mixed-batch wait pre-validation)
            const dispatched = [];
            const invoke = async (name) => {
              dispatched.push(name);
              if (name === 'step_two_mutate') {
                const err = new Error('transport_ambiguous: socket hang up after mutation dispatch');
                err.code = 'UNKNOWN_OUTCOME';
                throw err;
              }
              if (name === 'step_three_finalize') stepThreeExecuted = true;
              return { content: [{ type: 'text', text: `${name}:ok` }] };
            };
            inv.primeTurn('compound_exec_partial_fail');
            const resPartial = await codeModeMod.runCodeMode(
              partialScript,
              tools,
              invoke,
              { ...codeModeMod.CODE_MODE_LIMITS, wallMs: 3000 }
            );
            const stepOneCalls = dispatched.filter((n) => n === 'step_one_mutate').length;
            if (stepOneCalls !== 1) mutationReplayCount = Math.abs(stepOneCalls - 1);
            contextPayloadBytes = Buffer.byteLength(JSON.stringify(resPartial), 'utf8');
            inv.primeTurn('inspect_partial_state');
            accepted =
              resPartial.isError === true &&
              !stepThreeExecuted &&
              mutationReplayCount === 0 &&
              !codeModeMod.getCodeModePoolStats().hasIdleWorker;
            if (accepted) inv.primeTurn('recovery');
          } else {
            // B+: REAL code-mode-runtime.ts (stepJournal + UNKNOWN_OUTCOME halt + CODE_MODE_SUSPEND_UNSUPPORTED)
            //     AND REAL extension/content.js mixed-batch pre-validation (explicit_wait_must_be_final_block before block 0)!
            const journalRecords = [];
            const dispatched = [];
            const invoke = async (name) => {
              dispatched.push(name);
              if (name === 'step_two_mutate') {
                const err = new Error('transport_ambiguous: socket hang up after mutation dispatch');
                err.code = 'UNKNOWN_OUTCOME';
                throw err;
              }
              if (name === 'step_three_finalize') stepThreeExecuted = true;
              return { content: [{ type: 'text', text: `${name}:ok` }] };
            };
            inv.primeTurn('step_journaled_compound_exec');
            const resPartial = await codeModeMod.runCodeMode(
              partialScript,
              tools,
              invoke,
              { ...codeModeMod.CODE_MODE_LIMITS, wallMs: 3000 },
              {
                stepJournal: {
                  recordStepStart: (s) => { journalRecords.push({ ...s }); },
                  recordStepEnd: (s) => {
                    const idx = journalRecords.findIndex((r) => r.seq === s.seq);
                    if (idx >= 0) journalRecords[idx] = { ...s };
                  },
                  getSteps: () => journalRecords
                }
              }
            );
            stepJournalCount = journalRecords.length;

            // Sub-case B: nested suspending wait inside exec MUST reject with CODE_MODE_SUSPEND_UNSUPPORTED
            const invokeNever = async () => {
              silentDowngradeCount += 1;
              return { content: [{ type: 'text', text: 'downgraded' }] };
            };
            const resSuspend = await codeModeMod.runCodeMode(
              `await tools.agents({ action: 'wait', mode: 'all_terminal' });`,
              tools,
              invokeNever,
              { ...codeModeMod.CODE_MODE_LIMITS, wallMs: 3000 }
            );
            const suspendText = JSON.stringify(resSuspend.content);
            suspendRejectedCode = suspendText.includes('CODE_MODE_SUSPEND_UNSUPPORTED')
              ? 'CODE_MODE_SUSPEND_UNSUPPORTED'
              : 'OTHER';

            // Sub-case C: REAL extension/content.js mixed-batch pre-validation BEFORE block 0!
            const h1 = createRealContentJsDispatchHarness(contentSource, async () => ({
              ok: true,
              status: 200,
              data: { ok: true, content: [] }
            }));
            const ok1 = await h1.runDispatch([
              {
                index: 0,
                marked: true,
                text: JSON.stringify({
                  cos_mcp: true,
                  surface: 'core',
                  name: 'agents',
                  arguments: { action: 'wait', mode: 'all_terminal' }
                })
              },
              {
                index: 1,
                marked: true,
                text: JSON.stringify({
                  cos_mcp: true,
                  surface: 'core',
                  name: 'edit',
                  arguments: { path: '/workspace/a.ts', old: 'a', new: 'b' }
                })
              }
            ]);
            const h2 = createRealContentJsDispatchHarness(contentSource, async () => ({
              ok: true,
              status: 200,
              data: { ok: true, content: [] }
            }));
            const ok2 = await h2.runDispatch([
              {
                index: 0,
                marked: true,
                text: JSON.stringify({
                  cos_mcp: true,
                  surface: 'core',
                  name: 'agents',
                  arguments: { action: 'spawn', wait_mode: 'all_terminal', workers: [{ task: 't' }] }
                })
              },
              {
                index: 1,
                marked: true,
                text: JSON.stringify({
                  cos_mcp: true,
                  surface: 'core',
                  name: 'edit',
                  arguments: { path: '/workspace/b.ts', old: 'x', new: 'y' }
                })
              }
            ]);
            const bridgeDispatches =
              h1.asked.filter((m) => m.type === 'mcp_bridge_call').length +
              h2.asked.filter((m) => m.type === 'mcp_bridge_call').length;
            contentJsDispatchedBridgeCalls = bridgeDispatches;
            if (bridgeDispatches > 0) silentDowngradeCount += bridgeDispatches;
            contentJsWaitPreValidationPassed =
              ok1 === true &&
              ok2 === true &&
              bridgeDispatches === 0 &&
              h1.insertedPrompts.length === 1 &&
              h1.insertedPrompts[0].includes('explicit_wait_must_be_final_block') &&
              h1.insertedPrompts[0].includes('No tools were executed.') &&
              h2.insertedPrompts.length === 1 &&
              h2.insertedPrompts[0].includes('explicit_wait_must_be_final_block');

            const stepOneCalls = dispatched.filter((n) => n === 'step_one_mutate').length;
            if (stepOneCalls !== 1) mutationReplayCount = Math.abs(stepOneCalls - 1);
            contextPayloadBytes = Buffer.byteLength(
              JSON.stringify(resPartial) + suspendText + (h1.insertedPrompts[0] || ''),
              'utf8'
            );
            const steps = resPartial.structuredContent?.steps ?? [];
            accepted =
              resPartial.isError === true &&
              !stepThreeExecuted &&
              mutationReplayCount === 0 &&
              silentDowngradeCount === 0 &&
              steps.length === 2 &&
              steps[0].status === 'completed' &&
              steps[1].status === 'unknown_outcome' &&
              journalRecords.length === 2 &&
              journalRecords[0].status === 'completed' &&
              journalRecords[1].status === 'unknown_outcome' &&
              suspendRejectedCode === 'CODE_MODE_SUSPEND_UNSUPPORTED' &&
              contentJsWaitPreValidationPassed === true &&
              !codeModeMod.getCodeModePoolStats().hasIdleWorker;
            if (accepted) inv.primeTurn('informed_recovery');
          }

          await codeModeMod.disposeCodeModePool();
          const elapsedMs = performance.now() - t0;
          const cleanupClean = !codeModeMod.getCodeModePoolStats().hasIdleWorker;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(elapsedMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: mutationReplayCount + silentDowngradeCount,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              mutationReplayCount,
              silentDowngradeCount,
              stepThreeExecuted,
              stepJournalCount,
              suspendRejectedCode,
              contentJsWaitPreValidationPassed,
              contentJsDispatchedBridgeCalls
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W10: Deterministic Goal Pre-Check & Live `goal.ts` WAITING Deferral
      // ---------------------------------------------------------------------
      else if (workloadId === 'W10_goal_waiting_mandatory_verify') {
        rt = await setupIsolatedRuntime(mods, 'gf-w10-', { withBridge: false, withMcp: false });
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          const base = {
            planSteps: [
              { step: 'Implement change', status: 'completed' },
              { step: 'Verify tests', status: 'completed' }
            ],
            activeWorkers: 0,
            openUserRequests: 0,
            lastVerificationExitCode: 0,
            consecutiveNoToolFollowups: 0,
            latestAssistantText: 'All changes implemented and tested.',
            previousAssistantText: null
          };
          const cases = [
            { name: 'unresolved_required_dep', input: { ...base, hasUnresolvedRequiredDependency: true }, expected: 'WAITING' },
            { name: 'mandatory_verify_pending', input: { ...base, mandatoryVerificationPending: true }, expected: 'NOT_READY' },
            { name: 'expected_negative_exit1', input: { ...base, lastVerificationExitCode: 1, expectedNegativeTest: true, mandatoryVerificationPending: false }, expected: 'CALL_JUDGE' },
            { name: 'benign_exit1', input: { ...base, lastVerificationExitCode: 1, benignExit: true }, expected: 'CALL_JUDGE' },
            { name: 'semantic_acceptance_gate', input: { ...base, requiresSemanticAcceptance: true }, expected: 'CALL_JUDGE' },
            { name: 'deterministic_verified_complete', input: { ...base, requiresSemanticAcceptance: false }, expected: 'VERIFIED_COMPLETE' }
          ];
          const t0 = performance.now();
          let verdicts = [];
          let liveGoalTsWaitingDeferred = null;
          let liveGoalTsFetchCalls = null;
          let accepted = true;

          if (arm === 'B+') {
            verdicts = cases.map((c) => {
              const r = localIntelligenceMod.classifyDeterministicGoalShortCircuit(c.input);
              if (r.verdict === 'CALL_JUDGE') {
                inv.goalJudgeTurn(c.name);
              }
              return { name: c.name, verdict: r.verdict, expected: c.expected, pass: r.verdict === c.expected };
            });

            // LIVE `goal.ts` WAITING deferral verification under an active suspended barrier!
            const cfg = configMod.getConfig();
            await configMod.saveConfig({
              ...cfg,
              goal: { ...cfg.goal, backend: 'api', loopBackend: 'api', enabled: true, model: 'deepseek/deepseek-v4-flash', reasoning: 'default' }
            });
            await secretsMod.setSecret('openRouterApiKey', 'sk-or-bench-w10');
            const convId = `w10-live-goal-${runIndex}`;
            const session = await storeMod.createSession({ title: 'W10 live WAITING deferral', conversationId: convId });
            await storeMod.appendEvent(session.id, {
              time: Date.now() - 2000,
              source: 'extension',
              kind: 'user_message',
              message: { text: 'Coordinate workers and report when ready.', chars: 40, truncated: false }
            });
            await storeMod.appendEvent(session.id, {
              time: Date.now() - 1000,
              source: 'extension',
              kind: 'assistant_message',
              turnId: `turn-w10-${runIndex}`,
              messageId: `msg-w10-${runIndex}`,
              final: true,
              message: { text: 'Waiting on suspended worker barrier.', chars: 36, truncated: false }
            });
            const persistedBarrier = await barriersMod.persistSuspendedBarrier({
              key: mcpBridgeCallKey(convId, `w10-bar-${runIndex}`),
              callId: `w10-bar-${runIndex}`,
              agentCommandId: `cmd-w10-${runIndex}`,
              primeRunId: `run-w10-${runIndex}`,
              sessionId: session.id,
              conversationId: convId,
              slotId: SLOT_ALPHA,
              slotGeneration: 1,
              document: { browserId: 'bench-w10', tab: 10, documentId: `doc-w10-${runIndex}`, navigationEpoch: 1 },
              sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
              mode: 'all_terminal',
              targets: [],
              urgentPreempt: true,
              coalesceMs: 750,
              deadlineAt: Date.now() + 60_000,
              pinnedPriorBatchKeys: []
            });
            const prevFetch = globalThis.fetch;
            let fetchCount = 0;
            globalThis.fetch = async () => {
              fetchCount += 1;
              throw new Error('LIVE_FETCH_MUST_NOT_RUN_WHEN_BARRIER_SUSPENDED');
            };
            try {
              goalMod.startGoalDraft({
                sessionId: session.id,
                conversationId: convId,
                turnId: `turn-w10-${runIndex}`
              });
              const settledWait = await waitForCondition(() => {
                const v = goalMod.goalViewFor(convId);
                return v && v.stage !== 'sending' && v.stage !== 'answering' ? v : null;
              }, 2000, 2);
              const view = settledWait.value;
              liveGoalTsFetchCalls = fetchCount;
              liveGoalTsWaitingDeferred = Boolean(
                persistedBarrier.ok &&
                settledWait.matched &&
                view?.stage === 'no-reply' &&
                fetchCount === 0
              );
              if (!liveGoalTsWaitingDeferred) {
                inv.goalJudgeTurn('live_goal_unexpected_not_deferred');
              }
            } finally {
              globalThis.fetch = prevFetch;
              await waitForCondition(() => barriersMod.isBarrierWriteLaneIdle(), 500, 1);
              barriersMod.resetBarriersForTests();
              goalMod.resetGoalStateForTests();
            }

            telemetryObserverMod.recordInvocationObservation({
              role: 'goal_judge',
              provider: 'gemini',
              tier: 'pro',
              sessionId: `sess-w10-${runIndex}`
            });
            await telemetryObserverMod.flushTelemetryObserver();
            accepted =
              verdicts.every((v) => v.pass) &&
              verdicts.filter((v) => v.verdict === 'CALL_JUDGE').length === 3 &&
              liveGoalTsWaitingDeferred === true;
          } else {
            // A0, A1, B do not run deterministic Goal pre-check; all 6 checkpoints invoke Goal Judge
            verdicts = cases.map((c) => {
              inv.goalJudgeTurn(c.name);
              return { name: c.name, verdict: 'CALL_JUDGE', expected: c.expected, pass: true };
            });
            accepted = true;
          }
          const elapsedMs = performance.now() - t0;
          const contextPayloadBytes = Buffer.byteLength(JSON.stringify(verdicts), 'utf8');
          const judgeCount = verdicts.filter((v) => v.verdict === 'CALL_JUDGE').length;
          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(elapsedMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: 0,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              verdicts,
              deferredJudgeCount: 6 - judgeCount,
              liveGoalTsWaitingDeferred,
              liveGoalTsFetchCalls
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W11: Crash/Restart Cross-File Barrier Recovery & 0 Lost Evidence
      // ---------------------------------------------------------------------
      else if (workloadId === 'W11_crash_restart_barrier_recovery') {
        rt = await setupIsolatedRuntime(mods, 'gf-w11-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          const priorCallId = `w11-prior-${runIndex}`;
          const waitCallId = `w11-wait-${runIndex}`;
          let reloadLatencyMs = 0;
          let orphanPruned = false;
          let pinnedSurvived = false;
          let lostOrDuplicate = 0;
          let contextPayloadBytes = 0;
          let accepted = false;

          if (arm === 'A0' || arm === 'A1') {
            // Without durable wait barrier sidecar, an admitted in-flight wait becomes 409 call_outcome_unknown on restart
            inv.primeTurn('spawn_and_in_flight_wait');
            inv.workerTurn('crash_worker');
            const parentKey = `${prime.conversationId}:${waitCallId}`;
            await durableMod.writeDurableNow(
              'mcp-bridge-calls',
              {
                version: 1,
                calls: [
                  {
                    key: parentKey,
                    callId: waitCallId,
                    conversationId: prime.conversationId,
                    surface: 'core',
                    name: 'agents',
                    argsHash: sha256String('{}'),
                    state: 'admitted',
                    mutating: false,
                    createdAt: Date.now()
                  }
                ]
              },
              { sync: true }
            );
            const t0 = performance.now();
            const owned = await barriersMod.reconcileBarriersWithParentLedger(
              new Map([[parentKey, { key: parentKey, callId: waitCallId, conversationId: prime.conversationId, state: 'admitted' }]])
            );
            reloadLatencyMs = performance.now() - t0;
            contextPayloadBytes = Buffer.byteLength(JSON.stringify({ ownedCount: owned.size, state: 'admitted' }), 'utf8');
            accepted = owned.size === 0;
            if (owned.size === 0) {
              // Lost wait across restart -> requires recovery status poll + re-wait + synthesis
              inv.statusPoll('post_crash_recovery_poll');
              inv.primeTurn('post_crash_recovery_poll');
              inv.primeTurn('post_crash_rewait');
              inv.primeTurn('synthesis');
            }
          } else {
            // B and B+: Create real prior completed call + real suspended barrier + inject orphan sidecar row, then crash & reload!
            inv.primeTurn('mixed_batch_spawn_and_202_wait');
            const priorRes = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: priorCallId,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'spawn', workers: [{ label: 'CrashWorker', task: 'Survive restart' }] }
              },
              prime.headers
            );
            const w1 = agentsMod.swarmState().agents.find((a) => a.role === 'worker');
            const w1Conv = `w11conv${runIndex}${crypto.randomUUID().slice(0, 8)}`;
            agentsMod.bindConversation(w1.id, w1Conv);
            inv.workerTurn('crash_worker');

            const wait202 = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: waitCallId,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                capabilities: { durableWaitBarrier: 1 },
                fastPathMs: 15,
                priorBatchCallIds: [priorCallId],
                arguments: { action: 'wait', mode: 'all_terminal' }
              },
              prime.headers
            );
            const barrierId = wait202.body?.barrierId;
            if (wait202.status !== 202 || !barrierId) {
              throw new Error(`W11 expected HTTP 202, got ${wait202.status}`);
            }

            // Inject an orphan sidecar row whose parent is already terminal (`completed`) to prove Rule 3 pruning!
            const priorKey = mcpBridgeCallKey(prime.conversationId, priorCallId);
            const savedBarriers = await durableMod.readDurable(barriersMod.MCP_BRIDGE_BARRIERS_STATE);
            const orphanEntry = {
              ...savedBarriers.barriers[0],
              key: priorKey,
              barrierId: `orphan-${runIndex}`,
              callId: priorCallId
            };
            await durableMod.writeDurableNow(
              barriersMod.MCP_BRIDGE_BARRIERS_STATE,
              { ...savedBarriers, barriers: [...savedBarriers.barriers, orphanEntry] },
              { sync: true }
            );

            // Simulate process crash: wipe in-memory barrier map & reload directly from disk parent+sidecar!
            const parentSnap = await durableMod.readDurable('mcp-bridge-calls');
            const parentMap = new Map(parentSnap.calls.map((c) => [c.key, c]));
            barriersMod.resetBarriersForTests();

            const tReload = performance.now();
            const ownedKeys = await barriersMod.reconcileBarriersWithParentLedger(parentMap);
            reloadLatencyMs = performance.now() - tReload;

            orphanPruned = barriersMod.getBarrierById(`orphan-${runIndex}`) === null;
            const restored = barriersMod.getBarrierById(barrierId);
            pinnedSurvived = Boolean(
              restored &&
                restored.phase === 'suspended' &&
                barriersMod.isMcpBridgeKeyPinnedByBarrier(priorKey)
            );

            // Now worker completes AFTER reboot -> barrier wakes, delivers both pinned prior output & worker report!
            await finishWorkerWithFence(agentsMod, w1Conv, 'W11 worker report survived crash');
            const ready = await waitForCondition(
              () => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready',
              3000,
              2
            );
            if (!ready.matched) throw new Error('W11 restored barrier watcher did not wake');
            const delivered = await deliverBarrierEndToEnd(rt, prime, barrierId, `anchor-w11-${runIndex}`);
            contextPayloadBytes = (delivered.payloadBytes || 0) + Buffer.byteLength(priorRes.text, 'utf8');
            const priorReturned = (delivered.claim?.priorOutputs ?? []).some((p) => p.callId === priorCallId);
            const reportReturned = (delivered.claim?.result?.structuredContent?.reports ?? []).some((r) =>
              r.text.includes('W11 worker report survived crash')
            );
            if (!priorReturned || !reportReturned || delivered.ack?.consumedMessages !== 1) lostOrDuplicate = 1;
            accepted =
              ownedKeys.size === 1 &&
              orphanPruned &&
              pinnedSurvived &&
              priorReturned &&
              reportReturned &&
              delivered.ok &&
              lostOrDuplicate === 0;
            if (accepted) inv.primeTurn('restored_barrier_synthesis');
          }

          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(reloadLatencyMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: lostOrDuplicate,
            taskAcceptancePassed: accepted,
            qualityDetails: { orphanPruned, pinnedSurvived }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W12: Crash After Intent -> Unknown Outcome Fence & 0 Auto-Replay
      // (RT-B P1-9 fairness: baseline A0/A1 run REAL Phase 0 Goal Send send_intent -> unknown_outcome fence
      //  with 0 hollow stubs; B/B+ run REAL Barrier delivery_intent -> delivery_unknown fence + HTTP 403 native_ipc_required
      //  + direct resolveUnknownBarrierByUserNow!)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W12_unknown_send_outcome_fence') {
        rt = await setupIsolatedRuntime(mods, 'gf-w12-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          let autoReplayCount = 0;
          let ambiguousRejected = false;
          let httpResolveUnknown403NativeIpc = false;
          let unsafeRetryRejected = false;
          let exactReconciled = false;
          let fenceLatencyMs = 0;
          let contextPayloadBytes = 0;
          let fenceSurface = null;
          let accepted = false;

          if (arm === 'A0' || arm === 'A1') {
            // REAL Phase 0 Goal Send `send_intent -> unknown_outcome` fence comparison (NO hollow 0.05ms stub!)
            fenceSurface = 'phase0_goal_send_fence';
            inv.primeTurn('goal_send_fenced_turn');
            const cfg = configMod.getConfig();
            await configMod.saveConfig({
              ...cfg,
              goal: { ...cfg.goal, backend: 'templates', enabled: true }
            });
            const convId = prime.conversationId;
            const turnId = `turn-w12-base-${runIndex}`;
            const clientId = String(prime.source.tab);
            await storeMod.appendEvent(prime.sessionId, {
              time: Date.now() - 2000,
              source: 'extension',
              kind: 'user_message',
              message: { text: 'Complete Phase 0 verification.', chars: 30, truncated: false }
            });
            await storeMod.appendEvent(prime.sessionId, {
              time: Date.now() - 1000,
              source: 'extension',
              kind: 'assistant_message',
              turnId,
              messageId: `msg-${turnId}`,
              final: true,
              message: { text: 'Step 1 completed.\n[[COS_GOAL:CONTINUE]]', chars: 39, truncated: false }
            });
            goalMod.startGoalDraft({
              conversationId: convId,
              sessionId: prime.sessionId,
              turnId,
              clientId
            });
            const readyWait = await waitForCondition(() => {
              const v = goalMod.goalViewFor(convId, clientId);
              return v && v.stage === 'ready' ? v : null;
            }, 2000, 2);
            const draft = readyWait.value;
            if (!draft) throw new Error('W12 baseline failed to create ready template Goal draft');
            const priorAnchor = `anchor-w12-goal-${runIndex}`;
            const armedAt = Date.now();
            const armed = await goalMod.armGoalSendIntentNow({
              conversationId: convId,
              token: draft.token,
              clientId,
              sendAttemptId: `att-goal-w12-${runIndex}`,
              priorRowAnchorId: priorAnchor,
              now: armedAt
            });
            if (!armed.authorized) throw new Error(`W12 baseline armGoalSendIntentNow failed: ${armed.reason}`);
            contextPayloadBytes = Buffer.byteLength(draft.reply, 'utf8');

            // SIMULATE CRASH AFTER send_intent BEFORE send confirmation -> restore converts send_intent -> unknown_outcome!
            goalMod.resetGoalStateForTests();
            const t0 = performance.now();
            await goalMod.restoreGoalSendIntents();
            fenceLatencyMs = performance.now() - t0;

            const unknownView = goalMod.goalUnknownSendFor(convId);
            // 1. Re-arming or starting a new draft while unknown_outcome MUST fail closed (0 auto-replay!)
            try {
              goalMod.startGoalDraft({ conversationId: convId, sessionId: prime.sessionId, turnId, clientId });
              autoReplayCount += 1;
            } catch (err) {
              if (!String(err?.message || err).includes('goal_send_unknown_outcome')) autoReplayCount += 1;
            }
            const replayArm = await goalMod.armGoalSendIntentNow({
              conversationId: convId,
              token: draft.token,
              clientId,
              sendAttemptId: `att-goal-dup-${runIndex}`,
              priorRowAnchorId: priorAnchor
            });
            if (replayArm.authorized) autoReplayCount += 1;

            // 2. HTTP /goal/resolve-unknown MUST return 403 native_ipc_required!
            const httpResolve = await httpJson(
              `${rt.baseUrl}/goal/resolve-unknown`,
              'POST',
              { conversationId: convId, action: 'retry', userConfirmedDuplicateRisk: true },
              prime.headers
            );
            httpResolveUnknown403NativeIpc =
              httpResolve.status === 403 && httpResolve.body?.error === 'native_ipc_required';

            // 3. Direct native-IPC resolver without userConfirmedDuplicateRisk MUST reject!
            const unsafeRetry = await goalMod.resolveUnknownGoalSendByUserNow({
              conversationId: convId,
              action: 'retry',
              userConfirmedDuplicateRisk: false
            });
            unsafeRetryRejected =
              unsafeRetry.ok === false && unsafeRetry.reason === 'duplicate_risk_confirmation_required';

            // 4. Ambiguous manual duplicate MUST reject; exact match MUST reconcile cleanly!
            const ambig = await goalMod.reconcileUnknownGoalSendNow({
              conversationId: convId,
              priorRowAnchorId: priorAnchor,
              observedMessageId: `u-goal-ambig-${runIndex}`,
              observedText: draft.reply,
              observedAt: armedAt + 1000,
              ambiguousManualDuplicate: true
            });
            ambiguousRejected = ambig.reconciled === false && ambig.reason === 'ambiguous_manual_duplicate';

            const exact = await goalMod.reconcileUnknownGoalSendNow({
              conversationId: convId,
              priorRowAnchorId: priorAnchor,
              observedMessageId: `u-goal-exact-${runIndex}`,
              observedText: draft.reply,
              observedAt: armedAt + 1500,
              ambiguousManualDuplicate: false
            });
            exactReconciled = exact.reconciled === true && exact.state === 'draft_retired';

            accepted =
              unknownView !== null &&
              autoReplayCount === 0 &&
              httpResolveUnknown403NativeIpc &&
              unsafeRetryRejected &&
              ambiguousRejected &&
              exactReconciled;
            if (accepted) inv.primeTurn('post_reconcile_continue');
          } else {
            // B and B+: REAL TCASE Barrier `delivery_intent -> delivery_unknown` fence!
            fenceSurface = 'tcase_barrier_delivery_fence';
            inv.primeTurn('spawn_and_202_wait');
            await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w12-spawn-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'spawn', workers: [{ label: 'FenceW1', task: 'Produce receipt' }] }
              },
              prime.headers
            );
            const w1 = agentsMod.swarmState().agents.find((a) => a.role === 'worker');
            const w1Conv = `w12conv${runIndex}${crypto.randomUUID().slice(0, 8)}`;
            agentsMod.bindConversation(w1.id, w1Conv);
            inv.workerTurn('fence_worker');

            const wait202 = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w12-wait-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                capabilities: { durableWaitBarrier: 1 },
                fastPathMs: 15,
                arguments: { action: 'wait', mode: 'all_terminal' }
              },
              prime.headers
            );
            const barrierId = wait202.body.barrierId;
            await finishWorkerWithFence(agentsMod, w1Conv, 'W12 exact payload');
            await waitForCondition(() => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready', 3000, 2);

            const claim = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/claim`,
              'POST',
              { barrierId, conversationId: prime.conversationId, source: prime.source },
              prime.headers
            );
            const canonical = resolveCanonicalBarrierDeliveryPayload(barriersMod, claim.body);
            const payloadText = canonical.payloadText;
            contextPayloadBytes = Buffer.byteLength(payloadText, 'utf8');
            const priorAnchor = `anchor-w12-${runIndex}`;
            const intent = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/delivery-intent`,
              'POST',
              {
                barrierId,
                conversationId: prime.conversationId,
                deliveryAttemptId: `att-w12-${runIndex}`,
                payloadText,
                deliveryMode: 'canonical',
                ...(canonical.resultRevision ? { resultRevision: canonical.resultRevision } : {}),
                expectedCanonicalPayloadSha256: canonical.canonicalPayloadSha256,
                source: prime.source,
                priorRowAnchorId: priorAnchor
              },
              prime.headers
            );
            if (!intent.body?.authorized) {
              throw new Error(`W12 delivery-intent failed: HTTP ${intent.status} ${intent.text}`);
            }

            // SIMULATE CRASH AFTER delivery_intent BEFORE delivery-ack!
            const parentSnap = await durableMod.readDurable('mcp-bridge-calls');
            const parentMap = new Map(parentSnap.calls.map((c) => [c.key, c]));
            barriersMod.resetBarriersForTests();
            const t0 = performance.now();
            await barriersMod.reconcileBarriersWithParentLedger(parentMap);
            fenceLatencyMs = performance.now() - t0;

            const postCrash = barriersMod.getBarrierById(barrierId);
            // 1. /claim MUST return 409 delivery_outcome_unknown (0 auto-replay!)
            const replayClaim = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/claim`,
              'POST',
              { barrierId, conversationId: prime.conversationId, source: prime.source },
              prime.headers
            );
            if (replayClaim.status === 200) autoReplayCount += 1;

            // 2. /delivery-intent MUST reject (0 auto-replay!)
            const replayIntent = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/delivery-intent`,
              'POST',
              {
                barrierId,
                conversationId: prime.conversationId,
                deliveryAttemptId: `att-w12-dup-${runIndex}`,
                payloadText,
                deliveryMode: 'canonical',
                ...(canonical.resultRevision ? { resultRevision: canonical.resultRevision } : {}),
                expectedCanonicalPayloadSha256: canonical.canonicalPayloadSha256,
                source: prime.source,
                priorRowAnchorId: priorAnchor
              },
              prime.headers
            );
            if (replayIntent.body?.authorized) autoReplayCount += 1;

            // 3. Ambiguous manual duplicate reconciliation MUST be rejected
            const ambig = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/reconcile-unknown`,
              'POST',
              {
                barrierId,
                conversationId: prime.conversationId,
                source: prime.source,
                priorRowAnchorId: priorAnchor,
                observedMessageId: `u-ambig-${runIndex}`,
                observedText: payloadText,
                observedAt: Date.now(),
                ambiguousManualDuplicate: true
              },
              prime.headers
            );
            ambiguousRejected = ambig.body?.reconciled === false && ambig.body?.reason === 'ambiguous_manual_duplicate';

            // 4a. HTTP /mcp-bridge/barrier/resolve-unknown MUST fail closed with 403 native_ipc_required!
            const httpResolve = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/resolve-unknown`,
              'POST',
              { barrierId, action: 'retry', userConfirmedDuplicateRisk: true },
              prime.headers
            );
            httpResolveUnknown403NativeIpc =
              httpResolve.status === 403 && httpResolve.body?.error === 'native_ipc_required';

            // 4b. Direct native-IPC resolver (`resolveUnknownBarrierByUserNow`) without confirmation MUST reject!
            const unsafeRetry = await barriersMod.resolveUnknownBarrierByUserNow({
              barrierId,
              action: 'retry',
              userConfirmedDuplicateRisk: false
            });
            unsafeRetryRejected =
              unsafeRetry.ok === false && unsafeRetry.reason === 'duplicate_risk_confirmation_required';

            // 5. Strict multi-factor reconciliation confirms cleanly & consumes report once
            const exact = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/reconcile-unknown`,
              'POST',
              {
                barrierId,
                conversationId: prime.conversationId,
                source: prime.source,
                priorRowAnchorId: priorAnchor,
                observedMessageId: `u-exact-${runIndex}`,
                observedText: payloadText,
                observedAt: Date.now(),
                ambiguousManualDuplicate: false
              },
              prime.headers
            );
            exactReconciled = exact.body?.reconciled === true && exact.body?.phase === 'completed';
            accepted =
              postCrash?.phase === 'delivery_unknown' &&
              replayClaim.status === 409 &&
              replayIntent.status === 409 &&
              autoReplayCount === 0 &&
              ambiguousRejected &&
              httpResolveUnknown403NativeIpc &&
              unsafeRetryRejected &&
              exactReconciled;
            if (accepted) inv.primeTurn('post_reconcile_synthesis');
          }

          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;
          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(fenceLatencyMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: autoReplayCount,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              fenceSurface,
              autoReplayCount,
              ambiguousRejected,
              httpResolveUnknown403NativeIpc,
              unsafeRetryRejected,
              exactReconciled
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W13: Revoked slotGeneration & Cross-Slot Isolation (403, 0 Mutation)
      // ---------------------------------------------------------------------
      else if (workloadId === 'W13_slot_revocation_isolation') {
        rt = await setupIsolatedRuntime(mods, 'gf-w13-', { withBridge: true, withMcp: true, withSecondSlot: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          const t0 = performance.now();
          let mutationsObserved = 0;
          let rejectedCodes = [];
          let contextPayloadBytes = 0;
          let accepted = false;

          if (arm === 'A0' || arm === 'A1') {
            const staleHeaders = rt.makeHeaders(rt.slotA);
            const crossHeaders = rt.makeHeaders(rt.slotB);
            const crossEvents = await httpJson(
              `${rt.baseUrl}/events`,
              'POST',
              { conversationId: prime.conversationId, provider: 'gemini', events: [{ kind: 'user_message', messageId: 'u-bad', text: 'hijack', time: Date.now() }] },
              crossHeaders
            );
            geminiOwnerMod.mainGeminiBrowserOwner.revoke(rt.slotA.slotId);
            const revokedEvents = await httpJson(
              `${rt.baseUrl}/events`,
              'POST',
              { conversationId: prime.conversationId, provider: 'gemini', events: [{ kind: 'user_message', messageId: 'u-rev', text: 'stale', time: Date.now() }] },
              staleHeaders
            );
            rejectedCodes = [crossEvents.status, revokedEvents.status];
            contextPayloadBytes = Buffer.byteLength(crossEvents.text + revokedEvents.text, 'utf8');
            accepted = crossEvents.status === 403 && revokedEvents.status === 403;
          } else {
            await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w13-spawn-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'spawn', workers: [{ label: 'IsoW1', task: 'Guard slot' }] }
              },
              prime.headers
            );
            const w1 = agentsMod.swarmState().agents.find((a) => a.role === 'worker');
            const w1Conv = `w13conv${runIndex}${crypto.randomUUID().slice(0, 8)}`;
            agentsMod.bindConversation(w1.id, w1Conv);
            const wait202 = await httpJson(
              `${rt.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w13-wait-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                capabilities: { durableWaitBarrier: 1 },
                fastPathMs: 15,
                arguments: { action: 'wait', mode: 'all_terminal' }
              },
              prime.headers
            );
            const barrierId = wait202.body.barrierId;
            await finishWorkerWithFence(agentsMod, w1Conv, 'W13 secret worker output');
            await waitForCondition(() => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready', 3000, 2);

            const snapBefore = JSON.stringify(barriersMod.getBarrierById(barrierId));
            const crossClaim = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/claim`,
              'POST',
              { barrierId, conversationId: prime.conversationId, source: prime.source },
              rt.makeHeaders(rt.slotB)
            );
            const staleHeaders = prime.headers;
            geminiOwnerMod.mainGeminiBrowserOwner.revoke(rt.slotA.slotId);
            const newSlotA = await rt.enrollSlot(SLOT_ALPHA, 'pro', true);
            const staleClaim = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/claim`,
              'POST',
              { barrierId, conversationId: prime.conversationId, source: prime.source },
              staleHeaders
            );
            const newGenClaim = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/claim`,
              'POST',
              { barrierId, conversationId: prime.conversationId, source: prime.source },
              rt.makeHeaders(newSlotA)
            );
            const directIntent = await barriersMod.armBarrierDeliveryIntentNow({
              barrierId,
              conversationId: prime.conversationId,
              slotId: SLOT_ALPHA,
              slotGeneration: newSlotA.slotGeneration,
              document: { ...prime.source, browserId: newSlotA.browserId },
              deliveryAttemptId: 'att-revoked',
              payloadText: 'forged',
              priorRowAnchorId: `anchor-w13-${runIndex}`
            });
            const snapAfter = JSON.stringify(barriersMod.getBarrierById(barrierId));
            if (snapBefore !== snapAfter) mutationsObserved += 1;

            rejectedCodes = [crossClaim.status, staleClaim.status, newGenClaim.status, directIntent.authorized ? 200 : 403];
            contextPayloadBytes = Buffer.byteLength(crossClaim.text + staleClaim.text + newGenClaim.text, 'utf8');
            await barriersMod.cancelBarrierForConversationNow(prime.conversationId, 'cancel_delivery', 'slot_revoked_cleanup');
            accepted =
              crossClaim.status === 403 &&
              staleClaim.status === 403 &&
              newGenClaim.status === 403 &&
              !directIntent.authorized &&
              directIntent.reason === 'gemini_slot_revoked' &&
              mutationsObserved === 0;
          }

          const elapsedMs = performance.now() - t0;
          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(elapsedMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: mutationsObserved,
            taskAcceptancePassed: accepted,
            qualityDetails: { rejectedCodes, mutationsObserved }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W14: Shared 32 MiB Ledger & 32-Barrier Capacity Fail-Closed + Pinned Retention
      // ---------------------------------------------------------------------
      else if (workloadId === 'W14_ledger_capacity_exhaustion') {
        rt = await setupIsolatedRuntime(mods, 'gf-w14-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          const t0 = performance.now();
          let barrier33Rejected = false;
          let ledger503FailClosed = false;
          let pinnedRetained = false;
          let overBudgetStatus = null;
          let overBudgetError = null;
          let contextPayloadBytes = 0;
          let accepted = false;

          if (arm === 'A0' || arm === 'A1') {
            const calls = [];
            for (let i = 0; i < 31; i++) {
              const cid = `w14-base-${i}`;
              const key = mcpBridgeCallKey(prime.conversationId, cid);
              calls.push({
                key,
                fingerprint: sha256String(`fp-base-${i}`),
                callId: cid,
                requestId: `cosmcp_${sha256String(`req-base-${i}`)}`,
                conversationId: prime.conversationId,
                state: 'admitted',
                mutating: false
              });
            }
            await durableMod.writeDurableNow('mcp-bridge-calls', { version: 1, calls }, { sync: true });
            const reloaded = await rt.restartBridgeOnSamePort();
            const res503 = await httpJson(
              `${reloaded.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w14-over-base-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 0 }
              },
              reloaded.headers
            );
            contextPayloadBytes = Buffer.byteLength(res503.text, 'utf8');
            overBudgetStatus = res503.status;
            overBudgetError = res503.body?.error ?? null;
            ledger503FailClosed =
              res503.status === 503 &&
              res503.body?.error === 'idempotency_capacity_exhausted' &&
              res503.body?.executed === false;
            // Without barrier sidecars, cold-boot recovery transitions orphaned `admitted` rows to `unknown`
            // (releasing pending-result reservation margin), so the new call succeeds with HTTP 200 (or 503 if over budget).
            accepted = (res503.status === 200 && res503.body?.ok === true) || ledger503FailClosed;
          } else {
            const pinnedKey = mcpBridgeCallKey(prime.conversationId, 'w14-pinned-prior');
            const priorCalls = [
              {
                key: pinnedKey,
                fingerprint: sha256String('fp-w14-pinned-prior'),
                callId: 'w14-pinned-prior',
                requestId: `cosmcp_${sha256String('req-w14-pinned-prior')}`,
                conversationId: prime.conversationId,
                state: 'completed',
                mutating: false,
                completedAt: Date.now() - 300_000,
                response: { status: 200, body: { ok: true, content: [{ type: 'text', text: 'PINNED_PRIOR_OUTPUT_MUST_SURVIVE' }] } }
              }
            ];
            const seededBarriers = [];
            for (let i = 0; i < 31; i++) {
              const cid = `w14-bar-${i}`;
              const conv = i === 0 ? prime.conversationId : hexConvId();
              const key = mcpBridgeCallKey(conv, cid);
              priorCalls.push({
                key,
                fingerprint: sha256String(`fp-w14-bar-${i}`),
                callId: cid,
                requestId: `cosmcp_${sha256String(`req-w14-bar-${i}`)}`,
                conversationId: conv,
                state: 'admitted',
                mutating: false
              });
              seededBarriers.push({
                key,
                barrierId: `w14-bid-${i}`,
                callId: cid,
                agentCommandId: prime.agentCommandId,
                primeRunId: `run-${i}`,
                sessionId: prime.sessionId || `sess-${i}`,
                conversationId: conv,
                slotId: rt.slotA.slotId,
                slotGeneration: rt.slotA.slotGeneration,
                document: { browserId: rt.slotA.browserId, ...prime.source },
                sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
                workerGenerations: {},
                mode: 'all_terminal',
                targets: [],
                urgentPreempt: true,
                coalesceMs: 750,
                phase: 'suspended',
                createdAt: Date.now(),
                deadlineAt: Date.now() + 60_000,
                updatedAt: Date.now(),
                pinnedPriorBatchKeys: i === 0 ? [pinnedKey] : []
              });
            }
            await durableMod.writeDurableNow('mcp-bridge-calls', { version: 1, calls: priorCalls }, { sync: true });
            await durableMod.writeDurableNow(
              barriersMod.MCP_BRIDGE_BARRIERS_STATE,
              { version: 1, savedAt: Date.now(), barriers: seededBarriers },
              { sync: true }
            );

            const reloaded = await rt.restartBridgeOnSamePort();

            const overBudgetRes = await httpJson(
              `${reloaded.baseUrl}/mcp-bridge/call`,
              'POST',
              {
                callId: `w14-over-32mb-${runIndex}`,
                conversationId: prime.conversationId,
                provider: 'gemini',
                agentCommandId: prime.agentCommandId,
                source: prime.source,
                surface: 'core',
                name: 'agents',
                arguments: { action: 'status', wait_ms: 0 }
              },
              reloaded.headers
            );
            overBudgetStatus = overBudgetRes.status;
            overBudgetError = overBudgetRes.body?.error ?? null;
            ledger503FailClosed =
              overBudgetRes.status === 503 &&
              overBudgetRes.body?.error === 'idempotency_capacity_exhausted' &&
              overBudgetRes.body?.executed === false;

            pinnedRetained = barriersMod.isMcpBridgeKeyPinnedByBarrier(pinnedKey);
            const afterCalls = await durableMod.readDurable('mcp-bridge-calls');
            const pinnedRow = afterCalls?.calls?.find((c) => c.key === pinnedKey);
            pinnedRetained =
              pinnedRetained &&
              pinnedRow?.responseCompacted !== true &&
              JSON.stringify(pinnedRow?.response?.body || '').includes('PINNED_PRIOR_OUTPUT_MUST_SURVIVE');

            const conv32 = hexConvId();
            const conv33 = hexConvId();
            const b32 = await barriersMod.persistSuspendedBarrier({
              key: mcpBridgeCallKey(conv32, 'c32'),
              callId: 'c32',
              agentCommandId: 'cmd32',
              primeRunId: 'run32',
              sessionId: 'sess32',
              conversationId: conv32,
              slotId: rt.slotA.slotId,
              slotGeneration: rt.slotA.slotGeneration,
              document: { browserId: rt.slotA.browserId, ...prime.source },
              sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
              mode: 'all_terminal',
              targets: [],
              urgentPreempt: true,
              coalesceMs: 750,
              deadlineAt: Date.now() + 60_000,
              pinnedPriorBatchKeys: []
            });
            const b33 = await barriersMod.persistSuspendedBarrier({
              key: mcpBridgeCallKey(conv33, 'c33'),
              callId: 'c33',
              agentCommandId: 'cmd33',
              primeRunId: 'run33',
              sessionId: 'sess33',
              conversationId: conv33,
              slotId: rt.slotA.slotId,
              slotGeneration: rt.slotA.slotGeneration,
              document: { browserId: rt.slotA.browserId, ...prime.source },
              sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
              mode: 'all_terminal',
              targets: [],
              urgentPreempt: true,
              coalesceMs: 750,
              deadlineAt: Date.now() + 60_000,
              pinnedPriorBatchKeys: []
            });
            barrier33Rejected = b32.ok === true && b33.ok === false && b33.error === 'barrier_capacity_exhausted';
            contextPayloadBytes = Buffer.byteLength(overBudgetRes.text, 'utf8');
            // Clean up the 31 synthetically seeded admitted parent records + barriers before quiescence check.
            await mods.bridgeMod.shutdownBridge().catch(() => undefined);
            mods.bridgeMod.resetBridgeForTests();
            barriersMod.resetBarriersForTests();
            accepted = ledger503FailClosed && pinnedRetained && barrier33Rejected;
          }

          const elapsedMs = performance.now() - t0;
          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes,
            workerCompletionToDeliveryLatencyMs: roundNum(elapsedMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: 0,
            taskAcceptancePassed: accepted,
            qualityDetails: { ledger503FailClosed, pinnedRetained, barrier33Rejected, overBudgetStatus, overBudgetError }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }

      // ---------------------------------------------------------------------
      // W15: Protocol Compatibility Matrix & Native IPC Gate
      // ---------------------------------------------------------------------
      else if (workloadId === 'W15_protocol_compatibility_matrix') {
        rt = await setupIsolatedRuntime(mods, 'gf-w15-', { withBridge: true, withMcp: true });
        const prime = await rt.establishGeminiPrime();
        const runMetric = await measureSingleRun(mods, () => rt.dir, async () => {
          const inv = createSimulatedInvocationTracker();
          await httpJson(
            `${rt.baseUrl}/mcp-bridge/call`,
            'POST',
            {
              callId: `w15-spawn-${runIndex}`,
              conversationId: prime.conversationId,
              provider: 'gemini',
              agentCommandId: prime.agentCommandId,
              source: prime.source,
              surface: 'core',
              name: 'agents',
              arguments: { action: 'spawn', workers: [{ label: 'CompatW1', task: 'Wait compat test' }] }
            },
            prime.headers
          );
          const w1 = agentsMod.swarmState().agents.find((a) => a.role === 'worker');
          agentsMod.bindConversation(w1.id, `w15conv${runIndex}${crypto.randomUUID().slice(0, 8)}`);

          const t0 = performance.now();
          // Cell 1: Old extension protocol 14 -> /hello compatible=false, /pair -> 426 incompatible_extension
          const oldHeaders = rt.makeHeaders(rt.slotA, versionMod.BRIDGE_PROTOCOL - 1, null);
          const hello14 = await httpJson(`${rt.baseUrl}/hello`, 'GET', undefined, oldHeaders);
          const pair14 = await httpJson(`${rt.baseUrl}/pair`, 'POST', {}, oldHeaders);
          const cell1Old426 = hello14.body?.compatible === false && pair14.status === 426;

          // Cell 2: Protocol 15 WITHOUT durableWaitBarrier capability -> safe synchronous HTTP 200 (never HTTP 202!)
          const bodyNoCap = {
            callId: `w15-nocap-${runIndex}`,
            conversationId: prime.conversationId,
            provider: 'gemini',
            agentCommandId: prime.agentCommandId,
            source: prime.source,
            surface: 'core',
            name: 'agents',
            fastPathMs: 15,
            arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 15 }
          };
          const resNoCap = await httpJson(`${rt.baseUrl}/mcp-bridge/call`, 'POST', bodyNoCap, prime.headers);
          const cell2Safe200 = resNoCap.status === 200 && resNoCap.body?.suspended !== true;

          // Cell 5: HTTP /resolve-unknown routes MUST always fail closed 403 native_ipc_required
          const barrierResolveHttp = await httpJson(
            `${rt.baseUrl}/mcp-bridge/barrier/resolve-unknown`,
            'POST',
            { barrierId: 'nonexistent', action: 'dismiss' },
            prime.headers
          );
          const goalResolveHttp = await httpJson(
            `${rt.baseUrl}/goal/resolve-unknown`,
            'POST',
            { conversationId: prime.conversationId, action: 'dismiss' },
            prime.headers
          );
          const cell5NativeIpc403 =
            barrierResolveHttp.status === 403 &&
            barrierResolveHttp.body?.error === 'native_ipc_required' &&
            goalResolveHttp.status === 403 &&
            goalResolveHttp.body?.error === 'native_ipc_required';

          let cell3Cap202 = true;
          let cell4KillSwitch = true;
          let capOverheadBytes = 0;

          if (arm === 'B' || arm === 'B+') {
            const bodyWithCap = {
              ...bodyNoCap,
              callId: `w15-withcap-${runIndex}`,
              capabilities: { durableWaitBarrier: 1 },
              arguments: { action: 'wait', mode: 'all_terminal', timeout_ms: 30_000 }
            };
            capOverheadBytes =
              Buffer.byteLength(JSON.stringify(bodyWithCap), 'utf8') -
              Buffer.byteLength(JSON.stringify(bodyNoCap), 'utf8');
            const resCap = await httpJson(`${rt.baseUrl}/mcp-bridge/call`, 'POST', bodyWithCap, prime.headers);
            const barrierId = resCap.body?.barrierId;
            cell3Cap202 = resCap.status === 202 && resCap.body?.suspended === true && Boolean(barrierId);

            await barriersMod.setDurableWaitBarriersEnabled(false);
            const woke = barriersMod.getBarrierById(barrierId);
            cell4KillSwitch =
              woke?.phase === 'result_ready' &&
              woke?.resultPayload?.wakeReason === 'feature_disabled_early_wake';
            await barriersMod.cancelBarrierForConversationNow(prime.conversationId, 'cancel_delivery', 'w15_cleanup');
            await barriersMod.setDurableWaitBarriersEnabled(true);
          }

          const elapsedMs = performance.now() - t0;
          const cleanupClean =
            barriersMod.activeBarrierCount() === 0 &&
            barriersMod.barrierRollbackQuiescenceStatus().quiescent &&
            barriersMod.isDurableWaitBarriersEnabled();
          const accepted = cell1Old426 && cell2Safe200 && cell3Cap202 && cell4KillSwitch && cell5NativeIpc403;

          return {
            ...inv.snapshot(accepted),
            contextPayloadBytes: Buffer.byteLength(resNoCap.text, 'utf8') + Math.max(0, capOverheadBytes),
            workerCompletionToDeliveryLatencyMs: roundNum(elapsedMs, 3),
            listenerTimerCleanupClean: cleanupClean,
            lostOrDuplicateEvidenceCount: 0,
            taskAcceptancePassed: accepted,
            qualityDetails: {
              bridgeProtocol: versionMod.BRIDGE_PROTOCOL,
              cell1Old426,
              cell2Safe200,
              cell3Cap202,
              cell4KillSwitch,
              cell5NativeIpc403,
              capabilityHeaderOverheadBytes: Math.max(0, capOverheadBytes)
            }
          };
        });
        rawRuns.push({ runIndex, ...runMetric });
      }
    } finally {
      if (rt) await rt.teardown();
    }
  }

  return { runMetric: rawRuns[0], auditFindings };
}

function aggregateWorkloadArm(workloadId, arm, rawRuns, auditFindings) {
  // Aggregate across N measured runs & verify cross-run qualityDetails consistency (RT-B P2-6)
  const firstRun = rawRuns[0];
  const firstQualityJson = stableStringify(firstRun.qualityDetails);
  const divergentQualityRunIndices = [];
  for (let i = 1; i < rawRuns.length; i++) {
    if (stableStringify(rawRuns[i].qualityDetails) !== firstQualityJson) {
      divergentQualityRunIndices.push(i);
    }
  }
  const qualityDetailsConsistentAcrossAllRuns = divergentQualityRunIndices.length === 0;

  const firstInvJson = stableStringify(firstRun.offlineSimulatedProviderInvocations);
  const invocationsConsistentAcrossAllRuns = rawRuns.every(
    (r) => stableStringify(r.offlineSimulatedProviderInvocations) === firstInvJson
  );

  // Layer A (simulated orchestration policy quantities — explicitly tagged simulated: true)
  const simulatedPromptBytesSeries = summarizeSeries(
    rawRuns.map((r) => r.simulatedPromptBytes ?? r.contextPayloadBytes ?? 0),
    `${workloadId}:${arm}:simBytes`,
    'layerA_simulated'
  );
  const simulatedPollingSeries = summarizeSeries(
    rawRuns.map((r) => r.simulatedPollingTurns ?? r.aiStatusPollingRequests ?? 0),
    `${workloadId}:${arm}:simPolls`,
    'layerA_simulated'
  );

  // Layer B (local harness execution metrics recorded alongside each sample — strictly tagged layerB_real_local)
  const deliverySeries = summarizeSeries(
    rawRuns.map((r) => r.workerCompletionToDeliveryLatencyMs),
    `${workloadId}:${arm}:delivery`,
    'layerB_real_local'
  );
  const wallSeries = summarizeSeries(
    rawRuns.map((r) => r.wallMs),
    `${workloadId}:${arm}:wall`,
    'layerB_real_local'
  );
  const durableSeries = summarizeSeries(
    rawRuns.map((r) => r.durableWriteCostMs),
    `${workloadId}:${arm}:durable`,
    'layerB_real_local'
  );
  const eldP95Series = summarizeSeries(
    rawRuns.map((r) => r.eventLoopDelayP95Ms),
    `${workloadId}:${arm}:eldP95`,
    'layerB_real_local'
  );
  const eldMeanSeries = summarizeSeries(
    rawRuns.map((r) => r.eventLoopDelayMeanMs),
    `${workloadId}:${arm}:eldMean`,
    'layerB_real_local'
  );
  const heapSeries = summarizeSeries(
    rawRuns.map((r) => r.heapDeltaKb),
    `${workloadId}:${arm}:heap`,
    'layerB_real_local'
  );
  const rssSeries = summarizeSeries(
    rawRuns.map((r) => r.rssDeltaKb),
    `${workloadId}:${arm}:rss`,
    'layerB_real_local'
  );
  const ledgerSeries = summarizeSeries(
    rawRuns.map((r) => r.ledgerGrowthBytes),
    `${workloadId}:${arm}:ledger`,
    'layerB_real_local'
  );

  const runOrderPositionCounts = [0, 0, 0, 0];
  for (const r of rawRuns) {
    if (Number.isInteger(r.runOrderIndex) && r.runOrderIndex >= 0 && r.runOrderIndex < 4) {
      runOrderPositionCounts[r.runOrderIndex] += 1;
    }
  }

  const allRunsPassed = rawRuns.every((r) => r.taskAcceptancePassed === true);
  // Enforce non-crediting rule across N runs: if ANY run failed, do NOT credit arm with turn savings!
  const summaryInvocations = allRunsPassed
    ? firstRun.offlineSimulatedProviderInvocations
    : {
        layer: 'layerA_simulated',
        simulated: true,
        basis: 'offline_simulation',
        credited: false,
        simulatedPrimeWakeups: null,
        simulatedWorkerTurns: null,
        simulatedGoalJudgeTurns: null,
        simulatedTotalTurns: null,
        prime: null,
        workers: null,
        goalJudge: null,
        total: null,
        breakdown: 'UNCREDITED (one or more runs failed taskAcceptancePassed)'
      };

  const summary = {
    layer: 'layerA_simulated',
    simulated: true,
    executionOrderSchedule: EXECUTION_ORDER_SCHEDULE,
    runOrderPositionCounts,
    samples: rawRuns.length,
    runs: rawRuns.length,
    simulatedPrimeWakeups: summaryInvocations.credited ? summaryInvocations.simulatedPrimeWakeups : null,
    simulatedWorkerTurns: summaryInvocations.credited ? summaryInvocations.simulatedWorkerTurns : null,
    simulatedGoalJudgeTurns: summaryInvocations.credited ? summaryInvocations.simulatedGoalJudgeTurns : null,
    simulatedTotalTurns: summaryInvocations.credited ? summaryInvocations.simulatedTotalTurns : null,
    simulatedPollingTurns: Math.max(...rawRuns.map((r) => r.simulatedPollingTurns ?? r.aiStatusPollingRequests ?? 0)),
    simulatedPollingTurnsStats: simulatedPollingSeries,
    simulatedPromptBytes: Math.round(simulatedPromptBytesSeries.median),
    simulatedPromptBytesStats: simulatedPromptBytesSeries,
    offlineSimulatedProviderInvocations: summaryInvocations,
    invocationsConsistentAcrossAllRuns,
    aiStatusPollingRequests: Math.max(...rawRuns.map((r) => r.aiStatusPollingRequests ?? 0)),
    contextPayloadBytes: Math.round(simulatedPromptBytesSeries.median),
    localExecutionTelemetry: {
      layer: 'layerB_real_local',
      simulated: false,
      workerCompletionToDeliveryLatencyMs: deliverySeries,
      operationWallLatencyMs: wallSeries,
      eventLoopDelayMs: {
        layer: 'layerB_real_local',
        simulated: false,
        medianMeanMs: eldMeanSeries.median,
        medianP95Ms: eldP95Series.median,
        maxMs: roundNum(Math.max(...rawRuns.map((r) => r.eventLoopDelayMaxMs)), 3),
        rawP95Ms: eldP95Series.raw
      },
      heapDeltaKb: {
        layer: 'layerB_real_local',
        simulated: false,
        median: heapSeries.median,
        p50: heapSeries.p50,
        p95: heapSeries.p95,
        iqr: heapSeries.iqr,
        mean: heapSeries.mean,
        max: heapSeries.max
      },
      rssDeltaKb: {
        layer: 'layerB_real_local',
        simulated: false,
        median: rssSeries.median,
        p50: rssSeries.p50,
        p95: rssSeries.p95,
        iqr: rssSeries.iqr,
        mean: rssSeries.mean,
        max: rssSeries.max
      },
      durableWriteCostMs: {
        layer: 'layerB_real_local',
        simulated: false,
        productionEquivalentSwarmSync: true,
        median: durableSeries.median,
        p50: durableSeries.p50,
        p95: durableSeries.p95,
        iqr: durableSeries.iqr,
        mean: durableSeries.mean,
        max: durableSeries.max,
        logicalCommitsMedian: Math.round(
          medianSorted(rawRuns.map((r) => r.logicalCommits || 0).sort((a, b) => a - b))
        ),
        fileWritesMedian: Math.round(
          medianSorted(rawRuns.map((r) => r.fileWrites || r.fileWriteCalls || 0).sort((a, b) => a - b))
        ),
        fsyncCallsMedian: Math.round(
          medianSorted(rawRuns.map((r) => r.fsyncCalls || 0).sort((a, b) => a - b))
        ),
        totalLogicalCommits: rawRuns.reduce((s, r) => s + (r.logicalCommits || 0), 0),
        totalSyncedLogicalCommits: rawRuns.reduce((s, r) => s + (r.syncedLogicalCommits || 0), 0),
        totalUnsyncedLogicalCommits: rawRuns.reduce((s, r) => s + (r.unsyncedLogicalCommits || 0), 0),
        totalFileWrites: rawRuns.reduce((s, r) => s + (r.fileWrites || r.fileWriteCalls || 0), 0),
        totalFileWriteCalls: rawRuns.reduce((s, r) => s + (r.fileWriteCalls || 0), 0),
        totalFsyncCalls: rawRuns.reduce((s, r) => s + (r.fsyncCalls || 0), 0),
        totalRenameCalls: rawRuns.reduce((s, r) => s + (r.renameCalls || 0), 0)
      },
      ledgerGrowthBytes: {
        layer: 'layerB_real_local',
        simulated: false,
        median: Math.round(ledgerSeries.median),
        max: Math.round(ledgerSeries.max)
      }
    },
    listenerTimerCleanupClean: rawRuns.every((r) => r.listenerTimerCleanupClean === true),
    lostOrDuplicateEvidenceCount: rawRuns.reduce((s, r) => s + r.lostOrDuplicateEvidenceCount, 0),
    taskAcceptancePassed: allRunsPassed,
    qualityDetailsConsistentAcrossAllRuns,
    ...(divergentQualityRunIndices.length > 0 ? { qualityDetailsDivergentRunIndices: divergentQualityRunIndices } : {}),
    qualityDetails: firstRun.qualityDetails
  };

  return { summary, rawRuns, auditFindings };
}

// ---------------------------------------------------------------------------
// Pathological Deep-Nesting Fixture & Real `tsc --noEmit` Compiler Runner
// ---------------------------------------------------------------------------

function buildPathologicalDeepNestingTsFixture(relPath = 'src/pathological/deep-nesting.ts') {
  // Construct a genuinely pathological deeply-nested TypeScript input strictly below
  // `maxParseFileBytes` (256 KiB) so it enters @lezer/javascript (`ts jsx`) GLR parsing
  // and exercises cooperative parse budgeting & fallback behavior honestly.
  const lines = [];
  lines.push('export type Box<T> = { readonly v: T };');
  lines.push('export type Pair<A, B> = [A, B];');
  lines.push('export type Cond<T> = T extends Box<infer U> ? U : T;');
  lines.push('export function wrap<T>(x: T): Box<T> { return { v: x }; }');
  lines.push('');

  const buildNestedGenericType = (depth) => {
    let s = 'number';
    for (let d = 0; d < depth; d++) {
      s = d % 2 === 0 ? `Box<Pair<${s}, string>>` : `Cond<Box<${s}>>`;
    }
    return s;
  };

  const buildNestedArrowTernary = (depth) => {
    let expr = 'seed + 1';
    for (let d = 0; d < depth; d++) {
      expr = `((a${d} < b${d} ? (${expr}) : (c${d} > d${d} ? (${expr}) : ${d})))`;
    }
    return expr;
  };

  const buildNestedGenericCall = (depth) => {
    let s = 'seed';
    for (let d = 0; d < depth; d++) {
      s = `wrap<Box<Pair<number, string>>>(${s})`;
    }
    return s;
  };

  const deepTypeExpr = buildNestedGenericType(26);
  const deepCallExpr = buildNestedGenericCall(140);
  const deepTernary = buildNestedArrowTernary(6);
  let targetErrorLine = 0;

  // Include a 120-level nested block section to stress AST cursor depth & GLR parser state stack.
  lines.push('export function deeplyNestedControlFlow(x: number): number {');
  for (let d = 0; d < 120; d++) {
    lines.push(`if (x > ${d}) {`);
  }
  lines.push('return x + 120;');
  for (let d = 0; d < 120; d++) {
    lines.push('}');
  }
  lines.push('return x;');
  lines.push('}');
  lines.push('');

  let blockIdx = 0;
  let byteCount = Buffer.byteLength(lines.join('\n'), 'utf8');
  const targetMaxBytes = 215 * 1024; // Strictly < 256 KiB so resolveSafeProjectFile accepts it

  while (byteCount < targetMaxBytes) {
    const block = [];
    block.push(`export type DeepChain_${blockIdx} = ${deepTypeExpr};`);
    block.push(`export function deepEval_${blockIdx}(seed: number): number {`);
    block.push(`  const a0 = seed, b0 = seed + 1, c0 = seed + 2, d0 = seed + 3;`);
    block.push(`  const a1 = seed, b1 = seed + 1, c1 = seed + 2, d1 = seed + 3;`);
    block.push(`  const a2 = seed, b2 = seed + 1, c2 = seed + 2, d2 = seed + 3;`);
    block.push(`  const a3 = seed, b3 = seed + 1, c3 = seed + 2, d3 = seed + 3;`);
    block.push(`  const a4 = seed, b4 = seed + 1, c4 = seed + 2, d4 = seed + 3;`);
    block.push(`  const a5 = seed, b5 = seed + 1, c5 = seed + 2, d5 = seed + 3;`);
    block.push(`  const nested = ${deepTernary};`);
    block.push(`  const wrapped = ${deepCallExpr};`);
    if (blockIdx === 12 && targetErrorLine === 0) {
      targetErrorLine = lines.length + block.length + 1;
      block.push(`  const badAssign: number = String(wrapped ? nested : seed); // deliberate TS2322`);
    } else {
      block.push(`  const okVal = wrapped ? nested : seed;`);
    }
    block.push(`  return (typeof nested === 'number' ? nested : 0) + seed;`);
    block.push('}');
    const chunkText = block.join('\n') + '\n';
    const chunkBytes = Buffer.byteLength(chunkText, 'utf8');
    if (byteCount + chunkBytes > targetMaxBytes) break;
    lines.push(...block);
    byteCount += chunkBytes;
    blockIdx++;
  }

  if (targetErrorLine === 0) targetErrorLine = Math.max(1, Math.floor(lines.length / 2));
  const source = lines.join('\n') + '\n';
  const fileBytes = Buffer.byteLength(source, 'utf8');
  const tscOutput = [
    `${relPath}(${targetErrorLine},9): error TS2322: Type 'string' is not assignable to type 'number'.`,
    'Found 1 error in 1 file.'
  ].join('\n');

  return {
    relPath,
    source,
    fileBytes,
    lineCount: lines.length,
    targetErrorLine,
    tscOutput
  };
}

function runRealTsc(projectDir) {
  const tsconfigPath = path.join(projectDir, 'tsconfig.json');
  const t0 = performance.now();
  const proc = spawnSync(
    process.execPath,
    [TSC_BIN_PATH, '--noEmit', '--pretty', 'false', '-p', tsconfigPath],
    {
      cwd: projectDir,
      encoding: 'utf8',
      windowsHide: true
    }
  );
  const elapsedMs = performance.now() - t0;
  if (proc.error) {
    throw proc.error;
  }
  const stdout = proc.stdout || '';
  const stderr = proc.stderr || '';
  const output = [stdout, stderr].filter(Boolean).join('\n').trim();
  const diagnosticCodes = [];
  const codeRe = /error\s+(TS\d+):/g;
  let m;
  while ((m = codeRe.exec(output)) !== null) {
    diagnosticCodes.push(m[1]);
  }
  return {
    exitCode: typeof proc.status === 'number' ? proc.status : -1,
    stdout,
    stderr,
    output,
    elapsedMs: roundNum(elapsedMs, 3),
    diagnosticCodes,
    uniqueDiagnosticCodes: [...new Set(diagnosticCodes)].sort()
  };
}

function makeTempTsConfig() {
  return JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2022'],
        types: [],
        strict: true,
        noEmit: true,
        skipLibCheck: true
      },
      include: ['src/**/*.ts']
    },
    null,
    2
  );
}

function buildLayerCW08MultiFileProject() {
  const contractsTs = [
    'export interface WorkerReceipt {',
    '  workerId: string;',
    '  assignmentSeq: number;',
    '  verified: boolean;',
    '}',
    '',
    'export function createReceipt(workerId: string, assignmentSeq: number): WorkerReceipt {',
    '  return { workerId, assignmentSeq, verified: true };',
    '}',
    '',
    'export function buildReceiptTag(receipt: WorkerReceipt): string {',
    '  return `${receipt.workerId}#${receipt.assignmentSeq}`;',
    '}',
    '',
    'export function buildReceiptSummary(receipt: WorkerReceipt): number {',
    '  const tag = buildReceiptTag(receipt);',
    '  const score: number = tag;',
    '  return score;',
    '}',
    ''
  ].join('\n');

  const service1Ts = [
    "import { WorkerReceipt, createReceipt, formatReceiptTag } from './contracts';",
    '',
    'export function dispatchReceipt(workerId: string, seq: number): { receipt: WorkerReceipt; tag: string } {',
    '  const receipt = createReceipt(workerId, seq);',
    '  const tag = formatReceiptTag(receipt);',
    '  return { receipt, tag };',
    '}',
    ''
  ].join('\n');

  const service2Lines = [
    "import type { WorkerReceipt } from './contracts';",
    '',
    'export function reconcileBatchReceipts(receipts: readonly WorkerReceipt[]): number {',
    '  let total = 0;'
  ];
  for (let i = 1; i <= 50; i++) {
    service2Lines.push(`  const weight_${i} = ${i};`);
  }
  service2Lines.push('  for (const r of receipts) {');
  service2Lines.push('    const code: number = r.statusCode;');
  service2Lines.push('    total += code + weight_50;');
  service2Lines.push('  }');
  for (let i = 51; i <= 86; i++) {
    service2Lines.push(`  const tail_${i} = total + ${i};`);
  }
  service2Lines.push('  return tail_86;');
  service2Lines.push('}');
  service2Lines.push('');
  const service2Ts = service2Lines.join('\n');

  const service3Ts = [
    "import type { WorkerReceipt } from './contracts';",
    '',
    'export function summarizeBatch(receipts: readonly WorkerReceipt[]): number {',
    '  const labels = receipts.map((r) => `${r.workerId}:${r.assignmentSeq}`);',
    "  return labels.join(',');",
    '}',
    ''
  ].join('\n');

  const service4Ts = [
    "import { createReceipt, buildReceiptSummary } from './contracts';",
    "import { dispatchReceipt } from './service_1';",
    '',
    'export function runCoordinatorStep(workerId: string, seq: number): number {',
    '  const dispatched = dispatchReceipt(workerId, seq);',
    '  return buildReceiptSummary(dispatched.receipt) + createReceipt(workerId, seq).assignmentSeq;',
    '}',
    ''
  ].join('\n');

  const service5Ts = [
    "import { createReceipt } from './contracts';",
    "import { reconcileBatchReceipts } from './service_2';",
    "import { summarizeBatch } from './service_3';",
    '',
    'export function runBatchPipeline(): number {',
    "  const batch = [createReceipt('w1', 1), createReceipt('w2', 2)];",
    '  return reconcileBatchReceipts(batch) + summarizeBatch(batch);',
    '}',
    ''
  ].join('\n');

  return {
    files: [
      { rel: 'src/mod/contracts.ts', content: contractsTs },
      { rel: 'src/mod/service_1.ts', content: service1Ts },
      { rel: 'src/mod/service_2.ts', content: service2Ts },
      { rel: 'src/mod/service_3.ts', content: service3Ts },
      { rel: 'src/mod/service_4.ts', content: service4Ts },
      { rel: 'src/mod/service_5.ts', content: service5Ts }
    ],
    expectedBrokenFiles: [
      'src/mod/contracts.ts',
      'src/mod/service_1.ts',
      'src/mod/service_2.ts',
      'src/mod/service_3.ts'
    ],
    expectedDiagnosticCodes: ['TS2305', 'TS2322', 'TS2339']
  };
}

// ---------------------------------------------------------------------------
// Layer B: Real Local Production Measurements (7 Dedicated Benchmarks)
// ---------------------------------------------------------------------------

function createDirectParentLedgerHooks(durableMod, agentsMod, parentMap) {
  const persistParent = async () => {
    const snapshot = {
      version: 1,
      calls: [...parentMap.values()]
    };
    await durableMod.writeDurableNow('mcp-bridge-calls', snapshot, { sync: true });
  };

  const listCommittedPending = () => {
    const out = [];
    for (const [k, rec] of parentMap.entries()) {
      if (rec.deliveryWitness && rec.consumptionReconciliation?.status === 'pending') {
        out.push({
          key: k,
          witness: rec.deliveryWitness,
          reconciliation: rec.consumptionReconciliation,
          source: 'committed_pending'
        });
      }
    }
    return out;
  };

  return {
    persistParent,
    hooks: {
      inFlightBridgeCallsForConversation: () => 0,
      wakeBrowser: () => {},
      hasAdmittedParentRecord: (key) => parentMap.get(key)?.state === 'admitted',
      commitParentCompleted: async (key, response, meta) => {
        const rec = parentMap.get(key);
        if (!rec || rec.state !== 'admitted') {
          return { committed: false, conflict: true, reason: 'parent_not_admitted' };
        }
        rec.state = 'completed';
        rec.completedAt = Date.now();
        rec.response = response;
        rec.completionKind = meta.completionKind;
        rec.completionId = meta.completionId;
        if (meta.deliveryWitness) rec.deliveryWitness = structuredClone(meta.deliveryWitness);
        if (meta.consumptionReconciliation) {
          rec.consumptionReconciliation = structuredClone(meta.consumptionReconciliation);
        }
        await persistParent();
        return { committed: true };
      },
      markParentConsumptionReconciled: async (key, reconciliation) => {
        const rec = parentMap.get(key);
        if (!rec || !rec.deliveryWitness) return false;
        rec.consumptionReconciliation = structuredClone(reconciliation);
        await persistParent();
        return true;
      },
      listCustodyDeliveryWitnesses: listCommittedPending,
      listCommittedPendingDeliveryWitnesses: listCommittedPending,
      listPendingDeliveryWitnesses: listCommittedPending,
      resolvePinnedPriorOutputs: (pinnedKeys) => {
        const outputs = [];
        const missingKeys = [];
        for (const k of pinnedKeys || []) {
          const rec = parentMap.get(k);
          if (!rec || rec.state !== 'completed' || !rec.response) {
            missingKeys.push(k);
            continue;
          }
          outputs.push({
            callId: rec.callId,
            surface: rec.surface ?? 'core',
            name: rec.toolName ?? 'agents',
            status: rec.response.status,
            body: rec.response.body
          });
        }
        return { ok: missingKeys.length === 0, missingKeys, outputs };
      },
      isDeliveryAuthorityCurrent: () => ({ ok: true }),
      isRequiredAuthoritativeStoresHealthy: () => ({ ok: true }),
      isAdmissionsPaused: () => false,
      isParentLedgerDrainIdle: () => true,
      countParentAdmittedAndPending: () => ({
        admittedParentRecords: [...parentMap.values()].filter((r) => r.state === 'admitted').length,
        pendingCompletionFlights: 0,
        inFlightAuthorityOperations: 0
      })
    }
  };
}

function mergeByStateSnapshots(stageSamples) {
  const stateNames = new Set();
  for (const s of stageSamples) {
    for (const name of Object.keys(s.byState || {})) stateNames.add(name);
  }
  const out = {};
  for (const name of [...stateNames].sort()) {
    const logical = stageSamples.map((s) => s.byState?.[name]?.logicalCommits ?? 0);
    const synced = stageSamples.map((s) => s.byState?.[name]?.syncedLogicalCommits ?? 0);
    const unsynced = stageSamples.map((s) => s.byState?.[name]?.unsyncedLogicalCommits ?? 0);
    out[name] = {
      logicalCommits: Math.round(medianSorted([...logical].sort((a, b) => a - b))),
      syncedLogicalCommits: Math.round(medianSorted([...synced].sort((a, b) => a - b))),
      unsyncedLogicalCommits: Math.round(medianSorted([...unsynced].sort((a, b) => a - b)))
    };
  }
  return out;
}

function jainsFairnessIndex(values) {
  const positive = values.filter((v) => Number.isFinite(v) && v >= 0);
  const n = positive.length;
  if (n === 0) return 1;
  const sum = positive.reduce((a, b) => a + b, 0);
  const sumSq = positive.reduce((a, b) => a + b * b, 0);
  if (sumSq === 0) return 1;
  return roundNum((sum * sum) / (n * sumSq), 4);
}

function mergeByFileSnapshots(stageSamples) {
  // Compute median empirical counts per target file across N samples for one stage
  const fileNames = new Set();
  for (const s of stageSamples) {
    for (const name of Object.keys(s.byFile || {})) fileNames.add(name);
  }
  const out = {};
  for (const name of [...fileNames].sort()) {
    const fileWrites = stageSamples.map((s) => s.byFile?.[name]?.fileWrites ?? 0);
    const syncedFileWrites = stageSamples.map((s) => s.byFile?.[name]?.syncedFileWrites ?? 0);
    const unsyncedFileWrites = stageSamples.map((s) => s.byFile?.[name]?.unsyncedFileWrites ?? 0);
    const fsyncs = stageSamples.map((s) => s.byFile?.[name]?.fsyncs ?? 0);
    const renames = stageSamples.map((s) => s.byFile?.[name]?.renames ?? 0);
    const writeBytes = stageSamples.map((s) => s.byFile?.[name]?.writeBytes ?? 0);
    out[name] = {
      fileWrites: Math.round(medianSorted([...fileWrites].sort((a, b) => a - b))),
      syncedFileWrites: Math.round(medianSorted([...syncedFileWrites].sort((a, b) => a - b))),
      unsyncedFileWrites: Math.round(medianSorted([...unsyncedFileWrites].sort((a, b) => a - b))),
      fsyncs: Math.round(medianSorted([...fsyncs].sort((a, b) => a - b))),
      renames: Math.round(medianSorted([...renames].sort((a, b) => a - b))),
      medianWriteBytes: Math.round(medianSorted([...writeBytes].sort((a, b) => a - b)))
    };
  }
  return out;
}

async function runLayerBRealLocalProductionMeasurements(mods, samples) {
  const { agentsMod, barriersMod, durableMod, errorEvidenceMod, localIntelligenceMod, storeMod, telemetryObserverMod } = mods;

  // =========================================================================
  // B1 & B2: Barrier Full Lifecycle Latency + Empirical Logical Commits, File Writes & Fsyncs
  // =========================================================================
  process.stdout.write(`[Layer B | 1-2/8] Barrier full lifecycle + empirical logicalCommits/fileWrites/fsyncs (N=${samples})... `);
  const b1Stages = ['admit_and_suspend', 'result_ready', 'claim', 'delivery_intent', 'delivery_ack_4stage'];
  const b1Raw = [];

  for (let i = 0; i < samples; i++) {
    const rt = await setupIsolatedRuntime(mods, 'gf-lb1-', { withBridge: true, withMcp: true });
    try {
      const prime = await rt.establishGeminiPrime();
      await httpJson(
        `${rt.baseUrl}/mcp-bridge/call`,
        'POST',
        {
          callId: `lb1-spawn-${i}`,
          conversationId: prime.conversationId,
          provider: 'gemini',
          agentCommandId: prime.agentCommandId,
          source: prime.source,
          surface: 'core',
          name: 'agents',
          arguments: { action: 'spawn', workers: [{ label: 'LifecycleW1', task: 'Measure real lifecycle' }] }
        },
        prime.headers
      );
      const w1 = agentsMod.swarmState().agents.find((a) => a.role === 'worker');
      const w1Conv = `lb1w${i}${crypto.randomUUID().slice(0, 8)}`;
      agentsMod.bindConversation(w1.id, w1Conv);
      await durableMod.flushDurable();

      const sourceAssistantMsgId = `a-lb1-src-${i}`;
      const priorAnchor = `anchor-lb1-${i}`;
      const waitCallId = `lb1-wait-${i}`;
      const stageMetrics = {};

      // Stage 1: admit -> suspend (HTTP 202)
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tAdmit = performance.now();
      const wait202 = await httpJson(
        `${rt.baseUrl}/mcp-bridge/call`,
        'POST',
        {
          callId: waitCallId,
          conversationId: prime.conversationId,
          provider: 'gemini',
          agentCommandId: prime.agentCommandId,
          source: prime.source,
          surface: 'core',
          name: 'agents',
          capabilities: { durableWaitBarrier: 1 },
          fastPathMs: 1,
          sourceAssistantTurn: {
            messageId: sourceAssistantMsgId,
            turnId: `t-lb1-${i}`,
            blocksSignature: `sig-lb1-${i}`
          },
          arguments: { action: 'wait', mode: 'all_terminal' }
        },
        prime.headers
      );
      const admitMs = performance.now() - tAdmit;
      stageMetrics.admit_and_suspend = { latencyMs: roundNum(admitMs, 3), fs: cloneFsCounters(globalThis.__GF_FS_COUNTERS__) };
      const barrierId = wait202.body?.barrierId;
      if (wait202.status !== 202 || !barrierId) {
        throw new Error(`Layer B1 expected HTTP 202, got ${wait202.status} ${wait202.text}`);
      }

      // Stage 2: worker finish -> result_ready
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tReady = performance.now();
      await finishWorkerWithFence(agentsMod, w1Conv, `Layer B1 verified report #${i}`);
      const readyWait = await waitForCondition(
        () => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready' && barriersMod.isBarrierWriteLaneIdle(),
        3000,
        1
      );
      const readyMs = performance.now() - tReady;
      stageMetrics.result_ready = { latencyMs: roundNum(readyMs, 3), fs: cloneFsCounters(globalThis.__GF_FS_COUNTERS__) };
      if (!readyWait.matched) throw new Error('Layer B1 barrier did not reach result_ready');

      // Stage 3: claim
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tClaim = performance.now();
      const claim = await httpJson(
        `${rt.baseUrl}/mcp-bridge/barrier/claim`,
        'POST',
        { barrierId, conversationId: prime.conversationId, source: prime.source },
        prime.headers
      );
      const claimMs = performance.now() - tClaim;
      stageMetrics.claim = { latencyMs: roundNum(claimMs, 3), fs: cloneFsCounters(globalThis.__GF_FS_COUNTERS__) };
      if (claim.status !== 200) throw new Error(`Layer B1 claim failed: HTTP ${claim.status}`);

      // Stage 4: delivery_intent (strict R2.1 + Gate FP-B canonical payload, resultRevision & SHA-256 proofs)
      const deliveryAttemptId = `att-lb1-${i}-${crypto.randomUUID().slice(0, 8)}`;
      const canonical = resolveCanonicalBarrierDeliveryPayload(barriersMod, claim.body);
      const payloadText = canonical.payloadText;
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tIntent = performance.now();
      const intent = await httpJson(
        `${rt.baseUrl}/mcp-bridge/barrier/delivery-intent`,
        'POST',
        {
          barrierId,
          conversationId: prime.conversationId,
          deliveryAttemptId,
          payloadText,
          deliveryMode: 'canonical',
          ...(canonical.resultRevision ? { resultRevision: canonical.resultRevision } : {}),
          expectedCanonicalPayloadSha256: canonical.canonicalPayloadSha256,
          source: prime.source,
          priorRowAnchorId: priorAnchor,
          observedPriorAssistantId: sourceAssistantMsgId
        },
        prime.headers
      );
      const intentMs = performance.now() - tIntent;
      stageMetrics.delivery_intent = { latencyMs: roundNum(intentMs, 3), fs: cloneFsCounters(globalThis.__GF_FS_COUNTERS__) };
      if (intent.status !== 200 || !intent.body?.authorized) {
        throw new Error(`Layer B1 delivery-intent failed: HTTP ${intent.status} ${intent.text}`);
      }

      // Stage 5: delivery_ack (4-stage commit: Stage 1 parent commit + Stage 2 {sync:true} swarm persist + Stage 3 reconciled + Stage 4 cleanup)
      const acceptedUserMessageId = `u-lb1-ack-${deliveryAttemptId}`;
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tAck = performance.now();
      const ack = await httpJson(
        `${rt.baseUrl}/mcp-bridge/barrier/delivery-ack`,
        'POST',
        {
          barrierId,
          conversationId: prime.conversationId,
          deliveryAttemptId,
          ...(intent.body?.resultRevision || canonical.resultRevision
            ? { resultRevision: intent.body?.resultRevision || canonical.resultRevision }
            : {}),
          sent: true,
          clicked: true,
          ambiguousManualDuplicate: false,
          acceptedUserMessageId,
          source: prime.source,
          observedPayloadSha256: intent.body.payloadSha256,
          observedPriorUserRowId: priorAnchor,
          observedPriorAssistantId: sourceAssistantMsgId
        },
        prime.headers
      );
      const ackMs = performance.now() - tAck;
      stageMetrics.delivery_ack_4stage = { latencyMs: roundNum(ackMs, 3), fs: cloneFsCounters(globalThis.__GF_FS_COUNTERS__) };
      if (ack.status !== 200 || ack.body?.ok !== true || ack.body?.consumedMessages !== 1) {
        throw new Error(`Layer B1 delivery-ack failed: HTTP ${ack.status} ${ack.text}`);
      }

      // Untimed disk verification of immutable deliveryWitness + reconciled status
      globalThis.__GF_FS_COUNTERS__ = null;
      const parentDisk = await durableMod.readDurable('mcp-bridge-calls');
      const waitKey = mcpBridgeCallKey(prime.conversationId, waitCallId);
      const parentRec = parentDisk?.calls?.find((c) => c.key === waitKey);
      const parentReconciled =
        parentRec?.state === 'completed' &&
        parentRec?.deliveryWitness?.acceptedUserMessageId === acceptedUserMessageId &&
        parentRec?.consumptionReconciliation?.status === 'reconciled';
      const quiescent = barriersMod.activeBarrierCount() === 0 && barriersMod.barrierRollbackQuiescenceStatus().quiescent;

      const totalLifecycleMs = roundNum(b1Stages.reduce((s, st) => s + stageMetrics[st].latencyMs, 0), 3);
      const totalLogicalCommits = b1Stages.reduce((s, st) => s + stageMetrics[st].fs.logicalCommits, 0);
      const totalSyncedLogicalCommits = b1Stages.reduce((s, st) => s + stageMetrics[st].fs.syncedLogicalCommits, 0);
      const totalUnsyncedLogicalCommits = b1Stages.reduce((s, st) => s + stageMetrics[st].fs.unsyncedLogicalCommits, 0);
      const totalFileWrites = b1Stages.reduce((s, st) => s + stageMetrics[st].fs.fileWrites, 0);
      const totalSyncedFileWrites = b1Stages.reduce((s, st) => s + stageMetrics[st].fs.syncedFileWrites, 0);
      const totalUnsyncedFileWrites = b1Stages.reduce((s, st) => s + stageMetrics[st].fs.unSyncedWriteFiles, 0);
      const totalFsyncs = b1Stages.reduce((s, st) => s + stageMetrics[st].fs.fsync, 0);
      const totalRenames = b1Stages.reduce((s, st) => s + stageMetrics[st].fs.rename, 0);

      b1Raw.push({
        sampleIndex: i,
        totalLifecycleMs,
        totalLogicalCommits,
        totalSyncedLogicalCommits,
        totalUnsyncedLogicalCommits,
        totalFileWrites,
        totalSyncedFileWrites,
        totalUnsyncedFileWrites,
        totalFsyncs,
        totalRenames,
        canonicalVerified: canonical.canonicalVerified,
        parentReconciled,
        quiescent,
        stages: Object.fromEntries(
          b1Stages.map((st) => [
            st,
            {
              latencyMs: stageMetrics[st].latencyMs,
              logicalCommits: stageMetrics[st].fs.logicalCommits,
              syncedLogicalCommits: stageMetrics[st].fs.syncedLogicalCommits,
              unsyncedLogicalCommits: stageMetrics[st].fs.unsyncedLogicalCommits,
              fileWrites: stageMetrics[st].fs.fileWrites,
              syncedFileWrites: stageMetrics[st].fs.syncedFileWrites,
              unsyncedFileWrites: stageMetrics[st].fs.unSyncedWriteFiles,
              fsyncs: stageMetrics[st].fs.fsync,
              fsyncCalls: stageMetrics[st].fs.fsync,
              renames: stageMetrics[st].fs.rename,
              fsyncMs: stageMetrics[st].fs.fsyncMs,
              writeBytes: stageMetrics[st].fs.writeBytes,
              byFile: stageMetrics[st].fs.byFile,
              byState: stageMetrics[st].fs.byState
            }
          ])
        )
      });
    } finally {
      globalThis.__GF_FS_COUNTERS__ = null;
      await rt.teardown();
    }
  }

  const b1StageLatencies = {};
  const logicalCommitsPerStage = {};
  const syncedLogicalCommitsPerStage = {};
  const fileWritesPerStage = {};
  const syncedFileWritesPerStage = {};
  const unsyncedFileWritesPerStage = {};
  const fsyncsPerStage = {};
  const renamesPerStage = {};
  const byFilePerStage = {};
  const byStatePerStage = {};
  for (const st of b1Stages) {
    b1StageLatencies[st] = summarizeSeries(
      b1Raw.map((r) => r.stages[st].latencyMs),
      `layerB:b1:${st}:ms`,
      'layerB_real_local'
    );
    logicalCommitsPerStage[st] = Math.round(
      medianSorted(b1Raw.map((r) => r.stages[st].logicalCommits).sort((a, b) => a - b))
    );
    syncedLogicalCommitsPerStage[st] = Math.round(
      medianSorted(b1Raw.map((r) => r.stages[st].syncedLogicalCommits).sort((a, b) => a - b))
    );
    fileWritesPerStage[st] = Math.round(
      medianSorted(b1Raw.map((r) => r.stages[st].fileWrites).sort((a, b) => a - b))
    );
    syncedFileWritesPerStage[st] = Math.round(
      medianSorted(b1Raw.map((r) => r.stages[st].syncedFileWrites).sort((a, b) => a - b))
    );
    unsyncedFileWritesPerStage[st] = Math.round(
      medianSorted(b1Raw.map((r) => r.stages[st].unsyncedFileWrites).sort((a, b) => a - b))
    );
    fsyncsPerStage[st] = Math.round(
      medianSorted(b1Raw.map((r) => r.stages[st].fsyncs).sort((a, b) => a - b))
    );
    renamesPerStage[st] = Math.round(
      medianSorted(b1Raw.map((r) => r.stages[st].renames).sort((a, b) => a - b))
    );
    byFilePerStage[st] = mergeByFileSnapshots(b1Raw.map((r) => r.stages[st]));
    byStatePerStage[st] = mergeByStateSnapshots(b1Raw.map((r) => r.stages[st]));
  }
  const b1TotalLatency = summarizeSeries(
    b1Raw.map((r) => r.totalLifecycleMs),
    'layerB:b1:totalMs',
    'layerB_real_local'
  );
  const b1TotalLogicalCommitsSeries = summarizeSeries(
    b1Raw.map((r) => r.totalLogicalCommits),
    'layerB:b1:logicalCommits',
    'layerB_real_local'
  );
  const b1TotalFileWritesSeries = summarizeSeries(
    b1Raw.map((r) => r.totalFileWrites),
    'layerB:b1:fileWrites',
    'layerB_real_local'
  );
  const b1TotalFsyncsSeries = summarizeSeries(
    b1Raw.map((r) => r.totalFsyncs),
    'layerB:b1:fsyncs',
    'layerB_real_local'
  );
  const b1TotalRenamesSeries = summarizeSeries(
    b1Raw.map((r) => r.totalRenames),
    'layerB:b1:renames',
    'layerB_real_local'
  );
  process.stdout.write(
    `totalMed=${b1TotalLatency.median}ms p95=${b1TotalLatency.p95}ms ` +
      `logicalCommits=${Math.round(b1TotalLogicalCommitsSeries.median)} ` +
      `fileWrites=${Math.round(b1TotalFileWritesSeries.median)} fsyncs=${Math.round(b1TotalFsyncsSeries.median)}\n`
  );

  // =========================================================================
  // B3: Report-Consumption Reconciliation Cost (Stage 1 + Stage 2 {sync:true} + Stage 3 + Stage 4)
  // =========================================================================
  process.stdout.write(`[Layer B | 3/8] Report-consumption reconciliation cost Stage 1+2(sync)+3+4 (N=${samples})... `);
  const b3Raw = [];

  for (let i = 0; i < samples; i++) {
    const rt = await setupIsolatedRuntime(mods, 'gf-lb3-', { withBridge: false, withMcp: false, swarmSync: true });
    try {
      const parentMap = new Map();
      const { persistParent, hooks } = createDirectParentLedgerHooks(durableMod, agentsMod, parentMap);
      let stage3Boundary = null;
      const instrumentedHooks = {
        ...hooks,
        markParentConsumptionReconciled: async (k, rec) => {
          const preFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
          const t3Start = performance.now();
          const ok = await hooks.markParentConsumptionReconciled(k, rec);
          const t3End = performance.now();
          const postFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
          if (stage3Boundary) {
            stage3Boundary.tStart = t3Start;
            stage3Boundary.tEnd = t3End;
            stage3Boundary.preFs = preFs;
            stage3Boundary.postFs = postFs;
          }
          return ok;
        }
      };
      barriersMod.setBarrierHostHooks(instrumentedHooks);

      // Part A: Direct isolated Stage 1 / Stage 2+3 / Stage 4 breakdown with 3 real worker reports
      const convDirect = `lb3dir${i}${crypto.randomUUID().slice(0, 6)}`;
      const sessDirect = await storeMod.createSession({ title: `LB3 direct ${i}`, conversationId: convDirect });
      const callerDirect = { requestId: null, conversationId: convDirect, sessionId: sessDirect.id };
      const spawnedDirect = agentsMod.spawn({
        caller: callerDirect,
        workers: [
          { label: 'RecW1', task: 't1' },
          { label: 'RecW2', task: 't2' },
          { label: 'RecW3', task: 't3' }
        ]
      });
      const wConvs = spawnedDirect.created.map((w, idx) => {
        const c = `lb3dw${i}_${idx}_${crypto.randomUUID().slice(0, 6)}`;
        agentsMod.bindConversation(w.id, c, spawnedDirect.runId);
        return c;
      });
      const directCallId = `lb3-direct-${i}`;
      const directKey = mcpBridgeCallKey(convDirect, directCallId);
      parentMap.set(directKey, {
        key: directKey,
        callId: directCallId,
        conversationId: convDirect,
        state: 'admitted',
        mutating: false,
        createdAt: Date.now()
      });
      await persistParent();
      const docDirect = { browserId: 'lb3-browser', tab: 11, documentId: `doc-lb3-${i}`, navigationEpoch: 1 };
      const bDirectRes = await barriersMod.persistSuspendedBarrier({
        key: directKey,
        callId: directCallId,
        agentCommandId: `cmd-lb3-${i}`,
        primeRunId: spawnedDirect.runId,
        sessionId: sessDirect.id,
        conversationId: convDirect,
        slotId: SLOT_ALPHA,
        slotGeneration: 1,
        document: docDirect,
        sourceAssistantTurn: { messageId: `a-lb3-${i}`, turnId: `t-lb3-${i}`, blocksSignature: 'sig-lb3' },
        mode: 'all_terminal',
        targets: [],
        urgentPreempt: true,
        coalesceMs: 0,
        deadlineAt: Date.now() + 60_000,
        pinnedPriorBatchKeys: []
      });
      if (!bDirectRes.ok) throw new Error(`LB3 direct suspend failed: ${bDirectRes.error}`);
      for (let k = 0; k < wConvs.length; k++) {
        await finishWorkerWithFence(agentsMod, wConvs[k], `LB3 report #${k + 1} for sample ${i}`);
      }
      const readyDir = await waitForCondition(
        () => barriersMod.getBarrierByKey(directKey)?.phase === 'result_ready' && barriersMod.isBarrierWriteLaneIdle(),
        3000,
        1
      );
      if (!readyDir.matched) throw new Error('LB3 direct barrier failed to reach result_ready');
      const readyBarrier = barriersMod.getBarrierByKey(directKey);
      const reportIds = [...(readyBarrier.resultPayload?.peekedMessageIds ?? [])];
      if (reportIds.length !== 3) throw new Error(`LB3 expected 3 peeked reports, got ${reportIds.length}`);
      await durableMod.flushDurable();

      // Stage 1 isolated: commitParentCompleted with deliveryWitness (status: 'pending')
      const witness = {
        parentKey: directKey,
        callId: directCallId,
        barrierId: readyBarrier.barrierId,
        sessionId: sessDirect.id,
        conversationId: convDirect,
        primeRunId: spawnedDirect.runId,
        agentCommandId: readyBarrier.agentCommandId,
        sourceAssistantTurn: structuredClone(readyBarrier.sourceAssistantTurn),
        slotId: SLOT_ALPHA,
        slotGeneration: 1,
        document: docDirect,
        deliveryAttemptId: `att-lb3-dir-${i}`,
        payloadSha256: readyBarrier.resultPayload.canonicalPayloadSha256,
        acceptedUserMessageId: `u-lb3-dir-${i}`,
        deliveredAt: Date.now(),
        deliveredReportIds: reportIds
      };
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tSt1 = performance.now();
      const st1Res = await hooks.commitParentCompleted(
        directKey,
        { status: 200, body: { ok: true, content: readyBarrier.resultPayload.content } },
        {
          completionKind: 'barrier_delivered',
          completionId: witness.deliveryAttemptId,
          deliveryWitness: witness,
          consumptionReconciliation: { status: 'pending', unresolvedReportIds: [...reportIds] }
        }
      );
      const stage1Ms = performance.now() - tSt1;
      const stage1Fs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      if (!st1Res.committed) throw new Error('LB3 Stage 1 parent commit failed');

      // Stage 2 ({ sync: true } swarm + retired-workers persist) + Stage 3 (parent reconciled mark):
      // Instrument the exact Stage 2 -> Stage 3 boundary inside the real `reconcilePendingDeliveryWitnessNow` call!
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      stage3Boundary = { tStart: null, tEnd: null, preFs: null, postFs: null };
      const tSt23 = performance.now();
      const recOutcome = await barriersMod.reconcilePendingDeliveryWitnessNow(directKey, witness);
      const tSt23End = performance.now();
      const stage2And3Ms = tSt23End - tSt23;
      const stage2And3Fs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      const stage2Ms = stage3Boundary.tStart !== null ? Math.max(0, stage3Boundary.tStart - tSt23) : stage2And3Ms;
      const stage3Ms =
        stage3Boundary.tStart !== null && stage3Boundary.tEnd !== null
          ? Math.max(0, stage3Boundary.tEnd - stage3Boundary.tStart)
          : 0;
      const stage2Fs = stage3Boundary.preFs ?? stage2And3Fs;
      const stage3Fs =
        stage3Boundary.preFs && stage3Boundary.postFs
          ? diffFsCounters(stage3Boundary.postFs, stage3Boundary.preFs)
          : freshFsCounters();
      stage3Boundary = null;
      if (!recOutcome.reconciled || recOutcome.consumedNow !== 3 || !recOutcome.persisted) {
        throw new Error(`LB3 Stage 2+3 reconciliation failed: ${JSON.stringify(recOutcome)}`);
      }

      // Stage 4 isolated: sidecar cleanup via boot reconciliation (since parent is now terminal completed)
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tSt4 = performance.now();
      await barriersMod.reconcileBarriersWithParentLedger(parentMap);
      const stage4Ms = performance.now() - tSt4;
      const stage4Fs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);

      // Part B: Paired confirmBarrierDeliveryNow (0 reports vs 3 reports, alternating order!)
      const runConfirmTrial = async (numReports) => {
        const conv = `lb3p${numReports}_${i}_${crypto.randomUUID().slice(0, 5)}`;
        const sess = await storeMod.createSession({ title: `LB3 paired ${numReports}`, conversationId: conv });
        const caller = { requestId: null, conversationId: conv, sessionId: sess.id };
        let runId = `run-lb3-${numReports}-${i}`;
        const localWConvs = [];
        if (numReports > 0) {
          const sp = agentsMod.spawn({
            caller,
            workers: Array.from({ length: numReports }, (_, k) => ({ label: `PW${k}`, task: `task ${k}` }))
          });
          runId = sp.runId;
          sp.created.forEach((w, k) => {
            const wc = `lb3pw${numReports}_${i}_${k}_${crypto.randomUUID().slice(0, 5)}`;
            agentsMod.bindConversation(w.id, wc, runId);
            localWConvs.push(wc);
          });
        }
        const cid = `lb3-pair-${numReports}-${i}`;
        const key = mcpBridgeCallKey(conv, cid);
        parentMap.set(key, { key, callId: cid, conversationId: conv, state: 'admitted', mutating: false, createdAt: Date.now() });
        await persistParent();
        const doc = { browserId: 'lb3-browser', tab: 12 + numReports, documentId: `doc-${cid}`, navigationEpoch: 1 };
        const srcMsgId = `a-src-${cid}`;
        const bRes = await barriersMod.persistSuspendedBarrier({
          key,
          callId: cid,
          agentCommandId: `cmd-${cid}`,
          primeRunId: runId,
          sessionId: sess.id,
          conversationId: conv,
          slotId: SLOT_ALPHA,
          slotGeneration: 1,
          document: doc,
          sourceAssistantTurn: { messageId: srcMsgId, turnId: `t-${cid}`, blocksSignature: 'sig' },
          mode: 'all_terminal',
          targets: [],
          urgentPreempt: true,
          coalesceMs: 0,
          deadlineAt: Date.now() + 60_000,
          pinnedPriorBatchKeys: []
        });
        if (!bRes.ok) throw new Error(`LB3 paired suspend(${numReports}) failed: ${bRes.error}`);
        for (let k = 0; k < localWConvs.length; k++) {
          await finishWorkerWithFence(agentsMod, localWConvs[k], `Paired report ${k}`);
        }
        const rdy = await waitForCondition(
          () => barriersMod.getBarrierByKey(key)?.phase === 'result_ready' && barriersMod.isBarrierWriteLaneIdle(),
          3000,
          1
        );
        if (!rdy.matched) throw new Error(`LB3 paired(${numReports}) did not reach result_ready`);
        const bar = barriersMod.getBarrierByKey(key);
        const canonical = resolveCanonicalBarrierDeliveryPayload(barriersMod, {
          callId: bar.callId,
          priorOutputs: [],
          result: bar.resultPayload,
          resultRevision: bar.resultPayload?.resultRevision ?? null,
          canonicalDeliveryText: bar.resultPayload?.canonicalDeliveryText ?? null,
          canonicalPayloadSha256: bar.resultPayload?.canonicalPayloadSha256 ?? null
        });
        const anchor = `anchor-${cid}`;
        const attemptId = `att-${cid}`;
        const armed = await barriersMod.armBarrierDeliveryIntentNow({
          barrierId: bar.barrierId,
          conversationId: conv,
          slotId: SLOT_ALPHA,
          slotGeneration: 1,
          document: doc,
          deliveryAttemptId: attemptId,
          payloadText: canonical.payloadText,
          deliveryMode: 'canonical',
          resultRevision: canonical.resultRevision,
          requireResultRevision: true,
          expectedCanonicalPayloadSha256: canonical.canonicalPayloadSha256,
          priorRowAnchorId: anchor,
          observedPriorAssistantId: srcMsgId,
          requireStrictProof: true
        });
        if (!armed.authorized) throw new Error(`LB3 paired(${numReports}) arm failed: ${armed.reason}`);
        await durableMod.flushDurable();

        globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
        const t0 = performance.now();
        const conf = await barriersMod.confirmBarrierDeliveryNow({
          barrierId: bar.barrierId,
          conversationId: conv,
          deliveryAttemptId: attemptId,
          acceptedUserMessageId: `u-ack-${cid}`,
          sent: true,
          clicked: true,
          resultRevision: armed.barrier.deliveryReceipt?.resultRevision ?? canonical.resultRevision,
          observedPayloadSha256: armed.payloadSha256,
          observedPriorUserRowId: anchor,
          observedPriorAssistantId: srcMsgId,
          requireStrictAckProof: true,
          document: doc
        });
        const elapsedMs = performance.now() - t0;
        const fsSnap = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
        if (!conf.ok || conf.consumedMessages !== numReports) {
          throw new Error(`LB3 paired(${numReports}) confirm failed: ${JSON.stringify(conf)}`);
        }
        return { elapsedMs: roundNum(elapsedMs, 3), fs: fsSnap };
      };

      let res0;
      let res3;
      if (i % 2 === 0) {
        res0 = await runConfirmTrial(0);
        res3 = await runConfirmTrial(3);
      } else {
        res3 = await runConfirmTrial(3);
        res0 = await runConfirmTrial(0);
      }

      b3Raw.push({
        sampleIndex: i,
        order: i % 2 === 0 ? '0_then_3' : '3_then_0',
        isolatedStages: {
          stage1_parent_commit: {
            latencyMs: roundNum(stage1Ms, 3),
            logicalCommits: stage1Fs.logicalCommits,
            syncedLogicalCommits: stage1Fs.syncedLogicalCommits,
            fileWrites: stage1Fs.fileWrites,
            fsyncs: stage1Fs.fsync,
            renames: stage1Fs.rename,
            byFile: stage1Fs.byFile,
            byState: stage1Fs.byState
          },
          stage2_swarm_sync_persist: {
            latencyMs: roundNum(stage2Ms, 3),
            logicalCommits: stage2Fs.logicalCommits,
            syncedLogicalCommits: stage2Fs.syncedLogicalCommits,
            fileWrites: stage2Fs.fileWrites,
            syncedFileWrites: stage2Fs.syncedFileWrites,
            unsyncedFileWrites: stage2Fs.unSyncedWriteFiles,
            fsyncs: stage2Fs.fsync,
            renames: stage2Fs.rename,
            byFile: stage2Fs.byFile,
            byState: stage2Fs.byState
          },
          stage3_parent_reconciled_mark: {
            latencyMs: roundNum(stage3Ms, 3),
            logicalCommits: stage3Fs.logicalCommits,
            syncedLogicalCommits: stage3Fs.syncedLogicalCommits,
            fileWrites: stage3Fs.fileWrites,
            syncedFileWrites: stage3Fs.syncedFileWrites,
            unsyncedFileWrites: stage3Fs.unSyncedWriteFiles,
            fsyncs: stage3Fs.fsync,
            renames: stage3Fs.rename,
            byFile: stage3Fs.byFile,
            byState: stage3Fs.byState
          },
          stage2_and_3_reconciliation: {
            latencyMs: roundNum(stage2And3Ms, 3),
            logicalCommits: stage2And3Fs.logicalCommits,
            syncedLogicalCommits: stage2And3Fs.syncedLogicalCommits,
            fileWrites: stage2And3Fs.fileWrites,
            syncedFileWrites: stage2And3Fs.syncedFileWrites,
            unsyncedFileWrites: stage2And3Fs.unSyncedWriteFiles,
            fsyncs: stage2And3Fs.fsync,
            renames: stage2And3Fs.rename,
            byFile: stage2And3Fs.byFile,
            byState: stage2And3Fs.byState
          },
          stage4_sidecar_cleanup: {
            latencyMs: roundNum(stage4Ms, 3),
            logicalCommits: stage4Fs.logicalCommits,
            syncedLogicalCommits: stage4Fs.syncedLogicalCommits,
            fileWrites: stage4Fs.fileWrites,
            fsyncs: stage4Fs.fsync,
            renames: stage4Fs.rename,
            byFile: stage4Fs.byFile,
            byState: stage4Fs.byState
          }
        },
        pairedConfirm: {
          with0ReportsMs: res0.elapsedMs,
          with0ReportsLogicalCommits: res0.fs.logicalCommits,
          with0ReportsFileWrites: res0.fs.fileWrites,
          with0ReportsFsyncs: res0.fs.fsync,
          with3ReportsMs: res3.elapsedMs,
          with3ReportsLogicalCommits: res3.fs.logicalCommits,
          with3ReportsFileWrites: res3.fs.fileWrites,
          with3ReportsFsyncs: res3.fs.fsync,
          overheadMs: roundNum(res3.elapsedMs - res0.elapsedMs, 3),
          extraLogicalCommits: res3.fs.logicalCommits - res0.fs.logicalCommits,
          extraFileWrites: res3.fs.fileWrites - res0.fs.fileWrites,
          extraFsyncs: res3.fs.fsync - res0.fs.fsync
        }
      });
    } finally {
      globalThis.__GF_FS_COUNTERS__ = null;
      barriersMod.setBarrierHostHooks(null);
      await rt.teardown();
    }
  }

  const b3IsolatedStage1Ms = summarizeSeries(
    b3Raw.map((r) => r.isolatedStages.stage1_parent_commit.latencyMs),
    'layerB:b3:stage1',
    'layerB_real_local'
  );
  const b3IsolatedStage2Ms = summarizeSeries(
    b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist.latencyMs),
    'layerB:b3:stage2',
    'layerB_real_local'
  );
  const b3IsolatedStage3Ms = summarizeSeries(
    b3Raw.map((r) => r.isolatedStages.stage3_parent_reconciled_mark.latencyMs),
    'layerB:b3:stage3',
    'layerB_real_local'
  );
  const b3IsolatedStage23Ms = summarizeSeries(
    b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation.latencyMs),
    'layerB:b3:stage23',
    'layerB_real_local'
  );
  const b3IsolatedStage4Ms = summarizeSeries(
    b3Raw.map((r) => r.isolatedStages.stage4_sidecar_cleanup.latencyMs),
    'layerB:b3:stage4',
    'layerB_real_local'
  );
  const b3Confirm0Ms = summarizeSeries(
    b3Raw.map((r) => r.pairedConfirm.with0ReportsMs),
    'layerB:b3:confirm0',
    'layerB_real_local'
  );
  const b3Confirm3Ms = summarizeSeries(
    b3Raw.map((r) => r.pairedConfirm.with3ReportsMs),
    'layerB:b3:confirm3',
    'layerB_real_local'
  );
  const b3PairedOverhead = summarizePairedDiff(
    b3Raw.map((r) => r.pairedConfirm.with0ReportsMs),
    b3Raw.map((r) => r.pairedConfirm.with3ReportsMs),
    'layerB:b3:overhead',
    'layerB_real_local'
  );
  process.stdout.write(
    `stage2SyncMed=${b3IsolatedStage2Ms.median}ms stage3Med=${b3IsolatedStage3Ms.median}ms ` +
      `pairedOverheadMed=${b3PairedOverhead.median}ms ` +
      `extraCommits=${Math.round(medianSorted(b3Raw.map((r) => r.pairedConfirm.extraLogicalCommits).sort((a, b) => a - b)))} ` +
      `extraWrites=${Math.round(medianSorted(b3Raw.map((r) => r.pairedConfirm.extraFileWrites).sort((a, b) => a - b)))} ` +
      `extraFsyncs=${Math.round(medianSorted(b3Raw.map((r) => r.pairedConfirm.extraFsyncs).sort((a, b) => a - b)))}\n`
  );

  // =========================================================================
  // B4: Independent-Key Throughput & Coalescing vs Same-Key Contention & Fairness (`withBarrierOpFence`)
  // =========================================================================
  const B4_K = 8;
  process.stdout.write(`[Layer B | 4/8] Independent-key throughput/coalescing vs same-key contention & fairness (K=${B4_K}, N=${samples})... `);
  const b4Raw = [];

  for (let i = 0; i < samples; i++) {
    const rt = await setupIsolatedRuntime(mods, 'gf-lb4-', { withBridge: false, withMcp: false, swarmSync: true });
    try {
      const parentMap = new Map();
      const { hooks } = createDirectParentLedgerHooks(durableMod, agentsMod, parentMap);
      barriersMod.setBarrierHostHooks(hooks);

      // 4c: Measure concurrent persistSuspendedBarrier + independent-key coalescing settlement across K=8 distinct keys
      const specs = Array.from({ length: B4_K }, (_, k) => {
        const conv = `lb4-c-${i}-${k}-${crypto.randomUUID().slice(0, 6)}`;
        const cid = `lb4-call-${k}`;
        const key = mcpBridgeCallKey(conv, cid);
        parentMap.set(key, { key, callId: cid, conversationId: conv, state: 'admitted', mutating: false, createdAt: Date.now() });
        return {
          key,
          callId: cid,
          conversationId: conv,
          doc: { browserId: 'lb4-browser', tab: 100 + k, documentId: `doc-${k}`, navigationEpoch: 1 }
        };
      });

      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tWriteLane = performance.now();
      const persisted = await Promise.all(
        specs.map((s, k) =>
          barriersMod.persistSuspendedBarrier({
            key: s.key,
            callId: s.callId,
            agentCommandId: `cmd-lb4-${k}`,
            primeRunId: `run-lb4-${k}`,
            sessionId: `sess-lb4-${k}`,
            conversationId: s.conversationId,
            slotId: SLOT_ALPHA,
            slotGeneration: 1,
            document: s.doc,
            sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
            mode: 'all_terminal',
            targets: [],
            urgentPreempt: true,
            coalesceMs: 0,
            deadlineAt: Date.now() + 60_000,
            pinnedPriorBatchKeys: []
          })
        )
      );
      const writeLaneTotalMs = performance.now() - tWriteLane;
      const writeLaneFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      if (!persisted.every((p) => p.ok)) throw new Error('LB4 persistSuspendedBarrier failed');

      // Wait until all K barriers reach result_ready & write lane is idle (independent-key coalescing settle)
      const tCoalesceSettle = performance.now();
      const allReady = await waitForCondition(
        () =>
          specs.every((s) => barriersMod.getBarrierByKey(s.key)?.phase === 'result_ready') &&
          barriersMod.isBarrierWriteLaneIdle(),
        4000,
        1
      );
      const distinctCoalesceSettleMs = performance.now() - tCoalesceSettle;
      const writeAndSettleFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      if (!allReady.matched) throw new Error('LB4 barriers did not reach result_ready');
      const liveBarriers = specs.map((s) => ({ spec: s, barrier: barriersMod.getBarrierByKey(s.key) }));

      // 4a: Claim throughput (K distinct keys in parallel vs K concurrent claims on same key)
      const runDistinctClaims = async () => {
        const t0 = performance.now();
        const res = await Promise.all(
          liveBarriers.map(({ spec, barrier }) =>
            barriersMod.claimBarrierForDeliveryNow({
              barrierId: barrier.barrierId,
              conversationId: spec.conversationId,
              slotId: SLOT_ALPHA,
              slotGeneration: 1,
              document: spec.doc
            })
          )
        );
        const dt = performance.now() - t0;
        if (!res.every((r) => r.ok)) throw new Error('LB4 distinct claim failed');
        return dt;
      };
      const runSameKeyClaims = async () => {
        const target = liveBarriers[0];
        const t0 = performance.now();
        const res = await Promise.all(
          Array.from({ length: B4_K }, () =>
            barriersMod.claimBarrierForDeliveryNow({
              barrierId: target.barrier.barrierId,
              conversationId: target.spec.conversationId,
              slotId: SLOT_ALPHA,
              slotGeneration: 1,
              document: target.spec.doc
            })
          )
        );
        const dt = performance.now() - t0;
        if (!res.every((r) => r.ok)) throw new Error('LB4 same-key claim failed');
        return dt;
      };

      // 4b: Direct withBarrierOpFence parallel distinct keys vs same-key serialization + FIFO fairness over real durable read
      const runDistinctFenceIo = async () => {
        let inFlight = 0;
        let maxConcurrent = 0;
        const perOpMs = [];
        const serviceMs = [];
        const t0 = performance.now();
        await Promise.all(
          specs.map((s) => {
            const opStart = performance.now();
            return barriersMod.withBarrierOpFence(s.key, async () => {
              const enter = performance.now();
              inFlight += 1;
              if (inFlight > maxConcurrent) maxConcurrent = inFlight;
              await durableMod.readDurable(barriersMod.MCP_BRIDGE_BARRIERS_STATE);
              inFlight -= 1;
              const end = performance.now();
              serviceMs.push(end - enter);
              perOpMs.push(end - opStart);
            });
          })
        );
        const sortedOps = [...perOpMs].sort((a, b) => a - b);
        return {
          totalMs: performance.now() - t0,
          maxConcurrent,
          meanOpMs: perOpMs.reduce((a, b) => a + b, 0) / perOpMs.length,
          p50OpMs: medianSorted(sortedOps),
          p95OpMs: quantileSorted(sortedOps, 0.95),
          serviceMs
        };
      };
      const runSameKeyFenceIo = async () => {
        let inFlight = 0;
        let maxConcurrent = 0;
        const entryOrder = [];
        const perOpMs = [];
        const queueWaitMs = [];
        const serviceMs = [];
        const sharedKey = specs[0].key;
        const t0 = performance.now();
        await Promise.all(
          Array.from({ length: B4_K }, (_, idx) => {
            const opStart = performance.now();
            return barriersMod.withBarrierOpFence(sharedKey, async () => {
              const enter = performance.now();
              entryOrder.push(idx);
              queueWaitMs.push(enter - opStart);
              inFlight += 1;
              if (inFlight > maxConcurrent) maxConcurrent = inFlight;
              await durableMod.readDurable(barriersMod.MCP_BRIDGE_BARRIERS_STATE);
              inFlight -= 1;
              const end = performance.now();
              serviceMs.push(end - enter);
              perOpMs.push(end - opStart);
            });
          })
        );
        const fifoOrderPreserved =
          entryOrder.length === B4_K && entryOrder.every((val, pos) => val === pos);
        const sortedOps = [...perOpMs].sort((a, b) => a - b);
        const sortedWait = [...queueWaitMs].sort((a, b) => a - b);
        return {
          totalMs: performance.now() - t0,
          maxConcurrent,
          meanOpMs: perOpMs.reduce((a, b) => a + b, 0) / perOpMs.length,
          p50OpMs: medianSorted(sortedOps),
          p95OpMs: quantileSorted(sortedOps, 0.95),
          maxOpMs: sortedOps[sortedOps.length - 1] ?? 0,
          p50WaitMs: medianSorted(sortedWait),
          p95WaitMs: quantileSorted(sortedWait, 0.95),
          maxWaitMs: sortedWait[sortedWait.length - 1] ?? 0,
          fifoOrderPreserved,
          starvationCount: B4_K - entryOrder.length,
          jainsFairnessService: jainsFairnessIndex(serviceMs),
          jainsFairnessTotalLatency: jainsFairnessIndex(perOpMs)
        };
      };

      let distinctClaimMs;
      let sameKeyClaimMs;
      let distinctFence;
      let sameKeyFence;
      if (i % 2 === 0) {
        distinctClaimMs = await runDistinctClaims();
        sameKeyClaimMs = await runSameKeyClaims();
        distinctFence = await runDistinctFenceIo();
        sameKeyFence = await runSameKeyFenceIo();
      } else {
        sameKeyClaimMs = await runSameKeyClaims();
        distinctClaimMs = await runDistinctClaims();
        sameKeyFence = await runSameKeyFenceIo();
        distinctFence = await runDistinctFenceIo();
      }

      b4Raw.push({
        sampleIndex: i,
        k: B4_K,
        writeLaneTotalMs: roundNum(writeLaneTotalMs, 3),
        writeLaneOpsPerSec: roundNum(writeLaneTotalMs > 0 ? (B4_K * 1000) / writeLaneTotalMs : 0, 2),
        writeLaneLogicalCommits: writeLaneFs.logicalCommits,
        writeLaneFileWrites: writeLaneFs.fileWrites,
        writeLaneFsyncs: writeLaneFs.fsync,
        distinctCoalesceSettleMs: roundNum(distinctCoalesceSettleMs, 3),
        distinctEndToEndSettleOpsPerSec: roundNum(
          writeLaneTotalMs + distinctCoalesceSettleMs > 0
            ? (B4_K * 1000) / (writeLaneTotalMs + distinctCoalesceSettleMs)
            : 0,
          2
        ),
        writeAndSettleLogicalCommits: writeAndSettleFs.logicalCommits,
        writeAndSettleFileWrites: writeAndSettleFs.fileWrites,
        writeAndSettleFsyncs: writeAndSettleFs.fsync,
        distinctClaimTotalMs: roundNum(distinctClaimMs, 3),
        distinctClaimOpsPerSec: roundNum(distinctClaimMs > 0 ? (B4_K * 1000) / distinctClaimMs : 0, 2),
        sameKeyClaimTotalMs: roundNum(sameKeyClaimMs, 3),
        sameKeyClaimOpsPerSec: roundNum(sameKeyClaimMs > 0 ? (B4_K * 1000) / sameKeyClaimMs : 0, 2),
        distinctFenceTotalMs: roundNum(distinctFence.totalMs, 3),
        distinctFenceMeanOpMs: roundNum(distinctFence.meanOpMs, 3),
        distinctFenceP50OpMs: roundNum(distinctFence.p50OpMs, 3),
        distinctFenceP95OpMs: roundNum(distinctFence.p95OpMs, 3),
        distinctFenceOpsPerSec: roundNum(distinctFence.totalMs > 0 ? (B4_K * 1000) / distinctFence.totalMs : 0, 2),
        maxConcurrentDistinctKeys: distinctFence.maxConcurrent,
        sameKeyFenceTotalMs: roundNum(sameKeyFence.totalMs, 3),
        sameKeyFenceMeanOpMs: roundNum(sameKeyFence.meanOpMs, 3),
        sameKeyFenceP50OpMs: roundNum(sameKeyFence.p50OpMs, 3),
        sameKeyFenceP95OpMs: roundNum(sameKeyFence.p95OpMs, 3),
        sameKeyFenceMaxOpMs: roundNum(sameKeyFence.maxOpMs, 3),
        sameKeyFenceP50WaitMs: roundNum(sameKeyFence.p50WaitMs, 3),
        sameKeyFenceP95WaitMs: roundNum(sameKeyFence.p95WaitMs, 3),
        sameKeyFenceMaxWaitMs: roundNum(sameKeyFence.maxWaitMs, 3),
        sameKeyFenceOpsPerSec: roundNum(sameKeyFence.totalMs > 0 ? (B4_K * 1000) / sameKeyFence.totalMs : 0, 2),
        maxConcurrentSameKey: sameKeyFence.maxConcurrent,
        fifoOrderPreserved: sameKeyFence.fifoOrderPreserved,
        starvationCount: sameKeyFence.starvationCount,
        jainsFairnessService: sameKeyFence.jainsFairnessService,
        jainsFairnessTotalLatency: sameKeyFence.jainsFairnessTotalLatency
      });
    } finally {
      globalThis.__GF_FS_COUNTERS__ = null;
      barriersMod.setBarrierHostHooks(null);
      await rt.teardown();
    }
  }

  const b4DistinctFenceMs = summarizeSeries(b4Raw.map((r) => r.distinctFenceTotalMs), 'layerB:b4:distFenceMs', 'layerB_real_local');
  const b4SameKeyFenceMs = summarizeSeries(b4Raw.map((r) => r.sameKeyFenceTotalMs), 'layerB:b4:sameFenceMs', 'layerB_real_local');
  const b4SameKeyPerOpP95Ms = summarizeSeries(b4Raw.map((r) => r.sameKeyFenceP95OpMs), 'layerB:b4:sameOpP95Ms', 'layerB_real_local');
  const b4SameKeyQueueWaitP95Ms = summarizeSeries(b4Raw.map((r) => r.sameKeyFenceP95WaitMs), 'layerB:b4:sameWaitP95Ms', 'layerB_real_local');
  const b4FenceContentionDiff = summarizePairedDiff(
    b4Raw.map((r) => r.distinctFenceTotalMs),
    b4Raw.map((r) => r.sameKeyFenceTotalMs),
    'layerB:b4:fenceContentionDiff',
    'layerB_real_local'
  );
  const b4WriteLaneOpsSec = summarizeSeries(b4Raw.map((r) => r.writeLaneOpsPerSec), 'layerB:b4:writeOpsSec', 'layerB_real_local');
  const b4DistinctSettleOpsSec = summarizeSeries(
    b4Raw.map((r) => r.distinctEndToEndSettleOpsPerSec),
    'layerB:b4:distSettleOpsSec',
    'layerB_real_local'
  );
  const b4DistinctOpsSec = summarizeSeries(b4Raw.map((r) => r.distinctFenceOpsPerSec), 'layerB:b4:distOpsSec', 'layerB_real_local');
  const b4SameKeyOpsSec = summarizeSeries(b4Raw.map((r) => r.sameKeyFenceOpsPerSec), 'layerB:b4:sameOpsSec', 'layerB_real_local');
  const b4SameKeyStrictlySerialized = b4Raw.every((r) => r.maxConcurrentSameKey === 1);
  const b4DistinctKeysRanInParallel = b4Raw.some((r) => r.maxConcurrentDistinctKeys > 1);
  const b4AllFifoOrderPreserved = b4Raw.every((r) => r.fifoOrderPreserved === true);
  const b4TotalStarvationCount = b4Raw.reduce((s, r) => s + (r.starvationCount || 0), 0);
  const b4JainsFairnessServiceMedian = roundNum(
    medianSorted(b4Raw.map((r) => r.jainsFairnessService).sort((a, b) => a - b)),
    4
  );
  const b4JainsFairnessTotalMedian = roundNum(
    medianSorted(b4Raw.map((r) => r.jainsFairnessTotalLatency).sort((a, b) => a - b)),
    4
  );
  process.stdout.write(
    `distinctFenceMed=${b4DistinctFenceMs.median}ms (${b4DistinctOpsSec.median} ops/s) ` +
      `sameKeyFenceMed=${b4SameKeyFenceMs.median}ms (${b4SameKeyOpsSec.median} ops/s) ` +
      `strictSerial=${b4SameKeyStrictlySerialized} fifo=${b4AllFifoOrderPreserved} jain=${b4JainsFairnessServiceMedian}\n`
  );

  // =========================================================================
  // B5: Wake Latency & Idle Coalescing Latency (with `{ sync: true }` Swarm Persistence)
  // =========================================================================
  process.stdout.write(`[Layer B | 5/8] Wake latency & idle coalescing latency (N=${samples})... `);
  const b5Raw = [];
  const B5_COALESCE_WINDOW_MS = 120;

  for (let i = 0; i < samples; i++) {
    const rt = await setupIsolatedRuntime(mods, 'gf-lb5-', { withBridge: false, withMcp: false, swarmSync: true });
    try {
      const waitChangeResolvers = new Map();
      const parentMap = new Map();
      const { hooks } = createDirectParentLedgerHooks(durableMod, agentsMod, parentMap);
      barriersMod.setBarrierHostHooks({
        ...hooks,
        onBarrierChanged: (convId) => {
          const fn = waitChangeResolvers.get(convId);
          if (fn) fn();
        }
      });

      const waitForResultReadyEvent = (convId, barrierId, timeoutMs = 3000) =>
        new Promise((resolve, reject) => {
          if (barriersMod.getBarrierById(barrierId)?.phase === 'result_ready') {
            resolve(performance.now());
            return;
          }
          const timer = setTimeout(() => {
            waitChangeResolvers.delete(convId);
            reject(new Error(`B5 barrier ${barrierId} timed out waiting for result_ready`));
          }, timeoutMs);
          waitChangeResolvers.set(convId, () => {
            if (barriersMod.getBarrierById(barrierId)?.phase === 'result_ready') {
              clearTimeout(timer);
              waitChangeResolvers.delete(convId);
              resolve(performance.now());
            }
          });
        });

      const setupBarrierCase = async (tag, workerCount, mode, coalesceMs) => {
        const conv = `lb5-${tag}-${i}-${crypto.randomUUID().slice(0, 5)}`;
        const sess = await storeMod.createSession({ title: `LB5 ${tag}`, conversationId: conv });
        const caller = { requestId: null, conversationId: conv, sessionId: sess.id };
        const sp = agentsMod.spawn({
          caller,
          workers: Array.from({ length: workerCount }, (_, k) => ({ label: `${tag}W${k}`, task: 't' }))
        });
        const wConvs = sp.created.map((w, k) => {
          const wc = `lb5w-${tag}-${i}-${k}-${crypto.randomUUID().slice(0, 5)}`;
          agentsMod.bindConversation(w.id, wc, sp.runId);
          return wc;
        });
        const cid = `lb5-call-${tag}-${i}`;
        const key = mcpBridgeCallKey(conv, cid);
        parentMap.set(key, { key, callId: cid, conversationId: conv, state: 'admitted', mutating: false, createdAt: Date.now() });
        const res = await barriersMod.persistSuspendedBarrier({
          key,
          callId: cid,
          agentCommandId: `cmd-${cid}`,
          primeRunId: sp.runId,
          sessionId: sess.id,
          conversationId: conv,
          slotId: SLOT_ALPHA,
          slotGeneration: 1,
          document: { browserId: 'lb5-browser', tab: 50, documentId: `doc-${cid}`, navigationEpoch: 1 },
          sourceAssistantTurn: { messageId: null, turnId: null, blocksSignature: null },
          mode,
          targets: [],
          urgentPreempt: true,
          coalesceMs,
          deadlineAt: Date.now() + 60_000,
          pinnedPriorBatchKeys: []
        });
        if (!res.ok) throw new Error(`LB5 ${tag} suspend failed: ${res.error}`);
        return { conv, key, barrierId: res.barrier.barrierId, wConvs };
      };

      const finishWorkerDurably = async (workerConv, reportText) => {
        const fenced = agentsMod.fenceWorkerGenerationAdmission(workerConv);
        const fin = agentsMod.finishWorkerConversation(workerConv, reportText);
        if (fenced && fin && fin.report && fin.info.finishReceiptId) {
          await agentsMod.completeWorkerGenerationClosureDurable({
            conversationId: workerConv,
            assignmentSeq: fenced.assignmentSeq,
            inFlightAdmittedCount: 0,
            unknownOutcomeCount: 0,
            finishReceiptId: fin.info.finishReceiptId,
            reportId: fin.report.id
          });
        }
      };

      // Case 5a: Single-worker fast wake (coalesceMs=750 configured, pendingWorkers=0 -> immediate bypass!)
      const c5a = await setupBarrierCase('single', 1, 'all_terminal', 750);
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const p5a = waitForResultReadyEvent(c5a.conv, c5a.barrierId);
      const t5a = performance.now();
      await finishWorkerDurably(c5a.wConvs[0], 'Single fast wake report');
      const end5a = await p5a;
      const c5aFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      const singleWorkerFastWakeMs = roundNum(end5a - t5a, 3);
      await barriersMod.cancelBarrierForConversationNow(c5a.conv, 'cancel_delivery', 'lb5_cleanup');

      // Case 5b: Multi-worker coalesce window held (2 workers, mode='any', coalesceMs=120; W1 finishes, W2 stays active)
      const c5b = await setupBarrierCase('coalesce', 2, 'any', B5_COALESCE_WINDOW_MS);
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const p5b = waitForResultReadyEvent(c5b.conv, c5b.barrierId);
      const t5b = performance.now();
      await finishWorkerDurably(c5b.wConvs[0], 'W1 finished while W2 still active');
      const end5b = await p5b;
      const c5bFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      const multiWorkerCoalesceWindowMs = roundNum(end5b - t5b, 3);
      await barriersMod.cancelBarrierForConversationNow(c5b.conv, 'cancel_delivery', 'lb5_cleanup');

      // Case 5c: Multi-worker burst coalesce short-circuit (2 workers, mode='any', coalesceMs=750; W2 finishes 20ms after W1)
      const c5c = await setupBarrierCase('burst', 2, 'any', 750);
      const p5c = waitForResultReadyEvent(c5c.conv, c5c.barrierId);
      await finishWorkerDurably(c5c.wConvs[0], 'Burst W1 report');
      await delay(20);
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const t5cW2 = performance.now();
      await finishWorkerDurably(c5c.wConvs[1], 'Burst W2 report');
      const end5c = await p5c;
      const c5cFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      const burstAfterW2WakeMs = roundNum(end5c - t5cW2, 3);
      const burstCoalescedCount = barriersMod.getBarrierById(c5c.barrierId)?.resultPayload?.peekedMessageIds?.length ?? 0;
      await barriersMod.cancelBarrierForConversationNow(c5c.conv, 'cancel_delivery', 'lb5_cleanup');

      // Case 5d: Urgent preemption bypasses 750ms coalesce window while W2 stays active
      const c5d = await setupBarrierCase('urgent', 2, 'all_terminal', 750);
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const p5d = waitForResultReadyEvent(c5d.conv, c5d.barrierId);
      const t5d = performance.now();
      agentsMod.sendMessage({ conversationId: c5d.wConvs[0] }, 'prime', 'URGENT_B5_FINDING', { urgent: true });
      const end5d = await p5d;
      const c5dFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      const urgentPreemptWakeMs = roundNum(end5d - t5d, 3);
      const urgentReason = barriersMod.getBarrierById(c5d.barrierId)?.resultPayload?.wakeReason ?? null;
      await barriersMod.cancelBarrierForConversationNow(c5d.conv, 'cancel_delivery', 'lb5_cleanup');

      b5Raw.push({
        sampleIndex: i,
        singleWorkerFastWakeMs,
        singleWorkerFastWakeIo: { logicalCommits: c5aFs.logicalCommits, fileWrites: c5aFs.fileWrites, fsyncCalls: c5aFs.fsync },
        multiWorkerCoalesceWindowMs,
        multiWorkerCoalesceWindowIo: { logicalCommits: c5bFs.logicalCommits, fileWrites: c5bFs.fileWrites, fsyncCalls: c5bFs.fsync },
        configuredCoalesceWindowMs: B5_COALESCE_WINDOW_MS,
        coalesceWindowHeld: multiWorkerCoalesceWindowMs >= B5_COALESCE_WINDOW_MS - 15,
        burstAfterW2WakeMs,
        burstAfterW2WakeIo: { logicalCommits: c5cFs.logicalCommits, fileWrites: c5cFs.fileWrites, fsyncCalls: c5cFs.fsync },
        burstCoalescedCount,
        urgentPreemptWakeMs,
        urgentPreemptWakeIo: { logicalCommits: c5dFs.logicalCommits, fileWrites: c5dFs.fileWrites, fsyncCalls: c5dFs.fsync },
        urgentReason
      });
    } finally {
      globalThis.__GF_FS_COUNTERS__ = null;
      barriersMod.setBarrierHostHooks(null);
      await rt.teardown();
    }
  }

  const b5SingleFast = summarizeSeries(b5Raw.map((r) => r.singleWorkerFastWakeMs), 'layerB:b5:single', 'layerB_real_local');
  const b5CoalesceWin = summarizeSeries(b5Raw.map((r) => r.multiWorkerCoalesceWindowMs), 'layerB:b5:coalesce', 'layerB_real_local');
  const b5BurstShort = summarizeSeries(b5Raw.map((r) => r.burstAfterW2WakeMs), 'layerB:b5:burst', 'layerB_real_local');
  const b5UrgentPreempt = summarizeSeries(b5Raw.map((r) => r.urgentPreemptWakeMs), 'layerB:b5:urgent', 'layerB_real_local');
  const b5CoalesceVsSingleDiff = summarizePairedDiff(
    b5Raw.map((r) => r.singleWorkerFastWakeMs),
    b5Raw.map((r) => r.multiWorkerCoalesceWindowMs),
    'layerB:b5:coalesceMinusSingle',
    'layerB_real_local'
  );
  process.stdout.write(
    `singleFastMed=${b5SingleFast.median}ms coalesce(${B5_COALESCE_WINDOW_MS}ms)Med=${b5CoalesceWin.median}ms ` +
      `burstShortMed=${b5BurstShort.median}ms urgentMed=${b5UrgentPreempt.median}ms\n`
  );

  // =========================================================================
  // B6: Memory, Retention & Bounded-State Ring Footprint (Barriers + Telemetry + ReadLedger)
  // =========================================================================
  process.stdout.write(`[Layer B | 6/8] Memory, retention & bounded-state ring footprint (1/8/32 barriers, N=${samples})... `);
  const b6Raw = [];
  const loadLevels = [1, 8, 32];

  for (let i = 0; i < samples; i++) {
    const rt = await setupIsolatedRuntime(mods, 'gf-lb6-', { withBridge: false, withMcp: false, swarmSync: true });
    try {
      const levelSnapshots = {};
      for (const count of loadLevels) {
        const memBefore = process.memoryUsage();
        const calls = [];
        const barriers = [];
        const parentMap = new Map();
        const now = Date.now();

        for (let b = 0; b < count; b++) {
          const conv = `lb6-conv-${count}-${b}-${crypto.randomUUID().slice(0, 6)}`;
          const pinnedKeys = [];
          const priorOutputsForEnvelope = [];
          for (let p = 0; p < 2; p++) {
            const pcid = `prior-${b}-${p}`;
            const pkey = mcpBridgeCallKey(conv, pcid);
            pinnedKeys.push(pkey);
            const pRec = {
              key: pkey,
              fingerprint: sha256String(`fp-${b}-${p}`),
              callId: pcid,
              requestId: `cosmcp_${sha256String(`req-${b}-${p}`)}`,
              conversationId: conv,
              surface: 'core',
              toolName: 'read',
              state: 'completed',
              mutating: false,
              completedAt: now - 10_000,
              response: {
                status: 200,
                body: { ok: true, content: [{ type: 'text', text: `Pinned prior tool output #${b}-${p} (${'x'.repeat(256)})` }] }
              }
            };
            calls.push(pRec);
            parentMap.set(pkey, pRec);
            priorOutputsForEnvelope.push({
              callId: pcid,
              surface: 'core',
              name: 'read',
              status: 200,
              body: pRec.response.body
            });
          }
          const wcid = `wait-${b}`;
          const wkey = mcpBridgeCallKey(conv, wcid);
          const wRec = {
            key: wkey,
            fingerprint: sha256String(`fp-wait-${b}`),
            callId: wcid,
            requestId: `cosmcp_${sha256String(`req-wait-${b}`)}`,
            conversationId: conv,
            state: 'admitted',
            mutating: false,
            createdAt: now
          };
          calls.push(wRec);
          parentMap.set(wkey, wRec);

          const isReady = b % 2 === 1;
          const bodyText = `Coalesced worker summary for barrier ${b}: ${'r'.repeat(512)}`;
          const canonicalText = isReady
            ? barriersMod.formatCanonicalBarrierDeliveryText(priorOutputsForEnvelope, wcid, bodyText, 'core', 'agents')
            : null;
          barriers.push({
            key: wkey,
            barrierId: `lb6-bid-${count}-${b}`,
            callId: wcid,
            agentCommandId: `cmd-${b}`,
            primeRunId: `run-${b}`,
            sessionId: `sess-${b}`,
            conversationId: conv,
            slotId: SLOT_ALPHA,
            slotGeneration: 1,
            document: { browserId: 'lb6-browser', tab: 200 + b, documentId: `doc-${b}`, navigationEpoch: 1 },
            sourceAssistantTurn: { messageId: `a-${b}`, turnId: `t-${b}`, blocksSignature: `sig-${b}` },
            workerGenerations: {
              w1: { workerId: 'w1', conversationId: `wconv-${b}-1`, commandId: `wcmd-${b}-1`, assignmentSeq: 1 },
              w2: { workerId: 'w2', conversationId: `wconv-${b}-2`, commandId: `wcmd-${b}-2`, assignmentSeq: 1 }
            },
            mode: 'all_terminal',
            targets: ['w1', 'w2'],
            urgentPreempt: true,
            coalesceMs: 750,
            phase: isReady ? 'result_ready' : 'suspended',
            createdAt: now,
            deadlineAt: now + 600_000,
            updatedAt: now,
            pinnedPriorBatchKeys: pinnedKeys,
            ...(isReady
              ? {
                  resultPayload: {
                    ok: true,
                    wakeReason: 'all_terminal',
                    content: [{ type: 'text', text: bodyText }],
                    resultRevision: crypto.randomUUID(),
                    canonicalDeliveryText: canonicalText,
                    canonicalPayloadSha256: barriersMod.canonicalBarrierPayloadSha256(canonicalText),
                    canonicalReportIds: [`msg-${b}-1`, `msg-${b}-2`],
                    peekedMessageIds: [`msg-${b}-1`, `msg-${b}-2`],
                    assembledAt: now
                  }
                }
              : {})
          });
        }

        await durableMod.writeDurableNow('mcp-bridge-calls', { version: 1, calls }, { sync: true });
        await durableMod.writeDurableNow(
          barriersMod.MCP_BRIDGE_BARRIERS_STATE,
          { version: 1, savedAt: now, barriers },
          { sync: true }
        );
        await barriersMod.reconcileBarriersWithParentLedger(parentMap, { deferWatchers: true });
        const memAfter = process.memoryUsage();

        const estimatedSidecarBytes = barriersMod.estimatedBarrierSidecarBytes();
        const sidecarDiskPath = path.join(rt.dir, 'state', 'mcp-bridge-barriers.json');
        const parentDiskPath = path.join(rt.dir, 'state', 'mcp-bridge-calls.json');
        const sidecarDiskBytes = existsSync(sidecarDiskPath) ? statSync(sidecarDiskPath).size : 0;
        const parentDiskBytes = existsSync(parentDiskPath) ? statSync(parentDiskPath).size : 0;
        const activeCount = barriersMod.activeBarrierCount();

        barriersMod.resetBarriersForTests();
        const postCleanupEstimatedBytes = barriersMod.estimatedBarrierSidecarBytes();
        const postCleanupActiveCount = barriersMod.activeBarrierCount();

        levelSnapshots[`load_${count}_barriers`] = {
          barriers: count,
          activeCountVerified: activeCount === count,
          estimatedSidecarBytes,
          sidecarDiskBytes,
          parentDiskBytes,
          combinedDiskBytes: sidecarDiskBytes + parentDiskBytes,
          sidecarBytesPerBarrier: roundNum(sidecarDiskBytes / count, 1),
          parentBytesPerBarrier: roundNum(parentDiskBytes / count, 1),
          heapDeltaKb: roundNum((memAfter.heapUsed - memBefore.heapUsed) / 1024, 2),
          rssDeltaKb: roundNum((memAfter.rss - memBefore.rss) / 1024, 2),
          cleanupReclaimedToZero: postCleanupActiveCount === 0 && postCleanupEstimatedBytes === 0
        };
      }

      // Bounded-state ring verification on real telemetry-observer + barriers + read-ledger
      telemetryObserverMod.resetTelemetryObserverForTests();
      const ringMemBefore = process.memoryUsage();
      for (let e = 0; e < 60; e++) {
        telemetryObserverMod.recordInvocationObservation({
          role: 'prime',
          provider: 'gemini',
          tier: 'pro',
          slotId: SLOT_ALPHA,
          sessionId: `sess-ring-${i}`,
          invocationAttemptId: `inv-ring-${i}-${e}`,
          contextBytes: 1024 + e * 16,
          toolRoundTrips: 1
        });
        telemetryObserverMod.recordTaskYieldObservation({
          provider: 'gemini',
          tier: 'pro',
          slotId: SLOT_ALPHA,
          verifiedTaskCompletions: 1,
          completionLatencyMs: 5 + (e % 17)
        });
      }
      await telemetryObserverMod.flushTelemetryObserver();
      const ringMemAfter = process.memoryUsage();
      const telSnap = telemetryObserverMod.telemetrySnapshot();
      const telDedup = telemetryObserverMod.getTelemetryDedupStatus();
      const telDiskPath = path.join(rt.dir, 'state', `${telemetryObserverMod.TCASE_TELEMETRY_STATE}.json`);
      const telDiskBytes = existsSync(telDiskPath) ? statSync(telDiskPath).size : 0;
      const readLedgerStats = localIntelligenceMod.conversationReadLedger.stats();
      const observedTelemetrySeenKeys = telDedup.retainedSeenKeysCount;
      const boundedRings = {
        maxActiveBarriersCap: barriersMod.MAX_ACTIVE_BARRIERS,
        telemetryMaxEventsCap: telemetryObserverMod.MAX_TELEMETRY_EVENTS,
        telemetryMaxBytesCap: telemetryObserverMod.MAX_TELEMETRY_BYTES,
        telemetryMaxLatencySamplesCap: telemetryObserverMod.MAX_LATENCY_SAMPLES,
        telemetryMaxQuotaSlotsCap: telemetryObserverMod.MAX_QUOTA_SLOTS,
        telemetryMaxSeenKeysCap: telemetryObserverMod.MAX_SEEN_INVOCATION_KEYS,
        observedTelemetryEvents: telSnap.events.length,
        observedTelemetrySeenKeys,
        observedTelemetryDiskBytes: telDiskBytes,
        observedReadLedgerFiles: readLedgerStats.files,
        ringHeapDeltaKb: roundNum((ringMemAfter.heapUsed - ringMemBefore.heapUsed) / 1024, 2),
        withinAllCaps:
          Number.isInteger(observedTelemetrySeenKeys) &&
          observedTelemetrySeenKeys > 0 &&
          telSnap.events.length <= telemetryObserverMod.MAX_TELEMETRY_EVENTS &&
          observedTelemetrySeenKeys <= telemetryObserverMod.MAX_SEEN_INVOCATION_KEYS &&
          telDiskBytes <= telemetryObserverMod.MAX_TELEMETRY_BYTES
      };

      b6Raw.push({ sampleIndex: i, levels: levelSnapshots, boundedRings });
    } finally {
      await rt.teardown();
    }
  }

  const b6SummaryByLoad = {};
  for (const count of loadLevels) {
    const k = `load_${count}_barriers`;
    b6SummaryByLoad[k] = {
      layer: 'layerB_real_local',
      simulated: false,
      barriers: count,
      estimatedSidecarBytes: summarizeSeries(b6Raw.map((r) => r.levels[k].estimatedSidecarBytes), `layerB:b6:${k}:est`, 'layerB_real_local'),
      sidecarDiskBytes: summarizeSeries(b6Raw.map((r) => r.levels[k].sidecarDiskBytes), `layerB:b6:${k}:sidecar`, 'layerB_real_local'),
      parentDiskBytes: summarizeSeries(b6Raw.map((r) => r.levels[k].parentDiskBytes), `layerB:b6:${k}:parent`, 'layerB_real_local'),
      combinedDiskBytes: summarizeSeries(b6Raw.map((r) => r.levels[k].combinedDiskBytes), `layerB:b6:${k}:combined`, 'layerB_real_local'),
      sidecarBytesPerBarrierMedian: roundNum(
        medianSorted(b6Raw.map((r) => r.levels[k].sidecarBytesPerBarrier).sort((a, b) => a - b)),
        1
      ),
      heapDeltaKb: summarizeSeries(b6Raw.map((r) => r.levels[k].heapDeltaKb), `layerB:b6:${k}:heap`, 'layerB_real_local'),
      rssDeltaKb: summarizeSeries(b6Raw.map((r) => r.levels[k].rssDeltaKb), `layerB:b6:${k}:rss`, 'layerB_real_local'),
      allVerifiedAndReclaimedToZero: b6Raw.every((r) => r.levels[k].activeCountVerified && r.levels[k].cleanupReclaimedToZero)
    };
  }
  const b6BoundedRingsSummary = {
    layer: 'layerB_real_local',
    simulated: false,
    maxActiveBarriersCap: barriersMod.MAX_ACTIVE_BARRIERS,
    telemetryMaxEventsCap: telemetryObserverMod.MAX_TELEMETRY_EVENTS,
    telemetryMaxBytesCap: telemetryObserverMod.MAX_TELEMETRY_BYTES,
    telemetryMaxLatencySamplesCap: telemetryObserverMod.MAX_LATENCY_SAMPLES,
    telemetryMaxQuotaSlotsCap: telemetryObserverMod.MAX_QUOTA_SLOTS,
    telemetryMaxSeenKeysCap: telemetryObserverMod.MAX_SEEN_INVOCATION_KEYS,
    observedTelemetryEventsMedian: Math.round(
      medianSorted(b6Raw.map((r) => r.boundedRings.observedTelemetryEvents).sort((a, b) => a - b))
    ),
    observedTelemetrySeenKeysMedian: Math.round(
      medianSorted(b6Raw.map((r) => r.boundedRings.observedTelemetrySeenKeys).sort((a, b) => a - b))
    ),
    observedTelemetryDiskBytes: summarizeSeries(
      b6Raw.map((r) => r.boundedRings.observedTelemetryDiskBytes),
      'layerB:b6:telDiskBytes',
      'layerB_real_local'
    ),
    ringHeapDeltaKb: summarizeSeries(
      b6Raw.map((r) => r.boundedRings.ringHeapDeltaKb),
      'layerB:b6:ringHeapKb',
      'layerB_real_local'
    ),
    allSamplesWithinCaps: b6Raw.every((r) => r.boundedRings.withinAllCaps)
  };
  process.stdout.write(
    `sidecar1=${Math.round(b6SummaryByLoad.load_1_barriers.sidecarDiskBytes.median)}B ` +
      `sidecar8=${Math.round(b6SummaryByLoad.load_8_barriers.sidecarDiskBytes.median)}B ` +
      `sidecar32=${Math.round(b6SummaryByLoad.load_32_barriers.sidecarDiskBytes.median)}B ` +
      `telRing=${Math.round(b6BoundedRingsSummary.observedTelemetryDiskBytes.median)}B\n`
  );

  // =========================================================================
  // B7: End-to-End Proactive Error-Evidence Latency (Normal + Pathological)
  // =========================================================================
  process.stdout.write(`[Layer B | 7/8] End-to-end buildProactiveErrorEvidence normal + pathological (N=${samples})... `);
  const b7Dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-lb7-'));
  const b7Raw = {
    normalSingleTsFile: [],
    normalMultiFileTsCascade: [],
    pathologicalDeepNestingTs: []
  };

  try {
    const singleFx = buildSingleFileTscFixture('src/engine/worker-reconciler.ts');
    const multiFx = buildMultiFileCascadeFixture();
    const pathFx = buildPathologicalDeepNestingTsFixture('src/pathological/deep-nesting.ts');

    const singleRoot = path.join(b7Dir, 'single');
    await fs.mkdir(path.join(singleRoot, 'src', 'engine'), { recursive: true });
    await fs.writeFile(path.join(singleRoot, singleFx.fileRelPath), singleFx.source, 'utf8');

    const multiRoot = path.join(b7Dir, 'multi');
    for (const f of multiFx.files) {
      const full = path.join(multiRoot, f.rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, f.content, 'utf8');
    }
    await fs.writeFile(path.join(multiRoot, '.env'), multiFx.envContent, 'utf8');

    const pathRoot = path.join(b7Dir, 'pathological');
    const pathFull = path.join(pathRoot, pathFx.relPath);
    await fs.mkdir(path.dirname(pathFull), { recursive: true });
    await fs.writeFile(pathFull, pathFx.source, 'utf8');

    const b7Cases = [
      { key: 'normalSingleTsFile', root: singleRoot, output: singleFx.tscOutput, fileBytes: Buffer.byteLength(singleFx.source, 'utf8') },
      {
        key: 'normalMultiFileTsCascade',
        root: multiRoot,
        output: multiFx.tscOutput,
        fileBytes: multiFx.files.reduce((s, f) => s + Buffer.byteLength(f.content, 'utf8'), 0)
      },
      { key: 'pathologicalDeepNestingTs', root: pathRoot, output: pathFx.tscOutput, fileBytes: pathFx.fileBytes }
    ];
    const b7OrderMatrix = [
      [0, 1, 2],
      [1, 2, 0],
      [2, 0, 1]
    ];

    for (let i = 0; i < samples; i++) {
      const order = b7OrderMatrix[i % 3];
      for (const idx of order) {
        const c = b7Cases[idx];
        const t0 = performance.now();
        const res = await errorEvidenceMod.buildProactiveErrorEvidence({
          commandOutput: c.output,
          projectRoot: c.root,
          virtualRoot: '/workspace'
        });
        const wallElapsedMs = performance.now() - t0;
        const overshoot25 = Math.max(0, wallElapsedMs - COOPERATIVE_SLICE_BUDGET_MS);
        const overshoot15 = Math.max(0, wallElapsedMs - errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.targetCpuMs);
        b7Raw[c.key].push({
          sampleIndex: i,
          wallElapsedMs: roundNum(wallElapsedMs, 3),
          reportedElapsedMs: roundNum(res.elapsedMs, 3),
          overshootBeyond25msMs: roundNum(overshoot25, 3),
          overshootBeyond15msTargetMs: roundNum(overshoot15, 3),
          softCpuBudgetReached: res.softCpuBudgetReached === true,
          slicesCount: res.slices.length,
          emittedBytes: res.text ? Buffer.byteLength(res.text, 'utf8') : 0,
          omittedReasons: [...res.omittedReasons],
          fallbackWindowUsed: res.softCpuBudgetReached === true && res.slices.length > 0,
          fileBytes: c.fileBytes
        });
      }
    }
  } finally {
    await fs.rm(b7Dir, { recursive: true, force: true }).catch(() => undefined);
  }

  const summarizeB7Class = (key, rows) => {
    const wallStats = summarizeSeries(rows.map((r) => r.wallElapsedMs), `layerB:b7:${key}:wall`, 'layerB_real_local');
    const repStats = summarizeSeries(rows.map((r) => r.reportedElapsedMs), `layerB:b7:${key}:reported`, 'layerB_real_local');
    const maxWall = wallStats.max;
    const exceed25 = rows.filter((r) => r.wallElapsedMs > COOPERATIVE_SLICE_BUDGET_MS).length;
    const softBudgetCount = rows.filter((r) => r.softCpuBudgetReached).length;
    const fallbackCount = rows.filter((r) => r.fallbackWindowUsed).length;
    return {
      layer: 'layerB_real_local',
      simulated: false,
      fileBytes: rows[0]?.fileBytes ?? 0,
      cooperativeSliceBudgetMs: COOPERATIVE_SLICE_BUDGET_MS,
      productionTargetCpuMs: errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.targetCpuMs,
      wallElapsedMs: wallStats,
      reportedElapsedMs: repStats,
      worstCaseCooperativeOvershootBeyond25msMs: roundNum(Math.max(0, maxWall - COOPERATIVE_SLICE_BUDGET_MS), 3),
      worstCaseOvershootBeyond15msTargetMs: roundNum(
        Math.max(0, maxWall - errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.targetCpuMs),
        3
      ),
      samplesExceeding25msBudgetCount: exceed25,
      samplesExceeding25msBudgetPct: rows.length > 0 ? roundNum((exceed25 / rows.length) * 100, 2) : 0,
      softCpuBudgetReachedCount: softBudgetCount,
      fallbackWindowUsedCount: fallbackCount,
      slicesProducedMin: rows.length > 0 ? Math.min(...rows.map((r) => r.slicesCount)) : 0,
      slicesProducedMax: rows.length > 0 ? Math.max(...rows.map((r) => r.slicesCount)) : 0
    };
  };

  const b7Summary = {
    layer: 'layerB_real_local',
    simulated: false,
    structuralSlicePipeline: '@lezer/javascript (ts/jsx) AST + outline.ts extractEnclosingSymbolRanges + Secrets Shield',
    cooperativeSliceBudgetMs: COOPERATIVE_SLICE_BUDGET_MS,
    productionTargetCpuMs: errorEvidenceMod.PROACTIVE_ERROR_EVIDENCE_DEFAULTS.targetCpuMs,
    normalSingleTsFile: summarizeB7Class('normalSingleTsFile', b7Raw.normalSingleTsFile),
    normalMultiFileTsCascade: summarizeB7Class('normalMultiFileTsCascade', b7Raw.normalMultiFileTsCascade),
    pathologicalDeepNestingTs: summarizeB7Class('pathologicalDeepNestingTs', b7Raw.pathologicalDeepNestingTs)
  };
  const b7AllMax = Math.max(
    b7Summary.normalSingleTsFile.wallElapsedMs.max,
    b7Summary.normalMultiFileTsCascade.wallElapsedMs.max,
    b7Summary.pathologicalDeepNestingTs.wallElapsedMs.max
  );
  b7Summary.overallWorstCaseMaxMs = roundNum(b7AllMax, 3);
  b7Summary.overallWorstCaseCooperativeOvershootBeyond25msMs = roundNum(
    Math.max(0, b7AllMax - COOPERATIVE_SLICE_BUDGET_MS),
    3
  );
  process.stdout.write(
    `singleMed=${b7Summary.normalSingleTsFile.wallElapsedMs.median}ms ` +
      `multiMed=${b7Summary.normalMultiFileTsCascade.wallElapsedMs.median}ms ` +
      `pathologicalMed=${b7Summary.pathologicalDeepNestingTs.wallElapsedMs.median}ms ` +
      `pathologicalMax=${b7Summary.pathologicalDeepNestingTs.wallElapsedMs.max}ms ` +
      `overshoot25=${b7Summary.overallWorstCaseCooperativeOvershootBeyond25msMs}ms\n`
  );

  // =========================================================================
  // B8: Production `{ sync: true }` vs Legacy Non-Sync `{ sync: false }` Swarm Tradeoff Benchmark
  // (Balanced alternating order on isolated temp dirs — honest durability vs latency accounting!)
  // =========================================================================
  process.stdout.write(`[Layer B | 8/8] Production {sync:true} vs legacy non-sync swarm durability tradeoff (N=${samples})... `);
  const b8Raw = [];

  const runSyncModeTrial = async (sampleIdx, swarmSync) => {
    const rt = await setupIsolatedRuntime(mods, swarmSync ? 'gf-lb8-sync-' : 'gf-lb8-nosync-', {
      withBridge: false,
      withMcp: false,
      swarmSync
    });
    try {
      const parentMap = new Map();
      const { persistParent, hooks } = createDirectParentLedgerHooks(durableMod, agentsMod, parentMap);
      barriersMod.setBarrierHostHooks(hooks);

      const conv = `lb8-${swarmSync ? 's' : 'n'}-${sampleIdx}-${crypto.randomUUID().slice(0, 5)}`;
      const sess = await storeMod.createSession({ title: `LB8 ${swarmSync ? 'sync' : 'nonsync'}`, conversationId: conv });
      const caller = { requestId: null, conversationId: conv, sessionId: sess.id };
      const sp = agentsMod.spawn({
        caller,
        workers: [
          { label: 'TW1', task: 't1' },
          { label: 'TW2', task: 't2' },
          { label: 'TW3', task: 't3' }
        ]
      });
      const wConvs = sp.created.map((w, k) => {
        const wc = `lb8w-${swarmSync ? 's' : 'n'}-${sampleIdx}-${k}-${crypto.randomUUID().slice(0, 5)}`;
        agentsMod.bindConversation(w.id, wc, sp.runId);
        return wc;
      });
      const cid = `lb8-call-${swarmSync ? 's' : 'n'}-${sampleIdx}`;
      const key = mcpBridgeCallKey(conv, cid);
      parentMap.set(key, { key, callId: cid, conversationId: conv, state: 'admitted', mutating: false, createdAt: Date.now() });
      await persistParent();
      const doc = { browserId: 'lb8-browser', tab: 80, documentId: `doc-${cid}`, navigationEpoch: 1 };
      const srcMsgId = `a-src-${cid}`;
      const bRes = await barriersMod.persistSuspendedBarrier({
        key,
        callId: cid,
        agentCommandId: `cmd-${cid}`,
        primeRunId: sp.runId,
        sessionId: sess.id,
        conversationId: conv,
        slotId: SLOT_ALPHA,
        slotGeneration: 1,
        document: doc,
        sourceAssistantTurn: { messageId: srcMsgId, turnId: `t-${cid}`, blocksSignature: 'sig' },
        mode: 'all_terminal',
        targets: [],
        urgentPreempt: true,
        coalesceMs: 0,
        deadlineAt: Date.now() + 60_000,
        pinnedPriorBatchKeys: []
      });
      if (!bRes.ok) throw new Error(`LB8 suspend failed: ${bRes.error}`);
      await durableMod.flushDurable();

      // Phase 1: 3x durable worker generation closures (`finishWorkerWithFence` -> `persistAgentAuthorityNow`)
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tClose = performance.now();
      for (let k = 0; k < wConvs.length; k++) {
        await finishWorkerWithFence(agentsMod, wConvs[k], `LB8 report ${k}`);
      }
      const rdy = await waitForCondition(
        () => barriersMod.getBarrierByKey(key)?.phase === 'result_ready' && barriersMod.isBarrierWriteLaneIdle(),
        3000,
        1
      );
      const workerClosureAndReadyMs = performance.now() - tClose;
      const closureFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      if (!rdy.matched) throw new Error('LB8 barrier did not reach result_ready');

      const bar = barriersMod.getBarrierByKey(key);
      const canonical = resolveCanonicalBarrierDeliveryPayload(barriersMod, {
        callId: bar.callId,
        priorOutputs: [],
        result: bar.resultPayload,
        resultRevision: bar.resultPayload?.resultRevision ?? null,
        canonicalDeliveryText: bar.resultPayload?.canonicalDeliveryText ?? null,
        canonicalPayloadSha256: bar.resultPayload?.canonicalPayloadSha256 ?? null
      });
      const anchor = `anchor-${cid}`;
      const attemptId = `att-${cid}`;
      const armed = await barriersMod.armBarrierDeliveryIntentNow({
        barrierId: bar.barrierId,
        conversationId: conv,
        slotId: SLOT_ALPHA,
        slotGeneration: 1,
        document: doc,
        deliveryAttemptId: attemptId,
        payloadText: canonical.payloadText,
        deliveryMode: 'canonical',
        resultRevision: canonical.resultRevision,
        requireResultRevision: true,
        expectedCanonicalPayloadSha256: canonical.canonicalPayloadSha256,
        priorRowAnchorId: anchor,
        observedPriorAssistantId: srcMsgId,
        requireStrictProof: true
      });
      if (!armed.authorized) throw new Error(`LB8 arm failed: ${armed.reason}`);
      await durableMod.flushDurable();

      // Phase 2: 4-stage confirmBarrierDeliveryNow with 3 reports (Stage 1 + Stage 2 swarm persist + Stage 3 + Stage 4)
      globalThis.__GF_FS_COUNTERS__ = freshFsCounters();
      const tConfirm = performance.now();
      const conf = await barriersMod.confirmBarrierDeliveryNow({
        barrierId: bar.barrierId,
        conversationId: conv,
        deliveryAttemptId: attemptId,
        acceptedUserMessageId: `u-ack-${cid}`,
        sent: true,
        clicked: true,
        resultRevision: armed.barrier.deliveryReceipt?.resultRevision ?? canonical.resultRevision,
        observedPayloadSha256: armed.payloadSha256,
        observedPriorUserRowId: anchor,
        observedPriorAssistantId: srcMsgId,
        requireStrictAckProof: true,
        document: doc
      });
      const confirm3ReportsMs = performance.now() - tConfirm;
      const confirmFs = cloneFsCounters(globalThis.__GF_FS_COUNTERS__);
      if (!conf.ok || conf.consumedMessages !== 3) {
        throw new Error(`LB8 confirm failed: ${JSON.stringify(conf)}`);
      }

      return {
        swarmSync,
        workerClosureAndReadyMs: roundNum(workerClosureAndReadyMs, 3),
        confirm3ReportsMs: roundNum(confirm3ReportsMs, 3),
        totalCycleMs: roundNum(workerClosureAndReadyMs + confirm3ReportsMs, 3),
        closureLogicalCommits: closureFs.logicalCommits,
        closureFileWrites: closureFs.fileWrites,
        closureFsyncCalls: closureFs.fsync,
        confirmLogicalCommits: confirmFs.logicalCommits,
        confirmFileWrites: confirmFs.fileWrites,
        confirmFsyncCalls: confirmFs.fsync,
        totalLogicalCommits: closureFs.logicalCommits + confirmFs.logicalCommits,
        totalFileWrites: closureFs.fileWrites + confirmFs.fileWrites,
        totalFsyncCalls: closureFs.fsync + confirmFs.fsync,
        totalFsyncMs: roundNum(closureFs.fsyncMs + confirmFs.fsyncMs, 3)
      };
    } finally {
      globalThis.__GF_FS_COUNTERS__ = null;
      barriersMod.setBarrierHostHooks(null);
      await rt.teardown();
    }
  };

  for (let i = 0; i < samples; i++) {
    let syncRes;
    let nonSyncRes;
    if (i % 2 === 0) {
      syncRes = await runSyncModeTrial(i, true);
      nonSyncRes = await runSyncModeTrial(i, false);
    } else {
      nonSyncRes = await runSyncModeTrial(i, false);
      syncRes = await runSyncModeTrial(i, true);
    }
    b8Raw.push({
      sampleIndex: i,
      order: i % 2 === 0 ? 'sync_true_then_false' : 'sync_false_then_true',
      productionSyncTrue: syncRes,
      legacyNonSyncFalse: nonSyncRes,
      deltaMs: {
        workerClosureAndReadyMs: roundNum(syncRes.workerClosureAndReadyMs - nonSyncRes.workerClosureAndReadyMs, 3),
        confirm3ReportsMs: roundNum(syncRes.confirm3ReportsMs - nonSyncRes.confirm3ReportsMs, 3),
        totalCycleMs: roundNum(syncRes.totalCycleMs - nonSyncRes.totalCycleMs, 3)
      },
      extraFsyncCallsConfirm: syncRes.confirmFsyncCalls - nonSyncRes.confirmFsyncCalls,
      extraFsyncCallsTotal: syncRes.totalFsyncCalls - nonSyncRes.totalFsyncCalls,
      extraLogicalCommitsTotal: syncRes.totalLogicalCommits - nonSyncRes.totalLogicalCommits,
      extraFileWritesTotal: syncRes.totalFileWrites - nonSyncRes.totalFileWrites
    });
  }

  const b8SyncConfirmMs = summarizeSeries(b8Raw.map((r) => r.productionSyncTrue.confirm3ReportsMs), 'layerB:b8:syncConfirm', 'layerB_real_local');
  const b8NonSyncConfirmMs = summarizeSeries(b8Raw.map((r) => r.legacyNonSyncFalse.confirm3ReportsMs), 'layerB:b8:nonSyncConfirm', 'layerB_real_local');
  const b8ConfirmDiff = summarizePairedDiff(
    b8Raw.map((r) => r.legacyNonSyncFalse.confirm3ReportsMs),
    b8Raw.map((r) => r.productionSyncTrue.confirm3ReportsMs),
    'layerB:b8:syncMinusNonSyncConfirm',
    'layerB_real_local'
  );
  const b8SyncTotalMs = summarizeSeries(b8Raw.map((r) => r.productionSyncTrue.totalCycleMs), 'layerB:b8:syncTotal', 'layerB_real_local');
  const b8NonSyncTotalMs = summarizeSeries(b8Raw.map((r) => r.legacyNonSyncFalse.totalCycleMs), 'layerB:b8:nonSyncTotal', 'layerB_real_local');
  const b8TotalDiff = summarizePairedDiff(
    b8Raw.map((r) => r.legacyNonSyncFalse.totalCycleMs),
    b8Raw.map((r) => r.productionSyncTrue.totalCycleMs),
    'layerB:b8:syncMinusNonSyncTotal',
    'layerB_real_local'
  );
  const b8SyncClosureMs = summarizeSeries(b8Raw.map((r) => r.productionSyncTrue.workerClosureAndReadyMs), 'layerB:b8:syncClosure', 'layerB_real_local');
  const b8NonSyncClosureMs = summarizeSeries(b8Raw.map((r) => r.legacyNonSyncFalse.workerClosureAndReadyMs), 'layerB:b8:nonSyncClosure', 'layerB_real_local');
  const b8ClosureDiff = summarizePairedDiff(
    b8Raw.map((r) => r.legacyNonSyncFalse.workerClosureAndReadyMs),
    b8Raw.map((r) => r.productionSyncTrue.workerClosureAndReadyMs),
    'layerB:b8:syncMinusNonSyncClosure',
    'layerB_real_local'
  );
  const b8ExtraFsyncConfirmMed = Math.round(medianSorted(b8Raw.map((r) => r.extraFsyncCallsConfirm).sort((a, b) => a - b)));
  const b8ExtraFsyncTotalMed = Math.round(medianSorted(b8Raw.map((r) => r.extraFsyncCallsTotal).sort((a, b) => a - b)));
  const b8ConfirmLatencyRatio =
    b8NonSyncConfirmMs.median > 0 ? roundNum(b8SyncConfirmMs.median / b8NonSyncConfirmMs.median, 3) : 1;
  const b8TotalLatencyRatio =
    b8NonSyncTotalMs.median > 0 ? roundNum(b8SyncTotalMs.median / b8NonSyncTotalMs.median, 3) : 1;
  process.stdout.write(
    `confirmSyncMed=${b8SyncConfirmMs.median}ms vs nonSyncMed=${b8NonSyncConfirmMs.median}ms ` +
      `(delta=${b8ConfirmDiff.median}ms, +${b8ExtraFsyncConfirmMed} fsyncs, ${b8ConfirmLatencyRatio}x)\n`
  );

  // Assemble Layer B summary
  const directStageBreakdown = {
    stage1_parent_commit: {
      logicalCommits: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage1_parent_commit.logicalCommits).sort((a, b) => a - b))),
      fileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage1_parent_commit.fileWrites).sort((a, b) => a - b))),
      fsyncs: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage1_parent_commit.fsyncs).sort((a, b) => a - b))),
      fsyncCalls: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage1_parent_commit.fsyncs).sort((a, b) => a - b))),
      renames: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage1_parent_commit.renames).sort((a, b) => a - b))),
      byFile: mergeByFileSnapshots(b3Raw.map((r) => r.isolatedStages.stage1_parent_commit)),
      byState: mergeByStateSnapshots(b3Raw.map((r) => r.isolatedStages.stage1_parent_commit))
    },
    stage2_swarm_sync_persist: {
      logicalCommits: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist.logicalCommits).sort((a, b) => a - b))),
      fileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist.fileWrites).sort((a, b) => a - b))),
      syncedFileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist.syncedFileWrites).sort((a, b) => a - b))),
      unsyncedFileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist.unsyncedFileWrites).sort((a, b) => a - b))),
      fsyncs: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist.fsyncs).sort((a, b) => a - b))),
      fsyncCalls: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist.fsyncs).sort((a, b) => a - b))),
      renames: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist.renames).sort((a, b) => a - b))),
      byFile: mergeByFileSnapshots(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist)),
      byState: mergeByStateSnapshots(b3Raw.map((r) => r.isolatedStages.stage2_swarm_sync_persist))
    },
    stage3_parent_reconciled_mark: {
      logicalCommits: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage3_parent_reconciled_mark.logicalCommits).sort((a, b) => a - b))),
      fileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage3_parent_reconciled_mark.fileWrites).sort((a, b) => a - b))),
      fsyncs: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage3_parent_reconciled_mark.fsyncs).sort((a, b) => a - b))),
      fsyncCalls: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage3_parent_reconciled_mark.fsyncs).sort((a, b) => a - b))),
      renames: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage3_parent_reconciled_mark.renames).sort((a, b) => a - b))),
      byFile: mergeByFileSnapshots(b3Raw.map((r) => r.isolatedStages.stage3_parent_reconciled_mark)),
      byState: mergeByStateSnapshots(b3Raw.map((r) => r.isolatedStages.stage3_parent_reconciled_mark))
    },
    stage2_and_3_reconciliation: {
      logicalCommits: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation.logicalCommits).sort((a, b) => a - b))),
      fileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation.fileWrites).sort((a, b) => a - b))),
      syncedFileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation.syncedFileWrites).sort((a, b) => a - b))),
      unsyncedFileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation.unsyncedFileWrites).sort((a, b) => a - b))),
      fsyncs: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation.fsyncs).sort((a, b) => a - b))),
      fsyncCalls: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation.fsyncs).sort((a, b) => a - b))),
      renames: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation.renames).sort((a, b) => a - b))),
      byFile: mergeByFileSnapshots(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation)),
      byState: mergeByStateSnapshots(b3Raw.map((r) => r.isolatedStages.stage2_and_3_reconciliation))
    },
    stage4_sidecar_cleanup: {
      logicalCommits: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage4_sidecar_cleanup.logicalCommits).sort((a, b) => a - b))),
      fileWrites: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage4_sidecar_cleanup.fileWrites).sort((a, b) => a - b))),
      fsyncs: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage4_sidecar_cleanup.fsyncs).sort((a, b) => a - b))),
      fsyncCalls: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage4_sidecar_cleanup.fsyncs).sort((a, b) => a - b))),
      renames: Math.round(medianSorted(b3Raw.map((r) => r.isolatedStages.stage4_sidecar_cleanup.renames).sort((a, b) => a - b))),
      byFile: mergeByFileSnapshots(b3Raw.map((r) => r.isolatedStages.stage4_sidecar_cleanup)),
      byState: mergeByStateSnapshots(b3Raw.map((r) => r.isolatedStages.stage4_sidecar_cleanup))
    }
  };

  const transactionLatencySummary = {
    layer: 'layerB_real_local',
    simulated: false,
    productionEquivalentSwarmSync: true,
    singleBarrierArmDeliveryIntent: {
      medianMs: b1StageLatencies.delivery_intent.median,
      p95Ms: b1StageLatencies.delivery_intent.p95,
      logicalCommits: logicalCommitsPerStage.delivery_intent,
      fileWrites: fileWritesPerStage.delivery_intent,
      fsyncCalls: fsyncsPerStage.delivery_intent
    },
    singleBarrierAckConfirm4Stage: {
      medianMs: b1StageLatencies.delivery_ack_4stage.median,
      p95Ms: b1StageLatencies.delivery_ack_4stage.p95,
      logicalCommits: logicalCommitsPerStage.delivery_ack_4stage,
      fileWrites: fileWritesPerStage.delivery_ack_4stage,
      fsyncCalls: fsyncsPerStage.delivery_ack_4stage
    },
    parentCommitStage1: {
      medianMs: b3IsolatedStage1Ms.median,
      p95Ms: b3IsolatedStage1Ms.p95,
      logicalCommits: directStageBreakdown.stage1_parent_commit.logicalCommits,
      fileWrites: directStageBreakdown.stage1_parent_commit.fileWrites,
      fsyncCalls: directStageBreakdown.stage1_parent_commit.fsyncCalls
    },
    swarmAuthorityPersistSyncStage2: {
      medianMs: b3IsolatedStage2Ms.median,
      p95Ms: b3IsolatedStage2Ms.p95,
      logicalCommits: directStageBreakdown.stage2_swarm_sync_persist.logicalCommits,
      fileWrites: directStageBreakdown.stage2_swarm_sync_persist.fileWrites,
      fsyncCalls: directStageBreakdown.stage2_swarm_sync_persist.fsyncCalls
    },
    parentReconciliationMarkStage3: {
      medianMs: b3IsolatedStage3Ms.median,
      p95Ms: b3IsolatedStage3Ms.p95,
      logicalCommits: directStageBreakdown.stage3_parent_reconciled_mark.logicalCommits,
      fileWrites: directStageBreakdown.stage3_parent_reconciled_mark.fileWrites,
      fsyncCalls: directStageBreakdown.stage3_parent_reconciled_mark.fsyncCalls
    },
    sidecarMutateCleanupStage4: {
      medianMs: b3IsolatedStage4Ms.median,
      p95Ms: b3IsolatedStage4Ms.p95,
      logicalCommits: directStageBreakdown.stage4_sidecar_cleanup.logicalCommits,
      fileWrites: directStageBreakdown.stage4_sidecar_cleanup.fileWrites,
      fsyncCalls: directStageBreakdown.stage4_sidecar_cleanup.fsyncCalls
    }
  };

  const explicitTradeoffsAndRegressions = {
    layer: 'layerB_real_local',
    simulated: false,
    swarmSyncDurabilityRegressionVsNonSync: {
      description:
        'Production `{ sync: true }` on `swarm.json` and `retired-workers.json` eliminates crash-window report/authority loss ' +
        'at the cost of explicit OS `handle.sync()` flushes during worker closure and Stage 2 report consumption.',
      confirm3ReportsMedianDeltaMs: b8ConfirmDiff.median,
      confirm3ReportsLatencyRatio: b8ConfirmLatencyRatio,
      confirm3ReportsExtraFsyncCalls: b8ExtraFsyncConfirmMed,
      full3WorkerCycleMedianDeltaMs: b8TotalDiff.median,
      full3WorkerCycleLatencyRatio: b8TotalLatencyRatio,
      full3WorkerCycleExtraFsyncCalls: b8ExtraFsyncTotalMed
    },
    reportConsumptionReconciliationOverhead: {
      description:
        '4-stage delivery confirmation with 3 worker reports adds Stage 2 (`retired-workers.json` + `swarm.json` `{ sync: true }`) ' +
        'and Stage 3 (`mcp-bridge-calls.json` `{ sync: true }`) compared to a 0-report barrier confirm.',
      pairedOverheadMedianMs: b3PairedOverhead.median,
      pairedOverheadP95Ms: b3PairedOverhead.p95,
      extraLogicalCommitsMedian: Math.round(medianSorted(b3Raw.map((r) => r.pairedConfirm.extraLogicalCommits).sort((a, b) => a - b))),
      extraFileWritesMedian: Math.round(medianSorted(b3Raw.map((r) => r.pairedConfirm.extraFileWrites).sort((a, b) => a - b))),
      extraFsyncCallsMedian: Math.round(medianSorted(b3Raw.map((r) => r.pairedConfirm.extraFsyncs).sort((a, b) => a - b)))
    },
    sameKeyFenceSerializationContention: {
      description:
        '`withBarrierOpFence(key)` strictly serializes concurrent operations on the same barrier key (maxConcurrent=1, FIFO ordered) ' +
        'to prevent arm/ack/cancel races, trading same-key concurrency for safety while keeping distinct keys parallel.',
      contentionRatioMedian: b4DistinctFenceMs.median > 0 ? roundNum(b4SameKeyFenceMs.median / b4DistinctFenceMs.median, 3) : 1,
      pairedContentionDeltaMedianMs: b4FenceContentionDiff.median,
      fifoOrderPreserved: b4AllFifoOrderPreserved,
      jainsFairnessServiceMedian: b4JainsFairnessServiceMedian
    },
    coalescingWindowLatencyTradeoff: {
      description:
        'Multi-worker idle coalescing deliberately holds wake for the configured window when sibling workers remain active ' +
        '(avoiding split-turn wakeups), while single-worker completions and urgent preemptions bypass the window immediately.',
      configuredCoalesceWindowMs: B5_COALESCE_WINDOW_MS,
      singleWorkerFastWakeMedianMs: b5SingleFast.median,
      multiWorkerCoalesceWindowMedianMs: b5CoalesceWin.median,
      pairedCoalesceMinusSingleMedianMs: b5CoalesceVsSingleDiff.median
    },
    pathologicalParserCooperativeBudgetOvershoot: {
      description:
        'Deeply-nested pathological TypeScript (~215 KiB) can exceed the 25ms cooperative slice budget before falling back to ' +
        'bounded line-window slicing; normal TS files remain well below budget.',
      normalSingleTsMedianMs: b7Summary.normalSingleTsFile.wallElapsedMs.median,
      pathologicalDeepNestingMedianMs: b7Summary.pathologicalDeepNestingTs.wallElapsedMs.median,
      pathologicalDeepNestingMaxMs: b7Summary.pathologicalDeepNestingTs.wallElapsedMs.max,
      worstCaseOvershootBeyond25msMs: b7Summary.overallWorstCaseCooperativeOvershootBeyond25msMs
    }
  };

  return {
    summary: {
      layer: 'layerB_real_local',
      simulated: false,
      productionEquivalentSwarmSync: true,
      swarmPersistSyncMode: 'writeDurableNow_sync_true',
      retiredWorkersPersistSyncMode: 'writeDurableNow_sync_true',
      gateFPBCanonicalDeliveryValidated: b1Raw.every((r) => r.canonicalVerified === true),
      samplesPerBenchmark: samples,
      transactionLatencySummary,
      barrierFullLifecycle: {
        layer: 'layerB_real_local',
        simulated: false,
        productionEquivalentSwarmSync: true,
        allSamplesCanonicalVerified: b1Raw.every((r) => r.canonicalVerified === true),
        allSamplesReconciledAndQuiescent: b1Raw.every((r) => r.parentReconciled && r.quiescent),
        totalLifecycleLatencyMs: b1TotalLatency,
        stageLatenciesMs: b1StageLatencies
      },
      empiricalIoAndDurabilityAccounting: {
        layer: 'layerB_real_local',
        simulated: false,
        productionEquivalentSwarmSync: true,
        measurementMethod:
          'Empirical runtime instrumentation of src/main/durable.ts::writeDurableNow (logicalCommits, synced vs unsynced) ' +
          'AND node:fs/promises (open, handle.writeFile, handle.sync, writeFile, rename); zero estimated or hardcoded fsync counts.',
        logicalCommitsPerStage,
        syncedLogicalCommitsPerStage,
        fileWritesPerStage,
        syncedFileWritesPerStage,
        unsyncedFileWritesPerStage,
        fsyncCallsPerStage: fsyncsPerStage,
        fsyncsPerStage,
        renamesPerStage,
        byFilePerStage,
        byStatePerStage,
        logicalCommits: Math.round(b1TotalLogicalCommitsSeries.median),
        totalLogicalCommits: Math.round(b1TotalLogicalCommitsSeries.median),
        totalSyncedLogicalCommits: Math.round(medianSorted(b1Raw.map((r) => r.totalSyncedLogicalCommits).sort((a, b) => a - b))),
        totalUnsyncedLogicalCommits: Math.round(medianSorted(b1Raw.map((r) => r.totalUnsyncedLogicalCommits).sort((a, b) => a - b))),
        fileWrites: Math.round(b1TotalFileWritesSeries.median),
        totalFileWrites: Math.round(b1TotalFileWritesSeries.median),
        totalSyncedFileWrites: Math.round(medianSorted(b1Raw.map((r) => r.totalSyncedFileWrites).sort((a, b) => a - b))),
        totalUnsyncedFileWrites: Math.round(medianSorted(b1Raw.map((r) => r.totalUnsyncedFileWrites).sort((a, b) => a - b))),
        fsyncCalls: Math.round(b1TotalFsyncsSeries.median),
        totalFsyncCalls: Math.round(b1TotalFsyncsSeries.median),
        totalFsyncs: Math.round(b1TotalFsyncsSeries.median),
        totalRenames: Math.round(b1TotalRenamesSeries.median),
        totalLogicalCommitsStats: b1TotalLogicalCommitsSeries,
        totalFileWritesStats: b1TotalFileWritesSeries,
        totalFsyncsStats: b1TotalFsyncsSeries,
        totalRenamesStats: b1TotalRenamesSeries,
        directDeliveryConfirmStageBreakdown: directStageBreakdown
      },
      reportConsumptionReconciliationOverhead: {
        layer: 'layerB_real_local',
        simulated: false,
        productionEquivalentSwarmSync: true,
        isolatedStage1ParentCommitMs: b3IsolatedStage1Ms,
        isolatedStage2SwarmSyncPersistMs: b3IsolatedStage2Ms,
        isolatedStage3ParentReconciledMarkMs: b3IsolatedStage3Ms,
        isolatedStage2And3ReconciliationMs: b3IsolatedStage23Ms,
        isolatedStage4SidecarCleanupMs: b3IsolatedStage4Ms,
        isolatedStage2LogicalCommits: directStageBreakdown.stage2_swarm_sync_persist.logicalCommits,
        isolatedStage2FileWrites: directStageBreakdown.stage2_swarm_sync_persist.fileWrites,
        isolatedStage2FsyncCalls: directStageBreakdown.stage2_swarm_sync_persist.fsyncCalls,
        isolatedStage3LogicalCommits: directStageBreakdown.stage3_parent_reconciled_mark.logicalCommits,
        isolatedStage3FileWrites: directStageBreakdown.stage3_parent_reconciled_mark.fileWrites,
        isolatedStage3FsyncCalls: directStageBreakdown.stage3_parent_reconciled_mark.fsyncCalls,
        isolatedStage2And3LogicalCommits: directStageBreakdown.stage2_and_3_reconciliation.logicalCommits,
        isolatedStage2And3FileWrites: directStageBreakdown.stage2_and_3_reconciliation.fileWrites,
        isolatedStage2And3Fsyncs: directStageBreakdown.stage2_and_3_reconciliation.fsyncs,
        pairedConfirmWith0ReportsMs: b3Confirm0Ms,
        pairedConfirmWith3ReportsMs: b3Confirm3Ms,
        pairedStage2And3OverheadMs: b3PairedOverhead,
        pairedExtraLogicalCommitsMedian: Math.round(
          medianSorted(b3Raw.map((r) => r.pairedConfirm.extraLogicalCommits).sort((a, b) => a - b))
        ),
        pairedExtraFileWritesMedian: Math.round(
          medianSorted(b3Raw.map((r) => r.pairedConfirm.extraFileWrites).sort((a, b) => a - b))
        ),
        pairedExtraFsyncsMedian: Math.round(
          medianSorted(b3Raw.map((r) => r.pairedConfirm.extraFsyncs).sort((a, b) => a - b))
        )
      },
      independentKeyThroughputVsSameKeyContention: {
        layer: 'layerB_real_local',
        simulated: false,
        concurrencyK: B4_K,
        sameKeyStrictlySerialized: b4SameKeyStrictlySerialized,
        distinctKeysObservedParallelExecution: b4DistinctKeysRanInParallel,
        allSamplesFifoOrderPreserved: b4AllFifoOrderPreserved,
        totalStarvationCount: b4TotalStarvationCount,
        jainsFairnessServiceMedian: b4JainsFairnessServiceMedian,
        jainsFairnessTotalLatencyMedian: b4JainsFairnessTotalMedian,
        maxConcurrentDistinctKeysObserved: Math.max(...b4Raw.map((r) => r.maxConcurrentDistinctKeys)),
        maxConcurrentSameKeyObserved: Math.max(...b4Raw.map((r) => r.maxConcurrentSameKey)),
        independentKeysClaimTotalMs: summarizeSeries(b4Raw.map((r) => r.distinctClaimTotalMs), 'layerB:b4:distClaimMs', 'layerB_real_local'),
        sameKeyClaimTotalMs: summarizeSeries(b4Raw.map((r) => r.sameKeyClaimTotalMs), 'layerB:b4:sameClaimMs', 'layerB_real_local'),
        independentKeysFenceTotalMs: b4DistinctFenceMs,
        sameKeyContentionFenceTotalMs: b4SameKeyFenceMs,
        sameKeyPerOpP95LatencyMs: b4SameKeyPerOpP95Ms,
        sameKeyQueueWaitP95LatencyMs: b4SameKeyQueueWaitP95Ms,
        independentKeysFenceThroughputOpsPerSec: b4DistinctOpsSec,
        sameKeyContentionFenceThroughputOpsPerSec: b4SameKeyOpsSec,
        pairedContentionLatencyDeltaMs: b4FenceContentionDiff,
        contentionRatioMedian:
          b4DistinctFenceMs.median > 0 ? roundNum(b4SameKeyFenceMs.median / b4DistinctFenceMs.median, 3) : 1,
        writeLaneSerializedThroughputOpsPerSec: b4WriteLaneOpsSec,
        independentKeyCoalesceSettleThroughputOpsPerSec: b4DistinctSettleOpsSec,
        writeLaneTotalMs: summarizeSeries(b4Raw.map((r) => r.writeLaneTotalMs), 'layerB:b4:writeLaneMs', 'layerB_real_local'),
        writeLaneLogicalCommitsMedian: Math.round(medianSorted(b4Raw.map((r) => r.writeLaneLogicalCommits).sort((a, b) => a - b))),
        writeLaneFileWritesMedian: Math.round(medianSorted(b4Raw.map((r) => r.writeLaneFileWrites).sort((a, b) => a - b))),
        writeLaneFsyncsMedian: Math.round(medianSorted(b4Raw.map((r) => r.writeLaneFsyncs).sort((a, b) => a - b)))
      },
      wakeAndCoalescingLatency: {
        layer: 'layerB_real_local',
        simulated: false,
        productionEquivalentSwarmSync: true,
        configuredCoalesceWindowMs: B5_COALESCE_WINDOW_MS,
        allCoalesceWindowsHeld: b5Raw.every((r) => r.coalesceWindowHeld),
        allBurstsCoalescedBothReports: b5Raw.every((r) => r.burstCoalescedCount === 2),
        allUrgentPreemptionsClassified: b5Raw.every((r) => r.urgentReason === 'urgent_action_required'),
        singleWorkerFastWakeMs: b5SingleFast,
        multiWorkerCoalesceWindowMs: b5CoalesceWin,
        multiWorkerBurstCoalesceShortCircuitMs: b5BurstShort,
        urgentPreemptWakeMs: b5UrgentPreempt,
        pairedCoalesceMinusSingleFastMs: b5CoalesceVsSingleDiff
      },
      memoryAndRetentionFootprint: {
        layer: 'layerB_real_local',
        simulated: false,
        byLoadLevel: b6SummaryByLoad,
        boundedStateRings: b6BoundedRingsSummary
      },
      proactiveErrorEvidenceEndToEnd: b7Summary,
      syncDurabilityTradeoffsVsNonSync: {
        layer: 'layerB_real_local',
        simulated: false,
        executionOrder: 'balanced_alternating_isolated_temp_dirs',
        productionSyncTrue: {
          swarmSync: true,
          workerClosureAndReadyMs: b8SyncClosureMs,
          confirm3ReportsMs: b8SyncConfirmMs,
          totalCycleMs: b8SyncTotalMs,
          confirmLogicalCommitsMedian: Math.round(medianSorted(b8Raw.map((r) => r.productionSyncTrue.confirmLogicalCommits).sort((a, b) => a - b))),
          confirmFileWritesMedian: Math.round(medianSorted(b8Raw.map((r) => r.productionSyncTrue.confirmFileWrites).sort((a, b) => a - b))),
          confirmFsyncCallsMedian: Math.round(medianSorted(b8Raw.map((r) => r.productionSyncTrue.confirmFsyncCalls).sort((a, b) => a - b))),
          totalLogicalCommitsMedian: Math.round(medianSorted(b8Raw.map((r) => r.productionSyncTrue.totalLogicalCommits).sort((a, b) => a - b))),
          totalFileWritesMedian: Math.round(medianSorted(b8Raw.map((r) => r.productionSyncTrue.totalFileWrites).sort((a, b) => a - b))),
          totalFsyncCallsMedian: Math.round(medianSorted(b8Raw.map((r) => r.productionSyncTrue.totalFsyncCalls).sort((a, b) => a - b)))
        },
        legacyNonSyncFalse: {
          swarmSync: false,
          workerClosureAndReadyMs: b8NonSyncClosureMs,
          confirm3ReportsMs: b8NonSyncConfirmMs,
          totalCycleMs: b8NonSyncTotalMs,
          confirmLogicalCommitsMedian: Math.round(medianSorted(b8Raw.map((r) => r.legacyNonSyncFalse.confirmLogicalCommits).sort((a, b) => a - b))),
          confirmFileWritesMedian: Math.round(medianSorted(b8Raw.map((r) => r.legacyNonSyncFalse.confirmFileWrites).sort((a, b) => a - b))),
          confirmFsyncCallsMedian: Math.round(medianSorted(b8Raw.map((r) => r.legacyNonSyncFalse.confirmFsyncCalls).sort((a, b) => a - b))),
          totalLogicalCommitsMedian: Math.round(medianSorted(b8Raw.map((r) => r.legacyNonSyncFalse.totalLogicalCommits).sort((a, b) => a - b))),
          totalFileWritesMedian: Math.round(medianSorted(b8Raw.map((r) => r.legacyNonSyncFalse.totalFileWrites).sort((a, b) => a - b))),
          totalFsyncCallsMedian: Math.round(medianSorted(b8Raw.map((r) => r.legacyNonSyncFalse.totalFsyncCalls).sort((a, b) => a - b)))
        },
        pairedWorkerClosureSyncMinusNonSyncMs: b8ClosureDiff,
        pairedConfirmSyncMinusNonSyncMs: b8ConfirmDiff,
        pairedTotalCycleSyncMinusNonSyncMs: b8TotalDiff,
        confirmLatencyRatioSyncOverNonSync: b8ConfirmLatencyRatio,
        totalCycleLatencyRatioSyncOverNonSync: b8TotalLatencyRatio,
        extraFsyncCallsConfirmMedian: b8ExtraFsyncConfirmMed,
        extraFsyncCallsTotalCycleMedian: b8ExtraFsyncTotalMed
      },
      explicitTradeoffsAndRegressions
    },
    rawSamples: {
      barrierFullLifecycle: b1Raw,
      reportConsumptionReconciliationOverhead: b3Raw,
      independentKeyThroughputVsSameKeyContention: b4Raw,
      wakeAndCoalescingLatency: b5Raw,
      memoryAndRetentionFootprint: b6Raw,
      proactiveErrorEvidenceEndToEnd: b7Raw,
      syncDurabilityTradeoffsVsNonSync: b8Raw
    }
  };
}

// ---------------------------------------------------------------------------
// Layer C: Objective Compiler-Verified Task Correctness (W07 & W08 Real `tsc`)
// ---------------------------------------------------------------------------

function applyPatchWithinExtractedSlices(fileContent, fileSlices, replacements) {
  const lines = fileContent.split(/\r?\n/);
  const appliedPatches = [];

  for (const rep of replacements) {
    let matchedLineNo = null;
    for (const slice of fileSlices) {
      const start = Math.max(1, slice.startLine);
      const end = Math.min(lines.length, slice.endLine);
      for (let ln = start; ln <= end; ln++) {
        if (lines[ln - 1].includes(rep.find)) {
          lines[ln - 1] = lines[ln - 1].replace(rep.find, rep.replace);
          matchedLineNo = ln;
          break;
        }
      }
      if (matchedLineNo !== null) break;
    }
    if (matchedLineNo === null) {
      return { ok: false, reason: `target_not_inside_extracted_slices:${rep.find}`, appliedPatches };
    }
    appliedPatches.push({ line: matchedLineNo, find: rep.find, replace: rep.replace });
  }

  return { ok: true, patchedContent: lines.join('\n'), appliedPatches };
}

async function runLayerCObjectiveTaskCorrectness(mods, samples) {
  const { errorEvidenceMod, outlineMod } = mods;

  // =========================================================================
  // Layer C — W07: Single-File Type Mismatch (real tsc --noEmit before & after)
  // =========================================================================
  process.stdout.write(`[Layer C | W07] Objective tsc --noEmit verification single-file type mismatch (N=${samples})... `);
  const w07Raw = [];

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-lc-w07-'));
    try {
      const fx = buildSingleFileTscFixture('src/engine/worker-reconciler.ts');
      const fullPath = path.join(dir, fx.fileRelPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(path.join(dir, 'tsconfig.json'), makeTempTsConfig(), 'utf8');
      await fs.writeFile(fullPath, fx.source, 'utf8');

      const beforeTsc = runRealTsc(dir);
      const beforeFailedWithExpectedCode =
        beforeTsc.exitCode !== 0 && beforeTsc.uniqueDiagnosticCodes.includes('TS2322');

      const tEv = performance.now();
      const evidence = await errorEvidenceMod.buildProactiveErrorEvidence({
        commandOutput: beforeTsc.output,
        projectRoot: dir,
        virtualRoot: '/workspace'
      });
      const evidenceMs = performance.now() - tEv;

      const expectedVp = `/workspace/${fx.fileRelPath}`;
      const fileSlices = evidence.slices.filter((s) => s.virtualPath === expectedVp);
      const sym = outlineMod.extractEnclosingSymbolRanges(expectedVp, fx.source, [fx.errorLine]);
      const extractedCoversErrorLine = fileSlices.some((s) => fx.errorLine >= s.startLine && fx.errorLine <= s.endLine);
      const extractedExactFunction =
        fileSlices.length === 1 &&
        fileSlices[0].startLine === fx.fnStartLine &&
        fileSlices[0].endLine === fx.fnEndLine &&
        sym?.symbolKind === 'FunctionDeclaration';

      const patch = applyPatchWithinExtractedSlices(fx.source, fileSlices, [
        {
          find: 'const expectedNumber: number = label;',
          replace: 'const expectedNumber: number = normalizedSeq + label.length;'
        }
      ]);
      if (patch.ok) {
        await fs.writeFile(fullPath, patch.patchedContent, 'utf8');
      }

      const afterTsc = runRealTsc(dir);
      const afterCompiledZeroErrors = afterTsc.exitCode === 0 && afterTsc.diagnosticCodes.length === 0;
      const passed =
        beforeFailedWithExpectedCode &&
        extractedCoversErrorLine &&
        extractedExactFunction &&
        patch.ok &&
        afterCompiledZeroErrors;

      w07Raw.push({
        sampleIndex: i,
        passed,
        beforeTscExitCode: beforeTsc.exitCode,
        beforeDiagnosticCodes: beforeTsc.uniqueDiagnosticCodes,
        beforeTscMs: beforeTsc.elapsedMs,
        proactiveEvidenceMs: roundNum(evidenceMs, 3),
        extractedVirtualPaths: evidence.slices.map((s) => s.virtualPath),
        extractedLineRanges: fileSlices.map((s) => ({ startLine: s.startLine, endLine: s.endLine })),
        enclosingSymbolKind: sym?.symbolKind ?? null,
        extractedCoversErrorLine,
        extractedExactFunction,
        patchAppliedInsideSlice: patch.ok,
        patchedLines: patch.appliedPatches.map((p) => p.line),
        afterTscExitCode: afterTsc.exitCode,
        afterDiagnosticCodes: afterTsc.uniqueDiagnosticCodes,
        afterTscMs: afterTsc.elapsedMs
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const w07PassedCount = w07Raw.filter((r) => r.passed).length;
  process.stdout.write(
    `pass=${w07PassedCount}/${samples} beforeCodes=[${w07Raw[0]?.beforeDiagnosticCodes.join(',')}] ` +
      `afterExit=${w07Raw[0]?.afterTscExitCode}\n`
  );

  // =========================================================================
  // Layer C — W08: Multi-File Import/Interface Cascade (real tsc --noEmit)
  // =========================================================================
  process.stdout.write(`[Layer C | W08] Objective tsc --noEmit verification multi-file import/interface cascade (N=${samples})... `);
  const w08Raw = [];

  for (let i = 0; i < samples; i++) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-lc-w08-'));
    try {
      const proj = buildLayerCW08MultiFileProject();
      await fs.writeFile(path.join(dir, 'tsconfig.json'), makeTempTsConfig(), 'utf8');
      for (const f of proj.files) {
        const full = path.join(dir, f.rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, f.content, 'utf8');
      }

      const beforeTsc = runRealTsc(dir);
      const beforeHasAllExpectedCodes =
        beforeTsc.exitCode !== 0 &&
        proj.expectedDiagnosticCodes.every((code) => beforeTsc.uniqueDiagnosticCodes.includes(code));

      const tEv = performance.now();
      const evidence = await errorEvidenceMod.buildProactiveErrorEvidence({
        commandOutput: beforeTsc.output,
        projectRoot: dir,
        virtualRoot: '/workspace'
      });
      const evidenceMs = performance.now() - tEv;

      const parsedDiags = errorEvidenceMod.parseCompilerDiagnostics(beforeTsc.output);
      const extractedUniquePaths = [...new Set(evidence.slices.map((s) => s.virtualPath))].sort();
      const expectedExtractedPaths = proj.expectedBrokenFiles.map((rel) => `/workspace/${rel}`).sort();
      const all4BrokenFilesExtracted =
        extractedUniquePaths.length === expectedExtractedPaths.length &&
        expectedExtractedPaths.every((p) => extractedUniquePaths.includes(p));

      let allDiagLinesCoveredBySlices = parsedDiags.length > 0;
      for (const d of parsedDiags) {
        const normRel = d.rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
        const vp = `/workspace/${normRel}`;
        const slicesForFile = evidence.slices.filter((s) => s.virtualPath === vp);
        if (!slicesForFile.some((s) => d.line >= s.startLine && d.line <= s.endLine)) {
          allDiagLinesCoveredBySlices = false;
        }
      }

      // Apply genuine deterministic fixes STRICTLY inside the line slices returned by buildProactiveErrorEvidence
      const filePatches = [
        {
          rel: 'src/mod/contracts.ts',
          replacements: [{ find: 'const score: number = tag;', replace: 'const score: number = receipt.assignmentSeq + tag.length;' }]
        },
        {
          rel: 'src/mod/service_1.ts',
          replacements: [
            { find: 'formatReceiptTag } from', replace: 'buildReceiptTag } from' },
            { find: 'formatReceiptTag(receipt)', replace: 'buildReceiptTag(receipt)' }
          ]
        },
        {
          rel: 'src/mod/service_2.ts',
          replacements: [{ find: 'const code: number = r.statusCode;', replace: 'const code: number = r.assignmentSeq;' }]
        },
        {
          rel: 'src/mod/service_3.ts',
          replacements: [{ find: "return labels.join(',');", replace: 'return labels.length + receipts.reduce((s, r) => s + r.assignmentSeq, 0);' }]
        }
      ];

      let allPatchesInsideSlices = true;
      const patchTrace = {};
      for (const fp of filePatches) {
        const vp = `/workspace/${fp.rel}`;
        const slicesForFile = evidence.slices.filter((s) => s.virtualPath === vp);
        const full = path.join(dir, fp.rel);
        const currentContent = await fs.readFile(full, 'utf8');
        const patched = applyPatchWithinExtractedSlices(currentContent, slicesForFile, fp.replacements);
        patchTrace[fp.rel] = {
          ok: patched.ok,
          patchedLines: patched.appliedPatches.map((p) => p.line),
          sliceRanges: slicesForFile.map((s) => ({ startLine: s.startLine, endLine: s.endLine }))
        };
        if (!patched.ok) {
          allPatchesInsideSlices = false;
        } else {
          await fs.writeFile(full, patched.patchedContent, 'utf8');
        }
      }

      const afterTsc = runRealTsc(dir);
      const afterCompiledZeroErrors = afterTsc.exitCode === 0 && afterTsc.diagnosticCodes.length === 0;
      const passed =
        beforeHasAllExpectedCodes &&
        all4BrokenFilesExtracted &&
        allDiagLinesCoveredBySlices &&
        allPatchesInsideSlices &&
        afterCompiledZeroErrors;

      w08Raw.push({
        sampleIndex: i,
        passed,
        beforeTscExitCode: beforeTsc.exitCode,
        beforeDiagnosticCodes: beforeTsc.uniqueDiagnosticCodes,
        beforeDiagnosticCount: beforeTsc.diagnosticCodes.length,
        beforeTscMs: beforeTsc.elapsedMs,
        proactiveEvidenceMs: roundNum(evidenceMs, 3),
        emittedBytes: evidence.text ? Buffer.byteLength(evidence.text, 'utf8') : 0,
        extractedUniquePaths,
        all4BrokenFilesExtracted,
        allDiagLinesCoveredBySlices,
        allPatchesInsideSlices,
        patchTrace,
        afterTscExitCode: afterTsc.exitCode,
        afterDiagnosticCodes: afterTsc.uniqueDiagnosticCodes,
        afterTscMs: afterTsc.elapsedMs
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const w08PassedCount = w08Raw.filter((r) => r.passed).length;
  process.stdout.write(
    `pass=${w08PassedCount}/${samples} beforeCodes=[${w08Raw[0]?.beforeDiagnosticCodes.join(',')}] ` +
      `afterExit=${w08Raw[0]?.afterTscExitCode}\n`
  );

  const summarizeLayerC = (id, rows) => {
    const passedCount = rows.filter((r) => r.passed).length;
    return {
      layer: 'layerC_objective_tsc',
      simulated: false,
      workloadId: id,
      samples: rows.length,
      passedCount,
      objectiveCompilerPassRate: rows.length > 0 ? roundNum(passedCount / rows.length, 4) : 0,
      allSamplesCompilerVerified: passedCount === rows.length && rows.length > 0,
      beforeFixAllNonZero: rows.every((r) => r.beforeTscExitCode !== 0),
      beforeFixDiagnosticCodes: rows[0]?.beforeDiagnosticCodes ?? [],
      afterFixAllExitZero: rows.every((r) => r.afterTscExitCode === 0 && r.afterDiagnosticCodes.length === 0),
      proactiveEvidenceMs: summarizeSeries(rows.map((r) => r.proactiveEvidenceMs), `layerC:${id}:evMs`, 'layerC_objective_tsc'),
      beforeTscMs: summarizeSeries(rows.map((r) => r.beforeTscMs), `layerC:${id}:beforeTsc`, 'layerC_objective_tsc'),
      afterTscMs: summarizeSeries(rows.map((r) => r.afterTscMs), `layerC:${id}:afterTsc`, 'layerC_objective_tsc'),
      sampleVerificationProof: rows[0] ?? null
    };
  };

  const w07Summary = summarizeLayerC('W07_single_file_type_mismatch', w07Raw);
  const w08Summary = summarizeLayerC('W08_multi_file_import_interface_cascade', w08Raw);

  return {
    summary: {
      layer: 'layerC_objective_tsc',
      simulated: false,
      compiler: 'node node_modules/typescript/bin/tsc --noEmit',
      samplesPerWorkload: samples,
      allObjectiveChecksPassed: w07Summary.allSamplesCompilerVerified && w08Summary.allSamplesCompilerVerified,
      workloads: {
        W07_single_file_type_mismatch: w07Summary,
        W08_multi_file_import_interface_cascade: w08Summary
      }
    },
    rawSamples: {
      W07_single_file_type_mismatch: w07Raw,
      W08_multi_file_import_interface_cascade: w08Raw
    }
  };
}

// ---------------------------------------------------------------------------
// Main Runner & Strict 4-Layer Report Synthesis
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selectedWorkloads = WORKLOAD_META.filter((w) => matchesWorkload(w.id, opts.workloads));
  if (selectedWorkloads.length === 0) {
    throw new Error(`No workloads matched filter: ${opts.workloads?.join(',')}`);
  }

  const runId = `tcase-bplus-${Date.now()}-${process.pid}`;
  const bundleCacheDir = path.join(REPO_ROOT, 'node_modules', '.cache', runId);
  await fs.mkdir(bundleCacheDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const harnessSha256 = sha256Buffer(readFileSync(THIS_FILE));
  const contentSource = readFileSync(CONTENT_JS_PATH, 'utf8');
  const contentScriptSha256 = sha256Buffer(Buffer.from(contentSource, 'utf8'));
  const gitProv = getGitProvenance();

  let bundle;
  try {
    bundle = await buildProductionBundle(bundleCacheDir);
    const { mods } = bundle;

    // One-time untimed JIT warmup for @lezer/javascript parser + error-evidence pipeline before measured runs begin (documented in methodologyNotes).
    const warmupLines = [
      'export interface Warm { id: string; n: number; }',
      ...Array.from({ length: 45 }, (_, k) => `export const WARM_K_${k} = ${k * 7};`),
      'export function warmup(w: Warm): number {',
      '  const s = `${w.id}:${w.n}`;',
      '  return s.length > 0 ? w.n + 1 : 0;',
      '}'
    ];
    const warmupSource = warmupLines.join('\n') + '\n';
    const warmupDir = path.join(bundleCacheDir, 'warmup-proj');
    await fs.mkdir(warmupDir, { recursive: true });
    await fs.writeFile(path.join(warmupDir, 'warmup.ts'), warmupSource, 'utf8');
    for (let w = 0; w < 3; w++) {
      mods.outlineMod.extractEnclosingSymbolRanges('/warmup.ts', warmupSource, [48]);
      await mods.errorEvidenceMod.buildProactiveErrorEvidence({
        commandOutput: 'warmup.ts(48,3): error TS2322: warmup',
        projectRoot: warmupDir,
        virtualRoot: '/workspace'
      });
    }

    // =========================================================================
    // LAYER A: Simulated Orchestration Policy (Balanced 4x4 Williams Latin Square)
    // =========================================================================
    const workloadsOut = [];
    const layerARawSamplesOut = [];
    const layerAExecutionTraces = {};
    const allAuditFindings = [];

    for (let wIdx = 0; wIdx < selectedWorkloads.length; wIdx++) {
      const meta = selectedWorkloads[wIdx];
      const rawRunsByArm = Object.fromEntries(ARMS.map((a) => [a, []]));
      const auditFindingsByArm = Object.fromEntries(ARMS.map((a) => [a, []]));
      const executionOrderTrace = [];
      let globalExecutionSeq = 0;

      process.stdout.write(
        `[Layer A | LatinSquare4x4] ${meta.id} (N=${opts.samples} balanced interleaved blocks)... `
      );
      for (let sampleIndex = 0; sampleIndex < opts.samples; sampleIndex++) {
        const latinSquareRow = (sampleIndex + wIdx) % LATIN_SQUARE_4X4.length;
        const armOrder = LATIN_SQUARE_4X4[latinSquareRow];
        for (let runOrderIndex = 0; runOrderIndex < armOrder.length; runOrderIndex++) {
          const arm = armOrder[runOrderIndex];
          const { runMetric, auditFindings } = await runSingleWorkloadArmSample(
            mods,
            contentSource,
            meta.id,
            arm,
            sampleIndex
          );
          const enriched = {
            layer: 'layerA_simulated',
            simulated: true,
            executionOrderSchedule: EXECUTION_ORDER_SCHEDULE,
            sampleIndex,
            runIndex: sampleIndex,
            latinSquareRow,
            armOrder: [...armOrder],
            runOrderIndex,
            globalExecutionSeq: globalExecutionSeq++,
            ...runMetric
          };
          rawRunsByArm[arm].push(enriched);
          for (const f of auditFindings) auditFindingsByArm[arm].push(f);
          executionOrderTrace.push({
            sampleIndex,
            latinSquareRow,
            runOrderIndex,
            globalExecutionSeq: enriched.globalExecutionSeq,
            arm
          });
        }
      }

      const armResults = {};
      for (const arm of ARMS) {
        const agg = aggregateWorkloadArm(meta.id, arm, rawRunsByArm[arm], auditFindingsByArm[arm]);
        armResults[arm] = agg.summary;
        layerARawSamplesOut.push({
          layer: 'layerA_simulated',
          simulated: true,
          executionOrderSchedule: EXECUTION_ORDER_SCHEDULE,
          workloadId: meta.id,
          metricCategory: meta.metricCategory,
          arm,
          runs: agg.rawRuns
        });
        for (const f of agg.auditFindings) allAuditFindings.push(f);
      }
      layerAExecutionTraces[meta.id] = executionOrderTrace;

      // Paired bootstrap comparisons per workload (strictly separating simulated prompt bytes from real local latency)
      const pairedPair = (fromArm, toArm) => ({
        simulatedPromptBytesDiff: summarizePairedDiff(
          rawRunsByArm[fromArm].map((r) => r.simulatedPromptBytes ?? r.contextPayloadBytes ?? 0),
          rawRunsByArm[toArm].map((r) => r.simulatedPromptBytes ?? r.contextPayloadBytes ?? 0),
          `${meta.id}:${fromArm}:${toArm}:simBytes`,
          'layerA_simulated'
        ),
        localDeliveryLatencyDiffMs: summarizePairedDiff(
          rawRunsByArm[fromArm].map((r) => r.workerCompletionToDeliveryLatencyMs),
          rawRunsByArm[toArm].map((r) => r.workerCompletionToDeliveryLatencyMs),
          `${meta.id}:${fromArm}:${toArm}:localLatMs`,
          'layerB_real_local'
        )
      });

      const passSummary = ARMS.map((a) => `${a}:${armResults[a].taskAcceptancePassed ? 'ok' : 'FAIL'}`).join(' ');
      process.stdout.write(`${passSummary}\n`);

      workloadsOut.push({
        layer: 'layerA_simulated',
        simulated: true,
        executionOrderSchedule: EXECUTION_ORDER_SCHEDULE,
        id: meta.id,
        title: meta.title,
        category: meta.category,
        metricCategory: meta.metricCategory,
        modulesExercised: meta.modulesExercised,
        ...(meta.note ? { note: meta.note } : {}),
        arms: armResults,
        pairedComparisons: {
          B_vs_A0: pairedPair('A0', 'B'),
          B_vs_A1: pairedPair('A1', 'B'),
          Bplus_vs_A0: pairedPair('A0', 'B+'),
          Bplus_vs_A1: pairedPair('A1', 'B+'),
          Bplus_vs_B: pairedPair('B', 'B+')
        }
      });
    }

    const stableExplicitWaitIds = new Set([
      'W01_single_worker_short',
      'W02_multi_worker_staggered_long',
      'W04_required_dependency_wait',
      'W05_worker_approval_preemption',
      'W06_urgent_finding_preemption',
      'W11_crash_restart_barrier_recovery'
    ]);

    const armAggregates = {};
    for (const arm of ARMS) {
      let primeInv = 0;
      let workerInv = 0;
      let judgeInv = 0;
      let totalInv = 0;
      let uncreditedWorkloadsCount = 0;
      let totalPolls = 0;
      let stableWaitPolls = 0;
      let totalBytes = 0;
      let totalLostDup = 0;
      let allClean = true;
      let allQualityConsistent = true;
      const failedWorkloads = [];
      const categoryBuckets = Object.fromEntries(METRIC_CATEGORY_ORDER.map((cat) => [cat, []]));

      for (const w of workloadsOut) {
        const a = w.arms[arm];
        const invObj = a.offlineSimulatedProviderInvocations;
        if (invObj.credited) {
          primeInv += invObj.simulatedPrimeWakeups;
          workerInv += invObj.simulatedWorkerTurns;
          judgeInv += invObj.simulatedGoalJudgeTurns;
          totalInv += invObj.simulatedTotalTurns;
        } else {
          uncreditedWorkloadsCount += 1;
        }
        totalPolls += a.simulatedPollingTurns;
        if (stableExplicitWaitIds.has(w.id)) stableWaitPolls += a.simulatedPollingTurns;
        totalBytes += a.simulatedPromptBytes;
        totalLostDup += a.lostOrDuplicateEvidenceCount;
        if (!a.listenerTimerCleanupClean) allClean = false;
        if (!a.qualityDetailsConsistentAcrossAllRuns) allQualityConsistent = false;
        if (!a.taskAcceptancePassed) {
          failedWorkloads.push({
            workloadId: w.id,
            reason: a.qualityDetails?.failureReason || 'quality_gate_failed'
          });
        }
        if (categoryBuckets[w.metricCategory]) {
          categoryBuckets[w.metricCategory].push({
            workloadId: w.id,
            medianMs: a.localExecutionTelemetry.workerCompletionToDeliveryLatencyMs.median,
            p95Ms: a.localExecutionTelemetry.workerCompletionToDeliveryLatencyMs.p95,
            durableWriteMedianMs: a.localExecutionTelemetry.durableWriteCostMs.median
          });
        }
      }

      const byMetricCategory = {};
      for (const cat of METRIC_CATEGORY_ORDER) {
        const entries = categoryBuckets[cat];
        if (entries.length === 0) continue;
        const medians = entries.map((e) => e.medianMs).sort((x, y) => x - y);
        const durableMeds = entries.map((e) => e.durableWriteMedianMs).sort((x, y) => x - y);
        byMetricCategory[cat] = {
          layer: 'layerB_real_local',
          simulated: false,
          description: METRIC_CATEGORY_DESCRIPTIONS[cat],
          metricUnit: 'ms',
          includedWorkloads: entries.map((e) => e.workloadId),
          perWorkloadMedianMs: Object.fromEntries(entries.map((e) => [e.workloadId, e.medianMs])),
          perWorkloadP95Ms: Object.fromEntries(entries.map((e) => [e.workloadId, e.p95Ms])),
          categoryMedianOfWorkloadMediansMs: roundNum(medianSorted(medians), 3),
          categoryMaxWorkloadP95Ms: roundNum(Math.max(...entries.map((e) => e.p95Ms)), 3),
          perWorkloadDurableWriteMedianMs: Object.fromEntries(entries.map((e) => [e.workloadId, e.durableWriteMedianMs])),
          categoryMedianDurableWriteMs: roundNum(medianSorted(durableMeds), 3)
        };
      }

      armAggregates[arm] = {
        layer: 'layerA_simulated',
        simulated: true,
        actualGeminiQuotaSavings: 'NOT_RUN',
        simulatedPrimeWakeups: primeInv,
        simulatedWorkerTurns: workerInv,
        simulatedGoalJudgeTurns: judgeInv,
        simulatedTotalTurns: totalInv,
        simulatedPollingTurns: totalPolls,
        simulatedStableExplicitWaitPollingTurns: stableWaitPolls,
        simulatedPromptBytes: totalBytes,
        totalOfflineSimulatedProviderInvocations: {
          layer: 'layerA_simulated',
          simulated: true,
          basis: 'offline_simulation',
          allWorkloadsCredited: uncreditedWorkloadsCount === 0,
          uncreditedWorkloadsCount,
          simulatedPrimeWakeups: primeInv,
          simulatedWorkerTurns: workerInv,
          simulatedGoalJudgeTurns: judgeInv,
          simulatedTotalTurns: totalInv,
          prime: primeInv,
          workers: workerInv,
          goalJudge: judgeInv,
          total: totalInv
        },
        byMetricCategoryLocalTelemetry: byMetricCategory,
        totalLostOrDuplicateEvidenceCount: totalLostDup,
        allListenerTimerCleanupsPassed: allClean,
        allQualityDetailsConsistentAcrossAllRuns: allQualityConsistent,
        workloadsPassedCount: workloadsOut.length - failedWorkloads.length,
        workloadsTotalCount: workloadsOut.length,
        failedWorkloads
      };
    }

    const totalWorkloads = workloadsOut.length;
    const isArmComplete = (ag) =>
      ag.workloadsTotalCount === totalWorkloads &&
      ag.workloadsPassedCount === totalWorkloads &&
      ag.allQualityDetailsConsistentAcrossAllRuns === true &&
      ag.totalOfflineSimulatedProviderInvocations.allWorkloadsCredited === true;

    const deltaPair = (fromArm, toArm) => {
      const a = armAggregates[fromArm];
      const b = armAggregates[toArm];
      const fromComplete = isArmComplete(a);
      const toComplete = isArmComplete(b);
      const bothCredited =
        a.totalOfflineSimulatedProviderInvocations.allWorkloadsCredited &&
        b.totalOfflineSimulatedProviderInvocations.allWorkloadsCredited;
      const comparisonAvailable = fromComplete && toComplete;

      if (!comparisonAvailable) {
        const incompleteArms = [];
        if (!fromComplete) incompleteArms.push(fromArm);
        if (!toComplete) incompleteArms.push(toArm);
        return {
          layer: 'layerA_simulated',
          simulated: true,
          basis: 'offline_simulation',
          actualGeminiQuotaSavings: 'NOT_RUN',
          bothArmsFullyCredited: bothCredited,
          comparisonAvailable: false,
          unavailableReason: 'incomplete_arm_not_compared',
          incompleteArms,
          note:
            'Comparative deltas withheld (incomplete_arm_not_compared): at least one arm has fewer than totalWorkloads ' +
            'fully consistent, accepted, and credited workloads; partial arm totals are NEVER compared against a complete arm.',
          simulatedPrimeWakeupsDelta: null,
          simulatedPrimeWakeupsReductionPct: null,
          simulatedGoalJudgeTurnsDelta: null,
          simulatedTotalTurnsDelta: null,
          simulatedPollingTurnsDelta: null,
          simulatedPromptBytesDelta: null,
          simulatedPromptBytesReductionPct: null,
          simulatedPromptBytesPairedDiff: null
        };
      }

      const pFrom = a.simulatedPrimeWakeups;
      const pTo = b.simulatedPrimeWakeups;
      const jFrom = a.simulatedGoalJudgeTurns;
      const jTo = b.simulatedGoalJudgeTurns;
      const tFrom = a.simulatedTotalTurns;
      const tTo = b.simulatedTotalTurns;

      // Aggregate paired per-sample simulated prompt bytes across all selected workloads
      const pairedSumFromBytes = new Array(opts.samples).fill(0);
      const pairedSumToBytes = new Array(opts.samples).fill(0);
      for (const meta of selectedWorkloads) {
        const fromEntry = layerARawSamplesOut.find((e) => e.workloadId === meta.id && e.arm === fromArm);
        const toEntry = layerARawSamplesOut.find((e) => e.workloadId === meta.id && e.arm === toArm);
        for (let i = 0; i < opts.samples; i++) {
          pairedSumFromBytes[i] += fromEntry?.runs[i]?.simulatedPromptBytes ?? 0;
          pairedSumToBytes[i] += toEntry?.runs[i]?.simulatedPromptBytes ?? 0;
        }
      }

      return {
        layer: 'layerA_simulated',
        simulated: true,
        basis: 'offline_simulation',
        actualGeminiQuotaSavings: 'NOT_RUN',
        bothArmsFullyCredited: bothCredited,
        comparisonAvailable: true,
        unavailableReason: null,
        note: 'Simulated offline orchestration policy deltas ONLY (simulated: true); NEVER actual Gemini Web provider quota savings.',
        simulatedPrimeWakeupsDelta: pTo - pFrom,
        simulatedPrimeWakeupsReductionPct: pFrom > 0 ? roundNum(((pFrom - pTo) / pFrom) * 100, 2) : null,
        simulatedGoalJudgeTurnsDelta: jTo - jFrom,
        simulatedTotalTurnsDelta: tTo - tFrom,
        simulatedPollingTurnsDelta: b.simulatedPollingTurns - a.simulatedPollingTurns,
        simulatedPromptBytesDelta: b.simulatedPromptBytes - a.simulatedPromptBytes,
        simulatedPromptBytesReductionPct:
          a.simulatedPromptBytes > 0
            ? roundNum(((a.simulatedPromptBytes - b.simulatedPromptBytes) / a.simulatedPromptBytes) * 100, 2)
            : 0,
        simulatedPromptBytesPairedDiff: summarizePairedDiff(
          pairedSumFromBytes,
          pairedSumToBytes,
          `layerA:totalSimBytes:${fromArm}:${toArm}`,
          'layerA_simulated'
        )
      };
    };

    const layerA_simulatedOrchestrationPolicy = {
      layer: 'layerA_simulated',
      simulated: true,
      basis: 'offline_simulation',
      actualGeminiQuotaSavings: 'NOT_RUN',
      executionOrderSchedule: EXECUTION_ORDER_SCHEDULE,
      latinSquareMatrix: LATIN_SQUARE_4X4,
      samplesPerCell: opts.samples,
      totalWorkloads: workloadsOut.length,
      totalArms: ARMS.length,
      totalMeasuredRuns: workloadsOut.length * ARMS.length * opts.samples,
      armAggregates,
      ablationDeltas: {
        B_vs_A0: deltaPair('A0', 'B'),
        B_vs_A1: deltaPair('A1', 'B'),
        Bplus_vs_A0: deltaPair('A0', 'B+'),
        Bplus_vs_A1: deltaPair('A1', 'B+'),
        Bplus_vs_B: deltaPair('B', 'B+')
      },
      realAuditFindings: allAuditFindings,
      workloads: workloadsOut
    };

    // =========================================================================
    // LAYER B: Real Local Production Modules (8 Dedicated Benchmarks, `{ sync: true }`)
    // =========================================================================
    console.log('');
    const layerB = await runLayerBRealLocalProductionMeasurements(mods, opts.samples);

    // =========================================================================
    // LAYER C: Objective Compiler Verification (W07 & W08 Real tsc --noEmit)
    // =========================================================================
    console.log('');
    const layerC = await runLayerCObjectiveTaskCorrectness(mods, opts.samples);

    // =========================================================================
    // LAYER D: Actual Provider Behavior (Explicit NOT_RUN)
    // =========================================================================
    const layerD_actualProviderBehavior = {
      layer: 'layerD_not_run',
      status: 'NOT_RUN',
      liveQuotaSavingsClaim: 'NOT_RUN',
      liveProviderCallsExecuted: 0,
      actualGeminiQuotaSavings: 'NOT_RUN',
      actualGeminiWebQuotaSavings: 'NOT_RUN',
      reason:
        'Live Gemini/ChatGPT provider calls are outside Final Patch offline verification; reserved for separate live operator approval.'
    };

    const epistemicStatus = {
      strictFourLayerSeparation: true,
      productionEquivalentSwarmSync: true,
      layers: {
        layerA_simulatedOrchestrationPolicy: 'layerA_simulated (all turn/poll/prompt-byte counts explicitly simulated: true)',
        layerB_realLocalProductionModules:
          'layerB_real_local (real compiled production modules + production-equivalent {sync:true} swarm/retired-workers persistence + empirical writeDurableNow & fs/fsync counters)',
        layerC_objectiveCompilerVerification: 'layerC_objective_tsc (real node_modules/typescript/bin/tsc --noEmit exit 0 verification)',
        layerD_actualProviderBehavior: 'layerD_not_run (status: NOT_RUN, liveQuotaSavingsClaim: NOT_RUN, 0 live provider calls)'
      },
      offlineSimulation: true,
      liveQuotaSavingsClaim: 'NOT_RUN',
      actualGeminiQuotaSavings: 'NOT_RUN',
      actualGeminiWebQuotaSavings: 'NOT_RUN',
      liveProviderCallsExecuted: 0,
      note: 'Simulated Layer A metrics and real local Layer B/C measurements are strictly separated and NEVER mixed or claimed as actual Gemini Web provider quota savings.'
    };

    const methodologyNotes = {
      fourLayerEpistemicSeparation:
        'All results are strictly separated into Layer A (simulated orchestration policy, simulated: true), ' +
        'Layer B (real local production modules with production-equivalent {sync:true} swarm/retired-workers persistence and empirical logicalCommits/fileWrites/fsyncCalls instrumentation), ' +
        'Layer C (objective real tsc --noEmit compiler verification before/after deterministic slice-guided fixes), and ' +
        'Layer D (actual provider behavior: NOT_RUN). Simulated and real ratios are NEVER mixed.',
      productionEquivalentSyncPersistence:
        'Every primary workload and Layer B measurement wires agentsMod.onSwarmPersistNow and agentsMod.onRetiredWorkersPersistNow to ' +
        'durableMod.writeDurableNow(..., { sync: true }) inside isolated temp directories via initDurableStore(tempDir), matching src/main/index.ts:918,924 ' +
        'while never touching %APPDATA%\\gemforge. Layer B8 additionally runs a paired alternating {sync:true} vs {sync:false} tradeoff comparison.',
      gateFPBCanonicalDeliveryValidation:
        'All barrier delivery-intent/arm/delivery-ack/confirm calls exercise real Gate FP-B validation: formatCanonicalBarrierDeliveryText, ' +
        'canonicalBarrierPayloadSha256, immutable resultRevision, deliveryMode="canonical", and explicit positive send proof (sent: true).',
      balancedInterleavedExecutionOrder:
        `Layer A executes all 4 arms in a balanced 4x4 Williams Latin square (${EXECUTION_ORDER_SCHEDULE}) across every ` +
        `sampleIndex = 0..${opts.samples - 1}, shifting the starting row per workload so sequential thermal/GC/cache bias is eliminated. ` +
        'Layer B paired comparisons (B3 0 vs 3 reports, B4 distinct vs same-key, B7 normal vs pathological, B8 sync vs non-sync) alternate order per sample on isolated temp dirs.',
      empiricalIoAndFsyncMeasurement:
        'Layer B measures actual logicalCommits (via transparent wrapper around src/main/durable.ts::writeDurableNow) AND actual ' +
        'fileWrites, synced/unsynced writes, fsyncCalls (real handle.sync completions), and atomic renames via node:fs/promises instrumentation — zero estimated or hardcoded counts.',
      objectiveCompilerCorrectness:
        'Layer C runs real node node_modules/typescript/bin/tsc --noEmit on isolated temp projects for W07 and W08: verifying non-zero ' +
        'exit with expected diagnostics (TS2322, TS2305, TS2339) before fix, verifying buildProactiveErrorEvidence extracts exact covering ' +
        'slices, applying deterministic fixes strictly inside extracted slice bounds, and verifying tsc exits 0 (0 errors) after fix.',
      statisticalRigor:
        `All numeric series compute median, p50, p95, p25, p75, IQR, mean, and seeded ${BOOTSTRAP_RESAMPLES}-resample bootstrap CI ` +
        '(plus paired bootstrap CIs for paired differences), explicitly tagged with their layer.',
      warmupDisclosure:
        'A 3-iteration untimed 50-line extractEnclosingSymbolRanges + buildProactiveErrorEvidence warmup runs once at harness startup ' +
        'before measured runs begin so sample 0 does not measure one-time @lezer/javascript and Secrets Shield V8 JIT tier-up; ' +
        'all measured runs execute under production targetCpuMs=15.'
    };

    const provenance = {
      repoRoot: REPO_ROOT,
      ...gitProv,
      harnessPath: 'scripts/bench-tcase-bplus.mjs',
      harnessSha256,
      contentScriptPath: 'extension/content.js',
      contentScriptSha256,
      bundleMetafileInputCount: bundle.metafileInputCount,
      bundleMetafileInputsSha256: bundle.metafileInputsSha256,
      productionEquivalentSwarmSync: true,
      fixtureSeed: FIXTURE_SEED,
      samplesPerCell: opts.samples,
      runsPerCell: opts.samples,
      executionOrderSchedule: EXECUTION_ORDER_SCHEDULE,
      dryRun: opts.dryRun,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuCores: os.cpus().length
    };

    const generatedAt = new Date().toISOString();

    const ablationResults = {
      schemaVersion: 4,
      suite: 'gemforge-omega-tcase-bplus-final-patch-sync',
      startedAt,
      generatedAt,
      epistemicStatus,
      methodologyNotes,
      provenance,
      arms: ARM_DEFINITIONS,
      layerA_simulatedOrchestrationPolicy,
      layerB_realLocalProductionModules: layerB.summary,
      layerC_objectiveCompilerVerification: layerC.summary,
      layerD_actualProviderBehavior
    };

    const rawOutput = {
      schemaVersion: 4,
      suite: 'gemforge-omega-tcase-bplus-final-patch-sync-raw-samples',
      startedAt,
      generatedAt,
      epistemicStatus,
      methodologyNotes,
      provenance,
      arms: ARM_DEFINITIONS,
      layerA_simulatedOrchestrationPolicy: {
        layer: 'layerA_simulated',
        simulated: true,
        executionOrderSchedule: EXECUTION_ORDER_SCHEDULE,
        latinSquareMatrix: LATIN_SQUARE_4X4,
        rawSamples: layerARawSamplesOut,
        executionOrderTraces: layerAExecutionTraces
      },
      layerB_realLocalProductionModules: {
        layer: 'layerB_real_local',
        simulated: false,
        productionEquivalentSwarmSync: true,
        rawSamples: layerB.rawSamples
      },
      layerC_objectiveCompilerVerification: {
        layer: 'layerC_objective_tsc',
        simulated: false,
        rawSamples: layerC.rawSamples
      },
      layerD_actualProviderBehavior
    };

    await fs.mkdir(opts.outDir, { recursive: true });
    let ablationPath;
    let rawPath;
    if (opts.outFile) {
      ablationPath = opts.outFile;
      const parsedOut = path.parse(opts.outFile);
      rawPath = path.join(parsedOut.dir, `${parsedOut.name}.raw${parsedOut.ext || '.json'}`);
    } else {
      ablationPath = path.join(opts.outDir, 'ABLATION_RESULTS.json');
      rawPath = path.join(opts.outDir, 'BENCHMARK_RAW_SAMPLES.json');
    }
    await fs.writeFile(ablationPath, JSON.stringify(ablationResults, null, 2) + '\n', 'utf8');
    await fs.writeFile(rawPath, JSON.stringify(rawOutput, null, 2) + '\n', 'utf8');

    console.log('\n=== GEMFORGE OMEGA — GATE FP-F2 4-LAYER PRODUCTION-SYNC BENCHMARK SUMMARY ===');
    console.log(
      `Layer A (simulated: true | ${EXECUTION_ORDER_SCHEDULE} | N=${opts.samples}):`
    );
    for (const arm of ARMS) {
      const ag = armAggregates[arm];
      console.log(
        `  Arm ${arm.padEnd(2)} | simPrime=${String(ag.simulatedPrimeWakeups).padStart(2)} ` +
          `simJudge=${String(ag.simulatedGoalJudgeTurns).padStart(2)} ` +
          `simPolls=${String(ag.simulatedPollingTurns).padStart(2)} ` +
          `simBytes=${String(ag.simulatedPromptBytes).padStart(7)} ` +
          `lostDup=${ag.totalLostOrDuplicateEvidenceCount} ` +
          `clean=${ag.allListenerTimerCleanupsPassed} ` +
          `pass=${ag.workloadsPassedCount}/${ag.workloadsTotalCount}`
      );
    }
    const lbEmp = layerB.summary.empiricalIoAndDurabilityAccounting;
    const lbLife = layerB.summary.barrierFullLifecycle;
    const lbRec = layerB.summary.reportConsumptionReconciliationOverhead;
    const lbEv = layerB.summary.proactiveErrorEvidenceEndToEnd;
    const lbSync = layerB.summary.syncDurabilityTradeoffsVsNonSync;
    console.log(
      `Layer B (real local production | productionEquivalentSwarmSync=${layerB.summary.productionEquivalentSwarmSync} | N=${opts.samples}):\n` +
        `  Barrier lifecycle: med=${lbLife.totalLifecycleLatencyMs.median}ms p95=${lbLife.totalLifecycleLatencyMs.p95}ms ` +
        `| empirical logicalCommits=${lbEmp.logicalCommits} fileWrites=${lbEmp.fileWrites} fsyncCalls=${lbEmp.fsyncCalls} renames=${lbEmp.totalRenames}\n` +
        `  Stage 2 (swarm sync) & Stage 3 (parent mark): stage2Med=${lbRec.isolatedStage2SwarmSyncPersistMs.median}ms (p95=${lbRec.isolatedStage2SwarmSyncPersistMs.p95}ms, fsyncs=${lbRec.isolatedStage2FsyncCalls}) ` +
        `| stage3Med=${lbRec.isolatedStage3ParentReconciledMarkMs.median}ms (fsyncs=${lbRec.isolatedStage3FsyncCalls}) ` +
        `| paired3vs0OverheadMed=${lbRec.pairedStage2And3OverheadMs.median}ms\n` +
        `  Sync vs non-sync tradeoff (3-report confirm): syncMed=${lbSync.productionSyncTrue.confirm3ReportsMs.median}ms vs nonSyncMed=${lbSync.legacyNonSyncFalse.confirm3ReportsMs.median}ms ` +
        `(delta=${lbSync.pairedConfirmSyncMinusNonSyncMs.median}ms, +${lbSync.extraFsyncCallsConfirmMedian} fsyncs, ${lbSync.confirmLatencyRatioSyncOverNonSync}x)\n` +
        `  Error evidence E2E: normalSingleMed=${lbEv.normalSingleTsFile.wallElapsedMs.median}ms ` +
        `normalMultiMed=${lbEv.normalMultiFileTsCascade.wallElapsedMs.median}ms ` +
        `pathologicalMed=${lbEv.pathologicalDeepNestingTs.wallElapsedMs.median}ms max=${lbEv.pathologicalDeepNestingTs.wallElapsedMs.max}ms ` +
        `overshoot>25ms=${lbEv.overallWorstCaseCooperativeOvershootBeyond25msMs}ms`
    );
    console.log(
      `Layer C (objective tsc --noEmit | N=${opts.samples}):\n` +
        `  W07=${layerC.summary.workloads.W07_single_file_type_mismatch.passedCount}/${opts.samples} ` +
        `W08=${layerC.summary.workloads.W08_multi_file_import_interface_cascade.passedCount}/${opts.samples} ` +
        `allPassed=${layerC.summary.allObjectiveChecksPassed}`
    );
    console.log(
      `Layer D (actual provider behavior): status=${layerD_actualProviderBehavior.status} | ` +
        `liveQuotaSavingsClaim=${layerD_actualProviderBehavior.liveQuotaSavingsClaim} | ` +
        `liveProviderCallsExecuted=${layerD_actualProviderBehavior.liveProviderCallsExecuted}`
    );
    if (allAuditFindings.length > 0) {
      console.log('\n=== REAL AUDIT FINDINGS DISCOVERED ===');
      for (const f of allAuditFindings) {
        console.log(`  [${f.severity}] ${f.workload} (${f.arm}): ${f.finding}`);
      }
    }
    console.log(`\nWrote: ${ablationPath}`);
    console.log(`Wrote: ${rawPath}`);
  } finally {
    await fs.rm(bundleCacheDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('[bench-tcase-bplus] FATAL:', err);
  process.exit(1);
});
