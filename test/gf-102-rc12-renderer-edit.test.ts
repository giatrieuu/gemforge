import { expect, it, vi } from 'vitest';
import { boot, settle, text, T0, toolCall, waitFor, type SessionEvent } from './renderer-timeline.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), hasTabs: () => false,
  tabs: () => [], newTab: () => null, selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));
vi.mock('../src/renderer/file-code-editor.js', () => ({ createProjectDiffViewer: async () => ({ destroy: () => {}, language: 'TypeScript' }) }));

const conv='101aaf9e47fb89f8';
const id=(n:number)=>`gemini-turn-rc12doc-${n}:message`;
const path=[1,2,3,4,5,6].map(id);
type Question=Extract<SessionEvent,{kind:'user_message'}>;
type Answer=Extract<SessionEvent,{kind:'assistant_message'}>;
const q=(seq:number,n:number,value:string,extra:Partial<Question>={}):Question=>({kind:'user_message',seq,origin:seq,time:T0+seq*1000,source:'extension',messageId:id(n),conversationId:conv,turnId:id(n).slice(0,-8),message:text(value),...extra});
const a=(seq:number,n:number,question:number,value:string,extra:Partial<Answer>={}):Answer=>({kind:'assistant_message',seq,origin:seq,time:T0+seq*1000,source:'extension',messageId:id(n),turnId:id(question).slice(0,-8),message:text(value),final:true,...extra});
const rows=()=>[q(1,1,'First question'),a(2,2,1,'First answer'),q(3,3,'Middle question'),a(4,4,3,'Middle answer'),q(5,5,'Latest question'),a(6,6,5,'Latest answer')];
const settings={provider:'gemini' as const,conversationId:conv,chatIds:[conv],lastTurnOutcome:'completed' as const,selectedModel:{conversationId:conv,model:'gemini-flagship',reasoningEffort:'high' as const,observedAt:T0}};
const edit=(doc:Document,n:number)=>doc.querySelector<HTMLButtonElement>(`#timeline > [data-question-id="${id(n)}"] .question-edit`)!;
const input=(doc:Document)=>doc.getElementById('chatInput') as HTMLTextAreaElement;
const receipt=(seq:number,n:number,old:number,oldPath:string[],extra:Partial<Question>={}):Question=>q(seq,n,`Revised ${n}`,{replaces:id(old),replacesConfirmed:true,geminiEditReceipt:{replaces:id(old),previousAssistantId:id(old+1),assistantMessageId:id(n+1),turnId:id(n).slice(0,-8),branchPath:oldPath},...extra});

it.each([1,3,5])('RC12 offers Edit on authored question %i, submits exact path and restores draft',async n=>{
  const initial=rows(),{w,live}=await boot(initial,true,[],[],{summary:settings});
  const draft=input(w.document);draft.value='Keep prior draft';
  expect(w.document.querySelectorAll('#timeline > .ev-user_message .question-edit')).toHaveLength(3);
  edit(w.document,n).click();await settle();expect(draft.value).toBe(initial[n-1]!.message.text);
  expect(w.document.getElementById('editDraft')!.textContent).toContain('Native Edit');
  draft.value='Revised authored text';draft.dispatchEvent(new w.Event('input',{bubbles:true}));
  w.document.getElementById('composer')!.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
  await waitFor(()=>expect(live.sent).toHaveLength(1));
  expect(live.sent[0]).toMatchObject({provider:'gemini',text:'Revised authored text',mode:'auto',edit:{provider:'gemini',conversationId:conv,messageId:id(n),previousAssistantId:id(n+1),branchPath:path}});
  expect(live.sent[0]).not.toHaveProperty('geminiEditCopy');expect(draft.value).toBe('Keep prior draft');expect(live.events).toEqual(initial);
});

