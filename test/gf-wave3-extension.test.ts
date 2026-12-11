import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const backgroundSource = readFileSync('extension/background.js', 'utf8');
const chatgptDomSource = readFileSync('extension/chatgpt-dom.js', 'utf8');
const contentSource = readFileSync('extension/content.js', 'utf8');
const browserControlSource = readFileSync('extension/browser-control.js', 'utf8')
  .replace(/^import .*\n/, '')
  .replace('export function ', 'function ');
const activeTabsSource = readFileSync('extension/active-tabs.js', 'utf8')
  .replace('export function ', 'function ');

afterEach(() => {
  vi.useRealTimers();
});

const hexId = (n: number) => n.toString(16).padStart(16, '0');
const geminiUrl = (id: string, suffix = '') => `https://gemini.google.com/app/${id}${suffix}`;

function sliceBackground(startMarker: string, endMarker: string) {
  const start = backgroundSource.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = backgroundSource.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return backgroundSource.slice(start, end);
}

describe('Wave 3 Track 3 — discardIdleGeminiTabs', () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;

  type FakeTab = {
    id: number;
    windowId: number;
    url: string;
    active?: boolean;
    discarded?: boolean;
    pinned?: boolean;
    incognito?: boolean;
    audible?: boolean;
    pendingUrl?: string;
    status?: string;
    autoDiscardable?: boolean;
    lastAccessed?: number;
  };

  function makeDiscardHarness(options: {
    tabs: FakeTab[];
    windows?: Record<number, { id: number; focused: boolean; state?: string }>;
    enrolledWindowId?: number | null;
    ownedTabs?: number[];
    discardProtected?: Record<string, unknown>;
    journalCounts?: Record<string, number>;
    safeByTab?: Record<number, boolean>;
    inputOpenings?: Record<string, { tab: number }>;
    stopOpenings?: Record<string, { tab: number; expiresAt?: number }>;
    onTabReply?: (id: number, byId: Map<number, FakeTab>) => void;
    discardImpl?: (id: number, byId: Map<number, FakeTab>) => Promise<FakeTab | undefined>;
    syncGeminiOwnedTab?: (tabId: number, windowId: number, present: boolean) => Promise<void>;
    now?: number;
  }) {
    const now = options.now ?? NOW;
    const byId = new Map(options.tabs.map(t => [t.id, { ...t }]));
    const discard = vi.fn(async (id: number) => {
      if (options.discardImpl) return options.discardImpl(id, byId);
      const t = byId.get(id);
      if (t) t.discarded = true;
      return t ? { ...t } : undefined;
    });
    const tabReply = vi.fn(async (id: number, message: { conversationId?: string }) => {
      options.onTabReply?.(id, byId);
      return {
        safe: options.safeByTab?.[id] ?? true,
        conversationId: message.conversationId,
        navigationEpoch: 0
      };
    });
    const tabsQuery = vi.fn(async (filter: { windowId?: number } = {}) =>
      [...byId.values()]
        .filter(t => filter.windowId === undefined || t.windowId === filter.windowId)
        .map(t => ({ ...t }))
    );
    const windows = options.windows ?? {};
    const code = sliceBackground('const GEMINI_IDLE_DISCARD_MS =', '\n/**\n * Pairs a worker');
    const context = vm.createContext({
      Date: { now: () => now },
      cleanConversationId: (raw: unknown) => typeof raw === 'string' && raw ? raw.trim().toLowerCase() : null,
      isGeminiUrl: (url: unknown) => typeof url === 'string' && url.startsWith('https://gemini.google.com/'),
      conversationFromUrl: (url: unknown) => {
        if (typeof url !== 'string') return null;
        const m = /^https:\/\/gemini\.google\.com\/app\/([0-9a-f]{16})(?:[/?#]|$)/i.exec(url);
        return m ? m[1]!.toLowerCase() : null;
      },
      tabDocuments: Object.fromEntries(options.tabs.map(t => [String(t.id), `doc-${t.id}`])),
      tabEpochs: Object.fromEntries(options.tabs.map(t => [String(t.id), 0])),
      ownsDocument: (source: { tab: number; documentId?: string }) => Boolean(source.documentId && byId.has(source.tab)),
      journalCountForConversation: (id: string) => options.journalCounts?.[id] ?? 0,
      serializeTab: (_id: number, fn: () => Promise<unknown>) => fn(),
      activeTabs: { owns: (id: number) => (options.ownedTabs ?? []).includes(id) },
      discardProtectedTabs: options.discardProtected ?? {},
      inputOpenings: options.inputOpenings ?? {},
      stopOpenings: options.stopOpenings ?? {},
      commandRenderScopes: new Set<string>(),
      geminiOwnedWindowId: options.enrolledWindowId ?? null,
      ...(options.syncGeminiOwnedTab ? { syncGeminiOwnedTab: options.syncGeminiOwnedTab } : {}),
      tabReply,
      chrome: {
        tabs: {
          discard,
          query: tabsQuery,
          get: vi.fn(async (id: number) => ({ ...byId.get(id)! }))
        },
        windows: {
          get: vi.fn(async (windowId: number) => windows[windowId] ?? { id: windowId, focused: false, state: 'normal' })
        }
      }
    });
    const discardIdleGeminiTabs = vm.runInContext(`${code}\ndiscardIdleGeminiTabs`, context) as (
      tabs: FakeTab[],
      policy?: Record<string, unknown>
    ) => Promise<number[]>;
    return { discardIdleGeminiTabs, discard, tabReply, tabsQuery, byId };
  }

  it('discards old idle non-worker Gemini tabs beyond active Prime + 2 most recent', async () => {
    const tabs: FakeTab[] = [
      { id: 1, windowId: 10, url: geminiUrl(hexId(1)), active: true, lastAccessed: NOW - 1 * MIN }, // Prime (nonDiscardable)
      { id: 2, windowId: 10, url: geminiUrl(hexId(2)), lastAccessed: NOW - 12 * MIN }, // recent #1
      { id: 3, windowId: 10, url: geminiUrl(hexId(3)), lastAccessed: NOW - 15 * MIN }, // recent #2
      { id: 4, windowId: 10, url: geminiUrl(hexId(4)), lastAccessed: NOW - 25 * MIN }, // candidate (newer)
      { id: 5, windowId: 10, url: geminiUrl(hexId(5)), lastAccessed: NOW - 40 * MIN }  // candidate (oldest)
    ];
    const { discardIdleGeminiTabs, discard } = makeDiscardHarness({
      tabs,
      enrolledWindowId: 10,
      windows: { 10: { id: 10, focused: false, state: 'normal' } }
    });
    const discarded = await discardIdleGeminiTabs(tabs, {
      nonDiscardableConversations: [hexId(1)]
    });
    expect(discarded).toEqual([5, 4]);
    expect(discard.mock.calls).toEqual([[5], [4]]);
  });

  it('respects nonDiscardable, activeTabs, discardProtectedTabs, draft-check, journal, opening markers, workers, fresh tabs, and focused active tab', async () => {
    const tabs: FakeTab[] = [
      { id: 1, windowId: 10, url: geminiUrl(hexId(1)), lastAccessed: NOW - 1 * MIN },  // recent #1
      { id: 2, windowId: 10, url: geminiUrl(hexId(2)), lastAccessed: NOW - 2 * MIN },  // recent #2
      { id: 3, windowId: 10, url: geminiUrl(hexId(3)), lastAccessed: NOW - 30 * MIN }, // nonDiscardable
      { id: 4, windowId: 10, url: geminiUrl(hexId(4)), lastAccessed: NOW - 30 * MIN }, // activeTabs.owns
      { id: 5, windowId: 10, url: geminiUrl(hexId(5)), lastAccessed: NOW - 30 * MIN }, // discardProtectedTabs
      { id: 6, windowId: 10, url: geminiUrl(hexId(6)), lastAccessed: NOW - 30 * MIN }, // draft safe: false
      { id: 7, windowId: 10, url: geminiUrl(hexId(7)), lastAccessed: NOW - 30 * MIN }, // pending journal
      { id: 8, windowId: 10, url: geminiUrl(hexId(8), '?cos-input=abc'), lastAccessed: NOW - 30 * MIN }, // opening marker
      { id: 9, windowId: 10, url: geminiUrl(hexId(9)), lastAccessed: NOW - 30 * MIN }, // worker chat
      { id: 10, windowId: 10, url: geminiUrl(hexId(10)) },                             // no lastAccessed proof
      { id: 11, windowId: 10, url: geminiUrl(hexId(11)), lastAccessed: NOW - 5 * MIN }, // under 10m threshold
      { id: 12, windowId: 20, url: geminiUrl(hexId(12)), active: true, lastAccessed: NOW - 30 * MIN }, // active in focused window
      { id: 13, windowId: 10, url: geminiUrl(hexId(13)), audible: true, lastAccessed: NOW - 30 * MIN }, // audible
      { id: 14, windowId: 10, url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', lastAccessed: NOW - 60 * MIN }, // non-Gemini
      { id: 15, windowId: 10, url: geminiUrl(hexId(15)), lastAccessed: NOW - 45 * MIN } // ONLY eligible candidate
    ];
    const { discardIdleGeminiTabs, discard } = makeDiscardHarness({
      tabs,
      enrolledWindowId: 10,
      ownedTabs: [4],
      discardProtected: { '5': true },
      safeByTab: { 6: false },
      journalCounts: { [hexId(7)]: 2 },
      windows: {
        10: { id: 10, focused: false, state: 'normal' },
        20: { id: 20, focused: true, state: 'normal' }
      }
    });
    const discarded = await discardIdleGeminiTabs(tabs, {
      nonDiscardableConversations: [hexId(3)],
      workerConversations: [hexId(9)]
    });
    expect(discarded).toEqual([15]);
    expect(discard.mock.calls).toEqual([[15]]);
  });

  it('NEVER discards the last loaded tab in the enrolled dedicated Gemini window', async () => {
    const tabs: FakeTab[] = [
      // 2 recent tabs live in another window (window 20)
      { id: 1, windowId: 20, url: geminiUrl(hexId(1)), lastAccessed: NOW - 1 * MIN },
      { id: 2, windowId: 20, url: geminiUrl(hexId(2)), lastAccessed: NOW - 2 * MIN },
      // Only 1 loaded tab exists in the enrolled dedicated Gemini window (window 10)
      { id: 3, windowId: 10, url: geminiUrl(hexId(3)), active: false, lastAccessed: NOW - 60 * MIN }
    ];
    const { discardIdleGeminiTabs, discard } = makeDiscardHarness({
      tabs,
      enrolledWindowId: 10,
      windows: {
        10: { id: 10, focused: false, state: 'normal' },
        20: { id: 20, focused: false, state: 'normal' }
      }
    });
    const discarded = await discardIdleGeminiTabs(tabs, {});
    expect(discarded).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
  });

  it('protects primeConversations, primeConversationId, workerConversations, and skips active tabs without sending clf-tab-close-check RPCs', async () => {
    const tabs: FakeTab[] = [
      { id: 1, windowId: 10, url: geminiUrl(hexId(1)), lastAccessed: NOW - 1 * MIN },  // recent #1
      { id: 2, windowId: 10, url: geminiUrl(hexId(2)), lastAccessed: NOW - 2 * MIN },  // recent #2
      { id: 3, windowId: 10, url: geminiUrl(hexId(3)), lastAccessed: NOW - 40 * MIN }, // primeConversations[0]
      { id: 4, windowId: 10, url: geminiUrl(hexId(4)), lastAccessed: NOW - 40 * MIN }, // primeConversationId
      { id: 5, windowId: 10, url: geminiUrl(hexId(5)), lastAccessed: NOW - 40 * MIN }, // workerConversations[0]
      { id: 6, windowId: 10, url: geminiUrl(hexId(6)), active: true, lastAccessed: NOW - 40 * MIN }, // active in unfocused window
      { id: 7, windowId: 10, url: geminiUrl(hexId(7)), lastAccessed: NOW - 50 * MIN }  // eligible
    ];
    const { discardIdleGeminiTabs, discard, tabReply } = makeDiscardHarness({
      tabs,
      enrolledWindowId: 10,
      windows: { 10: { id: 10, focused: false, state: 'normal' } }
    });
    const discarded = await discardIdleGeminiTabs(tabs, {
      primeConversations: [hexId(3)],
      primeConversationId: hexId(4),
      workerConversations: [hexId(5)]
    });
    expect(discarded).toEqual([7]);
    expect(discard.mock.calls).toEqual([[7]]);
    // Tab 6 (active in unfocused window) must be skipped early without a clf-tab-close-check RPC
    expect(tabReply.mock.calls.map(call => call[0])).toEqual([7]);
  });

  it('re-queries enrolled window tabs inside serializeTab before discarding so concurrent closes/discards cannot empty it', async () => {
    const tabs: FakeTab[] = [
      { id: 1, windowId: 20, url: geminiUrl(hexId(1)), lastAccessed: NOW - 1 * MIN },
      { id: 2, windowId: 20, url: geminiUrl(hexId(2)), lastAccessed: NOW - 2 * MIN },
      { id: 3, windowId: 10, url: geminiUrl(hexId(3)), lastAccessed: NOW - 20 * MIN }, // initially loaded in enrolled window
      { id: 4, windowId: 10, url: geminiUrl(hexId(4)), lastAccessed: NOW - 40 * MIN }  // candidate in enrolled window
    ];
    const { discardIdleGeminiTabs, discard, tabsQuery } = makeDiscardHarness({
      tabs,
      enrolledWindowId: 10,
      windows: {
        10: { id: 10, focused: false, state: 'normal' },
        20: { id: 20, focused: false, state: 'normal' }
      },
      onTabReply: (_id, byId) => {
        // Tab 3 is discarded concurrently while clf-tab-close-check is in flight on tab 4
        const sibling = byId.get(3);
        if (sibling) sibling.discarded = true;
      }
    });
    const discarded = await discardIdleGeminiTabs(tabs, {});
    expect(tabsQuery).toHaveBeenCalledWith({ windowId: 10 });
    expect(discarded).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
  });

  it('treats undefined discard return as not discarded, and adds replacement tab ID before removing old ID', async () => {
    const tabs: FakeTab[] = [
      { id: 1, windowId: 10, url: geminiUrl(hexId(1)), lastAccessed: NOW - 1 * MIN },
      { id: 2, windowId: 10, url: geminiUrl(hexId(2)), lastAccessed: NOW - 2 * MIN },
      { id: 3, windowId: 10, url: geminiUrl(hexId(3)), lastAccessed: NOW - 30 * MIN }, // discard returns undefined
      { id: 4, windowId: 10, url: geminiUrl(hexId(4)), lastAccessed: NOW - 40 * MIN }  // discard returns replacement id 404
    ];
    const syncOrder: Array<[number, number, boolean]> = [];
    const { discardIdleGeminiTabs } = makeDiscardHarness({
      tabs,
      enrolledWindowId: 10,
      windows: { 10: { id: 10, focused: false, state: 'normal' } },
      discardImpl: async (id, byId) => {
        if (id === 3) return undefined;
        const old = byId.get(id)!;
        byId.delete(id);
        const replacement: FakeTab = { ...old, id: 404, windowId: 10, discarded: true };
        byId.set(404, replacement);
        return { ...replacement };
      },
      syncGeminiOwnedTab: async (tabId, windowId, present) => {
        syncOrder.push([tabId, windowId, present]);
      }
    });
    const discarded = await discardIdleGeminiTabs(tabs, {});
    expect(discarded).toEqual([4]);
    expect(syncOrder).toEqual([
      [404, 10, true],
      [4, 10, false]
    ]);
  });
});

describe('Wave 3 Track 3 — pruneManagedTabs background-window reading() check', () => {
  const NOW = 1_800_000_000_000;
  const chatId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  async function runPrune(windowInfo: { id: number; focused: boolean; state: string }, options: { bgWindowId?: number | null; lastAccessed?: number } = {}) {
    const tab = {
      id: 71,
      windowId: windowInfo.id,
      url: `https://chatgpt.com/c/${chatId}`,
      active: true,
      pinned: false,
      lastAccessed: options.lastAccessed ?? (NOW - 600_000)
    };
    const remove = vi.fn(async () => undefined);
    const code = sliceBackground('async function pruneManagedTabs(', '\nconst GEMINI_IDLE_DISCARD_MS =');
    const prune = vm.runInNewContext(`${code}\npruneManagedTabs`, {
      serializeTab: (_id: number, run: () => Promise<unknown>) => run(),
      tabRemovals: {},
      persistLive: async () => undefined,
      Date: { now: () => NOW },
      cleanConversationId: (id: string) => id,
      conversationForTab: () => chatId,
      conversationFromUrl: (url: string) => url.split('/c/')[1],
      tabDocuments: { '71': 'doc' },
      tabEpochs: { '71': 0 },
      isGeminiUrl: () => false,
      ownsDocument: () => true,
      journalCountForConversation: () => 0,
      storedBackgroundWindow: async () => (options.bgWindowId ? { id: options.bgWindowId } : null),
      tabReply: async () => ({ safe: true, conversationId: chatId, navigationEpoch: 0 }),
      chrome: {
        tabs: { get: async () => ({ ...tab }), remove },
        windows: { get: async () => windowInfo }
      }
    });
    await prune(
      [tab],
      {
        managedConversations: [chatId],
        idleCloseAfterMs: 300_000,
        conversationActivityAt: { [chatId]: NOW - 600_000 }
      },
      new Set(),
      new Set([chatId])
    );
    return remove;
  }

  it('closes an old idle active tab in a minimized window or unfocused app background window, while keeping a focused active tab', async () => {
    expect((await runPrune({ id: 7, focused: true, state: 'normal' })).mock.calls).toEqual([]);
    expect((await runPrune({ id: 7, focused: false, state: 'normal' })).mock.calls).toEqual([]);
    expect((await runPrune({ id: 7, focused: false, state: 'minimized' })).mock.calls).toEqual([[71]]);
    expect((await runPrune({ id: 9, focused: false, state: 'normal' }, { bgWindowId: 9 })).mock.calls).toEqual([[71]]);
    // Still protected if recently accessed within idleCloseAfterMs
    expect((await runPrune({ id: 7, focused: false, state: 'minimized' }, { lastAccessed: NOW - 10_000 })).mock.calls).toEqual([]);
  });

  it('bypasses windowCache inside serializeTab when the window unminimizes while tabReply is in flight', async () => {
    const tab = {
      id: 71,
      windowId: 7,
      url: `https://chatgpt.com/c/${chatId}`,
      active: true,
      pinned: false,
      lastAccessed: NOW - 600_000
    };
    let winState = { id: 7, focused: false, state: 'minimized' };
    const remove = vi.fn(async () => undefined);
    const windowsGet = vi.fn(async () => ({ ...winState }));
    const code = sliceBackground('async function pruneManagedTabs(', '\nconst GEMINI_IDLE_DISCARD_MS =');
    const prune = vm.runInNewContext(`${code}\npruneManagedTabs`, {
      serializeTab: (_id: number, run: () => Promise<unknown>) => run(),
      tabRemovals: {},
      persistLive: async () => undefined,
      Date: { now: () => NOW },
      cleanConversationId: (id: string) => id,
      conversationForTab: () => chatId,
      conversationFromUrl: (url: string) => url.split('/c/')[1],
      tabDocuments: { '71': 'doc' },
      tabEpochs: { '71': 0 },
      isGeminiUrl: () => false,
      ownsDocument: () => true,
      journalCountForConversation: () => 0,
      storedBackgroundWindow: async () => null,
      tabReply: async () => {
        // User unminimizes & focuses the window while close-check RPC is in flight
        winState = { id: 7, focused: true, state: 'normal' };
        return { safe: true, conversationId: chatId, navigationEpoch: 0 };
      },
      chrome: {
        tabs: { get: async () => ({ ...tab }), remove },
        windows: { get: windowsGet }
      }
    });
    await prune(
      [tab],
      {
        managedConversations: [chatId],
        idleCloseAfterMs: 300_000,
        conversationActivityAt: { [chatId]: NOW - 600_000 }
      },
      new Set(),
      new Set([chatId])
    );
    expect(windowsGet).toHaveBeenCalledTimes(2);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('Wave 3 Track 3 — syncKeepAwake Web Lock scoping', () => {
  it('holds keep-awake locks only for active/opening/owned/protected grouped tabs when policy is known', async () => {
    const code = sliceBackground('function tabNeedsKeepAwake(', '\nasync function revealGeminiChats(');
    const keepAwakeStore: Record<string, string> = { '1': 'd1', '2': 'd2', '3': 'd3', '4': 'd4', '5': 'd5' };
    const sent: Array<[number, boolean]> = [];
    const context = vm.createContext({
      keepAwakeTabs: keepAwakeStore,
      keepAwakeState: async () => keepAwakeStore,
      noteKeepAwake: async (id: number, doc: string | null, on: boolean) => {
        if (on && doc) keepAwakeStore[String(id)] = doc;
        else delete keepAwakeStore[String(id)];
      },
      groupsAvailable: () => true,
      storedBackgroundGroup: async () => ({ id: 50, collapsed: true }),
      groupOpenedForWake: null,
      tabDocuments: { '1': 'd1', '2': 'd2', '3': 'd3', '4': 'd4', '5': 'd5' },
      conversationForTab: (tab: { url: string }) => /\/c\/([^?]+)/.exec(tab.url)?.[1] ?? null,
      activeTabs: { owns: (id: number) => id === 3 },
      discardProtectedTabs: { '4': true },
      tabReply: async (tabId: number, msg: { on: boolean }) => {
        sent.push([tabId, msg.on]);
        return { ok: true };
      },
      chrome: { tabGroups: { update: vi.fn(async () => undefined) } }
    });
    const syncKeepAwake = vm.runInContext(`${code}\nsyncKeepAwake`, context);
    const tabs = [
      { id: 1, groupId: 50, url: 'https://chatgpt.com/c/active-chat' },          // in nonDiscardable
      { id: 2, groupId: 50, url: 'https://chatgpt.com/?cos-input=uuid-1' },      // opening URL
      { id: 3, groupId: 50, url: 'https://chatgpt.com/c/leased-chat' },          // activeTabs.owns
      { id: 4, groupId: 50, url: 'https://chatgpt.com/c/protected-chat' },       // discardProtectedTabs
      { id: 5, groupId: 50, url: 'https://chatgpt.com/c/idle-chat' }             // completely idle!
    ];
    await syncKeepAwake(tabs, true, new Set(['active-chat']));
    expect(sent).toEqual([[5, false]]);
    expect(Object.keys(keepAwakeStore).sort()).toEqual(['1', '2', '3', '4']);
  });

  it('keeps preparing inputOpenings, unexpired stopOpenings, and pending journal tabs awake while releasing expired stops', async () => {
    const now = 1_800_000_000_000;
    const code = sliceBackground('function tabNeedsKeepAwake(', '\nasync function revealGeminiChats(');
    const keepAwakeStore: Record<string, string> = { '1': 'd1', '2': 'd2', '3': 'd3', '4': 'd4' };
    const sent: Array<[number, boolean]> = [];
    const context = vm.createContext({
      Date: { now: () => now },
      keepAwakeTabs: keepAwakeStore,
      keepAwakeState: async () => keepAwakeStore,
      noteKeepAwake: async (id: number, doc: string | null, on: boolean) => {
        if (on && doc) keepAwakeStore[String(id)] = doc;
        else delete keepAwakeStore[String(id)];
      },
      groupsAvailable: () => true,
      storedBackgroundGroup: async () => ({ id: 50, collapsed: true }),
      groupOpenedForWake: null,
      tabDocuments: { '1': 'd1', '2': 'd2', '3': 'd3', '4': 'd4' },
      conversationForTab: (tab: { url: string }) => /\/c\/([^?]+)/.exec(tab.url)?.[1] ?? null,
      journalCountForConversation: (id: string) => (id === 'journal-chat' ? 1 : 0),
      activeTabs: { owns: () => false },
      discardProtectedTabs: {},
      inputOpenings: { 'in-1': { tab: 1, stage: 'preparing' } },
      stopOpenings: {
        'stop-live': { tab: 2, expiresAt: now + 30_000 },
        'stop-expired': { tab: 4, expiresAt: now - 1 }
      },
      tabReply: async (tabId: number, msg: { on: boolean }) => {
        sent.push([tabId, msg.on]);
        return { ok: true };
      },
      chrome: { tabGroups: { update: vi.fn(async () => undefined) } }
    });
    const syncKeepAwake = vm.runInContext(`${code}\nsyncKeepAwake`, context);
    const tabs = [
      { id: 1, groupId: 50, url: 'https://chatgpt.com/c/reused-chat' },   // preparing inputOpenings
      { id: 2, groupId: 50, url: 'https://chatgpt.com/c/stopping-chat' }, // unexpired stopOpenings
      { id: 3, groupId: 50, url: 'https://chatgpt.com/c/journal-chat' },  // pending journal
      { id: 4, groupId: 50, url: 'https://chatgpt.com/c/done-stop-chat' } // expired stop -> release
    ];
    await syncKeepAwake(tabs, true, new Set());
    expect(sent).toEqual([[4, false]]);
    expect(Object.keys(keepAwakeStore).sort()).toEqual(['1', '2', '3']);
  });
});

describe('Wave 3 Track 3 — HANDLERS.status source: content + diagnostics throttle + chatGptSignedIn TTL', () => {
  it('skips /cos-browser/sign-in, signInTabs, and drain chains when source === "content"', async () => {
    const statusSnippet = sliceBackground('  async status(message) {', '\n  async pair() {');
    const call = vi.fn(async () => ({ ok: true, data: { offer: { id: 'offer-1' } } }));
    const signInTabs = vi.fn(async () => [{ id: 41, url: 'https://chatgpt.com/' }]);
    const drainCommandAcks = vi.fn(async () => undefined);
    const drain = vi.fn(async () => undefined);
    const drainCloses = vi.fn(async () => undefined);
    const context = vm.createContext({
      load: async () => undefined,
      discover: async () => ({ port: 28765, compatible: true, version: '2.1.54', bridge: 15 }),
      provision: async () => undefined,
      mainGeminiGrantPresent: () => true,
      restoreMainGeminiGrant: async () => undefined,
      token: 'tok',
      disconnected: false,
      connectorNames: { core: 'GemForge Core' },
      connectorApps: {},
      ownCoreApp: null,
      geminiDomRules: null,
      journal: [],
      commandAckOutbox: [],
      BRIDGE_PROTOCOL: 15,
      pairingError: null,
      chrome: { runtime: { getManifest: () => ({ version: '2.1.54' }) } },
      call,
      signInTabs,
      signInStage: () => 'done',
      chatGptSignedIn: async () => true,
      drainCommandAcks,
      drain,
      drainCloses
    });
    const handler = vm.runInContext(`({ ${statusSnippet} }).status`, context);

    const contentReply = await handler({ type: 'status', source: 'content' });
    expect(contentReply).toMatchObject({ connected: true, paired: true, port: 28765, signInOffer: null });
    expect(call).not.toHaveBeenCalled();
    expect(signInTabs).not.toHaveBeenCalled();
    expect(drainCommandAcks).not.toHaveBeenCalled();

    const popupReply = await handler({ type: 'status', source: 'popup' });
    expect(popupReply.signInOffer).toEqual({ id: 'offer-1' });
    expect(call).toHaveBeenCalledWith('/cos-browser/sign-in');
    expect(signInTabs).toHaveBeenCalledTimes(1);
    expect(drainCommandAcks).toHaveBeenCalledTimes(1);
  });

  it('throttles publishCompanionDiagnostics to once per 60s unless changed === true', async () => {
    let now = 1_000_000;
    const source = sliceBackground('function publishCompanionDiagnostics(', '\nchrome.runtime.onMessage.addListener');
    const snapshot = vi.fn(async () => ({ capturedAt: now, state: 'ok' }));
    const call = vi.fn(async () => ({ ok: true }));
    const context = vm.createContext({
      Date: { now: () => now },
      token: 'tok',
      disconnected: false,
      connectionEpoch: 1,
      port: 28765,
      companionDiagnosticsFlight: null,
      companionDiagnosticsDirty: false,
      discover: async () => ({ port: 28765 }),
      companionDiagnosticSnapshot: snapshot,
      call
    });
    const publish = vm.runInContext(`${source}\npublishCompanionDiagnostics`, context);

    await publish();
    expect(call).toHaveBeenCalledTimes(1);

    // Within 60s window with changed = false: throttled without invoking snapshot()
    now += 30_000;
    expect(publish()).toBeNull();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(1);

    // changed = true bypasses the 60s throttle
    await publish(true);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(2);

    // After 60s elapsed, periodic publish runs again
    now += 60_000;
    await publish();
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it('caches positive chatGptSignedIn for 120s and refreshes stale entries asynchronously when background=true', async () => {
    let now = 2_000_000;
    const listeners: Array<(id: number, info: { url?: string; status?: string }) => void> = [];
    let nextResolve: ((v: boolean) => void) | null = null;
    const executeScript = vi.fn()
      .mockResolvedValueOnce([{ result: true }])
      .mockImplementationOnce(() => new Promise(resolve => {
        nextResolve = (v: boolean) => resolve([{ result: v }]);
      }))
      .mockResolvedValueOnce([{ result: true }]);
    const code = sliceBackground('const SESSION_ANSWER_MS =', '\n/**\n * The tabs a transfer');
    const context = vm.createContext({
      Date: { now: () => now },
      chrome: {
        tabs: {
          onUpdated: { addListener: (fn: (id: number, info: { url?: string; status?: string }) => void) => listeners.push(fn) },
          onRemoved: { addListener: () => undefined }
        },
        scripting: { executeScript }
      }
    });
    const chatGptSignedIn = vm.runInContext(`${code}\nchatGptSignedIn`, context);

    expect(await chatGptSignedIn(10)).toBe(true);
    expect(executeScript).toHaveBeenCalledTimes(1);

    // 90s later: still within 120s positive TTL
    now += 90_000;
    expect(await chatGptSignedIn(10, { background: true })).toBe(true);
    expect(executeScript).toHaveBeenCalledTimes(1);

    // Past 120s TTL: returns cached true immediately without awaiting slow executeScript, kicks off background refresh
    now += 31_000;
    expect(await chatGptSignedIn(10, { background: true })).toBe(true);
    expect(executeScript).toHaveBeenCalledTimes(2);

    // Settle background refresh to false -> subsequent call sees updated false immediately
    nextResolve!(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await chatGptSignedIn(10, { background: true })).toBe(false);

    // Navigation immediately invalidates cache
    listeners[0]!(10, { url: 'https://chatgpt.com/auth/login', status: 'loading' });
    expect(await chatGptSignedIn(10, { fresh: true })).toBe(true);
    expect(executeScript).toHaveBeenCalledTimes(3);
  });

  it('evicts stale cached true in chatGptSignedIn({ background: true }) when refresh returns null or rejects', async () => {
    let now = 3_000_000;
    const executeScript = vi.fn()
      // Case 1: null result evicts stale true
      .mockResolvedValueOnce([{ result: true }])
      .mockResolvedValueOnce([{ result: null }])
      .mockResolvedValueOnce([{ result: false }])
      // Case 2: rejection evicts stale true
      .mockResolvedValueOnce([{ result: true }])
      .mockRejectedValueOnce(new Error('tab unreachable'))
      .mockResolvedValueOnce([{ result: false }]);
    const code = sliceBackground('const SESSION_ANSWER_MS =', '\n/**\n * The tabs a transfer');
    const context = vm.createContext({
      Date: { now: () => now },
      chrome: {
        tabs: {
          onUpdated: { addListener: () => undefined },
          onRemoved: { addListener: () => undefined }
        },
        scripting: { executeScript }
      }
    });
    const chatGptSignedIn = vm.runInContext(`${code}\nchatGptSignedIn`, context);

    expect(await chatGptSignedIn(11)).toBe(true);
    now += 121_000;
    expect(await chatGptSignedIn(11, { background: true })).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    // Stale true was deleted after null refresh -> next call queries synchronously and gets false
    expect(await chatGptSignedIn(11, { background: true })).toBe(false);
    expect(executeScript).toHaveBeenCalledTimes(3);

    expect(await chatGptSignedIn(12)).toBe(true);
    now += 121_000;
    expect(await chatGptSignedIn(12, { background: true })).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    // Stale true was deleted after rejected refresh -> next call queries synchronously and gets false
    expect(await chatGptSignedIn(12, { background: true })).toBe(false);
    expect(executeScript).toHaveBeenCalledTimes(6);
  });
});

describe('Wave 3 Track 3 — browser-control.js idle auto-detach', () => {
  async function createFixture() {
    const saved = { browserId: randomUUID(), epoch: 'epoch', receipt: null, tabs: [{ tabId: 17, owner: 'A', lease: 'lease' }] };
    const chrome = {
      storage: { session: { get: vi.fn(async () => ({ cosBrowserControl: saved })), set: vi.fn(async () => undefined) } },
      permissions: { contains: vi.fn(async () => true) },
      tabs: { get: vi.fn(async () => ({ id: 17, url: 'https://example.com/' })), remove: vi.fn(async () => undefined) },
      scripting: { executeScript: vi.fn(async () => [{ frameId: 0, documentId: randomUUID(), result: {} }]) },
      debugger: {
        attach: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
        sendCommand: vi.fn(async () => ({ frameTree: { frame: { id: 'f1', url: 'https://example.com/' } }, executionContextId: 1, result: { value: { refs: [], text: 'ok' } } }))
      }
    };
    const create = vm.runInNewContext(`${browserControlSource};createBrowserControl`, {
      browserPage: () => undefined,
      crypto: { randomUUID },
      navigator: { userAgent: 'Chrome' },
      setTimeout,
      clearTimeout,
      TextEncoder,
      URL,
      Date
    });
    const transport = vi.fn(async () => ({ ok: true, data: { allowed: true, epoch: 'epoch', policy: { read: true, write: true }, requests: [] } }));
    const control = create(chrome, transport, () => false);
    await control.pump();
    return { chrome, control };
  }

  it('auto-detaches an idle attached tab after IDLE_DETACH_MS (15m) and fails closed on later commands', async () => {
    vi.useFakeTimers();
    const { chrome, control } = await createFixture();
    expect(control.IDLE_DETACH_MS).toBe(15 * 60_000);

    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(chrome.debugger.detach).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 17 });
    expect((chrome.storage.session.set.mock.lastCall as unknown[] | undefined)?.[0]).toMatchObject({ cosBrowserControl: { tabs: [] } });

    // Subsequent command fails closed cleanly (tab is no longer owned after idle detach)
    await expect(control.execute({
      id: 'c2',
      epoch: 'epoch',
      owner: 'A',
      conversationId: null,
      tool: 'browser_action',
      args: { tabId: 17, action: 'click', ref: 'x' },
      expiresAt: Date.now() + 10_000
    })).rejects.toThrow(/BROWSER_(TAB_NOT_OWNED|DETACHED)/);
  });

  it('refreshes lastUsedAt on incoming tab commands so active tabs stay attached past initial 15m', async () => {
    vi.useFakeTimers();
    const { chrome, control } = await createFixture();

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await control.execute({
      id: 'snap',
      epoch: 'epoch',
      owner: 'A',
      conversationId: null,
      tool: 'browser_snapshot',
      args: { tabId: 17 },
      expiresAt: Date.now() + 10_000
    });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(chrome.debugger.detach).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 17 });
  });

  it('never detaches a tab while a command is in flight across IDLE_DETACH_MS, then detaches 15m after completion', async () => {
    vi.useFakeTimers();
    const saved: Record<string, unknown> = {
      browserId: randomUUID(),
      epoch: 'epoch',
      receipt: null,
      tabs: [{ tabId: 17, owner: 'A', lease: 'lease' }]
    };
    let finishEval: (() => void) | null = null;
    let markEvalStarted!: () => void;
    const evalStarted = new Promise<void>(resolve => { markEvalStarted = resolve; });
    const sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.evaluate') {
        await new Promise<void>(resolve => {
          finishEval = resolve;
          markEvalStarted();
        });
        return { result: { value: { refs: [], text: 'done' } } };
      }
      return { frameTree: { frame: { id: 'f1', url: 'https://example.com/' } }, executionContextId: 1 };
    });
    const chrome = {
      storage: {
        session: {
          get: vi.fn(async () => ({ cosBrowserControl: structuredClone(saved) })),
          set: vi.fn(async (val: { cosBrowserControl?: Record<string, unknown> }) => {
            if (val.cosBrowserControl) Object.assign(saved, structuredClone(val.cosBrowserControl));
          })
        }
      },
      permissions: { contains: vi.fn(async () => true) },
      tabs: { get: vi.fn(async () => ({ id: 17, url: 'https://example.com/' })), remove: vi.fn(async () => undefined) },
      scripting: { executeScript: vi.fn(async () => [{ frameId: 0, documentId: randomUUID(), result: {} }]) },
      debugger: {
        attach: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
        getTargets: vi.fn(async () => [{ tabId: 17, attached: true }]),
        sendCommand
      }
    };
    const create = vm.runInNewContext(`${browserControlSource};createBrowserControl`, {
      browserPage: () => undefined,
      crypto: { randomUUID },
      navigator: { userAgent: 'Chrome' },
      setTimeout,
      clearTimeout,
      TextEncoder,
      URL,
      Date
    });
    const transport = vi.fn(async () => ({ ok: true, data: { allowed: true, epoch: 'epoch', policy: { read: true, write: true }, requests: [] } }));
    const control = create(chrome, transport, () => false);
    await control.pump();

    const running = control.execute({
      id: 'long-snap',
      epoch: 'epoch',
      owner: 'A',
      conversationId: null,
      tool: 'browser_snapshot',
      args: { tabId: 17 },
      expiresAt: Date.now() + 20 * 60_000
    });
    await evalStarted;
    expect(finishEval).not.toBeNull();

    // Advance 2s (within 8s CDP command bound) while also calling sweepIdle with a future timestamp > 15m
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await control.sweepIdle(Date.now() + 20 * 60_000)).toEqual([]);
    expect(chrome.debugger.detach).not.toHaveBeenCalled();

    finishEval!();
    await expect(running).resolves.toMatchObject({ value: { text: 'done' } });
    expect(chrome.debugger.detach).not.toHaveBeenCalled();

    // Still alive 14m59s after completion; detached at 15m after completion
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1_000);
    expect(chrome.debugger.detach).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 17 });
  });

  it('persists refreshed lastUsedAt to chrome.storage.session across simulated SW reload', async () => {
    vi.useFakeTimers();
    let stored: Record<string, unknown> = {
      browserId: randomUUID(),
      epoch: 'epoch',
      receipt: null,
      tabs: [{ tabId: 17, owner: 'A', lease: 'lease' }]
    };
    const chrome = {
      storage: {
        session: {
          get: vi.fn(async () => ({ cosBrowserControl: structuredClone(stored) })),
          set: vi.fn(async (val: { cosBrowserControl?: Record<string, unknown> }) => {
            if (val.cosBrowserControl) stored = structuredClone(val.cosBrowserControl);
          })
        }
      },
      permissions: { contains: vi.fn(async () => true) },
      tabs: { get: vi.fn(async () => ({ id: 17, url: 'https://example.com/' })), remove: vi.fn(async () => undefined) },
      scripting: { executeScript: vi.fn(async () => [{ frameId: 0, documentId: randomUUID(), result: {} }]) },
      debugger: {
        attach: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
        sendCommand: vi.fn(async () => ({ frameTree: { frame: { id: 'f1', url: 'https://example.com/' } }, executionContextId: 1, result: { value: { refs: [], text: 'ok' } } }))
      }
    };
    const makeControl = () => {
      const create = vm.runInNewContext(`${browserControlSource};createBrowserControl`, {
        browserPage: () => undefined,
        crypto: { randomUUID },
        navigator: { userAgent: 'Chrome' },
        setTimeout,
        clearTimeout,
        TextEncoder,
        URL,
        Date
      });
      const transport = vi.fn(async () => ({ ok: true, data: { allowed: true, epoch: 'epoch', policy: { read: true, write: true }, requests: [] } }));
      return create(chrome, transport, () => false);
    };

    const first = makeControl();
    await first.pump();
    const initialAt = ((stored.tabs as Array<{ lastUsedAt: number }>)[0]!).lastUsedAt;

    // Run a command at t = 10m (> 30s TOUCH_SAVE_MS) -> refreshed lastUsedAt persists to session storage
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await first.execute({
      id: 'snap-10m',
      epoch: 'epoch',
      owner: 'A',
      conversationId: null,
      tool: 'browser_snapshot',
      args: { tabId: 17 },
      expiresAt: Date.now() + 10_000
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const persistedAt = ((stored.tabs as Array<{ lastUsedAt: number }>)[0]!).lastUsedAt;
    expect(persistedAt).toBe(initialAt + 10 * 60_000);

    // Simulate MV3 service-worker suspend/reload at t = 16m (past original t = 0 + 15m, within t = 10m + 15m).
    // Note: vi.clearAllTimers() clears old timers and resets Sinon's fake clock on Vitest 5, so set wall time explicitly.
    vi.clearAllTimers();
    vi.setSystemTime(persistedAt + 6 * 60_000);
    const reloaded = makeControl();
    await reloaded.pump();
    expect(chrome.debugger.detach).not.toHaveBeenCalled();
    expect(((stored.tabs as Array<{ lastUsedAt: number }>)[0]!).lastUsedAt).toBe(persistedAt);

    // Detaches at t = 25m (15m after the t = 10m command)
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: 17 });
  });
});

