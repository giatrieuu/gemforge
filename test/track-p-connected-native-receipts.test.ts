import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import { buildTrackPNativeReceiptPublication, createTrackPNativeTempReceiptSink,
  decodeTrackPNativeReceipt, encodeTrackPNativeReceipt, validateTrackPNativeReceipt,
  writeTrackPNativeReceiptFile, type TrackPNativeReceipt } from '../src/main/track-p-connected-native-receipts.js';

// Independent literal vectors from approved RI6 report, not generated from the codec.
const vectors = [
  "{\"schema\":1,\"kind\":\"startup\",\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"discovery\",\"runId\":\"11111111-1111-4111-8111-111111111111\",\"bootId\":\"22222222-2222-4222-8222-222222222222\",\"role\":\"primary\",\"sequence\":1,\"pid\":4242,\"creationFileTime\":\"133800000001234567\",\"receiptName\":\"evidence/22222222-2222-4222-8222-222222222222-startup.json\",\"artifactPin\":{\"schema\":1,\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"discovery\",\"policyId\":\"track-p-native-fixture-layout-v1-discovery\",\"policySha256\":\"27e6019fc2e56012f4a58d72d5a53d0cc1adeace476171fb0d66fdadfcbb165c\",\"artifactManifestSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"exeSha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"asarSha256\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\"treeSha256\":\"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\",\"fileCount\":42,\"totalBytes\":123456789},\"policyId\":\"track-p-native-fixture-layout-v1-discovery\",\"policySha256\":\"27e6019fc2e56012f4a58d72d5a53d0cc1adeace476171fb0d66fdadfcbb165c\",\"paths\":{\"userData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\userData\",\"sessionData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\sessionData\",\"logs\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\logs\",\"crashDumps\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\crashDumps\",\"temp\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\temp\",\"localAppData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\track-p\\\\runtime-integration\\\\custody\\\\11111111-1111-4111-8111-111111111111\\\\localAppData\"},\"locks\":{\"projectLock\":true,\"secretsShield\":true,\"readOnly\":true},\"capabilities\":{\"pairing\":false,\"modelModeObservation\":false,\"send\":false,\"draftSubmission\":false,\"queue\":false,\"replay\":false,\"toolDispatch\":false,\"workers\":false,\"osFallback\":false,\"goal\":false,\"automation\":false,\"provider\":false,\"plugins\":false,\"controlApi\":false,\"tunnel\":false,\"updates\":false},\"stage\":\"live\",\"timestamps\":{\"startedAt\":1764547200000,\"emittedAt\":1764547201250},\"startupOutcome\":\"observed\",\"windowObserved\":true,\"paintReady\":true,\"bootReadyAuthority\":false,\"preferences\":null,\"limitations\":{\"appLevelOnly\":true,\"osContainmentProof\":false,\"externalCustodyProof\":false,\"pixelVerificationProof\":false,\"crashAtomicPublication\":false,\"networkActive\":false}}",
  "{\"schema\":1,\"kind\":\"startup\",\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"runtime\",\"runId\":\"11111111-1111-4111-8111-111111111111\",\"bootId\":\"33333333-3333-4333-8333-333333333333\",\"role\":\"primary\",\"sequence\":1,\"pid\":5353,\"creationFileTime\":\"133800000009876543\",\"receiptName\":\"evidence/33333333-3333-4333-8333-333333333333-startup.json\",\"artifactPin\":{\"schema\":1,\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"runtime\",\"policyId\":\"track-p-native-fixture-layout-v1-runtime\",\"policySha256\":\"cc30af86a6e143a88cc2709ab8d3b109fc07066d52cb3be60bd9455041dfd526\",\"artifactManifestSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"exeSha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"asarSha256\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\"treeSha256\":\"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\",\"fileCount\":42,\"totalBytes\":123456789},\"policyId\":\"track-p-native-fixture-layout-v1-runtime\",\"policySha256\":\"cc30af86a6e143a88cc2709ab8d3b109fc07066d52cb3be60bd9455041dfd526\",\"paths\":{\"userData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\userData\",\"sessionData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\sessionData\",\"logs\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\logs\",\"crashDumps\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\crashDumps\",\"temp\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\temp\",\"localAppData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\track-p\\\\runtime-integration\\\\custody\\\\11111111-1111-4111-8111-111111111111\\\\localAppData\"},\"locks\":{\"projectLock\":true,\"secretsShield\":true,\"readOnly\":true},\"capabilities\":{\"pairing\":false,\"modelModeObservation\":false,\"send\":false,\"draftSubmission\":false,\"queue\":false,\"replay\":false,\"toolDispatch\":false,\"workers\":false,\"osFallback\":false,\"goal\":false,\"automation\":false,\"provider\":false,\"plugins\":false,\"controlApi\":false,\"tunnel\":false,\"updates\":false},\"stage\":\"live\",\"timestamps\":{\"startedAt\":1764547300000,\"emittedAt\":1764547301800},\"startupOutcome\":\"ready\",\"windowObserved\":true,\"paintReady\":true,\"bootReadyAuthority\":true,\"preferences\":{\"revision\":0,\"sha256\":\"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\",\"bytes\":356},\"limitations\":{\"appLevelOnly\":true,\"osContainmentProof\":false,\"externalCustodyProof\":false,\"pixelVerificationProof\":false,\"crashAtomicPublication\":false,\"networkActive\":false}}",
  "{\"schema\":1,\"kind\":\"shutdown\",\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"runtime\",\"runId\":\"11111111-1111-4111-8111-111111111111\",\"bootId\":\"33333333-3333-4333-8333-333333333333\",\"role\":\"primary\",\"sequence\":1,\"pid\":5353,\"creationFileTime\":\"133800000009876543\",\"receiptName\":\"evidence/33333333-3333-4333-8333-333333333333-shutdown.json\",\"artifactPin\":{\"schema\":1,\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"runtime\",\"policyId\":\"track-p-native-fixture-layout-v1-runtime\",\"policySha256\":\"cc30af86a6e143a88cc2709ab8d3b109fc07066d52cb3be60bd9455041dfd526\",\"artifactManifestSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"exeSha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"asarSha256\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\"treeSha256\":\"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\",\"fileCount\":42,\"totalBytes\":123456789},\"policyId\":\"track-p-native-fixture-layout-v1-runtime\",\"policySha256\":\"cc30af86a6e143a88cc2709ab8d3b109fc07066d52cb3be60bd9455041dfd526\",\"paths\":{\"userData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\userData\",\"sessionData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\sessionData\",\"logs\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\logs\",\"crashDumps\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\crashDumps\",\"temp\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\temp\",\"localAppData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\track-p\\\\runtime-integration\\\\custody\\\\11111111-1111-4111-8111-111111111111\\\\localAppData\"},\"locks\":{\"projectLock\":true,\"secretsShield\":true,\"readOnly\":true},\"capabilities\":{\"pairing\":false,\"modelModeObservation\":false,\"send\":false,\"draftSubmission\":false,\"queue\":false,\"replay\":false,\"toolDispatch\":false,\"workers\":false,\"osFallback\":false,\"goal\":false,\"automation\":false,\"provider\":false,\"plugins\":false,\"controlApi\":false,\"tunnel\":false,\"updates\":false},\"stage\":\"closed\",\"timestamps\":{\"startedAt\":1764547300000,\"closingAt\":1764547360000,\"emittedAt\":1764547360450},\"closeDisposition\":\"closed\",\"startupCompleted\":true,\"windowObserved\":true,\"paintReady\":true,\"preferences\":{\"revision\":1,\"sha256\":\"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff\",\"bytes\":361},\"ownedCleanupVerified\":true,\"limitations\":{\"appLevelOnly\":true,\"osContainmentProof\":false,\"externalCustodyProof\":false,\"pixelVerificationProof\":false,\"crashAtomicPublication\":false,\"networkActive\":false}}",
  "{\"schema\":1,\"kind\":\"shutdown\",\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"runtime\",\"runId\":\"11111111-1111-4111-8111-111111111111\",\"bootId\":\"33333333-3333-4333-8333-333333333333\",\"role\":\"primary\",\"sequence\":1,\"pid\":5353,\"creationFileTime\":\"133800000009876543\",\"receiptName\":\"evidence/33333333-3333-4333-8333-333333333333-shutdown.json\",\"artifactPin\":{\"schema\":1,\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"runtime\",\"policyId\":\"track-p-native-fixture-layout-v1-runtime\",\"policySha256\":\"cc30af86a6e143a88cc2709ab8d3b109fc07066d52cb3be60bd9455041dfd526\",\"artifactManifestSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"exeSha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"asarSha256\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\"treeSha256\":\"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\",\"fileCount\":42,\"totalBytes\":123456789},\"policyId\":\"track-p-native-fixture-layout-v1-runtime\",\"policySha256\":\"cc30af86a6e143a88cc2709ab8d3b109fc07066d52cb3be60bd9455041dfd526\",\"paths\":{\"userData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\userData\",\"sessionData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\sessionData\",\"logs\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\logs\",\"crashDumps\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\crashDumps\",\"temp\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\temp\",\"localAppData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\track-p\\\\runtime-integration\\\\custody\\\\11111111-1111-4111-8111-111111111111\\\\localAppData\"},\"locks\":{\"projectLock\":true,\"secretsShield\":true,\"readOnly\":true},\"capabilities\":{\"pairing\":false,\"modelModeObservation\":false,\"send\":false,\"draftSubmission\":false,\"queue\":false,\"replay\":false,\"toolDispatch\":false,\"workers\":false,\"osFallback\":false,\"goal\":false,\"automation\":false,\"provider\":false,\"plugins\":false,\"controlApi\":false,\"tunnel\":false,\"updates\":false},\"stage\":\"closing\",\"timestamps\":{\"startedAt\":1764547300000,\"closingAt\":1764547315000,\"emittedAt\":1764547315200},\"closeDisposition\":\"hold\",\"startupCompleted\":false,\"windowObserved\":true,\"paintReady\":false,\"preferences\":null,\"ownedCleanupVerified\":false,\"limitations\":{\"appLevelOnly\":true,\"osContainmentProof\":false,\"externalCustodyProof\":false,\"pixelVerificationProof\":false,\"crashAtomicPublication\":false,\"networkActive\":false}}"
] as const;
const pins = [
  [2663, '4054ce4c30ccc9e8bf61d9c82331e4f76702d7aa43b86019272dff96002119ef'],
  [2749, '3d973b5954a4bc705b811fd00a16bc097f82f704b823109324df67be9506ebfa'],
  [2808, '43be7a04cddafc1e9f0ba951b1399a58ec79dab8d92ca0cf3b5a6a4fad5f1982'],
  [2712, 'ce4a4f5620ae038d9812abeb51c3c3f416219d77943c99095449be4ea54c5234']
] as const;
const record = (i = 1) => JSON.parse(vectors[i]!) as TrackPNativeReceipt;
const raw = (s: string) => Buffer.from(s, 'utf8');
const REFUSED = 'TRACK_P_NATIVE_RECEIPT_REFUSED';
const HOLD = 'TRACK_P_NATIVE_RECEIPT_HOLD';
const targetName = (r = record()) => r.receiptName.slice('evidence/'.length);
function immutable(v: unknown) {
  if (v && typeof v === 'object') {
    expect(Object.isFrozen(v)).toBe(true);
    for (const child of Object.values(v)) immutable(child);
  }
}
describe('RI-6 canonical receipt contract (structural mock data only)', () => {
  it.each([0,1,2,3])('matches independent vector index %i exact bytes, SHA256 and expected record', i => {
    const r = record(i), bytes = raw(vectors[i]!);
    const pub = buildTrackPNativeReceiptPublication(r);
    expect(pub.byteLength).toBe(pins[i]![0]);
    expect(pub.sha256).toBe(pins[i]![1]);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(pins[i]![1]);
    expect(Buffer.from(pub.bytes)).toEqual(bytes);
    expect(Buffer.from(encodeTrackPNativeReceipt(r))).toEqual(bytes);
    expect(pub.receiptName).toBe(r.receiptName);
    const decoded = decodeTrackPNativeReceipt(bytes, record(i));
    expect(decoded).toEqual(r); expect(decoded).not.toBe(r);
    immutable(decoded); immutable(validateTrackPNativeReceipt(r, record(i)));
  });
  it('accepts fresh restart sequence 3 and nonzero revision', () => {
    const bootId = '44444444-4444-4444-8444-444444444444';
    for (const i of [1,2]) {
      const r = record(i);
      const restart = { ...r, bootId, receiptName: 'evidence/' + bootId + '-' + r.kind + '.json',
        role: 'restart', sequence: 3, preferences: { revision: i + 7, sha256: 'e'.repeat(64), bytes: 500 } };
      expect(decodeTrackPNativeReceipt(encodeTrackPNativeReceipt(restart), restart)).toEqual(restart);
    }
  });
  it.each(['1','9223372036854775808','18446744073709551615'])('keeps UInt64 FILETIME %s exact', creationFileTime => {
    const r = { ...record(), creationFileTime, pid: 4294967295 };
    expect(decodeTrackPNativeReceipt(encodeTrackPNativeReceipt(r),r).creationFileTime).toBe(creationFileTime);
  });
  it.each(['0','01','+1','-1','18446744073709551616','1\n',1,'',null])('refuses invalid FILETIME %j', creationFileTime => {
    expect(() => encodeTrackPNativeReceipt({ ...record(), creationFileTime })).toThrow(REFUSED);
  });
  it.each([0,-0,4294967296,1.2,NaN,Infinity,'4242'])('refuses invalid PID %j', pid => {
    expect(() => encodeTrackPNativeReceipt({ ...record(), pid })).toThrow(REFUSED);
  });
  it.each([0,1,2,3])('refuses wrong role/identity/variant/name and extra data on vector %i', i => {
    const r = record(i);
    for (const delta of [{ role:'secondary',sequence:2 },{ sequence:3 },{ receiptName:'../foreign.json' },
      { receiptName:r.receiptName.toUpperCase() },{ bootId:r.runId },{ bootId:'0' },{ build:'foreign' },
      { variant:'native' },{ artifactPin:record(i===0?1:0).artifactPin },{ policySha256:'a'.repeat(64) },
      { port:34765 },{ model:'unsafe' },{ paired:true }])
      expect(() => encodeTrackPNativeReceipt({ ...r,...delta })).toThrow(REFUSED);
  });
  it('rejects discovery authority and inconsistent runtime preference pins', () => {
    for (const delta of [{ preferences:{ revision:0,sha256:'a'.repeat(64),bytes:1 } },
      { startupOutcome:'ready' },{ bootReadyAuthority:true },{ paintReady:false },{ windowObserved:false }])
      expect(() => encodeTrackPNativeReceipt({ ...record(0),...delta })).toThrow(REFUSED);
    for (const preferences of [null,{ revision:1,sha256:'e'.repeat(64),bytes:1 },
      { revision:-0,sha256:'e'.repeat(64),bytes:1 },{ revision:0,sha256:'E'.repeat(64),bytes:1 },
      { revision:0,sha256:'e'.repeat(64),bytes:65537 }])
      expect(() => encodeTrackPNativeReceipt({ ...record(1),preferences })).toThrow(REFUSED);
  });
  it('rejects false clean and contradictory shutdown claims', () => {
    for (const delta of [{ startupCompleted:false },{ windowObserved:false },{ paintReady:false },
      { ownedCleanupVerified:false },{ stage:'closing' },{ preferences:null }])
      expect(() => encodeTrackPNativeReceipt({ ...record(2),...delta })).toThrow(REFUSED);
    for (const delta of [{ ownedCleanupVerified:true },{ stage:'closed' },{ preferences:record(2).preferences },
      { startupCompleted:true },{ paintReady:true,windowObserved:false }])
      expect(() => encodeTrackPNativeReceipt({ ...record(3),...delta })).toThrow(REFUSED);
  });
  it('enforces every fixed lock/capability/nonclaim', () => {
    const r = record();
    for (const k of Object.keys(r.locks))
      expect(() => encodeTrackPNativeReceipt({ ...r, locks:{ ...r.locks,[k]:false } })).toThrow(REFUSED);
    for (const k of Object.keys(r.capabilities))
      expect(() => encodeTrackPNativeReceipt({ ...r,capabilities:{ ...r.capabilities,[k]:true } })).toThrow(REFUSED);
    for (const k of Object.keys(r.limitations))
      expect(() => encodeTrackPNativeReceipt({ ...r,limitations:{ ...r.limitations,[k]:k!=='appLevelOnly' } })).toThrow(REFUSED);
    expect(() => encodeTrackPNativeReceipt({ ...r,locks:{ ...r.locks,extra:true } })).toThrow(REFUSED);
  });
  it.each(['C:\\bad\\..\\runtime\\userData','C:\\bad\\CON\\userData','C:\\bad\\x:ads\\userData',
    'C:\\bad\\x~1\\userData','C:\\bad\\x.\\userData','C:\\bad\\x%20\\userData','C:\\bad\\x#\\userData',
    'c:\\bad\\runtime\\userData','C:/bad/runtime/userData','relative'])('rejects lexical path %s', userData => {
    expect(() => encodeTrackPNativeReceipt({ ...record(),paths:{ ...record().paths,userData } })).toThrow(REFUSED);
  });
  it('rejects overlapping paths, independent mismatch and timestamp order', () => {
    const r = record();
    const wrongRoot = Object.fromEntries(Object.entries(r.paths).map(([k,v]) =>
      [k,v.replace(r.runId,'55555555-5555-4555-8555-555555555555')]));
    expect(() => encodeTrackPNativeReceipt({ ...r,paths:wrongRoot })).toThrow(REFUSED);
    const wrongStage = Object.fromEntries(Object.entries(r.paths).map(([k,v]) =>
      [k,v.replace('gf-g2-20261130','gf-other')]));
    expect(() => encodeTrackPNativeReceipt({ ...r,paths:wrongStage })).toThrow(REFUSED);
    expect(() => encodeTrackPNativeReceipt({ ...r,paths:{ ...r.paths,logs:r.paths.temp } })).toThrow(REFUSED);
    expect(() => encodeTrackPNativeReceipt({ ...r,paths:{ ...r.paths,localAppData:r.paths.userData } })).toThrow(REFUSED);
    expect(() => encodeTrackPNativeReceipt({ ...r,paths:{ ...r.paths,localAppData:
      path.win32.join(path.win32.dirname(path.win32.dirname(r.paths.userData)),'localAppData') } })).toThrow(REFUSED);
    expect(() => validateTrackPNativeReceipt(r,{ ...r,pid:r.pid+1 })).toThrow(REFUSED);
    for (const timestamps of [{ startedAt:2,closingAt:1,emittedAt:3 },
      { startedAt:1,closingAt:3,emittedAt:2 },{ startedAt:0,closingAt:2,emittedAt:3 },
      { startedAt:1,closingAt:2,emittedAt:3.5 },{ startedAt:1,closingAt:2,emittedAt:3,extra:true }])
      expect(() => encodeTrackPNativeReceipt({ ...record(2),timestamps })).toThrow(REFUSED);
  });
  it('refuses getter, prototype, proxy, symbol and malformed expected metadata without traps', () => {
    const trap = vi.fn(() => { throw Error('private synthetic detail'); });
    const r = record(), proxy = new Proxy(r,{ ownKeys:trap,getPrototypeOf:trap,getOwnPropertyDescriptor:trap,get:trap });
    const nested = { ...r,paths:new Proxy(r.paths,{ ownKeys:trap,getPrototypeOf:trap }) };
    const getter = Object.defineProperty({ ...r },'kind',{ enumerable:true,get:trap });
    for (const v of [proxy,nested,getter,{ ...r,[Symbol('extra')]:1 },Object.create(r)])
      expect(() => encodeTrackPNativeReceipt(v)).toThrow(REFUSED);
    expect(() => validateTrackPNativeReceipt(r,proxy)).toThrow(REFUSED);
    expect(trap).not.toHaveBeenCalled();
  });
  it('rejects noncanonical bytes, BOM, reorder/duplicate, alternatives and independent mismatch', () => {
    const str=vectors[1]!,v=record();
    const reordered=JSON.stringify({ kind:v.kind,...Object.fromEntries(Object.entries(v).filter(([k])=>k!=='kind')) });
    for (const data of [raw('\ufeff'+str),raw(' '+str),raw(str+'\n'),raw(reordered),
      raw(str.replace('{"schema":1','{"schema":1,"schema":1')),raw(str.replace('"schema":1','"schema":1.0')),
      raw(str.replace('"schema":1','"schema":1e0')),raw(str.replace('"schema"','"\\u0073chema"')),
      Buffer.alloc(65537),Buffer.from([0xed,0xa0,0x80]),raw(str.replace('"pid":5353','"pid":5354'))])
      expect(() => decodeTrackPNativeReceipt(data,v)).toThrow(REFUSED);
  });
  it('rejects shared, proxy, non-byte or custom-property byte views without traps', () => {
    const expected=record(),bytes=encodeTrackPNativeReceipt(expected);
    const trap=vi.fn(()=>{ throw Error('private'); });
    const shared=new Uint8Array(new SharedArrayBuffer(bytes.length)); shared.set(bytes);
    const custom=Object.defineProperty(new Uint8Array(bytes),'custom',{ get:trap });
    for(const v of [shared,custom,new Proxy(bytes,{ get:trap }),new Uint16Array(3),{},new Uint8Array(0)])
      expect(() => decodeTrackPNativeReceipt(v,expected)).toThrow(REFUSED);
    expect(trap).not.toHaveBeenCalled();
  });
});
describe('RI-6 bounded exclusive writer on test-owned temp evidence only', () => {
  let dir:string,evidence:string,canary:string;
  beforeEach(async()=>{
    dir=fs.realpathSync.native(await makeTempDir('gf-ri6-receipts-'));
    evidence=path.join(dir,'evidence'); fs.mkdirSync(evidence);
    canary=path.join(dir,'canary'); fs.writeFileSync(canary,'untouched');
  });
  afterEach(async()=>{
    vi.restoreAllMocks();
    expect(fs.readFileSync(canary,'utf8')).toBe('untouched');
    await removeTempDir(dir);
  });
  it('writes exact startup/shutdown bytes, no temp or pending rows',()=>{
    for(const i of [1,2]){
      const r=record(i),pub=writeTrackPNativeReceiptFile(evidence,r,record(i));
      const observed=fs.readFileSync(path.join(evidence,targetName(r)));
      expect(observed).toEqual(raw(vectors[i]!)); expect(pub.sha256).toBe(pins[i]![1]);
      expect(decodeTrackPNativeReceipt(observed,r)).toEqual(r);
    }
    expect(fs.readdirSync(evidence).sort()).toEqual([targetName(record(1)),targetName(record(2))].sort());
  });
  it('keeps collision intact and refuses repair',()=>{
    const dest=path.join(evidence,targetName()); fs.writeFileSync(dest,'original');
    const open=vi.spyOn(fs,'openSync');
    expect(()=>writeTrackPNativeReceiptFile(evidence,record())).toThrow(HOLD);
    expect(open).not.toHaveBeenCalled(); open.mockRestore();
    expect(fs.readFileSync(dest,'utf8')).toBe('original');
  });
  it('validates independent expected and name before disk effects',()=>{
    const open=vi.spyOn(fs,'openSync'),stat=vi.spyOn(fs,'lstatSync');
    expect(()=>writeTrackPNativeReceiptFile(evidence,record(),record(0))).toThrow(REFUSED);
    expect(()=>writeTrackPNativeReceiptFile(evidence,{ ...record(),receiptName:'../x' })).toThrow(REFUSED);
    expect(open).not.toHaveBeenCalled(); expect(stat).not.toHaveBeenCalled();
  });
  it('rejects aliased, missing, traversing, ADS and non-directory evidence',()=>{
    const aliasParent=path.join(dir,'alias'); fs.symlinkSync(dir,aliasParent,'junction');
    const open=vi.spyOn(fs,'openSync');
    for(const invalid of [path.join(aliasParent,'evidence'),dir+path.sep+'..'+path.sep+path.basename(dir)+path.sep+'evidence',
      evidence+':ads',path.join(dir,'missing','evidence'),canary,'evidence'])
      expect(()=>writeTrackPNativeReceiptFile(invalid,record())).toThrow(HOLD);
    expect(open).not.toHaveBeenCalled();
  });
  it('does not publish receipt files into the legacy run or candidate local data',()=>{
    const r=record();
    const root=path.join(dir,'outputs','gf-g2-20261130','native-pragmatic-runs-v1',r.runId);
    const runtime=path.join(root,'runtime'),local=path.join(dir,'localAppData');
    const inside=path.join(root,'evidence'),insideLocal=path.join(local,'evidence');
    fs.mkdirSync(inside,{ recursive:true });fs.mkdirSync(insideLocal,{ recursive:true });
    const paths={userData:path.join(runtime,'userData'),sessionData:path.join(runtime,'sessionData'),
      logs:path.join(runtime,'logs'),crashDumps:path.join(runtime,'crashDumps'),temp:path.join(runtime,'temp'),localAppData:local};
    const receipt={ ...r,paths };
    const open=vi.spyOn(fs,'openSync');
    expect(()=>writeTrackPNativeReceiptFile(inside,receipt)).toThrow(HOLD);
    expect(()=>writeTrackPNativeReceiptFile(insideLocal,receipt)).toThrow(HOLD);
    expect(open).not.toHaveBeenCalled();
    expect(fs.readdirSync(inside)).toEqual([]); expect(fs.readdirSync(insideLocal)).toEqual([]);
  });
  it.each(['write','fsync','close','readback'] as const)('retains uncertain evidence on %s failure',fault=>{
    const dest=path.join(evidence,targetName());
    if(fault==='write') vi.spyOn(fs,'writeSync').mockImplementationOnce(()=>0);
    if(fault==='fsync') vi.spyOn(fs,'fsyncSync').mockImplementationOnce(()=>{ throw Error('private'); });
    const real=fs.closeSync;
    const close=fault==='close'?vi.spyOn(fs,'closeSync').mockImplementationOnce(fd=>{ real(fd);throw Error('private'); }):null;
    if(fault==='readback') vi.spyOn(fs,'readSync').mockImplementationOnce(()=>0);
    expect(()=>writeTrackPNativeReceiptFile(evidence,record())).toThrow(HOLD);
    if(close) expect(close).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    expect(fs.readdirSync(evidence)).toEqual([targetName()]);
    const retained=fs.readFileSync(dest);
    expect(()=>writeTrackPNativeReceiptFile(evidence,record())).toThrow(HOLD);
    expect(fs.readFileSync(dest)).toEqual(retained);
  });
  it('handles positive short writes in full loop',()=>{
    const real=fs.writeSync;
    const short=vi.spyOn(fs,'writeSync').mockImplementationOnce(((fd:number,buffer:Uint8Array,
      offset:number,_length:number,position:number)=>real(fd,buffer,offset,17,position)) as typeof fs.writeSync);
    const pub=writeTrackPNativeReceiptFile(evidence,record());
    expect(short.mock.calls.length).toBeGreaterThan(1); short.mockRestore();
    expect(fs.readFileSync(path.join(evidence,targetName()))).toEqual(Buffer.from(pub.bytes));
  });
  it('rejects same-length content drift after exclusive close and retains the bytes',()=>{
    const dest=path.join(evidence,targetName());
    const realClose=fs.closeSync, realOpen=fs.openSync, realWrite=fs.writeSync;
    const changed=raw(vectors[1]!); changed[0]=0x20;
    vi.spyOn(fs,'closeSync').mockImplementationOnce(fd=>{
      realClose(fd);
      const changedFd=realOpen(dest,'r+');
      try { realWrite(changedFd,changed,0,changed.length,0); }
      finally { realClose(changedFd); }
    });
    expect(()=>writeTrackPNativeReceiptFile(evidence,record())).toThrow(HOLD);
    vi.restoreAllMocks();
    expect(fs.readFileSync(dest)).toEqual(changed);
    expect(fs.readdirSync(evidence)).toEqual([targetName()]);
  });
  it('rejects replacement of the retained identity before readback',()=>{
    const dest=path.join(evidence,targetName()),retained=path.join(dir,'retained-file');
    const close=fs.closeSync,open=fs.openSync,write=fs.writeSync;
    const bytes=raw(vectors[1]!);
    vi.spyOn(fs,'closeSync').mockImplementationOnce(fd=>{
      close(fd);fs.renameSync(dest,retained);
      const replacement=open(dest,'wx');
      try { write(replacement,bytes,0,bytes.length,0); } finally { close(replacement); }
    });
    expect(()=>writeTrackPNativeReceiptFile(evidence,record())).toThrow(HOLD);
    vi.restoreAllMocks();
    expect(fs.readFileSync(dest)).toEqual(bytes);
    expect(fs.readFileSync(retained)).toEqual(bytes);
    expect(fs.readdirSync(evidence)).toEqual([targetName()]);
  });
  it('rejects altered publication and makes sink failure sticky without writes',()=>{
    const sink=createTrackPNativeTempReceiptSink({ evidenceDir:evidence });
    const pub=buildTrackPNativeReceiptPublication(record()); pub.bytes[0]=0;
    expect(sink.publish(pub)).toBe(false);
    expect(sink.publish(buildTrackPNativeReceiptPublication(record()))).toBe(false);
    expect(fs.readdirSync(evidence)).toEqual([]);
  });
  it('pins directory identity and refuses replacement before publication',()=>{
    const sink=createTrackPNativeTempReceiptSink({ evidenceDir:evidence });
    fs.renameSync(evidence,path.join(dir,'retained')); fs.mkdirSync(evidence);
    expect(sink.publish(buildTrackPNativeReceiptPublication(record()))).toBe(false);
    expect(fs.readdirSync(evidence)).toEqual([]);
    expect(fs.readdirSync(path.join(dir,'retained'))).toEqual([]);
  });
  it('publishes through sink then collision blocks any subsequent receipt',()=>{
    const sink=createTrackPNativeTempReceiptSink({ evidenceDir:evidence });
    const pub=buildTrackPNativeReceiptPublication(record());
    expect(sink.publish(pub)).toBe(true); expect(sink.publish(pub)).toBe(false);
    expect(sink.publish(buildTrackPNativeReceiptPublication(record(2)))).toBe(false);
    expect(fs.readdirSync(evidence)).toEqual([targetName()]);
  });
});
