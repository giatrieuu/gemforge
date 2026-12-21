import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

// Operator DOM captures: edit-open, cancelled/idle, then Update 19 x 25 -> 19 x 26.
// These are controlled DOM transitions, not native Chrome or provider execution.
const source = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const conv = '101aaf9e47fb89f8';
const oldUser = 'gemini-turn-uw9ycgmje8-14:message';
const oldAnswer = 'gemini-turn-uw9ycgmje8-15:message';
const newUser = 'gemini-turn-wd8wgm8osd-2:message';
const newAnswer = 'gemini-turn-wd8wgm8osd-3:message';
const oldText = 'Tính 19 × 25. Chỉ trình bày phép tính và kết quả.';
const newText = oldText.replace('25', '26');
let page: JSDOM;
afterEach(() => { (page?.window as any)?.CLF_DOM?.dispose(); page?.window.close(); });

const question = (id: string, text: string) => `<user-query data-turn-key="${id.replace(':message','')}" data-clf-gemini-message-id="${id}">
  <user-query-content><div class="user-query-container"><div class="query-content"><div class="query-text">${text}</div></div>
  <div class="luminous-actions-container"><gem-icon-button data-test-id="prompt-copy-button"><button aria-label="Sao chép câu lệnh"></button></gem-icon-button>
  <gem-icon-button data-test-id="prompt-edit-button"><button aria-label="Chỉnh sửa"></button></gem-icon-button></div></div></user-query-content></user-query>`;
const answer = (id: string, text: string) => `<model-response data-turn-key="${id.replace(':message','')}" data-clf-gemini-message-id="${id}"><message-content>${text}</message-content><message-actions><gem-icon-button data-test-id="thumb-up-button"><button aria-label="Câu trả lời tốt"></button></gem-icon-button><copy-button><gem-icon-button><button aria-label="Sao chép"></button></gem-icon-button></copy-button></message-actions></model-response>`;
const editHtml = (text: string) => `<div class="edit-container"><div class="edit-form rich-edit-form"><rich-textarea class="edit-rich-textarea" aria-label="Chỉnh sửa câu lệnh"><div class="ql-editor textarea" role="textbox" contenteditable="true">${text}</div><div class="ql-clipboard" contenteditable="true"></div></rich-textarea></div><div class="edit-button-area"><gem-button class="cancel-button"><button>Huỷ</button></gem-button><gem-button class="update-button"><button disabled>Cập nhật</button></gem-button></div></div>`;

function fixture(outcome: 'replace'|'append'|'prefix-change'|'none' = 'replace') {
  page = new JSDOM(`<main>${question('gemini-turn-uw9ycgmje8-10:message','Opening')}${answer('gemini-turn-uw9ycgmje8-11:message','Opening answer')}
    ${question('gemini-turn-uw9ycgmje8-12:message','Tính 19 × 23')}${answer('gemini-turn-uw9ycgmje8-13:message','19 × 23 = 437')}
    ${question(oldUser,oldText)}${answer(oldAnswer,'19 × 25 = 475')}
    <input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox">Keep main draft</div><div class="ql-clipboard" contenteditable="true"></div></rich-textarea><button class="send-button" aria-label="Gửi tin nhắn"></button></input-area-v2></main>`,
    {url:`https://gemini.google.com/app/${conv}`,runScripts:'outside-only'});
  const w=page.window, doc=w.document;
  Object.defineProperty(w.HTMLElement.prototype,'getClientRects',{value(){return this.isConnected && !this.hidden ? [{}]:[];}});
  (doc as any).execCommand = vi.fn((command:string,_ui:boolean,value:string)=>{
    const box=doc.activeElement as HTMLElement;
    if(command!=='insertText'||!box.matches('.ql-editor[contenteditable="true"]'))return false;
    const selection=doc.getSelection(); if(!selection?.anchorNode||!box.contains(selection.anchorNode))return false;
    box.textContent=value; box.dispatchEvent(new w.InputEvent('input',{bubbles:true,data:value})); return true;
  });
  const main=doc.querySelector('main')!, q=doc.querySelector(`[data-clf-gemini-message-id="${oldUser}"]`)!, a=doc.querySelector(`[data-clf-gemini-message-id="${oldAnswer}"]`)!;
  const clicks={edit:0,update:0,cancel:0,send:0};
  const open=()=>{
    clicks.edit++; if(q.querySelector('.edit-container'))return;
    const content=q.querySelector('.query-content')!; content.classList.add('edit-mode');content.insertAdjacentHTML('beforeend',editHtml(oldText));
    const container=content.querySelector('.edit-container')!, editor=container.querySelector('.ql-editor')!, update=container.querySelector<HTMLButtonElement>('.update-button button')!;
    editor.addEventListener('input',()=>{update.disabled=editor.textContent===oldText;});
    container.querySelector('.cancel-button button')!.addEventListener('click',()=>{clicks.cancel++;container.remove();content.classList.remove('edit-mode');});
    update.addEventListener('click',()=>{
      clicks.update++; if(outcome==='none')return;
      const value=editor.textContent!;
      if(outcome==='append'){a.insertAdjacentHTML('afterend',question(newUser,value)+answer(newAnswer,'19 × 26 = 494'));container.remove();return;}
      q.insertAdjacentHTML('beforebegin',question(newUser,value)+answer(newAnswer,'19 × 26 = 494'));q.remove();a.remove();
      if(outcome==='prefix-change')main.querySelector('.query-text')!.textContent='Unexpected changed history';
    });
  };
  q.querySelector('[data-test-id="prompt-edit-button"] button')!.addEventListener('click',open);
  doc.querySelector('.send-button')!.addEventListener('click',()=>clicks.send++);
  w.eval(source);
  return {api:(w as any).CLF_DOM,doc,w,q,a,clicks,open};
}

