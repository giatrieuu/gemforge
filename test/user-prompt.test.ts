import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { authoredUserMessageText, isInternalMcpResultMessage, isInternalMcpResultPrompt, prependUserPrompt, userPromptText } from '../src/shared/user-prompt.js';

it('wraps a valid literal frame losslessly and keeps bootstrap-shaped authored documentation in all readers', () => {
  const literal = '[[COS_CONTEXT:3]]\nABC\n[[/COS_CONTEXT]]\n\nEND_LITERAL';
  expect(authoredUserMessageText({ message: { text: literal } })).toBe(literal);
  expect(authoredUserMessageText({ inputId: 'person', authoredText: literal, message: { text: literal } })).toBe(literal);
  expect(userPromptText(prependUserPrompt(literal, 'App context'))).toBe(literal);
  const authored = 'Quote:\n## Local CoS MCP tools (cos-mcp v1)\nUse only the listed local tools when useful.\nAvailable tools (JSON): []\nEND_USER_SENTINEL';
  const sent = prependUserPrompt(authored, 'App context');
  expect(userPromptText(sent)).toBe(authored);
  for (const url of ['https://chatgpt.com/', 'https://gemini.google.com/app/909294b2a4ae2c7d']) {
    const page = new JSDOM('', { url, runScripts: 'outside-only' });
    try {
      page.window.eval(readFileSync('extension/chatgpt-dom.js', 'utf8'));
      expect((page.window as any).CLF_DOM.userPromptText(sent)).toBe(authored);
      expect((page.window as any).CLF_DOM.userPromptText(prependUserPrompt(literal, 'App context'))).toBe(literal);
    } finally { page.window.close(); }
  }
});

it('requires the exact app-issued source for collapsed frames and recognizes 49 result forms without inferring provenance', () => {
  const authored = 'Kiểm tra 🐢 và giữ nguyên [[/COS_CONTEXT]] trong lời tôi.';
  const sent = prependUserPrompt(authored, '# Gemini Prime\nRules\nEnd');
  for (const flattened of [sent.replace(/\n/g, ''), sent.replace(/\n/g, ' ')]) {
    expect(userPromptText(flattened)).toBeNull();
    expect(userPromptText(flattened, sent)).toBe(authored);
    expect(userPromptText(flattened + 'tampered', sent)).toBeNull();
  }
  const literal = '[[COS_CONTEXT:600000]]literal user wording[[/COS_CONTEXT]]keep the suffix';
  expect(userPromptText(literal)).toBeNull();
  expect(userPromptText(literal, literal)).toBeNull();
  expect(isInternalMcpResultPrompt('```cos-mcp-result{"callId":"a","ok":true}``` explain this')).toBe(false);
  expect(isInternalMcpResultPrompt('```cos-mcp-result{"callId":"a","ok":"true"}```')).toBe(false);
  for (let index = 0; index < 49; index++) {
    const raw = '```cos-mcp-result\n' + JSON.stringify({ callId: `fixture-${index}`, ok: true, result: 'tool output' }) + '\n```';
    const text = index < 9 ? raw : raw.replace(/\n/g, '') + '[truncated]';
    expect(isInternalMcpResultPrompt(text)).toBe(true);
    const row = { kind: 'user_message', message: { text } };
    expect(isInternalMcpResultMessage(row)).toBe(false);
    expect(isInternalMcpResultMessage({ ...row, mcpResult: true })).toBe(true);
    expect(isInternalMcpResultMessage({ ...row, mcpResult: true, inputId: 'person-input' })).toBe(false);
  }
});

it('keeps the shared, ChatGPT and Gemini readers in agreement on exact, collapsed and damaged frames', () => {
  const pages = ['https://chatgpt.com/', 'https://gemini.google.com/app/909294b2a4ae2c7d']
    .map(url => new JSDOM('', { url, runScripts: 'outside-only' }));
  try {
    const readers = [userPromptText, ...pages.map(page => {
      page.window.eval(readFileSync('extension/chatgpt-dom.js', 'utf8'));
      return (page.window as any).CLF_DOM.userPromptText as typeof userPromptText;
    })];
    const authored = '  Tiếng Việt 🐢\n[[/COS_CONTEXT]]\nKeep literal.';
    const sent = prependUserPrompt(authored, '# Rules\nKeep bytes.');
    for (const read of readers) {
      expect(read(sent)).toBe(authored);
      for (const collapsed of [sent.replace(/\n/g, ''), sent.replace(/\n+/g, ' ')]) {
        expect(read(collapsed)).toBeNull();
        expect(read(collapsed, sent)).toBe(authored);
        expect(read(collapsed + 'changed', sent)).toBeNull();
      }
      expect(read('[[COS_CONTEXT:9]]\nshort\n[[/COS_CONTEXT]]\n\nkeep user request')).toBeNull();
      expect(read('[[COS_CONTEXT:600000]]literal user wording[[/COS_CONTEXT]]keep the suffix')).toBeNull();
    }
  } finally { pages.forEach(page => page.window.close()); }
});

