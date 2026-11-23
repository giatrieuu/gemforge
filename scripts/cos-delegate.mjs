/**
 * Autonomous Antigravity <-> Chat On Steroids (CoS) Local Control API Bridge.
 *
 * Uses CoS's official built-in loopback listener (%APPDATA%\chat-on-steroids\control-api)
 * so Antigravity running in E:\Project\gemforge can delegate heavy coding, testing, and
 * cross-review directly to CoS GPT-6 Thinking Extra High and Gemini Neon High workers
 * without manual user copy-pasting or concurrent file conflicts.
 *
 * Security invariants:
 *   - Reads control-api/token strictly in memory for 127.0.0.1 Bearer auth; NEVER prints,
 *     logs, or writes the token anywhere.
 *   - Never writes to %APPDATA%\chat-on-steroids or E:\Project\chat-on-steroids-gemini.
 *   - Always auto-ACKs retrieved worker reports with a fresh per-run lowercase UUID ownerId,
 *     leaving historical CoS queues untouched.
 *
 * Usage:
 *   node scripts/cos-delegate.mjs health
 *   node scripts/cos-delegate.mjs spawn --spec <spec.json>
 *   node scripts/cos-delegate.mjs message --spec <spec.json>
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import path from 'node:path';

const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKER_ID_RE = /^worker-[1-9][0-9]{0,5}$/;
const MAX_TASK_CHARS = 4_000;
const POLL_INTERVAL_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 900_000;

function controlApiDir() {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('COS_APPDATA_UNAVAILABLE');
  return path.join(appData, 'chat-on-steroids', 'control-api');
}

function loadEndpointAndAuth() {
  const dir = controlApiDir();
  const endpointFile = path.join(dir, 'endpoint.json');
  const tokenFile = path.join(dir, 'token');
  if (!fs.existsSync(endpointFile) || !fs.existsSync(tokenFile)) {
    return null;
  }
  const endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
  const bearerToken = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!Number.isInteger(endpoint?.port) || endpoint.port < 1 || !bearerToken) {
    return null;
  }
  return { port: endpoint.port, bearerToken };
}

function requestControlApi(conn, method, route, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port: conn.port,
      path: route,
      method,
      headers: {
        Host: `127.0.0.1:${conn.port}`,
        Authorization: `Bearer ${conn.bearerToken}`,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {})
      },
      timeout: 20_000
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* retain raw */ }
        resolve({ status: res.statusCode ?? 0, body: json, raw: text });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`CONTROL_API_TIMEOUT:${method}:${route}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function argValue(flag) {
  const direct = process.argv.find(arg => arg.startsWith(`${flag}=`));
  if (direct) return direct.slice(flag.length + 1);
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : null;
}

function clipPreview(text, maxChars = 400) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars)}…`;
}

async function acknowledgeReports(conn, ownerId, runId) {
  const rep = await requestControlApi(conn, 'GET', `/v1/workers/${ownerId}/reports?runId=${encodeURIComponent(runId)}`);
  if (rep.status !== 200) {
    return { messages: [], acknowledged: [], reportFetchError: `HTTP_${rep.status}` };
  }
  const messages = Array.isArray(rep.body?.messages) ? rep.body.messages : [];
  const messageIds = messages.map(m => m?.id).filter(id => typeof id === 'string' && id.length > 0);
  let acknowledged = [];
  if (messageIds.length > 0) {
    const ackRes = await requestControlApi(conn, 'POST', `/v1/workers/${ownerId}/ack`, { runId, messageIds });
    if (ackRes.status === 200 && Array.isArray(ackRes.body?.acknowledged)) {
      acknowledged = ackRes.body.acknowledged;
    }
  }
  return { messages, acknowledged, reportFetchError: null };
}

