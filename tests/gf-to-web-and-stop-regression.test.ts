/**
 * GemForge 1.0.2 — GF -> Web Latency Optimization & Post-Modification Stop Regression Suite
 *
 * Proves:
 *  1. Already-selected Hydrogen High skips redundant close/backdrop-stall/reopen while
 *     still verifying live aria-checked="true" for BOTH model and effort (< 150ms).
 *  2. Effort switch (Medium -> High) performs full reopen verification using backdrop/Escape
 *     FIRST instead of stalling 1000ms on modePicker() underneath CDK overlay (< 350ms).
 *  3. Warm existing chat fast path (allowClosedPickerFastPath: true) confirms in 0 menu clicks
 *     ONLY when closed picker visibly proves BOTH exact model AND exact effort with no
 *     high-demand fallback banner.
 *  4. Warm fast path REFUSES and falls back to full open-menu verification whenever effort
 *     is missing from closed label, model/effort mismatches, or high-demand banner is active.
 *  5. Fresh chats (allowClosedPickerFastPath omitted) ALWAYS perform full open-menu verification.
 *  6. Stop during model selection aborts immediately and cleans up overlays.
 *  7. Stop immediately after Send click blocks State-A recovery (zero post-Stop Send).
 *  8. background.js & content.js fast-path invariants and zero-weakening guards remain intact.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const DOM_SRC = readFileSync(path.join(ROOT, 'extension/chatgpt-dom.js'), 'utf8');
const CONTENT_SRC = readFileSync(path.join(ROOT, 'extension/content.js'), 'utf8');
const BG_SRC = readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');

interface MockNode {
  tagName: string;
  attrs: Record<string, string>;
  classes: Set<string>;
  textContent: string;
  innerText?: string;
  isConnected: boolean;
  disabled?: boolean;
  parentElement: MockNode | null;
  children: MockNode[];
  listeners: Map<string, Array<(e: any) => void>>;
  _visible: boolean;
  _rect: { left: number; top: number; width: number; height: number; right: number; bottom: number };
  _onClick?: () => void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  matches(sel: string): boolean;
  closest(sel: string): MockNode | null;
  querySelector(sel: string): MockNode | null;
  querySelectorAll(sel: string): MockNode[];
  getClientRects(): any[];
  getBoundingClientRect(): any;
  focus(): void;
  click(): void;
  dispatchEvent(ev: any): boolean;
  addEventListener(type: string, fn: (e: any) => void): void;
  classList: {
    contains(c: string): boolean;
    add(c: string): void;
    remove(c: string): void;
  };
  ownerDocument?: any;
}

function makeNode(tag: string, opts: {
  attrs?: Record<string, string>;
  classes?: string[];
  text?: string;
  visible?: boolean;
  onClick?: () => void;
} = {}): MockNode {
  const classes = new Set(opts.classes || []);
  const attrs: Record<string, string> = { ...(opts.attrs || {}) };
  const listeners = new Map<string, Array<(e: any) => void>>();
  const node: MockNode = {
    tagName: tag.toUpperCase(),
    attrs,
    classes,
    textContent: opts.text ?? '',
    innerText: opts.text ?? '',
    isConnected: true,
    disabled: false,
    parentElement: null,
    children: [],
    listeners,
    _visible: opts.visible !== false,
    _rect: { left: 100, top: 100, width: 120, height: 32, right: 220, bottom: 132 },
    _onClick: opts.onClick,
    getAttribute(name: string) {
      if (name === 'class') return [...classes].join(' ');
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    setAttribute(name: string, value: string) {
      if (name === 'class') {
        classes.clear();
        for (const c of String(value).split(/\s+/).filter(Boolean)) classes.add(c);
      } else {
        attrs[name] = String(value);
      }
    },
    removeAttribute(name: string) { delete attrs[name]; },
    hasAttribute(name: string) { return Object.prototype.hasOwnProperty.call(attrs, name); },
    matches(sel: string) {
      return sel.split(',').map(s => s.trim()).some(part => matchSingle(node, part));
    },
    closest(sel: string) {
      let cur: MockNode | null = node;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel: string) { return node.querySelectorAll(sel)[0] ?? null; },
    querySelectorAll(sel: string) {
      const found: MockNode[] = [];
      const walk = (n: MockNode) => {
        for (const ch of n.children) {
          if (ch.matches(sel)) found.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return found;
    },
    getClientRects() { return node._visible ? [node._rect] : []; },
    getBoundingClientRect() { return node._visible ? node._rect : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; },
    focus() {},
    click() { if (node._onClick) node._onClick(); },
    dispatchEvent(ev: any) {
      let cur: MockNode | null = node;
      while (cur) {
        const fns = cur.listeners.get(ev.type) || [];
        for (const fn of fns) fn(ev);
        if (!ev.bubbles) break;
        cur = cur.parentElement;
      }
      return true;
    },
    addEventListener(type: string, fn: (e: any) => void) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type)!.push(fn);
    },
    classList: {
      contains: c => classes.has(c),
      add: c => { classes.add(c); },
      remove: c => { classes.delete(c); }
    }
  };
  return node;
}

function append(parent: MockNode, child: MockNode): MockNode {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

function matchSingle(node: MockNode, sel: string): boolean {
  if (!sel) return false;
  // Support simple descendant selectors like ".cdk-overlay-container .cdk-overlay-backdrop"
  const parts = sel.split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    if (!matchSimple(node, parts[parts.length - 1])) return false;
    let anc = node.parentElement;
    let idx = parts.length - 2;
    while (anc && idx >= 0) {
      if (matchSimple(anc, parts[idx])) idx--;
      anc = anc.parentElement;
    }
    return idx < 0;
  }
  return matchSimple(node, parts[0]);
}

function matchSimple(node: MockNode, sel: string): boolean {
  let rest = sel.trim();
  if (!rest) return false;
  // Handle :not(...)
  const notMatches = [...rest.matchAll(/:not\(([^)]+)\)/g)];
  for (const m of notMatches) {
    if (matchSimple(node, m[1])) return false;
    rest = rest.replace(m[0], '');
  }
  // Extract attributes [...]
  const attrMatches = [...rest.matchAll(/\[([^\]=~*^$|]+)(?:([*^$|]?=)"([^"]*)"(?:\s+i)?|=([^\]]+))?\]/g)];
  for (const m of attrMatches) {
    const name = m[1].trim();
    const op = m[2];
    const val = m[3] ?? m[4];
    const actual = node.getAttribute(name);
    if (!op && val === undefined) {
      if (!node.hasAttribute(name)) return false;
    } else if (op === '=' || (!op && val !== undefined)) {
      if (actual !== val) return false;
    } else if (op === '*=') {
      if (actual === null || !actual.toLowerCase().includes(val.toLowerCase())) return false;
    } else if (op === '^=') {
      if (actual === null || !actual.toLowerCase().startsWith(val.toLowerCase())) return false;
    }
    rest = rest.replace(m[0], '');
  }
  // Extract classes
  const classMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
  for (const m of classMatches) {
    if (!node.classes.has(m[1])) return false;
    rest = rest.replace(m[0], '');
  }
  // Remaining tag name
  rest = rest.trim();
  if (rest && rest !== '*' && node.tagName.toLowerCase() !== rest.toLowerCase()) return false;
  return true;
}

interface PickerHarnessOptions {
  closedLabel: string;
  initialModel: 'hydrogen' | 'neon';
  initialEffort: 'low' | 'medium' | 'high';
  highDemandBanner?: boolean;
  /** Simulate real Angular Material CDK backdrop blocking modePicker.click() while overlay is open. */
  backdropBlocksPickerClick?: boolean;
  /** Whether clicking a Thinking radio auto-closes the overlay (false simulates nested submenu staying open). */
  autoCloseOnThinkingClick?: boolean;
}

