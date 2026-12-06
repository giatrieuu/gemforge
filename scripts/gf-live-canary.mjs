/**
 * GemForge Self-Driving Live Canary Runner (`T0, T1, T2, T3b, T5b, T5c, T7`).
 *
 * Drives a packaged GemForge candidate strictly through its authenticated loopback Control API
 * (`127.0.0.1` per-launch bearer token in `%APPDATA%/gemforge/control-api/`) and delegates
 * artifact/process/shutdown/durability proof to `verify-candidate-t7.mjs`.
 *
 * SAFETY & ISOLATION INVARIANTS:
 * - Zero npm dependencies; Node built-ins only.
 * - Never touches Chat On Steroids paths, processes, Chrome profiles, or ports (8765/18765/38765).
 * - Never reads `secrets.bin`, `browser-proof.json`, `connector-proof.json`, or browser cookies.
 * - Reads `control-api/token` strictly in memory for `Authorization: Bearer` headers; never prints
 *   or writes the token to stdout, stderr, or any receipt file.
 * - Never kills `chrome.exe`, `Chat On Steroids.exe`, or force-kills `GemForge.exe` (uses graceful
 *   `POST /v1/app/quit`).
 * - Never bypasses CAPTCHA, anti-bot, login walls, or ChatGPT tool approval cards; fails closed
 *   with explicit `BLOCKED_*` verdict codes.
 * - Enforces a durable cumulative send-budget ledger BEFORE every provider send (`gemini` counts
 *   both `POST /v1/inputs` and Gemini `POST /v1/sessions/{id}/compact`).
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SELF_PATH), '..');

const DEFAULT_PROBE_REL = 'outputs/gf-t0-t7-live-20261204/verify-candidate-t7.mjs';
const DEFAULT_FIXTURES_MANIFEST_REL = 'outputs/gf-t0-t7-live-20261204/fixtures/fixtures-manifest.json';
const DEFAULT_OUT_DIR_REL = 'outputs/gf-live-canary-20261206';
const ALL_STEPS = Object.freeze(['T0', 'T1', 'T2', 'T3b', 'T5b', 'T5a', 'T5c', 'T7']);

const GF_ALL_PORTS = Object.freeze([
  28765, 28766, 28767, 28768, 28769,
  29765, 29766, 29767, 29768, 29769,
  39765, 39766, 39767, 39768, 39769
]);

const APPROVAL_WAITING_FRAGMENT = 'ChatGPT is waiting for you to allow or deny a tool call';

const AUTH_OR_CAPTCHA_RE = /\b(captcha|turnstile|verify you are human|cloudflare|sign in|log in|logged out|session expired|authentication required|re-authenticate|unusual traffic)\b/i;
const QUOTA_RE = /\b(quota|rate limit|too many requests|usage limit|reached your limit|limit reached|try again later|reset at)\b/i;

function defaultAppDataDir() {
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'gemforge');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'gemforge');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'gemforge');
}

function nowIso() {
  return new Date().toISOString();
}

function fileTag() {
  const stamp = nowIso().replace(/[:.]/g, '-').slice(0, 19) + 'Z';
  const rand = crypto.randomBytes(3).toString('hex');
  return `${stamp}-${rand}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function parseIntFlag(flag, raw, min, max) {
  if (!/^\d+$/.test(raw)) throw new Error(`INVALID_INT:${flag}:${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`OUT_OF_RANGE:${flag}:${raw} (${min}..${max})`);
  }
  return value;
}

function parseStepCsv(flag, raw) {
  const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) throw new Error(`EMPTY_STEP_LIST:${flag}`);
  const set = new Set();
  for (const item of items) {
    const matched = ALL_STEPS.find((s) => s.toLowerCase() === item.toLowerCase());
    if (!matched) throw new Error(`UNKNOWN_STEP:${flag}:${item} (allowed: ${ALL_STEPS.join(',')})`);
    set.add(matched);
  }
  return set;
}

export function parseCliArgs(argv) {
  const opts = {
    candidate: null,
    receipt: null,
    isolatedBuild: null,
    sourceExtension: path.join(REPO_ROOT, 'extension'),
    probe: path.join(REPO_ROOT, DEFAULT_PROBE_REL),
    fixturesManifest: path.join(REPO_ROOT, DEFAULT_FIXTURES_MANIFEST_REL),
    outDir: path.join(REPO_ROOT, DEFAULT_OUT_DIR_REL),
    ledger: null,
    appDataDir: defaultAppDataDir(),
    maxGeminiSends: 12,
    maxGptSends: 1,
    geminiModel: 'neon',
    geminiEffort: 'high',
    gptModel: 'gpt-6-2',
    gptEffort: 'xhigh',
    withGeminiWorker: false,
    withGptWorker: false,
    enableControlApi: false,
    restoreConfigFlags: false,
    dryRun: false,
    only: null,
    skip: new Set(),
    reuseSession: null,
    turnTimeoutMs: 300_000,
    workerTimeoutMs: 300_000,
    bootTimeoutMs: 50_000,
    quitTimeoutMs: 35_000
  };

  const seen = new Set();
  const take = (flag, i) => {
    if (seen.has(flag)) throw new Error(`DUPLICATE_FLAG:${flag}`);
    seen.add(flag);
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
      throw new Error(`MISSING_VALUE:${flag}`);
    }
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--candidate') { opts.candidate = path.resolve(REPO_ROOT, take(arg, i)); i += 1; }
    else if (arg === '--receipt') { opts.receipt = path.resolve(REPO_ROOT, take(arg, i)); i += 1; }
    else if (arg === '--isolated-build') { opts.isolatedBuild = path.resolve(REPO_ROOT, take(arg, i)); i += 1; }
    else if (arg === '--source-extension') { opts.sourceExtension = path.resolve(REPO_ROOT, take(arg, i)); i += 1; }
    else if (arg === '--probe') { opts.probe = path.resolve(REPO_ROOT, take(arg, i)); i += 1; }
    else if (arg === '--fixtures-manifest') { opts.fixturesManifest = path.resolve(REPO_ROOT, take(arg, i)); i += 1; }
    else if (arg === '--out-dir') { opts.outDir = path.resolve(REPO_ROOT, take(arg, i)); i += 1; }
    else if (arg === '--ledger') { opts.ledger = path.resolve(REPO_ROOT, take(arg, i)); i += 1; }
    else if (arg === '--app-data-dir') { opts.appDataDir = path.resolve(take(arg, i)); i += 1; }
    else if (arg === '--max-gemini-sends') { opts.maxGeminiSends = parseIntFlag(arg, take(arg, i), 0, 12); i += 1; }
    else if (arg === '--max-gpt-sends') { opts.maxGptSends = parseIntFlag(arg, take(arg, i), 0, 4); i += 1; }
    else if (arg === '--gemini-model') { opts.geminiModel = take(arg, i).trim(); i += 1; }
    else if (arg === '--gemini-effort') { opts.geminiEffort = take(arg, i).trim(); i += 1; }
    else if (arg === '--gpt-model') { opts.gptModel = take(arg, i).trim(); i += 1; }
    else if (arg === '--gpt-effort') { opts.gptEffort = take(arg, i).trim(); i += 1; }
    else if (arg === '--reuse-session') { opts.reuseSession = take(arg, i).trim(); i += 1; }
    else if (arg === '--turn-timeout-ms') { opts.turnTimeoutMs = parseIntFlag(arg, take(arg, i), 5_000, 600_000); i += 1; }
    else if (arg === '--worker-timeout-ms') { opts.workerTimeoutMs = parseIntFlag(arg, take(arg, i), 10_000, 600_000); i += 1; }
    else if (arg === '--boot-timeout-ms') { opts.bootTimeoutMs = parseIntFlag(arg, take(arg, i), 5_000, 180_000); i += 1; }
    else if (arg === '--quit-timeout-ms') { opts.quitTimeoutMs = parseIntFlag(arg, take(arg, i), 5_000, 120_000); i += 1; }
    else if (arg === '--only') { opts.only = parseStepCsv(arg, take(arg, i)); i += 1; }
    else if (arg === '--skip') { opts.skip = parseStepCsv(arg, take(arg, i)); i += 1; }
    else if (arg === '--with-gemini-worker') { opts.withGeminiWorker = true; }
    else if (arg === '--with-gpt-worker') { opts.withGptWorker = true; }
    else if (arg === '--enable-control-api') { opts.enableControlApi = true; }
    else if (arg === '--restore-config-flags') { opts.restoreConfigFlags = true; }
    else if (arg === '--dry-run') { opts.dryRun = true; }
    else { throw new Error(`UNKNOWN_FLAG:${arg}`); }
  }

  if (!opts.candidate) throw new Error('REQUIRED_FLAG_MISSING:--candidate <unpacked-dir>');
  if (!opts.receipt) throw new Error('REQUIRED_FLAG_MISSING:--receipt <g7-1-candidate-vN-receipt.json>');
  if (!opts.ledger) opts.ledger = path.join(opts.outDir, 'send-budget-ledger.json');

  // Guard against accidental Chat On Steroids userData targeting.
  const normAppData = opts.appDataDir.replace(/\\/g, '/').toLowerCase();
  if (normAppData.includes('chat-on-steroids')) {
    throw new Error('FORBIDDEN_COS_APPDATA_PATH');
  }

  return opts;
}

function plannedSteps(opts) {
  return ALL_STEPS.filter((step) => {
    if (step === 'T5a' && !opts.withGeminiWorker && !(opts.only && opts.only.has('T5a'))) return false;
    if (step === 'T5c' && !opts.withGptWorker && !(opts.only && opts.only.has('T5c'))) return false;
    if (opts.only && !opts.only.has(step)) return false;
    if (opts.skip.has(step)) return false;
    return true;
  });
}

function listGemForgeProcesses() {
  if (process.platform === 'win32') {
    const script = "Get-Process -Name 'GemForge' -ErrorAction SilentlyContinue | Select-Object Id, Path | ConvertTo-Json -Compress";
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000
    });
    const out = (res.stdout || '').trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  const res = spawnSync('pgrep', ['-fa', 'GemForge'], { encoding: 'utf8', timeout: 10_000 });
  if (res.status !== 0 || !res.stdout.trim()) return [];
  return res.stdout.trim().split(/\r?\n/).map((line) => {
    const [id, ...rest] = line.trim().split(/\s+/);
    return { Id: Number(id), Path: rest.join(' ') };
  });
}

function isPortListening(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (listening) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(400, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function listeningGfPorts() {
  const results = await Promise.all(GF_ALL_PORTS.map(async (p) => ((await isPortListening(p)) ? p : null)));
  return results.filter((p) => p !== null);
}

function loadOrInitLedger(ledgerPath, maxGemini, maxGpt, dryRun) {
  if (fs.existsSync(ledgerPath)) {
    const existing = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (typeof existing.geminiSendsUsed !== 'number' || typeof existing.gptSendsUsed !== 'number') {
      throw new Error(`INVALID_LEDGER:${ledgerPath}`);
    }
    return {
      schema: 1,
      geminiSendsMax: Math.min(existing.geminiSendsMax ?? maxGemini, maxGemini),
      geminiSendsUsed: existing.geminiSendsUsed,
      gptSendsMax: Math.min(existing.gptSendsMax ?? maxGpt, maxGpt),
      gptSendsUsed: existing.gptSendsUsed,
      history: Array.isArray(existing.history) ? existing.history : []
    };
  }
  const fresh = {
    schema: 1,
    createdUtc: nowIso(),
    geminiSendsMax: maxGemini,
    geminiSendsUsed: 0,
    gptSendsMax: maxGpt,
    gptSendsUsed: 0,
    history: []
  };
  if (!dryRun) atomicWriteJson(ledgerPath, fresh);
  return fresh;
}

function chargeBudget(ledgerPath, ledger, kind, step, meta) {
  if (kind === 'gemini') {
    if (ledger.geminiSendsUsed + 1 > ledger.geminiSendsMax) {
      const err = new Error(`Gemini send budget exhausted (${ledger.geminiSendsUsed}/${ledger.geminiSendsMax})`);
      err.code = 'BUDGET_EXHAUSTED';
      throw err;
    }
    ledger.geminiSendsUsed += 1;
  } else if (kind === 'gpt') {
    if (ledger.gptSendsUsed + 1 > ledger.gptSendsMax) {
      const err = new Error(`GPT send budget exhausted (${ledger.gptSendsUsed}/${ledger.gptSendsMax})`);
      err.code = 'BUDGET_EXHAUSTED';
      throw err;
    }
    ledger.gptSendsUsed += 1;
  } else {
    throw new Error(`UNKNOWN_BUDGET_KIND:${kind}`);
  }
  ledger.history.push({ timeUtc: nowIso(), kind, step, ...meta });
  atomicWriteJson(ledgerPath, ledger);
}

function loadFixtures(manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const byLabel = new Map();
  for (const item of manifest.files || []) {
    byLabel.set(item.label, item);
  }
  for (const required of ['T1_SENTINEL', 'T2_ALPHA', 'T2_BETA', 'T2_GAMMA', 'T2_DELTA']) {
    const entry = byLabel.get(required);
    if (!entry || !entry.expectedSentinel || !entry.relativePath) {
      throw new Error(`FIXTURE_MISSING:${required}`);
    }
    const abs = path.join(REPO_ROOT, ...entry.relativePath.split('/'));
    if (!fs.existsSync(abs)) throw new Error(`FIXTURE_FILE_ABSENT:${abs}`);
  }
  return { manifest, byLabel };
}

function findGemForgeProjectId(appDataDir) {
  const projPath = path.join(appDataDir, 'state', 'projects.json');
  if (!fs.existsSync(projPath)) return null;
  const list = JSON.parse(fs.readFileSync(projPath, 'utf8'));
  if (!Array.isArray(list)) return null;
  const target = path.resolve(REPO_ROOT).toLowerCase();
  const exact = list.find((p) => typeof p?.path === 'string' && path.resolve(p.path).toLowerCase() === target);
  return exact?.id ?? null;
}

function readControlEndpoint(appDataDir) {
  const dir = path.join(appDataDir, 'control-api');
  const endpointFile = path.join(dir, 'endpoint.json');
  const tokenFile = path.join(dir, 'token');
  if (!fs.existsSync(endpointFile) || !fs.existsSync(tokenFile)) return null;
  try {
    const endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!endpoint?.port || !token) return null;
    return { port: Number(endpoint.port), pid: Number(endpoint.pid), appVersion: endpoint.appVersion, token };
  } catch {
    return null;
  }
}

function createControlClient(endpoint) {
  // Keep bearer token isolated in closure; never return or serialize it.
  const { port, token } = endpoint;
  return function request(method, route, body) {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      authorization: `Bearer ${token}`,
      host: `127.0.0.1:${port}`
    };
    if (payload !== null) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(payload.length);
    }
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { /* leave text */ }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      });
      req.on('error', reject);
      req.setTimeout(25_000, () => req.destroy(new Error(`Control API timeout on ${method} ${route}`)));
      if (payload !== null) req.write(payload);
      req.end();
    });
  };
}

