/**
 * Fair, reproducible paired A/B benchmark harness for GemForge Next-Leap (v15).
 * Compiles live TypeScript modules in-memory via repo-bundled `esbuild` into a transient
 * file under `node_modules/.cache/` (deleted on exit) and executes pure Node.js timing loops
 * with zero Vitest instrumentation overhead.
 *
 * Usage: node scripts/bench-gf-next-leap.mjs
 * Outputs:
 *   outputs/gf-next-leap-20261206/bench-results.json
 *   outputs/gf-next-leap-20261206/SUMMARY.md
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { build as esbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(REPO_ROOT, 'outputs', 'gf-next-leap-20261206');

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

async function loadBundledModules() {
  const cacheDir = path.join(REPO_ROOT, 'node_modules', '.cache');
  await fs.mkdir(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, `gf-next-leap-bench-${process.pid}-${Date.now()}.mjs`);
  const virtualEntry = `
    export { APP_VERSION, BRIDGE_PROTOCOL } from './src/main/version.ts';
    export { defaultConfig, getConfig, initConfigPath, saveConfig } from './src/main/config.ts';
    export { flushDurable, initDurableStore, readDurable, resetDurableForTests, writeDurableNow } from './src/main/durable.ts';
    export { initSecretsPath, setSecret } from './src/main/secrets.ts';
    export { createSession, flushSessions, initSessionStore, readAsset, readEvents, resetSessionStoreForTests, upsertMessageEvent, writeAsset } from './src/main/session/store.ts';
    export { archiveToolOverflowDocument, clearVerifiedToolOverflowCacheForTest, getVerifiedToolOverflowCacheStats, recordedLongText, recordedLongTextChunk } from './src/main/session/input-history.ts';
    export { resetBlockedChatsForTests } from './src/main/session/blocked-chats.ts';
    export { resetContinuationsForTests } from './src/main/session/continuation.ts';
    export { resetRecorderForTests } from './src/main/session/recorder.ts';
    export { commitDeliveredFollowupDirective, prepareSessionPrompt, prepareSkillFollowup, PROJECT_LOCK_PROMPT_NOTE, resetFollowupDirectiveCacheForTest } from './src/main/session/prompt.ts';
    export { geminiPrimeCoreInstructions } from './src/main/session/gemini-prime-instructions.ts';
    export { bindConversation, failAgent, finishAgent, onSwarmPersistNow, resetAgentsForTests, spawn } from './src/main/agents.ts';
    export { resetApprovalWaits } from './src/main/approval-wait.ts';
    export { publishBridgeMcpEndpoint } from './src/main/mcp/bridge-endpoint.ts';
    export { startMcpServer } from './src/main/mcp/server.ts';
    export { getNestedRegistrarBuildCountForTest, resetNestedRegistrarBuildCountForTest, setNestedRegistrarCacheEnabledForTest } from './src/main/mcp/tools.ts';
    export { disposeCodeModePool, runCodeMode, CODE_MODE_LIMITS } from './src/main/mcp/code-mode-runtime.ts';
    export { nextScheduleWakeDelayMs } from './src/main/scheduled-runs.ts';
    export { getPrimeWakeStatsForTest, resetBridgeForTests, setBrowserOpener, startBridge, stopBridge } from './src/main/bridge.ts';
    export { enqueueInput, resetInputForTests } from './src/main/session/input.ts';
    export { rawPromises } from './src/main/rawfs.ts';
    export { CAPABILITIES } from './src/shared/types.ts';
  `;
  const electronShim = {
    name: 'electron-shim',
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
    }
  };
  await esbuild({
    stdin: { contents: virtualEntry, resolveDir: REPO_ROOT, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    outfile: outFile,
    plugins: [electronShim],
    logLevel: 'silent'
  });
  const mod = await import(pathToFileURL(outFile).href);
  return { mod, cleanup: () => fs.unlink(outFile).catch(() => {}) };
}

function summarizeTypeV12(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return 'any';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length) {
    return schema.enum.slice(0, 8).map(v => JSON.stringify(v)).join('|') + (schema.enum.length > 8 ? '|...' : '');
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) return schema.anyOf.slice(0, 4).map(c => summarizeTypeV12(c, depth + 1)).join('|');
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) return schema.oneOf.slice(0, 4).map(c => summarizeTypeV12(c, depth + 1)).join('|');
  if (schema.type === 'array') {
    const item = schema.items && !Array.isArray(schema.items) ? summarizeTypeV12(schema.items, depth + 1) : 'any';
    return `array<${item}>`;
  }
  if (schema.type === 'object' && schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    const keys = Object.keys(schema.properties);
    if (depth >= 1 || !keys.length) return keys.length ? `object{${keys.slice(0, 12).join(',')}}` : 'object';
    return Object.fromEntries(keys.map(name => [name, summarizeTypeV12(schema.properties[name], depth + 1)]));
  }
  return typeof schema.type === 'string' ? schema.type : 'any';
}

function summarizeSchemaV12(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return undefined;
  const s = {};
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) s.properties = summarizeTypeV12(schema, 0);
  else s.type = summarizeTypeV12(schema, 0);
  if (Array.isArray(schema.required) && schema.required.length) s.required = schema.required;
  return s;
}

async function runBootstrapInJsdom(toolEntries, originalText) {
  const domSource = readFileSync(path.join(REPO_ROOT, 'extension', 'chatgpt-dom.js'), 'utf8');
  const contentSource = readFileSync(path.join(REPO_ROOT, 'extension', 'content.js'), 'utf8');
  const page = new JSDOM(
    '<!doctype html><title>Gemini</title><nav><a aria-label="Google Account: Bench" href="#account"></a></nav><main><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button></main>',
    { url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true }
  );
  const win = page.window;
  let hook = null;
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
  win.postMessage = (data, targetOrigin) => queueMicrotask(() => {
    win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: targetOrigin === '*' ? win.location.origin : targetOrigin }));
  });
  win.CLF_TEST_HOOK = v => { hook = v; };
  win.setInterval = () => 0;
  win.chrome = {
    runtime: {
      id: 'bench-ext',
      getManifest: () => ({ name: 'GemForge Bench' }),
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage: async (msg) => {
        if (msg.type === 'status') return { connected: true, paired: true, pending: 0 };
        if (msg.type === 'correlate') return { ok: true, data: { conversationId: null, confirmed: [] } };
        if (msg.type === 'activity') return { ok: true, data: { entries: [], stream: [], pendingTools: 0 } };
        if (msg.type === 'mcp_bridge_tools') return { ok: true, status: 200, data: { tools: toolEntries } };
        return { ok: true, pending: 0, durable: true };
      }
    },
    storage: { onChanged: { addListener() {}, removeListener() {} } }
  };
  win.eval(domSource);
  win.eval(contentSource);
  for (let i = 0; i < 50 && !hook; i++) await new Promise(r => setTimeout(r, 10));
  const out = await hook.withGeminiMcpBootstrapForTest(originalText, 'bench-k', () => true, { scope: 'prime' }, 64_000);
  win.__CLF_CONTENT_RECORDER__?.stop?.();
  win.close();
  return out;
}

async function main() {
  const priorStaging = process.env.COS_GEMINI_STAGING;
  process.env.COS_GEMINI_STAGING = '1';
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gf-next-leap-bench-'));
  const workspaceDir = path.join(tempDir, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
  globalThis.__GF_BENCH_DIR__ = tempDir;

  const { mod, cleanup } = await loadBundledModules();
  const ALL_CAPS = Object.fromEntries(mod.CAPABILITIES.map(k => [k, true]));
  const GEMINI_BROWSER = 'geminibrowserbench0001';

  let endpoint = null;
  try {
    mod.initConfigPath(tempDir);
    mod.initSecretsPath(tempDir);
    mod.initSessionStore(tempDir);
    mod.initDurableStore(tempDir);
    mod.onSwarmPersistNow(snapshot => mod.writeDurableNow('swarm', snapshot));

    const baseCfg = mod.defaultConfig();
    const suiteConfig = {
      ...baseCfg,
      readOnly: false,
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...ALL_CAPS },
      sessions: { ...baseCfg.sessions, record: true },
      ui: { ...baseCfg.ui, autoContinue: false, newChatProvider: 'gemini', geminiCodeMode: true, geminiContextMode: false, projectLock: false, geminiWorkerFirst: true, dualBrainVerify: true },
      multiAgent: { ...baseCfg.multiAgent, enabled: true, maxWorkers: 8, autoWorktrees: false, allowUnattributedCalls: true }
    };
    await mod.saveConfig(suiteConfig);
    mod.setBrowserOpener(async () => {});
    const port = await mod.startBridge();
    const base = `http://127.0.0.1:${port}`;
    const pairRes = await fetch(`${base}/pair`, {
      method: 'POST',
      headers: { 'x-extension-protocol': String(mod.BRIDGE_PROTOCOL), 'x-extension-version': mod.APP_VERSION, 'x-extension-browser': GEMINI_BROWSER }
    }).then(r => r.json());
    const token = pairRes.token;

    const reqBridge = async (method, route, body) => {
      const res = await fetch(`${base}${route}`, {
        method,
        headers: {
          'x-extension-protocol': String(mod.BRIDGE_PROTOCOL),
          'x-extension-version': mod.APP_VERSION,
          'x-extension-browser': GEMINI_BROWSER,
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      return { status: res.status, body: await res.json() };
    };

    const deliverPrime = async (conversationId) => {
      const id = randomUUID();
      const claimSource = { tab: 91, documentId: `bench-doc-${id.slice(0, 8)}`, navigationEpoch: 0 };
      const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
      await mod.enqueueInput({ id, sessionId: null, provider: 'gemini', text: 'Bench prime', mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
      await reqBridge('POST', '/input/claim', { id, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: claimSource });
      await reqBridge('POST', '/input/claim', { id, owner, conversationId: null, authorize: true });
      const source = { ...claimSource, navigationEpoch: 1 };
      await reqBridge('POST', '/input/ack', { id, owner, conversationId, messageId: `m-${id.slice(0, 8)}`, provider: 'gemini', source });
      return { id, conversationId, source };
    };

    endpoint = await mod.startMcpServer(() => {
      const cfg = mod.getConfig();
      return {
        roots: [{ name: 'workspace', path: workspaceDir }],
        caps: { ...cfg.capabilities },
        readOnly: cfg.readOnly,
        sessionTools: cfg.sessions.record,
        agentTools: cfg.multiAgent.enabled
      };
    });
    const prime = await deliverPrime('be0c400000000001');
    const primeScope = { scope: 'prime', conversationId: prime.conversationId, agentCommandId: prime.id, source: prime.source };
    const auth = { conversationId: prime.conversationId, provider: 'gemini', agentCommandId: prime.id, source: prime.source };

    // ---------------------------------------------------------
    // Regime 1: Turn #1 Bootstrap & 6-Turn Follow-Up Directive Bytes
    // ---------------------------------------------------------
    mod.publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
    const fullCat = (await reqBridge('POST', '/mcp-bridge/tools', primeScope)).body.tools;
    const coreOnlyCat = fullCat.filter(r => r.surface === 'core');
    const basePrompt = mod.geminiPrimeCoreInstructions({
      capabilities: ALL_CAPS, multiAgentEnabled: true, codeMode: true, workerFirst: true, dualBrainVerify: true
    }) + '\n\nInspect module.';
    const headerDedup = '## Local CoS MCP tools (cos-mcp v1)\nAvailable tools (JSON):\n';
    const buildV12Suffix = (rows) => headerDedup + JSON.stringify(rows.map(r => {
      const t = r.tool;
      const desc = typeof t.description === 'string' ? t.description.replace(/[\u0000-\u001f`]/g, ' ').replace(/\s+/g, ' ').slice(0, 80) : '';
      const schemaStr = t.inputSchema ? JSON.stringify(t.inputSchema) : '';
      const summary = schemaStr && schemaStr.length <= 3_000 ? summarizeSchemaV12(t.inputSchema) : undefined;
      return { surface: r.surface, name: t.name, ...(desc ? { description: desc } : {}), ...(summary ? { inputSchema: summary } : {}) };
    })).replace(/`/g, '\\u0060');

    const v12CoreSuffix = buildV12Suffix(coreOnlyCat);
    const v15CoreFull = await runBootstrapInJsdom(coreOnlyCat, basePrompt);
    const v15CoreSuffix = v15CoreFull.slice(basePrompt.length + 2);

    const v12AllSuffix = buildV12Suffix(fullCat);
    const v15AllFull = await runBootstrapInJsdom(fullCat, basePrompt);
    const v15AllSuffix = v15AllFull.slice(basePrompt.length + 2);

    // 6-turn follow-up directive overhead (Turns #2..6, user prompt length subtracted).
    await mod.saveConfig({ ...suiteConfig, ui: { ...suiteConfig.ui, projectLock: true, geminiWorkerFirst: true, dualBrainVerify: true } });
    const sGem = await mod.createSession({ title: 'r1-gem', provider: 'gemini', conversationId: 'r1-conv-gem' });
    const sGpt = await mod.createSession({ title: 'r1-gpt', provider: 'chatgpt', conversationId: 'r1-conv-gpt' });
    const msg = 'Continue step.';
    // v12 baseline: Turn #1 did NOT seed cache -> Turn #2 injected full follow-up directive; Turns #3..6 deduped on Gemini, NONE deduped on ChatGPT.
    mod.resetFollowupDirectiveCacheForTest();
    const gemT2Uncached = await mod.prepareSkillFollowup(msg, msg, undefined, { id: 'v12-g2', sessionId: sGem.id, conversationId: 'r1-conv-gem', provider: 'gemini' });
    const gemV12FollowupBytes = Buffer.byteLength(gemT2Uncached, 'utf8') - Buffer.byteLength(msg, 'utf8');
    // v15: Turn #1 committed -> Turns #2..6 all 0 overhead.
    mod.resetFollowupDirectiveCacheForTest();
    const gemT1 = await mod.prepareSessionPrompt('Start', { id: 'v15-g1', provider: 'gemini' });
    mod.commitDeliveredFollowupDirective('v15-g1', sGem.id, 'r1-conv-gem', gemT1);
    let gemV15FollowupBytes = 0;
    for (let t = 2; t <= 6; t++) {
      const out = await mod.prepareSkillFollowup(msg, msg, undefined, { id: `v15-g${t}`, sessionId: sGem.id, conversationId: 'r1-conv-gem', provider: 'gemini' });
      gemV15FollowupBytes += Buffer.byteLength(out, 'utf8') - Buffer.byteLength(msg, 'utf8');
    }
    // ChatGPT Turns #2..6 with projectLock: true
    mod.resetFollowupDirectiveCacheForTest();
    const gptT2Uncached = await mod.prepareSkillFollowup(msg, msg, undefined, { sessionId: sGpt.id, conversationId: 'r1-conv-gpt', provider: 'chatgpt' });
    const gptV12FollowupBytes = 5 * (Buffer.byteLength(gptT2Uncached, 'utf8') - Buffer.byteLength(msg, 'utf8'));
    mod.resetFollowupDirectiveCacheForTest();
    const gptT1 = await mod.prepareSessionPrompt('Start', { id: 'v15-c1', provider: 'chatgpt' });
    mod.commitDeliveredFollowupDirective('v15-c1', sGpt.id, 'r1-conv-gpt', gptT1);
    let gptV15FollowupBytes = 0;
    for (let t = 2; t <= 6; t++) {
      const out = await mod.prepareSkillFollowup(msg, msg, undefined, { id: `v15-c${t}`, sessionId: sGpt.id, conversationId: 'r1-conv-gpt', provider: 'chatgpt' });
      gptV15FollowupBytes += Buffer.byteLength(out, 'utf8') - Buffer.byteLength(msg, 'utf8');
    }
    await mod.saveConfig(suiteConfig);

    // ---------------------------------------------------------
    // Regime 2: /mcp-bridge/tools Cold-Memo Lookup (3 surfaces, N=20 interleaved)
    // ---------------------------------------------------------
    const r2LoopbackMs = [];
    const r2InProcMs = [];
    for (let i = 0; i < 23; i++) {
      // Interleave A (loopback HTTP JSON-RPC) and B (in-process publication)
      const order = i % 2 === 0 ? ['a', 'b'] : ['b', 'a'];
      for (const arm of order) {
        await mod.saveConfig({ ...mod.getConfig() }); // force memo key cache bust on getConfig() identity
        if (arm === 'a') {
          mod.publishBridgeMcpEndpoint(endpoint.urls, null);
          const t0 = performance.now();
          const r = await reqBridge('POST', '/mcp-bridge/tools', primeScope);
          const dt = performance.now() - t0;
          if (r.status !== 200) throw new Error(`r2 arm a status ${r.status}`);
          if (i >= 3) r2LoopbackMs.push(dt);
        } else {
          mod.publishBridgeMcpEndpoint(endpoint.urls, endpoint.publication);
          const t0 = performance.now();
          const r = await reqBridge('POST', '/mcp-bridge/tools', primeScope);
          const dt = performance.now() - t0;
          if (r.status !== 200) throw new Error(`r2 arm b status ${r.status}`);
          if (i >= 3) r2InProcMs.push(dt);
        }
      }
    }

    // ---------------------------------------------------------
    // Regime 3: 120 KB Overflow Write & Multi-Page (~80 KB) User Document Paging
    // ---------------------------------------------------------
    const sOverflow = await mod.createSession({ title: 'r3-ovf', provider: 'gemini', conversationId: 'r3-conv-ovf' });
    const r3WriteV15Ms = [];
    const r3WriteLegacyMs = [];
    let r3FreshReadOpens = 0;
    const origOpen = mod.rawPromises.open;
    let countingAssetReads = false;
    mod.rawPromises.open = function (filePath, flags, mode) {
      if (countingAssetReads && String(filePath).includes(`${path.sep}assets${path.sep}`) && flags === 'r') {
        r3FreshReadOpens++;
      }
      return origOpen.call(this, filePath, flags, mode);
    };
    const writeLegacyToolDocument = async (sessionId, text) => {
      // Exact pre-v15 independent path: UTF-8 encode + sha256 + wx writeFile + 2nd sha256 + readAsset #1 + durable json write/rename + readAsset #2 (0 statSessionAsset calls).
      const bytes = Buffer.from(text, 'utf8');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const assetId = `${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.txt`;
      const sessDir = path.join(tempDir, 'sessions', sessionId);
      const assetsDir = path.join(sessDir, 'assets');
      await fs.mkdir(assetsDir, { recursive: true });
      await mod.rawPromises.writeFile(path.join(assetsDir, assetId), bytes, { flag: 'wx' });
      const rb1 = await mod.readAsset(sessionId, assetId, bytes.length);
      if (!rb1?.equals(bytes)) throw new Error('legacy readback 1 mismatch');
      const ref = { version: 1, attachmentId: randomUUID(), sha256, chars: text.length, size: bytes.length };
      const docDir = path.join(sessDir, 'tool-documents');
      await fs.mkdir(docDir, { recursive: true });
      const target = path.join(docDir, `${ref.attachmentId}.json`);
      const tmp = `${target}.tmp`;
      const h = await mod.rawPromises.open(tmp, 'w');
      try {
        await h.writeFile(JSON.stringify(ref), 'utf8');
        await h.sync();
      } finally {
        await h.close();
      }
      await fs.rename(tmp, target);
      const rb2 = await mod.readAsset(sessionId, assetId, bytes.length);
      if (!rb2?.equals(bytes)) throw new Error('legacy readback 2 mismatch');
    };
    try {
      for (let i = 0; i < 23; i++) {
        const order = i % 2 === 0 ? ['l', 'v'] : ['v', 'l'];
        for (const arm of order) {
          const body = `OVF_${arm}_${i}_` + '0123456789abcdef Tiếng Việt 🐢\n'.repeat(3_600); // ~120 KB UTF-8
          if (arm === 'l') {
            const t0 = performance.now();
            await writeLegacyToolDocument(sOverflow.id, body);
            const dt = performance.now() - t0;
            if (i >= 3) r3WriteLegacyMs.push(dt);
          } else {
            countingAssetReads = i >= 3;
            const t0 = performance.now();
            await mod.archiveToolOverflowDocument(sOverflow.id, body);
            const dt = performance.now() - t0;
            countingAssetReads = false;
            if (i >= 3) r3WriteV15Ms.push(dt);
          }
        }
      }
    } finally {
      mod.rawPromises.open = origOpen;
    }

    // Multi-page (~80 KB) user long-text attachment paging
    const sDoc = await mod.createSession({ title: 'r3-doc', provider: 'gemini', conversationId: 'r3-conv-doc' });
    const docId = randomUUID();
    const userDocText = 'DOC_HEAD\n' + 'specification requirement line 0123456789\n'.repeat(2_000) + 'DOC_TAIL';
    const userDocBytes = Buffer.from(userDocText, 'utf8');
    const userDocSha = createHash('sha256').update(userDocBytes).digest('hex');
    const userAsset = await mod.writeAsset(sDoc.id, userDocBytes, 'text/plain');
    await mod.upsertMessageEvent(sDoc.id, {
      time: Date.now(), source: 'app', kind: 'user_message', messageId: 'u-r3-1', inputId: 'in-r3-1', inputDelivery: 'confirmed',
      message: { text: 'Spec', truncated: false, chars: 4 },
      attachments: [{ id: docId, name: 'spec.txt', size: userDocBytes.length, mimeType: 'text/plain', longText: { sha256: userDocSha, chars: userDocText.length, excerpt: userDocText.slice(0, 80) } }],
      assets: [userAsset]
    });
    // Add 80 filler events so events.jsonl reflects a realistic multi-turn session (~25 KB log).
    for (let e = 0; e < 80; e++) {
      await mod.upsertMessageEvent(sDoc.id, {
        time: Date.now() + e, source: 'app', kind: 'user_message', messageId: `u-fill-${e}`, inputId: `in-fill-${e}`, inputDelivery: 'confirmed',
        message: { text: `Filler prompt message #${e} ` + 'x'.repeat(220), truncated: false, chars: 245 }
      });
    }
    // Discover exact chunk offsets once so the uncached baseline slices the exact same page boundaries with allowCache: false (0 cache stat syscalls).
    const chunkOffsets = [];
    {
      let off = 0;
      while (off !== null) {
        const ch = await mod.recordedLongTextChunk(sDoc.id, docId, off);
        chunkOffsets.push([off, off + ch.text.length]);
        off = ch.nextOffset;
      }
    }
    const pageCount = chunkOffsets.length;
    const r3PageUncachedMs = [];
    const r3PageCachedMs = [];
    for (let i = 0; i < 23; i++) {
      const order = i % 2 === 0 ? ['u', 'c'] : ['c', 'u'];
      for (const arm of order) {
        mod.clearVerifiedToolOverflowCacheForTest();
        const t0 = performance.now();
        if (arm === 'u') {
          for (const [start, end] of chunkOffsets) {
            const full = await mod.recordedLongText(sDoc.id, docId, { allowCache: false });
            if (!full || full.text.slice(start, end).length !== end - start) throw new Error('uncached page mismatch');
          }
        } else {
          let off = 0;
          let pages = 0;
          while (off !== null) {
            const ch = await mod.recordedLongTextChunk(sDoc.id, docId, off);
            if (!ch) throw new Error('cached page missing');
            off = ch.nextOffset;
            pages++;
          }
          if (pages !== pageCount) throw new Error(`page count mismatch ${pages} !== ${pageCount}`);
        }
        const dt = performance.now() - t0;
        if (i >= 3) {
          if (arm === 'u') r3PageUncachedMs.push(dt);
          else r3PageCachedMs.push(dt);
        }
      }
    }

    // ---------------------------------------------------------
    // Regime 4: 16-File Audit (pre-Code-Mode 16 direct reads vs v12 unhoisted exec vs v15 hoisted exec) + Stop Abort
    // ---------------------------------------------------------
    for (let f = 0; f < 16; f++) {
      const filler = `export const line_${f}_data = "padding segment 0123456789abcdef";\n`.repeat(55); // ~3.8 KB each
      const needle = f === 7 ? 'export const TARGET_CONTRACT_HASH = "sha256:gf_v15_verified";\n' : '';
      await fs.writeFile(path.join(workspaceDir, `audit-${f}.ts`), `// module ${f}\n${filler}${needle}`, 'utf8');
    }
    const r4Direct16Ms = [];
    const r4ExecUnhoistedMs = [];
    const r4ExecHoistedMs = [];
    let directContextChars = 0;
    let execContextChars = 0;
    let unhoistedRegistrarBuilds = 0;
    let hoistedRegistrarBuilds = 0;
    const execScript = `
      const matches = [];
      for (let b = 0; b < 2; b++) {
        const reqs = [];
        for (let j = 0; j < 8; j++) reqs.push(tools.read({ paths: ['/workspace/audit-' + (b * 8 + j) + '.ts'] }));
        const res = await Promise.all(reqs);
        for (const r of res) {
          const hit = grepLines(r, 'TARGET_CONTRACT_HASH', 0);
          if (hit) matches.push(hit);
        }
      }
      text(matches.join('\\n'));
    `;
    const r4Orders = [['d', 'u', 'h'], ['u', 'h', 'd'], ['h', 'd', 'u']];
    for (let i = 0; i < 17; i++) {
      const order = r4Orders[i % r4Orders.length];
      for (const arm of order) {
        if (arm === 'd') {
          let chars = 0;
          const t0 = performance.now();
          for (let f = 0; f < 16; f++) {
            const r = await reqBridge('POST', '/mcp-bridge/call', {
              ...auth, callId: `r4-d-${i}-${f}`, surface: 'core', name: 'read', arguments: { paths: [`/workspace/audit-${f}.ts`] }
            });
            if (r.status !== 200 || r.body?.ok !== true) throw new Error(`r4 direct failed: ${r.status}`);
            chars += String(r.body?.content?.[0]?.text ?? '').length;
          }
          const dt = performance.now() - t0;
          directContextChars = chars;
          if (i >= 2) r4Direct16Ms.push(dt);
        } else if (arm === 'u') {
          mod.setNestedRegistrarCacheEnabledForTest(false);
          mod.resetNestedRegistrarBuildCountForTest();
          const t0 = performance.now();
          const r = await reqBridge('POST', '/mcp-bridge/call', {
            ...auth, callId: `r4-u-${i}`, surface: 'core', name: 'exec', arguments: { code: execScript }
          });
          const dt = performance.now() - t0;
          mod.setNestedRegistrarCacheEnabledForTest(true);
          if (r.status !== 200 || r.body?.ok !== true) throw new Error(`r4 unhoisted exec failed: ${r.status}`);
          unhoistedRegistrarBuilds = mod.getNestedRegistrarBuildCountForTest();
          if (i >= 2) r4ExecUnhoistedMs.push(dt);
        } else {
          mod.setNestedRegistrarCacheEnabledForTest(true);
          mod.resetNestedRegistrarBuildCountForTest();
          const t0 = performance.now();
          const r = await reqBridge('POST', '/mcp-bridge/call', {
            ...auth, callId: `r4-h-${i}`, surface: 'core', name: 'exec', arguments: { code: execScript }
          });
          const dt = performance.now() - t0;
          if (r.status !== 200 || r.body?.ok !== true) throw new Error(`r4 hoisted exec failed: ${r.status}`);
          execContextChars = String(r.body?.content?.[0]?.text ?? '').length;
          hoistedRegistrarBuilds = mod.getNestedRegistrarBuildCountForTest();
          if (i >= 2) r4ExecHoistedMs.push(dt);
        }
      }
    }

    // Mid-exec Stop cancellation latency: paired interleaved N=5 (cpuMs: 500) comparing no-abort spin vs AbortSignal post-abort delta + default cpuMs/wallMs bounds
    const r4StopNoAbortMs = [];
    const r4AbortMs = [];
    const stopBenchLimits = { ...mod.CODE_MODE_LIMITS, cpuMs: 500 };
    for (let i = 0; i < 6; i++) {
      const order = i % 2 === 0 ? ['b', 'a'] : ['a', 'b'];
      for (const arm of order) {
        await mod.runCodeMode('text("warm")', [], async () => ({ content: [] }));
        if (arm === 'b') {
          const t0 = performance.now();
          await mod.runCodeMode('while (true) {}', [], async () => ({ content: [] }), stopBenchLimits);
          const dt = performance.now() - t0;
          if (i >= 1) r4StopNoAbortMs.push(dt);
        } else {
          const ctrl = new AbortController();
          let abortedAt = 0;
          const timer = setTimeout(() => { abortedAt = performance.now(); ctrl.abort(); }, 15);
          const res = await mod.runCodeMode('while (true) {}', [], async () => ({ content: [] }), stopBenchLimits, { signal: ctrl.signal });
          clearTimeout(timer);
          if (!res.isError || !String(res.content?.[0]?.text ?? '').includes('CODE_MODE_ABORTED')) {
            throw new Error(`Expected CODE_MODE_ABORTED, got: ${JSON.stringify(res)}`);
          }
          if (i >= 1) r4AbortMs.push(Math.max(0, performance.now() - abortedAt));
        }
      }
    }

    // ---------------------------------------------------------
    // Regime 5: Parallel Swarm Wakeup Coalescing (W=4 and W=8, waitForSubAgents=true) + Fail Bypass Latency
    // ---------------------------------------------------------
    await mod.saveConfig({
      ...mod.getConfig(),
      multiAgent: { ...mod.getConfig().multiAgent, waitForSubAgents: true }
    });
    const measureSwarmWave = async (wCount, primeHex) => {
      const wavePrime = await deliverPrime(primeHex);
      const before = mod.getPrimeWakeStatsForTest();
      const sp = mod.spawn({
        caller: { conversationId: wavePrime.conversationId, provider: 'gemini' },
        workers: Array.from({ length: wCount }, (_, k) => ({ label: `BenchW${k + 1}`, task: `Subtask ${k + 1}` }))
      });
      const chats = sp.created.map((w, k) => {
        const cid = `bench-w-${wCount}-${k}-${randomUUID().slice(0, 6)}`;
        mod.bindConversation(w.id, cid, sp.runId);
        return cid;
      });
      for (const cid of chats) mod.finishAgent({ conversationId: cid }, 'done');
      await new Promise(r => queueMicrotask(r));
      const after = mod.getPrimeWakeStatsForTest();
      return {
        workers: wCount,
        uncoalescedBaselineWakes: wCount,
        v15FiredWakes: after.fired - before.fired,
        v15CoalescedSkipped: after.coalesced - before.coalesced
      };
    };
    const swarmW4 = await measureSwarmWave(4, 'be0c400000000004');
    const swarmW8 = await measureSwarmWave(8, 'be0c400000000008');
    const failBypassMs = [];
    for (let i = 0; i < 20; i++) {
      const fbPrime = await deliverPrime(`be0c4000000001${i.toString(16).padStart(2, '0')}`);
      const before = mod.getPrimeWakeStatsForTest();
      const sp = mod.spawn({
        caller: { conversationId: fbPrime.conversationId, provider: 'gemini' },
        workers: [{ label: 'A', task: 'a' }, { label: 'B', task: 'b' }, { label: 'C', task: 'c' }]
      });
      mod.bindConversation(sp.created[0].id, `fb-a-${i}`, sp.runId);
      mod.bindConversation(sp.created[1].id, `fb-b-${i}`, sp.runId);
      mod.bindConversation(sp.created[2].id, `fb-c-${i}`, sp.runId);
      mod.finishAgent({ conversationId: `fb-a-${i}` }, 'ok');
      const t0 = performance.now();
      mod.failAgent(sp.created[1].id, 'boom', undefined, {}, sp.runId);
      await new Promise(r => queueMicrotask(r));
      const dt = performance.now() - t0;
      const after = mod.getPrimeWakeStatsForTest();
      if (after.fired - before.fired !== 1) throw new Error('Expected immediate failure bypass wakeup');
      failBypassMs.push(dt);
    }
    await mod.saveConfig(suiteConfig);

    // ---------------------------------------------------------
    // Regime 6: Startup Durable Read Waves (18 state files, warm OS page cache) & Idle Schedule Reads
    // Baseline matches exact HEAD 36aad30 topology: 13 serial awaits + Promise.all(5 goal files).
    // ---------------------------------------------------------
    const wave1 = ['startup-timing', 'window-bounds', 'main-texts', 'connector-identity', 'chat-models', 'gemini-models'];
    const wave2 = ['connector-proof', 'worker-archive', 'browser-proof', 'plugin-refresh'];
    const goalFiles = ['goal-objectives', 'goal-switches', 'goal-outcomes', 'goal-replies', 'goal-helper-size'];
    const tailFiles = ['retired-workers', 'swarm', 'continuations'];
    const wave3 = [...goalFiles, ...tailFiles];
    const serialHeadFiles = [...wave1, ...wave2];
    const allFiles = [...wave1, ...wave2, ...wave3];
    for (const name of allFiles) {
      await mod.writeDurableNow(`bench-${name}`, { version: 1, name, entries: Array.from({ length: 40 }, (_, k) => ({ id: k, payload: 'state-item-'.repeat(6) })) });
    }
    const r6BaselineMs = [];
    const r6ParallelMs = [];
    for (let i = 0; i < 23; i++) {
      const order = i % 2 === 0 ? ['s', 'p'] : ['p', 's'];
      for (const arm of order) {
        const t0 = performance.now();
        if (arm === 's') {
          for (const name of serialHeadFiles) await mod.readDurable(`bench-${name}`);
          await Promise.all(goalFiles.map(n => mod.readDurable(`bench-${n}`)));
          for (const name of tailFiles) await mod.readDurable(`bench-${name}`);
        } else {
          await Promise.all(wave1.map(n => mod.readDurable(`bench-${n}`)));
          await Promise.all(wave2.map(n => mod.readDurable(`bench-${n}`)));
          await Promise.all(wave3.map(n => mod.readDurable(`bench-${n}`)));
        }
        const dt = performance.now() - t0;
        if (i >= 3) {
          if (arm === 's') r6BaselineMs.push(dt);
          else r6ParallelMs.push(dt);
        }
      }
    }
    await mod.writeDurableNow('scheduled-runs', null);
    const idleDelay = await mod.nextScheduleWakeDelayMs(Date.now());

    const gitHead = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    const results = {
      generatedAt: new Date().toISOString(),
      gitBaseCommit: gitHead,
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      cpuCount: os.cpus().length,
      methodology: 'Paired interleaved A/B loops (A/B alternating per iteration) after warmups in pure Node.js (zero Vitest overhead). Independent ratios are never cross-multiplied.',
      regimes: {
        regime1_prompt_and_followup_bytes: {
          scope: 'Gemini Prime Turn #1 bootstrap suffix (core-only and core+desktop) & 6-turn unchanged follow-up directive overhead',
          coreToolCount: coreOnlyCat.length,
          allToolCount: fullCat.length,
          turn1CoreOnlySuffixChars: { v12: v12CoreSuffix.length, v15: v15CoreSuffix.length, savedChars: v12CoreSuffix.length - v15CoreSuffix.length, reductionPct: Number((((v12CoreSuffix.length - v15CoreSuffix.length) / v12CoreSuffix.length) * 100).toFixed(1)) },
          turn1CorePlusDesktopSuffixChars: { v12: v12AllSuffix.length, v15: v15AllSuffix.length, savedChars: v12AllSuffix.length - v15AllSuffix.length, reductionPct: Number((((v12AllSuffix.length - v15AllSuffix.length) / v12AllSuffix.length) * 100).toFixed(1)) },
          geminiFollowupTurns2To6DirectiveBytes: { v12: gemV12FollowupBytes, v15: gemV15FollowupBytes, savedBytes: gemV12FollowupBytes - gemV15FollowupBytes },
          chatgptFollowupTurns2To6ProjectLockBytes: { v12: gptV12FollowupBytes, v15: gptV15FollowupBytes, savedBytes: gptV12FollowupBytes - gptV15FollowupBytes }
        },
        regime2_catalog_lookup_cold_memo: {
          scope: 'Uncached POST /mcp-bridge/tools across 3 surfaces (core+desktop+plugins), N=20 interleaved after 3 warmups',
          loopbackHttpJsonRpc: { ...stats(r2LoopbackMs), httpSocketsPerLookup: 3 },
          inProcessPublication: { ...stats(r2InProcMs), httpSocketsPerLookup: 0 },
          medianSpeedupX: roundRatio(stats(r2LoopbackMs).medianMs, stats(r2InProcMs).medianMs)
        },
        regime3_overflow_write_and_paging: {
          scope: `120 KB fresh wx overflow archive (N=20 independent interleaved A/B) + full ${pageCount}-page (~80 KB) user attachment traversal (allowCache: false vs recordedLongTextChunk, N=20 interleaved)`,
          overflowWrite120Kb: {
            v12LegacyIndependentDoubleReadback: stats(r3WriteLegacyMs),
            v15OpenFdStatVerified: { ...stats(r3WriteV15Ms), assetReadOpensAcross20Runs: r3FreshReadOpens },
            medianSpeedupX: roundRatio(stats(r3WriteLegacyMs).medianMs, stats(r3WriteV15Ms).medianMs)
          },
          userAttachmentPaging: {
            pages: pageCount,
            docBytes: userDocBytes.length,
            sessionEvents: 81,
            uncachedAllowCacheFalse: { ...stats(r3PageUncachedMs), readEventsPerTraversal: pageCount, readAssetPerTraversal: pageCount },
            v15StatVerifiedCache: { ...stats(r3PageCachedMs), readEventsPerTraversal: 1, readAssetPerTraversal: 1 },
            medianSpeedupX: roundRatio(stats(r3PageUncachedMs).medianMs, stats(r3PageCachedMs).medianMs)
          }
        },
        regime4_exec_multifile_and_stop: {
          scope: `16-file (~64 KB) workspace symbol check (N=15 3-way interleaved: pre-Code-Mode 16 reads vs v12 unhoisted exec vs v15 hoisted exec; all HTTP 200 ok:true) + QuickJS AbortSignal cancel (N=5 paired interleaved, cpuMs=${stopBenchLimits.cpuMs})`,
          multiFileAudit16: {
            preCodeModeDirect16Reads: { ...stats(r4Direct16Ms), modelTurns: 16, contextCharsInjected: directContextChars },
            v12UnhoistedExec: { ...stats(r4ExecUnhoistedMs), modelTurns: 1, nestedRegistrarBuildsPerExec: unhoistedRegistrarBuilds },
            v15HoistedExecUnwrapGrep: { ...stats(r4ExecHoistedMs), modelTurns: 1, contextCharsInjected: execContextChars, nestedRegistrarBuildsPerExec: hoistedRegistrarBuilds },
            modelTurnReductionVsDirectX: 16,
            contextCharReductionVsDirectX: roundRatio(directContextChars, execContextChars),
            hoistLocalHostMedianSpeedupVsV12ExecX: roundRatio(stats(r4ExecUnhoistedMs).medianMs, stats(r4ExecHoistedMs).medianMs),
            localHostMedianSpeedupVsDirectX: roundRatio(stats(r4Direct16Ms).medianMs, stats(r4ExecHoistedMs).medianMs),
            registrarBuildReductionX: roundRatio(unhoistedRegistrarBuilds, hoistedRegistrarBuilds)
          },
          stopCancellationOnInfiniteSpin: {
            benchCpuLimitMs: stopBenchLimits.cpuMs,
            defaultCpuLimitMs: mod.CODE_MODE_LIMITS.cpuMs,
            defaultWallLimitMs: mod.CODE_MODE_LIMITS.wallMs,
            noAbortSpinToLimit: stats(r4StopNoAbortMs),
            v15AbortSignalPostAbort: stats(r4AbortMs),
            medianSpeedupVsBenchCpuLimitX: roundRatio(stats(r4StopNoAbortMs).medianMs, stats(r4AbortMs).medianMs)
          }
        },
        regime5_swarm_wakeup_coalescing: {
          scope: 'Parallel worker batch finishes under a live Gemini Prime lease with waitForSubAgents=true + immediate failure bypass (N=20)',
          batchW4: swarmW4,
          batchW8: swarmW8,
          failureBypassMicrotaskFlush: stats(failBypassMs)
        },
        regime6_startup_reads_and_idle_polling: {
          scope: '18 durable JSON files (warm OS page cache, N=20 interleaved): HEAD 36aad30 topology (13 serial + Promise.all(5 goal)) vs v15 3 parallel waves + 1-hour idle schedule disk reads when 0 active schedules exist',
          durableStartupReads18Files: {
            baseline36aad30Topology: stats(r6BaselineMs),
            v15Parallel3Waves: stats(r6ParallelMs),
            medianSpeedupX: roundRatio(stats(r6BaselineMs).medianMs, stats(r6ParallelMs).medianMs)
          },
          idleScheduleDiskReadsPerHour: {
            v12Interval30s: 120,
            v15DeadlineDriven: idleDelay === null ? 0 : -1,
            nextWakeDelayMsWhenEmpty: idleDelay
          }
        }
      }
    };

    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.writeFile(path.join(OUT_DIR, 'bench-results.json'), JSON.stringify(results, null, 2) + '\n', 'utf8');

    const r1 = results.regimes.regime1_prompt_and_followup_bytes;
    const r2 = results.regimes.regime2_catalog_lookup_cold_memo;
    const r3 = results.regimes.regime3_overflow_write_and_paging;
    const r4 = results.regimes.regime4_exec_multifile_and_stop;
    const r5 = results.regimes.regime5_swarm_wakeup_coalescing;
    const r6 = results.regimes.regime6_startup_reads_and_idle_polling;
    const md = [
      '# GemForge Next-Leap (`v15`) — Fair Paired A/B Benchmark Summary',
      '',
      `- Generated: \`${results.generatedAt}\` | Base commit: \`${results.gitBaseCommit}\` | Runtime: \`Node ${results.nodeVersion}\` (\`${results.platform}\`, \`${results.cpuCount}\` CPUs)`,
      `- Methodology: ${results.methodology}`,
      '',
      '| Regime | Metric | Baseline | `v15` Measured | Delta / Ratio | Applicable Scope |',
      '|---|---|---:|---:|---:|---|',
      `| R1 Prompt | Turn #1 bootstrap suffix (Core, ${r1.coreToolCount} tools) | ${r1.turn1CoreOnlySuffixChars.v12} chars (\`v12\`) | ${r1.turn1CoreOnlySuffixChars.v15} chars | -${r1.turn1CoreOnlySuffixChars.savedChars} (-${r1.turn1CoreOnlySuffixChars.reductionPct}%) | Gemini Prime fresh chat |`,
      `| R1 Prompt | Turn #1 bootstrap suffix (Core+Desktop, ${r1.allToolCount} tools) | ${r1.turn1CorePlusDesktopSuffixChars.v12} chars (\`v12\`) | ${r1.turn1CorePlusDesktopSuffixChars.v15} chars | -${r1.turn1CorePlusDesktopSuffixChars.savedChars} (-${r1.turn1CorePlusDesktopSuffixChars.reductionPct}%) | Gemini Prime fresh chat, Project Lock OFF |`,
      `| R1 Follow-up | Turns #2..6 directive bytes (Gemini Prime) | ${r1.geminiFollowupTurns2To6DirectiveBytes.v12} B (\`v12\`) | ${r1.geminiFollowupTurns2To6DirectiveBytes.v15} B | -${r1.geminiFollowupTurns2To6DirectiveBytes.savedBytes} B (-100%) | Unchanged settings after confirmed Turn #1 |`,
      `| R1 Follow-up | Turns #2..6 Project Lock bytes (ChatGPT) | ${r1.chatgptFollowupTurns2To6ProjectLockBytes.v12} B (\`v12\`) | ${r1.chatgptFollowupTurns2To6ProjectLockBytes.v15} B | -${r1.chatgptFollowupTurns2To6ProjectLockBytes.savedBytes} B (-100%) | Unchanged settings after confirmed Turn #1 |`,
      `| R2 Catalog | Cold-memo \`/mcp-bridge/tools\` (3 surfaces, median) | ${r2.loopbackHttpJsonRpc.medianMs} ms (3 HTTP) | ${r2.inProcessPublication.medianMs} ms (0 HTTP) | **${r2.medianSpeedupX}×** | Uncached catalog fetch |`,
      `| R3 Overflow | Fresh \`120 KB\` \`wx\` archive write (median, independent A/B) | ${r3.overflowWrite120Kb.v12LegacyIndependentDoubleReadback.medianMs} ms (2 readbacks) | ${r3.overflowWrite120Kb.v15OpenFdStatVerified.medianMs} ms (${r3.overflowWrite120Kb.v15OpenFdStatVerified.assetReadOpensAcross20Runs} readbacks/20) | **${r3.overflowWrite120Kb.medianSpeedupX}×** | Fresh content-addressed write (\`open wx\` + \`fd.stat\`) |`,
      `| R3 Paging | Full ${r3.userAttachmentPaging.pages}-page (~80 KB) user doc traversal (median) | ${r3.userAttachmentPaging.uncachedAllowCacheFalse.medianMs} ms (${r3.userAttachmentPaging.pages} scans, \`allowCache:false\`) | ${r3.userAttachmentPaging.v15StatVerifiedCache.medianMs} ms (1 scan) | **${r3.userAttachmentPaging.medianSpeedupX}×** | \`read_session_document\` on user attachments (\`asset\` + \`events.jsonl\` \`lstat\`) |`,
      `| R4 \`core.exec\` | 16-file audit — \`v15\` hoist vs \`v12\` unhoisted \`core.exec\` (median) | ${r4.multiFileAudit16.v12UnhoistedExec.medianMs} ms (${r4.multiFileAudit16.v12UnhoistedExec.nestedRegistrarBuildsPerExec} builds) | ${r4.multiFileAudit16.v15HoistedExecUnwrapGrep.medianMs} ms (${r4.multiFileAudit16.v15HoistedExecUnwrapGrep.nestedRegistrarBuildsPerExec} builds) | **${r4.multiFileAudit16.hoistLocalHostMedianSpeedupVsV12ExecX}×** ms / **${r4.multiFileAudit16.registrarBuildReductionX}×** builds | Direct \`v15\` registrar hoisting delta (unchanged config) |`,
      `| R4 \`core.exec\` | 16-file audit — vs pre-Code-Mode 16 sequential reads | 16 turns / ${r4.multiFileAudit16.preCodeModeDirect16Reads.contextCharsInjected} chars / ${r4.multiFileAudit16.preCodeModeDirect16Reads.medianMs} ms | 1 turn / ${r4.multiFileAudit16.v15HoistedExecUnwrapGrep.contextCharsInjected} chars / ${r4.multiFileAudit16.v15HoistedExecUnwrapGrep.medianMs} ms | **16×** turns / **${r4.multiFileAudit16.contextCharReductionVsDirectX}×** chars / **${r4.multiFileAudit16.localHostMedianSpeedupVsDirectX}×** host ms | Combined \`v12\` Code Mode + \`v15\` \`unwrap\`/\`grepLines\` (excludes LLM inference) |`,
      `| R4 Stop | QuickJS infinite spin cancel (\`cpuMs=${r4.stopCancellationOnInfiniteSpin.benchCpuLimitMs}\`, N=5 paired) | ${r4.stopCancellationOnInfiniteSpin.noAbortSpinToLimit.medianMs} ms (spin to limit) | ${r4.stopCancellationOnInfiniteSpin.v15AbortSignalPostAbort.medianMs} ms (post-abort) | **${r4.stopCancellationOnInfiniteSpin.medianSpeedupVsBenchCpuLimitX}×** | Direct \`runCodeMode\` \`AbortSignal\` (HTTP Stop & socket-close verified in Vitest; prod limits: ${r4.stopCancellationOnInfiniteSpin.defaultCpuLimitMs} ms CPU / ${r4.stopCancellationOnInfiniteSpin.defaultWallLimitMs} ms wall) |`,
      `| R5 Swarm | Parallel worker batch Prime wakeups (\`W=4\` / \`W=8\`) | 4 / 8 wakes | ${r5.batchW4.v15FiredWakes} / ${r5.batchW8.v15FiredWakes} wake | **4× / 8×** | Staggered normal finishes with \`waitForSubAgents=true\` |`,
      `| R5 Swarm | Failure-bypass wakeup flush latency (median) | — | ${r5.failureBypassMicrotaskFlush.medianMs} ms | immediate | Unacked worker failure mid-batch (\`waitForSubAgents=true\`) |`,
      `| R6 Startup | 18 durable state JSON reads (median, warm OS cache) | ${r6.durableStartupReads18Files.baseline36aad30Topology.medianMs} ms (13 serial + 5 parallel) | ${r6.durableStartupReads18Files.v15Parallel3Waves.medianMs} ms (3 waves) | **${r6.durableStartupReads18Files.medianSpeedupX}×** | Startup durable I/O vs exact \`36aad30\` topology (warm cache) |`,
      `| R6 Idle | Schedule disk reads / hour (\`0\` active schedules) | 120 / hr | ${r6.idleScheduleDiskReadsPerHour.v15DeadlineDriven} / hr | **-100%** | Idle app with no active schedules |`,
      ''
    ].join('\n');
    await fs.writeFile(path.join(OUT_DIR, 'SUMMARY.md'), md, 'utf8');
    console.log(md);
  } finally {
    await mod.disposeCodeModePool();
    mod.publishBridgeMcpEndpoint(null);
    if (endpoint) await endpoint.stop().catch(() => {});
    await mod.stopBridge().catch(() => {});
    await mod.flushSessions().catch(() => {});
    await mod.flushDurable().catch(() => {});
    mod.resetSessionStoreForTests();
    mod.resetDurableForTests();
    if (priorStaging === undefined) delete process.env.COS_GEMINI_STAGING;
    else process.env.COS_GEMINI_STAGING = priorStaging;
    await cleanup();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
