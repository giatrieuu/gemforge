/**
 * Comprehensive Wave 6 verification & adversarial regression suite:
 *  1. Gemini `/usage` DOM parser (`CLF_DOM.geminiUsageSnapshot` — VI, EN, fail-closed, anti-spoofing)
 *  2. Backend `POST /gemini/usage`, durable per-slot store, cold-boot merge safety & refresh dispatch
 *  3. Background zero-focus refresh (`inspectRequestedGeminiUsage`, render scope cleanup, `/usage` SPA safety)
 *  4. Renderer 5h & 1-week Usage UI (`src/renderer/usage.ts`, `src/renderer/gemini-models.ts`, zero `innerHTML`)
 *  5. Prime-matched native Temporary Chat Goal helper + Gemini Prime after-turn Goal lease re-arm (`goal:<32-hex>`)
 *  6. Brand sweep regression gate (zero leftover "Chat On Steroids" across extension, locales, renderer & pets)
 */
import { createHash } from 'node:crypto';
import { promises as fs, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const electronMocks = vi.hoisted(() => ({
  getPath: vi.fn((_name: string) => ''),
  getAppPath: vi.fn(() => process.cwd()),
  ipcHandlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>()
}));

const wakeBrowserMocks = vi.hoisted(() => ({
  urls: [] as string[]
}));

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    once: vi.fn(),
    getPath: electronMocks.getPath,
    getAppPath: electronMocks.getAppPath,
    isPackaged: false,
    getVersion: () => '2.1.54'
  },
  ipcMain: {
    handle: (name: string, handler: (event: unknown, payload: unknown) => Promise<any>) => {
      electronMocks.ipcHandlers.set(name, handler);
    },
    removeHandler: (name: string) => {
      electronMocks.ipcHandlers.delete(name);
    }
  },
  BrowserWindow: class {},
  dialog: {},
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  nativeTheme: { themeSource: 'system' }
}));

vi.mock('../src/main/browser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/main/browser.js')>()),
  isPreferredBrowserRunning: async () => true,
  openInPreferredBrowser: async () => 'chrome.exe'
}));

vi.mock('../src/main/browser-startup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/browser-startup.js')>();
  return {
    ...actual,
    wakeBrowserUrl: vi.fn(async (url: string) => {
      wakeBrowserMocks.urls.push(url);
      return true;
    })
  };
});

vi.mock('../src/main/extension-path.js', () => ({
  extensionDir: () => process.cwd(),
  shippedExtensionBuild: () => null,
  extensionUpdateOffer: () => null,
  prepareExtensionUpdate: () => null,
  splitGeminiExtensionBuild: () => null
}));

vi.mock('../src/renderer/workspace-terminal.js', () => ({
  createWorkspaceTerminal: () => ({
    update: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    newTab: vi.fn(() => null),
    tabs: vi.fn(() => []),
    selectTab: vi.fn(),
    closeTab: vi.fn()
  })
}));

vi.mock('../src/renderer/pet.js', () => ({
  initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false })
}));

import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, readDurable, resetDurableForTests } from '../src/main/durable.js';
import {
  createSession,
  flushSessions,
  initSessionStore,
  resetSessionStoreForTests
} from '../src/main/session/store.js';
import { resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  configureInputDelivery,
  listInputs,
  requestBrowserDecision,
  resetInputForTests
} from '../src/main/session/input.js';
import {
  GEMINI_USAGE_STATE,
  ensureGeminiUsageLoaded,
  observeGeminiUsage,
  observeUsage,
  pendingGeminiUsageRequest,
  reportedGeminiUsageLimits,
  requestGeminiUsageRefresh,
  resetGeminiUsageForTests,
  usageOverview
} from '../src/main/session/usage.js';
import { resetAgentsForTests } from '../src/main/agents.js';
import { resetGeminiModelsForTests } from '../src/main/gemini-models.js';
import { mainGeminiBrowserOwner } from '../src/main/gemini-main-browser-owner.js';
import { publishBridgeMcpEndpoint } from '../src/main/mcp/bridge-endpoint.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
import {
  DEFAULT_PORTS,
  bridgePort,
  resetBridgeForTests,
  selectGeminiEnrollment,
  shutdownBridge,
  startBridge
} from '../src/main/bridge.js';
import { resetBlockedChatsForTests } from '../src/main/session/blocked-chats.js';
import {
  acceptGoalReplyNow,
  goalViewFor,
  resetGoalStateForTests,
  resolveTemporaryPlannerProvider,
  setGoalObjectiveNow,
  setGoalSwitchNow,
  startGoalDraft
} from '../src/main/goal.js';
import { registerIpc } from '../src/main/ipc.js';
import type { UsageOverview } from '../src/shared/usage.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const chatgptDomSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');

function sliceSource(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

function patchVisibleLayout(win: any): void {
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', {
    configurable: true,
    value() {
      return this.hidden || this.style?.display === 'none' ? [] : [{ width: 140, height: 24 }];
    }
  });
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value() {
      return this.hidden || this.style?.display === 'none'
        ? { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 }
        : { x: 10, y: 10, width: 140, height: 24, top: 10, left: 10, bottom: 34, right: 150 };
    }
  });
}

