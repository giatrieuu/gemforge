import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { startContentPage } from './gemini-content-fixture.js';

const conversationId='101aaf9e47fb89f8', id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const oldQuestion='gemini-turn-uw9ycgmje8-14:message', oldAnswer='gemini-turn-uw9ycgmje8-15:message';
const nextQuestion='gemini-turn-wd8wgm8osd-2:message', nextAnswer='gemini-turn-wd8wgm8osd-3:message';
const old='Tính 19 × 25', revised='Tính 19 × 26', prefix='Tính 19 × 23', prefixAnswer='19 × 23 = 437';
const edit={provider:'gemini',conversationId,messageId:oldQuestion,previousAssistantId:oldAnswer};
const offer={type:'clf-desktop-input',id,provider:'gemini',conversationId,edit};
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const user=(id:string,value:string)=>`<user-query data-turn-key="${id.slice(0,-8)}" data-clf-gemini-message-id="${id}"><div class="query-text">${value}</div><gem-icon-button data-test-id="prompt-edit-button"><button aria-label="Chỉnh sửa"></button></gem-icon-button></user-query>`;
const answer=(id:string,value:string)=>`<model-response data-turn-key="${id.slice(0,-8)}" data-clf-gemini-message-id="${id}"><message-content>${value}</message-content><message-actions><button aria-label="Good response"></button><button aria-label="Copy"></button></message-actions></model-response>`;
const markup=user('gemini-turn-uw9ycgmje8-12:message',prefix)+answer('gemini-turn-uw9ycgmje8-13:message',prefixAnswer)+user(oldQuestion,old)+answer(oldAnswer,'19 × 25 = 475')+
  '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox">Main draft</div></rich-textarea><button class="send-button" aria-label="Send"></button></input-area-v2>';