function classifyBlockText(text) {
  if (!text) return null;
  if (text.includes(APPROVAL_WAITING_FRAGMENT)) return 'BLOCKED_OPERATOR_APPROVAL_CARD';
  if (AUTH_OR_CAPTCHA_RE.test(text)) return 'BLOCKED_AUTH_OR_CAPTCHA';
  if (QUOTA_RE.test(text)) return 'BLOCKED_QUOTA';
  return null;
}

function readAppLogSize(appDataDir) {
  const p = path.join(appDataDir, 'app.log');
  if (!fs.existsSync(p)) return 0;
  return fs.statSync(p).size;
}

function readAppLogSlice(appDataDir, fromByte) {
  const p = path.join(appDataDir, 'app.log');
  if (!fs.existsSync(p)) return '';
  const size = fs.statSync(p).size;
  const start = Math.max(0, Math.min(fromByte, size));
  const len = size - start;
  if (len <= 0) return '';
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(p, 'r');
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString('utf8');
}

function readSessionMeta(appDataDir, sessionId) {
  const p = path.join(appDataDir, 'sessions', sessionId, 'meta.json');
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function runT7Probe(opts, phase, outFile, extraFlags = []) {
  const args = [
    opts.probe,
    '--phase', phase,
    '--candidate', opts.candidate,
    '--receipt', opts.receipt,
    '--source-extension', opts.sourceExtension,
    '--app-data-dir', opts.appDataDir,
    '--out', outFile,
    ...extraFlags
  ];
  if (phase === 'post') {
    args.push('--app-log', path.join(opts.appDataDir, 'app.log'));
  }
  if (opts.isolatedBuild) args.push('--isolated-build', opts.isolatedBuild);
  const res = spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000 });
  let summary = null;
  try { summary = JSON.parse((res.stdout || '').trim()); } catch { /* ignore */ }
  return {
    exitCode: res.status ?? -1,
    ok: res.status === 0 && summary?.ok === true,
    verdict: summary?.verdict ?? 'FAIL',
    refusalReasons: summary?.refusalReasons ?? [],
    proofSeparation: summary?.proofSeparation ?? null,
    receiptPath: outFile,
    stderr: (res.stderr || '').trim().slice(0, 600)
  };
}

function spawnCandidate(candidateDir) {
  const exe = path.join(candidateDir, process.platform === 'win32' ? 'GemForge.exe' : 'gemforge');
  if (!fs.existsSync(exe)) throw new Error(`CANDIDATE_EXE_MISSING:${exe}`);
  const child = spawn(exe, [], {
    cwd: candidateDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  });
  child.unref();
  return { exe, pid: child.pid ?? null };
}

async function waitForControlApi(appDataDir, timeoutMs, expectedPidExcluded = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ep = readControlEndpoint(appDataDir);
    if (ep && (expectedPidExcluded === null || ep.pid !== expectedPidExcluded)) {
      const api = createControlClient(ep);
      try {
        const health = await api('GET', '/v1/health');
        if (health.status === 200 && health.body?.ok === true) {
          return { api, pid: ep.pid, port: ep.port, health: health.body };
        }
      } catch {
        // Still binding or starting up.
      }
    }
    await sleep(500);
  }
  throw new Error(`CONTROL_API_NOT_READY_WITHIN_${timeoutMs}MS`);
}

async function waitForZeroGemForge(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const procs = listGemForgeProcesses();
    const ports = await listeningGfPorts();
    if (procs.length === 0 && ports.length === 0) return { ok: true, procs: 0, ports: [] };
    await sleep(500);
  }
  return { ok: false, procs: listGemForgeProcesses().length, ports: await listeningGfPorts() };
}

