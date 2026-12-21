import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { Config } from '../src/shared/types.js';
import { defaultAppearance } from '../src/shared/appearance.js';
import { makeTempDir, removeTempDir, DIR_LINK } from './helpers.js';
import {
  prepareIsolationRun, readIsolationRun, validateIsolationTree, claimIsolationInstance,
  copyIsolationExtension, guardIsolationConfig, isolationPortAllowed, assertIsolationPlain,
  ISOLATION_BUILD, isolationRefusalMessage, type IsolationRun, type IsolationAppPaths,
  type IsolationRefusalStage
} from '../src/main/native-isolation.js';

// No Electron process or browser is launched. The main runtime below uses a
// stub Electron API, actual filesystem and actual loopback-only diagnostic HTTP.
const electron = vi.hoisted(() => ({
  app: {} as Record<string, unknown>, BrowserWindow: vi.fn(),
  ipcMain: {} as Record<string, unknown>, session: {} as Record<string, unknown>
}));
vi.mock('electron', () => electron);
let dir: string, resources: string, executable: string, parent: string, root: string, run: IsolationRun;
const packageVersion = (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const read = (args: Partial<Parameters<typeof readIsolationRun>[0]> = {}) => readIsolationRun({
  argv: ['--gf-isolated-root', root, '--gf-disconnected'], env: {},
  resources, executable, packaged: true, platform: 'win32', ...args
});
const write = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value));
beforeEach(async () => {
  vi.resetModules();
  dir = await makeTempDir('gf-isolation-');
  const base = path.join(dir, 'outputs', 'gf-g2-20261130');
  const unpacked = path.join(base, 'candidate-isolation-v2', 'win-unpacked');
  resources = path.join(unpacked, 'resources');
  executable = path.join(unpacked, 'GemForge.exe');
  parent = path.join(base, 'native-isolation-runs-v2');
  fs.mkdirSync(path.join(resources, 'extension'), { recursive: true });
  fs.mkdirSync(parent);
  fs.writeFileSync(executable, 'synthetic executable, never launched');
  fs.writeFileSync(path.join(resources, 'app.asar'), 'synthetic archive');
  fs.writeFileSync(path.join(resources, 'extension', 'manifest.json'), '{"manifest_version":3}');
  fs.writeFileSync(path.join(resources, 'extension', 'build-stamp.txt'), 'a6a62eb67e95\n');
  fs.writeFileSync(path.join(resources, 'extension', 'background.js'), 'synthetic bytes');
  root = prepareIsolationRun(resources, executable, id, 12345);
  run = read();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await removeTempDir(dir);
});

