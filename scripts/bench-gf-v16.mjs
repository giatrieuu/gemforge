/**
 * Fair, reproducible paired interleaved (ABBA) A/B benchmark harness for GemForge v16 ("Next-Leap II").
 * Compiles live TypeScript modules via repo-bundled `esbuild` into a transient file under
 * `node_modules/.cache/` (deleted in `finally`) and runs pure Node.js timing loops without Vitest overhead.
 *
 * Usage: node scripts/bench-gf-v16.mjs
 * Outputs:
 *   outputs/gf-v16-next-leap-20261206/bench-results.json
 *   outputs/gf-v16-next-leap-20261206/SUMMARY.md
 */
import { randomUUID, webcrypto } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execFile as rawExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

const execFileAsync = promisify(rawExecFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(REPO_ROOT, 'outputs', 'gf-v16-next-leap-20261206');

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function stats(values) {
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    n: values.length,
    minMs: Number(Math.min(...values).toFixed(3)),
    medianMs: percentile(values, 50),
    p95Ms: percentile(values, 95),
    meanMs: Number((sum / Math.max(1, values.length)).toFixed(3))
  };
}

function roundRatio(before, after) {
  if (!Number.isFinite(after) || after <= 0) return null;
  return Number((before / after).toFixed(2));
}

/** Runs N paired interleaved ABBA trials after `warmup` discards. */
async function runPairedABBA(n, warmup, runA, runB, hooks = {}) {
  const { beforeA, beforeB, afterWarmup } = hooks;
  for (let w = 0; w < warmup; w++) {
    if (beforeA) await beforeA();
    await runA();
    if (beforeB) await beforeB();
    await runB();
  }
  if (afterWarmup) await afterWarmup();
  const aTimes = [];
  const bTimes = [];
  for (let i = 0; i < n; i++) {
    const firstB = i % 2 === 1;
    if (!firstB) {
      if (beforeA) await beforeA();
      const t0 = performance.now();
      await runA();
      aTimes.push(performance.now() - t0);
      if (beforeB) await beforeB();
      const t1 = performance.now();
      await runB();
      bTimes.push(performance.now() - t1);
    } else {
      if (beforeB) await beforeB();
      const t1 = performance.now();
      await runB();
      bTimes.push(performance.now() - t1);
      if (beforeA) await beforeA();
      const t0 = performance.now();
      await runA();
      aTimes.push(performance.now() - t0);
    }
  }
  return { a: stats(aTimes), b: stats(bTimes) };
}

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  return stdout;
}

async function loadBundledModules() {
  const cacheDir = path.join(REPO_ROOT, 'node_modules', '.cache');
  await fs.mkdir(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, `gf-v16-bench-${process.pid}-${Date.now()}.mjs`);
  const virtualEntry = `
    export { APP_VERSION, BRIDGE_PROTOCOL } from './src/main/version.ts';
    export { defaultConfig, getConfig, initConfigPath, saveConfig } from './src/main/config.ts';
    export { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from './src/main/durable.ts';
    export { initSecretsPath, setSecret } from './src/main/secrets.ts';
    export { addProject, assignSessionProject } from './src/main/projects.ts';
    export {
      appendEvent,
      createSession,
      findSessionByConversation,
      flushSessions,
      initSessionStore,
      readCompletedFinal,
      readEvents,
      readRecentEvents,
      resetSessionStoreForTests,
      setSessionTailCacheEnabledForTest,
      upsertMessageEvent
    } from './src/main/session/store.ts';
    export { resetBlockedChatsForTests } from './src/main/session/blocked-chats.ts';
    export { resetContinuationsForTests } from './src/main/session/continuation.ts';
    export { resetRecorderForTests } from './src/main/session/recorder.ts';
    export { enqueueInput, resetInputForTests } from './src/main/session/input.ts';
    export { bindConversation, finishAgent, onSwarmPersistNow, resetAgentsForTests, spawn } from './src/main/agents.ts';
    export { captureWorkerGitPorcelainSnapshot, prepareDirtyWorktreeNotices, resetWorkerGitSnapshotsForTest } from './src/main/agent-admission.ts';
    export { resetApprovalWaits } from './src/main/approval-wait.ts';
    export { publishBridgeMcpEndpoint } from './src/main/mcp/bridge-endpoint.ts';
    export { startMcpServer } from './src/main/mcp/server.ts';
    export { createRegistrar } from './src/main/mcp/kernel.ts';
    export { registerCoreTools } from './src/main/mcp/tools-core.ts';
    export { emptyEvidence, runInCallContext } from './src/main/mcp/call-context.ts';
    export { disposeCodeModePool } from './src/main/mcp/code-mode-runtime.ts';
    export { maskSecrets } from './src/main/secrets-shield.ts';
    export { checkpointBeforePatch, restoreCheckpoint } from './src/main/checkpoints/index.ts';
    export { listCheckpoints, resetCheckpointsForTests } from './src/main/checkpoints/store.ts';
    export { readProjectGitSnapshot } from './src/main/project-git.ts';
    export { CHECKPOINT_REF_PREFIX } from './src/shared/project-git.ts';
    export { resetWorkspaces, setWorkspaceFor } from './src/main/workspace.ts';
    export { resetBridgeForTests, setBrowserOpener, startBridge, stopBridge } from './src/main/bridge.ts';
    export { CAPABILITIES } from './src/shared/types.ts';
  `;
  const shims = {
    name: 'v16-bench-shims',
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
      b.onResolve({ filter: /^node:child_process$/ }, (args) => {
        if (args.namespace === 'cp-wrap') return { path: 'node:child_process', external: true };
        return { path: 'cp-wrap', namespace: 'cp-wrap' };
      });
      b.onLoad({ filter: /^cp-wrap$/, namespace: 'cp-wrap' }, () => ({
        contents: `
          import * as actual from 'node:child_process';
          const customPromisify = Symbol.for('nodejs.util.promisify.custom');
          function note(cmd, args) {
            const log = globalThis.__GF_SPAWN_LOG__;
            if (Array.isArray(log)) log.push({ cmd: String(cmd), args: Array.isArray(args) ? args.map(String) : [] });
          }
          export const execFile = function(file, args, ...rest) {
            note(file, args);
            return actual.execFile(file, args, ...rest);
          };
          execFile[customPromisify] = function(file, args, opts) {
            note(file, args);
            return actual.execFile[customPromisify](file, args, opts);
          };
          export const spawn = function(file, args, opts) {
            note(file, args);
            return actual.spawn(file, args, opts);
          };
          export const exec = actual.exec;
          export const execSync = actual.execSync;
          export const execFileSync = actual.execFileSync;
          export const spawnSync = actual.spawnSync;
          export const fork = actual.fork;
          export default { ...actual, execFile, spawn };
        `,
        loader: 'js'
      }));
    }
  };
  const preV16ShieldSource = execFileSync('git', ['show', '3e95744:src/main/secrets-shield.ts'], {
    cwd: REPO_ROOT,
    encoding: 'utf8'
  });
  const preShieldPlugin = {
    name: 'pre-v16-shield',
    setup(build) {
      build.onResolve({ filter: /^virtual:pre-v16-shield$/ }, () => ({
        path: 'pre-v16-shield.ts',
        namespace: 'pre-v16-shield'
      }));
      build.onLoad({ filter: /.*/, namespace: 'pre-v16-shield' }, () => ({
        contents: preV16ShieldSource,
        loader: 'ts'
      }));
    }
  };
  await esbuild({
    stdin: {
      contents: `${virtualEntry}\nexport { maskSecrets as maskSecretsPreV16 } from 'virtual:pre-v16-shield';\n`,
      resolveDir: REPO_ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    banner: {
      // `src/main/ripgrep.ts` locates `resources/rg/rg.exe` via `__dirname` (`out/main` in Electron CJS builds).
      js: `const __dirname = ${JSON.stringify(path.join(REPO_ROOT, 'out', 'main'))};`
    },
    outfile: outFile,
    plugins: [shims, preShieldPlugin],
    logLevel: 'silent'
  });
  const mod = await import(pathToFileURL(outFile).href);
  return { mod, outFile };
}