function loadGeminiDom(url: string, bodyHtml: string, fixedNow?: number) {
  const dom = new JSDOM(`<!doctype html><html><head><title>Gemini</title></head><body>${bodyHtml}</body></html>`, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const win = dom.window as any;
  patchVisibleLayout(win);
  if (fixedNow !== undefined) {
    win.Date.now = () => fixedNow;
  }
  win.eval(chatgptDomSource);
  return { dom, win, CLF_DOM: win.CLF_DOM };
}

async function initTempRuntime(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  electronMocks.getPath.mockImplementation(() => dir);
  electronMocks.getAppPath.mockImplementation(() => process.cwd());
  initConfigPath(dir);
  initSecretsPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  await saveConfig({
    ...defaultConfig(),
    sessions: { ...defaultConfig().sessions, record: true },
    multiAgent: { ...defaultConfig().multiAgent, enabled: true, allowUnattributedCalls: false, autoWorktrees: false }
  });
  return dir;
}

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

async function teardownTempRuntime(dir: string | null): Promise<void> {
  vi.useRealTimers();
  vi.restoreAllMocks();
  wakeBrowserMocks.urls.length = 0;
  resetGeminiUsageForTests();
  resetInputForTests();
  configureInputDelivery(noopDeliveryHooks);
  resetAgentsForTests();
  resetRecorderForTests();
  resetGeminiModelsForTests();
  resetBlockedChatsForTests();
  resetGoalStateForTests();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  await flushDurable().catch(() => undefined);
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
}

// ============================================================================
// Domain 1 — Gemini `/usage` DOM Parser (`CLF_DOM.geminiUsageSnapshot`)
// ============================================================================
describe('Wave 6 Domain 1 — Gemini /usage DOM Parser', () => {
  let dom: JSDOM | null = null;
  afterEach(() => {
    dom?.window.close();
    dom = null;
  });

  it('parses Vietnamese /usage DOM matching the screenshot (PRO, 0% 5h, 9% weekly, VI resets)', () => {
    const fixedNow = new Date(2026, 11, 8, 9, 15, 0, 0).getTime(); // Dec 8, 2026 09:15 local
    const loaded = loadGeminiDom(
      'https://gemini.google.com/usage',
      `<header><h1>Hạn mức sử dụng <span class="tier-badge">PRO</span></h1><span>Vừa cập nhật</span></header>
       <main>
         <section class="usage-card">
           <h2>Mức sử dụng hiện tại</h2>
           <div role="progressbar" aria-valuenow="0" aria-valuemax="100"></div>
           <div class="usage-meta"><span>Đã sử dụng 0%</span><span>Đặt lại lúc 11:01</span></div>
         </section>
         <section class="usage-card">
           <h2>Hạn mức hằng tuần</h2>
           <div role="progressbar" aria-valuenow="9" aria-valuemax="100"></div>
           <div class="usage-meta"><span>Đã sử dụng 9%</span><span>Đặt lại vào 8 thg 12 lúc 12:01</span></div>
         </section>
       </main>`,
      fixedNow
    );
    dom = loaded.dom;

    const snap = loaded.CLF_DOM.geminiUsageSnapshot();
    expect(snap).not.toBeNull();
    expect(snap.ready).toBe(true);
    expect(snap.tier).toBe('pro');
    expect(snap.observedAt).toBe(fixedNow);
    expect(snap.windows).toHaveLength(2);

    const fiveHour = snap.windows.find((w: any) => w.kind === 'five_hour');
    const weekly = snap.windows.find((w: any) => w.kind === 'weekly');
    expect(fiveHour).toMatchObject({
      kind: 'five_hour',
      usedPercent: 0,
      resetLabel: 'Đặt lại lúc 11:01'
    });
    expect(fiveHour.resetAt).toBe(new Date(2026, 11, 8, 11, 1, 0, 0).getTime());

    expect(weekly).toMatchObject({
      kind: 'weekly',
      usedPercent: 9,
      resetLabel: 'Đặt lại vào 8 thg 12 lúc 12:01'
    });
    expect(weekly.resetAt).toBe(new Date(2026, 11, 8, 12, 1, 0, 0).getTime());
  });

  it('parses English /usage DOM (ULTRA, 42% Current usage, 18% Weekly limit, EN resets)', () => {
    const fixedNow = new Date(2026, 11, 8, 9, 15, 0, 0).getTime(); // Dec 8, 2026 09:15 local
    const loaded = loadGeminiDom(
      'https://gemini.google.com/usage',
      `<header><h1>Usage limits <span class="plan-pill">ULTRA</span></h1></header>
       <main>
         <article class="quota-card">
           <h3>Current usage</h3>
           <div role="progressbar" aria-valuenow="42" aria-valuemax="100"></div>
           <p>42% used</p>
           <p>Resets at 3:00 PM</p>
         </article>
         <article class="quota-card">
           <h3>Weekly limit</h3>
           <div role="progressbar" aria-valuenow="18" aria-valuemax="100"></div>
           <p>18% used</p>
           <p>Resets Dec 10 at 12:00 PM</p>
         </article>
       </main>`,
      fixedNow
    );
    dom = loaded.dom;

    const snap = loaded.CLF_DOM.geminiUsageSnapshot();
    expect(snap).not.toBeNull();
    expect(snap.ready).toBe(true);
    expect(snap.tier).toBe('ultra');
    expect(snap.windows).toHaveLength(2);

    const fiveHour = snap.windows.find((w: any) => w.kind === 'five_hour');
    const weekly = snap.windows.find((w: any) => w.kind === 'weekly');
    expect(fiveHour).toMatchObject({
      kind: 'five_hour',
      usedPercent: 42,
      resetLabel: 'Resets at 3:00 PM'
    });
    expect(fiveHour.resetAt).toBe(new Date(2026, 11, 8, 15, 0, 0, 0).getTime());

    expect(weekly).toMatchObject({
      kind: 'weekly',
      usedPercent: 18,
      resetLabel: 'Resets Dec 10 at 12:00 PM'
    });
    expect(weekly.resetAt).toBe(new Date(2026, 11, 10, 12, 0, 0, 0).getTime());
  });

  it('fails closed (returns null) off-/usage, on empty /usage, and on loading spinners; upsell chrome never spoofs tier', () => {
    // 1. Off-/usage route returns null
    let loaded = loadGeminiDom(
      'https://gemini.google.com/app',
      `<main><h1>Usage limits ULTRA</h1><section><h2>Current usage</h2><div role="progressbar" aria-valuenow="10"></div><p>10% used</p></section></main>`
    );
    dom = loaded.dom;
    expect(loaded.CLF_DOM.geminiUsageSnapshot()).toBeNull();
    dom.window.close();
    dom = null;

    // 2. Empty /usage returns null
    loaded = loadGeminiDom('https://gemini.google.com/usage', '<main><h1>Usage limits</h1></main>');
    dom = loaded.dom;
    expect(loaded.CLF_DOM.geminiUsageSnapshot()).toBeNull();
    dom.window.close();
    dom = null;

    // 3. Loading spinner / skeleton progressbar with aria-valuenow="0" returns null (P1 fail-closed regression)
    loaded = loadGeminiDom(
      'https://gemini.google.com/usage',
      `<main aria-busy="true">
         <div class="loading-state">
           <div role="progressbar" aria-valuenow="0" aria-label="Loading"></div>
           <div role="progressbar" mode="indeterminate" aria-valuenow="0"></div>
           <span>Loading usage...</span>
         </div>
       </main>`
    );
    dom = loaded.dom;
    expect(loaded.CLF_DOM.geminiUsageSnapshot()).toBeNull();
    dom.window.close();
    dom = null;

    // 4. Upsell buttons/links (including nested <span>Ultra</span> inside Upgrade CTA) never spoof 'ultra' or 'pro'
    const fixedNow = new Date(2026, 11, 8, 10, 0, 0, 0).getTime();
    loaded = loadGeminiDom(
      'https://gemini.google.com/usage',
      `<header>
         <a class="upgrade-cta" href="https://one.google.com/about/plans">Upgrade to <span class="badge">Ultra</span></a>
         <button aria-label="Nâng cấp lên Google AI Ultra"><span class="pill">Google AI Ultra</span></button>
         <h1>Hạn mức sử dụng <span class="tier-badge">PRO</span></h1>
       </header>
       <main>
         <section>
           <h2>Mức sử dụng hiện tại</h2>
           <div role="progressbar" aria-valuenow="12"></div>
           <span>Đã sử dụng 12%</span>
           <span>Đặt lại lúc 15:00</span>
         </section>
       </main>`,
      fixedNow
    );
    dom = loaded.dom;
    const snapWithPro = loaded.CLF_DOM.geminiUsageSnapshot();
    expect(snapWithPro).not.toBeNull();
    expect(snapWithPro.tier).toBe('pro');
    dom.window.close();
    dom = null;

    // Free account with only an upsell CTA -> tier stays null
    loaded = loadGeminiDom(
      'https://gemini.google.com/usage',
      `<header>
         <a href="https://one.google.com/about/plans"><span class="pill">Ultra</span></a>
         <button>Upgrade to Pro</button>
       </header>
       <main>
         <section>
           <h2>Current usage</h2>
           <div role="progressbar" aria-valuenow="5"></div>
           <span>5% used</span>
           <span>Resets at 4:00 PM</span>
         </section>
       </main>`,
      fixedNow
    );
    dom = loaded.dom;
    const snapFree = loaded.CLF_DOM.geminiUsageSnapshot();
    expect(snapFree).not.toBeNull();
    expect(snapFree.tier).toBeNull();
  });
});

// ============================================================================
// Domain 2 — Backend `POST /gemini/usage`, Durable Per-Slot Store & Refresh
// ============================================================================
describe('Wave 6 Domain 2 — Backend /gemini/usage & Durable Per-Slot Store', () => {
  let dir: string | null = null;
  let baseUrl = '';
  let bridgeToken = '';

  async function bridgeRequest(
    method: 'GET' | 'POST',
    route: string,
    opts: {
      auth?: string | null;
      browser?: string;
      geminiProof?: string;
      body?: unknown;
    } = {}
  ): Promise<{ status: number; body: any }> {
    const data = opts.body === undefined ? null : JSON.stringify(opts.body);
    return await new Promise((resolve, reject) => {
      const req = http.request(
        `${baseUrl}${route}`,
        {
          method,
          headers: {
            origin: EXTENSION_ORIGIN,
            'x-extension-host': 'browser',
            'x-extension-version': APP_VERSION,
            'x-extension-protocol': String(BRIDGE_PROTOCOL),
            ...(opts.browser ? { 'x-extension-browser': opts.browser } : {}),
            ...(opts.auth === null ? {} : { authorization: `Bearer ${opts.auth ?? bridgeToken}` }),
            ...(opts.geminiProof ? { 'x-extension-gemini-proof': opts.geminiProof } : {}),
            ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {})
          }
        },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: any = text;
            try {
              parsed = JSON.parse(text);
            } catch {
              // raw text
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        }
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async function enrollSlot(slotId: string, browserId: string, tier: 'pro' | 'ultra', label: string) {
    const profileMeta = tier === 'ultra'
      ? { directory: 'gemini-ultra-chrome-profile', marker: '.cos-gemini-ultra-profile.json', owner: 'cos-gemini-ultra-v1' }
      : { directory: 'gemini-staging-chrome-profile', marker: '.cos-staging-profile.json', owner: 'cos-gemini-smoke-v1' };
    const profileDir = path.join(dir!, slotId, profileMeta.directory);
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, profileMeta.marker),
      JSON.stringify({ owner: profileMeta.owner, profile: profileDir }),
      'utf8'
    );
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: bridgePort()!,
      tier,
      slotId,
      label
    })!;
    expect(proof).toBeTruthy();
    return proof;
  }

  beforeEach(async () => {
    dir = await initTempRuntime('gf-w6-usage-');
    mainGeminiBrowserOwner.revoke();
    resetBridgeForTests();
    const listeningPort = await startBridge();
    expect(listeningPort).toBeGreaterThan(0);
    baseUrl = `http://127.0.0.1:${listeningPort}`;
    const hello = await bridgeRequest('GET', '/hello', { auth: null });
    const paired = await bridgeRequest('POST', '/pair', {
      auth: null,
      body: { nonce: hello.body.pairNonce }
    });
    bridgeToken = paired.body.token;
  });

  afterEach(async () => {
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('fences POST /gemini/usage with 403 without proof, persists multi-slot readings without clobbering ChatGPT usage, and preserves prior disk slots on cold boot', async () => {
    const now = Date.now();
    const validPayload = {
      tier: 'pro',
      observedAt: now,
      windows: [
        { kind: 'five_hour', usedPercent: 0, resetAt: now + 2 * 3_600_000, resetLabel: 'Đặt lại lúc 11:01' },
        { kind: 'weekly', usedPercent: 9, resetAt: now + 3 * 86_400_000, resetLabel: 'Đặt lại vào 8 thg 12 lúc 12:01' }
      ]
    };

    // 1. Unauthenticated (no Gemini proof) -> 403
    const unauth = await bridgeRequest('POST', '/gemini/usage', {
      browser: 'unpairedbrowser00001',
      body: validPayload
    });
    expect(unauth.status).toBe(403);
    expect(unauth.body).toEqual({ error: 'gemini_main_browser_not_enrolled' });

    // 2. Wrong Gemini proof -> 403
    const proSlot = 'slot-pro111111111';
    const ultraSlot = 'slot-ultra1111111';
    const proProof = await enrollSlot(proSlot, 'w6browserpro000001', 'pro', 'Pro Primary');
    const ultraProof = await enrollSlot(ultraSlot, 'w6browserultra0001', 'ultra', 'Ultra Work');
    const wrongProof = await bridgeRequest('POST', '/gemini/usage', {
      browser: 'w6browserpro000001',
      geminiProof: 'wrong-proof-token',
      body: validPayload
    });
    expect(wrongProof.status).toBe(403);

    // 3. ChatGPT /usage observation stays intact alongside Gemini /gemini/usage
    observeUsage(
      [{ model: 'gpt-6', scope: 'model', remaining: 50, remainingPercent: 80, resetAt: now + 3_600_000, windowSeconds: 10800 }],
      now
    );

    const postPro = await bridgeRequest('POST', '/gemini/usage', {
      browser: 'w6browserpro000001',
      geminiProof: proProof,
      body: validPayload
    });
    expect(postPro.status).toBe(200);
    expect(postPro.body).toEqual({ ok: true });

    const postUltra = await bridgeRequest('POST', '/gemini/usage', {
      browser: 'w6browserultra0001',
      geminiProof: ultraProof,
      body: {
        tier: 'ultra',
        observedAt: now + 100,
        windows: [
          { kind: 'five_hour', usedPercent: 42, resetAt: now + 3 * 3_600_000, resetLabel: 'Resets at 3:00 PM' },
          { kind: 'weekly', usedPercent: 18, resetAt: now + 4 * 86_400_000, resetLabel: 'Resets Dec 10 at 12:00 PM' }
        ]
      }
    });
    expect(postUltra.status).toBe(200);
    await flushDurable();

    const overview = await usageOverview();
    expect(overview.limits.some(l => l.scope === 'model' && l.model === 'gpt-6' && l.remaining === 50)).toBe(true);
    const geminiLimits = overview.limits.filter(l => l.scope === 'gemini');
    expect(geminiLimits).toHaveLength(4);
    expect(geminiLimits.find(l => l.slotId === proSlot && l.windowSeconds === 18000)).toMatchObject({
      scope: 'gemini',
      tier: 'pro',
      slotId: proSlot,
      accountLabel: 'Pro Primary',
      usedPercent: 0,
      remainingPercent: 100,
      resetLabel: 'Đặt lại lúc 11:01'
    });
    expect(geminiLimits.find(l => l.slotId === ultraSlot && l.windowSeconds === 604800)).toMatchObject({
      scope: 'gemini',
      tier: 'ultra',
      slotId: ultraSlot,
      accountLabel: 'Ultra Work',
      usedPercent: 18,
      remainingPercent: 82,
      resetLabel: 'Resets Dec 10 at 12:00 PM'
    });

    // 4. Cold-boot multi-slot merge regression (P1 fix):
    // Simulate process restart (clear in-memory map & loaded flag while durable file holds both pro and ultra),
    // then immediately observe a new pro reading BEFORE usageOverview() runs. ultra MUST NOT be clobbered!
    resetGeminiUsageForTests();
    observeGeminiUsage(
      {
        tier: 'pro',
        observedAt: now + 500,
        windows: [{ kind: 'five_hour', usedPercent: 15, resetAt: now + 2 * 3_600_000, resetLabel: 'Resets soon' }]
      },
      { slotId: proSlot, accountLabel: 'Pro Primary', tier: 'pro' }
    );
    await ensureGeminiUsageLoaded();
    await flushDurable();
    const persisted = await readDurable(GEMINI_USAGE_STATE) as { slots: Array<{ slotKey: string }> };
    expect(persisted.slots.map(s => s.slotKey).sort()).toEqual([proSlot, ultraSlot].sort());
    expect(reportedGeminiUsageLimits().some(l => l.slotId === ultraSlot)).toBe(true);
    expect(reportedGeminiUsageLimits().find(l => l.slotId === proSlot && l.windowSeconds === 18000)?.usedPercent).toBe(15);
  });

  it('dispatches geminiUsageRequest on /status to matching slot and resolves requestGeminiUsageRefresh waiter on matching nonce/slotId', async () => {
    const proSlot = 'slot-pro222222222';
    const ultraSlot = 'slot-ultra2222222';
    const proProof = await enrollSlot(proSlot, 'w6statuspro0000001', 'pro', 'Pro One');
    const ultraProof = await enrollSlot(ultraSlot, 'w6statusultra00001', 'ultra', 'Ultra One');
    const wake = vi.fn();

    const waiter = requestGeminiUsageRefresh({ slotId: ultraSlot, timeoutMs: 4000, wake });
    expect(wake).toHaveBeenCalledTimes(1);

    const pendingUltra = pendingGeminiUsageRequest(ultraSlot);
    expect(pendingUltra).toBeTruthy();
    expect(pendingGeminiUsageRequest(proSlot)).toBeNull();

    // /status for pro slot does NOT receive ultra's usage refresh request
    const proStatus = await bridgeRequest('POST', '/status', {
      browser: 'w6statuspro0000001',
      geminiProof: proProof,
      body: { openConversations: [] }
    });
    expect(proStatus.status).toBe(200);
    expect(proStatus.body.geminiUsageRequest).toBeUndefined();

    // /status for ultra slot DOES receive geminiUsageRequest with exact nonce & slotId
    const ultraStatus = await bridgeRequest('POST', '/status', {
      browser: 'w6statusultra00001',
      geminiProof: ultraProof,
      body: { openConversations: [] }
    });
    expect(ultraStatus.status).toBe(200);
    expect(ultraStatus.body.geminiUsageRequest).toMatchObject({
      nonce: pendingUltra!.nonce,
      slotId: ultraSlot
    });

    // Posting from pro slot (even with stolen nonce) MUST NOT resolve ultra's waiter
    const now = Date.now();
    await bridgeRequest('POST', '/gemini/usage', {
      browser: 'w6statuspro0000001',
      geminiProof: proProof,
      body: {
        nonce: pendingUltra!.nonce,
        tier: 'pro',
        observedAt: now,
        windows: [{ kind: 'five_hour', usedPercent: 5, resetAt: now + 3_600_000, resetLabel: 'Resets in 1h' }]
      }
    });
    expect(pendingGeminiUsageRequest(ultraSlot)?.nonce).toBe(pendingUltra!.nonce);

    // Posting from ultra slot with matching nonce resolves waiter -> true
    await bridgeRequest('POST', '/gemini/usage', {
      browser: 'w6statusultra00001',
      geminiProof: ultraProof,
      body: {
        nonce: pendingUltra!.nonce,
        tier: 'ultra',
        observedAt: now + 50,
        windows: [{ kind: 'five_hour', usedPercent: 25, resetAt: now + 3_600_000, resetLabel: 'Resets in 1h' }]
      }
    });
    await expect(waiter).resolves.toBe(true);
    expect(pendingGeminiUsageRequest(ultraSlot)).toBeNull();
  });

  it('IPC usage:get supports { fresh: true } and returns Gemini limits in usageOverview', async () => {
    registerIpc(() => ({ isDestroyed: () => false, webContents: { send: vi.fn() } }) as never, () => undefined);
    const proSlot = 'slot-pro333333333';
    const proProof = await enrollSlot(proSlot, 'w6ipcpro0000000001', 'pro', 'Pro IPC');
    mainGeminiBrowserOwner.selectSlot(proSlot);
    await selectGeminiEnrollment(proSlot);

    const handler = electronMocks.ipcHandlers.get('usage:get');
    expect(handler).toBeTypeOf('function');

    const freshPromise = handler!({}, { fresh: true });
    await vi.waitFor(() => expect(pendingGeminiUsageRequest(proSlot)).not.toBeNull(), { timeout: 2000 });
    const req = pendingGeminiUsageRequest(proSlot)!;
    const now = Date.now();
    await bridgeRequest('POST', '/gemini/usage', {
      browser: 'w6ipcpro0000000001',
      geminiProof: proProof,
      body: {
        nonce: req.nonce,
        tier: 'pro',
        observedAt: now,
        windows: [{ kind: 'five_hour', usedPercent: 33, resetAt: now + 3_600_000, resetLabel: 'Resets at 14:00' }]
      }
    });

    const reply = await freshPromise;
    expect(reply.ok).toBe(true);
    const geminiRow = reply.data.limits.find((l: any) => l.scope === 'gemini' && l.slotId === proSlot);
    expect(geminiRow).toMatchObject({ usedPercent: 33, remainingPercent: 67, tier: 'pro' });
  });
});

// ============================================================================
// Domain 3 — Background Zero-Focus Refresh (`inspectRequestedGeminiUsage`)
// ============================================================================
describe('Wave 6 Domain 3 — Background Zero-Focus Refresh & /usage Tab Hygiene', () => {
  it('opens /usage?cos-gemini-usage=<nonce> with active:false, attaches & releases render scope, posts usage, and closes ONLY helper tabs', async () => {
    const isGeminiUsageUrlCode = sliceSource(
      backgroundSource,
      'function isGeminiUsageUrl(value) {',
      '\n/** A supported provider\'s exact page lease URL'
    );
    const inspectCode = sliceSource(
      backgroundSource,
      'let geminiUsageFlight = null;',
      '\nlet maintenanceFlight = null;'
    );

    const createdTabs: any[] = [];
    const removedTabIds: number[] = [];
    const windowUpdates: any[] = [];
    const tabUpdates: any[] = [];
    const renderCalls: Array<{ source: any; scopeKey: string; opts: any }> = [];
    const releasedScopes: string[] = [];
    const tabReplies: Array<{ tabId: number; msg: any; opts: any }> = [];

    const tabsById = new Map<number, any>([
      [10, { id: 10, windowId: 77, url: 'https://gemini.google.com/app/0123456789abcdef', active: true, pinned: false, incognito: false, status: 'complete' }]
    ]);
    const tabDocuments: Record<string, string> = { '10': 'doc-prime' };
    const tabEpochs: Record<string, number> = { '10': 1 };

    const ctx = vm.createContext({
      Promise, Set, Map, Array, Object, Number, String, Boolean, JSON, Date, RegExp, Math, URL, encodeURIComponent,
      setTimeout, clearTimeout,
      PORTS: [28765],
      connectionEpoch: 1,
      token: 'bridge-tok',
      disconnected: false,
      geminiMainGrant: { proof: 'gemini-proof', slotId: 'pro-1', port: 28765 },
      geminiOwnedTabIds: [10],
      tabDocuments,
      tabEpochs,
      mainGeminiGrantPresent: () => true,
      verifiedGeminiOwnedWindow: async () => ({ id: 77, state: 'normal', focused: false }),
      autoAdoptCleanMainGeminiWindow: async () => ({ id: 77, state: 'normal', focused: false }),
      syncGeminiOwnedTab: async (tabId: number) => {
        if (!ctx.geminiOwnedTabIds.includes(tabId)) ctx.geminiOwnedTabIds.push(tabId);
      },
      ensureMainGeminiTabRendering: async (source: any, scopeKey: string, opts: any) => {
        renderCalls.push({ source, scopeKey, opts });
        return true;
      },
      releaseDesktopInputRenderScope: (id: string) => {
        releasedScopes.push(id);
      },
      tabReply: async (tabId: number, msg: any, opts: any) => {
        tabReplies.push({ tabId, msg, opts });
        return { ok: true, count: 2 };
      },
      chrome: {
        tabs: {
          query: async () => [...tabsById.values()],
          create: async (opts: any) => {
            const created = { id: 99, windowId: opts.windowId, url: opts.url, active: opts.active, pinned: false, incognito: false, status: 'complete' };
            createdTabs.push(opts);
            tabsById.set(99, created);
            tabDocuments['99'] = 'doc-usage-99';
            tabEpochs['99'] = 0;
            return created;
          },
          get: async (id: number) => tabsById.get(id) ?? null,
          update: async (id: number, props: any) => {
            tabUpdates.push({ id, props });
            return tabsById.get(id) ?? null;
          },
          remove: async (id: number) => {
            removedTabIds.push(id);
            tabsById.delete(id);
          }
        },
        windows: {
          update: async (id: number, props: any) => {
            windowUpdates.push({ id, props });
            return { id, ...props };
          }
        }
      }
    });

    vm.runInContext(`${isGeminiUsageUrlCode}\n${inspectCode}`, ctx);

    // Case 1: No existing /usage tab -> opens background helper tab with active:false, inspects, releases scope, closes helper tab
    const nonce1 = '11111111-2222-4333-8444-555555555555';
    await ctx.inspectRequestedGeminiUsage({ nonce: nonce1, slotId: 'pro-1', expiresAt: Date.now() + 5000 });

    expect(createdTabs).toHaveLength(1);
    expect(createdTabs[0]).toEqual({
      windowId: 77,
      url: `https://gemini.google.com/usage?cos-gemini-usage=${nonce1}`,
      active: false
    });
    expect(windowUpdates).toEqual([]);
    expect(tabUpdates).toEqual([]);
    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0]).toMatchObject({
      scopeKey: `gemini-usage:${nonce1}`,
      opts: { activate: false }
    });
    expect(tabReplies).toHaveLength(1);
    expect(tabReplies[0]).toMatchObject({
      tabId: 99,
      msg: { type: 'clf-gemini-usage-inspect', nonce: nonce1 },
      opts: { documentId: 'doc-usage-99' }
    });
    expect(releasedScopes).toEqual([`gemini-usage:${nonce1}`]);
    expect(removedTabIds).toEqual([99]);

    // Case 2: User already has an open https://gemini.google.com/usage tab (no ?cos-gemini-usage=) -> reuses it and NEVER closes it!
    createdTabs.length = 0;
    removedTabIds.length = 0;
    releasedScopes.length = 0;
    tabsById.set(55, {
      id: 55,
      windowId: 77,
      url: 'https://gemini.google.com/usage',
      active: false,
      pinned: false,
      incognito: false,
      status: 'complete'
    });
    ctx.geminiOwnedTabIds.push(55);
    tabDocuments['55'] = 'doc-user-usage-55';
    tabEpochs['55'] = 0;

    const nonce2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    await ctx.inspectRequestedGeminiUsage({ nonce: nonce2, slotId: 'pro-1', expiresAt: Date.now() + 5000 });
    expect(createdTabs).toEqual([]);
    expect(removedTabIds).toEqual([]);
    expect(releasedScopes).toEqual([`gemini-usage:${nonce2}`]);
    expect(tabReplies.at(-1)?.tabId).toBe(55);

    // Case 3: Helper tab navigated away to /app before finally -> NEVER closed!
    tabsById.delete(55);
    createdTabs.length = 0;
    removedTabIds.length = 0;
    ctx.tabReply = async () => {
      tabsById.set(99, { id: 99, windowId: 77, url: 'https://gemini.google.com/app', active: false, pinned: false, incognito: false, status: 'complete' });
      throw new Error('tab_navigated');
    };
    const nonce3 = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await ctx.inspectRequestedGeminiUsage({ nonce: nonce3, slotId: 'pro-1', expiresAt: Date.now() + 5000 });
    expect(createdTabs).toHaveLength(1);
    expect(removedTabIds).toEqual([]);
    expect(releasedScopes).toContain(`gemini-usage:${nonce3}`);
  });

  it('allows non-activating render scope on /usage and keeps /usage tabs alive across SPA tabs.onUpdated events (P1 regression)', async () => {
    const urlHelpers = sliceSource(
      backgroundSource,
      'function isChatGptUrl(value) {',
      '\n/** A provider\'s empty chat route'
    );
    const eligibleCode = sliceSource(
      backgroundSource,
      'function commandRenderEligible(commandId) {',
      '\nasync function pruneCommandRenderScopes'
    );
    const terminalCheckCode = sliceSource(
      backgroundSource,
      'async function terminalPredictionWrong(id, key, documentId) {',
      '\n/**\n * Establishes one current browser document'
    );

    const ctx = vm.createContext({
      URL, Number, String, Boolean, Promise, Map, Date,
      tabDocuments: { '88': 'doc-usage-88' },
      terminalDocuments: { '88': 'doc-usage-88' },
      activeGeminiDesktopInputs: new Map(),
      inputOpenings: {},
      ownsDocument: (src: any) => src?.tab === 88 && src?.documentId === 'doc-usage-88',
      conversationFromUrl: () => null,
      chrome: {
        tabs: {
          get: async () => ({ id: 88, url: 'https://gemini.google.com/usage?cos-gemini-usage=abc', status: 'complete', pendingUrl: '' })
        }
      }
    });
    vm.runInContext(`${urlHelpers}\n${eligibleCode}\n${terminalCheckCode}`, ctx);

    const usageTab = { id: 88, url: 'https://gemini.google.com/usage?cos-gemini-usage=abc' };
    expect(ctx.commandRenderEligible('gemini-usage:abc')(usageTab)).toBe(true);
    expect(ctx.commandRenderEligible('regular-command-id')(usageTab)).toBe(false);
    expect(await ctx.terminalPredictionWrong(88, '88', 'doc-usage-88')).toBe(true);
  });
});