describe('isolation bootstrap', () => {
  it('validates exact deployment/run marker and returns immutable distinct paths', () => {
    expect(Object.isFrozen(run)).toBe(true);
    expect(new Set([run.userData, run.sessionData, run.logs, run.crashDumps, run.temp, run.project, run.evidence]).size).toBe(7);
    expect(run.id).toBe(id);
    expect(() => validateIsolationTree(run)).not.toThrow();
    expect(() => prepareIsolationRun(resources, executable, id, 12345)).toThrow();
  });
  it.each([
    [], ['--gf-disconnected'], ['--gf-isolated-root','relative','--gf-disconnected'],
    ['--gf-isolated-root','__ROOT__','--gf-connected'],
    ['--gf-isolated-root','__ROOT__','--gf-disconnected','--gf-disconnected'],
    ['--gf-isolated-root','__ROOT__','--gf-disconnected','--no-sandbox'],
    ['--gf-isolated-root','__ROOT__','--gf-disconnected','--user-data-dir=other']
  ].map(argv=>({argv})))('rejects bad argv %#', ({argv}) => {
    expect(() => read({ argv: argv.map(a => a === '__ROOT__' ? root : a) })).toThrow();
  });
  it.each(['COS_GEMINI_STAGING','COS_GEMINI_STAGING_DATA','CLF_BRIDGE_PORTS','NODE_OPTIONS','NODE_PATH',
    'ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','ELECTRON_NO_ASAR','ELECTRON_EXTRA_LAUNCH_ARGS','ELECTRON_LOG_FILE'])(
    'rejects inherited override %s', key => expect(() => read({ env: { [key.toLowerCase()]: '1' } })).toThrow()
  );
  it('rejects unapproved root before reading marker; no ordinary fallback', () => {
    const outside = path.join(dir, id);
    fs.mkdirSync(outside);
    const spy = vi.spyOn(fs, 'readFileSync');
    expect(() => read({ argv: ['--gf-isolated-root', outside, '--gf-disconnected'] })).toThrow();
    expect(spy.mock.calls.some(call => String(call[0]).startsWith(outside))).toBe(false);
    expect(() => read({ packaged: false })).toThrow();
    expect(() => read({ platform: 'linux' })).toThrow();
    expect(() => read({ executable: path.join(dir,'GemForge.exe') })).toThrow();
    expect(() => read({ argv: ['--gf-isolated-root', root + path.sep + '..' + path.sep + id, '--gf-disconnected'] })).toThrow();
  });
  it('reports fixed admission stages and rejects the frozen v1 deployment/run parents', () => {
    const stage = (action: () => unknown, code: IsolationRefusalStage) => {
      let caught = false;
      try { action(); } catch (error) {
        caught = true;
        expect(isolationRefusalMessage(error, 'ADMISSION')).toBe('NATIVE_ISOLATION_REFUSED:' + code);
      }
      expect(caught).toBe(true);
    };
    stage(() => read({ packaged:false }), 'PLATFORM');
    stage(() => read({ env:{ NODE_OPTIONS:'sensitive-fixture-value' } }), 'ENVIRONMENT');
    stage(() => read({ argv:[] }), 'ARGUMENTS');
    const base=path.dirname(parent);
    const oldCandidate=path.join(base,'candidate-isolation-v1','win-unpacked');
    stage(() => read({ resources:path.join(oldCandidate,'resources'),executable:path.join(oldCandidate,'GemForge.exe') }), 'DEPLOYMENT');
    stage(() => read({ argv:['--gf-isolated-root',path.join(base,'native-isolation-runs',id),'--gf-disconnected'] }), 'RUN_ROOT');
    fs.writeFileSync(path.join(root,'isolation-run.json'),'invalid sensitive-fixture-value');
    stage(() => read(), 'MARKER');
    expect(isolationRefusalMessage(new Error('sensitive-fixture-value'), 'TREE')).toBe('NATIVE_ISOLATION_REFUSED:TREE');
  });
  it('rejects marker identity, extra fields and unsafe path aliases', () => {
    const file = path.join(root,'isolation-run.json');
    const original = JSON.parse(fs.readFileSync(file,'utf8'));
    for (const patch of [{build:'other'}, {mode:'connected'}, {runId:'other'}, {root:dir}, {extra:true}, {createdAt:-1}]) {
      write(file,{...original,...patch});
      expect(() => read()).toThrow();
    }
    write(file,original);
    if (process.platform === 'win32') {
      for (const p of [root+':stream', '\\\\server\\share\\'+id, '\\\\?\\'+root, root+'.', root+' ']) {
        expect(() => read({argv:['--gf-isolated-root',p,'--gf-disconnected']})).toThrow();
      }
    }
  });
  it('rejects linked directories, hardlinked files and replaced root', () => {
    const target = path.join(dir,'canary'); fs.mkdirSync(target);
    fs.symlinkSync(target,path.join(run.project,'junction'),DIR_LINK);
    expect(() => validateIsolationTree(run)).toThrow();
    fs.unlinkSync(path.join(run.project,'junction'));
    const original = path.join(target,'canary.txt'); fs.writeFileSync(original,'canary');
    const linked = path.join(run.project,'hardlink.txt'); fs.linkSync(original,linked);
    expect(() => validateIsolationTree(run)).toThrow();
    fs.unlinkSync(linked);
    fs.renameSync(root,root+'-old');
    fs.mkdirSync(root);
    expect(() => validateIsolationTree(run)).toThrow();
    expect(fs.readFileSync(original,'utf8')).toBe('canary');
  });
  it('sets and verifies all paths before lock; bad path or ready app never requests lock', () => {
    const calls: string[] = [];
    const values = new Map<string,string>();
    const fake: IsolationAppPaths = {
      isReady:()=>false,setName:n=>{calls.push(n);},setPath:(n,p)=>{calls.push('set:'+n);values.set(n,p);},
      getPath:n=>{calls.push('get:'+n);return values.get(n)!;},
      requestSingleInstanceLock: data => { calls.push('lock'); expect(data).toEqual({build:ISOLATION_BUILD,runId:id}); return false; }
    };
    expect(claimIsolationInstance(fake,run)).toBe(false);
    expect(calls).toEqual(['GemForge',...['userData','sessionData','logs','crashDumps','temp'].flatMap(n=>['set:'+n,'get:'+n]),'lock']);
    calls.length=0;
    expect(()=>claimIsolationInstance({...fake,isReady:()=>true},run)).toThrow();
    expect(calls).toEqual([]);
    expect(()=>claimIsolationInstance({...fake,getPath:()=>dir},run)).toThrow();
    expect(calls).not.toContain('lock');
  });
  it.runIf(process.platform === 'win32')('only accepts the exact transient native lockfile under a successful primary claim', () => {
    const file=path.join(run.userData,'lockfile');
    const values=new Map<string,string>();
    const lock=vi.fn(()=>{fs.writeFileSync(file,'',{flag:'wx'});return true;});
    const fake: IsolationAppPaths = {
      isReady:()=>false,setName:vi.fn(),setPath:(n,p)=>{values.set(n,p);},
      getPath:n=>values.get(n)!,requestSingleInstanceLock:lock
    };
    expect(claimIsolationInstance(fake,run)).toBe(true);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(()=>validateIsolationTree(run,true)).not.toThrow();
    expect(()=>validateIsolationTree(run)).toThrow();
    fs.writeFileSync(file,'foreign');
    expect(()=>validateIsolationTree(run,true)).toThrow();
    expect(()=>claimIsolationInstance(fake,run)).toThrow();
    expect(lock).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(file,'utf8')).toBe('foreign');
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    expect(()=>claimIsolationInstance(fake,run)).toThrow();
    expect(()=>validateIsolationTree(run,true)).toThrow();
    fs.rmdirSync(file);
    const source=path.join(run.project,'unrelated');
    fs.writeFileSync(source,'');
    fs.linkSync(source,file);
    expect(()=>claimIsolationInstance(fake,run)).toThrow();
    expect(()=>validateIsolationTree(run,true)).toThrow();
    fs.unlinkSync(file);
    fs.writeFileSync(path.join(run.userData,'LOCKFILE'),'');
    expect(()=>claimIsolationInstance(fake,run)).toThrow();
    expect(()=>validateIsolationTree(run,true)).toThrow();
    expect(lock).toHaveBeenCalledTimes(1);
  });
  it('refuses foreign stores, queue or uncommitted config and never rewrites them', () => {
    const foreign = path.join(run.userData,'secrets.bin');
    fs.writeFileSync(foreign,'synthetic-canary');
    expect(()=>validateIsolationTree(run)).toThrow();
    expect(fs.readFileSync(foreign,'utf8')).toBe('synthetic-canary');
    fs.unlinkSync(foreign);
    fs.mkdirSync(path.join(run.userData,'state'));
    fs.writeFileSync(path.join(run.userData,'state','queue.json'),'[]');
    expect(()=>validateIsolationTree(run)).toThrow();
    const tmp=path.join(run.userData,'config.json.tmp'); fs.writeFileSync(tmp,'interrupted');
    expect(()=>guardIsolationConfig(run,path.join(run.userData,'config.json'))).toThrow();
    expect(fs.readFileSync(tmp,'utf8')).toBe('interrupted');
  });
  it('materializes exact extension, restarts idempotently and refuses stale/tampered copy', () => {
    const receipt=copyIsolationExtension(run);
    expect(receipt.stamp).toBe('a6a62eb67e95');
    expect(receipt.path).toBe(path.join(run.userData,'extension'));
    expect(copyIsolationExtension(run)).toEqual(receipt);
    fs.writeFileSync(path.join(receipt.path,'background.js'),'tamper');
    expect(()=>copyIsolationExtension(run)).toThrow();
    expect(fs.readFileSync(path.join(receipt.path,'background.js'),'utf8')).toBe('tamper');
    expect(fs.readFileSync(path.join(resources,'extension','background.js'),'utf8')).toBe('synthetic bytes');
  });
});

