import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Language } from '../src/renderer/i18n.js';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('lazy renderer i18n loading', () => {
  let dom: JSDOM;

  beforeEach(() => {
    vi.resetModules();
    dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
    for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement'] as const) {
      vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    dom.window.close();
  });

  it('skips redundant DOM writes on English boot while keeping bindings live for later locale loads', async () => {
    const i18n = await import('../src/renderer/i18n.js');
    i18n.setSyncLocaleLoadForTests(false);
    i18n.clearLoadedCatalogsForTests();

    const textSetter = vi.spyOn(Object.getOwnPropertyDescriptor(dom.window.Node.prototype, 'textContent')!, 'set');
    const setAttr = vi.spyOn(dom.window.Element.prototype, 'setAttribute');

    i18n.initLanguage();
    expect(textSetter).not.toHaveBeenCalled();
    // Only aria-pressed updates on [data-language] buttons should run; no title/placeholder/aria-label rewrites.
    const writtenAttrs = setAttr.mock.calls.map(call => call[0]);
    expect(writtenAttrs.every(attr => attr === 'aria-pressed')).toBe(true);

    // Pure punctuation / numbers remain untouched even across language switches.
    const heading = document.querySelector('.setup-heading h1')!;
    expect(heading.textContent).toBe('Setup');

    await i18n.ensureLanguage('vi');
    i18n.setLanguage('vi');
    const viCatalog = JSON.parse(readFileSync('src/renderer/locales/vi.json', 'utf8')) as Record<string, string>;
    expect(heading.textContent).toBe(viCatalog.Setup);
    expect(i18n.t('Settings')).toBe(viCatalog.Settings);
  });

  it('loads catalogs asynchronously via ensureLanguage with single-flight deduplication', async () => {
    const i18n = await import('../src/renderer/i18n.js');
    i18n.setSyncLocaleLoadForTests(false);
    i18n.clearLoadedCatalogsForTests();

    const gate = deferred<Record<string, string>>();
    const loader = vi.fn(() => gate.promise);
    i18n.setLocaleLoaderForTests(loader);

    // English is always a no-op.
    await i18n.ensureLanguage('en');
    expect(loader).not.toHaveBeenCalled();

    // Concurrent calls for the same locale coalesce into a single load.
    const first = i18n.ensureLanguage('de');
    const second = i18n.ensureLanguage('de');
    expect(loader).toHaveBeenCalledTimes(1);

    gate.resolve({ Setup: 'Einrichtung', Settings: 'Einstellungen' });
    await Promise.all([first, second]);

    // Subsequent call hits the in-memory cache.
    await i18n.ensureLanguage('de');
    expect(loader).toHaveBeenCalledTimes(1);

    i18n.setLanguage('de');
    expect(i18n.t('Settings')).toBe('Einstellungen');
  });

  it('guards setLanguage against out-of-order async resolutions using a monotonic generation counter', async () => {
    const i18n = await import('../src/renderer/i18n.js');
    i18n.setSyncLocaleLoadForTests(false);
    i18n.clearLoadedCatalogsForTests();
    i18n.initLanguage();

    const loads = new Map<Exclude<Language, 'en'>, Deferred<Record<string, string>>>([
      ['de', deferred()],
      ['ja', deferred()]
    ]);
    i18n.setLocaleLoaderForTests(locale => loads.get(locale)!.promise);

    const notified: Language[] = [];
    i18n.onLanguageChange(() => { notified.push(i18n.currentLanguage()); });

    const heading = document.querySelector('.setup-heading h1')!;
    i18n.setLanguage('de');
    i18n.setLanguage('ja');

    // Newer choice ('ja') resolves first.
    loads.get('ja')!.resolve({ Setup: 'セットアップ', Settings: '設定' });
    await vi.waitFor(() => {
      expect(i18n.currentLanguage()).toBe('ja');
    });
    expect(document.documentElement.lang).toBe('ja');
    expect(heading.textContent).toBe('セットアップ');
    expect(notified).toEqual(['ja']);

    // Older choice ('de') resolves later and MUST NOT overwrite 'ja'.
    loads.get('de')!.resolve({ Setup: 'Einrichtung', Settings: 'Einstellungen' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(i18n.currentLanguage()).toBe('ja');
    expect(document.documentElement.lang).toBe('ja');
    expect(heading.textContent).toBe('セットアップ');
    expect(notified).toEqual(['ja']);
    expect(window.localStorage.getItem('cos.ui.language')).toBe('ja');

    // Switching back to English while cached applies synchronously.
    i18n.setLanguage('en');
    expect(i18n.currentLanguage()).toBe('en');
    expect(heading.textContent).toBe('Setup');
    expect(notified).toEqual(['ja', 'en']);

    // And 'de' was cached from the finished request so picking it later applies synchronously.
    i18n.setLanguage('de');
    expect(i18n.currentLanguage()).toBe('de');
    expect(heading.textContent).toBe('Einrichtung');
  });

  it('repaints cos-browser-sign-in when an async locale finishes loading', async () => {
    const signInHtml = readFileSync('src/renderer/cos-browser-sign-in.html', 'utf8');
    dom.window.close();
    dom = new JSDOM(signInHtml, { url: 'https://local.test/' });
    for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement'] as const) {
      vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
    }

    const i18n = await import('../src/renderer/i18n.js');
    i18n.setSyncLocaleLoadForTests(false);
    i18n.clearLoadedCatalogsForTests();

    const gate = deferred<Record<string, string>>();
    i18n.setLocaleLoaderForTests(() => gate.promise);

    let pushState: ((state: unknown) => void) | null = null;
    (dom.window as unknown as { cosSignIn: unknown }).cosSignIn = {
      act: vi.fn(),
      onState: (listener: (state: unknown) => void) => { pushState = listener; },
      onLeave: vi.fn()
    };

    await import('../src/renderer/cos-browser-sign-in.js');
    pushState!({
      phase: 'choose',
      browsers: [{ id: 'chrome', label: 'Chrome', icon: null }],
      browser: null,
      launching: false,
      notice: null,
      appIcon: null,
      language: 'fr',
      tokens: {}
    });
    expect(document.getElementById('title')!.textContent).toBe('Sign in with Google');

    gate.resolve({ 'Sign in with Google': 'Se connecter avec Google', Cancel: 'Annuler' });
    await vi.waitFor(() => {
      expect(document.getElementById('title')!.textContent).toBe('Se connecter avec Google');
    });
    expect(document.getElementById('cancel')!.textContent).toBe('Annuler');
  });

  it('loads and repaints cos-browser-sign-in when saved locale matches incoming non-English state.language', async () => {
    const signInHtml = readFileSync('src/renderer/cos-browser-sign-in.html', 'utf8');
    dom.window.close();
    dom = new JSDOM(signInHtml, { url: 'https://local.test/' });
    for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement'] as const) {
      vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
    }
    window.localStorage.setItem('cos.ui.language', 'vi');

    const i18n = await import('../src/renderer/i18n.js');
    expect(i18n.currentLanguage()).toBe('vi');
    i18n.setSyncLocaleLoadForTests(false);
    i18n.clearLoadedCatalogsForTests();

    const gate = deferred<Record<string, string>>();
    const loader = vi.fn(() => gate.promise);
    i18n.setLocaleLoaderForTests(loader);

    let pushState: ((state: unknown) => void) | null = null;
    (dom.window as unknown as { cosSignIn: unknown }).cosSignIn = {
      act: vi.fn(),
      onState: (listener: (state: unknown) => void) => { pushState = listener; },
      onLeave: vi.fn()
    };

    await import('../src/renderer/cos-browser-sign-in.js');
    expect(loader).toHaveBeenCalledTimes(1);
    pushState!({
      phase: 'choose',
      browsers: [{ id: 'chrome', label: 'Chrome', icon: null }],
      browser: null,
      launching: false,
      notice: null,
      appIcon: null,
      language: 'vi',
      tokens: {}
    });
    expect(document.getElementById('title')!.textContent).toBe('Sign in with Google');

    gate.resolve({ 'Sign in with Google': 'Đăng nhập bằng Google', Cancel: 'Hủy' });
    await vi.waitFor(() => {
      expect(document.getElementById('title')!.textContent).toBe('Đăng nhập bằng Google');
    });
    expect(document.getElementById('cancel')!.textContent).toBe('Hủy');
    // Does not trigger redundant loads or repaint loops once resolved.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('does not persist failed locale and restores language controls when setLanguage loader rejects', async () => {
    window.localStorage.setItem('cos.ui.language', 'en');
    const i18n = await import('../src/renderer/i18n.js');
    i18n.setSyncLocaleLoadForTests(false);
    i18n.clearLoadedCatalogsForTests();
    i18n.initLanguage();

    const gate = deferred<Record<string, string>>();
    i18n.setLocaleLoaderForTests(() => gate.promise);

    const notified = vi.fn();
    i18n.onLanguageChange(notified);

    const select = document.getElementById('uiLanguage') as HTMLSelectElement;
    const enFlag = document.querySelector<HTMLButtonElement>('[data-language="en"]')!;
    const deFlag = document.querySelector<HTMLButtonElement>('[data-language="de"]')!;

    select.value = 'de';
    select.dispatchEvent(new dom.window.Event('change'));

    // Before resolution, failed choice is not persisted yet.
    expect(window.localStorage.getItem('cos.ui.language')).toBe('en');

    gate.reject(new Error('chunk load failed'));
    await vi.waitFor(() => {
      expect(select.value).toBe('en');
    });
    expect(i18n.currentLanguage()).toBe('en');
    expect(window.localStorage.getItem('cos.ui.language')).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(enFlag.getAttribute('aria-pressed')).toBe('true');
    expect(deFlag.getAttribute('aria-pressed')).toBe('false');
    expect(notified).not.toHaveBeenCalled();
  });

  it('indexes turn edit counts, start bounds and finish status identically to linear helpers', async () => {
    const { firstTurnStart, indexTurnEvents, turnEditCount, turnFinished, turnFrom } = await import('../src/renderer/turn-changes.js');
    const events = [
      { seq: 1, time: 1, source: 'extension', kind: 'turn_start', turnId: 't1', detail: 'reopen' },
      { seq: 2, time: 2, source: 'mcp', kind: 'tool_call', turnId: 't1', call: { outcome: 'ok', changes: [{ path: '/a.ts' }] } },
      { seq: 3, time: 3, source: 'mcp', kind: 'tool_call', turnId: 't1', agent: 'worker-1', call: { outcome: 'ok', changes: [{ path: '/w.ts' }] } },
      { seq: 4, time: 4, source: 'extension', kind: 'turn_start', turnId: 't2' },
      { seq: 5, time: 5, source: 'mcp', kind: 'tool_call', turnId: 't2', call: { outcome: 'ok', changes: [{ path: '/b.ts' }] } },
      { seq: 6, time: 6, source: 'extension', kind: 'turn_end', turnId: 't2', outcome: 'stopped' },
      { seq: 7, time: 7, source: 'extension', kind: 'turn_start', turnId: 't3' }
    ] as unknown as Parameters<typeof indexTurnEvents>[0];
    const index = indexTurnEvents(events);
    for (const turnId of ['t1', 't2', 't3', 'missing']) {
      expect(index.editCount(turnId)).toBe(turnEditCount(events, turnId));
      expect(index.from(turnId)).toBe(turnFrom(events, turnId));
      expect(index.hasFirstStart(turnId)).toBe(Boolean(firstTurnStart(events, turnId)));
      for (const anchor of [1, 3, 5, 8]) {
        expect(index.finished(turnId, anchor), `${turnId}@${anchor}`).toBe(turnFinished(events, turnId, anchor));
      }
    }
    expect(index.latestBoundarySeq('t2')).toBe(6);
  });

  it('shows a muted effort hint under disabled effort buttons when Orchestrator is selected', async () => {
    const { paintAgyComposerMenu } = await import('../src/renderer/agy-ui.js');
    const status = {
      state: 'ready',
      authenticated: true,
      configuredMode: 'auto',
      configuredEffort: 'high',
      configuredModel: 'orchestrator',
      usage: [],
      models: [
        { id: 'orchestrator', label: 'Orchestrator (Carbon/Neon/Argon)' },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }
      ]
    } as unknown as Parameters<typeof paintAgyComposerMenu>[1];
    paintAgyComposerMenu({ ui: { agyEnabled: true, agyModel: 'orchestrator', agyEffort: 'high', agyMode: 'auto' } } as never, status, vi.fn());
    const hint = document.getElementById('agyComposerEffortHint')!;
    expect(hint).not.toBeNull();
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toBe('Auto effort — agy CLI rejects --effort on Orchestrator. Pick Carbon/Claude (High) or Neon/Hydrogen (High/XHigh) to set effort.');
    expect(hint.previousElementSibling?.id).toBe('agyComposerEffortChoices');
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('#agyComposerEffortChoices button')];
    expect(buttons).toHaveLength(2);
    expect(buttons.every(btn => btn.disabled)).toBe(true);

    paintAgyComposerMenu({ ui: { agyEnabled: true, agyModel: 'gemini-4-neon-high', agyEffort: 'high', agyMode: 'auto' } } as never, status, vi.fn());
    expect(hint.hidden).toBe(true);
  });
});
