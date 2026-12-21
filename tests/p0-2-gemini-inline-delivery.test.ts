/**
 * GemForge 1.0.2 — P0-2 Regression Suite (RED -> GREEN)
 * Gemini inline delivery 4-state classification (A/B/C/D), Quill writeEditor sync,
 * scoped sendButton filtering (mic/disabled rejection), bounded State-A recovery,
 * zero duplicate Send in State B, DOM remount, F5, Stop before/after click,
 * Worker->Prime tool-result continuation, and non-suppressed delivery telemetry.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const DOM_SRC = readFileSync(path.join(ROOT, 'extension/chatgpt-dom.js'), 'utf8');
const CONTENT_SRC = readFileSync(path.join(ROOT, 'extension/content.js'), 'utf8');

class FakeClassList {
  private set = new Set<string>();
  constructor(initial: string[] = []) { initial.forEach(c => this.set.add(c)); }
  add(...names: string[]) { names.forEach(n => this.set.add(n)); }
  remove(...names: string[]) { names.forEach(n => this.set.delete(n)); }
  contains(name: string) { return this.set.has(name); }
  [Symbol.iterator]() { return this.set[Symbol.iterator](); }
}

class FakeNode {
  tagName: string;
  attrs = new Map<string, string>();
  classList: FakeClassList;
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  isConnected = true;
  disabled = false;
  visible = true;
  private _text = '';
  listeners = new Map<string, Array<(e: any) => void>>();
  onClick?: () => void;

  constructor(tag: string, opts: { attrs?: Record<string, string>; classes?: string[]; text?: string; disabled?: boolean; visible?: boolean } = {}) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(opts.attrs || {})) this.attrs.set(k, v);
    this.classList = new FakeClassList(opts.classes || []);
    this._text = opts.text ?? '';
    this.disabled = Boolean(opts.disabled);
    this.visible = opts.visible !== false;
  }

  get textContent(): string {
    if (this.children.length > 0 && !this._text) {
      return this.children.map(c => c.textContent).join('\n');
    }
    return this._text;
  }
  set textContent(v: string) {
    this._text = String(v ?? '');
    this.children = [];
  }
  get innerText(): string { return this.textContent; }
  set innerText(v: string) { this.textContent = v; }

  appendChild(child: FakeNode): FakeNode {
    child.parentElement = this;
    child.isConnected = this.isConnected;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode): void {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentElement = null;
    child.isConnected = false;
  }
  contains(other: FakeNode | null): boolean {
    for (let cur = other; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, val: string): void { this.attrs.set(name, String(val)); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  getClientRects() { return this.visible && this.isConnected ? [{ width: 40, height: 24 }] : []; }
  getBoundingClientRect() { return this.visible && this.isConnected ? { width: 40, height: 24, top: 10, left: 10, right: 50, bottom: 34 } : { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }; }
  focus() {}
  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatchEvent(ev: any) {
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev);
    return true;
  }
  click() {
    this.onClick?.();
    this.dispatchEvent({ type: 'click', target: this });
  }
  matches(selector: string): boolean {
    const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
    return parts.some(part => matchSimpleSelector(this, part));
  }
  closest(selector: string): FakeNode | null {
    for (let cur: FakeNode | null = this; cur; cur = cur.parentElement) {
      if (cur.matches(selector)) return cur;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchSingleAtom(node: FakeNode, atom: string): boolean {
  let rem = atom.trim();
  if (!rem) return false;
  // Handle :not([disabled])
  const notDisabled = rem.includes(':not([disabled])');
  if (notDisabled) {
    if (node.disabled || node.attrs.has('disabled')) return false;
    rem = rem.replace(':not([disabled])', '');
  }
  // Tag prefix
  const tagM = rem.match(/^([a-zA-Z0-9_-]+)/);
  if (tagM) {
    if (node.tagName !== tagM[1].toUpperCase()) return false;
    rem = rem.slice(tagM[0].length);
  }
  // Classes
  for (const cm of rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    if (!node.classList.contains(cm[1])) return false;
  }
  // Attributes
  for (const am of rem.matchAll(/\[([a-zA-Z0-9_-]+)(?:(\*)?="([^"]*)"(\s+i)?)?\]/g)) {
    const [, attr, star, val, ci] = am;
    const actual = attr === 'disabled' ? (node.disabled ? '' : node.getAttribute(attr)) : node.getAttribute(attr);
    if (actual === null) return false;
    if (val !== undefined) {
      const a = ci ? actual.toLowerCase() : actual;
      const b = ci ? val.toLowerCase() : val;
      if (star === '*') { if (!a.includes(b)) return false; }
      else if (a !== b) return false;
    }
  }
  return true;
}

function matchSimpleSelector(node: FakeNode, sel: string): boolean {
  const tokens = sel.trim().split(/\s+/);
  if (!matchSingleAtom(node, tokens[tokens.length - 1])) return false;
  if (tokens.length === 1) return true;
  let cur = node.parentElement;
  for (let i = tokens.length - 2; i >= 0; i--) {
    let matched = false;
    while (cur) {
      if (matchSingleAtom(cur, tokens[i])) { matched = true; cur = cur.parentElement; break; }
      cur = cur.parentElement;
    }
    if (!matched) return false;
  }
  return true;
}

function createGeminiHarness(opts: {
  convId?: string;
  execCommandSucceeds?: boolean;
  initialUserText?: string;
  initialAssistantText?: string;
} = {}) {
  const convId = opts.convId ?? '1e1fda9497a52f8b';
  const docRoot = new FakeNode('html');
  const body = new FakeNode('body');
  docRoot.appendChild(body);

  // Add a decoy "Send feedback" button in header earlier in DOM order!
  const header = new FakeNode('header');
  const decoyFeedbackBtn = new FakeNode('button', { attrs: { 'aria-label': 'Send feedback' } });
  let decoyClicks = 0;
  decoyFeedbackBtn.onClick = () => { decoyClicks += 1; };
  header.appendChild(decoyFeedbackBtn);
  body.appendChild(header);

  const thread = new FakeNode('main');
  body.appendChild(thread);

  const addUserRow = (text: string) => {
    const uq = new FakeNode('user-query');
    const qt = new FakeNode('div', { classes: ['query-text'], text });
    uq.appendChild(qt);
    thread.appendChild(uq);
    return uq;
  };
  const addAssistantRow = (text: string) => {
    const mr = new FakeNode('model-response');
    const mc = new FakeNode('message-content', { text });
    mr.appendChild(mc);
    thread.appendChild(mr);
    return mr;
  };

  if (opts.initialUserText) addUserRow(opts.initialUserText);
  if (opts.initialAssistantText) addAssistantRow(opts.initialAssistantText);

  const inputArea = new FakeNode('input-area-v2');
  const richTextarea = new FakeNode('rich-textarea');
  let editor = new FakeNode('div', {
    classes: ['ql-editor', 'ql-blank'],
    attrs: { contenteditable: 'true', role: 'textbox' },
    text: ''
  });
  richTextarea.appendChild(editor);
  inputArea.appendChild(richTextarea);

  const sendContainer = new FakeNode('div', { classes: ['send-button-container'] });
  const micBtn = new FakeNode('button', {
    classes: ['speech-dictation-mic-button'],
    attrs: { 'aria-label': 'Sử dụng micrô' }
  });
  let micClicks = 0;
  micBtn.onClick = () => { micClicks += 1; };
  sendContainer.appendChild(micBtn);

  const sendBtn = new FakeNode('button', {
    classes: ['send-button', 'mat-mdc-button-disabled'],
    attrs: { 'aria-label': 'Gửi tin nhắn' }
  });
  let sendClicks = 0;
  sendBtn.onClick = () => { sendClicks += 1; };
  sendContainer.appendChild(sendBtn);

  const stopBtn = new FakeNode('button', {
    classes: ['stop'],
    attrs: { 'aria-label': 'Dừng trả lời' },
    visible: false
  });
  sendContainer.appendChild(stopBtn);

  inputArea.appendChild(sendContainer);
  body.appendChild(inputArea);

  let selectionRangeNodes: FakeNode[] = [];
  const fakeDocument: any = {
    documentElement: docRoot,
    body,
    visibilityState: 'visible',
    activeElement: body,
    hasFocus: () => true,
    querySelectorAll: (s: string) => docRoot.querySelectorAll(s),
    querySelector: (s: string) => docRoot.querySelector(s),
    createElement: (tag: string) => new FakeNode(tag),
    createRange: () => ({
      selectNodeContents: (n: FakeNode) => { selectionRangeNodes = [n]; }
    }),
    getSelection: () => ({
      rangeCount: selectionRangeNodes.length,
      removeAllRanges: () => { selectionRangeNodes = []; },
      addRange: () => {},
      selectAllChildren: (n: FakeNode) => { selectionRangeNodes = [n]; }
    }),
    addEventListener: (t: string, fn: any) => docRoot.addEventListener(t, fn),
    removeEventListener: (t: string, fn: any) => docRoot.removeEventListener(t, fn),
    execCommand: (cmd: string, _ui: boolean, val?: string) => {
      if (opts.execCommandSucceeds === false) return false;
      if (cmd === 'insertText' && typeof val === 'string') {
        editor.textContent = val;
        editor.classList.remove('ql-blank');
        return true;
      }
      return true;
    }
  };

  class FakeEvent {
    type: string;
    bubbles: boolean;
    cancelable: boolean;
    constructor(type: string, init: any = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
  }
  class FakeInputEvent extends FakeEvent {
    inputType: string;
    data: string | null;
    constructor(type: string, init: any = {}) {
      super(type, init);
      this.inputType = init.inputType ?? '';
      this.data = init.data ?? null;
    }
  }
  class FakeMouseEvent extends FakeEvent {}
  class FakeKeyboardEvent extends FakeEvent {
    key: string;
    code: string;
    keyCode: number;
    which: number;
    composed: boolean;
    constructor(type: string, init: any = {}) {
      super(type, init);
      this.key = init.key ?? '';
      this.code = init.code ?? '';
      this.keyCode = init.keyCode ?? 0;
      this.which = init.which ?? 0;
      this.composed = Boolean(init.composed);
    }
  }

  const sandbox: any = {
    window: null,
    globalThis: null,
    document: fakeDocument,
    location: { hostname: 'gemini.google.com', pathname: `/app/${convId}`, href: `https://gemini.google.com/app/${convId}`, origin: 'https://gemini.google.com', search: '', hash: '' },
    Event: FakeEvent,
    InputEvent: FakeInputEvent,
    MouseEvent: FakeMouseEvent,
    PointerEvent: FakeMouseEvent,
    KeyboardEvent: FakeKeyboardEvent,
    Element: FakeNode,
    HTMLElement: FakeNode,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    getComputedStyle: (el: FakeNode) => ({
      display: el.visible ? 'block' : 'none',
      visibility: el.visible ? 'visible' : 'hidden',
      opacity: el.visible ? '1' : '0'
    }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    URL,
    URLSearchParams,
    console
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  fakeDocument.defaultView = sandbox;

  vm.runInNewContext(DOM_SRC, sandbox, { filename: 'chatgpt-dom.js' });
  const dom = sandbox.CLF_DOM;

  return {
    dom,
    docRoot,
    inputArea,
    richTextarea,
    get editor() { return editor; },
    replaceEditor: (newText: string) => {
      richTextarea.removeChild(editor);
      editor = new FakeNode('div', {
        classes: ['ql-editor'],
        attrs: { contenteditable: 'true', role: 'textbox' },
        text: newText
      });
      richTextarea.appendChild(editor);
      return editor;
    },
    sendContainer,
    sandbox,
    sendBtn,
    micBtn,
    stopBtn,
    decoyFeedbackBtn,
    addUserRow,
    addAssistantRow,
    getClicks: () => ({ sendClicks, micClicks, decoyClicks }),
    resetClicks: () => { sendClicks = 0; micClicks = 0; decoyClicks = 0; }
  };
}

describe('P0-2: Gemini inline delivery 4-state machine (A/B/C/D), Quill sync, scoped Send & Stop safety', () => {
  it('1. composer not ready: ignores decoy Send feedback, mic button, and mat-mdc-button-disabled Send button; clears ql-blank on fallback writeEditor', async () => {
    const h = createGeminiHarness({ execCommandSucceeds: false, initialUserText: 'Q1', initialAssistantText: '```json\n{"cos_mcp":true}\n```' });
    const inserted = h.dom.insertPrompt('[cos-mcp-result] ok', true);
    expect(inserted).toBe(true);
    // Quill fallback writeEditor MUST clear ql-blank!
    expect(h.editor.classList.contains('ql-blank')).toBe(false);

    // Enable the real Send button AFTER 120ms (removing Angular mat-mdc-button-disabled)
    setTimeout(() => {
      h.sendBtn.classList.remove('mat-mdc-button-disabled');
    }, 120);

    h.sendBtn.onClick = () => {
      h.editor.textContent = '';
      h.addUserRow('[cos-mcp-result] ok');
    };

    const probes: any[] = [];
    const ok = await h.dom.send({
      acceptanceTimeoutMs: 1200,
      onReceiptProbe: (p: any) => probes.push(p)
    });

    expect(ok).toBe(true);
    // MUST NEVER have clicked decoy header feedback button or mic button!
    expect(h.getClicks().decoyClicks).toBe(0);
    expect(h.getClicks().micClicks).toBe(0);
    expect(probes.at(-1)?.deliveryState).toBe('accepted');
  });

  it('2. DOM remount immediately before Send refuses without clicking stale button', async () => {
    const h = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    h.sendBtn.classList.remove('mat-mdc-button-disabled');
    h.dom.insertPrompt('[cos-mcp-result] remount-check', true);

    let refusedWhy = '';
    const ok = await h.dom.send({
      acceptanceTimeoutMs: 500,
      explain: (w: string) => { refusedWhy = w; },
      beforeSend: async () => {
        h.replaceEditor('[cos-mcp-result] remount-check');
        return true;
      }
    });

    expect(ok).toBe(false);
    expect(refusedWhy).toBe('draft-changed');
    expect(h.getClicks().sendClicks).toBe(0);
  });

  it('3. Test 4 & Test 5 exact repro — State A (not_submitted) ignored first click triggers ONE bounded recovery click and succeeds (State C)', async () => {
    const h = createGeminiHarness({ execCommandSucceeds: false, initialUserText: 'Q1', initialAssistantText: '```json\n{"cos_mcp":true}\n```' });
    h.sendBtn.classList.remove('mat-mdc-button-disabled');
    h.dom.insertPrompt('[cos-mcp-result] agents-status-ok', true);

    let clicks = 0;
    h.sendBtn.onClick = () => {
      clicks += 1;
      if (clicks === 1) {
        // Simulate Gemini Angular silently ignoring click #1: draft remains untouched in composer, no user row!
        return;
      }
      // Click #2 (bounded State-A recovery) succeeds!
      h.editor.textContent = '';
      h.addUserRow('[cos-mcp-result] agents-status-ok');
    };

    const probes: any[] = [];
    const ok = await h.dom.send({
      acceptanceTimeoutMs: 3000,
      notSubmittedCheckMs: 180,
      allowNotSubmittedRecovery: true,
      onReceiptProbe: (p: any) => probes.push(p)
    });

    expect(ok).toBe(true);
    expect(clicks).toBe(2);
    expect(probes.at(-1)?.deliveryState).toBe('accepted');
    expect(probes.at(-1)?.recoveryAttempted).toBe(true);
  });

  it('4. persistent State A (not_submitted) caps at 1 recovery click and explicitly reports deliveryState="not_submitted"', async () => {
    const h = createGeminiHarness({ execCommandSucceeds: false, initialUserText: 'Q1', initialAssistantText: 'A1' });
    h.sendBtn.classList.remove('mat-mdc-button-disabled');
    h.dom.insertPrompt('[cos-mcp-result] stuck-draft', true);

    let clicks = 0;
    h.sendBtn.onClick = () => { clicks += 1; /* both clicks ignored, draft remains untouched */ };

    const probes: any[] = [];
    const ok = await h.dom.send({
      acceptanceTimeoutMs: 650,
      notSubmittedCheckMs: 150,
      allowNotSubmittedRecovery: true,
      onReceiptProbe: (p: any) => probes.push(p)
    });

    expect(ok).toBe(false);
    expect(clicks).toBe(2); // 1 initial + max 1 bounded recovery
    expect(probes.at(-1)?.deliveryState).toBe('not_submitted');
    expect(probes.at(-1)?.recoveryAttempted).toBe(true);
  });

  it('5. State B (submitted_unconfirmed — composer cleared / slow user row) NEVER triggers duplicate click; accepts slow user row when it arrives', async () => {
    const h = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    h.sendBtn.classList.remove('mat-mdc-button-disabled');
    h.dom.insertPrompt('[cos-mcp-result] slow-mount', true);

    let clicks = 0;
    h.sendBtn.onClick = () => {
      clicks += 1;
      // Gemini accepted click and cleared composer immediately, but <user-query> mounts 350ms later
      h.editor.textContent = '';
      setTimeout(() => h.addUserRow('[cos-mcp-result] slow-mount'), 350);
    };

    const probes: any[] = [];
    const ok = await h.dom.send({
      acceptanceTimeoutMs: 1200,
      notSubmittedCheckMs: 120,
      allowNotSubmittedRecovery: true,
      onReceiptProbe: (p: any) => probes.push(p)
    });

    expect(ok).toBe(true);
    expect(clicks).toBe(1); // ZERO duplicate Send!
    expect(probes.at(-1)?.deliveryState).toBe('accepted');
    expect(probes.at(-1)?.recoveryAttempted).toBe(false);
  });

  it('6. State B (submitted_unconfirmed — composer cleared, no user row before timeout) NEVER retries and reports submitted_unconfirmed', async () => {
    const h = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    h.sendBtn.classList.remove('mat-mdc-button-disabled');
    h.dom.insertPrompt('[cos-mcp-result] ambiguous', true);

    let clicks = 0;
    h.sendBtn.onClick = () => {
      clicks += 1;
      h.editor.textContent = ''; // Ambiguous! Draft gone, maybe network slow
    };

    const probes: any[] = [];
    const ok = await h.dom.send({
      acceptanceTimeoutMs: 500,
      notSubmittedCheckMs: 120,
      allowNotSubmittedRecovery: true,
      onReceiptProbe: (p: any) => probes.push(p)
    });

    expect(ok).toBe(false);
    expect(clicks).toBe(1); // MUST NOT retry in State B!
    expect(probes.at(-1)?.deliveryState).toBe('submitted_unconfirmed');
  });

  it('7. rejected / duplicate receipt classifies submitted_unconfirmed with ZERO retry', async () => {
    const h = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    h.sendBtn.classList.remove('mat-mdc-button-disabled');
    h.dom.insertPrompt('[cos-mcp-result] dup-receipt', true);

    let clicks = 0;
    h.sendBtn.onClick = () => {
      clicks += 1;
      h.editor.textContent = '';
      h.addUserRow('[cos-mcp-result] dup-receipt');
    };

    const probes: any[] = [];
    const ok = await h.dom.send({
      acceptanceTimeoutMs: 400,
      notSubmittedCheckMs: 100,
      allowNotSubmittedRecovery: true,
      acceptUserReceipt: () => false, // Owner rejects duplicate/wrong-position receipt
      onReceiptProbe: (p: any) => probes.push(p)
    });

    expect(ok).toBe(false);
    expect(clicks).toBe(1);
    expect(probes.at(-1)?.state).toBe('owner-rejected');
    expect(probes.at(-1)?.deliveryState).toBe('submitted_unconfirmed');
  });

  it('8. F5 / document loss or Stop right before & right after click aborts cleanly with State D (definite_error) and ZERO unauthorized clicks', async () => {
    // 8a: Stop right before click
    const h1 = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    h1.sendBtn.classList.remove('mat-mdc-button-disabled');
    h1.dom.insertPrompt('[cos-mcp-result] stop-before', true);
    let stopped = false;
    const okBefore = await h1.dom.send({
      acceptanceTimeoutMs: 400,
      stillCurrent: () => !stopped,
      beforeSend: async () => { stopped = true; return true; }
    });
    expect(okBefore).toBe(false);
    expect(h1.getClicks().sendClicks).toBe(0);

    // 8b: Stop/F5 right after ignored click #1 -> MUST abort immediately (State D) and NEVER issue recovery click #2!
    const h2 = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    h2.sendBtn.classList.remove('mat-mdc-button-disabled');
    h2.dom.insertPrompt('[cos-mcp-result] stop-after', true);
    let aliveAfter = true;
    let clicks = 0;
    h2.sendBtn.onClick = () => {
      clicks += 1;
      setTimeout(() => { aliveAfter = false; }, 50);
    };
    const earlyProbes: any[] = [];
    const okAfter = await h2.dom.send({
      acceptanceTimeoutMs: 1000,
      notSubmittedCheckMs: 160,
      allowNotSubmittedRecovery: true,
      stillCurrentAfterClick: () => aliveAfter,
      onEarlyReceiptProbe: (p: any) => earlyProbes.push(p)
    });
    expect(okAfter).toBe(false);
    expect(clicks).toBe(1);
    expect(earlyProbes.at(-1)?.deliveryState).toBe('definite_error');
  });

  it('9. content.js preserves unconfirmed State-B drafts, opts into bounded State-A recovery, and never suppresses per-turn result-context-delivery diagnostics', () => {
    expect(CONTENT_SRC).toContain("allowNotSubmittedRecovery: deliveryMode === 'inline'");
    expect(CONTENT_SRC).toContain("deliveryState === 'not_submitted'");
    expect(CONTENT_SRC).toContain('NEVER_DEDUP_GEMINI_DIAG_STAGES');
  });

  it('10. Vietnamese micrô button (without legacy class), expand button, and mat-icon[fonticon="mic"] are strictly rejected while aria-label="Gửi" is accepted', () => {
    const h = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    // Remove legacy mic class to mirror modern Angular Material button (<button class="mdc-icon-button" aria-label="Sử dụng micrô">)
    h.micBtn.classList.remove('speech-dictation-mic-button');
    h.micBtn.classList.add('mdc-icon-button');
    // Hide the send button temporarily so fallback selector `.send-button-container button:not([disabled])` is tested!
    h.sendBtn.visible = false;

    const expandBtn = new FakeNode('button', { classes: ['mdc-icon-button'], attrs: { 'aria-label': 'Mở rộng' } });
    const iconOnlyMic = new FakeNode('button', { classes: ['mdc-icon-button'] });
    const micIcon = new FakeNode('mat-icon', { attrs: { fonticon: 'mic' } });
    iconOnlyMic.appendChild(micIcon);
    h.sendContainer.appendChild(expandBtn);
    h.sendContainer.appendChild(iconOnlyMic);

    // MUST return null — NEVER fall back to "Sử dụng micrô", "Mở rộng", or mat-icon[fonticon="mic"]!
    expect(h.dom.sendButton()).toBeNull();

    // Now expose a Vietnamese short-label Send button (`aria-label="Gửi"` without `.send-button` class)
    const vnShortSend = new FakeNode('button', { classes: ['mdc-icon-button'], attrs: { 'aria-label': 'Gửi' } });
    h.sendContainer.appendChild(vnShortSend);
    expect(h.dom.sendButton()).toBe(vnShortSend);
  });

  it('11. Unfocused Quill fallback writeEditor dispatches beforeinput/input/change with <p> paragraphs and send() waits for Angular to enable the true Send button', async () => {
    const h = createGeminiHarness({ execCommandSucceeds: false, initialUserText: 'Q1', initialAssistantText: 'A1' });
    const eventsSeen: string[] = [];
    h.editor.addEventListener('beforeinput', () => eventsSeen.push('beforeinput'));
    h.editor.addEventListener('input', () => eventsSeen.push('input'));
    h.editor.addEventListener('change', () => eventsSeen.push('change'));

    const inserted = h.dom.insertPrompt('[cos-mcp-result]\nline2', true);
    expect(inserted).toBe(true);
    expect(eventsSeen).toEqual(['beforeinput', 'input', 'change']);
    // Must preserve Quill <p> structure for multiline text
    expect(h.editor.children.length).toBe(2);
    expect(h.editor.children[0].tagName).toBe('P');
    expect(h.editor.children[1].tagName).toBe('P');

    // Simulate Angular/Quill async commit after 60ms enabling Send button
    setTimeout(() => {
      h.sendBtn.classList.remove('mat-mdc-button-disabled');
    }, 60);

    let clickTime = 0;
    const t0 = Date.now();
    h.sendBtn.onClick = () => {
      clickTime = Date.now() - t0;
      h.editor.textContent = '';
      h.addUserRow('[cos-mcp-result]\nline2');
    };

    const ok = await h.dom.send({ acceptanceTimeoutMs: 1200 });
    expect(ok).toBe(true);
    expect(clickTime).toBeGreaterThanOrEqual(45);
    expect(h.getClicks().micClicks).toBe(0);
  });

  it('12. Exact T4 Cycle 2 repro: same enabled Send button ignores synthetic click in State A -> bounded recovery submits via focused Enter WITHOUT wiping valid draft', async () => {
    const h = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    h.sendBtn.classList.remove('mat-mdc-button-disabled');
    h.dom.insertPrompt('[cos-mcp-result] t4-cycle2-repro', true);

    let sendClicks = 0;
    let enterDispatched = 0;
    let editorWipedDuringRecovery = false;
    h.sendBtn.onClick = () => {
      sendClicks += 1;
      // Ignore synthetic button click completely (exact T4 Cycle 2 observed failure!)
    };
    const origExec = h.sandbox.document.execCommand;
    h.sandbox.document.execCommand = (cmd: string, ...rest: any[]) => {
      if (sendClicks > 0 && (cmd === 'selectAll' || cmd === 'insertText')) editorWipedDuringRecovery = true;
      return origExec(cmd, ...rest);
    };
    h.editor.addEventListener('keydown', (ev: any) => {
      if (ev.key === 'Enter') {
        enterDispatched += 1;
        h.editor.textContent = '';
        h.addUserRow('[cos-mcp-result] t4-cycle2-repro');
      }
    });

    const probes: any[] = [];
    const earlyProbes: any[] = [];
    const ok = await h.dom.send({
      acceptanceTimeoutMs: 1500,
      notSubmittedCheckMs: 120,
      allowNotSubmittedRecovery: true,
      onReceiptProbe: (p: any) => probes.push(p),
      onEarlyReceiptProbe: (p: any) => earlyProbes.push(p)
    });

    expect(ok).toBe(true);
    expect(sendClicks).toBe(1);
    expect(enterDispatched).toBe(1);
    expect(editorWipedDuringRecovery).toBe(false);
    expect(earlyProbes.some(p => p.state === 'state-a-recovery-enter')).toBe(true);
    expect(probes.at(-1)?.deliveryState).toBe('accepted');
    expect(probes.at(-1)?.recoveryAttempted).toBe(true);
  });

  it('13. DOM remount of Send button before State-A recovery clicks the fresh replacement button ONCE (zero Enter double-fire)', async () => {
    const h = createGeminiHarness({ initialUserText: 'Q1', initialAssistantText: 'A1' });
    h.sendBtn.classList.remove('mat-mdc-button-disabled');
    h.dom.insertPrompt('[cos-mcp-result] remounted-send-btn', true);

    let oldClicks = 0;
    let newClicks = 0;
    let enterDispatched = 0;
    h.editor.addEventListener('keydown', (ev: any) => { if (ev.key === 'Enter') enterDispatched += 1; });

    const freshSendBtn = new FakeNode('button', {
      classes: ['send-button'],
      attrs: { 'aria-label': 'Gửi tin nhắn' }
    });
    freshSendBtn.onClick = () => {
      newClicks += 1;
      h.editor.textContent = '';
      h.addUserRow('[cos-mcp-result] remounted-send-btn');
    };

    h.sendBtn.onClick = () => {
      oldClicks += 1;
      // Replace Send button in DOM right after click #1 is ignored
      h.sendContainer.removeChild(h.sendBtn);
      h.sendContainer.appendChild(freshSendBtn);
    };

    const ok = await h.dom.send({
      acceptanceTimeoutMs: 1500,
      notSubmittedCheckMs: 120,
      allowNotSubmittedRecovery: true
    });

    expect(ok).toBe(true);
    expect(oldClicks).toBe(1);
    expect(newClicks).toBe(1);
    expect(enterDispatched).toBe(0);
  });

  it('14. content.js ensures gemini_worker_visibility on unfocused/hidden tabs before inline tool-result delivery and emits sanitized btn/recMode diagnostics', () => {
    const idx = CONTENT_SRC.indexOf("reportGeminiMcpDiag('result-context-budget'");
    expect(idx).toBeGreaterThan(0);
    const deliverySlice = CONTENT_SRC.slice(idx, idx + 12500);
    expect(deliverySlice).toContain("type: 'gemini_worker_visibility'");
    expect(deliverySlice).toContain('btn=');
    expect(deliverySlice).toContain('recMode=');
  });
});
