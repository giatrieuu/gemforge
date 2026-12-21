import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { vi } from 'vitest';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../src/main/version.js';
const backgroundSource = readFileSync('extension/background.js','utf8').replace(/\r\n/g, '\n');

export class FakeStorageArea {
  data: Record<string, unknown>;
  /** Optional quota used to make writes fail the way Chrome does. */
  maxBytes: number | null = null;
  /** Deterministic transient write failure seam for durability/restart regressions. */
  failNextSets = 0;
  /**
   * Optional read latency, in milliseconds.
   *
   * Chrome answers a read from another process, so a read is not instant and two readers
   * do not advance in lockstep. The snapshot is still taken when the read is *issued* —
   * that is the whole point of modelling it: a read issued before someone else's write
   * can be answered after it, and then it carries stale data into live state.
   */
  lagMs = 0;
  /** Per-write completion delay; the snapshot is taken before waiting, like an async IPC write. */
  setDelays: number[] = [];
  private setCount = 0;

  constructor(initial: Record<string, unknown> = {}) {
    this.data = structuredClone(initial);
  }

  async get(keys: string[] | string): Promise<Record<string, unknown>> {
    const wanted = Array.isArray(keys) ? keys : [keys];
    const snapshot = Object.fromEntries(
      wanted.filter((key) => key in this.data).map((key) => [key, structuredClone(this.data[key])])
    );
    if (this.lagMs > 0) await new Promise((resolve) => setTimeout(resolve, this.lagMs));
    return snapshot;
  }

  async set(values: Record<string, unknown>): Promise<void> {
    if (this.failNextSets > 0) {
      this.failNextSets--;
      throw new Error('synthetic storage write failure');
    }
    const next = { ...this.data, ...structuredClone(values) };
    if (this.maxBytes !== null && Buffer.byteLength(JSON.stringify(next), 'utf8') > this.maxBytes) {
      throw new Error('QUOTA_BYTES exceeded');
    }
    const delay = this.setDelays[this.setCount++] ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    this.data = next;
  }

  async remove(keys: string[] | string): Promise<void> {
    const next = { ...this.data };
    for (const key of Array.isArray(keys) ? keys : [keys]) delete next[key];
    this.data = next;
  }
}

export interface WorkerHarness {
  sendPopup(message: Record<string, unknown>): Promise<any>;
  /** Fires tabs.onUpdated with the tab Chrome passes alongside. */
  updateTab(tabId: number, changeInfo: { url?: string; status?: string }, tab: Record<string, unknown>): void;
  send(message: Record<string, unknown>, tabId?: number, documentId?: string, senderUrl?: string): Promise<any>;
  /** Fires Chrome's real tab-close lifecycle event. */
  closeTab(tabId: number): Promise<void>;
  /** Fires only Chrome's navigation-start signal, without inventing a replacement document. */
  startTabNavigation(tabId: number, url?: string): Promise<void>;
  /** Completes navigation with no URL, as Chrome does outside granted hosts. */
  completeTabNavigation(tabId: number): Promise<void>;
  /** Fires Chrome's tab URL-change lifecycle event. */
  navigateTab(tabId: number, url: string): Promise<void>;
  /** Fires the extension install/update lifecycle event. */
  installed(reason?: string): Promise<void>;
  startup(): Promise<void>;
  /** Fires the periodic maintenance alarm this worker schedules for itself. */
  fireAlarm(name?: string): Promise<void>;
  focusWindow(windowId: number): Promise<void>;
  /** Registers the browser document that owns subsequent tab-scoped messages. */
  registerTab(tabId: number, documentId?: string, senderUrl?: string): Promise<any>;
  /** Fires Chrome's tab-created lifecycle event, the way opening a link in a new tab does. */
  createTab(tab: { id: number; url?: string; pendingUrl?: string; autoDiscardable?: boolean }): Promise<void>;
  tabsCreate: ReturnType<typeof vi.fn>;
  tabsQuery: ReturnType<typeof vi.fn>;
  tabsUpdate: ReturnType<typeof vi.fn>;
  tabsSendMessage: ReturnType<typeof vi.fn>;
  tabsRemove: ReturnType<typeof vi.fn>;
  tabsReload: ReturnType<typeof vi.fn>;
  windowsUpdate: ReturnType<typeof vi.fn>;
  tabGroupsUpdate: ReturnType<typeof vi.fn>;
  tabsGroup: ReturnType<typeof vi.fn> | undefined;
  scriptingExecuteScript: ReturnType<typeof vi.fn>;
  scriptingInsertCSS: ReturnType<typeof vi.fn>;
  alarmCreate: ReturnType<typeof vi.fn>;
  alarmClear: ReturnType<typeof vi.fn>;
}

