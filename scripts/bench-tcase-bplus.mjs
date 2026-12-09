/**
 * GEMFORGE OMEGA — TCASE B+ Fair Scientific Offline Ablation Harness (A0 vs A1 vs B vs B+)
 *
 * Executes ALL 15 deterministic workloads across 4 explicitly defined ablation arms using REAL
 * compiled GemForge production modules (`esbuild` with `metafile: true` and cryptographic input
 * provenance hashing) and real `extension/content.js` pre-validation on isolated temp directories
 * and ephemeral loopback ports.
 *
 * Epistemic Honesty Contract:
 *   - ZERO live Gemini Web or ChatGPT provider calls are ever executed (`liveProviderCallsExecuted = 0`).
 *   - Every provider turn / invocation count is derived strictly from the shared deterministic
 *     state-machine event tracker (`createSimulatedInvocationTracker()`) along executed control-flow
 *     transitions and tagged `basis: "offline_simulation"`. Failed runs (`taskAcceptancePassed === false`)
 *     are NEVER credited with turn savings (`credited: false`).
 *   - `actualGeminiWebQuotaSavings` is unconditionally `"NOT_RUN"`.
 *   - Real local latency, CPU, RAM, event-loop delay, fsync write cost, byte payloads,
 *     listener/timer cleanup, and safety/correctness gates are directly measured with raw samples.
 *   - Heterogeneous workload latencies are NEVER collapsed into a single cross-workload median;
 *     they are reported strictly within homogeneous metric categories (`byMetricCategory`).
 *
 * Usage:
 *   node scripts/bench-tcase-bplus.mjs \
 *     [--runs=10] \
 *     [--workloads=W01,W02,...] \
 *     [--out-dir=outputs/gf-tcase-bplus-20261209] \
 *     [--dry-run]
 */

import crypto from 'node:crypto';
import { promises as fs, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';

const THIS_FILE = fileURLToPath(import.meta.url);
const HERE = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(HERE, '..');
const CONTENT_JS_PATH = path.join(REPO_ROOT, 'extension', 'content.js');

const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'outputs', 'gf-tcase-bplus-20261209');
const FIXTURE_SEED = 20261209;
const BOOTSTRAP_RESAMPLES = 1000;
const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SLOT_ALPHA = 'slot-tcasebench01';
const SLOT_BETA = 'slot-tcasebench02';

const ARMS = ['A0', 'A1', 'B', 'B+'];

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
          offlineSimulatedProviderInvocations: {
            basis: 'offline_simulation',
            credited: false,
            prime: null,
            workers: null,
            goalJudge: null,
            total: null,
            breakdown: `UNCREDITED (taskAcceptancePassed=false); observed: ${events.join(' -> ') || 'none'}`
          },
          aiStatusPollingRequests: statusPolls
        };
      }
      return {
        offlineSimulatedProviderInvocations: {
          basis: 'offline_simulation',
          credited: true,
          prime,
          workers,
          goalJudge,
          total: prime + workers + goalJudge,
          breakdown: events.length > 0 ? events.join(' -> ') : 'local verification only (0 provider turns)'
        },
        aiStatusPollingRequests: statusPolls
      };
    }
  };
}

