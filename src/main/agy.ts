/**
 * Local Antigravity CLI (`agy`) backend adapter (`G5 §11.2–11.6` & `G7`).
 *
 * Strictly isolated from browser `CHAT_PROVIDERS` (`['chatgpt', 'gemini']`):
 * - Never mutates `~/.gemini/antigravity-cli/settings.json` (global CLI config stays untouched).
 * - Resolves the `agy` binary dynamically across Windows/macOS/Linux (zero hardcoded user paths).
 * - Enforces `--mode plan --sandbox --disable-slash-commands --output-format stream-json` until
 *   AGY native write/shell/desktop tool paths are mediated by GemForge's approval ledger.
 * - Requires explicit `high` or `xhigh` reasoning effort; refuses silent downgrades or mismatched
 *   model suffixes (`preset_unconfirmed`).
 * - Classifies auth, permission, preset, project-lock, quota, timeout, stop, and transport errors
 *   distinctly so no failure is misreported as completed or quota exhaustion.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGY_CONTAINMENT_POLICY,
  agyModelRequiredEffort,
  agyModelSupportsEffort,
  isAgyEffort,
  isAgyMode,
  normalizeAgyEffort,
  normalizeAgyMode,
  type AgyEffort,
  type AgyFailureReason,
  type AgyMode,
  type AgyModelOption,
  type AgyQuotaPool,
  type AgyReadinessState,
  type AgyRunRequest,
  type AgyRunResult,
  type AgyStatusView,
  type AgyStopResult,
  type AgyToolStep,
  type AgyUsage,
  type AgyUsageWindow
} from '../shared/agy.js';
import { effectiveCapabilities, getConfig } from './config.js';
import { logInfo, logWarn } from './logger.js';
import { getProject, projectWorkspace } from './projects.js';
import { redactSecretText } from './redaction.js';

const PROBE_TTL_MS = 60_000;
const MODELS_TTL_MS = 300_000;
const PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_RUN_TIMEOUT_MS = 180_000;
const MIN_RUN_TIMEOUT_MS = 5_000;
const MAX_RUN_TIMEOUT_MS = 600_000;
const MAX_PROMPT_CHARS = 64_000;
const MAX_STDERR_CHARS = 16_000;
const MAX_RESPONSE_CHARS = 128_000;
const MAX_TOOL_STEPS = 200;
const MAX_RETAINED_RUNS = 32;
const COMPLETED_FULL_TTL_MS = 10 * 60_000;
const COMPLETED_TRIM_RESPONSE_CHARS = 16_000;
const STOP_WAIT_MS = 4_000;

const AUTH_REQUIRED_RE = /\b(authentication required|not authenticated|not logged in|please sign in|sign in required|login required|run [`']?agy login[`']?|unauthorized|invalid credentials|no valid token)\b/i;
const PERMISSION_DENIED_RE = /\b(permission denied|access denied|not authorized|forbidden|blocked by policy|disallowed by policy|sandbox denied)\b/i;
const QUOTA_EXHAUSTED_RE = /\b(quota exceeded|usage limit|reached your (?:usage )?limit|out of credits|insufficient credits|rate limit exceeded|exhausted your quota)\b/i;
const EFFORT_NOT_SUPPORTED_RE = /--effort is not supported for model|effort isn['’]t adjustable/i;
const AUTO_MODE_UNAVAILABLE_RE = /--mode auto is not available|process security environments are not supported/i;
const HEADLESS_TOOL_DENIED_RE = /no output produced\s+[—-]\s+a tool required|headless mode cannot prompt for/i;
const FILE_EDIT_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
  'notebook_edit'
]);
const PRESET_ERROR_RE = /\b(invalid model selection|invalid effort|has no ["']?[a-z]+["']? effort|effort isn['’]t adjustable|unknown model|model not found|model .* is not available|unsupported model)\b|--effort is not supported for model/i;
const MODEL_SLUG_RE = /^[A-Za-z0-9._:-]{2,120}$/;
const MODEL_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const PLAN_ALLOWED_PERMISSION_MODES = new Set(['plan', 'request-review']);
const AUTO_ALLOWED_PERMISSION_MODES = new Set([
  'auto',
  'sandbox-auto',
  'proceed-in-sandbox',
  'agent-decides',
  'accept-edits',
  'request-review',
  'default',
  'plan'
]);

type Spawner = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

interface CachedProbe {
  at: number;
  modelsAt: number;
  /** Timestamp of the last completed `agy usage` probe (`0` when catalog was probed with `includeUsage: false`). */
  usageAt: number;
  binaryPath: string | null;
  binaryFound: boolean;
  version: string | null;
  authenticated: boolean | null;
  models: AgyModelOption[];
  usage: AgyUsageWindow[];
  rawState: Exclude<AgyReadinessState, 'disabled'>;
  detail: string | null;
}

/** `AgyToolStep` extended with an optional retry `attempt` index (`> 0` after CLI retry). */
export type AgyTrackedToolStep = AgyToolStep & { attempt?: number };

export interface AgyAttemptSpawnedInfo {
  runId: string;
  attemptIndex: number;
  isRetry: boolean;
  retryReason?: 'auto_mode_unavailable' | 'effort_not_supported';
  model: string | null;
  /** Requested AGY effort configuration (`request.effort ?? cfg.ui.agyEffort`). */
  effort: AgyEffort;
  /** True iff `--effort` was actually passed in this spawned child's CLI argv. */
  effortArgIncluded: boolean;
  /** Effective explicit CLI effort argument passed to this child, or null when omitted. */
  cliEffort: AgyEffort | null;
  cliMode: AgyMode | 'accept-edits';
}

export interface AgyAttemptClosedInfo {
  runId: string;
  attemptIndex: number;
  spawned: boolean;
  spawnError: boolean;
  sawInit: boolean;
  sawProviderProgress: boolean;
  succeeded: boolean;
  aborted: boolean;
  timedOut: boolean;
  containmentViolation: boolean;
  willRetry: boolean;
  retryReason?: 'auto_mode_unavailable' | 'effort_not_supported';
}

export interface AgyStreamCallbacks {
  onInit?: (info: { conversationId: string | null; model: string | null; permissionMode: string | null }) => void;
  onTextDelta?: (delta: string, accumulated: string) => void;
  onToolStep?: (step: AgyTrackedToolStep) => void;
  /** Observation-only hook: local preflight rejection or synchronous spawn failure (0 OS processes spawned). */
  onPreDispatchRejected?: (info: { runId: string; reason: AgyFailureReason; model: string | null; effort: AgyEffort }) => void;
  /** Observation-only hook: confirmed OS child process spawn (local dispatch, distinct from provider acceptance). */
  onAttemptSpawned?: (info: AgyAttemptSpawnedInfo) => void;
  /** Observation-only hook: per-attempt child close / retry boundary with exact per-child progress facts. */
  onAttemptClosed?: (info: AgyAttemptClosedInfo) => void;
}

export interface AgyInternalRuntimeOptions {
  /** Strictly host-generated env vars (e.g. scoped per-run worker ticket path); never caller-supplied. */
  extraEnv?: Record<string, string>;
  /** Real-time NDJSON stream hooks for the AGY Prime session runner. */
  callbacks?: AgyStreamCallbacks;
  /** Cooperative cancellation checked across preflight and right before spawning `agy`. */
  signal?: AbortSignal;
}

interface ActiveRun {
  runId: string;
  child: ChildProcess;
  stopRequested: boolean;
  promise: Promise<AgyRunResult>;
  closed: Promise<void>;
}

