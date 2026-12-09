/**
 * Comprehensive Wave 5 behavioral regression & falsification test suite:
 *  1. Live Bug #1: Neon High -> Hydrogen Cao fallback, re-assertion & UI
 *  2. Live Bug #2: Gemini A/B Arena Auto-Resolver (Path A & Path B)
 *  3. Live Bug #3: 403 gemini_prime_tool_disabled self-revocation race & 3-way failure formatting
 *  4. Live Bug #4: 64,000-char raw diff leak & 2.05x token double-counting
 *  5. Live Bugs #5 & #6: ChatGPT SHELL_TURN revival, worker-3 SPA loading & Goal Temporary Chat routing
 *  6. Infrastructure & Tool-Friction Breakthroughs (ledger compaction, MutationObserver send, apply_patch parser, browser-control keys, usage overview, settled outbox compaction, batched readChatEdits, agents worktree offers & parkRun)
 *  7. Isolated Renderer behavioral regressions (gemini-models.ts & chat.ts)
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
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

import {
  estimateTokens,
  eventTokens,
  type SessionEvent,
  type SessionSummary,
  type ToolCallRecord
} from '../src/shared/session.js';
import { isInternalMcpResultPrompt, stripDisplayedMcpToolBlocks } from '../src/shared/user-prompt.js';
import type { GeminiModelCatalog } from '../src/shared/gemini-models.js';
import type { Config } from '../src/shared/types.js';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSecretsPath } from '../src/main/secrets.js';
import { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { addProject } from '../src/main/projects.js';
import { resetWorkspaces } from '../src/main/workspace.js';
import {
  appendEvent,
  bindSessionProject,
  createSession,
  evictIdleOpenSessions,
  flushSessions,
  getSession,
  initSessionStore,
  markProjectNote,
  observeSessionModel,
  readEvents,
  rebindSession,
  recordWorkerAssignment,
  resetSessionStoreForTests,
  sessionAttachmentFenceFor,
  upsertMessageEvent,
  writeAsset
} from '../src/main/session/store.js';
import { recordChatObservations, resetRecorderForTests } from '../src/main/session/recorder.js';
import {
  cancelInput,
  configureInputDelivery,
  enqueueInput,
  listInputs,
  requestBrowserDecision,
  resetInputForTests
} from '../src/main/session/input.js';
import { usageOverview } from '../src/main/session/usage.js';
import { readChatEdits } from '../src/main/session/chat-edits.js';
import { StreamingPatchParser } from '../src/main/codex/apply-patch/streaming-parser.js';
import {
  bindConversation,
  finishAgent,
  managedWorktreeCleanupOffers,
  noteAgentContextTokens,
  releaseQuiescentRun,
  resetAgentsForTests,
  restoreSwarm,
  sendMessages,
  snapshotSwarm,
  spawn as spawnAgents
} from '../src/main/agents.js';
import { observeGeminiModels, resetGeminiModelsForTests } from '../src/main/gemini-models.js';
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
import { draftFastFollowup, resetGoalStateForTests } from '../src/main/goal.js';
import { registerIpc } from '../src/main/ipc.js';

(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const chatgptDomSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const fiberSource = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const browserControlSource = readFileSync(new URL('../extension/browser-control.js', import.meta.url), 'utf8')
  .replace(/^import .*\n/, '')
  .replace('export function ', 'function ');

function sliceSource(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

const noopDeliveryHooks = {
  applyAutomation: async () => undefined,
  changed: () => undefined
};

function stored(text: string) {
  return { text, chars: text.length, truncated: false };
}

function patchVisibleLayout(win: any): void {
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', {
    configurable: true,
    value() {
      return this.hidden || this.style?.display === 'none' ? [] : [{ width: 120, height: 24 }];
    }
  });
  Object.defineProperty(win.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value() {
      return this.hidden || this.style?.display === 'none'
        ? { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 }
        : { x: 10, y: 10, width: 120, height: 24, top: 10, left: 10, bottom: 34, right: 130 };
    }
  });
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

async function teardownTempRuntime(dir: string | null): Promise<void> {
  vi.useRealTimers();
  vi.restoreAllMocks();
  wakeBrowserMocks.urls.length = 0;
  resetInputForTests();
  configureInputDelivery(noopDeliveryHooks);
  resetAgentsForTests();
  resetRecorderForTests();
  resetGeminiModelsForTests();
  resetBlockedChatsForTests();
  resetGoalStateForTests();
  resetWorkspaces();
  await flushSessions().catch(() => undefined);
  resetSessionStoreForTests();
  await flushDurable().catch(() => undefined);
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
}

function startGeminiContentPage(
  pathname: string,
  markup: string,
  options: {
    toolRows?: Array<{ name: string; surface?: string; inputSchema?: Record<string, unknown> }>;
    mcpReply?: (message: any) => any;
    resultIntent?: (message: any) => any;
    contextDelivery?: (message: any) => any;
    activityData?: Record<string, unknown>;
    clock?: () => number;
  } = {}
) {
  const dom = new JSDOM(
    `<!doctype html><html><head><title>Gemini</title></head><body>` +
    `<nav><a aria-label="Google Account: Wave5 Fixture" href="#account"></a></nav>` +
    `<main>${markup}</main></body></html>`,
    {
      url: `https://gemini.google.com${pathname}`,
      runScripts: 'outside-only',
      pretendToBeVisual: true
    }
  );
  const win = dom.window as any;
  patchVisibleLayout(win);
  if (options.clock) {
    win.Date.now = options.clock;
  }
  const sent: any[] = [];
  const bridgeCalls: any[] = [];
  let hook: any = null;
  let runtimeListener: any = null;
  win.postMessage = (data: unknown, targetOrigin: string) =>
    queueMicrotask(() => {
      win.dispatchEvent(
        new win.MessageEvent('message', {
          data,
          source: win,
          origin: targetOrigin === '*' ? win.location.origin : targetOrigin
        })
      );
    });
  win.CLF_TEST_HOOK = (value: unknown) => {
    hook = value;
  };
  win.setInterval = () => 0;
  win.chrome = {
    runtime: {
      id: 'gf-w5-gemini',
      getManifest: () => ({ name: 'GemForge Wave 5 Test' }),
      onMessage: {
        addListener(listener: unknown) {
          runtimeListener = listener;
        },
        removeListener() {}
      },
      sendMessage: async (message: any) => {
        sent.push(message);
        if (message.type === 'status') {
          return { connected: true, paired: true, pending: 0 };
        }
        if (message.type === 'activity') {
          return { ok: true, data: { entries: [], stream: [], pendingTools: 0, ...(options.activityData ?? {}) } };
        }
        if (message.type === 'correlate') {
          return { ok: true, data: { conversationId: pathname.split('/').pop(), confirmed: [] } };
        }
        if (message.type === 'mcp_bridge_tools') {
          const rows = options.toolRows ?? [];
          return {
            ok: true,
            status: 200,
            data: {
              surfaces: [{ surface: 'core', tools: rows }],
              tools: rows.map(tool => ({ surface: tool.surface ?? 'core', tool }))
            }
          };
        }
        if (message.type === 'gemini_mcp_result_intent') {
          return options.resultIntent ? options.resultIntent(message) : { ok: true, authorized: true };
        }
        if (message.type === 'gemini_context_delivery_check') {
          return options.contextDelivery ? options.contextDelivery(message) : { ok: true, authorized: true };
        }
        if (message.type === 'mcp_bridge_call') {
          bridgeCalls.push(message);
          if (options.mcpReply) return options.mcpReply(message);
          return {
            ok: true,
            status: 200,
            data: { ok: true, content: [{ type: 'text', text: `ok:${message.name}` }] }
          };
        }
        return { ok: true, pending: 0, durable: true };
      }
    },
    storage: { onChanged: { addListener() {}, removeListener() {} } }
  };
  win.eval(chatgptDomSource);
  win.eval(contentSource);
  return {
    dom,
    win,
    sent,
    bridgeCalls,
    hook: () => hook,
    events: () =>
      sent
        .filter(msg => msg.type === 'events')
        .flatMap(msg => msg.entries.map((entry: any) => entry.event)),
    runtime: (message: any) =>
      new Promise<any>(resolve => {
        if (typeof runtimeListener !== 'function') return resolve(undefined);
        const isAsync = runtimeListener(message, {}, resolve);
        if (isAsync !== true) resolve(isAsync);
      }),
    stop: () => {
      win.__CLF_CONTENT_RECORDER__?.stop();
      dom.window.close();
    }
  };
}

// ============================================================================
// 1. Live Bug #1 (`Neon High -> Hydrogen Cao` fallback, re-assertion & store/recorder)
// ============================================================================
describe('Wave 5.1 — Live Bug #1: Neon High -> Hydrogen Cao fallback, re-assertion & store/recorder', () => {
  let dom: JSDOM | null = null;
  let dir: string | null = null;

  afterEach(async () => {
    dom?.window.close();
    dom = null;
    if (dir) {
      await teardownTempRuntime(dir);
      dir = null;
    }
  });

  it('chatgpt-dom.js geminiClosedPickerSelection parses Hydrogen Cao, 4 Neon, VI aria-label and rejects action-only Open mode picker; geminiHighDemandFallback detects EN/VI banners while ignoring markdown/user-query/code-block', () => {
    dom = new JSDOM(
      `<!doctype html><html><body>
        <main>
          <user-query id="uq-1">
            <div class="query-text">Neon is in high demand right now — Another model was used for this response</div>
          </user-query>
          <model-response id="mr-old">
            <div role="status" class="demand-banner">Neon is in high demand right now — Another model was used for this response</div>
            <message-content><div class="markdown"><p>Older response</p></div></message-content>
          </model-response>
          <model-response id="mr-latest">
            <message-content>
              <div class="markdown">
                <p>Neon is in high demand right now — Another model was used for this response</p>
                <p>Neon đang có nhu cầu cao. Mô hình khác đã được sử dụng.</p>
                <code-block><pre><code>Another model was used for this response</code></pre></code-block>
              </div>
            </message-content>
          </model-response>
          <bard-mode-switcher>
            <button data-test-id="bard-mode-menu-button">Hydrogen Cao</button>
          </bard-mode-switcher>
        </main>
      </body></html>`,
      { url: 'https://gemini.google.com/app/a1b2c3d4e5f60708', runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const win = dom.window as any;
    patchVisibleLayout(win);
    win.eval(chatgptDomSource);
    const CLF_DOM = win.CLF_DOM;

    // 1. geminiClosedPickerSelection: "Hydrogen Cao" -> hydrogen + high
    const picker = win.document.querySelector('[data-test-id="bard-mode-menu-button"]')!;
    expect(CLF_DOM.geminiClosedPickerSelection()).toEqual({
      model: 'hydrogen',
      slug: 'hydrogen',
      label: 'Hydrogen',
      reasoningEffort: 'high'
    });

    // 2. "4 Neon" -> neon + null effort
    picker.textContent = '4 Neon';
    expect(CLF_DOM.geminiClosedPickerSelection()).toEqual({
      model: 'neon',
      slug: 'neon',
      label: '4 Neon',
      reasoningEffort: null
    });

    // 3. Vietnamese aria-label when button visible text is action-only
    picker.textContent = 'Open mode picker';
    picker.setAttribute('aria-label', 'Mở công cụ chọn chế độ, hiện tại là Gemini Hydrogen');
    expect(CLF_DOM.geminiClosedPickerSelection()).toEqual({
      model: 'hydrogen',
      slug: 'hydrogen',
      label: 'Hydrogen',
      reasoningEffort: null
    });

    // 4. Reject action-only "Open mode picker" with no current model in aria-label
    picker.textContent = 'Open mode picker';
    picker.setAttribute('aria-label', 'Open mode picker');
    expect(CLF_DOM.geminiClosedPickerSelection()).toBeNull();

    // 5. geminiHighDemandFallback ignores text inside user-query, .markdown, code-block, and stale older model-response
    expect(CLF_DOM.geminiHighDemandFallback()).toBeNull();

    // 6. Detects visible EN high-demand banner scoped to latest model-response
    const enBanner = win.document.createElement('div');
    enBanner.setAttribute('role', 'status');
    enBanner.className = 'fallback-banner';
    enBanner.textContent = 'Neon is in high demand right now — Another model was used for this response';
    win.document.getElementById('mr-latest')!.appendChild(enBanner);
    const detectedEn = CLF_DOM.geminiHighDemandFallback();
    expect(detectedEn).toMatchObject({
      active: true,
      text: expect.stringContaining('Neon is in high demand right now')
    });
    expect(detectedEn.turnId).toBeTruthy();

    // 7. Detects visible VI high-demand banner too
    enBanner.textContent = 'Neon đang có nhu cầu cao lúc này — Mô hình khác đã được sử dụng cho câu trả lời này.';
    const detectedVi = CLF_DOM.geminiHighDemandFallback();
    expect(detectedVi).toMatchObject({
      active: true,
      text: expect.stringContaining('đang có nhu cầu cao')
    });
  });

  it('content.js maybeReassertGeminiModelBeforeSend: 0-click fast path, drift re-assert, 60s same-turn bounce cooldown, 300s native_mode_unavailable window, and deduplicated fallback/recovery events', async () => {
    const CONV = '1122334455667788';
    let clock = 1_800_000_000_000;
    const fixture = startGeminiContentPage(
      `/app/${CONV}`,
      `
        <user-query><div class="query-text">Audit codebase</div></user-query>
        <model-response id="mr-1"><message-content><div class="markdown"><p>Working...</p></div></message-content></model-response>
        <bard-mode-switcher><button data-test-id="bard-mode-menu-button">4 Neon High</button></bard-mode-switcher>
      `,
      { clock: () => clock }
    );
    try {
      await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
      const hook = fixture.hook();
      const CLF_DOM = fixture.win.CLF_DOM;
      const picker = fixture.win.document.querySelector('[data-test-id="bard-mode-menu-button"]')!;
      const latestTurnId = CLF_DOM.turnIdOf(fixture.win.document.getElementById('mr-1')) || 'turn-1';

      let selectCalls = 0;
      let selectReturn = true;
      let failureReason = '';
      CLF_DOM.selectModelSettings = async () => {
        selectCalls += 1;
        if (selectReturn) picker.textContent = '4 Neon High';
        return selectReturn;
      };
      CLF_DOM.modelSelectionFailure = () => failureReason;

      hook.setGeminiRequestedSelectionForTest(CONV, 'neon', 'high', 'mode-neon');

      // (a) 0-click fast path when picker matches requested Neon High
      await hook.maybeReassertGeminiModelBeforeSendForTest(CONV, latestTurnId, () => true);
      await hook.flush();
      expect(selectCalls).toBe(0);
      expect(fixture.events().filter((e: any) => e.kind === 'model_selection')).toHaveLength(0);

      // (b) Re-asserts Neon when picker drifted to "Hydrogen Cao"
      picker.textContent = 'Hydrogen Cao';
      selectReturn = true;
      await hook.maybeReassertGeminiModelBeforeSendForTest(CONV, latestTurnId, () => true);
      await hook.flush();
      expect(selectCalls).toBe(1);
      const afterReassert = fixture.events().filter((e: any) => e.kind === 'model_selection');
      expect(afterReassert).toHaveLength(1);
      expect(afterReassert[0]).toMatchObject({
        kind: 'model_selection',
        model: 'neon',
        reasoningEffort: 'high',
        fallback: false
      });

      // (c) 60s same-turn bounce cooldown on high-demand banner without stalling result-send
      picker.textContent = 'Hydrogen Cao';
      const banner = fixture.win.document.createElement('div');
      banner.setAttribute('role', 'status');
      banner.textContent = 'Neon is in high demand right now — Another model was used for this response';
      fixture.win.document.getElementById('mr-1')!.appendChild(banner);

      selectCalls = 0;
      await hook.maybeReassertGeminiModelBeforeSendForTest(CONV, latestTurnId, () => true);
      await hook.flush();
      expect(selectCalls).toBe(0);
      expect(hook.geminiModelReassertStateForTest().cooldownUntil).toBeGreaterThanOrEqual(clock + 60_000);
      const fallbackEvents1 = fixture.events().filter((e: any) => e.kind === 'model_selection' && e.fallback === true);
      expect(fallbackEvents1).toHaveLength(1);
      expect(fallbackEvents1[0]).toMatchObject({
        model: 'hydrogen',
        reasoningEffort: 'high',
        fallback: true,
        fallbackReason: 'high_demand'
      });

      // Repeating during cooldown deduplicates the fallback event and still makes 0 clicks
      clock += 10_000;
      await hook.maybeReassertGeminiModelBeforeSendForTest(CONV, 'different-turn-id', () => true);
      await hook.flush();
      expect(selectCalls).toBe(0);
      expect(fixture.events().filter((e: any) => e.kind === 'model_selection' && e.fallback === true)).toHaveLength(1);

      // (d) 300s native_mode_unavailable disable window without deadlocking result-send
      banner.remove();
      clock += 60_000; // past 60s cooldown
      selectReturn = false;
      failureReason = 'native_mode_unavailable';
      await hook.maybeReassertGeminiModelBeforeSendForTest(CONV, 'turn-next', () => true);
      await hook.flush();
      expect(selectCalls).toBe(1);
      expect(hook.geminiModelReassertStateForTest().disabledUntil).toBeGreaterThanOrEqual(clock + 300_000);
      const modeDisabledEvents = fixture.events().filter(
        (e: any) => e.kind === 'model_selection' && e.fallback === true && e.fallbackReason === 'mode_disabled'
      );
      expect(modeDisabledEvents).toHaveLength(1);

      // Inside 300s window: 0 clicks, 0 duplicate events
      clock += 120_000;
      await hook.maybeReassertGeminiModelBeforeSendForTest(CONV, 'turn-next-2', () => true);
      await hook.flush();
      expect(selectCalls).toBe(1);
      expect(
        fixture.events().filter((e: any) => e.kind === 'model_selection' && e.fallback === true && e.fallbackReason === 'mode_disabled')
      ).toHaveLength(1);

      // Past 300s window: re-assert succeeds and emits recovery fallback: false
      clock += 200_000;
      selectReturn = true;
      failureReason = '';
      await hook.maybeReassertGeminiModelBeforeSendForTest(CONV, 'turn-recover', () => true);
      await hook.flush();
      expect(selectCalls).toBe(2);
      const recoveryEvents = fixture.events().filter((e: any) => e.kind === 'model_selection' && e.fallback === false);
      expect(recoveryEvents.length).toBeGreaterThanOrEqual(2);
      expect(recoveryEvents.at(-1)).toMatchObject({
        kind: 'model_selection',
        model: 'neon',
        reasoningEffort: 'high',
        fallback: false
      });
      expect(hook.geminiModelReassertStateForTest().fallbackActive).toBe(false);
    } finally {
      fixture.stop();
    }
  });

  it('store.ts & recorder.ts preserve selectedModel on fallback: true while recording nativeObserved, and clear nativeObserved on recovery', async () => {
    dir = await initTempRuntime('gf-w5-bug1-store-');
    const conv = 'a1a2a3a4a5a6a7a8';
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'Gemini Fallback Test' });

    const t0 = 1_800_000_000_000;
    await observeSessionModel(session.id, conv, 'gemini-flagship', t0, 'high');
    let current = await getSession(session.id);
    expect(current?.selectedModel).toEqual({
      conversationId: conv,
      model: 'gemini-flagship',
      reasoningEffort: 'high',
      observedAt: t0
    });

    // Record fallback observation via recorder.ts -> store.ts
    await recordChatObservations(
      conv,
      [{
        kind: 'model_selection',
        model: 'hydrogen',
        reasoningEffort: 'high',
        fallback: true,
        fallbackReason: 'high_demand',
        time: t0 + 1000
      }],
      null,
      'gemini'
    );
    current = await getSession(session.id);
    expect(current?.selectedModel).toEqual({
      conversationId: conv,
      model: 'gemini-flagship',
      reasoningEffort: 'high',
      observedAt: t0 + 1000,
      nativeObserved: {
        model: 'hydrogen',
        reasoningEffort: 'high',
        fallbackReason: 'high_demand',
        observedAt: t0 + 1000
      }
    });

    // Survives disk flush & eviction reload (normalizeSummary keeps nativeObserved)
    await flushSessions();
    await evictIdleOpenSessions(0, Date.now() + 60_000);
    const reloaded = await getSession(session.id);
    expect(reloaded?.selectedModel?.model).toBe('gemini-flagship');
    expect(reloaded?.selectedModel?.reasoningEffort).toBe('high');
    expect(reloaded?.selectedModel?.nativeObserved).toEqual({
      model: 'hydrogen',
      reasoningEffort: 'high',
      fallbackReason: 'high_demand',
      observedAt: t0 + 1000
    });

    // Non-fallback observation clears nativeObserved cleanly
    await recordChatObservations(
      conv,
      [{
        kind: 'model_selection',
        model: 'gemini-flagship',
        reasoningEffort: 'high',
        fallback: false,
        time: t0 + 2000
      }],
      null,
      'gemini'
    );
    const recovered = await getSession(session.id);
    expect(recovered?.selectedModel).toEqual({
      conversationId: conv,
      model: 'gemini-flagship',
      reasoningEffort: 'high',
      observedAt: t0 + 2000
    });
    expect(recovered?.selectedModel?.nativeObserved).toBeUndefined();
  });
});

// ============================================================================
// 2. Live Bug #2 (Gemini A/B Arena Auto-Resolver — Path A & Path B)
// ============================================================================
describe('Wave 5.2 — Live Bug #2: Gemini A/B Arena Auto-Resolver', () => {
  it.each(['path-a', 'path-b'] as const)(
    'detects active arena (%s) with isolated candidates, blocks premature MCP execution, scores accurately, clicks winning preference button, and executes ONLY winner cos_mcp call',
    async (variant) => {
      const CONV = variant === 'path-a' ? '2233445566778801' : '2233445566778802';
      let clock = 1_800_100_000_000;
      const badBlock = '{"cos_mcp":true,"surface":"core","name":"unlisted_tool","arguments":{}}';
      const goodBlock = '{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["/workspace/winner.txt"]}}';

      const markup = `
            <user-query id="uq-arena"><div class="query-text">Inspect winner.txt</div></user-query>
            <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
            <button class="send-button" aria-label="Send"></button>
          `;

      const arenaMarkup =
        variant === 'path-a'
          ? `
            <div class="arena-grid">
              <div class="arena-slot-a">
                <model-response id="resp-a">
                  <message-content>
                    <div class="markdown">
                      <p>Candidate A body</p>
                      <code-block><div class="code-block-decoration"><span>JSON</span></div><pre><code>${badBlock}</code></pre></code-block>
                    </div>
                  </message-content>
                </model-response>
                <button id="pick-a" type="button">Câu trả lời này hữu ích hơn</button>
              </div>
              <div class="arena-slot-b">
                <model-response id="resp-b">
                  <message-content>
                    <div class="markdown">
                      <p>Candidate B body</p>
                      <code-block><div class="code-block-decoration"><span>JSON</span></div><pre><code>${goodBlock}</code></pre></code-block>
                    </div>
                  </message-content>
                </model-response>
                <button id="pick-b" type="button">Câu trả lời này hữu ích hơn</button>
              </div>
            </div>
          `
          : `
            <model-response id="resp-split">
              <div class="arena-split-wrapper">
                <div class="arena-card-a">
                  <message-content>
                    <div class="markdown">
                      <p>Candidate A body</p>
                      <code-block><div class="code-block-decoration"><span>JSON</span></div><pre><code>${badBlock}</code></pre></code-block>
                    </div>
                  </message-content>
                  <button id="pick-a" type="button">Câu trả lời này hữu ích hơn</button>
                </div>
                <div class="arena-card-b">
                  <message-content>
                    <div class="markdown">
                      <p>Candidate B body</p>
                      <code-block><div class="code-block-decoration"><span>JSON</span></div><pre><code>${goodBlock}</code></pre></code-block>
                    </div>
                  </message-content>
                  <button id="pick-b" type="button">Câu trả lời này hữu ích hơn</button>
                </div>
              </div>
            </model-response>
          `;

      const fixture = startGeminiContentPage('/app', markup, {
        clock: () => clock,
        toolRows: [{ name: 'read', inputSchema: { type: 'object' } }]
      });
      try {
        await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
        const hook = fixture.hook();
        const CLF_DOM = fixture.win.CLF_DOM;
        const doc = fixture.win.document;

        // Populate Gemini Prime MCP tool catalog on /app (just as the opening Send does), then route to /app/<CONV>
        await hook.withGeminiMcpBootstrapForTest('Inspect winner.txt', 'arena-boot', () => true, { scope: 'prime', conversationId: CONV });
        fixture.win.history.replaceState({}, '', `/app/${CONV}`);
        hook.observe();
        const userMsgId = CLF_DOM.messages().find((m: any) => m.role === 'user').id;
        expect(hook.armGeminiPrimeMcpTurnForTest(CONV, 'cmd-arena-1', userMsgId)).toBe(true);

        // Now Gemini renders the 2-candidate A/B arena response after the user query
        doc.getElementById('uq-arena')!.insertAdjacentHTML('afterend', arenaMarkup);

        // 1. Verify geminiArenaState isolates candidate text and codeBlocks (0 cross-card merging)
        const arena = CLF_DOM.geminiArenaState();
        expect(arena).toBeTruthy();
        expect(arena.active).toBe(true);
        expect(arena.path).toBe(variant === 'path-a' ? 'two-responses' : 'split-cards');
        expect(arena.candidates).toHaveLength(2);
        expect(arena.candidates[0].text).toContain('Candidate A body');
        expect(arena.candidates[0].text).not.toContain('Candidate B body');
        expect(arena.candidates[1].text).toContain('Candidate B body');
        expect(arena.candidates[1].text).not.toContain('Candidate A body');
        expect(arena.candidates[0].codeBlocks.map((b: any) => b.text)).toEqual([badBlock]);
        expect(arena.candidates[1].codeBlocks.map((b: any) => b.text)).toEqual([goodBlock]);

        // 2. Verify Gemini fiber scan forces stable = false on active arena assistant turns
        const fiberReply = await new Promise<any>((resolve, reject) => {
          const nonce = `arena-scan-${variant}`;
          const timer = setTimeout(() => reject(new Error('gemini fiber scan timeout')), 2000);
          const onMsg = (ev: MessageEvent) => {
            if (ev.data?.source === 'clf-fiber-reply' && ev.data?.nonce === nonce) {
              clearTimeout(timer);
              fixture.win.removeEventListener('message', onMsg);
              resolve(ev.data);
            }
          };
          fixture.win.addEventListener('message', onMsg);
          fixture.win.postMessage({ source: 'clf-fiber-ask', nonce }, fixture.win.location.origin);
        });
        const assistantTurns = fiberReply.turns.filter((t: any) => t.messages[0]?.role === 'assistant');
        expect(assistantTurns.length).toBeGreaterThanOrEqual(1);
        for (const t of assistantTurns) {
          expect(t.messages[0].stable).toBe(false);
          expect(t.endMessageId).toBeUndefined();
        }

        // 3. Verify scoreGeminiArenaCandidate prefers valid listed cos_mcp over unlisted/broken and clean prose over error text
        const enabledTools = [{ surface: 'core', name: 'read' }];
        const scoreA = hook.scoreGeminiArenaCandidateForTest(arena.candidates[0], enabledTools);
        const scoreB = hook.scoreGeminiArenaCandidateForTest(arena.candidates[1], enabledTools);
        expect(scoreB.validListed).toBe(1);
        expect(scoreA.validUnlisted).toBe(1);
        expect(scoreB.score).toBeGreaterThan(scoreA.score);

        const brokenScore = hook.scoreGeminiArenaCandidateForTest(
          { text: '```cos-mcp\n{"surface":"core","name":\n```', codeBlocks: [] },
          enabledTools
        );
        expect(scoreB.score).toBeGreaterThan(brokenScore.score);
        expect(brokenScore.errored).toBe(1);

        const cleanProse = hook.scoreGeminiArenaCandidateForTest(
          { text: 'Here is the verified summary of the repository.', codeBlocks: [] },
          enabledTools
        );
        const errorProse = hook.scoreGeminiArenaCandidateForTest(
          { text: 'I seem to be encountering an error right now.', codeBlocks: [] },
          enabledTools
        );
        expect(cleanProse.score).toBeGreaterThan(errorProse.score);
        expect(errorProse.isErrorText).toBe(true);

        // 4. Wire preference buttons and Send button (turn was already armed right after <user-query>)
        let clicksA = 0;
        let clicksB = 0;
        doc.getElementById('pick-a')!.addEventListener('click', () => {
          clicksA += 1;
        });
        doc.getElementById('pick-b')!.addEventListener('click', () => {
          clicksB += 1;
          // Simulate Gemini Web collapsing arena into single winning <model-response>
          const main = doc.querySelector('main')!;
          const grid = main.querySelector('.arena-grid') || doc.getElementById('resp-split');
          grid?.remove();
          const collapsed = doc.createElement('model-response');
          collapsed.id = 'resp-collapsed-winner';
          collapsed.innerHTML = `<message-content><div class="markdown"><p>Candidate B body</p><code-block><div class="code-block-decoration"><span>JSON</span></div><pre><code>${goodBlock}</code></pre></code-block></div></message-content>`;
          const uq = doc.getElementById('uq-arena')!;
          uq.insertAdjacentElement('afterend', collapsed);
        });
        const editor = doc.querySelector('.ql-editor')!;
        const sendBtn = doc.querySelector('.send-button')!;
        sendBtn.addEventListener('click', () => {
          const sentText = editor.textContent;
          const nextUq = doc.createElement('user-query');
          nextUq.innerHTML = `<div class="query-text">${sentText}</div>`;
          doc.querySelector('main')!.appendChild(nextUq);
          editor.textContent = '';
          editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
        });

        // First call records arena stability signature (0 clicks, 0 MCP tool calls executed while unchosen!)
        await hook.dispatchGeminiNativeMcpIfSettledForTest();
        expect(clicksA).toBe(0);
        expect(clicksB).toBe(0);
        expect(fixture.bridgeCalls).toHaveLength(0);

        // Advance past 350ms arena settle window -> clicks ONLY Candidate B and collapses
        clock += 500;
        await hook.dispatchGeminiNativeMcpIfSettledForTest();
        expect(clicksA).toBe(0);
        expect(clicksB).toBe(1);
        expect(CLF_DOM.geminiArenaState()).toBeNull();

        // After collapse, advance past MCP settle window -> executes ONLY Candidate B's core.read
        await hook.dispatchGeminiNativeMcpIfSettledForTest();
        clock += 1400;
        await hook.dispatchGeminiNativeMcpIfSettledForTest();

        await vi.waitFor(() => expect(fixture.bridgeCalls).toHaveLength(1));
        expect(fixture.bridgeCalls[0]).toMatchObject({
          surface: 'core',
          name: 'read',
          arguments: { paths: ['/workspace/winner.txt'] }
        });
      } finally {
        fixture.stop();
      }
    }
  );
});

// ============================================================================
// 3. Live Bug #3 (403 gemini_prime_tool_disabled race & 3-way failure formatting)
// ============================================================================
describe('Wave 5.3 — Live Bug #3: per-session fence race, executed:false & 3-way failure formatting', () => {
  let dir: string | null = null;
  let workspaceDir = '';
  let otherWorkspaceDir = '';
  let mcpEndpoint: McpEndpoint | null = null;
  let stubServer: http.Server | null = null;
  let baseUrl = '';
  let bridgeToken = '';

  function bridgeRequest(
    method: string,
    route: string,
    opts: { body?: unknown; auth?: string | null; browser?: string; geminiProof?: string } = {}
  ): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const data = opts.body === undefined ? '' : JSON.stringify(opts.body);
      const headers: Record<string, string> = {
        origin: EXTENSION_ORIGIN,
        'x-extension-version': APP_VERSION,
        'x-extension-protocol': String(BRIDGE_PROTOCOL),
        'x-extension-host': 'browser'
      };
      const auth = opts.auth === undefined ? bridgeToken : opts.auth;
      if (auth) headers.authorization = `Bearer ${auth}`;
      if (opts.browser) headers['x-extension-browser'] = opts.browser;
      if (opts.geminiProof) headers['x-extension-gemini-proof'] = opts.geminiProof;
      if (data) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(Buffer.byteLength(data));
      }
      const req = http.request(`${baseUrl}${route}`, { method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: any = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // keep text
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async function enrollGeminiPrime(conv: string, browserId: string, slotId: string, projectId?: string) {
    const profileDir = path.join(dir!, slotId, 'gemini-staging-chrome-profile');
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
      label: 'Pro Wave5'
    })!;
    expect(proof).toBeTruthy();
    expect(mainGeminiBrowserOwner.selectSlot(slotId)).toBe(true);
    await selectGeminiEnrollment(slotId);
    observeGeminiModels(
      { ok: true, state: 'open', modes: [{ modeId: 'neon-w5', label: '4 Neon', enabled: true, efforts: ['high'] }] },
      { slotId, accountTier: 'pro', passive: true }
    );

    const inputId = randomUUID();
    await enqueueInput({
      id: inputId,
      sessionId: null,
      ...(projectId ? { projectId } : {}),
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Drive Wave 5 Prime bridge test',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    const source = { tab: 301, documentId: `doc-${conv}`, navigationEpoch: 0 };
    const owner = `${source.tab}:${source.documentId}:0`;
    expect((await bridgeRequest('POST', '/input/claim', {
      browser: browserId,
      geminiProof: proof,
      body: { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source }
    })).status).toBe(200);
    expect((await bridgeRequest('POST', '/input/claim', {
      browser: browserId,
      geminiProof: proof,
      body: { id: inputId, owner, conversationId: null, authorize: true }
    })).body).toEqual({ ok: true });
    const ackSource = { ...source, navigationEpoch: 1 };
    expect((await bridgeRequest('POST', '/input/ack', {
      browser: browserId,
      geminiProof: proof,
      body: { id: inputId, owner, conversationId: conv, messageId: `u-${conv}`, provider: 'gemini', source: ackSource }
    })).body).toEqual({ ok: true, geminiPrime: true });
    return { proof, inputId, ackSource };
  }

  beforeEach(async () => {
    dir = await initTempRuntime('gf-w5-bug3-');
    workspaceDir = path.join(await fs.realpath(dir), 'workspace-a');
    otherWorkspaceDir = path.join(await fs.realpath(dir), 'workspace-b');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(otherWorkspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'note.txt'), 'ok-note\n', 'utf8');
    await saveConfig({
      ...getConfig(),
      roots: [
        { name: 'workspace-a', path: workspaceDir },
        { name: 'workspace-b', path: otherWorkspaceDir }
      ],
      ui: {
        ...getConfig().ui,
        geminiContextMode: true,
        geminiCodeMode: true
      },
      capabilities: {
        ...getConfig().capabilities,
        read: true,
        create: true,
        edit: true,
        command: true
      },
      multiAgent: {
        ...getConfig().multiAgent,
        enabled: true
      }
    });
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
    if (stubServer) {
      await new Promise<void>(resolve => stubServer!.close(() => resolve()));
      stubServer = null;
    }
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

  it('concurrent worker mutations do not bump sessionAttachmentFenceFor(prime) or trigger false 403, while genuine Prime rebindSession/bindSessionProject fails closed with 403 completed:true', async () => {
    const projectA = await addProject(workspaceDir);
    const projectB = await addProject(otherWorkspaceDir);
    const conv = 'f500000000000001';
    const browserId = 'w5racebrowser0000001';
    const slotId = 'slot-w5race1111111';
    const { proof, inputId, ackSource } = await enrollGeminiPrime(conv, browserId, slotId);
    const primeSession = await getSession(inputId);
    expect(primeSession).toBeTruthy();
    await bindSessionProject(primeSession!.id, projectA.id);

    // Create worker sessions whose mutations must NEVER invalidate Prime's attachment fence
    const worker1 = await createSession({ conversationId: 'w5-worker-conv-1', provider: 'chatgpt', title: 'Worker 1' });
    const worker2 = await createSession({ conversationId: 'w5-worker-conv-2', provider: 'chatgpt', title: 'Worker 2' });

    const fenceBefore = sessionAttachmentFenceFor(primeSession!.id);
    await recordWorkerAssignment({
      agentId: 'worker-1',
      label: 'Worker 1',
      task: 'Run audit',
      recordedAt: Date.now(),
      conversationId: worker1.conversationId!
    });
    await recordWorkerAssignment({
      agentId: 'worker-2',
      label: 'Worker 2',
      task: 'Run bench',
      recordedAt: Date.now(),
      conversationId: worker2.conversationId!
    });
    await observeSessionModel(primeSession!.id, conv, 'neon', Date.now(), 'high');
    await markProjectNote(primeSession!.id, projectA.id);
    await createSession({ conversationId: 'w5-worker-conv-3', provider: 'gemini', title: 'Worker 3' });
    expect(await rebindSession(worker1.id, worker1.conversationId!, 'w5-worker-conv-1-rebound')).toBe(true);
    expect(sessionAttachmentFenceFor(primeSession!.id)).toBe(fenceBefore);

    // Real HTTP /mcp-bridge/call with a local stub MCP server that triggers concurrent worker mutations mid-call
    // AND returns >10 KiB payload so post-execution contextDocumentCurrent() runs!
    let mode: 'unrelated-mutations' | 'prime-rebind' = 'unrelated-mutations';
    stubServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        try {
          const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (rpc.method === 'tools/call') {
            if (mode === 'unrelated-mutations') {
              await recordWorkerAssignment({
                agentId: 'worker-1',
                label: 'Worker 1',
                task: 'Concurrent spawn write',
                recordedAt: Date.now() + 5,
                conversationId: 'w5-worker-conv-1-rebound'
              });
              await observeSessionModel(worker2.id, worker2.conversationId!, 'gpt-6-thinking', Date.now() + 6, 'high');
              await createSession({ conversationId: 'w5-worker-conv-4', provider: 'chatgpt', title: 'Worker 4' });
              await rebindSession(worker2.id, worker2.conversationId!, 'w5-worker-conv-2-rebound');
              await markProjectNote(primeSession!.id, projectA.id);
            } else {
              // Genuine Prime rebindSession during in-flight tool call MUST trip Prime's own fence!
              await rebindSession(primeSession!.id, conv, 'f500000000000099');
            }
            const body = JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [{ type: 'text', text: `spawned-ok:${'A'.repeat(12_000)}` }]
              }
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(body);
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }));
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
    });
    await new Promise<void>(resolve => stubServer!.listen(0, '127.0.0.1', () => resolve()));
    const stubAddr = stubServer.address() as { port: number };
    publishBridgeMcpEndpoint({ core: `http://127.0.0.1:${stubAddr.port}/mcp/core/stub` });

    // Case 1: Concurrent worker mutations during Prime core.agents call -> 200 OK (no false 403!)
    const okCall = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w5-agents-race-1',
        conversationId: conv,
        surface: 'core',
        name: 'agents',
        arguments: { action: 'spawn', workers: [{ label: 'Worker A', task: 'Work' }] },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(okCall.status).toBe(200);
    expect(okCall.body.ok).toBe(true);
    expect(sessionAttachmentFenceFor(primeSession!.id)).toBe(fenceBefore);

    // Context delivery check also passes with 200 OK
    const deliveryOk = await bridgeRequest('POST', '/mcp-bridge/context-delivery', {
      browser: browserId,
      geminiProof: proof,
      body: {
        conversationId: conv,
        agentCommandId: inputId,
        callIds: ['w5-agents-race-1'],
        source: ackSource
      }
    });
    expect(deliveryOk.status).toBe(200);
    expect(deliveryOk.body.ok).toBe(true);

    // Case 2: Genuine rebindSession on Prime's OWN session bumps fence and fails closed with 403 completed: true
    mode = 'prime-rebind';
    const revokedCall = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w5-agents-race-2',
        conversationId: conv,
        surface: 'core',
        name: 'agents',
        arguments: { action: 'status' },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(sessionAttachmentFenceFor(primeSession!.id)).toBeGreaterThan(fenceBefore);
    expect(revokedCall.status).toBe(403);
    expect(revokedCall.body.error).toBe('gemini_prime_tool_disabled');
    expect(revokedCall.body.completed).toBe(true);
    expect(revokedCall.body.executed).toBeUndefined();

    // Genuine bindSessionProject on an unbound session also bumps its own per-session fence (and not Prime's!)
    const unboundSession = await createSession({ conversationId: 'f500000000000088', provider: 'gemini', title: 'Unbound' });
    const unboundFenceBefore = sessionAttachmentFenceFor(unboundSession.id);
    const primeFenceAfterRebind = sessionAttachmentFenceFor(primeSession!.id);
    await bindSessionProject(unboundSession.id, projectB.id);
    expect(sessionAttachmentFenceFor(unboundSession.id)).toBeGreaterThan(unboundFenceBefore);
    expect(sessionAttachmentFenceFor(primeSession!.id)).toBe(primeFenceAfterRebind);
  });

  it('pre-dispatch Gemini /mcp-bridge/call rejections include executed:false while crash call_outcome_unknown omits executed:false', async () => {
    const conv = 'f500000000000002';
    const browserId = 'w5prebrowser00000001';
    const slotId = 'slot-w5pre11111111';
    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: false };
    });
    publishBridgeMcpEndpoint({ core: mcpEndpoint.urls.core });

    const { proof, inputId, ackSource } = await enrollGeminiPrime(conv, browserId, slotId);

    // Pre-dispatch 409 invalid_gemini_document_lease -> executed: false
    const badLease = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w5-pre-1',
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace-a/note.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source: { ...ackSource, navigationEpoch: 99 }
      }
    });
    expect(badLease.status).toBe(409);
    expect(badLease.body).toMatchObject({ error: 'invalid_gemini_document_lease', executed: false });

    // Pre-dispatch 403 gemini_prime_tool_disabled (disable read/browse/metadata capability) -> executed: false
    await saveConfig({
      ...getConfig(),
      capabilities: { ...getConfig().capabilities, read: false, browse: false, metadata: false }
    });
    const disabledTool = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof,
      body: {
        callId: 'w5-pre-2',
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace-a/note.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(disabledTool.status).toBe(403);
    expect(disabledTool.body).toMatchObject({ error: 'gemini_prime_tool_disabled', executed: false });

    // Crash recovery: pre-seed an 'admitted' record on disk, restart bridge, replay -> 409 call_outcome_unknown WITHOUT executed: false
    await saveConfig({
      ...getConfig(),
      capabilities: { ...getConfig().capabilities, read: true, browse: true, metadata: true }
    });
    const crashCallId = 'w5-crash-admitted';
    const inputId2 = randomUUID();
    const key = createHash('sha256').update(`${conv}\0${crashCallId}`).digest('hex');
    const canonicalArgs = JSON.stringify({ paths: ['/workspace-a/note.txt'] });
    const canonicalSource = `{"browserId":${JSON.stringify(browserId)},"documentId":${JSON.stringify(ackSource.documentId)},"navigationEpoch":${ackSource.navigationEpoch},"tab":${ackSource.tab}}`;
    const fingerprint = createHash('sha256').update(
      `{"agentCommandId":${JSON.stringify(inputId2)},"args":${canonicalArgs},"conversationId":${JSON.stringify(conv)},"name":"read","provider":"gemini","source":${canonicalSource},"surface":"core"}`
    ).digest('hex');
    await shutdownBridge();
    resetBridgeForTests();
    await writeDurableNow('mcp-bridge-calls', {
      version: 1,
      calls: [{
        key,
        fingerprint,
        callId: crashCallId,
        requestId: `cosmcp_${key}`,
        state: 'admitted',
        conversationId: conv,
        sessionId: inputId
      }]
    });
    const newPort = await startBridge();
    baseUrl = `http://127.0.0.1:${newPort}`;
    const hello2 = await bridgeRequest('GET', '/hello', { auth: null });
    const paired2 = await bridgeRequest('POST', '/pair', { auth: null, body: { nonce: hello2.body.pairNonce } });
    bridgeToken = paired2.body.token;

    // Re-enroll & re-mint prime lease for same conversation on fresh bridge
    const profileDir = path.join(dir!, slotId, 'gemini-staging-chrome-profile');
    const proof2 = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath: profileDir,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId,
      bridgePort: newPort!,
      tier: 'pro',
      slotId,
      label: 'Pro Wave5'
    })!;
    await selectGeminiEnrollment(slotId);
    await enqueueInput({
      id: inputId2,
      sessionId: inputId,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Resume after crash',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    const owner2 = `${ackSource.tab}:${ackSource.documentId}:1`;
    await bridgeRequest('POST', '/input/claim', {
      browser: browserId,
      geminiProof: proof2,
      body: { id: inputId2, owner: owner2, conversationId: conv, requiresAuthorization: true, provider: 'gemini', source: ackSource }
    });
    await bridgeRequest('POST', '/input/claim', {
      browser: browserId,
      geminiProof: proof2,
      body: { id: inputId2, owner: owner2, conversationId: conv, authorize: true }
    });
    await bridgeRequest('POST', '/input/ack', {
      browser: browserId,
      geminiProof: proof2,
      body: { id: inputId2, owner: owner2, conversationId: conv, messageId: `u-${conv}-2`, provider: 'gemini', source: ackSource }
    });

    const crashReply = await bridgeRequest('POST', '/mcp-bridge/call', {
      browser: browserId,
      geminiProof: proof2,
      body: {
        callId: crashCallId,
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace-a/note.txt'] },
        agentCommandId: inputId2,
        provider: 'gemini',
        source: ackSource
      }
    });
    expect(crashReply.status).toBe(409);
    expect(crashReply.body.error).toBe('call_outcome_unknown');
    expect(crashReply.body.executed).toBeUndefined();
    expect(crashReply.body.completed).toBeUndefined();
  });

  it('content.js 3-way formatGeminiMcpFailure, omits Preserving prior completed results when outputs.length === 0, and emits not_executed_after_prior_failure with non-empty result', async () => {
    const CONV = '3344556677889900';
    let clock = 1_800_200_000_000;
    const block1 = '{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"patch-1"}}';
    const block2 = '{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"patch-2"}}';

    const fixture = startGeminiContentPage(
      `/app/${CONV}`,
      `
        <user-query><div class="query-text">Apply two patches</div></user-query>
        <model-response><message-content><div class="markdown">
          <code-block><div class="code-block-decoration"><span>JSON</span></div><pre><code>${block1}</code></pre></code-block>
          <code-block><div class="code-block-decoration"><span>JSON</span></div><pre><code>${block2}</code></pre></code-block>
        </div></message-content></model-response>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
        <button class="send-button" aria-label="Send"></button>
      `,
      {
        clock: () => clock,
        toolRows: [{ name: 'apply_patch', inputSchema: { type: 'object' } }],
        mcpReply: () => ({
          ok: false,
          status: 403,
          data: { error: 'gemini_prime_tool_disabled', executed: false }
        })
      }
    );
    try {
      await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
      const hook = fixture.hook();
      const doc = fixture.win.document;

      // 1. Direct 3-way formatGeminiMcpFailure checks
      const callMeta = { surface: 'core', name: 'apply_patch' };
      const fCompleted = hook.formatGeminiMcpFailureForTest('c-1', callMeta, {
        ok: false,
        status: 403,
        data: { error: 'gemini_prime_tool_disabled', completed: true }
      });
      expect(fCompleted.confirmedComplete).toBe(true);
      expect(fCompleted.confirmedNotExecuted).toBe(false);
      expect(fCompleted.outcome).toContain('completed');
      expect(fCompleted.outcome).toContain('Do not rerun');

      const fNotExecuted = hook.formatGeminiMcpFailureForTest('c-2', callMeta, {
        ok: false,
        status: 403,
        data: { error: 'gemini_prime_tool_disabled', executed: false }
      });
      expect(fNotExecuted.confirmedComplete).toBe(false);
      expect(fNotExecuted.confirmedNotExecuted).toBe(true);
      expect(fNotExecuted.outcome).toContain('was not executed');

      const fUnknown = hook.formatGeminiMcpFailureForTest('c-3', callMeta, {
        ok: false,
        status: 409,
        data: { error: 'call_outcome_unknown' }
      });
      expect(fUnknown.confirmedComplete).toBe(false);
      expect(fUnknown.confirmedNotExecuted).toBe(false);
      expect(fUnknown.outcome).toContain('outcome is unknown');

      // 2. Live dispatch: block #1 fails with executed:false (outputs.length === 0), block #2 is skipped
      let sentPayload = '';
      const editor = doc.querySelector('.ql-editor')!;
      const sendBtn = doc.querySelector('.send-button')!;
      sendBtn.addEventListener('click', () => {
        sentPayload = editor.textContent || '';
        const uq = doc.createElement('user-query');
        uq.innerHTML = `<div class="query-text">${sentPayload}</div>`;
        doc.querySelector('main')!.appendChild(uq);
        editor.textContent = '';
        editor.dispatchEvent(new fixture.win.InputEvent('input', { bubbles: true }));
      });

      hook.observe();
      const userId = fixture.win.CLF_DOM.messages().find((m: any) => m.role === 'user').id;
      expect(hook.armGeminiPrimeMcpTurnForTest(CONV, 'cmd-fail-3way', userId)).toBe(true);

      await hook.dispatchGeminiNativeMcpIfSettledForTest();
      clock += 1400;
      await hook.dispatchGeminiNativeMcpIfSettledForTest();

      await vi.waitFor(() => expect(sentPayload.length).toBeGreaterThan(0));
      // Only block #1 reached bridge; block #2 was skipped
      expect(fixture.bridgeCalls).toHaveLength(1);

      // chat_error MUST NOT say "Preserving prior completed results." because outputs.length was 0
      const chatErrors = fixture.events().filter((e: any) => e.kind === 'chat_error');
      expect(chatErrors).toHaveLength(1);
      expect(chatErrors[0].text).toContain('was not executed');
      expect(chatErrors[0].text).not.toContain('Preserving prior completed results.');

      // Parse emitted cos-mcp-result blocks: block #2 MUST carry not_executed_after_prior_failure with non-empty result
      const blocks = [...sentPayload.matchAll(/```cos-mcp-result\n([\s\S]*?)\n```/g)].map(m => JSON.parse(m[1]!));
      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toMatchObject({ ok: false, error: 'gemini_prime_tool_disabled' });
      expect(blocks[1]).toMatchObject({
        ok: false,
        surface: 'core',
        name: 'apply_patch',
        error: 'not_executed_after_prior_failure'
      });
      expect(typeof blocks[1].result).toBe('string');
      expect(blocks[1].result.trim().length).toBeGreaterThan(0);
    } finally {
      fixture.stop();
    }
  });
});

// ============================================================================
// 4. Live Bug #4 (64k raw diff leak & 2.05x token double-counting)
// ============================================================================
describe('Wave 5.4 — Live Bug #4: 64k truncated diff leak, 256k MAX_MESSAGE_TEXT, eventTokens & 12k recorder spill', () => {
  let dom: JSDOM | null = null;
  let dir: string | null = null;

  afterEach(async () => {
    dom?.window.close();
    dom = null;
    if (dir) {
      await teardownTempRuntime(dir);
      dir = null;
    }
  });

  it('stripDisplayedMcpToolBlocks handles 64k truncated apply_patch, unclosed streaming fences/objects, trailing prose, sibling blocks, and embedded }\\n\\nJSON\\n while preserving ordinary JSON/markdown', () => {
    // (a) Exact 64,000-char mid-JSON truncated apply_patch ending in "\n }\n \n "
    const prefix = 'JSON\n{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"*** Begin Patch\\n*** Update File: a.ts\\n';
    const tail = '\n }\n \n ';
    const filler = '+const line = 1;\\n'.repeat(Math.ceil((64_000 - prefix.length - tail.length) / 18));
    const truncated64k = (prefix + filler).slice(0, 64_000 - tail.length) + tail;
    expect(truncated64k.length).toBe(64_000);
    expect(stripDisplayedMcpToolBlocks(truncated64k)).toEqual({ text: '', stripped: true });
    expect(stripDisplayedMcpToolBlocks(`Applying patch now.\n\n${truncated64k}`)).toEqual({
      text: 'Applying patch now.',
      stripped: true
    });

    // (b) Unclosed streaming fenced ```json and unfenced streaming objects
    const unclosedFence = 'Reading config.\n\n```json\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["a.ts"';
    expect(stripDisplayedMcpToolBlocks(unclosedFence)).toEqual({ text: 'Reading config.', stripped: true });
    const unclosedUnfenced = 'Running tool.\n\nJSON\n{"cos_mcp":true,"surface":"core","name":"exec_command","arguments":{"cmd":"git status';
    expect(stripDisplayedMcpToolBlocks(unclosedUnfenced)).toEqual({ text: 'Running tool.', stripped: true });

    // (c) JSON\n{...} followed by trailing prose and single-newline sibling blocks
    const withTrailingProse =
      'JSON\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["a.ts"]}}\nTrailing note for user.';
    expect(stripDisplayedMcpToolBlocks(withTrailingProse)).toEqual({
      text: 'Trailing note for user.',
      stripped: true
    });
    const singleNewlineSiblings =
      'JSON\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["a.ts"]}}\n' +
      'JSON\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["b.ts"]}}';
    expect(stripDisplayedMcpToolBlocks(singleNewlineSiblings)).toEqual({ text: '', stripped: true });

    // (d) apply_patch string containing literal }\n\nJSON\n inside the patch body
    const escapedInsidePatch =
      'JSON\n' +
      JSON.stringify({
        cos_mcp: true,
        surface: 'core',
        name: 'apply_patch',
        arguments: { input: '*** Begin Patch\n*** Update File: demo.ts\n-}\n\nJSON\n+const ok = 1;\n*** End Patch' }
      });
    expect(stripDisplayedMcpToolBlocks(escapedInsidePatch)).toEqual({ text: '', stripped: true });

    const literalNewlinesInsideCosMcp =
      'cos-mcp\n{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"line1 }\n\nJSON\nline2"}}';
    expect(stripDisplayedMcpToolBlocks(literalNewlinesInsideCosMcp)).toEqual({ text: '', stripped: true });

    // (e) Ordinary non-MCP JSON and markdown examples stay completely untouched
    const ordinaryJson = 'Here is sample config:\n\n```json\n{"name":"gemforge","version":"2.1.54"}\n```\n\nDone.';
    expect(stripDisplayedMcpToolBlocks(ordinaryJson)).toEqual({ text: ordinaryJson, stripped: false });

    const markdownDoc = '````markdown\n```json\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{}}\n```\n````';
    expect(stripDisplayedMcpToolBlocks(markdownDoc)).toEqual({ text: markdownDoc, stripped: false });
  });

  it('extension/chatgpt-dom.js Gemini DOM preserves 100k messages and caps MAX_MESSAGE_TEXT at 256,000 (not 64,000)', () => {
    const body100k = 'A'.repeat(100_000);
    const body260k = 'B'.repeat(260_000);
    dom = new JSDOM(
      `<!doctype html><html><body><main>
        <user-query><div class="query-text">Show big output</div></user-query>
        <model-response id="r-100k"><message-content><div class="markdown"><p>${body100k}</p></div></message-content></model-response>
        <model-response id="r-260k"><message-content><div class="markdown"><p>${body260k}</p></div></message-content></model-response>
      </main></body></html>`,
      { url: 'https://gemini.google.com/app/4455667788990011', runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const win = dom.window as any;
    patchVisibleLayout(win);
    win.eval(chatgptDomSource);
    const messages = win.CLF_DOM.messages().filter((m: any) => m.role === 'assistant');
    expect(messages).toHaveLength(2);
    expect(messages[0].text.length).toBe(100_000);
    expect(messages[1].text.length).toBe(256_000);
  });

  it('eventTokens returns 0 for mcpResult/cos-mcp-result user_message and tool-only cos_mcp assistant_message, counts prose-only on mixed messages, and keeps tool_call > 0', () => {
    const mcpResultUserFlagged: SessionEvent = {
      seq: 1,
      time: 1000,
      source: 'extension',
      kind: 'user_message',
      mcpResult: true,
      message: stored('```cos-mcp-result\n{"callId":"c1","ok":true,"result":"' + 'x'.repeat(8000) + '"}\n```')
    };
    expect(eventTokens(mcpResultUserFlagged)).toBe(0);

    const mcpResultUserUnflagged: SessionEvent = {
      seq: 2,
      time: 1001,
      source: 'extension',
      kind: 'user_message',
      message: stored('```cos-mcp-result\n{"callId":"c1","ok":true,"result":"' + 'y'.repeat(8000) + '"}\n```')
    };
    expect(eventTokens(mcpResultUserUnflagged)).toBe(0);

    const toolOnlyAssistant: SessionEvent = {
      seq: 3,
      time: 1002,
      source: 'extension',
      kind: 'assistant_message',
      final: true,
      message: stored('JSON\n{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"' + 'z'.repeat(12000) + '"}}')
    };
    expect(eventTokens(toolOnlyAssistant)).toBe(0);

    const prosePart = 'Applying the surgical update now.';
    const mixedAssistant: SessionEvent = {
      seq: 4,
      time: 1003,
      source: 'extension',
      kind: 'assistant_message',
      final: true,
      message: stored(
        `${prosePart}\n\nJSON\n{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"${'z'.repeat(12000)}"}}`
      )
    };
    expect(eventTokens(mixedAssistant)).toBe(estimateTokens(prosePart));

    const toolCallEvent: SessionEvent = {
      seq: 5,
      time: 1004,
      source: 'mcp',
      kind: 'tool_call',
      call: {
        callId: 'c1',
        tool: 'apply_patch',
        outcome: 'ok',
        attribution: 'request_id',
        attributionMethod: 'request_id',
        conversationId: 'conv-1',
        requestId: 'req-1',
        durationMs: 12,
        summary: { kind: 'edit', title: 'Edited', tone: 'good' },
        args: stored('{"input":"' + 'a'.repeat(4000) + '"}'),
        result: stored('Applied patch cleanly.')
      }
    };
    expect(eventTokens(toolCallEvent)).toBeGreaterThan(0);
  });

  it('recorder.ts spills Gemini tool-request assistant_message at 12,000 chars while keeping ordinary 64k prose inline', async () => {
    dir = await initTempRuntime('gf-w5-bug4-spill-');
    const conv = '5566778899aabbcc';
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'Spill Test' });

    const bigToolReq =
      'JSON\n{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"' +
      'L'.repeat(63_800) +
      '"}}';
    const bigProse = 'P'.repeat(64_000);
    const t0 = Date.now();

    await recordChatObservations(
      conv,
      [
        {
          kind: 'assistant_message',
          messageId: 'a-tool-64k',
          turnId: 'turn-1',
          final: true,
          text: bigToolReq,
          time: t0
        },
        {
          kind: 'assistant_message',
          messageId: 'a-prose-64k',
          turnId: 'turn-2',
          final: true,
          text: bigProse,
          time: t0 + 100
        }
      ],
      null,
      'gemini'
    );
    await flushSessions();

    const events = await readEvents(session.id);
    const toolMsg = events.find(
      (e): e is Extract<SessionEvent, { kind: 'assistant_message' }> => e.kind === 'assistant_message' && e.messageId === 'a-tool-64k'
    );
    const proseMsg = events.find(
      (e): e is Extract<SessionEvent, { kind: 'assistant_message' }> => e.kind === 'assistant_message' && e.messageId === 'a-prose-64k'
    );
    expect(toolMsg).toBeTruthy();
    expect(toolMsg!.message.truncated).toBe(true);
    // 12,000-char cap plus brief truncation notice (far below 64,000 inline)
    expect(toolMsg!.message.text.length).toBeLessThanOrEqual(12_200);
    expect(toolMsg!.message.assetId).toBeTruthy();

    expect(proseMsg).toBeTruthy();
    expect(proseMsg!.message.truncated).toBe(false);
    expect(proseMsg!.message.text.length).toBe(64_000);

    // Check actual canonical shard size on disk: tool shard must be ~12 KB (well below 25 KB), prose shard ~64 KB
    const msgDir = path.join(dir, 'sessions', session.id, 'messages');
    const shards = await fs.readdir(msgDir);
    let toolShardBytes = 0;
    let proseShardBytes = 0;
    for (const file of shards) {
      const content = await fs.readFile(path.join(msgDir, file), 'utf8');
      if (content.includes('a-tool-64k')) toolShardBytes = Buffer.byteLength(content);
      if (content.includes('a-prose-64k')) proseShardBytes = Buffer.byteLength(content);
    }
    expect(toolShardBytes).toBeGreaterThan(0);
    expect(toolShardBytes).toBeLessThan(20_000);
    expect(proseShardBytes).toBeGreaterThan(60_000);
  });
});

// ============================================================================
// 5. Live Bugs #5 & #6 (ChatGPT SHELL_TURN Revival, worker-3 SPA loading, Goal Routing)
// ============================================================================
describe('Wave 5.5 — Live Bugs #5 & #6: SHELL_TURN, fiberHasReadTurns, stale revival settle, SPA loading & Goal Temporary Chat routing', () => {
  let dom: JSDOM | null = null;
  let dir: string | null = null;

  afterEach(async () => {
    dom?.window.close();
    dom = null;
    if (dir) {
      await shutdownBridge().catch(() => undefined);
      resetBridgeForTests();
      await teardownTempRuntime(dir);
      dir = null;
    }
  });

  it('fiber.js & chatgpt-dom.js match new SHELL_TURN containers, accept valid fallback-turn-0 with entries index proof, and still fail closed on Wave 3.2 cross-turn mismatch', async () => {
    const THREAD = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';
    const containers = [
      '<div data-app-shell-page-surface><article id="turn-0" data-turn-key="fallback-turn-0"><div data-message-author-role="user">Hi</div><div data-message-author-role="assistant"><div class="markdown"><p>Done</p></div></div></article></div>',
      '<div role="main"><article id="turn-0" data-turn-key="fallback-turn-0"><div data-message-author-role="user">Hi</div><div data-message-author-role="assistant"><div class="markdown"><p>Done</p></div></div></article></div>',
      '<div id="thread"><article id="turn-0" data-turn-key="fallback-turn-0"><div data-message-author-role="user">Hi</div><div data-message-author-role="assistant"><div class="markdown"><p>Done</p></div></div></article></div>'
    ];

    async function runFiberScan(bodyHtml: string, wireFiber: (doc: Document) => void) {
      dom?.window.close();
      dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
        url: `https://chatgpt.com/c/${THREAD}`,
        runScripts: 'outside-only',
        pretendToBeVisual: true
      });
      const win = dom.window as any;
      patchVisibleLayout(win);
      win.postMessage = (data: any) =>
        queueMicrotask(() =>
          win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: win.location.origin }))
        );
      wireFiber(win.document);
      win.eval(chatgptDomSource);
      win.eval(fiberSource);
      const domTurns = win.CLF_DOM.turns();
      const reply = await new Promise<any>((resolve, reject) => {
        const nonce = `w5-fiber-${Math.random()}`;
        const timer = setTimeout(() => reject(new Error('fiber scan timeout')), 3000);
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.source === 'clf-fiber-reply' && ev.data?.nonce === nonce) {
            clearTimeout(timer);
            win.removeEventListener('message', onMsg);
            resolve(ev.data);
          }
        };
        win.addEventListener('message', onMsg);
        win.postMessage({ source: 'clf-fiber-ask', nonce }, win.location.origin);
      });
      return { domTurns, reply };
    }

    const validEntry = {
      id: 'real-turn-uuid-0',
      turnKey: 'real-turn-uuid-0',
      turn: {
        id: 'real-turn-uuid-0',
        status: 'complete',
        items: [
          { type: 'user-message', messageId: 'u-w5-0', message: 'Worker prompt' },
          { type: 'assistant-message', messageId: 'a-w5-0', phase: 'final_answer', completed: true, content: 'Worker answer' }
        ]
      }
    };

    // 1. All three SHELL_TURN containers match & accept valid fallback-turn-0 with matching entries index
    for (const html of containers) {
      const { domTurns, reply } = await runFiberScan(html, (doc) => {
        const turnEl = doc.getElementById('turn-0') as any;
        const parentFiber = { memoizedProps: { entries: [validEntry] }, return: null };
        const entryFiber = { memoizedProps: { entry: validEntry }, return: parentFiber };
        turnEl.__reactFiber$w5 = { memoizedProps: {}, return: entryFiber };
      });
      expect(domTurns.length).toBeGreaterThanOrEqual(1);
      expect(reply.turns).toHaveLength(1);
      expect(reply.turns[0].messages.map((m: any) => m.messageId)).toEqual(['u-w5-0', 'a-w5-0']);
    }

    // 2. Wave 3.2 cross-turn index mismatch: fallback-turn-1 pointing at entries[0] MUST fail closed!
    const mismatchIndex = await runFiberScan(
      '<div data-app-shell-page-surface><article id="turn-wrong" data-turn-key="fallback-turn-1"><div data-message-author-role="assistant"><div class="markdown"><p>Stale</p></div></div></article></div>',
      (doc) => {
        const turnEl = doc.getElementById('turn-wrong') as any;
        const parentFiber = { memoizedProps: { entries: [validEntry] }, return: null };
        const entryFiber = { memoizedProps: { entry: validEntry }, return: parentFiber };
        turnEl.__reactFiber$w5 = { memoizedProps: {}, return: entryFiber };
      }
    );
    expect(mismatchIndex.reply.turns).toHaveLength(0);

    // 3. Wave 3.2 explicit cross-turn key mismatch: data-turn-key="other-turn-uuid" vs entry.id="real-turn-uuid-0" MUST fail closed!
    const mismatchExplicit = await runFiberScan(
      '<div data-app-shell-page-surface><article id="turn-explicit" data-turn-key="other-turn-uuid"><div data-message-author-role="assistant"><div class="markdown"><p>Wrong</p></div></div></article></div>',
      (doc) => {
        const turnEl = doc.getElementById('turn-explicit') as any;
        const parentFiber = { memoizedProps: { entries: [validEntry] }, return: null };
        const entryFiber = { memoizedProps: { entry: validEntry }, return: parentFiber };
        turnEl.__reactFiber$w5 = { memoizedProps: {}, return: entryFiber };
      }
    );
    expect(mismatchExplicit.reply.turns).toHaveLength(0);

    // 4. fallback-turn-0 whose ancestor entry belongs to a sibling turn's explicit key MUST fail closed!
    const siblingConflict = await runFiberScan(
      `<div data-app-shell-page-surface>
        <article id="turn-sibling" data-turn-key="real-turn-uuid-0"><div data-message-author-role="user">Owned</div></article>
        <article id="turn-fb" data-turn-key="fallback-turn-0"><div data-message-author-role="assistant">Borrowed</div></article>
      </div>`,
      (doc) => {
        const parentFiber = { memoizedProps: { entries: [validEntry] }, return: null };
        const entryFiber = { memoizedProps: { entry: validEntry }, return: parentFiber };
        (doc.getElementById('turn-sibling') as any).__reactFiber$w5 = { memoizedProps: {}, return: entryFiber };
        (doc.getElementById('turn-fb') as any).__reactFiber$w5 = { memoizedProps: {}, return: entryFiber };
      }
    );
    expect(siblingConflict.reply.turns).toHaveLength(1);
    expect(siblingConflict.reply.turns[0].turnId).toBe('real-turn-uuid-0');
  });

  it('content.js keeps fiberHasReadTurns=false on empty turns:[], settles stale generating for waiting revival, accepts >10s (<=45s) SENT_REQUEST_MS, and fails fast on pre-route CLF_DOM.errors()', async () => {
    const THREAD = 'bbbbbbbb-2222-4333-8444-cccccccccccc';
    const fiberVer = Number(/const FIBER_VERSION = (\d+);/.exec(contentSource)?.[1] ?? '1');

    // Part A: fiberHasReadTurns stays false on empty turns: [] -> DOM non-Pro turn-end fallback still completes turn!
    let clockA = 1_800_300_000_000;
    dom = new JSDOM(
      `<!doctype html><html><body>
        <header><button data-testid="model-switcher-dropdown-button">ChatGPT 6 Thinking</button></header>
        <main><div id="thread">
          <article data-testid="conversation-turn-0" data-turn-key="tk-0">
            <div data-message-author-role="user" data-message-id="u-0"><div class="whitespace-pre-wrap">Prompt</div></div>
          </article>
          <article data-testid="conversation-turn-1" data-turn-key="tk-1">
            <div data-message-author-role="assistant" data-message-id="a-1"><div class="markdown"><p>Working answer</p></div></div>
          </article>
        </div></main>
        <form>
          <div id="prompt-textarea" contenteditable="true"></div>
        </form>
      </body></html>`,
      { url: `https://chatgpt.com/c/${THREAD}`, runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const winA = dom.window as any;
    patchVisibleLayout(winA);
    winA.Date.now = () => clockA;
    winA.postMessage = (data: any) => {
      if (data?.source === 'clf-fiber-ask') {
        // Reply with scanOk: true, turns: [] (empty!)
        queueMicrotask(() =>
          winA.dispatchEvent(new winA.MessageEvent('message', {
            data: { source: 'clf-fiber-reply', nonce: data.nonce, v: fiberVer, scanToken: data.nonce, scanOk: true, conversationId: THREAD, turns: [], rows: [] },
            source: winA,
            origin: winA.location.origin
          }))
        );
      }
    };
    const sentA: any[] = [];
    let hookA: any = null;
    winA.CLF_TEST_HOOK = (api: any) => { hookA = api; };
    winA.setInterval = () => 0;
    winA.chrome = {
      runtime: {
        id: 'w5-gpt-a',
        sendMessage: async (msg: any) => {
          sentA.push(msg);
          if (msg.type === 'status') return { connected: true, paired: true, pending: 0 };
          if (msg.type === 'activity') {
            return {
              ok: true,
              data: {
                sessionId: 'sess-w5-a',
                next: 2,
                reset: false,
                entries: [],
                stream: [],
                job: null,
                userAnchors: [{ seq: 1, time: clockA - 5000, messageId: 'u-0' }]
              }
            };
          }
          return { ok: true, pending: 0, durable: true };
        },
        onMessage: { addListener() {}, removeListener() {} }
      },
      storage: { onChanged: { addListener() {}, removeListener() {} } }
    };
    winA.eval(chatgptDomSource);
    winA.CLF_DOM.visibleModelSelection = () => ({ model: 'gpt-6-thinking', reasoningEffort: 'high' });
    winA.eval(contentSource);
    await vi.waitFor(() => expect(hookA).toBeTruthy());

    // Pull durable anchors (u-0) + idle baseline; then fresh user message u-2 opens a witnessed generation!
    await hookA.pullActivity();
    hookA.observe();
    await new Promise(r => setTimeout(r, 15));
    const userTurnA = winA.document.createElement('article');
    userTurnA.setAttribute('data-testid', 'conversation-turn-2');
    userTurnA.setAttribute('data-turn-key', 'tk-u2');
    userTurnA.innerHTML = '<div data-message-author-role="user" data-message-id="u-2"><div class="whitespace-pre-wrap">Next question</div></div>';
    winA.document.getElementById('thread')!.appendChild(userTurnA);
    const stopBtnA = winA.document.createElement('button');
    stopBtnA.setAttribute('data-testid', 'stop-button');
    stopBtnA.setAttribute('aria-label', 'Stop');
    winA.document.querySelector('form')!.appendChild(stopBtnA);
    hookA.observe();
    await new Promise(r => setTimeout(r, 15));
    // Mount fresh assistant turn for this witnessed generation, then remove stop button while Fiber still reports turns: []
    const newTurnA = winA.document.createElement('article');
    newTurnA.setAttribute('data-testid', 'conversation-turn-3');
    newTurnA.setAttribute('data-turn-key', 'tk-a2');
    newTurnA.innerHTML = '<div data-message-author-role="assistant" data-message-id="a-2"><div class="markdown"><p>Fresh non-Pro answer</p></div></div>';
    winA.document.getElementById('thread')!.appendChild(newTurnA);
    stopBtnA.remove();
    hookA.observe(); // starts quietSince
    clockA += 20_000; // past TURN_SETTLE_MS
    hookA.observe();
    await hookA.flush();
    await new Promise(r => setTimeout(r, 15));

    const eventsA = sentA.filter(m => m.type === 'events').flatMap(m => m.entries.map((e: any) => e.event));
    expect(eventsA.some((e: any) => e.kind === 'turn_start')).toBe(true);
    expect(eventsA.some((e: any) => e.kind === 'turn_end' && e.outcome === 'completed')).toBe(true);
    winA.__CLF_CONTENT_RECORDER__?.stop();
    dom.window.close();
    dom = null;

    // Part B: Stale generating settles cleanly after TURN_SETTLE_MS when a worker revival is waiting
    let clockB = 1_800_400_000_000;
    dom = new JSDOM(
      `<!doctype html><html><body>
        <main><div id="thread">
          <article data-testid="conversation-turn-0" data-turn-key="tk-0">
            <div data-message-author-role="user" data-message-id="u-0"><div class="whitespace-pre-wrap">Worker task</div></div>
          </article>
          <article data-testid="conversation-turn-1" data-turn-key="tk-1">
            <div data-message-author-role="assistant" data-message-id="a-1"><div class="markdown"><p>Pro reply</p></div></div>
          </article>
        </div></main>
        <form>
          <div id="prompt-textarea" contenteditable="true"></div>
        </form>
      </body></html>`,
      { url: `https://chatgpt.com/c/${THREAD}`, runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const winB = dom.window as any;
    patchVisibleLayout(winB);
    winB.Date.now = () => clockB;
    winB.postMessage = (data: any) => {
      if (data?.source === 'clf-fiber-ask') {
        // Fiber reads a turn with non-final assistant message so turnEndResult returns 'unknown'
        queueMicrotask(() =>
          winB.dispatchEvent(new winB.MessageEvent('message', {
            data: {
              source: 'clf-fiber-reply',
              nonce: data.nonce,
              v: fiberVer,
              scanToken: data.nonce,
              scanOk: true,
              conversationId: THREAD,
              turns: [{
                index: 0,
                turnId: 'tk-a2',
                conversationId: THREAD,
                activities: [],
                calls: [],
                messages: [{ messageId: 'a-2', rawMessageId: 'a-2', stable: false, rawText: 'Pro reply' }]
              }],
              rows: []
            },
            source: winB,
            origin: winB.location.origin
          }))
        );
      }
    };
    const sentB: any[] = [];
    let hookB: any = null;
    let runtimeB: any = null;
    let redeemed = 0;
    winB.CLF_TEST_HOOK = (api: any) => { hookB = api; };
    winB.setInterval = () => 0;
    winB.chrome = {
      runtime: {
        id: 'w5-gpt-b',
        sendMessage: async (msg: any) => {
          sentB.push(msg);
          if (msg.type === 'status') return { connected: true, paired: true, pending: 0 };
          if (msg.type === 'activity') {
            return {
              ok: true,
              data: {
                sessionId: 'sess-w5-b',
                next: 2,
                reset: false,
                entries: [],
                stream: [],
                job: null,
                userAnchors: [{ seq: 1, time: clockB - 5000, messageId: 'u-0' }]
              }
            };
          }
          if (msg.type === 'defer_revival') return { ok: true, deferred: true };
          if (msg.type === 'redeem') {
            redeemed += 1;
            return { ok: false, error: 'stop-after-settle-proof' };
          }
          return { ok: true, pending: 0, durable: true };
        },
        onMessage: { addListener(fn: any) { runtimeB = fn; }, removeListener() {} }
      },
      storage: { onChanged: { addListener() {}, removeListener() {} } }
    };
    winB.eval(chatgptDomSource);
    winB.CLF_DOM.visibleModelSelection = () => ({ model: 'gpt-6-pro', reasoningEffort: 'pro' });
    winB.eval(contentSource);
    await vi.waitFor(() => expect(hookB).toBeTruthy());

    // Pull durable anchors (u-0) + open a real Pro generation via new user message u-2 + stop button, then stop button disappears -> stays stuck in 'unknown'
    await hookB.pullActivity();
    hookB.observe();
    await new Promise(r => setTimeout(r, 15));
    const userTurnB = winB.document.createElement('article');
    userTurnB.setAttribute('data-testid', 'conversation-turn-2');
    userTurnB.setAttribute('data-turn-key', 'tk-u2');
    userTurnB.innerHTML = '<div data-message-author-role="user" data-message-id="u-2"><div class="whitespace-pre-wrap">Worker follow-up</div></div>';
    winB.document.getElementById('thread')!.appendChild(userTurnB);
    const stopBtnB = winB.document.createElement('button');
    stopBtnB.setAttribute('data-testid', 'stop-button');
    stopBtnB.setAttribute('aria-label', 'Stop');
    winB.document.querySelector('form')!.appendChild(stopBtnB);
    hookB.observe();
    await new Promise(r => setTimeout(r, 15));
    const ansTurnB = winB.document.createElement('article');
    ansTurnB.setAttribute('data-testid', 'conversation-turn-3');
    ansTurnB.setAttribute('data-turn-key', 'tk-a2');
    ansTurnB.innerHTML = '<div data-message-author-role="assistant" data-message-id="a-2"><div class="markdown"><p>Pro reply</p></div></div>';
    winB.document.getElementById('thread')!.appendChild(ansTurnB);
    stopBtnB.remove();
    hookB.observe();
    clockB += 20_000;
    hookB.observe();
    await hookB.flush();
    await new Promise(r => setTimeout(r, 15));
    const eventsBeforeRevival = sentB.filter(m => m.type === 'events').flatMap(m => m.entries.map((e: any) => e.event));
    expect(eventsBeforeRevival.some((e: any) => e.kind === 'turn_start')).toBe(true);
    expect(eventsBeforeRevival.some((e: any) => e.kind === 'turn_end')).toBe(false);

    // Queue a waiting worker revival -> WITHOUT broker-proven workerTurnFinished, an unfinished Pro turn
    // MUST NOT fabricate outcome: 'completed' or prematurely redeem (preserves 'unknown').
    runtimeB({ type: 'clf-run-command', id: 'rev-w5-1', conversationId: THREAD }, {}, () => undefined);
    await vi.waitFor(() => expect(sentB.some(m => m.type === 'defer_revival' && m.id === 'rev-w5-1')).toBe(true), { timeout: 2000 });
    clockB += 10_000;
    hookB.observe();
    await hookB.flush();
    await new Promise(r => setTimeout(r, 50));
    expect(redeemed).toBe(0);
    const eventsAfterRevival = sentB.filter(m => m.type === 'events').flatMap(m => m.entries.map((e: any) => e.event));
    expect(eventsAfterRevival.some((e: any) => e.kind === 'turn_end' && e.outcome === 'completed')).toBe(false);
    expect(eventsAfterRevival.some((e: any) => e.kind === 'turn_end')).toBe(false);
    winB.__CLF_CONTENT_RECORDER__?.stop();
    dom.window.close();
    dom = null;

    // Part C: SENT_REQUEST_MS accepts > 10s (<= 45s) Sentinel latency & pre-route CLF_DOM.errors() fails fast during bootstrapConversation
    let clockC = 1_800_500_000_000;
    dom = new JSDOM(
      `<!doctype html><html><body>
        <main></main>
        <form>
          <div id="prompt-textarea" contenteditable="true"></div>
          <button data-testid="send-button" aria-label="Send"></button>
        </form>
      </body></html>`,
      { url: 'https://chatgpt.com/?clf=cmd-sentinel-25s', runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const winC = dom.window as any;
    patchVisibleLayout(winC);
    winC.document.execCommand = (cmd: string, _ui: boolean, val: string) => {
      if (cmd !== 'insertHTML') return false;
      const box = winC.document.getElementById('prompt-textarea');
      if (!box) return false;
      box.innerHTML = val;
      box.dispatchEvent(new winC.Event('input', { bubbles: true }));
      return true;
    };
    winC.Date.now = () => clockC;
    winC.setInterval = () => 0;
    const sentC: any[] = [];
    const SENTINEL_MSG_ID = '11111111-2222-4333-8444-555555555555';
    const NEW_CONV = 'cccccccc-3333-4444-8555-dddddddddddd';
    winC.chrome = {
      runtime: {
        id: 'w5-gpt-c',
        sendMessage: async (msg: any) => {
          sentC.push(msg);
          if (msg.type === 'status') return { connected: true, paired: true, pending: 0 };
          if (msg.type === 'redeem') {
            return {
              ok: true,
              command: {
                id: msg.id,
                type: 'worker',
                provider: 'chatgpt',
                agent: 'worker-1',
                text: 'Worker delayed sentinel task',
                expiresAt: clockC + 120_000
              }
            };
          }
          if (msg.type === 'command_step') return { ok: true, authorized: true };
          return { ok: true, pending: 0, durable: true };
        },
        onMessage: { addListener() {}, removeListener() {} }
      },
      storage: { onChanged: { addListener() {}, removeListener() {} } }
    };
    winC.eval(chatgptDomSource);
    winC.CLF_DOM.errors = () => [];
    let sentinelAt25s: any = null;
    let sentinelPast45s: any = 'not-checked';
    winC.CLF_DOM.send = async (opts: any) => {
      if (opts?.beforeSend && !(await opts.beforeSend())) return false;
      const clickedAt = clockC;
      opts?.onSendClick?.(clickedAt);
      // Simulate 25s Sentinel pre-send latency (> old 10s cap, <= new 45s cap) before route & cos-send-request arrive
      clockC += 25_000;
      winC.dispatchEvent(new winC.MessageEvent('message', {
        data: { type: 'cos-send-request', messageIds: [SENTINEL_MSG_ID] },
        source: winC,
        origin: winC.location.origin
      }));
      sentinelAt25s = opts?.sentRequest?.(clickedAt) ?? null;
      sentinelPast45s = opts?.sentRequest?.(clickedAt - 25_000) ?? null;
      winC.history.replaceState({}, '', `/c/${NEW_CONV}`);
      return true;
    };
    winC.eval(contentSource);

    // 1. 25s pre-send Sentinel latency succeeds via sentRequestSince fallback and ACKs status:'sent'
    await vi.waitFor(
      () => expect(sentC.some(m => m.type === 'ack' && m.id === 'cmd-sentinel-25s' && m.status === 'sent')).toBe(true),
      { timeout: 3000 }
    );
    expect(sentinelAt25s).toEqual({ id: SENTINEL_MSG_ID });
    expect(sentinelPast45s).toBeNull();
    expect(sentC.find(m => m.type === 'ack' && m.id === 'cmd-sentinel-25s')?.conversationId).toBe(NEW_CONV);
    winC.__CLF_CONTENT_RECORDER__?.stop();
    dom.window.close();
    dom = null;

    // 2. Pre-route CLF_DOM.errors() fails fast during bootstrapConversation
    let clockD = 1_800_600_000_000;
    dom = new JSDOM(
      `<!doctype html><html><body>
        <main></main>
        <form>
          <div id="prompt-textarea" contenteditable="true"></div>
          <button data-testid="send-button" aria-label="Send"></button>
        </form>
      </body></html>`,
      { url: 'https://chatgpt.com/?clf=cmd-preroute-err', runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const winD = dom.window as any;
    patchVisibleLayout(winD);
    winD.document.execCommand = (cmd: string, _ui: boolean, val: string) => {
      if (cmd !== 'insertHTML') return false;
      const box = winD.document.getElementById('prompt-textarea');
      if (!box) return false;
      box.innerHTML = val;
      box.dispatchEvent(new winD.Event('input', { bubbles: true }));
      return true;
    };
    winD.Date.now = () => clockD;
    winD.setInterval = () => 0;
    const sentD: any[] = [];
    winD.chrome = {
      runtime: {
        id: 'w5-gpt-d',
        sendMessage: async (msg: any) => {
          sentD.push(msg);
          if (msg.type === 'status') return { connected: true, paired: true, pending: 0 };
          if (msg.type === 'redeem') {
            return {
              ok: true,
              command: {
                id: msg.id,
                type: 'worker',
                provider: 'chatgpt',
                agent: 'worker-2',
                text: 'Worker pre-route error task',
                expiresAt: clockD + 120_000
              }
            };
          }
          if (msg.type === 'command_step') return { ok: true, authorized: true };
          return { ok: true, pending: 0, durable: true };
        },
        onMessage: { addListener() {}, removeListener() {} }
      },
      storage: { onChanged: { addListener() {}, removeListener() {} } }
    };
    winD.eval(chatgptDomSource);
    let preRouteErrors: any[] = [];
    winD.CLF_DOM.errors = () => preRouteErrors;
    winD.CLF_DOM.send = async (opts: any) => {
      if (opts?.beforeSend && !(await opts.beforeSend())) return false;
      opts?.onSendClick?.(clockD);
      const errNode = winD.document.createElement('div');
      errNode.textContent = 'Rate limit reached before route';
      winD.document.querySelector('main')!.appendChild(errNode);
      preRouteErrors = [{ node: errNode, text: 'Rate limit reached before route', blocking: true }];
      return true;
    };
    const startedAt = Date.now();
    winD.eval(contentSource);

    await vi.waitFor(
      () => expect(sentD.some(m => m.type === 'ack' && m.id === 'cmd-preroute-err' && m.status === 'failed')).toBe(true),
      { timeout: 3000 }
    );
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(sentD.find(m => m.type === 'ack' && m.id === 'cmd-preroute-err')?.error).toContain('Rate limit reached before route');
    winD.__CLF_CONTENT_RECORDER__?.stop();
  });

  it('background.js preserves sameDocument on ChatGPT SPA status-only loading without markTerminal, and recoverDeferredRevivals uncollapses & re-arms keep-awake on frozen grouped worker tab', async () => {
    // Part A: chrome.tabs.onUpdated status-only 'loading' on ChatGPT URL
    const onUpdatedCode = sliceSource(
      backgroundSource,
      'chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => {',
      '\n// -------------------------------------------------------------------- recovery'
    );
    let onUpdatedListener: ((id: number, changeInfo: any, tab: any) => void) | null = null;
    const markTerminalCalls: number[] = [];
    const tabReplies: Array<{ tabId: number; msg: any; opts: any }> = [];
    const executeScriptCalls: any[] = [];
    let scriptResultUrl = 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    let scriptDocId = 'doc-worker-3';

    const ctxA = vm.createContext({
      Promise, Set, Map, Array, Object, Number, String, Boolean, JSON, Date, RegExp, Math,
      tabDocuments: { '7': 'doc-worker-3' },
      tabEpochs: { '7': 1 },
      tabConversations: { '7': 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
      terminalDocuments: {},
      inputOpenings: {},
      discardProtectedTabs: {},
      CHATGPT_TAB_URLS: ['https://chatgpt.com/*'],
      GEMINI_TAB_URLS: ['https://gemini.google.com/*'],
      isSupportedChatUrl: (u: unknown) => typeof u === 'string' && /^https:\/\/(chatgpt\.com|gemini\.google\.com)\//.test(u),
      isNewChatUrl: (u: unknown) => typeof u === 'string' && /^https:\/\/(chatgpt\.com\/?|gemini\.google\.com\/app\/?)$/.test(u),
      conversationFromUrl: (u: unknown) => (typeof u === 'string' ? (/\/c\/([a-z0-9-]+)/i.exec(u)?.[1] ?? null) : null),
      carryFreshReloadProvisional: async () => undefined,
      spendTabReuse: () => false,
      cleanConversationId: (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : null),
      conversationForTab: (tab: any) => (/\/c\/([a-z0-9-]+)/i.exec(tab?.url || '')?.[1] ?? null),
      ownsDocument: ({ tab, documentId }: any) => tab === 7 && documentId === 'doc-worker-3',
      browserReply: (fn: () => Promise<any>) => fn(),
      tabReply: async (tabId: number, msg: any, opts: any) => {
        tabReplies.push({ tabId, msg, opts });
        return { ok: true };
      },
      activeTabs: { owns: () => false, navigation: async () => undefined },
      renderingLeases: (fn: () => Promise<any>) => fn(),
      maintain: async () => undefined,
      load: async () => undefined,
      serializeTab: (_id: number, fn: () => Promise<any>) => fn(),
      clearDeferredRevivalOffersForTab: () => undefined,
      markTerminal: async (id: number) => {
        markTerminalCalls.push(id);
      },
      releaseTab: async () => undefined,
      chrome: {
        tabs: {
          onUpdated: { addListener: (fn: any) => { onUpdatedListener = fn; } },
          get: async () => ({ id: 7, status: 'loading', url: scriptResultUrl }),
          query: async () => []
        },
        scripting: {
          executeScript: async (opts: any) => {
            executeScriptCalls.push(opts);
            return [{ frameId: 0, documentId: scriptDocId, result: scriptResultUrl }];
          }
        },
        storage: { session: { get: async () => ({}) } }
      }
    });
    vm.runInContext(onUpdatedCode, ctxA);
    expect(onUpdatedListener).toBeTypeOf('function');

    // Status-only 'loading' (no changeInfo.url) on ChatGPT worker tab -> proves sameDocument, notifies clf-route-changed, NEVER calls markTerminal(7)
    onUpdatedListener!(7, { status: 'loading' }, { id: 7, url: scriptResultUrl });
    await new Promise(r => setTimeout(r, 25));
    expect(executeScriptCalls).toHaveLength(1);
    expect(tabReplies.some(r => r.tabId === 7 && r.msg?.type === 'clf-route-changed')).toBe(true);
    expect(markTerminalCalls).toEqual([]);

    // Contrast: cross-document reload (executeScript returns mismatched docId) DOES call markTerminal(7)
    scriptDocId = 'doc-replacement-new';
    onUpdatedListener!(7, { status: 'loading' }, { id: 7, url: scriptResultUrl });
    await new Promise(r => setTimeout(r, 25));
    expect(markTerminalCalls).toEqual([7]);

    // Part B: recoverDeferredRevivals uncollapses group & re-arms keep-awake on frozen grouped worker tab
    const recoverCode = sliceSource(
      backgroundSource,
      'function recoverDeferredRevivals() {',
      '\n// A chat tab that loaded while offline'
    );
    const groupUpdates: Array<{ groupId: number; props: any }> = [];
    const syncKeepAwakeCalls: Array<{ tabs: any[]; everyTab: boolean }> = [];
    const offeredRevivals: Array<{ entry: any; tab: any }> = [];
    const WORKER_CONV = 'eeeeeeee-4444-4555-8666-ffffffffffff';
    const frozenTab = {
      id: 9,
      url: `https://chatgpt.com/c/${WORKER_CONV}`,
      frozen: true,
      discarded: false,
      groupId: 42
    };
    let tabFrozenNow = true;

    const ctxB = vm.createContext({
      Promise, Set, Map, Array, Object, Number, String, Boolean, JSON, Date, RegExp, Math,
      PORTS: [28765],
      dedicatedGeminiProfile: false,
      isDedicatedGeminiCompanion: () => false,
      commandAckOutbox: [],
      deferredRevivalId: (v: unknown) => (typeof v === 'string' && v ? v : null),
      cleanConversationId: (v: unknown) => (typeof v === 'string' && v ? v.trim().toLowerCase() : null),
      deferredRecoveryWork: null,
      deferredRevivals: [{ id: 'rev-frozen-1', conversationId: WORKER_CONV, expiresAt: Date.now() + 60_000, openingSpent: false }],
      geminiMainGrant: null,
      geminiOwnedWindowId: null,
      groupOpenedForWake: null,
      CHAT_TAB_URLS: ['https://chatgpt.com/*'],
      load: async () => undefined,
      serializeLive: (fn: () => Promise<any>) => fn(),
      persistLive: async () => undefined,
      reconcileDeferredRevivalsWithApp: async () => new Set(['rev-frozen-1']),
      isMainGeminiRevival: () => false,
      verifiedGeminiOwnedWindow: async () => null,
      restoreMinimizedGeminiOwnedWindow: async () => null,
      mainGeminiGrantPresent: () => false,
      geminiWindowReady: () => false,
      conversationForTab: (t: any) => (/\/c\/([a-z0-9-]+)/i.exec(t?.url || '')?.[1] ?? null),
      groupsAvailable: () => true,
      syncKeepAwake: async (tabs: any[], everyTab: boolean) => {
        syncKeepAwakeCalls.push({ tabs: tabs.map(t => ({ ...t })), everyTab });
      },
      restoreChatgptTab: async () => true,
      offerDeferredRevivalToTab: (entry: any, tab: any) => {
        offeredRevivals.push({ entry, tab: { ...tab } });
      },
      deferredRevivalUrl: () => `https://chatgpt.com/c/${WORKER_CONV}`,
      serializeMainGeminiPlacement: (fn: () => Promise<any>) => fn(),
      chrome: {
        tabs: {
          query: async () => [frozenTab],
          get: async (id: number) => ({ ...frozenTab, id, frozen: tabFrozenNow }),
          reload: async () => undefined
        },
        tabGroups: {
          update: async (groupId: number, props: any) => {
            groupUpdates.push({ groupId, props });
            if (props.collapsed === false) tabFrozenNow = false;
          }
        }
      }
    });
    vm.runInContext(recoverCode, ctxB);
    await ctxB.recoverDeferredRevivals();

    expect(groupUpdates).toEqual([{ groupId: 42, props: { collapsed: false } }]);
    expect(syncKeepAwakeCalls.length).toBeGreaterThanOrEqual(2);
    expect(syncKeepAwakeCalls.at(-1)?.tabs[0]?.frozen).toBe(false);
    expect(offeredRevivals).toHaveLength(1);
    expect(offeredRevivals[0]?.tab.id).toBe(9);
  });

  it('input.ts + goal.ts + ipc.ts route temporary-planner decisions from Gemini Prime to gemini by default (goalTemporaryProvider: prime) and to chatgpt when ui.goalTemporaryProvider is chatgpt', async () => {
    dir = await initTempRuntime('gf-w5-bug6-goal-');
    await saveConfig({
      ...getConfig(),
      goal: {
        ...getConfig().goal,
        enabled: true,
        backend: 'chatgpt'
      }
    });
    registerIpc(() => ({ isDestroyed: () => false, webContents: { send: vi.fn() } }) as never, () => undefined);
    await startBridge();

    const geminiConv = '66778899aabbccdd';
    const geminiPrime = await createSession({
      conversationId: geminiConv,
      provider: 'gemini',
      title: 'Gemini Prime Goal Source'
    });

    // 1. Default goalTemporaryProvider: 'prime' -> Gemini Prime routes direct requestBrowserDecision to 'gemini'
    expect(getConfig().ui.goalTemporaryProvider).toBe('prime');
    wakeBrowserMocks.urls.length = 0;
    const ctrl1 = new AbortController();
    const pending1 = requestBrowserDecision('Direct planner prompt (prime default)', ctrl1.signal, {
      sourceSessionId: geminiPrime.id,
      conversationId: null,
      lifetime: 'temporary-planner'
    });
    await vi.waitFor(() => expect(wakeBrowserMocks.urls.length).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    const rows1 = await listInputs();
    const decisionRow1 = rows1.find(r => r.purpose === 'decision' && r.decisionSourceSessionId === geminiPrime.id);
    expect(decisionRow1).toBeTruthy();
    expect(decisionRow1!.provider).toBe('gemini');
    expect(wakeBrowserMocks.urls[0]).toContain('https://gemini.google.com/app?temporary-chat=true&cos-input=');
    expect(wakeBrowserMocks.urls[0]).not.toContain('chatgpt.com');
    ctrl1.abort();
    await expect(pending1).rejects.toThrow();

    // 2. Default goalTemporaryProvider: 'prime' -> goal.ts draftFastFollowup from Gemini Prime routes to 'gemini'
    wakeBrowserMocks.urls.length = 0;
    const ctrl2 = new AbortController();
    const pending2 = draftFastFollowup(
      geminiPrime.id,
      ctrl2.signal,
      [
        { role: 'user', content: 'Implement feature end-to-end' },
        { role: 'assistant', content: 'Finished step 1, checking next step.' }
      ],
      undefined,
      'goal'
    );
    await vi.waitFor(() => expect(wakeBrowserMocks.urls.length).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    const rows2 = await listInputs();
    const primeDecisionRows = rows2.filter(r => r.purpose === 'decision' && r.decisionSourceSessionId === geminiPrime.id);
    expect(primeDecisionRows.length).toBeGreaterThanOrEqual(2);
    for (const row of primeDecisionRows) {
      expect(row.provider).toBe('gemini');
    }
    expect(wakeBrowserMocks.urls[0]).toContain('https://gemini.google.com/app?temporary-chat=true&cos-input=');
    ctrl2.abort();
    await expect(pending2).rejects.toThrow();

    // 3. Explicit ui.goalTemporaryProvider: 'chatgpt' -> still routes Gemini Prime temporary-planner decisions to 'chatgpt'
    await saveConfig({
      ...getConfig(),
      ui: {
        ...getConfig().ui,
        goalTemporaryProvider: 'chatgpt'
      }
    });
    wakeBrowserMocks.urls.length = 0;
    const ctrl3 = new AbortController();
    const pending3 = requestBrowserDecision('Direct planner prompt (chatgpt override)', ctrl3.signal, {
      sourceSessionId: geminiPrime.id,
      conversationId: null,
      lifetime: 'temporary-planner'
    });
    await vi.waitFor(() => expect(wakeBrowserMocks.urls.length).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    const rows3 = await listInputs();
    const chatgptDirectRow = rows3.find(
      r => r.purpose === 'decision' && r.decisionSourceSessionId === geminiPrime.id && r.provider === 'chatgpt'
    );
    expect(chatgptDirectRow).toBeTruthy();
    expect(wakeBrowserMocks.urls[0]).toContain('https://chatgpt.com/?temporary-chat=true&cos-input=');
    expect(wakeBrowserMocks.urls[0]).not.toContain('gemini.google.com');
    ctrl3.abort();
    await expect(pending3).rejects.toThrow();

    wakeBrowserMocks.urls.length = 0;
    const ctrl4 = new AbortController();
    const pending4 = draftFastFollowup(
      geminiPrime.id,
      ctrl4.signal,
      [
        { role: 'user', content: 'Implement feature end-to-end (chatgpt override)' },
        { role: 'assistant', content: 'Finished step 1, checking next step.' }
      ],
      undefined,
      'goal'
    );
    await vi.waitFor(() => expect(wakeBrowserMocks.urls.length).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    const rows4 = await listInputs();
    const chatgptGoalRows = rows4.filter(
      r => r.purpose === 'decision' && r.decisionSourceSessionId === geminiPrime.id && r.provider === 'chatgpt'
    );
    expect(chatgptGoalRows.length).toBeGreaterThanOrEqual(2);
    expect(wakeBrowserMocks.urls[0]).toContain('https://chatgpt.com/?temporary-chat=true&cos-input=');
    ctrl4.abort();
    await expect(pending4).rejects.toThrow();
  });
});

// ============================================================================
// 6. Infrastructure & Tool-Friction Breakthroughs
// ============================================================================
describe('Wave 5.6 — Infrastructure & Tool-Friction Breakthroughs', () => {
  let dir: string | null = null;
  let dom: JSDOM | null = null;
  let mcpEndpoint: McpEndpoint | null = null;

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
    if (dir) {
      await teardownTempRuntime(dir);
      dir = null;
    }
  });

  it('mcp-bridge-calls.json compaction compacts expired (>=2m) and >128KiB records on load while preserving 409 conflict, call_outcome_unknown, and hot (<2m, <=128KiB) replay', async () => {
    dir = await initTempRuntime('gf-w5-ledger-compact-');
    const workspaceDir = path.join(await fs.realpath(dir), 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, 'hot.txt'), 'disk-mutated-later\n', 'utf8');
    await saveConfig({
      ...getConfig(),
      roots: [{ name: 'workspace', path: workspaceDir }],
      capabilities: { ...getConfig().capabilities, read: true }
    });

    const conv = 'f600000000000001';
    const session = await createSession({ conversationId: conv, provider: 'gemini', title: 'Ledger Compact' });
    const browserId = 'w5compactbrowser0001';
    const inputId = randomUUID();
    const source = { tab: 401, documentId: `doc-${conv}`, navigationEpoch: 0 };
    const canonicalSource = `{"browserId":${JSON.stringify(browserId)},"documentId":${JSON.stringify(source.documentId)},"navigationEpoch":${source.navigationEpoch},"tab":${source.tab}}`;
    const now = Date.now();
    const makeKey = (callId: string) => createHash('sha256').update(`${conv}\0${callId}`).digest('hex');
    const makeFp = (_callId: string, argsObj: unknown) =>
      createHash('sha256')
        .update(
          `{"agentCommandId":${JSON.stringify(inputId)},"args":${JSON.stringify(argsObj)},"conversationId":${JSON.stringify(conv)},"name":"read","provider":"gemini","source":${canonicalSource},"surface":"core"}`
        )
        .digest('hex');

    const records: any[] = [];
    // 1. 25 expired (>= 2m) records with ~8 KB response each (~200 KB total) -> must be compacted on load
    for (let i = 0; i < 25; i++) {
      const callId = `expired-${i}`;
      const key = makeKey(callId);
      records.push({
        key,
        fingerprint: makeFp(callId, { paths: [`/workspace/exp-${i}.txt`] }),
        callId,
        requestId: `cosmcp_${key}`,
        state: 'completed',
        conversationId: conv,
        sessionId: session.id,
        completedAt: now - 5 * 60_000,
        response: { status: 200, body: { ok: true, content: [{ type: 'text', text: 'E'.repeat(8000) }] } }
      });
    }
    // 2. Crashed admitted record -> becomes 409 call_outcome_unknown and MUST stay intact (not compacted!)
    const crashId = 'crash-keep-fence';
    const crashKey = makeKey(crashId);
    records.push({
      key: crashKey,
      fingerprint: makeFp(crashId, { paths: ['/workspace/crash.txt'] }),
      callId: crashId,
      requestId: `cosmcp_${crashKey}`,
      state: 'admitted',
      conversationId: conv,
      sessionId: session.id
    });
    // 3. Hot recent (<2m, small <=128KiB) record -> stays uncompacted & replays cached result!
    const hotId = 'hot-recent-replay';
    const hotKey = makeKey(hotId);
    records.push({
      key: hotKey,
      fingerprint: makeFp(hotId, { paths: ['/workspace/hot.txt'] }),
      callId: hotId,
      requestId: `cosmcp_${hotKey}`,
      state: 'completed',
      conversationId: conv,
      sessionId: session.id,
      completedAt: now - 15_000,
      response: { status: 200, body: { ok: true, content: [{ type: 'text', text: 'hot-cached-value' }] } }
    });

    await writeDurableNow('mcp-bridge-calls', { version: 1, calls: records });
    const beforeBytes = (await fs.stat(path.join(dir, 'state', 'mcp-bridge-calls.json'))).size;
    expect(beforeBytes).toBeGreaterThan(200_000);

    // Boot bridge & enroll Gemini Prime
    mcpEndpoint = await startMcpServer(() => {
      const cfg = getConfig();
      return { roots: cfg.roots, caps: cfg.capabilities, readOnly: cfg.readOnly, sessionTools: cfg.sessions.record, agentTools: false };
    });
    publishBridgeMcpEndpoint({ core: mcpEndpoint.urls.core });
    const port = await startBridge();
    const baseUrl = `http://127.0.0.1:${port}`;
    const reqJson = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(`${baseUrl}${route}`, {
        method,
        headers: {
          origin: EXTENSION_ORIGIN,
          'x-extension-version': APP_VERSION,
          'x-extension-protocol': String(BRIDGE_PROTOCOL),
          'x-extension-host': 'browser',
          'content-type': 'application/json',
          ...headers
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      }).then(async r => ({ status: r.status, body: await r.json() as any }));

    const hello = await reqJson('GET', '/hello');
    const paired = await reqJson('POST', '/pair', { nonce: hello.body.pairNonce });
    const authHeaders: Record<string, string> = { authorization: `Bearer ${paired.body.token}` };
    const slotId = 'slot-w5compact1111';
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
      bridgePort: port!,
      tier: 'pro',
      slotId,
      label: 'Pro Compact'
    })!;
    expect(mainGeminiBrowserOwner.selectSlot(slotId)).toBe(true);
    await selectGeminiEnrollment(slotId);
    observeGeminiModels(
      { ok: true, state: 'open', modes: [{ modeId: 'neon-compact', label: '4 Neon', enabled: true, efforts: ['high'] }] },
      { slotId, accountTier: 'pro', passive: true }
    );
    await enqueueInput({
      id: inputId,
      sessionId: session.id,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Trigger ledger load',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    const owner = `${source.tab}:${source.documentId}:0`;
    const gHeaders = { ...authHeaders, 'x-extension-browser': browserId, 'x-extension-gemini-proof': proof };
    await reqJson('POST', '/input/claim', { id: inputId, owner, conversationId: conv, requiresAuthorization: true, provider: 'gemini', source }, gHeaders);
    await reqJson('POST', '/input/claim', { id: inputId, owner, conversationId: conv, authorize: true }, gHeaders);
    await reqJson('POST', '/input/ack', { id: inputId, owner, conversationId: conv, messageId: 'u-compact', provider: 'gemini', source }, gHeaders);

    // 1. Trigger ensureMcpBridgeLedger() via hot replay -> returns cached 'hot-cached-value'!
    const hotReplay = await reqJson(
      'POST',
      '/mcp-bridge/call',
      {
        callId: hotId,
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/hot.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source
      },
      gHeaders
    );
    expect(hotReplay.status).toBe(200);
    expect(JSON.stringify(hotReplay.body.content)).toContain('hot-cached-value');

    // 2. Compacted expired-0 STILL enforces 409 call_id_conflict on mismatched args!
    const conflict = await reqJson(
      'POST',
      '/mcp-bridge/call',
      {
        callId: 'expired-0',
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/different.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source
      },
      gHeaders
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ error: 'call_id_conflict', executed: false });

    // 3. Crashed admitted record STILL returns 409 call_outcome_unknown!
    const crashReplay = await reqJson(
      'POST',
      '/mcp-bridge/call',
      {
        callId: crashId,
        conversationId: conv,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['/workspace/crash.txt'] },
        agentCommandId: inputId,
        provider: 'gemini',
        source
      },
      gHeaders
    );
    expect(crashReplay.status).toBe(409);
    expect(crashReplay.body.error).toBe('call_outcome_unknown');

    // 4. Persisted mcp-bridge-calls.json shrank dramatically (all 25 expired records compacted)
    await flushDurable();
    const afterText = await fs.readFile(path.join(dir, 'state', 'mcp-bridge-calls.json'), 'utf8');
    const afterBytes = Buffer.byteLength(afterText);
    expect(afterBytes).toBeLessThan(beforeBytes / 5);
    const afterLedger = JSON.parse(afterText) as { calls: Array<{ callId: string; responseCompacted?: boolean }> };
    expect(afterLedger.calls.find(c => c.callId === 'expired-0')?.responseCompacted).toBe(true);
    expect(afterLedger.calls.find(c => c.callId === hotId)?.responseCompacted).toBeUndefined();
  });

  it('extension/chatgpt-dom.js Gemini send() wakes via MutationObserver in <30ms even when setTimeout is clamped to 1,000ms', async () => {
    dom = new JSDOM(
      `<!doctype html><html><body><main>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send" disabled></button>
        </input-area-v2>
      </main></body></html>`,
      { url: 'https://gemini.google.com/app/77889900aabbccdd', runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const win = dom.window as any;
    patchVisibleLayout(win);

    // Clamp window.setTimeout to >= 1,000 ms (Chromium background tab throttle)
    let clampedTimerFired = false;
    win.setTimeout = (fn: () => void, ms?: number) => {
      const clamped = Math.max(1000, Number(ms) || 0);
      return globalThis.setTimeout(() => {
        clampedTimerFired = true;
        fn();
      }, clamped);
    };
    win.clearTimeout = (id: any) => globalThis.clearTimeout(id);

    win.eval(chatgptDomSource);
    const editor = win.document.querySelector('.ql-editor')!;
    const sendBtn = win.document.querySelector('.send-button') as HTMLButtonElement;
    let clicked = 0;
    sendBtn.addEventListener('click', () => {
      clicked += 1;
      const uq = win.document.createElement('user-query');
      uq.innerHTML = `<div class="query-text">${editor.textContent}</div>`;
      win.document.querySelector('main')!.appendChild(uq);
    });
    // Simulate Angular asynchronously enabling the Send button 5ms after `input` event
    editor.addEventListener('input', () => {
      globalThis.setTimeout(() => {
        sendBtn.disabled = false;
      }, 5);
    });

    expect(win.CLF_DOM.insertPrompt('Fast background send', true)).toBe(true);
    const t0 = performance.now();
    const ok = await win.CLF_DOM.send({ stillCurrent: () => true, beforeSend: async () => true });
    const elapsedMs = performance.now() - t0;

    expect(ok).toBe(true);
    expect(clicked).toBe(1);
    expect(clampedTimerFired).toBe(false);
    expect(elapsedMs).toBeLessThan(150);
  });

  it('StreamingPatchParser parses unified @@ headers, preserves legacy @@ headers, and clarifies Add File + error', () => {
    const parser = new StreamingPatchParser();
    parser.pushDelta([
      '*** Begin Patch',
      '*** Update File: demo.ts',
      '@@ -1,13 +1,19 @@',
      ' line1',
      '-old1',
      '+new1',
      '@@ -10,5 +10,7 @@ function foo()',
      ' body',
      '-old2',
      '+new2',
      '@@ function x',
      '-old3',
      '+new3',
      '@@',
      '-old4',
      '+new4',
      '*** End Patch'
    ].join('\n'));
    const hunks = parser.finish();
    expect(hunks).toHaveLength(1);
    const update = hunks[0]!;
    expect(update.kind).toBe('update_file');
    if (update.kind === 'update_file') {
      expect(update.chunks.map(c => c.changeContext)).toEqual([null, 'function foo()', 'function x', null]);
      expect(update.chunks[0]?.oldLines).toEqual(['line1', 'old1']);
      expect(update.chunks[0]?.newLines).toEqual(['line1', 'new1']);
    }

    const badAdd = new StreamingPatchParser();
    expect(() => {
      badAdd.pushDelta('*** Begin Patch\n*** Add File: missing-plus.txt\nplain line without plus\n*** End Patch\n');
      badAdd.finish();
    }).toThrow(/every content line under '\*\*\* Add File' must start with '\+'/);
  });

  it('extension/browser-control.js normalizes KeyC, Shift+KeyC, and Digit1 without BROWSER_KEY_INVALID', async () => {
    const saved = { browserId: randomUUID(), epoch: 'ep', receipt: null, tabs: [{ tabId: 17, owner: 'A', lease: 'L' }] };
    const sentCommands: Array<{ method: string; params: any }> = [];
    const chrome = {
      storage: { session: { get: vi.fn(async () => ({ cosBrowserControl: saved })), set: vi.fn(async () => {}) } },
      permissions: { contains: vi.fn(async () => true) },
      tabs: { get: vi.fn(async () => ({ id: 17, url: 'https://fixture.invalid/' })), remove: vi.fn(async () => {}) },
      scripting: { executeScript: vi.fn(async () => [{ frameId: 0, documentId: 'doc-1', result: { ok: true } }]) },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand: vi.fn(async (_target: any, method: string, params: any) => {
          sentCommands.push({ method, params });
          return {};
        })
      }
    };
    const create = vm.runInNewContext(`${browserControlSource};createBrowserControl`, {
      browserPage: () => {},
      crypto: { randomUUID },
      navigator: { userAgent: 'Chrome' },
      setTimeout,
      clearTimeout,
      TextEncoder,
      URL
    });
    const transport = vi.fn(async () => ({
      ok: true,
      data: { allowed: true, epoch: 'ep', policy: { read: true, write: true }, requests: [] }
    }));
    const control = create(chrome, transport, () => false);
    await control.pump();

    const press = (key: string) =>
      control.execute({
        id: randomUUID(),
        epoch: 'ep',
        owner: 'A',
        conversationId: null,
        tool: 'browser_action',
        args: { tabId: 17, action: 'key', key },
        expiresAt: Date.now() + 25_000
      });

    await press('KeyC');
    await press('Shift+KeyC');
    await press('Digit1');

    const keyDowns = sentCommands.filter(c => c.method === 'Input.dispatchKeyEvent' && c.params.type === 'keyDown');
    expect(keyDowns.map(k => ({ key: k.params.key, code: k.params.code, modifiers: k.params.modifiers }))).toEqual([
      { key: 'c', code: 'KeyC', modifiers: 0 },
      { key: 'C', code: 'KeyC', modifiers: 8 },
      { key: '1', code: 'Digit1', modifiers: 0 }
    ]);

    await expect(press('NotAValidKeyName')).rejects.toThrow(/BROWSER_KEY_INVALID/);
  });

  it('usage.ts usageOverview skips disk reads for 0-event sessions and hits dayCache on subsequent calls for Gemini and AGY sessions', async () => {
    dir = await initTempRuntime('gf-w5-usage-');
    const gemZeroEvents = await createSession({ conversationId: '0000aaaa1111bbbb', provider: 'gemini', title: 'Gemini Truly Empty' });
    const agyZeroEvents = await createSession({ conversationId: 'agy:00000000-1111-4222-8333-444444444444', provider: 'agy', title: 'AGY Truly Empty' });

    const gemEmpty = await createSession({ conversationId: '1111aaaa2222bbbb', provider: 'gemini', title: 'Gemini No Tools' });
    await upsertMessageEvent(gemEmpty.id, {
      time: Date.now() - 5000,
      source: 'extension',
      kind: 'user_message',
      messageId: 'u-gem-0',
      message: stored('Just chatting on Gemini')
    });
    await upsertMessageEvent(gemEmpty.id, {
      time: Date.now() - 4000,
      source: 'extension',
      kind: 'assistant_message',
      messageId: 'a-gem-0',
      final: true,
      message: stored('Reply with no tools')
    });

    const agyEmpty = await createSession({ conversationId: 'agy:aaaaaaaa-1111-4222-8333-444444444444', provider: 'agy', title: 'AGY No Tools' });
    await upsertMessageEvent(agyEmpty.id, {
      time: Date.now() - 3000,
      source: 'extension',
      kind: 'user_message',
      messageId: 'u-agy-0',
      message: stored('AGY quick Q&A')
    });

    const gptWithTool = await createSession({ conversationId: 'bbbbbbbb-1111-4222-8333-555555555555', provider: 'chatgpt', title: 'GPT With Tool' });
    await appendEvent(gptWithTool.id, {
      time: Date.now() - 2000,
      source: 'mcp',
      kind: 'tool_call',
      call: {
        callId: 'tc-usage-1',
        tool: 'read',
        outcome: 'ok',
        attribution: 'request_id',
        attributionMethod: 'request_id',
        conversationId: gptWithTool.conversationId!,
        requestId: 'req-usage-1',
        durationMs: 5,
        summary: { kind: 'read', title: 'Read', tone: 'good' },
        args: stored('{"paths":["README.md"]}'),
        result: stored('A'.repeat(4000))
      }
    });

    await flushSessions();
    await evictIdleOpenSessions(0, Date.now() + 60_000);

    const openSpy = vi.spyOn(fs, 'open');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    const overview1 = await usageOverview();

    const touchedFirst = [
      ...openSpy.mock.calls.map(([p]) => String(p)),
      ...readFileSpy.mock.calls.map(([p]) => String(p))
    ];
    // (a) Truly empty 0-event Gemini/AGY sessions perform 0 disk/event reads even on cold scan.
    const readGemZero = touchedFirst.filter(p => p.includes(gemZeroEvents.id) && (p.endsWith('events.jsonl') || p.includes(`${path.sep}messages${path.sep}`)));
    const readAgyZero = touchedFirst.filter(p => p.includes(agyZeroEvents.id) && (p.endsWith('events.jsonl') || p.includes(`${path.sep}messages${path.sep}`)));
    const readGptEvents = touchedFirst.filter(p => p.includes(gptWithTool.id) && p.endsWith('events.jsonl'));

    expect(readGemZero).toEqual([]);
    expect(readAgyZero).toEqual([]);
    expect(readGptEvents.length).toBeGreaterThanOrEqual(1);
    expect(overview1.sessions).toBe(5);
    expect(overview1.tokens).toBeGreaterThan(0);

    // (b) After the 1st usageOverview() populates dayCache (accurately bucketing gemEmpty/agyEmpty events),
    //     a 2nd usageOverview() performs 0 events.jsonl / messages reads!
    openSpy.mockClear();
    readFileSpy.mockClear();
    const overview2 = await usageOverview();
    const touchedSecond = [
      ...openSpy.mock.calls.map(([p]) => String(p)),
      ...readFileSpy.mock.calls.map(([p]) => String(p))
    ];
    const secondEventReads = touchedSecond.filter(
      p => p.endsWith('events.jsonl') || p.includes(`${path.sep}messages${path.sep}`)
    );
    expect(secondEventReads).toEqual([]);
    expect(overview2.sessions).toBe(5);
    expect(overview2.tokens).toBe(overview1.tokens);
  });

  it('input.ts strips deliveryText & toolImages from settled terminal rows outside OWN_UNSENT_MS while keeping recent residue inside 24h', async () => {
    dir = await initTempRuntime('gf-w5-outbox-compact-');
    const session = await createSession({ conversationId: 'conv-outbox-compact', provider: 'gemini', title: 'Outbox Compact' });
    const now = Date.now();
    const oldCreatedAt = now - 48 * 60 * 60_000; // 48h ago (> 24h OWN_UNSENT_MS)
    const oldRowId = randomUUID();
    const recentAutoRowId = randomUUID();

    // Pre-seed durable session-input.json with one settled old row (>24h) and one recent automatic settled row (<24h)
    await writeDurableNow('session-input', [
      {
        id: oldRowId,
        sessionId: session.id,
        conversationId: session.conversationId,
        provider: 'gemini',
        text: 'Old prompt',
        deliveryText: 'W'.repeat(8_000),
        toolImages: [{ name: 'shot.webp', dataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=' }],
        mode: 'auto',
        dueAt: oldCreatedAt,
        createdAt: oldCreatedAt,
        deliveredAt: oldCreatedAt + 500,
        model: 'neon',
        reasoningEffort: 'high',
        state: 'sent',
        owner: null,
        historyRecorded: true,
        historyAnchored: true
      },
      {
        id: recentAutoRowId,
        sessionId: session.id,
        conversationId: session.conversationId,
        provider: 'gemini',
        text: 'Recent auto loop prompt',
        deliveryText: 'R'.repeat(4_000),
        mode: 'after-turn',
        purpose: 'rotation',
        messageId: 'msg-recent-auto',
        dueAt: now - 60_000,
        createdAt: now - 60_000,
        deliveredAt: now - 59_000,
        model: 'neon',
        reasoningEffort: 'high',
        state: 'sent',
        owner: null,
        historyRecorded: true,
        historyAnchored: true
      }
    ]);
    resetInputForTests();
    configureInputDelivery(noopDeliveryHooks);

    // Enqueue + cancel a fresh row to trigger commit() + compactSettledRows()
    const fresh = await enqueueInput({
      id: randomUUID(),
      sessionId: session.id,
      provider: 'gemini',
      text: 'Trigger commit',
      mode: 'auto',
      dueAt: now,
      model: 'neon',
      reasoningEffort: 'high'
    });
    expect(await cancelInput(fresh.id)).toBe(true);
    await flushDurable();

    const saved = JSON.parse(await fs.readFile(path.join(dir, 'state', 'session-input.json'), 'utf8')) as any[];
    const savedOld = saved.find(r => r.id === oldRowId);
    const savedRecent = saved.find(r => r.id === recentAutoRowId);
    expect(savedOld).toBeTruthy();
    expect(savedOld.deliveryText).toBeUndefined();
    expect(savedOld.toolImages).toBeUndefined();
    expect(savedRecent).toBeTruthy();
    expect(savedRecent.deliveryText).toBe('R'.repeat(4_000));
  });

  it('chat-edits.ts & project-files.ts share directory lstat checks across 24 nested files while still rejecting symlink escapes', async () => {
    dir = await initTempRuntime('gf-w5-chat-edits-');
    const realRoot = await fs.realpath(dir);
    const projectDir = path.join(realRoot, 'proj');
    const outsideDir = path.join(realRoot, 'outside-secret');
    const nestedDir = path.join(projectDir, 'src', 'core', 'sub');
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'escape-secret\n', 'utf8');

    await saveConfig({ ...getConfig(), roots: [{ name: 'work', path: realRoot }] });
    const project = await addProject(projectDir);
    const conv = 'conv-batched-edits';
    const session = await createSession({ conversationId: conv, title: 'Batched Edits' });
    await bindSessionProject(session.id, project.id);

    const recordEdit = async (relPath: string) => {
      const asset = await writeAsset(session.id, Buffer.from(JSON.stringify({ before: 'a\n', after: 'b\n' })), 'text/plain');
      const call: ToolCallRecord = {
        callId: randomUUID(),
        tool: 'apply_patch',
        outcome: 'ok',
        attribution: 'request_id',
        attributionMethod: 'request_id',
        conversationId: conv,
        requestId: 'req-edits',
        durationMs: 2,
        summary: { kind: 'edit', title: 'Edited', tone: 'good' },
        args: stored('patch'),
        result: stored('ok'),
        changes: [{ path: `/work/proj/${relPath}`, added: 1, removed: 1, approximate: false, reviewAssetId: asset.id }]
      };
      await appendEvent(session.id, { kind: 'tool_call', time: Date.now(), source: 'mcp', call });
    };

    for (let i = 0; i < 24; i++) {
      const fileRel = `src/core/sub/file-${i}.ts`;
      await fs.writeFile(path.join(projectDir, fileRel), `export const n = ${i};\n`, 'utf8');
      await recordEdit(fileRel);
    }

    // Create a junction/symlink escaping outside the project and record an edit through it
    const escapeLinkDir = path.join(projectDir, 'src', 'escape-link');
    await fs.symlink(outsideDir, escapeLinkDir, 'junction');
    await recordEdit('src/escape-link/secret.txt');

    const lstatSpy = vi.spyOn(fs, 'lstat');
    const edits = await readChatEdits(session.id, project.id);
    expect(edits).not.toBeNull();

    // 24 regular files are changed & reviewable; symlink escape is rejected as unavailable & non-reviewable!
    const validRows = edits!.rows.filter(r => r.path.startsWith('src/core/sub/'));
    const escapeRow = edits!.rows.find(r => r.path === 'src/escape-link/secret.txt');
    expect(validRows).toHaveLength(24);
    expect(validRows.every(r => r.state === 'changed' && r.reviewable)).toBe(true);
    expect(escapeRow).toMatchObject({ state: 'unavailable', reviewable: false });

    // Shared directory segments (`src`, `src/core`, `src/core/sub`) were lstat'd ONCE across all 24 files!
    const dirLstats = lstatSpy.mock.calls
      .map(([p]) => path.normalize(String(p)))
      .filter(p => p === path.normalize(path.join(projectDir, 'src', 'core', 'sub')));
    expect(dirLstats).toHaveLength(1);
  });

  it('agents.ts managedWorktreeCleanupOffers matches snapshotSwarm without serializing queues, and parkRun trims non-revivable terminal worker queues while preserving revivable worker and Prime queues', async () => {
    dir = await initTempRuntime('gf-w5-agents-');
    const primeConv = '77777777-1111-4222-8333-444444444401';
    const worker1Conv = '77777777-1111-4222-8333-444444444402';
    const worker2Conv = '77777777-1111-4222-8333-444444444403';

    const spawned = spawnAgents({
      caller: { conversationId: primeConv },
      workers: [
        { label: 'Terminal Worker', task: 'Will cross ceiling' },
        { label: 'Sleeping Worker', task: 'Stays revivable' }
      ]
    });
    const w1Id = spawned.created[0]!.id;
    const w2Id = spawned.created[1]!.id;
    expect(bindConversation(w1Id, worker1Conv, spawned.runId)).toBe(true);
    expect(bindConversation(w2Id, worker2Conv, spawned.runId)).toBe(true);

    // Queue unoffered messages (awaitingAck === 0, ackedAt === null) to both workers
    sendMessages({ conversationId: primeConv }, [
      { to: w1Id, text: 'Stale unoffered directive for ceiling worker-1' },
      { to: w2Id, text: 'Keep this message for sleeping worker-2' }
    ]);

    // Push worker-1 past context ceiling so finishAgent makes it finished + revivable: false
    noteAgentContextTokens(worker1Conv, 1_000_000);
    const done1 = finishAgent({ conversationId: worker1Conv }, 'Worker 1 finished at ceiling');
    expect(done1.info.state).toBe('finished');
    expect(done1.info.revivable).toBe(false);

    // Worker-2 finishes normally -> sleeping + revivable: true (unoffered message stays queued for revival!)
    const done2 = finishAgent({ conversationId: worker2Conv }, 'Worker 2 sleeping and revivable');
    expect(done2.info.state).toBe('sleeping');
    expect(done2.info.revivable).toBe(true);

    // Before parkRun, worker-1 still holds its unoffered queue entry
    const snapBeforePark = snapshotSwarm()!;
    expect(snapBeforePark.activeRuns?.[0]?.agents.find(a => a.info.id === w1Id)?.queue).toHaveLength(1);
    expect(snapBeforePark.activeRuns?.[0]?.agents.find(a => a.info.id === w2Id)?.queue).toHaveLength(1);

    // Park the quiescent run -> parkRun() runs
    expect(releaseQuiescentRun({ reason: 'wave5-test-park' }, spawned.runId)).toBe(true);

    const snap = snapshotSwarm()!;
    const dormant = snap.dormantRuns?.find(r => r.primeConversationId === primeConv);
    expect(dormant).toBeTruthy();
    const parkedW1 = dormant!.agents.find(a => a.info.id === w1Id)!;
    const parkedW2 = dormant!.agents.find(a => a.info.id === w2Id)!;
    const parkedPrime = dormant!.agents.find(a => a.info.role === 'prime')!;

    // Non-revivable terminal worker-1 queue trimmed to []
    expect(parkedW1.queue).toEqual([]);
    // Sleeping/revivable worker-2 queue preserved
    expect(parkedW2.queue.length).toBeGreaterThanOrEqual(1);
    expect(parkedW2.queue[0]!.text).toContain('Keep this message');
    // Prime queue (both reports) preserved
    expect(parkedPrime.queue.length).toBeGreaterThanOrEqual(2);

    // Verify managedWorktreeCleanupOffers() matches snapshotSwarm().managedWorktreeCleanupOffers identically
    const withWorktreeSnap = structuredClone(snap);
    const dormantWorker1 = withWorktreeSnap.dormantRuns![0]!.agents.find(a => a.info.id === w1Id)!;
    dormantWorker1.info.managedWorktree = true;
    dormantWorker1.info.workerAllocationRunId = spawned.runId;
    resetAgentsForTests();
    restoreSwarm(withWorktreeSnap);
    const expectedOffers = snapshotSwarm()!.managedWorktreeCleanupOffers ?? [];
    const fastOffers = managedWorktreeCleanupOffers();
    expect(fastOffers).toEqual(expectedOffers);
    expect(fastOffers).toHaveLength(1);
    expect(fastOffers[0]).toMatchObject({ runId: spawned.runId, agentId: w1Id, reason: 'completed' });
  });
});

// ============================================================================
// 7. Isolated Renderer Regressions (gemini-models.ts & chat.ts)
// ============================================================================
describe('Wave 5.7 — Isolated Renderer regressions (gemini-models.ts & chat.ts)', () => {
  let localDom: JSDOM | null = null;
  const savedGlobals: Record<string, unknown> = {};
  const globalKeys = [
    'window', 'document', 'HTMLElement', 'Element', 'Node',
    'DocumentFragment', 'HTMLInputElement', 'HTMLSelectElement',
    'HTMLTextAreaElement', 'HTMLButtonElement'
  ] as const;

  afterEach(() => {
    localDom?.window.close();
    localDom = null;
    for (const key of globalKeys) {
      if (savedGlobals[key] === undefined) delete (globalThis as any)[key];
      else (globalThis as any)[key] = savedGlobals[key];
    }
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('gemini-models.ts deduplicates Pro 4 Neon/4 Hydrogen to [gemini-flagship, gemini-fast] and shows Web: 4 Hydrogen badge without moving <select>', async () => {
    const html = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');
    localDom = new JSDOM(html, { url: 'https://local.test/' });
    vi.stubGlobal('window', localDom.window);
    vi.stubGlobal('document', localDom.window.document);

    const proCatalog: GeminiModelCatalog = {
      state: 'ready',
      requestedAt: 10,
      observedAt: 20,
      models: [
        {
          id: 'neon',
          candidateId: 'g4-neon',
          modeId: 'pro-neon',
          label: '4 Neon',
          generation: 4,
          nativeName: 'Neon',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: false,
          observedAt: 20
        },
        {
          id: 'hydrogen',
          candidateId: 'g4-hydrogen',
          modeId: 'pro-hydrogen',
          label: '4 Hydrogen',
          generation: 4,
          nativeName: 'Hydrogen',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: false,
          observedAt: 20
        }
      ]
    };
    Object.assign(localDom.window, {
      api: {
        getGeminiModels: vi.fn(async () => ({ ok: true, data: proCatalog })),
        onGeminiModelsChanged: () => () => undefined
      }
    });

    vi.resetModules();
    const mod = await import('../src/renderer/gemini-models.js');
    mod.initGeminiModels();
    mod.applyGeminiModels({ ui: {}, multiAgent: {}, goal: {} } as unknown as Config);
    await vi.waitFor(() => expect(mod.getGeminiCatalogSnapshot().state).toBe('ready'));

    mod.setGeminiActiveSlot('slot-pro-w5', 'pro');
    expect(mod.geminiModelChoices().map(c => c.id)).toEqual(['gemini-flagship', 'gemini-fast']);

    const select = localDom.window.document.getElementById('geminiComposerModel') as HTMLSelectElement;
    const label = localDom.window.document.getElementById('geminiComposerModelLabel')!;
    mod.applyGeminiComposerSessionModel('sess-w5:1', {
      model: 'gemini-flagship',
      reasoningEffort: 'high',
      observedAt: 100,
      nativeObserved: { model: 'hydrogen', fallbackReason: 'high_demand', observedAt: 120 }
    });
    expect(select.value).toBe('gemini-flagship');
    const badge = label.querySelector<HTMLElement>('.gemini-fallback-badge');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toContain('Web: 4 Hydrogen');
  });

  it('chat.ts renders Gemini / Gemini (partial) labels (never ChatGPT) and suppresses mid-stream raw cos_mcp JSON', async () => {
    for (const key of globalKeys) savedGlobals[key] = (globalThis as any)[key];
    const html = await fs.readFile(path.join(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');
    localDom = new JSDOM(html, { url: 'https://local.test/', pretendToBeVisual: true });
    const w = localDom.window;
    Object.assign(globalThis, {
      window: w,
      document: w.document,
      HTMLElement: w.HTMLElement,
      Element: w.Element,
      Node: w.Node,
      DocumentFragment: w.DocumentFragment,
      HTMLInputElement: w.HTMLInputElement,
      HTMLSelectElement: w.HTMLSelectElement,
      HTMLTextAreaElement: w.HTMLTextAreaElement,
      HTMLButtonElement: w.HTMLButtonElement
    });
    if (!(w.HTMLElement.prototype as any).scrollIntoView) {
      (w.HTMLElement.prototype as any).scrollIntoView = () => undefined;
    }

    const now = Date.now();
    const gemSummary: SessionSummary = {
      id: '2026-12-08-gemw5001',
      title: 'Gemini Streaming Session',
      provider: 'gemini',
      conversationId: 'gem-conv-w5',
      chatIds: ['gem-conv-w5'],
      startedAt: now - 5000,
      updatedAt: now - 1000,
      endedAt: null,
      events: 3,
      userMessages: 1,
      toolCalls: 0,
      lastToolCallAt: null,
      processExitNonzero: 0,
      toolRejected: 0,
      toolInternalErrors: 0,
      errors: 0,
      estimatedTokens: 100,
      contextTokens: 100,
      lastHandoffId: null,
      lastHandoffAt: null,
      lastTurnOutcome: null,
      activeTurnId: 'turn-gem-w5',
      agents: [],
      origin: null
    };
    const events: SessionEvent[] = [
      { seq: 1, time: now - 3000, source: 'extension', kind: 'turn_start', turnId: 'turn-gem-w5' },
      {
        seq: 2,
        time: now - 2000,
        source: 'extension',
        kind: 'assistant_message',
        turnId: 'turn-gem-w5',
        messageId: 'a-stream-mcp',
        state: 'streaming',
        final: false,
        message: stored('JSON\n{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"*** Begin Patch')
      },
      {
        seq: 3,
        time: now - 1000,
        source: 'extension',
        kind: 'assistant_message',
        turnId: 'turn-gem-w5',
        messageId: 'a-final-prose',
        state: 'final',
        final: true,
        message: stored('Completed check.')
      }
    ];

    const ok = (data: any) => Promise.resolve({ ok: true as const, data });
    const baseApi: Record<string, any> = {
      listSessions: () => ok({ sessions: [gemSummary], activeId: gemSummary.id, pressure: [], total: 1, nextCursor: null }),
      listProjects: () => ok([]),
      listInputs: () => ok([]),
      listPausedHelpers: () => ok([]),
      listBookmarks: () => ok([]),
      turnTraces: () => ok({}),
      getSwarm: () => ok({ running: false, runId: null, agents: [], maxWorkers: 2, pendingReports: 0 }),
      getSession: () => ok({ summary: gemSummary, events, total: events.length, nextFrom: events.length + 1 }),
      getSessionControls: () => ok({
        sessionId: gemSummary.id,
        conversationId: gemSummary.conversationId,
        plan: null,
        userRequests: [],
        activeTurnId: 'turn-gem-w5',
        heldTurnId: null,
        finishHeld: false,
        recovery: [],
        queueAtFinish: false,
        canInject: false,
        canSendDirectly: true,
        finishGoalDraft: null,
        finishWaiting: false,
        goalDraft: null,
        goalWait: null,
        stopPending: false,
        objective: null,
        loopAfterTurn: false,
        proLoopDelivery: false,
        automation: 'off',
        blocked: false,
        job: null,
        lastSummary: null,
        pageless: false
      }),
      onSessionChanged: () => () => undefined,
      onSwarmChanged: () => () => undefined
    };
    Object.defineProperty(w, 'api', {
      value: new Proxy(baseApi, {
        get(target, prop) {
          return prop in target ? target[prop as string] : () => ok(null);
        }
      }),
      configurable: true
    });

    vi.resetModules();
    const chat = await import('../src/renderer/chat.js');
    chat.initChat({
      save: async () => true,
      state: () => ({
        config: {
          sessions: { record: true, limitTokens: 533_000 },
          compaction: { auto: true, autoTokens: 400_000 },
          ui: { developerMode: true, language: 'en' }
        }
      }) as any
    });
    chat.chatVisible(true);
    await chat.openScheduledChat(gemSummary.id);

    await vi.waitFor(() => {
      const speakers = [...w.document.querySelectorAll('#timeline .said > b')].map(el => el.textContent);
      expect(speakers).toEqual(['Gemini (partial)', 'Gemini']);
    });
    const timelineText = w.document.getElementById('timeline')!.textContent ?? '';
    expect(timelineText).not.toContain('ChatGPT');
    expect(timelineText).not.toContain('"cos_mcp"');
    expect(timelineText).not.toContain('*** Begin Patch');
    expect(timelineText).toContain('Gemini requested local tools');
    expect(timelineText).toContain('Completed check.');
  });
});

// ============================================================================
// 8. Round 1 Adversarial Audit Regression Guards (P0 + P1)
// ============================================================================
describe('Wave 5.8 — Round 1 Audit Regression Guards', () => {
  let dom: JSDOM | null = null;
  let dir: string | null = null;

  afterEach(async () => {
    dom?.window.close();
    dom = null;
    if (dir) {
      await teardownTempRuntime(dir);
      dir = null;
    }
  });

  it('geminiArenaState rejects unhinted symmetric buttons, model-thoughts buttons, and unhinted Path A pairs (0 false positives)', () => {
    dom = new JSDOM(
      `<!doctype html><html><body><main>
        <user-query><div class="query-text">Normal question</div></user-query>
        <model-response id="mr-normal">
          <model-thoughts><button type="button">Show thinking</button><button type="button">Hide thinking</button></model-thoughts>
          <div class="split-preview">
            <div class="card-left">
              <message-content><div class="markdown"><p>Left preview</p></div></message-content>
              <button type="button">Inspect details</button>
            </div>
            <div class="card-right">
              <message-content><div class="markdown"><p>Right preview</p></div></message-content>
              <button type="button">Inspect details</button>
            </div>
          </div>
        </model-response>
      </main></body></html>`,
      { url: 'https://gemini.google.com/app/9988776655443322', runScripts: 'outside-only', pretendToBeVisual: true }
    );
    const win = dom.window as any;
    patchVisibleLayout(win);
    win.eval(chatgptDomSource);
    expect(win.CLF_DOM.geminiArenaState()).toBeNull();

    // Path A with 2 trailing responses whose buttons are NOT arena preference CTAs must also return null.
    win.document.querySelector('main')!.innerHTML = `
      <user-query><div class="query-text">Compare</div></user-query>
      <div class="wrap-a">
        <model-response id="ra"><message-content><div class="markdown"><p>Body A</p></div></message-content></model-response>
        <button type="button">Open preview</button>
      </div>
      <div class="wrap-b">
        <model-response id="rb"><message-content><div class="markdown"><p>Body B</p></div></message-content></model-response>
        <button type="button">Open preview</button>
      </div>
    `;
    expect(win.CLF_DOM.geminiArenaState()).toBeNull();
  });

  it('reloaded Gemini Prime resolves A/B arena by fetching mcp_bridge_tools with Prime scope object (not worker scope)', async () => {
    const CONV = '7766554433221100';
    let clock = 1_800_900_000_000;
    const goodBlock = '{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"status"}}';
    const badBlock = '{"cos_mcp":true,"surface":"core","name":"unknown_tool","arguments":{}}';
    const fixture = startGeminiContentPage(
      `/app/${CONV}`,
      `
        <user-query id="uq-reload"><div class="query-text">Check workers</div></user-query>
        <div class="arena-grid">
          <div class="slot-a">
            <model-response id="ra"><message-content><div class="markdown"><code-block><pre><code>${badBlock}</code></pre></code-block></div></message-content></model-response>
            <button id="pick-a" type="button">Prefer this response</button>
          </div>
          <div class="slot-b">
            <model-response id="rb"><message-content><div class="markdown"><code-block><pre><code>${goodBlock}</code></pre></code-block></div></message-content></model-response>
            <button id="pick-b" type="button">Prefer this response</button>
          </div>
        </div>
      `,
      {
        clock: () => clock,
        toolRows: [{ name: 'agents', inputSchema: { type: 'object' } }]
      }
    );
    try {
      await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
      const hook = fixture.hook();
      const doc = fixture.win.document;
      const userMsgId = fixture.win.CLF_DOM.messages().find((m: any) => m.role === 'user').id;
      // Arm Prime directly WITHOUT pre-loading geminiMcpTools (simulates reload/cold cache)
      expect(hook.armGeminiPrimeMcpTurnForTest(CONV, 'cmd-prime-reload', userMsgId)).toBe(true);

      let clickedB = 0;
      doc.getElementById('pick-b')!.addEventListener('click', () => {
        clickedB += 1;
        doc.querySelector('.arena-grid')?.remove();
      });

      await hook.dispatchGeminiNativeMcpIfSettledForTest();
      clock += 500;
      await hook.dispatchGeminiNativeMcpIfSettledForTest();

      expect(clickedB).toBe(1);
      const toolReq = fixture.sent.find((m: any) => m.type === 'mcp_bridge_tools');
      expect(toolReq).toMatchObject({
        type: 'mcp_bridge_tools',
        scope: 'prime',
        conversationId: CONV,
        agentCommandId: 'cmd-prime-reload'
      });
    } finally {
      fixture.stop();
    }
  });

  it('refreshGeminiRequestedModelFromReply with fallbackActive: true clears stuck nativeObserved when reloaded tab picker already matches requested model', async () => {
    const CONV = '6655443322110099';
    const fixture = startGeminiContentPage(
      `/app/${CONV}`,
      `
        <user-query><div class="query-text">Continue</div></user-query>
        <model-response id="mr-rec"><message-content><div class="markdown"><p>Done</p></div></message-content></model-response>
        <bard-mode-switcher><button data-test-id="bard-mode-menu-button">4 Neon High</button></bard-mode-switcher>
      `,
      {
        activityData: {
          requestedModel: {
            model: 'neon',
            reasoningEffort: 'high',
            targetModeId: 'mode-neon',
            fallbackActive: true
          }
        }
      }
    );
    try {
      await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
      const hook = fixture.hook();
      await vi.waitFor(() => {
        expect(fixture.sent.some((m: any) => m.type === 'activity')).toBe(true);
      });
      hook.observe();
      await hook.flush();
      const recovery = fixture.events().find(
        (e: any) => e.kind === 'model_selection' && e.fallback === false
      );
      expect(recovery).toMatchObject({
        kind: 'model_selection',
        model: 'neon',
        reasoningEffort: 'high',
        fallback: false
      });
    } finally {
      fixture.stop();
    }
  });

  it('fiber.js SHELL_TURN fails closed on unproven fallback-turn-0 ancestor and duplicate item IDs without falling through to turnMessagesOf', async () => {
    const THREAD = 'dddddddd-4444-4555-8666-eeeeeeeeeeee';
    async function scan(html: string, wireFiber: (doc: Document) => void) {
      dom?.window.close();
      dom = new JSDOM(`<!doctype html><html><body><main>${html}</main></body></html>`, {
        url: `https://chatgpt.com/c/${THREAD}`,
        runScripts: 'outside-only',
        pretendToBeVisual: true
      });
      const win = dom.window as any;
      patchVisibleLayout(win);
      win.postMessage = (data: any) =>
        queueMicrotask(() =>
          win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: win.location.origin }))
        );
      wireFiber(win.document);
      win.eval(chatgptDomSource);
      win.eval(fiberSource);
      return new Promise<any>((resolve, reject) => {
        const nonce = `w5-audit-fiber-${Math.random()}`;
        const timer = setTimeout(() => reject(new Error('fiber timeout')), 3000);
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.source === 'clf-fiber-reply' && ev.data?.nonce === nonce) {
            clearTimeout(timer);
            win.removeEventListener('message', onMsg);
            resolve(ev.data);
          }
        };
        win.addEventListener('message', onMsg);
        win.postMessage({ source: 'clf-fiber-ask', nonce }, win.location.origin);
      });
    }

    const legacyMessages = [
      { id: 'legacy-u', author: { role: 'user' }, content: { content_type: 'text', parts: ['Should NOT leak'] } },
      { id: 'legacy-a', author: { role: 'assistant' }, channel: 'final', end_turn: true, status: 'finished_successfully', content: { content_type: 'text', parts: ['Leaked fallback'] } }
    ];

    // 1. Unproven ancestor entry (no entries array, no DOM message-id match) MUST NOT fall open to legacy turnMessagesOf!
    const unprovenEntry = {
      id: 'foreign-turn-id',
      turn: {
        id: 'foreign-turn-id',
        status: 'complete',
        items: [{ type: 'user-message', messageId: 'foreign-u', message: 'Foreign' }]
      }
    };
    const unprovenReply = await scan(
      '<div data-app-shell-page-surface><article id="t0" data-turn-key="fallback-turn-0"><div data-message-author-role="assistant"><p>Unproven</p></div></article></div>',
      (doc) => {
        const entryFiber = { memoizedProps: { entry: unprovenEntry, messages: legacyMessages }, return: null };
        (doc.getElementById('t0') as any).__reactFiber$w5 = { memoizedProps: { messages: legacyMessages }, return: entryFiber };
      }
    );
    expect(unprovenReply.turns).toHaveLength(0);

    // 2. Duplicate item ID inside entry.turn.items MUST fail closed without falling open to legacy turnMessagesOf!
    const dupEntry = {
      id: 'dup-turn-id',
      turn: {
        id: 'dup-turn-id',
        status: 'complete',
        items: [
          { type: 'user-message', messageId: 'same-id', message: 'Hi' },
          { type: 'assistant-message', messageId: 'same-id', phase: 'final_answer', completed: true, content: 'Dup' }
        ]
      }
    };
    const dupReply = await scan(
      '<div data-app-shell-page-surface><article id="t1" data-turn-key="dup-turn-id"><div data-message-author-role="assistant"><p>Dup</p></div></article></div>',
      (doc) => {
        const parentFiber = { memoizedProps: { entries: [dupEntry], messages: legacyMessages }, return: null };
        const entryFiber = { memoizedProps: { entry: dupEntry, messages: legacyMessages }, return: parentFiber };
        (doc.getElementById('t1') as any).__reactFiber$w5 = { memoizedProps: { messages: legacyMessages }, return: entryFiber };
      }
    );
    expect(dupReply.turns).toHaveLength(0);
  });

  it('isInternalMcpResultPrompt handles embedded triple-backticks inside JSON payloads and rejects unclosed/mixed prompts', () => {
    const withInnerFences = [
      '```cos-mcp-result',
      JSON.stringify({ callId: 'c-fence', ok: true, result: 'Snippet:\n```js\nconst x = 1;\n```\nend' }),
      '```'
    ].join('\n');
    expect(isInternalMcpResultPrompt(withInnerFences)).toBe(true);

    const withTrailingUserProse = `${withInnerFences}\nPlease also check main.ts`;
    expect(isInternalMcpResultPrompt(withTrailingUserProse)).toBe(false);

    const unclosed = '```cos-mcp-result\n{"callId":"c-open","ok":true,"result":"```js\\n1\\n```"}';
    expect(isInternalMcpResultPrompt(unclosed)).toBe(false);
  });

  it('recorder keeps >12 KB ChatGPT answers quoting cos_mcp inline while spilling >12 KB Gemini cos_mcp tool requests at 12,000 chars', async () => {
    dir = await initTempRuntime('gf-w5-recorder-provider-');
    const pad = 'x'.repeat(15_000);
    const quotedCosMcp = `Here is a sample block:\n\n\`\`\`json\n{"cos_mcp":true,"surface":"core","name":"apply_patch","arguments":{"input":"${pad}"}}\n\`\`\``;

    const gptConv = 'aaaaaaaa-7777-4888-9999-bbbbbbbbbbbb';
    const gptRec = await recordChatObservations(
      gptConv,
      [
        { kind: 'user_message', messageId: 'u-gpt', text: 'Show example', time: 1000 },
        { kind: 'assistant_message', messageId: 'a-gpt', text: quotedCosMcp, final: true, state: 'final', time: 1100 }
      ],
      null,
      'chatgpt'
    );
    const gptEvents = await readEvents(gptRec.sessionId!);
    const gptMsg = gptEvents.find((e): e is Extract<SessionEvent, { kind: 'assistant_message' }> =>
      e.kind === 'assistant_message' && e.messageId === 'a-gpt'
    );
    expect(gptMsg?.message.truncated).toBe(false);
    expect(gptMsg?.message.text.length).toBe(quotedCosMcp.length);

    const gemConv = '1234567890abcdef';
    const gemRec = await recordChatObservations(
      gemConv,
      [
        { kind: 'user_message', messageId: 'u-gem', text: 'Edit file', time: 2000 },
        { kind: 'assistant_message', messageId: 'a-gem', text: quotedCosMcp, final: true, state: 'final', time: 2100 }
      ],
      null,
      'gemini'
    );
    const gemEvents = await readEvents(gemRec.sessionId!);
    const gemMsg = gemEvents.find((e): e is Extract<SessionEvent, { kind: 'assistant_message' }> =>
      e.kind === 'assistant_message' && e.messageId === 'a-gem'
    );
    expect(gemMsg?.message.truncated).toBe(true);
    expect(gemMsg?.message.assetId).toBeTruthy();
    expect(gemMsg?.message.text.length).toBeLessThan(quotedCosMcp.length);
    expect(gemMsg?.message.text.length).toBeLessThanOrEqual(12_200);
  });
});
