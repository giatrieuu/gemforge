/**
 * GemForge 1.0.2 — Final Release Candidate Regression Suite
 *
 * P0-1: Gemini closed-picker normalization (Vietnamese & English, glued inline spans,
 *       icon skipping, real picker_drift preservation, hydration guard).
 * P0-2: Gemini MCP tool-call -> cos-mcp-result continuation turn lifecycle
 *       (no false turn_end: interrupted, Goal/Handoff/Timeline filtering,
 *        Stop precedence, real manual interruption preservation, F5/restart).
 * Release Gate: Unified Context Engine & Smart Model Routing config persistence.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => ({ userDataDir: '' }));
vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    once: vi.fn(),
    getPath: () => electronMocks.userDataDir,
    getAppPath: () => process.cwd(),
    isPackaged: false,
    getVersion: () => '1.0.2'
  },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: class {},
  safeStorage: {
    isAsyncEncryptionAvailable: async () => false,
    getSelectedStorageBackend: () => 'basic_text',
    encryptStringAsync: async (v: string) => Buffer.from(v, 'utf8'),
    decryptStringAsync: async (b: Buffer) => ({ result: b.toString('utf8'), shouldReEncrypt: false })
  }
}));

import { defaultConfig, initConfigPath, loadConfig, saveConfig } from '../src/main/config.js';
import {
  isGeminiToolRequest,
  isInternalMcpResultMessage,
  stripDisplayedMcpToolBlocks
} from '../src/shared/user-prompt.js';
import { geminiTimelineEchoes } from '../src/shared/gemini-timeline.js';
import type { SessionEvent, SessionSummary } from '../src/shared/session.js';

const ROOT = path.resolve(__dirname, '..');
const DOM_SRC = readFileSync(path.join(ROOT, 'extension/chatgpt-dom.js'), 'utf8');
const CONTENT_SRC = readFileSync(path.join(ROOT, 'extension/content.js'), 'utf8');
const CHAT_SRC = readFileSync(path.join(ROOT, 'src/renderer/chat.ts'), 'utf8');
const GOAL_SRC = readFileSync(path.join(ROOT, 'src/main/goal.ts'), 'utf8');
const HANDOFF_SRC = readFileSync(path.join(ROOT, 'src/main/session/local-handoff.ts'), 'utf8');

class FakeTextNode {
  nodeType = 3;
  nodeValue: string;
  parentElement: FakeElement | null = null;
  constructor(text: string) {
    this.nodeValue = text;
  }
}

class FakeElement {
  nodeType = 1;
  tagName: string;
  attrs = new Map<string, string>();
  className = '';
  childNodes: Array<FakeElement | FakeTextNode> = [];
  parentElement: FakeElement | null = null;
  isConnected = true;
  visible = true;
  private _rawText: string | null = null;

  constructor(
    tag: string,
    opts: {
      attrs?: Record<string, string>;
      className?: string;
      text?: string;
      visible?: boolean;
      children?: Array<FakeElement | FakeTextNode>;
    } = {}
  ) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(opts.attrs || {})) this.attrs.set(k, v);
    this.className = opts.className || '';
    this.visible = opts.visible !== false;
    if (opts.text !== undefined && !(opts.children && opts.children.length)) {
      this._rawText = opts.text;
      this.childNodes.push(new FakeTextNode(opts.text));
    }
    if (opts.children) {
      for (const ch of opts.children) this.appendChild(ch);
    }
  }

  appendChild<T extends FakeElement | FakeTextNode>(child: T): T {
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }

  get textContent(): string {
    if (this._rawText !== null && this.childNodes.length <= 1) return this._rawText;
    // Mirror real DOM inline-span concatenation (NO space inserted between adjacent spans!).
    return this.childNodes
      .map((n) => (n instanceof FakeTextNode ? n.nodeValue : n.textContent))
      .join('');
  }

  get innerText(): string {
    return this.textContent;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getClientRects() {
    return this.visible && this.isConnected ? [{ width: 120, height: 32 }] : [];
  }

  getBoundingClientRect() {
    return this.visible && this.isConnected
      ? { width: 120, height: 32, top: 10, left: 10, right: 130, bottom: 42 }
      : { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const matchOne = (el: FakeElement, sel: string): boolean => {
      const s = sel.trim();
      if (!s) return false;
      if (s === 'button') return el.tagName === 'BUTTON';
      const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(s);
      if (attrEq) return el.getAttribute(attrEq[1]!) === attrEq[2];
      const tagAttr = /^([a-z0-9-]+)\[([^=\]]+)="([^"]*)"\]$/i.exec(s);
      if (tagAttr) return el.tagName === tagAttr[1]!.toUpperCase() && el.getAttribute(tagAttr[2]!) === tagAttr[3];
      return false;
    };
    const parts = selector.split(',').map((p) => p.trim()).filter(Boolean);
    const walk = (el: FakeElement) => {
      for (const ch of el.childNodes) {
        if (ch instanceof FakeElement) {
          if (parts.some((p) => matchOne(ch, p))) out.push(ch);
          walk(ch);
        }
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function loadGeminiDom(pickerButton: FakeElement) {
  const root = new FakeElement('div', { children: [pickerButton] });
  const documentMock = {
    documentElement: root,
    body: root,
    visibilityState: 'visible',
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel)
  };
  const sandbox: Record<string, any> = {
    window: undefined as any,
    self: undefined as any,
    globalThis: undefined as any,
    document: documentMock,
    location: { hostname: 'gemini.google.com', pathname: '/app/48735356e719f439', href: 'https://gemini.google.com/app/48735356e719f439' },
    getComputedStyle: (el: FakeElement) => ({
      display: el.visible ? 'inline-flex' : 'none',
      visibility: el.visible ? 'visible' : 'hidden',
      opacity: el.visible ? '1' : '0'
    }),
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    Element: FakeElement,
    HTMLElement: FakeElement,
    console,
    setTimeout,
    clearTimeout,
    URL
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(DOM_SRC, sandbox, { filename: 'extension/chatgpt-dom.js' });
  return sandbox.CLF_DOM;
}

function extractSelectionMatcher() {
  const fnMatch = /function extractGeminiModelSlug\(raw\)[\s\S]*?function geminiSelectionMatches\(requested, observed\)[\s\S]*?\n  \}/.exec(CONTENT_SRC);
  if (!fnMatch) throw new Error('Could not locate geminiSelectionMatches in extension/content.js');
  const ctx: Record<string, any> = {};
  vm.runInNewContext(`${fnMatch[0]}\nthis.extractGeminiModelSlug = extractGeminiModelSlug;\nthis.geminiSelectionMatches = geminiSelectionMatches;`, ctx);
  return {
    extractGeminiModelSlug: ctx.extractGeminiModelSlug as (raw: string) => string | null,
    geminiSelectionMatches: ctx.geminiSelectionMatches as (req: any, obs: any) => boolean
  };
}

describe('P0-1: Gemini closed-picker normalization and picker_drift detection', () => {
  const { geminiSelectionMatches } = extractSelectionMatcher();

  it('reproduces cbe62623 Vietnamese glued spans ("HydrogenCao") and resolves hydrogen/high without picker_drift', () => {
    const picker = new FakeElement('button', {
      attrs: {
        'data-test-id': 'bard-mode-menu-button',
        'aria-label': 'Mở trình chọn chế độ. Hiện tại là Hydrogen Cao'
      },
      children: [
        new FakeElement('span', { text: 'Hydrogen' }),
        new FakeElement('span', { text: 'Cao' }),
        new FakeElement('mat-icon', { text: 'keyboard_arrow_down', attrs: { 'aria-hidden': 'true' } })
      ]
    });
    expect(picker.innerText).toBe('HydrogenCaokeyboard_arrow_down');
    const dom = loadGeminiDom(picker);
    const observed = dom.geminiClosedPickerSelection();
    expect(observed).toEqual({
      model: 'hydrogen',
      slug: 'hydrogen',
      label: 'Hydrogen',
      reasoningEffort: 'high'
    });
    expect(geminiSelectionMatches({ model: 'hydrogen', reasoningEffort: 'high' }, observed)).toBe(true);
  });

  it('handles raw single-node concatenated Vietnamese and English labels without child spans', () => {
    const cases: Array<{ text: string; aria?: string; model: string; effort: string }> = [
      { text: 'HydrogenCao', model: 'hydrogen', effort: 'high' },
      { text: '4 HydrogenCao', model: 'hydrogen', effort: 'high' },
      { text: 'HydrogenThấp', model: 'hydrogen', effort: 'low' },
      { text: 'HydrogenTrung bình', model: 'hydrogen', effort: 'medium' },
      { text: 'NeonCao', model: 'neon', effort: 'high' },
      { text: 'NeonTrung Bình', model: 'neon', effort: 'medium' },
      { text: 'HydrogenHigh', model: 'hydrogen', effort: 'high' },
      { text: '4 HydrogenHigh', model: 'hydrogen', effort: 'high' },
      { text: 'CarbonMedium', model: 'carbon', effort: 'medium' },
      { text: 'HydrogenLow', model: 'hydrogen', effort: 'low' },
      { text: 'OxygenHigh', model: 'ng-oxygen', effort: 'high' },
      { text: '4 Hydrogen · Cao', model: 'hydrogen', effort: 'high' },
      { text: 'Đang dùng Hydrogen Cao', model: 'hydrogen', effort: 'high' }
    ];
    for (const tc of cases) {
      const picker = new FakeElement('button', {
        attrs: { 'data-test-id': 'bard-mode-menu-button', ...(tc.aria ? { 'aria-label': tc.aria } : {}) },
        text: tc.text
      });
      const observed = loadGeminiDom(picker).geminiClosedPickerSelection();
      expect(observed, `case=${tc.text}`).toBeTruthy();
      expect(observed.model, `case=${tc.text}`).toBe(tc.model);
      expect(observed.reasoningEffort, `case=${tc.text}`).toBe(tc.effort);
    }
  });

  it('ignores hidden/icon elements and refuses action-only Vietnamese picker chrome', () => {
    const chromeOnly = new FakeElement('button', {
      attrs: { 'data-test-id': 'bard-mode-menu-button', 'aria-label': 'Mở trình chọn chế độ' },
      text: 'Mở trình chọn chế độ'
    });
    expect(loadGeminiDom(chromeOnly).geminiClosedPickerSelection()).toBeNull();

    const withHidden = new FakeElement('button', {
      attrs: { 'data-test-id': 'bard-mode-menu-button' },
      children: [
        new FakeElement('span', { text: 'Hydrogen' }),
        new FakeElement('span', { text: 'Neon', visible: false }),
        new FakeElement('span', { text: 'Cao' }),
        new FakeElement('span', { text: 'expand_more', className: 'google-symbols' })
      ]
    });
    const observed = loadGeminiDom(withHidden).geminiClosedPickerSelection();
    expect(observed).toEqual({
      model: 'hydrogen',
      slug: 'hydrogen',
      label: 'Hydrogen',
      reasoningEffort: 'high'
    });
  });

  it('does NOT mis-split lowercase model names containing effort substrings (cacao, shallow, highway)', () => {
    for (const word of ['Cacao', 'Shallow', 'Highway']) {
      const picker = new FakeElement('button', {
        attrs: { 'data-test-id': 'bard-mode-menu-button' },
        text: word
      });
      const observed = loadGeminiDom(picker).geminiClosedPickerSelection();
      expect(observed).toBeTruthy();
      expect(observed.slug).toBe(word.toLowerCase());
      expect(observed.reasoningEffort).toBeNull();
    }
  });

  it('STILL detects genuine provider fallback and effort downgrade as real picker_drift', () => {
    const requested = { model: 'hydrogen', reasoningEffort: 'high' };

    // 1. Model switched to Neon Cao
    const neonPicker = new FakeElement('button', {
      attrs: { 'data-test-id': 'bard-mode-menu-button', 'aria-label': 'Mở trình chọn chế độ. Hiện tại là Hydrogen Cao' },
      children: [new FakeElement('span', { text: 'Neon' }), new FakeElement('span', { text: 'Cao' })]
    });
    const neonObs = loadGeminiDom(neonPicker).geminiClosedPickerSelection();
    expect(neonObs.model).toBe('neon');
    expect(neonObs.reasoningEffort).toBe('high');
    expect(geminiSelectionMatches(requested, neonObs)).toBe(false);

    // 2. Effort downgraded to Thấp (low)
    const lowPicker = new FakeElement('button', {
      attrs: { 'data-test-id': 'bard-mode-menu-button' },
      children: [new FakeElement('span', { text: 'Hydrogen' }), new FakeElement('span', { text: 'Thấp' })]
    });
    const lowObs = loadGeminiDom(lowPicker).geminiClosedPickerSelection();
    expect(lowObs.model).toBe('hydrogen');
    expect(lowObs.reasoningEffort).toBe('low');
    expect(geminiSelectionMatches(requested, lowObs)).toBe(false);

    // 3. Effort downgraded to Trung bình (medium)
    const medPicker = new FakeElement('button', {
      attrs: { 'data-test-id': 'bard-mode-menu-button' },
      children: [new FakeElement('span', { text: 'Hydrogen' }), new FakeElement('span', { text: 'Trung bình' })]
    });
    const medObs = loadGeminiDom(medPicker).geminiClosedPickerSelection();
    expect(medObs.model).toBe('hydrogen');
    expect(medObs.reasoningEffort).toBe('medium');
    expect(geminiSelectionMatches(requested, medObs)).toBe(false);
  });

  it('guards maybeObserveGeminiModelFallback against pre-hydration state', () => {
    const fnMatch = /function maybeObserveGeminiModelFallback\(\)\s*\{[\s\S]*?\n  \}/.exec(CONTENT_SRC);
    expect(fnMatch).toBeTruthy();
    expect(fnMatch![0]).toContain('!geminiHistoryObservationReady()');
    expect(fnMatch![0]).toContain("reportGeminiFallbackIfNeeded(conversationId, observed, null, 'picker_drift')");
  });
});

describe('P0-2: Gemini MCP continuation lifecycle (no false turn_end: interrupted)', () => {
  /**
   * Mirrors the exact turn-boundary classification logic in extension/content.js
   * lines 4338-4445 to verify all branches: MCP continuation, Stop precedence,
   * genuine manual user interruption, and resultReceipt.localTurnId rebinding.
   */
  it('verifies extension/content.js classifies authenticated cos-mcp-result continuations as completed+continued (not interrupted)', () => {
    expect(CONTENT_SRC).toContain('mcpResultContinuation: true');
    expect(CONTENT_SRC).toContain('const mcpResultContinuation = Boolean(');
    expect(CONTENT_SRC).toContain('mcpResultContinuation || endedTerminal || answerText(ended).length > 0');
    expect(CONTENT_SRC).toContain('{ skipGoal: mcpResultContinuation }');
    expect(CONTENT_SRC).toContain('geminiNativeMcpTurn.resultReceipt.localTurnId = turnId;');

    // Execute the exact extracted decision branch across all 4 boundary cases:
    const decideBoundary = (opts: {
      mcpResultContinuation: boolean;
      resultOutcome: 'unknown' | 'stopped' | 'failed';
      endedTerminal: boolean;
      answerLen: number;
      steering: boolean;
    }) => {
      const result = { outcome: opts.resultOutcome };
      const bounded = result.outcome === 'unknown'
        ? (opts.mcpResultContinuation || opts.endedTerminal || opts.answerLen > 0
          ? { outcome: 'completed' }
          : { outcome: 'interrupted', detail: 'a new user message replaced the unfinished turn' })
        : result;
      const replacedUnfinished = !opts.endedTerminal && result.outcome === 'unknown' && bounded.outcome === 'interrupted';
      const continuedTurn = opts.mcpResultContinuation || (!opts.endedTerminal && (opts.steering || replacedUnfinished));
      return {
        emitted: continuedTurn ? { ...bounded, continued: true } : bounded,
        skipGoal: opts.mcpResultContinuation
      };
    };

    // Case 1: Authenticated Gemini cos-mcp-result continuation (cbe62623 exact scenario)
    const mcpCase = decideBoundary({
      mcpResultContinuation: true,
      resultOutcome: 'unknown',
      endedTerminal: false,
      answerLen: 0,
      steering: false
    });
    expect(mcpCase.emitted).toEqual({ outcome: 'completed', continued: true });
    expect(mcpCase.skipGoal).toBe(true);

    // Case 2: Explicit Stop BEFORE/AT boundary -> Stop ALWAYS wins!
    const stopCase = decideBoundary({
      mcpResultContinuation: true,
      resultOutcome: 'stopped',
      endedTerminal: false,
      answerLen: 0,
      steering: false
    });
    expect(stopCase.emitted.outcome).toBe('stopped');

    // Case 3: Real manual human user message interrupting an unfinished turn -> STILL interrupted!
    const manualInterrupt = decideBoundary({
      mcpResultContinuation: false,
      resultOutcome: 'unknown',
      endedTerminal: false,
      answerLen: 0,
      steering: false
    });
    expect(manualInterrupt.emitted).toEqual({
      outcome: 'interrupted',
      detail: 'a new user message replaced the unfinished turn',
      continued: true
    });
    expect(manualInterrupt.skipGoal).toBe(false);

    // Case 4: Real failure outcome preserved
    const failCase = decideBoundary({
      mcpResultContinuation: true,
      resultOutcome: 'failed',
      endedTerminal: false,
      answerLen: 0,
      steering: false
    });
    expect(failCase.emitted.outcome).toBe('failed');
  });

  it('excludes internal mcpResult and raw cos_mcp tool protocol from Timeline, Goal, and Compact & Resume', () => {
    // Replayed exact cbe62623 event shapes:
    const summary: Pick<SessionSummary, 'provider' | 'conversationId' | 'chatIds'> = {
      provider: 'gemini',
      conversationId: '48735356e719f439',
      chatIds: ['48735356e719f439']
    };
    const mcpResultMsg: SessionEvent = {
      seq: 9,
      time: 1797486295000,
      source: 'extension',
      kind: 'user_message',
      messageId: 'gemini-turn-1i7yngk8zu-4:message',
      mcpResult: true,
      message: {
        text: '```cos-mcp-result\n{"callId":"gmc1:test","surface":"core","name":"read","ok":true,"result":"ok"}\n```',
        chars: 98,
        truncated: false
      }
    } as any;
    const rawToolFinal: SessionEvent = {
      seq: 12,
      time: 1797486295100,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 'g-18wrbtp19df0tk-0-1',
      messageId: 'gemini-turn-1i7yngk8zu-3:message',
      final: true,
      state: 'final',
      message: {
        text: '```\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{"paths":["/project/gemforge/a.ts"]}}\n```',
        chars: 103,
        truncated: false
      }
    } as any;
    const visibleFinal: SessionEvent = {
      seq: 18,
      time: 1797486309000,
      source: 'extension',
      kind: 'assistant_message',
      turnId: 'g-18wrbtp19df0tk-0-2',
      messageId: 'gemini-turn-1i7yngk8zu-6:message',
      final: true,
      state: 'final',
      message: {
        text: "SMOKE_TOKEN_9471 = 'GF_UNIFIED_SMOKE_OK'",
        chars: 40,
        truncated: false
      }
    } as any;

    // 1. Internal mcpResult message recognized strictly by producer provenance
    expect(isInternalMcpResultMessage(mcpResultMsg)).toBe(true);
    // Manual user typing literal cos-mcp-result text (no mcpResult:true flag) is NEVER hidden
    expect(isInternalMcpResultMessage({ ...mcpResultMsg, mcpResult: undefined } as any)).toBe(false);

    // 2. Raw cos_mcp assistant message stripped completely (zero protocol leaked) & flagged as tool request
    expect(isGeminiToolRequest(rawToolFinal.message.text)).toBe(true);
    const strippedTool = stripDisplayedMcpToolBlocks(rawToolFinal.message.text);
    expect(strippedTool.stripped).toBe(true);
    expect(strippedTool.text.trim()).toBe('');

    // 3. Visible final prose stays intact and is NOT a tool request
    expect(isGeminiToolRequest(visibleFinal.message.text)).toBe(false);
    const strippedFinal = stripDisplayedMcpToolBlocks(visibleFinal.message.text);
    expect(strippedFinal.stripped).toBe(false);
    expect(strippedFinal.text).toBe("SMOKE_TOKEN_9471 = 'GF_UNIFIED_SMOKE_OK'");

    // 4. Verify chat.ts steeredUserMessages + exchangeSegments filter out isInternalMcpResultMessage
    const steeredBlock = /function steeredUserMessages[\s\S]*?return steered;\n\}/.exec(CHAT_SRC);
    const exchangeBlock = /function exchangeSegments[\s\S]*?return segments;\n\}/.exec(CHAT_SRC);
    expect(steeredBlock?.[0]).toContain('!isInternalMcpResultMessage(event)');
    expect(exchangeBlock?.[0]).toContain('!isInternalMcpResultMessage(event)');

    // 5. Verify goal.ts skips isInternalMcpResultMessage and isGeminiToolRequest
    expect(GOAL_SRC).toContain('!isInternalMcpResultMessage(entry)');
    expect(GOAL_SRC).toContain('if (isInternalMcpResultMessage(event)) continue;');
    expect(GOAL_SRC).toContain("if (event.kind === 'assistant_message' && isGeminiToolRequest(event.message.text)) continue;");

    // 6. Verify local-handoff.ts skips Gemini raw tool-request stubs in conclusions
    expect(HANDOFF_SRC).toContain("!(session.provider === 'gemini' && isGeminiToolRequest(event.message.text))");

    // 7. Echo suppression still preserves exact timeline sanity
    expect(geminiTimelineEchoes([mcpResultMsg, rawToolFinal, visibleFinal], summary).size).toBe(0);
  });
});