it('RC12 refuses stale exact path even when selected question and old answer are unchanged',async()=>{
  const {w,live,append}=await boot(rows(),true,[],[],{summary:settings});
  const draft=input(w.document);draft.value='Original draft';edit(w.document,3).click();
  draft.value='My revision';draft.dispatchEvent(new w.Event('input',{bubbles:true}));
  await append([q(7,7,'Other question'),a(8,8,7,'Other answer')]);
  w.document.getElementById('composer')!.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await settle();
  expect(live.sent).toHaveLength(0);expect(draft.value).toBe('My revision');
  w.document.querySelector<HTMLButtonElement>('.edit-draft-cancel')!.click();expect(draft.value).toBe('Original draft');
});

it('RC12 retains the explicit RC11 latest-pair fallback for incomplete historical identity, never edits an earlier unproven row',async()=>{
  const old=rows();old[0]={...old[0] as Question,messageId:undefined};
  const {w,live}=await boot(old,true,[],[],{summary:settings});
  expect(w.document.querySelectorAll('#timeline .question-edit')).toHaveLength(1);
  const draft=input(w.document);draft.value='Prior draft';edit(w.document,5).click();
  expect(draft.value).toBe('Latest question');draft.value='Legacy native revision';draft.dispatchEvent(new w.Event('input',{bubbles:true}));
  w.document.getElementById('composer')!.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
  await waitFor(()=>expect(live.sent).toHaveLength(1));
  expect(live.sent[0]!.edit).toEqual({provider:'gemini',conversationId:conv,messageId:id(5),previousAssistantId:id(6)});
  expect(live.sent[0]).not.toHaveProperty('geminiEditCopy');expect(draft.value).toBe('Prior draft');
});

it('RC12 archives complete displaced suffix and only exact turn-linked activity, with nested old branch retained',async()=>{
  const life='g-exact-old-life',unrelated='g-unrelated-life';
  const old=rows();old[3]={...old[3] as Answer,turnId:life};
  const linkedTool=toolCall(7,'old-call') as Extract<SessionEvent,{kind:'tool_call'}>;
  linkedTool.turnId=life;linkedTool.call={...linkedTool.call,conversationId:conv};
  const report=(seq:number,messageId:string,value:string,turnId?:string):SessionEvent=>({kind:'agent_message',seq,time:T0+seq*1000,source:'app',from:'worker-1',to:'prime',messageId,delivery:'delivered',message:text(value),turnId});
  const initial:SessionEvent[]=[...old,linkedTool,report(8,'old-report','Old linked report',life),report(9,'unrelated-report','Unrelated report',unrelated),
    {kind:'turn_end',seq:10,time:T0+10000,source:'extension',turnId:life,outcome:'completed'},
    receipt(11,7,3,path),a(12,8,7,'New middle answer'),q(13,9,'New descendant'),a(14,10,9,'New descendant answer'),
    receipt(15,11,1,[id(1),id(2),id(7),id(8),id(9),id(10)]),a(16,12,11,'New first answer')];
  const {w,live}=await boot(initial,true,[],[],{summary:{...settings,timelineTurns:{[life]:{origin:3,time:T0+3000,questionId:id(3),endOrigin:10,endTime:T0+10000}}}});
  const timeline=w.document.querySelector('#timeline')!,fold=timeline.querySelector<HTMLDetailsElement>(':scope > .earlier-version')!;
  expect(timeline.querySelectorAll(':scope > .ev-user_message')).toHaveLength(1);
  expect(timeline.querySelectorAll(':scope > .ev-assistant_message')).toHaveLength(1);
  expect(fold.querySelector('summary')!.textContent).toContain('Archived history');
  expect(timeline.textContent).toContain('Unrelated report');
  fold.open=true;fold.dispatchEvent(new w.Event('toggle'));await settle();
  for(const value of ['First question','First answer','Middle question','Middle answer','Latest question','Latest answer','Revised 7','New middle answer','New descendant','New descendant answer','Old linked report','Turn completed'])expect(fold.textContent).toContain(value);
  expect(fold.querySelector('.ev-tool_call')).toBeTruthy();expect(fold.textContent).not.toContain('Unrelated report');
  expect(fold.querySelector('.question-edit,.question-resend')).toBeNull();
  expect(fold.textContent).toContain('not a provider branch switch');
  expect(live.events).toEqual(initial);expect(live.sent).toHaveLength(0);
});

