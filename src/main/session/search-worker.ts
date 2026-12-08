/**
 * Off-thread SQLite FTS5 search accelerator using Node's built-in `node:sqlite`
 * inside a `node:worker_threads` eval Worker.
 *
 * Uses an inline JS source string (`{ eval: true }`) so it works identically under
 * Vitest, `electron-vite`, and packaged `app.asar` without extra bundler entries.
 * Opens an in-memory database (`:memory:`) to avoid Windows file locks in temp/test
 * directories, and uses FTS5 `trigram` tokenization over `foldCase`-normalized text
 * so every substring query of length >= 3 matches with zero false negatives.
 */
import { Worker } from 'node:worker_threads';

export interface SearchWorkerDocRow {
  id: string;
  stamp: string;
  text: string;
}

export interface SearchWorkerStats {
  memoryUsage: NodeJS.MemoryUsage;
  resourceUsage: NodeJS.ResourceUsage;
  docCount: number;
  epoch: number;
}

interface WorkerResponse {
  reqId: number;
  ok: boolean;
  unavailable?: boolean;
  truncated?: boolean;
  rows?: Array<[string, string]>;
  memoryUsage?: NodeJS.MemoryUsage;
  resourceUsage?: NodeJS.ResourceUsage;
  docCount?: number;
  epoch?: number;
}

const INLINE_WORKER_SOURCE = `'use strict';
const { parentPort } = require('node:worker_threads');

function foldCase(text) {
  return text.replace(/[A-Z]+|[^\\x00-\\x7f]/gu, function (chunk) {
    if (chunk.charCodeAt(0) < 0x80) return chunk.toLowerCase();
    const lower = chunk.toLowerCase();
    const base = lower.length === chunk.length ? lower : chunk;
    const bare = base.normalize('NFD').replace(/\\p{M}+/gu, '').toLowerCase();
    return bare.length === chunk.length ? bare : base;
  });
}

let db = null;
let selectMeta = null;
let insertFts = null;
let deleteFtsByRowid = null;
let upsertMeta = null;
let deleteMeta = null;
let countMeta = null;
let queryFts = null;
let available = false;

try {
  const sqlite = require('node:sqlite');
  if (sqlite && typeof sqlite.DatabaseSync === 'function') {
    db = new sqlite.DatabaseSync(':memory:');
    db.exec(
      "CREATE VIRTUAL TABLE fts_docs USING fts5(id UNINDEXED, stamp UNINDEXED, body, tokenize='trigram');" +
      "CREATE TABLE doc_meta (id TEXT PRIMARY KEY, stamp TEXT NOT NULL, row_id INTEGER NOT NULL);"
    );
    selectMeta = db.prepare('SELECT stamp, row_id FROM doc_meta WHERE id = ?');
    insertFts = db.prepare('INSERT INTO fts_docs (id, stamp, body) VALUES (?, ?, ?)');
    deleteFtsByRowid = db.prepare('DELETE FROM fts_docs WHERE rowid = ?');
    upsertMeta = db.prepare(
      'INSERT INTO doc_meta (id, stamp, row_id) VALUES (?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET stamp = excluded.stamp, row_id = excluded.row_id'
    );
    deleteMeta = db.prepare('DELETE FROM doc_meta WHERE id = ?');
    countMeta = db.prepare('SELECT COUNT(*) AS count FROM doc_meta');
    queryFts = db.prepare('SELECT id, stamp FROM fts_docs WHERE fts_docs MATCH ? LIMIT ?');
    available = true;
  }
} catch (_) {
  available = false;
  db = null;
}

function upsertOne(id, stamp, text) {
  const existing = selectMeta.get(id);
  if (existing && existing.stamp === stamp) return;
  if (existing) {
    deleteFtsByRowid.run(existing.row_id);
  }
  const info = insertFts.run(id, stamp, foldCase(typeof text === 'string' ? text : ''));
  upsertMeta.run(id, stamp, Number(info.lastInsertRowid));
}

function deleteOne(id) {
  const existing = selectMeta.get(id);
  if (!existing) return;
  deleteFtsByRowid.run(existing.row_id);
  deleteMeta.run(id);
}

if (parentPort) {
  parentPort.on('message', function (msg) {
    if (!msg || typeof msg.reqId !== 'number') return;
    const reqId = msg.reqId;
    if (!available || !db) {
      parentPort.postMessage({ reqId, ok: false, unavailable: true });
      return;
    }
    try {
      switch (msg.op) {
        case 'upsert': {
          db.exec('BEGIN');
          try {
            upsertOne(msg.id, msg.stamp, msg.text);
            db.exec('COMMIT');
          } catch (err) {
            try { db.exec('ROLLBACK'); } catch (_) {}
            throw err;
          }
          parentPort.postMessage({ reqId, ok: true });
          return;
        }
        case 'upsertBatch': {
          const rows = Array.isArray(msg.rows) ? msg.rows : [];
          if (rows.length > 0) {
            db.exec('BEGIN');
            try {
              for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                if (row && typeof row.id === 'string' && typeof row.stamp === 'string') {
                  upsertOne(row.id, row.stamp, row.text);
                }
              }
              db.exec('COMMIT');
            } catch (err) {
              try { db.exec('ROLLBACK'); } catch (_) {}
              throw err;
            }
          }
          parentPort.postMessage({ reqId, ok: true });
          return;
        }
        case 'delete': {
          db.exec('BEGIN');
          try {
            deleteOne(msg.id);
            db.exec('COMMIT');
          } catch (err) {
            try { db.exec('ROLLBACK'); } catch (_) {}
            throw err;
          }
          parentPort.postMessage({ reqId, ok: true });
          return;
        }
        case 'reset': {
          db.exec('BEGIN');
          try {
            db.exec('DELETE FROM fts_docs; DELETE FROM doc_meta;');
            db.exec('COMMIT');
          } catch (err) {
            try { db.exec('ROLLBACK'); } catch (_) {}
            throw err;
          }
          parentPort.postMessage({ reqId, ok: true });
          return;
        }
        case 'query': {
          const limit = Math.max(1, Math.min(10000, Number(msg.limit) || 200));
          const matched = queryFts.all(String(msg.ftsQuery || ''), limit + 1);
          if (matched.length > limit) {
            parentPort.postMessage({ reqId, ok: true, truncated: true, rows: [] });
            return;
          }
          const rows = new Array(matched.length);
          for (let i = 0; i < matched.length; i++) {
            rows[i] = [matched[i].id, matched[i].stamp];
          }
          parentPort.postMessage({ reqId, ok: true, truncated: false, rows });
          return;
        }
        case 'stats': {
          const row = countMeta.get();
          const docCount = row && typeof row.count === 'number' ? row.count : Number(row && row.count ? row.count : 0);
          parentPort.postMessage({
            reqId,
            ok: true,
            memoryUsage: process.memoryUsage(),
            resourceUsage: process.resourceUsage(),
            docCount,
            epoch: Number(msg.epoch) || 0
          });
          return;
        }
        default:
          parentPort.postMessage({ reqId, ok: false });
      }
    } catch (_) {
      parentPort.postMessage({ reqId, ok: false });
    }
  });
}
`;