let customSpawner: Spawner | null = null;
let cachedProbe: CachedProbe | null = null;
let cachedBinaryPath: { key: string; at: number; value: string | null } | null = null;
let probeInFlight: { full: boolean; includeUsage: boolean; promise: Promise<CachedProbe> } | null = null;
let probeGeneration = 0;
const activeRuns = new Map<string, ActiveRun>();
const completedRuns = new Map<string, { result: AgyRunResult; at: number }>();
const preflightRuns = new Set<string>();
const preflightStopped = new Set<string>();
const unsupportedEffortModels = new Set<string>();
/** Remember when the host OS lacks `agy --mode auto` sandbox support (e.g. Windows < 24H2 Aug 2026) so `auto` uses `--mode accept-edits --sandbox` immediately. */
let autoModeUnavailable = false;

/** Test seam so unit tests can drive real child processes without shell wrappers. */
export function setAgySpawnerForTests(spawner: Spawner | null): void {
  customSpawner = spawner;
}

export function resetAgyForTests(): void {
  customSpawner = null;
  cachedProbe = null;
  cachedBinaryPath = null;
  probeInFlight = null;
  probeGeneration += 1;
  activeRuns.clear();
  completedRuns.clear();
  preflightRuns.clear();
  preflightStopped.clear();
  unsupportedEffortModels.clear();
  autoModeUnavailable = false;
}

export function scrubAgyText(text: string, maxChars = 400): string {
  const redacted = redactSecretText(String(text ?? ''))
    .replace(/[A-Za-z]:\\Users\\[^\\\r\n\t"'`]+/gi, '<user>')
    .replace(/[A-Za-z]:\/Users\/[^/\r\n\t"'`]+/gi, '<user>')
    .replace(/(?:\/Users|\/home)\/[^/\r\n\t"'`]+/gi, '<user>')
    .replace(/\s+/g, ' ')
    .trim();
  if (redacted.length <= maxChars) return redacted;
  return redacted.slice(0, maxChars - 1) + '…';
}

function isExistingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * OS-portable discovery for the standalone official `agy` binary.
 * Resolution order: `GF_AGY_BIN` env override → platform default install folder → `PATH`.
 */
export function resolveAgyBinaryPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const rawPath = String(env.PATH ?? env.Path ?? '');
  const cacheKey = `${platform}\u0000${env.GF_AGY_BIN ?? ''}\u0000${env.LOCALAPPDATA ?? ''}\u0000${rawPath}`;
  const now = Date.now();
  if (cachedBinaryPath && cachedBinaryPath.key === cacheKey && now >= cachedBinaryPath.at && now - cachedBinaryPath.at < PROBE_TTL_MS) {
    return cachedBinaryPath.value;
  }
  const store = (value: string | null): string | null => {
    cachedBinaryPath = { key: cacheKey, at: now, value };
    return value;
  };

  const override = String(env.GF_AGY_BIN ?? '').trim();
  if (override) return store(isExistingFile(override) ? override : null);

  const candidates: string[] = [];
  if (platform === 'win32') {
    const localAppData = String(env.LOCALAPPDATA ?? '').trim() || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
    if (platform === 'darwin') candidates.push('/opt/homebrew/bin/agy');
    candidates.push('/usr/local/bin/agy');
  }

  for (const candidate of candidates) {
    if (isExistingFile(candidate)) return store(candidate);
  }

  if (!rawPath) return store(null);
  const dirs = rawPath.split(path.delimiter).map(item => item.trim()).filter(Boolean);
  const names = platform === 'win32' ? ['agy.exe', 'agy'] : ['agy'];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExistingFile(full)) return store(full);
    }
  }
  return store(null);
}

/** Parses `agy models` stdout (`<id>\t<label>` lines as printed by `agy v1.5+`). */
export function parseAgyModelsOutput(stdout: string): AgyModelOption[] {
  const seen = new Set<string>();
  const models: AgyModelOption[] = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || /^fetching\b/i.test(line)) continue;
    const parts = line.includes('\t') ? line.split('\t') : line.split(/\s{2,}/);
    const id = (parts[0] ?? '').trim();
    if (!MODEL_SLUG_RE.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const label = (parts.slice(1).join(' ').trim()) || id;
    const suffix = MODEL_EFFORT_SUFFIX_RE.exec(id)?.[1]?.toLowerCase();
    models.push({
      id,
      label,
      ...(suffix ? { efforts: [suffix] } : {})
    });
  }
  return models;
}

function classifyUsagePool(group: string): AgyQuotaPool | 'other' {
  const lower = group.toLowerCase();
  if (/\bclaude\b|\bgpt\b|\bopenai\b/.test(lower)) return 'claude';
  if (/\bgemini\b/.test(lower)) return 'gemini';
  return 'other';
}

/** Parses `agy usage` TSV output (`<group>\t<window>\t<pct>%\t<isoReset>` lines on `agy v1.5+`). */
export function parseAgyUsageOutput(stdout: string): AgyUsageWindow[] {
  const rows: AgyUsageWindow[] = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('\t')) continue;
    const parts = line.split('\t').map(part => part.trim());
    if (parts.length < 3) continue;
    const pctMatch = /^(\d{1,3})(?:\.\d+)?%$/.exec(parts[2]!);
    if (!pctMatch) continue;
    const pct = Math.max(0, Math.min(100, Number(pctMatch[1])));
    const group = scrubAgyText(parts[0]!, 80);
    const window = scrubAgyText(parts[1]!, 80);
    if (!group || !window) continue;
    const resetCandidate = (parts[3] ?? '').trim();
    const resetsAt = /^\d{4}-\d{2}-\d{2}T[0-9:.+-]+Z?$/i.test(resetCandidate) ? resetCandidate : null;
    rows.push({
      group,
      pool: classifyUsagePool(group),
      window,
      remainingPct: pct,
      resetsAt
    });
  }
  return rows;
}

export function classifyAgyFailure(text: string): AgyFailureReason {
  if (AUTH_REQUIRED_RE.test(text)) return 'auth_required';
  if (PRESET_ERROR_RE.test(text)) return 'preset_unconfirmed';
  if (PERMISSION_DENIED_RE.test(text)) return 'permission_denied';
  if (QUOTA_EXHAUSTED_RE.test(text)) return 'quota_exhausted';
  return 'transport_error';
}

function spawnChild(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  if (customSpawner) return customSpawner(command, args, options);
  return spawn(command, [...args], { ...options, shell: false });
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) {
    try { child.kill(); } catch { /* already gone */ }
    return;
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/T', '/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  const forceTimer = setTimeout(() => {
    try {
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    } catch { /* ignore */ }
  }, 1_500);
  forceTimer.unref();
}

function runQuickCli(
  binaryPath: string,
  args: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError: string | null }> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (result: { code: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError: string | null }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = spawnChild(binaryPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      finish({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: error instanceof Error ? error.message : String(error) });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);
    timer.unref();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 64_000) stdout += chunk.slice(0, 64_000 - stdout.length);
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
    });
    child.on('error', error => {
      clearTimeout(timer);
      finish({ code: null, stdout, stderr, timedOut, spawnError: error.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      finish({ code, stdout, stderr, timedOut, spawnError: null });
    });
  });
}

function projectStatus(probe: CachedProbe): AgyStatusView {
  const ui = getConfig().ui;
  const enabled = ui.agyEnabled === true;
  const configuredModel = String(ui.agyModel ?? '').trim() || null;
  const configuredEffort = normalizeAgyEffort(ui.agyEffort);
  const configuredMode = normalizeAgyMode(ui.agyMode);
  const state: AgyReadinessState = !enabled && probe.rawState === 'ready' ? 'disabled' : probe.rawState;
  const detail = !enabled && probe.rawState === 'ready'
    ? 'Installed and authenticated; enable AGY in Settings to use AGY as Prime or read-only advisor.'
    : probe.detail;
  return {
    enabled,
    state,
    binaryFound: probe.binaryFound,
    version: probe.version,
    authenticated: probe.authenticated,
    models: probe.models.map(model => ({ ...model, ...(model.efforts ? { efforts: [...model.efforts] } : {}) })),
    usage: probe.usage.map(row => ({ ...row })),
    configuredModel,
    configuredEffort,
    configuredMode,
    containment: { ...AGY_CONTAINMENT_POLICY },
    activeRuns: activeRuns.size,
    checkedAt: probe.at,
    detail
  };
}

