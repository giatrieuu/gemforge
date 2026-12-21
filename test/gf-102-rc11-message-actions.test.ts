import { describe, expect, it, vi } from 'vitest';
import { boot, settle, summary, text, T0, toolCall, waitFor, type SessionEvent } from './renderer-timeline.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), hasTabs: () => false,
  tabs: () => [], newTab: () => null, selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));
vi.mock('../src/renderer/file-code-editor.js', () => ({ createProjectDiffViewer: async () => ({ destroy: () => {}, language: 'TypeScript' }) }));

const gpt = '6ad337fe-47a4-83ed-a21f-c2e24d5829a4';
const gemini = '101aaf9e47fb89f8';
const q1 = '6ad3a59b-0001-83eb-8bc4-8c84e68dd911';
const q2 = '6ad3a59b-0002-83eb-8bc4-8c84e68dd911';
const frame = '[[GF_CONTEXT:5]]\nrules\n[[/GF_CONTEXT]]\n\n';
const question = (seq: number, value: string, extra: Partial<Extract<SessionEvent, {kind:'user_message'}>> = {}): SessionEvent => ({
  kind: 'user_message', seq, origin: seq, time: T0 + seq * 1000, source: 'extension', messageId: q1,
  conversationId: gpt, message: text(value), ...extra
});
const clipboard = (w: any) => {
  const write = vi.fn(async (_value: string) => ({ ok: true as const, data: true }));
  w.api.writeClipboard = write;
  return write;
};
const firstRow = (w: {document: Document}) => w.document.querySelector<HTMLElement>('#timeline > .ev-user_message')!;
const copy = (row: Element) => row.querySelector<HTMLButtonElement>('.question-copy');

const workerTask = 'Tính 17 × 23 và giải thích ngắn gọn cách tính. Báo cáo kết quả rõ ràng.';
const workerChat = '6b1d9588-3c5c-83ec-bb46-717354410670';
const workerQuestion = 'bfdb833a-c4b8-41f3-8fdb-9f086cbcc3e5';
const setupHead = '[[GF_CONTEXT:21516]]You are a coding agent working with the user through GemForge.';
const setupTail = 'Compact notation and small e';
const incompleteSetup = setupHead + 'x'.repeat(10052 - setupHead.length - setupTail.length) + setupTail;
const workerRows = (): SessionEvent[] => [question(2, incompleteSetup, { agent:'worker-1', conversationId:workerChat, messageId:workerQuestion, turnId:workerQuestion }),
  {kind:'agent_message', source:'app', seq:6, time:T0+6000, from:'worker-1', to:'prime', messageId:'report-1', delivery:'delivered', message:text('RESULT: 17 × 23 = 391.')},
  {kind:'turn_end', source:'extension', seq:8, time:T0+8000, turnId:'worker-turn', outcome:'completed'}];
const workerSummary = () => ({...summary(workerRows()), id:'worker-local-rc11', title:'worker-1', provider:'chatgpt' as const,
  conversationId:workerChat, chatIds:[workerChat], userMessages:1, origin:{kind:'worker' as const, fromSessionId:summary([]).id, agentId:'worker-1', task:workerTask},
  nativeQuestion:{messageId:workerQuestion,origin:2}, timelineTurns:{'worker-turn':{origin:5,time:T0+5000,questionId:workerQuestion,endOrigin:8,endTime:T0+8000}}});