let worker: Worker | null = null;
let workerEpoch = 0;
let workerUnavailable = false;
let nextReqId = 1;
const pending = new Map<number, (res: WorkerResponse | null) => void>();

/**
 * Monotonic incarnation id of the active in-memory SQLite FTS5 worker (`0` when no worker is live).
 * Increments whenever a worker spawns or exits so `search.ts` never trusts stale `workerSyncedStamps`
 * against a freshly respawned empty `:memory:` DB.
 */
export function currentSearchWorkerEpoch(): number {
  return worker && !workerUnavailable ? workerEpoch : 0;
}

/** True when `node:sqlite` / worker creation failed permanently on this runtime. */
export function isSearchWorkerUnavailable(): boolean {
  return workerUnavailable;
}

function failAllPending(): void {
  const callbacks = [...pending.values()];
  pending.clear();
  for (const resolve of callbacks) {
    resolve(null);
  }
}

function ensureWorker(): Worker | null {
  if (workerUnavailable) return null;
  if (worker) return worker;
  try {
    const instance = new Worker(INLINE_WORKER_SOURCE, { eval: true });
    const instanceEpoch = ++workerEpoch;
    instance.unref();
    instance.on('message', (msg: WorkerResponse) => {
      if (!msg || typeof msg.reqId !== 'number') return;
      if (msg.unavailable) {
        workerUnavailable = true;
      }
      const resolve = pending.get(msg.reqId);
      if (!resolve) return;
      pending.delete(msg.reqId);
      if (pending.size === 0 && worker === instance) {
        instance.unref();
      }
      resolve(msg);
    });
    instance.on('error', () => {
      if (worker === instance) {
        worker = null;
        if (workerEpoch === instanceEpoch) workerEpoch += 1;
        workerUnavailable = true;
        failAllPending();
      }
    });
    instance.on('exit', () => {
      if (worker === instance) {
        worker = null;
        if (workerEpoch === instanceEpoch) workerEpoch += 1;
        failAllPending();
      }
    });
    worker = instance;
    return instance;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function sendRequest(payload: Record<string, unknown>): Promise<WorkerResponse | null> {
  const instance = ensureWorker();
  if (!instance) return Promise.resolve(null);
  const reqId = nextReqId++;
  return new Promise<WorkerResponse | null>((resolve) => {
    if (pending.size === 0) instance.ref();
    pending.set(reqId, resolve);
    try {
      instance.postMessage({ ...payload, reqId });
    } catch {
      pending.delete(reqId);
      if (pending.size === 0 && worker === instance) instance.unref();
      resolve(null);
    }
  });
}

export async function upsertSearchWorkerDoc(id: string, stamp: string, text: string): Promise<number> {
  const instance = ensureWorker();
  if (!instance) return 0;
  const epoch = workerEpoch;
  const res = await sendRequest({ op: 'upsert', id, stamp, text });
  return res?.ok && worker === instance && workerEpoch === epoch ? epoch : 0;
}

export async function upsertSearchWorkerBatch(rows: readonly SearchWorkerDocRow[]): Promise<number> {
  if (rows.length === 0) return currentSearchWorkerEpoch();
  const instance = ensureWorker();
  if (!instance) return 0;
  const epoch = workerEpoch;
  const res = await sendRequest({ op: 'upsertBatch', rows });
  return res?.ok && worker === instance && workerEpoch === epoch ? epoch : 0;
}

export async function deleteSearchWorkerDoc(id: string): Promise<void> {
  if (!worker) return;
  await sendRequest({ op: 'delete', id });
}

export async function resetSearchWorker(): Promise<void> {
  if (!worker) return;
  await sendRequest({ op: 'reset' });
}

/** Returns live memory/CPU/document telemetry from the active search worker, or `null` if none is running. */
export async function getSearchWorkerStats(): Promise<SearchWorkerStats | null> {
  if (workerUnavailable || !worker) return null;
  const instance = worker;
  const epochBefore = workerEpoch;
  const res = await sendRequest({ op: 'stats', epoch: epochBefore });
  if (
    !res ||
    !res.ok ||
    res.unavailable ||
    !res.memoryUsage ||
    !res.resourceUsage ||
    typeof res.docCount !== 'number' ||
    worker !== instance ||
    workerEpoch !== epochBefore
  ) {
    return null;
  }
  return {
    memoryUsage: res.memoryUsage,
    resourceUsage: res.resourceUsage,
    docCount: res.docCount,
    epoch: epochBefore
  };
}

/**
 * Test seam: forcefully terminates the live SQLite FTS5 worker thread to simulate a mid-batch
 * crash. Bumps `workerEpoch`, fails pending requests cleanly, and leaves `workerUnavailable`
 * false so the next query/upsert respawns cleanly.
 */
export async function terminateSearchWorkerForTests(): Promise<void> {
  const instance = worker;
  if (!instance) return;
  const instanceEpoch = workerEpoch;
  worker = null;
  if (workerEpoch === instanceEpoch) workerEpoch += 1;
  failAllPending();
  try {
    await instance.terminate();
  } catch {
    // Worker may already be exiting.
  }
}

/**
 * Queries the off-thread FTS5 trigram index for sessions whose folded body matches
 * `terms` (all terms when `mode === 'and'`, any term when `mode === 'or'`).
 * Returns `Map<sessionId, stamp>` when an exhaustive candidate set was returned
 * against the same live worker incarnation, or `null` when the worker is unavailable,
 * restarted mid-query, terms are ineligible, or results hit `limit`.
 */
export async function querySearchWorkerCandidates(
  terms: readonly string[],
  limit: number,
  mode: 'and' | 'or' = 'and'
): Promise<Map<string, string> | null> {
  if (workerUnavailable || !worker || terms.length === 0 || limit <= 0) return null;
  const epochBefore = workerEpoch;
  const quoted: string[] = [];
  for (const term of terms) {
    if (term.length < 3 || !/^[a-z0-9_]+$/i.test(term)) return null;
    quoted.push(`"${term.toLowerCase()}"`);
  }
  const ftsQuery = quoted.join(mode === 'or' ? ' OR ' : ' AND ');
  const res = await sendRequest({ op: 'query', ftsQuery, limit });
  if (!res || !res.ok || res.unavailable || res.truncated || !Array.isArray(res.rows) ||
      workerEpoch !== epochBefore || !worker) {
    return null;
  }
  const out = new Map<string, string>();
  for (const [id, stamp] of res.rows) {
    out.set(id, stamp);
  }
  return out;
}
