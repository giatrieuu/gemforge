import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

// Synthetic historical branch transitions. Native provider evidence is still required.
const source = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
const conv = '101aaf9e47fb89f8';
const ids = Array.from({length:6}, (_,i)=>`gemini-turn-rc12old-${i+1}:message`);
const fresh = ['gemini-turn-rc12new-1:message','gemini-turn-rc12new-2:message'] as const;
const q = (id:string,text:string) => `<user-query data-turn-key="${id.slice(0,-8)}" data-clf-gemini-message-id="${id}"><div class="query-text">${text}</div><gem-icon-button data-test-id="prompt-edit-button"><button>Edit</button></gem-icon-button></user-query>`;
const a = (id:string,text:string) => `<model-response data-turn-key="${id.slice(0,-8)}" data-clf-gemini-message-id="${id}"><message-content>${text}</message-content><message-actions><button aria-label="Good response"></button><button aria-label="Copy"></button></message-actions></model-response>`;
let page:JSDOM;
afterEach(()=>{(page?.window as any)?.CLF_DOM?.dispose?.();page?.window.close();});

type Outcome='replace'|'append'|'retain-descendant'|'prefix-change'|'wrong-text'|'reused-id'|'wrong-role'|'none'|'retained-hidden'|'prefix-remount';
function fixture(index=2,outcome:Outcome='replace') {
  page=new JSDOM(`<main>${ids.map((id,i)=>i%2?a(id,`Answer ${i}`):q(id,`Question ${i}`)).join('')}<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox">Keep draft</div></rich-textarea><button class="send-button" aria-label="Send"></button></input-area-v2></main>`,{url:`https://gemini.google.com/app/${conv}`,runScripts:'outside-only'});
  const w=page.window,d=w.document;
  Object.defineProperty(w.HTMLElement.prototype,'getClientRects',{value(){return this.isConnected&&!this.hidden?[{}]:[];}});
  const original=ids.map(id=>d.querySelector(`[data-clf-gemini-message-id="${id}"]`)!);
  const counts={edit:0,update:0,cancel:0,send:0};
  let allowed=true;
  (d as any).execCommand=vi.fn((cmd:string,_ui:boolean,value:string)=>{
    const box=d.activeElement;
    if(cmd!=='insertText'||!box?.matches('.edit-container .ql-editor')||!box.contains(d.getSelection()?.anchorNode??null))return false;
    box.textContent=value;box.dispatchEvent(new w.InputEvent('input',{bubbles:true,data:value}));return true;
  });
  for(const i of [0,2,4])original[i]!.querySelector('button')!.addEventListener('click',()=>{
    counts.edit++;
    original[i]!.insertAdjacentHTML('beforeend',`<div class="edit-container"><rich-textarea class="edit-rich-textarea"><div class="ql-editor" contenteditable="true" role="textbox">Question ${i}</div><div class="ql-clipboard" contenteditable="true"></div></rich-textarea><div class="edit-button-area"><gem-button class="cancel-button"><button>Cancel</button></gem-button><gem-button class="update-button"><button disabled>Update</button></gem-button></div></div>`);
    const container=original[i]!.querySelector('.edit-container')!,editor=container.querySelector('.ql-editor')!,update=container.querySelector<HTMLButtonElement>('.update-button button')!;
    editor.addEventListener('input',()=>{update.disabled=editor.textContent===`Question ${i}`;});
    container.querySelector('.cancel-button button')!.addEventListener('click',()=>{counts.cancel++;container.remove();});
    update.addEventListener('click',()=>{
      counts.update++;
      if(outcome==='none')return;
      const value=outcome==='wrong-text'?'Wrong text':editor.textContent!;
      const text=q(outcome==='reused-id'?ids[i+1]!:fresh[0],value)+(outcome==='wrong-role'?q(fresh[1],'New answer'):a(fresh[1],'New answer'));
      if(outcome==='append'){original.at(-1)!.insertAdjacentHTML('afterend',text);container.remove();return;}
      original[i]!.insertAdjacentHTML('beforebegin',text);
      for(const old of original.slice(i)){
        if(outcome==='retain-descendant'&&old===original.at(-1))continue;
        if(outcome==='retained-hidden'&&old===original.at(-1)){old.setAttribute('hidden','');continue;}
        old.remove();
      }
      if(i>0&&outcome==='prefix-change')original[0]!.querySelector('.query-text')!.textContent='Changed prefix';
      if(i>0&&outcome==='prefix-remount')original[0]!.replaceWith(original[0]!.cloneNode(true));
    });
  });
  d.querySelector('.send-button')!.addEventListener('click',()=>counts.send++);
  w.eval(source);
  const api=(w as any).CLF_DOM;
  return {w,d,api,original,counts,current:()=>allowed,revoke:()=>{allowed=false;},open:(path:unknown=[...ids],expected=ids[index+1])=>api.openQuestionEdit(ids[index],()=>allowed,expected,path)};
}