it('preserves the entire Unicode prompt and literal boundary-like user text across both readers', () => {
  const page = new JSDOM('', { runScripts: 'outside-only' });
  try {
    page.window.eval(readFileSync('extension/chatgpt-dom.js', 'utf8'));
    const api = (page.window as unknown as { CLF_DOM: typeof import('../src/shared/user-prompt.js') }).CLF_DOM;
    const instructions = 'First\n\n' + 'ä 🐱 [[/COS_CONTEXT]]\n'.repeat(3000) + 'Last';
    const authored = 'My request\n[[/COS_CONTEXT]]\n\nKeep this literally.';
    const sent = prependUserPrompt(authored, instructions);
    expect(sent).toContain(instructions);
    expect(userPromptText(sent)).toBe(authored);
    expect(api.userPromptText(sent)).toBe(authored);
    expect(api.userPromptText(sent.replace(/\n/g, '\r\n'))).toBe(authored);
    expect(prependUserPrompt('User\r\nrequest', 'Full\r\nprompt')).toBe(prependUserPrompt('User\nrequest', 'Full\nprompt'));
    expect(userPromptText(prependUserPrompt(sent, instructions))).toBe(sent);
    expect(userPromptText(prependUserPrompt(sent, 'Updated'))).toBe(sent);
    for (const mode of ['HANDOFF', 'RESUME']) {
      const task = `[[CLF-${mode}:token_0123456789abcdef]]\n\n${authored}`;
      const framed = prependUserPrompt(task, instructions);
      expect(framed.startsWith(`[[CLF-${mode}:`)).toBe(true);
      expect(userPromptText(framed)).toBe(task);
      expect(api.userPromptText(framed)).toBe(task);
      expect(userPromptText(prependUserPrompt(framed, instructions))).toBe(framed);
    }
    for (const text of [authored, sent.slice(0, 80), sent.replace('COS_CONTEXT:', 'COS_CONTEXT:9')]) {
      expect(userPromptText(text)).toBeNull();
      expect(api.userPromptText(text)).toBeNull();
    }
  } finally { page.window.close(); }
});

it('hides only the framed prefix while preserving native message bytes and controls through repaint', () => {
  const page = new JSDOM('<section data-testid="conversation-turn-0"><div data-message-id="user-1" data-message-author-role="user"><div class="whitespace-pre-wrap"></div><button>Copy</button></div></section>', { runScripts: 'outside-only' });
  try {
    page.window.eval(readFileSync('extension/chatgpt-dom.js', 'utf8'));
    const api = (page.window as any).CLF_DOM;
    const raw = page.window.document.querySelector('.whitespace-pre-wrap')!;
    const copy = page.window.document.querySelector('button');
    const sent = prependUserPrompt('Visible request\nSecond line', 'Full hidden guidance');
    raw.textContent = sent;
    api.presentUserPrompts(); api.presentUserPrompts();
    expect(raw.hasAttribute('data-clf-prompt-hidden')).toBe(true);
    expect(raw.textContent).toBe(sent);
    expect(page.window.document.querySelectorAll('[data-clf-user-text]')).toHaveLength(1);
    expect(page.window.document.querySelector('[data-clf-user-text]')?.textContent).toBe('Visible request\nSecond line');
    expect(page.window.document.querySelector('button')).toBe(copy);
    expect(api.messages()[0].text).toBe(sent);
    raw.textContent = 'Edited plain request';
    api.presentUserPrompts();
    expect(raw.hasAttribute('data-clf-prompt-hidden')).toBe(false);
    expect(page.window.document.querySelector('[data-clf-user-text]')).toBeNull();
  } finally { page.window.close(); }
});

it('presents the live native Markdown user renderer without changing its text or recording the display copy', () => {
  const page = new JSDOM('<section data-testid="conversation-turn-0"><div data-message-id="user-1" data-message-author-role="user"><div data-testid="collapsible-user-message-content"><div class="markdown"></div></div><button>Copy</button></div></section>', { runScripts: 'outside-only' });
  try {
    page.window.eval(readFileSync('extension/chatgpt-dom.js', 'utf8'));
    const api = (page.window as any).CLF_DOM;
    const raw = page.window.document.querySelector('.markdown')!;
    // The observed renderer wraps paragraphs in p and converts newlines to br.
    // It also consumes trailing Markdown spaces, invalidating wire lengths.
    const sent = prependUserPrompt('Visible request\nSecond line', 'Full guidance.  \n\nLast sentence.');
    for (const paragraph of sent.replace('guidance.  ', 'guidance.').split('\n\n')) {
      const p = page.window.document.createElement('p');
      for (const [index, line] of paragraph.split('\n').entries()) {
        if (index) p.append(page.window.document.createElement('br'));
        p.append(line);
      }
      raw.append(p);
    }
    const before = raw.innerHTML;
    const recorded = api.messages()[0].text;
    // Display HTML cannot establish a transport boundary. The exact native
    // message source also preserves literal marker-like authored text.
    api.presentUserPrompts();
    expect(raw.hasAttribute('data-clf-prompt-hidden')).toBe(false);
    const source = (message: { id: string }) => message.id === 'user-1' ? sent : null;
    api.presentUserPrompts(source); api.presentUserPrompts(source);
    expect(raw.hasAttribute('data-clf-prompt-hidden')).toBe(true);
    expect(raw.innerHTML).toBe(before);
    expect(page.window.document.querySelectorAll('[data-clf-user-text]')).toHaveLength(1);
    expect(page.window.document.querySelector('[data-clf-user-text]')?.textContent).toBe('Visible request\nSecond line');
    expect(api.messages()[0].text).toBe(recorded);
    raw.textContent = 'Edited plain request';
    api.presentUserPrompts();
    expect(raw.hasAttribute('data-clf-prompt-hidden')).toBe(false);
    expect(page.window.document.querySelector('[data-clf-user-text]')).toBeNull();
  } finally { page.window.close(); }
});