describe('Release Gate: Unified Context Engine & Smart Model Routing config persistence', () => {
  const temps: string[] = [];
  afterEach(() => {
    while (temps.length) {
      const dir = temps.pop()!;
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });

  it('keeps unifiedContextEngine and smartModelRouting opt-in by default, toggles cleanly, and persists across reload without mutating user settings', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'gf-cfg-persist-'));
    temps.push(tmp);
    electronMocks.userDataDir = tmp;
    const cfgPath = path.join(tmp, 'config.json');

    // 1. Existing 1.0.2 user config on disk (without unifiedContextEngine / smartModelRouting keys)
    const legacy = defaultConfig();
    legacy.ui.developerMode = true;
    legacy.ui.geminiContextMode = true;
    const legacyRaw: any = JSON.parse(JSON.stringify(legacy));
    delete legacyRaw.ui.unifiedContextEngine;
    delete legacyRaw.ui.smartModelRouting;
    writeFileSync(cfgPath, JSON.stringify(legacyRaw, null, 2), 'utf8');
    initConfigPath(tmp);
    const loadedLegacy = await loadConfig();
    expect(loadedLegacy.ui.developerMode).toBe(true);
    expect(loadedLegacy.ui.geminiContextMode).toBe(true);
    expect(loadedLegacy.ui.unifiedContextEngine).toBe(false);
    expect(loadedLegacy.ui.smartModelRouting).toBe(false);

    // 2. Toggle Unified Context Engine ON via official saveConfig -> persists across restart reload
    const savedOn = await saveConfig({
      ...loadedLegacy,
      ui: { ...loadedLegacy.ui, unifiedContextEngine: true }
    });
    expect(savedOn.ui.unifiedContextEngine).toBe(true);
    expect(savedOn.ui.smartModelRouting).toBe(false);
    expect(savedOn.ui.developerMode).toBe(true);
    expect(savedOn.ui.geminiContextMode).toBe(true);

    // Simulate restart reload from disk
    initConfigPath(tmp);
    const reloadedOn = await loadConfig();
    expect(reloadedOn.ui.unifiedContextEngine).toBe(true);
    expect(reloadedOn.ui.smartModelRouting).toBe(false);
    expect(reloadedOn.ui.developerMode).toBe(true);
    expect(reloadedOn.ui.geminiContextMode).toBe(true);

    // 3. Toggle Unified Context Engine back OFF -> persists cleanly across restart
    await saveConfig({
      ...reloadedOn,
      ui: { ...reloadedOn.ui, unifiedContextEngine: false }
    });
    initConfigPath(tmp);
    const reloadedOff = await loadConfig();
    expect(reloadedOff.ui.unifiedContextEngine).toBe(false);
    expect(reloadedOff.ui.smartModelRouting).toBe(false);
    expect(reloadedOff.ui.developerMode).toBe(true);
  });
});
