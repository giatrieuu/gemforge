import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it } from 'vitest';

// Independent safety review. Only synthetic DOM events, no provider/network.
const source = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const fiber = readFileSync(new URL('../extension/fiber.js', import.meta.url), 'utf8');
const id = '6ad3a59b-1111-83eb-8bc4-8c84e68dd911';
let page: JSDOM;
afterEach(() => { (page?.window as any)?.CLF_DOM?.dispose?.(); page?.window.close(); });

function dom(html: string, url: string) {
  page = new JSDOM(html, { url, runScripts: 'outside-only' });
  const w = page.window, d = w.document;
  Object.defineProperty(w.HTMLElement.prototype, 'getClientRects', { value() { return this.isConnected && !this.hidden ? [{}] : []; } });
  return { w, d };
}

function gpt() {
  const { w, d } = dom(`<main><section data-turn-key="${id}"><button id="edit">Edit</button></section></main>`, 'https://chatgpt.com/c/6ad3a59b-2454-83eb-8bc4-8c84e68dd911');
  let allowed = true, submits = 0, cancels = 0;
  w.postMessage = (data: unknown) => queueMicrotask(() => w.dispatchEvent(new w.MessageEvent('message', { data, source: w as unknown as Window, origin: w.location.origin })));
  const control = d.getElementById('edit')!;
  (control as any).__reactFiber$fixture = { memoizedProps: { onClick: function () { return { action: 'edit', eventKind: 'action', metadata: { surface: 'user_message' } }; } }, return: null };
  (d as any).execCommand = (cmd: string, _ui: boolean, html: string) => {
    if (cmd !== 'insertHTML' || !d.activeElement?.matches('.ProseMirror')) return false;
    d.activeElement.innerHTML = html; return true;
  };
  control.addEventListener('click', () => {
    const form = d.createElement('form');
    form.innerHTML = '<div class="ProseMirror" contenteditable="true"><p>Original</p></div><button type="button">Cancel</button><button type="submit">Send</button>';
    form.addEventListener('submit', event => event.preventDefault());
    form.querySelector('[type=submit]')!.addEventListener('click', () => submits++);
    form.querySelector('[type=button]')!.addEventListener('click', () => { cancels++; form.remove(); });
    control.parentElement!.append(form);
  });
  w.eval(fiber); w.eval(source);
  return { d, api: (w as any).CLF_DOM, current: () => allowed, revoke: () => { allowed = false; }, counts: () => ({ submits, cancels }) };
}

it('review: GPT Edit must not submit a human-modified draft after the authorization await', async () => {
  const f = gpt(), edit = await f.api.openQuestionEdit(id, f.current);
  expect(edit.write('Authorized text')).toBe(true);
  const box = f.d.querySelector('.ProseMirror')!;
  box.textContent = 'Different human draft';
  expect(edit.current()).toBe(false);
  expect(edit.submit()).toBe(false);
  expect(f.counts()).toEqual({ submits: 0, cancels: 0 });
});

it('review: GPT Edit submit must be single-use even while the original form stays mounted', async () => {
  const f = gpt(), edit = await f.api.openQuestionEdit(id, f.current);
  expect(edit.write('Authorized text')).toBe(true);
  expect(edit.submit()).toBe(true);
  expect(edit.submit()).toBe(false);
  expect(f.counts().submits).toBe(1);
});

it('review: GPT Edit cancel must not erase a changed human draft or act after authority is revoked', async () => {
  const f = gpt(), edit = await f.api.openQuestionEdit(id, f.current);
  expect(edit.write('Authorized text')).toBe(true);
  f.d.querySelector('.ProseMirror')!.textContent = 'Human draft to preserve';
  f.revoke();
  expect(edit.current()).toBe(false);
  edit.cancel();
  expect(f.d.querySelector('.ProseMirror')?.textContent).toBe('Human draft to preserve');
  expect(f.counts()).toEqual({ submits: 0, cancels: 0 });
});