function open(mode:'success'|'refused'|'changed-during-auth'|'wrong-claim'|'lost-route'|'ack-refused'='success', scope:'latest'|'historical'|'alias'='latest'){
  let fixture:ReturnType<typeof startContentPage>;
  const clicks={edit:0,update:0,cancel:0,send:0};
  const prefixQ='gemini-turn-uw9ycgmje8-12:message',prefixA='gemini-turn-uw9ycgmje8-13:message';
  const suffixQ='gemini-turn-uw9ycgmje8-16:message',suffixA='gemini-turn-uw9ycgmje8-17:message';
  const history = [...(scope==='alias'?[]:[{id:prefixQ,text:prefix},{id:prefixA,text:prefixAnswer}]),
    {id:oldQuestion,text:old},{id:oldAnswer,text:'19 × 25 = 475'},
    ...(scope==='latest'?[]:[{id:suffixQ,text:'Later question'},{id:suffixA,text:'Later answer'}])];
  const requestedEdit = {...edit,...(scope==='latest'?{}:{branchPath:history.map(row=>row.id)}),
    ...(scope==='alias'?{messageId:'gemini-turn-uw9ycgmje8-99:message',nativeMessageId:oldQuestion}:{})};
  const requestedOffer={...offer,edit:requestedEdit};
  const pageMarkup=scope==='latest'?markup:history.map((row,i)=>i%2?answer(row.id,row.text):user(row.id,row.text)).join('')+
    '<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox">Main draft</div></rich-textarea><button class="send-button" aria-label="Send"></button></input-area-v2>';
  fixture=startContentPage(`/app/${conversationId}`,pageMarkup,{runtimeTransport:async message=>{
    if(message.type==='status')return {connected:true,paired:true,pending:0};
    if(message.type==='activity')return {ok:true,data:{entries:[],stream:[],pendingTools:0,activeTurnId:null,recordedTurnId:null,
      geminiTranscriptAnchors:history.map((row,i)=>({role:i%2?'assistant':'user',digest:digest(row.text)}))}};
    if(message.type==='desktop_input'&&message.requiresAuthorization)return {ok:true,data:{input:{id,owner:'test-owner',provider:'gemini',sessionId:'test-local-session',model:null,reasoningEffort:null,text:revised,images:[],attachments:[],edit:mode==='wrong-claim'?{...requestedEdit,...(scope==='latest'?{previousAssistantId:'wrong'}:{branchPath:history.map(row=>row.id).slice(0,-2)})}:requestedEdit}}};
    if(message.type==='desktop_input'&&message.authorize){
      if(mode==='changed-during-auth')fixture.win.document.querySelector('.edit-container .ql-editor').textContent='Human draft';
      return {ok:true,data:{ok:mode!=='refused'}};
    }
    if(message.type==='desktop_input'&&message.ack)return {ok:true,data:{ok:mode!=='ack-refused',geminiPrime:false}};
    if(message.type==='mcp_bridge_call')throw new Error('Edit must not execute a local tool');
    return {ok:true,data:{ok:true},pending:0,durable:true};
  }});
  const {win}=fixture,doc=win.document;
  doc.execCommand=(cmd:string,_ui:boolean,value:string)=>{
    const box=doc.activeElement;
    if(cmd!=='insertText'||!box?.matches('.edit-container .ql-editor')||!box.contains(doc.getSelection()?.anchorNode))return false;
    box.textContent=value;box.dispatchEvent(new win.InputEvent('input',{bubbles:true,data:value}));return true;
  };
  const q=doc.querySelector(`[data-clf-gemini-message-id="${oldQuestion}"]`),a=doc.querySelector(`[data-clf-gemini-message-id="${oldAnswer}"]`);
  q.querySelector('button').addEventListener('click',()=>{
    clicks.edit++;q.insertAdjacentHTML('beforeend',`<div class="edit-container"><rich-textarea class="edit-rich-textarea"><div class="ql-editor" role="textbox" contenteditable="true">${old}</div><div class="ql-clipboard" contenteditable="true"></div></rich-textarea><div class="edit-button-area"><gem-button class="cancel-button"><button>Hủy</button></gem-button><gem-button class="update-button"><button disabled>Cập nhật</button></gem-button></div></div>`);
    const box=q.querySelector('.edit-container .ql-editor'),update=q.querySelector('.update-button button');
    box.addEventListener('input',()=>{update.disabled=box.textContent===old;});
    q.querySelector('.cancel-button button').addEventListener('click',()=>{clicks.cancel++;q.querySelector('.edit-container')?.remove();});
    update.addEventListener('click',()=>{
      clicks.update++;
      if(mode==='lost-route'){win.history.replaceState({},'', '/app/foreign-chat');return;}
      q.insertAdjacentHTML('beforebegin',user(nextQuestion,box.textContent)+answer(nextAnswer,'19 × 26 = 494'));q.remove();a.remove();
      if(scope!=='latest')for(const suffix of [suffixQ,suffixA])doc.querySelector(`[data-clf-gemini-message-id="${suffix}"]`)?.remove();
    });
  });
  doc.querySelector('.send-button').addEventListener('click',()=>clicks.send++);
  return {fixture,doc,clicks,requestedOffer,requestedEdit};
}

it('RC11 Native Edit content: claim + authorize + one native Update + exact replacement ACK, no composer Send or second click',async()=>{
  const {fixture,doc,clicks}=open();
  try{
    await vi.waitFor(()=>expect(fixture.hook()).toBeTruthy());await fixture.hook().pullActivity();
    await vi.waitFor(async()=>expect(await fixture.hook().refreshFiber()).toBe(true),{timeout:4000});
    expect(await fixture.runtime(offer)).toEqual({ok:true});
    expect(clicks).toEqual({edit:1,update:1,cancel:0,send:0});
    const ops=fixture.sent.filter(m=>m.type==='desktop_input');
    expect(ops.map(m=>m.ack?'ack':m.authorize?'authorize':m.requiresAuthorization?'claim':'other')).toEqual(['claim','authorize','ack']);
    expect(ops[2]).toMatchObject({id,owner:'test-owner',conversationId,messageId:nextQuestion,geminiEditReceipt:{replaces:oldQuestion,previousAssistantId:oldAnswer,assistantMessageId:nextAnswer,turnId:nextQuestion.slice(0,-8)}});
    expect(doc.querySelector('input-area-v2 .ql-editor').textContent).toBe('Main draft');
    expect(await fixture.runtime(offer)).toEqual({ok:false});
    expect(clicks.update).toBe(1);expect(fixture.sent.filter(m=>m.type==='mcp_bridge_call')).toHaveLength(0);
    const hook=fixture.hook();
    let now=fixture.win.Date.now();fixture.win.Date.now=()=>now;
    for(let i=0;i<4;i++) {now+=5000;hook.observe();await hook.refreshFiber();await new Promise(resolve=>setTimeout(resolve,40));await hook.flush();}
    const recorded=fixture.events();
    expect(recorded.filter(e=>e.kind==='user_message'&&e.messageId===nextQuestion)).toMatchObject([{text:revised,authoredNow:true}]);
    expect(recorded.filter(e=>e.kind==='assistant_message'&&e.messageId===nextAnswer&&e.final)).toMatchObject([{text:'19 × 26 = 494',final:true}]);
    expect(recorded.filter(e=>e.kind==='user_message'&&e.messageId===oldQuestion&&e.text!==old)).toHaveLength(0);
    expect(hook.geminiMcpOwnerForTest().armed).toBeNull();
  }finally{fixture.close();}
});