it('hides a provider-prefixed blank paragraph using exact source, retaining strict frames and authored whitespace', () => {
  const page = new JSDOM('<section data-testid="conversation-turn-0"><div data-message-id="user-1" data-message-author-role="user"><div class="whitespace-pre-wrap"></div><button>Copy</button></div></section>', { runScripts: 'outside-only' });
  try {
    page.window.eval(readFileSync('extension/chatgpt-dom.js', 'utf8'));
    const api = (page.window as any).CLF_DOM;
    const raw = page.window.document.querySelector('.whitespace-pre-wrap')!;
    const copy = page.window.document.querySelector('button');
    const authored = '  My request\n\n[[/COS_CONTEXT]]\n\nKeep this literal.  ';
    const framed = prependUserPrompt(authored, 'System guidance.  \n\n# AGENTS.md\nProject instructions.');
    // Live ChatGPT: the source acquires a leading newline; rendered text also
    // loses trailing spaces within instructions, so DOM lengths cannot be used.
    let source = '\n' + framed;
    raw.textContent = source.replace('guidance.  ', 'guidance.');
    const native = raw.innerHTML;
    const recorded = api.messages()[0].text;
    api.presentUserPrompts(() => source); api.presentUserPrompts(() => source);
    expect(raw.hasAttribute('data-clf-prompt-hidden')).toBe(true);
    expect(page.window.document.querySelectorAll('[data-clf-user-text]')).toHaveLength(1);
    expect(page.window.document.querySelector('[data-clf-user-text]')?.textContent).toBe(authored);
    expect(raw.innerHTML).toBe(native);
    expect(page.window.document.querySelector('button')).toBe(copy);
    expect(api.messages()[0].text).toBe(recorded);
    expect(api.userPromptText(source)).toBeNull();
    expect(userPromptText(source)).toBeNull();
    for (const invalid of [source.replace('COS_CONTEXT:', 'COS_CONTEXT:9'), source.slice(0, 70), '  Ordinary request\n[[/COS_CONTEXT]]']) {
      source = invalid;
      api.presentUserPrompts(() => source);
      expect(raw.hasAttribute('data-clf-prompt-hidden')).toBe(false);
      expect(page.window.document.querySelector('[data-clf-user-text]')).toBeNull();
    }
  } finally { page.window.close(); }
});

/**
 * #821: ChatGPT read an app-sent opening back with the first space of each indented line as
 * `&#x20;` (47 of them in 96,000 characters, every one opening a line). The frame's declared
 * length no longer matched, so the page showed the whole internal context as the user's words.
 */
it('reads a frame whose indented lines came back with a leading &#x20;, and nothing else as one', () => {
  const page = new JSDOM('<section data-testid="conversation-turn-0"><div data-message-id="user-1" data-message-author-role="user"><div class="whitespace-pre-wrap"></div></div></section>', { runScripts: 'outside-only' });
  try {
    page.window.eval(readFileSync('extension/chatgpt-dom.js', 'utf8'));
    const api = (page.window as any).CLF_DOM;
    const authored = 'Review the plan.\n  Keep &#x20; in my words.';
    const sent = prependUserPrompt(authored, '# Rules\n - first\n  - nested\n   deeper\n \n\tTabbed stays.');
    const readBack = sent.replace(/(^|\n) /g, '$1&#x20;');
    expect(readBack).not.toBe(sent);
    for (const read of [userPromptText, api.userPromptText]) {
      expect(read(sent)).toBe(authored);
      expect(read(readBack)).toBe(authored);
      // The same, also Markdown-escaped: both layers are undone together.
      expect(read(readBack.replace(/([[\]#:])/g, '\\$1'))).toBe(authored);
      // Only a line's first character: an entity inside a line never makes a frame readable.
      expect(read(sent.replace('first', '&#x20;first'))).toBeNull();
    }
    const raw = page.window.document.querySelector('.whitespace-pre-wrap')!;
    raw.textContent = readBack;
    api.presentUserPrompts();
    expect(raw.hasAttribute('data-clf-prompt-hidden')).toBe(true);
    expect(page.window.document.querySelector('[data-clf-user-text]')?.textContent).toBe(authored);
  } finally { page.window.close(); }
});