// ---------------------------------------------------------------------------
// CLI & Deterministic Math / Statistics Helpers
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    runs: 10,
    workloads: null,
    outDir: DEFAULT_OUT_DIR,
    dryRun: false
  };
  for (const arg of argv) {
    if (arg === '--dry-run') {
      opts.dryRun = true;
      opts.runs = 2;
    } else if (arg.startsWith('--runs=')) {
      const n = Number(arg.slice('--runs='.length));
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new Error(`Invalid --runs value: ${arg}`);
      }
      opts.runs = n;
    } else if (arg.startsWith('--workloads=')) {
      opts.workloads = arg
        .slice('--workloads='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = path.resolve(REPO_ROOT, arg.slice('--out-dir='.length));
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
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

function summarizeSeries(rawValues, seedLabel) {
  const raw = rawValues.map((v) => roundNum(v, 3));
  const sorted = [...raw].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return { n: 0, min: 0, max: 0, median: 0, mean: 0, p95: 0, ci95: { low: 0, high: 0 }, raw: [] };
  }
  const mean = raw.reduce((s, v) => s + v, 0) / n;
  let ci95 = { low: sorted[0], high: sorted[n - 1] };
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
      high: roundNum(quantileSorted(meds, 0.975), 3)
    };
  }
  return {
    n,
    min: roundNum(sorted[0], 3),
    max: roundNum(sorted[n - 1], 3),
    median: roundNum(medianSorted(sorted), 3),
    mean: roundNum(mean, 3),
    p95: roundNum(quantileSorted(sorted, 0.95), 3),
    ci95,
    raw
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
    '  function stableGeminiMcpHash(value) {',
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
    open: 0,
    fsync: 0,
    fsyncMs: 0,
    durableWriteTotalMs: 0,
    fsyncedWriteFiles: 0,
    unSyncedWriteFiles: 0,
    writeFile: 0,
    writeBytes: 0,
    readFile: 0,
    readBytes: 0,
    rename: 0
  };
}