async function main() {
  process.env.COS_GEMINI_STAGING = '1';
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-v16-bench-'));
  const workDir = path.join(tempRoot, 'workspace');
  await fs.mkdir(workDir, { recursive: true });
  globalThis.__GF_BENCH_DIR__ = tempRoot;
  globalThis.__GF_SPAWN_LOG__ = [];

  const { mod, outFile } = await loadBundledModules();
  let mcpEndpoint = null;
  try {
    const ALL_CAPS = Object.fromEntries(mod.CAPABILITIES.map(k => [k, true]));
    mod.initConfigPath(tempRoot);
    mod.initSecretsPath(tempRoot);
    mod.initSessionStore(tempRoot);
    mod.initDurableStore(tempRoot);
    mod.onSwarmPersistNow((snapshot) => mod.writeDurableNow('swarm', snapshot));
    const baseCfg = mod.defaultConfig();
    const cfg = {
      ...baseCfg,
      readOnly: false,
      roots: [
        { name: 'workspace', path: workDir },
        { name: 'repo', path: REPO_ROOT }
      ],
      capabilities: { ...ALL_CAPS },
      sessions: { ...baseCfg.sessions, record: true },
      compaction: { ...baseCfg.compaction, auto: false },
      ui: { ...baseCfg.ui, autoContinue: false, newChatProvider: 'gemini', geminiCodeMode: true, geminiContextMode: false, secretsShield: true },
      multiAgent: { ...baseCfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false, allowUnattributedCalls: true },
      projects: { codeCheckpoints: true }
    };
    await mod.saveConfig(cfg);
    mod.setBrowserOpener(async () => {});
    const port = await mod.startBridge();
    const base = `http://127.0.0.1:${port}`;
    const browserId = 'geminibenchv1600001';
    const pairRes = await fetch(`${base}/pair`, {
      method: 'POST',
      headers: {
        'x-extension-protocol': String(mod.BRIDGE_PROTOCOL),
        'x-extension-version': mod.APP_VERSION,
        'x-extension-browser': browserId
      }
    }).then(r => r.json());
    const token = pairRes.token;
    const req = async (method, route, body) => {
      const r = await fetch(`${base}${route}`, {
        method,
        headers: {
          'x-extension-protocol': String(mod.BRIDGE_PROTOCOL),
          'x-extension-version': mod.APP_VERSION,
          'x-extension-browser': browserId,
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      return { status: r.status, body: await r.json() };
    };

    const stored = (text) => ({ text, chars: text.length, truncated: false });

    // Start live MCP for R1
    mcpEndpoint = await mod.startMcpServer(() => {
      const live = mod.getConfig();
      return {
        roots: live.roots,
        caps: { ...live.capabilities },
        readOnly: live.readOnly,
        sessionTools: live.sessions.record,
        agentTools: live.multiAgent.enabled
      };
    });
    mod.publishBridgeMcpEndpoint(mcpEndpoint.urls, mcpEndpoint.publication ?? null);

    // Prepare 16 realistic ~3.8 KB files for R1
    for (let i = 0; i < 16; i++) {
      await fs.writeFile(
        path.join(workDir, `mod-${i}.ts`),
        `export const ID_${i} = ${i};\n` + `export function fn_${i}(x: number) { return x + ${i}; }\n`.repeat(72),
        'utf8'
      );
    }

    // ------------------------------------------------------------------
    // R1: core.exec 16-file nested tools.read on a ~4 MB open session
    // ------------------------------------------------------------------
    const r1Conv = 'a1b2c3d4e5f60708';
    const r1InputId = randomUUID();
    const r1ClaimSource = { tab: 51, documentId: `bench-doc-${r1InputId.slice(0, 8)}`, navigationEpoch: 0 };
    const r1Owner = `${r1ClaimSource.tab}:${r1ClaimSource.documentId}:0`;
    await mod.enqueueInput({
      id: r1InputId,
      sessionId: null,
      provider: 'gemini',
      text: 'Benchmark R1 session',
      mode: 'auto',
      dueAt: Date.now(),
      model: null,
      reasoningEffort: null
    });
    await req('POST', '/input/claim', { id: r1InputId, owner: r1Owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: r1ClaimSource });
    await req('POST', '/input/claim', { id: r1InputId, owner: r1Owner, conversationId: null, authorize: true });
    const r1Source = { ...r1ClaimSource, navigationEpoch: 1 };
    const r1Ack = await req('POST', '/input/ack', { id: r1InputId, owner: r1Owner, conversationId: r1Conv, messageId: 'r1-u1', provider: 'gemini', source: r1Source });
    if (!r1Ack.body?.geminiPrime) throw new Error(`R1 ack failed: ${JSON.stringify(r1Ack)}`);
    const r1Session = await mod.findSessionByConversation(r1Conv, { requireUnique: true });
    const padPayload = 'x'.repeat(3_600);
    for (let i = 0; i < 1_050; i++) {
      await mod.appendEvent(r1Session.id, {
        kind: 'tool_call',
        source: 'mcp',
        time: 10_000 + i,
        call: {
          callId: `seed-${i}`,
          tool: 'read',
          attribution: 'agent',
          requestId: null,
          conversationId: r1Conv,
          attributionMethod: 'request_id',
          args: stored('{}'),
          result: stored(padPayload),
          outcome: 'ok',
          durationMs: 1,
          summary: { kind: 'read', tone: 'neutral', title: `Seed read ${i}` }
        }
      });
    }
    await mod.flushSessions();
    const r1EventsSize = (await fs.stat(path.join(tempRoot, 'sessions', r1Session.id, 'events.jsonl'))).size;

    const r1Code = `
      let total = 0;
      for (let i = 0; i < 16; i++) {
        const r = await tools.read({ paths: ['/workspace/mod-' + i + '.ts'] });
        total += unwrap(r).length;
      }
      text(String(total));
    `;
    let r1Seq = 0;
    const execOnce = async (tailEnabled) => {
      mod.setSessionTailCacheEnabledForTest(tailEnabled);
      const res = await req('POST', '/mcp-bridge/call', {
        callId: `r1-exec-${++r1Seq}`,
        conversationId: r1Conv,
        agentCommandId: r1InputId,
        provider: 'gemini',
        source: r1Source,
        surface: 'core',
        name: 'exec',
        arguments: { code: r1Code }
      });
      if (res.status !== 200 || !res.body.ok) {
        throw new Error(`R1 exec failed: ${res.status} ${JSON.stringify(res.body)}`);
      }
    };
    const r1 = await runPairedABBA(15, 2, () => execOnce(false), () => execOnce(true));
    mod.setSessionTailCacheEnabledForTest(true);

    // ------------------------------------------------------------------
    // R2: readRecentEvents + readCompletedFinal on a 2,500-event ~10 MB open session
    // ------------------------------------------------------------------
    const r2Conv = 'b2c3d4e5f6070809';
    const r2Session = await mod.createSession({ conversationId: r2Conv, title: 'R2 10MB session', provider: 'gemini' });
    await mod.upsertMessageEvent(r2Session.id, {
      kind: 'user_message',
      source: 'extension',
      time: 1_000,
      messageId: 'r2-u1',
      message: stored('Analyze 10MB session')
    });
    const r2Pad = 'y'.repeat(3_900);
    for (let i = 0; i < 2_498; i++) {
      await mod.appendEvent(r2Session.id, {
        kind: 'tool_call',
        source: 'mcp',
        time: 2_000 + i,
        call: {
          callId: `r2-tc-${i}`,
          tool: 'read',
          attribution: 'agent',
          requestId: null,
          conversationId: r2Conv,
          attributionMethod: 'request_id',
          args: stored('{}'),
          result: stored(r2Pad),
          outcome: 'ok',
          durationMs: 1,
          summary: { kind: 'read', tone: 'neutral', title: `Read ${i}` }
        }
      });
    }
    await mod.upsertMessageEvent(r2Session.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: 9_000,
      messageId: 'r2-a1',
      message: stored('Final answer for 10MB session.'),
      final: true,
      state: 'final'
    });
    await mod.flushSessions();
    const r2EventsSize = (await fs.stat(path.join(tempRoot, 'sessions', r2Session.id, 'events.jsonl'))).size;

    const r2Read = async (tailEnabled) => {
      mod.setSessionTailCacheEnabledForTest(tailEnabled);
      await mod.readRecentEvents(r2Session.id, 40, { kinds: ['tool_call'] });
      await mod.readCompletedFinal(r2Session.id, r2Conv);
    };
    const r2 = await runPairedABBA(30, 3, () => r2Read(false), () => r2Read(true));
    mod.setSessionTailCacheEnabledForTest(true);

    // ------------------------------------------------------------------
    // R3: core.read full vs outline across kernel.ts, tools-core.ts, store.ts
    // ------------------------------------------------------------------
    const regCtx = {
      roots: cfg.roots,
      caps: { ...ALL_CAPS },
      readOnly: false,
      sessionTools: true,
      agentTools: true
    };
    const makeToolCaller = (ctxObj) => {
      const handlers = new Map();
      const dummyServer = {
        registerTool(name, _cfg, wrapped) {
          handlers.set(name, wrapped);
        }
      };
      const reg = mod.createRegistrar(dummyServer, ctxObj, 'core');
      mod.registerCoreTools(reg);
      return {
        call: (name, args) => {
          const fn = handlers.get(name);
          if (!fn) throw new Error(`Missing tool handler: ${name}`);
          return fn(args, {});
        }
      };
    };
    const coreReg = makeToolCaller(regCtx);
    const makeCtx = () => ({
      startedAt: Date.now(),
      transportKey: null,
      agent: null,
      caller: { transportKey: null, requestId: null, conversationId: null, sessionId: null },
      outcome: null,
      evidence: mod.emptyEvidence()
    });
    const r3Targets = [
      '/repo/src/main/mcp/kernel.ts',
      '/repo/src/main/mcp/tools-core.ts',
      '/repo/src/main/session/store.ts'
    ];
    let fullChars = 0;
    let outlineChars = 0;
    const r3PerFile = {};
    for (const target of r3Targets) {
      const fRes = await mod.runInCallContext(makeCtx(), () => coreReg.call('read', { paths: [target], mode: 'full' }));
      const oRes = await mod.runInCallContext(makeCtx(), () => coreReg.call('read', { paths: [target], mode: 'outline' }));
      if (fRes.isError || oRes.isError) throw new Error(`R3 read failed for ${target}`);
      const fLen = fRes.content.map(c => c.text ?? '').join('\n').length;
      const oLen = oRes.content.map(c => c.text ?? '').join('\n').length;
      const rawLen = (await fs.readFile(path.join(REPO_ROOT, target.slice('/repo/'.length)), 'utf8')).length;
      fullChars += fLen;
      outlineChars += oLen;
      r3PerFile[path.basename(target)] = {
        rawFileChars: rawLen,
        fullReturnedChars: fLen,
        outlineReturnedChars: oLen,
        ratioVsRaw: roundRatio(rawLen, oLen),
        ratioVsFullReturned: roundRatio(fLen, oLen)
      };
    }
    const rawTotalChars = Object.values(r3PerFile).reduce((s, v) => s + v.rawFileChars, 0);
    const r3Timing = await runPairedABBA(
      20,
      2,
      async () => {
        for (const t of r3Targets) {
          const res = await mod.runInCallContext(makeCtx(), () => coreReg.call('read', { paths: [t], mode: 'full' }));
          if (res.isError) throw new Error(`R3 full timed read failed for ${t}`);
        }
      },
      async () => {
        for (const t of r3Targets) {
          const res = await mod.runInCallContext(makeCtx(), () => coreReg.call('read', { paths: [t], mode: 'outline' }));
          if (res.isError) throw new Error(`R3 outline timed read failed for ${t}`);
        }
      }
    );

    // ------------------------------------------------------------------
    // R4: 6-symbol core.find (6x query vs 1x queries) + maskSecrets (~400 KB TS)
    // ------------------------------------------------------------------
    const findCtx = { ...regCtx, caps: { ...ALL_CAPS, command: false } };
    const findReg = makeToolCaller(findCtx);
    const symbols = [
      'extractStructuralOutline',
      'sessionLineageIncludes',
      'prepareDirtyWorktreeNotices',
      'readCompletedFinal',
      'listSessionToolDocumentIds',
      'prepareWorkerWorkspaceSource'
    ];
    const isRgSpawn = (entry) => /(?:^|[\\/])rg(?:\.exe)?$/i.test(String(entry?.cmd ?? ''));
    // Pre-verify correctness and exact ripgrep spawn counts (6 vs 1) before timing.
    globalThis.__GF_SPAWN_LOG__.length = 0;
    const singleTexts = [];
    for (const sym of symbols) {
      const res = await mod.runInCallContext(makeCtx(), () =>
        findReg.call('find', { path: '/repo/src/main', mode: 'content', query: sym })
      );
      if (res.isError) throw new Error(`R4a single find failed for ${sym}: ${res.content?.[0]?.text ?? ''}`);
      const txt = res.content.map(c => c.text ?? '').join('\n');
      if (!txt.includes(sym)) throw new Error(`R4a single find returned no hit for ${sym}`);
      singleTexts.push(txt);
    }
    const r4SingleRgSpawns = globalThis.__GF_SPAWN_LOG__.filter(isRgSpawn).length;
    globalThis.__GF_SPAWN_LOG__.length = 0;
    const multiVerify = await mod.runInCallContext(makeCtx(), () =>
      findReg.call('find', { path: '/repo/src/main', mode: 'content', queries: symbols })
    );
    if (multiVerify.isError) throw new Error(`R4a multi find failed: ${multiVerify.content?.[0]?.text ?? ''}`);
    const multiText = multiVerify.content.map(c => c.text ?? '').join('\n');
    for (const sym of symbols) {
      if (!multiText.includes(sym)) throw new Error(`R4a multi find missing hit for ${sym}`);
    }
    const r4MultiRgSpawns = globalThis.__GF_SPAWN_LOG__.filter(isRgSpawn).length;
    if (r4SingleRgSpawns !== symbols.length || r4MultiRgSpawns !== 1) {
      throw new Error(`R4a expected rg spawns ${symbols.length} vs 1, got ${r4SingleRgSpawns} vs ${r4MultiRgSpawns}`);
    }
    const r4Find = await runPairedABBA(
      15,
      2,
      async () => {
        for (const sym of symbols) {
          const res = await mod.runInCallContext(makeCtx(), () =>
            findReg.call('find', { path: '/repo/src/main', mode: 'content', query: sym })
          );
          if (res.isError) throw new Error(`R4a timed single find failed for ${sym}`);
        }
      },
      async () => {
        const res = await mod.runInCallContext(makeCtx(), () =>
          findReg.call('find', { path: '/repo/src/main', mode: 'content', queries: symbols })
        );
        if (res.isError) throw new Error('R4a timed multi find failed');
      }
    );

    const cleanCorpus = [
      readFileSync(path.join(REPO_ROOT, 'src/main/mcp/kernel.ts'), 'utf8'),
      readFileSync(path.join(REPO_ROOT, 'src/main/mcp/tools-core.ts'), 'utf8'),
      readFileSync(path.join(REPO_ROOT, 'src/main/session/store.ts'), 'utf8')
    ].join('\n').slice(0, 400_000);
    const triggeredCorpus =
      `${cleanCorpus}\nCACHE_KEY: placeholder\nAPI_KEY=real_secret_value_1234567890\nNOTE=sk-proj-abcdefghijklmnopqrstuvwxyz1234567890ABCD\n`;
    const preCleanCheck = mod.maskSecretsPreV16(cleanCorpus);
    const v16CleanCheck = mod.maskSecrets(cleanCorpus);
    if (JSON.stringify(preCleanCheck.masked) !== JSON.stringify(v16CleanCheck.masked)) {
      throw new Error(`R4b clean parity mismatch: ${JSON.stringify(preCleanCheck.masked)} vs ${JSON.stringify(v16CleanCheck.masked)}`);
    }
    const preTrigCheck = mod.maskSecretsPreV16(triggeredCorpus);
    const v16TrigCheck = mod.maskSecrets(triggeredCorpus);
    if (JSON.stringify(preTrigCheck.masked) !== JSON.stringify(v16TrigCheck.masked) || v16TrigCheck.masked.length < 2) {
      throw new Error(`R4b triggered parity mismatch: ${JSON.stringify(preTrigCheck.masked)} vs ${JSON.stringify(v16TrigCheck.masked)}`);
    }
    const r4ShieldClean = await runPairedABBA(
      50,
      5,
      async () => { mod.maskSecretsPreV16(cleanCorpus); },
      async () => { mod.maskSecrets(cleanCorpus); }
    );
    const r4ShieldTriggered = await runPairedABBA(
      50,
      5,
      async () => { mod.maskSecretsPreV16(triggeredCorpus); },
      async () => { mod.maskSecrets(triggeredCorpus); }
    );

    // ------------------------------------------------------------------
    // R5: Gemini cos-mcp valid settle latency + 50-turn CLF_DOM.messages() cache
    // ------------------------------------------------------------------
    const domSource = readFileSync(path.join(REPO_ROOT, 'extension/chatgpt-dom.js'), 'utf8');
    const contentSource = readFileSync(path.join(REPO_ROOT, 'extension/content.js'), 'utf8');
    const measureValidSettle = async () => {
      const conv = '4f8a9b2c1d3e5f60';
      const page = new JSDOM(
        `<!doctype html><nav><a aria-label="Google Account: bench" href="#a"></a></nav><main><user-query><div class="query-text">Go</div></user-query><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button"></button></input-area-v2></main>`,
        { url: `https://gemini.google.com/app/${conv}`, runScripts: 'outside-only', pretendToBeVisual: true }
      );
      try {
        const win = page.window;
        win.TextEncoder = TextEncoder;
        Object.defineProperty(win.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
        Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return [{}]; } });
        win.postMessage = (data, targetOrigin) => queueMicrotask(() => {
          win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: targetOrigin === '*' ? win.location.origin : targetOrigin }));
        });
        let hook = null;
        let resolveCall = null;
        const called = new Promise(r => { resolveCall = r; });
        win.CLF_TEST_HOOK = (h) => { hook = h; };
        win.setInterval = () => 0;
        win.chrome = {
          runtime: {
            id: 'bench-r5',
            getManifest: () => ({ name: 'CoS Gemini Staging (bench)' }),
            onMessage: { addListener() {}, removeListener() {} },
            sendMessage: async (m) => {
              if (m.type === 'status') return { connected: true, paired: true, pending: 0 };
              if (m.type === 'correlate') return { ok: true, data: { conversationId: conv, confirmed: [] } };
              if (m.type === 'activity') return { ok: true, data: { entries: [], stream: [], pendingTools: 0 } };
              if (m.type === 'mcp_bridge_tools') return { ok: true, status: 200, data: { surfaces: [{ surface: 'core', tools: [{ name: 'read' }] }], tools: [{ surface: 'core', tool: { name: 'read' } }] } };
              if (m.type === 'mcp_bridge_call') {
                resolveCall(performance.now());
                return { ok: true, status: 200, data: { ok: true, content: [{ type: 'text', text: 'ok' }] } };
              }
              return { ok: true, pending: 0, durable: true };
            }
          },
          storage: { onChanged: { addListener() {}, removeListener() {} } }
        };
        win.eval(domSource);
        win.eval(contentSource);
        await new Promise(r => setTimeout(r, 10));
        hook.observe();
        const u = win.CLF_DOM.messages().find(r => r.role === 'user');
        hook.armGeminiPrimeMcpTurnForTest(conv, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', u.id);
        const mr = win.document.createElement('model-response');
        mr.innerHTML = '<message-content><pre><code class="language-cos-mcp">{"cos_mcp":true,"surface":"core","name":"read","arguments":{}}</code></pre></message-content>';
        const start = performance.now();
        win.document.querySelector('main').append(mr);
        hook.observe();
        const end = await called;
        return end - start;
      } finally {
        page.window.close();
      }
    };
    const settleSamples = [];
    for (let i = 0; i < 6; i++) settleSamples.push(await measureValidSettle());

    // 50-turn CLF_DOM.messages() cold (mutated every turn) vs cached (stable history)
    const turnsMarkup = Array.from({ length: 25 }, (_, i) =>
      `<user-query data-turn-key="u-${i}"><div class="query-text">Question ${i}: ${'detail '.repeat(40)}</div></user-query>` +
      `<model-response data-turn-key="a-${i}"><message-content><p>Answer ${i}: ${'explanation '.repeat(80)}</p></message-content></model-response>`
    ).join('');
    const domPage = new JSDOM(`<!doctype html><main>${turnsMarkup}</main>`, {
      url: 'https://gemini.google.com/app/dombench01',
      runScripts: 'outside-only',
      pretendToBeVisual: true
    });
    const dWin = domPage.window;
    let innerTextReads = 0;
    const origTC = Object.getOwnPropertyDescriptor(dWin.Node.prototype, 'textContent');
    for (const el of dWin.document.querySelectorAll('message-content, .query-text')) {
      Object.defineProperty(el, 'innerText', {
        configurable: true,
        get() {
          innerTextReads++;
          return origTC.get.call(this);
        }
      });
    }
    dWin.eval(domSource);
    const allPs = [...dWin.document.querySelectorAll('model-response message-content p, user-query .query-text')];
    const baseTexts = allPs.map(p => p.textContent ?? '');
    let coldReads = 0;
    let cachedReads = 0;
    let tick = 0;
    const r5Dom = await runPairedABBA(
      40,
      4,
      async () => {
        const before = innerTextReads;
        dWin.CLF_DOM.messages();
        coldReads += innerTextReads - before;
      },
      async () => {
        const before = innerTextReads;
        dWin.CLF_DOM.messages();
        cachedReads += innerTextReads - before;
      },
      {
        beforeA: () => {
          tick++;
          for (let idx = 0; idx < allPs.length; idx++) {
            allPs[idx].textContent = `${baseTexts[idx]} [m${tick}]`;
          }
        },
        beforeB: () => {
          dWin.CLF_DOM.messages();
        },
        afterWarmup: () => {
          coldReads = 0;
          cachedReads = 0;
        }
      }
    );
    if (cachedReads !== 0 || coldReads <= 0) {
      throw new Error(`R5b cache invariant failed: coldReads=${coldReads}, cachedReads=${cachedReads}`);
    }
    domPage.window.close();

    // ------------------------------------------------------------------
    // R6: 4-worker shared-cwd prepareDirtyWorktreeNotices + 30-file restoreCheckpoint
    // ------------------------------------------------------------------
    const repoDir = path.join(workDir, 'bench-repo');
    await fs.mkdir(repoDir, { recursive: true });
    await git(repoDir, 'init');
    await git(repoDir, 'config', 'user.email', 'bench@example.com');
    await git(repoDir, 'config', 'user.name', 'GF Bench');
    await git(repoDir, 'config', 'core.autocrlf', 'false');
    for (let i = 0; i < 30; i++) {
      await fs.writeFile(path.join(repoDir, `file-${String(i).padStart(2, '0')}.txt`), `base-${i}\n`, 'utf8');
    }
    await git(repoDir, 'add', '.');
    await git(repoDir, 'commit', '-m', 'base');

    const r6Conv = 'prime-r6-conv';
    mod.setWorkspaceFor(`chat:${r6Conv}`, { real: repoDir, virtual: '/workspace/bench-repo' });
    const sp = mod.spawn({
      caller: { conversationId: r6Conv, provider: 'gemini' },
      workers: [
        { label: 'W1', task: 't1' },
        { label: 'W2', task: 't2' },
        { label: 'W3', task: 't3' },
        { label: 'W4', task: 't4' }
      ]
    });
    const workers = sp.created;
    const sleepingWorkers = [];
    for (let i = 0; i < workers.length; i++) {
      const wc = `wc-r6-${i}`;
      mod.bindConversation(workers[i].id, wc, sp.runId);
      mod.setWorkspaceFor(`chat:${wc}`, { real: repoDir, virtual: '/workspace/bench-repo' });
      const done = mod.finishAgent({ conversationId: wc }, 'ok');
      sleepingWorkers.push({ ...done.info, primeConversationId: r6Conv });
    }
    const refreshSnapshots = async () => {
      await fs.writeFile(path.join(repoDir, 'file-00.txt'), 'base-0\n', 'utf8');
      for (const w of sleepingWorkers) await mod.captureWorkerGitPorcelainSnapshot(w);
      await fs.writeFile(path.join(repoDir, 'file-00.txt'), 'changed-0\n', 'utf8');
    };
    await refreshSnapshots();

    let r6UnbatchedSpawns = 0;
    let r6BatchedSpawns = 0;
    const r6Dirty = await runPairedABBA(
      10,
      1,
      async () => {
        globalThis.__GF_SPAWN_LOG__.length = 0;
        for (const w of workers) {
          await mod.prepareDirtyWorktreeNotices({ conversationId: r6Conv, provider: 'gemini' }, [{ to: w.id, text: 'wake' }]);
        }
        r6UnbatchedSpawns = globalThis.__GF_SPAWN_LOG__.filter(c => c.cmd === 'git' && c.args.includes('status')).length;
      },
      async () => {
        globalThis.__GF_SPAWN_LOG__.length = 0;
        await mod.prepareDirtyWorktreeNotices(
          { conversationId: r6Conv, provider: 'gemini' },
          workers.map(w => ({ to: w.id, text: 'wake' }))
        );
        r6BatchedSpawns = globalThis.__GF_SPAWN_LOG__.filter(c => c.cmd === 'git' && c.args.includes('status')).length;
      }
    );

    // 30-file restoreCheckpoint spawn count & ms (N=3 trials)
    await fs.writeFile(path.join(repoDir, 'file-00.txt'), 'base-0\n', 'utf8');
    const proj = await mod.addProject(repoDir);
    const cpSess = await mod.createSession({ conversationId: 'r6-cp-conv', title: 'R6 CP', provider: 'gemini' });
    await mod.assignSessionProject(cpSess.id, proj.id);
    await mod.runInCallContext({
      startedAt: Date.now(),
      transportKey: null,
      agent: null,
      caller: { transportKey: null, requestId: 'r6-cp-req', conversationId: 'r6-cp-conv', sessionId: cpSess.id },
      outcome: null,
      evidence: mod.emptyEvidence()
    }, () => mod.checkpointBeforePatch([path.join(repoDir, 'file-00.txt')]));
    const cpId = (await mod.listCheckpoints(proj.id))[0].id;
    const cpTimes = [];
    let lastTotalGitSpawns = 0;
    let lastLsTreeSpawns = 0;
    for (let t = 0; t < 3; t++) {
      for (let i = 0; i < 30; i++) {
        await fs.writeFile(path.join(repoDir, `file-${String(i).padStart(2, '0')}.txt`), `mod-${t}-${i}\n`, 'utf8');
      }
      const snap = await mod.readProjectGitSnapshot(proj.id, `${mod.CHECKPOINT_REF_PREFIX}${cpId}`);
      globalThis.__GF_SPAWN_LOG__.length = 0;
      const t0 = performance.now();
      const restored = await mod.restoreCheckpoint(proj.id, cpId, null, snap.revision, async () => true);
      cpTimes.push(performance.now() - t0);
      if (restored.restored.length !== 30) throw new Error(`Expected 30 restored files, got ${restored.restored.length}`);
      lastTotalGitSpawns = globalThis.__GF_SPAWN_LOG__.filter(c => c.cmd.includes('git')).length;
      lastLsTreeSpawns = globalThis.__GF_SPAWN_LOG__.filter(c => c.cmd.includes('git') && c.args.includes('ls-tree')).length;
    }

    const headCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const extStamp = readFileSync(path.join(REPO_ROOT, 'extension/build-stamp.txt'), 'utf8').trim();
    const results = {
      meta: {
        timestamp: new Date().toISOString(),
        baseCommit: headCommit,
        extStamp,
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        cpu: os.cpus()[0]?.model ?? 'unknown',
        cores: os.cpus().length
      },
      R1_nested_exec_16_reads: {
        eventsJsonlBytes: r1EventsSize,
        tailCacheOff: r1.a,
        tailCacheOn: r1.b,
        speedupMedian: roundRatio(r1.a.medianMs, r1.b.medianMs),
        speedupP95: roundRatio(r1.a.p95Ms, r1.b.p95Ms),
        v15ReferenceMedianMs: 846.58,
        v15ReferenceP95Ms: 1257.99,
        ratioVsV15Median: roundRatio(846.58, r1.b.medianMs),
        scope: 'Open Gemini Prime session (~4 MB events.jsonl), 16 sequential nested tools.read calls inside one core.exec (N=15 ABBA). v15 reference was measured in outputs/gf-next-leap-20261206 before questionRevision + non-blocking nested recording + tail cache.'
      },
      R2_session_tail_10mb: {
        eventsCount: 2500,
        eventsJsonlBytes: r2EventsSize,
        diskScanTailOff: r2.a,
        memoryTailOn: r2.b,
        speedupMedian: roundRatio(r2.a.medianMs, r2.b.medianMs),
        speedupP95: roundRatio(r2.a.p95Ms, r2.b.p95Ms),
        scope: 'Open 2,500-event (~10 MB) session: readRecentEvents(40, tool_call) + readCompletedFinal (N=30 ABBA). Cold/externally-modified journals fall back to Buffer kind-prefiltered disk scan.'
      },
      R3_structural_outline_read: {
        files: r3PerFile,
        rawTotalChars,
        fullReturnedChars: fullChars,
        outlineReturnedChars: outlineChars,
        charReductionVsRaw: roundRatio(rawTotalChars, outlineChars),
        charReductionVsFullReturned: roundRatio(fullChars, outlineChars),
        fullReadTiming: r3Timing.a,
        outlineReadTiming: r3Timing.b,
        scope: 'Real kernel.ts + tools-core.ts + store.ts via core.read mode=full vs mode=outline (N=20 ABBA). Outline trades full body text for Lstart-Lend structural signatures; follow-up targeted line reads remain required before edits.'
      },
      R4_multiquery_find_and_shield: {
        find6Symbols: {
          sixSingleQueries: r4Find.a,
          oneMultiQuery: r4Find.b,
          singleQueryRgSpawns: r4SingleRgSpawns,
          multiQueryRgSpawns: r4MultiRgSpawns,
          verifiedSymbolsMatched: symbols.length,
          speedupMedian: roundRatio(r4Find.a.medianMs, r4Find.b.medianMs),
          scope: '6 exact symbol lookups in src/main via bundled rg.exe (N=15 ABBA): 6 spawns vs 1 spawn with repeated -e flags; all 6 hits & !isError asserted.'
        },
        secretsShield400KB: {
          corpusChars: cleanCorpus.length,
          clean: {
            preV16Exact: r4ShieldClean.a,
            v16ThreeGate: r4ShieldClean.b,
            speedupMedian: roundRatio(r4ShieldClean.a.medianMs, r4ShieldClean.b.medianMs)
          },
          triggered: {
            corpusChars: triggeredCorpus.length,
            maskedKinds: v16TrigCheck.masked,
            preV16Exact: r4ShieldTriggered.a,
            v16ThreeGate: r4ShieldTriggered.b,
            speedupMedian: roundRatio(r4ShieldTriggered.a.medianMs, r4ShieldTriggered.b.medianMs)
          },
          scope: 'Exact 3e95744 maskSecrets vs v16 3-gate maskSecrets on 400 KB real TS source (clean + token/setting-triggered, parity asserted), N=50 ABBA.'
        }
      },
      R5_gemini_settle_and_dom_cache: {
        validCosMcpSettle: {
          v15FixedSettleMs: 1250,
          v16Measured: stats(settleSamples),
          speedupMedian: roundRatio(1250, stats(settleSamples).medianMs),
          scope: 'JSDOM Gemini page, complete valid JSON cos-mcp block with generating()=false (N=6). Invalid/partial JSON retains 1,200/1,250 ms settle.'
        },
        dom50TurnMessages: {
          coldMutated: r5Dom.a,
          cachedStable: r5Dom.b,
          speedupMedian: roundRatio(r5Dom.a.medianMs, r5Dom.b.medianMs),
          coldInnerTextReadsTotal: coldReads,
          cachedInnerTextReadsTotal: cachedReads,
          scope: '50-turn Gemini JSDOM thread (N=40 ABBA): all-turns mutated vs steady-state historical turns with WeakMap + MutationObserver.takeRecords().'
        }
      },
      R6_git_batching: {
        dirtyNotices4Workers: {
          unbatched4Calls: r6Dirty.a,
          batchedSingleCall: r6Dirty.b,
          unbatchedGitStatusSpawns: r6UnbatchedSpawns,
          batchedGitStatusSpawns: r6BatchedSpawns,
          speedupMedian: roundRatio(r6Dirty.a.medianMs, r6Dirty.b.medianMs),
          scope: '4 sleeping workers sharing one local Git repository (N=10 ABBA).'
        },
        checkpointRestore30Files: {
          v16Timing: stats(cpTimes),
          v16LsTreeSpawns: lastLsTreeSpawns,
          preV16EstimatedLsTreeSpawns: 90,
          totalGitSpawnsPerRestore: lastTotalGitSpawns,
          lsTreeSpawnReduction: roundRatio(90, lastLsTreeSpawns),
          scope: '30 modified tracked files restored via restoreCheckpoint (N=3). Per-file hash-object and cat-file --filters remain untouched for safety.'
        }
      }
    };

    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.writeFile(path.join(OUT_DIR, 'bench-results.json'), JSON.stringify(results, null, 2) + '\n', 'utf8');

    const md = [
      '# GemForge v16 ("Next-Leap II") Paired Interleaved A/B Benchmark',
      '',
      `- Base commit: \`${headCommit}\` | Extension stamp: \`${extStamp}\``,
      `- Runtime: Node \`${process.version}\` on \`${process.platform}-${process.arch}\` (${os.cpus().length} cores: ${os.cpus()[0]?.model ?? 'unknown'})`,
      `- Timestamp: \`${results.meta.timestamp}\``,
      '- Pairing order: interleaved `ABBA` after warmup, run uncontended. Independent subsystem ratios are **not** multiplied together.',
      '',
      '| Bench | Regime (N) | Baseline (median / p95) | v16 (median / p95) | Ratio | Scope / Caveat |',
      '|---|---:|---:|---:|---:|---|',
      `| R1 \`core.exec\` 16 reads (~${(r1EventsSize / 1e6).toFixed(1)} MB log) | 15 | ${r1.a.medianMs} / ${r1.a.p95Ms} ms (tailOff) | ${r1.b.medianMs} / ${r1.b.p95Ms} ms (tailOn) | **${results.R1_nested_exec_16_reads.speedupMedian}x** (${results.R1_nested_exec_16_reads.ratioVsV15Median}x vs v15 846.58 ms) | Open session; v15 ref includes pre-fix \`questionRevision\` + sync nested recording |`,
      `| R2 \`readRecentEvents\`+\`Final\` (~${(r2EventsSize / 1e6).toFixed(1)} MB) | 30 | ${r2.a.medianMs} / ${r2.a.p95Ms} ms | ${r2.b.medianMs} / ${r2.b.p95Ms} ms | **${results.R2_session_tail_10mb.speedupMedian}x** | Open session in-memory tail; cold/externally modified falls back to disk |`,
      `| R3 \`core.read\` outline (3 real TS files) | 20 | ${rawTotalChars} raw / ${fullChars} ret chars (${r3Timing.a.medianMs} ms) | ${outlineChars} chars (${r3Timing.b.medianMs} ms) | **${results.R3_structural_outline_read.charReductionVsRaw}x** raw (**${results.R3_structural_outline_read.charReductionVsFullReturned}x** ret) | Structural map only; edit requires targeted \`start_line/end_line\` read |`,
      `| R4a \`core.find\` 6 symbols (\`rg.exe\`) | 15 | ${r4Find.a.medianMs} / ${r4Find.a.p95Ms} ms (${r4SingleRgSpawns} rg spawns) | ${r4Find.b.medianMs} / ${r4Find.b.p95Ms} ms (${r4MultiRgSpawns} rg spawn) | **${results.R4_multiquery_find_and_shield.find6Symbols.speedupMedian}x** | Verified ${symbols.length}/${symbols.length} symbol hits, \`!isError\`, repeated \`-e\` flags |`,
      `| R4b \`maskSecrets\` clean (400 KB TS) | 50 | ${r4ShieldClean.a.medianMs} / ${r4ShieldClean.a.p95Ms} ms (exact \`3e95744\`) | ${r4ShieldClean.b.medianMs} / ${r4ShieldClean.b.p95Ms} ms | **${results.R4_multiquery_find_and_shield.secretsShield400KB.clean.speedupMedian}x** | Fast-path no-hit TS source; parity asserted |`,
      `| R4c \`maskSecrets\` triggered (400 KB TS) | 50 | ${r4ShieldTriggered.a.medianMs} / ${r4ShieldTriggered.a.p95Ms} ms (exact \`3e95744\`) | ${r4ShieldTriggered.b.medianMs} / ${r4ShieldTriggered.b.p95Ms} ms | **${results.R4_multiquery_find_and_shield.secretsShield400KB.triggered.speedupMedian}x** | Real token + setting tail; identical masked kinds (${v16TrigCheck.masked.join(', ')}) |`,
      `| R5a \`cos-mcp\` valid settle wait | 6 | 1250 ms (fixed v15) | ${results.R5_gemini_settle_and_dom_cache.validCosMcpSettle.v16Measured.medianMs} / ${results.R5_gemini_settle_and_dom_cache.validCosMcpSettle.v16Measured.p95Ms} ms | **${results.R5_gemini_settle_and_dom_cache.validCosMcpSettle.speedupMedian}x** | Complete valid JSON + idle DOM; invalid JSON keeps 1200/1250 ms |`,
      `| R5b \`CLF_DOM.messages()\` 50 turns | 40 | ${r5Dom.a.medianMs} ms (${coldReads} reads) | ${r5Dom.b.medianMs} ms (${cachedReads} reads) | **${results.R5_gemini_settle_and_dom_cache.dom50TurnMessages.speedupMedian}x** | Steady-state historical turns (0 extra \`innerText\` reads) |`,
      `| R6a Dirty notices (4 workers, 1 repo) | 10 | ${r6Dirty.a.medianMs} ms (${r6UnbatchedSpawns} spawns) | ${r6Dirty.b.medianMs} ms (${r6BatchedSpawns} spawn) | **${results.R6_git_batching.dirtyNotices4Workers.speedupMedian}x** | Shared \`cwd\` only; separate worktrees check each tree once |`,
      `| R6b Checkpoint restore (30 files) | 3 | 90 est \`ls-tree\` spawns | ${lastLsTreeSpawns} \`ls-tree\` (${results.R6_git_batching.checkpointRestore30Files.v16Timing.medianMs} ms, ${lastTotalGitSpawns} total git) | **${results.R6_git_batching.checkpointRestore30Files.lsTreeSpawnReduction}x** \`ls-tree\` | Per-file \`hash-object\` and \`cat-file --filters\` kept intact |`,
      ''
    ].join('\n');
    await fs.writeFile(path.join(OUT_DIR, 'SUMMARY.md'), md, 'utf8');
    console.log(md);
  } finally {
    await mod.disposeCodeModePool?.();
    if (mcpEndpoint) {
      mod.publishBridgeMcpEndpoint(null);
      await mcpEndpoint.stop();
    }
    await mod.stopBridge?.();
    await mod.flushSessions?.();
    await mod.flushDurable?.();
    mod.resetSessionStoreForTests?.();
    mod.resetDurableForTests?.();
    await fs.unlink(outFile).catch(() => {});
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
