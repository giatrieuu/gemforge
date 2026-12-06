#!/usr/bin/env node
/**
 * Scoped loopback worker-delegation helper for GemForge AGY Prime runs.
 *
 * Reads the ephemeral per-run ticket at `process.env.GF_WORKER_TICKET` strictly in memory
 * (never prints or logs the bearer token) and speaks only to GemForge's scoped 127.0.0.1 broker
 * for the owning AGY Prime session. Zero external dependencies; OS-portable.
 *
 * Usage:
 *   node gf-workers.mjs status
 *   node gf-workers.mjs spawn --spec <spec.json> [--wait <seconds>]
 *   node gf-workers.mjs spawn --json '{"workers":[...]}' [--wait <seconds>]
 *   node gf-workers.mjs message --to worker-1 --text "..." [--wait <seconds>]
 *   node gf-workers.mjs message --spec <msg.json> [--wait <seconds>]
 *   node gf-workers.mjs reports [--ack]
 *   node gf-workers.mjs ack --ids id1,id2
 *   node gf-workers.mjs resume-queued --worker worker-1 [--run-id <uuid>]
 */
import fs from 'node:fs';
import http from 'node:http';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function die(message, details = null, code = 1) {
  const payload = details ? { ok: false, error: message, details } : { ok: false, error: message };
  process.stderr.write(JSON.stringify(payload) + '\n');
  process.exit(code);
}

function readArg(args, flag) {
  const eq = `${flag}=`;
  for (let i = 0; i < args.length; i++) {
    const cur = args[i];
    if (cur === flag) return args[i + 1] ?? null;
    if (cur.startsWith(eq)) return cur.slice(eq.length);
  }
  return null;
}

function hasFlag(args, flag) {
  return args.includes(flag);
}

function loadTicket() {
  const ticketPath = String(process.env.GF_WORKER_TICKET ?? '').trim();
  if (!ticketPath) die('missing_worker_ticket', 'GF_WORKER_TICKET environment variable is not set.');
  let raw;
  try {
    raw = fs.readFileSync(ticketPath, 'utf8');
  } catch (err) {
    die('unreadable_worker_ticket', err instanceof Error ? err.message : String(err));
  }
  let ticket;
  try {
    ticket = JSON.parse(raw);
  } catch {
    die('invalid_worker_ticket', 'Ticket JSON could not be parsed.');
  }
  if (!ticket || ticket.host !== '127.0.0.1' || !Number.isInteger(ticket.port) || ticket.port <= 0 || ticket.port > 65535 || typeof ticket.token !== 'string' || !ticket.token) {
    die('invalid_worker_ticket', 'Ticket is missing required loopback endpoint fields.');
  }
  return {
    host: '127.0.0.1',
    port: ticket.port,
    token: ticket.token,
    runId: typeof ticket.defaultRunId === 'string' ? ticket.defaultRunId : undefined
  };
}