/**
 * Inspects local `agy` binary presence, version, authentication readiness, and available models
 * without writing to `~/.gemini/antigravity-cli/settings.json`.
 * Concurrent callers share one single-flight subprocess probe; models/version stay warm for
 * `MODELS_TTL_MS` (5 min) while quota usage refreshes on `PROBE_TTL_MS` (60 s) unless `refresh: true`.
 * Passing `includeUsage: false` (used by `admitAgyTurn`) skips `agy usage` entirely and returns in
 * `< 5 ms` when the model catalog is warm.
 */
export async function probeAgyStatus(options?: { refresh?: boolean; includeUsage?: boolean }): Promise<AgyStatusView> {
  const forceRefresh = options?.refresh === true;
  const includeUsage = options?.includeUsage !== false;
  if (forceRefresh) cachedBinaryPath = null;
  const now = Date.now();
  const resolvedBin = resolveAgyBinaryPath();

  const warmCatalog = (probe: CachedProbe | null, at: number, bin: string | null): probe is CachedProbe =>
    probe !== null &&
    probe.rawState === 'ready' &&
    probe.authenticated !== false &&
    bin !== null &&
    probe.binaryPath === bin &&
    probe.models.length > 0 &&
    probe.modelsAt > 0 &&
    at - probe.modelsAt < MODELS_TTL_MS;

  if (!forceRefresh && cachedProbe) {
    if (cachedProbe.rawState !== 'ready' && cachedProbe.binaryPath === resolvedBin && now - cachedProbe.at < PROBE_TTL_MS) {
      return projectStatus(cachedProbe);
    }
    if (warmCatalog(cachedProbe, now, resolvedBin)) {
      if (!includeUsage) {
        return projectStatus(cachedProbe);
      }
      if (cachedProbe.usageAt > 0 && now - cachedProbe.usageAt < PROBE_TTL_MS) {
        return projectStatus(cachedProbe);
      }
    }
  }

  const startNow = now;
  let reusedFreshCatalog: CachedProbe | null = null;
  while (probeInFlight && (!forceRefresh || probeInFlight.full)) {
    const flight = probeInFlight;
    if (!includeUsage || flight.includeUsage) {
      return projectStatus(await flight.promise);
    }
    // Wait for the in-flight catalog-only probe so we do not duplicate `--version` / `models`,
    // then fetch `usage` if it is still needed (joining any concurrent usage flight on loop).
    const waited = await flight.promise;
    const afterWait = Date.now();
    if (
      waited.rawState !== 'ready' ||
      (!forceRefresh && waited.usageAt > 0 && afterWait - waited.usageAt < PROBE_TTL_MS)
    ) {
      return projectStatus(waited);
    }
    if (waited.models.length > 0 && waited.modelsAt >= startNow) {
      reusedFreshCatalog = waited;
    }
    if (probeInFlight === flight) break;
  }

  const gen = probeGeneration;
  const checkNow = Date.now();
  const binaryPath = resolveAgyBinaryPath();
  const commit = (probe: CachedProbe): CachedProbe => {
    if (gen === probeGeneration) {
      if (
        probe.rawState === 'ready' &&
        probe.usageAt === 0 &&
        cachedProbe &&
        cachedProbe.rawState === 'ready' &&
        cachedProbe.binaryPath === probe.binaryPath &&
        cachedProbe.usageAt > 0
      ) {
        probe = { ...probe, usage: cachedProbe.usage, usageAt: cachedProbe.usageAt };
      }
      cachedProbe = probe;
    }
    return probe;
  };
  if (!binaryPath) {
    return projectStatus(commit({
      at: checkNow,
      modelsAt: 0,
      usageAt: 0,
      binaryPath: null,
      binaryFound: false,
      version: null,
      authenticated: null,
      models: [],
      usage: [],
      rawState: 'missing_binary',
      detail: 'Antigravity CLI (agy) was not found. Install it with the official installer.'
    }));
  }

  const canReuseWaited =
    reusedFreshCatalog !== null &&
    reusedFreshCatalog.rawState === 'ready' &&
    reusedFreshCatalog.authenticated !== false &&
    reusedFreshCatalog.binaryPath === binaryPath &&
    reusedFreshCatalog.models.length > 0;
  const canReuseCatalog =
    canReuseWaited ||
    (!forceRefresh && warmCatalog(cachedProbe, checkNow, binaryPath));
  const prevCatalog = canReuseWaited ? reusedFreshCatalog : (canReuseCatalog ? cachedProbe : null);
  if (prevCatalog && !includeUsage) {
    return projectStatus(prevCatalog);
  }

  const flight: { full: boolean; includeUsage: boolean; promise: Promise<CachedProbe> } = {
    full: !prevCatalog,
    includeUsage,
    promise: (async (): Promise<CachedProbe> => {
      if (prevCatalog) {
        const usageOut = await runQuickCli(binaryPath, ['usage'], Math.min(PROBE_TIMEOUT_MS, 6_000));
        const doneAt = Date.now();
        const usage = !usageOut.spawnError && !usageOut.timedOut && usageOut.code === 0
          ? parseAgyUsageOutput(usageOut.stdout)
          : prevCatalog.usage;
        return commit({ ...prevCatalog, at: doneAt, usageAt: doneAt, usage });
      }

      const [ver, mods, usageOut] = await Promise.all([
        runQuickCli(binaryPath, ['--version']),
        runQuickCli(binaryPath, ['models']),
        includeUsage
          ? runQuickCli(binaryPath, ['usage'], Math.min(PROBE_TIMEOUT_MS, 6_000))
          : Promise.resolve(null)
      ]);
      if (ver.spawnError || ver.timedOut || ver.code !== 0) {
        const errText = scrubAgyText(ver.spawnError || ver.stderr || ver.stdout || (ver.timedOut ? 'agy --version timed out' : `exit ${ver.code}`));
        return commit({
          at: Date.now(),
          modelsAt: 0,
          usageAt: 0,
          binaryPath,
          binaryFound: true,
          version: null,
          authenticated: null,
          models: [],
          usage: [],
          rawState: 'error',
          detail: `agy --version failed: ${errText}`
        });
      }

      const versionLine = ver.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? null;
      const version = versionLine ? scrubAgyText(versionLine, 80) : null;

      const combined = `${mods.stderr}\n${mods.stdout}`;
      if (mods.spawnError || mods.timedOut || mods.code !== 0) {
        const authMissing = AUTH_REQUIRED_RE.test(combined);
        const errText = scrubAgyText(mods.spawnError || mods.stderr || mods.stdout || (mods.timedOut ? 'agy models timed out' : `exit ${mods.code}`));
        return commit({
          at: Date.now(),
          modelsAt: 0,
          usageAt: 0,
          binaryPath,
          binaryFound: true,
          version,
          authenticated: authMissing ? false : null,
          models: [],
          usage: [],
          rawState: authMissing ? 'auth_required' : 'error',
          detail: authMissing ? 'Sign in once with Antigravity App or interactive agy to authenticate.' : `agy models failed: ${errText}`
        });
      }

      const doneAt = Date.now();
      const models = parseAgyModelsOutput(mods.stdout);
      const usage = usageOut && !usageOut.spawnError && !usageOut.timedOut && usageOut.code === 0
        ? parseAgyUsageOutput(usageOut.stdout)
        : [];
      return commit({
        at: doneAt,
        modelsAt: doneAt,
        usageAt: usageOut ? doneAt : 0,
        binaryPath,
        binaryFound: true,
        version,
        authenticated: true,
        models,
        usage,
        rawState: 'ready',
        detail: null
      });
    })()
  };

  probeInFlight = flight;
  try {
    return projectStatus(await flight.promise);
  } finally {
    if (probeInFlight === flight) probeInFlight = null;
  }
}