// ============================================================================
// Domain 4 — Renderer 5h & 1-Week Usage UI (`usage.ts` & `gemini-models.ts`)
// ============================================================================
describe('Wave 6 Domain 4 — Renderer 5h & 1-Week Usage UI', () => {
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window.close();
    dom = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('usage.ts renders Gemini PRO/ULTRA 5h & weekly cards with progress bars & reset text, calls getUsage(true), and uses ZERO innerHTML', async () => {
    const usageSrc = readFileSync(new URL('../src/renderer/usage.ts', import.meta.url), 'utf8');
    const geminiModelsSrc = readFileSync(new URL('../src/renderer/gemini-models.ts', import.meta.url), 'utf8');
    expect(usageSrc).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);
    expect(geminiModelsSrc).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);

    dom = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), {
      url: 'https://local.test/'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('localStorage', dom.window.localStorage);

    const now = Date.now();
    const overview: UsageOverview = {
      contextTokenCap: 256_000,
      tokens: 1200,
      models: [],
      days: [],
      projects: [],
      sessions: 2,
      limits: [
        { model: 'gpt-6-pro', scope: 'model', remaining: 40, remainingPercent: 80, resetAt: now + 3_600_000, windowSeconds: 18000, observedAt: now },
        {
          model: 'Gemini PRO (Pro Main)',
          scope: 'gemini',
          remaining: null,
          remainingPercent: 100,
          usedPercent: 0,
          resetAt: null,
          resetLabel: 'Đặt lại lúc 11:01',
          windowSeconds: 18000,
          slotId: 'pro-1',
          accountLabel: 'Pro Main',
          tier: 'pro',
          observedAt: now
        },
        {
          model: 'Gemini PRO (Pro Main)',
          scope: 'gemini',
          remaining: null,
          remainingPercent: 91,
          usedPercent: 9,
          resetAt: null,
          resetLabel: 'Đặt lại vào 8 thg 12 lúc 12:01',
          windowSeconds: 604800,
          slotId: 'pro-1',
          accountLabel: 'Pro Main',
          tier: 'pro',
          observedAt: now
        },
        {
          model: 'Gemini ULTRA (Ultra Lab)',
          scope: 'gemini',
          remaining: null,
          remainingPercent: 58,
          usedPercent: 42,
          resetAt: now + 2 * 3_600_000,
          resetLabel: 'Resets at 3:00 PM',
          windowSeconds: 18000,
          slotId: 'ultra-1',
          accountLabel: 'Ultra Lab',
          tier: 'ultra',
          observedAt: now
        }
      ],
      messages: { through: now, days: [] }
    };

    const getUsage = vi.fn(async (_fresh?: boolean) => ({ ok: true as const, data: overview }));
    Object.assign(dom.window, {
      api: {
        getUsage,
        listProjects: async () => ({ ok: true as const, data: [] }),
        getChatModels: async () => ({ ok: true as const, data: { models: [] } }),
        getProviderUsage: async () => ({ ok: true as const, data: { codex: null, claude: null } })
      }
    });

    const { initLanguage } = await import('../src/renderer/i18n.js');
    initLanguage();
    const usage = await import('../src/renderer/usage.js');
    usage.initUsage();
    await usage.refreshUsage(true);

    expect(getUsage).toHaveBeenCalledWith(true);

    const rows = [...dom.window.document.querySelectorAll('#usageLimits .usage-limit')];
    expect(rows).toHaveLength(4);
    // Gemini plan quotas render FIRST (before ChatGPT model limits)
    expect(rows[0]!.textContent).toContain('Gemini PRO (Pro Main) · 5-hour limit');
    expect(rows[0]!.textContent).toContain('Gemini plan quota · gemini.google.com/usage');
    expect(rows[0]!.textContent).toContain('0% used · 100% remaining');
    expect(rows[0]!.textContent).toContain('Đặt lại lúc 11:01');
    const prog0 = rows[0]!.querySelector('progress') as HTMLProgressElement;
    expect(prog0).toBeTruthy();
    expect(prog0.max).toBe(100);
    expect(prog0.value).toBe(100);

    expect(rows[1]!.textContent).toContain('Gemini PRO (Pro Main) · Weekly limit');
    expect(rows[1]!.textContent).toContain('9% used · 91% remaining');
    expect(rows[1]!.textContent).toContain('Đặt lại vào 8 thg 12 lúc 12:01');
    expect((rows[1]!.querySelector('progress') as HTMLProgressElement).value).toBe(91);

    expect(rows[2]!.textContent).toContain('Gemini ULTRA (Ultra Lab) · 5-hour limit');
    expect(rows[2]!.textContent).toContain('42% used · 58% remaining');
    expect(rows[2]!.textContent).toContain('Resets ');
    expect((rows[2]!.querySelector('progress') as HTMLProgressElement).value).toBe(58);

    expect(rows[3]!.textContent).toContain('gpt-6-pro');
  });

  it('gemini-models.ts renders live 5h/7d quota summary in #geminiContextStatus and refreshGeminiUsageSummary(true) calls getUsage(true)', async () => {
    dom = new JSDOM(readFileSync(new URL('../src/renderer/index.html', import.meta.url), 'utf8'), {
      url: 'https://local.test/'
    });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);

    // Also verify #goalTemporaryProvider select options exist in index.html
    const tempSelect = dom.window.document.getElementById('goalTemporaryProvider') as HTMLSelectElement;
    expect(tempSelect).toBeTruthy();
    expect([...tempSelect.options].map(o => o.value)).toEqual(['prime', 'agy', 'gemini', 'chatgpt']);

    const now = Date.now();
    const getUsage = vi.fn(async (_fresh?: boolean) => ({
      ok: true as const,
      data: {
        contextTokenCap: 256_000,
        tokens: 0,
        models: [],
        days: [],
        projects: [],
        sessions: 0,
        messages: { through: now, days: [] },
        limits: [
          {
            model: 'Gemini PRO',
            scope: 'gemini' as const,
            remaining: null,
            remainingPercent: 100,
            usedPercent: 0,
            resetAt: null,
            resetLabel: 'Đặt lại lúc 11:01',
            windowSeconds: 18000,
            slotId: 'pro-1',
            tier: 'pro' as const,
            observedAt: now
          },
          {
            model: 'Gemini PRO',
            scope: 'gemini' as const,
            remaining: null,
            remainingPercent: 91,
            usedPercent: 9,
            resetAt: null,
            resetLabel: 'Đặt lại vào 8 thg 12 lúc 12:01',
            windowSeconds: 604800,
            slotId: 'pro-1',
            tier: 'pro' as const,
            observedAt: now
          }
        ]
      }
    }));

    Object.assign(dom.window, {
      api: {
        getUsage,
        getGeminiModels: async () => ({ ok: true as const, data: { state: 'idle', requestedAt: 0, observedAt: 0, models: [] } }),
        requestGeminiModels: async () => ({ ok: true as const, data: { state: 'idle', requestedAt: 0, observedAt: 0, models: [] } }),
        onGeminiModelsChanged: () => () => undefined
      }
    });

    const { initLanguage } = await import('../src/renderer/i18n.js');
    initLanguage();
    const gm = await import('../src/renderer/gemini-models.js');
    gm.initGeminiModels();
    gm.setGeminiActiveSlot('pro-1', 'pro');
    await gm.refreshGeminiUsageSummary(true);

    expect(getUsage).toHaveBeenCalledWith(true);
    const statusText = dom.window.document.getElementById('geminiContextStatus')!.textContent || '';
    expect(statusText).toContain('Gemini PRO quota');
    expect(statusText).toContain('5h 0% used (100% left · Đặt lại lúc 11:01)');
    expect(statusText).toContain('Weekly 9% used (91% left · Đặt lại vào 8 thg 12 lúc 12:01)');
  });
});

