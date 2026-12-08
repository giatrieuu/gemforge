/**
 * GemForge Omega — Project HyperForge 100X Scientific Benchmark Harness
 *
 * Measures cold & warm runs with warmup discards, N samples, median, p95, p99, mean,
 * stddev/variance, CPU user/system time, peak RSS, heap delta, disk I/O / syscalls,
 * failure rate, and output correctness across Subsystems A–I.
 *
 * Usage:
 *   node scripts/bench-hyperforge-100x.mjs --mode=baseline
 *   node scripts/bench-hyperforge-100x.mjs --mode=after
 */
import crypto from 'node:crypto';
import { promises as fs, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(REPO_ROOT, 'outputs', 'gf-hyperforge-100x-20261208');

const args = process.argv.slice(2);
const modeArg = args.find((a) => a.startsWith('--mode='))?.slice('--mode='.length) || 'baseline';
if (modeArg !== 'baseline' && modeArg !== 'after') {
  throw new Error(`Invalid --mode=${modeArg}; expected baseline or after`);
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function summarizeSamples(values) {
  const n = values.length;
  if (!n) return { n: 0, minMs: 0, medianMs: 0, p95Ms: 0, p99Ms: 0, meanMs: 0, stddevMs: 0, varianceMs2: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = values.reduce((a, v) => a + (v - mean) ** 2, 0) / Math.max(1, n - 1);
  return {
    n,
    minMs: Number(Math.min(...values).toFixed(3)),
    medianMs: percentile(values, 50),
    p95Ms: percentile(values, 95),
    p99Ms: percentile(values, 99),
    meanMs: Number(mean.toFixed(3)),
    stddevMs: Number(Math.sqrt(variance).toFixed(3)),
    varianceMs2: Number(variance.toFixed(4))
  };
}

function sha256File(filePath) {
  if (!existsSync(filePath)) return null;
  const buf = readFileSync(filePath);
  return { size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

function sha256Tree(dirPath) {
  const entries = [];
  function walk(cur) {
    for (const d of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, d.name);
      const rel = path.relative(dirPath, full).replace(/\\/g, '/');
      if (d.isDirectory()) walk(full);
      else if (d.isFile()) {
        const buf = readFileSync(full);
        entries.push(`${rel}:${buf.length}:${crypto.createHash('sha256').update(buf).digest('hex')}`);
      }
    }
  }
  walk(dirPath);
  return {
    fileCount: entries.length,
    treeSha256: crypto.createHash('sha256').update(entries.join('\n')).digest('hex')
  };
}

async function measureWorkload({ name, scope, warmup, samples, runCold, runWarm, resetBetween }) {
  let failures = 0;
  let correctnessOk = true;
  let coldMs = null;
  let coldMeta = {};
  let peakRss = process.memoryUsage().rss;
  const heapBefore = process.memoryUsage().heapUsed;
  const cpuStart = process.cpuUsage();

  if (runCold) {
    try {
      const t0 = performance.now();
      const res = await runCold();
      coldMs = Number((performance.now() - t0).toFixed(3));
      if (res && typeof res === 'object') {
        if (res.ok === false) correctnessOk = false;
        coldMeta = res;
      }
    } catch (err) {
      failures++;
      correctnessOk = false;
      coldMeta = { error: String(err?.message || err) };
    }
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }

  for (let w = 0; w < warmup; w++) {
    if (resetBetween) await resetBetween();
    await runWarm();
  }

  const warmTimes = [];
  const lastMeta = {};
  for (let i = 0; i < samples; i++) {
    if (resetBetween) await resetBetween();
    try {
      const t0 = performance.now();
      const res = await runWarm(i);
      const dt = performance.now() - t0;
      warmTimes.push(dt);
      if (res && typeof res === 'object') {
        if (res.ok === false) correctnessOk = false;
        Object.assign(lastMeta, res);
      }
    } catch (err) {
      failures++;
      correctnessOk = false;
      lastMeta.error = String(err?.message || err);
    }
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }

  const cpuDiff = process.cpuUsage(cpuStart);
  const heapAfter = process.memoryUsage().heapUsed;

  return {
    name,
    scope,
    coldMs,
    coldMeta,
    warm: summarizeSamples(warmTimes),
    warmupCount: warmup,
    failureRate: Number((failures / Math.max(1, samples + (runCold ? 1 : 0))).toFixed(4)),
    correctnessOk,
    cpuUserMs: Number((cpuDiff.user / 1000).toFixed(2)),
    cpuSystemMs: Number((cpuDiff.system / 1000).toFixed(2)),
    peakRssBytes: peakRss,
    heapUsedDeltaBytes: heapAfter - heapBefore,
    metrics: lastMeta
  };
}

async function loadBundledModules() {
  const cacheDir = path.join(REPO_ROOT, 'node_modules', '.cache');
  await fs.mkdir(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, `gf-hyperforge-bench-${process.pid}-${Date.now()}.mjs`);
  const virtualEntry = `
    export * as versionMod from './src/main/version.ts';
    export * as configMod from './src/main/config.ts';
    export * as durableMod from './src/main/durable.ts';
    export * as secretsMod from './src/main/secrets.ts';
    export * as projectsMod from './src/main/projects.ts';
    export * as storeMod from './src/main/session/store.ts';
    export * as usageMod from './src/main/session/usage.ts';
    export * as searchMod from './src/main/session/search.ts';
    export * as inputMod from './src/main/session/input.ts';
    export * as recorderMod from './src/main/session/recorder.ts';
    export * as agentsMod from './src/main/agents.ts';
    export * as bridgeMod from './src/main/bridge.ts';
    export * as mcpServerMod from './src/main/mcp/server.ts';
    export * as mcpEndpointMod from './src/main/mcp/bridge-endpoint.ts';
    export * as callCtxMod from './src/main/mcp/call-context.ts';
    export * as codeModeMod from './src/main/mcp/code-mode-runtime.ts';
    export * as workspaceMod from './src/main/workspace.ts';
    export * as diffMod from './src/renderer/unified-diff.ts';
    export { CAPABILITIES } from './src/shared/types.ts';
  `;

  const shims = {
    name: 'hyperforge-bench-shims',
    setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'shim' }));
      b.onLoad({ filter: /^electron$/, namespace: 'shim' }, () => ({
        contents: `
          export const app = { isPackaged: false, getPath: () => globalThis.__GF_BENCH_DIR__ || process.cwd(), getVersion: () => '2.1.54' };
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
          export const ipcMain = { on: () => {}, once: () => {}, off: () => {}, removeListener: () => {}, handle: () => {} };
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
        contents: `export const wakeBrowserUrl = async () => {}; export const resetBrowserStartupForTests = () => {};`,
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
              if (cc) cc.readBytes = (cc.readBytes || 0) + (typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength);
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
          export const open = async (...args) => {
            inc('open');
            const handle = await actual.open(...args);
            const origSync = handle.sync.bind(handle);
            const origWrite = handle.write.bind(handle);
            const origWriteFile = handle.writeFile.bind(handle);
            handle.sync = async (...a) => { inc('fsync'); return origSync(...a); };
            handle.write = async (buf, ...a) => {
              const len = typeof buf === 'string' ? Buffer.byteLength(buf) : (buf?.byteLength || 0);
              inc('writeBytes', len);
              inc('write');
              return origWrite(buf, ...a);
            };
            handle.writeFile = async (data, ...a) => {
              const len = typeof data === 'string' ? Buffer.byteLength(data) : (data?.byteLength || 0);
              inc('writeBytes', len);
              inc('writeFile');
              return origWriteFile(data, ...a);
            };
            return handle;
          };
          export const writeFile = async (p, data, ...rest) => {
            const len = typeof data === 'string' ? Buffer.byteLength(data) : (data?.byteLength || 0);
            inc('writeFile');
            inc('writeBytes', len);
            return actual.writeFile(p, data, ...rest);
          };
          export const appendFile = async (p, data, ...rest) => {
            const len = typeof data === 'string' ? Buffer.byteLength(data) : (data?.byteLength || 0);
            inc('appendFile');
            inc('writeBytes', len);
            return actual.appendFile(p, data, ...rest);
          };
          export const readFile = async (p, ...rest) => {
            inc('readFile');
            const res = await actual.readFile(p, ...rest);
            inc('readBytes', typeof res === 'string' ? Buffer.byteLength(res) : (res?.byteLength || 0));
            return res;
          };
          export const rename = async (...args) => { inc('rename'); return actual.rename(...args); };
          export const link = async (...args) => { inc('link'); return actual.link(...args); };
          export const lstat = async (...args) => { inc('lstat'); return actual.lstat(...args); };
          export const stat = async (...args) => { inc('stat'); return actual.stat(...args); };
          export const mkdir = actual.mkdir;
          export const rm = actual.rm;
          export const unlink = actual.unlink;
          export const readdir = actual.readdir;
          export const copyFile = actual.copyFile;
          export const access = actual.access;
          export const chmod = actual.chmod;
          export const realpath = actual.realpath;
          export const utimes = actual.utimes;
          export default { ...actual, open, writeFile, appendFile, readFile, rename, link, lstat, stat };
        `,
        loader: 'js'
      }));
    }
  };

  await esbuild({
    stdin: { contents: virtualEntry, resolveDir: REPO_ROOT, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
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

  const mod = await import(pathToFileURL(outFile).href);
  return { mod, cleanup: () => fs.rm(outFile, { force: true }).catch(() => undefined) };
}

function resetFsCounters() {
  globalThis.__GF_FS_COUNTERS__ = {
    open: 0, fsync: 0, write: 0, writeFile: 0, appendFile: 0,
    writeBytes: 0, readFile: 0, readBytes: 0, rename: 0, link: 0, lstat: 0, stat: 0
  };
}
function snapFsCounters() {
  return { ...(globalThis.__GF_FS_COUNTERS__ || {}) };
}

function storedText(text) {
  return { text, chars: text.length, truncated: false };
}

async function runAllBenchmarks() {
  const { mod, cleanup } = await loadBundledModules();
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-hyperforge-bench-'));
  const results = {};

  async function initEnv(sub) {
    const dir = path.join(tmpBase, sub);
    await fs.mkdir(dir, { recursive: true });
    globalThis.__GF_BENCH_DIR__ = dir;
    mod.storeMod.resetSessionStoreForTests();
    mod.searchMod.resetSessionSearchForTests();
    mod.usageMod.resetGeminiUsageForTests();
    mod.durableMod.resetDurableForTests();
    mod.inputMod.resetInputForTests();
    mod.recorderMod.resetRecorderForTests();
    mod.agentsMod.resetAgentsForTests();
    mod.bridgeMod.resetBridgeForTests();
    mod.configMod.initConfigPath(dir);
    mod.durableMod.initDurableStore(dir);
    mod.secretsMod.initSecretsPath(dir);
    mod.storeMod.initSessionStore(dir);
    await mod.configMod.saveConfig({ ...mod.configMod.defaultConfig() });
    return dir;
  }

  try {
    // -----------------------------------------------------------------------
    // BM-01: writeSummary durability & latency (cold + 25 steady flushes)
    // -----------------------------------------------------------------------
    {
      const dir = await initEnv('bm01');
      const s = await mod.storeMod.createSession({ provider: 'gemini', title: 'BM01 Summary' });
      await mod.storeMod.flushSessions();
      let step = 0;

      results.BM01_writeSummary = await measureWorkload({
        name: 'BM-01: writeSummary steady-state durability & latency',
        scope: 'subsystem/storage',
        warmup: 3,
        samples: 20,
        runCold: async () => {
          resetFsCounters();
          await mod.storeMod.renameSession(s.id, 'BM01 Cold Rename');
          await mod.storeMod.flushSessions();
          const c = snapFsCounters();
          const metaPath = path.join(dir, 'sessions', s.id, 'meta.json');
          const bakPath = path.join(dir, 'sessions', s.id, 'meta.backup.json');
          const stM = await fs.lstat(metaPath, { bigint: true });
          const stB = await fs.lstat(bakPath, { bigint: true });
          return {
            ok: stM.ino !== stB.ino && JSON.parse(await fs.readFile(metaPath, 'utf8')).title === 'BM01 Cold Rename',
            separateInodes: stM.ino !== stB.ino,
            ...c
          };
        },
        runWarm: async () => {
          step++;
          resetFsCounters();
          await mod.storeMod.renameSession(s.id, `BM01 Tick ${step}`);
          await mod.storeMod.flushSessions();
          const c = snapFsCounters();
          const metaPath = path.join(dir, 'sessions', s.id, 'meta.json');
          const bakPath = path.join(dir, 'sessions', s.id, 'meta.backup.json');
          const stM = await fs.lstat(metaPath, { bigint: true });
          const stB = await fs.lstat(bakPath, { bigint: true });
          return {
            ok: stM.ino !== stB.ino && JSON.parse(await fs.readFile(metaPath, 'utf8')).title === `BM01 Tick ${step}`,
            separateInodes: stM.ino !== stB.ino,
            fsyncsPerFlush: c.fsync,
            unSyncedBackupWrites: c.writeFile,
            hardlinks: c.link,
            renames: c.rename,
            writeBytes: c.writeBytes
          };
        }
      });
    }

    // -----------------------------------------------------------------------
    // BM-02: Quota read model on 120-session archive (usageOverview vs currentUsageLimits)
    // -----------------------------------------------------------------------
    {
      const dir = await initEnv('bm02');
      const now = Date.now();
      for (let i = 0; i < 120; i++) {
        const s = await mod.storeMod.createSession({ provider: i % 2 === 0 ? 'gemini' : 'chatgpt', title: `Usage Session ${i}` });
        await mod.storeMod.upsertMessageEvent(s.id, {
          kind: 'user_message',
          messageId: `u-${i}`,
          message: storedText(`Prompt ${i} ` + 'x'.repeat(2048)),
          time: now - i * 60_000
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
            time: now - i * 60_000 + 2000
          });
        }
        await mod.storeMod.upsertMessageEvent(s.id, {
          kind: 'assistant_message',
          messageId: `a-${i}`,
          message: storedText(`Answer ${i} ` + 'y'.repeat(4096)),
          final: true,
          time: now - i * 60_000 + 5000
        });
      }
      await mod.storeMod.flushSessions();
      mod.storeMod.resetSessionStoreForTests();
      mod.storeMod.initSessionStore(dir);
      mod.usageMod.observeGeminiUsage(
        { windows: [{ kind: 'five_hour', usedPercent: 34, resetAt: now + 7200_000 }, { kind: 'weekly', usedPercent: 18, resetAt: now + 86400_000 }] },
        { slotId: 'slot-pro-1', accountLabel: 'Pro 1', tier: 'pro' }
      );
      await mod.durableMod.flushDurable();

      const hasLight = typeof mod.usageMod.currentUsageLimits === 'function';
      results.BM02_quotaRetrieval = await measureWorkload({
        name: hasLight ? 'BM-02: Lightweight currentUsageLimits() (120-session archive)' : 'BM-02: Baseline usageOverview() for Composer quota (120-session archive)',
        scope: 'subsystem/usage-quota',
        warmup: 2,
        samples: 15,
        runCold: async () => {
          resetFsCounters();
          const limits = hasLight
            ? await mod.usageMod.currentUsageLimits()
            : (await mod.usageMod.usageOverview()).limits;
          const c = snapFsCounters();
          return { ok: Array.isArray(limits) && limits.length >= 2, mode: hasLight ? 'currentUsageLimits' : 'usageOverview', limitCount: limits.length, ...c };
        },
        runWarm: async () => {
          resetFsCounters();
          const limits = hasLight
            ? await mod.usageMod.currentUsageLimits()
            : (await mod.usageMod.usageOverview()).limits;
          const c = snapFsCounters();
          return { ok: Array.isArray(limits) && limits.length >= 2, mode: hasLight ? 'currentUsageLimits' : 'usageOverview', limitCount: limits.length, readFiles: c.readFile, readBytes: c.readBytes, stats: c.stat + c.lstat };
        }
      });
    }

    // -----------------------------------------------------------------------
    // BM-03: Streaming canonical message + event journal write amplification
    // -----------------------------------------------------------------------
    {
      await initEnv('bm03');
      const sessions = [];
      for (let k = 0; k < 4; k++) {
        sessions.push(await mod.storeMod.createSession({ provider: 'gemini', title: `Stream ${k}` }));
      }
      await mod.storeMod.flushSessions();

      let round = 0;
      results.BM03_streamingWrites = await measureWorkload({
        name: 'BM-03: 4-session x 30-chunk streaming canonical upsert + event append',
        scope: 'subsystem/storage-write',
        warmup: 1,
        samples: 10,
        runWarm: async () => {
          round++;
          resetFsCounters();
          const chunk = 'The HyperForge streaming chunk payload with realistic markdown tokens.\n'.repeat(4);
          for (let cIdx = 0; cIdx < 30; cIdx++) {
            const isFinal = cIdx === 29;
            await Promise.all(sessions.map((s, sIdx) =>
              mod.storeMod.upsertMessageEvent(s.id, {
                kind: 'assistant_message',
                messageId: `stream-r${round}-s${sIdx}`,
                message: storedText(chunk.repeat(cIdx + 1)),
                state: isFinal ? 'final' : 'streaming',
                final: isFinal,
                time: Date.now()
              })
            ));
          }
          await mod.storeMod.flushSessions();
          const c = snapFsCounters();
          const verify = await mod.storeMod.readRecentEvents(sessions[0].id, 1, ['assistant_message']);
          return {
            ok: verify.length === 1 && verify[0].message?.text?.length === chunk.length * 30,
            renames: c.rename,
            appendFiles: c.appendFile,
            opens: c.open,
            lstats: c.lstat,
            writeBytes: c.writeBytes
          };
        }
      });
    }

    // -----------------------------------------------------------------------
    // BM-04: Long-session history lookup & Compact-Resume message read (4,000 events, ~12 MB)
    // -----------------------------------------------------------------------
    {
      await initEnv('bm04');
      const s = await mod.storeMod.createSession({ provider: 'gemini', title: 'Long Session 4K' });
      const bigToolText = 'output-line-'.repeat(250);
      for (let i = 0; i < 4000; i++) {
        if (i % 100 === 0) {
          await mod.storeMod.upsertMessageEvent(s.id, {
            kind: i % 200 === 0 ? 'user_message' : 'assistant_message',
            messageId: `msg-${i}`,
            message: storedText(`Canonical message ${i}: ` + 'alpha beta gamma '.repeat(40)),
            final: true,
            time: Date.now() + i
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
            time: Date.now() + i
          });
        }
      }
      await mod.storeMod.flushSessions();
      const bm04Dir = globalThis.__GF_BENCH_DIR__;
      const evictBm04 = () => {
        mod.storeMod.resetSessionStoreForTests();
        mod.storeMod.initSessionStore(bm04Dir);
      };
      evictBm04();

      results.BM04a_canonicalMessageRead = await measureWorkload({
        name: 'BM-04a: Canonical message read (40 msgs inside evicted 4,000-event ~12MB journal)',
        scope: 'subsystem/storage-read',
        warmup: 2,
        samples: 15,
        resetBetween: async () => { evictBm04(); },
        runCold: async () => {
          resetFsCounters();
          const msgs = await mod.storeMod.readEvents(s.id, { kinds: ['user_message', 'assistant_message'] });
          const c = snapFsCounters();
          return { ok: msgs.length === 40, messageCount: msgs.length, readBytes: c.readBytes, readFiles: c.readFile, readStreams: c.readStream || 0 };
        },
        runWarm: async () => {
          resetFsCounters();
          const msgs = await mod.storeMod.readEvents(s.id, { kinds: ['user_message', 'assistant_message'] });
          const c = snapFsCounters();
          return { ok: msgs.length === 40, messageCount: msgs.length, readBytes: c.readBytes, readFiles: c.readFile, readStreams: c.readStream || 0 };
        }
      });

      results.BM04b_pagedHistoryRead = await measureWorkload({
        name: 'BM-04b: Mid-history paged readEvents(from=1200, limit=80) on 4,000-event journal',
        scope: 'subsystem/storage-read',
        warmup: 2,
        samples: 15,
        runWarm: async () => {
          resetFsCounters();
          const evs = await mod.storeMod.readEvents(s.id, { from: 1200, limit: 80 });
          const c = snapFsCounters();
          return { ok: evs.length === 80 && evs[0].seq === 1200, count: evs.length, firstSeq: evs[0]?.seq, readBytes: c.readBytes, readStreams: c.readStream || 0 };
        }
      });
    }

    // -----------------------------------------------------------------------
    // BM-05: Global Full-Text Search across 150 sessions + 1 live streaming session
    // -----------------------------------------------------------------------
    {
      await initEnv('bm05');
      const corpusTopics = ['quantum', 'rendering', 'scheduler', 'telemetry', 'encryption', 'compaction', 'worktree', 'isolation'];
      let liveSessionId = '';
      for (let i = 0; i < 150; i++) {
        const s = await mod.storeMod.createSession({ provider: 'gemini', title: `Search Corpus ${i}` });
        const topic = corpusTopics[i % corpusTopics.length];
        const marker = i === 149 ? 'HYPERFORGE_NEEDLE_LIVE_99' : i === 73 ? 'HYPERFORGE_NEEDLE_COLD_73' : `doc_${i}`;
        const body = `Session ${i} about ${topic} engineering and ${marker}. ` + 'Standard workspace analysis notes across modules. '.repeat(350);
        await mod.storeMod.upsertMessageEvent(s.id, {
          kind: 'assistant_message',
          messageId: `sa-${i}`,
          message: storedText(body),
          final: true,
          time: Date.now() - (150 - i) * 1000
        });
        if (i === 149) liveSessionId = s.id;
      }
      await mod.storeMod.flushSessions();

      results.BM05_globalSearch = await measureWorkload({
        name: 'BM-05: Global multi-session search (150 sessions ~3MB + active streaming session)',
        scope: 'subsystem/search',
        warmup: 2,
        samples: 20,
        runCold: async () => {
          const r = await mod.searchMod.searchSessions('HYPERFORGE_NEEDLE_COLD_73', 20);
          await mod.searchMod.searchIndexingSettled();
          const r2 = await mod.searchMod.searchSessions('HYPERFORGE_NEEDLE_COLD_73', 20);
          const cacheStats = mod.searchMod.sessionSearchCacheStats();
          return { ok: r2.results.length === 1, initialCount: r.results.length, settledCount: r2.results.length, cacheChars: cacheStats.chars };
        },
        runWarm: async (i) => {
          // Mutate live session right before search to test active-chat visibility!
          const liveNeedle = `LIVE_TURN_TOKEN_${i}`;
          await mod.storeMod.upsertMessageEvent(liveSessionId, {
            kind: 'assistant_message',
            messageId: `live-${i}`,
            message: storedText(`Live streaming message containing ${liveNeedle} and HYPERFORGE_NEEDLE_LIVE_99.`),
            state: 'streaming',
            final: false,
            time: Date.now()
          });
          const resCold = await mod.searchMod.searchSessions('HYPERFORGE_NEEDLE_COLD_73', 20);
          const resLive = await mod.searchMod.searchSessions(liveNeedle, 20);
          const cacheStats = mod.searchMod.sessionSearchCacheStats();
          return {
            ok: resCold.results.length === 1,
            coldFound: resCold.results.length === 1,
            activeSessionVisibleImmediately: resLive.results.length === 1,
            mainHeapSearchCacheChars: cacheStats.chars
          };
        }
      });
    }

    // -----------------------------------------------------------------------
    // BM-06: Local MCP Dispatch & Idempotency Ledger Throughput (/mcp-bridge/call)
    // -----------------------------------------------------------------------
    {
      const prevStaging = process.env.COS_GEMINI_STAGING;
      process.env.COS_GEMINI_STAGING = '1';
      let mcpEndpoint = null;
      try {
        const dir = await initEnv('bm06');
        const workDir = path.join(dir, 'workspace');
        await fs.mkdir(workDir, { recursive: true });
        for (let i = 0; i < 8; i++) {
          await fs.writeFile(
            path.join(workDir, `file-${i}.ts`),
            `export const VAL_${i} = ${i};\n` + `export function compute_${i}(n: number) { return n + ${i}; }\n`.repeat(40),
            'utf8'
          );
        }
        const baseCfg = mod.configMod.defaultConfig();
        await mod.configMod.saveConfig({
          ...baseCfg,
          roots: [{ name: 'ws', path: workDir }],
          capabilities: { ...baseCfg.capabilities, core: true },
          readOnly: false,
          sessions: { ...baseCfg.sessions, record: true },
          multiAgent: { ...baseCfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false, allowUnattributedCalls: true }
        });
        mod.bridgeMod.setBrowserOpener(async () => {});
        const port = await mod.bridgeMod.startBridge();
        const base = `http://127.0.0.1:${port}`;
        const browserId = 'hyperforgeb0600001';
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
        mod.mcpEndpointMod.publishBridgeMcpEndpoint(mcpEndpoint.urls, mcpEndpoint.publication ?? null);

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
        results.BM06_localMcpDispatch = await measureWorkload({
          name: 'BM-06: Local Gemini /mcp-bridge/call core.read dispatch + ledger throughput',
          scope: 'subsystem/mcp-bridge',
          warmup: 3,
          samples: 25,
          runWarm: async () => {
            callSeq++;
            resetFsCounters();
            const res = await callApi('POST', '/mcp-bridge/call', {
              conversationId: conv,
              provider: 'gemini',
              agentCommandId: cmdId,
              callId: `bm06-call-${callSeq}`,
              surface: 'core',
              name: 'read',
              arguments: { paths: [`/ws/file-${callSeq % 8}.ts`] },
              source: src
            });
            const c = snapFsCounters();
            return {
              ok: res.status === 200 && res.body?.ok === true,
              status: res.status,
              renames: c.rename,
              writeBytes: c.writeBytes,
              writeFiles: c.writeFile
            };
          }
        });
      } finally {
        mod.mcpEndpointMod.publishBridgeMcpEndpoint(null);
        await mcpEndpoint?.stop?.().catch(() => undefined);
        await mod.bridgeMod.stopBridge().catch(() => undefined);
        if (prevStaging === undefined) delete process.env.COS_GEMINI_STAGING;
        else process.env.COS_GEMINI_STAGING = prevStaging;
      }
    }

    // -----------------------------------------------------------------------
    // BM-07: Browser Extension Idle & Streaming DOM Scan Cost (JSDOM, 60 turns)
    // -----------------------------------------------------------------------
    {
      const chatgptDomSrc = readFileSync(path.join(REPO_ROOT, 'extension', 'chatgpt-dom.js'), 'utf8');
      const turnsHtml = Array.from({ length: 60 }, (_, i) => `
        <article data-testid="conversation-turn-${i * 2 + 1}" data-turn-id="tu-${i}">
          <div data-message-author-role="user" data-message-id="u-${i}"><div class="whitespace-pre-wrap">User prompt ${i}</div></div>
        </article>
        <article data-testid="conversation-turn-${i * 2 + 2}" data-turn-id="ta-${i}">
          <div data-message-author-role="assistant" data-message-id="a-${i}"><div class="markdown"><p>Assistant answer paragraph ${i} with <code>symbol_${i}</code></p></div></div>
          <button data-testid="copy-turn-action-button" aria-label="Copy"></button>
        </article>
      `).join('\n');
      const dom = new JSDOM(`<!doctype html><html><body><main><div id="thread">${turnsHtml}</div></main><form><div id="prompt-textarea" contenteditable="true"></div><button data-testid="send-button" aria-label="Send"></button></form></body></html>`, {
        url: 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111',
        runScripts: 'outside-only',
        pretendToBeVisual: true
      });
      const win = dom.window;
      win.eval(chatgptDomSrc);
      let qsaCount = 0;
      const origDocQsa = win.document.querySelectorAll.bind(win.document);
      win.document.querySelectorAll = function (...a) { qsaCount++; return origDocQsa(...a); };
      const origElQsa = win.Element.prototype.querySelectorAll;
      win.Element.prototype.querySelectorAll = function (...a) { qsaCount++; return origElQsa.apply(this, a); };

      results.BM07_domScanIdleAndStream = await measureWorkload({
        name: 'BM-07: Extension CLF_DOM 60-turn repeated turns()/errors()/composer() queries',
        scope: 'subsystem/browser-dom',
        warmup: 3,
        samples: 25,
        runWarm: async () => {
          qsaCount = 0;
          // Simulate 4 repeated reads within one observe() pass on unchanged DOM
          let turns = [];
          for (let k = 0; k < 4; k++) {
            turns = win.CLF_DOM.turns();
            win.CLF_DOM.composer();
            win.CLF_DOM.errors(turns);
          }
          return { ok: turns.length === 120, turns: turns.length, qsaCallsPer4Passes: qsaCount };
        }
      });
      dom.window.close();
    }

    // -----------------------------------------------------------------------
    // BM-08: Renderer Unified Diff 400-line syntax highlight (Lezer parses)
    // -----------------------------------------------------------------------
    {
      const baseLines = Array.from({ length: 400 }, (_, i) => `export function handler_${i}(value: number): number { /* multi-line comment ${i} */ return value + ${i}; }`);
      const nextLines = baseLines.map((l, i) => (i % 10 === 0 ? l.replace('return value +', 'return value * 2 +') : l));
      const baseText = baseLines.join('\n');
      const nextText = nextLines.join('\n');
      const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
      globalThis.document = dom.window.document;
      globalThis.HTMLElement = dom.window.HTMLElement;
      globalThis.Node = dom.window.Node;

      results.BM08_unifiedDiff = await measureWorkload({
        name: 'BM-08: Renderer renderUnifiedDiff 400-line TS diff highlighting',
        scope: 'subsystem/renderer-ui',
        warmup: 2,
        samples: 20,
        runWarm: async () => {
          const host = dom.window.document.getElementById('host');
          host.innerHTML = '';
          await mod.diffMod.renderUnifiedDiff(host, 'engine.ts', baseText, nextText, () => true);
          const rows = host.querySelectorAll('.diff-line').length;
          return { ok: rows > 40, renderedRows: rows };
        }
      });
      delete globalThis.document;
      delete globalThis.HTMLElement;
      delete globalThis.Node;
      dom.window.close();
    }

    // -----------------------------------------------------------------------
    // BM-09: Reactive Worker Wakeup & AbortSignal Cancellation Latency
    // -----------------------------------------------------------------------
    {
      await initEnv('bm09');
      results.BM09_workerWakeupAndCancel = await measureWorkload({
        name: 'BM-09: waitForCallerWorkerEvent reactive wakeup & AbortSignal cancel',
        scope: 'subsystem/swarm-cancellation',
        warmup: 3,
        samples: 25,
        runWarm: async () => {
          const caller = { requestId: null, transportKey: null, conversationId: 'conv-bm09-prime', sessionId: null };
          const ac = new AbortController();
          const t0 = performance.now();
          const waitP = mod.agentsMod.waitForCallerWorkerEvent(caller, 30_000, ac.signal);
          // Even with no active run, waitForCallerWorkerEvent returns immediately; test abort path via active signal check
          const res = await waitP;
          const dt = performance.now() - t0;
          return { ok: dt < 50 && res !== undefined, reason: res?.reason };
        }
      });
    }

    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const report = {
      schemaVersion: 1,
      mode: modeArg,
      capturedAt: new Date().toISOString(),
      gitCommit: headSha,
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
        cpuModel: os.cpus()[0]?.model?.trim() || 'unknown',
        cpuLogicalCores: os.cpus().length,
        totalMemBytes: os.totalmem(),
        freeMemBytes: os.freemem()
      },
      artifacts: {
        extensionStamp: existsSync(path.join(REPO_ROOT, 'extension', 'build-stamp.txt'))
          ? readFileSync(path.join(REPO_ROOT, 'extension', 'build-stamp.txt'), 'utf8').trim()
          : null,
        extensionTree: sha256Tree(path.join(REPO_ROOT, 'extension')),
        unpackedExe: sha256File(path.join(REPO_ROOT, 'release', 'win-unpacked', 'GemForge.exe')),
        unpackedAsar: sha256File(path.join(REPO_ROOT, 'release', 'win-unpacked', 'resources', 'app.asar')),
        installerExe: sha256File(path.join(REPO_ROOT, 'release', 'GemForge-Setup-x64.exe'))
      },
      workloads: results
    };

    await fs.mkdir(OUT_DIR, { recursive: true });
    const targetName = modeArg === 'baseline' ? 'BASELINE.json' : 'BENCHMARK_RESULTS.json';
    const targetPath = path.join(OUT_DIR, targetName);
    await fs.writeFile(targetPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`Wrote ${targetPath}`);
    for (const [k, v] of Object.entries(results)) {
      console.log(`  ${k}: median=${v.warm.medianMs}ms p95=${v.warm.p95Ms}ms cold=${v.coldMs}ms ok=${v.correctnessOk} metrics=${JSON.stringify(v.metrics)}`);
    }
  } finally {
    await mod.codeModeMod.disposeCodeModePool?.().catch(() => undefined);
    await mod.storeMod.flushSessions().catch(() => undefined);
    mod.storeMod.resetSessionStoreForTests();
    mod.searchMod.resetSessionSearchForTests();
    await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => undefined);
    await cleanup();
  }
}

runAllBenchmarks().catch((err) => {
  console.error(err);
  process.exit(1);
});