describe('RC11 message actions', () => {
  it('copies authored GPT text next to true Edit, without touching the draft or sending', async () => {
    const rows = [question(1, frame + 'Hello\nworld', { source:'app', inputId:'input-1', inputDelivery:'confirmed', authoredText:'Hello\nworld' })];
    const { w, live } = await boot(rows, true, [], [], { summary: { provider:'chatgpt', conversationId:gpt, chatIds:[gpt] } });
    const write = clipboard(w);
    const row = firstRow(w), input = w.document.getElementById('chatInput') as HTMLTextAreaElement;
    input.value = 'Keep this draft';
    expect(copy(row)?.title).toBe('Copy message');
    expect(copy(row)?.nextElementSibling?.classList.contains('question-edit')).toBe(true);
    copy(row)!.click(); await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith('Hello\nworld');
    expect(copy(row)!.classList.contains('is-done')).toBe(true);
    expect(input.value).toBe('Keep this draft');
    expect(w.document.getElementById('editDraft')!.hidden).toBe(true);
    expect(live.sent).toHaveLength(0);
    expect(live.events).toEqual(rows);
  });

  it('copies a read-only worker message and a literal frame unchanged, never enabling Edit', async () => {
    const value = frame + 'This is literal user text';
    const { w, live } = await boot([question(1, value, { observedAuthored:true })], true, [], [], {
      summary: { provider:'chatgpt', conversationId:gpt, chatIds:[gpt], origin:{kind:'worker', fromSessionId:null, agentId:'worker-1', task:'A task'} }
    });
    const write = clipboard(w), row = firstRow(w);
    expect(row.querySelector('.question-edit')).toBeNull();
    copy(row)!.click(); await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith(value);
    expect(live.sent).toHaveLength(0);
  });

  it('keeps Gemini copy and Send a copy distinct, never labelling the latter Native Edit', async () => {
    const rows = [question(1, frame+'Gemini question', { conversationId:gemini, messageId:'user:query-1', source:'app',
      inputId:'input-1', inputDelivery:'confirmed', authoredText:'Gemini question' })];
    const { w, live } = await boot(rows, true, [], [], { summary:{ provider:'gemini', conversationId:gemini, chatIds:[gemini] } });
    const row = firstRow(w), write = clipboard(w);
    expect(row.querySelector('.question-edit')).toBeNull();
    expect(row.querySelector<HTMLButtonElement>('.question-resend')?.title).toBe('Send a copy');
    copy(row)!.click(); await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith('Gemini question');
    expect(live.sent).toHaveLength(0);
  });

  it('copies an earlier version without enabling Edit on the superseded message', async () => {
    const rows = [question(1,'Before'), question(2,'After',{messageId:q2, replaces:q1, replacesConfirmed:true})];
    const { w, live } = await boot(rows, true, [], [], {summary:{provider:'chatgpt',conversationId:gpt,chatIds:[gpt]}});
    const write=clipboard(w), fold=w.document.querySelector<HTMLDetailsElement>('#timeline > .earlier-version')!;
    expect(fold).toBeTruthy();
    fold.open=true; fold.dispatchEvent(new w.Event('toggle')); await settle();
    expect(fold.querySelector('.question-edit')).toBeNull();
    copy(fold)!.click(); await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith('Before');
    expect(live.sent).toHaveLength(0);
  });

  it('RC12: offers true Gemini Edit on both proven completed pairs, preserves draft and sends explicit native edit with exact branch path', async () => {
    const old='gemini-turn-uw9ycgmje8-14:message', response='gemini-turn-uw9ycgmje8-15:message', life='g-observed-life-1';
    const rows:SessionEvent[]=[question(1,'Earlier question',{conversationId:gemini,messageId:'user:earlier',turnId:'gemini-turn:earlier'}),
      {kind:'assistant_message',seq:2,origin:2,time:T0+2000,source:'extension',messageId:'assistant:earlier',turnId:'gemini-turn:earlier',message:text('Earlier answer'),final:true},
      question(3,'Tính 19 × 25',{conversationId:gemini,messageId:old,turnId:old.slice(0,-8),source:'extension',inputId:'old-input',inputDelivery:'confirmed',authoredText:'Tính 19 × 25'}),
      {kind:'assistant_message',seq:4,origin:4,time:T0+4000,source:'extension',messageId:response,turnId:life,message:text('19 × 25 = 475'),final:true},
      {kind:'turn_end',seq:5,time:T0+5000,source:'extension',turnId:life,outcome:'completed'}];
    const {w,live}=await boot(rows,true,[],[],{summary:{provider:'gemini',conversationId:gemini,chatIds:[gemini],lastTurnOutcome:'completed',
      timelineTurns:{[life]:{origin:3,time:T0+3000,questionId:old,endOrigin:5,endTime:T0+5000}},
      selectedModel:{conversationId:gemini,model:'gemini-flagship',reasoningEffort:'high',observedAt:T0}}});
    const draft=w.document.getElementById('chatInput') as HTMLTextAreaElement;
    draft.value='Keep draft';
    const edit=w.document.querySelector<HTMLButtonElement>(`#timeline [data-question-id="${old}"] .question-edit`)!;
    expect(w.document.querySelectorAll('#timeline .question-edit')).toHaveLength(2);
    expect(edit.closest('.ev-user_message')!.textContent).toContain('19 × 25');
    edit.click();await settle();expect(draft.value).toBe('Tính 19 × 25');
    draft.value='Tính 19 × 26';draft.dispatchEvent(new w.Event('input',{bubbles:true}));
    w.document.getElementById('composer')!.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
    await waitFor(()=>expect(live.sent).toHaveLength(1));
    expect(live.sent[0]).toMatchObject({provider:'gemini',text:'Tính 19 × 26',mode:'auto',edit:{provider:'gemini',conversationId:gemini,messageId:old,previousAssistantId:response,branchPath:['user:earlier','assistant:earlier',old,response]}});
    expect(live.sent[0]).not.toHaveProperty('geminiEditCopy');expect(draft.value).toBe('Keep draft');
  });

  it('folds only the exact displaced Gemini pair, not unrelated activity, and allows Copy of old version',async()=>{
    const old='gemini-turn-uw9ycgmje8-14:message',oldAnswer='gemini-turn-uw9ycgmje8-15:message',next='gemini-turn-wd8wgm8osd-2:message',nextAnswer='gemini-turn-wd8wgm8osd-3:message';
    const rows:SessionEvent[]=[question(1,'Tính 19 × 25',{conversationId:gemini,messageId:old,turnId:old.slice(0,-8)}),
      {kind:'assistant_message',seq:2,origin:2,time:T0+2000,source:'extension',messageId:oldAnswer,turnId:'old-life',message:text('19 × 25 = 475'),final:true},
      {kind:'agent_message',seq:3,time:T0+3000,source:'app',from:'worker-1',to:'prime',messageId:'unrelated-report',delivery:'delivered',message:text('Preserve unrelated report')},
      question(4,'Tính 19 × 26',{conversationId:gemini,messageId:next,turnId:next.slice(0,-8),replaces:old,replacesConfirmed:true,geminiEditReceipt:{replaces:old,previousAssistantId:oldAnswer,assistantMessageId:nextAnswer,turnId:next.slice(0,-8)}}),
      {kind:'assistant_message',seq:5,origin:5,time:T0+5000,source:'extension',messageId:nextAnswer,turnId:'new-life',message:text('19 × 26 = 494'),final:true}];
    const {w,live}=await boot(rows,true,[],[],{summary:{provider:'gemini',conversationId:gemini,chatIds:[gemini],lastTurnOutcome:'completed',
      timelineTurns:{'old-life':{origin:1,time:T0+1000,questionId:old,endOrigin:2,endTime:T0+2000},'new-life':{origin:4,time:T0+4000,questionId:next,endOrigin:5,endTime:T0+5000}}}});
    const timeline=w.document.querySelector('#timeline')!,fold=timeline.querySelector<HTMLDetailsElement>('.earlier-version')!,write=clipboard(w);
    expect(fold).toBeTruthy();expect(timeline.querySelectorAll(':scope > .ev-user_message')).toHaveLength(1);
    expect(timeline.querySelector(':scope > .ev-assistant_message')!.textContent).toContain('494');
    expect(timeline.textContent).toContain('Preserve unrelated report');
    fold.open=true;fold.dispatchEvent(new w.Event('toggle'));await settle();
    expect(fold.textContent).toContain('475');expect(fold.querySelector('.question-edit')).toBeNull();copy(fold)!.click();await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith('Tính 19 × 25');expect(live.sent).toHaveLength(0);expect(live.events).toEqual(rows);
  });

  it('does not copy collapsed unverified technical history by default', async () => {
    const wire='[[GF_CONTEXT:5]]rules[[/GF_CONTEXT]]Question## Local GemForge MCP tools (cos-mcp v1)Available tools (JSON):[{"surface":"core","name":"read"}]';
    const {w}=await boot([question(1,wire,{conversationId:gemini,messageId:'gemini-turn-testdoc-1:message'})],true,[],[],{
      summary:{provider:'gemini',conversationId:gemini,chatIds:[gemini],origin:null}});
    const row=firstRow(w);
    expect(row.querySelector('details.gemini-unverified-history')).toBeTruthy();
    expect(copy(row)).toBeNull();
  });

  it('projects the actual RC10 opening echo shape as inspectable uncertainty, not a second authored message', async () => {
    const wire = frame + 'Question';
    const raw = wire.replace(/\n/g,'') + '## Local GemForge MCP tools (cos-mcp v1)Available tools (JSON):[{"surface":"core","name":"read"}]';
    const rows = [question(1,wire,{source:'app',time:T0+3500,conversationId:undefined,messageId:'gemini-turn-testdoc-2:message',
      inputId:'opening',inputDelivery:'confirmed',authoredText:'Question'}),
      question(2,raw,{time:T0+1000,conversationId:gemini,messageId:'gemini-turn-testdoc-1:message',turnId:'gemini-turn-testdoc-1',observedAuthored:true})];
    const {w,live}=await boot(rows,true,[],[],{summary:{provider:'gemini',conversationId:gemini,chatIds:[gemini],origin:{kind:'desktop',fromSessionId:null,agentId:null,task:''}}});
    const timeline=w.document.querySelector('#timeline')!;
    const disclosure=timeline.querySelector<HTMLDetailsElement>('details.gemini-unverified-history')!;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector('summary')!.textContent).toContain('Possible transport echo');
    expect(disclosure.querySelector('.user-message-text')!.textContent).toBe(raw);
    const suspect=disclosure.closest('.ev-user_message')!;
    expect(suspect.querySelector('.said > b')!.textContent).toBe('Unverified capture');
    expect(copy(suspect)).toBeNull();
    expect(timeline.querySelectorAll('.said > .user-message-text')).toHaveLength(1);
    expect(live.events).toEqual(rows);
  });

  it('hides only the receipt-linked Gemini echo and preserves the authored message and later literal', async () => {
    const wire=frame+'Question';
    const raw=wire.replace(/\n/g,'')+'## Local GemForge MCP tools (cos-mcp v1)Available tools (JSON):[{"surface":"core","name":"read"}]';
    const alias='gemini-turn-testdoc-1:message';
    const rows=[question(1,raw,{conversationId:gemini,messageId:alias,turnId:'gemini-turn-testdoc-1',observedAuthored:true}),
      question(2,wire,{conversationId:gemini,messageId:'gemini-turn-testdoc-2:message',source:'extension',inputId:'opening',inputDelivery:'confirmed',authoredText:'Question',geminiObservedAlias:alias}),
      question(3,raw,{conversationId:gemini,messageId:'gemini-turn-testdoc-3:message',turnId:'gemini-turn-testdoc-3',observedAuthored:true})];
    const {w,live}=await boot(rows,true,[],[],{summary:{provider:'gemini',conversationId:gemini,chatIds:[gemini]}});
    const write=clipboard(w), visible=[...w.document.querySelectorAll('#timeline > .ev-user_message')];
    expect(visible).toHaveLength(2);
    expect(visible.map(row=>row.querySelector('.said > .user-message-text')?.textContent)).toEqual(['Question',raw]);
    copy(visible[0]!)!.click(); await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith('Question');
    expect(live.events).toEqual(rows);
    expect(live.sent).toHaveLength(0);
  });

  it('shows and copies the recorded GPT worker assignment, keeps actual report and never invents an assistant final', async () => {
    const rows=workerRows(), {w,live}=await boot(rows,true,[],[],{summary:workerSummary()});
    const row=firstRow(w), write=clipboard(w);
    expect(row.querySelector('.said > b')!.textContent).toBe('Assigned task');
    expect(row.querySelector('.said > .user-message-text')!.textContent).toBe(workerTask);
    const disclosure=row.querySelector<HTMLDetailsElement>('details.gemini-unverified-history')!;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector('.user-message-text')!.textContent).toBe(incompleteSetup);
    expect(row.querySelector('.question-edit')).toBeNull();
    copy(row)!.click(); await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith(workerTask);
    expect(w.document.querySelector('#timeline')!.textContent).toContain('391');
    expect(w.document.querySelector('#timeline .ev-assistant_message')).toBeNull();
    expect(live.events).toEqual(rows);
    expect(live.sent).toHaveLength(0);
  });

  it('copies a worker assignment in the read-only conversation dock without changing the prime draft', async () => {
    const rows: SessionEvent[]=[toolCall(1,'call'),{kind:'agent_message',source:'app',seq:2,time:T0+2000,from:'worker-1',to:'prime',messageId:'report',delivery:'delivered',message:text('391')}];
    const prime=summary(rows), worker=workerSummary();
    const {w,live}=await boot(rows,true,[],[],{sessions:[prime,worker]});
    const api=(w as any).api, original=api.getSession, write=clipboard(w);
    api.getSession=(id:string,options:unknown)=>id===worker.id?Promise.resolve({ok:true,data:{summary:worker,events:workerRows(),total:3,nextFrom:9}}):original(id,options);
    const draft=w.document.getElementById('chatInput') as HTMLTextAreaElement;
    draft.value='Keep prime draft'; draft.dispatchEvent(new w.Event('input'));
    w.document.querySelector<HTMLButtonElement>('#timeline .activity-workers')!.click(); await settle();
    w.document.querySelector<HTMLButtonElement>(`#workDockRight [data-worker-session="${worker.id}"]`)!.click(); await settle();
    w.document.querySelector<HTMLButtonElement>('#workDockRight .agent-panel-view[data-view="conversation"]')!.click();
    await waitFor(()=>expect(w.document.querySelector('#workDockRight .question-copy')).toBeTruthy());
    const row=w.document.querySelector('#workDockRight .ev-user_message')!;
    expect(row.querySelector('.said > .user-message-text')!.textContent).toBe(workerTask);
    expect(row.querySelector('.question-edit')).toBeNull();
    copy(row)!.click(); await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith(workerTask);
    expect(draft.value).toBe('Keep prime draft'); expect(live.sent).toHaveLength(0);
  });

  it('rejects a detached Copy control after switching sessions', async () => {
    const rows=[question(1,'Only this message')], first={...summary(rows),conversationId:gpt,chatIds:[gpt]};
    const other={...summary([]),id:'other-rc11',title:'Other',conversationId:'other'};
    const {w}=await boot(rows,true,[],[],{sessions:[first,other]});
    const write=clipboard(w), old=copy(firstRow(w))!;
    (w.document.querySelector(`#sessionList [data-id="${other.id}"]`) as HTMLElement).click(); await settle();
    old.click(); await settle(); expect(write).not.toHaveBeenCalled();
  });
});
