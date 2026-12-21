import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

// Run the actual service worker delivery, claim and retirement paths with a
// simulated Gemini window. No browser, extension, profile or bridge is opened.
const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
function slice(start: string, end: string) {
  const from = source.indexOf(start), to = source.indexOf(end, from + 1);
  if (from < 0 || to < 0) throw Error('Missing service worker code: ' + start);
  return source.slice(from, to);
}
const code = [
  slice('function ownsDocument(source) {', 'async function markTerminal('),
  slice('function isGeminiUrl(value) {', 'function isGeminiUsageUrl('),
  slice('function offerDesktopInput(tabId, message)', '// Missing-tab reports'),
  slice('function geminiTemporaryTab(', '// A read-only catalog inspection'),
  'const handlers = {' + slice('async desktop_input(message, sender, source)', 'async i18n_catalog(') +
    '}; globalThis.input = handlers.desktop_input;'
].join('\n');
const id = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const input = { id, provider: 'gemini', lifetime: 'temporary-planner', conversationId: null };
const home = 'https://gemini.google.com/app';
const marker = home + '?temporary-chat=true&cos-input=' + id + '#cos-input=' + id;
const owner = '42:helper:3';
const close = { ...input, close: true, retire: true, owner };
type Tab = { id: number, windowId: number, url: string, pinned?: boolean, pendingUrl?: string };

function setup() {
  const main: Tab = { id: 3, windowId: 19, url: home };
  const helper: Tab = { id: 42, windowId: 19, url: marker };
  const tabs = [main];
  const create = vi.fn(async ({ url }: { url: string }) => {
    helper.url = url;
    tabs.push(helper);
    return { ...helper };
  });
  const remove = vi.fn(async (_tab: number) => undefined);
  const sendMessage = vi.fn(async (_tab: number, _message: unknown, _opts?: unknown) => ({ ok: true }));
  const reply = vi.fn(async () => ({ safe: true }));
  const call = vi.fn(async (_path: string) => ({ ok: true, data: { ok: true } }));
  const persist = vi.fn(async () => undefined);
  const ctx = vm.createContext({
    URL, URLSearchParams, PORTS: [28765], CHAT_TAB_URLS: [home + '*'],
    isDedicatedGeminiCompanion: () => true, mainGeminiGrantPresent: () => true,
    verifiedGeminiOwnedWindow: async () => ({ id: 19, state: 'normal' }),
    geminiOwnedWindowId: 19, geminiOwnedTabIds: [3],
    syncGeminiOwnedTab: async (tab: number) => { ctx.geminiOwnedTabIds.push(tab); },
    geminiModelCatalogFlight: null, modelCatalogTarget: null, geminiDomRules: null,
    extensionReloadPending: false, inputOpenings: {}, desktopInputOfferRetries: new Map(),
    tabDocuments: { '3': 'main', '42': 'helper' }, tabEpochs: { '3': 2, '42': 3 },
    terminalDocuments: {}, retiredDocuments: {}, clearDesktopInputRetry: () => {},
    cleanConversationId: (v: string) => v || null, conversationFromUrl: () => null,
    isProviderChatUrl: (url: string) => url.startsWith(home),
    protectCreatedTab: async () => {}, rememberOfferedGeminiInput: () => {},
    persistLive: persist, tabReply: reply, call, releaseDesktopInputRenderScope: () => {},
    chrome: { tabs: { create, query: async () => tabs.map(t => ({ ...t })),
      get: async (tab: number) => ({ ...tabs.find(row => row.id === tab) }), remove, sendMessage } }
  });
  vm.runInContext(code, ctx);
  const deliver = (row: object = input, ids = [id]) => ctx.deliverDesktopInputs([row], true, [], ids);
  const submit = (message: object, tab = 42) => ctx.input({ id, ...message },
    { documentId: ctx.tabDocuments[tab] }, { tab, documentId: ctx.tabDocuments[tab], navigationEpoch: ctx.tabEpochs[tab] });
  const open = async () => { await deliver(); await deliver(); };
  return { ctx, deliver, submit, open, main, helper, create, remove, sendMessage, reply, call, persist };
}