async function waitForGeminiBridgeAndStamp(api, appDataDir, expectedStamp, timeoutMs) {
  const stampFile = path.join(appDataDir, 'extension', 'build-stamp.txt');
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  let lastStamp = null;
  while (Date.now() < deadline) {
    try {
      const st = await api('GET', '/v1/status');
      if (st.status === 200) lastStatus = st.body;
    } catch {
      // retry
    }
    if (fs.existsSync(stampFile)) {
      lastStamp = fs.readFileSync(stampFile, 'utf8').trim();
    }
    const bridge = lastStatus?.bridge;
    if (bridge?.running && bridge?.paired && bridge?.present && (!expectedStamp || lastStamp === expectedStamp)) {
      return { ok: true, status: lastStatus, syncedStamp: lastStamp };
    }
    await sleep(600);
  }
  return { ok: false, status: lastStatus, syncedStamp: lastStamp };
}

async function fetchEventsAfter(api, sessionId, afterPos) {
  const res = await api('GET', `/v1/sessions/${sessionId}/events?limit=100`);
  if (res.status !== 200 || !Array.isArray(res.body?.events)) return [];
  return res.body.events.filter((ev) => (typeof ev.position === 'number' ? ev.position : ev.seq) > afterPos);
}

async function maxEventPosition(api, sessionId) {
  const res = await api('GET', `/v1/sessions/${sessionId}/events?limit=100`);
  if (res.status !== 200 || !Array.isArray(res.body?.events) || res.body.events.length === 0) return 0;
  return res.body.events.reduce((max, ev) => Math.max(max, typeof ev.position === 'number' ? ev.position : ev.seq ?? 0), 0);
}

