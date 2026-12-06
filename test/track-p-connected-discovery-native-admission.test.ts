import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { encodeTrackPNativeBootDescriptor, type TrackPNativeBootDescriptor, type TrackPNativeRole,
  type TrackPNativeVariant } from '../src/main/track-p-connected-native-manifest.js';
import { getTrackPNativeFixturePolicy, trackPNativeDescriptorName,
  trackPNativeReceiptName } from '../src/main/track-p-connected-native-layout.js';
import { TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE } from '../src/main/track-p-connected-policy.js';
import { buildTrackPNativeReceiptPublication as publication, decodeTrackPNativeReceipt as decodeReceipt } from '../src/main/track-p-connected-native-receipts.js';

const REFUSED = 'TRACK_P_DISCOVERY_NATIVE_ADMISSION_REFUSED';
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const boots = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333'] as const;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const exeBytes = Buffer.from('RI-D5a synthetic executable data, not PE');
const asarBytes = Buffer.from('RI-D5a synthetic archive data, not ASAR');
// These prior fixture receipt bytes are deliberately opaque. A local read
// and digest do NOT validate launcher acceptance or prior process/Job exit.
const priorStartup = Buffer.from('synthetic prior startup bytes');
const priorShutdown = Buffer.from('synthetic prior shutdown bytes');
const mocked = vi.hoisted(() => ({ app: {} as Record<string, unknown>, proc: {} as Record<string, unknown> }));
vi.mock('electron', () => ({ app: mocked.app }));
vi.mock('node:process', () => ({ default: mocked.proc }));
vi.mock('original-fs', async () => ({ default: (await vi.importActual<{ default: typeof fs }>('node:fs')).default }));
let dir: string;
beforeEach(async () => {
  vi.resetModules();
  dir = fs.realpathSync.native(await makeTempDir('gf-track-p-discovery-native-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (dir) await removeTempDir(dir);
});

function fixture(role: TrackPNativeRole = 'primary', variant: TrackPNativeVariant = 'discovery') {
  const stageBase = path.join(dir, 'outputs', 'gf-g2-20261130');
  const root = path.join(stageBase, 'native-pragmatic-runs-v1', id);
  const candidate = path.join(stageBase, 'candidate-pragmatic-v1', 'win-unpacked');
  const resources = path.join(candidate, 'resources');
  const runtime = path.join(root, 'runtime');
  const paths = {
    stageBase, candidate, resources, executable: path.join(candidate, 'GemForge.exe'), asar: path.join(resources, 'app.asar'),
    root, marker: path.join(root, 'track-p-run.json'), userData: path.join(runtime, 'userData'),
    sessionData: path.join(runtime, 'sessionData'), logs: path.join(runtime, 'logs'),
    crashDumps: path.join(runtime, 'crashDumps'), temp: path.join(runtime, 'temp'),
    project: path.join(root, 'synthetic-project'), evidence: path.join(root, 'evidence'),
    localAppData: path.join(stageBase, 'track-p', 'runtime-integration', 'custody', id, 'localAppData')
  };
  for (const p of [resources, paths.userData, paths.sessionData, paths.logs, paths.crashDumps, paths.temp,
    paths.project, paths.evidence, paths.localAppData]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(paths.executable, exeBytes, { flag: 'wx' });
  fs.writeFileSync(paths.asar, asarBytes, { flag: 'wx' });
  const marker = Buffer.from(JSON.stringify({ schema: 1, build: TRACK_P_CONNECTED_BUILD, mode: 'connected',
    runId: id, root, createdAt: 1764547200000 }));
  fs.writeFileSync(paths.marker, marker, { flag: 'wx' });
  const SystemRoot = 'S:\\Windows';
  const env = { SystemRoot, WINDIR: SystemRoot, SystemDrive: 'S:', OS: 'Windows_NT' as const,
    PROCESSOR_ARCHITECTURE: 'AMD64' as const, NUMBER_OF_PROCESSORS: '12', ComSpec: SystemRoot + '\\System32\\cmd.exe',
    PATH: [SystemRoot + '\\System32', SystemRoot, SystemRoot + '\\System32\\Wbem'].join(';'),
    LOCALAPPDATA: paths.localAppData, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp };
  const policy = getTrackPNativeFixturePolicy(variant);
  const makeDescriptor = (r: TrackPNativeRole): TrackPNativeBootDescriptor => {
    const sequence = ({ primary: 1, secondary: 2, restart: 3 } as const)[r];
    const bootId = boots[sequence - 1]!;
    const preferences = variant === 'runtime' ? { revision: 0, sha256: 'e'.repeat(64), bytes: 100 } : null;
    return { schema: 1, artifactPin: { schema: 1, build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE,
        variant, policyId: policy.id, policySha256: policy.digest, artifactManifestSha256: 'a'.repeat(64),
        exeSha256: sha(exeBytes), asarSha256: sha(asarBytes), treeSha256: 'd'.repeat(64),
        fileCount: 2, totalBytes: exeBytes.length + asarBytes.length },
      runId: id, bootId, role: r, sequence, priorBootIds: boots.slice(0, sequence - 1),
      pid: 4240 + sequence, creationFileTime: String(133800000001234560n + BigInt(sequence)),
      marker: { createdAt: 1764547200000, byteLength: marker.length, sha256: sha(marker) },
      preferences, paths, argv: ['--gf-track-p-root', root, '--gf-connected'], cwd: root, env,
      descriptorName: trackPNativeDescriptorName(r), startupReceiptName: r === 'secondary' ? null : trackPNativeReceiptName(bootId, 'startup'),
      shutdownReceiptName: r === 'secondary' ? null : trackPNativeReceiptName(bootId, 'shutdown'),
      previousExit: r === 'restart' ? { bootId: boots[0], shutdownReceiptName: trackPNativeReceiptName(boots[0], 'shutdown'),
        shutdownSha256: sha(priorShutdown), closedLayoutSha256: '2'.repeat(64), exitCode: 0, jobActive: 0,
        ambiguousEffect: false, preferences } : null };
  };
  const descriptorFile = (r: TrackPNativeRole) => path.join(root, trackPNativeDescriptorName(r));
  const putDescriptor = (d: TrackPNativeBootDescriptor) => fs.writeFileSync(descriptorFile(d.role), encodeTrackPNativeBootDescriptor(d));
  const d = makeDescriptor(role);
  putDescriptor(d);
  if (role !== 'primary') {
    putDescriptor(makeDescriptor('primary'));
    fs.writeFileSync(path.join(root, trackPNativeReceiptName(boots[0], 'startup')), priorStartup, { flag: 'wx' });
  }
  if (role === 'secondary') fs.writeFileSync(path.join(paths.userData, 'lockfile'), '', { flag: 'wx' });
  if (role === 'restart') {
    putDescriptor(makeDescriptor('secondary'));
    fs.writeFileSync(path.join(root, trackPNativeReceiptName(boots[0], 'shutdown')), priorShutdown, { flag: 'wx' });
  }
  const launch = { pid: d.pid, platform: 'win32', arch: 'x64', packaged: true, execPath: paths.executable,
    resourcesPath: paths.resources, argv: [paths.executable, ...d.argv], cwd: root, env: { ...env } };
  return { d, paths, marker, launch, putDescriptor, makeDescriptor, descriptorFile };
}

const keys = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
const appName = 'GemForge Track P Connected';
type Native = typeof import('../src/main/track-p-connected-discovery-native-admission.js');
type Owner = import('../src/main/track-p-connected-discovery-native-admission.js').TrackPDiscoveryNativeOwner;
function refuse(work: () => unknown) { expect(work).toThrow(REFUSED); }

async function setup(role: TrackPNativeRole = 'primary', variant: TrackPNativeVariant = 'discovery') {
  const f = fixture(role, variant), lock = path.join(f.paths.userData, 'lockfile');
  let ready = false, name = '';
  const slots = new Map<string, string>(), events: string[] = [];
  const app = {
    isPackaged: true,
    isReady: vi.fn(() => ready),
    setName: vi.fn((v: string) => { name = v; events.push('name'); }),
    getName: vi.fn(() => name),
    setPath: vi.fn((k: string,v: string) => { slots.set(k,v); events.push(k); }),
    getPath: vi.fn((k: string) => slots.get(k)),
    requestSingleInstanceLock: vi.fn((_data: unknown) => {
      events.push('claim');
      if (role === 'secondary') return false;
      fs.writeFileSync(lock, '', { flag: 'wx' });
      return true;
    })
  };
  for (const k of Object.keys(mocked.app)) delete mocked.app[k];
  Object.assign(mocked.app, app);
  for (const k of Object.keys(mocked.proc)) delete mocked.proc[k];
  Object.assign(mocked.proc, {
    ...f.launch, versions: { electron: '44.3.0' }, type: 'browser', defaultApp: false,
    cwd: () => f.launch.cwd
  });
  const mod: Native = await import('../src/main/track-p-connected-discovery-native-admission.js');
  return { ...f, mod, lock, app, slots, events, ready: (v: boolean) => { ready = v; },
    setName: (v: string) => { name = v; } };
}
function noEffects(f: Awaited<ReturnType<typeof setup>>) {
  expect(f.app.setName).not.toHaveBeenCalled();
  expect(f.app.setPath).not.toHaveBeenCalled();
  expect(f.app.requestSingleInstanceLock).not.toHaveBeenCalled();
}
describe.skipIf(process.platform !== 'win32')('RI-D5a actual native source under module mocks only', () => {
  it.each(['primary', 'secondary', 'restart'] as const)('exact %s, metadata-only lock and one stream per selected deployment', async role => {
    const f = await setup(role);
    const originalOpen = fs.openSync, opened: unknown[] = [];
    vi.spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      if (args[1] === 'r') {
        opened.push(args[0]);
        if (args[0] === f.lock) throw Object.assign(new Error('held content denied'), { code: 'EBUSY' });
      }
      return originalOpen(...args);
    }) as typeof fs.openSync);
    const result = f.mod.admitTrackPDiscoveryNative();
    expect(result.kind).toBe(role);
    expect(f.app.setName).toHaveBeenCalledExactlyOnceWith(appName);
    expect(f.app.setPath.mock.calls).toEqual(keys.map(k=>[k,f.paths[k]]));
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledExactlyOnceWith({
      build: TRACK_P_CONNECTED_BUILD, lane: TRACK_P_CONNECTED_LANE, runId: id
    });
    expect(f.events).toEqual(['name', ...keys, 'claim']);
    expect(opened).not.toContain(f.lock);
    expect(opened.filter(x=>x===f.paths.executable)).toHaveLength(1);
    expect(opened.filter(x=>x===f.paths.asar)).toHaveLength(1);
    if (result.kind === 'secondary') {
      expect(result).toEqual({kind:'secondary'});
    } else {
      expect(Object.isFrozen(result.owner)).toBe(true);
      refuse(()=>f.mod.consumeTrackPDiscoveryNativeOwner({} as Owner));
      const match = f.mod.consumeTrackPDiscoveryNativeOwner(result.owner);
      expect(match.descriptorClaims).toEqual(f.d);
      expect(Object.values(match.limitations).every(v=>v===false)).toBe(true);
      f.ready(true);
      f.mod.reproveTrackPDiscoveryNativeBeforeWindow(result.owner);
      expect(opened.filter(x=>x===f.paths.executable)).toHaveLength(1);
      expect(opened.filter(x=>x===f.paths.asar)).toHaveLength(1);
      expect(opened).not.toContain(f.lock);
      refuse(()=>f.mod.consumeTrackPDiscoveryNativeOwner(result.owner));
      refuse(()=>f.mod.reproveTrackPDiscoveryNativeBeforeWindow(result.owner));
    }
    refuse(()=>f.mod.admitTrackPDiscoveryNative());
    expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(f.lock)).toBe(true);
  });

  it.each(['no-electron','renderer','default-app','arch','platform','not-packaged','env-extra','env-case','argv','cwd','pid','resource'] as const)(
    'rejects %s before target IO or app effects', async mode => {
      const f = await setup(), stat = vi.spyOn(fs,'lstatSync');
      if(mode==='no-electron') mocked.proc.versions={};
      if(mode==='renderer') mocked.proc.type='renderer';
      if(mode==='default-app') mocked.proc.defaultApp=true;
      if(mode==='arch') mocked.proc.arch='arm64';
      if(mode==='platform') mocked.proc.platform='linux';
      if(mode==='not-packaged') mocked.app.isPackaged=false;
      if(mode==='env-extra') mocked.proc.env={...f.launch.env, APPDATA:'C:\\Foreign'};
      if(mode==='env-case') { const {TEMP,...other}=f.launch.env; mocked.proc.env={...other,temp:TEMP}; }
      if(mode==='argv') mocked.proc.argv=[...f.launch.argv,'--extra'];
      if(mode==='cwd') mocked.proc.cwd=()=>f.paths.stageBase;
      if(mode==='pid') mocked.proc.pid=0;
      if(mode==='resource') mocked.proc.resourcesPath=f.paths.resources+'\\bad';
      refuse(()=>f.mod.admitTrackPDiscoveryNative());
      expect(stat).not.toHaveBeenCalled(); noEffects(f);
      refuse(()=>f.mod.admitTrackPDiscoveryNative()); noEffects(f);
    });
  it.each(['runtime','marker','exe','asar','missing-descriptor','unknown-file','unknown-evidence','junction','hardlink','nonzero-lock','too-large-exe','already-ready'] as const)(
    'rejects %s before mutating app', async mode => {
      const f = await setup(mode==='nonzero-lock'?'secondary':'primary',mode==='runtime'?'runtime':'discovery');
      if(mode==='marker') fs.appendFileSync(f.paths.marker,' ');
      if(mode==='exe') fs.appendFileSync(f.paths.executable,'x');
      if(mode==='asar') fs.appendFileSync(f.paths.asar,'x');
      if(mode==='missing-descriptor') fs.unlinkSync(f.descriptorFile('primary'));
      if(mode==='unknown-file') fs.writeFileSync(path.join(f.paths.temp,'unknown'),'opaque');
      if(mode==='unknown-evidence') fs.writeFileSync(path.join(f.paths.evidence,'unknown'),'opaque');
      if(mode==='junction') {
        const other=path.join(dir,'other'); fs.mkdirSync(other);
        fs.rmdirSync(f.paths.localAppData); fs.symlinkSync(other,f.paths.localAppData,'junction');
      }
      if(mode==='hardlink') fs.linkSync(f.paths.executable,path.join(dir,'other-exe'));
      if(mode==='nonzero-lock') fs.writeFileSync(f.lock,'x');
      if(mode==='too-large-exe') fs.truncateSync(f.paths.executable,512*1024*1024+1);
      if(mode==='already-ready') f.ready(true);
      refuse(()=>f.mod.admitTrackPDiscoveryNative()); noEffects(f);
    });
  it.each(['path','earlier-path','name','ready','method','launch','layout','reentry'] as const)(
    'holds %s setter drift before claim', async mode => {
      const f=await setup(), original=f.app.setPath.getMockImplementation()!;
      f.app.setPath.mockImplementation((k,v)=>{
        original(k,v);
        if(mode==='path') f.slots.set(k,'foreign');
        if(mode==='earlier-path'&&k==='sessionData') f.slots.set('userData','foreign');
        if(mode==='name') f.setName('foreign');
        if(mode==='ready') f.ready(true);
        if(mode==='method') mocked.app.getName=()=>appName;
        if(mode==='launch') mocked.proc.pid=999;
        if(mode==='layout') fs.appendFileSync(f.paths.marker,'x');
        if(mode==='reentry') refuse(()=>f.mod.admitTrackPDiscoveryNative());
      });
      refuse(()=>f.mod.admitTrackPDiscoveryNative());
      expect(f.app.requestSingleInstanceLock).not.toHaveBeenCalled();
      refuse(()=>f.mod.admitTrackPDiscoveryNative());
    });
  it.each(['false-primary','false-restart','true-secondary','missing-lock','nonzero-lock','replaced-secondary','launch','layout','throw','reentry'] as const)(
    'holds %s claim ambiguity without retry or cleanup', async mode=>{
      const role=mode==='true-secondary'||mode==='replaced-secondary'?'secondary':mode==='false-restart'?'restart':'primary';
      const f=await setup(role), original=f.app.requestSingleInstanceLock.getMockImplementation()!;
      f.app.requestSingleInstanceLock.mockImplementation(v=>{
        if(mode==='false-primary'||mode==='false-restart')return false;
        if(mode==='true-secondary'||mode==='missing-lock')return true;
        if(mode==='nonzero-lock'){fs.writeFileSync(f.lock,'x');return true;}
        if(mode==='replaced-secondary'){fs.renameSync(f.lock,path.join(dir,'old-lock'));fs.writeFileSync(f.lock,'');return false;}
        const result=original(v);
        if(mode==='launch')mocked.proc.pid=999;
        if(mode==='layout')fs.appendFileSync(f.paths.marker,'x');
        if(mode==='throw')throw Error('uncertain');
        if(mode==='reentry')refuse(()=>f.mod.admitTrackPDiscoveryNative());
        return result;
      });
      refuse(()=>f.mod.admitTrackPDiscoveryNative());
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
      const exists=fs.existsSync(f.lock); refuse(()=>f.mod.admitTrackPDiscoveryNative());
      expect(f.app.requestSingleInstanceLock).toHaveBeenCalledTimes(1);expect(fs.existsSync(f.lock)).toBe(exists);
    });
  it.each(['before-consume','after-consume','before-window-not-ready','artifact','lock','unknown'] as const)(
    'holds exact owner on %s drift or wrong phase', async mode=>{
      const f=await setup(), result=f.mod.admitTrackPDiscoveryNative();
      if(result.kind==='secondary')throw Error('unexpected');
      if(mode==='before-consume'){
        f.slots.set('userData','foreign');refuse(()=>f.mod.consumeTrackPDiscoveryNativeOwner(result.owner));
      }else{
        f.mod.consumeTrackPDiscoveryNativeOwner(result.owner);
        if(mode!=='before-window-not-ready')f.ready(true);
        if(mode==='after-consume')mocked.proc.env={...f.launch.env,TEMP:'C:\\Foreign'};
        if(mode==='artifact')fs.appendFileSync(f.paths.asar,'x');
        if(mode==='lock')fs.unlinkSync(f.lock);
        if(mode==='unknown')fs.writeFileSync(path.join(f.paths.userData,'unknown'),'x');
        refuse(()=>f.mod.reproveTrackPDiscoveryNativeBeforeWindow(result.owner));
      }
      refuse(()=>f.mod.reproveTrackPDiscoveryNativeBeforeWindow(result.owner));
    });
  it('holds when absolute monotonic budget expires before any effect', async ()=>{
    const f=await setup(); let tick=0;
    vi.spyOn(performance,'now').mockImplementation(()=>{tick+=1000;return tick;});
    refuse(()=>f.mod.admitTrackPDiscoveryNative()); noEffects(f);
  });
  it('streams a deployment larger than the old fixture bound in fixed chunks, then only reproves metadata', async () => {
    const f = await setup(), bytes = Buffer.alloc(2 * 1024 * 1024 + 23, 0x5a);
    fs.writeFileSync(f.paths.executable, bytes);
    f.putDescriptor({ ...f.d, artifactPin: { ...f.d.artifactPin, exeSha256: sha(bytes),
      totalBytes: bytes.length + asarBytes.length } });
    const originalOpen = fs.openSync, originalRead = fs.readSync;
    let exeFd: number | undefined, opens = 0;
    const chunks: number[] = [];
    vi.spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const fd = originalOpen(...args);
      if (args[0] === f.paths.executable && args[1] === 'r') { exeFd = fd; opens++; }
      return fd;
    }) as typeof fs.openSync);
    const originalClose = fs.closeSync;
    vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
      if (fd === exeFd) exeFd = undefined;
      return originalClose(fd);
    });
    vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const actualArgs: readonly unknown[] = args;
      if (actualArgs[0] === exeFd) chunks.push(Number(actualArgs[3]));
      return Reflect.apply(originalRead, fs, args);
    }) as typeof fs.readSync);
    const result = f.mod.admitTrackPDiscoveryNative();
    if (result.kind === 'secondary') throw Error('unexpected');
    f.mod.consumeTrackPDiscoveryNativeOwner(result.owner);
    f.ready(true);
    f.mod.reproveTrackPDiscoveryNativeBeforeWindow(result.owner);
    expect(opens).toBe(1);
    expect(chunks).toEqual([1024 * 1024, 1024 * 1024, 23, 1]);
  });
});