function trimStaleCompletedRuns(now: number): void {
  for (const [id, entry] of completedRuns) {
    if (now - entry.at <= COMPLETED_FULL_TTL_MS) continue;
    const res = entry.result;
    if (res.response.length > COMPLETED_TRIM_RESPONSE_CHARS || res.toolSteps.length > 0) {
      completedRuns.set(id, {
        at: entry.at,
        result: {
          ...res,
          response: res.response.length > COMPLETED_TRIM_RESPONSE_CHARS
            ? res.response.slice(0, COMPLETED_TRIM_RESPONSE_CHARS - 1) + '…'
            : res.response,
          toolSteps: []
        }
      });
    }
  }
}

function rememberCompleted(result: AgyRunResult): void {
  const now = Date.now();
  trimStaleCompletedRuns(now);
  completedRuns.set(result.runId, { result, at: now });
  while (completedRuns.size > MAX_RETAINED_RUNS) {
    const oldest = completedRuns.keys().next().value;
    if (oldest === undefined) break;
    completedRuns.delete(oldest);
  }
}

function normalizeModelComparable(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function failedResult(
  runId: string,
  reason: AgyFailureReason,
  error: string,
  model: string | null,
  effort: AgyEffort,
  startedAt: number,
  extra?: Partial<Pick<AgyRunResult, 'conversationId' | 'response' | 'toolSteps' | 'usage' | 'confirmedPreset'>>
): AgyRunResult {
  const result: AgyRunResult = {
    runId,
    ok: false,
    status: reason === 'stopped' ? 'stopped' : 'failed',
    reason,
    conversationId: extra?.conversationId ?? null,
    requestedPreset: { model, effort },
    confirmedPreset: extra?.confirmedPreset ?? { permissionMode: null, model: null, effort },
    response: extra?.response ?? '',
    toolSteps: extra?.toolSteps ?? [],
    usage: extra?.usage ?? null,
    durationMs: Math.max(0, Date.now() - startedAt),
    error: scrubAgyText(error, 500)
  };
  rememberCompleted(result);
  return result;
}

function parseUsage(raw: unknown): AgyUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const num = (key: string): number => (typeof obj[key] === 'number' && Number.isFinite(obj[key]) ? Math.max(0, Math.floor(obj[key])) : 0);
  const inputTokens = num('input_tokens');
  const outputTokens = num('output_tokens');
  const thinkingTokens = num('thinking_tokens');
  const cacheReadTokens = num('cache_read_tokens');
  const totalTokens = num('total_tokens') || (inputTokens + outputTokens + thinkingTokens);
  return { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, totalTokens };
}

/** Validates requested model against discovered catalog and effort floor (`high` / `xhigh`). */
export function verifyAgyModelPreset(
  requestedModel: string | null,
  effort: AgyEffort,
  catalog: readonly AgyModelOption[]
): { ok: true; canonicalModel: string | null } | { ok: false; error: string } {
  if (!requestedModel) return { ok: true, canonicalModel: null };

  let canonical = requestedModel;
  if (catalog.length > 0) {
    const matched = catalog.find(entry => entry.id === requestedModel || entry.label === requestedModel);
    if (!matched) {
      return { ok: false, error: `Requested AGY model "${requestedModel}" is not present in the discovered catalog.` };
    }
    canonical = matched.id;
  }

  const suffix = MODEL_EFFORT_SUFFIX_RE.exec(canonical)?.[1]?.toLowerCase();
  if (suffix === 'low' || suffix === 'medium') {
    return { ok: false, error: `Model "${canonical}" uses "${suffix}" effort, below the required "${effort}" floor.` };
  }
  if ((suffix === 'high' || suffix === 'xhigh' || suffix === 'max') && suffix !== effort) {
    return { ok: false, error: `Model "${canonical}" pins "${suffix}" effort, which conflicts with requested "${effort}".` };
  }
  return { ok: true, canonicalModel: canonical };
}

/** Builds exact sandboxed CLI arguments for an AGY `plan` or `auto` turn.
 * Never passes `--dangerously-skip-permissions`.
 * Note: on `agy v1.5.25`, `--disable-slash-commands` neutralizes `--mode plan` (which expands the
 * system `plan` command), so leading slash commands are blocked at the host prompt boundary and
 * verified against `init.expanded_commands` instead. */
export function buildAgyArgs(options: {
  prompt: string;
  mode: AgyMode;
  cliMode?: AgyMode | 'accept-edits';
  effort: AgyEffort;
  model: string | null;
  conversationId: string | null;
  timeoutMs: number;
  omitEffort?: boolean;
}): string[] {
  const timeoutSec = Math.max(5, Math.ceil(options.timeoutMs / 1000));
  const omitEffort = options.omitEffort ?? !agyModelSupportsEffort(options.model);
  const args = [
    '--mode', options.cliMode ?? options.mode,
    '--sandbox',
    '--output-format', 'stream-json'
  ];
  if (!omitEffort) args.push('--effort', options.effort);
  args.push('--print-timeout', `${timeoutSec}s`);
  if (options.model) args.push('--model', options.model);
  if (options.conversationId) args.push('--conversation', options.conversationId);
  args.push('-p', options.prompt);
  return args;
}

/** Convenience wrapper preserving the strict read-only `plan` + `sandbox` CLI contract. */
export function buildAgyPlanArgs(options: {
  prompt: string;
  effort: AgyEffort;
  model: string | null;
  conversationId: string | null;
  timeoutMs: number;
}): string[] {
  return buildAgyArgs({ ...options, mode: 'plan' });
}

async function resolveWorkingDirectory(projectId: string | null): Promise<{ ok: true; cwd: string } | { ok: false; reason: AgyFailureReason; error: string }> {
  const cfg = getConfig();
  if (projectId) {
    const project = await getProject(projectId);
    if (!project) return { ok: false, reason: 'project_not_found', error: 'Project not found.' };
    if (project.remote) return { ok: false, reason: 'project_lock_active', error: 'Remote SSH projects are not supported by local AGY CLI.' };
    try {
      const ws = await projectWorkspace(projectId);
      return { ok: true, cwd: ws.real };
    } catch (error) {
      return { ok: false, reason: 'project_not_found', error: error instanceof Error ? error.message : 'Project folder is unavailable.' };
    }
  }

  if (cfg.ui.projectLock === true) {
    return { ok: false, reason: 'project_lock_active', error: 'Project Lock is active: select a local project before running AGY.' };
  }

  const localRoot = cfg.roots.find(root => !root.remote && isExistingDir(root.path));
  if (localRoot) return { ok: true, cwd: localRoot.path };
  return { ok: false, reason: 'project_lock_active', error: 'No approved local project or root folder is configured.' };
}