function isCosMcpToolRequestText(text) {
  return typeof text === 'string' && /["']cos_mcp["']\s*:\s*true/.test(text);
}

function isMultiHopTurnSettled(events) {
  let lastTurnStartSeq = 0;
  let lastTurnEndSeq = 0;
  let lastToolCallSeq = 0;
  let lastAssistantSeq = 0;
  let lastAssistantText = '';
  let lastNonToolAssistantSeq = 0;

  for (const ev of events) {
    const seq = typeof ev.seq === 'number' ? ev.seq : 0;
    if (ev.kind === 'turn_start' && seq > lastTurnStartSeq) lastTurnStartSeq = seq;
    if (ev.kind === 'turn_end' && seq > lastTurnEndSeq) lastTurnEndSeq = seq;
    if (ev.kind === 'tool_call' && seq > lastToolCallSeq) lastToolCallSeq = seq;
    if (ev.kind === 'assistant_message' && typeof ev.message?.text === 'string' && ev.message.text.trim().length > 0) {
      if (seq >= lastAssistantSeq) {
        lastAssistantSeq = seq;
        lastAssistantText = ev.message.text;
      }
      if (!isCosMcpToolRequestText(ev.message.text) && seq >= lastNonToolAssistantSeq) {
        lastNonToolAssistantSeq = seq;
      }
    }
  }

  if (lastTurnEndSeq === 0 || lastTurnEndSeq < lastTurnStartSeq) return false;
  if (isCosMcpToolRequestText(lastAssistantText)) return false;
  if (lastToolCallSeq > 0 && lastNonToolAssistantSeq <= lastToolCallSeq) return false;
  return true;
}

async function waitForTurnCompletion(api, sessionId, inputId, afterPos, timeoutMs, opts = {}) {
  const { prevTurnEndAt = null, prevConversationId = null, requireConversationChange = false } = opts;
  const deadline = Date.now() + timeoutMs;
  let sawStartOrSend = false;
  let lastSession = null;
  let lastLive = null;
  let lastInput = null;

  while (Date.now() < deadline) {
    if (inputId) {
      const inp = await api('GET', '/v1/inputs?limit=30');
      if (inp.status === 200 && Array.isArray(inp.body?.inputs)) {
        lastInput = inp.body.inputs.find((row) => row.id === inputId) ?? lastInput;
        if (lastInput?.state === 'failed' || lastInput?.state === 'cancelled') {
          const block = classifyBlockText(lastInput.error || '');
          const err = new Error(`Input ${inputId} ended in state=${lastInput.state}: ${lastInput.error || 'no detail'}`);
          err.code = block || 'INPUT_FAILED';
          throw err;
        }
        if (lastInput?.error) {
          const block = classifyBlockText(lastInput.error);
          if (block) {
            const err = new Error(`Input blocked: ${lastInput.error}`);
            err.code = block;
            throw err;
          }
        }
        if (lastInput?.state === 'sent' || lastInput?.state === 'browser') sawStartOrSend = true;
      }
    }

    const detail = await api('GET', `/v1/sessions/${sessionId}?live=1`);
    if (detail.status === 200 && detail.body?.session) {
      lastSession = detail.body.session;
      lastLive = detail.body.live ?? null;

      if (requireConversationChange && lastLive?.job?.error) {
        const block = classifyBlockText(lastLive.job.error);
        const err = new Error(`Compaction job error: ${lastLive.job.error}`);
        err.code = block || 'COMPACT_JOB_ERROR';
        throw err;
      }

      const convChanged = !requireConversationChange ||
        (Boolean(lastSession.conversationId) && lastSession.conversationId !== prevConversationId);

      if (lastLive?.activeTurnId) sawStartOrSend = true;

      const events = await fetchEventsAfter(api, sessionId, afterPos);
      for (const ev of events) {
        if (ev.kind === 'chat_error') {
          const msg = ev.message?.text || ev.text || '';
          const block = classifyBlockText(msg);
          if (block) {
            const err = new Error(`Chat error (${block}): ${msg}`);
            err.code = block;
            throw err;
          }
        }
        if (ev.kind === 'turn_start') sawStartOrSend = true;
      }

      const hasNewTurnEnd = events.some((ev) => ev.kind === 'turn_end') ||
        (lastSession.lastTurnEndAt !== null && lastSession.lastTurnEndAt !== prevTurnEndAt);
      const hasFinalAssistant = events.some((ev) =>
        ev.kind === 'assistant_message' &&
        !isCosMcpToolRequestText(ev.message?.text) &&
        (ev.final === true || ev.state === 'completed' || ev.message?.text?.trim())
      );
      const jobBusy = Boolean(lastLive?.job?.busy);
      const activeTurn = Boolean(lastLive?.activeTurnId);

      if (convChanged && !jobBusy && !activeTurn && hasNewTurnEnd && (sawStartOrSend || hasFinalAssistant) && isMultiHopTurnSettled(events)) {
        // Short settle to catch an extension result-send starting the next MCP hop right after turn_end.
        await sleep(1_200);
        const settledEvents = await fetchEventsAfter(api, sessionId, afterPos);
        const settledDetail = await api('GET', `/v1/sessions/${sessionId}?live=1`);
        const stillIdle = !settledDetail.body?.live?.activeTurnId && !settledDetail.body?.live?.job?.busy;
        if (stillIdle && isMultiHopTurnSettled(settledEvents)) {
          return {
            session: settledDetail.body?.session ?? lastSession,
            live: settledDetail.body?.live ?? lastLive,
            input: lastInput,
            events: settledEvents
          };
        }
      }
    }

    await sleep(1_000);
  }

  const err = new Error(`Timed out waiting for turn completion on session ${sessionId} (state=${lastInput?.state ?? 'n/a'}, outcome=${lastSession?.lastTurnOutcome ?? 'n/a'}, activeTurn=${lastLive?.activeTurnId ?? 'null'})`);
  err.code = 'TURN_TIMEOUT';
  throw err;
}

function latestAssistantText(events) {
  const msgs = events.filter((ev) => ev.kind === 'assistant_message' && typeof ev.message?.text === 'string');
  if (msgs.length === 0) return '';
  const nonTool = msgs.filter((ev) => !isCosMcpToolRequestText(ev.message.text));
  const pool = nonTool.length > 0 ? nonTool : msgs;
  const finals = pool.filter((ev) => ev.final === true);
  const chosen = finals.length > 0 ? finals[finals.length - 1] : pool[pool.length - 1];
  return chosen.message.text;
}

function toolCallMeta(ev) {
  if (ev && ev.tool && typeof ev.tool === 'object') {
    return {
      name: typeof ev.tool.name === 'string' ? ev.tool.name : '',
      outcome: typeof ev.tool.outcome === 'string' ? ev.tool.outcome : '',
      durationMs: typeof ev.tool.durationMs === 'number' ? ev.tool.durationMs : null
    };
  }
  return {
    name: typeof ev?.tool === 'string' ? ev.tool : '',
    outcome: typeof ev?.outcome === 'string' ? ev.outcome : '',
    durationMs: typeof ev?.durationMs === 'number' ? ev.durationMs : null
  };
}

function readBackupControlApiFlags(backupPath) {
  if (!fs.existsSync(backupPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    return {
      enabled: Boolean(parsed.controlApi?.enabled),
      allowActions: Boolean(parsed.controlApi?.allowActions),
      autoConnect: Boolean(parsed.ui?.autoConnect)
    };
  } catch {
    return null;
  }
}

function enableControlApiInConfig(appDataDir, backupPath) {
  const cfgPath = path.join(appDataDir, 'config.json');
  if (!fs.existsSync(cfgPath)) throw new Error(`CONFIG_MISSING:${cfgPath}`);
  const raw = fs.readFileSync(cfgPath, 'utf8');
  let original = readBackupControlApiFlags(backupPath);
  if (!original) {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(backupPath, raw, 'utf8');
    const parsedInitial = JSON.parse(raw);
    original = {
      enabled: Boolean(parsedInitial.controlApi?.enabled),
      allowActions: Boolean(parsedInitial.controlApi?.allowActions),
      autoConnect: Boolean(parsedInitial.ui?.autoConnect)
    };
  }
  const parsed = JSON.parse(raw);
  const currentlyOn =
    Boolean(parsed.controlApi?.enabled) &&
    Boolean(parsed.controlApi?.allowActions) &&
    Boolean(parsed.ui?.autoConnect);
  if (!currentlyOn) {
    parsed.controlApi = { ...(parsed.controlApi ?? {}), enabled: true, allowActions: true };
    parsed.ui = { ...(parsed.ui ?? {}), autoConnect: true };
    atomicWriteJson(cfgPath, parsed);
  }
  const needsRestore = !original.enabled || !original.allowActions || !original.autoConnect;
  return { modified: !currentlyOn || needsRestore, original };
}

function restoreControlApiInConfig(appDataDir, original, backupPath) {
  const targetFlags = readBackupControlApiFlags(backupPath) ?? original;
  if (!targetFlags) return false;
  const cfgPath = path.join(appDataDir, 'config.json');
  if (!fs.existsSync(cfgPath)) return false;
  const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  parsed.controlApi = { ...(parsed.controlApi ?? {}), enabled: targetFlags.enabled, allowActions: targetFlags.allowActions };
  parsed.ui = { ...(parsed.ui ?? {}), autoConnect: targetFlags.autoConnect };
  atomicWriteJson(cfgPath, parsed);
  if (backupPath && fs.existsSync(backupPath)) {
    fs.rmSync(backupPath, { force: true });
  }
  return true;
}

function logStep(msg) {
  console.error(`[gf-live-canary ${nowIso()}] ${msg}`);
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`USAGE_ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  if (!fs.existsSync(opts.probe)) {
    console.error(`PROBE_MISSING: ${opts.probe}`);
    process.exit(2);
  }
  const probeMod = await import(pathToFileURL(opts.probe).href);
  const parsedReceipt = probeMod.parseCandidateReceiptStrict(opts.receipt);
  if (!parsedReceipt.ok) {
    console.error(JSON.stringify({ ok: false, error: 'INVALID_RECEIPT', refusalReasons: parsedReceipt.refusalReasons }, null, 2));
    process.exit(2);
  }
  const receiptSpec = parsedReceipt.spec;
  const rawReceipt = JSON.parse(fs.readFileSync(opts.receipt, 'utf8'));
  const expectedStamp = receiptSpec.checks?.extStamp ?? receiptSpec.expected?.extStamp ?? receiptSpec.extStamp ?? rawReceipt.checks?.extStamp ?? null;
  const { byLabel: fixtures } = loadFixtures(opts.fixturesManifest);
  const steps = plannedSteps(opts);
  const ledger = loadOrInitLedger(opts.ledger, opts.maxGeminiSends, opts.maxGptSends, opts.dryRun);

  if (opts.dryRun) {
    const plan = {
      schema: 1,
      kind: 'gf-live-canary-dry-run-v1',
      ok: true,
      capturedUtc: nowIso(),
      candidate: receiptSpec.candidate,
      candidateDir: opts.candidate,
      receiptPath: opts.receipt,
      extStamp: expectedStamp,
      isolatedBuild: opts.isolatedBuild,
      appDataDir: opts.appDataDir,
      outDir: opts.outDir,
      ledgerPath: opts.ledger,
      budget: {
        geminiSendsUsed: ledger.geminiSendsUsed,
        geminiSendsMax: ledger.geminiSendsMax,
        gptSendsUsed: ledger.gptSendsUsed,
        gptSendsMax: ledger.gptSendsMax,
        estimatedNormalPassGeminiSends:
          (steps.includes('T1') ? 1 : 0) +
          (steps.includes('T2') ? 1 : 0) +
          (steps.includes('T3b') ? 2 : 0) +
          (steps.includes('T5b') ? 1 : 0) +
          (steps.includes('T5a') ? 1 : 0),
        estimatedNormalPassGptSends: steps.includes('T5c') ? 1 : 0
      },
      models: {
        gemini: { model: opts.geminiModel, reasoningEffort: opts.geminiEffort },
        gpt: { model: opts.gptModel, reasoningEffort: opts.gptEffort }
      },
      plannedSteps: steps,
      fixturesVerified: ['T1_SENTINEL', 'T2_ALPHA', 'T2_BETA', 'T2_GAMMA', 'T2_DELTA'],
      flags: {
        withGeminiWorker: opts.withGeminiWorker,
        withGptWorker: opts.withGptWorker,
        enableControlApi: opts.enableControlApi,
        restoreConfigFlags: opts.restoreConfigFlags
      },
      privacyBoundary: {
        secretsBinRead: false,
        cosAppDataRead: false,
        tokenLogged: false,
        captchaBypass: false
      }
    };
    console.log(JSON.stringify(plan, null, 2));
    process.exit(0);
  }

  fs.mkdirSync(opts.outDir, { recursive: true });
  const runTag = fileTag();
  const backupPath = path.join(opts.outDir, 'config.pre-canary.backup.json');
  const summary = {
    schema: 1,
    kind: 'gf-live-canary-summary-v1',
    startedUtc: nowIso(),
    finishedUtc: null,
    candidate: receiptSpec.candidate,
    candidateDir: opts.candidate,
    receiptPath: opts.receipt,
    extStamp: expectedStamp,
    plannedSteps: steps,
    ok: false,
    verdict: 'IN_PROGRESS',
    blockedCode: null,
    error: null,
    budget: null,
    configRestore: { enabled: opts.restoreConfigFlags, restored: false, modified: false },
    results: {}
  };

  let configState = null;
  let api = null;
  let activePid = null;
  let session1Id = opts.reuseSession;
  let projectId = findGemForgeProjectId(opts.appDataDir);

  try {
    // T0: Pre-check + Cold Boot + Bridge Pairing + Extension Stamp Sync
    if (steps.includes('T0')) {
      logStep('Running T0 (pre-probe, launch candidate, bridge/stamp check, live-probe)...');
      const existingProcs = listGemForgeProcesses();
      if (existingProcs.length > 0) {
        const err = new Error(`Expected 0 running GemForge processes before T0, found ${existingProcs.length}`);
        err.code = 'EXISTING_GF_PROCESS';
        throw err;
      }
      const preProbe = runT7Probe(opts, 'pre', path.join(opts.outDir, `t0-${receiptSpec.candidate}-pre-${runTag}.json`));
      if (!preProbe.ok) {
        summary.results.T0 = { verdict: 'FAIL', preProbe };
        const err = new Error(`T0 pre-probe failed: ${preProbe.refusalReasons.join(', ')}`);
        err.code = 'T0_PRE_PROBE_FAIL';
        throw err;
      }
      if (opts.enableControlApi) {
        configState = enableControlApiInConfig(opts.appDataDir, backupPath);
        summary.configRestore.modified = configState.modified;
      }
      const launched = spawnCandidate(opts.candidate);
      const ctl = await waitForControlApi(opts.appDataDir, opts.bootTimeoutMs);
      api = ctl.api;
      activePid = ctl.pid;
      if (!ctl.health.actions?.enabled) {
        const err = new Error('Control API actions are disabled; pass --enable-control-api or turn on allowActions.');
        err.code = 'CONTROL_API_ACTIONS_DISABLED';
        throw err;
      }
      const bridgeWait = await waitForGeminiBridgeAndStamp(api, opts.appDataDir, expectedStamp, 35_000);
      if (!bridgeWait.ok) {
        summary.results.T0 = {
          verdict: 'FAIL',
          preProbe,
          launchedPid: activePid,
          bridge: bridgeWait.status?.bridge ?? null,
          syncedStamp: bridgeWait.syncedStamp,
          expectedStamp
        };
        const err = new Error(`Bridge/extension not ready (paired=${bridgeWait.status?.bridge?.paired}, present=${bridgeWait.status?.bridge?.present}, stamp=${bridgeWait.syncedStamp} vs ${expectedStamp})`);
        err.code = bridgeWait.status?.bridge?.paired ? 'EXTENSION_NOT_PRESENT' : 'BRIDGE_UNPAIRED';
        throw err;
      }
      const liveProbe = runT7Probe(opts, 'live', path.join(opts.outDir, `t0-${receiptSpec.candidate}-live-${runTag}.json`));
      if (!liveProbe.ok) {
        summary.results.T0 = { verdict: 'FAIL', preProbe, liveProbe, bridge: bridgeWait.status.bridge };
        const err = new Error(`T0 live-probe failed: ${liveProbe.refusalReasons.join(', ')}`);
        err.code = 'T0_LIVE_PROBE_FAIL';
        throw err;
      }
      projectId = findGemForgeProjectId(opts.appDataDir);
      summary.results.T0 = {
        verdict: 'PASS',
        launchedPid: launched.pid,
        controlApiPid: activePid,
        controlApiPort: ctl.port,
        actionRoutes: ctl.health.actions.routes,
        syncedStamp: bridgeWait.syncedStamp,
        bridge: bridgeWait.status.bridge,
        connectionState: bridgeWait.status.connection?.state ?? null,
        projectId,
        preProbeReceipt: preProbe.receiptPath,
        liveProbeReceipt: liveProbe.receiptPath
      };
      logStep(`T0 PASS (pid=${activePid}, stamp=${bridgeWait.syncedStamp}, paired=true)`);
      if (opts.reuseSession) {
        logStep(`Settling 2500ms before reusing session ${opts.reuseSession}...`);
        await sleep(2_500);
      }
    } else {
      const ep = readControlEndpoint(opts.appDataDir);
      if (!ep) throw new Error('CONTROL_API_ENDPOINT_MISSING (include T0 or launch GemForge first)');
      api = createControlClient(ep);
      activePid = ep.pid;
    }

    // T1: Single-read Gemini Prime Baseline (1 Gemini send)
    if (steps.includes('T1')) {
      logStep(`Running T1 (Gemini ${opts.geminiModel} ${opts.geminiEffort} single-read baseline)...`);
      const t1Fixture = fixtures.get('T1_SENTINEL');
      const inputId = crypto.randomUUID();
      session1Id = inputId;
      chargeBudget(opts.ledger, ledger, 'gemini', 'T1', { inputId, model: opts.geminiModel, effort: opts.geminiEffort });
      const logOffsetBefore = readAppLogSize(opts.appDataDir);
      const tStart = Date.now();
      const sendRes = await api('POST', '/v1/inputs', {
        id: inputId,
        provider: 'gemini',
        ...(projectId ? { projectId } : {}),
        model: opts.geminiModel,
        reasoningEffort: opts.geminiEffort,
        text: `Read the file \`${t1Fixture.relativePath}\` using your GemForge MCP \`read\` tool (read-only). Do not modify any files. Reply with the exact T1_SENTINEL value on one line.`
      });
      if (sendRes.status !== 202) {
        const err = new Error(`T1 POST /v1/inputs failed with HTTP ${sendRes.status}: ${JSON.stringify(sendRes.body)}`);
        err.code = 'T1_SEND_REJECTED';
        throw err;
      }
      const settled = await waitForTurnCompletion(api, session1Id, inputId, 0, opts.turnTimeoutMs);
      const reply = latestAssistantText(settled.events);
      const toolCalls = settled.events.filter((ev) => ev.kind === 'tool_call');
      const sentinelMatched = reply.includes(t1Fixture.expectedSentinel);
      const meta = readSessionMeta(opts.appDataDir, session1Id);
      const passed = settled.session.lastTurnOutcome === 'completed' && toolCalls.length >= 1 && sentinelMatched;
      summary.results.T1 = {
        verdict: passed ? 'PASS' : 'FAIL',
        sessionId: session1Id,
        conversationId: settled.session.conversationId,
        inputId,
        elapsedMs: Date.now() - tStart,
        lastTurnOutcome: settled.session.lastTurnOutcome,
        toolCalls: toolCalls.map((ev) => toolCallMeta(ev)),
        errors: settled.session.errors,
        sentinelMatched,
        selectedModel: meta?.selectedModel ?? null,
        logBytesDelta: readAppLogSize(opts.appDataDir) - logOffsetBefore,
        replyPreview: reply.slice(0, 300)
      };
      if (!passed) {
        const err = new Error(`T1 FAIL (outcome=${settled.session.lastTurnOutcome}, tools=${toolCalls.length}, sentinelMatched=${sentinelMatched})`);
        err.code = 'T1_ASSERT_FAIL';
        throw err;
      }
      logStep(`T1 PASS (conv=${settled.session.conversationId}, tools=${toolCalls.length}, ${summary.results.T1.elapsedMs}ms)`);
    }

    // T2: core.exec + tools.find + 4 parallel reads + :dedup follow-up on S1 (1 Gemini send)
    if (steps.includes('T2')) {
      if (!session1Id) throw new Error('T2_REQUIRES_SESSION1 (run T1 or pass --reuse-session <id>)');
      logStep(`Running T2 (core.exec + tools.find + 4 parallel reads on session ${session1Id})...`);
      const beforePos = await maxEventPosition(api, session1Id);
      const prevDetail = await api('GET', `/v1/sessions/${session1Id}`);
      const prevTurnEndAt = prevDetail.body?.session?.lastTurnEndAt ?? null;
      const logOffsetBefore = readAppLogSize(opts.appDataDir);
      const inputId = crypto.randomUUID();
      chargeBudget(opts.ledger, ledger, 'gemini', 'T2', { inputId, sessionId: session1Id, model: opts.geminiModel, effort: opts.geminiEffort });
      const tStart = Date.now();
      const sendRes = await api('POST', '/v1/inputs', {
        id: inputId,
        sessionId: session1Id,
        model: opts.geminiModel,
        reasoningEffort: opts.geminiEffort,
        text: 'In ONE single `exec` (code-mode) call, use `tools.find` to locate the four `t2-batch-*.txt` files inside `outputs/gf-t0-t7-live-20261204/fixtures`, then read all four discovered files in parallel with `Promise.all` and `tools.read`, and return the four sentinel values (T2_ALPHA, T2_BETA, T2_GAMMA, T2_DELTA). Do not modify any files. Reply with all four exact sentinel strings.'
      });
      if (sendRes.status !== 202) {
        const err = new Error(`T2 POST /v1/inputs failed with HTTP ${sendRes.status}: ${JSON.stringify(sendRes.body)}`);
        err.code = 'T2_SEND_REJECTED';
        throw err;
      }
      const settled = await waitForTurnCompletion(api, session1Id, inputId, beforePos, opts.turnTimeoutMs, { prevTurnEndAt });
      const reply = latestAssistantText(settled.events);
      const toolCalls = settled.events.filter((ev) => ev.kind === 'tool_call').map((ev) => toolCallMeta(ev));
      const execCalls = toolCalls.filter((tc) => (tc.name === 'exec' || tc.name === 'core.exec') && tc.outcome === 'ok');
      const findCalls = toolCalls.filter((tc) => (tc.name === 'find' || tc.name === 'core.find') && tc.outcome === 'ok');
      const readCalls = toolCalls.filter((tc) => (tc.name === 'read' || tc.name === 'core.read') && tc.outcome === 'ok');
      const sentinelMatches = {};
      for (const label of ['T2_ALPHA', 'T2_BETA', 'T2_GAMMA', 'T2_DELTA']) {
        sentinelMatches[label] = reply.includes(fixtures.get(label).expectedSentinel);
      }
      const allFourMatched = Object.values(sentinelMatches).every(Boolean);
      const logSlice = readAppLogSlice(opts.appDataDir, logOffsetBefore);
      const dedupObserved = logSlice.includes(':dedup');
      const passed = settled.session.lastTurnOutcome === 'completed' && execCalls.length >= 1 && findCalls.length >= 1 && allFourMatched;
      summary.results.T2 = {
        verdict: passed ? 'PASS' : 'FAIL',
        sessionId: session1Id,
        conversationId: settled.session.conversationId,
        inputId,
        elapsedMs: Date.now() - tStart,
        lastTurnOutcome: settled.session.lastTurnOutcome,
        execCallCount: execCalls.length,
        nestedFindCount: findCalls.length,
        nestedReadCount: readCalls.length,
        toolCalls,
        sentinelMatches,
        allFourMatched,
        dedupObserved,
        errors: settled.session.errors,
        replyPreview: reply.slice(0, 400)
      };
      if (!passed) {
        const err = new Error(`T2 FAIL (outcome=${settled.session.lastTurnOutcome}, exec=${execCalls.length}, find=${findCalls.length}, allFour=${allFourMatched})`);
        err.code = 'T2_ASSERT_FAIL';
        throw err;
      }
      logStep(`T2 PASS (exec=${execCalls.length}, find=${findCalls.length}, read=${readCalls.length}, dedup=${dedupObserved}, ${summary.results.T2.elapsedMs}ms)`);
    }

    // T3b: Local-History Compact & Resume + No-Reload Follow-up on S1 (2 Gemini sends)
    if (steps.includes('T3b')) {
      if (!session1Id) throw new Error('T3B_REQUIRES_SESSION1 (run T1/T2 or pass --reuse-session <id>)');
      logStep(`Running T3b (Compact & Resume + same-document follow-up on session ${session1Id})...`);
      const prevDetail = await api('GET', `/v1/sessions/${session1Id}?live=1`);
      const convBefore = prevDetail.body?.session?.conversationId ?? null;
      const prevTurnEndAt = prevDetail.body?.session?.lastTurnEndAt ?? null;
      const beforePos = await maxEventPosition(api, session1Id);
      const logOffsetBefore = readAppLogSize(opts.appDataDir);

      chargeBudget(opts.ledger, ledger, 'gemini', 'T3b-compact', { sessionId: session1Id, convBefore });
      const tCompactStart = Date.now();
      const compactRes = await api('POST', `/v1/sessions/${session1Id}/compact`, {});
      if (compactRes.status !== 202) {
        const err = new Error(`T3b POST /compact failed with HTTP ${compactRes.status}: ${JSON.stringify(compactRes.body)}`);
        err.code = 'T3B_COMPACT_REJECTED';
        throw err;
      }
      const resumed = await waitForTurnCompletion(api, session1Id, null, beforePos, opts.turnTimeoutMs, {
        prevTurnEndAt,
        prevConversationId: convBefore,
        requireConversationChange: true
      });
      const convAfter = resumed.session.conversationId;
      const compactElapsedMs = Date.now() - tCompactStart;

      // Same-document follow-up without reload.
      const followBeforePos = await maxEventPosition(api, session1Id);
      const followPrevTurnEnd = resumed.session.lastTurnEndAt ?? null;
      const followInputId = crypto.randomUUID();
      chargeBudget(opts.ledger, ledger, 'gemini', 'T3b-followup', {
        inputId: followInputId,
        sessionId: session1Id,
        conversationId: convAfter,
        model: opts.geminiModel,
        effort: opts.geminiEffort
      });
      const tFollowStart = Date.now();
      const followRes = await api('POST', '/v1/inputs', {
        id: followInputId,
        sessionId: session1Id,
        model: opts.geminiModel,
        reasoningEffort: opts.geminiEffort,
        text: 'Do NOT call any tools. From our compacted session history above, reply on one line with the exact T1_SENTINEL value and T2_GAMMA value followed by OK.'
      });
      if (followRes.status !== 202) {
        const err = new Error(`T3b follow-up POST /v1/inputs failed with HTTP ${followRes.status}: ${JSON.stringify(followRes.body)}`);
        err.code = 'T3B_FOLLOWUP_REJECTED';
        throw err;
      }
      const followSettled = await waitForTurnCompletion(api, session1Id, followInputId, followBeforePos, opts.turnTimeoutMs, {
        prevTurnEndAt: followPrevTurnEnd
      });
      const followReply = latestAssistantText(followSettled.events);
      const recalledT1 = followReply.includes(fixtures.get('T1_SENTINEL').expectedSentinel);
      const recalledT2Gamma = followReply.includes(fixtures.get('T2_GAMMA').expectedSentinel);
      const logSlice = readAppLogSlice(opts.appDataDir, logOffsetBefore);
      const modeMenuUnavailable = logSlice.includes('mode_menu_unavailable');
      const passed = Boolean(convAfter && convAfter !== convBefore) &&
        resumed.session.lastTurnOutcome === 'completed' &&
        followSettled.session.lastTurnOutcome === 'completed' &&
        recalledT1 && recalledT2Gamma && !modeMenuUnavailable;
      summary.results.T3b = {
        verdict: passed ? 'PASS' : 'FAIL',
        sessionId: session1Id,
        convBefore,
        convAfter,
        compactElapsedMs,
        resumeOutcome: resumed.session.lastTurnOutcome,
        followUpInputId: followInputId,
        followUpElapsedMs: Date.now() - tFollowStart,
        followUpOutcome: followSettled.session.lastTurnOutcome,
        recalledT1,
        recalledT2Gamma,
        modeMenuUnavailable,
        followUpReplyPreview: followReply.slice(0, 300)
      };
      if (!passed) {
        const err = new Error(`T3b FAIL (convChanged=${convAfter !== convBefore}, resume=${resumed.session.lastTurnOutcome}, follow=${followSettled.session.lastTurnOutcome}, t1=${recalledT1}, gamma=${recalledT2Gamma}, modeMenuUnavail=${modeMenuUnavailable})`);
        err.code = 'T3B_ASSERT_FAIL';
        throw err;
      }
      logStep(`T3b PASS (${convBefore} -> ${convAfter}, recalledT1=true, recalledT2Gamma=true)`);
    }

    // T5b: Mid-Turn Stop Fence (1 Gemini send)
    if (steps.includes('T5b')) {
      logStep(`Running T5b (mid-turn Stop fence on Gemini ${opts.geminiModel} ${opts.geminiEffort})...`);
      const s2Id = crypto.randomUUID();
      chargeBudget(opts.ledger, ledger, 'gemini', 'T5b', { inputId: s2Id, model: opts.geminiModel, effort: opts.geminiEffort });
      const tStart = Date.now();
      const sendRes = await api('POST', '/v1/inputs', {
        id: s2Id,
        provider: 'gemini',
        ...(projectId ? { projectId } : {}),
        model: opts.geminiModel,
        reasoningEffort: opts.geminiEffort,
        text: 'Do NOT call any tools or output any JSON tool blocks. Write a comprehensive, thorough 2,500-word technical treatise in 14 numbered sections comparing Raft, Multi-Paxos, Viewstamped Replication, and Zab consensus protocols, with detailed leader election, log compaction, state-machine invariants, and membership reconfiguration proofs.'
      });
      if (sendRes.status !== 202) {
        const err = new Error(`T5b POST /v1/inputs failed with HTTP ${sendRes.status}: ${JSON.stringify(sendRes.body)}`);
        err.code = 'T5B_SEND_REJECTED';
        throw err;
      }

      // Poll rapidly for activeTurnId.
      const startDeadline = Date.now() + 90_000;
      let activeTurnId = null;
      while (Date.now() < startDeadline) {
        const detail = await api('GET', `/v1/sessions/${s2Id}?live=1`);
        if (detail.status === 200 && detail.body?.live?.activeTurnId) {
          activeTurnId = detail.body.live.activeTurnId;
          break;
        }
        const events = await fetchEventsAfter(api, s2Id, 0);
        for (const ev of events) {
          if (ev.kind === 'chat_error') {
            const block = classifyBlockText(ev.message?.text || '');
            if (block) {
              const err = new Error(`T5b blocked: ${ev.message?.text}`);
              err.code = block;
              throw err;
            }
          }
        }
        await sleep(350);
      }
      if (!activeTurnId) {
        const err = new Error(`T5b never observed activeTurnId on session ${s2Id}`);
        err.code = 'T5B_NO_ACTIVE_TURN';
        throw err;
      }

      // Give streaming a moment so Stop interrupts an active turn cleanly.
      await sleep(1_500);
      const recheck = await api('GET', `/v1/sessions/${s2Id}?live=1`);
      const targetTurnId = recheck.body?.live?.activeTurnId ?? activeTurnId;
      const stopRequestedAt = Date.now();
      const stopRes = await api('POST', `/v1/sessions/${s2Id}/stop`, { turnId: targetTurnId });
      if (stopRes.status !== 202) {
        const err = new Error(`T5b POST /stop failed with HTTP ${stopRes.status}: ${JSON.stringify(stopRes.body)}`);
        err.code = 'T5B_STOP_REJECTED';
        throw err;
      }

      // Wait until turn ends.
      const endDeadline = Date.now() + 60_000;
      let finalSession = null;
      while (Date.now() < endDeadline) {
        const detail = await api('GET', `/v1/sessions/${s2Id}?live=1`);
        if (detail.status === 200 && detail.body?.session) {
          finalSession = detail.body.session;
          if (!detail.body.live?.activeTurnId && finalSession.lastTurnEndAt !== null) break;
        }
        await sleep(400);
      }
      const stopToEndMs = Date.now() - stopRequestedAt;
      const passed = finalSession?.lastTurnOutcome === 'stopped' && (finalSession?.toolCalls ?? 0) === 0;
      summary.results.T5b = {
        verdict: passed ? 'PASS' : 'FAIL',
        sessionId: s2Id,
        conversationId: finalSession?.conversationId ?? null,
        turnId: targetTurnId,
        totalElapsedMs: Date.now() - tStart,
        stopToEndMs,
        lastTurnOutcome: finalSession?.lastTurnOutcome ?? null,
        toolCalls: finalSession?.toolCalls ?? null,
        errors: finalSession?.errors ?? null
      };
      if (!passed) {
        const err = new Error(`T5b FAIL (outcome=${finalSession?.lastTurnOutcome}, toolCalls=${finalSession?.toolCalls})`);
        err.code = 'T5B_ASSERT_FAIL';
        throw err;
      }
      logStep(`T5b PASS (stopped in ${stopToEndMs}ms, outcome=stopped)`);
    }

    // T5a: localOwnerId Gemini Worker Project Lock & isolated worktree live proof (1 Gemini send, 0 GPT sends)
    if (steps.includes('T5a')) {
      logStep(`Running T5a (localOwnerId Gemini worker ${opts.geminiModel} ${opts.geminiEffort} with Project Lock + worktree read)...`);
      const ownerId = crypto.randomUUID();
      chargeBudget(opts.ledger, ledger, 'gemini', 'T5a', { ownerId, model: opts.geminiModel, effort: opts.geminiEffort });
      const tStart = Date.now();
      const spawnRes = await api('POST', `/v1/workers/${ownerId}/spawn`, {
        ...(projectId ? { projectId } : {}),
        context: 'Read-only localOwnerId Project Lock canary inside isolated git worktree.',
        workers: [
          {
            label: 't5a-localowner-canary',
            provider: 'gemini',
            model: opts.geminiModel,
            reasoning_effort: opts.geminiEffort,
            task: 'STRICT READ-ONLY CHECK: Use your GemForge MCP `read` tool once to read `package.json` (lines 1-10) and `AGENTS.md` (lines 1-5). Do NOT modify files or run shell commands. Reply directly with the exact package name, version, and line 1 of AGENTS.md.'
          }
        ]
      });
      if (spawnRes.status !== 202 || !spawnRes.body?.runId) {
        const err = new Error(`T5a spawn failed with HTTP ${spawnRes.status}: ${JSON.stringify(spawnRes.body)}`);
        err.code = 'T5A_SPAWN_REJECTED';
        throw err;
      }
      const runId = spawnRes.body.runId;
      const deadline = Date.now() + opts.workerTimeoutMs;
      let worker = null;
      let reports = [];

      while (Date.now() < deadline) {
        const stRes = await api('GET', `/v1/workers/${ownerId}?runId=${runId}`);
        if (stRes.status === 200 && Array.isArray(stRes.body?.workers)) {
          worker = stRes.body.workers[0] ?? worker;
        }
        if (worker?.sessionId) {
          const evs = await fetchEventsAfter(api, worker.sessionId, 0);
          for (const ev of evs) {
            if (ev.kind === 'chat_error') {
              const txt = ev.message?.text || ev.text || '';
              const block = classifyBlockText(txt);
              if (block) {
                const err = new Error(`T5a worker blocked (${block}): ${txt.slice(0, 200)}`);
                err.code = block;
                throw err;
              }
            }
          }
        }
        if (worker?.state === 'failed') {
          const err = new Error(`Worker ${worker.id} failed early (conv=${worker.conversationId ?? 'null'})`);
          err.code = 'WORKER_FAILED';
          throw err;
        }
        if (worker?.state === 'sleeping') {
          const repRes = await api('GET', `/v1/workers/${ownerId}/reports?runId=${runId}`);
          if (repRes.status === 200 && Array.isArray(repRes.body?.messages) && repRes.body.messages.length > 0) {
            reports = repRes.body.messages;
            break;
          }
        }
        await sleep(1_500);
      }

      if (!worker || worker.state !== 'sleeping' || reports.length === 0) {
        const err = new Error(`T5a worker did not settle with report (state=${worker?.state ?? 'none'}, reports=${reports.length})`);
        err.code = 'T5A_TIMEOUT';
        throw err;
      }
      const workerEvents = worker.sessionId ? await fetchEventsAfter(api, worker.sessionId, 0) : [];
      const workerToolCalls = workerEvents.filter((ev) => ev.kind === 'tool_call').map((ev) => ({
        ...toolCallMeta(ev),
        resultPreview: typeof ev.tool?.result?.text === 'string' ? ev.tool.result.text.slice(0, 160) : ''
      }));
      const readOk = workerToolCalls.some((tc) => (tc.name === 'read' || tc.name === 'core.read') && tc.outcome === 'ok');
      const projectLockRejected = workerToolCalls.some((tc) => tc.outcome === 'tool_rejected' && tc.resultPreview.includes('PROJECT_LOCK_ACTIVE'));
      const combinedText = reports.map((m) => m.text).join('\n');
      const hasName = /\bgemforge\b/i.test(combinedText);
      const hasVersion = combinedText.includes(receiptSpec.version);
      const workerMeta = worker.sessionId ? readSessionMeta(opts.appDataDir, worker.sessionId) : null;
      const projectBound = !projectId || workerMeta?.projectId === projectId;
      const ackRes = await api('POST', `/v1/workers/${ownerId}/ack`, {
        runId,
        messageIds: reports.map((m) => m.id)
      });
      const passed = readOk && !projectLockRejected && hasName && hasVersion && projectBound && ackRes.status === 200;
      summary.results.T5a = {
        verdict: passed ? 'PASS' : 'FAIL',
        ownerId,
        runId,
        workerId: worker.id,
        workerSessionId: worker.sessionId,
        workerConversationId: worker.conversationId,
        elapsedMs: Date.now() - tStart,
        workerState: worker.state,
        selectedModel: workerMeta?.selectedModel ?? null,
        boundProjectId: workerMeta?.projectId ?? null,
        expectedProjectId: projectId,
        projectBound,
        readOk,
        projectLockRejected,
        toolCalls: workerToolCalls,
        hasName,
        hasVersion,
        reportCount: reports.length,
        acknowledged: ackRes.body?.acknowledged ?? [],
        reportPreview: combinedText.slice(0, 400)
      };
      if (!passed) {
        const err = new Error(`T5a FAIL (readOk=${readOk}, projectLockRejected=${projectLockRejected}, projectBound=${projectBound}, name=${hasName}, version=${hasVersion}, ack=${ackRes.status})`);
        err.code = 'T5A_ASSERT_FAIL';
        throw err;
      }
      logStep(`T5a PASS (worker=${worker.id}, projectBound=true, readOk=true, ${summary.results.T5a.elapsedMs}ms)`);
    }

    // T5c: Hybrid GPT 6.2 xhigh Subordinate Worker (0 Gemini sends, 1 GPT send)
    if (steps.includes('T5c')) {
      logStep(`Running T5c (ChatGPT worker ${opts.gptModel} ${opts.gptEffort} via Control API broker)...`);
      // Wait up to 35s for remote Core tunnel to settle if still connecting.
      const tunnelDeadline = Date.now() + 35_000;
      let connState = null;
      while (Date.now() < tunnelDeadline) {
        const st = await api('GET', '/v1/status');
        connState = st.body?.connection?.state ?? null;
        if (connState === 'connected') break;
        if (connState !== 'connecting-tunnel' && connState !== 'starting-server') break;
        await sleep(1_000);
      }
      if (connState !== 'connected') {
        const err = new Error(`Remote GemForge Core tunnel is not connected (state=${connState}); refusing to spend GPT send.`);
        err.code = 'BLOCKED_TUNNEL_NOT_CONNECTED';
        throw err;
      }
      const modelsRes = await api('GET', '/v1/models');
      const gptChoice = (modelsRes.body?.models || []).find((m) => m.id === opts.gptModel);
      if (!gptChoice || !gptChoice.efforts?.includes(opts.gptEffort)) {
        const err = new Error(`ChatGPT catalog missing ${opts.gptModel}/${opts.gptEffort} (state=${modelsRes.body?.state})`);
        err.code = 'BLOCKED_GPT_MODEL_UNAVAILABLE';
        throw err;
      }

      const ownerId = crypto.randomUUID();
      chargeBudget(opts.ledger, ledger, 'gpt', 'T5c', { ownerId, model: opts.gptModel, effort: opts.gptEffort });
      const tStart = Date.now();
      const spawnRes = await api('POST', `/v1/workers/${ownerId}/spawn`, {
        ...(projectId ? { projectId } : {}),
        context: 'Read-only canary check inside isolated git worktree.',
        workers: [
          {
            label: 't5c-gpt62-canary',
            provider: 'chatgpt',
            model: opts.gptModel,
            reasoning_effort: opts.gptEffort,
            task: 'STRICT READ-ONLY CHECK: Call ONLY the `read` tool on `package.json` (lines 1-10) and `AGENTS.md` (lines 1-5). Do NOT call `agents`, `exec_command`, `edit`, or any other tool — output your final answer directly in chat with the exact `name`, `version`, and line 1 of `AGENTS.md` so your turn finishes cleanly with zero non-readOnly tool approval prompts.'
          }
        ]
      });
      if (spawnRes.status !== 202 || !spawnRes.body?.runId) {
        const err = new Error(`T5c spawn failed with HTTP ${spawnRes.status}: ${JSON.stringify(spawnRes.body)}`);
        err.code = 'T5C_SPAWN_REJECTED';
        throw err;
      }
      const runId = spawnRes.body.runId;
      const deadline = Date.now() + opts.workerTimeoutMs;
      let worker = null;
      let reports = [];

      while (Date.now() < deadline) {
        const stRes = await api('GET', `/v1/workers/${ownerId}?runId=${runId}`);
        if (stRes.status === 200 && Array.isArray(stRes.body?.workers)) {
          worker = stRes.body.workers[0] ?? worker;
        }
        if (worker?.sessionId) {
          const evs = await fetchEventsAfter(api, worker.sessionId, 0);
          for (const ev of evs) {
            const txt = ev.message?.text || ev.text || '';
            const block = classifyBlockText(txt);
            if (block) {
              const err = new Error(`T5c worker blocked (${block}): ${txt.slice(0, 200)}`);
              err.code = block;
              throw err;
            }
          }
        }
        if (worker?.state === 'failed') {
          const err = new Error(`Worker ${worker.id} failed early (conv=${worker.conversationId ?? 'null'})`);
          err.code = 'WORKER_FAILED';
          throw err;
        }
        if (worker?.state === 'sleeping') {
          const repRes = await api('GET', `/v1/workers/${ownerId}/reports?runId=${runId}`);
          if (repRes.status === 200 && Array.isArray(repRes.body?.messages) && repRes.body.messages.length > 0) {
            reports = repRes.body.messages;
            break;
          }
        }
        await sleep(1_500);
      }

      if (!worker || worker.state !== 'sleeping' || reports.length === 0) {
        const err = new Error(`T5c worker did not settle with report (state=${worker?.state ?? 'none'}, reports=${reports.length})`);
        err.code = 'T5C_TIMEOUT';
        throw err;
      }
      const combinedText = reports.map((m) => m.text).join('\n');
      const hasName = /\bgemforge\b/i.test(combinedText);
      const hasVersion = combinedText.includes(receiptSpec.version);
      const workerMeta = worker.sessionId ? readSessionMeta(opts.appDataDir, worker.sessionId) : null;
      const obsModel = workerMeta?.selectedModel?.model ?? null;
      const obsEffort = workerMeta?.selectedModel?.reasoningEffort ?? null;
      const modelOk = typeof obsModel === 'string' &&
        (obsModel === gptChoice.id || obsModel.startsWith(`${gptChoice.id}-`) || obsModel === opts.gptModel || obsModel.startsWith(`${opts.gptModel}-`));
      const effortOk = obsEffort === opts.gptEffort;

      const ackRes = await api('POST', `/v1/workers/${ownerId}/ack`, {
        runId,
        messageIds: reports.map((m) => m.id)
      });
      const passed = hasName && hasVersion && modelOk && effortOk && ackRes.status === 200;
      summary.results.T5c = {
        verdict: passed ? 'PASS' : 'FAIL',
        ownerId,
        runId,
        workerId: worker.id,
        workerSessionId: worker.sessionId,
        workerConversationId: worker.conversationId,
        elapsedMs: Date.now() - tStart,
        workerState: worker.state,
        selectedModel: workerMeta?.selectedModel ?? null,
        modelOk,
        effortOk,
        hasName,
        hasVersion,
        reportCount: reports.length,
        acknowledged: ackRes.body?.acknowledged ?? [],
        reportPreview: combinedText.slice(0, 400)
      };
      if (!passed) {
        const err = new Error(`T5c FAIL (name=${hasName}, version=${hasVersion}, model=${obsModel}, effort=${obsEffort}, ack=${ackRes.status})`);
        err.code = 'T5C_ASSERT_FAIL';
        throw err;
      }
      logStep(`T5c PASS (worker=${worker.id}, model=${obsModel}/${obsEffort}, ${summary.results.T5c.elapsedMs}ms)`);
    }

    // T7: Graceful Quit -> Same-Build Reopen -> Final Graceful Quit -> Post Probe
    if (steps.includes('T7')) {
      logStep('Running T7 (graceful quit #1, same-build reopen, graceful quit #2, post probe)...');
      const quit1 = await api('POST', '/v1/app/quit', {});
      if (quit1.status !== 202 || quit1.body?.quitting !== true) {
        const err = new Error(`T7 quit #1 failed: HTTP ${quit1.status} ${JSON.stringify(quit1.body)}`);
        err.code = 'T7_QUIT1_FAIL';
        throw err;
      }
      const down1 = await waitForZeroGemForge(opts.quitTimeoutMs);
      if (!down1.ok) {
        const err = new Error(`T7 quit #1 did not exit cleanly (procs=${down1.procs}, ports=${down1.ports.join(',')})`);
        err.code = 'T7_QUIT1_TIMEOUT';
        throw err;
      }
      const prevPid = activePid;
      api = null;
      activePid = null;

      // Same-build reopen proving postQuitSameBuildReopen = OBSERVED and full 9/9 shutdown milestones.
      await sleep(1_000);
      const reopenLogStart = readAppLogSize(opts.appDataDir);
      spawnCandidate(opts.candidate);
      const ctl2 = await waitForControlApi(opts.appDataDir, opts.bootTimeoutMs, prevPid);
      api = ctl2.api;
      activePid = ctl2.pid;
      const bridgeWait2 = await waitForGeminiBridgeAndStamp(api, opts.appDataDir, expectedStamp, 25_000);
      if (!bridgeWait2.ok) {
        const err = new Error(`T7 reopen did not confirm paired bridge/extension stamp (paired=${bridgeWait2.status?.bridge?.paired}, present=${bridgeWait2.status?.bridge?.present}, stamp=${bridgeWait2.syncedStamp} vs ${expectedStamp})`);
        err.code = 'T7_REOPEN_BRIDGE_FAIL';
        throw err;
      }
      // Confirm app.log recorded the connected build stamp and local MCP server started so quit #2 logs `server stopped`.
      const stampLower = (expectedStamp || '').toLowerCase();
      const reopenReadyDeadline = Date.now() + 25_000;
      let reopenBuildLogged = false;
      let reopenServerStarted = false;
      while (Date.now() < reopenReadyDeadline) {
        const reopenLog = readAppLogSlice(opts.appDataDir, reopenLogStart);
        const lowerLog = reopenLog.toLowerCase();
        reopenBuildLogged = !stampLower ||
          lowerLog.includes(`connected (build ${stampLower})`) ||
          lowerLog.includes(`updated to build ${stampLower}`);
        const st2 = await api('GET', '/v1/status').catch(() => null);
        const conn2 = st2?.body?.connection;
        reopenServerStarted =
          conn2?.state === 'connected' ||
          conn2?.state === 'connecting-tunnel' ||
          (typeof conn2?.detail === 'string' && conn2.detail.includes('Local MCP bridge ready')) ||
          lowerLog.includes('server listening') ||
          lowerLog.includes('mcp server listening');
        if (reopenBuildLogged && reopenServerStarted) break;
        await sleep(500);
      }
      if (!reopenBuildLogged || !reopenServerStarted) {
        const err = new Error(`T7 reopen readiness incomplete before quit #2 (buildLogged=${reopenBuildLogged}, serverStarted=${reopenServerStarted})`);
        err.code = 'T7_REOPEN_NOT_READY';
        throw err;
      }
      const sessionsRes = await api('GET', '/v1/sessions?limit=10');
      const restoredTotal = sessionsRes.body?.total ?? 0;

      // Let startup settle briefly before graceful quit #2.
      await sleep(1_500);
      const quit2 = await api('POST', '/v1/app/quit', {});
      if (quit2.status !== 202 || quit2.body?.quitting !== true) {
        const err = new Error(`T7 quit #2 failed: HTTP ${quit2.status} ${JSON.stringify(quit2.body)}`);
        err.code = 'T7_QUIT2_FAIL';
        throw err;
      }
      const down2 = await waitForZeroGemForge(opts.quitTimeoutMs);
      if (!down2.ok) {
        const err = new Error(`T7 quit #2 did not exit cleanly (procs=${down2.procs}, ports=${down2.ports.join(',')})`);
        err.code = 'T7_QUIT2_TIMEOUT';
        throw err;
      }
      api = null;
      activePid = null;

      if (opts.restoreConfigFlags && (configState?.modified || fs.existsSync(backupPath))) {
        summary.configRestore.restored = restoreControlApiInConfig(opts.appDataDir, configState?.original ?? null, backupPath);
      }

      const postProbe = runT7Probe(
        opts,
        'post',
        path.join(opts.outDir, `t7-${receiptSpec.candidate}-post-${runTag}.json`),
        ['--require-durability-reopen']
      );
      summary.results.T7 = {
        verdict: postProbe.ok ? 'PASS' : 'FAIL',
        firstPid: prevPid,
        reopenPid: ctl2.pid,
        restoredSessionsTotal: restoredTotal,
        postProbeVerdict: postProbe.verdict,
        proofSeparation: postProbe.proofSeparation,
        refusalReasons: postProbe.refusalReasons,
        postProbeReceipt: postProbe.receiptPath
      };
      if (!postProbe.ok) {
        const err = new Error(`T7 post-probe failed: ${postProbe.refusalReasons.join(', ')}`);
        err.code = 'T7_POST_PROBE_FAIL';
        throw err;
      }
      logStep(`T7 PASS (reopenPid=${ctl2.pid}, postQuitSameBuildReopen=${postProbe.proofSeparation?.postQuitSameBuildReopen})`);
    } else if (opts.restoreConfigFlags && (configState?.modified || fs.existsSync(backupPath))) {
      // Non-T7 clean run with --restore-config-flags: shut down app we launched and restore flags.
      if (api && steps.includes('T0')) {
        await api('POST', '/v1/app/quit', {});
        const down = await waitForZeroGemForge(opts.quitTimeoutMs);
        if (down.ok) {
          api = null;
          activePid = null;
        }
      }
      if (listGemForgeProcesses().length === 0) {
        summary.configRestore.restored = restoreControlApiInConfig(opts.appDataDir, configState?.original ?? null, backupPath);
      }
    }

    summary.ok = true;
    summary.verdict = 'PASS';
  } catch (err) {
    const code = err?.code || 'CANARY_ERROR';
    summary.ok = false;
    summary.blockedCode = String(code).startsWith('BLOCKED_') || code === 'BUDGET_EXHAUSTED' || code === 'BRIDGE_UNPAIRED' ? code : null;
    summary.verdict = summary.blockedCode ?? 'FAIL';
    summary.error = err instanceof Error ? err.message : String(err);
    logStep(`Canary ended with verdict=${summary.verdict}: ${summary.error}`);

    // Attempt graceful shutdown if GemForge was launched by this script and is still responding.
    if (api && steps.includes('T0')) {
      try {
        await api('POST', '/v1/app/quit', {});
        await waitForZeroGemForge(opts.quitTimeoutMs);
      } catch {
        // Leave process state observable without ever force-killing.
      }
    }
    if (opts.restoreConfigFlags && !summary.configRestore.restored && (configState?.modified || fs.existsSync(backupPath))) {
      if (listGemForgeProcesses().length === 0) {
        summary.configRestore.restored = restoreControlApiInConfig(opts.appDataDir, configState?.original ?? null, backupPath);
      }
    }
  } finally {
    summary.finishedUtc = nowIso();
    summary.budget = {
      ledgerPath: opts.ledger,
      geminiSendsUsed: ledger.geminiSendsUsed,
      geminiSendsMax: ledger.geminiSendsMax,
      gptSendsUsed: ledger.gptSendsUsed,
      gptSendsMax: ledger.gptSendsMax
    };
    const summaryPath = path.join(opts.outDir, `canary-summary-${receiptSpec.candidate}-${runTag}.json`);
    atomicWriteJson(summaryPath, summary);
    console.log(JSON.stringify({ ...summary, summaryPath }, null, 2));
  }

  process.exit(summary.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(SELF_PATH).toLowerCase()) {
  main().catch((err) => {
    console.error(`FATAL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
