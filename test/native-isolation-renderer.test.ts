// Browserless DOM test of the actual Settings renderer, with its approved
// isolated main-config transaction. No GUI, provider or normal registrar.
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mountChat, waitFor } from './renderer-state.harness.js';
import { makeTempDir, removeTempDir } from './helpers.js';
import { prepareIsolationRun, readIsolationRun, guardIsolationConfig } from '../src/main/native-isolation.js';
import type { SettingsPatch } from '../src/preload/index.js';
vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), newTab: vi.fn(() => null),
  tabs: vi.fn(() => []), selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, {
  toggle: () => {}, isVisible: () => false, isReady: () => false,
  refresh: async () => {}, applyLibraryState: () => {}
}) }));
let dir:string;
beforeEach(async()=>{
  vi.resetModules();dir=await makeTempDir('gf-isolation-renderer-');
  // The shared browserless harness installs the document before importing the
  // renderer, but not the DOM Option constructor. Delegate to that document.
  vi.stubGlobal('Option', function(text = '', value = '') {
    const option = document.createElement('option');
    option.text = text; option.value = value; return option;
  });
});
afterEach(async()=>{vi.unstubAllGlobals();await removeTempDir(dir);});
it('real Settings renderer applies isolated state and persists only safe controls through main transaction',async()=>{
  const base=path.join(dir,'outputs','gf-g2-20261130');
  const unpacked=path.join(base,'candidate-isolation-v2','win-unpacked');
  const resources=path.join(unpacked,'resources'),executable=path.join(unpacked,'GemForge.exe');
  fs.mkdirSync(resources,{recursive:true});fs.mkdirSync(path.join(base,'native-isolation-runs-v2'));
  fs.writeFileSync(executable,'synthetic');fs.writeFileSync(path.join(resources,'app.asar'),'synthetic');
  const root=prepareIsolationRun(resources,executable);
  const run=readIsolationRun({argv:['--gf-isolated-root',root,'--gf-disconnected'],env:{},resources,executable,packaged:true,platform:'win32'});
  const cfg=await import('../src/main/config.js');
  cfg.initDisconnectedConfig(run,file=>guardIsolationConfig(run,file));await cfg.loadConfig();
  const {isolationState,saveIsolationSettings}=await import('../src/main/native-isolation-ipc.js');
  const state=()=>isolationState(run.id,50000,'2.1.54','a6a62eb67e95');
  const ok=<T>(data:T)=>Promise.resolve({ok:true as const,data});
  const refused=()=>Promise.resolve({ok:false as const,error:'Native isolation is disconnected'});
  const ready=vi.fn(()=>ok(true));
  const save=vi.fn(async(patch:SettingsPatch,base:SettingsPatch)=>{
    try{await saveIsolationSettings({patch,base});return ok(state());}
    catch{return refused();}
  });
  const connect=vi.fn(refused);
  const modelCatalog={state:'unavailable',models:[],requestedAt:null,observedAt:null};
  const mounted=await mountChat(state() as unknown as Record<string,unknown>,[],{
    getState:()=>ok(state()),saveSettings:save,nativeIsolationReady:ready,connect,
    getGeminiModels:()=>ok(modelCatalog),getChatModels:()=>ok(modelCatalog),
    geminiEnrollmentStatus:()=>ok({pro:false,ultra:false,education:false,paused:true,slots:[],activeSlots:{pro:null,ultra:null,education:null},selectedSlot:null}),
    listProjects:()=>ok([{id:run.id,name:'Synthetic',path:run.project,createdAt:run.createdAt}]),
    listSessions:()=>ok({sessions:[],activeId:null,blocked:[],approval:[],recoveryStopped:[],pressure:[],total:0,nextCursor:null}),
    chatGroups:()=>ok({version:1,groups:[],members:{}}),petsList:()=>ok({pets:[]}),
    petsOverlayState:()=>ok({visible:false,ready:false,activeCount:0,activityCount:0}),
    listSkills:()=>ok([]),listManagedSkills:()=>ok([]),refreshUpdate:refused
  });
  const w=mounted.window;
  const el=<T extends HTMLElement>(id:string)=>w.document.getElementById(id) as T;
  await waitFor(()=>expect(ready).toHaveBeenCalledTimes(1));
  expect(el<HTMLButtonElement>('sidebarConnection').disabled).toBe(true);
  expect(el<HTMLInputElement>('projectLockSetting')).toMatchObject({checked:true,disabled:true});
  expect(el<HTMLInputElement>('secretsShield')).toMatchObject({checked:true,disabled:true});
  el<HTMLButtonElement>('sidebarConnection').click();expect(connect).not.toHaveBeenCalled();
  const change=(id:string,value:boolean)=>{
    const input=el<HTMLInputElement>(id);expect(input.disabled).toBe(false);
    input.checked=value;input.dispatchEvent(new w.Event('change',{bubbles:true}));
  };
  change('geminiWorkerFirst',true);change('geminiContextMode',true);
  await waitFor(()=>expect(cfg.getConfig().ui).toMatchObject({geminiWorkerFirst:true,geminiContextMode:true,projectLock:true,secretsShield:true}));
  const theme=el<HTMLSelectElement>('appearanceTheme');theme.value='light';theme.dispatchEvent(new w.Event('change',{bubbles:true}));
  await waitFor(()=>expect(cfg.getConfig().ui.theme).toBe('light'));
  expect(save).toHaveBeenCalledTimes(3);
  expect(JSON.parse(fs.readFileSync(path.join(run.userData,'config.json'),'utf8')).ui).toMatchObject({theme:'light',geminiWorkerFirst:true,geminiContextMode:true,projectLock:true,secretsShield:true});
});
