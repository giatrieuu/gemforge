import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { createSession, initSessionStore, resetSessionStoreForTests, moveSessionProject } from '../src/main/session/store.js';
import { addProject, assignSessionProject } from '../src/main/projects.js';
import { initProjectMemoryPath } from '../src/main/project-memory.js';
import { resetWorkspaces } from '../src/main/workspace.js';
import { createDirectSurfaceDispatcher } from '../src/main/mcp/tools.js';
import { withInboundRequestId, createInboundTiming } from '../src/main/mcp/inbound.js';
import { observeRequestCorrelation, resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import { makeTempDir, removeTempDir, writeTree } from './helpers.js';
import { encodeRangeWire, restoreRangeWire, RANGE_LEGEND } from '../src/main/project-evidence-codec.js';
import * as evidence from '../src/main/project-evidence.js';
import type { ToolResult } from '../src/main/mcp/kernel.js';

let dir='',root='',sessionId='',conversationId='';
async function setup(files:Record<string,string>,flag=true){
  dir=await makeTempDir('gf-m9b-evidence-');root=path.join(dir,'fixture');await fs.mkdir(root);
  initConfigPath(dir);initDurableStore(dir);initSessionStore(dir);initProjectMemoryPath(path.join(dir,'userdata'));resetWorkspaces();
  await saveConfig({...defaultConfig(),capabilities:{...DEFAULT_CAPABILITIES,read:true,search:true},
    roots:[{name:'fixture',path:root}],ui:{...defaultConfig().ui,projectLock:true,secretsShield:true,projectIntelligenceV1:flag}});
  conversationId=randomUUID().replace(/-/g,'').slice(0,16);
  sessionId=(await createSession({conversationId,provider:'gemini',title:'Synthetic M9b'})).id;
  await assignSessionProject(sessionId,(await addProject(root)).id);
  await writeTree(root,files);
}
async function call(name:string,args:Record<string,unknown>,signal?:AbortSignal,identity=true) {
  const cfg=getConfig();
  const dispatch=createDirectSurfaceDispatcher({roots:cfg.roots,caps:cfg.capabilities,readOnly:false,agentTools:false,sessionTools:false},'core');
  const requestId='wfr_'+randomUUID().replace(/-/g,'');
  if(identity)expect(observeRequestCorrelation({requestId,conversationId,sessionId,messageId:randomUUID(),tool:name,observedAt:Date.now()})).toBe('stored');
  const timing=createInboundTiming();
  const envelope=await withInboundRequestId(requestId,()=>dispatch.callTool(name,args,signal),timing,undefined,false,false,signal);
  const r=(envelope as {result?:ToolResult}).result;
  return {r,text:r?.content.map(x=>'text' in x?String(x.text):'').join('\n')??JSON.stringify(envelope),envelope,timing};
}
afterEach(async()=>{
  vi.restoreAllMocks();resetCorrelationRegistryForTests();initProjectMemoryPath(null);resetSessionStoreForTests();resetDurableForTests();resetWorkspaces();
  if(dir)await removeTempDir(dir);dir='';
});
const files={'a-entry.ts':"import { admit as check } from './z-guard.js';\nexport function start(reservation: Reservation) {\n return check(reservation);\n}\n",
  'z-guard.ts':'export function admit(value: Reservation) {\n if (value.revoked) return false;\n return true;\n}\n'};
const args={path:'/fixture',query:'start',symbol:'start',intent:'verification',max_bytes:24576};
it('real direct dispatcher produces dependency closure and only confirmed same-scope receipt reuse',async()=>{
  await setup(files);
  const a=await call('project_evidence',args);expect(a.r?.isError,a.text).not.toBe(true);expect(a.text).toContain('@@ /fixture/z-guard.ts');expect(a.text).toContain('value.revoked');
  const receipt=/Receipt: ([a-f0-9]{64})/.exec(a.text)?.[1];expect(receipt).toBeTruthy();
  const b=await call('project_evidence',{...args,known_receipt:receipt});expect(b.text).toContain('unchanged verified evidence');
  const c=await call('project_evidence',{...args,known_receipt:'0'.repeat(64)});expect(c.text).toContain('value.revoked');
  const other=randomUUID().replace(/-/g,'').slice(0,16);
  conversationId=other;sessionId=(await createSession({conversationId,provider:'gemini',title:'Other synthetic'})).id;
  await assignSessionProject(sessionId,(await addProject(root)).id);
  const d=await call('project_evidence',{...args,known_receipt:receipt});expect(d.text).toContain('value.revoked');expect(d.text).not.toContain('unchanged verified evidence');
});
it.each(['mutate','rename','delete','revoke','unbind','cancel','cancel-falsy'])('dispatcher refuses %s after grouping before delivery',async fault=>{
  await setup(files);
  const actual=evidence.retrieveProjectEvidence, controller=new AbortController();
  vi.spyOn(evidence,'retrieveProjectEvidence').mockImplementationOnce(async(...params)=>{
    const tx=await actual(...params);
    const dep=path.join(root,'z-guard.ts');
    if(fault==='mutate'){const st=await fs.stat(dep);await fs.writeFile(dep,files['z-guard.ts'].replace('false','true '));await fs.utimes(dep,st.atime,st.mtime);}
    if(fault==='rename')await fs.rename(dep,dep+'.bak');
    if(fault==='delete')await fs.unlink(dep);
    if(fault==='revoke')await saveConfig({...getConfig(),roots:[]});
    if(fault==='unbind')await moveSessionProject(sessionId,null);
    if(fault==='cancel')controller.abort();
    if(fault==='cancel-falsy')controller.abort(false);
    return tx;
  });
  const r=await call('project_evidence',args,controller.signal);
  expect(r.r?.isError,r.text).toBe(true);expect(r.text).not.toContain('value.revoked');
});
it('flag off does not expose grouped tool; project outside scope is denied',async()=>{
  await setup(files,false);
  const off=await call('project_evidence',args);
  expect(off.text).toContain('not found');
  await saveConfig({...getConfig(),ui:{...getConfig().ui,projectIntelligenceV1:true}});
  const denied=await call('project_evidence',{...args,path:'/fixture/../'});
  expect(denied.r?.isError).toBe(true);
});
it('counted codec preserves literal headers, tabs, Unicode, blank rows and exact numbers',()=>{
  const rows=Array.from({length:500},(_,i)=>String(i+1)+'\t'+['@@ fake','@ 1-500','🐢 Tiếng Việt','', '\tvalue', 'line\r'][i%6]);
  const legacy='L0: grouped test\n@@ /fixture/é.ts\n'+rows.join('\n')+'\n';
  const encoded=encodeRangeWire(legacy);expect(encoded).not.toBeNull();
  expect(encoded!.wire).toContain(RANGE_LEGEND);
  expect(Buffer.from(restoreRangeWire(encoded!.wire))).toEqual(Buffer.from(legacy));
  expect(encoded!.proof.savedBytes).toBeGreaterThan(0);
  expect(()=>restoreRangeWire(encoded!.wire.replace('@ 1-500','@ 1-99999999'))).toThrow('INVALID_RANGE_WIRE');
  expect(()=>encodeRangeWire('L0: grouped test\n@@ a\n2\ta\n1\tb\n')).toThrow('INVALID_RANGE_WIRE');
});

it('eligible complete grouped evidence encodes and independently restores through the real dispatcher',async()=>{
  const lines=['export function start() {','  let total = 0;',...Array.from({length:180},(_,i)=>'  // start literal '+i+' café 🐢'),'  return total;','}'];
  await setup({'a.ts':lines.join('\n')+'\n'});
  const r=await call('project_evidence',{...args,intent:'verification'});
  expect(r.r?.isError,r.text).not.toBe(true);
  const first=(r.r!.content[0] as {text:string}).text;
  expect(first).toContain(RANGE_LEGEND);
  const decoded=restoreRangeWire(first);
  expect(decoded).not.toEqual(first);
  for(const row of decoded.split('\n')) {
    const m=/^(\d+)\t(.*)$/.exec(row);
    if(m)expect(m[2]).toBe(lines[Number(m[1])-1]);
  }
});


it('recovery pairs imported receiver operations before optional closure',async()=>{
  const body=["import { tracker } from './tracker.js';","export function inspect(){ return tracker.peek(); }",...Array.from({length:120},()=> '// neutral spacer'),"export function finish(){ tracker.commit(); }"];
  await setup({'entry.ts':body.join('\n')+'\n','tracker.ts':'export const tracker = { peek(){ return 1; }, commit(){ return 2; } };\n'});
  const r=await call('project_evidence',{...args,query:'Inspect tracker peek state',symbol:undefined,intent:'inspect',max_bytes:65536});
  expect(r.r?.isError,r.text).not.toBe(true);
  expect(restoreRangeWire(r.text)).toContain('tracker.commit()');
});
it('retains the end of a function beyond the former 65 line cutoff',async()=>{
  const lines=['export function finalizeRecord(input: number) {',...Array.from({length:95},()=> '  // preserve control flow'), '  if (!input) throw Error("denied");', '  return input;', '}'];
  await setup({'long.ts':lines.join('\n')+'\n'});
  const r=await call('project_evidence',{...args,query:'finalizeRecord',symbol:'finalizeRecord',intent:'lookup',max_bytes:65536});
  expect(r.r?.isError,r.text).not.toBe(true);
  expect(restoreRangeWire(r.text)).toContain('if (!input)');
});
it('local closure retains the imported guard it newly exposes',async()=>{
  await setup({'entry.ts':"import { guard } from './guard.js';\nexport function launch(){ return helper(); }\n"+'// spacer\n'.repeat(70)+"function helper(){ return guard(); }\n",
   'guard.ts':"export function guard(){ return 'scope-confirmed'; }\n"});
  const r=await call('project_evidence',{...args,query:'launch',symbol:'launch',intent:'lookup',max_bytes:65536});
  expect(r.r?.isError,r.text).not.toBe(true);
  expect(restoreRangeWire(r.text)).toContain('scope-confirmed');
});

it('held-out literal decoys and a late non-retained true symbol keep the actual guard',async()=>{
  const filler='// '+'p'.repeat(190)+'\n';
  const large=filler.repeat(8500);
  const source:Record<string,string>={};
  for(let i=0;i<5;i++)source['a'+i+'.ts']=large;
  source['a0.ts']='// function finalInvoice() is a decoy\n'+large;
  source['z.ts']='/* '+ 'x'.repeat(400)+' */ export function finalInvoice(value: number) {\n if (value <= 0) throw Error("invoice denied");\n return value;\n}\n';
  await setup(source);
  const r=await call('project_evidence',{...args,query:'finalInvoice',symbol:'finalInvoice',intent:'lookup',max_bytes:98304});
  expect(r.r?.isError,r.text).not.toBe(true);
  const decoded=restoreRangeWire(r.text);
  expect(decoded).toContain('@@ /fixture/z.ts');
  expect(decoded).toContain('invoice denied');
});

it('held-out shared barrel closure retains a newly exposed imported helper and guard',async()=>{
  const entry="import { permit as $gate } from './barrel.js';\nexport function invoiceA(){ return $gate(); }\n"+
    '// neutral spacer\n'.repeat(220)+"export function invoiceB(){ return $gate(); }\n";
  const leaf="import { confirmInvoice } from './helper.js';\nexport function admit(){ return confirmInvoice(); }\n";
  const guard='export function confirmInvoice(){\n if (\n  !authorized\n  || cancelled\n ) return "denied";\n return "confirmed";\n}\n';
  await setup({'entry.ts':entry,'barrel.ts':"export { admit as permit } from './leaf.js';\n",'leaf.ts':leaf,'helper.ts':guard});
  const r=await call('project_evidence',{...args,query:'Trace invoice gate calls invoiceA invoiceB',symbol:undefined,intent:'dependency',max_bytes:98304});
  expect(r.r?.isError,r.text).not.toBe(true);
  const d=restoreRangeWire(r.text);
  for(const s of ['invoiceA()','invoiceB()','admit as permit','confirmInvoice()','|| cancelled'])expect(d).toContain(s);
});

it.each(['same-size','epoch'])('held-out known receipt is refused on %s change between delivery checks',async fault=>{
  await setup(files);
  const first=await call('project_evidence',args);
  const receipt=/Receipt: ([a-f0-9]{64})/.exec(first.text)?.[1];
  expect(receipt).toBeTruthy();
  const original=await addProject(root);
  const actual=evidence.retrieveProjectEvidence;
  vi.spyOn(evidence,'retrieveProjectEvidence').mockImplementationOnce(async(...params)=>{
    const tx=await actual(...params),validate=tx.validate;
    let checks=0;
    tx.validate=async()=>{
      await validate();
      if(++checks!==1)return;
      if(fault==='epoch'){
        await moveSessionProject(sessionId,null);
        await assignSessionProject(sessionId,original.id);
      }else{
        const dep=path.join(root,'z-guard.ts'),st=await fs.stat(dep);
        await fs.writeFile(dep,files['z-guard.ts'].replace('false','true '));
        await fs.utimes(dep,st.atime,st.mtime);
      }
    };
    return tx;
  });
  const result=await call('project_evidence',{...args,known_receipt:receipt});
  expect(result.r?.isError,result.text).toBe(true);
  expect(result.text).not.toContain('unchanged verified evidence');
  expect(result.text).not.toContain('value.revoked');
});

it('held-out blind symptom preserves the real distant guard around a misleading multiline literal',async()=>{
  const source=[
    'export function processPayment(invoice: Invoice) {',
    ' if (!invoice.allowed) return "blocked";',
    ...Array.from({length:50},()=> ' // unrelated spacer'),
    ' const sample = `',
    'function fake() {',
    'literal duplicate invoice after retry',
    '}`;',
    ...Array.from({length:50},()=> ' // unrelated spacer'),
    'function nested() { return invoice; }',
    ' if (invoice.retry) markProcessed(invoice);',
    ' // duplicate invoice after retry',
    ' return nested();',
    '}',
    ...Array.from({length:140},()=> '// unrelated filler')
  ].join('\n')+'\n';
  await setup({'payment.ts':source,'caller.ts':'import { processPayment } from "./payment.js";\nexport const run = () => processPayment(invoice);\n'});
  const r=await call('project_evidence',{...args,query:'duplicate invoice after retry',symbol:undefined,intent:'inspect',max_bytes:98304});
  expect(r.r?.isError,r.text).not.toBe(true);
  const d=restoreRangeWire(r.text);
  expect(d).toContain('!invoice.allowed');
  expect(d).toContain('markProcessed(invoice)');
});
