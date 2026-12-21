/**
 * Everything that knows what a supported provider's page looks like.
 *
 * This is the only file that will break when ChatGPT changes, which is why it is the
 * only file allowed to contain a selector. Every function returns a safe empty value
 * instead of throwing, so a redesign degrades the companion to "records nothing new"
 * rather than breaking the page the user is working in.
 *
 * Anchors used, in order of how directly the live page exposes them:
 *   · turn/message data-* attributes when present (data-turn-id, data-message-id,
 *     data-message-author-role, data-interrupted, data-testid)
 *   · `.markdown` for assistant prose when the current renderer supplies no assistant
 *     data-message-id; progress markdown under data-interrupted is excluded
 *   · the id #prompt-textarea on the composer, and the send/stop/dictation buttons beside
 *     it, which is where our own composer control is anchored
 *   · one structural tool-message class substring, plus a display-contents row shape that
 *     is confirmed structurally (short header line, no prose) before it is believed
 *
 * None of these are a public ChatGPT API. In the live 2026-08-15 page one logical
 * assistant request can also be split into several sections sharing data-turn-id, so
 * turns are grouped before messages, progress or tool blocks are counted. Hashed
 * CSS-module class names are never matched because they are intentionally ephemeral.
 */

var CLF_DOM = (() => {
  // @ehkogh/#318: an alternate exchange contains both roles. Keep the native
  // structure intact; the MAIN reader supplies exact message ids on its slots.
  const LEGACY_TURN = 'section[data-testid^="conversation-turn"], [data-testid^="conversation-turn"]';
  const SHELL_TURN = '[data-app-shell-main-surface] [data-thread-find-target="conversation"] [data-turn-key], [data-app-shell-main-surface] [data-turn-key], [data-thread-find-target="conversation"] [data-turn-key], main [data-turn-key], [data-app-shell-page-surface] [data-turn-key], [role="main"] [data-turn-key], #thread [data-turn-key]';
  const SHELL_UNIT = '[data-content-search-unit-key]';
  // September 2026 search-unit rollout: the user/assistant rows are direct children of a
  // data-turn-key container rather than section[data-testid] or data-content-search units.
  const SEARCH_TURN = '[data-chatgpt-search-unit-key]';
  const TURN = `${LEGACY_TURN}, ${SHELL_TURN}, ${SEARCH_TURN}`;
  const PICKER = '[data-testid="composer-intelligence-picker-content"], [data-model-picker-view]';
  // ChatGPT has used both shapes in the live renderer: the older tool-message span
  // and, as of 2026-08-15, a display-contents row wrapping the visible tool label.
  // Keep both explicit structural anchors; hashed CSS-module names remain off limits.
  const TOOL_LEGACY = 'span[class*="tool-message"]';
  const STATUS_V5 = 'div:has(> [data-testid="cot-v5-tool-icon-pile"])';
  const TOOL = `${TOOL_LEGACY}, div.pointer-events-none.contents, ${STATUS_V5}`;
  // MAIN-world scan stamps only a row whose own message group proves api_tool.
  // A translated label or a generic built-in tool button never establishes identity.
  const CONNECTOR = '[data-clf-fiber]';
  const STOP =
    'button[data-testid="stop-button"], button[data-testid="composer-stop-button"], ' +
    'button[aria-label="Stop streaming"], button[aria-label="Stop generating"], button[aria-label="Stop answering"], ' +
    'button[aria-label*="Stop" i]:not([aria-label*="Dictat" i]):not([aria-label*="Voice" i]), ' +
    'button[aria-label*="Dừng" i]:not([aria-label*="chính tả" i]):not([aria-label*="giọng nói" i]):not([aria-label*="thoại" i]):not([aria-label*="ghi âm" i])';
  const SEND = 'button[data-testid="send-button"], form button[aria-label^="Send" i], form[data-chatgpt-composer] button[type="submit"]';
  /** The composer's own trailing controls, where the send and dictation buttons live. */
  const TRAILING =
    '[data-testid="composer-trailing-actions"], [data-testid="composer-footer-actions"], ' +
    '[class~="[grid-area:trailing]"]';
  const SPEECH =
    'button[data-testid="composer-speech-button"], button[data-testid="composer-dictate-button"], ' +
    'button[aria-label^="Dictate" i], button[aria-label^="Voice" i], ' +
    'button[aria-label="Start dictation" i], button[aria-label="Start Voice" i]';
  /**
   * The provider's name for a sprite glyph, from a `<use>` reference: the part after `#`, without
   * the `codex-icon-` prefix the ids gained on 2026-11-02 (`#codex-icon-microphone-light-20`). Read
   * both ways, so neither the old nor the new sprite sheet loses the anchors built on them.
   */
  const spriteName = use => {
    const href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
    const hash = href.lastIndexOf('#');
    return hash < 0 ? '' : href.slice(hash + 1).replace(/^codex-icon-/, '');
  };
  const safe = (fn, fallback) => {
    try {
      const value = fn();
      return value === undefined || value === null ? fallback : value;
    } catch {
      return fallback;
    }
  };

  // Synchronous takeRecords()-safe DOM mutation epoch shared by both ChatGPT and Gemini adapters.
  // Any DOM mutation or route change bumps `domEpoch` immediately on read — even before
  // microtask MutationObserver callbacks fire — so unit tests and React hooks never see stale caches.
  let domEpoch = 1;
  let lastEpochHref = '';
  let domEpochObserver = null;
  let domEpochObserverFailed = false;
  function currentHrefSafe() {
    try {
      return typeof location === 'object' && location ? String(location.href || '') : '';
    } catch {
      return '';
    }
  }
  function ensureDomEpochObserver() {
    if (domEpochObserver) return true;
    if (domEpochObserverFailed) return false;
    try {
      if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document?.documentElement) {
        return false;
      }
      const observer = new MutationObserver((records) => {
        if (records && records.length > 0) domEpoch++;
      });
      if (typeof observer.takeRecords !== 'function') {
        domEpochObserverFailed = true;
        return false;
      }
      lastEpochHref = currentHrefSafe();
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true
      });
      domEpochObserver = observer;
      return true;
    } catch {
      domEpochObserverFailed = true;
      domEpochObserver = null;
      return false;
    }
  }
  function currentDomEpoch() {
    if (!ensureDomEpochObserver()) {
      domEpoch++;
      return domEpoch;
    }
    const records = domEpochObserver.takeRecords();
    const href = currentHrefSafe();
    if ((records && records.length > 0) || href !== lastEpochHref) {
      lastEpochHref = href;
      domEpoch++;
    }
    return domEpoch;
  }
  function bumpDomEpoch() {
    domEpoch++;
    return domEpoch;
  }
  function disposeDomEpochObserver() {
    if (domEpochObserver) {
      try { domEpochObserver.disconnect(); } catch { /* ignore detached teardown */ }
      domEpochObserver = null;
    }
    domEpochObserverFailed = false;
    domEpoch++;
  }

  // Gemini's Angular/Material page has no React Fiber to inspect. Keep its adapter
  // deliberately separate from the ChatGPT selectors below, and expose only the
  // DOM-backed subset that content.js can verify on this provider.
  if (String(location.hostname || '').toLowerCase() === 'gemini.google.com') {
    return createGeminiDom();
  }

  function createGeminiDom() {
    const TURN_SELECTOR = 'user-query, [data-test-id="user-query"], model-response, [data-test-id="model-response"]';
    const USER_TEXT = '.query-text, .user-query-bubble-with-background';
    const ASSISTANT_TEXT = 'message-content, .model-response-text, .markdown';
    const COMPOSER_SELECTOR = 'rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"][role="textbox"], rich-textarea [contenteditable="true"]';
    // On the Vietnamese Gemini Pro composer the actual enabled native action
    // is aria-label="Gửi tin nhắn", not an English Send button. Keep the
    // provider's exact accessible control ahead of structural fallbacks.
    const SEND_SELECTOR = 'button[aria-label="Gửi tin nhắn"], button[aria-label="Send message"], ' +
      'button.send-button, button[aria-label*="Send" i], button[aria-label*="Enviar" i], .send-button-container button:not([disabled])';
    const STOP_SELECTOR = 'button.stop, button[aria-label*="Stop" i], button[aria-label*="Dừng" i], button[aria-label*="Detener" i], .send-button.stop';
    const NEW_CHAT_SELECTOR = 'a[href="/app"], [data-test-id="new-chat-button"], button[aria-label*="New chat" i], button[aria-label*="Nuevo chat" i]';
    const THOUGHT_SELECTOR = 'model-thoughts';
    const DEFAULT_DOM_RULES = {
      modePicker: [
        '[data-test-id="bard-mode-menu-button"]',
        'bard-mode-switcher [data-test-id="bard-mode-menu-button"]',
        'bard-mode-switcher button[aria-haspopup="menu"]'
      ],
      modeMenu: [
        'gem-menu[data-test-id="gem-mode-menu"][role="menu"]',
        '[data-test-id="gem-mode-menu"][role="menu"]'
      ],
      modeOption: [
        'gem-menu-item[role="menuitemradio"][data-mode-id]',
        '[role="menuitemradio"][data-mode-id]',
        'gem-menu-item[role="menuitemradio"]'
      ],
      thinkingTrigger: ['gem-menu-item[value="thinking_level"]'],
      chatModePill: [
        '[data-test-id="chat-mode-pill"]',
        '[data-test-id="bard-chat-mode-pill"]',
        'button[data-mode="chat"]',
        '[role="tab"][data-mode="chat"]',
        '[role="radio"][data-mode="chat"]'
      ],
      taskModePill: [
        '[data-test-id="task-mode-pill"]',
        '[data-test-id="bard-task-mode-pill"]',
        'button[data-mode="task"]',
        '[role="tab"][data-mode="task"]',
        '[role="radio"][data-mode="task"]'
      ],
      chatModeLabels: ['cuộc trò chuyện', 'chat'],
      taskModeLabels: ['nhiệm vụ', 'task', 'tasks'],
      taskContainer: [
        'gemini-task-container',
        'deep-research-result',
        '[data-test-id="task-container"]',
        '[data-test-id="gemini-task-container"]',
        '.task-response-container'
      ],
      taskBusyIndicator: [
        '[data-test-id="task-busy-indicator"]',
        '[data-test-id="task-progress-indicator"]',
        'gemini-task-container [aria-busy="true"]',
        '.task-running-indicator',
        '.task-progress-spinner'
      ],
      taskResultBody: [
        '[data-test-id="task-result-body"]',
        '.task-result-body',
        '.task-final-report',
        'gemini-task-container message-content',
        'gemini-task-container .markdown'
      ],
      errorContainers: [
        '[role="alert"]',
        '[role="alertdialog"]',
        '[aria-live="assertive"]',
        'mat-snack-bar-container',
        'simple-snack-bar',
        '[data-test-id*="quota" i]',
        '[data-test-id*="limit" i]',
        '[data-test-id*="error" i]',
        '[data-test-id*="warning" i]',
        '[data-test-id*="banner" i]',
        '.quota-banner',
        '.limit-banner',
        '.error-banner',
        '.warning-banner',
        '.rate-limit-banner',
        '.usage-limit-banner'
      ],
      quotaErrorPhrases: [
        "you've reached your",
        'you have reached your',
        'reached your limit',
        'reached the limit',
        'usage limit',
        'daily limit',
        'prompt limit',
        'message limit',
        'quota exceeded',
        'quota exhausted',
        'exceeded your quota',
        'out of quota',
        'bạn đã đạt đến giới hạn',
        'bạn đã đạt giới hạn',
        'đã đạt đến giới hạn',
        'đã hết lượt',
        'hết lượt sử dụng',
        'hết hạn mức',
        'đạt hạn mức',
        'vượt quá hạn mức',
        'vượt quá giới hạn',
        'giới hạn sử dụng'
      ],
      unfulfilledErrorPhrases: [
        'i encountered an error doing what you asked. could you try again?',
        "i'm having a hard time fulfilling your request. can i help you with something else instead?",
        'đã xảy ra lỗi khi thực hiện yêu cầu của bạn. bạn có thể thử lại không?',
        'tôi đang gặp khó khăn khi thực hiện yêu cầu của bạn.'
      ]
    };
    const emptyCustomRules = () => ({
      modePicker: [],
      modeMenu: [],
      modeOption: [],
      thinkingTrigger: [],
      chatModePill: [],
      taskModePill: [],
      chatModeLabels: [],
      taskModeLabels: [],
      taskContainer: [],
      taskBusyIndicator: [],
      taskResultBody: [],
      errorContainers: [],
      quotaErrorPhrases: [],
      unfulfilledErrorPhrases: []
    });
    let customDomRules = emptyCustomRules();
    let geminiTurnNodesCache = null;
    let geminiTurnNodesCacheEpoch = 0;
    let geminiTurnsCache = null;
    let geminiTurnsCacheEpoch = 0;
    let geminiMessagesCache = null;
    let geminiMessagesCacheEpoch = 0;
    let geminiComposerCache = null;
    let geminiComposerCacheEpoch = 0;
    const resetGeminiEpochCaches = () => {
      geminiTurnNodesCache = null;
      geminiTurnNodesCacheEpoch = 0;
      geminiTurnsCache = null;
      geminiTurnsCacheEpoch = 0;
      geminiMessagesCache = null;
      geminiMessagesCacheEpoch = 0;
      geminiComposerCache = null;
      geminiComposerCacheEpoch = 0;
    };
    const normalizeRuleStrings = (raw, maxLen = 300, maxItems = 24) => {
      const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
      const out = [];
      const seen = new Set();
      for (const entry of list) {
        if (typeof entry !== 'string') continue;
        const trimmed = entry.trim();
        if (!trimmed || trimmed.length > maxLen || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
        if (out.length >= maxItems) break;
      }
      return out;
    };
    const setGeminiDomRules = rules => safe(() => {
      const next = emptyCustomRules();
      if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
        customDomRules = next;
        resetGeminiEpochCaches();
        bumpDomEpoch();
        return customDomRules;
      }
      const nestedSelectors = rules.selectors && typeof rules.selectors === 'object' && !Array.isArray(rules.selectors)
        ? rules.selectors : {};
      for (const key of [
        'modePicker', 'modeMenu', 'modeOption', 'thinkingTrigger', 'chatModePill', 'taskModePill',
        'taskContainer', 'taskBusyIndicator', 'taskResultBody', 'errorContainers'
      ]) {
        next[key] = normalizeRuleStrings(rules[key] !== undefined ? rules[key] : nestedSelectors[key]);
      }
      for (const key of ['chatModeLabels', 'taskModeLabels', 'quotaErrorPhrases', 'unfulfilledErrorPhrases']) {
        const rawVal = rules[key] !== undefined ? rules[key] : nestedSelectors[key];
        next[key] = normalizeRuleStrings(rawVal, 240, 32).map(phrase => phrase.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase());
      }
      customDomRules = next;
      resetGeminiEpochCaches();
      bumpDomEpoch();
      return customDomRules;
    }, customDomRules);
    const activeRuleList = key => [...(customDomRules[key] || []), ...(DEFAULT_DOM_RULES[key] || [])];
    const safeRuleQueryAll = (root, key) => {
      if (!root || typeof root.querySelectorAll !== 'function') return [];
      const out = [];
      const seen = new Set();
      for (const selector of activeRuleList(key)) {
        if (!selector) continue;
        try {
          const matches = root.querySelectorAll(selector) || [];
          for (const node of matches) {
            if (node && !seen.has(node)) {
              seen.add(node);
              out.push(node);
            }
          }
        } catch {
          // Ignore invalid custom CSS selectors so built-in fallbacks continue working.
        }
      }
      return out;
    };
    const safeRuleQueryFirst = (root, key) => {
      if (!root) return null;
      for (const selector of activeRuleList(key)) {
        if (!selector) continue;
        try {
          const single = typeof root.querySelector === 'function'
            ? root.querySelector(selector)
            : (typeof root.querySelectorAll === 'function' ? (root.querySelectorAll(selector) || [])[0] : null);
          if (single) return single;
        } catch {
          // Ignore invalid custom CSS selectors and try remaining fallbacks.
        }
      }
      return null;
    };
    const MAX_TURNS = 400;
    const MAX_MESSAGE_TEXT = 256_000;
    const MAX_TOTAL_TEXT = 1024 * 1024;
    let nextTurnId = 1;
    // A synthetic node id is not a provider UUID. Never recycle it across
    // documents, where a different hydration order could overwrite an old row.
    const geminiDocumentKey = Math.random().toString(36).slice(2, 12);

    const compact = value => String(value || '').replace(/\s+/g, '');
    const cleanText = value => String(value || '').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim();
    const safeQueryAll = (root, selector) => safe(() => {
      if (!root || typeof root.querySelectorAll !== 'function') return [];
      try { return [...(root.querySelectorAll(selector) || [])]; } catch { return []; }
    }, []);
    const visible = node => safe(() => {
      if (!node || node.disabled || node.getAttribute?.('aria-disabled') === 'true' ||
          node.closest?.('[hidden], [aria-hidden="true"], [inert]')) return false;
      if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false;
      return true;
    }, false);
    const hasForbiddenErrorAncestor = node => {
      for (let cur = node; cur; cur = cur.parentElement) {
        const tag = String(cur.tagName || '').toLowerCase();
        const testId = String(cur.getAttribute?.('data-test-id') || '').toLowerCase();
        const cls = cur.classList || [];
        if (tag === 'user-query' || testId === 'user-query' ||
            tag === 'code-block' || testId === 'code-block' ||
            tag === 'pre' || tag === 'code' ||
            cls.includes?.('markdown') || cls.includes?.('code-container') ||
            cls.includes?.('code-block') || cls.includes?.('query-text')) {
          return true;
        }
      }
      if (typeof node?.closest === 'function') {
        try {
          if (node.closest('user-query, [data-test-id="user-query"], code-block, pre, code, .markdown, .code-container, .code-block, .query-text')) {
            return true;
          }
        } catch { /* Mock or non-standard closest implementation already covered by parentElement walk. */ }
      }
      return false;
    };
    const isTaskTurnNode = node => {
      if (!node) return false;
      const tag = String(node.tagName || '').toLowerCase();
      const testId = String(node.getAttribute?.('data-test-id') || '').toLowerCase();
      if (tag === 'gemini-task-container' || tag === 'deep-research-result' ||
          testId === 'task-container' || testId === 'gemini-task-container') return true;
      if (typeof node.matches === 'function') {
        return activeRuleList('taskContainer').some(sel => {
          if (!sel) return false;
          try { return node.matches(sel); } catch { return false; }
        });
      }
      return safeRuleQueryAll(document, 'taskContainer').includes(node);
    };
    const insideStandardTurn = node => {
      for (let cur = node?.parentElement; cur; cur = cur.parentElement) {
        const tag = String(cur.tagName || '').toLowerCase();
        const testId = String(cur.getAttribute?.('data-test-id') || '').toLowerCase();
        if (tag === 'user-query' || testId === 'user-query' ||
            tag === 'model-response' || testId === 'model-response') return true;
      }
      return false;
    };
    const roleOf = node => {
      const tag = String(node?.tagName || '').toLowerCase();
      const testId = String(node?.getAttribute?.('data-test-id') || '').toLowerCase();
      if (tag === 'user-query' || testId === 'user-query') return 'user';
      if (tag === 'model-response' || testId === 'model-response') return 'assistant';
      if (isTaskTurnNode(node) && !insideStandardTurn(node)) return 'assistant';
      return null;
    };
    const turnNodes = (complete = false) => {
      const epoch = currentDomEpoch();
      if (!complete && domEpochObserver && geminiTurnNodesCacheEpoch === epoch && geminiTurnNodesCache !== null) {
        return geminiTurnNodesCache.slice();
      }
      const seen = new Set();
      const combined = [
        ...safeQueryAll(document, TURN_SELECTOR),
        ...safeRuleQueryAll(document, 'taskContainer').filter(node => !insideStandardTurn(node))
      ];
      const result = combined.filter(node => {
        const role = roleOf(node);
        // A semantic component can contain another element with the same
        // data-test-id. They are one native turn, not two authored messages.
        if (!role || seen.has(node) || insideStandardTurn(node)) return false;
        seen.add(node);
        return true;
      });
      // Historical Edit must see the entire rendered branch, never the
      // ordinary transcript's capped tail. Do not change that scan's cache.
      if (complete) return result;
      const bounded = result.slice(-MAX_TURNS);
      if (domEpochObserver) {
        geminiTurnNodesCache = bounded;
        geminiTurnNodesCacheEpoch = epoch;
      }
      return bounded.slice();
    };
    const ensureTurnId = (node, index) => {
      let id = String(node?.getAttribute?.('data-turn-key') || '').trim();
      if (!id && node?.id) id = `gemini-turn:${String(node.id).slice(0, 160)}`;
      if (!id) id = `gemini-turn-${geminiDocumentKey}-${nextTurnId++}`;
      if (id.length > 200) id = id.slice(0, 200);
      if (node?.getAttribute?.('data-turn-key') !== id) node?.setAttribute?.('data-turn-key', id);
      // Keep the positional index available only as display metadata, never as identity.
      if (node?.getAttribute?.('data-clf-gemini-order') !== String(index)) node?.setAttribute?.('data-clf-gemini-order', String(index));
      return id;
    };
    const messageIdFor = node => {
      const existing = String(node?.getAttribute?.('data-clf-gemini-message-id') || '').trim();
      if (existing) return existing.slice(0, 200);
      const role = roleOf(node) || 'message';
      const turnId = String(node?.getAttribute?.('data-turn-key') || '').trim();
      const id = node?.id ? `${role}:${String(node.id).slice(0, 160)}` : `${turnId || 'gemini-message'}:message`;
      const bounded = id.slice(0, 200);
      node?.setAttribute?.('data-clf-gemini-message-id', bounded);
      return bounded;
    };
    const mcpCodeBlocksInScope = scope => safe(() => {
      if (!scope) return [];
      const blocks = [];
      const seen = new Set();
      const add = (code, marked, index) => {
        if (!code || seen.has(code)) return;
        seen.add(code);
        const text = typeof code.textContent === 'string' ? code.textContent.trim() : '';
        if (text) blocks.push({ index, text, marked });
      };
      let index = 0;
      for (const block of safeQueryAll(scope, 'code-block')) {
        const language = safeQueryAll(block, '.code-block-decoration span, [data-test-id="code-block-language"]')
          .map(node => cleanText(node.textContent).toLowerCase()).find(Boolean) || '';
        // Angular's current native Gemini code block is
        // <code-block><code class="code-container formatted">...</code></code-block>
        // (without a <pre>). Surface the code body, not the language label or
        // copy toolbar. The MCP parser still requires a literal cos_mcp:true
        // marker unless the provider itself labels the block cos-mcp.
        const code = [
          ...safeQueryAll(block, 'pre > code, pre code'),
          ...safeQueryAll(block, 'code.code-container, code.formatted'),
          ...safeQueryAll(block, 'code')
        ].find(node => node.textContent);
        if (language === 'cos-mcp' || code) add(code, language === 'cos-mcp', index++);
      }
      for (const code of safeQueryAll(scope, 'pre > code')) {
        const language = [...(code.classList || [])].find(name => name.startsWith('language-'))?.slice('language-'.length)?.toLowerCase() || '';
        add(code, language === 'cos-mcp', index++);
      }
      return blocks.slice(0, 32);
    }, []);
    const mcpCodeBlocks = root => safe(() => {
      const scope = root?.matches?.('model-response, [data-test-id="model-response"]')
        ? root
        : root?.closest?.('model-response, [data-test-id="model-response"]');
      return mcpCodeBlocksInScope(scope);
    }, []);
    const HIDDEN_SPEAKER_LABEL_SELECTOR =
      '.cdk-visually-hidden, .sr-only, [class*="visually-hidden"], [class*="screen-reader"], [data-test-id="model-response-screen-reader-label"]';
    const ASSISTANT_CITATION_NOISE_SELECTOR =
      'source-footnote, sources-carousel-inline, sources-carousel, fact-check-tooltip, [data-test-id="sources-carousel"], sup.citation';
    const isDescendantOf = (el, ancestor) => {
      if (!el || !ancestor) return false;
      if (typeof ancestor.contains === 'function') return ancestor.contains(el);
      for (let cur = el; cur; cur = cur.parentElement) if (cur === ancestor) return true;
      return false;
    };
    const stripAssistantHiddenPrefix = (container, rawText) => {
      let out = String(rawText ?? '');
      for (const hidden of safeQueryAll(container, HIDDEN_SPEAKER_LABEL_SELECTOR)) {
        // Screen-reader-only clipped speaker labels never require layout via innerText.
        const label = cleanText(hidden?.textContent);
        if (!label) continue;
        const trimmed = out.trimStart();
        if (trimmed.startsWith(label)) out = trimmed.slice(label.length);
      }
      return out;
    };
    // The old serialization is available only for matching pre-fidelity
    // durable history anchors. Never publish it as a new message.
    const serializeGeminiAssistantMarkdown = (candidate, legacy = false) => safe(() => {
      const noiseSelector = `${HIDDEN_SPEAKER_LABEL_SELECTOR}, ${ASSISTANT_CITATION_NOISE_SELECTOR}`;
      // Keep the previous text-only path for lightweight adapters and unstructured messages.
      const legacyText = () => {
        if (candidate?.cloneNode && safeQueryAll(candidate, noiseSelector).length > 0) {
          const clone = candidate.cloneNode(true);
          let removedAny = false;
          if (clone?.querySelectorAll) {
            for (const noise of safeQueryAll(clone, noiseSelector)) {
              if (typeof noise?.remove === 'function') {
                noise.remove();
                removedAny = true;
              }
            }
          }
          const rawClone = typeof clone?.innerText === 'string' ? clone.innerText : clone?.textContent;
          const staticInnerText = Boolean(clone && Object.prototype.hasOwnProperty.call(clone, 'innerText'));
          const cloneStrippedHidden = removedAny && !staticInnerText &&
            safeQueryAll(clone, HIDDEN_SPEAKER_LABEL_SELECTOR).length === 0;
          const cleaned = cloneStrippedHidden
            ? String(rawClone ?? '')
            : stripAssistantHiddenPrefix(candidate, rawClone);
          if (cleanText(cleaned)) return cleanText(cleaned);
        }
        const raw = typeof candidate?.innerText === 'string' ? candidate.innerText : candidate?.textContent;
        return cleanText(stripAssistantHiddenPrefix(candidate, raw));
      };
      if (!Array.from(candidate?.childNodes || []).some(node => node.nodeType === 1)) return legacyText();

      const ignored = `${noiseSelector}, button, svg, style, script, noscript, template, mat-icon, .code-block-decoration, .buttons`;
      const tagOf = node => String(node?.tagName || '').toLowerCase();
      const piece = (kind, text) => text ? [{ kind, text }] : [];
      const boundary = count => [{ kind: 'break', count }];
      const indent = (text, spaces) => text.split('\n').map(line => ' '.repeat(spaces) + line).join('\n');
      const delimiter = (text, minimum) => {
        let size = minimum;
        for (const run of text.matchAll(/`+/g)) size = Math.max(size, run[0].length + 1);
        return '`'.repeat(size);
      };
      const languageId = raw => {
        const name = String(raw || '').trim().toLowerCase();
        return /^[a-z0-9_+#.-]+$/.test(name) ? name : '';
      };
      const classLanguage = code => languageId(Array.from(code?.classList || [])
        .find(name => name.startsWith('language-'))?.slice('language-'.length));
      // Separators belong to block boundaries, never to the interior of a code body.
      const flow = (parts, listItem = false) => {
        let out = '', gap = 0;
        for (const part of parts) {
          if (part.kind === 'break') { gap = Math.min(2, gap + part.count); continue; }
          let text = part.text;
          const inline = part.kind === 'inline';
          if (inline) {
            if (!out || gap) text = text.trimStart();
            else if (/[ \t]$/.test(out)) text = text.replace(/^[ \t]+/, '');
            if (!text) continue;
          } else if (listItem && part.kind === 'list') {
            gap = out ? 1 : 0;
          } else gap = Math.max(2, gap);
          if (gap && out) out = out.trimEnd() + '\n'.repeat(gap);
          // Nested code stays in its list. Two extra spaces also keep the
          // fence outside the raw MCP parser's 0..3-space opening range.
          // The unchanged DOM code reader still observes that exact code body.
          if (listItem && part.kind === 'fence') text = indent(text, 2);
          out += text;
          gap = inline ? 0 : 2;
        }
        return out.trimEnd();
      };
      const children = (node, depth) => Array.from(node?.childNodes || []).flatMap(child => render(child, depth + 1));
      const textParts = (node, raw) => {
        const collapse = value => value.replace(/[\t\r\n\f \u00a0]+/g, ' ');
        if (legacy || !/[\r\n]/.test(raw)) return piece('inline', collapse(raw));
        // Browser-authored line breaks can be literal LF in a pre-line /
        // pre-wrap container rather than <br>. Do not promote HTML indentation
        // or a normal CSS soft space into a visible line break.
        const whiteSpace = safe(() => window.getComputedStyle(node.parentElement).whiteSpace, '');
        if (!/^(?:pre|pre-wrap|pre-line|break-spaces|preserve(?:-breaks)?)(?: |$)/.test(whiteSpace)) {
          return piece('inline', collapse(raw));
        }
        const lines = raw.replace(/\r\n?/g, '\n').split('\n');
        return lines.flatMap((line, i) => [
          ...(i ? boundary(1) : []), ...piece('inline', collapse(line))
        ]);
      };
      const mathParts = node => {
        // KaTeX renders the same expression as MathML, a TeX annotation and
        // visual HTML. Treat only the outer recognized math wrapper as one
        // atomic value. Prefer its original TeX (the desktop already renders
        // these delimiters); never concatenate the accessibility and visual trees.
        const display = node.matches?.('.katex-display, math[display="block"]') === true;
        const annotations = safeQueryAll(node, 'math annotation[encoding="application/x-tex"]');
        const tex = annotations.length === 1 ? String(annotations[0].textContent || '').trim() : '';
        if (tex) return piece(display ? 'block' : 'inline',
          (display ? '\\[' : '\\(') + tex + (display ? '\\]' : '\\)'));
        const visual = safeQueryAll(node, '.katex-html')[0];
        const mathNode = tagOf(node) === 'math' ? node : safeQueryAll(node, 'math')[0];
        const presentation = mathNode?.cloneNode?.(true);
        for (const annotation of safeQueryAll(presentation, 'annotation, annotation-xml')) annotation.remove?.();
        const fallback = cleanText(visual?.textContent) || cleanText(presentation?.textContent);
        return piece(display ? 'block' : 'inline', fallback);
      };
      const render = (node, depth) => {
        if (!node || depth > 64) return [];
        if (node.nodeType === 3) {
          const raw = String(node.nodeValue ?? node.textContent ?? '');
          // Preserve literal fenced text in provider fallback markup as well.
          if (/^ {0,3}(?:`{3,}|~{3,})/m.test(raw)) return piece('inline', raw);
          return textParts(node, raw);
        }
        if (node.nodeType !== 1 || node.matches?.(ignored)) return [];
        const tag = tagOf(node);
        if (tag === 'code-block' || tag === 'pre') {
          // Use the same code candidate priority and textContent as mcpCodeBlocksInScope.
          const code = tag === 'code-block'
            ? [...safeQueryAll(node, 'pre > code, pre code'),
                ...safeQueryAll(node, 'code.code-container, code.formatted'),
                ...safeQueryAll(node, 'code')].find(el => el.textContent)
            : safeQueryAll(node, 'code').find(el => el.textContent);
          const raw = String(code?.textContent ?? (tag === 'pre' ? node.textContent : '') ?? '');
          // An empty streaming placeholder was never a complete MCP request.
          if (!raw.trim()) return [];
          const label = tag === 'code-block'
            ? safeQueryAll(node, '.code-block-decoration span, [data-test-id="code-block-language"]')
                .map(el => cleanText(el.textContent)).find(Boolean)
            : '';
          const language = tag === 'code-block' ? languageId(label) : classLanguage(code);
          const body = raw.replace(/\n$/, '');
          const fence = delimiter(body, 3);
          // The raw MCP reader normalizes CRLF and discards oversized bodies.
          // In those cases its text would not equal the DOM reader's exact body.
          // Markdown still uses the first info-string token as the language;
          // the extra token leaves these calls solely with the existing DOM reader.
          const info = ['json', 'cos-mcp'].includes(language) && (body.includes('\r\n') || body.length >= 64_000)
            ? language + ' dom-source' : language;
          return piece('fence', fence + info + '\n' + body + '\n' + fence);
        }
        if (tag === 'code') {
          const body = String(node.textContent ?? '').replace(/\r\n?|\n/g, ' ');
          if (!body) return [];
          const ticks = delimiter(body, 1);
          const pad = /^`|`$/.test(body) || (/^ .* $/.test(body) && /\S/.test(body)) ? ' ' : '';
          return piece('inline', ticks + pad + body + pad + ticks);
        }
        if (!legacy && node.matches?.('.katex-display, .katex, math')) return mathParts(node);
        if (tag === 'br') return boundary(1);
        if (tag === 'hr') return piece('block', '---');
        if (tag === 'ul' || tag === 'ol') {
          const marker = tag === 'ol' ? '1. ' : '- ';
          // CommonMark continuations align with the content column:
          // two spaces for bullets, three for "1. ".
          const items = Array.from(node.childNodes || []).filter(li => tagOf(li) === 'li' && !li.matches?.(ignored));
          return piece('list', items.map(li => {
            const body = flow(children(li, depth + 1), true);
            if (!body) return marker.trimEnd();
            if (body.startsWith('  ')) return marker.trimEnd() + '\n' + indent(body, marker.length);
            const lines = body.split('\n');
            return marker + lines[0] + lines.slice(1).map(line => '\n' + (line ? ' '.repeat(marker.length) + line : '')).join('');
          }).join('\n'));
        }
        if (tag === 'table') {
          const rows = safeQueryAll(node, 'tr').filter(row => row.closest?.('table') === node)
            .map(row => Array.from(row.childNodes || []).filter(cell => ['td', 'th'].includes(tagOf(cell)))
              .map(cell => flow(children(cell, depth + 3)).replace(/\|/g, '\\|').replace(/\n+/g, '<br>')));
          const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
          if (!width) return [];
          const line = row => '| ' + Array.from({ length: width }, (_, i) => row[i] || '').join(' | ') + ' |';
          return piece('block', [line(rows[0]), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\n'));
        }
        const parts = children(node, depth);
        if (/^h[1-6]$/.test(tag)) {
          const text = flow(parts);
          return text ? piece('block', '#'.repeat(Number(tag[1])) + ' ' + text) : [];
        }
        if (tag === 'blockquote') {
          const text = flow(parts);
          return piece('block', text ? text.split('\n').map(line => line ? '> ' + line : '>').join('\n') : '');
        }
        const marks = { strong: '**', b: '**', em: '*', i: '*', s: '~~', del: '~~' };
        if (Object.hasOwn(marks, tag) || tag === 'a') {
          const text = flow(parts);
          if (!text) return [];
          let marked = text;
          if (tag === 'a') {
            const href = String(node.getAttribute?.('href') || '').trim();
            const protocol = safe(() => new URL(href).protocol, '');
            if (['http:', 'https:', 'mailto:'].includes(protocol)) {
              const destination = href.replace(/[\s<>()\\]/g, c => encodeURIComponent(c).replace(/[()]/g, ch => ch === '(' ? '%28' : '%29'));
              marked = '[' + text.replace(/[\[\]]/g, '\\$&') + '](' + destination + ')';
            }
          } else marked = marks[tag] + text + marks[tag];
          const raw = String(node.textContent ?? '');
          return piece('inline', (/^\s/.test(raw) ? ' ' : '') + marked + (/\s$/.test(raw) ? ' ' : ''));
        }
        if (['p', 'div', 'section', 'article', 'message-content', 'li'].includes(tag)) {
          return parts.length ? [...boundary(2), ...parts, ...boundary(2)] : [];
        }
        return parts;
      };
      return flow(children(candidate, 0));
    }, '');
    const textIn = (node, selectors, legacy = false) => safe(() => {
      const role = roleOf(node);
      if (role === 'assistant' && selectors === ASSISTANT_TEXT) {
        const markdownBlocks = safeQueryAll(node, '.markdown')
          .filter((md, _, all) => !all.some(parent => parent !== md && isDescendantOf(md, parent)));
        if (markdownBlocks.length > 0) {
          const allCodeInsideMarkdown = [...safeQueryAll(node, 'code-block'), ...safeQueryAll(node, 'pre')]
            .every(cb => cb.closest?.('.markdown') || markdownBlocks.some(md => isDescendantOf(cb, md)));
          if (allCodeInsideMarkdown) {
            const joined = markdownBlocks
              .map(md => serializeGeminiAssistantMarkdown(md, legacy))
              .filter(Boolean)
              .join('\n\n');
            if (joined) return joined.slice(0, MAX_MESSAGE_TEXT);
          }
        }
      }
      for (const selector of selectors.split(', ')) {
        const candidate = node?.querySelector?.(selector);
        if (candidate) {
          // Native Gemini renders a screen-reader-only <h5> summary *inside*
          // .query-text before the actual authored message. Its text is
          // "Bạn đã nói <preview>…" (94 non-whitespace characters on the live
          // 2026-11-16 worker). Reading .query-text.innerText includes that
          // duplicated preview and makes an exact native Send receipt fail.
          //
          // Remove only this exact provider-owned first child, never any
          // arbitrary leading characters or user-authored h5/Markdown. If
          // its structure is inconsistent, refuse the user text instead of
          // falling back to the concatenated preview + body.
          if (role === 'user' && selector === '.query-text') {
            const summary = candidate.querySelector?.('h5.cdk-visually-hidden.screen-reader-user-query-label');
            if (summary) {
              const all = String(candidate.textContent ?? '');
              const label = String(summary.textContent ?? '');
              const trimmedAll = all.trimStart();
              const trimmedLabel = label.trim();
              if (candidate.firstElementChild !== summary || !trimmedLabel || !trimmedAll.startsWith(trimmedLabel)) return '';
              return cleanText(trimmedAll.slice(trimmedLabel.length)).slice(0, MAX_MESSAGE_TEXT);
            }
            // Gemini collapses long user bubbles into a 4-line preview + expand chevron.
            // CSS-hidden lines can be dropped from innerText while textContent still holds
            // the complete authored prompt. Prefer textContent when no buttons live inside.
            const rawInner = typeof candidate.innerText === 'string' ? candidate.innerText : '';
            const rawText = typeof candidate.textContent === 'string' ? candidate.textContent : '';
            if (rawText && compact(rawText).length > compact(rawInner).length && !candidate.querySelector?.('button')) {
              return cleanText(rawText).slice(0, MAX_MESSAGE_TEXT);
            }
          }
          const value = role === 'assistant'
            ? serializeGeminiAssistantMarkdown(candidate, legacy)
            : cleanText(typeof candidate.innerText === 'string' ? candidate.innerText : candidate.textContent);
          if (value) return value.slice(0, MAX_MESSAGE_TEXT);
        }
      }
      // The provider's semantic message container is a safe fallback. Do not count its
      // edit/send controls, citation chips, or screen-reader speaker labels as authored text.
      if (role === 'assistant' && Array.from(node?.childNodes || []).some(child => child.nodeType === 1)) {
        return serializeGeminiAssistantMarkdown(node, legacy).slice(0, MAX_MESSAGE_TEXT);
      }
      const clone = node?.cloneNode?.(true);
      if (clone?.querySelectorAll) {
        const removeSelector = role === 'assistant'
          ? `button, ${HIDDEN_SPEAKER_LABEL_SELECTOR}, ${ASSISTANT_CITATION_NOISE_SELECTOR}`
          : 'button';
        for (const control of safeQueryAll(clone, removeSelector)) control.remove?.();
      }
      const source = clone || node;
      const rawFallback = typeof source?.innerText === 'string' ? source.innerText : source?.textContent;
      const stripped = role === 'assistant' ? stripAssistantHiddenPrefix(node, rawFallback) : rawFallback;
      return cleanText(stripped).slice(0, MAX_MESSAGE_TEXT);
    }, '');
    const assistantTaskBodyText = (node, legacy = false) => safe(() => {
      for (const body of safeRuleQueryAll(node, 'taskResultBody')) {
        if (!body || hasForbiddenErrorAncestor(body)) continue;
        const value = serializeGeminiAssistantMarkdown(body, legacy);
        if (value) return value.slice(0, MAX_MESSAGE_TEXT);
      }
      return '';
    }, '');
    let geminiTurnTextCache = new WeakMap();
    const invalidateGeminiTurnTarget = target => {
      if (!target) return;
      let cur = target.nodeType === 1 ? target : target.parentElement;
      while (cur) {
        // O(1) WeakMap delete: only turn nodes are ever inserted into geminiTurnTextCache.
        geminiTurnTextCache.delete(cur);
        cur = cur.parentElement;
      }
    };
    let geminiFiberMessageListener = null;
    let geminiTurnTextObserver = typeof MutationObserver === 'function' && document?.documentElement
      ? (() => {
          try {
            const obs = new MutationObserver(records => {
              for (const rec of records) {
                invalidateGeminiTurnTarget(rec.target);
                if (rec.removedNodes) {
                  for (const removed of rec.removedNodes) invalidateGeminiTurnTarget(removed);
                }
              }
            });
            obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'style', 'class', 'aria-hidden', 'encoding', 'display'] });
            return obs;
          } catch {
            return null;
          }
        })()
      : null;
    const disposeGeminiDom = () => {
      if (geminiTurnTextObserver) {
        try { geminiTurnTextObserver.disconnect(); } catch { /* ignore detached teardown */ }
        geminiTurnTextObserver = null;
      }
      if (geminiFiberMessageListener) {
        try { window.removeEventListener('message', geminiFiberMessageListener); } catch { /* ignore detached teardown */ }
        geminiFiberMessageListener = null;
      }
      geminiTurnTextCache = new WeakMap();
      resetGeminiEpochCaches();
      disposeDomEpochObserver();
    };
    const drainGeminiTurnMutations = () => {
      if (!geminiTurnTextObserver) return;
      const pending = geminiTurnTextObserver.takeRecords();
      for (const rec of pending) {
        invalidateGeminiTurnTarget(rec.target);
        if (rec.removedNodes) {
          for (const removed of rec.removedNodes) invalidateGeminiTurnTarget(removed);
        }
      }
    };
    const computeMessageText = (node, legacy = false) => {
      if (roleOf(node) === 'user') return textIn(node, USER_TEXT);
      const arena = geminiArenaState();
      if (arena?.active && arena.path === 'split-cards' && arena.container === node) return '';
      const taskBody = assistantTaskBodyText(node, legacy);
      return taskBody || textIn(node, ASSISTANT_TEXT, legacy);
    };
    const messageText = node => {
      if (!node || !geminiTurnTextObserver || node.isConnected === false) return computeMessageText(node);
      drainGeminiTurnMutations();
      if (geminiTurnTextCache.has(node)) return geminiTurnTextCache.get(node);
      const value = computeMessageText(node);
      if (typeof value === 'string' && value.length > 0) geminiTurnTextCache.set(node, value);
      return value;
    };
    // Gemini may render a long Quill prompt with different DOM text forms.
    // Record only bounded lengths and relative match positions, never either
    // form's content. This is diagnostic, not a second authority for Send.
    const nativeUserTextShape = node => safe(() => {
      if (roleOf(node) !== 'user') return null;
      const source = USER_TEXT.split(', ').map(selector => node?.querySelector?.(selector))
        .find(candidate => candidate &&
          (typeof candidate.innerText === 'string' || typeof candidate.textContent === 'string'));
      if (!source) return null;
      const inner = compact(typeof source.innerText === 'string' ? source.innerText : '');
      const text = compact(typeof source.textContent === 'string' ? source.textContent : '');
      let prefix = 0, suffix = 0;
      while (prefix < Math.min(inner.length, text.length) && inner[prefix] === text[prefix]) prefix++;
      while (suffix < Math.min(inner.length - prefix, text.length - prefix) &&
        inner[inner.length - 1 - suffix] === text[text.length - 1 - suffix]) suffix++;
      return { innerLength: inner.length, textLength: text.length,
        sourcePrefix: prefix, sourceSuffix: suffix, sourceDifferent: inner !== text };
    }, null);
    const lastGeminiTurnNode = () => safe(() => {
      const combined = [
        ...safeQueryAll(document, TURN_SELECTOR),
        ...safeRuleQueryAll(document, 'taskContainer').filter(node => !insideStandardTurn(node))
      ];
      for (let i = combined.length - 1; i >= 0; i--) {
        const node = combined[i];
        if (roleOf(node) && !insideStandardTurn(node)) return node;
      }
      return null;
    }, null);
    const currentTurns = () => {
      const epoch = currentDomEpoch();
      if (domEpochObserver && geminiTurnsCacheEpoch === epoch && geminiTurnsCache !== null) {
        return geminiTurnsCache.slice();
      }
      const result = turnNodes().map((node, index) => {
        const id = ensureTurnId(node, index);
        return { node, nodes: [node], id, role: roleOf(node) };
      });
      if (domEpochObserver) {
        // Drain our own ensureTurnId attribute stamps so subsequent reads in this tick hit cache.
        const settledEpoch = currentDomEpoch();
        geminiTurnsCache = result;
        geminiTurnsCacheEpoch = settledEpoch;
        if (geminiTurnNodesCache !== null && geminiTurnNodesCacheEpoch === epoch) {
          geminiTurnNodesCacheEpoch = settledEpoch;
        }
      }
      return result.slice();
    };
    const turnIdOf = node => safe(() => {
      if (!roleOf(node)) return null;
      const stamped = String(node?.getAttribute?.('data-turn-key') || '').trim();
      if (stamped) return stamped.slice(0, 200);
      const index = turnNodes().indexOf(node);
      return ensureTurnId(node, index < 0 ? 0 : index);
    }, null);
    const messageIdOf = node => safe(() => {
      if (!roleOf(node)) return null;
      turnIdOf(node);
      return messageIdFor(node);
    }, null);
    const messagesIn = (turn, index = 0, seen = new Set()) => safe(() => {
      if (!turn?.node || !['user', 'assistant'].includes(turn.role)) return [];
      const id = messageIdOf(turn.node);
      if (!id || seen.has(id)) return [];
      seen.add(id);
      return [{ id, role: turn.role, text: messageText(turn.node), turnId: turn.id, node: turn.node, interrupted: false, index }];
    }, []);
    const messages = () => {
      const epoch = currentDomEpoch();
      if (domEpochObserver && geminiMessagesCacheEpoch === epoch && geminiMessagesCache !== null) {
        return geminiMessagesCache.slice();
      }
      const seen = new Set();
      const turnsList = currentTurns();
      const turnsEpoch = currentDomEpoch();
      const result = turnsList.flatMap((turn, index) => messagesIn(turn, index, seen));
      if (domEpochObserver) {
        // Drain our own messageIdFor attribute stamps so subsequent reads in this tick hit cache.
        const settledEpoch = currentDomEpoch();
        geminiMessagesCache = result;
        geminiMessagesCacheEpoch = settledEpoch;
        if (geminiTurnsCache !== null && geminiTurnsCacheEpoch === turnsEpoch) {
          geminiTurnsCacheEpoch = settledEpoch;
        }
        if (geminiTurnNodesCache !== null && (geminiTurnNodesCacheEpoch === epoch || geminiTurnNodesCacheEpoch === turnsEpoch)) {
          geminiTurnNodesCacheEpoch = settledEpoch;
        }
      }
      return result.slice();
    };
    const latestAssistant = () => [...turnNodes()].reverse().find(node => roleOf(node) === 'assistant') || null;
    const ARENA_PREFERENCE_HINT_RE = /hữu ích hơn|more helpful|prefer this|better response|chọn câu trả lời|lựa chọn\s*[ab12]|response\s*[ab12]|option\s*[ab12]|prefer response|use this response|choose this|select this response|pick this response|prefer option/i;
    const ARENA_TOOLBAR_EXCLUDE_RE = /^(?:copy|copy code|copy link|sao chép|sao chép mã|share|chia sẻ|edit|chỉnh sửa|good response|bad response|phản hồi tốt|phản hồi không tốt|like|dislike|thích|không thích|more|thêm|listen|nghe|redo|thử lại|try again|regenerate|tạo lại|export|xuất|download|tải xuống|modify|sửa đổi|close|đóng|cancel|hủy|send|gửi|stop|dừng|delete|remove|discard|xóa|thinking|canvas|draft|drafts|show drafts|xem bản nháp|run|chạy|show more|show less|expand|collapse|open|mở|report|báo cáo)$/i;
    const ARENA_BUTTON_TEXT = btn => cleanText(typeof btn?.innerText === 'string' ? btn.innerText : btn?.textContent).replace(/\s+/g, ' ').trim();
    const isArenaPreferenceButton = btn => {
      if (!btn || btn.isConnected === false || btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return false;
      const testId = String(btn.getAttribute?.('data-test-id') || '');
      if (/copy|share|thumb|like|dislike|more|edit|listen|speak|menu|feedback|delete|remove|discard|thinking|thought|canvas|draft|export|download|run|expand|collapse|open|retry|regen/i.test(testId)) return false;
      const label = ARENA_BUTTON_TEXT(btn);
      if (label.length < 4 || label.length > 140) return false;
      const aria = cleanText(btn.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (ARENA_TOOLBAR_EXCLUDE_RE.test(label) || (aria && ARENA_TOOLBAR_EXCLUDE_RE.test(aria))) return false;
      if (btn.closest?.('code-block, pre, code, .markdown, model-thoughts, thought-summary, [data-test-id="model-thoughts"], user-query, [data-test-id="user-query"], input-area-v2, input-area, rich-textarea, form')) return false;
      return visible(btn);
    };
    const arenaButtonHinted = btn => {
      const label = ARENA_BUTTON_TEXT(btn);
      const aria = cleanText(btn.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();
      return ARENA_PREFERENCE_HINT_RE.test(label) || (aria ? ARENA_PREFERENCE_HINT_RE.test(aria) : false);
    };
    const extractArenaCandidateText = subtree => safe(() => {
      const markdownBlocks = safeQueryAll(subtree, '.markdown')
        .filter((md, _, all) => !all.some(parent => parent !== md && isDescendantOf(md, parent)));
      if (markdownBlocks.length > 0) {
        const allCodeInsideMarkdown = [...safeQueryAll(subtree, 'code-block'), ...safeQueryAll(subtree, 'pre')]
          .every(cb => cb.closest?.('.markdown') || markdownBlocks.some(md => isDescendantOf(cb, md)));
        if (allCodeInsideMarkdown) {
          const joined = markdownBlocks.map(md => serializeGeminiAssistantMarkdown(md)).filter(Boolean).join('\n\n');
          if (joined) return joined.slice(0, MAX_MESSAGE_TEXT);
        }
      }
      for (const sel of ASSISTANT_TEXT.split(', ')) {
        const body = subtree.querySelector?.(sel);
        if (body) {
          const value = serializeGeminiAssistantMarkdown(body);
          if (value) return value.slice(0, MAX_MESSAGE_TEXT);
        }
      }
      if (Array.from(subtree?.childNodes || []).some(child => child.nodeType === 1)) {
        return serializeGeminiAssistantMarkdown(subtree).slice(0, MAX_MESSAGE_TEXT);
      }
      const clone = subtree.cloneNode?.(true);
      if (clone?.querySelectorAll) {
        for (const control of safeQueryAll(clone, `button, ${HIDDEN_SPEAKER_LABEL_SELECTOR}, ${ASSISTANT_CITATION_NOISE_SELECTOR}`)) {
          control.remove?.();
        }
      }
      const source = clone || subtree;
      const raw = typeof source?.innerText === 'string' ? source.innerText : source?.textContent;
      return cleanText(stripAssistantHiddenPrefix(subtree, raw)).slice(0, MAX_MESSAGE_TEXT);
    }, '');
    const buildArenaCandidate = (subtree, button, index) => ({
      index,
      node: subtree,
      button,
      buttonLabel: ARENA_BUTTON_TEXT(button),
      text: extractArenaCandidateText(subtree),
      codeBlocks: mcpCodeBlocksInScope(subtree)
    });
    const findArenaContainerForResponse = (resp, otherResp) => {
      let cur = resp;
      for (let depth = 0; depth < 3 && cur?.parentElement; depth++) {
        const parent = cur.parentElement;
        const tag = String(parent.tagName || '').toLowerCase();
        if (tag === 'main' || tag === 'body' || tag === 'html') break;
        if (isDescendantOf(otherResp, parent)) break;
        if (safeQueryAll(parent, 'user-query, [data-test-id="user-query"], input-area-v2, rich-textarea').length > 0) break;
        cur = parent;
      }
      return cur;
    };
    const pickArenaButtonPair = (buttonsA, buttonsB) => {
      if (!buttonsA.length || !buttonsB.length) return null;
      const hintedA = buttonsA.filter(arenaButtonHinted);
      const hintedB = buttonsB.filter(arenaButtonHinted);
      if (hintedA.length === 1 && hintedB.length === 1) return [hintedA[0], hintedB[0]];
      const hintedPairs = [];
      for (const a of hintedA) {
        const normA = ARENA_BUTTON_TEXT(a).toLowerCase();
        for (const b of hintedB) {
          if (ARENA_BUTTON_TEXT(b).toLowerCase() === normA) hintedPairs.push([a, b]);
        }
      }
      if (hintedPairs.length === 1) return hintedPairs[0];
      return null;
    };
    const geminiArenaState = () => safe(() => {
      const nodes = turnNodes();
      if (!nodes.length) return null;
      let lastUserIndex = -1;
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (roleOf(nodes[i]) === 'user') { lastUserIndex = i; break; }
      }
      const trailing = lastUserIndex >= 0 ? nodes.slice(lastUserIndex + 1) : nodes;
      const trailingAssistants = trailing.filter(node => roleOf(node) === 'assistant');
      // Path A: 2 trailing <model-response> nodes after the latest user turn.
      if (lastUserIndex >= 0 && trailingAssistants.length === 2) {
        const [respA, respB] = trailingAssistants;
        const cardA = findArenaContainerForResponse(respA, respB);
        const cardB = findArenaContainerForResponse(respB, respA);
        if (!isDescendantOf(cardA, cardB) && !isDescendantOf(cardB, cardA)) {
          const buttonsA = safeQueryAll(cardA, 'button').filter(isArenaPreferenceButton);
          const buttonsB = safeQueryAll(cardB, 'button').filter(isArenaPreferenceButton);
          const pair = pickArenaButtonPair(buttonsA, buttonsB);
          if (pair) {
            const turnKey = [turnIdOf(nodes[lastUserIndex]) || 'u', turnIdOf(respA) || 'a', turnIdOf(respB) || 'b'].join('|');
            return {
              active: true,
              path: 'two-responses',
              container: null,
              turnNodes: [respA, respB],
              turnKey,
              candidates: [
                buildArenaCandidate(respA, pair[0], 0),
                buildArenaCandidate(respB, pair[1], 1)
              ]
            };
          }
        }
      }
      // Path B: 1 latest assistant container with 2 side-by-side disjoint candidate cards.
      if (trailingAssistants.length === 1) {
        const container = trailingAssistants[0];
        if (!container?.querySelector?.('button')) return null;
        const ctaButtons = safeQueryAll(container, 'button').filter(isArenaPreferenceButton);
        if (ctaButtons.length < 2) return null;
        const pairs = [];
        for (let i = 0; i < ctaButtons.length; i++) {
          for (let j = i + 1; j < ctaButtons.length; j++) {
            const btnA = ctaButtons[i];
            const btnB = ctaButtons[j];
            if (!arenaButtonHinted(btnA) || !arenaButtonHinted(btnB)) continue;
            // Find the lowest common ancestor within container so direct children form disjoint sibling subtrees.
            let lca = null;
            let childA = btnA;
            for (let cur = btnA.parentElement; cur; cur = cur.parentElement) {
              if (isDescendantOf(btnB, cur)) { lca = cur; break; }
              childA = cur;
              if (cur === container) break;
            }
            if (!lca || (lca !== container && !isDescendantOf(lca, container))) continue;
            let childB = btnB;
            while (childB && childB.parentElement && childB.parentElement !== lca) childB = childB.parentElement;
            if (!childA || !childB || childA === childB || childA.parentElement !== lca || childB.parentElement !== lca) continue;
            if (isDescendantOf(childA, childB) || isDescendantOf(childB, childA)) continue;
            const hasBodyA = Boolean(childA.querySelector?.(ASSISTANT_TEXT));
            const hasBodyB = Boolean(childB.querySelector?.(ASSISTANT_TEXT));
            if (!hasBodyA || !hasBodyB) continue;
            pairs.push({ subA: childA, btnA, subB: childB, btnB });
          }
        }
        const chosen = pairs.length === 1 ? pairs[0] : null;
        if (chosen) {
          const turnKey = `${turnIdOf(container) || 'arena'}:split`;
          return {
            active: true,
            path: 'split-cards',
            container,
            turnNodes: [container],
            turnKey,
            candidates: [
              buildArenaCandidate(chosen.subA, chosen.btnA, 0),
              buildArenaCandidate(chosen.subB, chosen.btnB, 1)
            ]
          };
        }
      }
      return null;
    }, null);
    const sanitizedAlertBannerText = node => safe(() => {
      if (!node || !visible(node) || node.isConnected === false || hasForbiddenErrorAncestor(node)) return '';
      if (safeQueryAll(node, 'user-query, [data-test-id="user-query"]').length > 0 ||
          safeQueryAll(node, 'user-query').length > 0) return '';
      const forbiddenChildren = [
        ...safeQueryAll(node, 'code-block'),
        ...safeQueryAll(node, 'pre'),
        ...safeQueryAll(node, 'code'),
        ...safeQueryAll(node, '.code-container'),
        ...safeQueryAll(node, '.markdown')
      ];
      let raw = '';
      if (forbiddenChildren.length > 0) {
        const clone = node.cloneNode?.(true);
        if (clone?.querySelectorAll) {
          for (const sel of ['code-block', 'pre', 'code', '.code-container', '.markdown', 'user-query', '[data-test-id="user-query"]']) {
            for (const item of safeQueryAll(clone, sel)) item.remove?.();
          }
        }
        const original = String(typeof node.innerText === 'string' ? node.innerText : node.textContent || '');
        const cloned = String(clone ? (typeof clone.innerText === 'string' ? clone.innerText : clone.textContent || '') : original);
        raw = cloned;
        if (cloned === original) {
          for (const child of forbiddenChildren) {
            const snippet = String(typeof child.innerText === 'string' ? child.innerText : child.textContent || '');
            if (snippet) raw = raw.split(snippet).join(' ');
          }
        }
      } else {
        raw = String(typeof node.innerText === 'string' ? node.innerText : node.textContent || '');
      }
      const normalized = cleanText(raw).replace(/\s+/g, ' ').trim();
      return normalized.length >= 4 && normalized.length <= 500 ? normalized : '';
    }, '');
    const matchesQuotaPhrase = value => {
      const lower = String(value || '').normalize('NFKC').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
      if (!lower) return false;
      return activeRuleList('quotaErrorPhrases').some(phrase => {
        const needle = String(phrase || '').normalize('NFKC').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
        return Boolean(needle && lower.includes(needle));
      });
    };
    const matchesUnfulfilledPhrase = value => {
      const lower = String(value || '').normalize('NFKC').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
      if (!lower) return false;
      return activeRuleList('unfulfilledErrorPhrases').some(phrase => {
        const needle = String(phrase || '').normalize('NFKC').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
        return Boolean(needle && lower === needle);
      });
    };
    const ownerTurnForErrorNode = node => {
      for (let cur = node; cur; cur = cur.parentElement) {
        if (roleOf(cur) === 'assistant') return turnIdOf(cur);
      }
      return currentTurns().at(-1)?.id ?? null;
    };
    const geminiErrors = () => safe(() => {
      const out = [];
      const seenTexts = new Set();
      const containers = safeRuleQueryAll(document, 'errorContainers');
      for (const node of containers) {
        const textValue = sanitizedAlertBannerText(node);
        if (!textValue || seenTexts.has(textValue)) continue;
        if (matchesQuotaPhrase(textValue)) {
          seenTexts.add(textValue);
          out.push({
            text: textValue,
            node,
            turnId: ownerTurnForErrorNode(node),
            reason: 'gemini_quota_exhausted',
            code: 'gemini_quota_exhausted',
            recoverable: false,
            blocking: true
          });
        }
      }
      return out;
    }, []);
    const GEMINI_HIGH_DEMAND_RE = /is in high demand right now|another model was used for this response|didn['’]t count toward your limit|đang có nhu cầu cao|mô hình khác đã được sử dụng|đã dùng một mô hình khác/i;
    const GEMINI_FALLBACK_BANNER_SELECTOR =
      '[role="status"], [role="alert"], [role="note"], [aria-live], mat-snack-bar-container, simple-snack-bar, ' +
      '[data-test-id*="banner" i], [data-test-id*="notice" i], [data-test-id*="warning" i], [data-test-id*="fallback" i], [data-test-id*="demand" i], [data-test-id*="info" i], ' +
      '[class*="banner" i], [class*="notice" i], [class*="fallback" i], [class*="warning" i], [class*="demand" i], [class*="disclaimer" i], ' +
      'model-response > div, model-response > section, model-response > p, model-response > span, model-response footer';
    const geminiHighDemandFallback = () => safe(() => {
      const latest = latestAssistant();
      const latestTurnId = latest ? turnIdOf(latest) : null;
      const seen = new Set();
      const candidates = [
        ...safeRuleQueryAll(document, 'errorContainers'),
        ...safeQueryAll(document, GEMINI_FALLBACK_BANNER_SELECTOR)
      ];
      for (let i = candidates.length - 1; i >= 0; i--) {
        const node = candidates[i];
        if (!node || seen.has(node) || node.isConnected === false) continue;
        seen.add(node);
        // Check raw text before layout visibility so idle scans trigger zero reflows.
        const raw = cleanText(node.textContent || '').replace(/\s+/g, ' ').trim();
        if (raw.length < 10 || raw.length > 600 || !GEMINI_HIGH_DEMAND_RE.test(raw)) continue;
        if (hasForbiddenErrorAncestor(node) || node.closest?.('message-content, .model-response-text')) continue;
        if (node.querySelector?.('user-query, [data-test-id="user-query"], message-content, .markdown, code-block, pre, code')) continue;
        // Ignore stale banners scoped inside an older historical assistant turn.
        let enclosingAssistant = null;
        for (let cur = node; cur; cur = cur.parentElement) {
          if (roleOf(cur) === 'assistant') { enclosingAssistant = cur; break; }
        }
        if (enclosingAssistant && latest && enclosingAssistant !== latest) continue;
        if (!visible(node)) continue;
        return {
          active: true,
          text: raw.slice(0, 300),
          turnId: enclosingAssistant ? turnIdOf(enclosingAssistant) : latestTurnId
        };
      }
      return null;
    }, null);
    // Gemini can persist the user turn and show a completed *error response*
    // instead of performing the task. This is diagnostic evidence only: it
    // never authorizes a Send receipt, worker binding, retry or MCP tool call.
    // Keep the classifier narrowly confined to an entire native assistant
    // message (or scoped provider quota banner), not a substring of a user's
    // prompt or quoted model content.
    const nativeResponseFailure = () => safe(() => {
      const quotaError = geminiErrors().find(err => err.reason === 'gemini_quota_exhausted');
      if (quotaError) {
        const assistantNode = latestAssistant();
        return {
          code: 'gemini_quota_exhausted',
          reason: 'gemini_quota_exhausted',
          messageId: assistantNode ? messageIdOf(assistantNode) : null,
          conversationId: conversationFromPath(location.pathname)
        };
      }
      const node = latestAssistant();
      if (!node || generating()) return null;
      const value = messageText(node);
      const code = value === 'I encountered an error doing what you asked. Could you try again?'
        ? 'gemini_native_request_error'
        : (value === "I'm having a hard time fulfilling your request. Can I help you with something else instead?" || matchesUnfulfilledPhrase(value))
          ? 'gemini_native_request_unfulfilled' : null;
      return code ? { code, reason: code, messageId: messageIdOf(node), conversationId: conversationFromPath(location.pathname) } : null;
    }, null);
    // The inline editor is also a rich-textarea. It is not the chat composer.
    const INLINE_EDIT_SELECTOR = 'user-query .edit-container, [data-test-id="user-query"] .edit-container';
    const inlineEditOpen = () => safeQueryAll(document, INLINE_EDIT_SELECTOR).some(node =>
      node.isConnected && !node.closest('[hidden], [aria-hidden="true"], [inert]'));
    const composer = () => safe(() => {
      const epoch = currentDomEpoch();
      if (domEpochObserver && geminiComposerCacheEpoch === epoch) {
        if (!geminiComposerCache || geminiComposerCache.isConnected) return geminiComposerCache;
      }
      const found = safeQueryAll(document, COMPOSER_SELECTOR).find(node =>
        !node.closest('user-query, [data-test-id="user-query"], .edit-container, .edit-rich-textarea, .ql-clipboard')) || null;
      if (domEpochObserver) {
        geminiComposerCache = found;
        geminiComposerCacheEpoch = epoch;
      }
      return found;
    }, null);
    const composerAuthoredText = () => safe(() => {
      const text = cleanText(composer()?.innerText ?? composer()?.textContent);
      return /^[\u200b\ufeff]+$/.test(text) ? '' : text;
    }, '');
    const composerVisible = () => visible(composer());
    const composerWritable = () => {
      const box = composer();
      return Boolean(box && !inlineEditOpen() && box.getAttribute?.('aria-disabled') !== 'true' && box.getAttribute?.('contenteditable') !== 'false' && composerVisible());
    };
    const SEND_PRIORITY_SELECTORS = [
      'button[aria-label="Gửi tin nhắn"]',
      'button[aria-label="Send message"]',
      'button[aria-label="Gửi"]',
      'button.send-button',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Gửi" i]',
      'button[aria-label*="Enviar" i]',
      '.send-button-container button:not([disabled])'
    ];
    // Avoid ASCII \b around accented Vietnamese tokens (e.g. "Sử dụng micrô", "Mở rộng").
    const NON_SEND_CONTROL_RE = /(?:micr[ôo]|microphone|\bmic\b|voice|dictat|speech|\blive\b|feedback|phản hồi|thoại|ghi âm|giọng nói|mở rộng|thu gọn|expand|collapse|công cụ|tải lên|đính kèm|attach|upload|\bstop\b|dừng)/i;
    const EXPLICIT_SEND_LABEL_RE = /(?:^|[\s,.:;(-])(?:send|gửi|enviar)(?:$|[\s,.:;)-])/i;
    const NON_SEND_ICON_RE = /^(?:mic|mic_none|keyboard_voice|graphic_eq|stop|stop_circle|open_in_full|close_fullscreen|add|tune|attach_file|upload|image|photo|more_vert|expand_more|expand_less)$/i;
    const SEND_ICON_RE = /^(?:send|arrow_upward|north|navigation)$/i;
    const buttonIconName = button => safe(() => {
      const icon = button?.querySelector?.('mat-icon, [fonticon], [data-mat-icon-name]');
      return cleanText(icon?.getAttribute?.('fonticon') || icon?.getAttribute?.('data-mat-icon-name') || '').toLowerCase();
    }, '');
    const isLikelySendControl = (button, stop, requirePositiveSignal = false) => {
      if (!button || button === stop || !visible(button)) return false;
      const aria = cleanText(button.getAttribute?.('aria-label') || '');
      const cls = String(button.className || '');
      const icon = buttonIconName(button);
      if (/\b(?:stop|speech-dictation-mic-button|mic-button)\b/i.test(cls)) return false;
      if (icon && NON_SEND_ICON_RE.test(icon)) return false;
      if (/feedback|phản hồi/i.test(aria)) return false;
      if (aria && NON_SEND_CONTROL_RE.test(aria) && !EXPLICIT_SEND_LABEL_RE.test(aria)) return false;
      if (requirePositiveSignal) {
        const hasSendClass = /\bsend-button\b/i.test(cls);
        const hasSendAria = Boolean(aria && EXPLICIT_SEND_LABEL_RE.test(aria));
        const hasSendIcon = Boolean(icon && SEND_ICON_RE.test(icon));
        if (!hasSendClass && !hasSendAria && !hasSendIcon) return false;
      }
      return true;
    };
    const describeSendControl = button => safe(() => {
      if (!button) return 'none';
      const cls = String(button.className || '');
      const aria = cleanText(button.getAttribute?.('aria-label') || '').toLowerCase();
      const icon = buttonIconName(button);
      const hasCls = /\bsend-button\b/i.test(cls) ? 'cls' : 'nocls';
      const ariaKind = aria === 'gửi tin nhắn' ? 'vi-full'
        : aria === 'gửi' ? 'vi-short'
        : aria === 'send message' ? 'en-full'
        : EXPLICIT_SEND_LABEL_RE.test(aria) ? 'send-aria'
        : aria ? 'other-aria' : 'no-aria';
      return `${hasCls}:${ariaKind}${icon ? ':' + icon.slice(0, 12) : ''}`;
    }, 'err');
    const composerHostForSend = () => safe(() => {
      const box = composer();
      return box?.closest?.('input-area-v2, input-area, [data-test-id="input-area"], form') || null;
    }, null);
    const stopButton = () => safe(() => safeQueryAll(document, STOP_SELECTOR).find(visible) || null, null);
    const sendButton = () => safe(() => {
      const stop = stopButton();
      const scope = composerHostForSend() || document;
      const lastFallbackIdx = SEND_PRIORITY_SELECTORS.length - 1;
      for (let i = 0; i < SEND_PRIORITY_SELECTORS.length; i++) {
        const selector = SEND_PRIORITY_SELECTORS[i];
        const strict = i === lastFallbackIdx;
        const match = safeQueryAll(scope, selector).find(button => isLikelySendControl(button, stop, strict));
        if (match) return match;
      }
      if (scope !== document) {
        for (let i = 0; i < SEND_PRIORITY_SELECTORS.length; i++) {
          const selector = SEND_PRIORITY_SELECTORS[i];
          const strict = i === lastFallbackIdx;
          const match = safeQueryAll(document, selector).find(button => isLikelySendControl(button, stop, strict));
          if (match) return match;
        }
      }
      return null;
    }, null);
    // Only a native attachment control scoped to this exact composer may be used.
    // Unknown Gemini layouts must fail closed; never use a page-global file picker.
    const attachmentHostInfo = () => safe(() => {
      const box = composer();
      const wrapper = box?.closest?.('input-area-v2, input-area, [data-test-id="input-area"], form') || null;
      if (!wrapper) return { host: null, reason: 'no-composer-host:no-wrapper' };
      const stop = stopButton();
      const sends = safeQueryAll(wrapper, SEND_SELECTOR).filter(button => visible(button) && button !== stop);
      return sends.length === 1
        ? { host: wrapper, reason: null }
        : { host: null, reason: `no-composer-host:send=${sends.length}` };
    }, { host: null, reason: 'no-composer-host:no-wrapper' });
    const attachmentHost = () => attachmentHostInfo().host;
    // Dedicated layout visibility for attachment chips: read-only Angular Material
    // chips (<mat-basic-chip>) set aria-disabled="true" in sent user turns, while
    // display:contents hosts report 0 client rects even with visible children.
    const tileLayoutVisible = (node, allowContents = true) => safe(() => {
      if (!node || node.closest?.('[hidden], [aria-hidden="true"], [inert]')) return false;
      const view = node.ownerDocument?.defaultView || (typeof globalThis !== 'undefined' ? globalThis : null);
      const style = typeof view?.getComputedStyle === 'function' ? view.getComputedStyle(node) : null;
      if (style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse') return false;
      if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) {
        return allowContents && (style?.display === 'contents' || node.style?.display === 'contents') &&
          safeQueryAll(node, '*').some(child => tileLayoutVisible(child, false));
      }
      return true;
    }, false);
    const tileVisible = node => tileLayoutVisible(node, true);
    const attachmentSelector = 'file-preview, uploader-file-preview, user-query-file-preview, [data-test-id="file-preview"], [data-test-id="attachment-chip"], [data-test-id="uploaded-file"]';
    const attachmentTiles = root => {
      const primary = safeQueryAll(root, attachmentSelector).filter(node => tileVisible(node) &&
        !safeQueryAll(node, attachmentSelector).some(tileVisible));
      if (primary.length) return primary;
      return safeQueryAll(root, 'gem-attachment').filter(node => tileVisible(node) &&
        !safeQueryAll(node, 'gem-attachment').some(tileVisible));
    };
    const tileDescribedTexts = tile => {
      const texts = [];
      const doc = tile?.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!doc || typeof doc.getElementById !== 'function') return texts;
      const seen = new Set();
      for (const node of [tile, ...safeQueryAll(tile, '[aria-describedby]')]) {
        if (!node || node.closest?.('[hidden], [aria-hidden="true"], [inert]')) continue;
        const raw = String(node.getAttribute?.('aria-describedby') || '').trim();
        if (!raw) continue;
        for (const id of raw.split(/\s+/)) {
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const desc = safe(() => doc.getElementById(id), null);
          if (!desc) continue;
          if (!tile.contains?.(desc) && desc.closest?.(
            'user-query, [data-test-id="user-query"], model-response, [data-test-id="model-response"], message-content, code-block, pre, code, .markdown, .query-text'
          )) continue;
          const value = cleanText(desc.textContent);
          if (value) texts.push(value);
        }
      }
      return texts;
    };
    const tileHasName = (tile, name) => {
      if (!tile || typeof name !== 'string' || !name) return false;
      const extMatch = /^(.+)\.([A-Za-z0-9]{1,8})$/.exec(name);
      const stem = extMatch ? extMatch[1] : null;
      const extUpper = extMatch ? extMatch[2].toUpperCase() : null;
      const extDotLower = extUpper ? `.${extUpper.toLowerCase()}` : null;
      const stripWraps = value => String(value || '').replace(/^["'“”‘’«»「」『』()[\]]+|["'“”‘’«»「」『』()[\]]+$/g, '').trim();
      const sameFileName = value => {
        const cleaned = stripWraps(value);
        if (cleaned === name) return true;
        if (!stem || !extDotLower || cleaned.length !== name.length) return false;
        return cleaned.startsWith(stem) && cleaned.slice(stem.length).toLowerCase() === extDotLower;
      };
      const isByteSize = token => /^\d+(?:[.,]\d+)?\s*[KMGT]?i?B$/i.test(token);
      const isEllipsisFor = (value, requireExt) => {
        const cleaned = stripWraps(value);
        const markers = cleaned.match(/\.\.\.|\u2026/g);
        if (!markers || markers.length !== 1) return false;
        const ell = /^(.{6,})(?:\.\.\.|\u2026)(.{6,})$/.exec(cleaned);
        if (!ell || !stem || !extDotLower) return false;
        const [, prefix, suffix] = ell;
        if (suffix.toLowerCase().endsWith(extDotLower)) {
          const suffixStem = suffix.slice(0, suffix.length - extDotLower.length);
          return suffixStem.length >= 6 && prefix.length + suffixStem.length < stem.length &&
            stem.startsWith(prefix) && stem.endsWith(suffixStem);
        }
        return !requireExt && prefix.length + suffix.length < stem.length &&
          stem.startsWith(prefix) && stem.endsWith(suffix);
      };
      const escRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const extCi = extUpper
        ? [...extUpper].map(ch => /[A-Za-z]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : escRegex(ch)).join('')
        : '';
      const boundedNameRe = stem && extCi
        ? new RegExp(`(?<![A-Za-z0-9._-])${escRegex(stem)}\\.${extCi}(?![A-Za-z0-9._-])`, 'g')
        : new RegExp(`(?<![A-Za-z0-9._-])${escRegex(name)}(?![A-Za-z0-9._-])`, 'g');
      const fileTokenRe = /^[^\s/\\:"'“”‘’«»「」『』()[\]<>|]+\.[A-Za-z][A-Za-z0-9]{0,7}$/;
      const asciiIdRe = /^[A-Za-z0-9][A-Za-z0-9._-]{5,}$/;
      const inspectText = (raw, allowStemMatch) => {
        const cleaned = cleanText(raw);
        if (!cleaned) return { matched: false, matchedStem: false, contradicted: false };
        if (sameFileName(cleaned)) return { matched: true, matchedStem: false, contradicted: false };
        const unwrapped = stripWraps(cleaned);
        if (allowStemMatch && stem && unwrapped === stem) return { matched: false, matchedStem: true, contradicted: false };
        boundedNameRe.lastIndex = 0;
        const hasBoundedName = boundedNameRe.test(cleaned);
        const remainder = hasBoundedName ? cleaned.replace(boundedNameRe, ' ') : cleaned;
        const tokens = remainder.split(/[\s,;|·•:"'“”‘’«»「」『』()[\]<>]+/).filter(Boolean);
        let contradicted = false;
        for (const tok of tokens) {
          if (isByteSize(tok) || sameFileName(tok) || isEllipsisFor(tok, true) || (stem && tok === stem)) continue;
          if (/\.\.\.|\u2026/.test(tok)) {
            if (isEllipsisFor(tok, false)) continue;
            if (fileTokenRe.test(tok.replace(/\.\.\.|\u2026/g, 'x'))) contradicted = true;
            continue;
          }
          if (fileTokenRe.test(tok)) { contradicted = true; continue; }
        }
        if (!contradicted && !hasBoundedName && allowStemMatch && stem && tokens.length === 1 &&
            asciiIdRe.test(unwrapped) && /[-_.]|\d/.test(unwrapped) && !isByteSize(unwrapped) &&
            !isEllipsisFor(unwrapped, false)) {
          contradicted = true;
        }
        return { matched: hasBoundedName && !contradicted, matchedStem: false, contradicted };
      };
      const nodes = [tile, ...safeQueryAll(tile, '*')];
      let exactMatch = false;
      let describedExactStem = false;
      for (const node of nodes) {
        if (!tileVisible(node)) continue;
        const dfn = cleanText(node.getAttribute?.('data-file-name'));
        if (dfn) {
          if (!sameFileName(dfn)) return false;
          exactMatch = true;
        }
        for (const attr of ['title', 'aria-label']) {
          const val = node.getAttribute?.(attr);
          if (!val) continue;
          const res = inspectText(val, false);
          if (res.contradicted) return false;
          if (res.matched) exactMatch = true;
        }
        if (!node.children?.length) {
          const leaf = cleanText(node.textContent);
          if (leaf && sameFileName(leaf)) exactMatch = true;
        }
      }
      for (const value of tileDescribedTexts(tile)) {
        const res = inspectText(value, true);
        if (res.contradicted) return false;
        if (res.matched) exactMatch = true;
        if (res.matchedStem) describedExactStem = true;
      }
      if (exactMatch) return true;
      if (!stem || !extUpper || !extDotLower) return false;
      const visibleLeaves = nodes
        .filter(node => tileVisible(node) && !node.children?.length)
        .map(node => cleanText(node.textContent))
        .filter(Boolean);
      const hasExtBadge = visibleLeaves.some(label => label.toUpperCase() === extUpper);
      if (describedExactStem && hasExtBadge) return true;
      for (const label of visibleLeaves) {
        if (hasExtBadge && stripWraps(label) === stem) return true;
        if (isEllipsisFor(label, !hasExtBadge)) return true;
      }
      return false;
    };
    const attachmentBusy = host => Boolean(host && safeQueryAll(host, '[aria-busy="true"], [role="progressbar"], mat-progress-spinner, mat-progress-bar').some(visible));
    const hasComposerAttachments = () => {
      const host = attachmentHost();
      return Boolean(host && (attachmentTiles(host).length || attachmentBusy(host) ||
        safeQueryAll(host, 'input[type="file"]').some(input => input.files?.length)));
    };
    const composerAttachmentNames = () => attachmentTiles(attachmentHost()).map(tile =>
      tile.getAttribute?.('data-file-name') || tile.getAttribute?.('title') || cleanText(tile.textContent));
    const matchesUserAttachments = (node, names) => {
      if (roleOf(node) !== 'user' || !Array.isArray(names)) return false;
      const tiles = attachmentTiles(node);
      return tiles.length === names.length && names.every((name, index) => tileHasName(tiles[index], name));
    };
    // A filename is only presentation evidence. Pin the actual native attachment
    // nodes observed by the fresh Send receipt; never adopt a replacement tile
    // just because it has the same label.
    const captureUserAttachments = (node, names) => {
      if (!node?.isConnected || !matchesUserAttachments(node, names)) return null;
      return { names: [...names], tiles: attachmentTiles(node) };
    };
    const matchesUserAttachmentReceipt = (node, receipt) => {
      if (!receipt || !node?.isConnected || !matchesUserAttachments(node, receipt.names)) return false;
      const tiles = attachmentTiles(node);
      return tiles.length === receipt.tiles.length && tiles.every((tile, index) =>
        tile.isConnected && tile === receipt.tiles[index]);
    };
    let geminiUploadFailureWhy = null;
    const failGeminiUpload = reason => { geminiUploadFailureWhy = reason; return false; };
    const makeFileTransfer = file => {
      const transfer = new DataTransfer();
      transfer.items.add(file);
      return transfer;
    };
    const buildTransferEvent = (Ctor, type, prop, transfer) => {
      if (typeof Ctor !== 'function') return null;
      try {
        const init = { bubbles: true, cancelable: true };
        init[prop] = transfer;
        const ev = new Ctor(type, init);
        if (!ev[prop]?.files?.length) {
          try { Object.defineProperty(ev, prop, { value: transfer }); } catch { /* ignore */ }
        }
        return ev[prop]?.files?.length ? ev : null;
      } catch { return null; }
    };
    const uploadImages = async (images, stillCurrent = () => true, draft = null, files = [], timeoutMs = 20_000) => {
      geminiUploadFailureWhy = null;
      if (!images?.length && !files.length) {
        if (hasComposerAttachments()) return failGeminiUpload('unexpected-existing-attachments');
        return stillCurrent() ? true : failGeminiUpload('stale-caller');
      }
      // The first supported transport is one immutable UTF-8 text document.
      // No silent omission of images, additional files or an existing draft attachment.
      if (images?.length || files.length !== 1) return failGeminiUpload('unsupported-attachment-count');
      if (!stillCurrent()) return failGeminiUpload('stale-caller');
      if (hasComposerAttachments()) return failGeminiUpload('existing-attachments');
      if (!draft?.current()) return failGeminiUpload('draft-not-current');
      const file = files[0];
      if (file.type !== 'text/plain' || !/\.txt$/i.test(file.name) || !file.size || file.size > 12 * 1024 * 1024)
        return failGeminiUpload('invalid-txt-file');
      let host = attachmentHost();
      if (!host && composer() && typeof awaitNative === 'function') {
        host = await awaitNative(attachmentHost, () => stillCurrent() && Boolean(draft?.current()), Math.min(timeoutMs, 1500));
      }
      const box = composer();
      if (!host || !box) {
        if (!stillCurrent()) return failGeminiUpload('stale-caller');
        if (!draft?.current()) return failGeminiUpload('draft-not-current');
        return failGeminiUpload(!host ? attachmentHostInfo().reason : 'no-composer-box');
      }
      if (typeof DataTransfer !== 'function') return failGeminiUpload('no-data-transfer');
      const candidates = safeQueryAll(host, 'input[type="file"]').filter(input => !input.disabled &&
        (!input.accept || input.accept.split(',').some(value => ['.txt', 'text/plain', 'text/*', '*/*'].includes(value.trim().toLowerCase()))));
      const text = composerAuthoredText();
      const current = () => stillCurrent() && attachmentHost() === host && composer() === box && composerAuthoredText() === text;
      const readyTile = () => {
        const tiles = attachmentTiles(host);
        return tiles.length === 1 && tileHasName(tiles[0], file.name) && !attachmentBusy(host) && sendButtonEnabled(sendButton()) ? tiles[0] : null;
      };
      const tileTimeoutTag = method => {
        const tiles = attachmentTiles(host);
        const nameOk = tiles.length === 1 && tileHasName(tiles[0], file.name) ? 1 : 0;
        return `tile-timeout:${method}:t=${tiles.length}:nm=${nameOk}:b=${attachmentBusy(host) ? 1 : 0}:s=${sendButtonEnabled(sendButton()) ? 1 : 0}`;
      };
      const finishWithTile = tile => {
        draft.attachments([tile], [file.name]);
        return draft.current() ? true : failGeminiUpload('draft-stale-after-upload');
      };
      if (candidates.length === 1) {
        const input = candidates[0];
        try {
          const transfer = makeFileTransfer(file);
          input.files = transfer.files;
          if (input.files?.length !== 1 || input.files[0].name !== file.name || input.files[0].size !== file.size)
            return failGeminiUpload('input-files-mismatch');
          input.dispatchEvent(new Event('change', { bubbles: true }));
        } catch { return failGeminiUpload('input-assign-failed'); }
        const tile = await awaitNative(readyTile, current, timeoutMs);
        if (!tile || !current()) {
          // Reset only our own rejected input selection if no native tile mounted,
          // leaving the composer clean for callers that support automatic fallback.
          if (!attachmentTiles(host).length && input.files?.length === 1 && input.files[0]?.name === file.name) {
            try { input.value = ''; } catch { /* ignore */ }
            try {
              if (input.files?.length) {
                const empty = new DataTransfer();
                input.files = empty.files;
              }
            } catch { /* ignore */ }
          }
          return failGeminiUpload(!current() ? 'draft-changed:input' : tileTimeoutTag('input'));
        }
        return finishWithTile(tile);
      }
      // Live Gemini may mount zero or multiple compatible file inputs. Never
      // select an ambiguous input; use the existing composer-scoped transfer
      // and require the same exact attachment tile proof before Send.
      // Try composer-scoped file paste FIRST (synchronous preventDefault gate), then
      // composer-scoped drop LAST (final fallback — zero subsequent transfer can race
      // or trigger a duplicate upload). Both require exact native tile + filename proof.
      const startedAt = Date.now();
      const remainingMs = () => Math.max(0, timeoutMs - (Date.now() - startedAt));
      const activeNow = () => attachmentTiles(host).length > 0 || attachmentBusy(host);
      const dropZone = safe(() => host.querySelector('[xapfileselectordropzone], [xap-file-selector-dropzone], uploader, .text-input-field'), null) || host;
      const explicitZone = dropZone !== host;
      let pasteAttempted = false;
      if (!hasComposerAttachments() && typeof ClipboardEvent === 'function' && remainingMs() > 0) {
        let pastePrevented = false;
        try {
          const transfer = makeFileTransfer(file);
          const pasteEv = buildTransferEvent(ClipboardEvent, 'paste', 'clipboardData', transfer);
          if (pasteEv) {
            box.dispatchEvent(pasteEv);
            pastePrevented = Boolean(pasteEv.defaultPrevented);
          }
        } catch { pastePrevented = false; }
        if (composerAuthoredText() !== text) return failGeminiUpload('paste-mutated-text');
        if (!current()) return failGeminiUpload('draft-changed:paste');
        await Promise.resolve();
        if (composerAuthoredText() !== text) return failGeminiUpload('paste-mutated-text');
        if (!current()) return failGeminiUpload('draft-changed:paste');
        if (pastePrevented || activeNow()) {
          pasteAttempted = true;
          const tile = await awaitNative(readyTile, current, remainingMs());
          if (tile && current()) return finishWithTile(tile);
          if (!current()) return failGeminiUpload('draft-changed:paste');
          return failGeminiUpload(tileTimeoutTag('paste'));
        }
      }
      let dropAttempted = false;
      if (!hasComposerAttachments() && typeof DragEvent === 'function' && remainingMs() > 0) {
        let dropPrevented = false;
        let overPrevented = false;
        let dragDispatched = false;
        const leaveDropZone = () => {
          if (!dragDispatched) return;
          try { dropZone.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true })); } catch { /* ignore */ }
        };
        try {
          const transfer = makeFileTransfer(file);
          const enterEv = buildTransferEvent(DragEvent, 'dragenter', 'dataTransfer', transfer);
          const overEv = buildTransferEvent(DragEvent, 'dragover', 'dataTransfer', transfer);
          const dropEv = buildTransferEvent(DragEvent, 'drop', 'dataTransfer', transfer);
          if (enterEv && overEv && dropEv) {
            dragDispatched = true;
            dropZone.dispatchEvent(enterEv);
            dropZone.dispatchEvent(overEv);
            dropZone.dispatchEvent(dropEv);
            overPrevented = Boolean(overEv.defaultPrevented);
            dropPrevented = Boolean(dropEv.defaultPrevented);
          }
        } catch { dropPrevented = false; overPrevented = false; }
        if (!current()) { leaveDropZone(); return failGeminiUpload('draft-changed:drop'); }
        const strongSignal = dropPrevented || overPrevented || activeNow();
        if (strongSignal || explicitZone) {
          let waitFull = strongSignal;
          if (!waitFull) {
            const sawActivity = await awaitNative(() => (readyTile() || activeNow()) ? true : null, current, Math.min(remainingMs(), 4_000));
            if (!current()) { leaveDropZone(); return failGeminiUpload('draft-changed:drop'); }
            waitFull = Boolean(sawActivity);
          }
          if (waitFull) {
            dropAttempted = true;
            const tile = await awaitNative(readyTile, current, remainingMs());
            if (tile && current()) return finishWithTile(tile);
            leaveDropZone();
            if (!current()) return failGeminiUpload('draft-changed:drop');
            return failGeminiUpload(tileTimeoutTag('drop'));
          }
        }
        leaveDropZone();
      }
      return failGeminiUpload(`no-file-input-or-transfer-accepted:zone=${explicitZone ? 1 : 0}:paste=${pasteAttempted ? 1 : 0}:drop=${dropAttempted ? 1 : 0}`);
    };
    const taskBusyActive = () => safe(() => {
      const indicators = safeRuleQueryAll(document, 'taskBusyIndicator')
        .filter(node => !hasForbiddenErrorAncestor(node) && visible(node));
      if (indicators.length > 0) return true;
      return safeRuleQueryAll(document, 'taskContainer').some(container =>
        visible(container) && (
          container.getAttribute?.('aria-busy') === 'true' ||
          safeQueryAll(container, '[aria-busy="true"], .result-streaming').some(visible)
        ));
    }, false);
    // Shared with content.js's active-turn reconnect projection. Do not mistake
    // an authored code sample or a historical response for native transport UI.
    const geminiResponseReconnecting = (roots, text = '') => safe(() => {
      const literal = /^(?:(?:\.\.\.|…)\s*)?(?:reconnecting|đang kết nối lại)(?:\s*(?:\.\.\.|…))?$/i;
      const status = '[role="status"], [role="alert"], [aria-live], [data-test-id*="status" i], [data-test-id*="reconnect" i], ' +
        '[class*="status" i], [class*="reconnect" i], mat-snack-bar-container, simple-snack-bar, span, p, div';
      const matching = value => {
        const raw = String(value || '').replace(/\s+/g, ' ').trim();
        return raw.length > 0 && raw.length <= 64 && literal.test(raw);
      };
      const shown = node => {
        if (!node || node.isConnected === false || node.hidden === true ||
            node.getAttribute?.('aria-hidden') === 'true') return false;
        try {
          const style = getComputedStyle(node);
          if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false;
        } catch { /* detached/mock style is not proof of absence */ }
        return true;
      };
      if (matching(text)) return true;
      for (const root of roots) {
        for (const el of safeQueryAll(root, status)) {
          if (!el.closest?.('user-query, [data-test-id="user-query"], pre, code, code-block') &&
              matching(el.textContent) && shown(el)) return true;
        }
      }
      return safeQueryAll(document, '[role="status"], [aria-live], mat-snack-bar-container, simple-snack-bar').some(el =>
        !el.closest?.('user-query, [data-test-id="user-query"], message-content, .model-response-text, pre, code, code-block') &&
        matching(el.textContent) && shown(el));
    }, true);
    const settledControlVisible = node => safe(() => {
      if (!node?.isConnected || !visible(node)) return false;
      const view = node.ownerDocument?.defaultView;
      if (!view?.getComputedStyle) return false;
      for (let el = node; el; el = el.parentElement) {
        const style = view.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' ||
            style.visibility === 'collapse' || style.opacity === '0') return false;
      }
      return true;
    }, false);
    // The live Vietnamese Gemini capture contains a visible MESSAGE-ACTIONS
    // component with "Sao chép" and both feedback buttons. Require that native
    // structure, not a volatile Angular class or a generic Copy button.
    const geminiResponseSettled = (expectedNode = null) => settledResponse(expectedNode, false);
    // An unreadable editor must not grant generation, Send, or tool authority.
    // This additional proof is only a candidate for the same-ACK transcript reader.
    const geminiBlockedEditorProse = expectedNode => Boolean(expectedNode) && settledResponse(expectedNode, true);
    const settledResponse = (expectedNode, readOnly) => safe(() => {
      if (stopButton() || taskBusyActive() || geminiArenaState()?.active) return false;
      if (readOnly ? (composerWritable() || inlineEditOpen()) : (!composerVisible() || !composerWritable())) return false;
      const nodes = turnNodes(), latest = nodes.at(-1);
      if (!latest || latest !== latestAssistant() || (expectedNode && latest !== expectedNode) ||
          !latest.isConnected || String(latest.tagName || '').toLowerCase() !== 'model-response' ||
          roleOf(nodes.at(-2)) !== 'user') return false;
      if (latest.matches?.('.result-streaming') ||
          safeQueryAll(latest, '.result-streaming, model-thoughts[aria-busy="true"], model-thoughts [aria-busy="true"], thought-summary[aria-busy="true"]').some(visible)) return false;
      const outsideAuthored = node => node.closest?.('model-response') === latest &&
        !node.closest?.('code-block, pre, code, .markdown, model-thoughts, thought-summary, user-query, [data-test-id="user-query"]');
      const bars = safeQueryAll(latest, 'message-actions').filter(bar => outsideAuthored(bar) && settledControlVisible(bar));
      if (bars.length !== 1) return false;
      const labels = new Set(safeQueryAll(bars[0], 'button').filter(button =>
        outsideAuthored(button) && settledControlVisible(button)).map(button =>
        cleanText(button.getAttribute('aria-label')).toLowerCase()));
      if (!(labels.has('sao chép') || labels.has('copy') || labels.has('copy response')) ||
          !['câu trả lời tốt', 'câu trả lời không tốt', 'good response', 'bad response'].some(label => labels.has(label))) return false;
      if (readOnly) {
        const good = labels.has('good response') || labels.has('câu trả lời tốt');
        const bad = labels.has('bad response') || labels.has('câu trả lời không tốt');
        const busy = safeQueryAll(latest, '[aria-busy="true"]').filter(visible);
        if (!good || !bad || !busy.length || busy.some(node => !node.closest(ASSISTANT_TEXT)) ||
            bars[0].closest(ASSISTANT_TEXT) || !settledControlVisible(latest) ||
            latest.matches('[aria-busy="true"]') || latest.querySelector('model-thoughts [aria-busy="true"], thought-summary [aria-busy="true"]')) return false;
      }
      const text = messageText(latest);
      if (!text || !safeQueryAll(latest, ASSISTANT_TEXT).some(settledControlVisible) ||
          (!readOnly && !settledControlVisible(composer())) || geminiResponseReconnecting([latest], text) ||
          geminiErrors().length > 0 || matchesUnfulfilledPhrase(text) ||
          text === 'I encountered an error doing what you asked. Could you try again?' ||
          text === "I'm having a hard time fulfilling your request. Can I help you with something else instead?") return false;
      // Do not turn stale aria-busy into early MCP execution authority, even for
      // a malformed/incomplete marked fence. The original MCP guard stays intact.
      if (/\bcos-mcp\b|"cos_mcp"\s*:\s*true\b/i.test(text) ||
          mcpCodeBlocksInScope(latest).some(block => block.marked || /"cos_mcp"\s*:\s*true\b/i.test(block.text)) ||
          safeQueryAll(latest, '.code-block-decoration span, [data-test-id="code-block-language"]').some(
            node => cleanText(node.textContent).toLowerCase() === 'cos-mcp')) return false;
      return true;
    }, false);
    let staleBusyState = { node: null, text: '', since: 0 };
    const generating = () => safe(() => {
      if (stopButton() || taskBusyActive()) {
        staleBusyState = { node: null, text: '', since: 0 };
        return true;
      }
      const latest = latestAssistant();
      const busyDom = Boolean(latest && safeQueryAll(latest, '[aria-busy="true"], .result-streaming').some(visible));
      if (!busyDom) {
        staleBusyState = { node: null, text: '', since: 0 };
        return false;
      }
      if (safeQueryAll(latest, '.result-streaming').some(visible) || !composerVisible() || !composerWritable()) {
        staleBusyState = { node: null, text: '', since: 0 };
        return true;
      }
      const text = messageText(latest);
      if (!text) {
        staleBusyState = { node: null, text: '', since: 0 };
        return true;
      }
      if (geminiResponseSettled(latest)) {
        staleBusyState = { node: null, text: '', since: 0 };
        return false;
      }
      const now = Date.now();
      if (staleBusyState.node !== latest || staleBusyState.text !== text || now < staleBusyState.since) {
        staleBusyState = { node: latest, text, since: now };
        return true;
      }
      // Gemini Angular occasionally drops the Stop control while leaving aria-busy="true" stuck.
      // Hold past the 15s stale-busy finish stability fence (17s), then age it out cleanly.
      return now - staleBusyState.since < 17_000;
    }, false);
    const sendButtonEnabled = button => Boolean(
      button &&
      visible(button) &&
      !button.disabled &&
      button.getAttribute?.('aria-disabled') !== 'true' &&
      !button.classList?.contains?.('disabled') &&
      !button.classList?.contains?.('mat-mdc-button-disabled') &&
      !button.classList?.contains?.('gem-button-disabled') &&
      !button.closest?.('[disabled], [aria-disabled="true"], [inert], .mat-mdc-button-disabled, .gem-button-disabled')
    );
    const dispatchInput = (box, value, inputType = 'insertText') => {
      try {
        if (typeof InputEvent === 'function') {
          box.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType, data: value }));
          box.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, composed: true, inputType, data: value }));
        } else if (typeof Event === 'function') {
          box.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
        }
        if (typeof Event === 'function') {
          box.dispatchEvent(new Event('change', { bubbles: true, cancelable: false }));
        }
      } catch { /* The DOM edit already happened; an unavailable event constructor is not fatal. */ }
    };
    let lastWriteUsedFallback = false;
    const writeEditor = (box, value) => {
      const textValue = String(value ?? '');
      const expectedCompact = compact(textValue);
      lastWriteUsedFallback = false;
      try { box.focus?.({ preventScroll: true }); } catch { box.focus?.(); }
      try {
        const selection = document.getSelection?.();
        if (selection) {
          if (typeof document.createRange === 'function') {
            const range = document.createRange();
            range.selectNodeContents(box);
            selection.removeAllRanges?.();
            selection.addRange?.(range);
          } else {
            selection.selectAllChildren?.(box);
          }
        }
      } catch { /* Selection API unavailable in minimal test DOMs */ }
      let inserted = false;
      try {
        if (typeof document.execCommand === 'function') {
          document.execCommand('selectAll', false);
          inserted = document.execCommand('insertText', false, textValue) === true;
        }
      } catch { inserted = false; }
      let matched = inserted && compact(composerAuthoredText()) === expectedCompact;
      if (!matched) {
        lastWriteUsedFallback = true;
        if (box.classList?.contains?.('ql-editor') && typeof document.createElement === 'function') {
          // Preserve Quill paragraph structure so Angular rich-textarea FormControl stays synced.
          box.textContent = '';
          const lines = textValue.split('\n');
          for (const line of lines) {
            const p = document.createElement('p');
            if (line) p.textContent = line;
            else p.appendChild(document.createElement('br'));
            box.appendChild(p);
          }
        } else {
          box.textContent = textValue;
          try { box.innerText = textValue; } catch { /* contenteditable may expose a read-only innerText */ }
        }
        if (textValue.trim()) box.classList?.remove?.('ql-blank');
        else box.classList?.add?.('ql-blank');
        dispatchInput(box, textValue);
        matched = compact(composerAuthoredText()) === expectedCompact;
      } else {
        if (textValue.trim()) box.classList?.remove?.('ql-blank');
        else box.classList?.add?.('ql-blank');
        dispatchInput(box, textValue);
      }
      return matched;
    };
    const clearEditor = (box, value) => {
      if (!box || inlineEditOpen() || compact(composerAuthoredText()) !== compact(value)) return false;
      box.focus?.();
      let deleted = false;
      try {
        if (typeof document.execCommand === 'function') {
          document.execCommand('selectAll', false);
          deleted = document.execCommand('delete', false) === true;
        }
      } catch { deleted = false; }
      if (!deleted) {
        box.textContent = '';
        try { box.innerText = ''; } catch { /* contenteditable may expose a read-only innerText */ }
      }
      dispatchInput(box, null, 'deleteContentBackward');
      return composerAuthoredText() === '';
    };
    const insertPrompt = (value, mode = false, failure = () => undefined) => {
      const box = composer();
      const reject = reason => { safe(() => failure(reason), undefined); return false; };
      if (!box) return reject('composer_missing');
      if (inlineEditOpen()) return reject('inline_edit_open');
      const existing = composerAuthoredText();
      if (value === '' && mode !== true) return false;
      const same = compact(existing) === compact(value);
      if (existing && mode === false && !same) return reject('existing_draft');
      const next = mode === 'append' && existing ? `${existing}\n${value}` : String(value || '');
      if (!writeEditor(box, next)) return reject('text_mismatch');
      return true;
    };
    const clearPromptExact = value => safe(() => clearEditor(composer(), value), false);
    const captureComposerDraft = (value, stillCurrent = () => true) => {
      let box = composer(), touched = false, rebound = false, ownedAttachments = [], ownedAttachmentNames = [];
      const onEdit = event => { if (event?.isTrusted) touched = true; };
      // A trusted edit on a replacement editor must be seen even before the
      // one allowed rebind; otherwise a remount could hide the person's input.
      const onDocumentEdit = event => {
        const currentBox = composer();
        if (event?.isTrusted && currentBox &&
            (event.target === currentBox || currentBox.contains?.(event.target) || attachmentHost()?.contains?.(event.target))) touched = true;
      };
      const events = ['input', 'change', 'keydown', 'pointerdown', 'paste', 'drop'];
      for (const name of events) {
        box?.addEventListener?.(name, onEdit, true);
        document.addEventListener?.(name, onDocumentEdit, true);
      }
      const failureReason = () => {
        if (!stillCurrent()) return 'draft-route-changed';
        if (inlineEditOpen()) return 'draft-inline-edit-open';
        if (touched) return 'draft-user-edited';
        const live = composer();
        if (!live) return 'draft-editor-missing';
        if (compact(composerAuthoredText()) !== compact(value)) return 'draft-text-mismatch';
        if (live !== box || box?.isConnected === false) return 'draft-editor-remounted';
        const tiles = attachmentTiles(attachmentHost());
        if (tiles.length !== ownedAttachments.length || tiles.some((tile, index) => tile !== ownedAttachments[index] || !tileHasName(tile, ownedAttachmentNames[index])) ||
            attachmentBusy(attachmentHost()) || (!ownedAttachments.length && hasComposerAttachments())) return 'draft-attachments-changed';
        return null;
      };
      const current = () => failureReason() === null;
      const remove = () => { for (const name of events) box?.removeEventListener?.(name, onEdit, true); };
      return {
        attachments(nodes, names) { if (!touched && stillCurrent()) { ownedAttachments = [...nodes]; ownedAttachmentNames = [...names]; } },
        current,
        failureReason,
        async clear() { return !ownedAttachments.length && current() && clearPromptExact(value); },
        rebind() {
          if (rebound || touched || ownedAttachments.length || hasComposerAttachments() || !stillCurrent()) return false;
          const replacement = composer();
          if (!replacement || replacement === box || box?.isConnected !== false || replacement.isConnected === false ||
              compact(cleanText(replacement.innerText ?? replacement.textContent)) !== compact(value)) return false;
          remove(); box = replacement; rebound = true;
          for (const name of events) box?.addEventListener?.(name, onEdit, true);
          return current();
        },
        dispose() {
          remove();
          for (const name of events) document.removeEventListener?.(name, onDocumentEdit, true);
        },
        withdraw() { return !touched && !ownedAttachments.length && !hasComposerAttachments() && clearPromptExact(value); }
      };
    };
    const stopGeneration = stillCurrent => {
      if (typeof stillCurrent === 'function' && !stillCurrent()) return false;
      const button = stopButton();
      if (!button) return false;
      button.click?.();
      return true;
    };
    /**
     * Native Gemini inline Edit, observed on the actual Vietnamese page (RC11).
     * Legacy calls are limited to the last completed plain-text question.
     * RC12 admits a historical cut only with the complete ordered native path. No
     * position-only lookup, global editor, Enter, composer Send or retry.
     * The caller owns the route/authorization and durable receipt protocol;
     * this handle supplies only document-local replacement evidence.
     */
    const openQuestionEdit = async (messageId, stillCurrent = () => true, expectedAssistantId = null, branchPath = undefined) => {
      const unavailable = () => ({ failure: 'edit_unavailable' });
      const conversation = conversationFromPath(location.pathname);
      const routeCurrent = () => Boolean(conversation && stillCurrent() && conversationFromPath(location.pathname) === conversation);
      if (!routeCurrent() || generating() || inlineEditOpen()) return unavailable();
      const branch = branchPath !== undefined;
      if (branch && (!Array.isArray(branchPath) || branchPath.length < 2 || branchPath.length > 512 ||
          !branchPath.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200) ||
          new Set(branchPath).size !== branchPath.length || typeof expectedAssistantId !== 'string')) return unavailable();
      const path = branch ? [...branchPath] : null;
      const readRows = () => {
        if (!branch) return messages();
        const nodes = turnNodes(true);
        if (!nodes.length || nodes.length > 512 || nodes.some(node => !visible(node) || isTaskTurnNode(node))) return [];
        // Do not use messages(): its deduplication could conceal a duplicate
        // native identity and its tail cap could conceal a missing prefix.
        const rows = nodes.map((node, i) => ({ node, role: roleOf(node), turnId: ensureTurnId(node, i),
          id: messageIdFor(node), text: messageText(node) }));
        if (new Set(rows.map(row => row.id)).size !== rows.length ||
            rows.some(row => row.text.length >= MAX_MESSAGE_TEXT)) return [];
        return rows;
      };
      const before = readRows();
      if (branch && (before.length !== path.length || before.some((row,i) => row.id !== path[i] || !row.text))) return unavailable();
      const index = before.findIndex(row => row.role === 'user' && row.id === messageId);
      if (index < 0) return { failure: 'edit_message_missing' };
      const original = before[index], previousAnswer = before[index + 1];
      if ((!branch && (index !== before.length - 2 || before.length !== turnNodes().length)) || previousAnswer?.role !== 'assistant' ||
          (expectedAssistantId !== null && previousAnswer.id !== expectedAssistantId) ||
          !original.node?.isConnected || !previousAnswer.node?.isConnected || !original.text || !previousAnswer.text ||
          attachmentTiles(original.node).length || !geminiResponseSettled(branch ? before.at(-1).node : previousAnswer.node)) return unavailable();
      const turn = original.node;
      const originalTextNode = turn.querySelector('.query-text');
      const originalTextBytes = originalTextNode?.textContent;
      const sourceTextNodes = () => safeQueryAll(turn,'.query-text').filter(node => !node.closest('.edit-container'));
      if (branch && (!originalTextNode || sourceTextNodes().length !== 1 || sourceTextNodes()[0] !== originalTextNode)) return unavailable();
      const sourceTextMatches = () => {
        if (!branch) return !originalTextNode?.isConnected || originalTextNode.textContent === originalTextBytes;
        const sources = sourceTextNodes();
        // Native Edit may remove the source bubble when opening its editor,
        // but a newly rendered source bubble is not the one we selected.
        return originalTextNode.isConnected ? sources.length === 1 && sources[0] === originalTextNode &&
          originalTextNode.textContent === originalTextBytes && messageText(turn) === original.text
          : sources.length === 0 && Boolean(turn.querySelector('.edit-container'));
      };
      const sameRow = (a, b) => a?.id === b.id && a.node === b.node && a.role === b.role && a.text === b.text && a.node.isConnected &&
        (!branch || a.turnId === b.turnId);
      const prefixMatches = rows => before.slice(0,index).every((row,i) => sameRow(rows[i],row));
      const oldPairPresent = () => {
        const rows = readRows();
        return rows.length === before.length && (branch || turnNodes().length === before.length) && prefixMatches(rows) &&
          rows[index]?.node === turn && rows[index]?.id === original.id && rows[index]?.role === 'user' && turn.isConnected &&
          (!branch || rows[index].turnId === original.turnId) && sourceTextMatches() &&
          (branch ? before.slice(index+1).every((row,i) => sameRow(rows[index+1+i],row)) : sameRow(rows[index+1],previousAnswer));
      };
      const controls = safeQueryAll(turn,'gem-icon-button[data-test-id="prompt-edit-button"] button')
        .filter(button => button.closest('user-query, [data-test-id="user-query"]') === turn && visible(button));
      if (controls.length !== 1 || !routeCurrent() || !oldPairPresent() || messageText(turn) !== original.text) return unavailable();
      // An actual human interaction can change the editor and then restore the
      // same bytes while authorization is in flight. Text equality is not
      // custody. Ignore only synchronous events from our own native insertion.
      let touched = false, writing = false, disposed = false;
      const events = ['pointerdown','keydown','beforeinput','input','paste','drop','click'];
      const interaction = event => {
        if (event.isTrusted && !writing) touched = true;
      };
      for (const name of events) document.addEventListener(name, interaction, true);
      const dispose = () => { if (disposed) return; disposed = true; for (const name of events) document.removeEventListener(name, interaction, true); };
      const refuseOpen = () => { dispose(); return unavailable(); };
      try { controls[0].click(); } catch { return refuseOpen(); }
      const readEditor = () => {
        const containers = safeQueryAll(turn,'.edit-container').filter(node => node.isConnected &&
          node.closest('user-query, [data-test-id="user-query"]') === turn);
        if (containers.length !== 1 || safeQueryAll(document, INLINE_EDIT_SELECTOR).length !== 1) return null;
        const container = containers[0];
        const editors = safeQueryAll(container,'rich-textarea.edit-rich-textarea .ql-editor[contenteditable="true"][role="textbox"]').filter(visible);
        const updates = safeQueryAll(container,'.edit-button-area gem-button.update-button button');
        const cancels = safeQueryAll(container,'.edit-button-area gem-button.cancel-button button');
        if (editors.length !== 1 || updates.length !== 1 || cancels.length !== 1 || !visible(cancels[0])) return null;
        return {container,editor:editors[0],update:updates[0],cancel:cancels[0]};
      };
      let opened = null;
      for (const deadline = Date.now()+3000; Date.now() <= deadline; await new Promise(resolve=>setTimeout(resolve,50))) {
        if (touched || !routeCurrent() || generating() || !oldPairPresent()) return refuseOpen();
        opened = readEditor(); if (opened) break;
      }
      if (!opened) return refuseOpen();
      const editorText = () => cleanText(opened.editor.innerText ?? opened.editor.textContent);
      const initial = editorText();
      // A different editor draft is not proof of the selected question.
      if (initial !== cleanText(original.text)) return refuseOpen();
      let expected = initial, written = false, submitted = false, clicked = false, cancelled = false;
      const ownsEditor = () => {
        if (disposed || touched || submitted || cancelled || !routeCurrent() || generating() || !oldPairPresent()) return false;
        const live = readEditor();
        return Boolean(live && live.container === opened.container && live.editor === opened.editor &&
          live.update === opened.update && live.cancel === opened.cancel && editorText() === expected);
      };
      return {
        editor: opened.editor,
        previousAssistantId: previousAnswer.id,
        dispose,
        current: ownsEditor,
        write(value, failure = () => undefined) {
          const reject = reason => { safe(()=>failure(reason),undefined); return false; };
          if (written || !ownsEditor() || typeof value !== 'string' || !value.trim()) return reject('edit_not_current');
          const wanted = cleanText(value);
          if (wanted === initial) return reject('edit_unchanged');
          try {
            const box = opened.editor;
            box.focus();
            const selection = document.getSelection();
            if (!selection || document.activeElement !== box || !ownsEditor()) return reject('edit_not_focused');
            selection.selectAllChildren(box);
            if (!selection.rangeCount || !box.contains(selection.anchorNode) || !box.contains(selection.focusNode) || !ownsEditor()) return reject('edit_selection_changed');
            // No direct textContent or clipboard fallback in the inline editor.
            let inserted = false;
            writing = true;
            try { inserted = document.execCommand('insertText', false, value); } finally { writing = false; }
            if (!inserted) return reject('native_edit_rejected');
            expected = wanted;
            if (!ownsEditor()) return reject('edit_text_mismatch');
            written = true; return true;
          } catch { return reject('native_edit_rejected'); }
        },
        submit() {
          if (!written || !ownsEditor() || !visible(opened.update) || opened.update.closest('.gem-button-disabled,[disabled],[aria-disabled="true"],[inert]')) return false;
          // Authority to Update is single-use even if the click throws or the
          // response is later unobservable. Never retry by sending a copy.
          submitted = true;
          try { opened.update.click(); clicked = true; return true; } catch { return false; }
        },
        cancel() {
          if (!ownsEditor() || !visible(opened.cancel)) return false;
          cancelled = true; opened.cancel.click(); return true;
        },
        receipt() {
          if (!clicked || touched || !routeCurrent() || inlineEditOpen() || turn.isConnected || previousAnswer.node.isConnected ||
              (branch && (disposed || before.slice(index).some(row => row.node.isConnected)))) return null;
          const rows = readRows(), next = rows[index], answer = rows[index+1];
          if (rows.length !== (branch ? index+2 : before.length) || (!branch && turnNodes().length !== before.length) || !prefixMatches(rows) ||
              next?.role !== 'user' || answer?.role !== 'assistant' || !next.node.isConnected || !answer.node.isConnected ||
              before.some(row=>row.id===next.id || row.id===answer.id) || next.id === answer.id || cleanText(next.text)!==expected) return null;
          return {messageId:next.id,replaces:original.id,assistantMessageId:answer.id,previousAssistantId:previousAnswer.id,turnId:next.turnId,
            ...(branch ? {branchPath:[...path]} : {})};
        }
      };
    };
    const send = async ({ acceptanceTimeoutMs = 30000, receiptTimeoutMs = null, lateReceiptGraceMs = 0, stillCurrent = () => true,
      stillCurrentAfterClick = null, matchesUser = null,
      acceptUserReceipt = null, beforeSend = null, explain = null, whileGenerating = false, onSendClick = null,
      onReceiptProbe = null, onEarlyReceiptProbe = null, beforeNativeClick = null, onNativeClickNotStarted = null,
      allowNotSubmittedRecovery = false, notSubmittedCheckMs = 1200 } = {}) => {
      const refuse = reason => { safe(() => explain?.(reason), undefined); return false; };
      const box = composer();
      if (!box || !composerWritable()) return refuse('editor-missing');
      if (!stillCurrent()) return refuse('chat-changed');
      if (generating() && !whileGenerating) return refuse('page-busy');
      const submitted = composerAuthoredText();
      if (!submitted) return refuse('draft-empty');
      const previous = new Set();
      const initialTurnNodes = turnNodes();
      for (let i = 0; i < initialTurnNodes.length; i++) {
        const node = initialTurnNodes[i];
        if (roleOf(node) !== 'user') continue;
        const id = safe(() => { ensureTurnId(node, i); return messageIdFor(node); }, null);
        if (id) previous.add(id);
      }
      // Gemini's Angular composer can render the newly inserted Quill draft
      // before enabling its native Send control or clearing ql-blank. Never
      // fall back to Enter or treat editor text as Send authority: wait briefly
      // for this exact still-owned draft and the provider's enabled button to agree.
      const composerSyncedForSend = () => {
        const live = composer();
        return Boolean(live && live === box && !live.classList?.contains?.('ql-blank'));
      };
      let button = sendButton();
      const readyBy = Date.now() + 2500;
      if (!sendButtonEnabled(button) || !composerSyncedForSend()) {
        const scopeRoot = (button || box)?.closest?.('form, input-area-v2, input-area, .input-area, rich-textarea')?.parentElement || document.documentElement;
        let readyWake = null;
        let readyObserver = null;
        try {
          if (typeof MutationObserver === 'function' && scopeRoot) {
            readyObserver = new MutationObserver(() => {
              const wake = readyWake;
              if (wake) { readyWake = null; wake(); }
            });
            readyObserver.observe(scopeRoot, { attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'class', 'hidden', 'aria-hidden', 'inert', 'style'], childList: true, subtree: true });
          }
        } catch { readyObserver?.disconnect(); readyObserver = null; }
        try {
          while ((!sendButtonEnabled(button) || !composerSyncedForSend()) && Date.now() < readyBy) {
            if (!stillCurrent() || composer() !== box || !composerWritable() ||
                compact(composerAuthoredText()) !== compact(submitted)) return refuse('draft-changed');
            const remaining = Math.max(1, readyBy - Date.now());
            await new Promise(resolve => {
              let settled = false;
              let timer = null;
              const finish = () => {
                if (settled) return;
                settled = true;
                if (readyWake === finish) readyWake = null;
                clearTimeout(timer);
                resolve();
              };
              readyWake = finish;
              timer = setTimeout(finish, readyObserver ? Math.min(250, remaining) : Math.min(50, remaining));
            });
            button = sendButton();
          }
        } finally {
          readyWake = null;
          try { readyObserver?.disconnect(); } catch { /* ignore detached teardown */ }
        }
      }
      if (!sendButtonEnabled(button) || !composerSyncedForSend()) return refuse('send-not-ready');
      const refuseUnclicked = reason => {
        safe(() => onNativeClickNotStarted?.(), undefined);
        return refuse(reason);
      };
      try { if (beforeSend && await beforeSend(() => stillCurrent()) !== true) return refuseUnclicked('send-not-authorized'); }
      catch { return refuseUnclicked('send-not-authorized'); }
      const privateModeCurrent = () => !beforeNativeClick || safe(() => beforeNativeClick() === true, false);
      try {
        if (!privateModeCurrent()) return refuseUnclicked('gemini-temporary-mode-lost');
        if (!stillCurrent() || composer() !== box || !composerWritable() || compact(composerAuthoredText()) !== compact(submitted)) return refuseUnclicked('draft-changed');
        // The native composer may remount during the authorization await.
        button = sendButton();
        if (!sendButtonEnabled(button) || !composerSyncedForSend()) return refuseUnclicked('send-not-ready');
        if (!privateModeCurrent()) return refuseUnclicked('gemini-temporary-mode-lost');
      } catch (error) {
        if (!beforeNativeClick && !onNativeClickNotStarted) throw error;
        return refuseUnclicked('gemini-temporary-preclick-unverified');
      }
      const dispatchNativeButtonClick = target => {
        try { target.focus?.({ preventScroll: true }); } catch { try { target.focus?.(); } catch {} }
        try {
          if (typeof PointerEvent === 'function') {
            target.dispatchEvent?.(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, isPrimary: true, button: 0 }));
          }
          if (typeof MouseEvent === 'function') {
            target.dispatchEvent?.(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, button: 0 }));
          }
          if (typeof PointerEvent === 'function') {
            target.dispatchEvent?.(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, isPrimary: true, button: 0 }));
          }
          if (typeof MouseEvent === 'function') {
            target.dispatchEvent?.(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, button: 0 }));
          }
        } catch { /* fallback directly to native click() */ }
        target.click();
      };
      const dispatchComposerEnter = target => {
        try { target.focus?.({ preventScroll: true }); } catch { try { target.focus?.(); } catch {} }
        const KeyEvent = target?.ownerDocument?.defaultView?.KeyboardEvent ||
          (typeof KeyboardEvent === 'function' ? KeyboardEvent : null);
        if (!KeyEvent) return false;
        const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
        target.dispatchEvent?.(new KeyEvent('keydown', init));
        target.dispatchEvent?.(new KeyEvent('keypress', init));
        target.dispatchEvent?.(new KeyEvent('keyup', init));
        return true;
      };
      const initialSendControl = describeSendControl(button);
      try { dispatchNativeButtonClick(button); } catch { return refuse('send-click-failed'); }
      try { onSendClick?.(); } catch { /* Send authority was already exercised; diagnostics stay non-fatal. */ }
      // A provider-native bubble is not a durable server conversation. Capture
      // bounded evidence for the *single* native click, never its full prompt,
      // account information or untrusted message text.
      // Explicit 4-state delivery classification:
      //   A. 'not_submitted'         — exact unmodified draft remains in composer, no generation, no new rows
      //   B. 'submitted_unconfirmed' — composer cleared, generation/stop seen, or user row unmatched/rejected (NEVER retry!)
      //   C. 'accepted'              — exact fresh native user row verified and accepted by owner
      //   D. 'definite_error'        — Stop / F5 / route or document ownership lost
      const expectedNorm = compact(submitted);
      const evidence = { newUser: false, exactVisible: false, contentMatched: false,
        receiptRejected: false, expectedLength: expectedNorm.length, observedLength: 0,
        commonPrefix: 0, commonSuffix: 0, deliveryState: 'submitted_unconfirmed',
        recoveryAttempted: false, recoveryMode: 'none', sendControl: initialSendControl };
      let submissionObserved = false;
      let recoveryChecked = false;
      const compareShape = value => {
        const actual = compact(value);
        let start = 0, end = 0;
        while (start < Math.min(expectedNorm.length, actual.length) && expectedNorm[start] === actual[start]) start++;
        while (end < Math.min(expectedNorm.length - start, actual.length - start) &&
          expectedNorm[expectedNorm.length - 1 - end] === actual[actual.length - 1 - end]) end++;
        return { actual, start, end };
      };
      const probe = (state, deliveryState = evidence.deliveryState) => {
        evidence.deliveryState = deliveryState;
        try { onReceiptProbe?.({ state, ...evidence, conversationBound: Boolean(conversationId()) }); }
        catch { /* Telemetry must not alter the already-clicked Send. */ }
      };
      const earlyProbe = (state, deliveryState = evidence.deliveryState) => {
        evidence.deliveryState = deliveryState;
        try { onEarlyReceiptProbe?.({ state, ...evidence, conversationBound: Boolean(conversationId()) }); }
        catch { /* Never let diagnostics block an authorized Send. */ }
      };
      const timeout = Number.isFinite(receiptTimeoutMs) && receiptTimeoutMs > 0 ? receiptTimeoutMs : acceptanceTimeoutMs;
      const receiptStartedAt = Date.now();
      const primaryBudget = Math.max(0, Math.min(timeout, 30000));
      const graceBudget = Number.isFinite(lateReceiptGraceMs)
        ? Math.max(0, Math.min(lateReceiptGraceMs, 30000 - primaryBudget)) : 0;
      const primaryDeadline = receiptStartedAt + primaryBudget;
      const deadline = primaryDeadline + graceBudget;
      const notSubmittedDeadline = receiptStartedAt + Math.max(80, Math.min(notSubmittedCheckMs, Math.max(80, primaryBudget - 80)));
      let waitingForLateReceipt = false;
      let observedUserId = null;
      let wakeResolve = null;
      let sharedObserver = null;
      try {
        if (typeof MutationObserver === 'function' && document.documentElement) {
          sharedObserver = new MutationObserver(() => {
            const wake = wakeResolve;
            if (wake) { wakeResolve = null; wake(); }
          });
          sharedObserver.observe(document.documentElement, { subtree: true, childList: true, characterData: true });
        }
      } catch { sharedObserver?.disconnect(); sharedObserver = null; }
      const nativeChange = (maxWait = 50) => new Promise(resolve => {
        let settled = false, timer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (wakeResolve === finish) wakeResolve = null;
          clearTimeout(timer);
          resolve();
        };
        wakeResolve = finish;
        timer = setTimeout(finish, Math.max(10, Math.min(250, maxWait)));
      });
      const findLatestFreshUser = () => {
        const nodes = turnNodes();
        for (let i = nodes.length - 1; i >= 0; i--) {
          const node = nodes[i];
          if (roleOf(node) !== 'user') continue;
          const turnId = safe(() => ensureTurnId(node, i), null);
          const id = safe(() => messageIdFor(node), null);
          if (!id || previous.has(id)) continue;
          return { id, role: 'user', text: messageText(node), turnId, node, interrupted: false, index: i };
        }
        return null;
      };
      const isProvablyNotSubmitted = () => {
        if (submissionObserved || evidence.newUser) return false;
        if (generating() || Boolean(stopButton())) { submissionObserved = true; return false; }
        if (turnNodes().length !== initialTurnNodes.length) { submissionObserved = true; return false; }
        const liveText = compact(composerAuthoredText());
        if (liveText !== expectedNorm) { submissionObserved = true; return false; }
        return true;
      };
      // The click itself can start generation before the authored row mounts.
      // Receipt ownership follows the submitted document, not composer readiness.
      const ownsReceipt = stillCurrentAfterClick ?? stillCurrent;
      try {
        while (Date.now() <= deadline) {
          if (!ownsReceipt()) { earlyProbe('chat-changed', 'definite_error'); return refuse('chat-changed'); }
          // Track any ambiguity immediately: once composer clears, generation starts,
          // or rows change, lock State B (submitted_unconfirmed) so recovery can NEVER duplicate Send.
          if (!submissionObserved) {
            if (generating() || Boolean(stopButton()) || turnNodes().length !== initialTurnNodes.length ||
                compact(composerAuthoredText()) !== expectedNorm) {
              submissionObserved = true;
            }
          }
          // Bounded single recovery ONLY for provable State A (not_submitted) when caller opted in.
          if (allowNotSubmittedRecovery === true && !recoveryChecked && Date.now() >= notSubmittedDeadline) {
            recoveryChecked = true;
            if (ownsReceipt() && isProvablyNotSubmitted()) {
              const liveBox = composer();
              if (liveBox && composerWritable() && ownsReceipt() && isProvablyNotSubmitted()) {
                let freshBtn = sendButton();
                const remountedButton = Boolean(freshBtn && freshBtn !== button && sendButtonEnabled(freshBtn));
                const needsEditorResync = !remountedButton && (
                  lastWriteUsedFallback ||
                  !sendButtonEnabled(freshBtn) ||
                  liveBox.classList?.contains?.('ql-blank')
                );
                if (remountedButton) {
                  // Send button remounted after click #1 -> click the fresh verified Send control ONCE.
                  evidence.recoveryAttempted = true;
                  evidence.recoveryMode = 'click-remounted';
                  evidence.sendControl = describeSendControl(freshBtn);
                  earlyProbe('state-a-recovery-click', 'not_submitted');
                  try { dispatchNativeButtonClick(freshBtn); } catch { /* bounded diagnostic only */ }
                } else if (needsEditorResync) {
                  // Fallback DOM write or unsynced editor -> re-sync Quill with the EXACT same submitted text,
                  // wait for verified Send button readiness, then click ONCE.
                  writeEditor(liveBox, submitted);
                  const recoverReadyBy = Math.min(deadline, Date.now() + 1500);
                  freshBtn = sendButton();
                  while ((!sendButtonEnabled(freshBtn) || liveBox.classList?.contains?.('ql-blank')) && Date.now() < recoverReadyBy) {
                    if (!ownsReceipt() || !isProvablyNotSubmitted()) break;
                    await nativeChange(40);
                    freshBtn = sendButton();
                  }
                  if (ownsReceipt() && isProvablyNotSubmitted() && sendButtonEnabled(freshBtn)) {
                    evidence.recoveryAttempted = true;
                    evidence.recoveryMode = 'click-resync';
                    evidence.sendControl = describeSendControl(freshBtn);
                    earlyProbe('state-a-recovery-click', 'not_submitted');
                    try { dispatchNativeButtonClick(freshBtn); } catch { /* bounded diagnostic only */ }
                  }
                } else if (ownsReceipt() && isProvablyNotSubmitted() && sendButtonEnabled(freshBtn)) {
                  // Native Quill insert succeeded AND the exact same enabled Send button already ignored
                  // dispatchNativeButtonClick for notSubmittedCheckMs -> do NOT wipe valid synced draft;
                  // submit ONCE via focused Enter keydown on the verified composer.
                  evidence.recoveryAttempted = true;
                  evidence.recoveryMode = 'enter';
                  evidence.sendControl = describeSendControl(freshBtn);
                  earlyProbe('state-a-recovery-enter', 'not_submitted');
                  try { dispatchComposerEnter(liveBox); } catch { /* bounded diagnostic only */ }
                }
              }
            }
          }
          // Result delivery may outlive the first DOM receipt window. Only
          // continue observing the SAME already-clicked Send: no extra click,
          // fresh intent, or relaxed text/ownership proof is allowed.
          if (!waitingForLateReceipt && graceBudget > 0 && Date.now() > primaryDeadline) {
            waitingForLateReceipt = true;
            earlyProbe('receipt-wait-extended', isProvablyNotSubmitted() ? 'not_submitted' : 'submitted_unconfirmed');
          }
          const freshUser = findLatestFreshUser();
          if (freshUser) {
            evidence.newUser = true;
            submissionObserved = true;
            const shape = compareShape(freshUser.text);
            evidence.observedLength = shape.actual.length;
            evidence.commonPrefix = shape.start;
            evidence.commonSuffix = shape.end;
            if (shape.actual !== expectedNorm) {
              const nativeShape = nativeUserTextShape(freshUser.node);
              if (nativeShape) evidence.nativeTextShape = nativeShape;
            }
            const exactVisible = shape.actual === expectedNorm;
            evidence.exactVisible ||= exactVisible;
            if (freshUser.id !== observedUserId) {
              observedUserId = freshUser.id;
              earlyProbe('native-user-observed', 'submitted_unconfirmed');
            }
            let allowed = false;
            try { allowed = matchesUser ? matchesUser(freshUser, submitted) === true : exactVisible; }
            catch { allowed = false; }
            if (!allowed) { if (observedUserId === freshUser.id && !evidence.reportedMismatch) {
              evidence.reportedMismatch = true;
              earlyProbe('native-user-mismatch', 'submitted_unconfirmed');
            }
              await nativeChange(); continue; }
            evidence.contentMatched = true;
            if (acceptUserReceipt && acceptUserReceipt(freshUser, conversationId()) !== true) {
              evidence.receiptRejected = true;
              await nativeChange();
              continue;
            }
            probe('native-user-matched', 'accepted');
            return true;
          }
          const stepWait = (allowNotSubmittedRecovery && !recoveryChecked)
            ? Math.min(50, Math.max(15, notSubmittedDeadline - Date.now()))
            : 50;
          await nativeChange(stepWait);
        }
      } finally {
        wakeResolve = null;
        try { sharedObserver?.disconnect(); } catch { /* ignore detached teardown */ }
        sharedObserver = null;
      }
      const finalDeliveryState = !ownsReceipt()
        ? 'definite_error'
        : isProvablyNotSubmitted()
          ? 'not_submitted'
          : 'submitted_unconfirmed';
      probe(!evidence.newUser ? 'no-fresh-user-row' : evidence.receiptRejected ? 'owner-rejected' :
        evidence.exactVisible ? 'visible-exact-source-rejected' : 'native-text-mismatch', finalDeliveryState);
      return refuse('not-accepted');
    };
    const conversationFromPath = pathname => safe(() => {
      const match = /^\/app\/([0-9a-f]{16})\/?$/i.exec(String(pathname || ''));
      return match ? match[1] : null;
    }, null);
    const fiberRef = node => safe(() => {
      const value = node?.getAttribute?.('data-clf-fiber') || '';
      const match = /^([^:]{1,100}):(\d+)$/.exec(value);
      return match ? { scanToken: match[1], index: Number(match[2]) } : null;
    }, null);
    const stampFiberScan = nonce => {
      const snapshot = currentTurns();
      const start = Math.max(0, snapshot.length - 6);
      const turns = [];
      const arena = geminiArenaState();
      const arenaTurnNodes = arena?.active && Array.isArray(arena.turnNodes) ? new Set(arena.turnNodes) : null;
      let budget = MAX_TOTAL_TEXT;
      for (let at = start; at < snapshot.length; at++) {
        const turn = snapshot[at];
        const index = at - start;
        const stamp = `${nonce}:${index}`;
        const id = messageIdOf(turn.node);
        turn.node?.setAttribute?.('data-clf-fiber-turn', stamp);
        turn.node?.setAttribute?.('data-clf-fiber-message', `${stamp}:${encodeURIComponent(id)}`);
        if (turn.role === 'user') turn.node?.setAttribute?.('data-clf-fiber-user', `${stamp}:${encodeURIComponent(id)}`);
        const inActiveArena = Boolean(arenaTurnNodes && arenaTurnNodes.has(turn.node));
        const text = (inActiveArena && arena?.path === 'split-cards' ? '' : messageText(turn.node)).slice(0, Math.min(MAX_MESSAGE_TEXT, budget));
        budget -= text.length;
        const isCurrentAssistant = turn.role === 'assistant' && turn.node === latestAssistant();
        const stable = !inActiveArena && (turn.role === 'user' || !(isCurrentAssistant && generating()));
        const message = { messageId: id, rawMessageId: id, role: turn.role, stable, order: index,
          rawText: text, sectionIndex: 0 };
        turns.push({ index, turnId: turn.id, messages: [message], ...(turn.role === 'assistant' && stable ? { endMessageId: id } : {}) });
      }
      for (let at = start; at < snapshot.length; at++) {
        const turn = snapshot[at];
        if (turn.role !== 'assistant' || !turn.node) continue;
        const index = at - start;
        const ownerId = encodeURIComponent(messageIdOf(turn.node));
        for (const thought of safeQueryAll(turn.node, THOUGHT_SELECTOR)) {
          thought.setAttribute?.('data-clf-fiber-thought', `${nonce}:${index}:${ownerId}`);
        }
      }
      return { turns, start };
    };

    /**
     * Gemini's native picker is the only authority. Neither account branding nor
     * the text we intend to click proves which model/Thinking is actually set.
     * Hydrogen's data-mode-id is an opaque per-account value; identify the
     * *unique* native radio by its visible provider label, never that value.
     */
    const modePicker = () => safe(() => {
      const root = safeRuleQueryFirst(document, 'modePicker');
      if (!root) return null;
      if (root.tagName?.toLowerCase() === 'button') return root;
      // In the 2026-11-20 narrow Gemini layout this same test id is on a
      // <gem-button> host, not the actual clickable <button>. The host has no
      // aria-expanded, and calling host.click() does not prove menu opening.
      if (root.tagName?.toLowerCase() !== 'gem-button') {
        const inner = safeQueryAll(root, 'button').filter(node => visible(node) && node.isConnected !== false);
        return inner.length === 1 ? inner[0] : null;
      }
      const buttons = safeQueryAll(root, 'button').filter(node => visible(node) && node.isConnected !== false);
      return buttons.length === 1 ? buttons[0] : null;
    }, null);
    // The narrow native button has no aria-expanded either. Only the one
    // visible Gemini-owned mode menu with provider data-visible=true is a
    // substitute; a stale/foreign menu or a hidden overlay is never proof.
    const nativeModeMenu = () => safe(() => {
      const matches = safeRuleQueryAll(document, 'modeMenu')
        .filter(node => node.isConnected !== false && visible(node) &&
          (node.getAttribute('data-visible') === 'true' ||
           (customDomRules.modeMenu.length > 0 && node.getAttribute('data-visible') !== 'false')));
      return matches.length === 1 ? matches[0] : null;
    }, null);
    const nativeModeMenuState = () => {
      const button = modePicker();
      if (!button) return 'unknown';
      const expanded = button.getAttribute('aria-expanded');
      if (expanded === 'true') return 'open';
      if (expanded === 'false') return 'closed';
      if (expanded !== null) return 'unknown';
      return nativeModeMenu() ? 'open' : 'closed';
    };
    // Gemini Web does not implement ChatGPT's /api/auth/session. Check the
    // provider's own account affordance instead of treating a 404 as a login.
    // Only a visible native Google-account control without any visible
    // anonymous Sign in affordance is positive evidence. Angular can render
    // duplicate or differently shortened account labels in parallel shells;
    // these are not distinct accounts on the same page.
    const geminiAccountStatus = () => safe(() => {
      const accounts = safeQueryAll(document, '[aria-label]')
        .filter(visible)
        .map(node => String(node.getAttribute('aria-label') || '').trim())
        .filter(label => /^(?:Tài khoản Google|Google Account)\s*:/i.test(label));
      // The provider's own signed-in account control can retain its exact
      // accounts.google.com SignOutOptions link while Angular hides or omits
      // its accessible label in a narrow layout. This is only corroborating
      // positive DOM evidence on THIS document, never another tab or a saved
      // Google profile. Reject arbitrary links and non-Gemini continuations.
      // Scope to the provider's account/navigation chrome; a user or model
      // message containing a crafted SignOutOptions URL is NOT account proof.
      const nativeAccountLinks = safeQueryAll(document,
        'side-navigation-v2 a[href], #gb a[href], .boqOnegoogleliteOgbOneGoogleBar a[href]')
        .filter(visible)
        .filter(node => {
          const href = String(node.getAttribute('href') || '').trim();
          try {
            const target = new URL(href, location.origin);
            if (target.protocol !== 'https:' || target.hostname !== 'accounts.google.com' ||
                target.pathname !== '/SignOutOptions' || target.username || target.password) return false;
            const continuation = target.searchParams.get('continue');
            const destination = continuation && new URL(continuation);
            return destination?.protocol === 'https:' && destination.hostname === 'gemini.google.com' &&
              (destination.pathname === '/' || destination.pathname === '/app' ||
               /^\/app\/[a-f0-9]{16}$/i.test(destination.pathname));
          } catch { return false; }
        });
      const signIns = safeQueryAll(document, 'button, a')
        .filter(node => visible(node) && /^(?:Sign in|Đăng nhập)$/i.test(cleanText(node.textContent)));
      const accountProof = accounts.length > 0 || nativeAccountLinks.length === 1;
      if (signIns.length > 0) return accountProof ? 'unknown' : 'signed-out';
      return accountProof ? 'signed-in' : 'unknown';
    }, 'unknown');
    // Gemini may hide its native Google-account control behind a collapsed
    // sidebar. Reveal it through an exact provider-owned toggle, but still
    // require an actually visible account control before any worker Send.
    const revealGeminiAccount = () => safe(() => {
      if (geminiAccountStatus() !== 'unknown') return false;
      // Narrow Gemini uses a visible "Trình đơn chính" control while the
      // dedicated side-nav-sparkle-button is display:none. Only an unambiguous
      // visible native control is eligible; account confirmation stays strict.
      const toggles = safeQueryAll(document, 'button')
        .filter(visible)
        .filter(node => /^(?:Mở thanh bên|Open sidebar|Open side panel|Open navigation menu|Trình đơn chính|Main menu)$/i
          .test(String(node.getAttribute('aria-label') || '').trim()));
      if (toggles.length !== 1) return false;
      toggles[0].click();
      return true;
    }, false);
    // Only after positive visible native account proof: dismiss the narrow
    // sidebar so its overlay cannot cover the model/Thinking picker. A hidden
    // account label alone never authorizes this transition or a worker Send.
    const restoreGeminiAfterAccountProof = () => safe(() => {
      if (geminiAccountStatus() !== 'signed-in') return false;
      const controls = safeQueryAll(document, 'button').filter(visible)
        .filter(node => /^(?:Đóng thanh bên|Close sidebar|Close side panel|Close navigation menu)$/i
          .test(String(node.getAttribute('aria-label') || '').trim()));
      if (controls.length !== 1) return false;
      controls[0].click();
      return true;
    }, false);
    const nativeRadios = root => safeRuleQueryAll(root, 'modeOption')
      .filter(node => visible(node) && node.isConnected !== false);
    const GEMINI_LABEL_STOPWORDS = new Set([
      'auto', 'tự động', 'tu dong', 'default', 'mặc định', 'mac dinh', 'automatic',
      'new', 'mới', 'moi', 'thinking level', 'cấp độ tư duy',
      'low', 'medium', 'high', 'thấp', 'trung bình', 'cao'
    ]);
    const safeModeId = value => {
      if (typeof value !== 'string') return null;
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 128) return null;
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) return null;
      if (/account|cookie|email|token|authorization|data-mode-id/i.test(trimmed)) return null;
      return trimmed;
    };
    const parseSingleLineGeminiModelLabel = rawLine => {
      const line = String(rawLine || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
      if (!line || line.length > 160) return null;
      if (/https?:\/\/|[<>`{};\\@]/.test(line)) return null;
      if (/^\d+(?:\.\d+)?$/.test(line)) return null;
      if (/(?:^|\s)[01]\s+[A-Za-z]/i.test(line)) return null;
      const withoutBadge = line.replace(/^(.+?)\s+(?:New|Mới)$/i, '$1').trim();
      if (!withoutBadge || GEMINI_LABEL_STOPWORDS.has(withoutBadge.toLowerCase())) return null;
      const leadingNumbered = /^([2-9]|[1-9][0-9])\s+([A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z][A-Za-z0-9-]*){0,2})$/.exec(withoutBadge);
      if (leadingNumbered) {
        const generation = Number(leadingNumbered[1]);
        const nativeName = leadingNumbered[2].trim();
        if (GEMINI_LABEL_STOPWORDS.has(nativeName.toLowerCase())) return null;
        const slug = nativeName.toLowerCase().replace(/\s+/g, '-');
        if (!/^[a-z][a-z0-9-]{0,47}$/.test(slug)) return null;
        return {
          candidateId: `g${generation}-${slug}`,
          generation,
          nativeName,
          slug,
          label: `${generation} ${nativeName}`
        };
      }
      const trailingNumbered = /(?:^|\s)([2-9]|[1-9][0-9])\s+([A-Za-z][A-Za-z0-9-]{1,31})$/.exec(withoutBadge);
      if (trailingNumbered) {
        const generation = Number(trailingNumbered[1]);
        const nativeName = trailingNumbered[2].trim();
        if (GEMINI_LABEL_STOPWORDS.has(nativeName.toLowerCase())) return null;
        const slug = nativeName.toLowerCase();
        if (!/^[a-z][a-z0-9-]{1,31}$/.test(slug)) return null;
        return {
          candidateId: `g${generation}-${slug}`,
          generation,
          nativeName,
          slug,
          label: `${generation} ${nativeName}`
        };
      }
      if (withoutBadge.length < 2 || withoutBadge.length > 48) return null;
      const generationLess = /^([A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z][A-Za-z0-9-]*){0,2})$/.exec(withoutBadge);
      if (!generationLess) return null;
      const nativeName = generationLess[1].trim();
      const words = nativeName.toLowerCase().split(/\s+/);
      if (words.some(word => GEMINI_LABEL_STOPWORDS.has(word))) return null;
      const slug = nativeName.toLowerCase().replace(/\s+/g, '-');
      if (!/^[a-z][a-z0-9-]{1,47}$/.test(slug)) return null;
      return {
        candidateId: `ng-${slug}`,
        generation: null,
        nativeName,
        slug,
        label: nativeName
      };
    };
    const parseGeminiNativeModelLabel = value => safe(() => {
      if (typeof value !== 'string') return null;
      const normalized = cleanText(value).normalize('NFKC');
      if (!normalized || normalized.length > 240) return null;
      if (/https?:\/\/|[<>`{};\\@]/.test(normalized)) return null;
      const rawLines = normalized.split('\n').map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean);
      if (rawLines.length === 0) return null;
      const candidateLines = [];
      if (rawLines.length >= 2 && /^(?:New|Mới)$/i.test(rawLines[1])) {
        candidateLines.push(`${rawLines[0]} ${rawLines[1]}`);
      }
      for (let i = 0; i < rawLines.length; i++) {
        const mergedBadge = i + 1 < rawLines.length && /^(?:New|Mới)$/i.test(rawLines[i + 1])
          ? `${rawLines[i]} ${rawLines[i + 1]}` : rawLines[i];
        if (/(?:^|\s)([2-9]|[1-9][0-9])\s+[A-Za-z]/.test(mergedBadge)) {
          candidateLines.unshift(mergedBadge);
        }
      }
      const firstBeforeSep = rawLines[0].split(/\s+(?:—|–|·)\s+/)[0]?.trim();
      if (firstBeforeSep && firstBeforeSep !== rawLines[0]) candidateLines.push(firstBeforeSep);
      candidateLines.push(rawLines[0]);
      for (const candidate of candidateLines) {
        const parsed = parseSingleLineGeminiModelLabel(candidate);
        if (parsed) return parsed;
      }
      return null;
    }, null);
    const extractGeminiRadioTitle = node => safe(() => {
      if (!node) return '';
      for (const titleSel of [
        '[data-test-id="mode-title"]',
        '[data-test-id="mode-name"]',
        '.mode-title',
        '.title-and-badge',
        '.gds-title-m',
        '.gds-label-l'
      ]) {
        const found = safeQueryAll(node, titleSel)[0];
        if (found) {
          const textValue = cleanText(typeof found.innerText === 'string' ? found.innerText : found.textContent);
          if (textValue && parseGeminiNativeModelLabel(textValue)) return textValue;
        }
      }
      const subtitleSelectors = [
        '[data-test-id="mode-description"]',
        '[data-test-id="description"]',
        '.mode-description',
        '.description',
        '.subtitle',
        '.gds-body-s',
        '.mat-mdc-menu-item-secondary-text'
      ];
      const subtitles = subtitleSelectors.flatMap(sel => safeQueryAll(node, sel));
      if (subtitles.length > 0) {
        const clone = node.cloneNode?.(true);
        if (clone?.querySelectorAll) {
          for (const sel of subtitleSelectors) {
            for (const sub of safeQueryAll(clone, sel)) sub.remove?.();
          }
        }
        const original = String(typeof node.innerText === 'string' ? node.innerText : node.textContent || '');
        let stripped = String(clone ? (typeof clone.innerText === 'string' ? clone.innerText : clone.textContent || '') : original);
        if (stripped === original) {
          for (const sub of subtitles) {
            const subText = String(typeof sub.innerText === 'string' ? sub.innerText : sub.textContent || '');
            if (subText) stripped = stripped.split(subText).join('\n');
          }
        }
        if (cleanText(stripped)) return stripped;
      }
      return typeof node.innerText === 'string' && node.innerText.trim() ? node.innerText : (node.textContent || '');
    }, '');
    const resolveRequestedGeminiTarget = (model, options = {}) => {
      const explicitModeId = safeModeId(options?.targetModeId);
      const raw = typeof model === 'string' ? model.trim() : '';
      const prefixedModeId = /^(?:pro|ultra|education):([A-Za-z0-9._:-]{1,128})$/i.exec(raw);
      const targetModeId = explicitModeId || (prefixedModeId ? safeModeId(prefixedModeId[1]) : null);
      const legacy = {
        neon: { generation: 4, slug: 'neon', requireArgonId: false },
        hydrogen: { generation: 4, slug: 'hydrogen', requireArgonId: false },
        carbon: { generation: 4, slug: 'carbon', requireArgonId: false },
        argon: { generation: 4, slug: 'argon', requireArgonId: true }
      };
      if (Object.prototype.hasOwnProperty.call(legacy, raw)) {
        const item = legacy[raw];
        return {
          targetModeId,
          generation: item.generation,
          slug: item.slug,
          requireArgonId: item.requireArgonId
        };
      }
      const tieredGen = /^(?:(?:pro|ultra|education)-)?g([0-9]{1,2})-([a-z][a-z0-9-]{1,47})$/i.exec(raw);
      if (tieredGen) {
        const gen = Number(tieredGen[1]);
        if (gen < 2) return null;
        const slug = tieredGen[2].toLowerCase();
        if (GEMINI_LABEL_STOPWORDS.has(slug)) return null;
        return { targetModeId, generation: gen, slug, requireArgonId: false };
      }
      const tieredGenless = /^(?:(?:pro|ultra|education)-)?ng-([a-z][a-z0-9-]{1,47})$/i.exec(raw);
      if (tieredGenless) {
        const slug = tieredGenless[1].toLowerCase();
        if (GEMINI_LABEL_STOPWORDS.has(slug)) return null;
        return { targetModeId, generation: null, slug, requireArgonId: false };
      }
      const optGen = Number.isInteger(options?.targetGeneration) && options.targetGeneration >= 2 && options.targetGeneration <= 99
        ? options.targetGeneration : null;
      const optParsed = typeof options?.targetNativeName === 'string'
        ? parseGeminiNativeModelLabel(options.targetNativeName)
        : (typeof options?.targetLabel === 'string' ? parseGeminiNativeModelLabel(options.targetLabel) : null);
      if (prefixedModeId && targetModeId) {
        return {
          targetModeId,
          generation: optGen ?? optParsed?.generation ?? null,
          slug: optParsed?.slug ?? null,
          requireArgonId: false
        };
      }
      if (!raw) {
        return targetModeId ? {
          targetModeId,
          generation: optGen ?? optParsed?.generation ?? null,
          slug: optParsed?.slug ?? null,
          requireArgonId: false
        } : null;
      }
      const strippedTier = /^(?:pro|ultra|education)-([a-z][a-z0-9-]{1,47})$/i.exec(raw)?.[1] ?? raw;
      const parsed = parseGeminiNativeModelLabel(strippedTier);
      if (!parsed) return targetModeId ? { targetModeId, generation: optGen, slug: optParsed?.slug ?? null, requireArgonId: false } : null;
      return {
        targetModeId,
        generation: optGen ?? parsed.generation,
        slug: parsed.slug,
        requireArgonId: false
      };
    };
    const geminiNativeModeRadios = () => nativeRadios(document)
      .filter(node => node.hasAttribute('data-mode-id') && node.getAttribute('data-mode-id'));
    const geminiModelInventory = () => safe(() => {
      const picker = modePicker();
      if (!picker || !visible(picker)) return { state: 'unreadable', modes: [], truncated: false };
      if (nativeModeMenuState() !== 'open')
        return { state: 'closed', modes: [], truncated: false };
      const radios = geminiNativeModeRadios();
      const modes = radios.slice(0, 16).map(node => {
        const parsed = parseGeminiNativeModelLabel(extractGeminiRadioTitle(node));
        const modeId = safeModeId(node.getAttribute('data-mode-id'));
        return {
          label: parsed ? parsed.label : '',
          candidateId: parsed ? parsed.candidateId : null,
          modeId,
          generation: parsed ? parsed.generation : null,
          nativeName: parsed ? parsed.nativeName : null,
          enabled: node.getAttribute('aria-disabled') !== 'true',
          selected: node.getAttribute('aria-checked') === 'true'
        };
      });
      return { state: 'open', modes, truncated: radios.length > 16 };
    }, { state: 'unreadable', modes: [], truncated: false });
    const nativeModel = (model, options = {}) => safe(() => {
      const target = resolveRequestedGeminiTarget(model, options);
      if (!target) return null;
      const radios = geminiNativeModeRadios();
      // 1. Prioritize exact data-mode-id match when provided.
      if (target.targetModeId) {
        const byModeId = radios.filter(node => safeModeId(node.getAttribute('data-mode-id')) === target.targetModeId);
        if (byModeId.length === 1) return byModeId[0];
        if (byModeId.length > 1) return null;
        if (target.generation === null && !target.slug) return null;
      }
      // 2. Match exact (generation, nativeName/slug) when a generation is pinned.
      if (target.generation !== null && target.slug) {
        const byGenAndName = radios.filter(node => {
          const id = node.getAttribute('data-mode-id');
          if (!id) return false;
          if (target.requireArgonId && !target.targetModeId && id !== 'argon') return false;
          const parsed = parseGeminiNativeModelLabel(extractGeminiRadioTitle(node));
          return Boolean(parsed && parsed.generation === target.generation && parsed.slug === target.slug);
        });
        return byGenAndName.length === 1 ? byGenAndName[0] : null;
      }
      // 3. Normalized label / generation-less fallback when no generation was pinned.
      if (target.slug) {
        const parsedRadios = radios.map(node => ({
          node,
          parsed: parseGeminiNativeModelLabel(extractGeminiRadioTitle(node))
        })).filter(entry => Boolean(entry.node.getAttribute('data-mode-id') && entry.parsed));
        const exactGenLess = parsedRadios.filter(entry => entry.parsed.generation === null && entry.parsed.slug === target.slug);
        if (exactGenLess.length === 1) return exactGenLess[0].node;
        if (exactGenLess.length > 1) return null;
        const anyNormalized = parsedRadios.filter(entry => entry.parsed.slug === target.slug);
        return anyNormalized.length === 1 ? anyNormalized[0].node : null;
      }
      return null;
    }, null);
    const thinkingLabels = {
      low: ['low', 'thấp'], medium: ['medium', 'trung bình'], high: ['high', 'cao']
    };
    const KNOWN_GEMINI_SLUGS = new Set(['neon', 'hydrogen', 'carbon', 'argon']);
    const GEMINI_PICKER_ACTION_WORDS = new Set([
      'open', 'mode', 'picker', 'selector', 'menu', 'switch', 'choose', 'select', 'model', 'gemini',
      'mở', 'trình', 'chọn', 'chế', 'độ', 'mô', 'hình'
    ]);
    const extractGeminiEffortToken = rawText => {
      const normalized = cleanText(rawText).normalize('NFKC').replace(/\s+/g, ' ').trim();
      if (!normalized) return { effort: null, rest: '' };
      const lower = normalized.toLowerCase();
      // Match multi-word Vietnamese label ('trung bình') ahead of single-word effort labels.
      const effortPatterns = [
        ['medium', 'trung bình'],
        ['low', 'thấp'],
        ['high', 'cao'],
        ['medium', 'medium'],
        ['low', 'low'],
        ['high', 'high']
      ];
      for (const [effort, token] of effortPatterns) {
        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(^|[\\s,·•:()/|-])${escaped}(?=$|[\\s,·•:()/|-])`, 'iu');
        if (re.test(lower)) {
          const rest = normalized.replace(re, '$1').replace(/[\s,·•:()/|-]+$/g, '').replace(/\s+/g, ' ').trim();
          return { effort, rest };
        }
      }
      // Adjacent inline/flex spans in Gemini's closed picker button can render without a space
      // between the model name and capitalized localized thinking badge (e.g. "HydrogenCao",
      // "4 HydrogenHigh", "HydrogenTrung bình", "HydrogenThấp"). Match ONLY a case-sensitive
      // capitalized effort suffix directly after [a-z0-9] so lowercase model names ("cacao",
      // "shallow", "highway") are never split.
      const gluedPatterns = [
        ['medium', 'Trung bình'],
        ['medium', 'Trung Bình'],
        ['low', 'Thấp'],
        ['high', 'Cao'],
        ['medium', 'Medium'],
        ['low', 'Low'],
        ['high', 'High']
      ];
      for (const [effort, token] of gluedPatterns) {
        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`([a-z0-9])${escaped}(?=$|[\\s,·•:()/|-])`, 'u');
        if (re.test(normalized)) {
          const rest = normalized.replace(re, '$1').replace(/[\s,·•:()/|-]+$/g, '').replace(/\s+/g, ' ').trim();
          return { effort, rest };
        }
      }
      return { effort: null, rest: normalized };
    };
    const isValidClosedGeminiParsed = parsed => {
      if (!parsed || !parsed.slug || parsed.slug === 'gemini') return false;
      if (parsed.generation === null) {
        const words = parsed.slug.split('-');
        if (words.some(word => GEMINI_PICKER_ACTION_WORDS.has(word))) return false;
      }
      return true;
    };
    const parseClosedGeminiPickerText = (rawText, isAriaLabel = false) => {
      const normalized = cleanText(rawText).normalize('NFKC').replace(/\s+/g, ' ').trim();
      if (!normalized || normalized.length > 200) return null;
      const { effort, rest } = extractGeminiEffortToken(normalized);
      const candidates = [];
      const currentClause = /(?:hiện tại là|chế độ hiện tại\s*:|đang dùng\s*:?|currently|current mode\s*:|selected\s*:)\s*(.+)$/i.exec(rest);
      if (currentClause?.[1]) {
        const clause = currentClause[1].replace(/^gemini\s+/i, '').replace(/[.!?,;:]+$/g, '').trim();
        if (clause) candidates.push(clause);
      }
      if (!isAriaLabel) {
        const withoutPrefix = rest.replace(/^gemini\s+/i, '').replace(/[.!?,;:]+$/g, '').trim();
        if (withoutPrefix) candidates.push(withoutPrefix);
      }
      for (const candidate of candidates) {
        const parsed = parseGeminiNativeModelLabel(candidate);
        if (isValidClosedGeminiParsed(parsed)) {
          const model = KNOWN_GEMINI_SLUGS.has(parsed.slug) ? parsed.slug : (parsed.candidateId || parsed.slug);
          return { model, slug: parsed.slug, label: parsed.label, reasoningEffort: effort };
        }
      }
      const numberedMatch = /(?:^|\s)([2-9]|[1-9][0-9])\s+([A-Za-z][A-Za-z0-9-]{1,31})(?=$|[\s,·•:()/|-])/.exec(rest);
      if (numberedMatch) {
        const parsed = parseGeminiNativeModelLabel(`${numberedMatch[1]} ${numberedMatch[2]}`);
        if (isValidClosedGeminiParsed(parsed)) {
          const model = KNOWN_GEMINI_SLUGS.has(parsed.slug) ? parsed.slug : (parsed.candidateId || parsed.slug);
          return { model, slug: parsed.slug, label: parsed.label, reasoningEffort: effort };
        }
      }
      const knownMatch = /(?:^|[^a-z0-9-])(neon|hydrogen|carbon|argon)(?=$|[^a-z0-9-])/i.exec(rest);
      if (knownMatch) {
        const slug = knownMatch[1].toLowerCase();
        const label = slug[0].toUpperCase() + slug.slice(1);
        return { model: slug, slug, label, reasoningEffort: effort };
      }
      return null;
    };
    const isClosedPickerIconElement = node => {
      if (!node || node.nodeType !== 1) return false;
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'svg' || tag === 'script' || tag === 'style' || tag === 'mat-icon') return true;
      if (node.getAttribute?.('aria-hidden') === 'true') return true;
      const cls = String(node.className || '');
      return /\b(?:google-symbols|material-icons|material-symbols(?:-outlined|-rounded|-sharp)?)\b/i.test(cls);
    };
    const collectClosedPickerText = root => {
      const parts = [];
      const walk = node => {
        if (!node) return;
        if (node.nodeType === 3) {
          const text = cleanText(node.nodeValue || '');
          if (text) parts.push(text);
          return;
        }
        if (node.nodeType === 1) {
          if (node !== root && (isClosedPickerIconElement(node) || !visible(node))) return;
          if (node.childNodes && node.childNodes.length > 0) {
            for (const child of node.childNodes) walk(child);
          }
        }
      };
      if (root?.childNodes && root.childNodes.length > 0) walk(root);
      if (parts.length > 0) return cleanText(parts.join(' '));
      return cleanText(typeof root?.innerText === 'string' ? root.innerText : root?.textContent);
    };
    const isSpecificGeminiObserved = parsed => Boolean(
      parsed && (KNOWN_GEMINI_SLUGS.has(parsed.slug) || /^g\d+-/.test(String(parsed.model || '')))
    );
    const geminiClosedPickerSelection = () => safe(() => {
      const picker = modePicker();
      if (!picker || picker.isConnected === false || !visible(picker)) return null;
      const visibleText = collectClosedPickerText(picker);
      const ariaLabel = cleanText(picker.getAttribute?.('aria-label') || '');
      const fromVisible = visibleText ? parseClosedGeminiPickerText(visibleText, false) : null;
      const fromAria = ariaLabel ? parseClosedGeminiPickerText(ariaLabel, true) : null;
      let chosen = fromVisible || fromAria;
      if (fromVisible && fromAria && !isSpecificGeminiObserved(fromVisible) && isSpecificGeminiObserved(fromAria) &&
          typeof fromVisible.slug === 'string' && fromVisible.slug.startsWith(fromAria.slug)) {
        chosen = fromAria;
      }
      if (!chosen) return null;
      const effort = chosen.reasoningEffort || fromVisible?.reasoningEffort || fromAria?.reasoningEffort ||
        extractGeminiEffortToken(visibleText).effort || extractGeminiEffortToken(ariaLabel).effort || null;
      return {
        model: chosen.model,
        slug: chosen.slug,
        label: chosen.label,
        reasoningEffort: effort
      };
    }, null);
    const thinkingRoot = () => safe(() => {
      const trigger = nativeThinkingTrigger();
      if (!trigger) return null;
      const id = trigger.getAttribute('aria-controls');
      if (id && id.length <= 150) {
        // Some builds expose an explicitly linked dynamic submenu.
        const linked = document.getElementById?.(id);
        if (linked && visible(linked)) return linked;
      }
      // Gemini 2026-11-16 native Angular layout has NO aria-controls, even
      // after expansion. Its three Thinking radios are children of separate
      // DIVs under the *same* native gem-menu as this expanded trigger.
      // Refuse a closed/ambiguous menu or a stray global radio; never use the
      // mode radios themselves as proof of Thinking.
      if (trigger.getAttribute('aria-expanded') !== 'true') return null;
      const menu = trigger.closest?.('gem-menu[role="menu"], [role="menu"]');
      if (!menu || !visible(menu)) return null;
      const levels = nativeRadios(menu).filter(node => !node.hasAttribute('data-mode-id'));
      if (levels.length !== 3 || levels.filter(node => node.getAttribute('aria-checked') === 'true').length !== 1) return null;
      const matches = ['low', 'medium', 'high'].map(level => levels.filter(node =>
        thinkingLabels[level].some(label => {
          const value = cleanText(node.textContent).toLowerCase();
          return value === label || value.startsWith(`${label} `) || value.startsWith(`${label}\n`);
        })));
      return matches.every(rows => rows.length === 1) ? menu : null;
    }, null);
    const nativeThinking = level => safe(() => {
      const root = thinkingRoot();
      if (!root) return null;
      const labels = thinkingLabels[level] || [];
      const matches = nativeRadios(root).filter(node => !node.hasAttribute('data-mode-id') &&
        labels.some(label => {
          const value = cleanText(node.textContent).toLowerCase();
          return value === label || value.startsWith(`${label} `) || value.startsWith(`${label}\n`);
        }));
      return matches.length === 1 ? matches[0] : null;
    }, null);
    const nativeThinkingTrigger = () => safe(() => {
      const found = safeRuleQueryAll(document, 'thinkingTrigger')
        .filter(node => visible(node) && node.isConnected !== false);
      if (found.length === 1) return found[0];
      if (found.length > 1) return null;
      // Gemini's new desktop/mobile DOM dropped value=thinking_level. Require
      // one uniquely labelled provider menuitem INSIDE the exact mode menu.
      const root = nativeModeMenu();
      if (!root) return null;
      const modern = safeQueryAll(root, 'gem-menu-item[role="menuitem"]')
        .filter(node => visible(node) && node.isConnected !== false)
        .filter(node => /^(?:Cấp độ tư duy|Thinking level)(?:\s|$)/i
          .test(cleanText(node.textContent).normalize('NFKC').replace(/\s+/g, ' ').trim()));
      return modern.length === 1 ? modern[0] : null;
    }, null);
    const awaitNative = (read, current, timeoutMs = 3000) => new Promise(resolve => {
      let done = false;
      let timer;
      let poll;
      const finish = value => {
        if (done) return;
        done = true;
        observer?.disconnect();
        clearTimeout(timer);
        clearInterval(poll);
        resolve(value);
      };
      const check = () => {
        if (!current()) return finish(null);
        const value = read();
        if (value) finish(value);
      };
      const observer = typeof MutationObserver === 'function' ? new MutationObserver(check) : null;
      observer?.observe(document.documentElement, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['class', 'data-visible', 'aria-expanded', 'aria-checked', 'aria-controls', 'aria-hidden', 'aria-pressed', 'aria-selected', 'aria-busy', 'aria-describedby', 'aria-label', 'disabled', 'aria-disabled', 'data-file-name', 'title'] });
      timer = setTimeout(() => finish(null), timeoutMs);
      // Angular can commit a state update after a menu re-render without a
      // matching mutation on the currently observed subtree. Bounded polling
      // is a *read-only* verification fallback, not permission to Send.
      poll = setInterval(check, 30);
      check();
    });
    const isModePillConfirmed = node => Boolean(
      node && visible(node) && node.isConnected !== false && (
        node.getAttribute?.('aria-pressed') === 'true' ||
        node.getAttribute?.('aria-checked') === 'true' ||
        node.getAttribute?.('aria-selected') === 'true'
      )
    );
    const findGeminiChatModePill = mode => safe(() => {
      if (mode !== 'chat' && mode !== 'task') return null;
      const ruleKey = mode === 'chat' ? 'chatModePill' : 'taskModePill';
      const byRule = safeRuleQueryAll(document, ruleKey)
        .filter(node => visible(node) && node.isConnected !== false && !hasForbiddenErrorAncestor(node) && !insideStandardTurn(node));
      if (byRule.length === 1) return byRule[0];
      if (byRule.length > 1) return null;
      const allowedLabels = new Set(activeRuleList(mode === 'chat' ? 'chatModeLabels' : 'taskModeLabels')
        .map(item => String(item || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase())
        .filter(Boolean));
      const candidates = [
        ...safeQueryAll(document, 'button, [role="tab"], [role="radio"], mat-chip-option'),
        ...safeQueryAll(document, 'button')
      ];
      const seen = new Set();
      const matched = [];
      for (const node of candidates) {
        if (!node || seen.has(node)) continue;
        seen.add(node);
        if (!visible(node) || node.isConnected === false || hasForbiddenErrorAncestor(node) || insideStandardTurn(node)) continue;
        const textLabel = cleanText(typeof node.innerText === 'string' ? node.innerText : node.textContent).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
        const ariaLabel = cleanText(node.getAttribute?.('aria-label') || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
        if (allowedLabels.has(textLabel) || allowedLabels.has(ariaLabel)) matched.push(node);
      }
      return matched.length === 1 ? matched[0] : null;
    }, null);
    const geminiChatMode = () => safe(() => {
      const taskPill = findGeminiChatModePill('task');
      if (isModePillConfirmed(taskPill)) return 'task';
      const chatPill = findGeminiChatModePill('chat');
      if (isModePillConfirmed(chatPill)) return 'chat';
      return null;
    }, null);
    const selectGeminiChatMode = async (mode, stillCurrent = () => true, options = {}) => {
      if (mode !== 'chat' && mode !== 'task') return false;
      if (!stillCurrent()) return false;
      const initialPath = String(location.pathname || '');
      const current = () => Boolean(stillCurrent()) && String(location.pathname || '') === initialPath;
      const pill = findGeminiChatModePill(mode);
      if (!pill || !visible(pill) || pill.disabled || pill.getAttribute?.('aria-disabled') === 'true') return false;
      if (isModePillConfirmed(pill)) return true;
      try { pill.click(); } catch { return false; }
      const timeoutMs = Number.isFinite(options?.timeoutMs)
        ? Math.max(50, Math.min(5000, options.timeoutMs)) : 2500;
      const confirmed = await awaitNative(() => {
        const updated = findGeminiChatModePill(mode);
        return isModePillConfirmed(updated) ? updated : null;
      }, current, timeoutMs);
      return Boolean(confirmed && current());
    };
    const isOverlayDialogOpen = () => safe(() => safeQueryAll(document,
      '.cdk-overlay-container [role="dialog"], .cdk-overlay-container [role="alertdialog"]')
      .some(node => visible(node) && node.isConnected !== false), false);
    const isModeOverlayOpen = () => Boolean(
      thinkingRoot() || nativeModeMenu() || nativeModeMenuState() === 'open' ||
      geminiNativeModeRadios().length > 0
    );
    const clickUniqueModeBackdrop = () => safe(() => {
      if (!isModeOverlayOpen() || isOverlayDialogOpen()) return false;
      const backdrops = safeQueryAll(document, '.cdk-overlay-container .cdk-overlay-backdrop')
        .filter(node => visible(node) && node.isConnected !== false);
      // Angular Material CDK mounts 1 backdrop for the Mode menu and up to 2 when the
      // nested Thinking submenu is open. Click the topmost overlay backdrop safely.
      if (backdrops.length < 1 || backdrops.length > 2) return false;
      backdrops[backdrops.length - 1].click();
      return true;
    }, false);
    const dispatchEscapeDismiss = ({ preferRootMenu = false } = {}) => safe(() => {
      const target = (preferRootMenu ? null : thinkingRoot()) || nativeModeMenu() || modePicker() ||
        document.activeElement || document.body || document;
      const KeyEvent = target?.ownerDocument?.defaultView?.KeyboardEvent ||
        (typeof KeyboardEvent === 'function' ? KeyboardEvent : null);
      if (!target?.dispatchEvent || !KeyEvent) return;
      target.dispatchEvent(new KeyEvent('keydown', {
        key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true
      }));
    }, undefined);
    // Non-destructively clears a stuck/empty mode overlay (e.g. stale aria-expanded="true"
    // or leftover nested Thinking submenu with 0 visible [data-mode-id] radios). Never clicks
    // any model or effort radio, and fails closed if a modal dialog is visible.
    const resetStuckEmptyModeMenu = async current => {
      if (!current() || isOverlayDialogOpen()) return false;
      const populated = () => nativeModeMenuState() === 'open' && geminiNativeModeRadios().length > 0;
      const closed = () => nativeModeMenuState() === 'closed' && !isModeOverlayOpen();
      const settled = () => populated() || closed();
      for (let esc = 0; esc < 2 && current() && !settled(); esc++) {
        const hadThinking = Boolean(thinkingRoot());
        dispatchEscapeDismiss({ preferRootMenu: esc > 0 });
        if (settled()) break;
        await awaitNative(
          () => (settled() || (esc === 0 && hadThinking && !thinkingRoot())) ? true : null,
          current, 250
        );
      }
      if (!current()) return false;
      if (!settled() && clickUniqueModeBackdrop()) {
        await awaitNative(() => settled() ? true : null, current, 350);
      }
      if (!current()) return false;
      if (!settled() && !isOverlayDialogOpen() && nativeModeMenuState() === 'open') {
        const btn = modePicker();
        if (btn && visible(btn) && btn.isConnected !== false) {
          btn.click();
          await awaitNative(() => settled() ? true : null, current, 400);
        }
      }
      return Boolean(current() && settled());
    };
    const openNativeModeMenu = async current => {
      if (!current()) return false;
      if (geminiNativeModeRadios().length > 0 && nativeModeMenuState() === 'open') return true;
      // A prior turn (e.g. after Compact & Resume or Thinking submenu dismissal) can leave
      // aria-expanded="true" or an empty/nested overlay with 0 visible mode radios. Briefly
      // allow legitimate Angular population first; if still empty, dismiss non-destructively
      // once before clicking the picker open.
      if (isModeOverlayOpen() && geminiNativeModeRadios().length === 0) {
        if (await awaitNative(() => nativeModeMenuState() === 'open' && geminiNativeModeRadios().length ? true : null, current, 450)) {
          return true;
        }
        if (!current() || !await resetStuckEmptyModeMenu(current)) return false;
        if (geminiNativeModeRadios().length > 0 && nativeModeMenuState() === 'open') return true;
      }
      // Immediately after an Angular Thinking selection the native button can
      // report collapsed while its click handler is still settling. One click
      // can be ignored, or open an empty/nested overlay on a resumed/woken tab.
      // Retry only the *same provider-owned picker control*; never click a radio.
      let resetAfterEmptyClick = false;
      for (let attempt = 0; attempt < 2 && current(); attempt++) {
        const button = modePicker();
        if (!button || !visible(button) || button.isConnected === false) return false;
        if (nativeModeMenuState() === 'open') {
          if (await awaitNative(() => geminiNativeModeRadios().length ? true : null, current, 450)) return true;
          if (!current() || resetAfterEmptyClick || !await resetStuckEmptyModeMenu(current)) return false;
          resetAfterEmptyClick = true;
          if (geminiNativeModeRadios().length > 0 && nativeModeMenuState() === 'open') return true;
          continue;
        }
        if (nativeModeMenuState() !== 'closed') return false;
        button.click();
        if (await awaitNative(() => nativeModeMenuState() === 'open' && geminiNativeModeRadios().length ? true : null, current, 1800)) return true;
        if (!current()) return false;
        if (nativeModeMenuState() !== 'closed' || isModeOverlayOpen()) {
          if (attempt === 0 && !resetAfterEmptyClick && await resetStuckEmptyModeMenu(current)) {
            resetAfterEmptyClick = true;
            if (geminiNativeModeRadios().length > 0 && nativeModeMenuState() === 'open') return true;
            await new Promise(resolve => setTimeout(resolve, 160));
            continue;
          }
          return false;
        }
        await new Promise(resolve => setTimeout(resolve, 160));
      }
      return false;
    };
    const openNativeThinkingMenu = async current => {
      for (let attempt = 0; attempt < 2 && current(); attempt++) {
        if (!await openNativeModeMenu(current)) return false;
        const trigger = await awaitNative(() => nativeThinkingTrigger(), current, 1000);
        if (!trigger || trigger.getAttribute('aria-disabled') === 'true') return false;
        if (thinkingRoot() && nativeRadios(thinkingRoot()).length) return true;
        trigger.click();
        if (await awaitNative(() => thinkingRoot() && nativeRadios(thinkingRoot()).length, current, 1800)) return true;
        if (!current()) return false;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      return false;
    };
    // A Thinking radio can commit its checked state *before* Angular finishes
    // closing the popup. Never mistake the old still-mounted submenu for a
    // freshly reopened verification surface, or toggle its trigger mid-close.
    const reopenNativeThinkingMenu = async (current, { expectAutoClose = true } = {}) => {
      if (!current()) return false;
      const closed = () => nativeModeMenuState() === 'closed' &&
        geminiNativeModeRadios().length === 0 &&
        !thinkingRoot();
      if (expectAutoClose && !closed()) {
        await awaitNative(() => closed() ? true : null, current, 250);
      }
      if (!current()) return false;
      // In Angular Material CDK overlays with a nested Thinking submenu open,
      // clicking modePicker() underneath the overlay backdrop stalls for the full
      // timeout. Dismiss via unique backdrop or non-destructive Escape FIRST
      // (never clicking any model or effort radio), then fall back to modePicker().
      if (!closed() && clickUniqueModeBackdrop()) {
        await awaitNative(() => closed() ? true : null, current, 350);
      }
      for (let esc = 0; esc < 2 && current() && !closed(); esc++) {
        const hadThinking = Boolean(thinkingRoot());
        dispatchEscapeDismiss({ preferRootMenu: esc > 0 });
        await awaitNative(
          () => (closed() || (esc === 0 && hadThinking && !thinkingRoot())) ? true : null,
          current, 300
        );
        if (closed()) break;
      }
      if (!current()) return false;
      if (!closed()) {
        const button = modePicker();
        // Only a uniquely mounted, visibly expanded native picker may be
        // dismissed by its own button. No model or effort radio is clicked.
        if (button && visible(button) && nativeModeMenuState() === 'open') {
          button.click();
          await awaitNative(() => closed() ? true : null, current, 400);
        }
      }
      if (!current() || !closed()) return false;
      return !!(await openNativeThinkingMenu(current));
    };
    const dismissModePicker = async () => {
      try {
        if (!isModeOverlayOpen()) return;
        const startPath = String(location.pathname || '');
        const stillHere = () => String(location.pathname || '') === startPath;
        // Clicking the unique CDK overlay backdrop dismisses nested Thinking + Mode
        // menus in a single Angular Material tick without multi-Escape round-trips.
        if (clickUniqueModeBackdrop()) {
          await awaitNative(() => !isModeOverlayOpen() ? true : null, stillHere, 200);
          if (!stillHere() || !isModeOverlayOpen()) return;
        }
        for (let esc = 0; esc < 2 && stillHere() && isModeOverlayOpen(); esc++) {
          const hadThinking = Boolean(thinkingRoot());
          dispatchEscapeDismiss({ preferRootMenu: esc > 0 });
          if (!isModeOverlayOpen()) return;
          await awaitNative(
            () => (!isModeOverlayOpen() || (esc === 0 && hadThinking && !thinkingRoot())) ? true : null,
            stillHere, 100
          );
        }
        if (!stillHere() || !isModeOverlayOpen()) return;
        if (!isOverlayDialogOpen() && nativeModeMenuState() === 'open') {
          const btn = modePicker();
          if (btn && visible(btn) && btn.isConnected !== false) {
            btn.click();
            await awaitNative(() => !isModeOverlayOpen() ? true : null, stillHere, 200);
          }
        }
      } catch { /* Non-destructive cleanup must never mask selection outcome. */ }
    };
    let geminiModelSelectionWhy = '';
    const selectGeminiModelSettings = async (model, effort, stillCurrent = () => true, diagnostic, options = {}) => {
      geminiModelSelectionWhy = '';
      const initialDiagnosticPath = String(location.pathname || '');
      const diagnosticStarted = Date.now();
      const findTargetMode = () => nativeModel(model, options);
      const safePairModel = String(model || options?.targetModeId || 'gemini').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 80) || 'gemini';
      const safeRequestedModel = model === null || model === undefined ? null : String(model).slice(0, 80);
      const requireThinking = options?.requireThinking !== false;
      const report = (phase, extra = null) => {
        if (typeof diagnostic !== 'function') return;
        const picker = modePicker();
        const inventory = geminiModelInventory();
        const modelRadio = findTargetMode();
        const thinkingTrigger = nativeThinkingTrigger();
        const level = effort ? nativeThinking(effort) : null;
        // Surface state only: never emit prompt, identity, raw URL, or user text.
        const snapshot = {
          provider: 'gemini', phase, model, effort,
          ...(extra && typeof extra === 'object' ? extra : {}),
          sameRoute: String(location.pathname || '') === initialDiagnosticPath,
          ownerCurrent: Boolean(stillCurrent()),
          menuMounted: Boolean(picker?.isConnected),
          menuExpanded: nativeModeMenuState() === 'open' ? 'true' :
            nativeModeMenuState() === 'closed' ? 'false' : null,
          modeRadioVisible: Boolean(modelRadio),
          modeChecked: modelRadio?.getAttribute('aria-checked') || null,
          thinkingTriggerVisible: Boolean(thinkingTrigger),
          thinkingExpanded: thinkingTrigger?.getAttribute('aria-expanded') || null,
          thinkingRadioVisible: Boolean(level),
          thinkingChecked: level?.getAttribute('aria-checked') || null,
          editorWritable: composerWritable(),
          nativeInventory: inventory
        };
        // The app's /commands/step endpoint already validates a strict,
        // passive ModelSelectionDiagnostic. Supply that *separately* from the
        // richer local native snapshot so telemetry can be recorded without
        // weakening the bridge schema or affecting the Send lease.
        const failed = phase.endsWith('_failed') || phase === 'destination_changed' ||
          phase === 'composer_changed_after_selection' || phase === 'picker_or_composer_unavailable' ||
          phase === 'composer_draft_appeared' || phase === 'native_mode_unavailable' ||
          phase === 'native_thinking_unavailable' || phase === 'native_mode_not_selected' ||
          phase === 'native_thinking_not_selected' || phase === 'mode_or_destination_changed_after_thinking' ||
          phase === 'thinking_menu_unavailable' || phase === 'mode_menu_unavailable' || phase === 'invalid_request';
        const confirmed = phase === 'verified';
        const bridgePhase = phase === 'model-opening' ? 'open' :
          phase === 'model-reopening' ? 'select-version' :
          confirmed ? 'close' : 'select-effort';
        const encodedState = [
          `menu-${snapshot.menuExpanded || 'none'}`,
          `mode-${snapshot.modeChecked || 'none'}`,
          `think-${snapshot.thinkingExpanded || 'none'}`,
          `high-${snapshot.thinkingChecked || 'none'}`,
          `owner-${snapshot.ownerCurrent ? 'yes' : 'no'}`,
          `route-${snapshot.sameRoute ? 'yes' : 'no'}`,
          `editor-${snapshot.editorWritable ? 'yes' : 'no'}`
        ].join(':');
        const resolvedEffort = ['low', 'medium', 'high'].includes(effort) ? effort : 'medium';
        const bridgeTrace = {
          attempt: 1, phase: bridgePhase,
          outcome: failed ? 'failed' : confirmed ? 'confirmed' : 'pending',
          failure: failed ? (snapshot.ownerCurrent ? 'unknown' : 'owner-lost') : null,
          failedPhase: failed ? bridgePhase : null, failedVersion: failed ? phase : null,
          requested: { model: safeRequestedModel, effort: ['low', 'medium', 'high'].includes(effort) ? effort : null },
          resolved: confirmed ? { model: safePairModel, effort: resolvedEffort } : null,
          before: null, selected: null, after: confirmed ? { model: safePairModel, effort: resolvedEffort } : null,
          targetVersion: phase, observedVersion: encodedState,
          restore: 'not-needed', closed: null, offered: [], offeredTruncated: false,
          geminiModes: inventory.state === 'open' ? inventory.modes.map(item => ({
            candidateId: item.candidateId, enabled: item.enabled, selected: item.selected
          })) : [],
          geminiModesTruncated: inventory.truncated,
          elapsedMs: Math.min(600000, Math.max(0, Date.now() - diagnosticStarted)),
          visibility: document.visibilityState === 'hidden' ? 'hidden' : 'visible'
        };
        try { diagnostic(snapshot, bridgeTrace); } catch {}
      };
      const refuse = reason => { geminiModelSelectionWhy = reason; report(reason); return false; };
      if (!model && !effort && !options?.targetModeId) return stillCurrent();
      const target = resolveRequestedGeminiTarget(model, options);
      if (!target || (requireThinking ? !['low', 'medium', 'high'].includes(effort) : (effort && !['low', 'medium', 'high'].includes(effort)))) {
        return refuse('invalid_request');
      }
      if (!stillCurrent()) return refuse('destination_changed');
      const initialPath = String(location.pathname || '');
      const sameRoute = () => stillCurrent() && String(location.pathname || '') === initialPath;
      const hydrationBudget = Number.isFinite(options?.hydrationTimeoutMs)
        ? Math.max(0, Math.min(18000, options.hydrationTimeoutMs)) : 18000;
      const undisturbed = () => sameRoute() && !composerAuthoredText().trim();
      const button = await awaitNative(() => {
        const candidate = modePicker();
        return candidate && visible(candidate) && composerWritable() ? candidate : null;
      }, undisturbed, hydrationBudget);
      if (composerAuthoredText().trim()) return refuse('composer_draft_appeared');
      if (!sameRoute()) return refuse('destination_changed');
      if (!button || !button.isConnected || !visible(button) || !composerWritable()) return refuse('picker_or_composer_unavailable');
      const current = () => stillCurrent() && String(location.pathname || '') === initialPath &&
        modePicker()?.isConnected !== false;
      try {
        // Live closed-picker verification (opt-in via allowClosedPickerFastPath):
        // confirm in 0 clicks ONLY when the live visible picker button ITSELF proves BOTH
        // the exact requested model AND the exact requested effort (e.g. "Hydrogen Cao"),
        // with no high-demand fallback banner. If either model or effort is absent or
        // ambiguous on the closed pill, fall straight through to full open-menu verification.
        if (options?.allowClosedPickerFastPath === true && !isModeOverlayOpen() &&
            nativeModeMenuState() === 'closed' && !geminiHighDemandFallback()) {
          const closed = geminiClosedPickerSelection();
          const closedParsed = closed?.label ? parseGeminiNativeModelLabel(closed.label) : null;
          const modelMatches = Boolean(
            closed && target.slug && closed.slug === target.slug &&
            (target.generation === null || KNOWN_GEMINI_SLUGS.has(target.slug) || closedParsed?.generation === target.generation) &&
            (!options?.targetModeId || KNOWN_GEMINI_SLUGS.has(target.slug))
          );
          const effortMatches = !effort || closed?.reasoningEffort === effort;
          if (modelMatches && effortMatches && current() && composerWritable() && !composerAuthoredText().trim()) {
            report('verified', { closedFastPath: true });
            return true;
          }
        }
        report('model-opening');
        if (!await openNativeModeMenu(current)) return refuse('mode_menu_unavailable');
        const mode = await awaitNative(() => findTargetMode(), current);
        if (!mode || mode.getAttribute('aria-disabled') === 'true' || !current()) return refuse('native_mode_unavailable');
        let modeClicked = false;
        let provenMode = null;
        if (mode.getAttribute('aria-checked') !== 'true') {
          modeClicked = true;
          mode.click();
          await awaitNative(() => {
            if (findTargetMode()?.getAttribute('aria-checked') === 'true') return true;
            return !findTargetMode() ? true : null;
          }, current, 1200);
          // A click often closes and re-renders the Angular menu. Re-fetch nodes.
          report('model-reopening');
          if (!await openNativeModeMenu(current)) return refuse('mode_menu_reopen_failed');
          provenMode = await awaitNative(() => {
            const selected = findTargetMode();
            return selected?.getAttribute('aria-checked') === 'true' ? selected : null;
          }, current, 1500);
          if (!provenMode && current()) {
            // Cold-hydrated Angular mode menus occasionally drop the first radio click; retry once while open.
            const retryMode = findTargetMode();
            if (retryMode && retryMode.getAttribute('aria-disabled') !== 'true' && retryMode.getAttribute('aria-checked') !== 'true') {
              retryMode.click();
              await awaitNative(() => {
                if (findTargetMode()?.getAttribute('aria-checked') === 'true') return true;
                return !findTargetMode() ? true : null;
              }, current, 1200);
              if (await openNativeModeMenu(current)) {
                provenMode = await awaitNative(() => {
                  const selected = findTargetMode();
                  return selected?.getAttribute('aria-checked') === 'true' ? selected : null;
                }, current, 2000);
              }
            }
          }
        } else {
          // Mode radio is already aria-checked="true" in the live open menu: verify directly
          // without forcing an extra menu reopen round-trip.
          provenMode = findTargetMode()?.getAttribute('aria-checked') === 'true' ? findTargetMode() : null;
        }
        if (!provenMode) return refuse('native_mode_not_selected');
        if (effort) {
          report('thinking-opening');
          if (!await openNativeThinkingMenu(current)) return refuse('thinking_menu_unavailable');
          const desiredLevel = await awaitNative(() => nativeThinking(effort), current);
          if (!desiredLevel || desiredLevel.getAttribute('aria-disabled') === 'true' || !current()) return refuse('native_thinking_unavailable');
          let thinkingClicked = false;
          if (desiredLevel.getAttribute('aria-checked') !== 'true') {
            thinkingClicked = true;
            desiredLevel.click();
            report('thinking-clicked');
            await awaitNative(() => {
              if (nativeThinking(effort)?.getAttribute('aria-checked') === 'true') return true;
              return !findTargetMode() ? true : null;
            }, current, 1200);
            report('thinking-reopening');
            if (!await reopenNativeThinkingMenu(current, { expectAutoClose: true })) return refuse('thinking_menu_reopen_failed');
            const provenLevel = await awaitNative(() => {
              const level = nativeThinking(effort);
              return level?.getAttribute('aria-checked') === 'true' ? level : null;
            }, current, 3000);
            if (!provenLevel) return refuse('native_thinking_not_selected');
            if (!findTargetMode() || findTargetMode().getAttribute('aria-checked') !== 'true' || !current()) return refuse('mode_or_destination_changed_after_thinking');
          } else {
            // Desired effort is already aria-checked="true" in the live open Thinking menu:
            // re-read live checked state for both effort and mode directly instead of executing
            // a redundant close + backdrop stall + reopen verification cycle.
            const liveLevel = nativeThinking(effort);
            if (!liveLevel || liveLevel.getAttribute('aria-checked') !== 'true') return refuse('native_thinking_not_selected');
            if (!findTargetMode() || findTargetMode().getAttribute('aria-checked') !== 'true' || !current()) return refuse('mode_or_destination_changed_after_thinking');
          }
        }
        if (current() && !composerWritable()) {
          await awaitNative(() => composerWritable() ? true : null, current, 3000);
        }
        if (!current()) return refuse('destination_changed');
        if (!composerWritable() || composerAuthoredText().trim()) return refuse('composer_changed_after_selection');
        report('verified');
        return true;
      } finally { await dismissModePicker(); }
    };

    const isVisibleElement = node => safe(() => {
      if (!node || node.isConnected === false ||
          node.closest?.('[hidden], [aria-hidden="true"], [inert]')) return false;
      if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false;
      if (typeof getComputedStyle === 'function') {
        try {
          const style = getComputedStyle(node);
          if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) return false;
        } catch { /* mock DOM without getComputedStyle */ }
      }
      return true;
    }, false);
    const nodeText = node => cleanText(typeof node?.innerText === 'string' && node.innerText ? node.innerText : node?.textContent);

    // ── Gemini Web /usage 5-hour & weekly quota snapshot ──────────────────────
    const USAGE_FIVE_HOUR_RE = /mức sử dụng hiện tại|current usage|current limit|5[- ]?hour|5\s*giờ/i;
    const USAGE_WEEKLY_RE = /hạn mức hằng tuần|hạn mức hàng tuần|weekly limit|weekly usage|7[- ]?day|1[- ]?week/i;
    const USAGE_UPSELL_RE = /\b(?:upgrade|get|try|switch to|nâng cấp|mua|dùng thử)\b/i;
    const USAGE_MONTHS = {
      jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
      may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
      sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11
    };
    const parseUsagePercentNumber = raw => {
      if (raw === null || raw === undefined || raw === '') return null;
      const num = Number(String(raw).trim().replace(',', '.'));
      if (!Number.isFinite(num) || num < 0 || num > 100) return null;
      return Math.round(num * 10) / 10;
    };
    const applyMeridiem = (hourRaw, meridiemRaw) => {
      let hour = Number(hourRaw);
      if (!Number.isInteger(hour) || hour < 0) return null;
      const mer = String(meridiemRaw || '').trim().toUpperCase();
      if (mer === 'PM' || mer === 'CH') {
        if (hour < 1 || hour > 12) return null;
        if (hour < 12) hour += 12;
      } else if (mer === 'AM' || mer === 'SA') {
        if (hour < 1 || hour > 12) return null;
        if (hour === 12) hour = 0;
      } else if (hour > 23) {
        return null;
      }
      return hour;
    };
    const buildValidatedDateMs = (year, monthIdx, day, hour, minute, now) => {
      if (!Number.isInteger(monthIdx) || monthIdx < 0 || monthIdx > 11 ||
          !Number.isInteger(day) || day < 1 || day > 31 ||
          hour === null || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
      const d = new Date(year, monthIdx, day, hour, minute, 0, 0);
      if (d.getFullYear() !== year || d.getMonth() !== monthIdx || d.getDate() !== day) return null;
      const ts = d.getTime();
      if (!Number.isFinite(ts) || ts <= 0) return null;
      if (ts < now - 86_400_000 || ts > now + 14 * 86_400_000) return null;
      return ts;
    };
    const buildFlexibleMonthDayMs = (explicitYear, monthIdx, day, hour, minute, now) => {
      const baseYear = explicitYear ? Number(explicitYear) : new Date(now).getFullYear();
      if (explicitYear) return buildValidatedDateMs(baseYear, monthIdx, day, hour, minute, now);
      for (const candidateYear of [baseYear, baseYear + 1, baseYear - 1]) {
        const ts = buildValidatedDateMs(candidateYear, monthIdx, day, hour, minute, now);
        if (ts !== null) return ts;
      }
      return null;
    };
    const parseUsageReset = (rawText, now) => {
      const cleaned = cleanText(rawText);
      if (!cleaned) return { resetAt: null, resetLabel: null };
      const lines = cleaned.split(/\n+/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
      let resetLine = lines.find(line => /đặt lại|resets?/i.test(line)) || '';
      if (resetLine) {
        const trimmed = /(?:đặt lại|resets?)[^\n\r·|]{1,100}/i.exec(resetLine);
        if (trimmed) resetLine = trimmed[0].replace(/\s+/g, ' ').trim();
      } else {
        const inline = /(?:đặt lại|resets?)[^\n\r·|]{1,100}/i.exec(cleaned);
        if (inline) resetLine = inline[0].replace(/\s+/g, ' ').trim();
      }
      if (!resetLine) return { resetAt: null, resetLabel: null };
      const resetLabel = resetLine.slice(0, 120);
      const nowDate = new Date(now);
      let resetAt = null;

      // 1. Vietnamese date + time: "Đặt lại vào 8 thg 12 lúc 12:01"
      const viDate = /đặt lại(?:\s+vào)?\s+(\d{1,2})\s+th(?:g|áng)\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?\s+lúc\s+(\d{1,2})[:.](\d{2})(?:\s*([AP]M|SA|CH))?/i.exec(resetLine);
      if (viDate) {
        const day = Number(viDate[1]);
        const month = Number(viDate[2]) - 1;
        const hour = applyMeridiem(viDate[4], viDate[6]);
        const minute = Number(viDate[5]);
        resetAt = buildFlexibleMonthDayMs(viDate[3], month, day, hour, minute, now);
      }

      // 2. Vietnamese relative duration: "Đặt lại sau 3 giờ 20 phút"
      if (resetAt === null) {
        const viRel = /đặt lại\s+(?:sau|trong)\s+((?:\d+\s*(?:ngày|giờ|tiếng|phút|d|h|m)\s*)+)/i.exec(resetLine);
        if (viRel) {
          let totalMs = 0;
          const unitRe = /(\d+)\s*(ngày|giờ|tiếng|phút|d|h|m)/gi;
          let m;
          while ((m = unitRe.exec(viRel[1])) !== null) {
            const val = Number(m[1]);
            const u = m[2].toLowerCase();
            if (u === 'ngày' || u === 'd') totalMs += val * 86_400_000;
            else if (u === 'giờ' || u === 'tiếng' || u === 'h') totalMs += val * 3_600_000;
            else if (u === 'phút' || u === 'm') totalMs += val * 60_000;
          }
          if (totalMs > 0 && totalMs <= 14 * 86_400_000) resetAt = now + totalMs;
        }
      }

      // 3. Vietnamese time-only: "Đặt lại lúc 11:01"
      if (resetAt === null) {
        const viTime = /đặt lại(?:\s+vào)?\s+lúc\s+(\d{1,2})[:.](\d{2})(?:\s*([AP]M|SA|CH))?/i.exec(resetLine);
        if (viTime) {
          const hour = applyMeridiem(viTime[1], viTime[3]);
          const minute = Number(viTime[2]);
          if (hour !== null && Number.isInteger(minute) && minute >= 0 && minute <= 59) {
            const candidate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), hour, minute, 0, 0);
            if (candidate.getTime() <= now - 60_000) candidate.setDate(candidate.getDate() + 1);
            const ts = candidate.getTime();
            if (Number.isFinite(ts) && ts > now - 86_400_000 && ts <= now + 14 * 86_400_000) resetAt = ts;
          }
        }
      }

      // 4. English date + time: "Resets Dec 8 at 12:01 PM" / "Resets on 8 Dec, 12:01"
      if (resetAt === null) {
        const enDate = /resets?(?:\s+on)?\s+([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:\s+at|,)?\s+(\d{1,2}):(\d{2})(?:\s*([AP]M))?/i.exec(resetLine);
        if (enDate) {
          const month = USAGE_MONTHS[enDate[1].toLowerCase()];
          const day = Number(enDate[2]);
          const hour = applyMeridiem(enDate[4], enDate[6]);
          const minute = Number(enDate[5]);
          if (month !== undefined) resetAt = buildFlexibleMonthDayMs(enDate[3], month, day, hour, minute, now);
        }
      }
      if (resetAt === null) {
        const enDateDayFirst = /resets?(?:\s+on)?\s+(\d{1,2})\s+([A-Za-z]{3,9})\.?(?:,?\s+(\d{4}))?(?:\s+at|,)?\s+(\d{1,2}):(\d{2})(?:\s*([AP]M))?/i.exec(resetLine);
        if (enDateDayFirst) {
          const day = Number(enDateDayFirst[1]);
          const month = USAGE_MONTHS[enDateDayFirst[2].toLowerCase()];
          const hour = applyMeridiem(enDateDayFirst[4], enDateDayFirst[6]);
          const minute = Number(enDateDayFirst[5]);
          if (month !== undefined) resetAt = buildFlexibleMonthDayMs(enDateDayFirst[3], month, day, hour, minute, now);
        }
      }

      // 5. English relative duration: "Resets in 3h 20m"
      if (resetAt === null) {
        const enRel = /resets?\s+in\s+((?:\d+\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:ins?|inutes?)?)\s*)+)/i.exec(resetLine);
        if (enRel) {
          let totalMs = 0;
          const unitRe = /(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:ins?|inutes?)?)/gi;
          let m;
          while ((m = unitRe.exec(enRel[1])) !== null) {
            const val = Number(m[1]);
            const u = m[2].toLowerCase();
            if (u.startsWith('d')) totalMs += val * 86_400_000;
            else if (u.startsWith('h')) totalMs += val * 3_600_000;
            else if (u.startsWith('m')) totalMs += val * 60_000;
          }
          if (totalMs > 0 && totalMs <= 14 * 86_400_000) resetAt = now + totalMs;
        }
      }

      // 6. English time-only: "Resets at 11:01 AM"
      if (resetAt === null) {
        const enTime = /resets?(?:\s+at)?\s+(\d{1,2}):(\d{2})(?:\s*([AP]M))?/i.exec(resetLine);
        if (enTime) {
          const hour = applyMeridiem(enTime[1], enTime[3]);
          const minute = Number(enTime[2]);
          if (hour !== null && Number.isInteger(minute) && minute >= 0 && minute <= 59) {
            const candidate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), hour, minute, 0, 0);
            if (candidate.getTime() <= now - 60_000) candidate.setDate(candidate.getDate() + 1);
            const ts = candidate.getTime();
            if (Number.isFinite(ts) && ts > now - 86_400_000 && ts <= now + 14 * 86_400_000) resetAt = ts;
          }
        }
      }

      return { resetAt, resetLabel };
    };
    const isLoadingUsageBar = bar => {
      if (!bar) return true;
      const tag = String(bar.tagName || '').toLowerCase();
      if (tag === 'mat-spinner' || tag === 'mat-progress-spinner') return true;
      if (tag === 'progress') {
        const hasVal = typeof bar.hasAttribute === 'function'
          ? bar.hasAttribute('value')
          : (bar.getAttribute?.('value') !== null && bar.getAttribute?.('value') !== undefined);
        const valAttr = hasVal ? bar.getAttribute?.('value') : null;
        if (!hasVal || valAttr === null || valAttr === undefined || String(valAttr).trim() === '') return true;
      }
      if (String(bar.getAttribute?.('mode') || '').toLowerCase() === 'indeterminate') return true;
      const cls = typeof bar.className === 'string' ? bar.className : String(bar.getAttribute?.('class') || '');
      if (/\b(?:spinner|loading|skeleton|indeterminate)\b/i.test(cls)) return true;
      const ariaLabel = String(bar.getAttribute?.('aria-label') || '');
      if (/\b(?:loading|đang tải)\b/i.test(ariaLabel)) return true;
      if (bar.closest?.('[aria-busy="true"], [class*="skeleton" i], [class*="loading" i], [class*="spinner" i]')) return true;
      return false;
    };
    const extractProgressPercent = bar => {
      if (!bar || isLoadingUsageBar(bar)) return null;
      const ariaText = String(bar.getAttribute?.('aria-valuetext') || '');
      const textMatch = /(\d{1,3}(?:[.,]\d+)?)\s*%/.exec(ariaText);
      const ariaNow = bar.getAttribute?.('aria-valuenow');
      if (ariaNow !== null && ariaNow !== undefined && String(ariaNow).trim() !== '') {
        const rawVal = Number(String(ariaNow).trim().replace(',', '.'));
        const ariaMax = Number(String(bar.getAttribute?.('aria-valuemax') ?? '100').trim().replace(',', '.'));
        if (Number.isFinite(rawVal) && rawVal >= 0) {
          const scaled = Number.isFinite(ariaMax) && ariaMax > 0 && ariaMax !== 100 ? (rawVal / ariaMax) * 100 : rawVal;
          const pct = parseUsagePercentNumber(scaled);
          if (pct !== null) {
            if (pct === 0 && textMatch) {
              const textPct = parseUsagePercentNumber(textMatch[1]);
              if (textPct !== null) return textPct;
            }
            return pct;
          }
        }
      }
      const tag = String(bar.tagName || '').toLowerCase();
      if (tag === 'progress') {
        const hasVal = typeof bar.hasAttribute === 'function'
          ? bar.hasAttribute('value')
          : (bar.getAttribute?.('value') !== null && bar.getAttribute?.('value') !== undefined);
        const valAttr = hasVal ? bar.getAttribute?.('value') : null;
        if (valAttr !== null && valAttr !== undefined && String(valAttr).trim() !== '') {
          const rawVal = Number(String(valAttr).trim().replace(',', '.'));
          const maxAttr = bar.getAttribute?.('max');
          const rawMax = maxAttr !== null && maxAttr !== undefined && String(maxAttr).trim() !== ''
            ? Number(String(maxAttr).trim().replace(',', '.'))
            : (typeof bar.max === 'number' && bar.max > 0 ? bar.max : 100);
          if (Number.isFinite(rawVal) && rawVal >= 0 && Number.isFinite(rawMax) && rawMax > 0) {
            const pct = parseUsagePercentNumber(rawMax === 100 ? rawVal : (rawVal / rawMax) * 100);
            if (pct !== null) return pct;
          }
        }
      }
      if (textMatch) return parseUsagePercentNumber(textMatch[1]);
      return null;
    };
    const extractUsagePercentFromContainer = (container, bar = null) => {
      const text = nodeText(container);
      const usedBefore = /(?:đã\s+sử\s+dụng|used)\s*[:\-]?\s*(\d{1,3}(?:[.,]\d+)?)\s*%/i.exec(text);
      if (usedBefore) {
        const pct = parseUsagePercentNumber(usedBefore[1]);
        if (pct !== null) return pct;
      }
      const usedAfter = /(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:used|đã\s+sử\s+dụng)/i.exec(text);
      if (usedAfter) {
        const pct = parseUsagePercentNumber(usedAfter[1]);
        if (pct !== null) return pct;
      }
      const remRe = /(?:còn\s+lại|remaining|left)\s*[:\-]?\s*(\d{1,3}(?:[.,]\d+)?)\s*%|(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:còn\s+lại|remaining|left)/i;
      const remMatch = remRe.exec(text);
      if (remMatch) {
        const rem = parseUsagePercentNumber(remMatch[1] ?? remMatch[2]);
        if (rem !== null) return Math.round((100 - rem) * 10) / 10;
      }
      const barTarget = bar || safeQueryAll(container, '[role="progressbar"], progress')
        .find(el => isVisibleElement(el) && !isLoadingUsageBar(el)) || null;
      const barAriaValueText = String(barTarget?.getAttribute?.('aria-valuetext') || '');
      const barRemMatch = remRe.exec(barAriaValueText);
      if (barRemMatch) {
        const rem = parseUsagePercentNumber(barRemMatch[1] ?? barRemMatch[2]);
        if (rem !== null) return Math.round((100 - rem) * 10) / 10;
      }
      const fromBar = extractProgressPercent(barTarget);
      const nonResetText = text.split(/\n+/).filter(line => !/đặt lại|resets?/i.test(line)).join(' ');
      // Prevent unhydrated progressbars (aria-valuenow="0") from turning unknown quota into 0% used:
      // accept a bar-only 0% only when aria-valuetext explicitly contains a percentage or the
      // container/card itself has explicit 0% text.
      if (fromBar !== null && (fromBar > 0 || /%/.test(barAriaValueText) || /(?:^|[^0-9])0(?:[.,]0+)?\s*%/.test(nonResetText))) {
        return fromBar;
      }
      const generic = /(?:^|[^0-9])(\d{1,3}(?:[.,]\d+)?)\s*%/.exec(nonResetText);
      if (generic) return parseUsagePercentNumber(generic[1]);
      return null;
    };
    const USAGE_UPSELL_HREF_RE = /upgrade|upsell|subscriptions|one\.google\.com\/about\/plans|\/plans(?:\/|$|\?)/i;
    const isUsageUpsellNode = node => {
      for (let cur = node, depth = 0; cur && depth < 6; cur = cur.parentElement, depth += 1) {
        const tag = String(cur.tagName || '').toLowerCase();
        const role = String(cur.getAttribute?.('role') || '').toLowerCase();
        const cls = typeof cur.className === 'string' ? cur.className : String(cur.getAttribute?.('class') || '');
        const testId = String(cur.getAttribute?.('data-test-id') || '');
        const aria = String(cur.getAttribute?.('aria-label') || '');
        const title = String(cur.getAttribute?.('title') || '');
        const href = String(cur.getAttribute?.('href') || '');
        if (USAGE_UPSELL_RE.test(aria) || USAGE_UPSELL_RE.test(title) || USAGE_UPSELL_HREF_RE.test(href)) return true;
        if (/\b(?:upsell|upgrade)\b/i.test(cls) || /upsell|upgrade/i.test(testId)) return true;
        if (tag === 'a' || tag === 'button' || role === 'button') {
          const ownText = nodeText(cur).replace(/\s+/g, ' ').trim();
          if (ownText.length <= 160 && USAGE_UPSELL_RE.test(ownText)) return true;
        }
      }
      return false;
    };
    const detectGeminiUsageTier = () => {
      const badgeCandidates = safeQueryAll(document,
        '[data-test-id*="tier" i], [data-test-id*="plan" i], [data-test-id*="badge" i], [data-test-id*="pill" i], ' +
        '[class*="tier" i], [class*="plan" i], [class*="badge" i], [class*="pill" i], ' +
        'header span, header a, header button, h1, h2, h3, [role="heading"]'
      ).filter(isVisibleElement);
      for (const el of badgeCandidates) {
        const t = nodeText(el).replace(/\s+/g, ' ').trim();
        if (!t || t.length > 48 || USAGE_UPSELL_RE.test(t) || isUsageUpsellNode(el)) continue;
        if (/^(?:google\s+ai\s+|gemini\s+)?ultra$/i.test(t)) return 'ultra';
        if (/^(?:google\s+ai\s+|gemini\s+)?pro$/i.test(t)) return 'pro';
      }
      for (const el of badgeCandidates) {
        const t = nodeText(el).replace(/\s+/g, ' ').trim();
        if (!t || t.length > 80 || USAGE_UPSELL_RE.test(t) || isUsageUpsellNode(el)) continue;
        if (/\bULTRA\b/i.test(t)) return 'ultra';
        if (/\bPRO\b/i.test(t)) return 'pro';
      }
      const fallbackNodes = safeQueryAll(document, 'main span, main div, header div, span, strong, b').filter(isVisibleElement);
      for (const el of fallbackNodes) {
        const t = nodeText(el).replace(/\s+/g, ' ').trim();
        if (!t || t.length > 32 || USAGE_UPSELL_RE.test(t) || isUsageUpsellNode(el)) continue;
        if (/\bULTRA\b/i.test(t)) return 'ultra';
        if (/\bPRO\b/i.test(t)) return 'pro';
      }
      return null;
    };
    const geminiUsageSnapshot = () => safe(() => {
      if (!/^\/usage(?:\/|$)/i.test(String(location.pathname || ''))) return null;
      const now = Date.now();
      const tier = detectGeminiUsageTier();
      const byKind = new Map();
      const visibleBars = safeQueryAll(document, '[role="progressbar"], progress')
        .filter(bar => isVisibleElement(bar) && !isLoadingUsageBar(bar));
      const matchedBars = new Set();

      const kindOfText = value => {
        const has5h = USAGE_FIVE_HOUR_RE.test(value);
        const hasWeekly = USAGE_WEEKLY_RE.test(value);
        if (has5h && !hasWeekly) return 'five_hour';
        if (hasWeekly && !has5h) return 'weekly';
        return null;
      };

      // Strategy 1: Anchor from visible progressbars and walk up to the best single-window container.
      for (const bar of visibleBars) {
        let best = null;
        let bestKind = null;
        let cur = bar.parentElement;
        for (let depth = 0; cur && depth < 7; depth += 1, cur = cur.parentElement) {
          const tag = String(cur.tagName || '').toLowerCase();
          if (tag === 'body' || tag === 'html') break;
          const t = nodeText(cur);
          if (!t || t.length > 1000) break;
          const barsInside = safeQueryAll(cur, '[role="progressbar"], progress').filter(isVisibleElement);
          if (barsInside.length > 1) break;
          const k = kindOfText(t);
          if (k) {
            if (bestKind && k !== bestKind) break;
            bestKind = k;
            best = cur;
            if (/đặt lại|resets?/i.test(t) && /%/.test(t)) break;
          } else if (USAGE_FIVE_HOUR_RE.test(t) && USAGE_WEEKLY_RE.test(t)) {
            break;
          }
        }
        if (best && bestKind && !byKind.has(bestKind)) {
          const usedPercent = extractUsagePercentFromContainer(best, bar);
          if (usedPercent !== null) {
            const { resetAt, resetLabel } = parseUsageReset(nodeText(best), now);
            byKind.set(bestKind, { kind: bestKind, usedPercent, resetAt, resetLabel });
            matchedBars.add(bar);
          }
        }
      }

      // Strategy 2: Scan visible cards/sections for any window not yet matched via progressbar.
      if (byKind.size < 2) {
        const containers = safeQueryAll(document,
          'section, article, mat-card, [role="region"], [class*="card" i], [class*="limit" i], ' +
          '[class*="quota" i], [class*="usage" i], [class*="meter" i], [class*="row" i], [class*="item" i], div, li'
        ).filter(isVisibleElement);
        const candidates = { five_hour: [], weekly: [] };
        for (const el of containers) {
          const t = nodeText(el);
          if (!t || t.length > 800) continue;
          const k = kindOfText(t);
          if (!k || byKind.has(k)) continue;
          const usedPercent = extractUsagePercentFromContainer(el);
          if (usedPercent === null) continue;
          const { resetAt, resetLabel } = parseUsageReset(t, now);
          candidates[k].push({ el, usedPercent, resetAt, resetLabel, hasReset: Boolean(resetLabel), len: t.length });
        }
        for (const k of ['five_hour', 'weekly']) {
          if (byKind.has(k) || !candidates[k].length) continue;
          candidates[k].sort((a, b) => Number(b.hasReset) - Number(a.hasReset) || a.len - b.len);
          const pick = candidates[k][0];
          byKind.set(k, { kind: k, usedPercent: pick.usedPercent, resetAt: pick.resetAt, resetLabel: pick.resetLabel });
        }
      }

      // Strategy 3: Structural [role="progressbar"] fallback (e.g. non-EN/VI locale labels).
      if (byKind.size < 2 && visibleBars.length > 0) {
        for (const bar of visibleBars) {
          if (matchedBars.has(bar) || byKind.size >= 2) continue;
          let scope = bar;
          let cur = bar.parentElement;
          for (let depth = 0; cur && depth < 5; depth += 1, cur = cur.parentElement) {
            const tag = String(cur.tagName || '').toLowerCase();
            if (tag === 'body' || tag === 'html' || tag === 'main') break;
            const barsInside = safeQueryAll(cur, '[role="progressbar"], progress').filter(isVisibleElement);
            if (barsInside.length > 1) break;
            const t = nodeText(cur);
            if (t.length > 600) break;
            scope = cur;
            if (/đặt lại|resets?/i.test(t) && /%/.test(t)) break;
          }
          const scopeText = nodeText(scope);
          const ariaValueText = String(bar.getAttribute?.('aria-valuetext') || '');
          if (/loading|đang tải/i.test(scopeText) || (!/%/.test(scopeText) && !/%/.test(ariaValueText))) continue;
          const usedPercent = extractUsagePercentFromContainer(scope, bar);
          if (usedPercent === null) continue;
          const kind = !byKind.has('five_hour') ? 'five_hour' : !byKind.has('weekly') ? 'weekly' : null;
          if (!kind) break;
          const { resetAt, resetLabel } = parseUsageReset(scopeText, now);
          byKind.set(kind, { kind, usedPercent, resetAt, resetLabel });
        }
      }

      const windows = ['five_hour', 'weekly'].map(k => byKind.get(k)).filter(Boolean);
      if (!windows.length) return null;
      return { ready: true, tier, windows, observedAt: now };
    }, null);

    // ── Gemini Native Temporary Chat ("Cuộc trò chuyện tạm thời") ─────────────
    // Gemini can leave ?temporary-chat=true on an ordinary page. The caller
    // proves helper ownership; only native controls can prove the mode.
    const TEMP_CONTROL = 'button, [role="button"], [role="switch"], [role="menuitem"], mat-list-item';
    const TEMP_DIALOG = '[role="dialog"], [role="alertdialog"], mat-dialog-container, dialog[open]';
    const TEMP_CONTENT = 'user-query, [data-test-id="user-query"], model-response, [data-test-id="model-response"], ' +
      '.markdown, code-block, pre, code, rich-textarea, [contenteditable="true"], [data-clf-composer], [data-clf-stage], ' +
      'input-area-v2, [role="log"], article, [role="article"], [inert], conversations-list, conversation-item, ' +
      '[data-test-id="conversation-item"], [data-test-id="conversation-list"]';
    const TEMP_EXCLUDED = TEMP_CONTENT + ', [role="tooltip"]';
    const TEMP_LABEL = /^(?:temporary chat|(?:cuộc )?trò chuyện tạm thời)$/i;
    const TEMP_ENABLE = /^(?:(?:turn on|enable|start|open|switch to) (?:a |a new )?temporary chat|(?:bật|mở|bắt đầu|chuyển sang) (?:chế độ |tính năng )?(?:cuộc )?trò chuyện tạm thời)$/i;
    const TEMP_DISABLE = /^(?:(?:turn off|disable|exit|close|leave) temporary chat|(?:tắt|thoát|đóng|rời khỏi) (?:chế độ |tính năng )?(?:cuộc )?trò chuyện tạm thời)$/i;
    const tempLabel = text => cleanText(text).normalize('NFC').replace(/\s+/g, ' ');
    const visibleNative = el => isVisibleElement(el) && !el.closest(TEMP_EXCLUDED);
    const visibleDialogs = () => safeQueryAll(document, TEMP_DIALOG).filter(visibleNative);
    const tempControlState = el => {
      const id = el.getAttribute('data-test-id') || el.getAttribute('data-testid') || '';
      const labels = ['aria-label', 'title', 'mattooltip', 'data-tooltip'].map(key => tempLabel(el.getAttribute(key)));
      labels.push(tempLabel(nodeText(el)));
      for (const attr of ['aria-labelledby', 'aria-describedby']) {
        const ref = el.getAttribute(attr);
        if (!ref) continue;
        const label = document.getElementById(ref);
        if (label && !label.closest(TEMP_CONTENT)) labels.push(tempLabel(nodeText(label)));
      }
      const exit = /^(?:temp-chat-close-button|exit-temp-chat-button|exit-temporary-chat-button)$/i.test(id) ||
        labels.some(t => TEMP_DISABLE.test(t));
      const enter = labels.some(t => TEMP_ENABLE.test(t));
      if (!exit && !enter && !labels.some(t => TEMP_LABEL.test(t)) &&
          !/^(?:temp|temporary)-chat-(?:button|toggle(?:-button)?|switch)$/i.test(id)) return null;
      const states = ['aria-pressed', 'aria-checked', 'aria-selected', 'data-active'].map(key => el.getAttribute(key));
      const on = exit || states.includes('true') || el.matches('.temp-chat-active, .temporary-active, .mdc-icon-button--on');
      const off = enter || states.includes('false');
      // A neutral label, "not-active" class, and conflicting signals are not proof either way.
      if ((on && off) || states.some(v => v !== null && v !== 'true' && v !== 'false')) return 'conflict';
      if (!on && !off) return 'unknown';
      return on ? 'on' : 'off';
    };
    const nativeTemporaryControl = el => el.matches("button, [role=button], [role=switch]") &&
      (Boolean(el.closest("temp-chat-button")) ||
        /^(?:(?:temp|temporary)-chat-(?:button|toggle(?:-button)?|switch|close-button)|exit-(?:temp|temporary)-chat-button)$/i
          .test(el.getAttribute("data-test-id") || el.getAttribute("data-testid") || ""));
    const inspectTempMode = () => {
      const controls = [];
      for (const el of safeQueryAll(document, TEMP_CONTROL)) {
        if (el.closest(TEMP_DIALOG) || el.closest(TEMP_EXCLUDED) || !isVisibleElement(el) || !nativeTemporaryControl(el)) continue;
        const state = tempControlState(el);
        if (state) controls.push({ el, state });
      }
      // A banner, generic heading, URL marker or CSS/tooltip alone does not prove a private helper.
      if (!controls.length) return { status: "toggle-missing" };
      if (controls.length !== 1) return { status: "toggle-ambiguous" };
      const { el, state } = controls[0];
      if (state === "off") return { status: "off", button: el };
      const yes = TEMP_DISABLE.test(tempLabel(el.getAttribute("aria-label"))) ||
        el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-checked") === "true";
      return { status: state === "on" && yes ? "mode-confirmed" : "toggle-ambiguous" };
    };
    const temporaryChatReady = () => safe(() =>
      !visibleDialogs().length && inspectTempMode().status === 'mode-confirmed', false);

    // One toggle per helper document, not per timer tick or element instance.
    // Remounting an Angular button must not cause a second click to undo the first.
    let tempToggleAttempted = false;
    let tempIntroAttempted = false;
    const confirmTemporaryChatIntroduction = options => safe(() => {
      if (options?.ownedHelper !== true || !/^\/app\/?$/i.test(location.pathname)) return 'not-owned';
      if (turnNodes(true).length || composerAuthoredText() || hasComposerAttachments()) return 'toggle-ambiguous';
      const dialogs = visibleDialogs();
      if (dialogs.length) {
        if (tempIntroAttempted) return 'toggle-pending';
        // A Material container can wrap the same role=dialog. Only accept one
        // named introduction and one exact affirmative button, never a generic modal.
        const leaves = dialogs.filter(el => !dialogs.some(other => el !== other && el.contains(other)));
        if (leaves.length !== 1) return 'toggle-ambiguous';
        const dialog = leaves[0];
        const titled = TEMP_LABEL.test(tempLabel(dialog.getAttribute('aria-label'))) ||
          safeQueryAll(dialog, 'h1,h2,h3,[role="heading"]').some(el => visibleNative(el) && TEMP_LABEL.test(tempLabel(nodeText(el))));
        if (!titled) return 'toggle-ambiguous';
        const buttons = safeQueryAll(dialog, 'button, [role="button"]').filter(btn =>
          visibleNative(btn) && visible(btn) && /^(?:Got it|Đã hiểu|OK|Okay|Continue|Tiếp tục)$/i.test(tempLabel(nodeText(btn))));
        if (buttons.length !== 1) return 'toggle-ambiguous';
        tempIntroAttempted = true;
        buttons[0].click();
        return 'intro-confirmed';
      }
      const mode = inspectTempMode();
      if (mode.status === 'mode-confirmed') {
        tempToggleAttempted = true;
        return mode.status;
      }
      if (tempToggleAttempted || tempIntroAttempted) return 'toggle-pending';
      if (mode.status !== 'off') return mode.status;
      if (!visible(mode.button) || mode.button.closest('a[href], [disabled], [aria-disabled="true"]')) return 'toggle-ambiguous';
      tempToggleAttempted = true;
      mode.button.click();
      return 'toggle-clicked';
    }, 'toggle-ambiguous');

    // The request nonce and same-document checks mirror fiber.js. This reply is a bounded
    // DOM observation only; it never fabricates connector calls, request ids or tool authority.
    safe(() => {
      geminiFiberMessageListener = event => {
        if (event?.source !== window || event.origin !== location.origin) return;
        const request = event.data;
        if (!request || typeof request !== 'object' || request.source !== 'clf-fiber-ask' ||
            typeof request.nonce !== 'string' || request.nonce.length < 1 || request.nonce.length > 100) return;
        const { turns } = stampFiberScan(request.nonce);
        window.postMessage({ source: 'clf-fiber-reply', nonce: request.nonce, v: 22,
          scanOk: true, scanToken: request.nonce, rows: [], turns }, location.origin);
      };
      window.addEventListener('message', geminiFiberMessageListener);
    }, undefined);

    const empty = () => [];
    const no = () => false;
    const none = () => null;
    return {
      TURN_SELECTOR,
      AUTHORED_SELECTOR: `${USER_TEXT}, ${ASSISTANT_TEXT}`,
      turnIdOf,
      messageIdOf,
      composerAuthoredText,
      composerText: (box = composer()) => cleanText(box?.innerText ?? box?.textContent),
      composerLines: (box = composer()) => String(box?.innerText ?? box?.textContent ?? ''),
      userPromptText,
      userMessageReaction: () => undefined,
      presentUserPrompts: () => undefined,
      composerVisible,
      conversationLoadFailure: none,
      // Gemini does not expose ChatGPT's announcement-dialog semantics. Never
      // dismiss an unrecognized native modal just to force a model selection.
      dismissAnnouncements: async () => [],
      geminiAccountStatus,
      revealGeminiAccount,
      restoreGeminiAfterAccountProof,
      prepareChatModelSurface: async stillCurrent => Boolean(stillCurrent?.() !== false && composerVisible()),
      modelPickerReadable: async () => false,
      newChatControl: async stillCurrent => stillCurrent?.() === false ? null : safe(() => safeQueryAll(document, NEW_CHAT_SELECTOR).find(visible) || null, null),
      openQuestionEdit,
      inlineEditOpen,
      projectCreateControl: none,
      projectCreateForm: none,
      revealSidebar: () => true,
      projectIdsShown: empty,
      fillProjectName: no,
      projectHomeId: none,
      enterProject: no,
      visibleModelSelection: none,
      inspectModelSettings: async () => null,
      uploadImages,
      uploadFailureReason: () => geminiUploadFailureWhy,
      captureComposerDraft,
      hasComposerAttachments,
      composerAttachmentNames,
      matchesUserAttachments,
      captureUserAttachments,
      matchesUserAttachmentReceipt,
      pluginRefreshView: async () => null,
      setConnectorNames: () => undefined,
      setConnectorApps: () => undefined,
      connectorApps: empty,
      connectorNames: empty,
      pluginInstalledButtons: empty,
      pluginManagementIdle: () => true,
      setGeminiDomRules,
      parseGeminiNativeModelLabel,
      // Read-only view; does not open menus, change the native model, or Send.
      geminiModelInventory,
      geminiClosedPickerSelection,
      geminiHighDemandFallback,
      geminiArenaState,
      geminiUsageSnapshot,
      matchesUnfulfilledPhrase,
      selectModelSettings: selectGeminiModelSettings,
      selectGeminiChatMode,
      geminiChatMode,
      modelSelectionFailure: () => geminiModelSelectionWhy,
      temporaryChatReady,
      confirmTemporaryChatIntroduction,
      conversationId: () => conversationFromPath(location.pathname),
      conversationFromPath,
      isNewChatPage: () => /^\/app\/?$/i.test(String(location.pathname || '')) && !conversationFromPath(location.pathname),
      conversationTitle: () => safe(() => String(document.title || '').replace(/\s*[-|·]\s*Gemini\s*$/i, '').trim().slice(0, 200), ''),
      turns: currentTurns,
      lastTurnNode: lastGeminiTurnNode,
      presentationTurns: currentTurns,
      messages,
      nativeResponseFailure,
      messagesIn,
      // Exact RC7 serialization for historical digest matching, assistant only.
      legacyAssistantHistoryText: node => roleOf(node) === 'assistant' ? computeMessageText(node, true) : '',
      mcpCodeBlocks,
      sectionSignature: node => {
        const text = messageText(node);
        return `${text.length}|${text.slice(-96)}`;
      },
      generating,
      geminiResponseSettled,
      geminiBlockedEditorProse,
      geminiResponseReconnecting,
      approvalWaiting: no,
      approvalCard: none,
      answerApprovalCard: no,
      firstQuestionPending: no,
      stopButton,
      stopGeneration,
      sendButton,
      progressLine: none,
      progressItems: empty,
      interrupted: no,
      markProgress: () => 0,
      toolBlocks: empty,
      activityItems: empty,
      isConnectorBlock: no,
      markLocalBlock: no,
      hasConnectorRow: no,
      connectorRows: empty,
      fiberRef,
      activitySummaryRows: empty,
      thoughtActivityRows: empty,
      toolLabel: node => cleanText(node?.textContent).slice(0, 300),
      errors: geminiErrors,
      composer,
      composerSubmitReady: () => Boolean(composerWritable() && !generating() && !composerAuthoredText()),
      clearRevivalResidue: no,
      composerWritable,
      composerBox: () => safe(() => composer()?.closest?.('input-area-v2, .input-area, .input-area-container, form') || composer()?.parentElement?.parentElement || composer()?.parentElement || null, null),
      pageTheme: none,
      composerActions: () => ({ host: safe(() => composer()?.closest?.('form') || composer()?.parentElement || composer(), null) }),
      composerStack: () => safe(() => composer()?.parentElement || null, null),
      firstUserMessage: () => messages().find(message => message.role === 'user')?.node || null,
      hideProgress: () => undefined,
      hideActivity: () => false,
      activityFold: none,
      collapsedActivityFold: none,
      canHideActivity: no,
      replaceActivity: no,
      insertPrompt,
      clearPromptExact,
      send,
      domEpoch: currentDomEpoch,
      dispose: disposeGeminiDom
    };
  }

  const text = (node, cap = 256_000) =>
    node ? (node.textContent || '').replace(/ /g, ' ').trim().slice(0, cap) : '';

  // A ChatGPT app mention renders as an inline chip (#861). It is how a message attached the app,
  // not what its author wrote, so readers comparing authored text never count it.
  const APP_MENTION_CHIP = '[data-prompt-link-href^="app://"], [app-mention-path]';
  /**
   * Nodes ChatGPT puts inside the editor that are not prompt text (#1792). A URL turned into a
   * rich-link preview carries its own <style>; its CSS is part of `textContent`, so an untouched
   * prompt read as changed and Compact & Resume never sent its handoff. Literal "<style>" typed into
   * a prompt is text, not an element, and stays.
   */
  const NOT_PROMPT = 'style, script, noscript, template';
  /** The editor's text as written: everything but those nodes. The common case reads it directly. */
  const editorText = (node) => {
    if (!node || node.matches?.(NOT_PROMPT)) return '';
    if (!node.querySelector?.(NOT_PROMPT) || typeof node.cloneNode !== 'function') return node.textContent ?? '';
    const clone = node.cloneNode(true);
    for (const injected of clone.querySelectorAll(NOT_PROMPT)) injected.remove();
    return clone.textContent ?? '';
  };
  /**
   * The editor's text with its line breaks (#2074): each paragraph its own line, and a <br> a line
   * break, which textContent drops. Only for comparisons that must see lines; composerText stays as is.
   */
  const editorLines = (node) => {
    if (!node || node.matches?.(NOT_PROMPT) || typeof node.cloneNode !== 'function') return editorText(node);
    const clone = node.cloneNode(true);
    for (const injected of clone.querySelectorAll(NOT_PROMPT)) injected.remove();
    for (const br of clone.querySelectorAll('br')) br.replaceWith('\n');
    const blocks = [...clone.children].some(child => /^(P|DIV|LI|PRE|BLOCKQUOTE|H[1-6])$/.test(child.tagName));
    return blocks ? [...clone.childNodes].map(child => child.textContent ?? '').join('\n') : clone.textContent ?? '';
  };
  // Only a real BR in the captured user bubble stands for a line break. In particular,
  // retaining it lets the existing Markdown decoder handle a literal backslash + BR.
  // Never infer text from a folded preview, or mutate the page to reveal the rest.
  function readUserBreaks(clone) {
    for (const br of clone.querySelectorAll('br')) br.replaceWith('\n');
    return text(clone);
  }
  const USER_DISCLOSURE = 'button[aria-expanded], [role="button"][aria-expanded]';
  const authoredText = (node) => {
    if (!node?.querySelector?.(APP_MENTION_CHIP + ', br, ' + USER_DISCLOSURE) ||
        typeof node.cloneNode !== 'function') return text(node);
    const clone = node.cloneNode(true);
    for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) chip.remove();
    // Native folding controls can be INSIDE the pre-wrap block. Keep literal labels,
    // ordinary buttons and unrelated disclosures as evidence, never trim a text suffix.
    for (const control of clone.querySelectorAll(USER_DISCLOSURE)) {
      if (/^(?:true|false)$/.test(control.getAttribute('aria-expanded')) &&
          /^(?:show more|show less|xem th\u00eam|thu g\u1ecdn)$/iu.test(control.textContent.trim())) control.remove();
    }
    return readUserBreaks(clone);
  };
  /**
   * The composer's raw text without app mention chips (#900). A send receipt is compared with the
   * message ChatGPT renders, which readers take without its chip; capturing the chip made the two
   * differ and the first question of a mentioned send never opened its turn.
   */
  const composerAuthoredText = () => {
    const box = composer();
    if (!box?.querySelector?.(APP_MENTION_CHIP) || typeof box.cloneNode !== 'function') return editorText(box);
    const clone = box.cloneNode(true);
    for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) chip.remove();
    return editorText(clone);
  };

  function searchUnitRole(node) {
    const key = node?.getAttribute?.('data-chatgpt-search-unit-key') ||
      node?.getAttribute?.('data-content-search-unit-key') || '';
    return /:(user|assistant)$/.exec(key)?.[1] || '';
  }

  // Wire framing matches shared/user-prompt.ts; neither reader changes provider text.
  function promptContinuation(value) { return /^\[\[CLF-(?:HANDOFF|RESUME):[A-Za-z0-9_-]{16,64}\]\]\n\n/.exec(value)?.[0] ?? ''; }
  // The composer treats what it is given as Markdown source and escapes it on readback: a
  // backslash before ASCII punctuation, and one before a newline for a hard line break. The
  // frame is punctuation and newlines almost entirely, so an escaped readback matches none of
  // it — and the declared length stops matching too, because escaping adds characters. Read
  // exactly first, as everywhere else; only a frame that cannot be read as sent is read as one
  // the page escaped. It also writes an indented line's first space as `&#x20;` (#821).
  // Keep in sync with asTyped() in shared/user-prompt.ts.
  function promptAsTyped(value) { return value.replace(/\\\n/g, '\n').replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/(^|\n)&#x20;/g, '$1 '); }
  function readPromptFrame(value) {
    const identity = promptContinuation(value);
    const header = /^\[\[(GF|COS)_CONTEXT:(\d{1,6})\]\]\n/.exec(value.slice(identity.length));
    if (!header) return null;
    const end = identity.length + header[0].length + Number(header[2]);
    const boundary = '\n[[/' + header[1] + '_CONTEXT]]\n\n';
    return value.startsWith(boundary, end) ? identity + value.slice(end + boundary.length) : null;
  }
  // Shared by Gemini and ChatGPT, even though the Gemini shim returns earlier.
  // Keep the contract in sync with shared/user-prompt.ts.
  function userPromptText(value, knownSource) {
    value = value.replace(/\r\n?/g, '\n');
    const exact = readPromptFrame(value);
    if (exact !== null) return exact;
    const typed = promptAsTyped(value);
    const unescaped = typed === value ? null : readPromptFrame(typed);
    if (unescaped !== null) return unescaped;
    if (knownSource !== undefined && !value.includes('\n')) {
      const source = knownSource.replace(/\r\n?/g, '\n');
      const authored = readPromptFrame(source);
      const folded = text => text.replace(/\s+/g, ' ').trim();
      if (authored !== null && (folded(value) === folded(source) ||
          folded(value) === folded(source.replace(/\n/g, '')))) return authored;
    }
    return null;
  }
  function presentUserPrompts(readUserText) {
    return safe(() => {
      for (const raw of document.querySelectorAll(`[data-message-author-role="user"] :is(.whitespace-pre-wrap, .markdown):not([data-clf-user-text]), :is(${SHELL_TURN}) [data-content-search-unit-key$=":user"] [data-user-message-bubble] .whitespace-pre-wrap:not([data-clf-user-text])`)) {
        // Both native renderers can consume Markdown bytes. Parse the same
        // exact-id source used by receipts/recording, never reconstructed HTML.
        const classic = raw.closest('[data-message-author-role="user"]');
        const holder = classic || raw.closest(SHELL_UNIT), id = messageIdOf(holder);
        const source = !classic && (!id || !readUserText) ? null : readUserText ? readUserText({ role: 'user', id,
          node: classic ? raw.closest(TURN) : holder, text: messageText(holder, 'user') }) : raw.textContent;
        // The native editor can prepend a blank paragraph to the exact provider
        // source. Ignore that outer whitespace only for display; the frame's
        // internal length/boundary and all receipt/recording bytes stay exact.
        const authored = typeof source === 'string' ? userPromptText(source.trimStart()) : null;
        let display = raw.nextElementSibling?.matches('[data-clf-user-text]') ? raw.nextElementSibling : null;
        if (authored === null) {
          raw.removeAttribute('data-clf-prompt-hidden'); display?.remove(); continue;
        }
        if (!display) {
          display = document.createElement('div');
          display.setAttribute('data-clf-user-text', '');
          display.className = 'whitespace-pre-wrap';
          display.dir = 'auto';
          raw.after(display);
        }
        if (display.textContent !== authored) display.textContent = authored;
        if (!raw.hasAttribute('data-clf-prompt-hidden')) raw.setAttribute('data-clf-prompt-hidden', '');
      }
    });
  }

  /**
   * Visible page text with every CLF-owned surface removed first.
   *
   * The synthetic stream is mounted inside an assistant turn. On the live page ChatGPT's
   * reasoning container can later expand/reparent around that mount, so reading the outer
   * container's textContent naively feeds our own rendered transcript back into the recorder.
   * That is the exact loop that produced twenty copies of the same assistant update. Clone
   * and strip our nodes before extracting page text. Unknown/fake DOMs fall back safely.
   */
  const OWN_SURFACES = '.clf-stream, .clf-stage, .clf-composer, .clf-boot, [data-clf-user-text]';
  // ChatGPT's tool approval card, as of 2026-10-06. See approvalWaiting().
  const APPROVAL_CARD = '[data-codex-approval-surface="true"]';

  /**
   * Removes this extension's own rendered surfaces from a clone, in place.
   *
   * Every read of assistant DOM has to do this, not just pageText: our stream is mounted
   * inside the turn, so anything that reads the turn and feeds the result back into the
   * stream compounds on each repaint — one copy, then two, then three.
   */
  function stripOwn(clone) {
    if (!clone || typeof clone.querySelectorAll !== 'function') return clone;
    for (const own of clone.querySelectorAll(OWN_SURFACES)) own.remove();
    return clone;
  }

  function pageText(node, cap = 256_000) {
    return safe(() => {
      if (!node) return '';
      if (typeof node.cloneNode !== 'function') return text(node, cap);
      return text(stripOwn(node.cloneNode(true)), cap);
    }, '');
  }

  /** How an accessible page hides a live region from sight while keeping it announced. */
  const SCREEN_READER_ONLY = '.sr-only, .visually-hidden, [data-testid="visually-hidden"]';

  /**
   * Whether a node is rendered for a person to read, rather than only announced.
   *
   * The one thing this separates is a visible banner from a screen-reader-only live region.
   * Both are `role="alert"`; only one of them is an error the user saw.
   *
   * Two independent signals, because either alone is brittle: the conventional hiding class,
   * and a box clipped to the couple of pixels that hiding leaves behind.
   *
   * Anything else counts as displayed, including a box of zero size — that is what a DOM
   * with no layout engine reports for every node, and a DOM that cannot answer must not be
   * able to delete evidence of a real transport failure. The turn-outcome check reads this
   * same list, and silently losing an error there turns a failed turn into a completed one.
   */
  function displayed(node) {
    return safe(() => {
      if (!node) return true;
      if (typeof node.closest === 'function' && node.closest(SCREEN_READER_ONLY)) return false;
      if (typeof node.getBoundingClientRect !== 'function') return true;
      const rect = node.getBoundingClientRect();
      if (!rect) return true;
      const clipped = (size) => size > 0 && size <= 8;
      return !(clipped(rect.width) || clipped(rect.height));
    }, true);
  }
  /**
   * ChatGPT sometimes renders transport failures inside the same `.markdown` shape as
   * a final assistant answer. Treating "Message delivery timed out … Retry" as model
   * prose makes a broken/reloaded turn look completed. role=alert remains the primary
   * signal; these are narrow fallbacks for failure copy observed on the live site.
   */
  /**
   * Authored message text, without ChatGPT's controls around it.
   *
   * Reading the whole `[data-message-id].textContent` also captures UI chrome. The live
   * page reproduced stored messages ending `Show moreShow less`, which polluted session
   * history and compaction. Prefer ChatGPT's content subtrees; strip controls only as a
   * fallback for an unfamiliar renderer shape.
   */
  function messageText(node, role) {
    return safe(() => {
      if (!node) return '';
      if (role === 'user') {
        // Only blocks that nothing else here already contains. `querySelectorAll` also
        // returns a match nested inside an earlier match, and `text()` reads a whole
        // subtree, so an inner block was read twice: once as part of its container and
        // once on its own. The recorded message then carried that passage twice, and every
        // reader comparing authored text against what was submitted saw a message longer
        // than the one it sent. `node` itself never counts as a container: the query cannot
        // return it, and treating it as one would empty this preferred path.
        const parts = [...node.querySelectorAll('.whitespace-pre-wrap')]
          .filter((part) => {
            const outer = part.parentElement && part.parentElement.closest &&
              part.parentElement.closest('.whitespace-pre-wrap');
            return !outer || outer === node || !(node.contains && node.contains(outer));
          })
          .filter(part => !part.hasAttribute?.('data-clf-user-text'))
          .map((part) => authoredText(part))
          .filter(Boolean);
        if (parts.length > 0) return parts.join('\n');
      }
      if (role === 'assistant') {
        const parts = [...node.querySelectorAll('.markdown, [data-markdown-text-style="assistant-message"]')]
          .filter((part) => !(part.closest && part.closest('[data-interrupted]')))
          .filter((part) => !(part.closest && part.closest(TOOL)))
          .map((part) => text(part))
          .filter(Boolean);
        if (parts.length > 0) return parts.join('\n\n');
      }
      // Structural test fakes and a future partial DOM shim may not implement cloneNode.
      // The live browser always does, but falling back to the node's own text is safer than
      // turning an otherwise valid authored message into an empty string. Real ChatGPT
      // still takes the clone/remove path, which is what strips Show more / Show less.
      if (typeof node.cloneNode !== 'function') return role === 'assistant' ? '' : text(node);
      const clone = node.cloneNode(true);
      // Our own surfaces first, and this is not defensive tidying. A live assistant
      // container with no authored `.markdown` fell through to here and returned the whole
      // node — which contains the stream this extension drew into that very turn. The
      // recorder stored `▣Listed open windows … ›_Ran …` as the assistant's final answer.
      // Anything that reads a turn and feeds the result back into the stream compounds on
      // every repaint, so the strip has to happen before any fallback, not only in
      // pageText().
      stripOwn(clone);
      for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) chip.remove();
      for (const control of clone.querySelectorAll('button, [role="button"], [data-testid*="copy"], [data-testid*="feedback"], [data-testid="assistant-message-reaction"]')) {
        control.remove();
      }
      // Everything the preferred path above excludes, excluded here too — otherwise the
      // fallback is not a fallback, it is a different and much laxer rule that fires
      // exactly when the strict one found nothing.
      //
      // Tool rows are ChatGPT's chrome, not its prose, and are reported separately as
      // page_tool activity; reading them here turned one answer into a transcript of its
      // own tool labels. Commentary is not the answer either: a turn that narrated its
      // work and then produced no prose would otherwise have its narration promoted to
      // `final: true`, which is what closes a turn and what a recovery later trusts.
      //
      // Nothing authored left is the honest record. An assistant final is the one thing a
      // reader takes as "what it said", so absence beats a plausible-looking invention.
      if (role === 'assistant') {
        for (const row of clone.querySelectorAll(TOOL)) row.remove();
        for (const commentary of clone.querySelectorAll('[data-interrupted]')) commentary.remove();
      }
      return role === 'user' ? readUserBreaks(clone) : text(clone);
    }, '');
  }

  /**
   * What ChatGPT itself has put into a section, as a value comparable with a later reading.
   *
   * Deliberately not `textContent`. content.js uses "this section's text changed since the
   * baseline" as evidence that the generation now running is writing into it — and this
   * extension rewrites the visible label of tool rows *inside assistant sections* as steps
   * land (`applyLabel`, `applyPageLabel`). Raw text therefore changes in sections ChatGPT
   * has not touched, and our own relabel of an old row was enough to bind a finished
   * section to the new generation and file this turn's work under the previous answer.
   *
   * So it is built only from signals this extension does not write: authored prose, and how
   * many tool rows the page is showing. A relabel moves neither. New prose or a new row
   * moves one, which is precisely the page-authored activity the caller is asking about.
   */
  function sectionSignature(node) {
    return safe(() => {
      if (!node || typeof node.querySelectorAll !== 'function') return '0|0|';
      const cacheable = node.isConnected !== false &&
        Boolean(node.matches?.(TURN) || node.matches?.(CACHE_SLOT));
      const memo = cacheable ? memoOf(node) : null;
      if (memo && memo.signature !== null) return memo.signature;
      // Structural, so it survives a relabel: this extension rewrites what a row *says*,
      // never how many there are. A row appearing is page activity; "Inspecting" becoming
      // "Inspected" is ours.
      const rows = [...node.querySelectorAll(TOOL)].filter(
        (row) => !(row.closest && row.closest(OWN_SURFACES))
      ).length;
      let authored = '';
      if (typeof node.cloneNode === 'function') {
        // Everything ChatGPT put here, with the two things this extension writes taken out:
        // its own surfaces, and the tool rows whose labels it rewrites. Commentary counts —
        // it is usually the *first* thing a new generation writes, and a signature made of
        // final prose and rows alone stayed identical through the whole commentary phase,
        // so a generation writing into an already-mounted section could not be recognised
        // and its visible commentary was never recorded at all.
        const clone = stripOwn(node.cloneNode(true));
        for (const row of clone.querySelectorAll(TOOL)) row.remove();
        authored = text(clone);
      } else {
        authored = [...node.querySelectorAll('.markdown')]
          .filter((part) => !(part.closest && (part.closest(TOOL) || part.closest(OWN_SURFACES))))
          .map((part) => text(part))
          .join('\n');
      }
      const signature = `${rows}|${authored.length}|${authored.slice(-96)}`;
      if (memo) memo.signature = signature;
      return signature;
    }, '0|0|');
  }

  // The newer shell's wording, measured live after failed stream recovery: "A network error
  // occurred. Please check your connection and try again.", "Resume stream unavailable", and
  // "Stream cache expired" (2026-10-05).
  function transportFailure(value) {
    const line = String(value || '').replace(/\s+/g, ' ').trim();
    // The same failures on a pt-BR account, as measured 2026-10-12 (a send that never reached the
    // model, and its dropped answer). Only observed wording; other languages stay unrecognised.
    if (/^(?:a entrega da mensagem atingiu o tempo limite(?:\. tente novamente\.?)?|conexão interrompida\.? aguardando a resposta completa\.?)(?: tentar novamente)?$/i.test(line)) return true;
    // The same two on a German account, as measured 2026-10-14 after a long answer's stream broke.
    if (/^(?:zeitüberschreitung bei der übermittlung der nachricht(?:\. bitte versuche es erneut\.?)?|verbindung unterbrochen\.? warten auf die vollständige antwort\.?)(?: erneut versuchen)?$/i.test(line)) return true;
    return /^(?:message delivery timed out(?:\. please try again\.?)?|connection interrupted\.? waiting for the complete answer\.?|chatgpt stream recovery polling timed out\.?|stream cache expired\.?|unknown error occurred\.?|there was an error generating (?:a|the) response\.?|error in message stream\.?|network error\.?|a network error occurred\.?(?: please check your connection and try again\.?)?|resume stream unavailable\.?|something went wrong\.?|something went wrong while generating the response(?:\. if this issue persists please contact us through our help center at help\.openai\.com\.?)?\.?)(?: retry)?$/i.test(line);
  }

  /**
   * A visible transport-failure card whose wrapper carries no alert role.
   *
   * The live 2026-09-03 renderer put the full help-center failure beside an exact Retry
   * button, outside assistant markdown and without `role="alert"`. The accessible live
   * region announced unrelated toast text instead, so the real failure never reached the
   * session and recovery waited for the two-minute silence fallback. Start from the page's
   * semantic control and climb only to the nearest whole recognised notice; never search
   * arbitrary page prose for error wording.
   */
  function retryFailure(button) {
    return safe(() => {
      // Exclude empty/long labels and navigation/composer/transcript controls before
      // rendered-text reads or layout queries on each recorder tick.
      // An exact English Retry keeps its earlier reach: its card was never tied to one region.
      const quick = (button.textContent || '').replace(/\s+/g, ' ').trim();
      if (!quick || quick.length > 48) return null;
      const quickEnglish = /^retry$/i.test(quick);
      if (!quickEnglish && button.closest(`nav, aside, header, form, [role="navigation"], [role="menu"], ${OWN_SURFACES}, .markdown, [data-message-author-role], [hidden], [inert]`)) return null;
      const label = (button.innerText || button.textContent || '').replace(/\s+/g, ' ').trim();
      // A transport card can keep its English message while localizing its button; this was
      // observed with "Reintentar". The label cannot be the anchor. Another language's
      // button counts only as the single labelled control that ends a notice whose
      // remaining text is, whole, a known transport failure; the wording check still decides.
      const english = /^retry$/i.test(label);
      if (!label || !displayed(button)) return null;
      if (!english && quickEnglish && button.closest(`${OWN_SURFACES}, .markdown, [data-message-author-role], [hidden], [inert]`)) return null;
      let node = button.parentElement;
      for (let up = 0; node && up < 8 && node !== document.body; up++, node = node.parentElement) {
        if (node.closest && node.closest(OWN_SURFACES)) return null;
        const content = node.textContent || '';
        if (content.length >= 500) return null;
        const value = (node.innerText || content).replace(/\s+/g, ' ').trim();
        if (value.length >= 500) return null;
        if (english) {
          if (transportFailure(value) && displayed(node)) return { text: value, node };
          continue;
        }
        if (!value.endsWith(label)) continue;
        const notice = value.slice(0, -label.length).trim();
        if (!notice || !transportFailure(notice) || !displayed(node)) continue;
        if ([...node.querySelectorAll('button')].filter(displayed).length === 1) return { text: notice, node };
      }
      return null;
    }, null);
  }

  /**
   * The conversation a supported provider path names, or null when it names none.
   *
   * A conversation inside a Project is routed as `/g/<project>/c/<id>`, so anchoring at
   * `/c/` recognised only chats at the site root. Everything downstream — the app session,
   * the ownership registry, caller attribution — is keyed on this id, so in a Project the
   * page was never recognised as being on a conversation at all.
   *
   * Deliberately not a loose `/c/<id>` search anywhere in the path: `/share/c/<id>` is a
   * public read-only snapshot of someone's conversation, not a conversation this document
   * can own, record or bind. Gemini names active chats as `/app/<16-hex-id>`; bare `/app`
   * remains an unbound new chat.
   */
  function conversationFromPath(pathname) {
    return safe(() => {
      const path = String(pathname || '');
      const hostname = String(location.hostname || '').toLowerCase();
      if (hostname === 'gemini.google.com') {
        const gemini = /^\/app\/([0-9a-f]{16})\/?$/i.exec(path);
        return gemini ? gemini[1] : null;
      }
      if (hostname !== 'chatgpt.com' && hostname !== 'chat.openai.com') return null;
      const chatgpt = /^\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{8,64})(?:\/|$)/i.exec(path);
      return chatgpt ? chatgpt[1] : null;
    }, null);
  }

  /** The conversation this tab is on, or null for a chat that has not been sent yet. */
  function conversationId() {
    return safe(() => conversationFromPath(location.pathname), null);
  }

  /** Human ChatGPT title when one has actually been generated; never conversation identity. */
  function conversationTitle() {
    return safe(() => {
      let value = (document.title || '').trim();
      if (!value) return '';
      value = value.replace(/\s*(?:[-|·]\s*)ChatGPT\s*$/i, '').trim();
      if (!value || /^(?:ChatGPT|New chat)$/i.test(value)) return '';
      // A project chat reads "ChatGPT - <project>" until ChatGPT names the conversation.
      // That is the project, not this chat's title.
      if (/^ChatGPT\s*[-|·–]\s*/i.test(value)) return '';
      return value.slice(0, 200);
    }, '');
  }

  /**
   * Logical conversation turns, newest last.
   *
   * ChatGPT can render one assistant request as several sibling `section` elements
   * carrying the same data-turn-id. Treating each section as a turn makes a five-call
   * request look like several partial requests, so every one fails content.js's
   * one-block-per-call safety check and the page is left with a wall of "Called tool".
   * Group only consecutive sections that explicitly share role + id. A user question
   * separates responses even when ChatGPT reuses the same page id. Recording and
   * presentation must agree on that boundary; otherwise one final descriptor is joined
   * to both the old and current local generation and loses its completion owner.
   * Id-less sections stay independent because merging those would be a guess.
   */
  /**
   * What this layer has already read out of a section, kept until the section changes.
   *
   * The content script reads the whole transcript once a second, and several times over: the
   * recorder's message scan, the presentation pass per assistant turn, the progress and tool
   * row lookups. Each of those walked every section and took the text of every message on the
   * page again — six to eight full walks a second, on a page that only ever changes in one
   * place. On a 300-turn chat that was most of a second of main thread per second, and the
   * 2026-09-03 prime, over 300k tokens, sat unresponsive for three minutes after every reload.
   *
   * A section's rows, tool blocks and progress boxes are therefore read once and kept on the
   * element. A MutationObserver of our own drops the entry for any section whose subtree or
   * relevant attributes change, and — because a test, or React inside one frame, can mutate
   * and read back before the observer's microtask runs — its pending records are drained
   * synchronously before every cached read. Sections we never see mutate cost nothing after
   * their first read; the one being streamed into is re-read as it grows, as it always was.
   */
  let sectionCache = new WeakMap();
  let cacheObserver = null;
  let cacheObserverFailed = false;
  const CACHE_ATTRIBUTES = [
    // Re-project authored text if a disclosure or app chip hydrates or loses its role in place.
    'aria-expanded', 'role', 'app-mention-path', 'data-prompt-link-href',
    'class',
    'data-interrupted',
    'data-message-id',
    'data-message-author-role',
    'data-turn',
    'data-turn-id',
    'data-testid',
    'aria-label', 'data-turn-key', 'data-content-search-turn-key', 'data-content-search-unit-key',
    'data-chatgpt-search-message-ids', 'data-chatgpt-search-unit-key', 'data-chatgpt-selection-message-id',
    'data-clf-fiber-turn', 'data-clf-fiber-message'
  ];

  const CACHE_SLOT = `${SHELL_UNIT}, [data-chatgpt-search-unit-key], [data-message-author-role]`;

  function isOwnSurfaceNode(node) {
    return Boolean(node && node.nodeType === 1 && (node.matches?.(OWN_SURFACES) || node.closest?.(OWN_SURFACES)));
  }

  function invalidateFrom(record) {
    const target = record && record.target;
    if (!target) return;
    const element = target.nodeType === 1 ? target : target.parentElement;
    if (element?.closest?.(OWN_SURFACES)) return;
    if (record.type === 'childList') {
      const added = record.addedNodes;
      const removed = record.removedNodes;
      const addedLen = added ? added.length : 0;
      const removedLen = removed ? removed.length : 0;
      if (addedLen > 0 || removedLen > 0) {
        let allOwn = true;
        for (let i = 0; i < addedLen; i++) {
          if (!isOwnSurfaceNode(added[i])) { allOwn = false; break; }
        }
        if (allOwn) {
          for (let i = 0; i < removedLen; i++) {
            if (!isOwnSurfaceNode(removed[i])) { allOwn = false; break; }
          }
        }
        if (allOwn) return;
      }
    }
    for (let cur = element; cur && typeof cur.closest === 'function'; cur = cur.parentElement) {
      const section = cur.closest(TURN);
      if (!section) break;
      sectionCache.delete(section);
      cur = section;
    }
    for (let cur = element; cur && typeof cur.closest === 'function'; cur = cur.parentElement) {
      const slot = cur.closest(CACHE_SLOT);
      if (!slot) break;
      sectionCache.delete(slot);
      cur = slot;
    }
  }

  function ensureCacheObserver() {
    if (cacheObserver) return true;
    if (cacheObserverFailed) return false;
    try {
      if (typeof MutationObserver !== 'function' || !document.body) return false;
      cacheObserver = new MutationObserver((records) => {
        for (const record of records) invalidateFrom(record);
      });
      cacheObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: CACHE_ATTRIBUTES
      });
      return true;
    } catch {
      cacheObserverFailed = true;
      cacheObserver = null;
      return false;
    }
  }

  let turnsCache = null;
  let turnsCacheEpoch = 0;
  let turnsCacheSnapshots = new WeakSet();
  let lastTurnNodeCache = null;
  let lastTurnNodeCacheEpoch = 0;
  let messagesCache = null;
  let messagesCacheEpoch = 0;
  let composerCache = null;
  let composerCacheEpoch = 0;
  let errorsCache = null;
  let errorsCacheEpoch = 0;
  let errorsCacheBlockingText = null;

  function resetChatGptEpochCaches() {
    turnsCache = null;
    turnsCacheEpoch = 0;
    turnsCacheSnapshots = new WeakSet();
    lastTurnNodeCache = null;
    lastTurnNodeCacheEpoch = 0;
    messagesCache = null;
    messagesCacheEpoch = 0;
    composerCache = null;
    composerCacheEpoch = 0;
    errorsCache = null;
    errorsCacheEpoch = 0;
    errorsCacheBlockingText = null;
  }

  function dispose() {
    if (cacheObserver) {
      try { cacheObserver.disconnect(); } catch { /* ignore detached teardown */ }
      cacheObserver = null;
    }
    cacheObserverFailed = false;
    sectionCache = new WeakMap();
    resetChatGptEpochCaches();
    disposeDomEpochObserver();
  }

  /** The memo for one section, valid as of now. Null when caching is unavailable. */
  function memoOf(section) {
    if (!section || !ensureCacheObserver()) return null;
    for (const record of cacheObserver.takeRecords()) invalidateFrom(record);
    let memo = sectionCache.get(section);
    if (!memo) {
      memo = { rows: null, parts: null, blocks: null, boxes: null, interrupted: null, answers: null, signature: null };
      sectionCache.set(section, memo);
    }
    return memo;
  }

  /** The explicit messages of one section: id, the role attribute, text. */
  function sectionRows(section) {
    const memo = memoOf(section);
    if (memo && memo.rows) return memo.rows;
    const rows = [];
    const holderSelector = `[data-message-id], ${SHELL_UNIT}, [data-chatgpt-search-unit-key], [data-message-author-role], [data-chatgpt-search-message-ids], [data-chatgpt-selection-message-id]`;
    const directHolder = section.matches?.(holderSelector);
    const holders = [
      ...(directHolder ? [section] : []),
      ...section.querySelectorAll(holderSelector)
    ];
    const seen = new Set();
    for (const node of holders) {
      const id = messageIdOf(node);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const roleAttr = node.getAttribute('data-message-author-role') || searchUnitRole(node);
      const readable = roleAttr === 'user' || roleAttr === 'assistant';
      rows.push({ id, roleAttr, text: readable ? messageText(node, roleAttr) : null, node });
    }
    if (memo) memo.rows = rows;
    return rows;
  }

  /** The authored markdown blocks of one section, for a turn without explicit messages. */
  function sectionParts(section) {
    const memo = memoOf(section);
    if (memo && memo.parts) return memo.parts;
    const parts = [];
    for (const markdown of section.querySelectorAll('.markdown')) {
      if (markdown.closest && markdown.closest('[data-interrupted]')) continue;
      if (markdown.closest && markdown.closest(TOOL)) continue;
      if (markdown.closest && markdown.closest(OWN_SURFACES)) continue;
      const value = text(markdown);
      if (value && parts[parts.length - 1] !== value) parts.push(value);
    }
    if (memo) memo.parts = parts;
    return parts;
  }

  const shellRole = searchUnitRole;
  /**
   * A shell exchange's identity, preferring the key that is one.
   *
   * `data-content-search-turn-key` is the search index's key, and on the current shell it has
   * degraded to a position: measured on the live page on 2026-09-26, three consecutive exchanges
   * carried `fallback-turn-0`, `fallback-turn-1` and `fallback-turn-2` while their own
   * `data-turn-key` held real UUIDs — the same UUIDs `messages()` reports for those turns' user
   * items. A position is not an identity: it renumbers when history virtualizes or an exchange is
   * inserted, so every join keyed on it silently moves to a different turn.
   *
   * `data-turn-key` is read first for that reason, and the search key stays as the fallback so a
   * shell that supplies a real one there keeps working unchanged.
   */
  function turnIdOf(section) {
    if (!section?.matches?.(SHELL_TURN)) {
      if (section?.matches?.(SEARCH_TURN)) {
        return section.closest?.('[data-turn-key]')?.getAttribute?.('data-turn-key') || messageIdOf(section) || null;
      }
      return section?.getAttribute?.('data-turn-id') || null;
    }
    const key = section.getAttribute('data-turn-key');
    if (key && !/^fallback-turn-\d+$/.test(key)) return key;
    return section.querySelector('[data-content-search-turn-key]')?.getAttribute('data-content-search-turn-key') || key || null;
  }
  function messageIdOf(node) {
    const explicit = node?.getAttribute?.('data-message-id');
    if (explicit) return explicit;
    const selected = node?.getAttribute?.('data-chatgpt-selection-message-id') ||
      node?.querySelector?.('[data-chatgpt-selection-message-id]')?.getAttribute?.('data-chatgpt-selection-message-id');
    if (selected) return selected;
    const listed = node?.getAttribute?.('data-chatgpt-search-message-ids') || '';
    const listedId = listed.trim().split(/\s+/).find(Boolean);
    if (listedId) return listedId;
    // The slot's layout key is not a message UUID. Only a current same-exchange
    // MAIN stamp can join it to the actual typed item; stale stamps fail closed.
    const section = node?.closest?.(SHELL_TURN), turn = section?.getAttribute('data-clf-fiber-turn');
    const stamp = node?.getAttribute?.('data-clf-fiber-message');
    if (!turn || node.getAttribute('data-clf-fiber-turn') !== turn || !stamp?.startsWith(`${turn}:`)) return null;
    try { return decodeURIComponent(stamp.slice(turn.length + 1)) || null; } catch { return null; }
  }
  /**
   * The exact page-model user id of a shell exchange whose user slot is not rendered.
   *
   * MAIN names it with `data-clf-fiber-user` (fiber.js) only when the page model holds exactly
   * one user message for the exchange. It counts only under the exchange's current turn stamp,
   * like every other MAIN stamp: a stale or foreign one reads as no user message at all.
   */
  function unrenderedUserIdOf(section) {
    const turn = section?.getAttribute?.('data-clf-fiber-turn'), stamp = section?.getAttribute?.('data-clf-fiber-user');
    if (!turn || !stamp?.startsWith(`${turn}:`)) return null;
    try { return decodeURIComponent(stamp.slice(turn.length + 1)) || null; } catch { return null; }
  }
  /**
   * Whether the page shows exactly one exchange, the chat's first, running without its question
   * (fiber.js `data-clf-fiber-first`), and no user message anywhere. The stamp counts only under
   * the exchange's current turn stamp, like every other MAIN stamp; a stale one is no evidence.
   */
  function firstQuestionPending() {
    return safe(() => {
      const all = turns();
      if (all.length !== 1 || all[0].role !== 'assistant' || messages().some(message => message.role === 'user')) return false;
      const section = all[0].node;
      if (!section?.matches?.(SHELL_TURN)) return false;
      const turn = section.getAttribute('data-clf-fiber-turn'), stamp = section.getAttribute('data-clf-fiber-first');
      return !!turn && stamp === turn;
    }, false);
  }
  function turns() {
    return safe(() => {
      const epoch = currentDomEpoch();
      if (domEpochObserver && turnsCacheEpoch === epoch && turnsCache !== null) {
        const copy = turnsCache.slice();
        turnsCacheSnapshots.add(copy);
        return copy;
      }
      const out = [];
      let previous = null;
      const keptByParent = new Map();
      const pageHidden = new Map();
      const isOnKeptPage = (node) => {
        if (node.hasAttribute?.('data-app-shell-page-surface')) return onKeptPage(node);
        const parent = node.parentElement;
        if (!parent) return false;
        if (keptByParent.has(parent)) return keptByParent.get(parent);
        let hidden = false;
        for (let page = parent.closest?.('[data-app-shell-page-surface]'); page;
          page = page.parentElement?.closest('[data-app-shell-page-surface]')) {
          let pageNone = pageHidden.get(page);
          if (pageNone === undefined) {
            pageNone = getComputedStyle(page).display === 'none';
            pageHidden.set(page, pageNone);
          }
          if (pageNone) { hidden = true; break; }
        }
        keptByParent.set(parent, hidden);
        return hidden;
      };
      for (const node of document.querySelectorAll(TURN)) {
        if (node.closest?.(`${OWN_SURFACES},.markdown,[data-markdown-text-style],[data-content-search-unit-key],[contenteditable],form,[role="dialog"],[role="menu"],nav,aside`)) continue;
        // An earlier page kept undisplayed in this tab (the source chat after a Project resume)
        // holds another conversation's turns; they are not this page's.
        if (isOnKeptPage(node)) continue;
        if (node.matches?.(SEARCH_TURN) && (node.closest?.(LEGACY_TURN) || node.closest?.(SHELL_TURN))) continue;
        if (node.matches?.(LEGACY_TURN) && node.parentElement?.closest?.(LEGACY_TURN)) continue;
        if (node.matches?.(SHELL_TURN) && node.parentElement?.closest?.('[data-turn-key]')) continue;
        const id = turnIdOf(node);
        if (node.matches?.(SHELL_TURN)) {
          const userSlotSelector = '[data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"], [data-message-author-role="user"]';
          const users = [...node.querySelectorAll(userSlotSelector)].filter(slot =>
            slot.closest('[data-turn-key]') === node && !slot.parentElement?.closest?.(userSlotSelector));
          const answered = [...node.querySelectorAll(
            '[data-chatgpt-agent-turn-start], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"], [data-message-author-role="assistant"], [class~="group/imagegen-image"], [class~="group/generated-image-preview"], [data-clf-fiber-image]'
          )].find(el => el.closest('[data-turn-key]') === node && !el.closest(userSlotSelector) && !el.closest(OWN_SURFACES));
          // Two slots with the same key in one exchange are ambiguous and stay unread. Slots with
          // their own keys are not: in a chat's later turns ChatGPT keeps a message sent into the
          // running answer in the question's exchange, as its own slot (#1662). Skipping such an
          // exchange hid the fresh turn's answer, and that turn never ended. A missing slot is not
          // ambiguous either: ChatGPT unmounts the question while its answer stays (#900), and
          // skipping the whole exchange then hid that answer's final, so its turn never ended (#910).
          // The answer keeps the exchange's own key; nothing here is joined by text or position.
          const keys = users.map(slot =>
            slot.getAttribute('data-content-search-unit-key') ||
            slot.getAttribute('data-chatgpt-search-unit-key') ||
            slot.getAttribute('data-message-id') ||
            slot.getAttribute('data-clf-fiber-message') || '');
          const unrendered = users.length ? null : unrenderedUserIdOf(node);
          if (new Set(keys).size !== keys.length || !id || (!users.length && !answered && !unrendered)) continue;
          if (users.length) for (const slot of users) out.push({ node: slot, nodes: [slot], id, role: 'user' });
          else if (unrendered) out.push({ node, nodes: [node], id, role: 'user', unrenderedUserId: unrendered });
          if (answered) out.push({ node, nodes: [node], id, role: 'assistant' });
          previous = null; continue;
        }
        const role = node.getAttribute('data-turn') || searchUnitRole(node) || null;
        if (previous && id && previous.id === id && previous.role === role) {
          previous.nodes.push(node);
          continue;
        }
        previous = { node, nodes: [node], id, role };
        out.push(previous);
      }
      if (domEpochObserver) {
        turnsCache = out;
        turnsCacheEpoch = epoch;
        turnsCacheSnapshots = new WeakSet();
        turnsCacheSnapshots.add(out);
        const copy = out.slice();
        turnsCacheSnapshots.add(copy);
        return copy;
      }
      return out;
    }, []);
  }

  function lastTurnNode() {
    return safe(() => {
      const epoch = currentDomEpoch();
      if (domEpochObserver && lastTurnNodeCacheEpoch === epoch) {
        if (!lastTurnNodeCache || lastTurnNodeCache.isConnected) return lastTurnNodeCache;
      }
      let result = null;
      const nodes = document.querySelectorAll(TURN);
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i];
        if (node.closest?.(`${OWN_SURFACES},.markdown,[data-markdown-text-style],[data-content-search-unit-key],[contenteditable],form,[role="dialog"],[role="menu"],nav,aside`)) continue;
        if (onKeptPage(node)) continue;
        if (node.matches?.(SEARCH_TURN) && (node.closest?.(LEGACY_TURN) || node.closest?.(SHELL_TURN))) continue;
        if (node.matches?.(LEGACY_TURN) && node.parentElement?.closest?.(LEGACY_TURN)) continue;
        if (node.matches?.(SHELL_TURN) && node.parentElement?.closest?.('[data-turn-key]')) continue;
        if (node.matches?.(SHELL_TURN)) {
          const id = turnIdOf(node);
          if (!id) continue;
          const userSlotSelector = '[data-content-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":user"], [data-message-author-role="user"]';
          const users = [...node.querySelectorAll(userSlotSelector)].filter(slot =>
            slot.closest('[data-turn-key]') === node && !slot.parentElement?.closest?.(userSlotSelector));
          const answered = [...node.querySelectorAll(
            '[data-chatgpt-agent-turn-start], [data-content-search-unit-key$=":assistant"], [data-chatgpt-search-unit-key$=":assistant"], [data-message-author-role="assistant"], [class~="group/imagegen-image"], [class~="group/generated-image-preview"], [data-clf-fiber-image]'
          )].find(el => el.closest('[data-turn-key]') === node && !el.closest(userSlotSelector) && !el.closest(OWN_SURFACES));
          const keys = users.map(slot =>
            slot.getAttribute('data-content-search-unit-key') ||
            slot.getAttribute('data-chatgpt-search-unit-key') ||
            slot.getAttribute('data-message-id') ||
            slot.getAttribute('data-clf-fiber-message') || '');
          const unrendered = users.length ? null : unrenderedUserIdOf(node);
          if (new Set(keys).size !== keys.length || (!users.length && !answered && !unrendered)) continue;
          result = node;
          break;
        }
        result = node;
        break;
      }
      if (domEpochObserver) {
        lastTurnNodeCache = result;
        lastTurnNodeCacheEpoch = epoch;
      }
      return result;
    }, null);
  }

  // Shell exchanges contain both sides. The normal presentation owner still
  // requires the exact user/message stamps before mounting recorded activity.
  const presentationTurns = () => turns();

  const turnNodes = (turn) =>
    turn && Array.isArray(turn.nodes) && turn.nodes.length > 0 ? turn.nodes : turn && turn.node ? [turn.node] : [];

  /** Narrow public-answer recovery for a completed GPT worker with an empty
   * page-model scan. Requires the actual native message id and its copy action;
   * synthetic ids, tool cards, extension surfaces and ambiguous rows fail closed. */
  function completedWorkerAnswer(turn) {
    return safe(() => {
      const sections = turnNodes(turn);
      if (!sections.length || !sections.includes(lastTurnNode()) || interrupted(turn)) return null;
      const visible = node => node?.isConnected && composerCssVisible(node) && displayed(node) &&
        !node.closest('[hidden], [aria-hidden="true"], [inert], [data-interrupted="true"]') &&
        !node.closest(OWN_SURFACES) && !node.closest(TOOL);
      const holders = sections.flatMap(section => [...section.querySelectorAll('[data-message-author-role="assistant"][data-message-id]')])
        .filter(visible);
      if (holders.length !== 1) return null;
      const holder = holders[0];
      const id = holder.getAttribute('data-message-id');
      const section = sections.find(node => node.contains(holder));
      if (!id || !section || section.hasAttribute('data-clf-fiber-turn') ||
          [...document.querySelectorAll('[data-message-id]')].filter(node => node.getAttribute('data-message-id') === id).length !== 1) return null;
      const markdown = [...holder.querySelectorAll('.markdown, [data-markdown-text-style="assistant-message"]')];
      if (markdown.length !== 1 || !visible(markdown[0]) ||
          markdown[0].closest('[data-message-id]') !== holder ||
          markdown[0].querySelector(OWN_SURFACES)) return null;
      const copy = [...section.querySelectorAll('button[data-testid="copy-turn-action-button"], button[aria-label="Copy message"]')]
        .filter(node => visible(node) && !node.closest('.markdown, pre, code, [data-message-author-role="user"]') &&
          !node.disabled && node.getAttribute('aria-disabled') !== 'true');
      if (copy.length !== 1) return null;
      const value = messageText(holder, 'assistant');
      if (!value || !value.trim() || value.length >= 256000 || transportFailure(value)) return null;
      return { id, text: value, node: section };
    }, null);
  }

  /**
   * Visible messages, newest last.
   *
   * textContent rather than innerText on purpose: a long user message is visually
   * clamped by ChatGPT, and the clamped part is exactly the part a five-hour session
   * cannot afford to lose.
   */
  // Read only the native badge beneath its exact stable user-message node. A
  // neighbouring assistant, quoted markup or recycled turn id cannot own it.
  const reactionSegments = new Intl.Segmenter('en', { granularity: 'grapheme' });
  function userMessageReaction(message) {
    if (message.role !== 'user' || !message.id || !message.node) return undefined;
    const holders = [...message.node.querySelectorAll('[data-message-author-role="user"][data-message-id]')];
    if (message.node.matches?.('[data-message-author-role="user"][data-message-id]')) holders.push(message.node);
    const owned = holders.filter(node => node.getAttribute('data-message-id') === message.id);
    if (owned.length !== 1) return undefined;
    const badges = [...owned[0].querySelectorAll('[data-testid="assistant-message-reaction"][role="img"]')]
      .filter(node => node.closest('[data-message-id]') === owned[0] && !node.closest('.markdown, .whitespace-pre-wrap'));
    if (!badges.length) return null;
    if (badges.length !== 1) return undefined;
    const emoji = badges[0].textContent?.trim() || '';
    // Keep aligned with shared/message-reaction.ts (extension ships unbundled).
    return emoji.length <= 32 && /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|[\u200d\ufe0f\u20e3\u{e0020}-\u{e007f}0-9#*])+$/u.test(emoji) &&
      /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(emoji) &&
      [...reactionSegments.segment(emoji)].length === 1 ? emoji : undefined;
  }

  function messages() {
    return safe(() => {
      const epoch = currentDomEpoch();
      if (domEpochObserver && messagesCacheEpoch === epoch && messagesCache !== null) {
        return messagesCache.slice();
      }
      const out = [];
      const seen = new Set();
      for (const [index, turn] of turns().entries()) out.push(...messagesIn(turn, index, seen));
      if (domEpochObserver) {
        messagesCache = out;
        messagesCacheEpoch = epoch;
        return out.slice();
      }
      return out;
    }, []);
  }

  /**
   * The messages of exactly one turn.
   *
   * Split out of messages() rather than duplicated because callers that need turn-scoped
   * evidence — "did *this* turn produce an answer" — must read the page the same way the
   * whole-conversation scan does, including the no-data-message-id fallback below. Asking
   * that question by filtering messages() on `turnId` is not the same thing: sections
   * ChatGPT renders without a turn id all report `turnId: null`, so the filter silently
   * merges every id-less turn into one.
   *
   * `seen` is shared by the whole-conversation scan so a message id rendered in two
   * sections is reported once. On its own each turn gets a fresh one.
   */
  function messagesIn(turn, index = 0, seen = new Set()) {
    return safe(() => {
      const out = [];
      const nodes = turnNodes(turn);
      let explicit = 0;
      // No slot to read: the id is the page model's, and content.js takes the exact text from
      // that same page model (userMessageSource), never from what happens to be on screen.
      if (turn.role === 'user' && turn.unrenderedUserId) {
        if (seen.has(turn.unrenderedUserId)) return out;
        seen.add(turn.unrenderedUserId);
        return [{ id: turn.unrenderedUserId, role: 'user', text: '', turnId: turn.id, node: nodes[0], interrupted: false }];
      }
      for (const section of nodes) {
        for (const row of sectionRows(section)) {
          if (seen.has(row.id)) continue;
          const role = row.roleAttr || turn.role;
          if (role !== 'user' && role !== 'assistant') continue;
          if (section.closest?.(SHELL_TURN) && role !== turn.role) continue;
          seen.add(row.id);
          explicit++;
          out.push({
            id: row.id,
            role,
            // Read with the section's own role attribute when it has one; a node that carries
            // none is read under the turn's role, which the cache cannot know in advance.
            text: row.text !== null ? row.text : messageText(row.node, role),
            turnId: turn.id,
            node: section,
            interrupted: interrupted(turn)
          });
        }
      }

      // The current ChatGPT renderer no longer gives streaming assistant prose a
      // data-message-id. Final prose is still exposed as `.markdown`; live progress
      // prose is also `.markdown`, but lives under `[data-interrupted]`. Only use the
      // fallback when there is no explicit assistant message and only collect
      // markdown outside progress/tool containers. content.js itself waits until the
      // turn has stopped generating before recording this as the final answer.
      if (turn.role === 'assistant' && explicit === 0 && !nodes[0]?.matches?.(SHELL_TURN)) {
        const parts = [];
        for (const section of nodes) {
          for (const value of sectionParts(section)) {
            if (parts[parts.length - 1] !== value) parts.push(value);
          }
        }
        if (parts.length > 0) {
          // The live renderer can leave several assistant-authored markdown blocks in one
          // logical turn: interim commentary messages followed by the actual final answer.
          // Joining them all promoted the whole visible work log to one "final answer" and
          // later re-recorded those interim messages under an older reused page turn id.
          // The final answer is the last authored markdown block. Canonical transcript
          // identity/content is captured from ChatGPT's message model by fiber.js; this DOM
          // fallback is used only for local lifecycle/compaction decisions.
          const value = parts[parts.length - 1];
          if (!transportFailure(value)) {
            out.push({
              id: `assistant:${turn.id || index}`,
              role: 'assistant',
              text: value,
              turnId: turn.id,
              node: nodes[0] || null,
              interrupted: interrupted(turn)
            });
          }
        }
      }
      return out;
    }, []);
  }

  /** A pre-Send draft lease lasts only for this operation and these exact DOM nodes. */
  function captureComposerDraft(value, stillCurrent = () => true) {
    let box = composer(), host = composerBox() || composerActions()?.host;
    let rebound = false, withdrawRebound = false;
    // Native rich-text normalization moves line breaks into paragraph structure.
    // Keep the same text comparison used by send receipts; editor identity and
    // trusted edits still revoke the lease even when a user only changes spacing.
    const compact = text => String(text || '').replace(/\s+/g, '');
    const insertedText = compact(editorText(box));
    let touched = false;
    let files = [];
    const events = ['input', 'change', 'keydown', 'pointerdown', 'paste', 'drop'];
    const changed = event => { if (event.isTrusted) touched = true; };
    for (const name of events) host?.addEventListener(name, changed, true);
    const same = () => !touched && stillCurrent() && composer() === box && box?.isConnected && compact(editorText(box)) === insertedText;
    const ownsAttachments = () => {
      if (!same() || !host) return false;
      const current = [...host.querySelectorAll('button[aria-label]')].filter(node => composerFileName(node));
      return current.length === files.length && current.every(node => files.includes(node)) &&
        !host.querySelector('[aria-busy="true"], [role="progressbar"], [data-inline-file-uploading]');
    };
    return {
      attachments(nodes) { if (same()) files = [...nodes]; },
      current: ownsAttachments,
      async clear() {
        if (!ownsAttachments() || !host) return false;
        const current = [...host.querySelectorAll('button[aria-label]')].filter(node => composerFileName(node));
        if (current.length !== files.length || current.some(node => !files.includes(node)) ||
            host.querySelector('[aria-busy="true"], [role="progressbar"], [data-inline-file-uploading]')) return false;
        for (const node of current) {
          if (!same() || !node.isConnected) return false;
          node.click();
        }
        if (current.length) await new Promise(resolve => {
          let observer, timer;
          const finish = () => { observer?.disconnect(); clearTimeout(timer); resolve(); };
          const check = () => { if (!same() || !hasComposerAttachments()) finish(); };
          observer = new MutationObserver(check);
          observer.observe(host, { childList: true, subtree: true, attributes: true });
          timer = setTimeout(finish, 1500); check();
        });
        return same() && !hasComposerAttachments() && clearPromptExact(value);
      },
      /*
       * #744: React can remount the composer between insertion and Send and keep the exact text.
       * The lease follows that replacement once, and only when nothing else could have written
       * it: no trusted edit, no attachment on either side, the same compact text. Callers allow
       * this only before Send authorization, where a fresh press cannot deliver twice.
       */
      rebind() {
        if (rebound || touched || files.length || !stillCurrent() || same()) return false;
        const next = composer(), nextHost = composerBox() || composerActions()?.host;
        if (!next?.isConnected || next === box || compact(editorText(next)) !== insertedText || hasComposerAttachments()) return false;
        for (const name of events) host?.removeEventListener(name, changed, true);
        box = next; host = nextHost; rebound = true;
        for (const name of events) host?.addEventListener(name, changed, true);
        return same();
      },
      /**
       * Withdraw text this lease inserted after its send authority was revoked. Unlike clear(),
       * this does not require the old operation predicate to remain current: losing that authority
       * is exactly why recovery must stop. It still requires exact untouched app-owned text, no
       * attachments, and follows at most one React composer remount before deleting anything.
       */
      withdraw() {
        if (touched || files.length || hasComposerAttachments()) return false;
        let current = composer();
        if (!current?.isConnected || compact(editorText(current)) !== insertedText) return false;
        if (current !== box) {
          if (withdrawRebound) return false;
          const nextHost = composerBox() || composerActions()?.host;
          for (const name of events) host?.removeEventListener(name, changed, true);
          box = current; host = nextHost; withdrawRebound = true;
          for (const name of events) host?.addEventListener(name, changed, true);
        }
        current = composer();
        if (touched || current !== box || !box?.isConnected || compact(editorText(box)) !== insertedText || hasComposerAttachments()) return false;
        return clearPromptExact(value);
      },
      dispose() { for (const name of events) host?.removeEventListener(name, changed, true); }
    };
  }

  /** A native control must belong to the rendered composer, never quoted history or a stale hidden tree. */
  function renderedComposerNode(node) {
    if (!node?.isConnected || node.closest(`${OWN_SURFACES}, ${TURN}, [data-message-author-role], [hidden], [aria-hidden="true"], [inert]`)) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    }
    return true;
  }

  function nativeComposerControls(selector) {
    const form = composer()?.closest('form');
    return [...(form || document).querySelectorAll(selector)].filter(button =>
      renderedComposerNode(button) && (!form || button.closest('form') === form));
  }

  /**
   * ChatGPT's own tool approval card ("Allow ChatGPT to use …?") is waiting for a person.
   *
   * While it stands the turn cannot move: no call reaches the app, nothing streams, and only a
   * person can answer it. Measured on the live page on 2026-10-06 (German UI): the card root
   * carries `data-codex-approval-surface="true"` and holds the Deny and Allow once buttons, while
   * the composer shows voice rather than stop. No label is read, so every language counts. A
   * card on a kept (undisplayed) page, or one without an enabled button, is not waiting.
   */
  function approvalWaiting() {
    return safe(() => waitingApprovalCard() !== null, false);
  }

  function waitingApprovalCard() {
    return [...document.querySelectorAll(APPROVAL_CARD)].find(card =>
      !onKeptPage(card) && card.getClientRects().length > 0 && card.querySelector('button:not([disabled])') !== null) ?? null;
  }

  /**
   * The waiting card as the app shows it to the person (2.1.38): its words, line by line, without
   * its buttons and key hints, and whether ChatGPT lets Allow once be pressed. In a chat with
   * external app access switched off, ChatGPT shows the card with Allow once disabled and only
   * Deny enabled (2026-10-14), so the app must not offer Allow there. Only text leaves the page.
   */
  function approvalCard() {
    return safe(() => {
      const node = waitingApprovalCard();
      if (!node) return null;
      const clone = node.cloneNode(true);
      for (const drop of clone.querySelectorAll('button, kbd, svg, script, style, [aria-hidden="true"]')) drop.remove();
      const lines = [];
      // The shared data is a <dl> (2026-10-25): a label and its value share one grid row, so each
      // term and definition is a block of its own, and a value follows its label as "label: value".
      // A term or value keeps what it wraps (a div inside a dd), so it is chosen before a plain block.
      const block = element => element.closest('dt, dd') || element.closest('div, p, li, h1, h2, h3, h4, h5, h6');
      const groups = new Map();
      // Inside one term or value, text from two separate block wrappers stays two words.
      const wrapper = new Map();
      const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const owner = node.parentElement && block(node.parentElement);
        if (!owner) continue;
        const inner = node.parentElement.closest('div, p, li, h1, h2, h3, h4, h5, h6');
        const part = owner.contains(inner) ? inner : owner;
        const gap = wrapper.has(owner) && wrapper.get(owner) !== part ? ' ' : '';
        wrapper.set(owner, part);
        groups.set(owner, (groups.get(owner) || '') + gap + node.textContent);
      }
      const push = line => { if (line && lines.at(-1) !== line && lines.length < 8) lines.push(line); };
      // A label waits for the value of its own row; a second label, another row or any other block
      // shows it alone. A pair longer than a line keeps label and value on lines of their own.
      let term = null;
      for (const [owner, text] of groups) {
        const line = text.replace(/\s+/g, ' ').trim().slice(0, 300);
        if (!line) continue;
        const pairs = owner.tagName === 'DD' && term && term.row === owner.parentElement;
        if (term && !pairs) push(term.line);
        if (owner.tagName === 'DT') { term = { line, row: owner.parentElement }; continue; }
        if (pairs && term.line.length + 2 + line.length <= 300) push(`${term.line}: ${line}`);
        else { if (pairs) push(term.line); push(line); }
        term = null;
      }
      if (term) push(term.line);
      return { node, lines, allow: approvalButton(node, 'allow') !== null };
    }, null);
  }

  /** Deny carries an Esc key hint and Allow once a Return hint (2026-10-14); no label is read. */
  function approvalButton(card, choice) {
    const hint = choice === 'deny' ? 'Esc' : choice === 'allow' ? '\u23CE' : null;
    if (!hint) return null;
    const buttons = [...card.querySelectorAll('button')].filter(button =>
      [...button.querySelectorAll('kbd')].some(kbd => kbd.textContent.trim() === hint));
    const button = buttons.length === 1 ? buttons[0] : null;
    return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' ? button : null;
  }

  /**
   * Presses Deny or Allow once on exactly the card the person answered in the app. A card that is
   * gone or replaced is never answered through an old reference, and the options menu beside
   * Allow once (where "always" lives) is never touched.
   */
  function answerApprovalCard(card, choice) {
    return safe(() => {
      if (!card || !card.isConnected || waitingApprovalCard() !== card) return 'card_changed';
      const button = approvalButton(card, choice);
      if (!button) return 'unavailable';
      button.click();
      return 'clicked';
    }, 'unavailable');
  }

  /** Stop is a busy hint only; the exact provider terminal still owns turn completion. */
  function generating() {
    return safe(() => {
      if (stopControls().length > 0) return true;
      // Historical interrupted exchanges can retain in_progress forever. Only the
      // latest native response can describe this composer's current generation.
      const latest = [...document.querySelectorAll(SHELL_TURN)].filter(node =>
        !node.closest(`${OWN_SURFACES},.markdown,[data-markdown-text-style],[data-content-search-unit-key],[contenteditable]`) &&
        !onKeptPage(node)).at(-1);
      if (latest?.getAttribute('data-clf-shell-running') !== location.pathname) return false;
      /*
       * The stamp alone is not enough, and the comment above understates why: `in_progress` is
       * React's own word, it outlives an interrupted exchange, and the "latest turn only" guard
       * does not help when the latest turn *is* the interrupted one.
       *
       * Measured on the live page on 2026-09-26, in the chat this was found in: all three shell
       * turns carried `data-clf-shell-running` for the current pathname at once, hours after the
       * generation had died. Three turns cannot be running. `generating()` therefore answered yes
       * for the rest of the chat's life, `nowGenerating` never went false, and the observer's whole
       * outcome branch — the only path that can end a turn — was unreachable. The turn stayed open
       * for nine hours, and with it the compaction handoff and every queued follow-up behind it.
       *
       * The composer settles it without a label or a clock: voice, send and stop are one button in
       * one slot on this shell, so a slot occupied by anything that is not the stop square is a
       * page that is not generating, whatever React still says. An empty slot proves nothing and is
       * left to the stamp.
       */
      const primary = primarySlotControls();
      if (primary.length > 0 && !primary.some(isStopSquare)) return false;
      return true;
    }, false);
  }

  /**
   * The stop control on a composer whose buttons carry nothing but a translated label.
   *
   * `STOP` is a list of English labels and two test ids. ChatGPT's newer composer has neither:
   * voice, send and stop are the same `type="button"` in the same slot, and only the label and
   * the icon change. On a localised install the label is translated — `aria-label="Durdur"`
   * measured on a Turkish page on 2026-09-25 — so stop was never found, `generating()` never
   * said yes, and nothing could end a turn through the page.
   *
   * What is not translated is the icon. Stop is a rounded square: one `path`, its `d` beginning
   * `M4.5 5.75`. The dictation control in the same slot draws four paths and carries
   * `data-state`; send draws an arrow. Matching the square is therefore both locale-free and
   * narrow, and narrow is what matters here: a send button mistaken for stop would report a
   * generation that never ends.
   *
   * Tried second, never first. Where the labels do match they stay authoritative.
   */
  const STOP_SQUARE = /^\s*M4\.5 5\.75/;
  /**
   * The composer's primary-action slot: the one button that is voice, send or stop by turn.
   *
   * Named separately because who occupies it is evidence in its own right — see `generating`.
   */
  function primarySlotControls() {
    const form = composer()?.closest('form');
    if (!form) return [];
    const primary = [...form.querySelectorAll('button[class*="size-token-button-composer"][class*="bg-composer-primary"]')]
      .filter(button => renderedComposerNode(button) && button.closest('form') === form);
    if (primary.length > 0) return primary;
    const trailing = [...form.querySelectorAll(TRAILING)].filter(container => container.closest('form') === form);
    if (trailing.length === 0) return [];
    const out = [];
    const seen = new Set();
    for (const container of trailing) {
      for (const button of container.querySelectorAll('button')) {
        if (seen.has(button)) continue;
        seen.add(button);
        if (!renderedComposerNode(button) || button.closest('form') !== form) continue;
        if (button.hasAttribute('data-state')) continue;
        if (button.matches(SEND) || button.matches(SPEECH)) continue;
        out.push(button);
      }
    }
    return out;
  }

  /** The rounded square, which is the one thing about stop that nobody translates. */
  function isStopSquare(button) {
    // The dictation control keeps a popover state on itself; stop never does.
    if (!button || button.hasAttribute('data-state')) return false;
    const paths = button.querySelectorAll('svg path');
    const rects = button.querySelectorAll('svg rect');
    if (paths.length === 1 && rects.length === 0) return STOP_SQUARE.test(paths[0].getAttribute('d') || '');
    if (paths.length === 0 && rects.length === 1 &&
        button.querySelectorAll('svg circle, svg ellipse, svg line, svg polyline, svg polygon, svg use').length === 0) {
      const w = Number.parseFloat(rects[0].getAttribute('width') || '');
      const h = Number.parseFloat(rects[0].getAttribute('height') || '');
      if (Number.isFinite(w) && Number.isFinite(h)) {
        return w > 0 && h > 0 && Math.abs(w - h) <= Math.max(w, h) * 0.2;
      }
      return !Number.isFinite(w) && !Number.isFinite(h);
    }
    return false;
  }

  function localeFreeStopControls() {
    return primarySlotControls().filter(isStopSquare);
  }

  function stopControls() {
    const labelled = nativeComposerControls(STOP);
    return labelled.length > 0 ? labelled : localeFreeStopControls();
  }

  /**
   * Send, found without a label, for the same composer and the same reason as the square above.
   *
   * All three of `SEND`'s strategies fail on ChatGPT's newer composer: the `data-testid` is gone,
   * `aria-label^="Send"` is translated, and nothing in that slot is `type="submit"` any more —
   * voice, send and stop are one `type="button"`. Measured on a Turkish page on 2026-09-25 and
   * reported in #415 on an English one: a new chat opened, the prompt was typed, and nothing was
   * ever submitted, because `submitDraft` waits on `sendButton()` and deliberately has no Enter
   * fallback ("neither a guessed Enter nor an unrelated Stop/composer-clear is evidence that this
   * draft was submitted").
   *
   * Send has no icon signature of its own worth trusting — an arrow's path data is not a contract
   * — so this identifies it by the state it is the only non-stop, non-voice occupant of. With text
   * standing in the composer, the candidate cannot be stop (which draws the rounded square or
   * matches `STOP`) and cannot be voice (which the composer replaces as soon as it holds text, and
   * which carries `data-state` regardless). Both are excluded explicitly, including while a turn is
   * generating (#1231), and one candidate is still required, so an unexpected control refuses
   * rather than being clicked.
   */
  function localeFreeSendControls() {
    const box = composer();
    const form = box?.closest('form');
    if (!form) return [];
    // Read the editor here rather than reusing the submitter's own `draftText`, which is a local
    // closure over its captured box. Only "the composer holds something" is needed, not equality.
    const drafted = (typeof box.innerText === 'string' ? box.innerText : editorText(box)).trim();
    if (drafted === '') return [];
    const stops = new Set(stopControls());
    return [...form.querySelectorAll('button[class*="size-token-button-composer"][class*="bg-composer-primary"]')]
      .filter(button => {
        if (!renderedComposerNode(button) || button.closest('form') !== form || stops.has(button)) return false;
        // Dictation keeps a popover state on itself; send never does.
        if (button.hasAttribute('data-state')) return false;
        if (isStopSquare(button)) return false;
        const paths = button.querySelectorAll('svg path');
        // Not the stop square, and not the four-path microphone.
        if (paths.length === 1 && STOP_SQUARE.test(paths[0].getAttribute('d') || '')) return false;
        return paths.length >= 1 && paths.length <= 2;
      });
  }

  function sendControls() {
    const labelled = nativeComposerControls(SEND);
    return labelled.length > 0 ? labelled : localeFreeSendControls();
  }

  function stopButton() {
    return safe(() => {
      const buttons = stopControls();
      return buttons.length === 1 ? buttons[0] : null;
    }, null);
  }

  /** Only a visible, enabled native Stop control may end a proven turn. */
  function stopGeneration(stillCurrent) {
    if (typeof stillCurrent !== 'function' || !stillCurrent()) return false;
    const button = stopButton();
    if (!button || !button.isConnected || button.disabled || button.getAttribute('aria-disabled') === 'true' ||
        button.hidden || button.closest('[hidden],[inert]') || button.getClientRects().length === 0) return false;
    const style = getComputedStyle(button);
    if (style.display === 'none' || style.visibility === 'hidden' || !stillCurrent()) return false;
    button.click();
    return true;
  }

  /** The page-owned Send control, exposed so content.js can witness an actual submission. */
  function sendButton() {
    return safe(() => {
      const buttons = sendControls();
      return buttons.length === 1 ? buttons[0] : null;
    }, null);
  }

  // File tiles can appear while ChatGPT is still processing them and disables Send
  // through ARIA only. Upload readiness and the final click must use the same gate.
  function sendButtonEnabled(button) {
    return !!button && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
  }

  /**
   * The live progress line of a turn.
   *
   * ChatGPT keeps its running commentary inside the block it also marks with
   * data-interrupted, so that attribute doubles as the anchor for both.
   */
  function progressLine(turn) {
    return safe(() => {
      const parts = [];
      for (const section of turnNodes(turn)) {
        // Outermost containers only. These boxes nest, and reading whichever one came last
        // in document order made this value flip between the whole reasoning block and
        // whatever inner box was newest. A shrink is not a prefix of what came before, so
        // the delta below could only report it as brand-new text — which is exactly how the
        // same commentary line came to be printed two and three times.
        for (const box of progressRoots(section)) {
          const lines = pageText(box, 32_000)
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean);
          if (lines.length > 0) parts.push(lines.join('\n'));
        }
      }
      return parts.length > 0 ? parts.join('\n').slice(0, 8000) : null;
    }, null);
  }

  /**
   * The outermost commentary containers of one section, in document order.
   *
   * Outermost only. These boxes nest, and a scan that returns the inner ones too reports
   * the same sentence under two identities — which is how one caption came to be recorded,
   * and drawn, several times over.
   */
  /**
   * The identity a commentary root inherits from the prose block it swallowed, if any.
   *
   * The two families of item here are told apart by where the text sits: prose blocks are
   * `.markdown` *outside* a `[data-interrupted]` container, commentary is what is inside
   * one. ChatGPT moves text across that line mid-answer — it mounts the markdown first and
   * wraps it a moment later — and the same visible words were then reported twice, once
   * under each family's stamp. The commentary chain revises itself correctly, so what the
   * user saw was a frozen truncated prefix of their answer sitting above the answer:
   * "Yeah bro, I'll stay on the **current" and then the whole paragraph, in one turn.
   *
   * It is one block of text, so it gets one identity: the stamp the prose block already
   * carries from this same generation. Only when the root has exactly one stamped block —
   * two would make the inheritance a guess, and a guess here merges two different things
   * into one row.
   */
  function adoptedProseId(box, namespace) {
    if (!box || !box.querySelectorAll) return '';
    let found = '';
    for (const node of box.querySelectorAll('[data-clf-assistant-prose-id]')) {
      const stamp = node.getAttribute('data-clf-assistant-prose-id') || '';
      if (stamp.indexOf(`${namespace}#`) !== 0) continue;
      if (found) return '';
      found = stamp;
    }
    return found;
  }

  function progressRoots(section) {
    return [...section.querySelectorAll('[data-interrupted]')].filter(
      (node) => !(node.parentElement && node.parentElement.closest && node.parentElement.closest('[data-interrupted]'))
    );
  }

  /**
   * Stamps a list of nodes with per-generation identities, reusing a stamp only within the
   * generation that minted it.
   *
   * The namespace is the caller's generation key, and that is the whole point. Stamping
   * with ChatGPT's `data-turn-id` looked equivalent and was not: live, the page reuses the
   * id `request-<conversation>-0` for turn after turn, and it reuses the commentary
   * container node itself across turns as well. So a stamp minted on turn one was still
   * sitting on the node during turn four, every turn's commentary was recorded under one
   * identity, and the recorder folded four different captions into one row at the position
   * of the first. A stamp from another generation is therefore treated as absent.
   *
   * Within a generation the stamp is what ties identity to the node's own lifecycle: React
   * keeping the node — including reparenting it — keeps the id, and a container ChatGPT
   * genuinely replaces gets a new one. The ordinal is only how an unstamped node is *named*;
   * two nodes carrying the same stamp (React cloned a subtree) are separated rather than
   * merged, because merging them would put two different things in one row.
   */
  function stampIdentities(nodes, attribute, key, letter) {
    const namespace = `${key}#`;
    const taken = new Set();
    const ids = [];
    for (const node of nodes) {
      const stamp = node && node.getAttribute ? node.getAttribute(attribute) : null;
      if (stamp && stamp.indexOf(namespace) === 0 && !taken.has(stamp)) {
        taken.add(stamp);
        ids.push(stamp);
      } else {
        ids.push(null);
      }
    }
    let next = 0;
    for (let at = 0; at < nodes.length; at++) {
      if (ids[at]) continue;
      let id = `${namespace}${letter}${next++}`;
      while (taken.has(id)) id = `${namespace}${letter}${next++}`;
      taken.add(id);
      ids[at] = id;
      try {
        nodes[at].setAttribute(attribute, id);
      } catch {
        // A DOM that will not take the stamp still gets a usable id for this pass; it
        // simply cannot keep it across a redraw. One row per redraw is the old failure,
        // so the caller's own per-id state is what actually holds the line here.
      }
    }
    return ids;
  }

  /**
   * One commentary container's text, with the streaming double-write collapsed.
   *
   * `textContent` of a live commentary container is not the sentence on screen. While
   * ChatGPT streams, the container holds the raw markdown buffer *and* the parsed render of
   * the same words at the same time, so reading it naively returns
   * `…**that screenshot basically confirms` immediately followed by
   * `…that screenshot basically confirms the gate theory`. That is a real duplication in
   * what the page exposes, not a bug in how it is read, and every layer downstream that
   * tried to reconcile snapshots against each other was reconciling text that already said
   * everything twice.
   *
   * Two collapses, because the page produces the duplication in two shapes.
   *
   * Within a line, because there is very often no newline between the two copies at all.
   * The recorded example is a single line reading
   * `Yep bro, **that screenshot basically confirmsYep bro, that screenshot basically
   * confirms the gate theory` — the raw buffer runs straight into the rendered copy, and a
   * deduper that only looks across lines cannot see it. So a line that begins with a long
   * prefix which then starts again immediately is cut back to the second copy, which is the
   * complete one: the buffer is always the shorter, earlier half.
   *
   * Then across lines, where a block contained in one already kept — or containing one —
   * collapses to the longer of the two.
   *
   * Markdown punctuation is ignored for both comparisons; the text kept is always the
   * page's own, never a rewritten one. The prefix has to be long to count, because prose
   * legitimately repeats short openings and this must never eat a real sentence.
   */
  const MARKDOWN_CHAR = /[*_`#>~[\]()]/;
  const SPACE_CHAR = /\s/;
  const bareText = (value) => value.replace(/[*_`#>~[\]()]/g, '').replace(/\s+/g, ' ').trim();

  /** Shortest repeated opening that is taken as a streaming double-write rather than prose. */
  const MIN_ECHO_CHARS = 12;

  /**
   * Where the segment starting at `from` is immediately restated, or -1.
   *
   * A restatement has to be exact and back-to-back — `plain.slice(from, cut)` repeated at
   * `cut` — so this never fires on prose that merely opens the same way twice. The candidate
   * positions are the places the segment's own opening occurs again, which is a handful of
   * indices rather than every one; a commentary line can be thousands of characters long and
   * this runs on every container on every tick. The nearest candidate wins, because the
   * shortest restated segment is the one that was interrupted earliest.
   */
  function echoCut(plain, from) {
    const probe = plain.slice(from, from + MIN_ECHO_CHARS);
    if (probe.length < MIN_ECHO_CHARS) return -1;
    for (let at = plain.indexOf(probe, from + MIN_ECHO_CHARS); at > from; at = plain.indexOf(probe, at + 1)) {
      const width = at - from;
      if (at + width > plain.length) break;
      // Two words at minimum. A repeated single long word is a word, not a double-write.
      if (plain.slice(from, at).indexOf(' ') < 0) continue;
      if (plain.slice(from, at) === plain.slice(at, at + width)) return at;
    }
    return -1;
  }

  /**
   * A line the page wrote over itself while streaming, reduced to its last and fullest pass.
   *
   * Measured live: ChatGPT's commentary container briefly holds the paragraph it is replacing
   * alongside the replacement, and `innerText` runs the two together without a newline. The
   * result is not `A + A` but a chain of ever-longer prefixes — `**Schritt 3 erled` then
   * `Schritt 3 erledigt: Die ersten 15 Zeilen` then the same sentence carried further — all on
   * one line, which is how a single interim message came to be stored reading itself three and
   * four times over. Only `A + A` was recognised before, so none of that chain was caught.
   *
   * Each pass is a prefix of the one after it, so stripping the restated segment repeatedly
   * peels the chain from the front and leaves the last pass. Markdown punctuation is ignored
   * for the comparison; the text kept is always the page's own, never a rewritten one, and a
   * line the page did not double is returned untouched.
   */
  function dropEcho(line) {
    // React can briefly mount the old streaming buffer immediately beside the new one with
    // no separator at all. The smallest live reproducer was `I’veI’ve gotI’ve got ...`:
    // the old long-echo guard intentionally ignored the four-character first pass, so the
    // corruption survived and every later snapshot compounded it. Peel only *immediate*
    // duplicate prefixes whose join has no whitespace; normal prose such as `ha ha` keeps
    // its separating space and is therefore untouched. Repeating this also handles the
    // growing-prefix chain: A + AB + ABC -> AB + ABC -> ABC.
    let compact = line;
    for (;;) {
      let cut = -1;
      const max = Math.min(200, Math.floor(compact.length / 2));
      for (let width = 3; width <= max; width++) {
        const prefix = compact.slice(0, width);
        if (/\s$/.test(prefix) || /^\s/.test(compact.slice(width))) continue;
        if (compact.slice(width).startsWith(prefix)) {
          cut = width;
          break;
        }
      }
      if (cut < 0) break;
      compact = compact.slice(cut);
    }
    line = compact;
    if (line.length < MIN_ECHO_CHARS * 2) return line;
    const chars = [];
    const origin = [];
    for (let at = 0; at < line.length; at++) {
      const ch = line[at];
      if (MARKDOWN_CHAR.test(ch)) continue;
      if (SPACE_CHAR.test(ch)) {
        if (chars.length === 0 || chars[chars.length - 1] === ' ') continue;
        chars.push(' ');
        origin.push(at);
        continue;
      }
      chars.push(ch);
      origin.push(at);
    }
    const plain = chars.join('');
    let from = 0;
    for (let cut = echoCut(plain, from); cut > from; cut = echoCut(plain, from)) from = cut;
    return from === 0 ? line : line.slice(origin[from]).trim();
  }

  function commentaryText(node) {
    const blocks = pageText(node, 32_000)
      .split('\n')
      .map((line) => dropEcho(line.trim()))
      .filter(Boolean);
    const kept = [];
    for (const block of blocks) {
      const plain = bareText(block);
      if (!plain) continue;
      let merged = false;
      for (let at = 0; at < kept.length; at++) {
        const held = bareText(kept[at]);
        if (held.indexOf(plain) >= 0) {
          merged = true;
          break;
        }
        if (plain.indexOf(held) >= 0) {
          kept[at] = block;
          merged = true;
          break;
        }
      }
      if (!merged) kept.push(block);
    }
    return kept.join('\n').slice(0, 8000);
  }

  /**
   * This turn's visible commentary, as identified items rather than as one blob of text.
   *
   * `progressLine()` answers "what does the whole reasoning area say right now", which is
   * the wrong question for recording. ChatGPT grows one caption block in place, reparents
   * it, shrinks it during a re-layout and grows it again; a caller comparing consecutive
   * blobs can only see "the text changed" and has to guess whether that is new commentary
   * or the same commentary redrawn. It guessed wrong, repeatedly, and every wrong guess
   * became another stored event and another row on screen.
   *
   * `key` is the caller's generation key — see stampIdentities for why it may not be
   * ChatGPT's turn id.
   */
  function progressItems(turn, key) {
    return safe(() => {
      const namespace = key || (turn && turn.id) || 'turn';
      const boxes = [];
      for (const section of turnNodes(turn)) boxes.push(...progressRoots(section));
      const ids = stampIdentities(boxes, 'data-clf-progress-id', namespace, 'p');

      const out = [];
      for (let at = 0; at < boxes.length; at++) {
        const value = commentaryText(boxes[at]);
        if (value) out.push({ id: adoptedProseId(boxes[at], namespace) || ids[at], text: value });
      }
      return out;
    }, []);
  }

  function interrupted(turn) {
    return safe(
      () =>
        turnNodes(turn).some((section) => {
          const memo = memoOf(section);
          if (memo && memo.interrupted !== null) return memo.interrupted;
          const value = section.querySelector('[data-interrupted="true"]') !== null;
          if (memo) memo.interrupted = value;
          return value;
        }),
      false
    );
  }

  /** Marks ChatGPT's own progress/reasoning containers so our CSS can make them legible. */
  function markProgress(turn) {
    return safe(() => {
      let marked = 0;
      for (const section of turnNodes(turn)) {
        for (const box of section.querySelectorAll('[data-interrupted]')) {
          if (!box.hasAttribute('data-clf-progress')) marked++;
          box.setAttribute('data-clf-progress', '1');
        }
      }
      return marked;
    }, 0);
  }

  /**
   * Is this candidate really one tool row?
   *
   * `div.pointer-events-none.contents` is a layout shape, not a semantic one: ChatGPT uses
   * display-contents wrappers in several places, and matching the class alone once counted
   * containers that hold a whole answer. A tool row is a short header line — no prose, no
   * nested tool row — so require that shape rather than trusting the class.
   *
   * A block we have already relabelled is always accepted. Expanding one puts its output
   * inside, which would otherwise make our own row stop looking like a tool row and let
   * its call be handed to a different block on the next repaint.
   */
  function isToolBlock(node) {
    if (node.hasAttribute && node.hasAttribute('data-clf-call')) return true;
    // A row that carries the tool-call control is a tool row whatever its size. Expanding
    // one puts its result — markdown and all — inside it, and the length/markdown test
    // below would then stop recognising it. Judging by the control instead of by the body
    // is what keeps an expanded connector result out of the chronology as prose.
    if (node.querySelector && node.querySelector(CONNECTOR)) return true;
    if (node.closest && node.closest(CONNECTOR)) return true;
    if (node.querySelector && node.querySelector('.markdown')) return false;
    // The semantic icon pile owns the new status row even before its caption arrives.
    if (node.matches?.(STATUS_V5)) return true;
    const label = (node.textContent || '').replace(/\s+/g, ' ').trim();
    return label.length > 0 && label.length <= 200;
  }

  /**
   * Collapse nested selector matches without comparing every node with every other node.
   * Long chats can contain hundreds of activity rows; the old `filter(...some(...))`
   * shape turned every transcript pass into quadratic containment work.
   */
  function collapseNested(found, keepInnermost) {
    if (found.length < 2) return found;
    const candidates = new Set(found);
    if (keepInnermost) {
      const containsCandidate = new Set();
      for (const node of found) {
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          if (candidates.has(parent)) containsCandidate.add(parent);
        }
      }
      return found.filter((node) => !containsCandidate.has(node));
    }
    return found.filter((node) => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (candidates.has(parent)) return false;
      }
      return true;
    });
  }

  /** The tool-call blocks of one logical turn, across every split section, in DOM order. */
  function toolBlocks(turn) {
    return safe(
      () =>
        turnNodes(turn).flatMap((section) => {
          const memo = memoOf(section);
          if (memo && memo.blocks) return memo.blocks;
          const current = [...section.querySelectorAll(TOOL)];
          const found = (current.length > 0 ? current : [...section.querySelectorAll(TOOL_LEGACY)]).filter(
            isToolBlock
          );
          // The two shapes nest — the display-contents wrapper can sit inside the legacy
          // span — and relabelling both would put our icon and title inside our own row.
          // Keep the innermost, which is the element that actually carries the label.
          const blocks = collapseNested(found, true);
          if (memo) memo.blocks = blocks;
          return blocks;
        }),
      []
    );
  }

  /**
   * Whether this block is a connector (API tool) row rather than a built-in one.
   *
   * Structural, not textual: the row carries the control named by CONNECTOR, and built-in
   * rows — "Searched the web", canvas, image generation — do not. That makes it stable
   * across locales and immune to the label games a name-frequency guess is open to.
   *
   * It says "a connector", not "this connector". The provider's identity — the account
   * name, the tool name, the request path — exists in ChatGPT's client state and appears
   * in the expanded card and the side panel, but nothing in the collapsed row carries it,
   * so a Gmail or Calendar row is indistinguishable from this app's from here. Callers
   * that use this as evidence must treat it as narrowing, not as proof of provider.
   */
  /**
   * Visible assistant activity in the exact DOM order ChatGPT drew it.
   *
   * GemForge remains authoritative for its own call labels/results. This only supplies
   * the missing chronology: a visible commentary paragraph can sit between two calls, and
   * the recorder clock cannot recover that after a fast turn. ChatGPT's completed DOM can.
   */
  function activityItems(turn) {
    return safe(() => {
      const out = [];
      let markerBase = 0;
      for (const section of turnNodes(turn)) {
        const roots = [...section.querySelectorAll('[data-interrupted]')].filter((node) => {
          const parent = node.parentElement && node.parentElement.closest
            ? node.parentElement.closest('[data-interrupted]')
            : null;
          return !parent;
        });

        for (const root of roots) {
          // ChatGPT's reasoning is one outer data-interrupted container. Its inner
          // display-contents activity rows are the *actual chronology slots*; plain text
          // between them is the visible commentary. Replacing those rows with sentinels in
          // a clone gives us the ordering without having to depend on hashed prose classes.
          // Strip our own stream before reading a single character of this subtree. Without
          // it, every repaint reads back what we rendered last time and republishes it.
          const clone = stripOwn(root.cloneNode(true));
          const found = [...clone.querySelectorAll(TOOL)].filter(isToolBlock);
          const slots = collapseNested(found, true);
          if (slots.length === 0) {
            const value = (clone.innerText || clone.textContent || '').trim();
            if (value) out.push({ kind: 'progress', text: value });
            continue;
          }

          const markers = [];
          slots.forEach((node, index) => {
            const token = `\n[[CLF_ACTIVITY_${markerBase + index}]]\n`;
            markers.push(token.trim());
            node.replaceWith(document.createTextNode(token));
          });
          markerBase += slots.length;

          const text = (clone.innerText || clone.textContent || '').replace(/\u00a0/g, ' ');
          const pattern = /\[\[CLF_ACTIVITY_(\d+)\]\]/g;
          let at = 0;
          let match;
          while ((match = pattern.exec(text)) !== null) {
            const prose = text.slice(at, match.index).trim();
            if (prose) out.push({ kind: 'progress', text: prose });
            out.push({ kind: 'tool' });
            at = match.index + match[0].length;
          }
          const tail = text.slice(at).trim();
          if (tail) out.push({ kind: 'progress', text: tail });
        }
      }
      return out;
    }, []);
  }

  /**
   * Whether this row is one of our own connector calls rather than something ChatGPT did.
   *
   * The answer is remembered on the row once it is known, and that is the point. The only
   * live marker is the control ChatGPT puts in a connector row, and it does not survive
   * everything the page does to that row: a collapse, a relabel, a React replacement of the
   * button can all take it away. A row that loses its marker then reads as ChatGPT-native,
   * and the call this app already recorded first-hand — with its arguments, outcome and
   * duration — gets written down a second time as an anonymous page caption.
   *
   * Being wrong in this direction is cheap and the other direction is not: a row wrongly
   * remembered as ours is one missing native caption, while a row wrongly read as native is
   * a duplicate of work already in the log.
   */
  function isConnectorBlock(node) {
    return safe(() => {
      if (!node) return false;
      if (node.getAttribute && node.getAttribute('data-clf-local') === '1') return true;
      const found = !!node.querySelector(CONNECTOR) || !!node.closest(CONNECTOR);
      if (found) markLocalBlock(node);
      return found;
    }, false);
  }

  /**
   * Records that a row belongs to this connector, for callers who know it from elsewhere.
   *
   * The Fiber pass can prove it — a request whose resource path is this app's — and that
   * proof outlives the DOM control, so it is worth keeping on the row.
   */
  function markLocalBlock(node) {
    return safe(() => {
      if (!node || !node.setAttribute) return false;
      node.setAttribute('data-clf-local', '1');
      return true;
    }, false);
  }

  /**
   * Whether this node is a connector row or contains one.
   *
   * Separate from isConnectorBlock because the questions are different: that one asks what
   * a known tool row is, and answers upwards as well, while this one asks whether an
   * arbitrary node that just appeared brought any evidence with it. React inserts whole
   * subtrees, so the row is as often a descendant of what was added as it is the node
   * itself, and only looking at the node would miss it.
   */
  function hasConnectorRow(node) {
    return safe(() => !!node && node.nodeType === 1 && (node.matches(CONNECTOR) || !!node.querySelector(CONNECTOR)), false);
  }

  /**
   * The connector rows inside a root, outermost first and counted once each.
   *
   * The evidence path asks this rather than filtering toolBlocks(), and that is deliberate.
   * toolBlocks() exists for *relabelling*, so it has to find the element that carries the
   * visible title, which means the display-contents/tool-message shapes and a heuristic
   * about what a row looks like. Attribution needs none of that: it only needs to know how
   * many connector calls this page has shown, and the one anchor that says so is CONNECTOR.
   * Depending on the relabelling shapes for it meant a renderer change that moved the title
   * silently turned every call in the browser into an unplaceable one.
   *
   * Nested matches are collapsed to the outermost, so a row whose control is labelled twice
   * — the wrapper and the button inside it — is still one call.
   */
  function connectorRows(root) {
    return safe(() => {
      const scope = root || document;
      const found = [...scope.querySelectorAll(CONNECTOR)];
      if (scope.nodeType === 1 && scope.matches(CONNECTOR)) found.unshift(scope);
      return collapseNested(found, false);
    }, []);
  }

  /**
   * The exact MAIN-world scan reference stamped on this block's connector row, or null.
   *
   * An index alone is not identity: React can leave a row stamped `0` from an earlier scan
   * while the next scan also has a completely different descriptor at index 0. The helper
   * therefore stamps `{scanToken,index}` and callers must match both. Numeric/legacy stamps
   * deliberately fail closed rather than being reinterpreted against a newer frame.
   */
  function fiberRef(block) {
    return safe(() => {
      if (!block) return null;
      const marked =
        (block.closest && block.closest('[data-clf-fiber]')) ||
        (block.querySelector && block.querySelector('[data-clf-fiber]'));
      if (!marked) return null;
      const value = marked.getAttribute('data-clf-fiber');
      if (!value) return null;
      const split = value.lastIndexOf(':');
      if (split <= 0 || split === value.length - 1) return null;
      const scanToken = value.slice(0, split);
      const rawIndex = value.slice(split + 1);
      if (scanToken.length > 64 || !/^\d+$/.test(rawIndex)) return null;
      const index = Number(rawIndex);
      if (!Number.isInteger(index) || index < 0) return null;
      return { scanToken, index };
    }, null);
  }

  /**
   * The single text node inside a tool block that reads "Called tool".
   *
   * Found structurally — the first text-bearing leaf of the block's header button —
   * rather than by matching the English string, so it also works in other languages.
   */
  function toolLabel(block) {
    return safe(() => {
      const marked = block.querySelector('[data-clf-label]');
      if (marked) return marked;
      const header = block.querySelector('button') || block;
      for (const node of header.querySelectorAll('*')) {
        if (node.children.length === 0 && (node.textContent || '').trim().length > 0) {
          node.setAttribute('data-clf-label', '1');
          return node;
        }
      }
      return null;
    }, null);
  }

  /**
   * Visible error banners plus narrowly recognised transport-failure markdown.
   *
   * Occurrences, not strings. The same wording failing twice is two failures, and the
   * caller has to be able to tell them apart: keyed on text alone, "Message delivery timed
   * out" on turn nine was indistinguishable from the same banner on turn three, so the
   * second one was never recorded and — because the outcome check consults the same
   * filter — the failed turn could be written down as completed instead.
   *
   * What gives an occurrence its identity is the node it is rendered in, plus the turn it
   * belongs to when it is inside one. A toast lives outside every turn, so it has no
   * turnId; its node is still its identity.
   *
   * "Visible" is load-bearing and used to be assumed rather than checked. ChatGPT announces
   * ordinary UI state through screen-reader-only `role="alert"` live regions, so a session
   * accumulated "Reasoning details opened", "Actions refreshed." and "Dictation is active
   * and in use" as recorded chat errors — 60 of them against 5 real transport failures in
   * one run — and every error count the app showed was inflated by them. An offscreen
   * announcement is not a banner. Neither is this extension's own surface, which was
   * recording "GemForge Desktop is now connected" as a ChatGPT failure.
   */
  const acknowledgedAccessNotices = new WeakSet();
  // The last access-limit notice read, kept past its acknowledgement: one read and closed while the
  // model picker ran is still the reason a delivery stopped (CodeRabbit on #1900).
  let lastAccessNotice = null;
  /** The access-limit notice read at or after `since` (ms), or '' when none was. */
  function accessNoticeSince(since) {
    return lastAccessNotice && lastAccessNotice.at >= since ? lastAccessNotice.text : '';
  }
  const RETRY_ERROR_CONTAINER_SELECTOR =
    '[role="alert"], [role="alertdialog"], [role="dialog"], .error, [data-testid*="error"]';
  const RETRY_SKIP_TAGS = new Set([
    'NAV', 'ASIDE', 'HEADER', 'FORM', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PRE', 'CODE', 'TEXTAREA'
  ]);
  function collectRetryCandidateButtons(observedTurns) {
    const buttons = [];
    const seen = new Set();
    const addButton = (button) => {
      if (button && !seen.has(button)) {
        seen.add(button);
        buttons.push(button);
      }
    };
    const addFromScope = (scope) => {
      if (!scope || typeof scope.querySelectorAll !== 'function') return;
      for (const button of scope.querySelectorAll('button') || []) addButton(button);
    };
    for (const container of document.querySelectorAll(RETRY_ERROR_CONTAINER_SELECTOR) || []) {
      addFromScope(container);
    }
    const recentTurnNodes = new Set();
    const recentStart = Math.max(0, observedTurns.length - 2);
    for (let i = recentStart; i < observedTurns.length; i++) {
      for (const section of turnNodes(observedTurns[i])) {
        if (!section) continue;
        recentTurnNodes.add(section);
        addFromScope(section);
      }
    }
    for (const button of document.querySelectorAll('form button') || []) addButton(button);
    const body = document.body;
    if (body && body.children && typeof body.children.length === 'number') {
      const skippedTurnNodes = new Set();
      for (let i = 0; i < recentStart; i++) {
        for (const section of turnNodes(observedTurns[i])) {
          if (section && !recentTurnNodes.has(section)) skippedTurnNodes.add(section);
        }
      }
      const stack = [];
      for (let i = body.children.length - 1; i >= 0; i--) stack.push(body.children[i]);
      while (stack.length > 0) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (skippedTurnNodes.has(el) || recentTurnNodes.has(el)) continue;
        const tag = el.tagName;
        if (tag === 'BUTTON') {
          addButton(el);
          continue;
        }
        if (RETRY_SKIP_TAGS.has(tag)) continue;
        if (el.hidden || el.hasAttribute?.('inert') || el.getAttribute?.('aria-hidden') === 'true') continue;
        const role = el.getAttribute?.('role');
        if (role === 'navigation' || role === 'menu') continue;
        if (el.classList?.contains?.('markdown') || el.hasAttribute?.('data-message-author-role')) continue;
        if (el.matches?.(OWN_SURFACES)) continue;
        if (el.hasAttribute?.('data-app-shell-page-surface') && getComputedStyle(el).display === 'none') continue;
        const kids = el.children;
        if (kids && kids.length > 0) {
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        }
      }
    }
    return buttons;
  }
  function errors(turnsArg) {
    return safe(() => {
      const epoch = currentDomEpoch();
      const cacheable = domEpochObserver !== null && (
        turnsArg === undefined ||
        (Array.isArray(turnsArg) && turnsCacheEpoch === epoch && turnsCacheSnapshots.has(turnsArg))
      );
      if (cacheable && errorsCacheEpoch === epoch && errorsCache !== null) {
        if (errorsCacheBlockingText !== null) {
          lastAccessNotice = { text: errorsCacheBlockingText, at: Date.now() };
        }
        return errorsCache.slice();
      }
      const out = [];
      const texts = new Set();
      // Live provider access throttling is a dialog, not a broken transport. Match
      // its semantic heading and notice together; quoted assistant prose is not it.
      for (const node of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
        if (node.closest(OWN_SURFACES) || node.closest('[hidden],[inert],[aria-hidden="true"]') || !node.getClientRects().length) continue;
        const heading = node.querySelector('h1,h2,h3,[role="heading"]');
        const headingText = (heading?.textContent || '').trim();
        const value = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        const english = /^too many requests$/i.test(headingText) && /temporarily limited.*access/i.test(value) && /few minutes/i.test(value);
        const korean = headingText === '요청이 너무 많습니다' && value.includes('데이터를 보호하기 위해 대화에 대한 액세스가 일시적으로 제한되었습니다.') && value.includes('몇 분 후 다시 시도해 주세요.');
        if (value.length >= 500 || (!english && !korean)) continue;
        const notice = value.startsWith(headingText) ? `${headingText} ${value.slice(headingText.length).trim()}` : value;
        out.push({ text: notice, node, turnId: null, recoverable: false, blocking: true });
        lastAccessNotice = { text: notice, at: Date.now() };
        texts.add(value);
        // Acknowledge this identified informational notice once. The returned
        // blocking diagnostic survives the click; it grants no retry authority.
        const buttons = [...node.querySelectorAll('button')].filter(button =>
          displayed(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true' &&
          (korean ? button.textContent.trim() === '알겠습니다' : /^got it$/i.test(button.textContent.trim())));
        if (!acknowledgedAccessNotices.has(node) && buttons.length === 1) {
          acknowledgedAccessNotices.add(node); buttons[0].click();
        }
      }
      for (const node of document.querySelectorAll('[role="alert"]')) {
        if (node.closest('[aria-hidden="true"]')) continue;
        if (out.some(error => error.blocking && error.node.contains(node))) continue;
        if (node.closest && node.closest(OWN_SURFACES)) continue;
        if (!displayed(node)) continue;
        const value = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        if (value.length <= 2 || value.length >= 500) continue;
        // Provider live regions also announce successful settings/actions changes. Only the
        // existing transport classifier makes an announcement a chat error. A failed send
        // can precede an assistant section, so recognized failures still need no turn id.
        if (!transportFailure(value)) continue;
        out.push({ text: value, node, turnId: null, recoverable: true });
        texts.add(value);
      }
      const observedTurns = Array.isArray(turnsArg) ? turnsArg : turns();
      // The current full-width failure card has no alert role. Its exact Retry control is
      // the stable semantic anchor; retryFailure() accepts only the nearest complete notice
      // whose whole text is already in the narrow transport-failure vocabulary above.
      // Scope candidate buttons to alert/dialog/error containers, last 2 turns, composer forms,
      // and non-turn/non-landmark containers instead of scanning every <button> in the document.
      for (const button of collectRetryCandidateButtons(observedTurns)) {
        const failure = retryFailure(button);
        if (!failure || texts.has(failure.text)) continue;
        texts.add(failure.text);
        out.push({ ...failure, turnId: null, recoverable: true });
      }
      for (const turn of observedTurns) {
        if (turn.role !== 'assistant') continue;
        for (const section of turnNodes(turn)) {
          // Native Pro failure header observed in Chrome, 2026-09-12: an
          // expandable button outside authored markdown, not an alert/Retry card.
          // Keep every occurrence's node identity; old failed turns remain rendered.
          for (const button of section.querySelectorAll('button[aria-expanded]')) {
            if ((button.textContent || '').trim() !== 'Thinking failed' ||
                button.closest(`${OWN_SURFACES}, .markdown, [data-message-author-role="user"], [hidden], [inert], [aria-hidden="true"]`) ||
                button.closest(TURN) !== section || !displayed(button)) continue;
            let hidden = false;
            for (let parent = button; parent; parent = parent.parentElement) {
              const style = getComputedStyle(parent);
              if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') { hidden = true; break; }
            }
            if (hidden) continue;
            out.push({ text: 'Thinking failed', node: button, turnId: turn.id, turn,
              reason: 'thinking_failed', recoverable: false });
          }
          for (const markdown of section.querySelectorAll('.markdown')) {
            const value = text(markdown, 500).replace(/\s+/g, ' ').trim();
            if (!value || !transportFailure(value) || texts.has(value)) continue;
            texts.add(value);
            out.push({ text: value, node: markdown, turnId: turn.id, turn, recoverable: true });
          }
        }
      }
      if (cacheable && currentDomEpoch() === epoch) {
        errorsCache = out;
        errorsCacheEpoch = epoch;
        const blocking = out.find(error => error.blocking === true);
        errorsCacheBlockingText = blocking ? blocking.text : null;
        return out.slice();
      }
      return out;
    }, []);
  }

  /**
   * Whether a node belongs to an earlier page ChatGPT keeps mounted but undisplayed. Its workspace
   * keeps each step of a redirect as such a page: a tab opened on /c/<id> and moved into the chat's
   * Project holds the chat two more times, editor, header and turns included (measured 2026-10-01).
   */
  function onKeptPage(node) {
    for (let page = node?.closest?.('[data-app-shell-page-surface]'); page;
      page = page.parentElement?.closest('[data-app-shell-page-surface]')) {
      if (getComputedStyle(page).display === 'none') return true;
    }
    return false;
  }

  /** Reject stale transition editors that are hidden only by CSS. */
  function composerCssVisible(node) {
    return safe(() => {
      if (!node || onKeptPage(node)) return false;
      for (let parent = node; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      }
      return true;
    }, false);
  }

  function composer() {
    return safe(() => {
      const epoch = currentDomEpoch();
      if (domEpochObserver && composerCacheEpoch === epoch) {
        if (!composerCache || composerCache.isConnected) return composerCache;
      }
      let result = null;
      const classic = [...document.querySelectorAll('#prompt-textarea')].filter(composerCssVisible);
      if (classic.length) {
        result = classic.length === 1 ? classic[0] : null;
      } else {
        // The current rich editor can remount before its surrounding form regains
        // data-chatgpt-composer. Accept that stable editor identity, but only while
        // the visible candidate remains unique.
        const candidates = [...document.querySelectorAll(
          'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"], ' +
          'form [data-composer-markdown][contenteditable="true"][role="textbox"]'
        )]
          .filter(node => !node.closest(`${OWN_SURFACES},[data-turn-key],.markdown,[hidden],[aria-hidden="true"],[inert]`) &&
            composerCssVisible(node));
        result = candidates.length === 1 ? candidates[0] : null;
      }
      if (domEpochObserver) {
        composerCache = result;
        composerCacheEpoch = epoch;
      }
      return result;
    }, null);
  }

  /**
   * ChatGPT's own "this conversation could not be loaded" surface, as its retry button, or null.
   *
   * Measured 2026-09-26 on the new shell after a tab reload landed mid-turn: the main area held
   * one centred message and one "Retry" button, with no composer and no turn. Nothing about it
   * is identified — no test id, role or stable class — so the recognition is structural and
   * locale-free: a /c/ route whose main area has no composer, no turn, no editable host, little
   * text and exactly one rendered button. The page stayed that way indefinitely while the turn
   * kept running server-side, so every later observation of that chat was blind.
   */
  function conversationLoadFailure() {
    return safe(() => {
      if (!conversationId() || composer() || document.querySelector(`${TURN},[data-turn-key]`)) return null;
      const area = document.querySelector('[data-app-shell-focus-area="main"]') || document.querySelector('main');
      if (!area || area.querySelector('[contenteditable="true"],textarea,[role="textbox"],form')) return null;
      const text = (area.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 300) return null;
      const buttons = [...area.querySelectorAll('button')].filter(button =>
        !button.closest(`${OWN_SURFACES},[hidden],[inert],[aria-hidden="true"]`) && button.getClientRects().length > 0);
      if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute('aria-disabled') === 'true') return null;
      return buttons[0];
    }, null);
  }

  /**
   * Whether ChatGPT's editing host is presently safe to receive a new user message.
   *
   * This deliberately says nothing about whether *our* recorder still considers the previous
   * turn open; content.js owns that stronger lifecycle state. It is the page-native half of the
   * same proof: a connected/editable composer, no Stop/generation control, and no user draft.
   * Keeping the emptiness check here also makes it impossible for a revival waiter to "reserve"
   * the composer by inserting its text before the page is actually ready.
   */
  function composerSubmitReady() {
    return safe(() => {
      const box = composer();
      if (!composerWritable()) return false;
      if (generating() || stopButton()) return false;
      if (editorText(box).trim() !== '') return false;
      return true;
    }, false);
  }

  /**
   * The closing sentence every worker wake ends with (src/main/agents.ts planRevivalText), compared
   * without whitespace: ProseMirror's textContent drops the paragraph break before it.
   */
  const REVIVAL_RESIDUE = new RegExp('\\((?:GemForge|ChatOnSteroids):youarestill[A-Za-z0-9_-]{1,40}inthesamerun,' +
    'andthisistheprimeagenttalkingtoyouagaininthechatyoualreadyknow\\.' +
    'Pickupfromwhatyoudidherebeforeratherthanstartingover\\.' +
    // With a connector suffix the sentence names this computer's Core: "the agents tool of … (Windows): ".
    'Reportwith(?:agents|theagentstoolof[^:]{1,160}:)action=messageto="prime"asyougoandaction=finishwhenthispieceisdone\\.' +
    // GPT_WORKER_FINAL_INSTRUCTION in src/shared/worker-brief.ts; retain the exact legacy ending too.
    '(?:Afterthefinishreportisacknowledged,writeyouractualanswerfortheuserasanormalfinalassistantmessageinthischat\\.Donotcallanymoretoolsorreportagain\\.)?\\)$');

  /**
   * Empties an editor that holds only an earlier worker wake (#882).
   *
   * ChatGPT keeps unsent editor text as the chat's draft and restores it when the chat opens
   * again. A wake whose Send never landed therefore came back in every reopened worker tab, and
   * each later wake waited for an empty editor until its deadline: "the browser did not claim
   * this command", then the worker failed. Only text that ends with the app's own wake sentence
   * is reclaimed; anything a person added after it, an attachment, or a busy page keeps it.
   */
  function clearRevivalResidue() {
    return clearOwnResidue(REVIVAL_RESIDUE);
  }

  /**
   * How every Compact & Resume brief begins (src/main/session/handoff.ts resumeBootstrapText),
   * compared without whitespace: its marker, then the fixed first sentence.
   */
  const RESUME_RESIDUE = /^\[\[CLF-RESUME:[A-Za-z0-9_-]{8,64}\]\]Continuinga(?:GemForge|ChatOnSteroids)sessionthatwascompacted\./;
  /**
   * How the app's first message of a chat begins: its context block (src/main/agents.ts). ChatGPT keeps
   * this one on a Project home too after it was sent from there, with the connector mention's label
   * after it (2026-11-12): the app's own text, recognised like a brief.
   */
  const FIRST_MESSAGE_RESIDUE = /^\[\[(?:GF|COS)_CONTEXT:\d{1,9}\]\]/;
  /**
   * How the app's handoff request begins (its marker, then the instruction). ChatGPT puts the text of a message it
   * just sent back into that chat's composer as a draft too (2026-11-14: the source chat of a second Compact &
   * Resume in one Project), so it is the app's own text like a brief.
   */
  const HANDOFF_RESIDUE = /^\[\[CLF-HANDOFF:[A-Za-z0-9_-]{16,64}\]\]/;
  const OWN_RESIDUE = new RegExp(`${RESUME_RESIDUE.source}|${FIRST_MESSAGE_RESIDUE.source}|${HANDOFF_RESIDUE.source}`);

  /**
   * Empties a Project home editor that holds only an earlier Compact & Resume brief (#2068).
   *
   * Within one tab ChatGPT keeps the Project home's editor text after it was sent and the page moved
   * to the new chat. The next Compact & Resume in that Project found the brief already there,
   * waited for an empty editor and gave up ("could not open the source Project"), every time,
   * until the person cleared or sent it by hand. Only a brief this page typed itself, unchanged, is
   * taken (a page reloaded since has none of its own); an attachment or a busy page keeps it.
   */
  function clearResumeResidue() {
    // Only a brief the app typed itself, word for word, here or on an earlier page of this tab: one a person
    // added to stays (CodeRabbit on #2069). The page that typed it may be gone (#2115), so the record is stored.
    return clearOwnResidue(OWN_RESIDUE, text => ownBrief(text), ownMentionFreeText);
  }

  /** An app mention chip's app id ("app://asdk_app_…"), or null. */
  function chipAppId(chip) {
    const href = chip.getAttribute('app-mention-path') || chip.getAttribute('data-prompt-link-href') || '';
    const match = /^app:\/\/(asdk_app_[A-Za-z0-9_-]{1,160})$/.exec(href);
    return match ? match[1] : null;
  }

  /**
   * The editor's words without the mention chips of this installation's own apps, compacted. The chip a restored
   * draft ends with names the app as it is called now, so an app renamed in ChatGPT shows under a name the app does
   * not list; the chip's id is what the app proved to be its own (#2159). Another app's chip stays in the text.
   */
  function ownMentionFreeText(box) {
    if (!box?.querySelector?.(APP_MENTION_CHIP) || typeof box.cloneNode !== 'function') return null;
    const own = new Set(ownApps.map(app => app.appId));
    const clone = box.cloneNode(true);
    let removed = 0;
    for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) {
      const id = chipAppId(chip);
      if (id && own.has(id)) { chip.remove(); removed++; }
    }
    // Another app's chip left in the text: its label must not pass for a connector name once ours is gone (CodeRabbit on #2185).
    if (!removed || clone.querySelector(APP_MENTION_CHIP)) return null;
    return compactDraft(editorText(clone));
  }

  /**
   * Why the editor is not ready, in a few words and no text of it (#2159): the reason a Project entry gives when
   * it times out. Nothing here can say what a person wrote, only what kind of draft it is and whether the app
   * knows it.
   */
  function draftEvidence() {
    return safe(() => {
      const box = composer();
      if (!box?.isConnected) return 'no-editor';
      if (!composerWritable()) return 'readonly';
      if (generating() || stopButton()) return 'busy';
      if (hasComposerAttachments()) return 'attachment';
      const text = compactDraft(editorText(box));
      if (!text) return 'empty';
      const kind = RESUME_RESIDUE.test(text) ? 'brief' : FIRST_MESSAGE_RESIDUE.test(text) ? 'context' : HANDOFF_RESIDUE.test(text) ? 'handoff' : null;
      if (!kind) return 'other';
      const bare = ownMentionFreeText(box);
      return `${kind}-${ownBrief(text) || (bare !== null && ownBrief(bare)) ? 'own' : 'foreign'}`;
    }, 'unknown');
  }
  const mentionChipCount = () => safe(() => composer()?.querySelectorAll?.(APP_MENTION_CHIP).length ?? 0, 0);

  /**
   * The Compact & Resume briefs the app typed, as short fingerprints of their compacted text. They are kept in
   * the page's storage, not only in memory: ChatGPT keeps the text across a reload, an app restart and other
   * tabs, and a page that reloaded since no longer remembered typing it, so every later Compact & Resume in the
   * Project waited for an empty editor until it gave up (#2115). A fingerprint, not the text: a brief is tens
   * of thousands of characters.
   */
  const TYPED_BRIEFS_KEY = 'clf-typed-briefs-v1';
  // Each Compact & Resume types two of the app's own texts, the handoff request and the brief.
  const MAX_TYPED_BRIEFS = 48;
  const typedBriefs = [];
  function briefFingerprint(text) {
    // cyrb53: a fast 53-bit hash. Identity, not security; two briefs sharing one is not a concern.
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${text.length}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
  }
  function storedBriefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(TYPED_BRIEFS_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter(value => typeof value === 'string').slice(-MAX_TYPED_BRIEFS) : [];
    } catch { return []; }
  }
  function ownBrief(text) {
    const known = [...typedBriefs, ...storedBriefs()];
    if (known.includes(briefFingerprint(text))) return true;
    // A typed first message plus the label of the mention that was added after it: exactly one of this
    // installation's connector names, nothing else (a person's note after it keeps the text theirs).
    const labels = connectorNames().map(compactDraft);
    return known.some(fingerprint => {
      const length = Number(fingerprint.split(':')[0]);
      return Number.isInteger(length) && length > 0 && length < text.length &&
        labels.includes(text.slice(length)) && briefFingerprint(text.slice(0, length)) === fingerprint;
    });
  }
  function rememberTypedBrief(value) {
    const text = compactDraft(value);
    if (!OWN_RESIDUE.test(text)) return;
    const fingerprint = briefFingerprint(text);
    if (!typedBriefs.includes(fingerprint)) {
      typedBriefs.push(fingerprint);
      if (typedBriefs.length > MAX_TYPED_BRIEFS) typedBriefs.shift();
    }
    try {
      const stored = storedBriefs().filter(value => value !== fingerprint);
      stored.push(fingerprint);
      localStorage.setItem(TYPED_BRIEFS_KEY, JSON.stringify(stored.slice(-MAX_TYPED_BRIEFS)));
    } catch { /* Storage can be unavailable or full: this page's own memory still works. */ }
  }

  /**
   * Editor text as residue is compared: without the escapes ChatGPT adds to stored text (a hard
   * line break's backslash too, CodeRabbit on #2069) and without whitespace.
   */
  function compactDraft(value) {
    return String(value).replace(/\\(?=\r?\n)/g, '').replace(/\\(?=[!-/:-@[-`{-~])/g, '').replace(/\s+/g, '');
  }

  function clearOwnResidue(pattern, owned = () => true, withoutOwnMentions = () => null) {
    return safe(() => {
      const box = composer();
      if (!composerWritable() || generating() || stopButton() || hasComposerAttachments()) return false;
      const text = compactDraft(editorText(box));
      if (!text || !pattern.test(text)) return false;
      if (!owned(text)) {
        const bare = withoutOwnMentions(box);
        if (bare === null || !pattern.test(bare) || !owned(bare)) return false;
      }
      box.focus();
      const selection = document.getSelection();
      if (!selection || document.activeElement !== box) return false;
      selection.selectAllChildren(box);
      document.execCommand('delete', false);
      return editorText(box).trim() === '';
    }, false);
  }

  /** A visible editor can still be read-only while the provider mounts or changes models. */
  function composerWritable() {
    const box = composer();
    return !!box?.isConnected && box.getAttribute('aria-disabled') !== 'true' &&
      box.getAttribute('contenteditable') !== 'false';
  }

  /** The composer as a whole, used as the root to watch for React replacing it. */
  function composerBox() {
    return safe(() => {
      const box = composer();
      if (!box) return null;
      return box.closest('form') || box.parentElement || null;
    }, null);
  }

  /** A mounted editor behind Settings is not an available model-discovery surface. */
  function composerVisible() {
    const box = composer();
    return !!box && !box.closest('[hidden],[aria-hidden="true"],[inert]') && box.getClientRects().length > 0;
  }

  /**
   * Whether the page is currently drawn light or dark: `'light'` or `'dark'`.
   *
   * Not `prefers-color-scheme`. ChatGPT's appearance setting is its own — it can be pinned
   * to Light on a dark Windows and the other way round — so asking the operating system
   * gives our injected menu the opposite surface from the page it is sitting on. Not the
   * `html` class either: the theme classes are ChatGPT's and would be one more name to
   * break. What is asked instead is the paint: the composer's own background, which is the
   * surface our control physically sits on, climbing until an ancestor is actually opaque
   * (the composer's inner layers are transparent over the one that carries the colour).
   */
  function pageTheme() {
    return safe(() => {
      for (let node = composerBox() || document.body; node; node = node.parentElement) {
        const found = luminance(getComputedStyle(node).backgroundColor);
        if (found !== null) return found < 0.5 ? 'dark' : 'light';
      }
      const declared = getComputedStyle(document.documentElement).colorScheme || '';
      return declared.indexOf('dark') >= 0 ? 'dark' : 'light';
    }, 'dark');
  }

  /** Perceived brightness of a painted colour, or null if it paints nothing at all. */
  function luminance(color) {
    const parts = String(color).match(/[\d.]+/g);
    if (!parts || parts.length < 3) return null;
    // A transparent layer shows what is behind it, so it is not this node's answer.
    if (parts.length > 3 && Number(parts[3]) === 0) return null;
    const [red, green, blue] = parts.slice(0, 3).map(Number);
    return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
  }

  /**
   * Where a control of ours belongs in the composer: `{ host, before }`.
   *
   * ChatGPT gives its trailing button row no stable id, so the anchor is the send button
   * (or the stop button that replaces it while generating, or the dictation button when
   * the composer is empty and there is no send button at all). Our control goes *before*
   * that anchor, so send stays the rightmost thing in the composer — moving the primary
   * action of the page is not ours to do.
   */
  function composerActions() {
    return safe(() => {
      // The current provider microphone has no stable button test id; its sprite inside the
      // composer's own form identifies it without interpreting a translated label. Neither the
      // trailing row marker nor the sprite's weight is stable: on 2026-10-17 the row had no
      // marker and the glyph was microphone-light-20, so an empty German composer had no anchor
      // and the app's composer control never appeared.
      const anchor = sendButton() || stopButton() || nativeComposerControls(SPEECH)[0] ||
        nativeComposerControls('button')
        .find(button => !button.closest(OWN_SURFACES) &&
          [...button.querySelectorAll('svg use')].some(use => spriteName(use).startsWith('microphone-')));
      const explicit = anchor ? anchor.closest(TRAILING) : [...(composerBox() || document).querySelectorAll(TRAILING)].find(renderedComposerNode);
      if (!anchor) return explicit ? { host: explicit, before: null } : null;

      // The row that holds several controls, not the wrapper around this one button.
      // Capped: climbing all the way to <body> because every ancestor happens to have one
      // child would put our control somewhere it has no business being.
      // The native trailing area owns both the model picker and submit controls.
      // Voice now has a nested wrapper with two children (button + description),
      // so child count alone would stop below the model picker and never find it.
      let host = explicit || anchor.parentElement;
      for (let up = 0; up < 3 && host && host !== explicit && host.children.length < 2 && host.parentElement; up++) {
        host = host.parentElement;
      }
      if (!host) return null;
      let before = anchor;
      while (before && before.parentElement !== host) before = before.parentElement;
      return { host, before: before || null };
    }, null);
  }

  /**
   * The node holding the text of the chat's first user message, if there is one.
   *
   * Only ever asked for on a chat this app opened, where the first user message is the
   * instruction the app typed. Returns the message element itself, so the caller folds
   * away the text and nothing structural around it.
   */
  function firstUserMessage() {
    return safe(() => {
      for (const turn of turns()) {
        for (const section of turnNodes(turn)) {
          if (section.matches?.(SHELL_UNIT) && shellRole(section) === 'user' && messageIdOf(section)) return section;
          for (const node of section.querySelectorAll('[data-message-id]')) {
            const role = node.getAttribute('data-message-author-role') || turn.role;
            if (role === 'assistant') return null;
            if (role === 'user') return node;
          }
        }
      }
      return null;
    }, null);
  }

  /**
   * Where a panel of ours belongs *above* the composer: `{ host, before }`.
   *
   * Outside the composer's own container rather than inside it. A block element inside
   * ChatGPT's input row fights the row's layout, and a click that lands anywhere in there
   * is turned into "focus the textarea" — so a panel with text to read and scroll cannot
   * live there.
   */
  function composerStack() {
    return safe(() => {
      const box = composerBox();
      if (!box || !box.parentElement) return null;
      return { host: box.parentElement, before: box };
    }, null);
  }

  const ACTIVITY_CONTROL = 'button, [role="button"], a[href], input, select, textarea';
  const hiddenActivityBySection = new WeakMap();

  /** Native answer/media and React controls are never represented by local activity.
   * Re-evaluate on each existing paint: a once-empty container may gain output. */
  function canHideActivity(node) {
    return safe(() => {
      if (!node || node.matches?.('.clf-stream') || node.querySelector?.('.clf-stream')) return false;
      const protectedOutput = '[class~="group/imagegen-image"], canvas, video, audio, summary, [role="toolbar"], [data-message-author-role], [data-clf-fiber-message]';
      if (node.matches?.(protectedOutput) || node.querySelector?.(protectedOutput)) return false;
      // Logos in connector controls are not answer images. Images outside those
      // controls, native downloads and generated-output actions stay usable.
      for (const image of node.querySelectorAll('img')) {
        if (!image.closest('button, [role="button"]') || image.closest('[class~="group/imagegen-image"]')) return false;
      }
      if (node.querySelector?.('a[download], button[aria-label="Edit image"], button[aria-label="Share this image"]')) return false;
      if ([...node.querySelectorAll('.markdown')].some(part =>
        !part.closest(OWN_SURFACES) && text(part).length > 0)) return false;
      // The live renderer does not wrap every public/interim line in `.markdown`.
      // Text belonging to the tool leaf is replaceable; any other text (including
      // Worked summaries) makes this an answer/progress owner and stops the climb.
      const pending = [node];
      while (pending.length) {
        const current = pending.pop();
        for (const child of current.childNodes || []) {
          if (child.nodeType === 3) {
            const parent = child.parentElement;
            if (String(child.nodeValue || '').trim() &&
                !parent?.closest?.(TOOL) && !parent?.closest?.(TOOL_LEGACY) &&
                !parent?.closest?.(OWN_SURFACES)) return false;
          } else if (child.nodeType === 1) pending.push(child);
        }
      }
      return true;
    }, false);
  }

  /** Noninteractive native status captions have no result or action to preserve.
   * The caller checks current native response identity and the Overwrite setting. */
  function activitySummaryRows(turn) {
    return safe(() => {
      const interactive = `${ACTIVITY_CONTROL}, [tabindex]:not([tabindex="-1"]), [contenteditable="true"], [aria-expanded], [aria-controls]`;
      return toolBlocks(turn).filter(row => !row.closest(`${OWN_SURFACES}, ${interactive}, ${CONNECTOR}, [data-clf-fiber-thought]`) &&
        !row.querySelector('[data-clf-fiber-thought]') &&
        !row.querySelector(`${interactive}, ${CONNECTOR}, pre, code, table, details`) && canHideActivity(row));
    }, []);
  }

  /** Exact current typed-thought rows stamped by the matching MAIN-world scan. */
  function thoughtActivityRows(turn, scanToken, turnIndex, messageIds) {
    return safe(() => {
      if (typeof scanToken !== 'string' || !scanToken || scanToken.length > 64 ||
          !Number.isInteger(turnIndex) || turnIndex < 0 || !Array.isArray(messageIds) || messageIds.length > 200) return [];
      const wanted = new Set();
      for (const messageId of messageIds) {
        if (typeof messageId !== 'string' || !messageId || messageId.length > 200) return [];
        wanted.add(`${scanToken}:${turnIndex}:${encodeURIComponent(messageId)}`);
      }
      if (!wanted.size) return [];
      const out = [];
      for (const section of turnNodes(turn)) {
        for (const row of section.querySelectorAll('[data-clf-fiber-thought]')) {
          if (row.closest(OWN_SURFACES)) continue;
          if (wanted.has(row.getAttribute('data-clf-fiber-thought'))) out.push(row);
        }
      }
      return out;
    }, []);
  }

  /** Controls structurally owned by one tool disclosure.
   *
   * A generated-output action can sit beside a tool row in the same native branch. Treating
   * every sibling button as part of the tool made localized Edit/Share actions disappear when
   * the duplicate native tool row was hidden. Keep controls inside the row, plus the observed
   * sibling disclosure whose semantic label exactly matches the row itself. Anything else is
   * unrelated native UI and therefore stops the hide climb without reading translated labels.
   */
  function activityControls(block) {
    const own = new Set(block.querySelectorAll?.(ACTIVITY_CONTROL) || []);
    const label = text(block, 240);
    for (const control of block.parentElement?.querySelectorAll?.(ACTIVITY_CONTROL) || []) {
      const semantics = [control.getAttribute?.('aria-label'), control.getAttribute?.('title'), text(control, 240)]
        .map(value => String(value || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
      if (label && semantics.includes(label)) own.add(control);
    }
    return own;
  }

  /**
   * Find the layout child whose removal also removes its flex/grid gap. Never cross the
   * turn section, a native fold/progress owner, an uncovered row, or unrelated controls.
   */
  function activityHideTarget(block, section, blocks, covered, allowedControls) {
    if (!canHideActivity(block)) return null;
    let target = block;
    for (let parent = target.parentElement; parent && parent !== section; parent = parent.parentElement) {
      if (parent.matches?.('[data-interrupted], [data-clf-progress]') || !canHideActivity(parent)) break;
      if (blocks.some(other => !covered.has(other) && parent.contains(other))) break;
      if ([...parent.querySelectorAll(ACTIVITY_CONTROL)].some(control => !allowedControls.has(control))) break;
      target = parent;
    }
    return target;
  }

  /** Publish one desired marker set without removing/readding unchanged targets every paint. */
  function syncHiddenActivity(turn, desiredBySection) {
    return safe(() => {
      for (const section of turnNodes(turn)) {
        const desired = desiredBySection.get(section) || new Set();
        const prior = new Set(hiddenActivityBySection.get(section) || []);
        for (const marked of section.querySelectorAll('[data-clf-native-hidden]')) prior.add(marked);
        for (const target of prior) if (!desired.has(target)) target.removeAttribute('data-clf-native-hidden');
        for (const target of desired) if (!prior.has(target)) target.setAttribute('data-clf-native-hidden', '1');
        hiddenActivityBySection.set(section, desired);
      }
    }, undefined);
  }

  function progressHideTargets(section, blocks) {
    const targets = [];
    for (const box of section.querySelectorAll('[data-interrupted], [data-clf-progress]')) {
      if (!canHideActivity(box)) continue;
      const localBlocks = blocks.filter(block => box.contains(block));
      const allowed = new Set(localBlocks.flatMap(block => [...activityControls(block)]));
      if ([...box.querySelectorAll(ACTIVITY_CONTROL)].some(control => !allowed.has(control))) continue;
      targets.push(box);
    }
    return targets;
  }

  function hideActivity(turn, coveredBlocks, typedThoughtBlocks = [], summaryBlocks = [], presentation = null) {
    const sections = turnNodes(turn);
    const blocks = toolBlocks(turn);
    const candidates = [...new Set([...blocks, ...(Array.isArray(typedThoughtBlocks) ? typedThoughtBlocks : [])])];
    const desired = new Map(sections.map(section => [section, new Set()]));
    const covered = new Set([
      ...(Array.isArray(coveredBlocks) ? coveredBlocks : []),
      ...(Array.isArray(typedThoughtBlocks) ? typedThoughtBlocks : []),
      ...(Array.isArray(summaryBlocks) ? summaryBlocks : [])
    ]);
    const summaries = new Set(Array.isArray(summaryBlocks) ? summaryBlocks : []);
    const allowedControls = new Set(candidates.filter(block => covered.has(block) && !summaries.has(block))
      .flatMap(block => [...activityControls(block)]));
    if (covered.size > 0) {
      for (const block of candidates) {
        if (!covered.has(block)) continue;
        const section = sections.find(candidate => candidate.contains(block));
        const target = section && activityHideTarget(block, section, candidates, covered, allowedControls);
        if (target) {
          desired.get(section).add(target);
          // When unrelated native UI keeps the shared parent visible, retire only this
          // tool row's own sibling disclosure controls. This avoids leaving an orphaned
          // chevron while preserving adjacent localized output actions.
          if (!summaries.has(block)) for (const control of activityControls(block)) {
            if (control !== target && !target.contains(control)) desired.get(section).add(control);
          }
        }
      }
    }
    syncHiddenActivity(turn, desired);
    syncActivityLayout(turn, presentation);
  }

  /**
   * The native activity disclosure owns an immediately adjacent clipped height box.
   * Its translated caption and React's hashed classes are not identity. Public message
   * anchors or a mounted canonical projection must separately prove the content we reveal.
   */
  function activityFold(turn) {
    return safe(() => {
      const candidates = [];
      for (const section of turnNodes(turn)) {
        for (const button of section.querySelectorAll('button[aria-expanded="false"], button[aria-expanded="true"]')) {
          if (button.closest(`${OWN_SURFACES}, .markdown, ${CONNECTOR}`)) continue;
          const clip = button.nextElementSibling;
          if (!clip || !clip.matches('div[data-item-anchor="start"][data-clip="true"][data-dimension="height"]')) continue;
          candidates.push({ button, clip, section });
        }
      }
      return candidates.length === 1 ? candidates[0] : null;
    }, null);
  }

  function collapsedActivityFold(turn) {
    const fold = activityFold(turn);
    if (!fold || fold.button.getAttribute('aria-expanded') !== 'false' ||
        [...fold.clip.childNodes].some(node => node.nodeType === 1 || String(node.nodeValue || '').trim())) return null;
    return fold;
  }

  /** Presentation markers are rebuilt with the same paint as native suppression. Nothing
   * clicks the disclosure, moves React children or changes its remembered open state. */
  function syncActivityLayout(turn, presentation) {
    const desired = new Map();
    if (presentation) {
      const fold = presentation.fold || activityFold(turn);
      if (fold && (presentation.fold || (presentation.anchors || []).some(anchor => fold.clip.contains(anchor)))) {
        desired.set(fold.button, 'header');
        const hasContent = [...fold.clip.childNodes].some(node => node.nodeType === 1 || String(node.nodeValue || '').trim());
        desired.set(fold.clip, hasContent ? 'clip' : 'empty-clip');
      }
      for (const gap of presentation.chunks || []) {
        if (!gap.interim || gap.before || !gap.anchor?.isConnected) continue;
        const section = turnNodes(turn).find(node => node.contains(gap.anchor));
        if (!section) continue;
        let step = null;
        // A tool chunk is a sibling of its exact native interim. That message's trailing
        // wrappers still carry native spacing after the chunk, producing the reported gap.
        // Stop before another message, the activity clip or any native action container.
        for (let parent = gap.anchor.parentElement; parent && parent !== section && parent !== fold?.clip; parent = parent.parentElement) {
          const messages = [...parent.querySelectorAll('[data-clf-fiber-message]')].filter(node => !node.closest(OWN_SURFACES));
          if (messages.length !== 1 || messages[0] !== gap.anchor ||
              [...parent.querySelectorAll('button, summary, [role="toolbar"], [data-message-author-role="user"]')]
                .some(node => !node.closest(OWN_SURFACES))) break;
          desired.set(parent, 'step');
          step = parent;
        }
        // Only the native list directly grouping these proven message wrappers loses its
        // large inter-item gap. Paragraphs, code blocks and the final answer keep their CSS.
        const stack = step?.parentElement;
        if (stack && stack !== section && stack !== fold?.clip && !stack.closest('.markdown')) {
          const style = getComputedStyle(stack);
          if (style.display === 'flex' && style.flexDirection === 'column') desired.set(stack, 'stack');
        }
      }
    }
    for (const section of turnNodes(turn)) {
      for (const node of section.querySelectorAll('[data-clf-activity-part]')) {
        if (!desired.has(node)) node.removeAttribute('data-clf-activity-part');
      }
    }
    for (const [node, value] of desired) {
      if (node.getAttribute('data-clf-activity-part') !== value) node.setAttribute('data-clf-activity-part', value);
    }
  }

  /** Keep the native folded progress owner whenever it contains prose/media/chunks. */
  function hideProgress(turn, hidden) {
    const sections = turnNodes(turn);
    const blocks = toolBlocks(turn);
    const desired = new Map(sections.map(section => [section, new Set()]));
    if (hidden) {
      for (const section of sections) {
        for (const target of progressHideTargets(section, blocks)) desired.get(section).add(target);
      }
    }
    syncHiddenActivity(turn, desired);
  }

  /** Place only our chunk beside its proven native anchor; never reparent React nodes. */
  function replaceActivity(turn, root, replaced, placement = null) {
    return safe(() => {
      const sections = turnNodes(turn);
      if (!sections.length) return false;
      for (const section of sections) {
        // Only on a change: the once-a-second render reaches here for every rendered turn.
        if (replaced) { if (section.getAttribute('data-clf-turn-replaced') !== '1') section.setAttribute('data-clf-turn-replaced', '1'); }
        else if (section.hasAttribute('data-clf-turn-replaced')) section.removeAttribute('data-clf-turn-replaced');
      }
      if (replaced && root) {
        const anchor = placement && placement.anchor;
        if (anchor) {
          if (!anchor.isConnected || !sections.some(section => section.contains(anchor)) || !anchor.parentElement) return false;
          if (!placement.before && anchor.nextSibling === root) return true;
          const before = placement.before ? anchor : anchor.nextSibling;
          if (root.parentElement !== anchor.parentElement || root.nextSibling !== before) anchor.parentElement.insertBefore(root, before);
        } else {
          const first = sections[0];
          if (first.matches?.(SHELL_TURN)) {
            const users = [...first.querySelectorAll('[data-content-search-unit-key$=":user"]')]
              .filter(node => node.closest('[data-turn-key]') === first && messageIdOf(node));
            if (users.length !== 1 || !users[0].parentElement) return false;
            const user = users[0];
            if (root.parentElement !== user.parentElement || user.nextSibling !== root) user.parentElement.insertBefore(root, user.nextSibling);
            return true;
          }
          if (!first.parentElement) return false;
          // A tool-only response has no authored separator. Keep the existing
          // response sibling stable through React's temporary host moves.
          if (!root.isConnected || sections.includes(root.parentElement)) first.parentElement.insertBefore(root, first);
        }
      }
      return true;
    }, false);
  }

  /** Types into the composer; dedicated fresh-chat automation may replace an autosaved draft. */
  /**
   * Puts `value` in the composer.
   *
   * `mode` says what to do with text already there: `false` refuses, `true` replaces it, and
   * `'append'` writes after it on a new line — a stray character somebody left in the box is
   * not a reason to hold a finished Goal reply at "sending" (2026-09-03: one letter did).
   */
  function insertPrompt(value, mode = false, failure = () => undefined) {
    const inserted = insertIntoEditor(composer(), value, mode, failure, box => composer() === box);
    if (inserted) safe(() => rememberTypedBrief(value), undefined);
    return inserted;
  }

  /**
   * One native insertion into a ChatGPT editor: the composer, or the inline editor ChatGPT opens to
   * edit a question (#365). `stillOwned` says the editor is still the one this insertion was for.
   */
  function insertIntoEditor(box, value, mode, failure, stillOwned) {
    const reject = reason => {
      // A bounded predicate survives tab retirement without exposing authored data.
      safe(() => failure(reason), undefined);
      return false;
    };
    try {
      if (!box) return reject('composer_missing');
      const existing = editorText(box).trim();
      if (value === '' && mode !== true) return false;
      // Text this same value already put there is not a draft to protect: inserting it again would
      // produce exactly what is on screen. The residue of an attempt whose Send never landed used to
      // refuse every later attempt by the same delivery — one recovery ticket spent thirteen hours
      // that way on 2026-09-26, blocked by its own 352 characters. Compared with the same whitespace
      // normalisation the send receipt uses, so both agree on "the same message".
      const sameAsValue = String(existing).replace(/\s+/g, '') === String(value || '').replace(/\s+/g, '');
      if (existing !== '' && mode === false && !sameAsValue) return reject('existing_draft');
      box.focus();
      const selection = document.getSelection();
      if (!selection) return reject('selection_missing');
      if (existing !== '') {
        selection.selectAllChildren(box);
        if (mode === 'append') {
          selection.collapseToEnd();
          value = `\n${value}`;
        }
      } else selection.selectAllChildren(box);
      if (!box.isConnected || !stillOwned(box)) return reject('editor_replaced');
      if (document.activeElement !== box) return reject('composer_not_focused');
      if (!selection.rangeCount || !box.contains(selection.anchorNode) || !box.contains(selection.focusNode)) return reject('selection_changed');
      // One native HTML edit uses the actual browser selection, including on a
      // freshly mounted editor whose custom paste handler can consume and drop
      // synthetic clipboard events. Insert inline content into the editor's own
      // paragraph: an extra block wrapper is not part of the authored prompt.
      // Text nodes keep markup literal; there is no paste fallback.
      const paragraph = document.createElement('p');
      // @ehkogh/#318: the shell's Markdown serializer otherwise escapes text and
      // hard breaks. Its native literalPaste mark preserves the submitted bytes.
      const host = box.matches('[data-composer-markdown]') && box.closest('form[data-chatgpt-composer]')
        ? document.createElement('span') : paragraph;
      if (host !== paragraph) {
        host.setAttribute('data-prompt-literal-paste', '');
        paragraph.append(host);
      }
      value.split('\n').forEach((line, index) => {
        if (index) host.append(document.createElement('br'));
        host.append(document.createTextNode(line));
      });
      if (value === '') host.append(document.createElement('br'));
      if (!document.execCommand('insertHTML', false, paragraph.innerHTML)) return reject('native_edit_rejected');
      const compact = text => String(text || '').replace(/\s+/g, '');
      const expected = mode === 'append' ? existing + value : value;
      if (!box.isConnected || !stillOwned(box)) return reject('editor_replaced');
      if (compact(editorText(box)) !== compact(expected)) return reject('text_mismatch');
      return true;
    } catch {
      return reject('insertion_exception');
    }
  }

  /** Clears only app-owned text that still exactly matches the value it inserted. */
  function clearPromptExact(value) {
    return safe(() => {
      const box = composer();
      const compact = (text) => String(text || '').replace(/\s+/g, '');
      if (!box || compact(editorText(box)) !== compact(value)) return false;
      box.focus();
      document.execCommand('selectAll', false);
      document.execCommand('delete', false);
      box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
      return editorText(box).trim() === '';
    }, false);
  }

  /** The composer's words without app mention tokens and without whitespace. */
  function promptWithoutMentions(box) {
    const clone = box.cloneNode(true);
    for (const chip of clone.querySelectorAll(APP_MENTION_CHIP)) chip.remove();
    return String(clone.textContent || '').replace(/\s+/g, '');
  }

  /**
   * Mentions the Core app at the end of an app-owned prompt, right before Send (#861).
   *
   * On some accounts ChatGPT attaches a connector to a message only when the message mentions
   * it, so a worker or Loop prompt arrived with no CoS tools at all. The editor turns this
   * element into its own non-editable token, exactly what picking the app from its @ menu
   * produces. Returns the token, null when the editor did not take it and the prompt is back to
   * exactly what was approved (send it unchanged), or false when the prompt could not be
   * restored (do not send).
   */
  function addAppMention(box, mention) {
    // Not safe(): it maps null, which means "send unchanged" here, to its fallback.
    try {
      const path = typeof mention?.path === 'string' && /^app:\/\/asdk_app_[A-Za-z0-9_-]{1,160}$/.test(mention.path) ? mention.path : null;
      const name = typeof mention?.name === 'string' ? mention.name.trim() : '';
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (!path || !name || name.length > 80 || !slug) return null;
      const plain = () => promptWithoutMentions(box);
      const token = document.createElement('span');
      token.setAttribute('app-mention-name', slug);
      token.setAttribute('app-mention-display-name', name);
      token.setAttribute('app-mention-path', path);
      token.setAttribute('data-prompt-link-href', path);
      token.setAttribute('data-prompt-link-label', `$${slug}`);
      token.textContent = name;
      // Compared with itself before and after the edit, never with Send's rendered-text reading:
      // the editor can hold text that one measure counts and the other does not, and that
      // difference alone must never stop a prompt that was already approved.
      const expected = plain();
      const before = new Set(box.querySelectorAll('[app-mention-path]'));
      box.focus();
      const selection = document.getSelection();
      if (!selection || document.activeElement !== box) return null;
      selection.selectAllChildren(box);
      selection.collapseToEnd();
      if (!document.execCommand('insertHTML', false, ` ${token.outerHTML}`)) return plain() === expected ? null : false;
      const added = [...box.querySelectorAll('[app-mention-path]')].find(node => !before.has(node) && node.getAttribute('app-mention-path') === path);
      if (added && plain() === expected) return added;
      // The editor kept the markup as text, or changed the prompt: take the edit back and send
      // the prompt as it was. Only a prompt that cannot be restored is not sent.
      document.execCommand('undo', false);
      const left = [...box.querySelectorAll(`[app-mention-path="${path}"]`)].filter(node => !before.has(node));
      for (const node of left) node.remove();
      return plain() === expected ? null : false;
    } catch {
      return null;
    }
  }

  /** Runs `run` on a later task. A message is not throttled like a timer in a background tab. */
  function nextTask(run) {
    if (typeof MessageChannel !== 'function') return void setTimeout(run, 0);
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); run(); };
    channel.port2.postMessage(null);
  }

  async function send({ acceptanceTimeoutMs = 30000, stillCurrent = () => true, stillCurrentAfterClick = null, matchesUser = null, observeEvidence = null, clearAcceptedDraft = true, beforeSend = null, acceptUserReceipt = null, receiptTimeoutMs = null, mention = null, explain = null, sentRequest = null, whileGenerating = false, onSendClick = null, allowPreRouteAcceptance = false } = {}) {
    // Why a Send ended without acceptance, as one short code for the caller's diagnostics (#820).
    // It names the first refusal only and never changes what Send does.
    const refused = (why) => { try { explain?.(why); } catch { /* Diagnostics never change Send. */ } return false; };
    try {
      const box = composer();
      if (!box || !box.isConnected) return refused('editor-missing');
      if (!stillCurrent()) return refused('chat-changed');
      // A message for the running turn goes out while ChatGPT works: its composer offers Send once it
      // holds text, and ChatGPT folds the message into that turn (#1231). Only the exact new user row
      // below accepts it, so this never relies on Stop or a cleared composer.
      const busy = () => !whileGenerating && generating();
      if (whileGenerating ? !acceptUserReceipt : generating() || stopButton()) return refused('page-busy');
      if (box.getAttribute('aria-disabled') === 'true' || box.getAttribute('contenteditable') === 'false') return refused('editor-disabled');
      // Rich editors use adjacent paragraphs for newlines; textContent concatenates
      // their words. Preserve those boundaries when matching the rendered user message.
      const draftText = () => (typeof box.innerText === 'string' ? box.innerText : [...box.childNodes]
        .map((node) => editorText(node) + (/^(P|DIV|BR)$/.test(node.nodeName) ? '\n' : '')).join('')).trim();
      const submitted = draftText();
      if (!submitted) return refused('draft-empty');
      const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const expected = compact(submitted);
      const beforeConversation = conversationId();
      const beforeGenerating = generating();
      const beforeStop = stopButton();
      const priorUsers = messages().filter((message) => message.role === 'user');
      const priorUserNodes = new Set(priorUsers.map((message) => message.node));
      const priorUserIds = new Set(priorUsers.map((message) => message.id).filter(Boolean));
      let submittedMessageObserved = false;
      let clickedAt = null;

      // click()/dispatchEvent() only prove that JavaScript ran, not that ChatGPT accepted a
      // prompt. Observe for a page-owned consequence instead of sleeping and re-sampling on a
      // clock. Composer clear and a freshly rendered matching user message are direct submit
      // evidence. Navigation alone is not acceptance: the user can open an unrelated chat
      // while an already-clicked submit is still pending. A fresh chat's assigned id is
      // accepted only with the exact new user message, not a Stop button in another chat.
      const accepted = () => {
        const currentConversation = conversationId();
        if (beforeConversation && currentConversation !== beforeConversation) return false;
        const visible = messages();
        for (let at = visible.length - 1; at >= 0; at--) {
          const message = visible[at];
          if (message.role !== 'user') continue;
          if (!priorUserNodes.has(message.node) && !priorUserIds.has(message.id) && (matchesUser ? matchesUser(message, submitted) : compact(message.text) === expected)) {
            if (acceptUserReceipt && !acceptUserReceipt(message, currentConversation)) continue;
            submittedMessageObserved = true;
            return true;
          }
        }
        // A new chat's shell can redraw its first exchange without the question before any read
        // of the page sees it (#942). ChatGPT's own Send request, the first one after this click,
        // still names that question exactly; the caller decides whether to take its id.
        if (acceptUserReceipt && sentRequest && clickedAt !== null) {
          const sent = safe(() => sentRequest(clickedAt), null);
          if (sent && !priorUserIds.has(sent.id) && acceptUserReceipt({ id: sent.id, role: 'user', sentRequest: true }, currentConversation)) {
            return true;
          }
        }
        // Receipt-owned delivery must settle on this exact native row. Composer clear
        // or Stop alone cannot hand off a receipt, and a later DOM read can lose it.
        // Fresh ChatGPT workers opt into pre-route acceptance ONLY while still on `/` so
        // `waitPageView(bootstrapConversation, ...)` can keep waiting beyond 30s for `/c/<id>`.
        if ((acceptUserReceipt && !allowPreRouteAcceptance) || currentConversation !== beforeConversation) return false;
        const current = composer();
        if (current === box && box.isConnected && editorText(current).trim() === '') return true;
        if (!beforeGenerating && generating()) return true;
        if (!beforeStop && stopButton()) return true;
        return false;
      };

      return await new Promise((resolve) => {
        let done = false;
        let attempted = false;
        let authorizing = false;
        let observer = null;
        let timer = null;
        let unsubscribeEvidence = null;
        // Core mention state (#861): added by the authorized click, which resumes only after the
        // editor has taken the token into its own document. Never before authorization: the
        // caller's draft lease reads any edit of the prompt as someone else's.
        let mentionTried = false;
        let resumeClick = null;
        let mentionAdded = false;
        let mentioning = false;
        let mentionTicked = false;
        let mentionTimers = [];
        let mentionedDraft = null;
        let mentionPlain = '';
        let priorMentions = new Set();
        const ownMentions = () => mentionAdded ? [...box.querySelectorAll(`[app-mention-path="${mention.path}"]`)].filter(node => !priorMentions.has(node)) : [];
        const finish = (value, why = attempted ? 'not-accepted' : 'send-not-ready') => {
          if (done) return;
          if (!value) refused(why);
          done = true;
          // A Send that was not accepted leaves the prompt as it was approved, without our token.
          // The editor may have drawn its own token in place of the one we inserted.
          const own = value ? [] : safe(ownMentions, []);
          if (own.length) {
            safe(() => { for (const node of own) node.remove(); box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null })); }, undefined);
          }
          if (observer) observer.disconnect();
          if (unsubscribeEvidence) unsubscribeEvidence();
          if (timer !== null) clearTimeout(timer);
          for (const pending of mentionTimers) clearTimeout(pending);
          // A fresh matching user row proves this text was accepted. Some provider
          // transitions retain that same draft; leaving it lets the next Loop append
          // to and resend the entire bootstrap. Preserve replaced editors/new drafts.
          if (clearAcceptedDraft && value && submittedMessageObserved && stillCurrent() && composer() === box)
            clearPromptExact(submitted);
          resolve(value);
        };
        // ChatGPT's editor reads the inserted token on a later task and draws it again. A click
        // before that sends the prompt without the mention, so ChatGPT never attaches Core. Wait
        // at least one task, then for the editor's token; the last pass accepts that it was dropped.
        const settleMention = (last = false) => {
          if (done || !mentioning || !mentionTicked) return;
          const own = ownMentions().filter(node => node.isConnected);
          if (!own.length && !last) return;
          mentioning = false;
          for (const pending of mentionTimers) clearTimeout(pending);
          mentionTimers = [];
          // Only the prompt as it was approved may be sent, with or without the token. Named apart
          // from a user's edit: four worker wakes failed this way at once in #1086, all reported
          // as draft-changed, so the log could not say which step refused them.
          if (promptWithoutMentions(box) !== mentionPlain) return finish(false, 'mention-changed');
          mentionedDraft = draftText();
          const resume = resumeClick;
          resumeClick = null;
          if (resume) resume();
        };
        const check = () => {
          if (done) return;
          // A caller's deadline may forbid the click without disowning a click already made: its
          // receipt is evidence the caller still has to report (#1086 worker starts).
          const owned = attempted && stillCurrentAfterClick ? stillCurrentAfterClick : stillCurrent;
          if (!owned() || (beforeConversation && conversationId() !== beforeConversation)) return finish(false, 'chat-changed');
          if (attempted) {
            if (accepted()) finish(true);
            return;
          }
          if (mentioning) return settleMention();
          // React can enable/mount Send after accepting our editor input. Observe that
          // readiness through this same bounded operation; neither a guessed Enter nor
          // an unrelated Stop/composer-clear is evidence that this draft was submitted.
          if (conversationId() !== beforeConversation || composer() !== box || !box.isConnected ||
              draftText() !== (mentionedDraft ?? submitted) || busy()) return finish(false, busy() ? 'page-busy' : 'draft-changed');
          if (box.getAttribute('aria-disabled') === 'true' || box.getAttribute('contenteditable') === 'false') return;
          const button = sendButton();
          if (!sendButtonEnabled(button)) return;
          if (authorizing) return;
          const click = (resumed = false) => {
            if (done) return;
            // After our own mention the editor may have drawn its Send control again.
            const control = resumed ? sendButton() : button;
            // Authorization can await the app. The exact editor, text and native control
            // must still be the ones it authorized; a late answer cannot revive this send.
            if (!stillCurrent() || conversationId() !== beforeConversation || composer() !== box ||
                !box.isConnected || draftText() !== (mentionedDraft ?? submitted) || busy() || sendButton() !== control ||
                !sendButtonEnabled(control) || box.getAttribute('aria-disabled') === 'true' ||
                box.getAttribute('contenteditable') === 'false') return finish(false, 'send-not-ready');
            if (mention && !mentionTried) {
              mentionTried = true;
              priorMentions = new Set(box.querySelectorAll('[app-mention-path]'));
              mentionPlain = promptWithoutMentions(box);
              const added = addAppMention(box, mention);
              if (added === false) return finish(false, 'mention-not-restored');
              if (added) {
                mentionAdded = true;
                mentioning = true;
                resumeClick = () => click(true);
                // One task later by a message, not a 0 ms timer: Firefox held that timer 25 s in
                // the minimized window of app-opened chats (2026-10-15). The 1.5 s fallback for a
                // dropped token may run late there; it only matters when the editor draws nothing.
                nextTask(() => { mentionTicked = true; settleMention(); });
                mentionTimers = [setTimeout(() => { mentionTicked = true; settleMention(true); }, 1500)];
                return;
              }
            }
            attempted = true;
            // The deadline bounds readiness, not an already-dispatched receipt.
            // Keep this same observer and exact send lifetime until the provider
            // publishes its identity; never click again because that is delayed.
            if (acceptUserReceipt && timer !== null) {
              clearTimeout(timer); timer = null;
              // A caller may still bound the wait itself. Expiry never clicks again: it only
              // ends this wait, so a row the page cannot recognise cannot hold its caller for
              // the life of the document (#821). One last check keeps a receipt that is there.
              if (Number.isFinite(receiptTimeoutMs) && receiptTimeoutMs > 0)
                timer = setTimeout(() => { check(); finish(false); }, receiptTimeoutMs);
            }
            clickedAt = Date.now();
            try { control.click(); } catch { return finish(false); }
            try { onSendClick?.(clickedAt); } catch { /* The native click is already the one-way boundary. */ }
            check(); // Synchronous navigation/cancellation during click also re-proves ownership.
          };
          if (!beforeSend) return click();
          authorizing = true;
          // Claim/dispatch authority belongs at readiness, not before a possibly long
          // disabled-Send wait. This is still one attempt under the existing deadline.
          try { Promise.resolve(beforeSend(() => !done && stillCurrent())).then(allowed => allowed === true ? click() : finish(false, 'not-authorized'), () => finish(false, 'not-authorized')); }
          catch { finish(false, 'not-authorized'); }
        };

        observer = new MutationObserver(check);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true
        });
        if (observeEvidence) unsubscribeEvidence = observeEvidence(check);
        // Readiness and acceptance share one deadline below the app's command lease.
        const timeout = Number.isFinite(acceptanceTimeoutMs) ? Math.max(1, Math.min(30000, acceptanceTimeoutMs)) : 30000;
        timer = setTimeout(() => { if (attempted) check(); if (!attempted || !acceptUserReceipt) finish(false); }, timeout);
        check();
      });
    } catch {
      return false;
    }
  }

  /** Native attachment identity from the composer's exact tile/remove control. */
  function composerFileName(button) {
    // Current shell: a filename-labelled open button and a translated remove button share a
    // span tile, without role/group/default-action. Count only that exact remove control;
    // treating both buttons as attachments prevents the upload receipt from reaching Send.
    const attachmentHost = button.closest('[data-composer-attachments]');
    const tileParent = button.parentElement;
    if (attachmentHost && tileParent && tileParent !== attachmentHost) {
      const actions = [...tileParent.querySelectorAll('button')];
      if (actions.length === 2 && actions[1] === button) {
        const open = actions[0], label = open.getAttribute('aria-label');
        const removal = (button.getAttribute('aria-label') || '').trim();
        const shownNames = [...tileParent.querySelectorAll('span')].filter(node => !node.children.length).map(node => node.textContent);
        // The name the tile shows, which its open button's label must be. On some accounts that label is
        // the name twice ("a.htmla.html", Spanish ChatGPT, #1986): every file waited out its 10 minutes.
        // Only that exact doubling is accepted besides the name itself.
        const name = label && shownNames.includes(label) ? label
          : label ? shownNames.find(shown => !!shown && label === shown + shown) : undefined;
        // The tile's structure is the proof, not the remove label's wording: "Remove notes.zip" in
        // English, "notes.zip entfernen" in German (#1942), and a label naming no file at all.
        if (name && removal && removal !== label.trim() && removal !== name.trim() &&
            open.closest('[data-composer-attachments]') === attachmentHost) return name;
      }
    }
    const tile = button.closest('[data-composer-attachments] [role="button"][aria-label]');
    if (tile && tile !== button) {
      const name = tile.getAttribute('aria-label');
      const actions = [...tile.querySelectorAll('button')];
      if (name && actions.length === 1 && actions[0] === button &&
          [...tile.querySelectorAll('img[alt]')].some(image => image.getAttribute('alt') === name)) return name;
    }
    const group = button.closest('[role="group"][aria-label]');
    if (group?.querySelector('[data-default-action="true"] button')) {
      const actions = [...group.querySelectorAll('button')].filter(node => !node.closest('[data-default-action="true"]'));
      return actions.length === 1 && actions[0] === button ? group.getAttribute('aria-label') : undefined;
    }
    return /^Remove file(?: \d+)?: (.+)$/.exec(button.getAttribute('aria-label') || '')?.[1];
  }
  function hasComposerAttachments() {
    const host = composerBox() || composerActions()?.host;
    return !!host && (!!host.querySelector('[data-inline-file-uploading], [role="progressbar"]') ||
      [...host.querySelectorAll('button[aria-label]')].some(button => composerFileName(button)));
  }
  function composerAttachmentNames() {
    const host = composerBox() || composerActions()?.host;
    return host ? [...host.querySelectorAll('button[aria-label]')].map(composerFileName).filter(Boolean).slice(0, 20).sort() : [];
  }
  /**
   * This install's connector names in ChatGPT (core, desktop, plugins), as the app reports them.
   *
   * A computer that shares its ChatGPT account with another names its connectors with a suffix,
   * "GemForge Core (Windows)", and recognizes exactly its own names; the other computer's
   * calls run there. Null until the app has said, which keeps the plain names. Every ask to the
   * page-world helper carries them, so it never judges traffic by names it was not told.
   */
  const PLAIN_CONNECTORS = ['GemForge Core', 'GemForge Desktop', 'GemForge Plugins'];
  const SUFFIXED_CONNECTOR = /^GemForge (Core|Desktop|Plugins) \([\p{L}\p{N} ._-]{1,32}\)$/u;
  let ownConnectors = null;
  function setConnectorNames(names) {
    if (!names || typeof names !== 'object') return false;
    const list = [names.core, names.desktop, names.plugins];
    const words = ['Core', 'Desktop', 'Plugins'];
    if (!list.every((name, at) => typeof name === 'string' && (name === PLAIN_CONNECTORS[at] || SUFFIXED_CONNECTOR.exec(name)?.[1] === words[at]))) return false;
    ownConnectors = list;
    return true;
  }
  /** This install's proven connector apps ({ surface, appId, linkId, name }), from the app's status. */
  let ownApps = [];
  function setConnectorApps(value) {
    const list = [];
    for (const surface of ['core', 'desktop', 'plugins']) {
      for (const app of (value && Array.isArray(value[surface]) ? value[surface] : []).slice(0, 4)) {
        if (!app || typeof app.appId !== 'string' || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(app.appId)) continue;
        list.push({ surface, appId: app.appId, linkId: typeof app.linkId === 'string' ? app.linkId : null,
          name: typeof app.name === 'string' ? app.name : null });
      }
    }
    const changed = JSON.stringify(list) !== JSON.stringify(ownApps);
    ownApps = list;
    return changed;
  }
  const connectorApps = () => ownApps.map(app => ({ ...app }));
  /** Configured and learned names select one surface; renames never discard its proven IDs. */
  function provenAppsFor(connectorName) {
    const at = connectorNames().indexOf(connectorName);
    const surfaces = new Set(ownApps.filter(app => app.name === connectorName).map(app => app.surface));
    if (at >= 0) surfaces.add(['core', 'desktop', 'plugins'][at]);
    // A learned name can collide with another surface's learned or configured name.
    // That ambiguity is not permission to fall back to name-only enrollment.
    if (surfaces.size > 1) return null;
    const surface = [...surfaces][0];
    return ownApps.filter(app => app.surface === surface);
  }
  /** This install's three names, or the plain ones while the app has not said. */
  const connectorNames = () => [...(ownConnectors || PLAIN_CONNECTORS)];
  /** The Plugins connector of any computer: it only selects that connector's larger action limits. */
  const pluginsConnectorName = (name) => name === PLAIN_CONNECTORS[2] || SUFFIXED_CONNECTOR.exec(typeof name === 'string' ? name : '')?.[1] === 'Plugins';
  /** Multi-app Core enrollment: undefined means one/no proven ID; null means ambiguous. */
  function firstEnrollmentAppId(proven, connectorName) {
    if (proven.length <= 1) return undefined;
    const named = proven.filter(app => app.name === connectorName);
    if (named.length !== 1 || ownApps.filter(app => app.appId === named[0].appId).length !== 1) return null;
    return named[0].appId;
  }

  /** Observed ChatGPT Plugins settings surface. Missing/ambiguous structure is not proof. */
  async function pluginRefreshView(connectorName, expectedTools = [], expectedAppId = null, expectedSurface = null) {
    // A durable exact-ID request already identifies its connector even when names collide.
    // Use that ID's proven surface for limits too, rather than borrowing another surface's name.
    const identified = expectedAppId ? ownApps.filter(app => app.appId === expectedAppId) : [];
    const proven = identified.length ? identified : provenAppsFor(connectorName);
    const surfaceAt = ['core', 'desktop', 'plugins'].indexOf(expectedSurface);
    const nativeRoute = !location.hash && /^\/settings\/plugins-settings\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(location.pathname);
    const nativeInspection = surfaceAt >= 0 && !!nativeRoute &&
      (expectedAppId !== null || connectorNames()[surfaceAt] === connectorName);
    if (proven === null && !expectedAppId && !nativeInspection) return null;
    const snapshot = await new Promise(resolve => {
      const nonce = crypto.randomUUID();
      const finish = value => { clearTimeout(timer); window.removeEventListener('message', receive); resolve(value); };
      const receive = event => {
        const data = event.data;
        if (event.source === window && event.origin === location.origin && data?.source === 'clf-plugin-reply' && data.nonce === nonce && data.v === 1) finish(data.plugin);
      };
      const timer = setTimeout(() => finish(null), 1500);
      window.addEventListener('message', receive); window.postMessage({ source: 'clf-plugin-ask', nonce, apps: connectorNames(), appIds: connectorApps(),
        refresh: nativeInspection ? { appId: expectedAppId ?? nativeRoute[1], surface: expectedSurface } : null }, location.origin);
    });
    const route = /^#settings\/Plugins\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(location.hash) ||
      (!location.hash ? /^\/(?:settings\/plugins-settings|plugins)\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(location.pathname) : null);
    // The helper may inspect the native tunnel even when older call-derived aliases collide.
    // This only reads a card: main verifies this tunnel against the requested surface before
    // granting Current/Claim. Never substitute these aliases for that stronger proof.
    const tunnelInspection = nativeInspection && /^tunnel_[a-zA-Z0-9]{8,80}$/.test(snapshot?.tunnelId || '') &&
      (expectedAppId ? snapshot?.appId === expectedAppId : snapshot?.connectorName === connectorName);
    const conflictingNativeIdentity = nativeInspection && ownApps.some(app => app.appId === snapshot?.appId && app.surface !== expectedSurface);
    const externalPlugins = tunnelInspection ? expectedSurface === 'plugins'
      : proven?.length ? proven.every(app => app.surface === 'plugins') : pluginsConnectorName(connectorName);
    if (!snapshot || snapshot.appId !== route?.[1] || (!tunnelInspection && (conflictingNativeIdentity || (expectedAppId ? snapshot.appId !== expectedAppId : !ownSnapshot(snapshot, connectorName)))) ||
        !Array.isArray(snapshot.tools) || (snapshot.tools.length < 1 && !externalPlugins) || snapshot.tools.length > (externalPlugins ? 257 : 64) || JSON.stringify(snapshot.tools).length > 300000 ||
        snapshot.tools.some(tool => !tool || typeof tool.name !== 'string' || !(externalPlugins ? /^[a-z0-9_.-]{1,64}$/i : /^[a-z][a-z0-9_]{0,79}$/).test(tool.name) || typeof tool.description !== 'string' || tool.inputSchema?.type !== 'object') ||
        new Set(snapshot.tools.map(tool => tool.name)).size !== snapshot.tools.length) return null;
    const buttons = [...document.querySelectorAll('button[data-clf-plugin-refresh]')].filter(button => button.getAttribute('data-clf-plugin-refresh') === snapshot.appId && button.getClientRects().length > 0);
    return typeof snapshot.refreshAvailable === 'boolean' && buttons.length === (snapshot.refreshAvailable ? 1 : 0) ? { appId: snapshot.appId, connectorName: snapshot.connectorName, versionId: typeof snapshot.versionId === 'string' ? snapshot.versionId.slice(0, 200) : null,
      tools: snapshot.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), refresh: buttons[0] || null,
      tunnelId: typeof snapshot.tunnelId === 'string' && /^tunnel_[a-zA-Z0-9]{8,80}$/.test(snapshot.tunnelId) ? snapshot.tunnelId : null, settled: snapshot.settled === true } : null;
  }
  /**
   * Whether a plugin settings page shows this connector: by a proven app id when one exists (a
   * same-named app with another id is somebody else's), otherwise by the configured name as before.
   */
  function ownSnapshot(snapshot, connectorName) {
    const proven = provenAppsFor(connectorName);
    if (proven === null) return false;
    // The detail page must retain the same unique first-enrollment target elected in the
    // installed list. Otherwise an unbound request could accept a different proven Core ID.
    const target = firstEnrollmentAppId(proven, connectorName);
    return target !== null && (target ? snapshot.appId === target : proven.length
      ? proven.some(app => app.appId === snapshot.appId) : snapshot.connectorName === connectorName);
  }
  function pluginInstalledButtons(connectorName, expectedAppId = null, expectedSurface = null, inspectTunnel = false) {
    // Native links name their exact App Id, even when a fresh provider rename has not reached
    // the learned name yet. Legacy buttons still need names; the destination proves identity.
    // A scoped enrolled observation keeps its App Id; other proven aliases cannot replace it.
    if (expectedAppId !== null && (typeof expectedAppId !== 'string' || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(expectedAppId))) return null;
    let proven = provenAppsFor(connectorName);
    const nativeInspection = inspectTunnel && ['core', 'desktop', 'plugins'].includes(expectedSurface) &&
      location.pathname === '/settings/plugins-settings' && !location.hash &&
      (expectedAppId !== null || connectorNames()[['core', 'desktop', 'plugins'].indexOf(expectedSurface)] === connectorName);
    // Keep unambiguous proven-ID discovery through a provider rename. When aliases collide,
    // inspect only the configured-name row or durable exact ID instead. The destination's
    // tunnel still needs main's validation; none of these navigation choices grants Refresh.
    if (nativeInspection && (expectedAppId !== null || proven === null || firstEnrollmentAppId(proven, connectorName) === null)) proven = [];
    if (!nativeInspection && expectedAppId !== null && expectedSurface !== null) {
      const surfaceAt = ['core', 'desktop', 'plugins'].indexOf(expectedSurface);
      if (surfaceAt < 0) return null;
      const identified = ownApps.filter(app => app.appId === expectedAppId);
      if (identified.length) {
        // The durable exact ID and its requested surface survive colliding renames.
        // An ID associated with another surface cannot borrow this row's authority.
        if (identified.some(app => app.surface !== expectedSurface)) return null;
        proven = identified;
      } else if (proven !== null && (proven.some(app => app.surface !== expectedSurface) ||
          (!proven.length && connectorNames()[surfaceAt] !== connectorName))) return null;
    }
    if (proven === null) return null;
    // A surface can retain several real, still-installed App IDs (for example an older Core,
    // this Mac's Core and a separately named OCX). All are valid sightings, but they are not
    // interchangeable refresh targets. The caller's current connector name must identify one
    // proven App ID; only a previously enrolled exact ID can bypass this first-enrollment rule.
    const namedTargetId = expectedAppId === null ? firstEnrollmentAppId(proven, connectorName) : undefined;
    if (namedTargetId === null) return null;
    const names = [connectorName, ...proven.map(app => app.name).filter(Boolean)];
    const named = node => names.includes(text(node));
    return safe(() => {
      // The newer shell lists installed plugins on the /settings/plugins-settings page itself.
      if (location.pathname === '/settings/plugins-settings' && !location.hash) {
        const main = document.querySelector('main');
        if (!main || (!nativeInspection && !proven.length && !connectorNames().includes(connectorName))) return null;
        // Measured 2026-10-11: installed rows became links to exact management pages.
        // Catalog and external links cannot identify an installed connector.
        const installed = [...main.querySelectorAll('button,a[href]')].filter(button => button.isConnected && !button.closest(`${OWN_SURFACES}, ${TURN}`));
        const visible = installed.filter(button => !button.disabled && button.getClientRects().length > 0 && composerCssVisible(button));
        const installedId = button => {
          if (button.tagName !== 'A') return null;
          const url = new URL(button.href, location.href);
          return url.origin === location.origin && !url.hash
            ? /^\/settings\/plugins-settings\/plugin_(asdk_app_[a-zA-Z0-9_-]+)$/.exec(url.pathname)?.[1] ?? null : null;
        };
        if (nativeInspection) {
          const ids = expectedAppId !== null ? [expectedAppId] : namedTargetId !== undefined ? [namedTargetId] : proven.map(app => app.appId);
          const exact = visible.filter(button => ids.includes(installedId(button)));
          if (exact.length || expectedAppId !== null) return exact.length ? exact : null;
          if (installed.some(button => ids.includes(installedId(button)))) return [];
          // A recreated connector has a new ID: only an unbound native inspection may
          // try its configured-name row when none of the proven IDs is still installed.
          const configured = installed.filter(button => (button.tagName !== 'A' || installedId(button)) &&
            [...button.querySelectorAll('*')].some(node => !node.children.length && text(node) === connectorName));
          const visibleConfigured = configured.filter(button => visible.includes(button));
          return !configured.length ? null : configured.length === visibleConfigured.length ? visibleConfigured : [];
        }
        const rows = visible.filter(button => {
          if (button.tagName === 'A') {
            const appId = installedId(button);
            if (!appId || (expectedAppId !== null && appId !== expectedAppId)) return false;
            if (namedTargetId !== undefined) return appId === namedTargetId;
            if (proven.length) return proven.some(app => app.appId === appId);
            if (expectedAppId !== null) return true;
          }
          if (expectedAppId !== null || namedTargetId !== undefined) return false; // Once an exact ID is known, name-only buttons cannot prove its identity.
          return [...button.querySelectorAll('*')].some(node => !node.children.length && named(node));
        });
        return rows.length ? rows : null;
      }
      if (expectedAppId !== null || namedTargetId !== undefined) return null; // Legacy rows cannot prove an exact installed App Id.
      const panels = [...document.querySelectorAll('[role="tabpanel"]')].filter(panel => panel.getClientRects().length > 0 &&
        (panel.querySelector('[data-testid="plugin-icon-wrapper"]') || panel.querySelector('a[href="/plugins"]')));
      if (panels.length !== 1) return null;
      // Installed settings rows are buttons, not the links in the /plugins catalog.
      // Match the name's own leaf so adjacent permission text cannot alter identity.
      const rows = [...panels[0].querySelectorAll('button')].filter(button => !button.disabled && button.getClientRects().length > 0 &&
        button.querySelector('[data-testid="plugin-icon-wrapper"]'));
      if (!rows.length) return null;
      return rows.filter(button => [...button.querySelectorAll('*')].some(node => !node.children.length && named(node)));
    }, null);
  }
  function pluginManagementIdle() {
    return safe(() => ![...document.querySelectorAll('textarea,input:not([type="hidden"]),[contenteditable="true"]')].some(node => node.getClientRects().length > 0 && String(node.value || node.textContent || '').trim()), false);
  }
  function renamedPngPreview(host, button, file) {
    const name = composerFileName(button);
    const stem = file.name.slice(0, -4);
    const extension = file.name.slice(-4);
    if (!name?.startsWith(stem) || !name.endsWith(extension) ||
        !/^\(\d{8}-\d{6}\)$/.test(name.slice(stem.length, -4))) return null;
    const tile = button.closest('[data-composer-attachments] [role="button"][aria-label]');
    const areas = host.querySelectorAll('[data-composer-attachments]');
    if (!tile || areas.length !== 1 || areas[0].querySelectorAll('button').length !== 1) return null;
    const previews = areas[0].querySelectorAll('img');
    if (previews.length !== 1 || !tile.contains(previews[0]) || previews[0].getAttribute('alt') !== name) return null;
    const source = previews[0].getAttribute('src');
    const header = 'data:image/png;base64,';
    return source?.startsWith(header) && source.length === header.length + Math.ceil(file.size / 3) * 4 ? source : null;
  }

  async function uploadImages(images, stillCurrent = () => true, draft = null, files = []) {
    if (files.length) images = [...(images || []), ...files];
    if (!images?.length) return true;
    if (!Array.isArray(images) || images.length > 20 || !stillCurrent() || hasComposerAttachments()) return false;
    const png = files.length === 1 && images.length === 1 && files[0].type === 'image/png' &&
      /\.png$/i.test(files[0].name) ? files[0] : null;
    // The current shell uses React-generated ids. Elect by the native upload kind
    // inside this exact composer's form; a second matching input is ambiguous.
    const host = composerBox();
    const candidates = [...(host?.querySelectorAll('input[type="file"]') || [])].filter(node =>
      !node.disabled && (files.length ? !node.accept : node.accept === 'image/*'));
    const input = candidates.length === 1 ? candidates[0] : null;
    if (!input) return false;
    const priorTiles = new Set((composerBox() || composerActions()?.host)?.querySelectorAll('button[aria-label]') || []);
    const transfer = new DataTransfer();
    try {
      for (const image of images) {
        if (image instanceof File) { transfer.items.add(image); continue; }
        if (typeof image.name !== 'string' || !/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/.test(image.dataUrl) || image.dataUrl.length > 512100) return false;
        const raw = atob(image.dataUrl.split(',')[1]);
        const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
        transfer.items.add(new File([bytes], image.name, { type: 'image/webp' }));
      }
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch { return false; }
    return new Promise((resolve) => {
      let observer, timer, reader;
      let ownedTiles = null;
      let finished = false;
      const finish = (ok) => {
        finished = true;
        observer?.disconnect();
        clearTimeout(timer);
        if (reader?.readyState === FileReader.LOADING) reader.abort();
        resolve(ok);
      };
      const check = () => {
        if (finished) return;
        if (!stillCurrent()) return finish(false);
        const host = composerBox() || composerActions()?.host;
        if (!host) return;
        // ChatGPT's remove control names the complete filename. Each requested image
        // needs its own new tile; a substring or an old same-name tile is no upload ACK.
        const tiles = [...host.querySelectorAll('button[aria-label]')].filter((button) => !priorTiles.has(button) && composerFileName(button));
        // Every attached file must belong to this input. A newly added user attachment
        // cannot be silently included just because the requested subset finished uploading.
        if (tiles.length > images.length) return finish(false);
        if (!ownedTiles) {
          const unmatched = [...tiles];
          if (images.every((image) => {
            const index = unmatched.findIndex((button) => composerFileName(button) === image.name);
            if (index < 0) return false;
            unmatched.splice(index, 1);
            return true;
          })) ownedTiles = tiles;
        }
        if (!ownedTiles && (!png || tiles.length !== 1)) return;
        const ready = !host.querySelector('[aria-busy="true"], [role="progressbar"], [data-inline-file-uploading]') &&
          sendButtonEnabled(sendButton());
        if (!ownedTiles && ready) {
          // ChatGPT can timestamp a pasted PNG before it exposes the first tile. The
          // new tile must contain the original image bytes, even if its name looks right.
          const preview = renamedPngPreview(host, tiles[0], png);
          if (preview && !reader) {
            reader = new FileReader();
            reader.addEventListener('load', check, { once: true });
            reader.readAsDataURL(png);
          }
          if (preview && preview === reader?.result) ownedTiles = tiles;
        }
        if (!ownedTiles) return;
        // The provider can rename report.md to report(1).md during processing.
        // Bind once by exact original names, then retain those exact remove controls.
        if (tiles.length !== ownedTiles.length || tiles.some(node => !ownedTiles.includes(node))) return finish(false);
        if (ready) {
          draft?.attachments(ownedTiles);
          finish(true);
        }
      };
      observer = new MutationObserver(check);
      // A file tile can reveal its filename by changing an existing text node.
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      timer = setTimeout(() => finish(false), files.length ? 600000 : 60000);
      check();
    });
  }

  /**
   * Branch in new chat (#482): runs ChatGPT's own action on one reply's turn, without its labels.
   *
   * The reply's "More actions" menu (ellipsis icon) holds a Branch entry (branch icon) whose
   * submenu offers a new chat and, on some plans, Work mode. The page world tells the two apart by
   * handler (fiber.js). Returns 'clicked' once the new-chat entry was chosen; any missing or
   * ambiguous step returns 'branch_unavailable' after closing what it opened. `isCurrent` fences
   * every wait, so a page that changed meanwhile is never acted on.
   */
  async function branchInNewChat(turnNode, isCurrent = () => true) {
    const shown = node => !!node && node.getClientRects().length > 0;
    const close = () => {
      for (let i = 0; i < 3 && document.querySelector('[role="menu"]'); i++) {
        (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      }
    };
    const press = node => {
      const init = { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0 };
      node.dispatchEvent(new PointerEvent('pointerdown', init)); node.dispatchEvent(new PointerEvent('pointerup', init)); node.click();
    };
    const until = async (read, ms = 3000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
        if (!isCurrent()) return null;
        const value = read();
        if (value) return value;
      }
      return null;
    };
    const icon = (node, name) => [...node.querySelectorAll('svg use')].some(use => (use.getAttribute('href') || use.getAttribute('xlink:href') || '').includes(`#${name}`));
    const unavailable = () => { close(); return 'branch_unavailable'; };
    if (!turnNode || !isCurrent()) return 'branch_unavailable';
    const triggers = [...turnNode.querySelectorAll('button[aria-haspopup="menu"]')]
      .filter(button => !button.closest(OWN_SURFACES) && shown(button) && icon(button, 'ellipsis-horizontal'));
    if (triggers.length !== 1) return 'branch_unavailable';
    press(triggers[0]);
    const branch = await until(() => {
      const items = [...document.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]')].filter(item => shown(item) && icon(item, 'branch'));
      return items.length === 1 ? items[0] : null;
    });
    if (!branch) return unavailable();
    branch.focus();
    branch.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    const submenu = await until(() => {
      const menu = document.getElementById(branch.getAttribute('aria-controls') || '');
      return shown(menu) && menu.querySelector('[role="menuitem"]') ? menu : null;
    });
    if (!submenu) return unavailable();
    const nonce = crypto.randomUUID();
    const marked = await new Promise(resolve => {
      const finish = value => { clearTimeout(timer); window.removeEventListener('message', receive); resolve(value); };
      const receive = event => {
        const data = event.data;
        if (event.source === window && event.origin === location.origin && data?.source === 'clf-branch-reply' && data.nonce === nonce && data.v === 1) finish(data.marked);
      };
      const timer = setTimeout(() => finish(0), 1500);
      window.addEventListener('message', receive);
      window.postMessage({ source: 'clf-branch-ask', nonce }, location.origin);
    });
    const choice = [...submenu.querySelectorAll('[role="menuitem"]')].filter(item => item.getAttribute('data-clf-branch-new-chat') === nonce);
    if (marked !== 1 || choice.length !== 1 || !isCurrent()) return unavailable();
    press(choice[0]);
    return 'clicked';
  }

  /**
   * Edit & resubmit (#365): opens ChatGPT's own editor on one question, without reading a label.
   *
   * The page world marks that question's Edit control by handler (fiber.js); pressing it puts an
   * editor into that same turn, inside a form whose submit button resubmits the question and whose
   * other button cancels. Returns a handle once the editor is there, or 'edit_message_missing' /
   * 'edit_unavailable' after closing anything it opened. `isCurrent` fences every wait.
   */
  async function openQuestionEdit(messageId, isCurrent = () => true) {
    const shown = node => !!node && node.isConnected && node.getClientRects().length > 0;
    const until = async (read, ms = 3000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
        if (!isCurrent()) return null;
        const value = read();
        if (value) return value;
      }
      return null;
    };
    const turnOf = () => {
      const keyed = [...document.querySelectorAll('[data-turn-key]')].filter(node => node.getAttribute('data-turn-key') === messageId);
      const legacy = [...document.querySelectorAll('[data-message-id]')].filter(node => node.getAttribute('data-message-id') === messageId)
        .map(node => node.closest('[data-testid^="conversation-turn"], article'));
      const turns = [...new Set([...keyed, ...legacy].filter(Boolean))];
      return turns.length === 1 ? turns[0] : null;
    };
    if (!isCurrent()) return { failure: 'edit_unavailable' };
    const turn = turnOf();
    if (!turn) return { failure: 'edit_message_missing' };
    const nonce = crypto.randomUUID();
    const marked = await new Promise(resolve => {
      const finish = value => { clearTimeout(timer); window.removeEventListener('message', receive); resolve(value); };
      const receive = event => {
        const data = event.data;
        if (event.source === window && event.origin === location.origin && data?.source === 'clf-edit-reply' && data.nonce === nonce && data.v === 1) finish(data.marked);
      };
      const timer = setTimeout(() => finish(0), 1500);
      window.addEventListener('message', receive);
      window.postMessage({ source: 'clf-edit-ask', nonce, messageId }, location.origin);
    });
    const control = [...turn.querySelectorAll('button')].filter(button => button.getAttribute('data-clf-edit') === nonce);
    if (marked !== 1 || control.length !== 1 || !isCurrent()) return { failure: 'edit_unavailable' };
    control[0].removeAttribute('data-clf-edit');
    let touched = false, writing = false, disposed = false;
    const interactions = ['pointerdown','keydown','beforeinput','input','paste','drop','click'];
    const interaction = event => { if (event.isTrusted && !writing) touched = true; };
    for (const name of interactions) document.addEventListener(name, interaction, true);
    const dispose = () => { if (disposed) return; disposed = true; for (const name of interactions) document.removeEventListener(name, interaction, true); };
    try { control[0].click(); } catch { dispose(); return { failure: 'edit_unavailable' }; }
    const opened = await until(() => {
      const editors = [...turn.querySelectorAll('.ProseMirror[contenteditable="true"]')].filter(node => shown(node) && node.closest('form'));
      if (editors.length !== 1) return null;
      const form = editors[0].closest('form');
      const submits = [...form.querySelectorAll('button[type="submit"]')].filter(shown);
      const cancels = [...form.querySelectorAll('button[type="button"]')].filter(shown);
      return submits.length === 1 && cancels.length === 1 ? { editor: editors[0], form, submit: submits[0], cancel: cancels[0] } : null;
    });
    if (!opened || touched || !isCurrent()) { dispose(); return { failure: 'edit_unavailable' }; }
    let expected = editorText(opened.editor), written = false, spent = false;
    const current = () => !disposed && !touched && !spent && isCurrent() && turnOf() === turn &&
      opened.editor.isConnected && turn.isConnected && opened.form.contains(opened.editor) &&
      opened.form.contains(opened.submit) && opened.form.contains(opened.cancel) && editorText(opened.editor) === expected;
    return {
      editor: opened.editor,
      dispose,
      /** The editor is still the one opened here, in the same turn. */
      current,
      write(value, failure = () => undefined) {
        if (written || !current()) return false;
        let inserted = false;
        writing = true;
        try { inserted = insertIntoEditor(opened.editor, value, true, failure,
          box => !touched && isCurrent() && turnOf() === turn && box === opened.editor && opened.form.contains(box)); }
        finally { writing = false; }
        if (!inserted) return false;
        expected = editorText(opened.editor); written = true; return current();
      },
      submit() {
        if (!written || !current() || !shown(opened.submit) || opened.submit.disabled || opened.submit.getAttribute('aria-disabled') === 'true') return false;
        spent = true; try { opened.submit.click(); return true; } catch { return false; } finally { dispose(); }
      },
      // Closing without sending restores the question as it was; a closed editor needs nothing.
      cancel() { if (!current() || !shown(opened.cancel) || opened.cancel.disabled) { dispose(); return false; } spent = true; try { opened.cancel.click(); return true; } finally { dispose(); } }
    };
  }

  const normalizeModelLabel = value => String(value || '').normalize('NFKC').toLowerCase().replace(/(\d)-(\d)/g, '$1.$2').replace(/[^\p{L}\p{N}.]/gu, '');
  /** One bounded read through the existing MAIN-world helper; no provider API or setters. */
  function readPickerState() {
    return new Promise(resolve => {
      const nonce = crypto.randomUUID();
      const finish = value => { clearTimeout(timer); window.removeEventListener('message', receive); resolve(value); };
      const receive = event => {
        const data = event.data;
        if (event.source !== window || event.origin !== location.origin || data?.source !== 'clf-picker-reply' || data.nonce !== nonce || data.v !== 1) return;
        const state = data.picker;
        const groupId = value => typeof value === 'string' && value.length <= 80 && /^[\p{L}\p{N}._: -]+$/u.test(value) && value.trim() === value && value.trim();
        const valid = state && typeof state.version === 'string' && Number.isInteger(state.currentBucket) &&
          Array.isArray(state.versions) && state.versions.length > 0 && state.versions.length <= 48 &&
          state.versions.every(v => groupId(v.id) && typeof v.label === 'string' && v.label.length > 0 && v.label.length <= 80) &&
          Array.isArray(state.choices) && state.choices.length > 0 && state.choices.length <= 48 &&
          state.choices.every(c => Number.isInteger(c.bucket) && typeof c.id === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(c.id) && typeof c.label === 'string' && c.label.length > 0 && c.label.length <= 80 &&
            groupId(c.familyId) && typeof c.familyLabel === 'string' && c.familyLabel.length > 0 && c.familyLabel.length <= 80 &&
            ['none','minimal','low','medium','high','xhigh','max','ultra','pro'].includes(c.effort) && typeof c.available === 'boolean') &&
          new Set(state.versions.map(v => v.id)).size === state.versions.length && new Set(state.choices.map(c => c.bucket)).size === state.choices.length &&
          state.versions.some(v => v.id === state.version) && state.choices.some(c => c.bucket === state.currentBucket);
        // The slider's order is only a navigation aid: one that does not hold every readable lane is dropped, not trusted.
        if (valid && state.lanes !== undefined && !(Array.isArray(state.lanes) && state.lanes.length <= 48 && state.lanes.every(Number.isInteger) &&
          new Set(state.lanes).size === state.lanes.length && state.choices.every(c => state.lanes.includes(c.bucket)))) delete state.lanes;
        if (valid && state.committed !== undefined && typeof state.committed !== 'boolean') delete state.committed;
        finish(valid ? state : null);
      };
      const timer = setTimeout(() => finish(null), 1500);
      window.addEventListener('message', receive);
      window.postMessage({ source: 'clf-picker-ask', nonce, apps: connectorNames(), appIds: connectorApps() }, location.origin);
    });
  }
  /** UI only transports a requested selection. Provider state proves identity and availability. */
  /**
   * Which of ChatGPT's controls this page still has, for the diagnostics report (2026-10-15):
   * after ChatGPT changes its page, a report says what the extension no longer finds. Booleans
   * and the page's language tag only, never text from the page.
   */
  function pageChecks() {
    return safe(() => {
      const language = document.documentElement.getAttribute('lang') || '';
      return {
        composer: Boolean(composer()),
        sendArea: Boolean(composerActions()),
        modelMenu: Boolean(modelPickerTrigger()),
        // The October 2026 composer marks it only as its add-context navigation target.
        plusMenu: Boolean(document.querySelector('[data-composer-navigation-target="add-context"],#composer-plus-btn,[data-testid="composer-plus-btn"]')),
        language: /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language) ? language : null
      };
    }, { composer: false, sendArea: false, modelMenu: false, plusMenu: false, language: null });
  }

  function modelPickerTrigger() {
    const reported = '[data-codex-intelligence-trigger],[data-composer-navigation-target="reasoning"]';
    const candidates = [...new Set([...(composer()?.closest('form')?.querySelectorAll('button[aria-haspopup="menu"]') || []),
      ...document.querySelectorAll(reported)])]
      .filter(node => node.matches('button,[role="button"]') && !node.closest(`${OWN_SURFACES},[data-testid^="conversation-turn"],[data-message-author-role],.markdown,[contenteditable],[hidden],[aria-hidden="true"],[inert]`) && node.getClientRects().length > 0 &&
        node.id !== 'composer-plus-btn' && node.getAttribute('data-testid') !== 'composer-plus-btn');
    const observed = candidates.filter(node => node.getAttribute('data-clf-picker-route') === location.pathname);
    // Alternate native anchors are actionable only after MAIN identified their
    // model owner. A quoted attribute or an effort value alone cannot authorize it.
    return observed.length === 1 ? observed[0] : candidates.length === 1 && !candidates[0].matches(reported) ? candidates[0] : null;
  }
  /** Match the row's leading name, excluding secondary captions and decorations. */
  function pickerVersionNamed(row, expected) {
    const text = node => String(node.textContent || '').replace(/\s+/g, ' ').trim();
    const name = expected.replace(/\s+/g, ' ').trim();
    for (let node = row, depth = 0; node && depth < 8; depth++) {
      if (text(node) === name) return true;
      node = [...node.childNodes].find(child => text(child) &&
        (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.ELEMENT_NODE &&
          !child.matches('svg,[hidden],[aria-hidden="true"],[inert]')));
    }
    return false;
  }
  function modelPickerAccess(stillCurrent, observe = () => {}, progress = () => {}, warmTarget = () => false) {
    const read = async () => { const value = await readPickerState(); observe(value); return value; };
    const shown = node => node && !node.closest('[hidden],[aria-hidden="true"],[inert]') && node.getClientRects().length > 0;
    const picker = () => document.querySelector(PICKER);
    const trigger = modelPickerTrigger;
    let motion = null, openingRefusal = null, openingDrift = null;
    const openPicker = () => {
      const panel = picker();
      return panel && panel.closest('[role="menu"],[role="dialog"]')?.getAttribute('data-state') !== 'closed' ? panel : null;
    };
    const wait = (read, timeout = 3000, pollMs = 0) => new Promise(resolve => {
      let reading = false, dirty = false, done = false;
      const finish = value => { if (done) return; done = true; observer.disconnect(); clearTimeout(timer); if (poller !== null) clearInterval(poller); resolve(value); };
      const check = async () => {
        if (done) return;
        if (!stillCurrent()) return finish(null);
        if (reading) { dirty = true; return; }
        reading = true;
        try { let value = read(); if (value?.then) value = await value; if (stillCurrent() && value) finish(value); }
        catch { finish(null); }
        finally { reading = false; if (dirty && !done) { dirty = false; void check(); } }
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      const poller = pollMs > 0 ? setInterval(check, pollMs) : null;
      const timer = setTimeout(() => finish(null), timeout); void check();
    });
    // Fiber metadata can hydrate after the menu DOM mounted without a further DOM mutation.
    const state = predicate => wait(async () => { const value = await read(); return value && (!predicate || predicate(value)) ? value : null; }, 3000, 250);
    // The shell trigger needs MAIN ownership proof. A cold account can hydrate
    // after the first reply, so DOM readiness must refresh that proof as well.
    const readyTrigger = () => wait(async () => { await read(); return trigger(); }, 15000, 250);
    const key = (node, value) => { if (!node || !stillCurrent()) return false; node.focus(); node.dispatchEvent(new KeyboardEvent('keydown', { key: value, code: value, bubbles: true, cancelable: true })); return true; };
    return {
      state,
      openingRefusal: () => openingRefusal,
      openingDrift: () => openingDrift,
      async open() {
        openingRefusal = openingDrift = null;
        if (!stillCurrent()) return null;
        // Native Presence waits for the menu's exit animation. Chrome can suspend
        // that animation in a hidden window, retaining a closed picker and its
        // focus scope indefinitely. Suppress only this owned picker animation for
        // this operation; native state still closes/unmounts it and proves release.
        motion = document.createElement('style');
        motion.textContent = '[role="menu"]:has(> [data-testid="composer-intelligence-picker-content"]),[role="dialog"]:has([data-testid="composer-intelligence-picker-content"]),[role="menu"]:has([data-model-picker-view]),[role="menu"][data-model-picker-view]{animation:none!important}';
        document.head.append(motion);
        // The read-only helper identifies the exact native owner when another menu
        // shares the composer. Never select by translated captions or button order.
        // A cold home editor mounts before its native Chat/Work picker. Workers
        // enter here directly, without the New Chat reuse/catalog preparation.
        // Wait for that surface, then use the same owned Chat transition before
        // interpreting account choices. Work's picker is not a denied Chat model.
        progress('trigger');
        if (!await readyTrigger()) return null;
        progress('chat-surface');
        if (!await prepareChatModelSurface(stillCurrent)) return null;
        // A retained exit-animation node is not an open native menu.
        if (!openPicker()) {
          progress('open');
          const button = await readyTrigger();
          const beforeEnter = await read();
          const selectedBefore = beforeEnter?.choices.find(choice => choice.bucket === beforeEnter.currentBucket);
          const nativeBefore = button?.getAttribute('data-selected-reasoning-effort');
          if (!stillCurrent()) return null;
          // The account can hydrate between the initial passive read and this
          // last read. Do not toggle a now-exact, owned New Chat choice away.
          if (!openPicker() && button && trigger() === button && warmTarget(selectedBefore, nativeBefore)) {
            openingDrift = { button, snapshot: beforeEnter };
            openingRefusal = 'changed'; return null;
          }
          if (!openPicker() && (trigger() !== button || !key(button, 'Enter'))) return null;
          if (!openPicker() && !await wait(openPicker, 1500)) {
            if (!stillCurrent()) return null;
            // A cold or background button may remount during hydration or ignore synthetic Enter
            // without window focus; re-acquire the trigger and fall back once before failing.
            const retryButton = await readyTrigger();
            if (!retryButton) return null;
            // A native Enter can change effort without mounting the menu.
            // Do not toggle a changed selection again with a fallback Enter/click.
            const afterEnter = await read();
            const selectedAfter = afterEnter?.choices.find(choice => choice.bucket === afterEnter.currentBucket);
            const changedSelection = selectedBefore && selectedAfter &&
              (beforeEnter.version !== afterEnter.version || selectedBefore.id !== selectedAfter.id ||
                selectedBefore.effort !== selectedAfter.effort);
            if (changedSelection || nativeBefore !== retryButton.getAttribute('data-selected-reasoning-effort')) {
              openingDrift = { button: retryButton, snapshot: afterEnter, prior: beforeEnter, nativeBefore };
              openingRefusal = 'changed'; return null;
            }
            if (!openPicker()) {
              if (trigger() !== retryButton) return null;
              const reopened = retryButton !== button && key(retryButton, 'Enter') && await wait(openPicker, 1000);
              if (!stillCurrent()) return null;
              if (!reopened && !openPicker()) {
                // A second Enter on a remounted trigger can change the selected
                // effort without opening a portal, just like the first Enter.
                const afterRetry = await read();
                if (!stillCurrent()) return null;
                const selectedRetry = afterRetry?.choices.find(choice => choice.bucket === afterRetry.currentBucket);
                const retryChanged = selectedAfter && selectedRetry &&
                  (afterEnter.version !== afterRetry.version || selectedAfter.id !== selectedRetry.id ||
                    selectedAfter.effort !== selectedRetry.effort);
                if (retryChanged || nativeBefore !== retryButton.getAttribute('data-selected-reasoning-effort')) {
                  openingDrift = { button: retryButton, snapshot: afterRetry, prior: afterEnter, nativeBefore };
                  openingRefusal = 'changed'; return null;
                }
                // The menu/trigger can change while MAIN was answering the last read.
                if (!openPicker()) {
                  if (trigger() !== retryButton) return null;
                  retryButton.click();
                  if (!await wait(openPicker, 1500)) return null;
                }
              }
            }
          }
        }
        progress('read'); return state();
      },
      async close() {
        try {
        if (!stillCurrent()) return false;
        const panel = picker();
        if (!panel) return true;
        // A late portal after drift is not ours to dismiss. No further input.
        if (openingDrift) return false;
        const dialog = panel.closest('[role="dialog"]'), active = document.activeElement;
        if (!shown(panel) && !shown(dialog)) return true;
        // Escape belongs inside the picker focus trap, not to its outside trigger.
        // Never send Escape once Enter already transitioned the menu to data-state="closed",
        // because ChatGPT's capture-phase Escape handler runs onCancelPower and reverts the choice.
        if (openPicker() && !key(panel.contains(active) || dialog?.contains(active) ? active : panel, 'Escape')) return false;
        const closed = Boolean(await wait(() => !shown(picker()) && (!dialog?.isConnected || !shown(dialog))));
        // Rebind passive selection proof to the closed trigger, not the removed
        // menu node. Reading metadata never reopens or changes the picker.
        if (closed && stillCurrent()) await read();
        return closed && stillCurrent();
        } finally { motion?.remove(); motion = null; }
      },
      async version(version, options = {}) {
        const allowSubmenu = options.allowSubmenu !== false;
        const before = await state(); if (!before) return null;
        const versionRows = () => [...(picker()?.querySelectorAll('[role="menuitemradio"]') || [])].filter(shown);
        const submenuTriggers = () => [...(picker()?.querySelectorAll('[role="menuitem"][aria-haspopup="menu"], [role="menuitem"][aria-expanded]') || [])]
          .filter(node => shown(node) && !node.hasAttribute('data-model-picker-view-toggle') && node.getAttribute('aria-disabled') !== 'true');
        const submenuRows = () => {
          const panel = picker();
          if (!panel) return [];
          const menus = new Set();
          for (const trig of submenuTriggers()) {
            const ctrl = trig.getAttribute('aria-controls');
            if (ctrl) {
              const target = document.getElementById(ctrl);
              if (target && shown(target) && target.getAttribute('data-state') !== 'closed') menus.add(target);
            }
          }
          for (const menu of document.querySelectorAll('[role="menu"]')) {
            if (menu === panel || panel.contains(menu) || menu.closest(OWN_SURFACES)) continue;
            if (shown(menu) && menu.getAttribute('data-state') !== 'closed' && menu.querySelector('[role="menuitemradio"]')) menus.add(menu);
          }
          return [...menus].flatMap(menu => [...menu.querySelectorAll('[role="menuitemradio"]')].filter(shown));
        };
        const allVersionRows = () => [...versionRows(), ...submenuRows()];
        const matchRow = rows => {
          const found = rows.filter(node => pickerVersionNamed(node, label) && node.getAttribute('aria-disabled') !== 'true');
          return found.length === 1 ? found[0] : null;
        };
        if (before.version === version && !allVersionRows().length) return before;
        const label = before.versions.find(v => v.id === version)?.label;
        if (!label) return null;
        // The picker may already show the version list (including a checked row).
        // Select that row to return to its effort view; never assume the slider is open.
        if (!versionRows().length) {
          const toggle = [...picker().querySelectorAll('[role="menuitem"][aria-expanded], [role="menuitem"][data-model-picker-view-toggle]')].filter(shown);
          if (toggle.length !== 1) return null;
          toggle[0].click();
          if (!await wait(() => versionRows().length > 0, 1800)) return null;
        }
        // Check visible top-level version rows first (and already-open submenu if allowed).
        let option = matchRow(versionRows()) || (allowSubmenu ? matchRow(submenuRows()) : null);
        if (!option && !allowSubmenu) {
          // Top-level list is already mounted; version lives in a nested submenu (e.g. "Older models >")
          // or is disabled at top level. Defer cleanly without a 3-second stall.
          return null;
        }
        if (!option && allowSubmenu) {
          for (const subTrigger of submenuTriggers()) {
            if (!stillCurrent() || !openPicker()) return null;
            subTrigger.focus();
            try {
              subTrigger.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true, pointerType: 'mouse' }));
              subTrigger.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
            } catch {}
            subTrigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            subTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true }));
            option = await wait(() => matchRow(submenuRows()), 600);
            if (!option && !submenuRows().length) {
              subTrigger.click();
              option = await wait(() => matchRow(submenuRows()), 900);
            }
            if (option) break;
          }
        }
        if (!option) {
          option = await wait(() => matchRow(allVersionRows()), 400);
        }
        if (!key(option, 'Enter')) return null;
        return state(next => next.version === version && !allVersionRows().length);
      },
      async bucket(bucket) {
        let current = await state();
        const press = direction => {
          const controls = [...(picker()?.querySelectorAll('[role="menuitem"][aria-keyshortcuts]') || [])].filter(node => shown(node) && node.getAttribute('aria-keyshortcuts').includes('ArrowRight'));
          return controls.length === 1 && key(controls[0], direction);
        };
        for (let count = 0; current && count < 48; count++) {
          if (current.currentBucket === bucket) return current;
          // The slider moves through every native lane, also those the reader skipped (#1905).
          const order = current.lanes ?? current.choices.map(c => c.bucket);
          const from = order.indexOf(current.currentBucket), to = order.indexOf(bucket);
          if (from < 0 || to < 0) return null;
          const step = to > from ? 1 : -1, direction = step > 0 ? 'ArrowRight' : 'ArrowLeft';
          let at = from + step;
          if (!press(direction)) return null;
          // On a lane it cannot read the picker reads as nothing: that proves the move, and the
          // next key goes on toward a lane it can read. Nothing is selected on the way.
          while (at !== to && !current.choices.some(c => c.bucket === order[at])) {
            if (!await wait(async () => !await read()) || !press(direction)) return null;
            at += step;
          }
          const version = current.version, expected = order[at];
          current = await state(next => next.version === version && next.currentBucket === expected);
        }
        return null;
      },
      // Live ChatGPT's reasoning slider ([data-reasoning-slider="true"]) defers
      // `ModelPicker.onSelectPower` (`eR(e)`) inside `selectionTiming` (`eJ("slider", ...)`),
      // keeping `an !== null` until both `ModelPicker.selectedPowerSelection` and the trigger's
      // `data-selected-reasoning-effort` catch up (~60-126ms visible, up to ~1s throttled hidden).
      // Pressing Enter before `an === null` skips `rb()` in `onSelectComplete` and unmounts
      // `PowerSlider`, cancelling the deferred commit; Escape runs `onCancelPower` and reverts
      // to `before` (R5 worker-39, D1B & D1C, 2026-11-22). Wait for the deferred commit first,
      // then wait for Enter-driven menu unmount so Escape is never dispatched over the choice.
      async commitSelectedEffort(expectedChoice, expectedVersion) {
        if (!stillCurrent() || !openPicker()) return false;
        const panel = picker(), dialog = panel?.closest('[role="dialog"]');
        const controls = [...(panel?.querySelectorAll('[role="menuitem"][aria-keyshortcuts]') || [])]
          .filter(node => shown(node) && node.getAttribute('aria-keyshortcuts').includes('ArrowRight'));
        if (controls.length !== 1) return false;
        let closesOnEnter = controls[0].getAttribute('data-reasoning-slider') === 'true';
        if (closesOnEnter && expectedChoice) {
          const effortReady = btn => {
            if (btn?.getAttribute('data-composer-navigation-target') !== 'reasoning' ||
                btn.getAttribute('data-clf-picker-route') !== location.pathname) return true;
            const raw = btn.getAttribute('data-selected-reasoning-effort');
            if (raw === null) return true;
            return raw === expectedChoice.effort ||
              (expectedChoice.effort === 'xhigh' && raw === 'max') ||
              (expectedChoice.effort === 'pro' && raw === 'medium');
          };
          const settled = await wait(async () => {
            if (!openPicker()) return false;
            const next = await read();
            const chosen = next?.choices.find(c => c.bucket === next.currentBucket);
            return Boolean(next && next.committed !== false &&
              (!expectedVersion || next.version === expectedVersion) &&
              chosen?.available === true && chosen.id === expectedChoice.id &&
              chosen.effort === expectedChoice.effort && effortReady(trigger()));
          }, 2500, 50);
          if (!settled || !stillCurrent()) return false;
          const currentControls = [...(picker()?.querySelectorAll('[role="menuitem"][aria-keyshortcuts]') || [])]
            .filter(node => shown(node) && node.getAttribute('aria-keyshortcuts').includes('ArrowRight'));
          if (currentControls.length !== 1 || !key(currentControls[0], 'Enter')) return false;
          closesOnEnter = closesOnEnter || currentControls[0].getAttribute('data-reasoning-slider') === 'true';
        } else {
          if (!key(controls[0], 'Enter')) return false;
          closesOnEnter = closesOnEnter || controls[0].getAttribute('data-reasoning-slider') === 'true';
        }
        if (closesOnEnter || !openPicker()) {
          const closed = Boolean(await wait(() => !shown(picker()) && (!dialog?.isConnected || !shown(dialog))));
          if (closed && stillCurrent()) await read();
          return closed && stillCurrent();
        }
        return stillCurrent();
      },
      hasReasoningSlider: () => Boolean(picker()?.querySelector('[data-reasoning-slider="true"]'))
    };
  }
  // The current native picker or closed trigger carries the MAIN-world snapshot.
  // The route stamp prevents a retained composer from lending another chat proof.
  function visibleModelSelection() {
    const node = document.querySelector(PICKER) || modelPickerTrigger();
    if (node?.getAttribute('data-clf-selected-route') !== location.pathname) return null;
    const model = node?.getAttribute('data-clf-selected-model'), reasoningEffort = node?.getAttribute('data-clf-selected-effort');
    return model && /^[a-zA-Z0-9._-]{1,80}$/.test(model) && ['none','minimal','low','medium','high','xhigh','max','ultra','pro'].includes(reasoningEffort)
      ? { model, reasoningEffort } : null;
  }
  /**
   * Whether a borrowed chat can serve account model discovery. A chat still set to a model the
   * account no longer lists (GPT-5.6 Sol after GPT-6, VM 2026-10-08) has no selected version and no
   * effort lanes, so the reader rightly refuses it; discovery elected that tab anyway and timed out
   * with picker_unavailable. The Chat/Work toggle changes the picker first, so it defers to it.
   */
  async function modelPickerReadable() {
    if ([...document.querySelectorAll('[role="radio"][data-tpp-toggle-value]')].some(node => !node.closest(OWN_SURFACES) && node.getClientRects().length > 0)) return true;
    return Boolean(await readPickerState());
  }
  /** Account model discovery belongs to Chat; Work mounts a different picker.
   * The caller owns one idle document and verifies draft/epoch before and after this transition. */
  async function prepareChatModelSurface(stillCurrent = () => true) {
    const radios = () => [...document.querySelectorAll('[role="radio"][data-tpp-toggle-value]')]
      .filter(node => !node.closest(OWN_SURFACES) && node.getClientRects().length > 0);
    const state = () => {
      const nodes = radios(), chat = nodes.filter(node => node.getAttribute('data-tpp-toggle-value') === 'chatgpt'),
        work = nodes.filter(node => node.getAttribute('data-tpp-toggle-value') === 'work');
      return chat.length === 1 && work.length === 1 ? { chat: chat[0], work: work[0] } : null;
    };
    if (!stillCurrent()) return false;
    const before = state();
    // Existing ordinary conversations do not expose the new-chat surface toggle.
    if (!before) return radios().length === 0;
    if (before.chat.getAttribute('aria-checked') === 'true') return true;
    if (before.work.getAttribute('aria-checked') !== 'true' || before.chat.disabled || before.chat.getAttribute('aria-disabled') === 'true') return false;
    return new Promise(resolve => {
      let done = false;
      const finish = value => { if (done) return; done = true; observer.disconnect(); clearTimeout(timer); resolve(value); };
      const check = () => {
        if (!stillCurrent()) return finish(false);
        const next = state();
        if (next?.chat.getAttribute('aria-checked') === 'true' && next.work.getAttribute('aria-checked') === 'false') finish(true);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      const timer = setTimeout(() => finish(false), 5000);
      before.chat.click(); check();
    });
  }
  function collectModelChoices(result, state) {
    for (const choice of state.choices.filter(c => c.available)) {
      const entry = result.get(choice.familyId) || { id: choice.familyId, label: choice.familyLabel, efforts: [], aliases: [] };
      if (!entry.efforts.includes(choice.effort)) entry.efforts.push(choice.effort);
      if (!entry.aliases.includes(choice.id)) entry.aliases.push(choice.id);
      result.set(choice.familyId, entry);
    }
  }
  async function inspectModelSettings(stillCurrent = () => true, failure = () => {}) {
    const ui = modelPickerAccess(stillCurrent), original = await ui.open();
    if (!original) { await ui.close(); failure('picker_unavailable'); return null; }
    const result = new Map();
    let restored = false, closed = false;
    try {
      // One observation per version, not one mutation per effort. Computed choices
      // include account/workspace denials which the raw global preset list does not prove.
      // Pass 1 reads visible top-level versions without stalling on nested submenus ("Older models >");
      // Pass 2 visits deferred submenu versions and tolerates individual disabled/leaving rows.
      const ordered = [original.versions.find(v => v.id === original.version), ...original.versions.filter(v => v.id !== original.version)].filter(Boolean);
      const deferred = [];
      for (const version of ordered) {
        const state = await ui.version(version.id, { allowSubmenu: false });
        if (!state) { deferred.push(version); continue; }
        collectModelChoices(result, state);
      }
      for (const version of deferred) {
        if (!stillCurrent()) break;
        const state = await ui.version(version.id, { allowSubmenu: true });
        if (!state) continue;
        collectModelChoices(result, state);
      }
      if (!result.size) throw new Error('model_unconfirmed');
    } catch { failure('model_unconfirmed'); result.clear(); }
    finally {
      if (stillCurrent() && await ui.version(original.version)) {
        const state = await ui.bucket(original.currentBucket);
        const previous = original.choices.find(c => c.bucket === original.currentBucket);
        const selected = state?.choices.find(c => c.bucket === state.currentBucket);
        restored = selected?.id === previous.id && selected?.effort === previous.effort;
      }
      closed = await ui.close();
    }
    if (!restored) failure('restore_failed');
    if (!closed) failure('picker_close_failed');
    return restored && closed && stillCurrent() && result.size ? [...result.values()] : null;
  }
  /**
   * Why the last model/effort selection was not confirmed, in a few words for the log and the failure
   * text (#2085): a report said "could not be confirmed" for 40 workers and nothing said which step
   * had failed or what the picker offered. Reset by every selection; empty after a success.
   */
  let modelSelectionWhy = '';
  /** The models and efforts the picker offered, from every version read, as one short line (capped). */
  const offeredSummary = choices => safe(() => {
    const byFamily = new Map();
    for (const choice of choices ?? []) {
      if (choice.available === false) continue;
      const key = choice.familyId || choice.id; const efforts = byFamily.get(key) ?? new Set(); if (choice.effort) efforts.add(choice.effort); byFamily.set(key, efforts);
    }
    return [...byFamily].slice(0, 6).map(([key, efforts]) => `${String(key).slice(0, 24)}:${[...efforts].join('/')}`).join(' ').slice(0, 160);
  }, '');
  async function selectModelSettings(model, effort, stillCurrent = () => true, diagnostic) {
    modelSelectionWhy = '';
    const openingUrl = location.href;
    const started = Date.now(), pair = choice => choice ? { model: choice.id, effort: choice.effort } : null;
    const trace = { attempt: 1, phase: 'passive', outcome: 'pending', failure: null, failedPhase: null, failedVersion: null,
      requested: { model: model || null, effort: effort || null }, resolved: null,
      before: null, selected: null, after: null, targetVersion: null, observedVersion: null,
      restore: 'not-needed', closed: null, offered: [], offeredTruncated: false, elapsedMs: 0,
      visibility: document.visibilityState === 'hidden' ? 'hidden' : 'visible' };
    const publish = () => {
      trace.elapsedMs = Math.min(600000, Math.max(0, Date.now() - started));
      // A diagnostic receiver cannot change selection state or turn a report failure into a Send failure.
      if (typeof diagnostic === 'function') try { diagnostic(JSON.parse(JSON.stringify(trace))); } catch {}
    };
    const phase = (value, version = null) => { trace.phase = value; trace.targetVersion = version; publish(); };
    const observe = state => {
      if (!state) return;
      const now = pair(state.choices.find(choice => choice.bucket === state.currentBucket));
      if (now) trace.after = now;
      if (!trace.before && trace.after) trace.before = trace.after;
      trace.observedVersion = state.version;
      for (const choice of state.choices) {
        if (trace.offered.some(prior => prior.model === choice.id && prior.effort === choice.effort && prior.available === choice.available)) continue;
        if (trace.offered.length === 16) { trace.offeredTruncated = true; continue; }
        trace.offered.push({ ...pair(choice), available: choice.available });
      }
    };
    const selectionFailed = (reason, code) => {
      modelSelectionWhy = reason;
      if (trace.failedPhase === null) { trace.failedPhase = trace.phase; trace.failedVersion = trace.targetVersion; trace.failure = !stillCurrent() ? 'owner-lost' : code || 'unknown'; }
      return false;
    };
    // A separately reported native reasoning trigger is additional proof only
    // when MAIN has stamped it as the owner of this route. Legacy pickers have
    // no such control, and do not require one.
    const nativeReasoningOwned = () => {
      const trigger = modelPickerTrigger();
      return trigger?.getAttribute('data-composer-navigation-target') === 'reasoning' &&
        trigger.getAttribute('data-clf-picker-route') === location.pathname;
    };
    const nativeReasoningMatches = (effort, nativeOwned) => !nativeOwned ||
      !['none', 'low', 'medium', 'high'].includes(effort) ||
      (nativeReasoningOwned() && modelPickerTrigger()?.getAttribute('data-selected-reasoning-effort') === effort);
    const confirmAfterClose = async (expected, version, nativeOwned) => {
      if (!stillCurrent()) return selectionFailed('the chat changed meanwhile', 'owner-lost');
      const after = await readPickerState(); observe(after);
      const current = after?.choices.find(choice => choice.bucket === after.currentBucket);
      if (!stillCurrent()) return selectionFailed('the chat changed meanwhile', 'owner-lost');
      // Fiber can retain High after the separate native trigger says Medium or
      // disappears. Preserve the old layout and non-standard effort mappings.
      const nativeMatches = nativeReasoningMatches(current?.effort, nativeOwned);
      return after?.version === version && current?.available === true &&
        current.id === expected.id && current.familyId === expected.familyId &&
        current.effort === expected.effort && nativeMatches ||
        selectionFailed('the model or reasoning effort changed after closing the picker', 'changed');
    };
    // During a desktop New Chat the trigger can settle on precisely the requested
    // pair while opening, without ever mounting a portal. Never toggle it again.
    // Require two stable readings, then fresh native + account proof after close.
    // Return null before close to keep the original open:changed refusal.
    let proofGap = 'scope';
    const markedOpening = () => {
      const url = new URL(openingUrl);
      const [marker, ...duplicates] = url.searchParams.getAll('cos-input');
      return model && effort && url.origin === 'https://chatgpt.com' && url.pathname === '/' &&
        !url.searchParams.has('temporary-chat') && !duplicates.length && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(marker) &&
        url.hash === '#cos-input=' + marker;
    };
    const nativeExact = value => value === effort || (effort === 'xhigh' && value === 'max');
    const warmTarget = (selected, native) => selected?.available && selected.id === model && selected.effort === effort &&
      nativeExact(native) && nativeReasoningOwned() && markedOpening();
    const confirmOpeningChoice = async ({ button, snapshot, prior, nativeBefore }, ui) => {
      if (!markedOpening()) return null;
      const editor = composer(), readNative = () => button.getAttribute('data-selected-reasoning-effort');
      const sameSurface = () => {
        if (!editor || !stillCurrent() || location.href !== openingUrl ||
            document.querySelector(PICKER) || conversationId() || turns().length ||
            editor !== composer() || !composerVisible() || !composerSubmitReady() || hasComposerAttachments() ||
            !button.isConnected || button !== modelPickerTrigger() || !nativeReasoningOwned() ||
            !editor.closest('form')?.contains(button) || button.disabled || button.getAttribute('aria-disabled') === 'true' ||
            button.getAttribute('aria-expanded') === 'true' || button.getAttribute('data-state') === 'open') return false;
        const modes = [...document.querySelectorAll('[role="radio"][data-tpp-toggle-value]')]
          .filter(node => !node.closest(OWN_SURFACES) && node.getClientRects().length > 0);
        if (modes.length && (modes.length !== 2 ||
            !modes.some(node => node.matches('[data-tpp-toggle-value="chatgpt"][aria-checked="true"]')) ||
            !modes.some(node => node.matches('[data-tpp-toggle-value="work"][aria-checked="false"]')))) return false;
        return true;
      };
      const offer = state => {
        if (!state || state.committed === false) return null;
        const exact = state.choices.filter(c => c.id === model && c.effort === effort);
        return exact.length === 1 && exact[0].available ? exact[0] : null;
      };
      proofGap = 'surface';
      if (!sameSurface()) return null;
      proofGap = 'offer';
      const wanted = offer(snapshot);
      if (!wanted) return null;
      // On a cold shell one of the two reads can trail the other. Wait one
      // render only if the lagging half still equals the proven prior lane.
      // A third selection, missing lane or entitlement change is not a lag.
      const nativeReady = nativeExact(readNative()), accountReady = wanted.bucket === snapshot.currentBucket;
      if (!nativeReady || !accountReady) {
        proofGap = nativeReady ? 'account' : 'native';
        const previous = prior?.choices.find(c => c.bucket === prior.currentBucket);
        const oldLane = snapshot.choices.find(c => c.bucket === prior?.currentBucket);
        const priorOffer = offer(prior);
        if (nativeReady === accountReady || prior?.version !== snapshot.version || !previous?.available ||
            previous.id !== model || previous.effort === effort || nativeBefore !== previous.effort ||
            !oldLane?.available || oldLane.id !== previous.id || oldLane.effort !== previous.effort ||
            oldLane.familyId !== previous.familyId || priorOffer?.bucket !== wanted.bucket ||
            priorOffer.familyId !== wanted.familyId ||
            (nativeReady ? snapshot.currentBucket !== previous.bucket : readNative() !== nativeBefore)) return null;
        // The native half may make at most one transition from its prior
        // value. Reject a transient third value even if it flips back.
        let transitioned = nativeReady, unstable = false;
        const track = records => {
          for (const { oldValue } of records) {
            if (oldValue === readNative()) continue;
            if (transitioned || oldValue !== nativeBefore) unstable = true;
            transitioned = true;
          }
        };
        const pending = new MutationObserver(track);
        pending.observe(button, { attributeOldValue: true, attributeFilter: ['data-selected-reasoning-effort'] });
        try {
          await new Promise(resolve => setTimeout(resolve, 150));
          if (unstable || !sameSurface() || !nativeExact(readNative())) return null;
          const refreshed = await readPickerState(); observe(refreshed);
          track(pending.takeRecords());
          const choice = offer(refreshed);
          if (unstable || !transitioned || !choice || choice.bucket !== wanted.bucket || choice.familyId !== wanted.familyId ||
              refreshed.version !== snapshot.version || refreshed.currentBucket !== wanted.bucket) return null;
          snapshot = refreshed;
        } finally { pending.disconnect(); }
      }
      const native = readNative();
      const matches = state => {
        if (!sameSurface() || !nativeExact(native) || readNative() !== native) return null;
        const visible = visibleModelSelection(), exact = offer(state);
        return visible?.model === model && visible.reasoningEffort === effort &&
          exact && exact.bucket === state.currentBucket ? exact : null;
      };
      proofGap = 'corroboration';
      const first = matches(snapshot);
      if (!first) return null;
      proofGap = 'unstable';
      // Reject a transient native change even if it flips back between the two reads.
      let moved = false;
      const changes = new MutationObserver(() => { moved = true; });
      changes.observe(button, { attributes: true, attributeFilter: ['data-selected-reasoning-effort',
        'data-clf-selected-model', 'data-clf-selected-effort', 'data-clf-selected-route', 'data-clf-picker-route',
        'aria-expanded', 'aria-disabled', 'disabled', 'data-state'] });
      try {
        await new Promise(resolve => setTimeout(resolve, 150));
        if (moved || !matches(snapshot)) return null;
        const after = await readPickerState(); observe(after);
        const consistent = state => {
          const current = matches(state);
          return !moved && !changes.takeRecords().length && current && current.bucket === first.bucket &&
            current.familyId === first.familyId && state.version === snapshot.version ? current : null;
        };
        if (!consistent(after)) return null;
        phase('close'); trace.closed = await ui.close();
        // Even with no visible menu, availability or the active account bucket
        // can change across close without mutating the native trigger.
        if (!trace.closed || !consistent(after))
          return selectionFailed('the selection changed during confirmation', 'changed');
        const final = await readPickerState(); observe(final);
        const choice = consistent(final);
        if (!choice) return selectionFailed('the selection changed during confirmation', 'changed');
        trace.resolved = pair(choice); trace.selected = pair(choice); return true;
      } finally { changes.disconnect(); }
    };
    let result = false;
    const choose = async () => {
      if (!model && !effort) return true;
      // The page's own picker state, read without opening anything. A worker tab opens with its model
      // in the address and ChatGPT applies it; opening the picker only to prove that left its closing
      // animation unfinished in a hidden, throttled tab, its focus scope hid the composer, and every
      // worker failed "after model selection" (#1086). The same account-evaluated proof as below.
      if (!document.querySelector(PICKER)) {
        const passive = await readPickerState(); observe(passive);
        const now = passive?.choices.find(choice => choice.bucket === passive.currentBucket);
        if (!document.querySelector(PICKER) && now?.available && (!model || now.id === model || now.familyId === model) && (!effort || now.effort === effort)) {
          if (!nativeReasoningMatches(now.effort, nativeReasoningOwned()))
            return selectionFailed('the visible reasoning control disagrees with the selected level', 'changed');
          trace.resolved = pair(now); trace.selected = pair(now); return stillCurrent();
        }
      }
      phase('open');
      const ui = modelPickerAccess(stillCurrent, observe, phase, warmTarget), original = await ui.open();
      if (!original) {
        const drift = ui.openingDrift();
        if (drift) {
          const confirmed = await confirmOpeningChoice(drift, ui);
          if (confirmed !== null) return confirmed;
        }
        // Keep the existing user-visible failure wording; the structured log
        // distinguishes a guarded selection drift from an unreadable picker.
        // Fixed categories only. No route, model id, account state or DOM content.
        selectionFailed('the picker did not open or could not be read' + (drift ? ' [proof:' + proofGap + ']' : ''),
          ui.openingRefusal() || 'unreadable');
        phase('close'); trace.closed = await ui.close(); return false;
      }
      // Account-evaluated exact selection is already proof; visiting unrelated
      // versions can reset it or fail unnecessarily. Captions and denied choices
      // do not qualify, and native closure still has to succeed.
      const current = original.choices.find(choice => choice.bucket === original.currentBucket);
      if (current?.available && (current.id === model || current.familyId === model) &&
          (!effort || current.effort === effort)) {
        trace.resolved = pair(current); trace.selected = pair(current);
        const nativeOwned = nativeReasoningOwned();
        phase('close'); const closed = trace.closed = await ui.close();
        if (!closed) return selectionFailed('the picker did not close', 'close-failed');
        return confirmAfterClose(current, original.version, nativeOwned);
      }
      // A native control observed before selection must still be corroborated at close,
      // even if provider transitions remove its ownership marker in the meantime.
      let selected = false, closed = false, expectedChoice = null, expectedVersion = null, nativeOwned = nativeReasoningOwned();
      try {
        // Exact provider slug is preferred over family id, which is preferred over display label.
        // Existing saved display slugs may resolve only to an actually observed, available pair;
        // never to an account default.
        const name = normalizeModelLabel(model);
        // Effort only keeps the current model: its efforts, never another model's (CodeRabbit on #1972).
        // An unreadable current model offers nothing, so the request stays unconfirmed.
        const modelRank = choice => !model ? (current?.familyId && choice.familyId === current.familyId ? 2 : 0)
          : choice.id === model ? 3
          : choice.familyId === model ? 2
          : name && normalizeModelLabel(choice.familyLabel) === name ? 1 : 0;
        const versionHintScore = v => {
          if (!model || !v) return 0;
          const vId = normalizeModelLabel(v.id), vLabel = normalizeModelLabel(v.label);
          if (name && (vLabel === name || vId === name || vLabel === `gpt${vId}` && name === vLabel)) return 3;
          const reqVer = name.match(/\d+(?:\.\d+)?/)?.[0];
          const vVer = (vId.match(/\d+(?:\.\d+)?/) || vLabel.match(/\d+(?:\.\d+)?/))?.[0];
          return reqVer && vVer === reqVer ? 1 : 0;
        };
        // Every available choice of the requested model, read across top-level versions first so
        // nested submenus ("Older models >") are only opened when top-level choices do not already
        // satisfy the requested model and effort.
        const offered = [], seen = [];
        const restVersions = original.versions
          .filter(v => v.id !== original.version)
          .sort((a, b) => versionHintScore(b) - versionHintScore(a));
        const orderedVersions = [original.versions.find(v => v.id === original.version), ...restVersions].filter(Boolean);
        const deferredVersions = [];
        const recordVersionChoices = (versionId, state) => {
          for (const choice of state.choices) {
            seen.push(choice);
            const rank = choice.available ? modelRank(choice) : 0;
            if (rank) offered.push({ version: versionId, choice, rank });
          }
        };
        for (const version of orderedVersions) {
          phase('enumerate-version', version.id);
          const state = await ui.version(version.id, { allowSubmenu: false });
          if (!state) {
            if (!stillCurrent() || !document.querySelector(PICKER)) return selectionFailed('a model version could not be read', 'unreadable');
            deferredVersions.push(version);
            continue;
          }
          recordVersionChoices(version.id, state);
        }
        const topLevelSatisfied = offered.some(entry =>
          entry.rank >= (model ? 1 : 2) && (!effort || entry.choice.effort === effort)
        );
        let firstUnreadableVersion = null;
        if (!topLevelSatisfied && deferredVersions.length) {
          for (const version of deferredVersions) {
            phase('enumerate-version', version.id);
            const state = await ui.version(version.id, { allowSubmenu: true });
            if (!state) {
              if (!stillCurrent() || !document.querySelector(PICKER)) return selectionFailed('a model version could not be read', 'unreadable');
              if (firstUnreadableVersion === null) firstUnreadableVersion = version.id;
              continue;
            }
            recordVersionChoices(version.id, state);
          }
        }
        if (!offered.length && firstUnreadableVersion !== null) {
          phase('enumerate-version', firstUnreadableVersion);
          return selectionFailed('a model version could not be read', 'unreadable');
        }
        /*
         * An effort the account no longer offers resolves to the nearest one it does.
         *
         * ChatGPT's newer model picker replaced its effort ladder: measured on 2026-09-26, the thinking
         * models offer `medium`, `high` and `max`, and the step the UI now labels "Sehr hoch" is `max`.
         * `xhigh` is simply gone. A saved `multiAgent.defaultReasoning = xhigh` therefore matched no
         * choice at all, and every worker spawn failed outright with "The requested model or reasoning
         * is unavailable" — worker-11, -12 and -13 in one homelab run, each one work the prime then had
         * to do itself or abandon.
         *
         * Nearest by position in the shared vocabulary, ties upward: the request asked for at least
         * this much reasoning, so the step above honours it better than the step below. Only within the
         * requested model — a missing model still refuses, because picking a different model is not a
         * rounding decision.
         */
        phase('resolve');
        let wantedEffort = effort;
        // Never silently round Instant (`none`) upward to Light (`low`) or Medium (`medium`) when a model lacks `none`.
        if (effort && effort !== 'none' && offered.length && !offered.some(entry => entry.choice.effort === effort)) {
          const ladder = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
          const target = ladder.indexOf(effort);
          // Never silently downgrade an explicit reasoning effort (e.g. xhigh -> high/medium).
          // Only honour upward/equivalent ladder renames such as xhigh -> max.
          const efforts = [...new Set(offered.map(entry => entry.choice.effort))]
            .filter(value => ladder.includes(value) && ladder.indexOf(value) >= target);
          if (target >= 0 && efforts.length) {
            efforts.sort((a, b) => ladder.indexOf(a) - ladder.indexOf(b));
            wantedEffort = efforts[0];
          }
        }
        const candidates = offered.filter(entry => !wantedEffort || entry.choice.effort === wantedEffort);
        // An earlier version's display name cannot shadow a later exact execution id.
        // Captions such as High are effort labels, never model-name aliases. Repeated
        // Latest/version entries may describe the same pair; distinct families may not.
        const rank = Math.max(0, ...candidates.map(candidate => candidate.rank));
        const matches = candidates.filter(candidate => candidate.rank === rank);
        if (!matches.length) return selectionFailed(`${model ? `model ${String(model).slice(0, 30)}` : 'the current model'}${wantedEffort ? ` with ${wantedEffort}` : ''} is not offered; the picker offers ${offeredSummary(seen) || 'nothing readable'}`, 'not-offered');
        if (model && new Set(matches.map(candidate => candidate.choice.familyId)).size !== 1) return selectionFailed('more than one model matches the request', 'ambiguous-model');
        if (model && wantedEffort && new Set(matches.map(candidate => `${candidate.choice.id}\u0000${candidate.choice.effort}`)).size !== 1) return selectionFailed('more than one choice matches the request', 'ambiguous-choice');
        const wanted = matches.find(candidate => candidate.version === original.version && candidate.choice.bucket === original.currentBucket) || matches[0];
        const choice = wanted.choice; trace.resolved = pair(choice);
        phase('select-version', wanted.version);
        const state = await ui.version(wanted.version);
        // Versions can change while traversing the UI. Revalidate before moving its slider.
        if (!state?.choices.some(next => next.bucket === choice.bucket && next.available && next.id === choice.id && next.effort === choice.effort)) return selectionFailed('the picker changed while it was read', 'changed');
        phase('select-effort', wanted.version);
        const after = await ui.bucket(choice.bucket);
        const confirmed = after?.choices.find(c => c.bucket === after.currentBucket);
        trace.selected = pair(confirmed);
        selected = stillCurrent() && confirmed?.available === true && confirmed.id === choice.id && confirmed.effort === choice.effort;
        if (selected) { expectedChoice = choice; expectedVersion = wanted.version; }
        if (selected && (state.currentBucket !== choice.bucket || original.version !== wanted.version ||
            ui.hasReasoningSlider())) {
          // Keep the wire diagnostic in the existing select-effort phase:
          // MAIN's pinned ASAR schema does not recognize a commit-effort phase.
          if (!await ui.commitSelectedEffort(choice, wanted.version)) {
            selected = false;
            selectionFailed('the selected reasoning effort could not be committed', 'mismatch');
          }
        }
        // Preserve a more specific earlier failure (such as a missing unique
        // commit owner); the generic post-selection mismatch must not mask it.
        if (!selected && !modelSelectionWhy) selectionFailed(!stillCurrent() ? 'the chat changed meanwhile'
          : `the picker showed ${confirmed ? `${String(confirmed.id).slice(0, 24)}/${confirmed.effort}` : 'nothing readable'} after choosing ${String(choice.id).slice(0, 24)}/${choice.effort}`, !stillCurrent() ? 'owner-lost' : 'mismatch');
      } finally {
        if (!selected) {
          trace.restore = 'skipped';
          if (stillCurrent()) {
            trace.restore = 'failed'; phase('restore-version', original.version);
            if (await ui.version(original.version)) {
              phase('restore-effort', original.version);
              const restored = await ui.bucket(original.currentBucket);
              const prior = original.choices.find(choice => choice.bucket === original.currentBucket);
              const actual = restored?.choices.find(choice => choice.bucket === restored.currentBucket);
              if (actual?.id === prior?.id && actual?.effort === prior?.effort) trace.restore = 'confirmed';
            }
          }
        }
        if (selected) nativeOwned = nativeOwned || nativeReasoningOwned();
        phase('close'); closed = trace.closed = await ui.close();
      }
      if (selected && !closed) return selectionFailed('the picker did not close', 'close-failed');
      return selected && closed && confirmAfterClose(expectedChoice, expectedVersion, nativeOwned);
    };
    try { result = await choose(); return result; }
    finally {
      if (!result && !modelSelectionWhy) selectionFailed(!stillCurrent() ? 'the chat changed meanwhile' : 'the selection was not confirmed', !stillCurrent() ? 'owner-lost' : 'unknown');
      trace.outcome = result ? 'confirmed' : 'failed';
      publish();
    }
  }

  /**
   * Whether ChatGPT's sidebar lists this Project (#1759): true or false only when its Projects
   * section is open, the section that holds the New project control. Every Project has a row there,
   * collapsed or not, naming its id (measured 2026-10-23). A closed sidebar or a collapsed section
   * lists nothing and proves nothing, so the answer is then null.
   */
  function sidebarListsProject(id) {
    return safe(() => {
      const wanted = String(id || '').toLowerCase();
      const sections = [...document.querySelectorAll('[data-app-action-sidebar-section]')]
        .filter(section => section.querySelector('[data-app-action-sidebar-project-create]'));
      if (sections.length !== 1 || sections[0].getAttribute('data-app-action-sidebar-section-collapsed') !== 'false') return null;
      return [...sections[0].querySelectorAll('[data-app-action-sidebar-project-id]')]
        .some(row => row.getAttribute('data-app-action-sidebar-project-id').toLowerCase() === wanted);
    }, null);
  }

  function projectHomeId(pathname = location.pathname) {
    return /^\/g\/(g-p-[0-9a-f]{32})(?:-[^/]+)?\/project\/?$/i.exec(pathname)?.[1]?.toLowerCase() || null;
  }

  /**
   * How long the source chat may take to finish loading before the one native click. A large
   * Project chat is exactly the one Compact & Resume moves, and it hydrates slowly: #212 measured
   * handoffs failing at ~600k tokens with "could not open the source Project", and the published
   * reproduction fails when the source is ready at 13 s against the old shared 12 s budget.
   * User input still cancels at once; only the native transition keeps the short deadline.
   */
  const PROJECT_SOURCE_READY_MS = 60_000;
  const PROJECT_TRANSITION_MS = 12_000;
  /** Clicks again after ChatGPT's own route rewrite drops the first one; two rewrites are seen. */
  const PROJECT_RECLICKS = 2;

  /**
   * Enter a Project through its source chat's native link. Cold /project loads can error.
   * The failure callback reports only which existing fail-closed boundary ended the attempt; it
   * does not change navigation, retry, ownership or Send behavior.
   */
  async function enterProject(entry, stillCurrent = () => true, failure = () => {}) {
    const reportFailure = reason => { try { failure(reason); } catch {} };
    if (!entry || !/^g-p-[0-9a-f]{32}$/.test(entry.id) || conversationId() !== entry.sourceConversationId) {
      reportFailure('invalid-entry');
      return false;
    }
    // The exact same-origin Project-home target is the native entry. ChatGPT has moved this
    // control across several shells: its folder icon lost a test id in early October, then the
    // link itself moved outside both <header> and [role="banner"]. Do not bind navigation to
    // either wrapper. Instead reject quoted/transcript links and hidden kept pages, then require
    // one visible provider link to this exact Project. Ambiguity still fails closed.
    const projectLinks = () => [...document.querySelectorAll('a[href]')].filter(link =>
      !link.closest(`${OWN_SURFACES}, ${TURN}`) && composerCssVisible(link) &&
      new URL(link.href, location.href).origin === location.origin &&
      projectHomeId(new URL(link.href, location.href).pathname) === entry.id);
    return new Promise(resolve => {
      let clicked = false, done = false, lastObservation = 'source-not-ready', residueClears = 0, sourceResidueClears = 0;
      // Where the source chat was when the link was clicked, and how many times its own route
      // rewrite has since taken that click away.
      let clickedPath = '', reclicks = 0;
      const interrupt = event => { if (event.isTrusted) finish(false, 'user-interrupted'); };
      const finish = (result, reason = 'unknown') => {
        if (done) return;
        done = true; observer.disconnect(); clearTimeout(timer); clearInterval(routeWatch);
        document.removeEventListener('pointerdown', interrupt, true);
        document.removeEventListener('keydown', interrupt, true);
        if (!result) reportFailure(reason);
        resolve(result);
      };
      const check = () => {
        if (done) return;
        if (!stillCurrent()) return finish(false, 'current-lost');
        // Since October 2026 ChatGPT keeps the same editor element from the chat to the Project
        // home, so a new editor is no evidence. The Project route with the source's turns gone and
        // an empty, writable editor is; the caller still refuses to send while a chat id remains.
        // Turns of the earlier pages ChatGPT keeps mounted, undisplayed, are not on this page.
        if (clicked && projectHomeId() === entry.id) {
          if (!composer()?.isConnected || !composerSubmitReady()) {
            // An earlier brief of the app's own that ChatGPT kept in this Project home (#2068).
            // ChatGPT can restore the draft after it was emptied, so this may happen again, a few times only.
            if (residueClears < 3 && clearResumeResidue()) { residueClears++; return check(); }
            lastObservation = `composer-not-ready:draft=${draftEvidence()}:clears=${residueClears}:chips=${mentionChipCount()}`;
            return;
          }
          if (turns().some(turn => !onKeptPage(turn.node))) {
            lastObservation = 'source-turns-remain';
            return;
          }
          return finish(true);
        }
        if (conversationId() !== entry.sourceConversationId) {
          if (projectHomeId() !== entry.id) finish(false, clicked ? 'wrong-route-after-click' : 'wrong-route-before-click');
          return;
        }
        if (clicked) {
          // A replacement tab opens the source at /c/<id>, and ChatGPT then rewrites that route
          // twice (/g/<project>/c/<id>, then the same with the Project's name). A click that lands
          // between the two is taken by the router and then dropped by its own second rewrite: the
          // tab stays on the source chat and the entry timed out (measured 2026-10-10, 8 of 14
          // Compact & resume attempts in a Project). The source route changing under the click is
          // that drop, so the same single link is clicked again.
          if (location.pathname !== clickedPath && reclicks < PROJECT_RECLICKS) {
            const links = projectLinks();
            if (links.length === 1) {
              reclicks++;
              clickedPath = location.pathname;
              lastObservation = 'source-route-rewritten';
              links[0].click();
              return check();
            }
          }
          lastObservation = 'source-route';
          return;
        }
        // The native Project chrome can arrive before the source chat finishes loading. Its link
        // alone is not readiness: an early click can be swallowed during hydration.
        // Preserve the source draft/generation and spend our one click only once its
        // actual editor is mounted and ready.
        const source = composer();
        if (!source?.isConnected || !composerSubmitReady() || hasComposerAttachments()) {
          // The source chat's composer can hold the app's own text that ChatGPT put back as a draft (the handoff
          // request it just sent): emptied like the Project home's, never a person's.
          if (source?.isConnected && sourceResidueClears < 3 && clearResumeResidue()) { sourceResidueClears++; return check(); }
          lastObservation = `source-not-ready:draft=${draftEvidence()}:clears=${sourceResidueClears}:chips=${mentionChipCount()}`;
          return;
        }
        const links = projectLinks();
        if (links.length !== 1) {
          lastObservation = 'candidate-count-' + links.length;
          return;
        }
        clicked = true;
        clickedPath = location.pathname;
        lastObservation = 'source-route';
        // Loading the source and following its link are separate page transitions.
        // Reuse the same deadline timer; source loading must not consume the budget
        // for observing the replacement editor after the one permitted click.
        clearTimeout(timer);
        timer = setTimeout(
          () => finish(false, 'transition-timeout:last=' + lastObservation),
          PROJECT_TRANSITION_MS
        );
        links[0].click();
        check();
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      // A route rewrite through history.replaceState changes no DOM by itself.
      const routeWatch = setInterval(check, 250);
      let timer = setTimeout(
        () => finish(false, 'source-ready-timeout:last=' + lastObservation),
        PROJECT_SOURCE_READY_MS
      );
      document.addEventListener('pointerdown', interrupt, true);
      document.addEventListener('keydown', interrupt, true);
      check();
    });
  }

  /**
   * ChatGPT's native Project creation control, independent of the account's language.
   * The Projects index now owns Create (2026-10-19). Older layouts put the action in the sidebar.
   * Only an unambiguous visible control in the matching surface is eligible.
   */
  function projectCreateControl() {
    return safe(() => {
      const selector = location.pathname === '/projects' && document.querySelector('#projects-index-search')
        ? '[data-chatgpt-project-conversation-drop-target] > button[type="button"][data-color="primary"][data-variant="solid"]'
        : 'button[data-app-action-sidebar-project-create]';
      const shown = [...document.querySelectorAll(selector)]
        .filter(node => !node.closest(`${OWN_SURFACES},[hidden],[aria-hidden="true"],[inert]`) && node.getClientRects().length > 0 && !node.disabled);
      return shown.length === 1 ? shown[0] : null;
    }, null);
  }

  /**
   * Opens ChatGPT's collapsed sidebar once so its New project control can show. A narrow window
   * unmounts the sidebar, and the control lives only there.
   */
  function revealSidebar() {
    return safe(() => {
      const toggles = [...document.querySelectorAll('button[data-testid="open-sidebar-button"][aria-expanded="false"]')]
        .filter(node => !node.closest(`${OWN_SURFACES},[hidden],[aria-hidden="true"],[inert]`) && node.getClientRects().length > 0 && !node.disabled);
      if (toggles.length !== 1) return false;
      toggles[0].click();
      return true;
    }, false);
  }

  /** Every Project the page links to right now, by id: the account's Projects ChatGPT lists. */
  function projectIdsShown() {
    return safe(() => [...new Set([...document.querySelectorAll('a[href]')]
      .map(link => projectHomeId(new URL(link.href, location.href).pathname)).filter(Boolean))], []);
  }

  /**
   * The Projects ChatGPT's sidebar lists right now, in its order (#1756). Each Project row carries
   * its id and label as attributes, collapsed or not (measured 2026-10-21:
   * `data-app-action-sidebar-project-id`, `-label`); an expanded one also links to its home, which
   * older pages only have. A collapsed sidebar lists none, which says nothing about the account.
   */
  function projectsShown() {
    return safe(() => {
      const out = [];
      const add = (rawId, rawName) => {
        const id = String(rawId || '').toLowerCase();
        const name = String(rawName || '').split('\n').map(part => part.trim()).find(Boolean) || '';
        if (/^g-p-[0-9a-f]{32}$/.test(id) && name && !out.some(project => project.id === id) && out.length < 200) out.push({ id, name: name.slice(0, 200) });
      };
      for (const row of document.querySelectorAll('[data-app-action-sidebar-project-id]')) {
        add(row.getAttribute('data-app-action-sidebar-project-id'), row.getAttribute('data-app-action-sidebar-project-label'));
      }
      for (const link of document.querySelectorAll('nav a[href], aside a[href]')) {
        add(projectHomeId(new URL(link.href, location.href).pathname), link.innerText || link.textContent);
      }
      return out;
    }, []);
  }

  /**
   * ChatGPT's own announcements over a page. On 2026-10-30 one ("Premium seats just got better")
   * covered a new chat: Compact & Resume found no message box and gave up, and a worker could not
   * choose its model. Closed here: a modal dialog this extension did not open, that is not the
   * access-limit notice `errors()` reads, and that has nothing to type into, so a Settings dialog,
   * a form or the model picker is never touched. Closed only by Escape, the way a person dismisses
   * it: no button in it is pressed, so nothing is chosen. Returns the headings it closed.
   */
  async function dismissAnnouncements(stillCurrent = () => true, waitMs = 1500) {
    const notices = new Set(errors().map(error => error.node));
    const open = () => safe(() => [...document.querySelectorAll('[role="dialog"]')].filter(node =>
      !node.closest(OWN_SURFACES) && !node.closest('[hidden],[inert],[aria-hidden="true"]') && node.getClientRects().length > 0 &&
      node.getAttribute('data-state') !== 'closed' && !notices.has(node) &&
      !node.querySelector('[data-testid="composer-intelligence-picker-content"]') &&
      !node.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea, select, ' +
        '[contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"], [role="searchbox"]')), []);
    const closed = [];
    for (const dialog of open()) {
      if (!stillCurrent()) break;
      const heading = ((dialog.querySelector('h1,h2,h3,[role="heading"]')?.textContent || dialog.getAttribute('aria-label') || '')
        .replace(/\s+/g, ' ').trim()).slice(0, 80);
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      const until = Date.now() + waitMs;
      while (dialog.isConnected && dialog.getClientRects().length > 0 && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!dialog.isConnected || dialog.getClientRects().length === 0) closed.push(heading);
    }
    return closed;
  }

  /** ChatGPT's open "Create project" dialog: its name field and its one submit button. */
  function projectCreateForm() {
    return safe(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')]
        .filter(node => node.querySelector('input#chatgpt-project-name') && node.getClientRects().length > 0);
      if (dialogs.length !== 1) return null;
      const input = dialogs[0].querySelector('input#chatgpt-project-name');
      const submits = [...dialogs[0].querySelectorAll('button[type="submit"]')];
      return input && submits.length === 1 ? { dialog: dialogs[0], input, submit: submits[0] } : null;
    }, null);
  }

  /** Types a Project name the way React sees a person typing it. */
  function fillProjectName(input, name) {
    return safe(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!setter) return false;
      input.focus();
      setter.call(input, name);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input.value === name;
    }, false);
  }

  async function newChatControl(stillCurrent = () => true) {
    const shown = node => node && !node.closest(OWN_SURFACES) && !node.closest('[hidden],[aria-hidden="true"],[inert]') && node.getClientRects().length > 0;
    const link = (root = document) => [...root.querySelectorAll('a[data-testid="create-new-chat-button"][data-sidebar-item="true"][href="/"]')].find(shown) || null;
    if (!stillCurrent()) return null;
    if (link()) return link();
    // Compact ChatGPT unmounts navigation when its sidebar is closed. Reveal the
    // actual native control before concluding that this document cannot be reused.
    const toggles = [...document.querySelectorAll('button[data-testid="open-sidebar-button"][aria-expanded="false"][aria-controls]')].filter(shown);
    if (toggles.length !== 1 || toggles[0].disabled) return null;
    const toggle = toggles[0], sidebarId = toggle.getAttribute('aria-controls');
    return new Promise(resolve => {
      let done = false;
      const finish = value => { if (done) return; done = true; observer.disconnect(); clearTimeout(timer); resolve(value); };
      const check = () => {
        if (!stillCurrent()) return finish(null);
        const sidebar = document.getElementById(sidebarId), control = sidebar && link(sidebar);
        if (toggle.getAttribute('aria-expanded') === 'true' && control) finish(control);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      const timer = setTimeout(() => finish(null), 3000);
      toggle.click(); check();
    });
  }
  return {
    TURN_SELECTOR: TURN,
    AUTHORED_SELECTOR: '[data-message-author-role="assistant"], .markdown, [data-content-search-unit-key], [data-markdown-text-style="assistant-message"]',
    turnIdOf,
    messageIdOf,
    composerAuthoredText,
    /** The composer's prompt text, without nodes ChatGPT injects for presentation (#1792). */
    composerText: (box = composer()) => editorText(box),
    composerLines: (box = composer()) => editorLines(box),
    pageChecks,
    userPromptText,
    userMessageReaction,
    presentUserPrompts,
    composerVisible,
    conversationLoadFailure,
    prepareChatModelSurface,
    modelPickerReadable,
    newChatControl,
    branchInNewChat,
    openQuestionEdit,
    projectCreateControl,
    projectCreateForm,
    revealSidebar,
    projectIdsShown,
    projectsShown,
    fillProjectName,
    projectHomeId,
    sidebarListsProject,
    enterProject,
    visibleModelSelection,
    inspectModelSettings,
    uploadImages,
    captureComposerDraft,
    hasComposerAttachments,
    composerAttachmentNames,
    pluginRefreshView,
    setConnectorNames,
    setConnectorApps,
    connectorApps,
    connectorNames,
    pluginInstalledButtons,
    pluginManagementIdle,
    selectModelSettings,
    modelSelectionFailure: () => modelSelectionWhy,
    temporaryChatReady: () => safe(() => {
      // The page's own state, where a mounted turn has published it. The glyph below is the only
      // evidence an empty document has, and a layout that stops drawing it stops proving the
      // mode at all; React holds the answer either way. The stamp carries the pathname it was
      // made on, so one left behind by another route cannot answer for this one.
      if ([...document.querySelectorAll('[data-turn-key][data-clf-temporary-chat]')]
        .some(node => node.matches?.(SHELL_TURN) && node.getAttribute('data-clf-temporary-chat') === location.pathname)) return true;
      // An empty document: the header toggle's own state, stamped by fiber.js on each scan.
      if (document.documentElement.getAttribute('data-clf-temporary-page') === location.pathname) return true;
      return [...document.querySelectorAll('button')].some(button => {
        if (button.closest(`${OWN_SURFACES}, [data-message-author-role], [data-testid^="conversation-turn-"]`) || !button.getClientRects().length) return false;
        // The current toolbar stopped using the checked sprite. The same 20x20 icon is three
        // paths while Temporary Chat is off and gains this exact fourth path when it is on.
        // React state above remains primary; this is a measured rendered fallback only.
        const paths = [...button.querySelectorAll('svg path')];
        if (paths.length === 4 && /^\s*M16\.8525 7\.06128/.test(paths[0].getAttribute('d') || '') &&
            /^\s*M9\.99902 2\.25171/.test(paths[3].getAttribute('d') || '')) return true;
        // The provider renders both icons at once. Only the visible checked glyph proves
        // the mode; translated labels and the requested URL are not activation receipts.
        return [...button.querySelectorAll('svg use')].some(use => {
          if (spriteName(use) !== 'chat-temp-checked') return false;
          for (let node = use; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (node.hidden || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
          }
          return true;
        });
      });
    }, false),
    confirmTemporaryChatIntroduction: () => safe(() => {
      const tempParam = (() => {
        try { return new URLSearchParams(location.search).get('temporary-chat') === 'true'; }
        catch { return false; }
      })();
      const tempHeadingRe = /^(?:Temporary chat|Trò chuyện tạm thời|Cuộc trò chuyện tạm thời)$/i;
      const tempCopyRe = /(?:Not in history|won['’]t appear in history|not used to train|trò chuyện tạm thời|không xuất hiện trong lịch sử|không lưu trong lịch sử|không được lưu vào lịch sử|không sử dụng để huấn luyện)/i;
      const acceptButtonRe = /^(?:Continue|Got it|OK|Okay|Start|Tiếp tục|Đã hiểu|Đồng ý|Bắt đầu)$/i;
      const closeButtonRe = /^(?:Close|Cancel|Dismiss|Not now|Back|Đóng|Hủy|Hủy bỏ|Quay lại)$/i;
      const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(node =>
        !node.closest?.(OWN_SURFACES) && !node.closest?.('[hidden], [inert], [aria-hidden="true"]'));
      const dialog = dialogs.find(node => {
        const headings = [...node.querySelectorAll('h1, h2, h3, [role="heading"]')];
        const hasHeading = headings.some(heading => tempHeadingRe.test(text(heading, 120)));
        const hasCopy = tempCopyRe.test(text(node, 2000));
        return (hasHeading && (hasCopy || tempParam)) || (tempParam && hasCopy);
      });
      if (!dialog) return;
      const buttons = [...dialog.querySelectorAll('button')].filter(btn =>
        !btn.disabled && btn.getAttribute?.('aria-disabled') !== 'true');
      const explicit = buttons.find(btn => acceptButtonRe.test(text(btn, 100)));
      if (explicit) { explicit.click(); return; }
      if (!tempParam) return;
      const primary = buttons.find(btn =>
        btn.matches?.('.btn-primary, [data-testid*="confirm"], [data-testid*="continue"]') &&
        !closeButtonRe.test(text(btn, 100)));
      if (primary) { primary.click(); return; }
      const nonClose = buttons.filter(btn => {
        const label = text(btn, 100);
        const aria = String(btn.getAttribute?.('aria-label') || '').trim();
        return label.length >= 2 && !closeButtonRe.test(label) && !closeButtonRe.test(aria);
      });
      if (nonClose.length === 1) nonClose[0].click();
    }, undefined),
    conversationId,
    conversationFromPath,
    isNewChatPage: () => !conversationId() && location.pathname === '/',
    conversationTitle,
    turns,
    lastTurnNode,
    presentationTurns,
    messages,
    firstQuestionPending,
    messagesIn,
    completedWorkerAnswer,
    sectionSignature,
    generating,
    approvalWaiting,
    approvalCard,
    answerApprovalCard,
    stopButton,
    stopGeneration,
    sendButton,
    progressLine,
    progressItems,
    interrupted,
    markProgress,
    toolBlocks,
    activityItems,
    isConnectorBlock,
    markLocalBlock,
    hasConnectorRow,
    connectorRows,
    fiberRef,
    activitySummaryRows,
    thoughtActivityRows,
    toolLabel,
    errors,
    dismissAnnouncements,
    accessNoticeSince,
    composer,
    composerSubmitReady,
    clearRevivalResidue,
    clearResumeResidue,
    composerWritable,
    composerBox,
    pageTheme,
    composerActions,
    composerStack,
    firstUserMessage,
    hideProgress,
    hideActivity,
    activityFold,
    collapsedActivityFold,
    canHideActivity,
    replaceActivity,
    insertPrompt,
    clearPromptExact,
    send,
    domEpoch: currentDomEpoch,
    dispose
  };
})();