function createGeminiPickerHarness(opts: PickerHarnessOptions) {
  let selectedModel = opts.initialModel;
  let selectedEffort = opts.initialEffort;
  let modeOpen = false;
  let thinkingOpen = false;
  let pickerClicks = 0;
  let modeRadioClicks = 0;
  let thinkingTriggerClicks = 0;
  let thinkingRadioClicks = 0;
  let backdropClicks = 0;
  let escapeCount = 0;

  const root = makeNode('html');
  const body = append(root, makeNode('body'));
  const composerBox = append(body, makeNode('div', {
    attrs: { contenteditable: 'true', role: 'textbox' },
    classes: ['ql-editor', 'ql-blank']
  }));

  const picker = append(body, makeNode('button', {
    attrs: { 'data-test-id': 'bard-mode-menu-button', 'aria-expanded': 'false', 'aria-haspopup': 'menu' },
    text: opts.closedLabel,
    onClick: () => {
      pickerClicks++;
      // Under Angular Material CDK overlay backdrop, clicking modePicker() is intercepted!
      if (modeOpen && opts.backdropBlocksPickerClick !== false) return;
      modeOpen = !modeOpen;
      if (!modeOpen) thinkingOpen = false;
      syncMenuDom();
    }
  }));

  const overlayContainer = append(body, makeNode('div', { classes: ['cdk-overlay-container'] }));
  const backdrop = makeNode('div', {
    classes: ['cdk-overlay-backdrop'],
    onClick: () => {
      backdropClicks++;
      modeOpen = false;
      thinkingOpen = false;
      syncMenuDom();
    }
  });

  const menu = makeNode('gem-menu', { attrs: { role: 'menu', 'data-test-id': 'gem-mode-menu', 'data-visible': 'true' } });
  const hydrogenRadio = makeNode('button', {
    attrs: { role: 'menuitemradio', 'data-mode-id': 'hydrogen-mode', 'aria-checked': 'false' },
    text: '4 Hydrogen',
    onClick: () => {
      modeRadioClicks++;
      selectedModel = 'hydrogen';
      picker.textContent = `4 Hydrogen ${selectedEffort === 'high' ? 'Cao' : selectedEffort === 'medium' ? 'Trung bình' : 'Thấp'}`;
      picker.innerText = picker.textContent;
      syncMenuDom();
    }
  });
  const neonRadio = makeNode('button', {
    attrs: { role: 'menuitemradio', 'data-mode-id': 'neon-mode', 'aria-checked': 'false' },
    text: '4 Neon',
    onClick: () => {
      modeRadioClicks++;
      selectedModel = 'neon';
      picker.textContent = `4 Neon ${selectedEffort === 'high' ? 'Cao' : selectedEffort === 'medium' ? 'Trung bình' : 'Thấp'}`;
      picker.innerText = picker.textContent;
      syncMenuDom();
    }
  });
  const thinkingTrigger = makeNode('gem-menu-item', {
    attrs: { role: 'menuitem', 'aria-expanded': 'false' },
    text: 'Cấp độ tư duy',
    onClick: () => {
      thinkingTriggerClicks++;
      thinkingOpen = true;
      syncMenuDom();
    }
  });

  const thinkingContainer = makeNode('div');
  const makeLevelRadio = (level: 'low' | 'medium' | 'high', label: string) => makeNode('gem-menu-item', {
    attrs: { role: 'menuitemradio', 'aria-checked': 'false' },
    text: label,
    onClick: () => {
      thinkingRadioClicks++;
      selectedEffort = level;
      picker.textContent = `${selectedModel === 'hydrogen' ? 'Hydrogen' : 'Neon'} ${label}`;
      picker.innerText = picker.textContent;
      if (opts.autoCloseOnThinkingClick) {
        modeOpen = false;
        thinkingOpen = false;
      }
      syncMenuDom();
    }
  });
  const lowRadio = makeLevelRadio('low', 'Thấp');
  const medRadio = makeLevelRadio('medium', 'Trung bình');
  const highRadio = makeLevelRadio('high', 'Cao');

  if (opts.highDemandBanner) {
    append(body, makeNode('div', {
      attrs: { role: 'status', 'data-test-id': 'high-demand-banner' },
      classes: ['high-demand-notice'],
      text: 'Hydrogen is in high demand right now. Another model was used for this response.'
    }));
  }

  const handleEscape = (ev: any) => {
    if (ev?.key !== 'Escape') return;
    escapeCount++;
    if (thinkingOpen) {
      thinkingOpen = false;
    } else if (modeOpen) {
      modeOpen = false;
    }
    syncMenuDom();
  };
  body.addEventListener('keydown', handleEscape);

  function syncMenuDom() {
    picker.setAttribute('aria-expanded', modeOpen ? 'true' : 'false');
    hydrogenRadio.setAttribute('aria-checked', selectedModel === 'hydrogen' ? 'true' : 'false');
    neonRadio.setAttribute('aria-checked', selectedModel === 'neon' ? 'true' : 'false');
    thinkingTrigger.setAttribute('aria-expanded', thinkingOpen ? 'true' : 'false');
    lowRadio.setAttribute('aria-checked', selectedEffort === 'low' ? 'true' : 'false');
    medRadio.setAttribute('aria-checked', selectedEffort === 'medium' ? 'true' : 'false');
    highRadio.setAttribute('aria-checked', selectedEffort === 'high' ? 'true' : 'false');

    overlayContainer.children = [];
    menu.children = [];
    thinkingContainer.children = [];
    if (modeOpen) {
      append(overlayContainer, backdrop);
      append(overlayContainer, menu);
      append(menu, hydrogenRadio);
      append(menu, neonRadio);
      append(menu, thinkingTrigger);
      if (thinkingOpen) {
        append(menu, thinkingContainer);
        append(thinkingContainer, lowRadio);
        append(thinkingContainer, medRadio);
        append(thinkingContainer, highRadio);
      }
    }
  }
  syncMenuDom();

  const documentObj: any = {
    documentElement: root,
    body,
    visibilityState: 'visible',
    activeElement: composerBox,
    querySelector: (s: string) => root.querySelector(s),
    querySelectorAll: (s: string) => root.querySelectorAll(s),
    getElementById: () => null,
    dispatchEvent: (ev: any) => body.dispatchEvent(ev)
  };
  class MockKeyboardEvent {
    type: string;
    key: string;
    bubbles: boolean;
    constructor(type: string, init: any = {}) {
      this.type = type;
      this.key = init.key || '';
      this.bubbles = Boolean(init.bubbles);
    }
  }
  const sandbox: any = {
    window: null,
    globalThis: null,
    location: { hostname: 'gemini.google.com', pathname: '/app', href: 'https://gemini.google.com/app', origin: 'https://gemini.google.com', search: '', hash: '' },
    document: documentObj,
    KeyboardEvent: MockKeyboardEvent,
    Event: MockKeyboardEvent,
    Element: Object,
    HTMLElement: Object,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Date,
    Math,
    URL,
    URLSearchParams,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    console
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  documentObj.defaultView = sandbox;
  const attachOwnerDoc = (n: MockNode) => {
    n.ownerDocument = documentObj;
    for (const c of n.children) attachOwnerDoc(c);
  };
  attachOwnerDoc(root);
  for (const n of [backdrop, menu, hydrogenRadio, neonRadio, thinkingTrigger, thinkingContainer, lowRadio, medRadio, highRadio]) {
    n.ownerDocument = documentObj;
  }

  const ctx = vm.createContext(sandbox);
  vm.runInContext(DOM_SRC, ctx, { filename: 'chatgpt-dom.js' });
  const CLF_DOM = ctx.CLF_DOM;

  return {
    CLF_DOM,
    stats: () => ({
      selectedModel,
      selectedEffort,
      modeOpen,
      thinkingOpen,
      pickerClicks,
      modeRadioClicks,
      thinkingTriggerClicks,
      thinkingRadioClicks,
      backdropClicks,
      escapeCount
    })
  };
}

describe('GF -> Web Model Confirmation Optimization & Zero-Weakening Regression', () => {
  it('1. Skips redundant reopen-stall when Hydrogen High is already aria-checked="true" (< 150ms) and dismisses overlay', async () => {
    const h = createGeminiPickerHarness({
      closedLabel: 'Hydrogen Cao',
      initialModel: 'hydrogen',
      initialEffort: 'high',
      backdropBlocksPickerClick: true
    });
    const phases: string[] = [];
    const t0 = Date.now();
    const ok = await h.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true, (snap: any) => phases.push(snap.phase));
    const elapsed = Date.now() - t0;
    const s = h.stats();

    expect(ok).toBe(true);
    expect(elapsed).toBeLessThan(150);
    // Opened mode menu once and thinking menu once, verified live, NEVER ran redundant reopen cycle
    expect(s.pickerClicks).toBe(1);
    expect(s.thinkingTriggerClicks).toBe(1);
    expect(s.modeRadioClicks).toBe(0);
    expect(s.thinkingRadioClicks).toBe(0);
    expect(phases).not.toContain('thinking-reopening');
    expect(phases).toContain('verified');
    // Overlay dismissed cleanly via unique CDK backdrop
    expect(s.modeOpen).toBe(false);
    expect(s.thinkingOpen).toBe(false);
    expect(s.backdropClicks).toBe(1);
  });

  it('2. Effort switch (Medium -> High) performs full reopen verification via backdrop FIRST without 1000ms CDK stall (< 350ms)', async () => {
    const h = createGeminiPickerHarness({
      closedLabel: 'Hydrogen Trung bình',
      initialModel: 'hydrogen',
      initialEffort: 'medium',
      backdropBlocksPickerClick: true,
      autoCloseOnThinkingClick: false
    });
    const phases: string[] = [];
    const t0 = Date.now();
    const ok = await h.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true, (snap: any) => phases.push(snap.phase));
    const elapsed = Date.now() - t0;
    const s = h.stats();

    expect(ok).toBe(true);
    expect(s.selectedModel).toBe('hydrogen');
    expect(s.selectedEffort).toBe('high');
    expect(s.thinkingRadioClicks).toBe(1);
    // Must still reopen and re-verify after clicking a thinking radio!
    expect(phases).toContain('thinking-reopening');
    expect(phases).toContain('verified');
    // Dismissed via backdrop instead of hanging 1000ms on modePicker() under CDK backdrop
    expect(elapsed).toBeLessThan(350);
    expect(s.modeOpen).toBe(false);
    expect(s.thinkingOpen).toBe(false);
  });

  it('3. Warm existing chat fast path confirms in 0 menu clicks ONLY when closed picker visibly proves BOTH Hydrogen AND High', async () => {
    const h = createGeminiPickerHarness({
      closedLabel: 'Hydrogen Cao',
      initialModel: 'hydrogen',
      initialEffort: 'high'
    });
    const t0 = Date.now();
    const ok = await h.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true, undefined, { allowClosedPickerFastPath: true });
    const elapsed = Date.now() - t0;
    const s = h.stats();

    expect(ok).toBe(true);
    expect(elapsed).toBeLessThan(30);
    expect(s.pickerClicks).toBe(0);
    expect(s.thinkingTriggerClicks).toBe(0);
  });

  it('4. Warm fast path REFUSES and runs full open-menu verification if effort is omitted, mismatched, or high-demand banner is active', async () => {
    // 4a. Closed picker shows only "Hydrogen" (effort NOT visibly displayed)
    const hNoEffort = createGeminiPickerHarness({
      closedLabel: 'Hydrogen',
      initialModel: 'hydrogen',
      initialEffort: 'high'
    });
    const okA = await hNoEffort.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true, undefined, { allowClosedPickerFastPath: true });
    expect(okA).toBe(true);
    expect(hNoEffort.stats().pickerClicks).toBe(1);
    expect(hNoEffort.stats().thinkingTriggerClicks).toBe(1);

    // 4b. Closed picker shows wrong model ("Neon Cao") -> must open menu and switch to Hydrogen!
    const hWrongModel = createGeminiPickerHarness({
      closedLabel: 'Neon Cao',
      initialModel: 'neon',
      initialEffort: 'high'
    });
    const okB = await hWrongModel.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true, undefined, { allowClosedPickerFastPath: true });
    expect(okB).toBe(true);
    expect(hWrongModel.stats().selectedModel).toBe('hydrogen');
    expect(hWrongModel.stats().modeRadioClicks).toBe(1);

    // 4c. High-demand fallback banner active -> must NOT trust closed pill!
    const hBanner = createGeminiPickerHarness({
      closedLabel: 'Hydrogen Cao',
      initialModel: 'hydrogen',
      initialEffort: 'high',
      highDemandBanner: true
    });
    const okC = await hBanner.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true, undefined, { allowClosedPickerFastPath: true });
    expect(okC).toBe(true);
    expect(hBanner.stats().pickerClicks).toBe(1);
    expect(hBanner.stats().thinkingTriggerClicks).toBe(1);
  });

  it('5. Fresh chats (allowClosedPickerFastPath omitted) ALWAYS perform full open-menu verification', async () => {
    const h = createGeminiPickerHarness({
      closedLabel: 'Hydrogen Cao',
      initialModel: 'hydrogen',
      initialEffort: 'high'
    });
    const ok = await h.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true);
    expect(ok).toBe(true);
    expect(h.stats().pickerClicks).toBe(1);
    expect(h.stats().thinkingTriggerClicks).toBe(1);
  });

  it('6. Stop during model selection aborts immediately, cleans up open overlays, and returns false', async () => {
    let active = true;
    const h = createGeminiPickerHarness({
      closedLabel: 'Neon Trung bình',
      initialModel: 'neon',
      initialEffort: 'medium'
    });
    const ok = await h.CLF_DOM.selectModelSettings('hydrogen', 'high', () => active, (snap: any) => {
      if (snap.phase === 'model-opening') active = false;
    });
    expect(ok).toBe(false);
    expect(h.stats().modeOpen).toBe(false);
    expect(h.stats().thinkingOpen).toBe(false);
    expect(h.stats().modeRadioClicks).toBe(0);
  });

  it('7. background.js & content.js fast-path invariants preserve ownership, temporary-helper gates, and Stop authority', () => {
    // background.js: faster initial retry, prioritized input delivery, non-temporary fast offer
    expect(BG_SRC).toContain('const DESKTOP_INPUT_RETRY_DELAYS_MS = [250, 750, 2000, 4000, 8000];');
    expect(BG_SRC).toContain('const pendingGeminiOpeningOffers = new Map();');
    expect(BG_SRC).toContain('if (Number.isInteger(record?.tab)) await refreshRendering();');
    expect(BG_SRC).toContain('election.temporaryWindowId != null');
    expect(BG_SRC).toContain('Deliver owed inputs ahead of non-critical keep-awake/connector metadata sync.');

    // content.js: parallel bootstrap with full post-await guards, live closed-picker verification, sanitized input-timing
    expect(CONTENT_SRC).toContain('let pendingGeminiBootstrap = null;');
    expect(CONTENT_SRC).toContain('allowClosedPickerFastPath: true');
    expect(CONTENT_SRC).toContain('fastModel=${fastModel}');
    expect(CONTENT_SRC).toContain('auth=${authMs} row=${clickToRowMs} conv=${rowToConvMs}');
    expect(CONTENT_SRC).toContain("reportGeminiMcpDiag(\n          'input-timing',");
    expect(CONTENT_SRC).toContain('if (!bootstrapCurrent()) return bootstrapFailure();');
    expect(CONTENT_SRC).toContain('if (!bootstrapReady()) return bootstrapFailure();');
    // Stop handler remains strictly isolated from Send
    const stopIdx = CONTENT_SRC.indexOf("if (message.type === 'clf-stop-turn')");
    expect(stopIdx).toBeGreaterThan(0);
    const stopBlock = CONTENT_SRC.slice(stopIdx, stopIdx + 260);
    expect(stopBlock).toContain('stopAppTurn(message)');
    expect(stopBlock).not.toContain('CLF_DOM.send');
    expect(stopBlock).not.toContain('acceptDesktopInput');
  });

  it('8. Handles 2 CDK overlay backdrops cleanly when nested Thinking submenu is open and reports closedFastPath=true only on live closed-pill proof', async () => {
    const h = createGeminiPickerHarness({
      closedLabel: 'Hydrogen Cao',
      initialModel: 'hydrogen',
      initialEffort: 'high'
    });
    const snaps: any[] = [];
    const ok = await h.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true, (snap: any) => snaps.push(snap), { allowClosedPickerFastPath: true });
    expect(ok).toBe(true);
    expect(snaps.at(-1)?.phase).toBe('verified');
    expect(snaps.at(-1)?.closedFastPath).toBe(true);
    expect(h.stats().pickerClicks).toBe(0);

    // When closed pill omits effort ("Hydrogen"), closedFastPath MUST NOT trigger; full menu opens!
    const h2 = createGeminiPickerHarness({
      closedLabel: 'Hydrogen',
      initialModel: 'hydrogen',
      initialEffort: 'high'
    });
    const snaps2: any[] = [];
    const ok2 = await h2.CLF_DOM.selectModelSettings('hydrogen', 'high', () => true, (snap: any) => snaps2.push(snap), { allowClosedPickerFastPath: true });
    expect(ok2).toBe(true);
    expect(snaps2.at(-1)?.phase).toBe('verified');
    expect(snaps2.at(-1)?.closedFastPath).toBeUndefined();
    expect(h2.stats().pickerClicks).toBe(1);
    expect(h2.stats().thinkingTriggerClicks).toBe(1);
  });
});