describe('Gemini temporary planner custody', () => {
  it('never adopts, claims or closes an existing main tab with a copied marker', async () => {
    const h = setup();
    h.main.url = marker;
    await h.deliver();
    await h.deliver({ ...close, owner: '3:main:2' }, []);
    expect((await h.submit({ ...input, requiresAuthorization: true }, 3)).ok).toBe(false);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.reply).not.toHaveBeenCalled();
    expect(h.call).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('requires a real create receipt, not a generic or legacy ready election', async () => {
    const h = setup();
    h.main.url = marker;
    h.ctx.inputOpenings[id] = { provider: 'gemini', stage: 'ready', tab: 3 };
    await h.deliver();
    await h.deliver({ ...close, owner: '3:main:2' }, []);
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.reply).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('sends the offer to exactly the newly created helper document, not a marked lower id', async () => {
    const h = setup();
    await h.deliver();
    h.main.url = marker;
    await h.deliver();
    expect(h.create).toHaveBeenCalledWith({ windowId: 19, active: false, url: marker });
    expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(42,
      expect.objectContaining({ ...input, temporaryHelperOwned: true }), { documentId: 'helper' });
    expect((await h.submit({ ...input, requiresAuthorization: true }, 3)).ok).toBe(false);
    expect((await h.submit({ ...input, requiresAuthorization: true })).ok).toBe(true);
    expect(h.call.mock.calls.map(c => c[0])).toEqual(['/input/claim']);
    h.helper.url = home;
    expect((await h.submit({ owner, authorize: true, conversationId: null })).ok).toBe(true);
    expect((await h.submit({ ...input, owner, response: 'test' })).ok).toBe(true);
    expect(h.remove.mock.calls).toEqual([[42]]);
    expect(h.ctx.inputOpenings[id]).toBeUndefined();
  });

  it('does not authorize a send on an unpersisted binding', async () => {
    const h = setup();
    await h.deliver();
    h.persist.mockRejectedValueOnce(Error('write failed'));
    await expect(h.deliver()).rejects.toThrow('write failed');
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect((await h.submit({ ...input, requiresAuthorization: true })).ok).toBe(false);
    expect(h.call).not.toHaveBeenCalled();
    await h.deliver();
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('does not return a live claim to a helper pinned during the bridge round trip', async () => {
    const h = setup();
    await h.open();
    h.call.mockImplementationOnce(async () => { h.helper.pinned = true; return { ok: true, data: { ok: true } }; });
    expect((await h.submit({ ...input, requiresAuthorization: true })).ok).toBe(false);
    expect(h.call).toHaveBeenCalledTimes(1);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('still offers an ordinary Gemini input to its own marked main tab, without helper authority', async () => {
    const h = setup();
    h.main.url = home + '?cos-input=' + id;
    await h.deliver({ id, provider: 'gemini', conversationId: null });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(3,
      { type: 'clf-desktop-input', id, provider: 'gemini', conversationId: null });
  });

  it.each(['pinned', 'window', 'document', 'epoch', 'pending', 'foreign', 'command', 'catalog', 'conversation', 'revoked'])(
    'declines repeat offer, claim and cleanup when %s has changed', async reason => {
      const h = setup();
      await h.open();
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
      if (reason === 'pinned') h.helper.pinned = true;
      if (reason === 'window') h.helper.windowId = 20;
      if (reason === 'document') h.ctx.tabDocuments['42'] = 'replacement';
      if (reason === 'epoch') h.ctx.tabEpochs['42']++;
      if (reason === 'pending') h.helper.pendingUrl = home;
      if (reason === 'foreign') h.helper.url += '&cos-input=other';
      if (reason === 'command') h.helper.url += '&clf=other';
      if (reason === 'catalog') h.ctx.modelCatalogTarget = { tab: 42 };
      if (reason === 'conversation') h.helper.url = marker.replace('/app?', '/app/1234567812345678?');
      if (reason === 'revoked') h.ctx.geminiOwnedTabIds = [3];
      await h.deliver();
      expect((await h.submit({ ...input, requiresAuthorization: true })).ok).toBe(false);
      await h.deliver(close, []);
      expect(h.create).toHaveBeenCalledTimes(1);
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
      expect(h.call).not.toHaveBeenCalled();
      expect(h.remove).not.toHaveBeenCalled();
    });

  it('requires durable answer acceptance and rechecks the tab after the close probe', async () => {
    const h = setup();
    await h.open();
    h.helper.url = home;
    h.call.mockResolvedValueOnce({ ok: true, data: { ok: false } });
    await h.submit({ ...input, owner, response: 'test' });
    await h.deliver({ ...close, owner: '3:main:2' }, []);
    expect(h.reply).not.toHaveBeenCalled();
    h.reply.mockImplementationOnce(async () => { h.helper.pinned = true; return { safe: true }; });
    await h.deliver(close, []);
    expect(h.remove).not.toHaveBeenCalled();
    h.helper.pinned = false;
    await h.deliver(close, []);
    expect(h.remove.mock.calls).toEqual([[42]]);
  });
});