function requestJson(ticket, method, route, body = null, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      {
        host: ticket.host,
        port: ticket.port,
        path: route,
        method,
        headers: {
          authorization: `Bearer ${ticket.token}`,
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
            : {})
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = text;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            /* keep raw text */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on('error', (err) => reject(err));
    req.on('timeout', () => req.destroy(new Error(`Request timed out: ${method} ${route}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function readSpecBody(args) {
  const specPath = readArg(args, '--spec');
  const inlineJson = readArg(args, '--json');
  if (specPath && inlineJson) die('invalid_args', 'Pass either --spec or --json, not both.');
  const raw = specPath
    ? fs.readFileSync(specPath, 'utf8')
    : inlineJson;
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    die('invalid_json', err instanceof Error ? err.message : String(err));
  }
}

async function waitForReports(ticket, runId, expectedWorkers, waitSec, autoAck) {
  const deadline = Date.now() + Math.max(5, Math.min(waitSec, 540)) * 1000;
  const collected = new Map();
  const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
  while (Date.now() < deadline) {
    const rep = await requestJson(ticket, 'GET', `/workers/reports${query}`);
    if (rep.status >= 200 && rep.status < 300 && Array.isArray(rep.body?.messages)) {
      const ackIds = [];
      for (const msg of rep.body.messages) {
        if (msg?.id && !collected.has(msg.id)) {
          collected.set(msg.id, msg);
        }
        if (autoAck && msg?.id) ackIds.push(msg.id);
      }
      if (autoAck && ackIds.length > 0) {
        await requestJson(ticket, 'POST', '/workers/ack', { ...(runId ? { runId } : {}), messageIds: ackIds });
      }
    }
    const st = await requestJson(ticket, 'GET', `/workers${query}`);
    const workers = Array.isArray(st.body?.workers) ? st.body.workers : [];
    const tracked = expectedWorkers.length > 0
      ? workers.filter((w) => expectedWorkers.includes(w.id))
      : workers;
    const allSettled =
      tracked.length > 0 &&
      tracked.every((w) => !['starting', 'running', 'working', 'queued', 'waking'].includes(String(w.state)));
    const reporters = new Set([...collected.values()].map((m) => m.from));
    const allReported = expectedWorkers.length > 0 && expectedWorkers.every((id) => reporters.has(id));
    if (allReported || (allSettled && collected.size > 0)) {
      return { settled: true, timedOut: false, workers, reports: [...collected.values()] };
    }
    if (allSettled) {
      await sleep(2_500);
      const finalRep = await requestJson(ticket, 'GET', `/workers/reports${query}`);
      if (finalRep.status >= 200 && finalRep.status < 300 && Array.isArray(finalRep.body?.messages)) {
        const finalAckIds = [];
        for (const msg of finalRep.body.messages) {
          if (msg?.id) {
            collected.set(msg.id, msg);
            if (autoAck) finalAckIds.push(msg.id);
          }
        }
        if (autoAck && finalAckIds.length > 0) {
          await requestJson(ticket, 'POST', '/workers/ack', { ...(runId ? { runId } : {}), messageIds: finalAckIds });
        }
      }
      return { settled: true, timedOut: false, workers, reports: [...collected.values()] };
    }
    await sleep(3_000);
  }
  const finalStatus = await requestJson(ticket, 'GET', `/workers${query}`).catch(() => ({ body: {} }));
  return {
    settled: false,
    timedOut: true,
    workers: Array.isArray(finalStatus.body?.workers) ? finalStatus.body.workers : [],
    reports: [...collected.values()]
  };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(
      'Commands: status | spawn --spec <file> | message --to <worker-N> --text <msg> | reports [--ack] | ack --ids <a,b> | resume-queued --worker <worker-N>\n'
    );
    return;
  }
  const ticket = loadTicket();
  const runIdArg = readArg(rest, '--run-id') ?? undefined;
  const waitRaw = readArg(rest, '--wait');
  const waitSec = waitRaw !== null ? Number(waitRaw) : 0;

  if (command === 'status') {
    const q = runIdArg ? `?runId=${encodeURIComponent(runIdArg)}` : '';
    const res = await requestJson(ticket, 'GET', `/workers${q}`);
    if (res.status < 200 || res.status >= 300) die(`http_${res.status}`, res.body);
    process.stdout.write(JSON.stringify({ ok: true, ...res.body }, null, 2) + '\n');
    return;
  }

  if (command === 'spawn') {
    const body = readSpecBody(rest);
    if (!body || typeof body !== 'object') die('invalid_args', 'Provide --spec <file.json> or --json <payload>.');
    if (runIdArg && !body.runId) body.runId = runIdArg;
    const res = await requestJson(ticket, 'POST', '/workers/spawn', body, 60_000);
    if (res.status < 200 || res.status >= 300) die(`http_${res.status}`, res.body);
    if (Number.isFinite(waitSec) && waitSec > 0) {
      const ids = Array.isArray(res.body?.workers) ? res.body.workers.map((w) => w.id) : [];
      const waited = await waitForReports(ticket, res.body?.runId ?? body.runId, ids, waitSec, true);
      process.stdout.write(JSON.stringify({ ok: true, spawned: res.body, ...waited }, null, 2) + '\n');
      return;
    }
    process.stdout.write(JSON.stringify({ ok: true, ...res.body }, null, 2) + '\n');
    return;
  }

  if (command === 'message') {
    let body = readSpecBody(rest);
    if (!body) {
      const to = readArg(rest, '--to');
      const text = readArg(rest, '--text');
      const label = readArg(rest, '--label');
      if (!to || !text) die('invalid_args', 'Provide --spec/--json or both --to <worker-N> and --text <msg>.');
      body = { messages: [{ to, text, ...(label ? { label } : {}) }] };
    }
    if (runIdArg && !body.runId) body.runId = runIdArg;
    const res = await requestJson(ticket, 'POST', '/workers/message', body, 45_000);
    if (res.status < 200 || res.status >= 300) die(`http_${res.status}`, res.body);
    if (Number.isFinite(waitSec) && waitSec > 0) {
      const ids = Array.isArray(body.messages) ? [...new Set(body.messages.map((m) => m.to))] : [];
      const waited = await waitForReports(ticket, res.body?.runId ?? body.runId, ids, waitSec, true);
      process.stdout.write(JSON.stringify({ ok: true, sent: res.body, ...waited }, null, 2) + '\n');
      return;
    }
    process.stdout.write(JSON.stringify({ ok: true, ...res.body }, null, 2) + '\n');
    return;
  }

  if (command === 'reports') {
    const q = runIdArg ? `?runId=${encodeURIComponent(runIdArg)}` : '';
    const res = await requestJson(ticket, 'GET', `/workers/reports${q}`);
    if (res.status < 200 || res.status >= 300) die(`http_${res.status}`, res.body);
    const messages = Array.isArray(res.body?.messages) ? res.body.messages : [];
    let acked = 0;
    if (hasFlag(rest, '--ack') && messages.length > 0) {
      const messageIds = messages.map((m) => m.id).filter(Boolean);
      const ackRes = await requestJson(ticket, 'POST', '/workers/ack', { ...(runIdArg ? { runId: runIdArg } : {}), messageIds });
      if (ackRes.status >= 200 && ackRes.status < 300) acked = messageIds.length;
    }
    process.stdout.write(JSON.stringify({ ok: true, messages, acked }, null, 2) + '\n');
    return;
  }

  if (command === 'ack') {
    const rawIds = readArg(rest, '--ids');
    const messageIds = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (!messageIds.length) die('invalid_args', 'Provide --ids id1,id2');
    const res = await requestJson(ticket, 'POST', '/workers/ack', { ...(runIdArg ? { runId: runIdArg } : {}), messageIds });
    if (res.status < 200 || res.status >= 300) die(`http_${res.status}`, res.body);
    process.stdout.write(JSON.stringify({ ok: true, ...res.body }, null, 2) + '\n');
    return;
  }

  if (command === 'resume-queued') {
    const workerId = readArg(rest, '--worker');
    if (!workerId) die('invalid_args', 'Provide --worker worker-N');
    const res = await requestJson(ticket, 'POST', '/workers/resume-queued', { ...(runIdArg ? { runId: runIdArg } : {}), workerId });
    if (res.status < 200 || res.status >= 300) die(`http_${res.status}`, res.body);
    process.stdout.write(JSON.stringify({ ok: true, ...res.body }, null, 2) + '\n');
    return;
  }

  die('unknown_command', `Unsupported command: ${command}`);
}

main().catch((err) => {
  die('transport_error', err instanceof Error ? err.message : String(err));
});
