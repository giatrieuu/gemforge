import { promises as fs } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';
import { beforeAll, describe, expect, it } from 'vitest';
import { modelSelectionDiagnostic } from '../src/shared/model-selection-diagnostic.js';
import { prependUserPrompt } from '../src/shared/user-prompt.js';

let domSource = '';
beforeAll(async () => {
  domSource = await fs.readFile(path.join(process.cwd(), 'extension', 'chatgpt-dom.js'), 'utf8');
});

describe('Gemini assistant Markdown serialization (real DOM)', () => {
  function withAssistant(body: string, check: (dom: any, response: Element, win: any) => void) {
    const page = new JSDOM(
      '<user-query><div class="query-text">User <strong>literal</strong> <code>x</code></div></user-query>' +
      '<model-response><message-content>' + body + '</message-content></model-response>',
      { url: 'https://gemini.google.com/app/4f8a9b2c1d3e5f60', runScripts: 'outside-only' }
    );
    const win = page.window;
    try {
      win.eval(domSource);
      const dom = (win as any).CLF_DOM;
      try { check(dom, win.document.querySelector('model-response')!, win); }
      finally { dom.dispose(); }
    } finally { win.close(); }
  }

  const assistantText = (dom: any) => dom.messages().find((row: any) => row.role === 'assistant')?.text as string;
  const nativeCode = (language: string, body: string) =>
    '<code-block><div class="code-block-decoration"><span>' + language +
    '</span><button>Copy</button><button>Download</button></div><pre><code class="code-container formatted">' +
    body + '</code></pre></code-block>';

  it('preserves the native Angular code body in messages and the Fiber timeline without changing user text', () => {
    const body = 'export function createRng() {\n  let state = 1;\n}';
    const expected = '```javascript\n' + body + '\n```';
    withAssistant('<div class="markdown">' + nativeCode('JavaScript', body) + '</div>', (dom, _response, win) => {
      expect(assistantText(dom)).toBe(expected);
      expect(dom.messages().find((row: any) => row.role === 'user')?.text).toBe('User literal x');
      const replies: any[] = [];
      win.postMessage = (data: unknown) => replies.push(data);
      win.dispatchEvent(new win.MessageEvent('message', {
        source: win, origin: win.location.origin, data: { source: 'clf-fiber-ask', nonce: 'markdown-scan' }
      }));
      const reply = replies.find(row => row.source === 'clf-fiber-reply');
      expect(reply?.turns?.flatMap((turn: any) => turn.messages)).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'assistant', rawText: expected }),
        expect.objectContaining({ role: 'user', rawText: 'User literal x' })
      ]));
    });
  });

  it('uses longer fences and inline delimiters and preserves tabs, NBSP and blank lines inside code', () => {
    const body = 'const marker = "```";\n\n\n\tlet x = "a\u00a0b";\n';
    withAssistant('<p>Inline <code>`x`</code></p><pre><code class="language-TypeScript">' + body + '</code></pre>', dom => {
      expect(assistantText(dom)).toBe('Inline `` `x` ``\n\n````typescript\n' + body.slice(0, -1) + '\n````');
    });
    withAssistant(nativeCode('JavaScript', body), dom => {
      expect(assistantText(dom)).toBe('````javascript\n' + body.slice(0, -1) + '\n````');
    });
  });

  it('keeps mixed nested lists, paragraphs, code, emphasis, headings, tables, quotes and safe links as Markdown', () => {
    withAssistant(
      '<div class="markdown"><h2>Plan</h2><ul><li><p><strong>First</strong> <code>rng()</code></p>' +
      '<ol><li>Nested<ul><li><em>deep</em></li></ul></li><li>Next</li></ol>' +
      '<p>Second paragraph</p>' + nativeCode('JavaScript', 'if (ok) {\n  run();\n}') +
      '</li><li><s>Old</s> <b>new</b> <i>idea</i> <del>removed</del></li></ul>' +
      '<blockquote><p>Quote<br>next line</p><p>Another</p></blockquote><hr>' +
      '<table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody><tr><td>A | B</td><td><code>x</code></td></tr></tbody></table>' +
      '<p><a href="https://example.com/docs">Docs</a> <a href="http://example.com/">HTTP</a> ' +
      '<a href="mailto:team@example.com">Mail</a> <a href="javascript:alert(1)">Unsafe</a></p></div>',
      dom => {
        const text = assistantText(dom);
        expect(text).toContain('## Plan\n\n- **First** `rng()`\n  1. Nested\n     - *deep*\n  1. Next');
        expect(text).toContain('\n\n  Second paragraph\n\n    ```javascript\n    if (ok) {\n      run();\n    }\n    ```\n- ~~Old~~ **new** *idea* ~~removed~~');
        expect(text).toContain('> Quote\n> next line\n>\n> Another\n\n---');
        expect(text).toContain('| Key | Value |\n| --- | --- |\n| A \\| B | `x` |');
        expect(text).toContain('[Docs](https://example.com/docs) [HTTP](http://example.com/) [Mail](mailto:team@example.com) Unsafe');
        expect(text).not.toContain('javascript:');
        expect(text).not.toMatch(/\n{3,}/);
        const rendered = new JSDOM(marked.parse(text, { async: false }));
        try {
          const doc = rendered.window.document;
          expect(doc.querySelector('ul > li > ol > li > ul > li')?.textContent).toBe('deep');
          expect(doc.querySelector('ul > li pre code')?.textContent).toBe('if (ok) {\n  run();\n}\n');
          expect(doc.querySelector('table tbody td')?.textContent).toBe('A | B');
        } finally { rendered.window.close(); }
      }
    );
  });

  it('omits Gemini speaker, citation and toolbar chrome without deleting visible authored words', () => {
    withAssistant('<h2 class="cdk-visually-hidden">Gemini said</h2><div class="markdown">' +
      '<p><span class="sr-only">Gemini said</span>Gemini said <strong>hello</strong>' +
      '<source-footnote>citation</source-footnote><sup class="citation">1</sup></p>' +
      '<sources-carousel>sources</sources-carousel><sources-carousel-inline>carousel</sources-carousel-inline>' +
      '<fact-check-tooltip>fact check</fact-check-tooltip><button>Copy</button><svg><text>icon</text></svg>' +
      '<style>style noise</style><script>script noise</script><noscript>noscript noise</noscript>' +
      '<template>template noise</template><mat-icon>download</mat-icon>' +
      '<div class="buttons">buttons noise</div><div class="code-block-decoration">decoration</div></div>',
      dom => expect(assistantText(dom)).toBe('Gemini said **hello**'));
  });

  it('keeps actual MCP code bodies identical and the production text/DOM parser deduplicates them', async () => {
    const content = await fs.readFile(path.join(process.cwd(), 'extension', 'content.js'), 'utf8');
    const start = content.indexOf('  function parseGeminiMcpFences(');
    const end = content.indexOf('  const GEMINI_BOUND_CALL_ID_PREFIX', start);
    const limit = content.match(/const GEMINI_MCP_MAX_CALLS = \d+;/)?.[0];
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(limit).toBeTruthy();
    const top = '{\n  "cos_mcp":true,"surface":"core","name":"read","arguments":{}\n}';
    const nested = '{\n  "cos_mcp":true,"surface":"core","name":"list_files","arguments":{}\n}';
    withAssistant('<div class="markdown"><div class="markdown">' + nativeCode('JSON', top) +
      '</div><ul><li>Nested call' + nativeCode('JSON', nested) + '</li></ul>' +
      '<pre><code class="language-cos-mcp"></code></pre></div>', (dom, response) => {
      const rawText = assistantText(dom);
      expect(rawText).toContain('```json\n' + top + '\n```');
      expect(rawText.split(top)).toHaveLength(2);
      const domBlocks = dom.mcpCodeBlocks(response);
      expect(domBlocks.map((row: any) => row.text)).toEqual([top.trim(), nested.trim()]);
      const parsed = vm.runInNewContext(limit + '\n' + content.slice(start, end) +
        '\n({ text: parseGeminiMcpFences(rawText), merged: geminiMcpBlocksFromMessage({rawText}, response) })',
        { CLF_DOM: dom, rawText, response });
      expect(parsed.text.map((row: any) => row.text)).toEqual([top.trim()]);
      expect(parsed.merged.map((row: any) => row.text)).toEqual([top.trim(), nested.trim()]);
    });
    // Programmatic DOM updates can contain CRLF even though HTML parsing normalizes it.
    // Keep the original bytes and do not produce a second LF-normalized MCP candidate.
    const crlf = top.replace(/\n/g, '\r\n');
    withAssistant(nativeCode('JSON', 'placeholder'), (dom, response) => {
      response.querySelector('pre code')!.textContent = crlf;
      const rawText = assistantText(dom);
      expect(rawText).toContain('\n' + crlf + '\n');
      expect(dom.mcpCodeBlocks(response)[0].text).toBe(crlf.trim());
      const merged = vm.runInNewContext(limit + '\n' + content.slice(start, end) +
        '\ngeminiMcpBlocksFromMessage({rawText}, response)', { CLF_DOM: dom, rawText, response });
      expect(merged.map((row: any) => row.text)).toEqual([crlf.trim()]);
      expect(marked.parse(rawText, { async: false })).toContain('class="language-json"');
    });
    const oversized = '{"cos_mcp":true,"arguments":{"text":"' + 'x'.repeat(64_001) + '"}}';
    withAssistant(nativeCode('JSON', oversized), (dom, response) => {
      const rawText = assistantText(dom);
      expect(rawText).toContain(oversized);
      const merged = vm.runInNewContext(limit + '\n' + content.slice(start, end) +
        '\ngeminiMcpBlocksFromMessage({rawText}, response)', { CLF_DOM: dom, rawText, response });
      expect(merged).toEqual([expect.objectContaining({ oversized: true, text: '' })]);
    });
  });

  it('bounds structured traversal at 64 levels and leaves ordinary text-only Markdown unchanged', () => {
    withAssistant('<p>Visible</p>' + '<span>'.repeat(70) + 'too deep' + '</span>'.repeat(70), dom => {
      expect(assistantText(dom)).toBe('Visible');
    });
    withAssistant('Plain text\n\n```javascript\n  x();\n```', dom => {
      expect(assistantText(dom)).toBe('Plain text\n\n```javascript\n  x();\n```');
    });
  });
});

class GeminiNode {
  tagName: string;
  id = '';
  textContent: string;
  innerText: string;
  className: string;
  disabled = false;
  isConnected = true;
  parentElement: GeminiNode | null = null;
  attrs = new Map<string, string>();
  children = new Map<string, GeminiNode[]>();
  events: string[] = [];
  clicked = 0;
  onClick: (() => void) | null = null;
  onDispatchEvent: ((event: { type?: string; key?: string }) => void) | null = null;

  constructor(tagName: string, text = '', attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    this.textContent = text;
    this.innerText = text;
    this.className = attrs.class || '';
    for (const [key, value] of Object.entries(attrs)) this.attrs.set(key, value);
    this.id = attrs.id || '';
  }