describe.runIf(process.platform === 'win32')('actual disconnected entry with stub Electron', () => {
  const unsafeEnvKeys=[
    'COS_GEMINI_STAGING','COS_GEMINI_STAGING_DATA','CLF_BRIDGE_PORTS','ELECTRON_RENDERER_URL',
    'ELECTRON_RUN_AS_NODE','ELECTRON_NO_ASAR','NODE_OPTIONS','NODE_PATH','ELECTRON_EXTRA_LAUNCH_ARGS',
    'ELECTRON_DISABLE_SECURITY_WARNINGS','ELECTRON_ENABLE_LOGGING','ELECTRON_LOG_FILE','ELECTRON_ENABLE_STACK_DUMPING'
  ];
  const originalDescriptors=new Map<string,PropertyDescriptor | undefined>();
  function stubProcess(key:string,value:unknown) {
    if (!originalDescriptors.has(key)) originalDescriptors.set(key,Object.getOwnPropertyDescriptor(process,key));
    Object.defineProperty(process,key,{configurable:true,writable:true,value});
  }
  function entryFixture(primary=true, afterClaim:()=>void=()=>{}) {
    stubProcess('argv',[executable,'--gf-isolated-root',root,'--gf-disconnected']);
    stubProcess('execPath',executable);
    stubProcess('resourcesPath',resources);
    for(const key of unsafeEnvKeys) vi.stubEnv(key,undefined);
    for(const key of ['TEMP','TMP','TMPDIR']) vi.stubEnv(key,process.env[key]);
    const chdir=vi.spyOn(process,'chdir').mockImplementation(()=>{});
    const log=vi.spyOn(console,'error').mockImplementation(()=>{});
    const exit=vi.fn(), switches=vi.fn(), runtime=vi.fn(async(_run:IsolationRun)=>{});
    const runtimeLoaded=vi.fn();
    const values=new Map<string,string>();
    const lock=vi.fn(()=>{
      if(primary)fs.writeFileSync(path.join(run.userData,'lockfile'),'',{flag:'wx'});
      afterClaim();return primary;
    });
    Object.assign(electron.app,{
      isPackaged:true,isReady:()=>false,setName:vi.fn(),
      setPath:(name:string,value:string)=>values.set(name,value),
      getPath:(name:string)=>values.get(name),
      requestSingleInstanceLock:lock,exit,commandLine:{appendSwitch:switches}
    });
    vi.doMock('../src/main/native-isolation-runtime.js',()=>{
      runtimeLoaded();return {startIsolationRuntime:runtime};
    });
    return {chdir,log,exit,switches,runtime,runtimeLoaded,lock};
  }
  afterEach(()=>{
    vi.doUnmock('../src/main/native-isolation-runtime.js');
    vi.unstubAllEnvs();
    for(const [key,descriptor] of originalDescriptors) {
      if(descriptor)Object.defineProperty(process,key,descriptor);
      else Reflect.deleteProperty(process,key);
    }
    originalDescriptors.clear();
  });
  it('claims the exact run, tolerates only its native lockfile and defers runtime behind all guards', async()=>{
    const fake=entryFixture();
    await import('../src/main/native-isolation-entry.js');
    await vi.waitFor(()=>expect(fake.runtime).toHaveBeenCalledTimes(1));
    expect(fake.lock).toHaveBeenCalledWith({build:ISOLATION_BUILD,runId:id});
    expect(fake.runtime.mock.calls[0]?.[0]).toEqual(run);
    expect(fake.chdir).toHaveBeenCalledWith(run.root);
    expect(fake.switches.mock.calls).toEqual([['disable-background-networking'],['disable-component-update']]);
    expect(fake.runtimeLoaded.mock.invocationCallOrder[0]).toBeGreaterThan(fake.switches.mock.invocationCallOrder[1]!);
    expect(process.env.TEMP).toBe(run.temp);
    expect(process.env.TMP).toBe(run.temp);
    expect(process.env.TMPDIR).toBe(run.temp);
    expect(fake.exit).not.toHaveBeenCalled();
    expect(fake.log).not.toHaveBeenCalled();
  });
  it('secondary exits zero without initializing stores or importing runtime', async()=>{
    fs.writeFileSync(path.join(run.userData,'lockfile'),'');
    const fake=entryFixture(false);
    await import('../src/main/native-isolation-entry.js');
    expect(fake.exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(fake.runtimeLoaded).not.toHaveBeenCalled();
    expect(fake.chdir).not.toHaveBeenCalled();
    expect(fake.switches).not.toHaveBeenCalled();
    expect(fake.log).not.toHaveBeenCalled();
    expect(fs.readdirSync(run.userData)).toEqual(['lockfile']);
  });
  it('refuses malformed preexisting native lockfile before requesting the lock', async()=>{
    fs.writeFileSync(path.join(run.userData,'lockfile'),'sensitive-fixture-value');
    const fake=entryFixture();
    await import('../src/main/native-isolation-entry.js');
    expect(fake.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(fake.log.mock.calls).toEqual([['NATIVE_ISOLATION_REFUSED:CLAIM_LOCKFILE']]);
    expect(fake.lock).not.toHaveBeenCalled();
    expect(fake.runtimeLoaded).not.toHaveBeenCalled();
  });
  it('refuses any extra store created at claim without importing runtime', async()=>{
    const fake=entryFixture(true,()=>fs.writeFileSync(path.join(run.userData,'foreign'),'sensitive-fixture-value'));
    await import('../src/main/native-isolation-entry.js');
    expect(fake.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(fake.log.mock.calls).toEqual([['NATIVE_ISOLATION_REFUSED:TREE']]);
    expect(fake.chdir).not.toHaveBeenCalled();
    expect(fake.runtimeLoaded).not.toHaveBeenCalled();
  });
  it.each(['ARGUMENTS','ENVIRONMENT'])('reports sanitized %s refusal before any lock attempt', async code=>{
    const fake=entryFixture();
    if(code==='ENVIRONMENT')vi.stubEnv('NODE_OPTIONS','sensitive-fixture-value');
    else stubProcess('argv',[executable,'--gf-isolated-root',root,'sensitive-fixture-value']);
    await import('../src/main/native-isolation-entry.js');
    expect(fake.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(fake.log.mock.calls).toEqual([['NATIVE_ISOLATION_REFUSED:'+code]]);
    expect(fake.lock).not.toHaveBeenCalled();
    expect(fake.runtimeLoaded).not.toHaveBeenCalled();
  });
  it('reports an unexpected deferred runtime error without leaking its contents', async()=>{
    const fake=entryFixture();
    fake.runtime.mockRejectedValueOnce(new Error('sensitive-fixture-value'));
    await import('../src/main/native-isolation-entry.js');
    await vi.waitFor(()=>expect(fake.exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(fake.log.mock.calls).toEqual([['NATIVE_ISOLATION_REFUSED:RUNTIME_IMPORT']]);
  });
  it('preserves a fixed runtime refusal stage through the deferred entry catch', async()=>{
    const fake=entryFixture();
    const {isolationStageError}=await import('../src/main/native-isolation.js');
    fake.runtime.mockRejectedValueOnce(isolationStageError('RUNTIME_CONFIG'));
    await import('../src/main/native-isolation-entry.js');
    await vi.waitFor(()=>expect(fake.exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(fake.log.mock.calls).toEqual([['NATIVE_ISOLATION_REFUSED:RUNTIME_CONFIG']]);
  });
});

async function initConfig() {
  const cfg=await import('../src/main/config.js');
  cfg.initDisconnectedConfig(run,file=>guardIsolationConfig(run,file));
  await cfg.loadConfig();
  return cfg;
}
const configFile = () => path.join(run.userData,'config.json');
describe('central isolated config and actual registered IPC', () => {
  it('isolated configuration is restrictive, immutable, and saved preferences round-trip', async () => {
    const cfg=await initConfig();
    const c=cfg.getConfig();
    expect(c.readOnly).toBe(true);
    expect(c.roots).toEqual([{name:'project',path:run.project}]);
    expect(c.ui).toMatchObject({projectLock:true,secretsShield:true,autoConnect:false,geminiQuotaAutopilot:false,
      autoContinue:false,autoRefreshPlugins:false,ghostBrowserMode:false,keepAwake:false,localAppUsage:false});
    expect(c.multiAgent.enabled).toBe(false);
    expect(c.controlApi.enabled).toBe(false);
    expect(Object.isFrozen(c.ui)).toBe(true);
    expect(()=>cfg.initConfigPath(dir)).toThrow();
    expect(()=>cfg.initDisconnectedConfig(run,()=>{})).toThrow();
    const next=await cfg.updateConfig(old=>({...old,ui:{...old.ui,theme:'light',geminiContextMode:true,appearance:defaultAppearance()}}));
    expect(next.ui.theme).toBe('light');
    vi.resetModules();
    const restarted=await initConfig();
    expect(restarted.getConfig()).toEqual(next);
  });
  it('rejects scope, Shield, Lock, capability, hooks, root, credentials, and malformed disk without mutation', async () => {
    const cfg=await initConfig();
    const before=fs.readFileSync(configFile(),'utf8');
    const attempts: Array<(c:Config)=>unknown> = [
      c=>({...c,readOnly:false}),c=>({...c,roots:[]}),
      c=>({...c,roots:[{name:'outside',path:dir}]}),
      c=>({...c,capabilities:{...c.capabilities,command:true}}),
      c=>({...c,ui:{...c.ui,projectLock:false}}),c=>({...c,ui:{...c.ui,secretsShield:false}}),
      c=>({...c,ui:{...c.ui,autoConnect:true}}),c=>({...c,ui:{...c.ui,chatBrowser:'cos'}}),
      c=>({...c,ui:{...c.ui,geminiQuotaAutopilot:true}}),
      c=>({...c,ui:{...c.ui,geminiContextMode:'yes'}}),
      c=>({...c,ui:{...c.ui,geminiCodeMode:true}}),
      c=>({...c,controlApi:{enabled:true,allowActions:true}}),
      c=>({...c,setupProfiles:[{id:'x',name:'x',tunnelId:'x',desktopTunnelId:'',pluginsTunnelId:''}]}),
      c=>({...c,unknown:'x'})
    ];
    for(const mutate of attempts) {
      await expect(cfg.updateConfig(c=>mutate(c) as Config)).rejects.toThrow();
      expect(fs.readFileSync(configFile(),'utf8')).toBe(before);
    }
    const hook=vi.fn();
    await expect(cfg.updateConfig(c=>c,hook)).rejects.toThrow();
    await expect(cfg.updateConfig(c=>c,undefined,hook)).rejects.toThrow();
    expect(hook).not.toHaveBeenCalled();
    const damaged=JSON.parse(before); damaged.ui.projectLock=false; write(configFile(),damaged);
    vi.resetModules();
    const restarted=await import('../src/main/config.js');
    restarted.initDisconnectedConfig(run,file=>guardIsolationConfig(run,file));
    await expect(restarted.loadConfig()).rejects.toThrow();
    expect(JSON.parse(fs.readFileSync(configFile(),'utf8')).ui.projectLock).toBe(false);
  });
  it('uses real IPC registrations, denies other channels/senders and stale snapshots, drains before close', async () => {
    const cfg=await initConfig();
    const {registerIsolationIpc,isolationSettingsSnapshot,isolationState}=await import('../src/main/native-isolation-ipc.js');
    const {isolationProject}=await import('../src/main/native-isolation-runtime.js');
    const project=isolationProject(run);
    const rendererIndex=path.join(resources,'renderer','index.html');
    const frame={url:pathToFileURL(rendererIndex).href};
    const webContents={mainFrame:frame,isDestroyed:()=>false,getZoomFactor:()=>1.17,setZoomFactor:vi.fn()};
    const owner={webContents,isDestroyed:()=>false} as unknown as BrowserWindow;
    const event={sender:webContents,senderFrame:frame} as unknown as IpcMainInvokeEvent;
    const handlers=new Map<string,(event:IpcMainInvokeEvent,payload?:unknown)=>unknown>();
    const ipc=registerIsolationIpc({ipc:{
      handle:(channel,handler)=>{handlers.set(channel,handler);},
      removeHandler:channel=>{handlers.delete(channel);}
    },getWindow:()=>owner,rendererIndex,state:()=>isolationState(id,50000,'2.1.54','a6a62eb67e95'),project,log:()=>[]});
    try {
      const invoke=async (name:string,payload?:unknown,e=event)=>await handlers.get(name)!(e,payload);
      expect(await invoke('state:get')).toMatchObject({ok:true,data:{nativeIsolation:{mode:'disconnected'},bridge:{running:false,paired:false}}});
      expect(await invoke('projects:list')).toMatchObject({ok:true,data:[project]});
      for(const channel of ['connection:connect','secret:set','gemini:enrollmentStart','sessions:sendInput','bridge:unpair',
        'projects:secrets-shield','projects:related-set','roots:add','settings:importApply','plugins:install','workspaceTerminal:request',
        'dictation:start','agentOutput:request','update:install','skills:githubImport','link:open']) expect(handlers.has(channel)).toBe(false);
      expect(await invoke('state:get',{},event)).toMatchObject({ok:false});
      expect(await invoke('state:get',undefined,{...event,senderFrame:{...frame}} as unknown as IpcMainInvokeEvent)).toMatchObject({ok:false});
      expect(await invoke('state:get',undefined,{...event,sender:{} as typeof event.sender})).toMatchObject({ok:false});
      expect(await invoke('sessions:list',{projectId:'foreign'})).toMatchObject({ok:false});
      expect(await invoke('sessions:list',{projectId:id,limit:10})).toMatchObject({ok:true,data:{sessions:[],total:0}});
      const base=structuredClone(isolationSettingsSnapshot(cfg.getConfig()));
      const patch={...base,ui:{...base.ui,geminiWorkerFirst:true}};
      const before=fs.readFileSync(configFile(),'utf8');
      for(const bad of [{...patch,readOnly:false},{...patch,ui:{...patch.ui,secretsShield:false}},
        {...patch,ui:{...patch.ui,projectLock:false}},{...patch,ui:{...patch.ui,autoConnect:true}},
        {...patch,ui:{...patch.ui,geminiCodeMode:true}},
        {...patch,controlApi:{enabled:true,allowActions:true}},{...patch,foreign:true}]) {
        expect(await invoke('settings:save',{base,patch:bad})).toMatchObject({ok:false});
        expect(fs.readFileSync(configFile(),'utf8')).toBe(before);
      }
      expect(await invoke('settings:save',{base,patch})).toMatchObject({ok:true,data:{config:{ui:{geminiWorkerFirst:true}}}});
      expect(await invoke('settings:save',{base,patch})).toMatchObject({ok:false});
      const next=structuredClone(isolationSettingsSnapshot(cfg.getConfig()));
      const valid={...next,ui:{...next.ui,geminiContextMode:true}};
      expect(await invoke('settings:save',{base:next,patch:valid})).toMatchObject({ok:true});
      const saved=fs.readFileSync(configFile(),'utf8');
      expect(saved).not.toBe(before);
      const retained=handlers.get('settings:save')!;
      await ipc.close();
      expect(handlers.size).toBe(0);
      expect(await retained(event,{base:next,patch:valid})).toMatchObject({ok:false});
      expect(fs.readFileSync(configFile(),'utf8')).toBe(saved);
    } finally {await ipc.close();}
  });
  it('refuses an injected project Shield override and preserves bytes', async () => {
    const {isolationProject}=await import('../src/main/native-isolation-runtime.js');
    const p=isolationProject(run);
    const file=path.join(run.userData,'state','projects.json');
    write(file,[{...p,secretsShieldOff:true}]);
    expect(()=>isolationProject(run)).toThrow();
    expect(JSON.parse(fs.readFileSync(file,'utf8'))[0].secretsShieldOff).toBe(true);
  });
});

async function request(port:number, url:string, method='GET', headers:Record<string,string>={}) {
  return new Promise<{status:number|undefined; body:string; headers:http.IncomingHttpHeaders}>((resolve,reject)=>{
    const req=http.request({hostname:'127.0.0.1',port,path:url,method,headers,agent:false},res=>{
      let body='';res.setEncoding('utf8');res.on('data',s=>body+=s);
      res.on('end',()=>resolve({status:res.statusCode,body,headers:res.headers}));
    });req.on('error',reject);req.setTimeout(3000,()=>req.destroy(new Error('timeout')));req.end();
  });
}
describe('real disconnected diagnostic and renderer request guard', () => {
  it('excludes all reserved ports and rejects invalid values', () => {
    for(const n of [8765,18765,38765,28765,29765,39765]) for(let i=0;i<5;i++) expect(isolationPortAllowed(n+i)).toBe(false);
    for(const n of [0,-1,65536,48765,1.5,NaN]) expect(isolationPortAllowed(n)).toBe(false);
    expect(isolationPortAllowed(50000)).toBe(true);
  });
  it('real HTTP only diagnostic GET, rejects normal routes/browser/body/mutations and closes owned listener', async () => {
    const {startIsolationDiagnostic,ISOLATION_STATUS_PATH}=await import('../src/main/native-isolation-runtime.js');
    const server=await startIsolationDiagnostic(id);
    const {port}=server;
    try {
      expect(isolationPortAllowed(port)).toBe(true);
      const answer=await request(port,ISOLATION_STATUS_PATH);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({app:'gemforge',version:packageVersion,bridge:15,build:ISOLATION_BUILD,mode:'disconnected',runId:id,paired:false,diagnosticOnly:true});
      expect(answer.headers['access-control-allow-origin']).toBeUndefined();
      for(const route of ['/hello','/pair','/commands','/activity','/gemini/enroll','/upload','/wake','/status',ISOLATION_STATUS_PATH+'?x=1'])
        expect((await request(port,route)).status).toBe(403);
      for(const method of ['POST','PUT','DELETE','OPTIONS','HEAD']) expect((await request(port,ISOLATION_STATUS_PATH,method)).status).toBe(403);
      const headers: Record<string,string>[] = [{Origin:'chrome-extension://fake'},{Origin:'null'},{Referer:'http://localhost/'},
        {'Sec-Fetch-Mode':'cors'},{Host:'localhost:'+port},{'Content-Length':'0'}];
      for(const h of headers)
        expect((await request(port,ISOLATION_STATUS_PATH,'GET',h)).status).toBe(403);
      const upgrade=await new Promise<string>((resolve,reject)=>{
        const socket=net.connect(port,'127.0.0.1',()=>socket.write('GET /wake HTTP/1.1\r\nHost: 127.0.0.1:'+port+'\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
        let data='';socket.setTimeout(3000,()=>socket.destroy(new Error('timeout')));
        socket.on('data',b=>data+=b.toString());socket.on('error',reject);socket.on('close',()=>resolve(data));
      });
      expect(upgrade).not.toContain('101 Switching Protocols');
    } finally {await server.close();}
    await expect(request(port,ISOLATION_STATUS_PATH)).rejects.toThrow();
  });
  it('rejects assigned port admission and leaves no listener', async () => {
    const {startIsolationDiagnostic}=await import('../src/main/native-isolation-runtime.js');
    let rejected=0;
    await expect(startIsolationDiagnostic(id,p=>{rejected=p;return false;})).rejects.toThrow();
    expect(rejected).toBeGreaterThan(0);
    await expect(request(rejected,'/native-isolation/status')).rejects.toThrow();
  });
  it('network/external local paths and uploads denied; app assets and local data images allowed', async () => {
    const {isolationRendererRequest: allow,ISOLATION_CSP}=await import('../src/main/native-isolation-runtime.js');
    const renderer=path.join(resources,'renderer');
    expect(allow(pathToFileURL(path.join(renderer,'index.html')).href,'GET','mainFrame',renderer)).toBe(true);
    expect(allow('data:image/png;base64,AA==','GET','image',renderer)).toBe(true);
    for(const url of ['https://images.openai.com/static-rsc-x/foo','http://127.0.0.1:50000/native-isolation/status',
      pathToFileURL(path.join(dir,'outside.txt')).href,'file://foreign/share/index.html','data:text/html,hello'])
      expect(allow(url,'GET','mainFrame',renderer)).toBe(false);
    expect(allow(pathToFileURL(path.join(renderer,'index.html')).href,'POST','mainFrame',renderer)).toBe(false);
    expect(ISOLATION_CSP).not.toContain('images.openai.com');
    expect(ISOLATION_CSP).toContain("connect-src 'none'");
    expect(()=>assertIsolationPlain(run.userData,'directory')).not.toThrow();
  });
});

describe('isolated lifecycle with stub Electron and real diagnostic listener', () => {
  function fakeRuntime() {
    const events = new EventEmitter();
    const windowEvents = new EventEmitter();
    const webEvents = new EventEmitter();
    const handlers = new Map<string, (event:IpcMainInvokeEvent,payload?:unknown)=>unknown>();
    const frame = {url:''};
    const webContents = Object.assign(webEvents,{
      mainFrame:frame,isDestroyed:()=>false,setWindowOpenHandler:vi.fn(),
      getZoomFactor:()=>1.17,setZoomFactor:vi.fn()
    });
    const owner = Object.assign(windowEvents,{
      webContents,isDestroyed:()=>false,isMinimized:()=>false,removeMenu:vi.fn(),
      restore:vi.fn(),show:vi.fn(),focus:vi.fn(),
      loadFile:vi.fn(async (file:string)=>{frame.url=pathToFileURL(file).href;})
    });
    const event={sender:webContents,senderFrame:frame} as unknown as IpcMainInvokeEvent;
    const quit=vi.fn(()=>{
      events.emit('before-quit');
      const preventDefault=vi.fn();
      events.emit('will-quit',{preventDefault});
    });
    Object.assign(electron.app,{
      on:events.on.bind(events), whenReady:async()=>{}, getPath:(name:keyof IsolationRun)=>run[name],
      quit,exit:vi.fn()
    });
    Object.assign(electron.session,{defaultSession:{
      webRequest:{onBeforeRequest:vi.fn(),onHeadersReceived:vi.fn()},
      setPermissionRequestHandler:vi.fn(),setPermissionCheckHandler:vi.fn(),setDevicePermissionHandler:vi.fn(),on:vi.fn()
    }});
    Object.assign(electron.ipcMain,{
      handle:(channel:string,fn:(event:IpcMainInvokeEvent,payload?:unknown)=>unknown)=>{handlers.set(channel,fn);},
      removeHandler:(channel:string)=>{handlers.delete(channel);}
    });
    electron.BrowserWindow.mockImplementation(function(){return owner;});
    const invoke=(name:string,payload?:unknown)=>Promise.resolve(handlers.get(name)!(event,payload));
    const receipts=()=>fs.readdirSync(run.evidence).map(name=>JSON.parse(fs.readFileSync(path.join(run.evidence,name),'utf8')));
    return {events,owner,webContents,frame,handlers,invoke,quit,receipts};
  }
  it('does not show or publish startup until trusted renderer acknowledgment; closes owned resources', async()=>{
    const fake=fakeRuntime();
    const {startIsolationRuntime,ISOLATION_STATUS_PATH}=await import('../src/main/native-isolation-runtime.js');
    const boot=startIsolationRuntime(run);
    await vi.waitFor(()=>expect(fake.owner.loadFile).toHaveBeenCalledTimes(1));
    const state=await fake.invoke('state:get') as {ok:boolean;data:{nativeIsolation:{diagnosticPort:number}}};
    const port=state.data.nativeIsolation.diagnosticPort;
    try {
      expect(fake.receipts()).toEqual([]);
      expect(fake.owner.show).not.toHaveBeenCalled();
      fake.events.emit('second-instance',{},[],dir,{build:ISOLATION_BUILD,runId:id});
      expect(fake.owner.show).not.toHaveBeenCalled();
      expect((await request(port,ISOLATION_STATUS_PATH)).status).toBe(200);
      expect(await fake.invoke('nativeIsolation:rendererReady')).toEqual({ok:true,data:true});
      await boot;
      expect(fake.receipts()).toMatchObject([{phase:'startup',rendererReady:true,osContainmentProof:false,projectLock:true,secretsShield:true}]);
      expect(fake.owner.show).toHaveBeenCalledTimes(1);
      expect(await fake.invoke('nativeIsolation:rendererReady')).toMatchObject({ok:false});
      fake.events.emit('second-instance',{},[],dir,{build:ISOLATION_BUILD,runId:'foreign'});
      expect(fake.owner.show).toHaveBeenCalledTimes(1);
      fake.events.emit('second-instance',{},[],dir,{build:ISOLATION_BUILD,runId:id});
      expect(fake.owner.show).toHaveBeenCalledTimes(2);
    } finally {
      fake.quit();
      await vi.waitFor(()=>expect(fake.quit).toHaveBeenCalledTimes(2));
    }
    expect(fake.handlers.size).toBe(0);
    expect(fake.receipts().find(r=>r.phase==='shutdown')).toMatchObject({diagnosticClosed:true,ipcClosed:true,startupCompleted:true,rendererFailed:false});
    await expect(request(port,ISOLATION_STATUS_PATH)).rejects.toThrow();
  });
  it('quit while renderer readiness pending records incomplete startup and closes listener without showing', async()=>{
    const fake=fakeRuntime();
    const {startIsolationRuntime,ISOLATION_STATUS_PATH}=await import('../src/main/native-isolation-runtime.js');
    const boot=startIsolationRuntime(run);
    await vi.waitFor(()=>expect(fake.owner.loadFile).toHaveBeenCalledTimes(1));
    expect(await fake.invoke('nativeIsolation:rendererReady')).toMatchObject({ok:false});
    const state=await fake.invoke('state:get') as {data:{nativeIsolation:{diagnosticPort:number}}};
    const port=state.data.nativeIsolation.diagnosticPort;
    fake.quit();
    await boot;
    await vi.waitFor(()=>expect(fake.quit).toHaveBeenCalledTimes(2));
    expect(fake.owner.show).not.toHaveBeenCalled();
    expect(fake.receipts()).toMatchObject([{phase:'shutdown',startupCompleted:false,diagnosticClosed:true,ipcClosed:true}]);
    expect(fake.handlers.size).toBe(0);
    await expect(request(port,ISOLATION_STATUS_PATH)).rejects.toThrow();
  });
  it('quit after acknowledged renderer but hung navigation closes listener and never completes startup', async()=>{
    const fake=fakeRuntime();
    fake.owner.loadFile.mockImplementation(async(file:string)=>{
      fake.frame.url=pathToFileURL(file).href;
      await new Promise<void>(()=>{});
    });
    const {startIsolationRuntime,ISOLATION_STATUS_PATH}=await import('../src/main/native-isolation-runtime.js');
    const boot=startIsolationRuntime(run);
    await vi.waitFor(()=>expect(fake.owner.loadFile).toHaveBeenCalledTimes(1));
    const state=await fake.invoke('state:get') as {data:{nativeIsolation:{diagnosticPort:number}}};
    const port=state.data.nativeIsolation.diagnosticPort;
    expect(await fake.invoke('nativeIsolation:rendererReady')).toEqual({ok:true,data:true});
    fake.quit();
    await boot;
    await vi.waitFor(()=>expect(fake.quit).toHaveBeenCalledTimes(2));
    expect(fake.owner.show).not.toHaveBeenCalled();
    expect(fake.receipts()).toMatchObject([{phase:'shutdown',startupCompleted:false,diagnosticClosed:true,ipcClosed:true}]);
    expect(fake.handlers.size).toBe(0);
    await expect(request(port,ISOLATION_STATUS_PATH)).rejects.toThrow();
  });
  it('startup deadline bounds navigation even after renderer acknowledgment', async()=>{
    const fake=fakeRuntime();
    fake.owner.loadFile.mockImplementation(async(file:string)=>{
      fake.frame.url=pathToFileURL(file).href;
      await new Promise<void>(()=>{});
    });
    const {startIsolationRuntime,ISOLATION_STATUS_PATH}=await import('../src/main/native-isolation-runtime.js');
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const boot=startIsolationRuntime(run);
    const settled=boot.then(()=>null,error=>error);
    let port=0;
    try {
      await vi.waitFor(()=>expect(fake.owner.loadFile).toHaveBeenCalledTimes(1));
      const state=await fake.invoke('state:get') as {data:{nativeIsolation:{diagnosticPort:number}}};
      port=state.data.nativeIsolation.diagnosticPort;
      expect(await fake.invoke('nativeIsolation:rendererReady')).toEqual({ok:true,data:true});
      await vi.advanceTimersByTimeAsync(15000);
      expect(await settled).toBeInstanceOf(Error);
      expect(fake.owner.show).not.toHaveBeenCalled();
      expect(fake.receipts()).toEqual([]);
      expect(fake.handlers.size).toBe(0);
    } finally {vi.useRealTimers();}
    expect(port).toBeGreaterThan(0);
    await expect(request(port,ISOLATION_STATUS_PATH)).rejects.toThrow();
  });
});