describe('Wave 3 Track 3 — active-tabs.js session storage diff check', () => {
  it('skips duplicate chrome.storage.session.set writes when serialized payload is unchanged', async () => {
    const A = { id: 1, url: 'https://chatgpt.com/c/a' };
    const data: Record<string, unknown> = { cosActiveTabs: [] };
    const chrome = {
      storage: {
        session: {
          get: vi.fn(async (key: string) => ({ [key]: data[key] })),
          set: vi.fn(async (value: object) => { Object.assign(data, structuredClone(value)); })
        }
      },
      tabs: { get: vi.fn(async () => A) },
      debugger: {
        attach: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
        getTargets: vi.fn(async () => []),
        sendCommand: vi.fn(async () => ({}))
      }
    };
    const control = vm.runInNewContext(`${activeTabsSource}; createActiveTabs(chrome)`, { chrome, URL, setTimeout, clearTimeout });

    // Initial empty policy matches stored [] -> 0 writes
    await control.set('policy', []);
    expect(chrome.storage.session.set).toHaveBeenCalledTimes(0);

    // Attach tab A -> 1 write (not 2 from attach() + sync() tail!)
    await control.set('policy', [A]);
    expect(chrome.storage.session.set).toHaveBeenCalledTimes(1);

    // Repeated identical projection -> still 1 write
    await control.set('policy', [A]);
    await control.set('policy', [A]);
    expect(chrome.storage.session.set).toHaveBeenCalledTimes(1);

    // Release tab A -> 2nd write ([])
    await control.set('policy', []);
    expect(chrome.storage.session.set).toHaveBeenCalledTimes(2);

    // Repeated empty release -> still 2 writes
    await control.set('policy', []);
    expect(chrome.storage.session.set).toHaveBeenCalledTimes(2);
  });
});