it('RC11: ordinary composer never selects the inline edit or Quill clipboard, and normal Send is blocked while Edit is open',async()=>{
  const f=fixture(); f.open();
  expect(f.api.composer()).toBe(f.doc.querySelector('input-area-v2 .ql-editor'));
  expect(f.api.composerAuthoredText()).toBe('Keep main draft');
  expect(f.api.insertPrompt('Unrelated message',true)).toBe(false);
  expect(await f.api.send()).toBe(false);
  expect(f.doc.querySelector('.edit-container .ql-editor')!.textContent).toBe(oldText);
  expect(f.clicks).toEqual({edit:1,update:0,cancel:0,send:0});
});

it('RC11: opens exactly the observed last-question control, writes only native Quill, updates once, and proves replacement not append',async()=>{
  const f=fixture(), edit=await f.api.openQuestionEdit(oldUser);
  expect(edit.failure).toBeUndefined(); expect(edit.current()).toBe(true);
  expect(edit.submit()).toBe(false); // unchanged disabled Update
  expect(edit.write(newText)).toBe(true);
  expect(f.doc.querySelector('.edit-container .ql-clipboard')!.textContent).toBe('');
  expect(f.api.composerAuthoredText()).toBe('Keep main draft');
  expect(edit.submit()).toBe(true);expect(edit.submit()).toBe(false);
  expect(edit.receipt()).toMatchObject({messageId:newUser,replaces:oldUser,assistantMessageId:newAnswer,previousAssistantId:oldAnswer});
  expect(f.api.messages()).toHaveLength(6);
  expect(f.clicks).toEqual({edit:1,update:1,cancel:0,send:0});
});

it.each(['append','prefix-change','none'] as const)('RC11: refuses replacement proof for %s, never clicks ordinary Send or retries Update',async outcome=>{
  const f=fixture(outcome),edit=await f.api.openQuestionEdit(oldUser);
  expect(edit.write(newText)).toBe(true);expect(edit.submit()).toBe(true);expect(edit.receipt()).toBeNull();
  expect(edit.submit()).toBe(false);expect(f.clicks.update).toBe(1);expect(f.clicks.send).toBe(0);
});

it('RC11: cancel restores original and does not affect the main draft',async()=>{
  const f=fixture(),edit=await f.api.openQuestionEdit(oldUser);expect(edit.write(newText)).toBe(true);edit.cancel();
  expect(f.doc.querySelector('.edit-container')).toBeNull();expect(f.q.querySelector('.query-text')!.textContent).toBe(oldText);
  expect(edit.submit()).toBe(false);expect(f.clicks).toEqual({edit:1,update:0,cancel:1,send:0});
});

it('RC11: missing/earlier/ambiguous/already-open controls never click',async()=>{
  const f=fixture();
  expect((await f.api.openQuestionEdit('missing')).failure).toBe('edit_message_missing');
  expect((await f.api.openQuestionEdit('gemini-turn-uw9ycgmje8-12:message')).failure).toBe('edit_unavailable');
  const button=f.q.querySelector('[data-test-id="prompt-edit-button"]')!;button.after(button.cloneNode(true));
  expect((await f.api.openQuestionEdit(oldUser)).failure).toBe('edit_unavailable');expect(f.clicks.edit).toBe(0);
  button.nextElementSibling!.remove();f.open();
  expect((await f.api.openQuestionEdit(oldUser)).failure).toBe('edit_unavailable');expect(f.clicks.edit).toBe(1);
});

it('RC11: rejects a stale route or changed editor text after write',async()=>{
  const f=fixture(),edit=await f.api.openQuestionEdit(oldUser);expect(edit.write(newText)).toBe(true);
  f.doc.querySelector('.edit-container .ql-editor')!.textContent='Human draft';
  expect(edit.submit()).toBe(false);edit.cancel();expect(f.doc.querySelector('.edit-container')).toBeTruthy();
  f.w.history.replaceState({},'', '/app/another-conversation');
  expect(edit.current()).toBe(false);expect(edit.receipt()).toBeNull();expect(f.clicks.update).toBe(0);
});

it('RC11: refuses a busy or unsettled last response before opening the editor',async()=>{
  const f=fixture();
  f.a.querySelector('message-actions')!.remove();
  expect((await f.api.openQuestionEdit(oldUser)).failure).toBe('edit_unavailable');
  f.a.insertAdjacentHTML('beforeend','<message-actions><button aria-label="Câu trả lời tốt"></button><button aria-label="Sao chép"></button></message-actions>');
  f.doc.querySelector('input-area-v2')!.insertAdjacentHTML('beforeend','<button class="stop" aria-label="Dừng"></button>');
  expect((await f.api.openQuestionEdit(oldUser)).failure).toBe('edit_unavailable');
  expect(f.clicks.edit).toBe(0);
});

it('RC11: refuses a disabled wrapper and rejects second writes or a thrown Update without replay',async()=>{
  const f=fixture(),edit=await f.api.openQuestionEdit(oldUser);expect(edit.write(newText)).toBe(true);
  expect(edit.write('Other prompt')).toBe(false);
  const update=f.doc.querySelector<HTMLButtonElement>('.update-button button')!;
  update.parentElement!.classList.add('gem-button-disabled');expect(edit.submit()).toBe(false);
  update.parentElement!.classList.remove('gem-button-disabled');
  update.click=()=>{throw new Error('native click failed');};
  expect(edit.submit()).toBe(false);expect(edit.submit()).toBe(false);expect(edit.receipt()).toBeNull();expect(f.clicks.update).toBe(0);
});