export function response(status: number, data: unknown) {
  const body =
    data && typeof data === 'object' && (data as Record<string, unknown>).app === 'gemforge'
      ? { bridge: BRIDGE_PROTOCOL, compatible: true, ...structuredClone(data as Record<string, unknown>) }
      : structuredClone(data);
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return structuredClone(body);
    }
  };
}

export function loadWorker(options: {
  loopbackPort?: number;
  local: FakeStorageArea;
  session: FakeStorageArea;
  cookies?: { getAllCookieStores(): Promise<any[]>; getAll(filter: unknown): Promise<any[]> };
  permissions?: { contains(filter: unknown): Promise<boolean> };
  action?: Record<string, (...args: any[]) => Promise<unknown>>;
  fetch?: (input: string, init?: Record<string, unknown>) => Promise<ReturnType<typeof response>>;
  tabsGet?: (tabId: number) => Promise<{ id?: number; url?: string; pendingUrl?: string; status?: string; autoDiscardable?: boolean }>;
  tabsQuery?: () => Promise<
    Array<{ id?: number; windowId?: number; url?: string; pendingUrl?: string; status?: string; autoDiscardable?: boolean; active?: boolean; discarded?: boolean; frozen?: boolean }>
  >;
  tabsSendMessage?: (tabId: number, message: Record<string, unknown>) => Promise<unknown>;
  windowsGet?: (windowId: number) => Promise<{ focused?: boolean }>;
  /** A Chrome debugger API: the worker then keeps background tabs rendering with the real active-tabs.js. */
  debuggerApi?: Record<string, unknown>;
  /** Optional real-shape fake for an authenticated, already-paired MV3 socket. */
  webSocketClass?: unknown;
  /** Chrome's tab-group API with these groups; omitted, the browser has none. */
  tabGroups?: Array<{ id: number; windowId: number; title?: string; collapsed?: boolean }>;
  clock?: { Date?: DateConstructor; setTimeout?: typeof setTimeout; clearTimeout?: typeof clearTimeout };
  WebSocket?: unknown;
}): WorkerHarness {
  let listener: ((message: any, sender: any, sendResponse: (value: any) => void) => boolean) | null = null;
  const tabRemovedListeners: Array<(tabId: number) => void> = [];
  const tabCreatedListeners: Array<(tab: { id?: number; url?: string; pendingUrl?: string }) => void> = [];
  const tabUpdatedListeners: Array<(tabId: number, changeInfo: { url?: string; status?: string }, tab?: Record<string, unknown>) => void> = [];
  const installedListeners: Array<(details: { reason: string }) => void> = [];
  const startupListeners: Array<() => void> = [];
  const alarmListeners: Array<(alarm: { name: string }) => void> = [];
  const focusListeners: Array<(windowId: number) => void> = [];
  const knownTabs = new Map<
    number,
    { id: number; windowId: number; url?: string; pendingUrl?: string; autoDiscardable?: boolean }
  >();
  const tabsCreate = vi.fn(async ({ url, windowId = 7 }: { url?: string; windowId?: number } = {}) => {
    knownTabs.set(99, { id: 99, windowId, ...(url ? { url } : {}) });
    return { id: 99, windowId };
  });
  const tabsQuery = vi.fn(options.tabsQuery ?? (async () => [...knownTabs.values()]));
  const tabsUpdate = vi.fn(async (id: number, properties: { autoDiscardable?: boolean } = {}) => {
    const tab = knownTabs.get(id);
    if (tab && typeof properties.autoDiscardable === 'boolean') tab.autoDiscardable = properties.autoDiscardable;
    return { id, windowId: 7, ...properties };
  });
  const tabsSendMessage = vi.fn(options.tabsSendMessage ?? (async () => ({ ok: true })));
  const tabsRemove = vi.fn(async () => undefined);
  const tabsReload = vi.fn(async () => undefined);
  const scriptingExecuteScript = vi.fn(async () => []);
  const scriptingInsertCSS = vi.fn(async () => undefined);
  const alarmCreate = vi.fn(() => undefined);
  const alarmClear = vi.fn(async () => true);
  const windowsUpdate = vi.fn(async () => ({ id: 7 }));
  const groups = new Map((options.tabGroups ?? []).map(group => [group.id, { title: '', collapsed: false, ...group }]));
  const tabGroupsUpdate = vi.fn(async (id: number, properties: Record<string, unknown>) => {
    const group = groups.get(id);
    if (!group) throw new Error(`No group with id: ${id}.`);
    Object.assign(group, properties);
    return { ...group };
  });
  const groupApi = options.tabGroups ? {
    tabGroups: {
      get: async (id: number) => { const group = groups.get(id); if (!group) throw new Error(`No group with id: ${id}.`); return { ...group }; },
      update: tabGroupsUpdate,
      query: async () => [...groups.values()].map(group => ({ ...group }))
    },
    group: vi.fn(async (properties: { groupId?: number }) => properties.groupId ?? 999),
    getLastFocused: async () => ({ id: 7, type: 'normal' }),
    getAll: async () => [{ id: 7, type: 'normal' }]
  } : null;
  const documentNumbers = new Map<number, number>();
  const currentDocuments = new Map<number, string>();
  const documentFor = (tabId: number): string => {
    const current = currentDocuments.get(tabId);
    if (current) return current;
    const created = `document-${tabId}-0`;
    currentDocuments.set(tabId, created);
    documentNumbers.set(tabId, 0);
    return created;
  };
  const chrome = {
    cookies: options.cookies,
    permissions: options.permissions,
    action: options.action,
    storage: { local: options.local, session: options.session },
    runtime: {
      id: 'abcdefghijklmnopabcdefghijklmnop',
      getURL: (file: string) => {
        if (file === 'build-stamp.txt') throw new Error('No packaged stamp in this fixture');
        return `chrome-extension://abcdefghijklmnopabcdefghijklmnop/${file}`;
      },
      getManifest: () => ({ version: options.loopbackPort === undefined ? '1.6.0' : APP_VERSION }),
      onMessage: {
        addListener(fn: typeof listener) {
          listener = fn;
        }
      },
      onInstalled: {
        addListener(fn: (details: { reason: string }) => void) {
          installedListeners.push(fn);
        }
      },
      onStartup: { addListener(fn: () => void) { startupListeners.push(fn); } }
    },
    windows: { update: windowsUpdate, get: options.windowsGet ?? (async () => ({ focused: true })),
      onFocusChanged: { addListener(fn: (windowId: number) => void) { focusListeners.push(fn); } },
      ...(groupApi ? { getLastFocused: groupApi.getLastFocused, getAll: groupApi.getAll } : {}) },
    ...(groupApi ? { tabGroups: groupApi.tabGroups } : {}),
    scripting: {
      executeScript: scriptingExecuteScript,
      insertCSS: scriptingInsertCSS
    },
    alarms: {
      create: alarmCreate,
      clear: alarmClear,
      onAlarm: {
        addListener(fn: (alarm: { name: string }) => void) {
          alarmListeners.push(fn);
        }
      }
    },
    tabs: {
      create: tabsCreate,
      query: tabsQuery,
      update: tabsUpdate,
      get: options.tabsGet ?? vi.fn(async () => {
        throw new Error('tab state unavailable in this harness');
      }),
      sendMessage: tabsSendMessage,
      ...(groupApi ? { group: groupApi.group } : {}),
      remove: tabsRemove,
      reload: tabsReload,
      onCreated: {
        addListener(fn: (tab: { id?: number; url?: string; pendingUrl?: string }) => void) {
          tabCreatedListeners.push(fn);
        }
      },
      onRemoved: {
        addListener(fn: (tabId: number) => void) {
          tabRemovedListeners.push(fn);
        }
      },
      onUpdated: {
        addListener(fn: (tabId: number, changeInfo: { url?: string; status?: string }, tab?: Record<string, unknown>) => void) {
          tabUpdatedListeners.push(fn);
        }
      }
    }
  };
  const fetch = options.fetch ?? (async () => response(503, {}));
  // This legacy VM harness exercises non-debugger hosts. The real MV3 entry fixture
  // separately loads the unchanged module graph and verifies browser registration.
  if (options.debuggerApi) (chrome as Record<string, unknown>).debugger = options.debuggerApi;
  const activeTabsSource = options.debuggerApi ? readFileSync('extension/active-tabs.js', 'utf8').replace('export function', 'function') : '';
  const source = options.loopbackPort === undefined ? backgroundSource : backgroundSource.replace(/const PORTS = \[[^\]]+\];/, `const PORTS = [${options.loopbackPort}];`);
  vm.runInNewContext(activeTabsSource + source.replace(/^import .*$/gm, ''), {
    // The browser-control module is imported in the real worker; with a debugger it is asked for one.
    ...(options.debuggerApi ? { createBrowserControl: () => ({ pump: async () => undefined, event: async () => undefined }) } : {}),
    ...(options.WebSocket ? { WebSocket: options.WebSocket } : {}),
    ...(options.clock?.Date ? { Date: options.clock.Date } : {}),
    chrome,
    fetch,
    ...(options.webSocketClass ? { WebSocket: options.webSocketClass } : {}),
    AbortController,
    setTimeout: options.clock?.setTimeout ?? setTimeout,
    clearTimeout: options.clock?.clearTimeout ?? clearTimeout,
    URL,
    URLSearchParams,
    TextEncoder,
    crypto: globalThis.crypto,
    console
  }, { filename: 'background.js' });
  if (!listener) throw new Error('background.js did not register a message listener');

  return {
    updateTab: (tabId, changeInfo, tab) => { for (const fn of tabUpdatedListeners) fn(tabId, changeInfo, tab); },
    sendPopup: message => new Promise(resolve => {
      listener!(message, { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve);
    }),
    tabsCreate,
    tabsQuery,
    tabsUpdate,
    tabsSendMessage,
    tabsRemove,
    tabsReload,
    windowsUpdate,
    tabGroupsUpdate,
    tabsGroup: groupApi?.group,
    scriptingExecuteScript,
    scriptingInsertCSS,
    alarmCreate,
    alarmClear,
    async fireAlarm(name = 'clf-bridge-drain') {
      for (const fn of alarmListeners) fn({ name });
      for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async focusWindow(windowId: number) {
      for (const fn of focusListeners) fn(windowId);
      await new Promise(resolve => setTimeout(resolve, 0));
    },
    async startup() {
      for (const fn of startupListeners) fn();
      for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async installed(reason = 'update') {
      for (const fn of installedListeners) fn({ reason });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async createTab(tab: { id: number; url?: string; pendingUrl?: string; autoDiscardable?: boolean }) {
      knownTabs.set(tab.id, {
        id: tab.id,
        windowId: 7,
        ...(tab.url ? { url: tab.url } : {}),
        ...(tab.pendingUrl ? { pendingUrl: tab.pendingUrl } : {}),
        autoDiscardable: tab.autoDiscardable ?? true
      });
      for (const fn of tabCreatedListeners) fn(tab);
      for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async closeTab(tabId: number) {
      knownTabs.delete(tabId);
      for (const fn of tabRemovedListeners) fn(tabId);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async startTabNavigation(tabId: number, url?: string) {
      for (const fn of tabUpdatedListeners) fn(tabId, { ...(url ? { url } : {}), status: 'loading' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    async completeTabNavigation(tabId: number) {
      for (const fn of tabUpdatedListeners) fn(tabId, { status: 'complete' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    registerTab(tabId, documentId = documentFor(tabId)) {
      return new Promise((resolve, reject) => {
        try {
          const keep = listener!(
            { type: 'register_document' },
            { tab: { id: tabId }, documentId, frameId: 0 },
            resolve
          );
          if (keep !== true) reject(new Error('listener did not keep the response channel open'));
        } catch (err) {
          reject(err);
        }
      });
    },
    async navigateTab(tabId: number, url: string) {
      knownTabs.set(tabId, { id: tabId, windowId: 7, url });
      const chatGpt = /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)(?:\/|$)/i.test(url);
      for (const fn of tabUpdatedListeners) fn(tabId, { url, ...(chatGpt ? { status: 'loading' } : {}) });
      let newDocument: string | null = null;
      if (chatGpt) {
        const next = (documentNumbers.get(tabId) ?? 0) + 1;
        documentNumbers.set(tabId, next);
        newDocument = `document-${tabId}-${next}`;
        currentDocuments.set(tabId, newDocument);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Static content injection registers the new ChatGPT document before its normal page
      // traffic. Model that handshake here rather than letting a later bind implicitly clear
      // a terminal lease.
      if (newDocument) {
        await new Promise((resolve, reject) => {
          try {
            const keep = listener!(
              { type: 'register_document' },
              { tab: { id: tabId }, documentId: newDocument, frameId: 0 },
              resolve
            );
            if (keep !== true) reject(new Error('listener did not keep the response channel open'));
          } catch (err) {
            reject(err);
          }
        });
      }
    },
    send(message, tabId = 1, documentId = documentFor(tabId), senderUrl) {
      if (message.type === 'bind' && typeof message.conversationId === 'string') {
        knownTabs.set(tabId, {
          ...knownTabs.get(tabId),
          id: tabId,
          windowId: 7,
          url: `https://chatgpt.com/c/${message.conversationId}`,
          autoDiscardable: knownTabs.get(tabId)?.autoDiscardable ?? true
        });
      }
      return new Promise((resolve, reject) => {
        try {
          const keep = listener!(message, { tab: { id: tabId }, documentId, frameId: 0, url: senderUrl }, resolve);
          if (keep !== true) reject(new Error('listener did not keep the response channel open'));
        } catch (err) {
          reject(err);
        }
      });
    }
  };
}