function receipt(d: TrackPNativeBootDescriptor, kind: 'startup' | 'shutdown', disposition: 'closed' | 'hold' = 'closed') {
  const common = {
    schema: 1, kind, build: d.artifactPin.build, lane: d.artifactPin.lane, variant: 'discovery',
    runId: d.runId, bootId: d.bootId, role: d.role, sequence: d.sequence, pid: d.pid,
    creationFileTime: d.creationFileTime, receiptName: trackPNativeReceiptName(d.bootId, kind),
    artifactPin: d.artifactPin, policyId: d.artifactPin.policyId, policySha256: d.artifactPin.policySha256,
    paths: Object.fromEntries([...keys, 'localAppData' as const].map(k => [k, d.paths[k]])),
    locks: { projectLock: true, secretsShield: true, readOnly: true },
    capabilities: Object.fromEntries(['pairing','modelModeObservation','send','draftSubmission','queue','replay','toolDispatch',
      'workers','osFallback','goal','automation','provider','plugins','controlApi','tunnel','updates'].map(k=>[k,false])),
    preferences: null, limitations: { appLevelOnly: true, osContainmentProof: false, externalCustodyProof: false,
      pixelVerificationProof: false, crashAtomicPublication: false, networkActive: false }
  };
  if (kind === 'startup') return publication({ ...common, stage: 'live', timestamps: { startedAt:1000, emittedAt:2000 },
    startupOutcome:'observed', windowObserved:true, paintReady:true, bootReadyAuthority:false });
  const clean=disposition==='closed';
  return publication({ ...common, stage:clean?'closed':'closing', timestamps:{startedAt:1000,closingAt:3000,emittedAt:4000},
    closeDisposition:disposition, startupCompleted:clean, windowObserved:clean, paintReady:clean, ownedCleanupVerified:clean });
}
async function writerFixture(role: 'primary' | 'restart' = 'primary', beforeWindow = true) {
  const f = await setup(role), result=f.mod.admitTrackPDiscoveryNative();
  if(result.kind==='secondary')throw Error('unexpected');
  const binding=f.mod.createTrackPDiscoveryNativeReceiptBinding(result.owner);
  if(beforeWindow) { f.ready(true); f.mod.reproveTrackPDiscoveryNativeBeforeWindow(result.owner); }
  const start=receipt(f.d,'startup'), stop=receipt(f.d,'shutdown'), hold=receipt(f.d,'shutdown','hold');
  const startPath=path.join(f.paths.root,start.receiptName), stopPath=path.join(f.paths.root,stop.receiptName);
  return {...f,owner:result.owner,binding,sink:binding.receiptSink,start,stop,hold,startPath,stopPath};
}
describe.skipIf(process.platform !== 'win32')('RI-D5b actual owner-bound receipt writer under module mocks', () => {
  it.each(['primary','restart'] as const)('publishes exact %s startup and terminal once, with no deployment or lock content reads',async role=>{
    const f=await writerFixture(role), open=vi.spyOn(fs,'openSync');
    expect(f.sink.publish(f.start)).toBe(true);
    expect(fs.readFileSync(f.startPath)).toEqual(Buffer.from(f.start.bytes));
    if(role==='primary')f.putDescriptor(f.makeDescriptor('secondary'));
    expect(f.sink.publish(f.stop)).toBe(true);
    expect(fs.readFileSync(f.stopPath)).toEqual(Buffer.from(f.stop.bytes));
    expect(decodeReceipt(fs.readFileSync(f.stopPath),f.stop.receipt)).toEqual(f.stop.receipt);
    expect(open.mock.calls.filter(([,flag])=>flag==='wx').map(([at])=>at)).toEqual([f.startPath,f.stopPath]);
    expect(open.mock.calls.some(([at])=>at===f.paths.executable||at===f.paths.asar||at===f.lock)).toBe(false);
    expect(f.sink.publish(f.stop)).toBe(false);expect(f.sink.publish(f.start)).toBe(false);
    expect(fs.existsSync(f.lock)).toBe(true);
    expect(f.stop.receipt.limitations.externalCustodyProof).toBe(false);
  });
  it('refuses foreign and duplicate owner binding without accepting another startup',async()=>{
    const f=await setup(), result=f.mod.admitTrackPDiscoveryNative();
    if(result.kind==='secondary')throw Error('unexpected');
    refuse(()=>f.mod.createTrackPDiscoveryNativeReceiptBinding({} as Owner));
    const binding=f.mod.createTrackPDiscoveryNativeReceiptBinding(result.owner);
    refuse(()=>f.mod.createTrackPDiscoveryNativeReceiptBinding(result.owner));
    f.ready(true);
    expect(binding.receiptSink.publish(receipt(f.d,'startup'))).toBe(false);
    expect(fs.readdirSync(f.paths.evidence)).toEqual(['launch-primary.json']);
  });
  it('refuses startup without pre-window reproof, leaves no file and never retries',async()=>{
    const f=await writerFixture('primary',false);f.ready(true);
    expect(f.sink.publish(f.start)).toBe(false);
    expect(fs.existsSync(f.startPath)).toBe(false);
    expect(f.sink.publish(f.start)).toBe(false);expect(f.sink.publish(f.hold)).toBe(false);
  });
  it('permits only an exact conservative HOLD before readiness, never clean terminal',async()=>{
    const f=await writerFixture('primary',false);
    expect(f.sink.publish(f.hold)).toBe(true);
    expect(fs.readFileSync(f.stopPath)).toEqual(Buffer.from(f.hold.bytes));
    expect(f.sink.publish(f.start)).toBe(false);
    expect(f.sink.publish(f.stop)).toBe(false);
    expect(fs.existsSync(f.startPath)).toBe(false);
  });
  it('transfers the exact immutable pre-ready binding once after app readiness without a second owner consume',async()=>{
    const f=await writerFixture('primary',false);
    expect(Object.isFrozen(f.binding)).toBe(true);
    expect(f.binding.archivePath).toBe(f.paths.asar);
    f.ready(true);
    refuse(()=>f.mod.takeTrackPDiscoveryNativeWindowBinding({} as Owner));
    expect(f.mod.takeTrackPDiscoveryNativeWindowBinding(f.owner)).toBe(f.binding);
    f.mod.reproveTrackPDiscoveryNativeBeforeWindow(f.owner);
    f.mod.reproveTrackPDiscoveryNativeBeforeWindow(f.owner);
    expect(f.sink.publish(f.start)).toBe(true);
    expect(f.sink.publish(f.stop)).toBe(true);
  });
  it('latches HOLD on repeated binding retrieval before effects',async()=>{
    const f=await writerFixture('primary',false);
    expect(f.mod.takeTrackPDiscoveryNativeWindowBinding(f.owner)).toBe(f.binding);
    refuse(()=>f.mod.takeTrackPDiscoveryNativeWindowBinding(f.owner));
    f.ready(true);
    refuse(()=>f.mod.reproveTrackPDiscoveryNativeBeforeWindow(f.owner));
    expect(f.sink.publish(f.hold)).toBe(false);
    expect(fs.readdirSync(f.paths.evidence)).toEqual(['launch-primary.json']);
  });
  it('refuses late binding retrieval after the pre-window latch',async()=>{
    const f=await writerFixture();
    refuse(()=>f.mod.takeTrackPDiscoveryNativeWindowBinding(f.owner));
    expect(f.sink.publish(f.start)).toBe(false);
    expect(fs.existsSync(f.startPath)).toBe(false);
  });
  it.each([false,true])('refuses HOLD claiming window observation without pre-window proof, paint=%s',async paintReady=>{
    const f=await writerFixture('primary',false);f.ready(true);
    expect(f.sink.publish(publication({...f.hold.receipt,windowObserved:true,paintReady}))).toBe(false);
    expect(f.sink.publish(f.hold)).toBe(false);
    expect(fs.existsSync(f.stopPath)).toBe(false);
  });
  it('refuses HOLD claiming observations after readiness is lost',async()=>{
    const f=await writerFixture();f.ready(false);
    expect(f.sink.publish(publication({...f.hold.receipt,windowObserved:true,paintReady:true}))).toBe(false);
    expect(fs.existsSync(f.stopPath)).toBe(false);
  });
  it.each(['foreign-pid','wrong-time','mutated-bytes','clean-before-start'] as const)('rejects %s via shared sequence/canonical binding',async mode=>{
    const f=await writerFixture();
    if(mode==='foreign-pid')expect(f.sink.publish(publication({...f.start.receipt,pid:999}))).toBe(false);
    if(mode==='mutated-bytes'){const bytes=new Uint8Array(f.start.bytes);bytes[0]=0;expect(f.sink.publish({...f.start,bytes})).toBe(false);}
    if(mode==='clean-before-start')expect(f.sink.publish(f.stop)).toBe(false);
    if(mode==='wrong-time'){
      expect(f.sink.publish(f.start)).toBe(true);
      expect(f.sink.publish(publication({...f.stop.receipt,timestamps:{startedAt:999,closingAt:3000,emittedAt:4000}}))).toBe(false);
    }else expect(fs.existsSync(f.startPath)).toBe(false);
    expect(fs.existsSync(f.stopPath)).toBe(false);
    expect(f.sink.publish(f.stop)).toBe(false);
  });
  it.each(['preexisting','unknown','marker','path','environment','lock'] as const)('refuses %s before write',async mode=>{
    const f=await writerFixture(), unknown=path.join(f.paths.temp,'unknown');
    if(mode==='preexisting')fs.writeFileSync(f.startPath,'foreign');
    if(mode==='unknown')fs.writeFileSync(unknown,'opaque');
    if(mode==='marker')fs.appendFileSync(f.paths.marker,'x');
    if(mode==='path')f.slots.set('userData','foreign');
    if(mode==='environment')mocked.proc.env={...f.launch.env,TEMP:'C:\\Foreign'};
    if(mode==='lock')fs.unlinkSync(f.lock);
    const open=vi.spyOn(fs,'openSync');
    expect(f.sink.publish(f.start)).toBe(false);expect(f.sink.publish(f.hold)).toBe(false);
    expect(open.mock.calls.some(([at,flag])=>flag==='wx'||at===unknown)).toBe(false);
    if(mode==='preexisting')expect(fs.readFileSync(f.startPath,'utf8')).toBe('foreign');
    else expect(fs.existsSync(f.startPath)).toBe(false);
  });
  it.each(['replace-start','alter-start','remove-start','bad-secondary','unknown-evidence'] as const)('holds on %s before terminal publication',async mode=>{
    const f=await writerFixture();expect(f.sink.publish(f.start)).toBe(true);
    if(mode==='replace-start'){fs.renameSync(f.startPath,path.join(dir,'old-start'));fs.writeFileSync(f.startPath,f.start.bytes);}
    if(mode==='alter-start')fs.appendFileSync(f.startPath,'x');
    if(mode==='remove-start')fs.unlinkSync(f.startPath);
    if(mode==='bad-secondary'){const d=f.makeDescriptor('secondary');f.putDescriptor({...d,pid:f.d.pid});}
    if(mode==='unknown-evidence')fs.writeFileSync(path.join(f.paths.evidence,'unexpected.json'),'x');
    expect(f.sink.publish(f.stop)).toBe(false);expect(fs.existsSync(f.stopPath)).toBe(false);
    expect(f.sink.publish(f.hold)).toBe(false);
  });
  it('retains a correlated secondary observed after startup publication and rejects removal',async()=>{
    const f=await writerFixture(), original=fs.fsyncSync;
    let added=false;
    vi.spyOn(fs,'fsyncSync').mockImplementation(fd=>{
      original(fd);
      if(!added){added=true;f.putDescriptor(f.makeDescriptor('secondary'));}
    });
    expect(f.sink.publish(f.start)).toBe(true);expect(added).toBe(true);
    fs.unlinkSync(f.descriptorFile('secondary'));
    expect(f.sink.publish(f.stop)).toBe(false);expect(fs.existsSync(f.stopPath)).toBe(false);
  });
  it.each(['partial','fsync','readback','late-layout'] as const)('keeps ambiguous %s effect sticky; no repair or second receipt',async mode=>{
    const f=await writerFixture(), originalOpen=fs.openSync, originalWrite=fs.writeSync, originalClose=fs.closeSync;
    let writerFd:number|undefined, writes=0, creates=0, changed=false;
    vi.spyOn(fs,'openSync').mockImplementation(((...args:Parameters<typeof fs.openSync>)=>{
      const fd=originalOpen(...args);
      if(args[0]===f.startPath&&args[1]==='wx'){writerFd=fd;creates++;}
      return fd;
    }) as typeof fs.openSync);
    if(mode==='partial')vi.spyOn(fs,'writeSync').mockImplementation(((fd:number,b:Uint8Array,offset:number,length:number,position:number)=>{
      if(fd===writerFd){writes++;if(writes===1)return Reflect.apply(originalWrite,fs,[fd,b,offset,Math.min(20,length),position]);throw Error('partial effect');}
      return Reflect.apply(originalWrite,fs,[fd,b,offset,length,position]);
    }) as typeof fs.writeSync);
    if(mode==='fsync')vi.spyOn(fs,'fsyncSync').mockImplementation(()=>{throw Error('uncertain flush');});
    if(mode==='readback'||mode==='late-layout')vi.spyOn(fs,'closeSync').mockImplementation(fd=>{
      const own=fd===writerFd;originalClose(fd);
      if(own&&!changed){changed=true;writerFd=undefined;
        if(mode==='readback')fs.appendFileSync(f.startPath,'x');
        else fs.writeFileSync(path.join(f.paths.temp,'unknown'),'opaque');
      }
    });
    expect(f.sink.publish(f.start)).toBe(false);expect(creates).toBe(1);
    expect(fs.existsSync(f.startPath)).toBe(true);
    if(mode==='partial')expect(fs.statSync(f.startPath).size).toBe(20);
    expect(f.sink.publish(f.start)).toBe(false);expect(f.sink.publish(f.hold)).toBe(false);
    expect(creates).toBe(1);expect(fs.existsSync(f.stopPath)).toBe(false);
  });
});