async function buildProductionBundle(bundleCacheDir) {
  const virtualEntry = [
    `export * as versionMod from './src/main/version.ts';`,
    `export * as configMod from './src/main/config.ts';`,
    `export * as secretsMod from './src/main/secrets.ts';`,
    `export * as durableMod from './src/main/durable.ts';`,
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
          import { performance } from 'node:perf_hooks';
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
            const tOpen = performance.now();
            inc('open');
            const handle = await actual.open(p, ...args);
            const openMs = performance.now() - tOpen;
            let pendingWriteFiles = 0;
            let writeAccumMs = openMs;
            const origSync = handle.sync.bind(handle);
            const origClose = handle.close.bind(handle);
            const origWriteFile = handle.writeFile.bind(handle);
            const origRead = handle.read.bind(handle);
            const origReadFile = handle.readFile.bind(handle);
            handle.sync = async (...a) => {
              const t0 = performance.now();
              const res = await origSync(...a);
              const dt = performance.now() - t0;
              inc('fsync', 1);
              inc('fsyncMs', dt);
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
              inc('writeBytes', byteLen(data));
              pendingWriteFiles += 1;
              const res = await origWriteFile(data, ...a);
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
            inc('writeFile');
            inc('writeBytes', byteLen(data));
            inc('unSyncedWriteFiles');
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
    'swarm.json'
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

  goalMod.resetGoalStateForTests();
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
  agentsMod.onSwarmPersistNow((snapshot) => durableMod.writeDurableNow('swarm', snapshot));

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
    goalMod.resetGoalStateForTests();
    geminiOwnerMod.mainGeminiBrowserOwner.revoke();
    barriersMod.resetBarriersForTests();
    agentsMod.onSwarmPersistNow(null);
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
  const fsCounters = { ...(globalThis.__GF_FS_COUNTERS__ || freshFsCounters()) };

  const eldMean = Number.isFinite(eld.mean) ? eld.mean / 1e6 : 0;
  const eldP95 = Number.isFinite(eld.percentile(95)) ? eld.percentile(95) / 1e6 : 0;
  const eldMax = Number.isFinite(eld.max) ? eld.max / 1e6 : 0;

  return {
    ...out,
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
    fsyncCalls: fsCounters.fsync || 0,
    fsyncMs: roundNum(fsCounters.fsyncMs || 0, 3),
    ledgerGrowthBytes: Math.max(0, ledgerAfter - ledgerBefore),
    ledgerFinalBytes: ledgerAfter
  };
}

// Helper: complete a worker via real Fence-Then-Drain closure
function finishWorkerWithFence(agentsMod, workerConv, reportText) {
  const fenced = agentsMod.fenceWorkerGenerationAdmission(workerConv);
  const admitBlockedWhileClosing = agentsMod.isWorkerGenerationAdmitting(workerConv) === false;
  const fin = agentsMod.finishWorkerConversation(workerConv, reportText);
  let closure = null;
  if (fenced && fin && fin.report && fin.info.finishReceiptId) {
    closure = agentsMod.completeWorkerGenerationClosure({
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

// Helper: drive complete extension delivery cycle for a result_ready barrier
async function deliverBarrierEndToEnd(rt, prime, barrierId, priorRowAnchorId = 'anchor-prev-row-1') {
  const claim = await httpJson(
    `${rt.baseUrl}/mcp-bridge/barrier/claim`,
    'POST',
    { barrierId, conversationId: prime.conversationId, source: prime.source },
    prime.headers
  );
  if (claim.status !== 200) {
    return { ok: false, step: 'claim', status: claim.status, body: claim.body };
  }
  const deliveryAttemptId = `att-${crypto.randomUUID().slice(0, 10)}`;
  const payloadText = JSON.stringify({
    callId: claim.body.callId,
    priorOutputs: claim.body.priorOutputs,
    result: claim.body.result
  });
  const intent = await httpJson(
    `${rt.baseUrl}/mcp-bridge/barrier/delivery-intent`,
    'POST',
    {
      barrierId,
      conversationId: prime.conversationId,
      deliveryAttemptId,
      payloadText,
      source: prime.source,
      priorRowAnchorId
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
      sent: true,
      clicked: true,
      acceptedUserMessageId: `u-bar-ack-${deliveryAttemptId}`
    },
    prime.headers
  );
  return {
    ok: ack.status === 200 && ack.body?.ok === true,
    step: 'delivery_ack',
    claim: claim.body,
    intent: intent.body,
    ack: ack.body,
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

async function runWorkloadArm(mods, contentSource, workloadId, arm, runs) {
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

  for (let runIndex = 0; runIndex < runs; runIndex++) {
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
            finishWorkerWithFence(agentsMod, workerConv, 'W01 short task verified ok');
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
            finishWorkerWithFence(agentsMod, workerConv, 'W01 short task verified ok');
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
            finishWorkerWithFence(agentsMod, workerConv, 'W01 short task verified ok');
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
                finishWorkerWithFence(agentsMod, workerConvs[0], reports[0]);
                inv.workerTurn('worker1_90s');
              }
              if (pollIdx === 4) {
                // Identical mid-wait Goal checkpoint evaluated across all 4 arms (A0 has no Phase 1.8 WAITING pre-check)
                inv.goalJudgeTurn('mid_wait_goal_check');
              }
              if (pollIdx === 8) {
                finishWorkerWithFence(agentsMod, workerConvs[1], reports[1]);
                inv.workerTurn('worker2_240s');
              }
              if (pollIdx === 14) {
                w3CompletedAt = performance.now();
                finishWorkerWithFence(agentsMod, workerConvs[2], reports[2]);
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
            finishWorkerWithFence(agentsMod, workerConvs[0], reports[0]);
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
            finishWorkerWithFence(agentsMod, workerConvs[1], reports[1]);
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
            finishWorkerWithFence(agentsMod, workerConvs[2], reports[2]);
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
            const f1 = finishWorkerWithFence(agentsMod, workerConvs[0], reports[0]);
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
            const f2 = finishWorkerWithFence(agentsMod, workerConvs[1], reports[1]);
            inv.workerTurn('worker2_240s');
            await delay(15);
            if (barriersMod.getBarrierById(barrierId)?.phase !== 'suspended') prematureWakeOccurred = true;

            // Staggered completion 3: W3 finishes (simulated 420s) -> barrier settles & coalesces all 3 reports!
            w3CompletedAt = performance.now();
            const f3 = finishWorkerWithFence(agentsMod, workerConvs[2], reports[2]);
            inv.workerTurn('worker3_420s');
            const readyWait = await waitForCondition(
              () => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready',
              3000,
              2
            );
            if (!readyWait.matched) {
              throw new Error(`W02 barrier failed to reach result_ready (phase=${barriersMod.getBarrierById(barrierId)?.phase})`);
            }
            const delivered = await deliverBarrierEndToEnd(rt, prime, barrierId, `anchor-w02-${runIndex}`);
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
                finishWorkerWithFence(agentsMod, w1Conv, 'CriticalW1 schema generated');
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
            finishWorkerWithFence(agentsMod, w1Conv, 'CriticalW1 schema generated');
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
            finishWorkerWithFence(agentsMod, w1Conv, 'CriticalW1 schema generated');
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
            finishWorkerWithFence(agentsMod, w1Conv, 'W11 worker report survived crash');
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
            finishWorkerWithFence(agentsMod, w1Conv, 'W12 exact payload');
            await waitForCondition(() => barriersMod.getBarrierById(barrierId)?.phase === 'result_ready', 3000, 2);

            const claim = await httpJson(
              `${rt.baseUrl}/mcp-bridge/barrier/claim`,
              'POST',
              { barrierId, conversationId: prime.conversationId, source: prime.source },
              prime.headers
            );
            const payloadText = JSON.stringify(claim.body.result);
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
                source: prime.source,
                priorRowAnchorId: priorAnchor
              },
              prime.headers
            );
            if (!intent.body?.authorized) throw new Error('W12 delivery-intent failed');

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
            finishWorkerWithFence(agentsMod, w1Conv, 'W13 secret worker output');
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
              payloadText: 'forged'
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

  const deliverySeries = summarizeSeries(
    rawRuns.map((r) => r.workerCompletionToDeliveryLatencyMs),
    `${workloadId}:${arm}:delivery`
  );
  const wallSeries = summarizeSeries(
    rawRuns.map((r) => r.wallMs),
    `${workloadId}:${arm}:wall`
  );
  const durableSeries = summarizeSeries(
    rawRuns.map((r) => r.durableWriteCostMs),
    `${workloadId}:${arm}:durable`
  );
  const eldP95Series = summarizeSeries(
    rawRuns.map((r) => r.eventLoopDelayP95Ms),
    `${workloadId}:${arm}:eldP95`
  );
  const eldMeanSeries = summarizeSeries(
    rawRuns.map((r) => r.eventLoopDelayMeanMs),
    `${workloadId}:${arm}:eldMean`
  );
  const heapSeries = summarizeSeries(
    rawRuns.map((r) => r.heapDeltaKb),
    `${workloadId}:${arm}:heap`
  );
  const rssSeries = summarizeSeries(
    rawRuns.map((r) => r.rssDeltaKb),
    `${workloadId}:${arm}:rss`
  );
  const ledgerSeries = summarizeSeries(
    rawRuns.map((r) => r.ledgerGrowthBytes),
    `${workloadId}:${arm}:ledger`
  );
  const bytesSeries = summarizeSeries(
    rawRuns.map((r) => r.contextPayloadBytes),
    `${workloadId}:${arm}:bytes`
  );

  const allRunsPassed = rawRuns.every((r) => r.taskAcceptancePassed === true);
  // Enforce non-crediting rule across N runs: if ANY run failed, do NOT credit arm with turn savings!
  const summaryInvocations = allRunsPassed
    ? firstRun.offlineSimulatedProviderInvocations
    : {
        basis: 'offline_simulation',
        credited: false,
        prime: null,
        workers: null,
        goalJudge: null,
        total: null,
        breakdown: 'UNCREDITED (one or more runs failed taskAcceptancePassed)'
      };

  const summary = {
    runs: rawRuns.length,
    offlineSimulatedProviderInvocations: summaryInvocations,
    invocationsConsistentAcrossAllRuns,
    aiStatusPollingRequests: Math.max(...rawRuns.map((r) => r.aiStatusPollingRequests)),
    contextPayloadBytes: Math.round(bytesSeries.median),
    contextPayloadBytesStats: bytesSeries,
    workerCompletionToDeliveryLatencyMs: deliverySeries,
    operationWallLatencyMs: wallSeries,
    eventLoopDelayMs: {
      medianMeanMs: eldMeanSeries.median,
      medianP95Ms: eldP95Series.median,
      maxMs: roundNum(Math.max(...rawRuns.map((r) => r.eventLoopDelayMaxMs)), 3),
      rawP95Ms: eldP95Series.raw
    },
    heapDeltaKb: { median: heapSeries.median, mean: heapSeries.mean, max: heapSeries.max, raw: heapSeries.raw },
    rssDeltaKb: { median: rssSeries.median, mean: rssSeries.mean, max: rssSeries.max, raw: rssSeries.raw },
    durableWriteCostMs: {
      median: durableSeries.median,
      p95: durableSeries.p95,
      max: durableSeries.max,
      totalFsyncCalls: rawRuns.reduce((s, r) => s + r.fsyncCalls, 0),
      raw: durableSeries.raw
    },
    ledgerGrowthBytes: {
      median: Math.round(ledgerSeries.median),
      max: Math.round(ledgerSeries.max),
      raw: ledgerSeries.raw.map((v) => Math.round(v))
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
// Main Runner & Report Synthesis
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

    // One-time untimed JIT warmup for @lezer/javascript parser before measured runs begin (documented in methodologyNotes).
    mods.outlineMod.extractEnclosingSymbolRanges(
      '/warmup.ts',
      'export interface Warm { id: string; n: number; }\nexport function warmup(w: Warm): number {\n  const s = `${w.id}:${w.n}`;\n  return s.length > 0 ? w.n + 1 : 0;\n}\n',
      [3]
    );

    const workloadsOut = [];
    const rawSamplesOut = [];
    const allAuditFindings = [];

    for (const meta of selectedWorkloads) {
      const armResults = {};
      for (const arm of ARMS) {
        process.stdout.write(`[TCASE B+ Ablation] ${meta.id} | Arm ${arm} (N=${opts.runs})... `);
        const res = await runWorkloadArm(mods, contentSource, meta.id, arm, opts.runs);
        armResults[arm] = res.summary;
        rawSamplesOut.push({
          workloadId: meta.id,
          metricCategory: meta.metricCategory,
          arm,
          runs: res.rawRuns
        });
        for (const f of res.auditFindings) allAuditFindings.push(f);
        const simLabel = res.summary.offlineSimulatedProviderInvocations.credited
          ? String(res.summary.offlineSimulatedProviderInvocations.total)
          : 'UNCREDITED';
        process.stdout.write(
          `pass=${res.summary.taskAcceptancePassed} consistent=${res.summary.qualityDetailsConsistentAcrossAllRuns} ` +
            `polls=${res.summary.aiStatusPollingRequests} simInv=${simLabel} ` +
            `latMed=${res.summary.workerCompletionToDeliveryLatencyMs.median}ms\n`
        );
      }
      workloadsOut.push({
        id: meta.id,
        title: meta.title,
        category: meta.category,
        metricCategory: meta.metricCategory,
        modulesExercised: meta.modulesExercised,
        ...(meta.note ? { note: meta.note } : {}),
        arms: armResults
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
          primeInv += invObj.prime;
          workerInv += invObj.workers;
          judgeInv += invObj.goalJudge;
          totalInv += invObj.total;
        } else {
          uncreditedWorkloadsCount += 1;
        }
        totalPolls += a.aiStatusPollingRequests;
        if (stableExplicitWaitIds.has(w.id)) stableWaitPolls += a.aiStatusPollingRequests;
        totalBytes += a.contextPayloadBytes;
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
            medianMs: a.workerCompletionToDeliveryLatencyMs.median,
            p95Ms: a.workerCompletionToDeliveryLatencyMs.p95,
            durableWriteMedianMs: a.durableWriteCostMs.median
          });
        }
      }

      // Homogeneous category-grouped latency summaries (RT-B P1-9 #5)
      const byMetricCategory = {};
      for (const cat of METRIC_CATEGORY_ORDER) {
        const entries = categoryBuckets[cat];
        if (entries.length === 0) continue;
        const medians = entries.map((e) => e.medianMs).sort((x, y) => x - y);
        const durableMeds = entries.map((e) => e.durableWriteMedianMs).sort((x, y) => x - y);
        byMetricCategory[cat] = {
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
        totalOfflineSimulatedProviderInvocations: {
          basis: 'offline_simulation',
          allWorkloadsCredited: uncreditedWorkloadsCount === 0,
          uncreditedWorkloadsCount,
          prime: primeInv,
          workers: workerInv,
          goalJudge: judgeInv,
          total: totalInv
        },
        totalAiStatusPollingRequests: totalPolls,
        stableExplicitWaitAiStatusPollingRequests: stableWaitPolls,
        totalContextPayloadBytes: totalBytes,
        byMetricCategory,
        totalLostOrDuplicateEvidenceCount: totalLostDup,
        allListenerTimerCleanupsPassed: allClean,
        allQualityDetailsConsistentAcrossAllRuns: allQualityConsistent,
        workloadsPassedCount: workloadsOut.length - failedWorkloads.length,
        workloadsTotalCount: workloadsOut.length,
        failedWorkloads
      };
    }

    const deltaPair = (fromArm, toArm) => {
      const a = armAggregates[fromArm];
      const b = armAggregates[toArm];
      const bothCredited =
        a.totalOfflineSimulatedProviderInvocations.allWorkloadsCredited &&
        b.totalOfflineSimulatedProviderInvocations.allWorkloadsCredited;
      const pFrom = a.totalOfflineSimulatedProviderInvocations.prime;
      const pTo = b.totalOfflineSimulatedProviderInvocations.prime;
      const jFrom = a.totalOfflineSimulatedProviderInvocations.goalJudge;
      const jTo = b.totalOfflineSimulatedProviderInvocations.goalJudge;
      const tFrom = a.totalOfflineSimulatedProviderInvocations.total;
      const tTo = b.totalOfflineSimulatedProviderInvocations.total;
      return {
        basis: 'offline_simulation',
        bothArmsFullyCredited: bothCredited,
        note: 'Simulated offline turn/byte deltas only; NOT measured Gemini Web provider quota % savings.',
        primeInvocationsDelta: bothCredited ? pTo - pFrom : null,
        primeInvocationsReductionPct: bothCredited && pFrom > 0 ? roundNum(((pFrom - pTo) / pFrom) * 100, 2) : null,
        goalJudgeInvocationsDelta: bothCredited ? jTo - jFrom : null,
        totalInvocationsDelta: bothCredited ? tTo - tFrom : null,
        aiStatusPollingRequestsDelta: b.totalAiStatusPollingRequests - a.totalAiStatusPollingRequests,
        contextPayloadBytesDelta: b.totalContextPayloadBytes - a.totalContextPayloadBytes,
        contextPayloadBytesReductionPct:
          a.totalContextPayloadBytes > 0
            ? roundNum(((a.totalContextPayloadBytes - b.totalContextPayloadBytes) / a.totalContextPayloadBytes) * 100, 2)
            : 0
      };
    };

    const epistemicStatus = {
      offlineSimulation: true,
      actualGeminiWebQuotaSavings: 'NOT_RUN',
      liveProviderCallsExecuted: 0,
      note: 'Offline simulated invocation counts and local byte/latency measurements do NOT constitute measured Gemini Web provider quota % savings.'
    };

    const methodologyNotes = {
      smallSampleBootstrapNotice:
        `With N = ${opts.runs} measured runs per (workload, arm) cell, the ${BOOTSTRAP_RESAMPLES}-resample percentile ` +
        'bootstrap ci95 intervals are descriptive small-sample dispersion intervals for the sample median and are NOT ' +
        'asymptotic 95% coverage guarantees.',
      invocationAccountingRule:
        'All simulated provider turns and polling counts are recorded exclusively by createSimulatedInvocationTracker() ' +
        'along actual executed control-flow branches (zero hardcoded per-arm lookup tables). Any arm/workload failing ' +
        'taskAcceptancePassed is marked credited=false and excluded from turn-saving claims.',
      baselineApplesToApplesFairness:
        'A0/A1/B retain existing 089f479 capabilities: core.exec (runCodeMode) in W03 (0 fabricated byte win), ' +
        'summarizeExecCommandOutput + ranged core.read (path:125-155 / 4-file windows) in W07/W08, actual HTTP bounded ' +
        'wait calls in W02/W04 A1 (no byte multiplication), fastPathHttp200=true in W01 A1, and real Phase 0 Goal Send ' +
        'send_intent -> unknown_outcome fencing in W12 A0/A1. B+ proactive error evidence in W07/W08 runs at production ' +
        'default targetCpuMs=15 without synthetic compileTimeFileHashes.',
      homogeneousLatencyGrouping:
        'Workloads measure distinct local operations (barrier wake, AST evidence parse, QuickJS compound exec, Goal ' +
        'deferral, crash reload/fence, auth/capacity gates) and are NEVER collapsed into one cross-workload median; ' +
        'latencies are aggregated strictly within homogeneous byMetricCategory groups.',
      crossRunConsistencyAudit:
        'Every (workload, arm) cell checks canonical equality of qualityDetails and simulated invocation records across ' +
        `all N = ${opts.runs} runs (qualityDetailsConsistentAcrossAllRuns, invocationsConsistentAcrossAllRuns).`,
      warmupDisclosure:
        'A single untimed 1-line extractEnclosingSymbolRanges warmup runs once at harness startup before any workload ' +
        'begins so run 0 does not measure one-time @lezer/javascript V8 JIT initialization; all measured W07/W08 runs ' +
        'execute under production targetCpuMs=15.'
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
      fixtureSeed: FIXTURE_SEED,
      runsPerCell: opts.runs,
      dryRun: opts.dryRun,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuCores: os.cpus().length
    };

    const ablationResults = {
      schemaVersion: 2,
      suite: 'gemforge-omega-tcase-bplus-ablation',
      startedAt,
      generatedAt: new Date().toISOString(),
      epistemicStatus,
      methodologyNotes,
      provenance,
      arms: ARM_DEFINITIONS,
      summary: {
        totalWorkloads: workloadsOut.length,
        totalArms: ARMS.length,
        totalMeasuredRuns: workloadsOut.length * ARMS.length * opts.runs,
        armAggregates,
        ablationDeltas: {
          B_vs_A0: deltaPair('A0', 'B'),
          B_vs_A1: deltaPair('A1', 'B'),
          Bplus_vs_A0: deltaPair('A0', 'B+'),
          Bplus_vs_A1: deltaPair('A1', 'B+'),
          Bplus_vs_B: deltaPair('B', 'B+')
        },
        realAuditFindings: allAuditFindings
      },
      workloads: workloadsOut
    };

    const rawOutput = {
      schemaVersion: 2,
      suite: 'gemforge-omega-tcase-bplus-raw-samples',
      startedAt,
      generatedAt: ablationResults.generatedAt,
      epistemicStatus,
      methodologyNotes,
      provenance,
      arms: ARM_DEFINITIONS,
      rawSamples: rawSamplesOut
    };

    await fs.mkdir(opts.outDir, { recursive: true });
    const ablationPath = path.join(opts.outDir, 'ABLATION_RESULTS.json');
    const rawPath = path.join(opts.outDir, 'BENCHMARK_RAW_SAMPLES.json');
    await fs.writeFile(ablationPath, JSON.stringify(ablationResults, null, 2) + '\n', 'utf8');
    await fs.writeFile(rawPath, JSON.stringify(rawOutput, null, 2) + '\n', 'utf8');

    console.log('\n=== GEMFORGE OMEGA — TCASE B+ OFFLINE ABLATION SUMMARY ===');
    console.log(`Epistemic: offlineSimulation=true | actualGeminiWebQuotaSavings=NOT_RUN | liveProviderCallsExecuted=0`);
    for (const arm of ARMS) {
      const ag = armAggregates[arm];
      console.log(
        `  Arm ${arm.padEnd(2)} | simPrime=${String(ag.totalOfflineSimulatedProviderInvocations.prime).padStart(2)} ` +
          `simJudge=${String(ag.totalOfflineSimulatedProviderInvocations.goalJudge).padStart(2)} ` +
          `polls=${String(ag.totalAiStatusPollingRequests).padStart(2)} ` +
          `bytes=${String(ag.totalContextPayloadBytes).padStart(7)} ` +
          `lostDup=${ag.totalLostOrDuplicateEvidenceCount} ` +
          `clean=${ag.allListenerTimerCleanupsPassed} ` +
          `consistent=${ag.allQualityDetailsConsistentAcrossAllRuns} ` +
          `pass=${ag.workloadsPassedCount}/${ag.workloadsTotalCount}`
      );
    }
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