describe('Wave 3 Track 3 — CLF_DOM.dispose() & stripAssistantHiddenPrefix without hidden.innerText', () => {
  it('disconnects Gemini turn observer on CLF_DOM.dispose() and avoids reading live hidden.innerText', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <model-response id="r1">
          <div class="markdown"><span class="cdk-visually-hidden">Gemini said</span>Hello world</div>
        </model-response>
      </body></html>`,
      { url: 'https://gemini.google.com/app/0123456789abcdef', runScripts: 'outside-only' }
    );
    const disconnects: SpyObserver[] = [];
    const observers: SpyObserver[] = [];
    class SpyObserver {
      constructor() { observers.push(this); }
      observe() { /* noop */ }
      disconnect() { disconnects.push(this); }
      takeRecords() { return []; }
    }
    (dom.window as unknown as Record<string, unknown>).MutationObserver = SpyObserver;
    dom.window.eval(chatgptDomSource);
    const clfDom = (dom.window as unknown as { CLF_DOM: { messages: () => Array<{ text: string }>; dispose: () => void } }).CLF_DOM;

    // Trap live innerText on the visually-hidden speaker label: must NEVER be read!
    const hidden = dom.window.document.querySelector('.cdk-visually-hidden')!;
    const innerTextSpy = vi.fn(() => { throw new Error('Must not read hidden.innerText'); });
    Object.defineProperty(hidden, 'innerText', { get: innerTextSpy, configurable: true });

    expect(clfDom.messages().map(m => m.text)).toEqual(['Hello world']);
    expect(innerTextSpy).not.toHaveBeenCalled();

    // Even when cloneNode is unavailable (direct stripAssistantHiddenPrefix fallback), hidden.innerText is never read
    const md = dom.window.document.querySelector('.markdown')!;
    Object.defineProperty(md, 'cloneNode', { value: undefined, configurable: true });
    const initialObservers = [...observers];
    expect(initialObservers).toHaveLength(2); // Gemini text cache and shared DOM epoch.
    clfDom.dispose();
    expect(disconnects).toEqual(initialObservers);
    expect(clfDom.messages().map(m => m.text)).toEqual(['Hello world']);
    expect(innerTextSpy).not.toHaveBeenCalled();

    // A read after disposal can lazily recreate the shared epoch observer, not
    // the disposed Gemini text observer. Every instance must disconnect once.
    expect(observers).toHaveLength(3);
    clfDom.dispose();
    clfDom.dispose();
    expect(disconnects).toEqual(observers);
    expect(new Set(disconnects).size).toBe(3);
    dom.window.close();
  });

  it('disconnects ChatGPT cacheObserver on CLF_DOM.dispose()', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <section data-testid="conversation-turn-1" data-turn="assistant" data-turn-id="t1">
          <div data-message-author-role="assistant" data-message-id="m1"><div class="markdown">Hi</div></div>
        </section>
      </body></html>`,
      { url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', runScripts: 'outside-only' }
    );
    const disconnects: SpyObserver[] = [];
    const observers: SpyObserver[] = [];
    class SpyObserver {
      constructor() { observers.push(this); }
      observe() { /* noop */ }
      disconnect() { disconnects.push(this); }
      takeRecords() { return []; }
    }
    (dom.window as unknown as Record<string, unknown>).MutationObserver = SpyObserver;
    dom.window.eval(chatgptDomSource);
    const clfDom = (dom.window as unknown as { CLF_DOM: { messages: () => Array<{ text: string }>; dispose: () => void } }).CLF_DOM;

    expect(clfDom.messages().map(m => m.text)).toEqual(['Hi']);
    expect(observers).toHaveLength(2); // Section cache and shared DOM epoch.
    clfDom.dispose();
    clfDom.dispose();
    expect(disconnects).toHaveLength(2);
    expect(new Set(disconnects)).toEqual(new Set(observers));
    dom.window.close();
  });

  it('wires content.js status source, Gemini observer skips, hidden-tab guards, and CLF_DOM.dispose cleanup', () => {
    expect(contentSource).toContain("ask({ type: 'status', source: 'content' })");
    expect(contentSource.includes('if (!isGeminiProvider() && !isGeminiUsagePage()) watchToolRows();')).toBe(true);
    expect(contentSource.includes('if (!isGeminiProvider() && !isGeminiUsagePage()) every(PROJECT_LIST_MS, reportProjectList);')).toBe(true);
    expect(contentSource).toContain('rememberCleanup(() => { CLF_DOM.dispose?.(); });');
    expect(contentSource).toContain('const THEME_SYNC_MS = 15_000;');
    expect(contentSource).toContain('const HIDDEN_VISUAL_MS = 5_000;');
  });
});