function gemini() {
  const { w, d } = dom(`<main><user-query data-turn-key="before"><div class="query-text">Prefix</div></user-query><model-response data-turn-key="before-answer"><message-content>Prefix answer</message-content></model-response><user-query data-turn-key="target"><div class="query-text">Original</div><gem-icon-button data-test-id="prompt-edit-button"><button>Edit</button></gem-icon-button></user-query><model-response data-turn-key="target-answer"><message-content>Original answer</message-content><message-actions><button aria-label="Good response"></button><button aria-label="Copy"></button></message-actions></model-response><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox">Main draft</div></rich-textarea><button class="send-button" aria-label="Send"></button></input-area-v2></main>`, 'https://gemini.google.com/app/101aaf9e47fb89f8');
  let allowed = true, updates = 0, cancels = 0;
  const target = d.querySelector('[data-turn-key=target]')!;
  target.querySelector('button')!.addEventListener('click', () => {
    target.insertAdjacentHTML('beforeend', '<div class="edit-container"><rich-textarea class="edit-rich-textarea"><div class="ql-editor" contenteditable="true" role="textbox">Original</div><div class="ql-clipboard" contenteditable="true"></div></rich-textarea><div class="edit-button-area"><gem-button class="cancel-button"><button>Cancel</button></gem-button><gem-button class="update-button"><button disabled>Update</button></gem-button></div></div>');
    const editor = target.querySelector('.ql-editor')!, update = target.querySelector<HTMLButtonElement>('.update-button button')!;
    editor.addEventListener('input', () => { update.disabled = editor.textContent === 'Original'; });
    update.addEventListener('click', () => updates++);
    target.querySelector('.cancel-button button')!.addEventListener('click', () => { cancels++; target.querySelector('.edit-container')?.remove(); });
  });
  (d as any).execCommand = (cmd: string, _ui: boolean, value: string) => {
    if (cmd !== 'insertText' || !d.activeElement?.matches('.edit-container .ql-editor') || !d.activeElement.contains(d.getSelection()?.anchorNode ?? null)) return false;
    d.activeElement.textContent = value; d.activeElement.dispatchEvent(new w.InputEvent('input', { bubbles: true, data: value })); return true;
  };
  w.eval(source);
  return { w, d, target, api: (w as any).CLF_DOM, current: () => allowed, revoke: () => { allowed = false; }, counts: () => ({ updates, cancels }) };
}

it('review: Gemini rejects an inline editor remount rather than rebinding by matching text', async () => {
  const f = gemini(), edit = await f.api.openQuestionEdit('target:message', f.current);
  expect(edit.write('Authorized text')).toBe(true);
  const editor = f.target.querySelector('.ql-editor')!;
  editor.replaceWith(editor.cloneNode(true));
  expect(edit.current()).toBe(false);
  expect(edit.submit()).toBe(false);
  expect(edit.cancel()).toBe(false);
  expect(f.counts()).toEqual({ updates: 0, cancels: 0 });
});

it('review: Gemini refuses stale authority after a Stop/revocation and does not cancel an unowned editor', async () => {
  const f = gemini(), edit = await f.api.openQuestionEdit('target:message', f.current);
  expect(edit.write('Authorized text')).toBe(true);
  f.revoke();
  expect(edit.current()).toBe(false);
  expect(edit.submit()).toBe(false);
  expect(edit.cancel()).toBe(false);
  expect(f.counts()).toEqual({ updates: 0, cancels: 0 });
});

it('review: Gemini must reject mutation of the original question while keeping the node and id', async () => {
  const f = gemini(), edit = await f.api.openQuestionEdit('target:message', f.current);
  expect(edit.write('Authorized text')).toBe(true);
  f.target.querySelector('.query-text')!.textContent = 'Another version of original question';
  expect(edit.current()).toBe(false);
  expect(edit.submit()).toBe(false);
  expect(f.counts().updates).toBe(0);
});