function isExistingDir(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Validates, preflights, and launches a single read-only `plan` + `sandbox` turn without blocking
 * the caller until the model finishes (so loopback Control API actions stay responsive and
 * `stopAgyTurn` is never queued behind a long-running turn).
 */
export async function admitAgyTurn(
  request: AgyRunRequest,
  runtimeOptions?: AgyInternalRuntimeOptions
): Promise<{
  runId: string;
  replayed: boolean;
  state: 'running' | 'completed' | 'stopped' | 'failed';
  result: AgyRunResult | null;
  promise: Promise<AgyRunResult>;
}> {
  const startedAt = Date.now();
  const runId = String(request.id ?? '').trim() || randomUUID();

  const existingActive = activeRuns.get(runId);
  if (existingActive) {
    return { runId, replayed: true, state: 'running', result: null, promise: existingActive.promise };
  }
  const existingDone = completedRuns.get(runId)?.result;
  if (existingDone) {
    return { runId, replayed: true, state: existingDone.status, result: existingDone, promise: Promise.resolve(existingDone) };
  }

  const emitObs = (fn: () => void): void => {
    try {
      fn();
    } catch {
      /* observation-only callback failure must never alter AGY execution */
    }
  };

  const fail = (reason: AgyFailureReason, error: string, model: string | null, effort: AgyEffort, mode?: AgyMode) => {
    if (runtimeOptions?.callbacks?.onPreDispatchRejected) {
      emitObs(() => runtimeOptions.callbacks!.onPreDispatchRejected!({ runId, reason, model, effort }));
    }
    const res = failedResult(runId, reason, error, model, effort, startedAt, mode ? { confirmedPreset: { permissionMode: null, model: null, effort, mode } } : undefined);
    return { runId, replayed: false, state: res.status, result: res, promise: Promise.resolve(res) };
  };

  const cfg = getConfig();
  const requestedModel = String(request.model ?? cfg.ui.agyModel ?? '').trim() || null;

  if (request.mode !== undefined && !isAgyMode(request.mode)) {
    return fail('preset_unconfirmed', 'AGY mode must be "auto" or "plan".', requestedModel, 'high');
  }
  // Direct API calls (`runAgyTurn` / `POST /v1/agy/runs`) default to read-only `plan` unless
  // explicitly requesting `auto`; AGY Prime sessions explicitly pass `config.ui.agyMode` (`auto`).
  const mode: AgyMode = request.mode ?? 'plan';

  if (request.effort !== undefined && !isAgyEffort(request.effort)) {
    return fail('preset_unconfirmed', 'AGY requires explicit "high" or "xhigh" reasoning effort.', requestedModel, 'high', mode);
  }
  const effort: AgyEffort = request.effort ?? normalizeAgyEffort(cfg.ui.agyEffort);

  if (cfg.ui.agyEnabled !== true) {
    return fail('disabled', 'AGY CLI adapter is disabled in Settings.', requestedModel, effort, mode);
  }
  if (mode === 'auto') {
    const caps = effectiveCapabilities(cfg);
    if (cfg.readOnly || !caps.create || !caps.edit || !caps.command) {
      return fail(
        'permission_denied',
        'AGY auto mode requires write and command permissions (disable Read-Only and enable Create, Edit, and Command in Settings, or switch AGY to Plan mode).',
        requestedModel,
        effort,
        mode
      );
    }
  }

  const prompt = String(request.prompt ?? '');
  if (!prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
    return fail('transport_error', 'Prompt must be non-empty and within the 64,000-character limit.', requestedModel, effort, mode);
  }
  if (prompt.trimStart().startsWith('/')) {
    return fail('permission_denied', 'Leading slash commands (/goal, /swarm, /boost) are blocked in GemForge AGY runs.', requestedModel, effort, mode);
  }

  const signal = runtimeOptions?.signal;
  const abortedBeforeSpawn = () => signal?.aborted === true || preflightStopped.has(runId);
  if (abortedBeforeSpawn()) {
    preflightStopped.delete(runId);
    return fail('stopped', 'Stopped by user.', requestedModel, effort, mode);
  }

  preflightRuns.add(runId);
  let cwd = '';
  let binaryPath: string | null = null;
  let canonicalModel: string | null = null;
  let canonicalModelLabel: string | null = null;
  try {
    const projectId = String(request.projectId ?? '').trim() || null;
    const cwdRes = await resolveWorkingDirectory(projectId);
    if (abortedBeforeSpawn()) return fail('stopped', 'Stopped by user.', requestedModel, effort, mode);
    if (!cwdRes.ok) {
      return fail(cwdRes.reason, cwdRes.error, requestedModel, effort, mode);
    }
    cwd = cwdRes.cwd;

    const status = await probeAgyStatus({ includeUsage: false });
    if (abortedBeforeSpawn()) return fail('stopped', 'Stopped by user.', requestedModel, effort, mode);
    binaryPath = cachedProbe?.binaryPath ?? resolveAgyBinaryPath();
    if (!status.binaryFound || !binaryPath) {
      return fail('missing_binary', status.detail ?? 'Antigravity CLI (agy) is not installed.', requestedModel, effort, mode);
    }
    if (status.state === 'auth_required' || status.authenticated === false) {
      return fail('auth_required', status.detail ?? 'Antigravity CLI authentication is required.', requestedModel, effort, mode);
    }
    if (status.state === 'error') {
      return fail('transport_error', status.detail ?? 'Antigravity CLI preflight failed.', requestedModel, effort, mode);
    }

    const presetCheck = verifyAgyModelPreset(requestedModel, effort, status.models);
    if (!presetCheck.ok) {
      return fail('preset_unconfirmed', presetCheck.error, requestedModel, effort, mode);
    }
    canonicalModel = presetCheck.canonicalModel;
    if (canonicalModel) {
      canonicalModelLabel = status.models.find(m => m.id === canonicalModel)?.label ?? null;
    }
    if (abortedBeforeSpawn()) return fail('stopped', 'Stopped by user.', canonicalModel, effort, mode);
  } finally {
    preflightRuns.delete(runId);
    preflightStopped.delete(runId);
  }

  const presetCheck = { canonicalModel };
  const cwdRes = { cwd };

  const timeoutMs = typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs)
    ? Math.min(MAX_RUN_TIMEOUT_MS, Math.max(MIN_RUN_TIMEOUT_MS, Math.floor(request.timeoutMs)))
    : DEFAULT_RUN_TIMEOUT_MS;
  const conversationIdArg = String(request.conversationId ?? '').trim() || null;
  const canonicalKey = presetCheck.canonicalModel?.toLowerCase() ?? null;
  const initialOmitEffort =
    !agyModelSupportsEffort(presetCheck.canonicalModel) ||
    (canonicalKey !== null && unsupportedEffortModels.has(canonicalKey));
  const initialCliMode: AgyMode | 'accept-edits' = mode === 'auto' && autoModeUnavailable ? 'accept-edits' : mode;
  const argsFor = (
    omitEffort: boolean,
    cliMode: AgyMode | 'accept-edits',
    convOverride: string | null = conversationIdArg
  ) => buildAgyArgs({
    prompt,
    mode,
    cliMode,
    effort,
    model: presetCheck.canonicalModel,
    conversationId: convOverride,
    timeoutMs,
    omitEffort
  });
  const args = argsFor(initialOmitEffort, initialCliMode);

  logInfo(`agy: starting ${mode} run ${runId} (cliMode=${initialCliMode}, model=${presetCheck.canonicalModel ?? 'default'}, effort=${initialOmitEffort ? 'auto' : effort})`);

  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });

  const childEnv = runtimeOptions?.extraEnv
    ? { ...process.env, ...runtimeOptions.extraEnv }
    : undefined;
  let child: ChildProcess;
  try {
    child = spawnChild(binaryPath, args, {
      cwd: cwdRes.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(childEnv ? { env: childEnv } : {})
    });
  } catch (error) {
    resolveClosed();
    return fail(
      'transport_error',
      `Failed to spawn agy: ${error instanceof Error ? error.message : String(error)}`,
      presetCheck.canonicalModel,
      effort,
      mode
    );
  }

  const entry: ActiveRun = {
    runId,
    child,
    stopRequested: false,
    closed,
    promise: Promise.resolve(null as unknown as AgyRunResult)
  };

  entry.promise = new Promise<AgyRunResult>(resolve => {
    let stdoutBuf = '';
    let stderr = '';
    let timedOut = false;
    let spawnError: string | null = null;
    let observedConversationId: string | null = conversationIdArg;
    let currentConvIdArg: string | null = conversationIdArg;
    let confirmedPermissionMode: string | null = null;
    let confirmedModel: string | null = presetCheck.canonicalModel;
    let containmentViolation: string | null = null;
    let streamedResponse = '';
    let finalResponse: string | null = null;
    let terminalStatus: string | null = null;
    let terminalError: string | null = null;
    let deniedActions: string[] = [];
    let sawAutoModeUnavailable = false;
    let sawInitBeforeAutoFallback = false;
    let attempt = 0;
    let currentOmitEffort = initialOmitEffort;
    let currentCliMode: AgyMode | 'accept-edits' = initialCliMode;
    let retriedWithoutEffort = initialOmitEffort;
    let retriedWithAcceptEdits = mode !== 'auto' || initialCliMode === 'accept-edits';
    let restartingForAcceptEdits = false;
    let usage: AgyUsage | null = null;
    const toolSteps = new Map<number, AgyTrackedToolStep>();
    const suppressAutoCallbacks = (): boolean =>
      restartingForAcceptEdits ||
      (sawAutoModeUnavailable &&
        mode === 'auto' &&
        !retriedWithAcceptEdits &&
        !sawInitBeforeAutoFallback &&
        toolSteps.size === 0 &&
        streamedResponse.length === 0);

    const handleJsonLine = (
      rawLine: string,
      attemptObs: { sawInit: boolean; sawProviderProgress: boolean }
    ): void => {
      const trimmed = rawLine.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof parsed.conversation_id === 'string' && parsed.conversation_id) {
        observedConversationId = parsed.conversation_id;
      }

      const eventType = parsed.event;
      if (eventType === 'init' && parsed.init && typeof parsed.init === 'object') {
        attemptObs.sawInit = true;
        const init = parsed.init as Record<string, unknown>;
        if (typeof init.permission_mode === 'string') {
          const pm = init.permission_mode.trim();
          confirmedPermissionMode = pm;
          const allowedModes = mode === 'plan' ? PLAN_ALLOWED_PERMISSION_MODES : AUTO_ALLOWED_PERMISSION_MODES;
          if (pm === 'always-proceed' || !allowedModes.has(pm)) {
            containmentViolation = `AGY reported disallowed permission_mode="${pm}" for ${mode} mode; aborted to preserve sandbox containment.`;
            killProcessTree(entry.child);
          }
        }
        if (!containmentViolation && Array.isArray(init.expanded_commands)) {
          const disallowed = init.expanded_commands
            .map(item => (item && typeof item === 'object' ? String((item as Record<string, unknown>).name ?? '').trim() : ''))
            .filter(name => name && (mode === 'plan' ? name !== 'plan' : true));
          if (disallowed.length > 0) {
            containmentViolation = `AGY expanded disallowed slash command(s) (${disallowed.join(', ')}); aborted to preserve ${mode} containment.`;
            killProcessTree(entry.child);
          }
        }
        if (typeof init.model === 'string' && init.model.trim()) {
          const reportedModel = init.model.trim();
          confirmedModel = reportedModel;
          if (conversationIdArg && presetCheck.canonicalModel) {
            const normReported = normalizeModelComparable(reportedModel);
            const normExpected = normalizeModelComparable(presetCheck.canonicalModel);
            const normLabel = canonicalModelLabel ? normalizeModelComparable(canonicalModelLabel) : null;
            if (normReported && normReported !== normExpected && normReported !== normLabel) {
              logWarn(`agy: resumed conversation ${conversationIdArg} reported model "${scrubAgyText(reportedModel, 80)}" instead of requested "${presetCheck.canonicalModel}"`);
            }
          }
        }
        if (!containmentViolation && !suppressAutoCallbacks()) {
          sawInitBeforeAutoFallback = true;
          if (runtimeOptions?.callbacks?.onInit) {
            try {
              runtimeOptions.callbacks.onInit({
                conversationId: observedConversationId,
                model: confirmedModel,
                permissionMode: confirmedPermissionMode
              });
            } catch { /* never break stream parser */ }
          }
        }
        return;
      }

      if (eventType === 'step_update' && parsed.step_update && typeof parsed.step_update === 'object') {
        const step = parsed.step_update as Record<string, unknown>;
        if (typeof step.conversation_id === 'string' && step.conversation_id) {
          observedConversationId = step.conversation_id;
        }
        if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
          if (step.text_delta.length > 0) {
            attemptObs.sawProviderProgress = true;
          }
          if (streamedResponse.length < MAX_RESPONSE_CHARS) {
            const slice = step.text_delta.slice(0, MAX_RESPONSE_CHARS - streamedResponse.length);
            streamedResponse += slice;
            if (slice && !suppressAutoCallbacks() && runtimeOptions?.callbacks?.onTextDelta) {
              try {
                runtimeOptions.callbacks.onTextDelta(slice, streamedResponse);
              } catch { /* never break stream parser */ }
            }
          }
        } else if (step.step_type === 'tool') {
          attemptObs.sawProviderProgress = true;
          const stepIndex = typeof step.step_index === 'number' ? step.step_index : toolSteps.size;
          if (!toolSteps.has(stepIndex) && toolSteps.size >= MAX_TOOL_STEPS) return;
          const toolInfo = step.tool_info && typeof step.tool_info === 'object' ? (step.tool_info as Record<string, unknown>) : null;
          const name = typeof step.tool_name === 'string' ? step.tool_name : (typeof toolInfo?.name === 'string' ? toolInfo.name : 'tool');
          const rawState = typeof step.state === 'string' ? step.state.toUpperCase() : '';
          const failedState = rawState === 'ERROR' || rawState === 'FAILED' || rawState === 'CANCELLED';
          const state = rawState === 'DONE' || failedState ? 'DONE' : 'ACTIVE';
          const durationSeconds = typeof step.duration_seconds === 'number' && Number.isFinite(step.duration_seconds) ? step.duration_seconds : null;
          const hasError = Boolean(toolInfo?.error) || failedState;
          const rawParams = toolInfo?.parameters && typeof toolInfo.parameters === 'object'
            ? (toolInfo.parameters as Record<string, unknown>)
            : (toolInfo?.args && typeof toolInfo.args === 'object' ? (toolInfo.args as Record<string, unknown>) : toolInfo);
          let detail: string | undefined;
          if (rawParams) {
            for (const key of ['Path', 'path', 'TargetFile', 'file', 'file_path', 'CommandLine', 'command', 'Query', 'query', 'Pattern', 'pattern', 'Url', 'url']) {
              const candidate = rawParams[key];
              if (typeof candidate === 'string' && candidate.trim()) {
                detail = scrubAgyText(candidate, 160);
                break;
              }
            }
          }
          const recordedStep: AgyTrackedToolStep = {
            stepIndex,
            name,
            state,
            durationSeconds,
            hasError,
            ...(detail ? { detail } : {}),
            ...(attempt > 0 ? { attempt } : {})
          };
          toolSteps.set(stepIndex, recordedStep);
          if (!suppressAutoCallbacks() && runtimeOptions?.callbacks?.onToolStep) {
            try {
              runtimeOptions.callbacks.onToolStep(recordedStep);
            } catch { /* never break stream parser */ }
          }
        }
        return;
      }

      if (eventType === 'result' && parsed.result && typeof parsed.result === 'object') {
        const res = parsed.result as Record<string, unknown>;
        if (typeof res.conversation_id === 'string' && res.conversation_id) {
          observedConversationId = res.conversation_id;
        }
        if (typeof res.status === 'string') terminalStatus = res.status;
        if (typeof res.response === 'string') finalResponse = res.response.slice(0, MAX_RESPONSE_CHARS);
        if (
          terminalStatus === 'SUCCESS' ||
          (typeof res.response === 'string' && res.response.trim().length > 0)
        ) {
          attemptObs.sawProviderProgress = true;
        }
        if (typeof res.error === 'string' && res.error) terminalError = res.error;
        if (Array.isArray(res.denied_actions)) {
          deniedActions = res.denied_actions
            .map(item => {
              if (typeof item === 'string') return item.trim();
              if (item && typeof item === 'object') {
                const obj = item as Record<string, unknown>;
                const name = obj.tool ?? obj.tool_name ?? obj.action ?? obj.name;
                return typeof name === 'string' ? name.trim() : '';
              }
              return '';
            })
            .filter(Boolean)
            .slice(0, 16);
        }
        const parsedUsage = parseUsage(res.usage);
        if (parsedUsage) usage = parsedUsage;
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      logWarn(`agy: run ${runId} timed out after ${timeoutMs}ms; terminating child`);
      killProcessTree(entry.child);
    }, timeoutMs);
    timer.unref();

    const onSignalAbort = () => {
      if (entry.stopRequested) return;
      entry.stopRequested = true;
      killProcessTree(entry.child);
    };
    signal?.addEventListener('abort', onSignalAbort, { once: true });

    const wireChild = (
      proc: ChildProcess,
      procAttemptIndex: number,
      procOmitEffort: boolean,
      procCliMode: AgyMode | 'accept-edits',
      procRetryReason?: 'auto_mode_unavailable' | 'effort_not_supported'
    ): void => {
      let procSpawned = false;
      let procSpawnError = false;
      let procClosedEmitted = false;
      const attemptObs = { sawInit: false, sawProviderProgress: false };
      const procEffortArgIncluded = !procOmitEffort;
      const procCliEffort: AgyEffort | null = procOmitEffort ? null : effort;
      const markProcSpawned = (): void => {
        if (proc !== entry.child || procSpawned || procSpawnError) return;
        procSpawned = true;
        if (runtimeOptions?.callbacks?.onAttemptSpawned) {
          emitObs(() =>
            runtimeOptions.callbacks!.onAttemptSpawned!({
              runId,
              attemptIndex: procAttemptIndex,
              isRetry: procAttemptIndex > 0,
              ...(procRetryReason ? { retryReason: procRetryReason } : {}),
              model: presetCheck.canonicalModel,
              effort,
              effortArgIncluded: procEffortArgIncluded,
              cliEffort: procCliEffort,
              cliMode: procCliMode
            })
          );
        }
      };
      const emitProcClosed = (
        succeededFlag: boolean,
        willRetry: boolean,
        nextRetryReason?: 'auto_mode_unavailable' | 'effort_not_supported'
      ): void => {
        if (procClosedEmitted) return;
        procClosedEmitted = true;
        if (runtimeOptions?.callbacks?.onAttemptClosed) {
          emitObs(() =>
            runtimeOptions.callbacks!.onAttemptClosed!({
              runId,
              attemptIndex: procAttemptIndex,
              spawned: procSpawned,
              spawnError: procSpawnError,
              sawInit: attemptObs.sawInit,
              sawProviderProgress: attemptObs.sawProviderProgress,
              succeeded: succeededFlag,
              aborted: entry.stopRequested,
              timedOut,
              containmentViolation: Boolean(containmentViolation),
              willRetry,
              ...(nextRetryReason ? { retryReason: nextRetryReason } : {})
            })
          );
        }
      };

      proc.on('spawn', () => {
        markProcSpawned();
      });
      proc.stdout?.setEncoding('utf8');
      proc.stderr?.setEncoding('utf8');
      proc.stdout?.on('data', (chunk: string) => {
        if (proc !== entry.child || restartingForAcceptEdits) return;
        markProcSpawned();
        stdoutBuf += chunk;
        let idx = stdoutBuf.indexOf('\n');
        while (idx >= 0) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          handleJsonLine(line, attemptObs);
          idx = stdoutBuf.indexOf('\n');
        }
        if (stdoutBuf.length > MAX_RESPONSE_CHARS * 2) {
          stdoutBuf = stdoutBuf.slice(-MAX_RESPONSE_CHARS);
        }
      });
      proc.stderr?.on('data', (chunk: string) => {
        if (proc !== entry.child) return;
        markProcSpawned();
        if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
        if (mode === 'auto' && !sawAutoModeUnavailable && AUTO_MODE_UNAVAILABLE_RE.test(stderr)) {
          sawAutoModeUnavailable = true;
          autoModeUnavailable = true;
          if (
            currentCliMode === 'auto' &&
            !retriedWithAcceptEdits &&
            !restartingForAcceptEdits &&
            !containmentViolation &&
            !entry.stopRequested &&
            !timedOut &&
            confirmedPermissionMode === null &&
            toolSteps.size === 0 &&
            streamedResponse.length === 0
          ) {
            restartingForAcceptEdits = true;
            killProcessTree(proc);
          }
        }
      });
      proc.on('error', error => {
        if (proc !== entry.child) return;
        if (!procSpawned) procSpawnError = true;
        spawnError = error.message;
      });
      proc.on('close', code => {
        if (proc !== entry.child) return;
        if (!procSpawnError && !procSpawned && typeof proc.pid === 'number' && proc.pid > 0) {
          markProcSpawned();
        }
        if (!restartingForAcceptEdits && stdoutBuf.trim()) handleJsonLine(stdoutBuf, attemptObs);
        if (mode === 'auto' && AUTO_MODE_UNAVAILABLE_RE.test(stderr)) {
          sawAutoModeUnavailable = true;
          autoModeUnavailable = true;
        }
        const steps = [...toolSteps.values()].sort((a, b) => a.stepIndex - b.stepIndex);
        const textOut = redactSecretText((finalResponse ?? streamedResponse).trim());
        const diag = `${spawnError ?? ''}\n${terminalError ?? ''}\n${stderr}`;
        const succeeded = !spawnError && code === 0 && (terminalStatus === 'SUCCESS' || (terminalStatus === null && textOut.length > 0));
        const hasMutatingSuccess = steps.some(
          s => !s.hasError && (FILE_EDIT_TOOLS.has(s.name) || s.name === 'run_command')
        );
        const headlessDenied = deniedActions.length > 0 || HEADLESS_TOOL_DENIED_RE.test(stderr);

        // Zero-side-effect fallback when the host OS lacks `agy --mode auto` sandboxing
        // (e.g. Windows builds before Win 11 24H2 Aug 2026): switch to `--mode accept-edits --sandbox`
        // (never `--dangerously-skip-permissions`) so workspace file edits work instead of silently denying.
        if (
          !retriedWithAcceptEdits &&
          !containmentViolation &&
          !entry.stopRequested &&
          !timedOut &&
          mode === 'auto' &&
          sawAutoModeUnavailable &&
          (restartingForAcceptEdits || (succeeded && textOut.length === 0 && headlessDenied && !hasMutatingSuccess))
        ) {
          emitProcClosed(false, true, 'auto_mode_unavailable');
          retriedWithAcceptEdits = true;
          restartingForAcceptEdits = false;
          attempt += 1;
          currentCliMode = 'accept-edits';
          const retryConvId = conversationIdArg ?? (sawInitBeforeAutoFallback ? observedConversationId : null);
          currentConvIdArg = retryConvId;
          sawInitBeforeAutoFallback = false;
          stdoutBuf = '';
          stderr = '';
          spawnError = null;
          observedConversationId = retryConvId;
          confirmedPermissionMode = null;
          confirmedModel = presetCheck.canonicalModel;
          streamedResponse = '';
          finalResponse = null;
          terminalStatus = null;
          terminalError = null;
          deniedActions = [];
          usage = null;
          toolSteps.clear();
          logInfo(`agy: --mode auto unavailable on this OS build; retrying run ${runId} with --mode accept-edits --sandbox`);
          try {
            const retryOmitEffort = currentOmitEffort;
            const retryCliMode = currentCliMode;
            const retryProc = spawnChild(binaryPath!, argsFor(retryOmitEffort, retryCliMode, retryConvId), {
              cwd: cwdRes.cwd,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
              ...(childEnv ? { env: childEnv } : {})
            });
            entry.child = retryProc;
            wireChild(retryProc, attempt, retryOmitEffort, retryCliMode, 'auto_mode_unavailable');
            return;
          } catch (error) {
            spawnError = error instanceof Error ? error.message : String(error);
          }
        }
        restartingForAcceptEdits = false;

        // Zero-side-effect fallback for future fixed-effort models without an explicit effort suffix:
        // if `agy` rejects `--effort` during flag validation before producing any output/tools/init,
        // cache the model id and retry once without `--effort`.
        if (
          !succeeded &&
          !retriedWithoutEffort &&
          !containmentViolation &&
          !entry.stopRequested &&
          !timedOut &&
          !agyModelRequiredEffort(presetCheck.canonicalModel) &&
          confirmedPermissionMode === null &&
          steps.length === 0 &&
          textOut.length === 0 &&
          EFFORT_NOT_SUPPORTED_RE.test(diag)
        ) {
          emitProcClosed(false, true, 'effort_not_supported');
          retriedWithoutEffort = true;
          attempt += 1;
          currentOmitEffort = true;
          sawInitBeforeAutoFallback = false;
          observedConversationId = currentConvIdArg;
          if (canonicalKey !== null) {
            if (unsupportedEffortModels.size >= MAX_RETAINED_RUNS) {
              const oldest = unsupportedEffortModels.values().next().value;
              if (oldest !== undefined) unsupportedEffortModels.delete(oldest);
            }
            unsupportedEffortModels.add(canonicalKey);
          }
          stdoutBuf = '';
          stderr = '';
          spawnError = null;
          terminalStatus = null;
          terminalError = null;
          deniedActions = [];
          logInfo(`agy: model ${presetCheck.canonicalModel ?? 'default'} rejected --effort; retrying run ${runId} without --effort`);
          try {
            const retryOmitEffort = currentOmitEffort;
            const retryCliMode = currentCliMode;
            const retryProc = spawnChild(binaryPath!, argsFor(retryOmitEffort, retryCliMode, currentConvIdArg), {
              cwd: cwdRes.cwd,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
              ...(childEnv ? { env: childEnv } : {})
            });
            entry.child = retryProc;
            wireChild(retryProc, attempt, retryOmitEffort, retryCliMode, 'effort_not_supported');
            return;
          } catch (error) {
            spawnError = error instanceof Error ? error.message : String(error);
          }
        }

        emitProcClosed(succeeded, false);

        clearTimeout(timer);
        signal?.removeEventListener('abort', onSignalAbort);
        activeRuns.delete(runId);
        resolveClosed();

        const confirmedPreset = {
          permissionMode: confirmedPermissionMode,
          model: confirmedModel,
          effort,
          ...(request.mode !== undefined ? { mode } : {})
        };

        if (containmentViolation) {
          resolve(failedResult(
            runId,
            'permission_denied',
            containmentViolation,
            presetCheck.canonicalModel,
            effort,
            startedAt,
            { conversationId: observedConversationId, toolSteps: steps, usage, confirmedPreset }
          ));
          return;
        }

        if (entry.stopRequested) {
          logInfo(`agy: run ${runId} stopped cleanly`);
          resolve(failedResult(
            runId,
            'stopped',
            'Stopped by user.',
            presetCheck.canonicalModel,
            effort,
            startedAt,
            { conversationId: observedConversationId, response: textOut, toolSteps: steps, usage, confirmedPreset }
          ));
          return;
        }

        if (timedOut) {
          resolve(failedResult(
            runId,
            'timeout',
            `AGY run timed out after ${timeoutMs}ms.`,
            presetCheck.canonicalModel,
            effort,
            startedAt,
            { conversationId: observedConversationId, response: textOut, toolSteps: steps, usage, confirmedPreset }
          ));
          return;
        }

        if (!succeeded) {
          const reason = classifyAgyFailure(diag);
          const detail = spawnError || terminalError || stderr || (terminalStatus ? `AGY finished with status ${terminalStatus}` : `AGY exited with code ${code}`);
          logWarn(`agy: run ${runId} failed (${reason}): ${scrubAgyText(detail, 200)}`);
          resolve(failedResult(
            runId,
            reason,
            detail,
            presetCheck.canonicalModel,
            effort,
            startedAt,
            { conversationId: observedConversationId, response: textOut, toolSteps: steps, usage, confirmedPreset }
          ));
          return;
        }

        if (textOut.length === 0 && headlessDenied) {
          const deniedList = [...new Set(
            deniedActions.length > 0 ? deniedActions : steps.filter(s => s.hasError).map(s => s.name)
          )];
          const summary = deniedList.length > 0
            ? `AGY headless turn produced no reply because tool permission was auto-denied (${deniedList.join(', ')}).`
            : 'AGY headless turn produced no reply because a tool permission was auto-denied.';
          const hint = currentCliMode === 'accept-edits' || autoModeUnavailable
            ? ' Windows --mode auto sandbox is unavailable on this OS build (using --mode accept-edits for workspace file edits). For shell commands, configure permissions.allow in AGY settings or rotate Prime to Gemini Web / ChatGPT Web.'
            : ' Configure permissions.allow in AGY settings or rotate Prime to Gemini Web / ChatGPT Web.';
          logWarn(`agy: run ${runId} ended empty after headless permission denial (${deniedList.join(', ') || 'unknown'})`);
          resolve(failedResult(
            runId,
            'permission_denied',
            `${summary}${hint}`,
            presetCheck.canonicalModel,
            effort,
            startedAt,
            { conversationId: observedConversationId, toolSteps: steps, usage, confirmedPreset }
          ));
          return;
        }

        const okResult: AgyRunResult = {
          runId,
          ok: true,
          status: 'completed',
          reason: null,
          conversationId: observedConversationId,
          requestedPreset: { model: presetCheck.canonicalModel, effort },
          confirmedPreset,
          response: textOut,
          toolSteps: steps,
          usage,
          durationMs: Math.max(0, Date.now() - startedAt),
          error: null
        };
        rememberCompleted(okResult);
        logInfo(`agy: run ${runId} completed in ${okResult.durationMs}ms (tools=${steps.length})`);
        resolve(okResult);
      });
    };
    wireChild(child, 0, initialOmitEffort, initialCliMode);
  });

  activeRuns.set(runId, entry);
  if (signal?.aborted) {
    entry.stopRequested = true;
    killProcessTree(child);
  }
  return { runId, replayed: false, state: 'running', result: null, promise: entry.promise };
}