it.each(['historical','alias'] as const)('RC12 content: %s Update proves the whole old path and preserves canonical receipt identity',async scope=>{
  const {fixture,doc,clicks,requestedOffer,requestedEdit}=open('success',scope);
  try{
    await vi.waitFor(()=>expect(fixture.hook()).toBeTruthy());await fixture.hook().pullActivity();
    await vi.waitFor(async()=>expect(await fixture.hook().refreshFiber()).toBe(true),{timeout:4000});
    expect(await fixture.runtime(requestedOffer)).toEqual({ok:true});
    expect(clicks).toEqual({edit:1,update:1,cancel:0,send:0});
    const acks=fixture.sent.filter(m=>m.type==='desktop_input'&&m.ack);
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({messageId:nextQuestion,geminiEditReceipt:{replaces:requestedEdit.messageId,
      previousAssistantId:oldAnswer,assistantMessageId:nextAnswer,turnId:nextQuestion.slice(0,-8),branchPath:requestedEdit.branchPath,
      ...(scope==='alias'?{nativeMessageId:oldQuestion}:{})}});
    expect(doc.querySelector('input-area-v2 .ql-editor').textContent).toBe('Main draft');
    expect(await fixture.runtime(requestedOffer)).toEqual({ok:false});
    expect(clicks.update).toBe(1);expect(fixture.sent.filter(m=>m.type==='mcp_bridge_call')).toHaveLength(0);
  }finally{fixture.close();}
});

it('RC12 rejects a claimed path that drops the historical suffix, before opening the editor',async()=>{
  const {fixture,clicks,requestedOffer}=open('wrong-claim','historical');
  try{
    await vi.waitFor(()=>expect(fixture.hook()).toBeTruthy());await fixture.hook().pullActivity();
    await vi.waitFor(async()=>expect(await fixture.hook().refreshFiber()).toBe(true),{timeout:4000});
    expect(await fixture.runtime(requestedOffer)).toEqual({ok:false});
    expect(clicks).toEqual({edit:0,update:0,cancel:0,send:0});
    expect(fixture.sent.filter(m=>m.type==='desktop_input'&&(m.ack||m.authorize))).toHaveLength(0);
  }finally{fixture.close();}
});

it.each(['refused','changed-during-auth','wrong-claim','lost-route','ack-refused'] as const)('RC11 Native Edit content: %s fails closed, no ordinary Send or automatic Update replay',async mode=>{
  const {fixture,doc,clicks}=open(mode);
  try{
    await vi.waitFor(()=>expect(fixture.hook()).toBeTruthy());await fixture.hook().pullActivity();
    await vi.waitFor(async()=>expect(await fixture.hook().refreshFiber()).toBe(true),{timeout:4000});
    expect(await fixture.runtime(offer)).toEqual({ok:false});
    expect(clicks.update).toBe(['lost-route','ack-refused'].includes(mode)?1:0);expect(clicks.send).toBe(0);
    expect(doc.querySelector('input-area-v2 .ql-editor').textContent).toBe('Main draft');
    if(mode==='changed-during-auth')expect(doc.querySelector('.edit-container .ql-editor').textContent).toBe('Human draft');
    if(mode==='wrong-claim')expect(clicks.edit).toBe(0);
    if(mode==='lost-route'||mode==='ack-refused'){expect(await fixture.runtime(offer)).toEqual({ok:false});expect(clicks.update).toBe(1);}
    expect(fixture.sent.filter(m=>m.type==='mcp_bridge_call')).toHaveLength(0);
  }finally{fixture.close();}
});