async function pollUntilSettled(conn, ownerId, runId, targetWorkerIds, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastSnap = '';
  const history = [];
  let workers = [];
  let timedOut = false;

  while (Date.now() < deadline) {
    const res = await requestControlApi(conn, 'GET', `/v1/workers/${ownerId}?runId=${encodeURIComponent(runId)}`);
    if (res.status !== 200) {
      throw new Error(`WORKER_STATUS_HTTP_${res.status}:${clipPreview(res.raw, 200)}`);
    }
    workers = Array.isArray(res.body?.workers) ? res.body.workers : [];
    const snap = workers.map(w => `${w.id}:${w.state}:${w.conversationId ?? 'none'}:p${w.pending}`).join(' | ');
    if (snap !== lastSnap) {
      const stamp = new Date().toISOString();
      history.push({ atUtc: stamp, snapshot: snap });
      console.log(`[cos-delegate] ${stamp} ${snap}`);
      lastSnap = snap;
    }
    const relevant = targetWorkerIds
      ? workers.filter(w => targetWorkerIds.includes(w.id))
      : workers;
    const allTargetsPresent = targetWorkerIds ? relevant.length === targetWorkerIds.length : relevant.length > 0;
    const settled = allTargetsPresent && relevant.every(w => (w.state === 'sleeping' || w.state === 'failed') && Number(w.pending ?? 0) === 0);
    if (settled) {
      const acked = await acknowledgeReports(conn, ownerId, runId);
      const anyFailed = relevant.some(w => w.state === 'failed');
      return {
        ok: !anyFailed,
        reason: anyFailed ? 'worker_failed' : 'completed',
        ownerId,
        runId,
        workers,
        history,
        ...acked
      };
    }
    await sleep(POLL_INTERVAL_MS);
  }

  timedOut = true;
  const finalStatus = await requestControlApi(conn, 'GET', `/v1/workers/${ownerId}?runId=${encodeURIComponent(runId)}`).catch(() => null);
  if (finalStatus?.status === 200 && Array.isArray(finalStatus.body?.workers)) {
    workers = finalStatus.body.workers;
  }
  const acked = await acknowledgeReports(conn, ownerId, runId).catch(err => ({
    messages: [],
    acknowledged: [],
    reportFetchError: String(err?.message || err)
  }));
  return {
    ok: false,
    timedOut,
    reason: 'poll_timeout',
    ownerId,
    runId,
    workers,
    history,
    ...acked
  };
}

function summarizeResult(result, resultFile) {
  return {
    ok: result.ok,
    reason: result.reason,
    ownerId: result.ownerId,
    runId: result.runId,
    resultFile,
    workers: (result.workers ?? []).map(w => ({
      id: w.id,
      label: w.label,
      state: w.state,
      conversationId: w.conversationId ?? null,
      pending: w.pending ?? 0
    })),
    acknowledgedCount: (result.acknowledged ?? []).length,
    messagesPreview: (result.messages ?? []).map(m => ({
      id: m.id,
      from: m.from,
      preview: clipPreview(m.text, 400)
    }))
  };
}

async function runHealth() {
  const conn = loadEndpointAndAuth();
  if (!conn) {
    console.log(JSON.stringify({ ok: false, running: false, reason: 'COS_CONTROL_API_NOT_RUNNING' }, null, 2));
    process.exitCode = 1;
    return;
  }
  try {
    const [healthRes, statusRes] = await Promise.all([
      requestControlApi(conn, 'GET', '/v1/health'),
      requestControlApi(conn, 'GET', '/v1/status')
    ]);
    if (healthRes.status !== 200 || statusRes.status !== 200) {
      console.log(JSON.stringify({
        ok: false,
        running: true,
        healthStatus: healthRes.status,
        statusStatus: statusRes.status
      }, null, 2));
      process.exitCode = 1;
      return;
    }
    const health = healthRes.body ?? {};
    const status = statusRes.body ?? {};
    const surfaces = Array.isArray(status.connection?.surfaces) ? status.connection.surfaces : [];
    const core = surfaces.find(s => s.id === 'core');
    const summary = {
      ok: Boolean(health.ok && health.actions?.enabled && status.bridge?.paired),
      appVersion: health.appVersion ?? status.appVersion ?? null,
      pid: health.pid ?? null,
      actionsEnabled: health.actions?.enabled === true,
      coreSurfaceState: core?.state ?? status.connection?.state ?? null,
      bridgePaired: status.bridge?.paired === true,
      bridgePresent: status.bridge?.present === true,
      runningToolCalls: status.toolCalls?.running ?? null
    };
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) process.exitCode = 1;
  } catch (err) {
    console.log(JSON.stringify({ ok: false, running: false, reason: String(err?.message || err) }, null, 2));
    process.exitCode = 1;
  }
}