  get classList(): string[] { return this.className.split(/\s+/).filter(Boolean); }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  querySelectorAll(selector: string): GeminiNode[] { return this.children.get(selector) || []; }
  querySelector(selector: string): GeminiNode | null { return this.querySelectorAll(selector)[0] || null; }
  matches(selector: string): boolean {
    if (selector.includes('[role="menu"]') && this.getAttribute('role') === 'menu') return true;
    return selector.includes('model-response') && (this.tagName.toLowerCase() === 'model-response' || this.getAttribute('data-test-id') === 'model-response');
  }
  closest(selector: string): GeminiNode | null {
    if (this.matches(selector)) return this;
    if (selector.includes('[hidden]') && this.attrs.has('hidden')) return this;
    if (selector.includes('[aria-hidden="true"]') && this.getAttribute('aria-hidden') === 'true') return this;
    if (selector.includes('[inert]') && this.attrs.has('inert')) return this;
    return this.parentElement?.closest(selector) || null;
  }
  getClientRects(): Array<{ width: number; height: number }> { return [{ width: 20, height: 20 }]; }
  focus(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(event: { type?: string; key?: string }): boolean {
    this.events.push(event.type || 'unknown');
    this.onDispatchEvent?.(event);
    return true;
  }
  click(): void { this.clicked++; this.onClick?.(); }
  cloneNode(): GeminiNode {
    const copy = new GeminiNode(this.tagName, this.textContent);
    copy.innerText = this.innerText;
    for (const [selector, nodes] of this.children) copy.children.set(selector, nodes.map(node => node.cloneNode()));
    return copy;
  }
  remove(): void { this.isConnected = false; }
}

const TURN_SELECTOR = 'user-query, [data-test-id="user-query"], model-response, [data-test-id="model-response"]';
const COMPOSER_SELECTOR = 'rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"][role="textbox"], rich-textarea [contenteditable="true"]';
const SEND_SELECTOR = 'button[aria-label="Gửi tin nhắn"], button[aria-label="Send message"], ' +
  'button.send-button, button[aria-label*="Send" i], button[aria-label*="Enviar" i], .send-button-container button:not([disabled])';
const STOP_SELECTOR = 'button.stop, button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[aria-label*="Detener" i], .send-button.stop';

type NativePickerOptions = {
  language?: 'vi' | 'en';
  selectedMode?: string;
  neonAvailable?: boolean;
  neonDisabled?: boolean;
  duplicatedNeon?: boolean;
  selectedThinking?: 'low' | 'medium' | 'high';
  hydrogenAvailable?: boolean;
  hydrogenDisabled?: boolean;
  carbonAvailable?: boolean;
  carbonDisabled?: boolean;
  duplicatedCarbon?: boolean;
  futureModeLabel?: string;
  futureModeDisabled?: boolean;
  duplicatedFutureMode?: boolean;
  extraModes?: Array<{ key: string; label: string; modeId: string; disabled?: boolean; subtitle?: string }>;
  highAvailable?: boolean;
  highDisabled?: boolean;
  rejectModeClick?: boolean;
  modeCommitDelayMs?: number;
  rejectThinkingClick?: boolean;
  navigationOnModeClick?: boolean;
  duplicatedHydrogen?: boolean;
  unlinkedThinkingMenu?: boolean;
  thinkingCommitDelayMs?: number;
  composerBlackoutOnModeClickMs?: number;
  thinkingCloseDelayMs?: number;
  ignoreFirstModeReopenAfterThinking?: boolean;
  responsiveModeWrapper?: boolean;
  thinkingTriggerWithoutValue?: boolean;
  ignoreButtonDismissWhileThinkingOpen?: boolean;
  escapeDismissSteps?: number;
  backdropDismiss?: boolean;
  overlayDialogOpen?: boolean;
  thinkingTriggerDelayMs?: number;
  initialStaleExpandedEmpty?: boolean;
  emptyFirstModeOpen?: boolean;
};

function nativePickerFixture(options: NativePickerOptions = {}, location?: { pathname: string }, onModeClick?: () => void) {
  const state = {
    mode: options.selectedMode || 'argon',
    thinking: options.selectedThinking || 'low',
    rootOpen: false,
    thinkingOpen: false,
    modeClicks: 0,
    thinkingClicks: 0,
    modeOpens: 0,
    thinkingOpens: 0,
    ignoredModeReopens: 0,
    escapeCount: 0,
    backdropClicks: 0,
    buttonClicks: 0,
    emptyModeOpens: 0,
    rerenders: 0
  };
  let emptyOverlayActive = options.initialStaleExpandedEmpty === true;
  if (emptyOverlayActive) state.rootOpen = true;
  const button = new GeminiNode('button', state.mode, options.responsiveModeWrapper
    ? { 'aria-label': 'Mở công cụ chọn chế độ, hiện tại là Gemini Hydrogen' }
    : { 'data-test-id': 'bard-mode-menu-button', 'aria-expanded': String(emptyOverlayActive) });
  const wrapper = options.responsiveModeWrapper
    ? new GeminiNode('gem-button', '', { 'data-test-id': 'bard-mode-menu-button' }) : button;
  if (wrapper !== button) wrapper.children.set('button', [button]);
  const setExpanded = (value: boolean) => {
    if (!options.responsiveModeWrapper) button.setAttribute('aria-expanded', String(value));
  };
  let modes: GeminiNode[] = [];
  let levels: GeminiNode[] = [];
  let trigger: GeminiNode | null = null;
  const panel = new GeminiNode('div', '', { id: 'dynamic-thinking-submenu-17' });
  const nativeMenu = new GeminiNode('gem-menu', '', {
    role: 'menu', id: 'ng-menu-20261116', 'data-test-id': 'gem-mode-menu', 'data-visible': 'true'
  });
  const detach = () => { for (const node of [...modes, ...levels, trigger]) if (node) node.isConnected = false; };
  const create = () => {
    detach();
    state.rerenders++;
    const argon = new GeminiNode('gem-menu-item', 'Code & analysis 4 Argon', {
      role: 'menuitemradio', 'data-mode-id': 'argon', 'aria-checked': String(state.mode === 'argon'), 'aria-disabled': 'false'
    });
    modes = [argon];
    if (options.neonAvailable) {
      const neon = new GeminiNode('gem-menu-item', 'Deeper analysis 4 Neon Mới', {
        role: 'menuitemradio', 'data-mode-id': 'e6fa609c3fa255c0',
        'aria-checked': String(state.mode === 'neon'),
        'aria-disabled': String(options.neonDisabled === true)
      });
      modes.push(neon);
      if (options.duplicatedNeon) modes.push(new GeminiNode('gem-menu-item', 'Deeper analysis 4 Neon', {
        role: 'menuitemradio', 'data-mode-id': 'new-opaque-neon-id', 'aria-checked': 'false'
      }));
    }
    if (options.hydrogenAvailable !== false) {
      const hydrogen = new GeminiNode('gem-menu-item', '4 Hydrogen', {
        role: 'menuitemradio', 'data-mode-id': '56fdd199312815e2',
        'aria-checked': String(state.mode === 'hydrogen'),
        'aria-disabled': String(options.hydrogenDisabled === true)
      });
      modes.push(hydrogen);
      if (options.duplicatedHydrogen) modes.push(new GeminiNode('gem-menu-item', '4 Hydrogen', {
        role: 'menuitemradio', 'data-mode-id': 'different-hydrogen-id', 'aria-checked': 'false'
      }));
    }
    if (options.carbonAvailable) {
      modes.push(new GeminiNode('gem-menu-item', 'Most complex work 4 Carbon', {
        role: 'menuitemradio', 'data-mode-id': 'opaque-ultra-mode-id',
        'aria-checked': String(state.mode === 'carbon'),
        'aria-disabled': String(options.carbonDisabled === true)
      }));
      if (options.duplicatedCarbon) modes.push(new GeminiNode('gem-menu-item', '4 Carbon', {
        role: 'menuitemradio', 'data-mode-id': 'another-opaque-carbon-id', 'aria-checked': 'false'
      }));
    }
    if (options.futureModeLabel) {
      modes.push(new GeminiNode('gem-menu-item', options.futureModeLabel, {
        role: 'menuitemradio', 'data-mode-id': 'rotating-opaque-future-id',
        'aria-checked': String(state.mode === 'pro-g5-nova'),
        'aria-disabled': String(options.futureModeDisabled === true)
      }));
      if (options.duplicatedFutureMode) modes.push(new GeminiNode('gem-menu-item', options.futureModeLabel, {
        role: 'menuitemradio', 'data-mode-id': 'second-opaque-future-id',
        'aria-checked': 'false'
      }));
    }
    const extraPairs: Array<readonly [string, GeminiNode]> = [];
    for (const extra of options.extraModes || []) {
      const fullText = extra.subtitle ? `${extra.label}\n${extra.subtitle}` : extra.label;
      const item = new GeminiNode('gem-menu-item', fullText, {
        role: 'menuitemradio',
        'data-mode-id': extra.modeId,
        'aria-checked': String(state.mode === extra.key),
        'aria-disabled': String(extra.disabled === true)
      });
      if (extra.subtitle) {
        item.children.set('.mode-description', [new GeminiNode('span', extra.subtitle, { class: 'mode-description' })]);
      }
      modes.push(item);
      extraPairs.push([extra.key, item] as const);
    }
    for (const [model, radio] of [['argon', argon], ['neon', modes.find(m => m.textContent === 'Deeper analysis 4 Neon Mới')], ['hydrogen', modes.find(m => m.textContent === '4 Hydrogen')],
      ['carbon', modes.find(m => m.textContent === 'Most complex work 4 Carbon')],
      ['pro-g5-nova', modes.find(m => m.textContent === options.futureModeLabel)],
      ...extraPairs] as const) {
      if (!radio) continue;
      radio.onClick = () => {
        state.modeClicks++;
        onModeClick?.();
        if (options.navigationOnModeClick && location) location.pathname = '/app/0101010101010101';
        if (options.rejectModeClick) return;
        const commit = () => {
          state.mode = model;
          state.rootOpen = false;
          state.thinkingOpen = false;
          setExpanded(false);
          create();
        };
        if (options.modeCommitDelayMs) setTimeout(commit, options.modeCommitDelayMs);
        else commit();
      };
    }
    trigger = new GeminiNode('gem-menu-item', options.language === 'vi' ? 'Cấp độ tư duy' : 'Thinking level', {
      ...(options.thinkingTriggerWithoutValue ? { role: 'menuitem' } : { value: 'thinking_level', role: 'menuitem' }),
      'aria-expanded': 'false',
      ...(options.unlinkedThinkingMenu ? {} : { 'aria-controls': 'dynamic-thinking-submenu-17' })
    });
    trigger.parentElement = nativeMenu;
    nativeMenu.children.set('gem-menu-item[role="menuitem"]', [trigger]);
    trigger.onClick = () => {
      state.thinkingOpen = true;
      state.thinkingOpens++;
      trigger?.setAttribute('aria-expanded', 'true');
      makeThinking();
    };
    makeThinking();
  };
  const makeThinking = () => {
    for (const node of levels) node.isConnected = false;
    const labels = options.language === 'en'
      ? { low: 'Low Fast and efficient', medium: 'Medium Balanced depth', high: 'High Extra thorough' }
      : { low: 'Thấp Nhanh gọn', medium: 'Trung bình Cân bằng', high: 'Cao Chuyên sâu' };
    levels = (['low', 'medium', 'high'] as const)
      .filter(value => value !== 'high' || options.highAvailable !== false)
      .map(value => {
        const radio = new GeminiNode('gem-menu-item', labels[value], {
          role: 'menuitemradio', 'aria-checked': String(state.thinking === value),
          'aria-disabled': String(value === 'high' && options.highDisabled === true)
        });
        radio.onClick = () => {
          state.thinkingClicks++;
          if (options.rejectThinkingClick) return;
          const commit = () => {
            state.thinking = value;
            const close = () => {
              state.rootOpen = false;
              state.thinkingOpen = false;
              setExpanded(false);
              create();
            };
            if (options.thinkingCloseDelayMs) setTimeout(close, options.thinkingCloseDelayMs);
            else close();
          };
          if (options.thinkingCommitDelayMs) setTimeout(commit, options.thinkingCommitDelayMs);
          else commit();
        };
        return radio;
      });
    panel.children.set('gem-menu-item[role="menuitemradio"]', levels);
    nativeMenu.children.set('gem-menu-item[role="menuitemradio"]',
      state.thinkingOpen ? [...modes, ...levels] : modes);
  };
    const handleEscape = (event: { type?: string; key?: string }) => {
      if (event.type !== 'keydown' || event.key !== 'Escape') return;
      state.escapeCount++;
      if (!options.escapeDismissSteps) return;
      if (options.escapeDismissSteps >= 2 && state.thinkingOpen) {
        state.thinkingOpen = false;
        trigger?.setAttribute('aria-expanded', 'false');
        makeThinking();
        return;
      }
      state.rootOpen = false;
      state.thinkingOpen = false;
      emptyOverlayActive = false;
      setExpanded(false);
      create();
    };
    panel.onDispatchEvent = handleEscape;
    nativeMenu.onDispatchEvent = handleEscape;
    button.onDispatchEvent = handleEscape;
    const backdrop = new GeminiNode('div', '', { class: 'cdk-overlay-backdrop cdk-overlay-backdrop-showing' });
    backdrop.onClick = () => {
      state.backdropClicks++;
      if (!options.backdropDismiss) return;
      state.rootOpen = false;
      state.thinkingOpen = false;
      emptyOverlayActive = false;
      setExpanded(false);
      create();
    };
    const dialog = new GeminiNode('div', 'Confirm', { role: 'dialog' });
    let triggerReadyAt = 0;
  button.onClick = () => {
    state.buttonClicks++;
    if (options.ignoreButtonDismissWhileThinkingOpen && state.rootOpen && state.thinkingOpen) {
      return;
    }
    if (options.ignoreFirstModeReopenAfterThinking && state.thinkingClicks > 0 &&
        !state.rootOpen && state.ignoredModeReopens === 0) {
      state.ignoredModeReopens++;
      return;
    }
    state.rootOpen = !state.rootOpen;
    state.thinkingOpen = false;
    setExpanded(state.rootOpen);
    if (state.rootOpen) {
      if (options.emptyFirstModeOpen && state.emptyModeOpens === 0) {
        state.emptyModeOpens++;
        emptyOverlayActive = true;
        detach();
        modes = [];
        levels = [];
        trigger = null;
        return;
      }
      emptyOverlayActive = false;
      state.modeOpens++;
      triggerReadyAt = options.thinkingTriggerDelayMs ? Date.now() + options.thinkingTriggerDelayMs : 0;
      create();
    } else {
      emptyOverlayActive = false;
    }
  };
  return {
    state,
    button,
    wrapper,
    nativeMenu,
    backdrops: () => state.rootOpen && (options.backdropDismiss || options.overlayDialogOpen) ? [backdrop] : [],
    dialogs: () => options.overlayDialogOpen ? [dialog] : [],
    rootRadios: () => state.rootOpen && !emptyOverlayActive ? modes : [],
    trigger: () => state.rootOpen && !emptyOverlayActive && trigger && Date.now() >= triggerReadyAt ? [trigger] : [],
    controlledPanel: (id: string) => id === panel.id && state.rootOpen && !emptyOverlayActive && state.thinkingOpen ? panel : null
  };
}

function loadGeminiDom(options: {
  turns?: GeminiNode[];
  composer?: GeminiNode | null;
  sendButtons?: GeminiNode[];
  stopButtons?: GeminiNode[];
  thoughts?: GeminiNode[];
  pathname?: string;
  nativePicker?: NativePickerOptions;
  pickerMountDelayMs?: number;
  accountControls?: GeminiNode[];
  accountLinks?: GeminiNode[];
  sidebarControls?: GeminiNode[];
  signInControls?: GeminiNode[];
  customSelectors?: Record<string, GeminiNode[] | 'throw'>;
} = {}) {
  const pageLocation = { hostname: 'gemini.google.com', pathname: options.pathname || '/app/4f8a9b2c1d3e5f60', origin: 'https://gemini.google.com', href: `https://gemini.google.com${options.pathname || '/app/4f8a9b2c1d3e5f60'}` };
  let composerBlackoutUntil = 0;
  const picker = options.nativePicker ? nativePickerFixture(options.nativePicker, pageLocation, () => {
    composerBlackoutUntil = Date.now() + (options.nativePicker?.composerBlackoutOnModeClickMs || 0);
  }) : null;
  const pickerReadyAt = Date.now() + (options.pickerMountDelayMs || 0);
  const fixture = {
    turns: options.turns || [],
    composer: options.composer || null,
    sendButtons: options.sendButtons || [],
    stopButtons: options.stopButtons || [],
    thoughts: options.thoughts || [],
    customSelectors: options.customSelectors || {},
    listeners: new Set<(event: { source: unknown; origin: string; data: unknown }) => void>(),
    posted: [] as Array<{ data: Record<string, unknown>; targetOrigin: string }>,
    picker,
    pageLocation
  };
  const document = {
    title: 'Gemini',
    activeElement: null as GeminiNode | null,
    querySelectorAll(selector: string): GeminiNode[] {
      if (Object.prototype.hasOwnProperty.call(fixture.customSelectors, selector)) {
        const entry = fixture.customSelectors[selector];
        if (entry === 'throw') throw new SyntaxError(`Invalid selector: ${selector}`);
        return entry || [];
      }
      if (selector === TURN_SELECTOR) return fixture.turns;
      // The production composer lookup enumerates candidates to exclude inline
      // question editors. Match the real DOM's querySelectorAll contract too.
      if (selector === COMPOSER_SELECTOR)
        return Date.now() >= composerBlackoutUntil && fixture.composer ? [fixture.composer] : [];
      if (selector === 'model-thoughts') return fixture.thoughts;
      if (selector === SEND_SELECTOR) return fixture.sendButtons;
      if (selector === STOP_SELECTOR) return fixture.stopButtons;
      if (selector === '[aria-label]') return options.accountControls || [];
      if (selector === 'side-navigation-v2 a[href], #gb a[href], .boqOnegoogleliteOgbOneGoogleBar a[href]') return options.accountLinks || [];
      if (selector === 'button, a') return options.signInControls || [];
      if (selector === 'button') return options.sidebarControls || [];
      if (selector === 'button[data-test-id="side-nav-sparkle-button"]') return options.sidebarControls || [];
      if (selector === 'gem-menu-item[role="menuitemradio"]') return picker?.rootRadios() || [];
      if (selector === 'gem-menu-item[value="thinking_level"]')
        return (picker?.trigger() || []).filter(node => node.getAttribute('value') === 'thinking_level');
      if (selector === 'gem-menu[data-test-id="gem-mode-menu"][role="menu"]')
        return picker?.state.rootOpen ? [picker.nativeMenu] : [];
      if (selector === '.cdk-overlay-container .cdk-overlay-backdrop')
        return picker?.backdrops() || [];
      if (selector === '.cdk-overlay-container [role="dialog"], .cdk-overlay-container [role="alertdialog"]')
        return picker?.dialogs() || [];
      return [];
    },
    querySelector(selector: string): GeminiNode | null {
      if (Object.prototype.hasOwnProperty.call(fixture.customSelectors, selector)) {
        const entry = fixture.customSelectors[selector];
        if (entry === 'throw') throw new SyntaxError(`Invalid selector: ${selector}`);
        return (entry || [])[0] || null;
      }
      if (selector === COMPOSER_SELECTOR) return Date.now() >= composerBlackoutUntil ? fixture.composer : null;
      if (selector === '[data-test-id="bard-mode-menu-button"]') return Date.now() >= pickerReadyAt ? picker?.wrapper || null : null;
      return null;
    },
    getElementById(id: string): GeminiNode | null { return picker?.controlledPanel(id) || null; },
    execCommand(command: string, _showUi?: boolean, value?: string): boolean {
      const editor = fixture.composer;
      if (!editor) return false;
      if (command === 'selectAll') return true;
      if (command === 'insertText') { editor.textContent = value || ''; editor.innerText = value || ''; return true; }
      if (command === 'delete') { editor.textContent = ''; editor.innerText = ''; return true; }
      return false;
    }
  };
  const windowObject = {
    addEventListener(type: string, listener: (event: { source: unknown; origin: string; data: unknown }) => void) {
      if (type === 'message') fixture.listeners.add(listener);
    },
    removeEventListener(type: string, listener: (event: { source: unknown; origin: string; data: unknown }) => void) {
      if (type === 'message') fixture.listeners.delete(listener);
    },
    postMessage(data: Record<string, unknown>, targetOrigin: string) { fixture.posted.push({ data, targetOrigin }); }
  };
  const context = vm.createContext({
    document,
    location: pageLocation,
    window: windowObject,
    Date,
    URL,
    Event: class { type: string; constructor(type: string) { this.type = type; } },
    InputEvent: class { type: string; constructor(type: string) { this.type = type; } },
    KeyboardEvent: class {
      type: string;
      key: string;
      code: string;
      bubbles: boolean;
      constructor(type: string, init: { key?: string; code?: string; bubbles?: boolean } = {}) {
        this.type = type;
        this.key = init.key || '';
        this.code = init.code || '';
        this.bubbles = Boolean(init.bubbles);
      }
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vm.runInContext(domSource, context, { filename: 'chatgpt-dom.js' });
  return { dom: (context as unknown as { CLF_DOM: any }).CLF_DOM, fixture, windowObject };
}

function userQuery(text: string): GeminiNode {
  const node = new GeminiNode('user-query');
  node.children.set('.query-text', [new GeminiNode('div', text)]);
  return node;
}

function userQueryWithNativeA11yPreview(body: string, nativePreview = 'Bạn đã nói ' + body.slice(0, 90) + '…'): GeminiNode {
  // Live Gemini 2026-11-16: .query-text first contains a provider-created
  // screen-reader-only h5 preview, then the complete authored body. The first
  // h5 normalized to precisely 94 extra characters in two unrelated prompts.
  const node = userQuery(nativePreview + body);
  const container = node.querySelector('.query-text')!;
  const summary = new GeminiNode('h5', nativePreview, {
    class: 'cdk-visually-hidden screen-reader-user-query-label'
  });
  container.children.set('h5.cdk-visually-hidden.screen-reader-user-query-label', [summary]);
  Object.defineProperty(container, 'firstElementChild', { value: summary });
  return node;
}

function modelResponse(text: string, attrs: Record<string, string> = {}): GeminiNode {
  const node = new GeminiNode('model-response', '', attrs);
  node.children.set('message-content', [new GeminiNode('div', text)]);
  return node;
}

describe('Gemini DOM adapter', () => {
  const pickerEditor = () => new GeminiNode('div', '', { class: 'ql-editor', contenteditable: 'true' });

  it('reveals an authenticated native Google account only through the unique sidebar control', () => {
    const account = new GeminiNode('a', '', { 'aria-label': 'Google Account: Fixture User' });
    let expanded = false;
    account.getClientRects = () => expanded ? [{ width: 20, height: 20 }] : [];
    const toggle = new GeminiNode('button', '', { 'data-test-id': 'side-nav-sparkle-button', 'aria-label': 'Mở thanh bên' });
    toggle.onClick = () => { expanded = true; };
    const { dom } = loadGeminiDom({ accountControls: [account], sidebarControls: [toggle] });
    expect(dom.geminiAccountStatus()).toBe('unknown');
    expect(dom.revealGeminiAccount()).toBe(true);
    expect(toggle.clicked).toBe(1);
    expect(dom.geminiAccountStatus()).toBe('signed-in');
    expect(dom.revealGeminiAccount()).toBe(false);
    expect(toggle.clicked).toBe(1);
  });

  it('uses the visible narrow Gemini main-menu toggle when the dedicated sidebar control is hidden', () => {
    const account = new GeminiNode('a', '', { 'aria-label': 'Tài khoản Google: Fixture User' });
    let expanded = false;
    account.getClientRects = () => expanded ? [{ width: 20, height: 20 }] : [];
    const hidden = new GeminiNode('button', '', { 'data-test-id': 'side-nav-sparkle-button', 'aria-label': 'Mở thanh bên' });
    hidden.getClientRects = () => [];
    const mainMenu = new GeminiNode('button', '', { 'aria-label': 'Trình đơn chính' });
    mainMenu.onClick = () => { expanded = true; };
    const close = new GeminiNode('button', '', { 'aria-label': 'Đóng thanh bên' });
    close.getClientRects = () => expanded ? [{ width: 20, height: 20 }] : [];
    close.onClick = () => { expanded = false; };
    const { dom } = loadGeminiDom({ accountControls: [account], sidebarControls: [hidden, mainMenu, close] });
    expect(dom.geminiAccountStatus()).toBe('unknown');
    expect(dom.revealGeminiAccount()).toBe(true);
    expect(mainMenu.clicked).toBe(1);
    expect(hidden.clicked).toBe(0);
    expect(dom.geminiAccountStatus()).toBe('signed-in');
    expect(dom.restoreGeminiAfterAccountProof()).toBe(true);
    expect(close.clicked).toBe(1);
    expect(dom.geminiAccountStatus()).toBe('unknown');
    expect(dom.restoreGeminiAfterAccountProof()).toBe(false);
  });

  it('accepts only a visible exact native Google sign-out account link on this Gemini document', () => {
    const native = new GeminiNode('a', 'My account', {
      href: 'https://accounts.google.com/SignOutOptions?continue=https://gemini.google.com/app'
    });
    const { dom } = loadGeminiDom({ accountLinks: [native] });
    expect(dom.geminiAccountStatus()).toBe('signed-in');

    const hidden = new GeminiNode('a', 'My account', { href: native.getAttribute('href')! });
    hidden.getClientRects = () => [];
    expect(loadGeminiDom({ accountLinks: [hidden] }).dom.geminiAccountStatus()).toBe('unknown');

    const external = new GeminiNode('a', 'My account', {
      href: 'https://example.com/SignOutOptions?continue=https://gemini.google.com/app'
    });
    expect(loadGeminiDom({ accountLinks: [external] }).dom.geminiAccountStatus()).toBe('unknown');

    const mismatchedTarget = new GeminiNode('a', 'My account', {
      href: 'https://accounts.google.com/SignOutOptions?continue=https://mail.google.com/'
    });
    expect(loadGeminiDom({ accountLinks: [mismatchedTarget] }).dom.geminiAccountStatus()).toBe('unknown');

    const anonymous = new GeminiNode('button', 'Đăng nhập');
    expect(loadGeminiDom({ accountLinks: [native], signInControls: [anonymous] }).dom.geminiAccountStatus()).toBe('unknown');
  });

  it('never reveals or accepts ambiguous, anonymous or duplicate native account controls', () => {
    const toggle = new GeminiNode('button', '', { 'data-test-id': 'side-nav-sparkle-button', 'aria-label': 'Open sidebar' });
    const anonymous = new GeminiNode('button', 'Sign in');
    const unknown = loadGeminiDom({ sidebarControls: [toggle], signInControls: [anonymous] }).dom;
    expect(unknown.geminiAccountStatus()).toBe('signed-out');
    expect(unknown.revealGeminiAccount()).toBe(false);
    expect(toggle.clicked).toBe(0);
    const another = new GeminiNode('button', '', { 'data-test-id': 'side-nav-sparkle-button', 'aria-label': 'Open sidebar' });
    const ambiguous = loadGeminiDom({ sidebarControls: [toggle, another] }).dom;
    expect(ambiguous.geminiAccountStatus()).toBe('unknown');
    expect(ambiguous.revealGeminiAccount()).toBe(false);
    expect(toggle.clicked + another.clicked).toBe(0);
  });

  it('selects Argon with Vietnamese Thinking Cao and verifies both on newly rendered menus', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: { language: 'vi' } });
    expect(await dom.selectModelSettings('argon', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'argon', thinking: 'high', modeClicks: 0, thinkingClicks: 1 });
    expect(fixture.picker!.state.rerenders).toBeGreaterThan(1);
  });

  it('waits for the native picker to hydrate after the composer without choosing a default', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), pickerMountDelayMs: 120,
      nativePicker: { language: 'vi', selectedThinking: 'low', unlinkedThinkingMenu: true } });
    expect(await dom.selectModelSettings('argon', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'argon', thinking: 'high', thinkingClicks: 1 });
  });

  it('waits beyond six seconds for a late native Argon picker without weakening High verification', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), pickerMountDelayMs: 6600,
      nativePicker: { language: 'vi', selectedThinking: 'low', unlinkedThinkingMenu: true } });
    expect(await dom.selectModelSettings('argon', 'high', () => true, undefined,
      { hydrationTimeoutMs: 9500 })).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'argon', thinking: 'high', modeClicks: 0, thinkingClicks: 1 });
  }, 12500);

  it('fails closed when the leased picker hydration budget expires before the native button mounts', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), pickerMountDelayMs: 1500,
      nativePicker: { language: 'vi', selectedThinking: 'low' } });
    expect(await dom.selectModelSettings('argon', 'high', () => true, undefined,
      { hydrationTimeoutMs: 150 })).toBe(false);
    expect(dom.modelSelectionFailure()).toBe('picker_or_composer_unavailable');
    expect(fixture.picker?.state).toMatchObject({ modeClicks: 0, thinkingClicks: 0 });
  });

  it('refuses route changes while waiting for Gemini picker hydration', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), pickerMountDelayMs: 500,
      nativePicker: { language: 'vi' } });
    setTimeout(() => { fixture.pageLocation.pathname = '/app/aabbccddeeff0011'; }, 60);
    expect(await dom.selectModelSettings('argon', 'high')).toBe(false);
    expect(fixture.picker?.state).toMatchObject({ thinking: 'low', thinkingClicks: 0 });
  });

  it('selects native Cao when expanded Thinking submenu has no aria-controls (live Gemini layout)', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(),
      nativePicker: { language: 'vi', unlinkedThinkingMenu: true } });
    expect(await dom.selectModelSettings('argon', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'argon', thinking: 'high', modeClicks: 0, thinkingClicks: 1
    });
  });

  it('uses the real provider button and mounted mode menu in a narrow mobile Gemini window', async () => {
    // Live Profile 7 / 802px normal window: data-test-id is on a <gem-button>
    // custom-element wrapper, but neither wrapper nor its inner native <button>
    // has aria-expanded. Only the uniquely visible gem-mode-menu proves open.
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', responsiveModeWrapper: true, thinkingTriggerWithoutValue: true,
      unlinkedThinkingMenu: true, neonAvailable: true,
      selectedMode: 'hydrogen', selectedThinking: 'low'
    } });
    const result = await dom.selectModelSettings('neon', 'high');
    expect(result, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'neon', thinking: 'high', modeClicks: 1, thinkingClicks: 1
    });
  });

  it('locates the unique native Thinking menuitem after Gemini removes its legacy value attribute', async () => {
    // Live Profile 7 maximized window: the native button has aria-expanded,
    // but Thinking is a role=menuitem labelled Cấp độ tư duy without value.
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', thinkingTriggerWithoutValue: true,
      neonAvailable: true, selectedMode: 'hydrogen', selectedThinking: 'low'
    } });
    const result = await dom.selectModelSettings('neon', 'high');
    expect(result, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'neon', thinking: 'high', modeClicks: 1, thinkingClicks: 1
    });
  });

  it('waits for a delayed native checked state rather than falsely rejecting a settled High click', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(),
      nativePicker: { language: 'vi', unlinkedThinkingMenu: true, thinkingCommitDelayMs: 75 } });
    expect(await dom.selectModelSettings('argon', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'argon', thinking: 'high', thinkingClicks: 1 });
  });

  it('waits for a native Thinking menu to close before verifying High in a newly opened submenu', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', unlinkedThinkingMenu: true, selectedThinking: 'low',
      thinkingCloseDelayMs: 180
    } });
    const result = await dom.selectModelSettings('argon', 'high');
    expect(result, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'argon', thinking: 'high', thinkingClicks: 1, modeOpens: 2, thinkingOpens: 2
    });
  });

  it('retries only a still-collapsed native picker after Angular ignores its first post-High reopen click', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', selectedThinking: 'low', unlinkedThinkingMenu: true,
      ignoreFirstModeReopenAfterThinking: true
    } });
    const result = await dom.selectModelSettings('argon', 'high');
    expect(result, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'argon', thinking: 'high', thinkingClicks: 1,
      ignoredModeReopens: 1, modeOpens: 2, thinkingOpens: 2
    });
  });

  it('publishes bounded native picker phase diagnostics without draft or account content', async () => {
    const { dom } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', selectedThinking: 'low', unlinkedThinkingMenu: true
    } });
    const phases: Array<Record<string, unknown>> = [];
    const bridgeTraces: unknown[] = [];
    expect(await dom.selectModelSettings('argon', 'high', () => true,
      (data: Record<string, unknown>, trace: unknown) => {
        phases.push(data);
        bridgeTraces.push(trace);
      })).toBe(true);
    expect(phases.map(item => item.phase)).toContain('thinking-reopening');
    expect(phases.at(-1)).toMatchObject({
      provider: 'gemini', phase: 'verified', model: 'argon', effort: 'high',
      sameRoute: true, ownerCurrent: true, modeChecked: 'true', thinkingChecked: 'true'
    });
    expect(JSON.stringify(phases)).not.toMatch(/prompt|email|account|cookie|token|authorization/i);
    expect(bridgeTraces.length).toBe(phases.length);
    for (const trace of bridgeTraces) {
      expect(modelSelectionDiagnostic.safeParse(trace).success).toBe(true);
    }
    expect(modelSelectionDiagnostic.parse(bridgeTraces.at(-1))).toMatchObject({
      phase: 'close', outcome: 'confirmed', requested: { model: 'argon', effort: 'high' },
      resolved: { model: 'argon', effort: 'high' }
    });
  });

  it('publishes a schema-valid failed Gemini Thinking trace without treating a rejected High click as verified', async () => {
    const { dom } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', selectedThinking: 'low', rejectThinkingClick: true,
      unlinkedThinkingMenu: true
    } });
    const traces: unknown[] = [];
    const result = await dom.selectModelSettings('argon', 'high', () => true,
      (_native: unknown, bridge: unknown) => traces.push(bridge));
    expect(result).toBe(false);
    expect(dom.modelSelectionFailure()).not.toBe('');
    expect(traces.length).toBeGreaterThan(0);
    for (const trace of traces) {
      expect(modelSelectionDiagnostic.safeParse(trace).success).toBe(true);
    }
    const terminal = modelSelectionDiagnostic.parse(traces.at(-1));
    expect(terminal.outcome).toBe('failed');
    expect(terminal.failure).toBe('unknown');
    expect(terminal.resolved).toBeNull();
    expect(terminal.after).toBeNull();
  });

  it('waits for delayed native Argon mode selection instead of failing before Angular commits', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', selectedMode: 'hydrogen', selectedThinking: 'low', modeCommitDelayMs: 100
    } });
    const result = await dom.selectModelSettings('argon', 'high');
    expect(result, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'argon', thinking: 'high', modeClicks: 1, thinkingClicks: 1 });
  });

  it('tolerates a transient Angular editor remount during native mode reopen without losing the model/Thinking proof', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', selectedMode: 'hydrogen', selectedThinking: 'low',
      composerBlackoutOnModeClickMs: 175
    } });
    const result = await dom.selectModelSettings('argon', 'high');
    expect(result, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'argon', thinking: 'high', modeClicks: 1, thinkingClicks: 1 });
  });

  it('fails closed on unlinked native Thinking menu without a unique Cao option', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(),
      nativePicker: { language: 'vi', unlinkedThinkingMenu: true, highAvailable: false } });
    expect(await dom.selectModelSettings('argon', 'high')).toBe(false);
    expect(fixture.picker?.state.thinkingClicks).toBe(0);
  });

  it('selects Hydrogen using native text despite an opaque changing data-mode-id', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: { language: 'vi' } });
    expect(await dom.selectModelSettings('hydrogen', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'hydrogen', thinking: 'high', modeClicks: 1, thinkingClicks: 1 });
  });

  it('selects the distinct native 4 Neon radio and verifies Vietnamese Thinking Cao', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'vi', neonAvailable: true, selectedMode: 'hydrogen', selectedThinking: 'low'
    } });
    expect(await dom.selectModelSettings('neon', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'neon', thinking: 'high', modeClicks: 1, thinkingClicks: 1 });
  });

  it('never interprets Hydrogen, missing or duplicate Neon as a confirmed Neon worker', async () => {
    for (const nativePicker of [
      { neonAvailable: false, selectedMode: 'hydrogen' as const },
      { neonAvailable: true, neonDisabled: true, selectedMode: 'hydrogen' as const },
      { neonAvailable: true, duplicatedNeon: true, selectedMode: 'hydrogen' as const }
    ]) {
      const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker });
      expect(await dom.selectModelSettings('neon', 'high')).toBe(false);
      expect(fixture.picker?.state.thinkingClicks).toBe(0);
    }
  });

  it('selects Ultra Carbon using native labeled radio and exact High, not Argon fallback', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(),
      nativePicker: { selectedMode: 'argon', carbonAvailable: true, selectedThinking: 'low' } });
    expect(await dom.selectModelSettings('carbon', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'carbon', thinking: 'high', modeClicks: 1, thinkingClicks: 1 });
  });

  it('selects the discovered Education Neon and native High without substituting a model', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(),
      nativePicker: { selectedMode: 'hydrogen', neonAvailable: true, selectedThinking: 'low' } });
    expect(await dom.selectModelSettings('education-g4-neon', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'neon', thinking: 'high', modeClicks: 1, thinkingClicks: 1 });
    const unavailable = loadGeminiDom({ composer: pickerEditor(), nativePicker: { neonAvailable: false } });
    expect(await unavailable.dom.selectModelSettings('education-g4-neon', 'high')).toBe(false);
    const noHigh = loadGeminiDom({ composer: pickerEditor(), nativePicker: { neonAvailable: true, highAvailable: false } });
    expect(await noHigh.dom.selectModelSettings('education-g4-neon', 'high')).toBe(false);
  });

  it('refuses Carbon on non-Ultra picker, disabled option and ambiguous duplicate Carbon', async () => {
    for (const nativePicker of [
      { carbonAvailable: false },
      { carbonAvailable: true, carbonDisabled: true },
      { carbonAvailable: true, duplicatedCarbon: true }
    ]) {
      const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker });
      expect(await dom.selectModelSettings('carbon', 'high')).toBe(false);
      expect(fixture.picker?.state.thinkingClicks).toBe(0);
      expect(fixture.picker?.state.mode).toBe('argon');
    }
  });

  it('recognizes an already-selected English High setting without changing it', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      language: 'en', selectedMode: 'argon', selectedThinking: 'high'
    } });
    expect(await dom.selectModelSettings('argon', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ modeClicks: 0, thinkingClicks: 0 });
  });

  it('refuses a native Hydrogen mode that is disabled, unavailable or ambiguous', async () => {
    for (const nativePicker of [
      { hydrogenDisabled: true }, { hydrogenAvailable: false }, { duplicatedHydrogen: true }
    ]) {
      const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker });
      expect(await dom.selectModelSettings('hydrogen', 'high')).toBe(false);
      expect(fixture.picker?.state.thinking).toBe('low');
      expect(fixture.picker?.state.thinkingClicks).toBe(0);
    }
  });

  it('never claims High when native Cao is unavailable, disabled or a click does not persist', async () => {
    for (const nativePicker of [
      { highAvailable: false }, { highDisabled: true }, { rejectThinkingClick: true }
    ]) {
      const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker });
      expect(await dom.selectModelSettings('argon', 'high')).toBe(false);
      expect(fixture.picker?.state.thinking).toBe('low');
    }
  });

  it('refuses optimistic model clicks and a route change during native selection', async () => {
    for (const nativePicker of [
      { rejectModeClick: true }, { navigationOnModeClick: true }
    ]) {
      const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker });
      expect(await dom.selectModelSettings('hydrogen', 'high')).toBe(false);
      expect(fixture.picker?.state.thinkingClicks).toBe(0);
    }
  });

  it('refuses missing native model, missing thinking or unsupported effort before any click', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {} });
    for (const [model, effort] of [['argon', null], [null, 'high'], ['auto', 'high'], ['argon', 'xhigh']]) {
      expect(await dom.selectModelSettings(model, effort)).toBe(false);
    }
    expect(fixture.picker?.state).toMatchObject({ modeClicks: 0, thinkingClicks: 0 });
  });

  it('discovers native model changes passively without changing the picker or sending a prompt', () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      neonAvailable: true, futureModeLabel: 'Deeper analysis 5 Nova New',
      selectedMode: 'hydrogen'
    } });
    expect(dom.geminiModelInventory()).toMatchObject({ state: 'closed', modes: [] });
    fixture.picker?.button.click();
    const beforeClicks = fixture.picker?.state.modeClicks;
    const inventory = dom.geminiModelInventory();
    expect(inventory.state).toBe('open');
    expect(inventory.modes).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateId: 'g4-neon', enabled: true }),
      expect.objectContaining({ candidateId: 'g4-hydrogen', selected: true }),
      expect.objectContaining({ candidateId: 'g5-nova', enabled: true })
    ]));
    expect(inventory.modes).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateId: 'pro-g5-nova' })
    ]));
    expect(fixture.picker?.state.modeClicks).toBe(beforeClicks);
    expect(fixture.picker?.state.thinkingClicks).toBe(0);
    expect(JSON.stringify(inventory)).not.toMatch(/account|cookie|email|token|authorization|data-mode-id/i);
  });

  it('selects exact future generation-pinned identity only after upstream registry approval', async () => {
    const { dom, fixture } = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      futureModeLabel: 'Deeper analysis 5 Nova New', selectedMode: 'hydrogen', selectedThinking: 'low'
    } });
    // The DOM adapter is version-generic; MAIN still rejects pro-g5-nova
    // until a human-approved registry addition. No Auto or model fallback.
    expect(await dom.selectModelSettings('pro-g5-nova', 'high')).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'pro-g5-nova', thinking: 'high',
      modeClicks: 1, thinkingClicks: 1 });
  });

  it('fails before Send when old Neon disappears or the new generation is ambiguous', async () => {
    const changed = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      neonAvailable: false, futureModeLabel: '5 Neon', selectedMode: 'hydrogen'
    } });
    const traces: unknown[] = [];
    expect(await changed.dom.selectModelSettings('neon', 'high', () => true,
      (_native: unknown, bridge: unknown) => traces.push(bridge))).toBe(false);
    expect(changed.fixture.picker?.state).toMatchObject({ modeClicks: 0, thinkingClicks: 0 });
    const failure = modelSelectionDiagnostic.parse(traces.at(-1));
    expect(failure.outcome).toBe('failed');
    expect(failure.geminiModes).toContainEqual({
      candidateId: 'g5-neon', enabled: true, selected: false
    });
    expect(failure.resolved).toBeNull();
    const duplicate = loadGeminiDom({ composer: pickerEditor(), nativePicker: {
      futureModeLabel: '5 Nova', duplicatedFutureMode: true, selectedMode: 'hydrogen'
    } });
    expect(await duplicate.dom.selectModelSettings('pro-g5-nova', 'high')).toBe(false);
    expect(duplicate.fixture.picker?.state).toMatchObject({ modeClicks: 0, thinkingClicks: 0 });
  });

  it('recognizes only the Gemini /app root as a fresh chat route', () => {
    const fresh = loadGeminiDom({ pathname: '/app' }).dom;
    const active = loadGeminiDom({ pathname: '/app/4f8a9b2c1d3e5f60' }).dom;
    const invalid = loadGeminiDom({ pathname: '/app/not-a-conversation' }).dom;

    expect(fresh.isNewChatPage()).toBe(true);
    expect(fresh.conversationId()).toBeNull();
    expect(active.isNewChatPage()).toBe(false);
    expect(active.conversationId()).toBe('4f8a9b2c1d3e5f60');
    expect(invalid.isNewChatPage()).toBe(false);
    expect(invalid.conversationId()).toBeNull();
  });

  it('extracts ordered turns and text with stable message ids across scans', () => {
    const question = userQuery('Summarize this page');
    const answer = modelResponse('Here is the summary.');
    const { dom } = loadGeminiDom({ turns: [question, answer] });

    const firstTurns = dom.turns();
    const messages = dom.messages();
    expect(firstTurns.map((turn: any) => turn.role)).toEqual(['user', 'assistant']);
    expect(messages.map((message: any) => [message.role, message.text])).toEqual([
      ['user', 'Summarize this page'], ['assistant', 'Here is the summary.']
    ]);
    expect(messages[0].id).toBe(dom.messages()[0].id);
    expect(firstTurns[0].id).toBe(question.getAttribute('data-turn-key'));
  });

  it('reports exact completed Gemini native response errors as diagnostics without granting a receipt', () => {
    const original = "I encountered an error doing what you asked. Could you try again?";
    const alternative = "I'm having a hard time fulfilling your request. Can I help you with something else instead?";
    const first = modelResponse(original);
    const { dom, fixture } = loadGeminiDom({ pathname: '/app/4f8a9b2c1d3e5f60', turns: [
      userQuery('A harmless staging request'), first
    ] });
    expect(dom.nativeResponseFailure()).toMatchObject({
      code: 'gemini_native_request_error', conversationId: '4f8a9b2c1d3e5f60'
    });
    expect(dom.nativeResponseFailure()).not.toHaveProperty('text');
    fixture.turns.push(modelResponse(alternative));
    expect(dom.nativeResponseFailure()).toMatchObject({
      code: 'gemini_native_request_unfulfilled', conversationId: '4f8a9b2c1d3e5f60'
    });
    // A partial quotation is ordinary model prose, not provider failure proof.
    fixture.turns.push(modelResponse('The user wrote: ' + original));
    expect(dom.nativeResponseFailure()).toBeNull();
  });

  it('extracts Angular code-block content when the cos-mcp language is only in its header', () => {
    const response = modelResponse('');
    const block = new GeminiNode('code-block');
    const header = new GeminiNode('span', 'cos-mcp');
    const code = new GeminiNode('code', '{"surface":"core","name":"read_file","arguments":{}}');
    header.parentElement = block;
    code.parentElement = block;
    block.children.set('.code-block-decoration span, [data-test-id="code-block-language"]', [header]);
    block.children.set('pre > code, pre code', [code]);
    response.children.set('code-block', [block]);
    const { dom } = loadGeminiDom({ turns: [response] });

    expect(dom.mcpCodeBlocks(response)).toEqual([{
      index: 0, text: '{"surface":"core","name":"read_file","arguments":{}}', marked: true
    }]);
  });

  it('inserts and clears exact text in the Quill editor and exposes a draft lease', async () => {
    const editor = new GeminiNode('div', '', { class: 'ql-editor', contenteditable: 'true' });
    const { dom } = loadGeminiDom({ composer: editor });

    expect(dom.insertPrompt('First line\nSecond line', true)).toBe(true);
    expect(dom.composerAuthoredText()).toBe('First line\nSecond line');
    const draft = dom.captureComposerDraft('First line\nSecond line');
    expect(draft.current()).toBe(true);
    expect(dom.clearPromptExact('different text')).toBe(false);
    expect(await draft.clear()).toBe(true);
    expect(dom.composerAuthoredText()).toBe('');
    expect(editor.events).toContain('input');
    expect(() => draft.dispose()).not.toThrow();
  });

  it('detects active generation, separates stop from send, and accepts a rendered user message after Send', async () => {
    const editor = new GeminiNode('div', 'Question', { class: 'ql-editor', contenteditable: 'true' });
    const send = new GeminiNode('button', '', { class: 'send-button' });
    const { dom, fixture } = loadGeminiDom({ composer: editor, sendButtons: [send] });
    expect(dom.generating()).toBe(false);
    expect(dom.sendButton()).toBe(send);

    const stop = new GeminiNode('button', '', { class: 'stop', 'aria-label': 'Stop generating' });
    fixture.stopButtons.push(stop);
    expect(dom.generating()).toBe(true);
    expect(dom.sendButton()).toBe(send);
    stop.onClick = () => { fixture.stopButtons.splice(0); };
    expect(dom.stopGeneration()).toBe(true);
    expect(dom.generating()).toBe(false);

    send.onClick = () => {
      fixture.turns.push(userQuery('Question'));
      editor.textContent = '';
      editor.innerText = '';
    };
    expect(await dom.send({ acceptanceTimeoutMs: 200 })).toBe(true);
  });

  it('accepts exactly the native Gemini user body, not its duplicate screen-reader preview', async () => {
    const prompt = 'The exact original staging worker message with an unmodified task';
    const editor = new GeminiNode('div', prompt, { class: 'ql-editor', contenteditable: 'true' });
    const send = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [send] });
    const native = userQueryWithNativeA11yPreview(prompt, 'Bạn đã nói ' + 'Native preview '.repeat(6) + '…');
    send.onClick = () => { fixture.turns.push(native); editor.innerText = ''; editor.textContent = ''; };
    expect(await dom.send({ acceptanceTimeoutMs: 200 })).toBe(true);
    expect(send.clicked).toBe(1);
    expect(dom.messages().find((message: { role: string }) => message.role === 'user')?.text).toBe(prompt);
  });

  it('never strips ordinary authored headings or accepts an altered native body', async () => {
    const prompt = 'The exact staging worker message';
    const editor = new GeminiNode('div', prompt, { class: 'ql-editor', contenteditable: 'true' });
    const send = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [send] });
    const preview = userQueryWithNativeA11yPreview(prompt + ' UNAUTHORIZED EDIT');
    send.onClick = () => fixture.turns.push(preview);
    expect(await dom.send({ acceptanceTimeoutMs: 40 })).toBe(false);
    expect(send.clicked).toBe(1);
    const authoredHeading = userQuery('## User heading followed by authored text');
    fixture.turns.push(authoredHeading);
    expect(dom.messages().at(-1)?.text).toBe('## User heading followed by authored text');
    expect(dom.messages()[0].text).toBe(prompt + ' UNAUTHORIZED EDIT');
  });

  it('does not treat a cleared composer as proof that Gemini accepted a send', async () => {
    const editor = new GeminiNode('div', 'Question', { class: 'ql-editor', contenteditable: 'true' });
    const send = new GeminiNode('button', '', { class: 'send-button' });
    send.onClick = () => { editor.textContent = ''; editor.innerText = ''; };
    const { dom } = loadGeminiDom({ composer: editor, sendButtons: [send] });

    expect(await dom.send({ acceptanceTimeoutMs: 25 })).toBe(false);
  });

  it('distinguishes exact native user-row acceptance from an unresolved /app conversation route', async () => {
    const editor = new GeminiNode('div', 'Read the staging fixture', { class: 'ql-editor', contenteditable: 'true' });
    const send = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [send] });
    send.onClick = () => {
      fixture.turns.push(userQuery('Read the staging fixture'));
      editor.textContent = '';
      editor.innerText = '';
    };
    const probes: any[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 50, onReceiptProbe: (probe: any) => probes.push(probe) })).toBe(true);
    expect(dom.conversationId()).toBeNull();
    expect(send.clicked).toBe(1);
    expect(probes).toEqual([{ state: 'native-user-matched', newUser: true,
      exactVisible: true, contentMatched: true, receiptRejected: false,
      expectedLength: 'Readthestagingfixture'.length, observedLength: 'Readthestagingfixture'.length,
      commonPrefix: 'Readthestagingfixture'.length, commonSuffix: 0,
      conversationBound: false }]);
  });

  it('never accepts a vanished native user row or an unrelated user query after the click', async () => {
    const editor = new GeminiNode('div', 'Exact worker prompt', { class: 'ql-editor', contenteditable: 'true' });
    const send = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [send] });
    send.onClick = () => {
      fixture.turns.push(userQuery('Different worker prompt'));
      editor.textContent = '';
      editor.innerText = '';
      setTimeout(() => { fixture.turns.splice(0); }, 5);
    };
    const reasons: string[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 30, explain: (reason: string) => reasons.push(reason) })).toBe(false);
    expect(reasons).toContain('not-accepted');
    expect(send.clicked).toBe(1);
    expect(dom.conversationId()).toBeNull();
  });

  it('reports native text mismatch without logging the prompt or accepting the wrong user', async () => {
    const prompt = 'The private read-only worker brief with unique context';
    const editor = new GeminiNode('div', prompt, { class: 'ql-editor', contenteditable: 'true' });
    const button = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [button] });
    button.onClick = () => fixture.turns.push(userQuery('Different native response'));
    const probes: any[] = [];
    const reasons: string[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 30, onReceiptProbe: (probe: any) => probes.push(probe),
      explain: (reason: string) => reasons.push(reason) })).toBe(false);
    expect(button.clicked).toBe(1);
    expect(reasons).toContain('not-accepted');
    expect(probes).toEqual([expect.objectContaining({ state: 'native-text-mismatch', newUser: true,
      exactVisible: false, contentMatched: false, receiptRejected: false, conversationBound: false,
      expectedLength: prompt.replace(/\s+/g, '').length,
      observedLength: 'Different native response'.replace(/\s+/g, '').length })]);
    expect(JSON.stringify(probes)).not.toContain('private');
    expect(JSON.stringify(probes)).not.toContain('Different native response');
  });

  it('reports bounded native prompt divergence positions without disclosing or accepting the changed text', async () => {
    const prompt = 'Read this confidential worker task exactly';
    const rendered = 'Read this confidential worker task EXTRA exactly';
    const editor = new GeminiNode('div', prompt, { class: 'ql-editor', contenteditable: 'true' });
    const button = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [button] });
    button.onClick = () => fixture.turns.push(userQuery(rendered));
    const probes: any[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 30,
      onReceiptProbe: (probe: any) => probes.push(probe) })).toBe(false);
    const original = prompt.replace(/\s+/g, '');
    const visible = rendered.replace(/\s+/g, '');
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({
      state: 'native-text-mismatch', exactVisible: false,
      expectedLength: original.length, observedLength: visible.length,
      commonPrefix: 'Readthisconfidentialworkertask'.length,
      commonSuffix: 'exactly'.length
    });
    expect(JSON.stringify(probes)).not.toContain('confidential');
    expect(JSON.stringify(probes)).not.toContain('EXTRA');
  });

  it('distinguishes native innerText/textContent divergence without accepting either as Send authority', async () => {
    const prompt = 'A confidential staged worker prompt';
    const editor = new GeminiNode('div', prompt, { class: 'ql-editor', contenteditable: 'true' });
    const button = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [button] });
    button.onClick = () => {
      const row = userQuery(`${prompt} EXTRA`);
      const value = row.querySelector('.query-text');
      if (value) value.textContent = `${prompt} ADDITIONAL`;
      fixture.turns.push(row);
    };
    const probes: any[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 30, onReceiptProbe: (probe: any) => probes.push(probe) })).toBe(false);
    expect(button.clicked).toBe(1);
    expect(probes[0].state).toBe('native-text-mismatch');
    expect(probes[0].nativeTextShape).toEqual({
      innerLength: `${prompt} EXTRA`.replace(/\s+/g, '').length,
      textLength: `${prompt} ADDITIONAL`.replace(/\s+/g, '').length,
      sourcePrefix: prompt.replace(/\s+/g, '').length,
      sourceSuffix: 0,
      sourceDifferent: true
    });
    expect(JSON.stringify(probes)).not.toContain('confidential');
    expect(JSON.stringify(probes)).not.toContain('ADDITIONAL');
  });

  it('diagnoses exact visible text rejected by the owner source check, but never grants acceptance', async () => {
    const editor = new GeminiNode('div', 'Worker-owned prompt', { class: 'ql-editor', contenteditable: 'true' });
    const button = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [button] });
    button.onClick = () => fixture.turns.push(userQuery('Worker-owned prompt'));
    const probes: any[] = [];
    const earlyProbes: any[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 30, matchesUser: () => false,
      onReceiptProbe: (probe: any) => probes.push(probe),
      onEarlyReceiptProbe: (probe: any) => earlyProbes.push(probe) })).toBe(false);
    expect(button.clicked).toBe(1);
    expect(probes).toEqual([expect.objectContaining({ state: 'visible-exact-source-rejected',
      exactVisible: true, contentMatched: false, conversationBound: false })]);
    expect(earlyProbes.map(probe => probe.state)).toEqual(['native-user-observed', 'native-user-mismatch']);
    expect(JSON.stringify(earlyProbes)).not.toContain('Worker-owned prompt');
  });

  it('does not synthesize a user-row receipt when native Send clears the editor but mounts no message', async () => {
    const editor = new GeminiNode('div', 'Read-only prompt', { class: 'ql-editor', contenteditable: 'true' });
    const button = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    button.onClick = () => { editor.textContent = ''; editor.innerText = ''; };
    const { dom } = loadGeminiDom({ pathname: '/app', composer: editor, sendButtons: [button] });
    const probes: any[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 30, onReceiptProbe: (probe: any) => probes.push(probe) })).toBe(false);
    expect(button.clicked).toBe(1);
    expect(probes).toEqual([expect.objectContaining({ state: 'no-fresh-user-row',
      newUser: false, expectedLength: 'Read-onlyprompt'.length, observedLength: 0 })]);
  });

  it.each(['exact', 'changed', 'none'] as const)('reconciles a late result receipt without a second native Send (%s)', async scenario => {
    const prompt = 'Exact completed MCP result';
    const editor = new GeminiNode('div', prompt, { class: 'ql-editor', contenteditable: 'true' });
    const button = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ composer: editor, sendButtons: [button] });
    const early: any[] = [];
    const probes: any[] = [];
    button.onClick = () => {
      editor.innerText = ''; editor.textContent = '';
      if (scenario !== 'none') setTimeout(() => fixture.turns.push(userQuery(scenario === 'exact' ? prompt : prompt + ' altered')), 100);
    };
    const accepted = await dom.send({ acceptanceTimeoutMs: 30, lateReceiptGraceMs: 350,
      onEarlyReceiptProbe: (probe: any) => early.push(probe), onReceiptProbe: (probe: any) => probes.push(probe) });
    expect(accepted).toBe(scenario === 'exact');
    expect(button.clicked).toBe(1);
    expect(early).toContainEqual(expect.objectContaining({ state: 'receipt-wait-extended' }));
    expect(probes).toEqual([expect.objectContaining({ state: scenario === 'exact' ? 'native-user-matched' : scenario === 'changed' ? 'native-text-mismatch' : 'no-fresh-user-row' })]);
  });

  it('waits for Angular to expose the native Gemini Send button for the same draft', async () => {
    const editor = new GeminiNode('div', 'Read the staging README', { class: 'ql-editor', contenteditable: 'true' });
    const { dom, fixture } = loadGeminiDom({ composer: editor, sendButtons: [] });
    const send = new GeminiNode('button', '', { class: 'send-button' });
    send.onClick = () => {
      fixture.turns.push(userQuery('Read the staging README'));
      editor.textContent = '';
      editor.innerText = '';
    };
    setTimeout(() => fixture.sendButtons.push(send), 80);
    expect(await dom.send({ acceptanceTimeoutMs: 500 })).toBe(true);
    expect(send.clicked).toBe(1);
  });

  it('accepts the native Vietnamese Send control but refuses a disabled control', async () => {
    const editor = new GeminiNode('div', 'Read the file', { class: 'ql-editor', contenteditable: 'true' });
    const button = new GeminiNode('button', '', { 'aria-label': 'Gửi tin nhắn' });
    const { dom, fixture } = loadGeminiDom({ composer: editor, sendButtons: [button] });
    button.disabled = true;
    const reasons: string[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 50, explain: (reason: string) => reasons.push(reason) })).toBe(false);
    expect(reasons).toContain('send-not-ready');
    expect(button.clicked).toBe(0);
    button.disabled = false;
    button.onClick = () => { fixture.turns.push(userQuery('Read the file')); editor.textContent = ''; editor.innerText = ''; };
    expect(await dom.send({ acceptanceTimeoutMs: 200 })).toBe(true);
    expect(button.clicked).toBe(1);
  });

  it('refuses a changed Gemini draft while waiting for the native Send button', async () => {
    const editor = new GeminiNode('div', 'Original exact draft', { class: 'ql-editor', contenteditable: 'true' });
    const { dom, fixture } = loadGeminiDom({ composer: editor, sendButtons: [] });
    const send = new GeminiNode('button', '', { class: 'send-button' });
    setTimeout(() => { editor.textContent = 'Replaced draft'; editor.innerText = 'Replaced draft'; fixture.sendButtons.push(send); }, 65);
    const reasons: string[] = [];
    expect(await dom.send({ acceptanceTimeoutMs: 250, explain: (reason: string) => reasons.push(reason) })).toBe(false);
    expect(reasons).toContain('draft-changed');
    expect(send.clicked).toBe(0);
  });

  it('answers the v22 Fiber handshake with bounded DOM-backed message descriptors and exact stamps', () => {
    const question = userQuery('What is in this image?');
    const answer = modelResponse('A landscape.');
    const thoughts = new GeminiNode('model-thoughts', 'Analyzing the image');
    thoughts.parentElement = answer;
    answer.children.set('model-thoughts', [thoughts]);
    const { dom, fixture, windowObject } = loadGeminiDom({ turns: [question, answer], thoughts: [thoughts] });
    const nonce = 'test-scan-123';
    for (const listener of fixture.listeners) {
      listener({ source: windowObject, origin: 'https://gemini.google.com', data: { source: 'clf-fiber-ask', nonce, apps: [], appIds: [] } });
    }

    const reply = fixture.posted.at(-1)?.data as any;
    expect(reply).toMatchObject({ source: 'clf-fiber-reply', nonce, v: 22, scanOk: true, scanToken: nonce, rows: [] });
    expect(reply?.turns).toEqual(expect.arrayContaining([
      expect.objectContaining({ turnId: dom.turns()[0].id, messages: [expect.objectContaining({ role: 'user', rawText: 'What is in this image?' })] }),
      expect.objectContaining({ turnId: dom.turns()[1].id, endMessageId: dom.messages()[1].id, messages: [expect.objectContaining({ role: 'assistant', rawText: 'A landscape.' })] })
    ]));
    expect(reply?.turns?.every((turn: any) => !turn.calls?.length && !turn.requests?.length)).toBe(true);
    expect(question.getAttribute('data-clf-fiber-turn')).toBe(`${nonce}:0`);
    expect(question.getAttribute('data-clf-fiber-user')).toContain(`${nonce}:0:`);
    expect(answer.getAttribute('data-clf-fiber-message')).toContain(`${nonce}:1:`);
    expect(thoughts.getAttribute('data-clf-fiber-thought')).toContain(`${nonce}:1:`);
  });

  it('parses numbered and generation-less model titles, strips subtitles, captures modeId, and rejects Auto/Default/invalid labels', () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        selectedMode: 'hydrogen',
        extraModes: [
          { key: 'oxygen', label: 'Oxygen Mới', modeId: 'oxy-genless-01', subtitle: 'Phân tích chuyên sâu cho các tác vụ phức tạp' },
          { key: 'g5-oxygen', label: '5 Oxygen Mới', modeId: 'oxy-g5-02', subtitle: 'Suy luận thế hệ mới' },
          { key: 'gemini-pro', label: 'Gemini Pro New', modeId: 'gem-pro-03', subtitle: 'Best for everyday coding and tasks' },
          { key: 'flash', label: 'Flash', modeId: 'flash-fast-04', subtitle: 'Fast answers' },
          { key: 'auto', label: 'Auto', modeId: 'auto-mode-05', subtitle: 'Tự động chọn chế độ' },
          { key: 'vi-auto', label: 'Tự động', modeId: 'vi-auto-06' },
          { key: 'default', label: 'Default', modeId: 'default-07' }
        ]
      }
    });

    expect(dom.parseGeminiNativeModelLabel('4 Neon')).toMatchObject({ candidateId: 'g4-neon', generation: 4, nativeName: 'Neon', label: '4 Neon' });
    expect(dom.parseGeminiNativeModelLabel('5 Oxygen Mới')).toMatchObject({ candidateId: 'g5-oxygen', generation: 5, nativeName: 'Oxygen', label: '5 Oxygen' });
    expect(dom.parseGeminiNativeModelLabel('Oxygen\nPhân tích chuyên sâu')).toMatchObject({ candidateId: 'ng-oxygen', generation: null, nativeName: 'Oxygen', label: 'Oxygen' });
    expect(dom.parseGeminiNativeModelLabel('Gemini Pro New')).toMatchObject({ candidateId: 'ng-gemini-pro', generation: null, nativeName: 'Gemini Pro', label: 'Gemini Pro' });
    expect(dom.parseGeminiNativeModelLabel('Flash')).toMatchObject({ candidateId: 'ng-flash', generation: null, nativeName: 'Flash', label: 'Flash' });
    for (const invalid of ['Auto', 'Tự động', 'Default', 'Mặc định', '0 Nova', '1 Neon', '4', 'https://gemini.google.com/app', '<script>alert(1)</script>']) {
      expect(dom.parseGeminiNativeModelLabel(invalid)).toBeNull();
    }

    fixture.picker?.button.click();
    const inventory = dom.geminiModelInventory();
    expect(inventory.state).toBe('open');
    expect(inventory.modes).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateId: 'ng-oxygen', label: 'Oxygen', generation: null, nativeName: 'Oxygen', modeId: 'oxy-genless-01', enabled: true }),
      expect.objectContaining({ candidateId: 'g5-oxygen', label: '5 Oxygen', generation: 5, nativeName: 'Oxygen', modeId: 'oxy-g5-02', enabled: true }),
      expect.objectContaining({ candidateId: 'ng-gemini-pro', label: 'Gemini Pro', generation: null, nativeName: 'Gemini Pro', modeId: 'gem-pro-03', enabled: true }),
      expect.objectContaining({ candidateId: 'ng-flash', label: 'Flash', generation: null, nativeName: 'Flash', modeId: 'flash-fast-04', enabled: true }),
      expect.objectContaining({ candidateId: null, label: '', modeId: 'auto-mode-05' }),
      expect.objectContaining({ candidateId: null, label: '', modeId: 'vi-auto-06' }),
      expect.objectContaining({ candidateId: null, label: '', modeId: 'default-07' })
    ]));
  });

  it('prioritizes exact data-mode-id selection ahead of (generation, nativeName) and falls back cleanly when modeId rotates', async () => {
    // Even when two Oxygen variants exist or the label is localized, exact targetModeId picks the exact radio.
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        selectedMode: 'hydrogen',
        selectedThinking: 'low',
        extraModes: [
          { key: 'oxygen-v1', label: 'Oxygen', modeId: 'mode-oxy-alpha', subtitle: 'Bản tiêu chuẩn' },
          { key: 'oxygen-v2', label: '5 Oxygen Mới', modeId: 'mode-oxy-beta', subtitle: 'Bản nâng cao' }
        ]
      }
    });

    const traces: unknown[] = [];
    const ok = await dom.selectModelSettings('pro:mode-oxy-beta', 'high', () => true,
      (_native: unknown, trace: unknown) => traces.push(trace),
      { targetModeId: 'mode-oxy-beta' });
    expect(ok, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({ mode: 'oxygen-v2', thinking: 'high', modeClicks: 1, thinkingClicks: 1 });
    for (const trace of traces) {
      expect(modelSelectionDiagnostic.safeParse(trace).success).toBe(true);
    }

    // When targetModeId rotated on the page, falls back to generation-less normalized label ('oxygen' -> Oxygen).
    const rotated = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'en',
        selectedMode: 'hydrogen',
        selectedThinking: 'low',
        extraModes: [
          { key: 'oxygen-only', label: 'Oxygen New', modeId: 'rotated-oxy-id-999', subtitle: 'Deep reasoning' }
        ]
      }
    });
    expect(await rotated.dom.selectModelSettings('oxygen', 'high', () => true, undefined, {
      targetModeId: 'stale-oxy-id-000'
    })).toBe(true);
    expect(rotated.fixture.picker?.state).toMatchObject({ mode: 'oxygen-only', thinking: 'high', modeClicks: 1, thinkingClicks: 1 });
  });

  it('detects English and Vietnamese gemini_quota_exhausted banners in alert/error containers while ignoring user prompts and code blocks', () => {
    const userSpoof = userQuery("You've reached your limit. Bạn đã đạt đến giới hạn.");
    const spoofAlertInsideUser = new GeminiNode('div', "You've reached your Carbon limit", { role: 'alert', class: 'quota-banner' });
    spoofAlertInsideUser.parentElement = userSpoof;

    const assistantWithCode = modelResponse('');
    const markdownNode = new GeminiNode('div', "You've reached your usage limit", { class: 'markdown' });
    markdownNode.parentElement = assistantWithCode;
    assistantWithCode.children.set('message-content', [markdownNode]);
    const codeBlock = new GeminiNode('code-block', 'Bạn đã đạt đến giới hạn sử dụng');
    codeBlock.parentElement = assistantWithCode;
    const alertInsideCode = new GeminiNode('div', 'Quota exceeded for this model', { role: 'alert' });
    alertInsideCode.parentElement = codeBlock;

    const safePage = loadGeminiDom({
      pathname: '/app/4f8a9b2c1d3e5f60',
      turns: [userSpoof, assistantWithCode],
      customSelectors: {
        '[role="alert"]': [spoofAlertInsideUser, alertInsideCode],
        '.quota-banner': [spoofAlertInsideUser]
      }
    });
    expect(safePage.dom.errors()).toEqual([]);
    expect(safePage.dom.nativeResponseFailure()).toBeNull();

    // Real Vietnamese quota banner in alert container:
    const viBanner = new GeminiNode('div', 'Bạn đã đạt đến giới hạn sử dụng Carbon cho hôm nay. Hãy thử lại sau.', {
      role: 'alert',
      class: 'quota-banner'
    });
    const viPage = loadGeminiDom({
      pathname: '/app/4f8a9b2c1d3e5f60',
      turns: [userQuery('Continue phase 2'), modelResponse('Partial answer')],
      customSelectors: {
        '[role="alert"]': [viBanner]
      }
    });
    expect(viPage.dom.errors()).toEqual([
      expect.objectContaining({
        reason: 'gemini_quota_exhausted',
        code: 'gemini_quota_exhausted',
        recoverable: false,
        blocking: true,
        node: viBanner
      })
    ]);
    const viFailure = viPage.dom.nativeResponseFailure();
    expect(viFailure).toMatchObject({
      code: 'gemini_quota_exhausted',
      reason: 'gemini_quota_exhausted',
      conversationId: '4f8a9b2c1d3e5f60'
    });
    expect(viFailure).not.toHaveProperty('text');

    // Real English quota banner in warning/limit container:
    const enBanner = new GeminiNode('div', "You've reached your Gemini Advanced usage limit until 5:00 PM.", {
      'data-test-id': 'usage-limit-banner'
    });
    const enPage = loadGeminiDom({
      pathname: '/app/4f8a9b2c1d3e5f60',
      customSelectors: {
        '[data-test-id*="limit" i]': [enBanner]
      }
    });
    expect(enPage.dom.errors()).toHaveLength(1);
    expect(enPage.dom.errors()[0]).toMatchObject({ reason: 'gemini_quota_exhausted', blocking: true });
    expect(enPage.dom.nativeResponseFailure()).toMatchObject({ code: 'gemini_quota_exhausted' });
  });

  it('selects Gemini chat vs task mode pills fail-closed and reads taskBusyIndicator and taskResultBody', async () => {
    const chatPill = new GeminiNode('button', 'Cuộc trò chuyện', {
      'data-test-id': 'chat-mode-pill',
      'aria-pressed': 'true'
    });
    const taskPill = new GeminiNode('button', 'Nhiệm vụ', {
      'data-test-id': 'task-mode-pill',
      'aria-pressed': 'false'
    });
    chatPill.onClick = () => {
      chatPill.setAttribute('aria-pressed', 'true');
      taskPill.setAttribute('aria-pressed', 'false');
    };
    taskPill.onClick = () => {
      chatPill.setAttribute('aria-pressed', 'false');
      taskPill.setAttribute('aria-pressed', 'true');
    };

    const taskTurn = new GeminiNode('gemini-task-container', 'Task header noise\nCompleted research report.', {
      'data-test-id': 'task-container'
    });
    const busySpinner = new GeminiNode('div', 'Working…', { 'data-test-id': 'task-busy-indicator' });
    const resultBody = new GeminiNode('div', 'Completed research report.', { 'data-test-id': 'task-result-body' });
    taskTurn.children.set('[data-test-id="task-result-body"]', [resultBody]);

    const { dom, fixture } = loadGeminiDom({
      turns: [userQuery('Research multi-PC architecture')],
      customSelectors: {
        '[data-test-id="chat-mode-pill"]': [chatPill],
        '[data-test-id="task-mode-pill"]': [taskPill],
        'gemini-task-container': [taskTurn],
        '[data-test-id="task-busy-indicator"]': [busySpinner]
      }
    });

    expect(dom.geminiChatMode()).toBe('chat');
    expect(await dom.selectGeminiChatMode('chat')).toBe(true);
    expect(chatPill.clicked).toBe(0);

    expect(await dom.selectGeminiChatMode('task')).toBe(true);
    expect(taskPill.clicked).toBe(1);
    expect(dom.geminiChatMode()).toBe('task');

    // Task busy indicator keeps generating() true until cleared, and messages() extracts taskResultBody cleanly.
    expect(dom.generating()).toBe(true);
    fixture.customSelectors['[data-test-id="task-busy-indicator"]'] = [];
    expect(dom.generating()).toBe(false);
    expect(dom.messages().map((m: any) => [m.role, m.text])).toEqual([
      ['user', 'Research multi-PC architecture'],
      ['assistant', 'Completed research report.']
    ]);

    // Unconfirmed click fails closed.
    const unconfirmedTaskPill = new GeminiNode('button', 'Nhiệm vụ', {
      'data-test-id': 'task-mode-pill',
      'aria-selected': 'false'
    });
    const broken = loadGeminiDom({
      customSelectors: { '[data-test-id="task-mode-pill"]': [unconfirmedTaskPill] }
    });
    expect(await broken.dom.selectGeminiChatMode('task', () => true, { timeoutMs: 80 })).toBe(false);
    expect(unconfirmedTaskPill.clicked).toBe(1);
    expect(await broken.dom.selectGeminiChatMode('invalid' as any)).toBe(false);
  });

  it('supports setGeminiDomRules hot-overrides and falls back safely when a custom selector has invalid CSS syntax', async () => {
    const customChatPill = new GeminiNode('button', 'Custom Chat', { 'aria-checked': 'false' });
    customChatPill.onClick = () => customChatPill.setAttribute('aria-checked', 'true');
    const customBanner = new GeminiNode('div', 'Hạn mức tùy chỉnh đã cạn kiệt.', { class: 'custom-quota-toast' });

    const { dom } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: { language: 'vi', selectedMode: 'argon', selectedThinking: 'high' },
      customSelectors: {
        '[invalid((selector': 'throw',
        '.custom-chat-pill': [customChatPill],
        '.custom-quota-toast': [customBanner]
      }
    });

    dom.setGeminiDomRules({
      modePicker: ['[invalid((selector'],
      modeMenu: ['[invalid((selector'],
      chatModePill: ['[invalid((selector', '.custom-chat-pill'],
      errorContainers: ['[invalid((selector', '.custom-quota-toast'],
      quotaErrorPhrases: ['hạn mức tùy chỉnh đã cạn kiệt']
    });

    // Invalid modePicker/modeMenu selectors are caught and fall back cleanly to built-in Gemini selectors.
    expect(await dom.selectModelSettings('argon', 'high')).toBe(true);
    // Custom chatModePill after an invalid selector still works.
    expect(await dom.selectGeminiChatMode('chat')).toBe(true);
    expect(customChatPill.clicked).toBe(1);
    // Custom error container + custom quota phrase triggers gemini_quota_exhausted.
    expect(dom.errors()).toEqual([
      expect.objectContaining({ reason: 'gemini_quota_exhausted', text: 'Hạn mức tùy chỉnh đã cạn kiệt.' })
    ]);
  });

  it('strips hidden Gemini speaker headings, parses collapsed COS_CONTEXT/MCP bootstrap prompts, and reads plain code-block code tags', () => {
    const response = new GeminiNode('model-response', '');
    const content = new GeminiNode('message-content', 'Gemini đã nóiHey there! Ready when you are.');
    const srHeading = new GeminiNode('h2', 'Gemini đã nói', { class: 'cdk-visually-hidden' });
    content.children.set('.cdk-visually-hidden, .sr-only, [class*="visually-hidden"], [class*="screen-reader"], [data-test-id="model-response-screen-reader-label"]', [srHeading]);
    response.children.set('message-content', [content]);

    const codeBlock = new GeminiNode('code-block', '');
    const plainCode = new GeminiNode('code', '{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"status"}}');
    codeBlock.children.set('code', [plainCode]);
    response.children.set('code-block', [codeBlock]);

    const { dom } = loadGeminiDom({
      pathname: '/app/98a2a464df28e111',
      turns: [userQuery('hello'), response]
    });

    const assistant = dom.messages().find((row: any) => row.role === 'assistant');
    expect(assistant?.text).toBe('Hey there! Ready when you are.');

    const mcpBlocks = dom.mcpCodeBlocks(response);
    expect(mcpBlocks).toEqual([
      expect.objectContaining({
        text: '{"cos_mcp":true,"surface":"core","name":"agents","arguments":{"action":"status"}}'
      })
    ]);

    const issued = prependUserPrompt('hello', '# Gemini Prime in GemForge\nYou own the goal') +
      '\n\n## Local CoS MCP tools (cos-mcp v1)\nUse only the listed local tools when useful.\n' +
      'Available tools (JSON):\n[{"surface":"core","name":"agents"}]';
    const collapsedPrompt = issued.replace(/\n+/g, ' ');
    expect(dom.userPromptText(collapsedPrompt)).toBeNull();
    expect(dom.userPromptText(collapsedPrompt, issued)).toBe(issued.slice(issued.indexOf('\n[[/GF_CONTEXT]]\n\n') + '\n[[/GF_CONTEXT]]\n\n'.length));
    expect(dom.userPromptText('plain hello')).toBeNull();
  });

  it('Canary C: recognizes the live Vietnamese message-actions proof despite a stale busy attribute', () => {
    const page = new JSDOM(
      '<user-query><div class="query-text">Promise?</div></user-query>' +
      '<model-response><message-content><div aria-busy="true"><p>A Promise represents an eventual result.</p></div></message-content>' +
      '<message-actions class="hide-on-print ng-star-inserted"><button aria-label="Câu trả lời tốt"></button>' +
      '<button aria-label="Câu trả lời không tốt"></button><button aria-label="Sao chép"></button></message-actions></model-response>' +
      '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></input-area-v2>',
      { url: 'https://gemini.google.com/app/4f8a9b2c1d3e5f60', runScripts: 'outside-only' }
    );
    const win = page.window as any;
    Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
    let clock = 1_000_000;
    win.Date.now = () => clock;
    win.eval(domSource);
    const dom = win.CLF_DOM, response = win.document.querySelector('model-response');
    const bar = response.querySelector('message-actions');
    try {
      expect(dom.geminiResponseSettled(response)).toBe(true);
      expect(dom.generating()).toBe(false);
      bar.remove();
      expect(dom.geminiResponseSettled()).toBe(false);
      expect(dom.generating()).toBe(true);
      clock += 16_999;
      expect(dom.generating()).toBe(true);
      clock += 1;
      expect(dom.generating()).toBe(false);
      response.append(bar);
      expect(dom.geminiResponseSettled()).toBe(true);
      expect(dom.generating()).toBe(false);
    } finally { dom.dispose(); win.close(); }
  });

  it.each([
    'hidden', 'css-hidden', 'disabled-feedback', 'code-toolbar', 'copy-only', 'previous-turn',
    'new-question', 'stop', 'streaming', 'thinking', 'reconnecting', 'arena', 'readonly',
    'mcp', 'empty-marked-mcp', 'empty-text', 'native-error'
  ])('Canary C: refuses fast native completion for %s', shape => {
    const page = new JSDOM(
      '<user-query><div class="query-text">Question</div></user-query>' +
      '<model-response><message-content><div aria-busy="true"><p>Ordinary answer.</p></div></message-content>' +
      '<message-actions><button aria-label="Câu trả lời tốt"></button><button aria-label="Sao chép"></button></message-actions></model-response>' +
      '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea></input-area-v2>',
      { url: 'https://gemini.google.com/app/4f8a9b2c1d3e5f60', runScripts: 'outside-only' }
    );
    const win = page.window as any, doc = win.document;
    Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
    const response = doc.querySelector('model-response'), bar = response.querySelector('message-actions');
    const body = response.querySelector('message-content');
    if (shape === 'hidden') bar.hidden = true;
    if (shape === 'css-hidden') bar.style.visibility = 'hidden';
    if (shape === 'disabled-feedback') bar.querySelector('button').disabled = true;
    if (shape === 'code-toolbar') {
      const code = doc.createElement('code-block');
      code.append(bar); body.append(code);
    }
    if (shape === 'copy-only') bar.querySelector('button').remove();
    if (shape === 'previous-turn') {
      response.insertAdjacentHTML('afterend', '<user-query><div class="query-text">New question</div></user-query><model-response><message-content><div aria-busy="true">New answer</div></message-content></model-response>');
    }
    if (shape === 'new-question') response.insertAdjacentHTML('afterend', '<user-query><div class="query-text">New question</div></user-query>');
    if (shape === 'stop') doc.querySelector('input-area-v2').insertAdjacentHTML('beforeend', '<button aria-label="Stop response"></button>');
    if (shape === 'streaming') body.querySelector('div').classList.add('result-streaming');
    if (shape === 'thinking') response.insertAdjacentHTML('afterbegin', '<model-thoughts aria-busy="true">Still thinking</model-thoughts>');
    if (shape === 'reconnecting') doc.body.insertAdjacentHTML('beforeend', '<div role="status">Đang kết nối lại…</div>');
    if (shape === 'arena') {
      response.insertAdjacentHTML('beforeend', '<button>Choose this response</button>');
      response.insertAdjacentHTML('afterend', '<model-response><message-content><div aria-busy="true">Other candidate</div></message-content><button>Choose this response</button></model-response>');
    }
    if (shape === 'readonly') doc.querySelector('.ql-editor').setAttribute('contenteditable', 'false');
    if (shape === 'mcp') body.querySelector('p').textContent = '{"cos_mcp":true,"surface":"core","name":"read"}';
    if (shape === 'empty-marked-mcp') body.insertAdjacentHTML('beforeend', '<code-block><div class="code-block-decoration"><span>cos-mcp</span></div><pre><code></code></pre></code-block>');
    if (shape === 'empty-text') body.querySelector('p').textContent = '';
    if (shape === 'native-error') body.querySelector('p').textContent = 'I encountered an error doing what you asked. Could you try again?';
    win.eval(domSource);
    const dom = win.CLF_DOM;
    try {
      expect(dom.geminiResponseSettled()).toBe(false);
      expect(dom.generating()).toBe(true);
    } finally { dom.dispose(); win.close(); }
  });

  it('prefers clean .markdown prose over sibling Google Weather/Search widget chrome and ages out stale aria-busy after 17s', () => {
    const response = new GeminiNode('model-response', '');
    const widgetAndMarkdown = new GeminiNode('message-content', 'Thứ Ba • Thành phố Hồ Chí Minh\nNhiệt độ\n1 CH\n20%\n92°\nHiện tại trời nhiều mây, 33°C.');
    const markdownOnly = new GeminiNode('div', 'Hiện tại ở Thành phố Hồ Chí Minh trời nhiều mây, nhiệt độ 33°C.', { class: 'markdown' });
    const busyNode = new GeminiNode('div', 'Working...', { 'aria-busy': 'true' });
    response.children.set('.markdown', [markdownOnly]);
    response.children.set('message-content', [widgetAndMarkdown]);
    response.children.set('[aria-busy="true"], .result-streaming', [busyNode]);

    const { dom } = loadGeminiDom({
      pathname: '/app/a7f702e7942c7519',
      turns: [userQuery('thời tiết hôm nay'), response],
      composer: pickerEditor()
    });

    const assistant = dom.messages().find((row: any) => row.role === 'assistant');
    expect(assistant?.text).toBe('Hiện tại ở Thành phố Hồ Chí Minh trời nhiều mây, nhiệt độ 33°C.');

    const originalNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
      expect(dom.generating()).toBe(true);
      fakeNow = 1_016_000;
      expect(dom.generating()).toBe(true);
      fakeNow = 1_017_500;
      expect(dom.generating()).toBe(false);
    } finally {
      Date.now = originalNow;
    }
  });

  it('reads full textContent when a collapsed long user-query omits CSS-hidden lines from innerText', () => {
    const query = new GeminiNode('user-query');
    const queryText = new GeminiNode('div', 'Line 1\nLine 2\nLine 3\nLine 4\nFull hidden tail of 23995-char result');
    queryText.innerText = 'Line 1\nLine 2\nLine 3\nLine 4';
    query.children.set('.query-text', [queryText]);
    const { dom } = loadGeminiDom({ turns: [query] });
    const rows = dom.messages();
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe('user');
    expect(rows[0].text).toBe('Line 1\nLine 2\nLine 3\nLine 4\nFull hidden tail of 23995-char result');
  });

  it('LIVE-B9: dismisses nested Thinking submenu via two-step Escape when already High and modePicker click is ignored', async () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        neonAvailable: true,
        selectedMode: 'neon',
        selectedThinking: 'high',
        ignoreButtonDismissWhileThinkingOpen: true,
        escapeDismissSteps: 2
      }
    });
    const ok = await dom.selectModelSettings('neon', 'high');
    expect(ok, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'neon',
      thinking: 'high',
      modeClicks: 0,
      thinkingClicks: 0,
      modeOpens: 2,
      thinkingOpens: 2,
      rootOpen: false,
      thinkingOpen: false
    });
    expect(fixture.picker?.state.escapeCount).toBeGreaterThanOrEqual(4);
  });

  it('LIVE-B9: falls back to clicking unique .cdk-overlay-backdrop when button.click and Escape both leave menu open', async () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        neonAvailable: true,
        selectedMode: 'neon',
        selectedThinking: 'high',
        ignoreButtonDismissWhileThinkingOpen: true,
        backdropDismiss: true
      }
    });
    const ok = await dom.selectModelSettings('neon', 'high');
    expect(ok, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'neon',
      thinking: 'high',
      thinkingClicks: 0,
      modeOpens: 2,
      thinkingOpens: 2,
      rootOpen: false,
      thinkingOpen: false,
      backdropClicks: 2
    });
  }, 10000);

  it('LIVE-B9: fails closed without clicking backdrop when a modal dialog is visible in .cdk-overlay-container', async () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        neonAvailable: true,
        selectedMode: 'neon',
        selectedThinking: 'high',
        ignoreButtonDismissWhileThinkingOpen: true,
        backdropDismiss: true,
        overlayDialogOpen: true
      }
    });
    const ok = await dom.selectModelSettings('neon', 'high');
    expect(ok).toBe(false);
    expect(dom.modelSelectionFailure()).toBe('thinking_menu_reopen_failed');
    expect(fixture.picker?.state.backdropClicks).toBe(0);
  }, 10000);

  it('LIVE-B9: waits for delayed Thinking trigger hydration inside openNativeThinkingMenu instead of failing on frame 0', async () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        neonAvailable: true,
        selectedMode: 'neon',
        selectedThinking: 'low',
        thinkingTriggerDelayMs: 120
      }
    });
    const ok = await dom.selectModelSettings('neon', 'high');
    expect(ok, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'neon',
      thinking: 'high',
      thinkingClicks: 1,
      modeOpens: 2,
      thinkingOpens: 2
    });
  });

  it('LIVE-B10: resets stale backdrop-less aria-expanded=true with 0 mode radios via button toggle and confirms Neon High', async () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        neonAvailable: true,
        selectedMode: 'neon',
        selectedThinking: 'high',
        initialStaleExpandedEmpty: true
      }
    });
    const ok = await dom.selectModelSettings('neon', 'high');
    expect(ok, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'neon',
      thinking: 'high',
      modeClicks: 0,
      thinkingClicks: 0,
      modeOpens: 2,
      thinkingOpens: 2,
      rootOpen: false,
      thinkingOpen: false
    });
    expect(fixture.picker?.state.escapeCount).toBeGreaterThanOrEqual(2);
  }, 10000);

  it('LIVE-B10: recovers when attempt-0 modePicker click mounts an empty expanded overlay (0 mode radios)', async () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        neonAvailable: true,
        selectedMode: 'neon',
        selectedThinking: 'high',
        emptyFirstModeOpen: true,
        escapeDismissSteps: 1
      }
    });
    const ok = await dom.selectModelSettings('neon', 'high');
    expect(ok, dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state).toMatchObject({
      mode: 'neon',
      thinking: 'high',
      modeClicks: 0,
      thinkingClicks: 0,
      emptyModeOpens: 1,
      modeOpens: 2,
      thinkingOpens: 2,
      rootOpen: false,
      thinkingOpen: false
    });
  }, 10000);

  it('LIVE-B10: fails closed on stale empty aria-expanded=true when a modal dialog is open (no backdrop or button click)', async () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        neonAvailable: true,
        selectedMode: 'neon',
        selectedThinking: 'high',
        initialStaleExpandedEmpty: true,
        backdropDismiss: true,
        overlayDialogOpen: true
      }
    });
    const ok = await dom.selectModelSettings('neon', 'high');
    expect(ok).toBe(false);
    expect(dom.modelSelectionFailure()).toBe('mode_menu_unavailable');
    expect(fixture.picker?.state.backdropClicks).toBe(0);
    expect(fixture.picker?.state.buttonClicks).toBe(0);
  }, 10000);

  it('LIVE-B10: dismissModePicker closes a backdrop-less stuck root menu via button toggle so follow-up starts clean', async () => {
    const { dom, fixture } = loadGeminiDom({
      composer: pickerEditor(),
      nativePicker: {
        language: 'vi',
        neonAvailable: true,
        selectedMode: 'neon',
        selectedThinking: 'high'
      }
    });
    expect(await dom.selectModelSettings('neon', 'high')).toBe(true);
    expect(fixture.picker?.state.rootOpen).toBe(false);
    expect(fixture.picker?.button.getAttribute('aria-expanded')).toBe('false');
    // Immediate consecutive follow-up on the exact same document without reload must succeed cleanly.
    expect(await dom.selectModelSettings('neon', 'high'), dom.modelSelectionFailure()).toBe(true);
    expect(fixture.picker?.state.rootOpen).toBe(false);
  }, 10000);
});