it('RC12 uses the confirmed canonical opening alias for native Edit and archives its raw observed evidence',async()=>{
  const frame='[[GF_CONTEXT:5]]\nrules\n[[/GF_CONTEXT]]\n\n';
  const wire=frame+'First authored',raw=wire.replace(/\n/g,'')+'## Local GemForge MCP tools (cos-mcp v1)Available tools (JSON):[{"surface":"core","name":"read"}]';
  const native=id(21),canonical=id(22),answer=id(23),activePath=[native,answer,id(3),id(4)];
  const opening=[q(1,21,raw,{observedAuthored:true}),q(2,22,wire,{inputId:'opening',inputDelivery:'confirmed',authoredText:'First authored',geminiObservedAlias:native}),a(3,23,21,'Opening answer'),q(4,3,'Follow-up'),a(5,4,3,'Follow-up answer')];
  const {w,live,append}=await boot(opening,true,[],[],{summary:settings});
  const draft=input(w.document);draft.value='Keep draft';edit(w.document,22).click();await settle();expect(draft.value).toBe('First authored');
  draft.value='Edited opening';draft.dispatchEvent(new w.Event('input',{bubbles:true}));w.document.getElementById('composer')!.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
  await waitFor(()=>expect(live.sent).toHaveLength(1));expect(live.sent[0]!.edit).toEqual({provider:'gemini',conversationId:conv,messageId:canonical,nativeMessageId:native,previousAssistantId:answer,branchPath:activePath});
  await append([q(6,25,'Edited opening',{replaces:canonical,replacesConfirmed:true,geminiEditReceipt:{replaces:canonical,nativeMessageId:native,previousAssistantId:answer,assistantMessageId:id(26),turnId:id(25).slice(0,-8),branchPath:activePath}}),a(7,26,25,'New opening answer')]);
  const timeline=w.document.querySelector('#timeline')!,fold=timeline.querySelector<HTMLDetailsElement>(':scope > .earlier-version')!;
  expect(timeline.querySelectorAll(':scope > .ev-user_message')).toHaveLength(1);fold.open=true;fold.dispatchEvent(new w.Event('toggle'));await settle();
  expect(fold.textContent).toContain('First authored');expect(fold.textContent).toContain('Follow-up answer');
  expect(fold.querySelector('details.gemini-unverified-history .user-message-text')?.textContent).toBe(raw);
  expect(fold.querySelector('.question-edit,.question-resend')).toBeNull();expect(draft.value).toBe('Keep draft');
});

it('RC12 retains the local archive after the session moves to another native conversation, without offering Edit on retired history',async()=>{
  const moved='20261213cafe1',old=[...rows(),receipt(7,7,3,path),a(8,8,7,'Old conversation revision')];
  const {w,live}=await boot(old,true,[],[],{summary:{...settings,conversationId:moved,chatIds:[conv,moved],retiredChatAt:{[conv]:T0+9000},selectedModel:{...settings.selectedModel,conversationId:moved}}});
  const timeline=w.document.querySelector('#timeline')!,fold=timeline.querySelector<HTMLDetailsElement>(':scope > .earlier-version')!;
  expect(fold).toBeTruthy();expect(timeline.querySelectorAll(':scope > .ev-user_message')).toHaveLength(2);
  expect(timeline.querySelector('.question-edit,.question-resend')).toBeNull();
  fold.open=true;fold.dispatchEvent(new w.Event('toggle'));await settle();expect(fold.textContent).toContain('Latest answer');expect(fold.querySelector('.question-edit,.question-resend')).toBeNull();
  expect(live.events).toEqual(old);expect(live.sent).toHaveLength(0);
});