// ============================================================================
// Domain 5 — Native Temporary Chat Goal Helper & Gemini Prime Goal Lease Re-Arm
// ============================================================================
describe('Wave 6 Domain 5 — Prime-Matched Temporary Chat & Gemini Prime Goal Lease Re-Arm', () => {
  let dir: string | null = null;
  let dom: JSDOM | null = null;
  let mcpEndpoint: McpEndpoint | null = null;
  let baseUrl = '';
  let bridgeToken = '';

  async function bridgeRequest(
    method: 'GET' | 'POST',
    route: string,
    opts: { auth?: string | null; browser?: string; geminiProof?: string; body?: unknown } = {}
  ): Promise<{ status: number; body: any }> {
    const data = opts.body === undefined ? null : JSON.stringify(opts.body);
    return await new Promise((resolve, reject) => {
      const req = http.request(
        `${baseUrl}${route}`,
        {
          method,
          headers: {
            origin: EXTENSION_ORIGIN,
            'x-extension-host': 'browser',
            'x-extension-version': APP_VERSION,
            'x-extension-protocol': String(BRIDGE_PROTOCOL),
            ...(opts.browser ? { 'x-extension-browser': opts.browser } : {}),
            ...(opts.auth === null ? {} : { authorization: `Bearer ${opts.auth ?? bridgeToken}` }),
            ...(opts.geminiProof ? { 'x-extension-gemini-proof': opts.geminiProof } : {}),
            ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {})
          }
        },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: any = text;
            try { parsed = JSON.parse(text); } catch { /* raw */ }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        }
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  afterEach(async () => {
    dom?.window.close();
    dom = null;
    if (mcpEndpoint) {
      await mcpEndpoint.stop().catch(() => undefined);
      mcpEndpoint = null;
    }
    publishBridgeMcpEndpoint({});
    await shutdownBridge().catch(() => undefined);
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await teardownTempRuntime(dir);
    dir = null;
  });

  it('resolveTemporaryPlannerProvider defaults to prime (Gemini->gemini, ChatGPT->chatgpt) and honors explicit gemini/chatgpt overrides', async () => {
    dir = await initTempRuntime('gf-w6-temp-route-');
    expect(defaultConfig().ui.goalTemporaryProvider).toBe('prime');
    expect(getConfig().ui.goalTemporaryProvider).toBe('prime');

    // Default 'prime': matches active source Prime
    expect(resolveTemporaryPlannerProvider('gemini')).toBe('gemini');
    expect(resolveTemporaryPlannerProvider('chatgpt')).toBe('chatgpt');
    // Unpaired Gemini + null source -> falls back to chatgpt
    expect(resolveTemporaryPlannerProvider(null)).toBe('chatgpt');

    // Explicit 'chatgpt' override
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, goalTemporaryProvider: 'chatgpt' } });
    expect(resolveTemporaryPlannerProvider('gemini')).toBe('chatgpt');
    expect(resolveTemporaryPlannerProvider('chatgpt')).toBe('chatgpt');

    // Explicit 'gemini' override
    await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, goalTemporaryProvider: 'gemini' } });
    expect(resolveTemporaryPlannerProvider('chatgpt')).toBe('gemini');
    expect(resolveTemporaryPlannerProvider('gemini')).toBe('gemini');
  });

  it('CLF_DOM temporaryChatReady fails closed, resists transcript/markdown prompt injection, and confirmTemporaryChatIntroduction activates native VI/EN controls', () => {
    // 1. Prompt injection inside <user-query>, <model-response>, .markdown, <code-block>, <rich-textarea> MUST return false
    //    AND confirmTemporaryChatIntroduction refuses to toggle Temporary Chat on a non-empty chat!
    let loaded = loadGeminiDom(
      'https://gemini.google.com/app?temporary-chat=true&cos-input=11111111-1111-4111-8111-111111111111',
      `<nav>
         <button data-test-id="temp-chat-button" aria-label="Cuộc trò chuyện tạm thời" aria-pressed="false"></button>
       </nav>
       <main>
         <user-query><div class="markdown"><h1>Temporary chat</h1><button data-test-id="temp-chat-button" aria-pressed="true"></button></div></user-query>
         <model-response><div class="markdown"><p>Temporary chats won't appear in Recent Chats</p><div data-test-id="temp-chat-banner">Cuộc trò chuyện tạm thời</div></div></model-response>
         <code-block><pre><code>Temporary chat</code></pre></code-block>
         <rich-textarea><p>Cuộc trò chuyện tạm thời</p></rich-textarea>
       </main>`
    );
    dom = loaded.dom;
    expect(loaded.CLF_DOM.temporaryChatReady()).toBe(false);
    dom.window.close();
    dom = null;

    // 2. On an empty /app?temporary-chat=true page, confirmTemporaryChatIntroduction clicks the native VI toggle -> active -> temporaryChatReady becomes true
    loaded = loadGeminiDom(
      'https://gemini.google.com/app?temporary-chat=true&cos-input=11111111-1111-4111-8111-111111111111',
      `<nav>
         <button data-test-id="temp-chat-button" aria-label="Cuộc trò chuyện tạm thời" aria-pressed="false"></button>
       </nav>
       <main><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></main>`
    );
    dom = loaded.dom;
    const btn = dom.window.document.querySelector('[data-test-id="temp-chat-button"]') as HTMLButtonElement;
    let clicks = 0;
    btn.addEventListener('click', () => {
      clicks += 1;
      btn.setAttribute('aria-pressed', 'true');
    });
    expect(loaded.CLF_DOM.temporaryChatReady()).toBe(false);
    loaded.CLF_DOM.confirmTemporaryChatIntroduction({ownedHelper: true});
    expect(clicks).toBe(1);
    expect(loaded.CLF_DOM.temporaryChatReady()).toBe(true);
    dom.window.close();
    dom = null;

    // 3. Intro dialog ("Got it" / "Đã hiểu") is confirmed by confirmTemporaryChatIntroduction
    loaded = loadGeminiDom(
      'https://gemini.google.com/app?temporary-chat=true&cos-input=11111111-1111-4111-8111-111111111111',
      `<div role="dialog">
         <h2>Cuộc trò chuyện tạm thời</h2>
         <p>Các cuộc trò chuyện tạm thời sẽ không xuất hiện trong mục Gần đây.</p>
         <button id="cancelBtn">Hủy</button>
         <button id="okBtn">Đã hiểu</button>
       </div>
       <main><h1>Cuộc trò chuyện tạm thời</h1></main>`
    );
    dom = loaded.dom;
    let okClicked = false;
    let cancelClicked = false;
    dom.window.document.getElementById('okBtn')!.addEventListener('click', () => { okClicked = true; dom?.window.document.querySelector('[role=dialog]')?.remove(); });
    dom.window.document.getElementById('cancelBtn')!.addEventListener('click', () => { cancelClicked = true; });
    loaded.CLF_DOM.confirmTemporaryChatIntroduction({ownedHelper: true});
    expect(okClicked).toBe(true);
    expect(cancelClicked).toBe(false);
    expect(loaded.CLF_DOM.temporaryChatReady()).toBe(true);
  });

  it('Gemini temporary-planner delivery skips withGeminiMcpBootstrap, fails closed if unconfirmed, completes on /app, and answers clf-close-temporary-planner', async () => {
    const INPUT_ID = '22222222-3333-4444-8555-666666666666';
    const OWNER = '12:doc-temp-1:0';

    const createTempPage = (activateOnClick: boolean, loseModeAtAuthorization = false) => {
      const pageDom = new JSDOM(
        `<!doctype html><html><head><title>Gemini</title></head><body>
          <nav>
            <a aria-label="Google Account: Temp Test" href="#account"></a>
            <button data-test-id="temp-chat-button" aria-label="Temporary chat" aria-pressed="false"></button>
          </nav>
          <main>
            <div id="conversation"></div>
            <input-area-v2>
              <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
              <button aria-label="Send message" class="send-button"></button>
            </input-area-v2>
          </main>
        </body></html>`,
        {
          url: `https://gemini.google.com/app?temporary-chat=true&cos-input=${INPUT_ID}#cos-input=${INPUT_ID}`,
          runScripts: 'outside-only',
          pretendToBeVisual: true
        }
      );
      const win = pageDom.window as any;
      patchVisibleLayout(win);
      const sent: any[] = [];
      let runtimeListener: any = null;
      win.postMessage = (data: unknown, targetOrigin: string) =>
        queueMicrotask(() => {
          win.dispatchEvent(new win.MessageEvent('message', {
            data,
            source: win,
            origin: targetOrigin === '*' ? win.location.origin : targetOrigin
          }));
        });
      win.setInterval = () => 0;
      const tempBtn = win.document.querySelector('[data-test-id="temp-chat-button"]') as HTMLButtonElement;
      tempBtn.addEventListener('click', () => {
        if (activateOnClick) {
          tempBtn.setAttribute('aria-pressed', 'true');
          // Simulate Gemini stripping query params on /app when toggling temporary chat
          win.history.replaceState(null, '', '/app');
        }
      });
      const editor = win.document.querySelector('.ql-editor') as HTMLElement;
      const sendBtn = win.document.querySelector('.send-button') as HTMLButtonElement;
      sendBtn.addEventListener('click', () => {
        const text = editor.textContent || '';
        editor.textContent = '';
        const conv = win.document.getElementById('conversation')!;
        const uq = win.document.createElement('user-query');
        const qt = win.document.createElement('div');
        qt.className = 'query-text';
        qt.textContent = text;
        uq.appendChild(qt);
        conv.appendChild(uq);
        setTimeout(() => {
          const mr = win.document.createElement('model-response');
          const mc = win.document.createElement('message-content');
          mc.textContent = '{"action":"continue","reply":"Run step 2 now."}';
          mr.appendChild(mc);
          conv.appendChild(mr);
        }, 20);
      });
      win.chrome = {
        runtime: {
          id: 'gf-w6-temp',
          getManifest: () => ({ name: 'GemForge browser extension' }),
          onMessage: { addListener(fn: any) { runtimeListener = fn; }, removeListener() {} },
          sendMessage: async (message: any) => {
            sent.push(message);
            if (message.type === 'register_document') return { ok: true, tab: 12, documentId: 'doc-temp-1', navigationEpoch: 0 };
            if (message.type === 'settle_wake') {
              // Real background wakes are delayed until the requested deadline.
              // Canary C rejects an early reply; a synchronous stub cannot close a turn.
              await new Promise(resolve => setTimeout(resolve, message.ms));
              return { ok: true };
            }
            if (message.type === 'status') return { connected: true, paired: true, pending: 0 };
            if (message.type === 'desktop_input' && message.requiresAuthorization) {
              return {
                ok: true,
                data: {
                  input: {
                    id: INPUT_ID,
                    owner: OWNER,
                    text: 'Decide next step for Goal',
                    model: null,
                    reasoningEffort: null,
                    provider: 'gemini',
                    purpose: 'decision',
                    lifetime: 'temporary-planner',
                    opening: true,
                    attachments: [],
                    images: []
                  }
                }
              };
            }
            if (message.type === 'desktop_input' && message.authorize && loseModeAtAuthorization) {
              tempBtn.setAttribute('aria-pressed', 'false');
            }
            if (message.type === 'desktop_input' && (message.authorize || message.ack || message.response || message.fail)) {
              return { ok: true, data: { ok: true } };
            }
            return { ok: true };
          }
        }
      };
      win.eval(chatgptDomSource);
      win.eval(contentSource);
      const sendRuntime = (msg: any) => new Promise<any>(resolve => runtimeListener(msg, {}, resolve));
      return { pageDom, win, sent, sendRuntime };
    };

    // Case A: Native temporary chat activates -> skips MCP bootstrap, sends raw prompt, publishes response on /app, and confirms clf-close-temporary-planner!
    const okRun = createTempPage(true);
    dom = okRun.pageDom;
    await new Promise(r => setTimeout(r, 30));
    await okRun.sendRuntime({
      type: 'clf-desktop-input',
      id: INPUT_ID,
      conversationId: null,
      provider: 'gemini',
      lifetime: 'temporary-planner',
      temporaryHelperOwned: true
    });
    await vi.waitFor(() => {
      expect(okRun.sent.some(m => m.type === 'desktop_input' && typeof m.response === 'string')).toBe(true);
    }, { timeout: 3000 });

    // ZERO withGeminiMcpBootstrap call (`mcp_bridge_tools` never requested!)
    expect(okRun.sent.some(m => m.type === 'mcp_bridge_tools')).toBe(false);
    const userText = okRun.win.document.querySelector('user-query')?.textContent || '';
    expect(userText).toBe('Decide next step for Goal');
    expect(userText).not.toMatch(/Local (?:CoS|GemForge) MCP tools/);

    const answerMsg = okRun.sent.find(m => m.type === 'desktop_input' && typeof m.response === 'string');
    expect(answerMsg.lifetime).toBe('temporary-planner');
    expect(answerMsg.response).toContain('Run step 2 now.');

    // Publishing the answer does not bypass the local Gemini quiet lifecycle.
    // No native action bar is present in this fixture: wait for the real legacy
    // settle wake, then allow only this exact helper's safe closure.
    expect(await okRun.sendRuntime({ type: 'clf-close-temporary-planner', id: INPUT_ID, owner: OWNER })).toEqual({ safe: false });
    await vi.waitFor(async () => {
      expect(await okRun.sendRuntime({ type: 'clf-close-temporary-planner', id: INPUT_ID, owner: OWNER })).toEqual({ safe: true });
    }, { timeout: 6000, interval: 50 });
    expect(await okRun.sendRuntime({ type: 'clf-close-temporary-planner', id: INPUT_ID, owner: 'wrong-owner' })).toEqual({ safe: false });
    dom.window.close();
    dom = null;

    // A temporary address without a background-owned helper must not claim or send.
    const unowned = createTempPage(true);
    dom = unowned.pageDom;
    await new Promise(r => setTimeout(r, 30));
    await unowned.sendRuntime({
      type: 'clf-desktop-input', id: INPUT_ID, conversationId: null,
      provider: 'gemini', lifetime: 'temporary-planner'
    });
    expect(unowned.sent.some(m => m.type === 'desktop_input')).toBe(false);
    expect(unowned.win.document.querySelector('[data-test-id="temp-chat-button"]')?.getAttribute('aria-pressed')).toBe('false');
    dom.window.close();
    dom = null;

    const changedMode = createTempPage(true, true);
    dom = changedMode.pageDom;
    await new Promise(r => setTimeout(r, 30));
    await changedMode.sendRuntime({
      type: 'clf-desktop-input', id: INPUT_ID, conversationId: null,
      provider: 'gemini', lifetime: 'temporary-planner', temporaryHelperOwned: true
    });
    expect(changedMode.sent.some(m => m.type === 'desktop_input' && m.authorize === true)).toBe(true);
    expect(changedMode.win.document.querySelector('user-query')).toBeNull();
    expect(changedMode.sent.some(m => m.type === 'desktop_input' && m.ack === true)).toBe(false);
    dom.window.close();
    dom = null;

    // Case B: Native temporary chat fails to confirm -> fails closed with error, never sends!
    const failRun = createTempPage(false);
    dom = failRun.pageDom;
    await new Promise(r => setTimeout(r, 30));
    await failRun.sendRuntime({
      type: 'clf-desktop-input',
      id: INPUT_ID,
      conversationId: null,
      provider: 'gemini',
      lifetime: 'temporary-planner',
      temporaryHelperOwned: true
    });
    const failMsg = failRun.sent.find(m => m.type === 'desktop_input' && m.fail === true);
    expect(failMsg).toBeTruthy();
    expect(String(failMsg.error)).toContain('Temporary Chat was not confirmed');
    expect(failRun.sent.some(m => m.type === 'desktop_input' && m.authorize === true)).toBe(false);
  }, 15_000);

  it('POST /input/answer accepts /app (conversationId: null) for Gemini temporary-planner, /status emits provider:gemini on close, and background.js closes /app helper tab via elected.tab (P1 regression)', async () => {
    dir = await initTempRuntime('gf-w6-temp-backend-');
    mainGeminiBrowserOwner.revoke();
    resetBridgeForTests();
    const listeningPort = await startBridge();
    baseUrl = `http://127.0.0.1:${listeningPort}`;
    const hello = await bridgeRequest('GET', '/hello', { auth: null });
    const paired = await bridgeRequest('POST', '/pair', { auth: null, body: { nonce: hello.body.pairNonce } });
    bridgeToken = paired.body.token;

    const browserId = 'w6tempbrowser000001';
    const slotId = 'slot-protemp11111';
    const profileDir = path.join(dir, slotId, 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: bridgePort()!,
      tier: 'pro',
      slotId,
      label: 'Pro Temp'
    })!;
    mainGeminiBrowserOwner.selectSlot(slotId);
    await selectGeminiEnrollment(slotId);

    const prime = await createSession({ conversationId: 'aa11bb22cc33dd44', provider: 'gemini', title: 'Gemini Prime' });
    const ctrl = new AbortController();
    const decisionPromise = requestBrowserDecision('Plan next action', ctrl.signal, {
      sourceSessionId: prime.id,
      conversationId: null,
      lifetime: 'temporary-planner'
    });

    await vi.waitFor(async () => {
      const rows = await listInputs();
      expect(rows.some(r => r.purpose === 'decision' && r.lifetime === 'temporary-planner' && r.provider === 'gemini')).toBe(true);
    }, { timeout: 2000 });
    const row = (await listInputs()).find(r => r.purpose === 'decision' && r.lifetime === 'temporary-planner')!;
    const source = { tab: 401, documentId: 'doc-temp-401', navigationEpoch: 0 };
    const owner = `${source.tab}:${source.documentId}:0`;

    // Claim + authorize + answer with conversationId: null (Gemini /app without /app/<id>)
    expect((await bridgeRequest('POST', '/input/claim', {
      browser: browserId,
      geminiProof: proof,
      body: { id: row.id, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source }
    })).status).toBe(200);
    expect((await bridgeRequest('POST', '/input/claim', {
      browser: browserId,
      geminiProof: proof,
      body: { id: row.id, owner, conversationId: null, authorize: true }
    })).body).toEqual({ ok: true });
    expect((await bridgeRequest('POST', '/input/answer', {
      browser: browserId,
      geminiProof: proof,
      body: { id: row.id, owner, conversationId: null, response: '{"action":"stop"}' }
    })).body).toEqual({ ok: true });
    await expect(decisionPromise).resolves.toBe('{"action":"stop"}');

    // /status emits close directive WITH provider: 'gemini' (P1 regression!)
    const status = await bridgeRequest('POST', '/status', {
      browser: browserId,
      geminiProof: proof,
      body: { openConversations: [] }
    });
    const closeDirective = (status.body.inputs as any[]).find(i => i.id === row.id && i.close === true);
    expect(closeDirective).toMatchObject({
      id: row.id,
      owner,
      provider: 'gemini',
      lifetime: 'temporary-planner',
      close: true
    });

    // background.js deliverDesktopInputs retains inputOpenings[row.id] for closing temporary-planner and removes /app tab via elected.tab!
    const deliverCode = sliceSource(
      backgroundSource,
      'async function deliverDesktopInputs(inputs, background, reusableConversations = [], activeIds, refreshRendering = async () => {}) {',
      '\n// A read-only catalog inspection'
    );
    const urlHelpers = sliceSource(
      backgroundSource,
      'function isChatGptUrl(value) {',
      '\n/** A provider\'s empty chat route'
    );
    const temporaryTabHelpers = sliceSource(backgroundSource, 'function geminiTemporaryTab(', 'async function createDesktopInputTab(');
    const removedTabs: number[] = [];
    const inputOpenings: Record<string, any> = {
      [row.id]: { tab: 401, stage: 'ready', conversationId: null, provider: 'gemini', temporaryWindowId: 88, documentId: 'doc-temp-401', navigationEpoch: 0 }
    };
    const helperTab = {
      id: 401,
      windowId: 88,
      url: 'https://gemini.google.com/app', // ?cos-input= already stripped by Gemini!
      pinned: false,
      pendingUrl: '',
      status: 'complete'
    };
    const ctx = vm.createContext({
      Promise, Set, Map, Array, Object, Number, String, Boolean, JSON, Date, RegExp, Math, URL, URLSearchParams, encodeURIComponent,
      PORTS: [28765],
      CHAT_TAB_URLS: ['https://chatgpt.com/*', 'https://gemini.google.com/app*'],
      extensionReloadPending: false,
      inputOpenings,
      desktopInputOfferRetries: new Map(),
      geminiOwnedWindowId: 88,
      geminiOwnedTabIds: [401],
      geminiModelCatalogFlight: null,
      modelCatalogTarget: null,
      tabDocuments: { '401': 'doc-temp-401' },
      tabEpochs: { '401': 0 },
      isDedicatedGeminiCompanion: () => true,
      mainGeminiGrantPresent: () => true,
      verifiedGeminiOwnedWindow: async () => ({ id: 88, state: 'normal', focused: false }),
      autoAdoptCleanMainGeminiWindow: async () => ({ id: 88, state: 'normal', focused: false }),
      cleanConversationId: (v: unknown) => (typeof v === 'string' && /^[0-9a-f-]{8,64}$/i.test(v) ? v : null),
      conversationFromUrl: () => null,
      conversationForTab: () => null,
      isProviderChatUrl: (u: string, p: string) => p === 'gemini' && /^https:\/\/gemini\.google\.com\/app/i.test(u || ''),
      ownsDocument: (s: any) => s?.tab === 401 && s?.documentId === 'doc-temp-401',
      clearDesktopInputRetry: () => undefined,
      clearDesktopInputRetries: () => undefined,
      persistLive: async () => undefined,
      tabReply: async (_id: number, msg: any) => (msg.type === 'clf-close-temporary-planner' ? { safe: true } : { ok: true }),
      chrome: {
        tabs: {
          query: async () => [helperTab],
          get: async () => helperTab,
          remove: async (id: number) => { removedTabs.push(id); }
        }
      }
    });
    vm.runInContext(`${urlHelpers}\n${temporaryTabHelpers}\n${deliverCode}`, ctx);
    await ctx.deliverDesktopInputs([closeDirective], false, [], status.body.inputOpeningIds, async () => undefined);
    expect(removedTabs).toEqual([401]);
    expect(inputOpenings[row.id]).toBeUndefined();
  });

  it('POST /goal/ack mints deterministic goal:<32-hex> Gemini Prime lease (authorizing /mcp-bridge/call) and maybeSendGoalReply re-arms Gemini MCP turn', async () => {
    dir = await initTempRuntime('gf-w6-goal-ack-');
    const workspaceDir = path.join(await fs.realpath(dir), 'ws');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'hello.txt'), 'wave6-goal-ok\n', 'utf8');
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'ws', path: workspaceDir }],
      capabilities: { ...getConfig().capabilities, read: true },
      goal: { ...getConfig().goal, enabled: true, backend: 'templates' }
    });

    mainGeminiBrowserOwner.revoke();
    resetBridgeForTests();
    const listeningPort = await startBridge();
    baseUrl = `http://127.0.0.1:${listeningPort}`;
    const hello = await bridgeRequest('GET', '/hello', { auth: null });
    const paired = await bridgeRequest('POST', '/pair', { auth: null, body: { nonce: hello.body.pairNonce } });
    bridgeToken = paired.body.token;

    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: false };
    });
    publishBridgeMcpEndpoint({ core: mcpEndpoint.urls.core });

    const conv = '1234567890abcdef';
    const browserId = 'w6goalbrowser000001';
    const slotId = 'slot-progoal11111';
    const profileDir = path.join(dir, slotId, 'gemini-staging-chrome-profile');
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, '.cos-staging-profile.json'),
      JSON.stringify({ owner: 'cos-gemini-smoke-v1', profile: profileDir }),
      'utf8'
    );
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: bridgePort()!,
      tier: 'pro',
      slotId,
      label: 'Pro Goal'
    })!;
    mainGeminiBrowserOwner.selectSlot(slotId);
    await selectGeminiEnrollment(slotId);

    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'Gemini Goal Prime' });
    await setGoalObjectiveNow(conv, 'Read hello.txt and confirm');
    await setGoalSwitchNow(conv, 'goal', true);

    const source = { tab: 77, documentId: 'doc-goal-77', navigationEpoch: 2 };

    // 0. Security fence (P1-01): an unready (deferStart: true / stage: 'sending') draft MUST NOT mint a Gemini Prime lease
    const unreadyDraft = startGoalDraft({
      sessionId: session.id,
      conversationId: conv,
      turnId: 't0',
      clientId: '77',
      deferStart: true
    });
    expect(unreadyDraft.stage).toBe('sending');
    const unreadyAck = await bridgeRequest('POST', '/goal/ack', {
      browser: browserId,
      geminiProof: proof,
      body: {
        conversationId: conv,
        token: unreadyDraft.token,
        clientId: '77',
        sent: true,
        provider: 'gemini',
        source
      }
    });
    expect(unreadyAck.status).toBe(200);
    expect(unreadyAck.body).toEqual({
      acknowledged: false,
      draftRetired: false,
      authorityOutcome: 'denied',
      outcome: 'rejected'
    });
    expect(unreadyAck.body.geminiPrime).toBeUndefined();

    // Record a completed Gemini turn ending with [[COS_GOAL:CONTINUE]] so offline templates settle a real `ready` draft
    const evRes = await bridgeRequest('POST', '/events', {
      browser: browserId,
      geminiProof: proof,
      body: {
        conversationId: conv,
        provider: 'gemini',
        events: [
          { kind: 'user_message', time: Date.now() - 2000, messageId: 'u-t1', text: 'Read hello.txt and confirm', authoredNow: true },
          { kind: 'turn_start', time: Date.now() - 1500, turnId: 't1' },
          { kind: 'assistant_message', time: Date.now() - 500, turnId: 't1', messageId: 'a-t1', state: 'final', final: true, text: 'Checking workspace.\n[[COS_GOAL:CONTINUE]]' },
          { kind: 'turn_end', time: Date.now(), turnId: 't1', outcome: 'completed' }
        ]
      }
    });
    expect(evRes.status).toBe(200);

    // Prepare and settle a genuinely ready Goal draft for turn-1
    await acceptGoalReplyNow({
      conversationId: conv,
      sessionId: session.id,
      replyId: 'turn:t1',
      turnId: 't1',
      eventSeq: 1,
      blocked: false
    });
    const draft = startGoalDraft({
      sessionId: session.id,
      conversationId: conv,
      turnId: 't1',
      clientId: '77'
    });
    expect(draft.token).toBeTruthy();
    const readyDeadline = Date.now() + 2000;
    let readyView = goalViewFor(conv, '77');
    while (Date.now() < readyDeadline && readyView?.stage !== 'ready') {
      await new Promise(resolve => setTimeout(resolve, 15));
      readyView = goalViewFor(conv, '77');
    }
    expect(readyView?.stage).toBe('ready');
    expect(readyView?.reply.trim().length).toBeGreaterThan(0);
    const expectedCommandId = 'goal:' + createHash('sha256').update(`${conv}:${draft.token}`).digest('hex').slice(0, 32);
    expect(expectedCommandId).toMatch(/^goal:[a-f0-9]{32}$/);

    // 1. Security fence: /goal/ack for a ChatGPT conversation MUST NOT mint a Gemini Prime lease
    const chatgptConv = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const chatgptSession = await createSession({ conversationId: chatgptConv, provider: 'chatgpt', title: 'ChatGPT Goal' });
    await setGoalObjectiveNow(chatgptConv, 'ChatGPT goal');
    await setGoalSwitchNow(chatgptConv, 'goal', true);
    const cgDraft = startGoalDraft({ sessionId: chatgptSession.id, conversationId: chatgptConv, turnId: 'cg-t1', clientId: '78', deferStart: true });
    const cgAck = await bridgeRequest('POST', '/goal/ack', {
      browser: browserId,
      geminiProof: proof,
      body: {
        conversationId: chatgptConv,
        token: cgDraft.token,
        clientId: '78',
        sent: true,
        provider: 'gemini',
        source: { tab: 78, documentId: 'doc-cg', navigationEpoch: 0 }
      }
    });
    expect(cgAck.status).toBe(200);
    expect(cgAck.body.geminiPrime).toBeUndefined();

    // 2. Authenticated Gemini /goal/send-intent + /goal/ack on a settled `ready` draft with sent:true, provider:'gemini', native messageId & valid source mints deterministic goal:<32-hex> lease
    const sendAttemptId = 'att-wave6-goal-1';
    const intentRes = await bridgeRequest('POST', '/goal/intent', {
      browser: browserId,
      geminiProof: proof,
      body: {
        conversationId: conv,
        token: draft.token,
        clientId: '77',
        sendAttemptId,
        provider: 'gemini',
        priorRowAnchorId: 'a-t1',
        source
      }
    });
    expect(intentRes.status).toBe(200);
    expect(intentRes.body.authorized).toBe(true);
    const goalSentAt = Date.now();
    const ackRes = await bridgeRequest('POST', '/goal/ack', {
      browser: browserId,
      geminiProof: proof,
      body: {
        conversationId: conv,
        token: draft.token,
        clientId: '77',
        sendAttemptId,
        sent: true,
        provider: 'gemini',
        messageId: 'u-goal-wave6-1',
        sentAt: goalSentAt,
        sourceTurnId: 't1',
        source
      }
    });
    expect(ackRes.status).toBe(200);
    expect(ackRes.body).toEqual({
      acknowledged: true,
      draftRetired: true,
      authorityOutcome: 'granted',
      geminiPrime: true,
      commandId: expectedCommandId
    });
    expect(goalViewFor(conv, '77')).toBeNull();

    // Replayed /goal/ack MUST stay idempotent without re-minting a Gemini Prime lease
    const replayAck = await bridgeRequest('POST', '/goal/ack', {
      browser: browserId,
      geminiProof: proof,
      body: {
        conversationId: conv,
        token: draft.token,
        clientId: '77',
        sendAttemptId,
        sent: true,
        provider: 'gemini',
        messageId: 'u-goal-wave6-1',
        sentAt: goalSentAt,
        sourceTurnId: 't1',
        source
      }
    });
    expect(replayAck.status).toBe(200);
    expect(replayAck.body).toMatchObject({
      acknowledged: true,
      draftRetired: true,
      authorityOutcome: 'denied'
    });
    expect(replayAck.body.geminiPrime).toBeUndefined();

    // 3. Minted goal:<32-hex> lease authorizes /mcp-bridge/call on that exact document!
    const mcpRes = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w6-goal-mcp-1',
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/hello.txt'] },
        agentCommandId: expectedCommandId,
        provider: 'gemini',
        source
      }
    });
    expect(mcpRes.status).toBe(200);
    expect(mcpRes.body.ok).toBe(true);
    expect(JSON.stringify(mcpRes.body)).toContain('wave6-goal-ok');

    // Stale/wrong navigationEpoch is still fenced (409)
    const staleMcp = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w6-goal-mcp-2',
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/ws/hello.txt'] },
        agentCommandId: expectedCommandId,
        provider: 'gemini',
        source: { ...source, navigationEpoch: 99 }
      }
    });
    expect(staleMcp.status).toBe(409);

    // 4. Content-script maybeSendGoalReply() sends { sent: true, provider: 'gemini' } on goal_ack and re-arms Gemini MCP turn with returned goal:<32-hex> commandId
    const goalConv = 'fedcba0987654321';
    const goalToken = 'tok-goal-rearm-1';
    const goalCmdId = 'goal:' + 'a'.repeat(32);
    dom = new JSDOM(
      `<!doctype html><html><head><title>Gemini</title></head><body>
        <nav><a aria-label="Google Account: Goal Rearm" href="#account"></a></nav>
        <main>
          <div id="conv">
            <user-query><div class="query-text">Initial prompt</div></user-query>
            <model-response><message-content>Turn 1 done.</message-content></model-response>
          </div>
          <input-area-v2>
            <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
            <button aria-label="Send message" class="send-button"></button>
          </input-area-v2>
        </main>
      </body></html>`,
      {
        url: `https://gemini.google.com/app/${goalConv}`,
        runScripts: 'outside-only',
        pretendToBeVisual: true
      }
    );
    const win = dom.window as any;
    patchVisibleLayout(win);
    const sentMsgs: any[] = [];
    let goalDelivered = false;
    win.postMessage = (data: unknown, targetOrigin: string) =>
      queueMicrotask(() => {
        win.dispatchEvent(new win.MessageEvent('message', {
          data,
          source: win,
          origin: targetOrigin === '*' ? win.location.origin : targetOrigin
        }));
      });
    win.setInterval = () => 0;
    const editor = win.document.querySelector('.ql-editor') as HTMLElement;
    const sendBtn = win.document.querySelector('.send-button') as HTMLButtonElement;
    sendBtn.addEventListener('click', () => {
      const text = editor.textContent || '';
      editor.textContent = '';
      const convEl = win.document.getElementById('conv')!;
      const uq = win.document.createElement('user-query');
      const qt = win.document.createElement('div');
      qt.className = 'query-text';
      qt.textContent = text;
      uq.appendChild(qt);
      convEl.appendChild(uq);
    });
    win.chrome = {
      runtime: {
        id: 'gf-w6-goal-content',
        getManifest: () => ({ name: 'GemForge browser extension' }),
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async (message: any) => {
          sentMsgs.push(message);
          if (message.type === 'register_document') return { ok: true, tab: 77, documentId: 'doc-77', navigationEpoch: 0 };
          if (message.type === 'status') return { connected: true, paired: true, pending: 0 };
          if (message.type === 'activity') {
            return {
              ok: true,
              data: {
                entries: [],
                stream: [],
                pendingTools: 0,
                goal: {
                  enabled: true,
                  hasKey: true,
                  afterTurn: true,
                  mode: 'goal',
                  objective: 'Continue task',
                  draft: goalDelivered ? null : {
                    conversationId: goalConv,
                    token: goalToken,
                    stage: 'ready',
                    turnId: 't1',
                    reply: 'Proceed to step 2 and call tools.'
                  }
                }
              }
            };
          }
          if (message.type === 'goal_ack') {
            goalDelivered = true;
            return { ok: true, data: { acknowledged: true, geminiPrime: true, commandId: goalCmdId } };
          }
          return { ok: true, data: {} };
        }
      }
    };
    win.eval(chatgptDomSource);
    win.eval(contentSource);

    await vi.waitFor(() => {
      expect(sentMsgs.some(m => m.type === 'goal_ack')).toBe(true);
    }, { timeout: 5000 });

    const ackSent = sentMsgs.find(m => m.type === 'goal_ack');
    expect(ackSent).toMatchObject({
      type: 'goal_ack',
      conversationId: goalConv,
      token: goalToken,
      sent: true,
      provider: 'gemini'
    });
    // Confirm content.js reported `prime-armed` (`arm=goal-armed`) after armGeminiNativeMcpTurn succeeded!
    await vi.waitFor(() => {
      expect(sentMsgs.some(m =>
        m.type === 'page_note' &&
        m.note === 'gemini-mcp-diag' &&
        m.stage === 'prime-armed' &&
        String(m.detail || '').includes('arm=goal-')
      )).toBe(true);
    }, { timeout: 2000 });
  }, 15_000);
});