it.each([0,2,4])('RC12 v2: exact selected question %i cuts only its suffix and returns old path',async index=>{
  const f=fixture(index),path=[...ids],edit=await f.open(path);
  expect(edit.failure).toBeUndefined();expect(edit.write('Revised')).toBe(true);
  expect(edit.submit()).toBe(true);expect(edit.submit()).toBe(false);
  expect(edit.receipt()).toEqual({messageId:fresh[0],replaces:ids[index],assistantMessageId:fresh[1],previousAssistantId:ids[index+1],turnId:fresh[0].slice(0,-8),branchPath:ids});
  expect(f.api.messages().map((row:any)=>row.id)).toEqual([...ids.slice(0,index),...fresh]);
  expect(f.original.slice(index).every(node=>!node.isConnected)).toBe(true);
  expect(f.api.composerAuthoredText()).toBe('Keep draft');expect(f.counts).toEqual({edit:1,update:1,cancel:0,send:0});
});

it.each(['append','retain-descendant','prefix-change','wrong-text','reused-id','wrong-role','none','retained-hidden','prefix-remount'] as const)('RC12 v2: %s is not branch acceptance',async outcome=>{
  const f=fixture(2,outcome),edit=await f.open();expect(edit.failure).toBeUndefined();expect(edit.write('Revised')).toBe(true);
  expect(edit.submit()).toBe(true);expect(edit.receipt()).toBeNull();expect(edit.submit()).toBe(false);
  expect(f.counts.update).toBe(1);expect(f.counts.send).toBe(0);
});

it.each([null,[],ids.slice(2),[...ids.slice(0,5),ids[4]],[...ids].reverse(),[...ids,'missing'],Array(513).fill('x')])('RC12 v2: refuses malformed or incomplete branch path %# before opening',async path=>{
  const f=fixture(4);expect((await f.open(path)).failure).toBeTruthy();expect(f.counts.edit).toBe(0);
});

it('RC12 v2: refuses wrong old assistant or duplicate observed row',async()=>{
  const f=fixture(2);expect((await f.open(ids,ids[5])).failure).toBeTruthy();
  f.original[0]!.before(f.original[0]!.cloneNode(true));
  expect((await f.open()).failure).toBeTruthy();expect(f.counts.edit).toBe(0);
});

it.each(['suffix-text','suffix-remount','prefix-text','source-text-remount','editor-remount','stop','route','busy'] as const)('RC12 v2: %s before Update revokes exact branch custody',async kind=>{
  const f=fixture(),edit=await f.open();expect(edit.write('Revised')).toBe(true);
  if(kind==='suffix-text')f.original[5]!.querySelector('message-content')!.textContent='Changed descendant';
  if(kind==='suffix-remount')f.original[5]!.replaceWith(f.original[5]!.cloneNode(true));
  if(kind==='prefix-text')f.original[0]!.querySelector('.query-text')!.textContent='Changed prefix';
  if(kind==='source-text-remount'){const old=f.original[2]!.querySelector('.query-text')!,replacement=old.cloneNode(true);replacement.textContent='Changed source';old.replaceWith(replacement);}
  if(kind==='editor-remount'){const box=f.d.querySelector('.edit-container .ql-editor')!;box.replaceWith(box.cloneNode(true));}
  if(kind==='stop')f.revoke();
  if(kind==='route')f.w.history.replaceState({},'','/app/another-conversation');
  if(kind==='busy')f.d.querySelector('input-area-v2')!.insertAdjacentHTML('beforeend','<button class="stop" aria-label="Stop"></button>');
  expect(edit.current()).toBe(false);expect(edit.submit()).toBe(false);expect(edit.cancel()).toBe(false);expect(f.counts.update).toBe(0);
});

it('RC12 v2: clones the exact old path and refuses a revoked receipt after Update',async()=>{
  const f=fixture(),path=[...ids],edit=await f.open(path);expect(edit.write('Revised')).toBe(true);
  path.reverse();expect(edit.submit()).toBe(true);expect(edit.receipt()?.branchPath).toEqual(ids);f.revoke();expect(edit.receipt()).toBeNull();
});

it('RC12 v2: cannot authorize a tail-only path when earlier rendered turns exceed the ordinary 400-row scan',async()=>{
  const f=fixture(4);
  const leading=Array.from({length:400},(_,i)=>i%2?a(`gemini-turn-long-${i}:message`,`Earlier ${i}`):q(`gemini-turn-long-${i}:message`,`Earlier ${i}`)).join('');
  f.original[0]!.insertAdjacentHTML('beforebegin',leading);
  const truncated=f.api.messages().map((row:any)=>row.id);expect(truncated).toHaveLength(400);
  expect((await f.open(truncated)).failure).toBeTruthy();expect(f.counts.edit).toBe(0);
});