/**
 * Executes a single read-only `plan` + `sandbox` turn through `agy -p --output-format stream-json`
 * and awaits completion. Never modifies global AGY configuration.
 */
export async function runAgyTurn(request: AgyRunRequest): Promise<AgyRunResult> {
  const admitted = await admitAgyTurn(request);
  return admitted.promise;
}

/** Stops a single active AGY child process spawned by this app and awaits confirmed exit. */
export async function stopAgyTurn(runId: string): Promise<AgyStopResult> {
  const id = String(runId ?? '').trim();
  const active = activeRuns.get(id);
  if (active) {
    active.stopRequested = true;
    killProcessTree(active.child);
    await Promise.race([active.closed, new Promise<void>(resolve => setTimeout(resolve, STOP_WAIT_MS))]);
    const done = completedRuns.get(id)?.result;
    return {
      runId: id,
      found: true,
      stopped: done ? done.status === 'stopped' : !activeRuns.has(id),
      status: done?.status ?? 'stopped'
    };
  }
  if (preflightRuns.has(id)) {
    preflightStopped.add(id);
    return { runId: id, found: true, stopped: true, status: 'stopped' };
  }
  const finished = completedRuns.get(id)?.result;
  if (finished) {
    return { runId: id, found: true, stopped: finished.status === 'stopped', status: finished.status };
  }
  return { runId: id, found: false, stopped: false, status: 'not_found' };
}

/** Returns the last cached AGY status projection without spawning a CLI probe. */
export function getCachedAgyStatus(): AgyStatusView | null {
  return cachedProbe ? projectStatus(cachedProbe) : null;
}

/** Called during Electron `will-quit` Phase 2 process cleanup; never touches unrelated processes. */
export async function terminateAllAgyRuns(): Promise<void> {
  for (const id of preflightRuns) preflightStopped.add(id);
  if (activeRuns.size === 0) return;
  const ids = [...activeRuns.keys()];
  await Promise.allSettled(ids.map(id => stopAgyTurn(id)));
}