// ============================================================================
// Domain 6 — Brand Sweep Regression Gate
// ============================================================================
describe('Wave 6 Domain 6 — Brand Sweep Regression Gate', () => {
  function walkFiles(dir: string, predicate: (filePath: string) => boolean): string[] {
    const results: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) results.push(...walkFiles(full, predicate));
      else if (predicate(full)) results.push(full);
    }
    return results;
  }

  it('extension/manifest.json carries exact GemForge identity and version metadata', () => {
    const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, 'extension', 'manifest.json'), 'utf8'));
    expect(manifest.name).toBe('__MSG_extension_name__');
    expect(manifest.short_name).toBe('GemForge');
    expect(manifest.version).toBe('1.0.2');
    expect(manifest.version_name).toBe('1.0.2 (GemForge)');
    expect(manifest.version).toBe(APP_VERSION);
    expect(manifest.version).toBe(JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version);
    expect(JSON.stringify(manifest)).not.toMatch(/Chat On Steroids/i);
  });

  it('contains ZERO leftover "Chat On Steroids" strings across all 13 extension locales, all src/renderer/*.{ts,html}, all 12 renderer locales, and pets/whip/pet.json', () => {
    const extLocales = walkFiles(path.join(REPO_ROOT, 'extension', '_locales'), p => p.endsWith('messages.json'));
    const rendererFiles = walkFiles(
      path.join(REPO_ROOT, 'src', 'renderer'),
      p => !p.includes(`${path.sep}locales${path.sep}`) && (p.endsWith('.ts') || p.endsWith('.html'))
    );
    const rendererLocales = walkFiles(path.join(REPO_ROOT, 'src', 'renderer', 'locales'), p => p.endsWith('.json'));
    const whipPet = path.join(REPO_ROOT, 'pets', 'whip', 'pet.json');

    expect(extLocales).toHaveLength(13);
    expect(rendererLocales).toHaveLength(12);
    expect(rendererFiles.length).toBeGreaterThan(20);

    const targets = [...extLocales, ...rendererFiles, ...rendererLocales, whipPet];
    const offending: string[] = [];
    for (const file of targets) {
      const content = readFileSync(file, 'utf8');
      if (/Chat On Steroids/i.test(content)) {
        offending.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(offending).toEqual([]);
  });
});