async function runSpawn(specPath) {
  assert.ok(specPath, 'USAGE: node scripts/cos-delegate.mjs spawn --spec <spec.json>');
  const absSpec = path.resolve(specPath);
  const spec = JSON.parse(fs.readFileSync(absSpec, 'utf8').replace(/^\uFEFF/, ''));
  assert.ok(Array.isArray(spec.workers) && spec.workers.length >= 1 && spec.workers.length <= 8, 'SPEC_WORKERS_REQUIRED_1_TO_8');
  if (spec.context !== undefined) {
    assert.ok(typeof spec.context === 'string' && spec.context.length <= MAX_TASK_CHARS,
      `CONTEXT_EXCEEDS_${MAX_TASK_CHARS}_CHARS: reference /project/gemforge files by path instead of inline text.`);
  }
  spec.workers.forEach((w, i) => {
    assert.ok(typeof w.task === 'string' && w.task.trim().length > 0 && w.task.length <= MAX_TASK_CHARS,
      `WORKER_${i + 1}_TASK_INVALID_OR_OVER_${MAX_TASK_CHARS}_CHARS: reference /project/gemforge files via Core.read instead of pasting full code.`);
  });
  const ownerId = spec.ownerId ? String(spec.ownerId).toLowerCase() : randomUUID().toLowerCase();
  assert.match(ownerId, LOWER_UUID_RE, 'INVALID_OWNER_UUID');
  if (spec.runId !== undefined) assert.match(String(spec.runId), LOWER_UUID_RE, 'INVALID_RUN_UUID');

  const conn = loadEndpointAndAuth();
  if (!conn) throw new Error('COS_CONTROL_API_NOT_RUNNING: Start Chat On Steroids before delegating.');

  const payload = {
    ...(spec.runId ? { runId: spec.runId } : {}),
    ...(spec.context ? { context: spec.context } : {}),
    workers: spec.workers
  };
  const spawnRes = await requestControlApi(conn, 'POST', `/v1/workers/${ownerId}/spawn`, payload);
  if (spawnRes.status !== 202) {
    throw new Error(`COS_SPAWN_REFUSED_HTTP_${spawnRes.status}:${clipPreview(spawnRes.raw, 400)}`);
  }
  const runId = spawnRes.body?.runId;
  assert.ok(typeof runId === 'string' && LOWER_UUID_RE.test(runId), 'MISSING_SPAWN_RUN_ID');
  const createdIds = Array.isArray(spawnRes.body?.workers) ? spawnRes.body.workers.map(w => w.id) : null;
  const timeoutMs = Number.isInteger(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : DEFAULT_TIMEOUT_MS;

  const result = await pollUntilSettled(conn, ownerId, runId, createdIds, timeoutMs);
  const resultFile = `${absSpec}.result.json`;
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(summarizeResult(result, resultFile), null, 2));
  if (!result.ok) process.exitCode = 2;
}

async function runMessage(specPath) {
  assert.ok(specPath, 'USAGE: node scripts/cos-delegate.mjs message --spec <spec.json>');
  const absSpec = path.resolve(specPath);
  const spec = JSON.parse(fs.readFileSync(absSpec, 'utf8').replace(/^\uFEFF/, ''));
  const ownerId = String(spec.ownerId || '').toLowerCase();
  assert.match(ownerId, LOWER_UUID_RE, 'SPEC_OWNER_UUID_REQUIRED');
  if (spec.runId !== undefined) assert.match(String(spec.runId), LOWER_UUID_RE, 'INVALID_RUN_UUID');
  assert.ok(Array.isArray(spec.messages) && spec.messages.length >= 1 && spec.messages.length <= 16, 'SPEC_MESSAGES_REQUIRED_1_TO_16');
  const targets = [];
  spec.messages.forEach((m, i) => {
    assert.match(String(m.to || ''), WORKER_ID_RE, `MESSAGE_${i + 1}_TARGET_MUST_MATCH_worker-N`);
    assert.ok(typeof m.text === 'string' && m.text.trim().length > 0 && m.text.length <= MAX_TASK_CHARS,
      `MESSAGE_${i + 1}_TEXT_INVALID_OR_OVER_${MAX_TASK_CHARS}_CHARS`);
    if (!targets.includes(m.to)) targets.push(m.to);
  });

  const conn = loadEndpointAndAuth();
  if (!conn) throw new Error('COS_CONTROL_API_NOT_RUNNING: Start Chat On Steroids before delegating.');

  const payload = {
    ...(spec.runId ? { runId: spec.runId } : {}),
    messages: spec.messages
  };
  const msgRes = await requestControlApi(conn, 'POST', `/v1/workers/${ownerId}/message`, payload);
  if (msgRes.status !== 202) {
    throw new Error(`COS_MESSAGE_REFUSED_HTTP_${msgRes.status}:${clipPreview(msgRes.raw, 400)}`);
  }
  const runId = msgRes.body?.runId ?? spec.runId;
  assert.ok(typeof runId === 'string' && LOWER_UUID_RE.test(runId), 'MISSING_MESSAGE_RUN_ID');
  const timeoutMs = Number.isInteger(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : DEFAULT_TIMEOUT_MS;

  const result = await pollUntilSettled(conn, ownerId, runId, targets, timeoutMs);
  const resultFile = `${absSpec}.result.json`;
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(summarizeResult(result, resultFile), null, 2));
  if (!result.ok) process.exitCode = 2;
}

const command = process.argv[2];
if (command === 'health') {
  await runHealth();
} else if (command === 'spawn') {
  await runSpawn(argValue('--spec'));
} else if (command === 'message') {
  await runMessage(argValue('--spec'));
} else {
  console.error('Usage: node scripts/cos-delegate.mjs <health|spawn --spec <file>|message --spec <file>>');
  process.exitCode = 1;
}