describe('Wave 3.1 — Gemini perf, attachmentHost, ChatGPT worker receipt & fiber miss tolerance', () => {
  it('invalidateGeminiTurnTarget does not call document.querySelectorAll on non-turn mutations, and isTaskTurnNode uses node.matches()', () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div id="outer"><div id="mid"><span id="leaf">hi</span></div></div>
        <model-response id="r1"><div class="markdown">Reply 1</div></model-response>
        <div id="custom-task" class="custom-task-box">Task output</div>
      </body></html>`,
      { url: 'https://gemini.google.com/app/0123456789abcdef', runScripts: 'outside-only' }
    );
    let observerCb: ((records: Array<{ target: Node; removedNodes: Node[] }>) => void) | null = null;
    class CaptureObserver {
      constructor(cb: (records: Array<{ target: Node; removedNodes: Node[] }>) => void) {
        observerCb = cb;
      }
      observe() { /* noop */ }
      disconnect() { /* noop */ }
      takeRecords() { return []; }
    }
    (dom.window as unknown as Record<string, unknown>).MutationObserver = CaptureObserver;
    dom.window.eval(chatgptDomSource);
    const clfDom = (dom.window as unknown as {
      CLF_DOM: {
        messages: () => Array<{ text: string }>;
        setGeminiDomRules: (r: Record<string, unknown>) => void;
        turnIdOf: (n: Element | null) => string | null;
        dispose: () => void;
      };
    }).CLF_DOM;

    // Seed cache on r1
    expect(clfDom.messages().map(m => m.text)).toEqual(['Reply 1']);

    const qsaSpy = vi.spyOn(dom.window.document, 'querySelectorAll');
    const leaf = dom.window.document.getElementById('leaf')!;
    expect(observerCb).not.toBeNull();
    observerCb!([{ target: leaf, removedNodes: [] }]);
    expect(qsaSpy).not.toHaveBeenCalled();

    // Custom taskContainer selector matched via node.matches() without querying document
    clfDom.setGeminiDomRules({ taskContainer: ['.custom-task-box'] });
    const customTask = dom.window.document.getElementById('custom-task')!;
    customTask.setAttribute('data-turn-key', 'custom-task-1');
    const matchesSpy = vi.spyOn(customTask, 'matches');
    qsaSpy.mockClear();
    expect(clfDom.turnIdOf(customTask)).toBe('custom-task-1');
    expect(matchesSpy).toHaveBeenCalledWith('.custom-task-box');
    expect(qsaSpy).not.toHaveBeenCalled();

    clfDom.dispose();
    dom.window.close();
  });

  it('reuses a single MutationObserver without attributes in Gemini CLF_DOM.send() and removes clf-fiber-ask listener on dispose()', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <user-query id="old-u"><div class="query-text">Old historical turn</div></user-query>
        <input-area-v2>
          <div class="ql-editor" contenteditable="true" role="textbox">New reply payload</div>
          <button aria-label="Send message">Send</button>
        </input-area-v2>
      </body></html>`,
      { url: 'https://gemini.google.com/app/0123456789abcdef', runScripts: 'outside-only' }
    );
    const makeRects = () => ([{ width: 40, height: 24, top: 0, left: 0, right: 40, bottom: 24 }]);
    for (const el of dom.window.document.querySelectorAll('.ql-editor, button')) {
      Object.defineProperty(el, 'getClientRects', { value: makeRects, configurable: true });
    }
    const observedOpts: Array<Record<string, unknown>> = [];
    let sendObserverCount = 0;
    let sendObserverDisconnects = 0;
    const activeCbs = new Set<() => void>();
    const NativeObserver = dom.window.MutationObserver;
    class CountingObserver extends NativeObserver {
      private cb: () => void;
      private isSend = false;
      constructor(cb: MutationCallback) {
        super(cb);
        this.cb = () => cb([], this);
      }
      override observe(target: Node, opts: MutationObserverInit) {
        observedOpts.push({ ...opts });
        // The shared DOM epoch observer intentionally watches all attributes.
        // Let its native records invalidate caches; count only the receipt observer.
        if (opts.attributes !== true && !('attributeFilter' in opts)) {
          this.isSend = true;
          sendObserverCount++;
          activeCbs.add(this.cb);
        }
        super.observe(target, opts);
      }
      override disconnect() {
        super.disconnect();
        if (this.isSend) {
          sendObserverDisconnects++;
          activeCbs.delete(this.cb);
        }
      }
    }
    (dom.window as unknown as Record<string, unknown>).MutationObserver = CountingObserver;
    dom.window.eval(chatgptDomSource);
    const clfDom = (dom.window as unknown as {
      CLF_DOM: {
        send: (opts: Record<string, unknown>) => Promise<boolean>;
        dispose: () => void;
      };
    }).CLF_DOM;

    // Historical user turn innerText must NOT be touched by send()
    const oldQueryText = dom.window.document.querySelector('#old-u .query-text')!;
    const oldTextSpy = vi.fn(() => { throw new Error('Must not read historical user turn text'); });
    Object.defineProperty(oldQueryText, 'innerText', { get: oldTextSpy, configurable: true });

    const btn = dom.window.document.querySelector('button[aria-label="Send message"]')!;
    btn.addEventListener('click', () => {
      // Trigger two wakeups before mounting the matching user turn
      setTimeout(() => { for (const cb of [...activeCbs]) cb(); }, 5);
      setTimeout(() => {
        const u = dom.window.document.createElement('user-query');
        u.id = 'fresh-u';
        u.innerHTML = '<div class="query-text">New reply payload</div>';
        dom.window.document.body.appendChild(u);
        for (const cb of [...activeCbs]) cb();
      }, 15);
    });

    const ok = await clfDom.send({ acceptanceTimeoutMs: 2000 });
    expect(ok).toBe(true);
    expect(oldTextSpy).not.toHaveBeenCalled();
    expect(sendObserverCount).toBe(1);
    expect(sendObserverDisconnects).toBe(1);
    expect(observedOpts.filter(opts => opts.attributes !== true)).toEqual([
      { subtree: true, childList: true, characterData: true }
    ]);

    // clf-fiber-ask listener replies before dispose() and is removed on dispose()
    const replies: Array<{ nonce?: string }> = [];
    dom.window.addEventListener('message', (ev: MessageEvent) => {
      if (ev.data?.source === 'clf-fiber-reply') replies.push(ev.data);
    });
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      source: dom.window as unknown as Window,
      origin: 'https://gemini.google.com',
      data: { source: 'clf-fiber-ask', nonce: 'n-before' }
    }));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(replies.some(r => r.nonce === 'n-before')).toBe(true);

    const beforeDisposeCount = replies.length;
    clfDom.dispose();
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      source: dom.window as unknown as Window,
      origin: 'https://gemini.google.com',
      data: { source: 'clf-fiber-ask', nonce: 'n-after' }
    }));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(replies.length).toBe(beforeDisposeCount);
    dom.window.close();
  });

  it('attachmentHost ignores hidden/stop buttons matching SEND_SELECTOR and reports specific no-composer-host sub-reasons', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <input-area-v2>
          <div class="ql-editor" contenteditable="true" role="textbox">Hello</div>
          <button id="hidden-send" aria-label="Send message" hidden>Send</button>
          <button id="stop-send" class="send-button" aria-label="Stop response">Stop</button>
          <button id="real-send" aria-label="Send message">Send</button>
          <input type="file" accept=".txt" />
        </input-area-v2>
      </body></html>`,
      { url: 'https://gemini.google.com/app/0123456789abcdef', runScripts: 'outside-only' }
    );
    const visibleRects = () => ([{ width: 32, height: 32, top: 0, left: 0, right: 32, bottom: 32 }]);
    for (const id of ['stop-send', 'real-send']) {
      Object.defineProperty(dom.window.document.getElementById(id)!, 'getClientRects', { value: visibleRects, configurable: true });
    }
    Object.defineProperty(dom.window.document.querySelector('.ql-editor')!, 'getClientRects', { value: visibleRects, configurable: true });
    dom.window.eval(chatgptDomSource);
    const clfDom = (dom.window as unknown as {
      CLF_DOM: {
        uploadImages: (images: unknown[], stillCurrent: () => boolean, draft: { current: () => boolean }, files: File[], timeoutMs?: number) => Promise<boolean>;
        uploadFailureReason: () => string | null;
        dispose: () => void;
      };
    }).CLF_DOM;

    const txtFile = new dom.window.File(['hello'], 'out.txt', { type: 'text/plain' });
    // With 1 hidden send + 1 visible stop + 1 visible real send -> attachmentHost succeeds (proceeds past no-composer-host to no-data-transfer in JSDOM)
    const okHost = await clfDom.uploadImages([], () => true, { current: () => true }, [txtFile], 50);
    expect(okHost).toBe(false);
    expect(clfDom.uploadFailureReason()).toBe('no-data-transfer');

    // Remove the real send button -> only hidden send + stop remain -> no-composer-host:send=0
    dom.window.document.getElementById('real-send')!.remove();
    expect(await clfDom.uploadImages([], () => true, { current: () => true }, [txtFile], 25)).toBe(false);
    expect(clfDom.uploadFailureReason()).toBe('no-composer-host:send=0');

    // Unwrap composer outside input-area-v2 -> no-composer-host:no-wrapper
    const editor = dom.window.document.querySelector('.ql-editor')!;
    dom.window.document.body.appendChild(editor);
    dom.window.document.querySelector('input-area-v2')!.remove();
    expect(await clfDom.uploadImages([], () => true, { current: () => true }, [txtFile], 25)).toBe(false);
    expect(clfDom.uploadFailureReason()).toBe('no-composer-host:no-wrapper');

    clfDom.dispose();
    dom.window.close();
  });

  it('wires ChatGPT fresh worker acceptFreshChatGptReceipt, sentRequest, 1500ms tickMs, result-send why, and transient send=0 circuit guard', () => {
    expect(contentSource).toContain("const freshChatGptWorker = !geminiBootstrap && boot.type === 'worker' && !target;");
    expect(contentSource).toContain('const acceptFreshChatGptReceipt = (message, route) => {');
    expect(contentSource).toContain('? acceptFreshChatGptReceipt : null,');
    expect(contentSource).toContain('? clickedAt => sentRequestSince(clickedAt, sendEpoch) : null,');
    expect(contentSource).toContain("boot.type === 'worker' ? (geminiBootstrap ? 3000 : 1500) : 0");
    expect(contentSource).not.toContain("step('binding')");
    expect(contentSource).toContain("why=${sendRefusal || 'ok'}");
    expect(contentSource).toContain("const transientSendMissing = uploadReason === 'no-composer-host:send=0';");
  });

  it('forwards expiresAt from /commands/step and attaches command render scope on redeem for ChatGPT worker/resume without explicit model', async () => {
    const stepSnippet = sliceBackground('  async command_step(', '\n  /** The marked page asking for the one command');
    const stepCall = vi.fn(async () => ({ ok: true, data: { ok: true, expiresAt: 1_900_000_123 } }));
    const stepCtx = vm.createContext({
      load: async () => undefined,
      ownsDocument: () => true,
      call: stepCall,
      queueModelDiagnostic: () => true,
      attachCommandRenderScope: vi.fn(async () => false),
      ensureMainGeminiTabRendering: vi.fn(async () => false)
    });
    const commandStep = vm.runInContext(`({ ${stepSnippet} }).command_step`, stepCtx);
    const stepReply = await commandStep(
      { id: 'cmd-1234abcd', client: 'c1', step: 'sending' },
      {},
      { tab: 5, documentId: 'doc-5', navigationEpoch: 0 }
    );
    expect(stepReply).toEqual({ ok: true, expiresAt: 1_900_000_123 });

    const redeemSnippet = sliceBackground('  async redeem(message, _sender, source) {', '\n  /**\n   * A revival page');
    const attachScope = vi.fn(async () => true);
    const eligible = vi.fn(() => true);
    const redeemCtx = vm.createContext({
      load: async () => undefined,
      ownsDocument: () => true,
      chrome: { tabs: { get: async () => ({ id: 5, url: 'https://chatgpt.com/?clf=cmd-1234abcd', status: 'complete' }) } },
      isGeminiUrl: () => false,
      isChatGptUrl: () => true,
      redeemCommand: async () => ({ ok: true, command: { id: 'cmd-1234abcd', type: 'worker', text: 'Task' } }),
      ensureMainGeminiTabRendering: vi.fn(async () => false),
      commandRenderEligible: () => eligible,
      attachCommandRenderScope: attachScope
    });
    const redeem = vm.runInContext(`({ ${redeemSnippet} }).redeem`, redeemCtx);
    await redeem({ id: 'cmd-1234abcd', client: 'c1' }, {}, { tab: 5, documentId: 'doc-5', navigationEpoch: 0 });
    expect(eligible).toHaveBeenCalledTimes(1);
    expect(attachScope).toHaveBeenCalledWith('cmd-1234abcd', { tab: 5, documentId: 'doc-5', navigationEpoch: 0 }, { fromRedeem: true });
  });

  it('refreshFiber retries once on Gemini and on unsupported_provider before marking fiberPresent = false after 2 consecutive misses', async () => {
    const start = contentSource.indexOf('  async function refreshFiber(');
    const end = contentSource.indexOf('\n    if (epoch !== askedEpoch || conversationId !== askedConversation) return false;', start);
    const fnHead = contentSource.slice(start, end) + '\n    fiberPresent = true;\n    return true;\n  }';

    // Case 1: Gemini skips repair_fiber, retries askFiber once, stays true on 1 missed refresh, flips false on 2nd consecutive miss
    const askGemini = vi.fn(async () => null);
    const repairGemini = vi.fn(async () => ({ ok: false, error: 'unsupported_provider' }));
    const gCtx = vm.createContext({
      isGeminiProvider: () => true,
      resumeIdentityPending: false,
      CLF_DOM: { conversationId: () => '0123456789abcdef', messages: () => [] },
      conversationId: '0123456789abcdef',
      epoch: 1,
      alive: true,
      geminiHistoryObservationReady: () => true,
      rememberGeminiTranscript: () => undefined,
      rebindGeminiRemountedUser: (m: unknown) => m,
      generating: false,
      turnId: null,
      currentGenerationOwner: () => null,
      askFiber: askGemini,
      repairFiberReader: repairGemini,
      fiberPresent: true,
      fiberConsecutiveMisses: 0,
      fiberRows: new Map([['a', 1]]),
      fiberTurns: new Map([['t', 1]]),
      fiberScanToken: 'tok-1'
    });
    const refreshGemini = vm.runInContext(`${fnHead}\nrefreshFiber`, gCtx) as () => Promise<boolean>;

    expect(await refreshGemini()).toBe(false);
    expect(repairGemini).not.toHaveBeenCalled();
    expect(askGemini).toHaveBeenCalledTimes(2);
    expect(gCtx.fiberPresent).toBe(true); // 1 slow miss must NOT flip absent!
    expect(gCtx.fiberConsecutiveMisses).toBe(1);

    expect(await refreshGemini()).toBe(false);
    expect(askGemini).toHaveBeenCalledTimes(4);
    expect(gCtx.fiberPresent).toBe(false); // 2nd consecutive miss flips absent

    // Case 2: Non-Gemini receiving repair error 'unsupported_provider' also retries once & needs 2 consecutive misses
    const askOther = vi.fn(async () => null);
    const repairOther = vi.fn(async () => ({ ok: false, error: 'unsupported_provider' }));
    const oCtx = vm.createContext({
      isGeminiProvider: () => false,
      resumeIdentityPending: false,
      CLF_DOM: { conversationId: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', messages: () => [] },
      conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      epoch: 1,
      alive: true,
      generating: false,
      turnId: null,
      currentGenerationOwner: () => null,
      askFiber: askOther,
      repairFiberReader: repairOther,
      fiberPresent: true,
      fiberConsecutiveMisses: 0,
      fiberRows: new Map([['a', 1]]),
      fiberTurns: new Map([['t', 1]]),
      fiberScanToken: 'tok-2'
    });
    const refreshOther = vm.runInContext(`${fnHead}\nrefreshFiber`, oCtx) as () => Promise<boolean>;

    expect(await refreshOther()).toBe(false);
    expect(askOther).toHaveBeenCalledTimes(2);
    expect(oCtx.fiberPresent).toBe(true);
    expect(await refreshOther()).toBe(false);
    expect(oCtx.fiberPresent).toBe(false);
  });
});
