import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const first = source.indexOf('const ERROR_PAGE_RELOADS_KEY');
const end = source.indexOf('\n// The existing maintenance owner repairs missing observers', first);
function tabListener(event: 'Updated' | 'Removed') {
  const start = source.indexOf('chrome.tabs.on' + event + '.addListener(');
  return source.slice(start, source.indexOf('\n});', start) + 4);
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function fixture() {
  const observed = { id: 8, windowId: 3, url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', status: 'complete' };
  let actual = { ...observed };
  let active = true;
  const injectStarted = gate();
  const injection = gate();
  const storageStarted = gate();
  const storage = gate();
  const reload = vi.fn(async () => {});
  const get = vi.fn(async (_id: number) => ({ ...actual }));
  const persist = vi.fn(async () => {});
  let onUpdated!: (id: number, change: { status: string }, tab: typeof observed) => void;
  let onRemoved!: (id: number) => void;
  const fn = vm.runInNewContext([source.slice(first, end), tabListener('Updated'), tabListener('Removed'), 'restoreChatgptTab'].join('\n'), {
    chrome: {
      scripting: { executeScript: async () => {
        injectStarted.open();
        await injection.wait;
        throw new Error('Frame with ID 0 is showing error page');
      } },
      tabs: { get, reload,
        onUpdated: { addListener: (fn: typeof onUpdated) => { onUpdated = fn; } },
        onRemoved: { addListener: (fn: typeof onRemoved) => { onRemoved = fn; } }
      },
      storage: { session: { get: async () => {
        storageStarted.open();
        await storage.wait;
        return {};
      }, set: persist } }
    },
    navigator: { onLine: true },
    tabReply: async () => null,
    tabDocuments: {}, discardProtectedTabs: {},
    activeTabs: null,
    isSupportedChatUrl: () => true,
    clearDeferredRevivalOffersForTab: () => undefined,
    renderingLeases: async () => undefined,
    serializeTab: async () => undefined,
    isProviderChatUrl: (url: string, provider: string) => provider === 'chatgpt' && url.startsWith('https://chatgpt.com/'),
    publishCompanionDiagnostics: async () => undefined
  });
  return {
    observed, injectStarted, injection, storageStarted, storage, reload, get, persist,
    run: () => fn(8, () => active, null, 'chatgpt', observed),
    expire: () => { active = false; },
    navigationAtSameUrl: () => onUpdated(8, { status: 'loading' }, actual),
    close: () => onRemoved(8),
    replaceTab: (replacement: Partial<typeof actual>) => { actual = { ...actual, ...replacement }; }
  };
}

describe('error-page recovery retains the observed tab', () => {
  it('still reloads the exact current chat on a genuine error-page failure', async () => {
    const h = fixture();
    h.storage.open();
    const work = h.run();
    await h.injectStarted.wait;
    h.injection.open();
    expect(await work).toBe(false);
    expect(h.reload).toHaveBeenCalledExactlyOnceWith(8);
    expect(h.persist).toHaveBeenCalledTimes(1);
  });

  it('does not reload or persist backoff on an injection failure after its owner expired', async () => {
    const h = fixture();
    h.storage.open();
    const work = h.run();
    await h.injectStarted.wait;
    h.expire();
    h.injection.open();
    expect(await work).toBe(false);
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it.each(['navigationAtSameUrl', 'close'] as const)('retires a waiting reload ticket on %s even if the next lookup would match', async event => {
    const h = fixture();
    const work = h.run();
    await h.injectStarted.wait;
    h.injection.open();
    await h.storageStarted.wait;
    h[event]();
    h.storage.open();
    expect(await work).toBe(false);
    expect(h.get).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it.each([
    ['another ChatGPT conversation', { url: 'https://chatgpt.com/c/bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' }],
    ['another window', { windowId: 9 }],
    ['a platform tab in mid-navigation', { status: 'loading' }]
  ] as const)('does not reload a tab changed to %s while saved backoff was read', async (_label, replacement) => {
    const h = fixture();
    const work = h.run();
    await h.injectStarted.wait;
    h.injection.open();
    await h.storageStarted.wait;
    h.replaceTab(replacement);
    h.storage.open();
    expect(await work).toBe(false);
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });
});