function populateObservedElectron44SessionData(sessionDataDir: string) {
  for (const d of ['Cache','Code Cache','DawnGraphiteCache','DawnWebGPUCache','GPUCache',
      'Local Storage','Network','Session Storage','Shared Dictionary','blob_storage']) {
    fs.mkdirSync(path.join(sessionDataDir, d), { recursive: true });
  }
  fs.mkdirSync(path.join(sessionDataDir, 'Local Storage', 'leveldb'), { recursive: true });
  fs.writeFileSync(path.join(sessionDataDir, 'Local Storage', 'leveldb', 'CURRENT'), 'MANIFEST-000001\n');
  fs.mkdirSync(path.join(sessionDataDir, 'blob_storage', '61f4e60f-c767-4c18-a667-02e4acf56c81'), { recursive: true });
  for (const name of ['DIPS','DIPS-wal','Local State','Preferences',
      'declarative_performance_observer.db','declarative_performance_observer.db-journal']) {
    fs.writeFileSync(path.join(sessionDataDir, name), name.endsWith('-journal') || name.endsWith('-wal') ? '' : '{}');
  }
}

describe.skipIf(process.platform !== 'win32')('B8-v2 regression: Electron 44.3.0 sessionData allowlist & diagnostics', () => {
  it('accepts exact observed Electron 44.3.0 sessionData footprint post-ready for primary', async () => {
    const p = await writerFixture('primary', false);
    p.ready(true);
    p.mod.reproveTrackPDiscoveryNativeBeforeWindow(p.owner);
    // Simulate defaultSession + GPU init after whenReady (run 5328b608 exact trigger).
    populateObservedElectron44SessionData(p.paths.sessionData);
    p.mod.reproveTrackPDiscoveryNativeBeforeWindow(p.owner);
    expect(p.sink.publish(p.start)).toBe(true);
    // Simulate transient SQLite journal removal between startup and shutdown.
    fs.unlinkSync(path.join(p.paths.sessionData, 'declarative_performance_observer.db-journal'));
    fs.writeFileSync(path.join(p.paths.sessionData, 'Local State'), '{"os_crypt":{"encrypted_key":"x"}}');
    p.putDescriptor(p.makeDescriptor('secondary'));
    expect(p.sink.publish(p.stop)).toBe(true);
    expect(fs.readFileSync(p.startPath)).toEqual(Buffer.from(p.start.bytes));
    expect(fs.readFileSync(p.stopPath)).toEqual(Buffer.from(p.stop.bytes));
  });

  it('accepts exact observed Electron 44.3.0 sessionData footprint for secondary while primary holds lockfile', async () => {
    const s = await setup('secondary');
    populateObservedElectron44SessionData(s.paths.sessionData);
    expect(s.mod.admitTrackPDiscoveryNative()).toEqual({ kind: 'secondary' });
  });

  it('accepts exact observed Electron 44.3.0 sessionData footprint for restart', async () => {
    const r = await setup('restart');
    populateObservedElectron44SessionData(r.paths.sessionData);
    const rAdm = r.mod.admitTrackPDiscoveryNative();
    if (rAdm.kind !== 'restart') throw Error('expected restart');
    const rBind = r.mod.createTrackPDiscoveryNativeReceiptBinding(rAdm.owner);
    r.ready(true);
    fs.writeFileSync(path.join(r.paths.sessionData, 'DIPS-shm'), 'shm');
    r.mod.reproveTrackPDiscoveryNativeBeforeWindow(rAdm.owner);
    expect(rBind.receiptSink.publish(receipt(r.d, 'startup'))).toBe(true);
    expect(rBind.receiptSink.publish(receipt(r.d, 'shutdown'))).toBe(true);
  });

  it('still refuses pre-existing files in primary sessionData before app readiness (even allowlisted names)', async () => {
    const f = await setup('primary');
    fs.mkdirSync(path.join(f.paths.sessionData, 'Cache'));
    refuse(() => f.mod.admitTrackPDiscoveryNative());
    noEffects(f);
  });

  it('accepts Chromium ImportantFileWriter and ReplaceFileW atomic tmp files post-ready but refuses pre-ready and spoofed names', async () => {
    const f = await writerFixture('primary', false);
    f.ready(true);
    const prefTmp = path.join(f.paths.sessionData, 'Preferences60792713-915d-4dd3-825d-2d702a52b4d6.tmp');
    const localTmp = path.join(f.paths.sessionData, 'Local State60792713-915d-4dd3-825d-2d702a52b4d6.tmp');
    const rfTmp = path.join(f.paths.sessionData, '~RF1A2B.TMP');
    fs.writeFileSync(prefTmp, '{"spellcheck":{}}');
    fs.writeFileSync(localTmp, '{}');
    fs.writeFileSync(rfTmp, '{}');
    f.mod.reproveTrackPDiscoveryNativeBeforeWindow(f.owner);
    expect(f.sink.publish(f.start)).toBe(true);
    fs.unlinkSync(prefTmp);
    fs.unlinkSync(localTmp);
    fs.unlinkSync(rfTmp);
    expect(f.sink.publish(f.stop)).toBe(true);
  });

  it.each([
    'Evil60792713-915d-4dd3-825d-2d702a52b4d6.tmp',
    'Preferences.tmp',
    'PreferencesNOTAUUID.tmp',
    '~RFZZZZ.TMP'
  ] as const)('refuses spoofed sessionData tmp filename %s post-ready', async badName => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await writerFixture('primary', false);
    f.ready(true);
    fs.writeFileSync(path.join(f.paths.sessionData, badName), 'bad');
    refuse(() => f.mod.reproveTrackPDiscoveryNativeBeforeWindow(f.owner));
  });

  it('still refuses atomic tmp filename in primary sessionData before app readiness', async () => {
    const f = await setup('primary');
    fs.writeFileSync(path.join(f.paths.sessionData, 'Preferences60792713-915d-4dd3-825d-2d702a52b4d6.tmp'), '{}');
    refuse(() => f.mod.admitTrackPDiscoveryNative());
    noEffects(f);
  });

  it.each(['unknown-file', 'wrong-kind-dir-as-file', 'wrong-kind-file-as-dir', 'junction'] as const)(
    'refuses post-ready sessionData %s, emits sanitized diagnostic, and allows exactly one conservative HOLD shutdown receipt',
    async fault => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const f = await writerFixture('primary', false);
      f.ready(true);
      if (fault === 'unknown-file') fs.writeFileSync(path.join(f.paths.sessionData, 'foreign.txt'), 'bad');
      if (fault === 'wrong-kind-dir-as-file') fs.writeFileSync(path.join(f.paths.sessionData, 'Cache'), 'bad');
      if (fault === 'wrong-kind-file-as-dir') fs.mkdirSync(path.join(f.paths.sessionData, 'Preferences'));
      if (fault === 'junction') {
        const target = path.join(dir, 'outside-cache');
        fs.mkdirSync(target);
        fs.symlinkSync(target, path.join(f.paths.sessionData, 'Cache'), 'junction');
      }
      refuse(() => f.mod.reproveTrackPDiscoveryNativeBeforeWindow(f.owner));
      expect(errSpy).toHaveBeenCalled();
      const diagLine = String(errSpy.mock.calls.find(c => String(c[0]).startsWith('TRACK_P_DISCOVERY_DIAG '))?.[0] ?? '');
      expect(diagLine).toContain('phase=reprove_window');
      expect(diagLine).toContain('code=TRACK_P_DISCOVERY_DISK_REFUSED');
      expect(diagLine).toContain('pid=' + f.d.pid);
      expect(diagLine).toContain('runId=' + f.d.runId);
      expect(diagLine).toContain('bootId=' + f.d.bootId);
      expect(diagLine.length).toBeLessThanOrEqual(256);

      // Single conservative HOLD shutdown receipt succeeds once; clean/startup/second hold refused.
      expect(f.sink.publish(f.hold)).toBe(true);
      expect(fs.readFileSync(f.stopPath)).toEqual(Buffer.from(f.hold.bytes));
      expect(f.sink.publish(f.hold)).toBe(false);
      expect(f.sink.publish(f.start)).toBe(false);
      expect(f.sink.publish(f.stop)).toBe(false);
      expect(fs.existsSync(f.startPath)).toBe(false);
    }
  );

  it('clears reproveHeld if non-hold startup publication is attempted after reproof refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = await writerFixture('primary', false);
    f.ready(true);
    fs.writeFileSync(path.join(f.paths.sessionData, 'foreign.txt'), 'bad');
    refuse(() => f.mod.reproveTrackPDiscoveryNativeBeforeWindow(f.owner));
    expect(f.sink.publish(f.start)).toBe(false);
    expect(f.sink.publish(f.hold)).toBe(false);
    expect(fs.existsSync(f.startPath)).toBe(false);
    expect(fs.existsSync(f.stopPath)).toBe(false);
  });
});
