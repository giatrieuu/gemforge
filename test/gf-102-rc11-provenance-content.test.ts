import { expect, it, vi } from 'vitest';
import { startContentPage } from './gemini-content-fixture.js';
import { prependUserPrompt } from '../src/shared/user-prompt.js';

const CONVERSATION = '101aaf9e47fb89f8';
const INPUT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const composer = '<rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea><button class="send-button" aria-label="Send"></button>';

it.each([false, true])('RC11: actual opening click may link its detached witnessed row, never across another click (intervening: %s)', async intervening => {
  const fixture = startContentPage('/app', composer, { opening: true,
    inputText: prependUserPrompt('Test provenance.', '# GemForge MCP protocol\nUse approved tools only.'),
    toolRows: [{ name: 'read', inputSchema: { type: 'object' } }] });
  const { win } = fixture;
  const editor = win.document.querySelector('.ql-editor');
  const button = win.document.querySelector('.send-button');
  let clicks = 0, firstId = '', secondId = '';
  try {
    // The real adapter owns authorization and click; inject only the Angular
    // remount scheduling at the candidate-read/acceptance boundary. The real
    // content observer and real receipt callback must prove both identities.
    const nativeSend = win.CLF_DOM.send.bind(win.CLF_DOM);
    win.CLF_DOM.send = (options: any) => nativeSend({ ...options, acceptUserReceipt: (first: any, conversation: string) => {
      if (!conversation) return false;
      fixture.hook().observe();
      firstId = first.id;
      const replacement = first.node.cloneNode(true);
      replacement.removeAttribute('data-turn-key'); replacement.removeAttribute('data-clf-gemini-message-id');
      if (intervening) button.click();
      first.node.replaceWith(replacement);
      const hydrated = win.CLF_DOM.messages().filter((row: any) => row.role === 'user').at(-1);
      secondId = hydrated.id;
      expect(first.node.isConnected).toBe(false);
      expect(hydrated.node.isConnected).toBe(true);
      return options.acceptUserReceipt(hydrated, conversation);
    } });
    button.addEventListener('click', () => {
      clicks++;
      if (clicks !== 1) return;
      const submitted = editor.textContent;
      const userRow = () => {
        const node = win.document.createElement('user-query');
        const query = win.document.createElement('div');
        query.className = 'query-text'; query.textContent = submitted; node.append(query); return node;
      };
      win.setTimeout(() => {
        win.history.replaceState({}, '', `/app/${CONVERSATION}`);
        const optimistic = userRow(); win.document.querySelector('main').append(optimistic);
      }, 0);
    });
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    expect(await fixture.runtime({ type: 'clf-prepare-desktop-input', id: INPUT_ID, provider: 'gemini' })).toMatchObject({ ready: true });
    expect(await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: null })).toEqual({ ok: true });
    const acks = fixture.sent.filter(message => message.type === 'desktop_input' && message.ack);
    expect(clicks).toBe(intervening ? 2 : 1);
    expect(firstId).toBeTruthy(); expect(secondId).toBeTruthy(); expect(firstId).not.toBe(secondId);
    expect(acks).toHaveLength(1);
    expect(acks[0].messageId).toBe(secondId);
    expect(acks[0].geminiObservedAlias).toBe(intervening ? undefined : firstId);
    if (!intervening) await vi.waitFor(() => expect(fixture.events()).toContainEqual(expect.objectContaining({ kind: 'user_message', messageId: firstId, authoredNow: true })));
  } finally { fixture.close(); }
});

it('RC11: explicit native Edit in Gemini refuses before claim or Send', async () => {
  const fixture = startContentPage(`/app/${CONVERSATION}`, '<user-query><div class="query-text">Original</div></user-query>' + composer);
  let clicks = 0;
  fixture.win.document.querySelector('.send-button').addEventListener('click', () => { clicks++; });
  try {
    await vi.waitFor(() => expect(fixture.hook()).toBeTruthy());
    expect(await fixture.runtime({ type: 'clf-desktop-input', id: INPUT_ID, provider: 'gemini', conversationId: CONVERSATION,
      edit: { messageId: '11111111-1111-4111-8111-111111111111' } })).toEqual({ ok: false });
    expect(clicks).toBe(0);
    expect(fixture.sent.filter(message => message.type === 'desktop_input')).toEqual([]);
  } finally { fixture.close(); }
});
