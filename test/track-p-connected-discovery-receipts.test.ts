import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createTrackPDiscoveryReceiptFixtureBinding as bind } from '../src/main/track-p-connected-discovery-receipts.js';
import { encodeTrackPNativeBootDescriptor, type TrackPNativeBootDescriptor,
  type TrackPNativeRole, type TrackPNativeVariant } from '../src/main/track-p-connected-native-manifest.js';
import { getTrackPNativeFixturePolicy, trackPNativeDescriptorName, trackPNativeReceiptName } from '../src/main/track-p-connected-native-layout.js';
import { buildTrackPNativeReceiptPublication as publication, decodeTrackPNativeReceipt,
  type TrackPNativeReceipt, type TrackPNativeReceiptPublication } from '../src/main/track-p-connected-native-receipts.js';

// Independent literal cross-language vectors: RV01 unchanged, D3-CLOSED and
// D3-HOLD explicitly constructed from the v1 schema, not the product codec.
const vectors = [
  "{\"schema\":1,\"kind\":\"startup\",\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"discovery\",\"runId\":\"11111111-1111-4111-8111-111111111111\",\"bootId\":\"22222222-2222-4222-8222-222222222222\",\"role\":\"primary\",\"sequence\":1,\"pid\":4242,\"creationFileTime\":\"133800000001234567\",\"receiptName\":\"evidence/22222222-2222-4222-8222-222222222222-startup.json\",\"artifactPin\":{\"schema\":1,\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"discovery\",\"policyId\":\"track-p-native-fixture-layout-v1-discovery\",\"policySha256\":\"27e6019fc2e56012f4a58d72d5a53d0cc1adeace476171fb0d66fdadfcbb165c\",\"artifactManifestSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"exeSha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"asarSha256\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\"treeSha256\":\"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\",\"fileCount\":42,\"totalBytes\":123456789},\"policyId\":\"track-p-native-fixture-layout-v1-discovery\",\"policySha256\":\"27e6019fc2e56012f4a58d72d5a53d0cc1adeace476171fb0d66fdadfcbb165c\",\"paths\":{\"userData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\userData\",\"sessionData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\sessionData\",\"logs\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\logs\",\"crashDumps\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\crashDumps\",\"temp\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\temp\",\"localAppData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\track-p\\\\runtime-integration\\\\custody\\\\11111111-1111-4111-8111-111111111111\\\\localAppData\"},\"locks\":{\"projectLock\":true,\"secretsShield\":true,\"readOnly\":true},\"capabilities\":{\"pairing\":false,\"modelModeObservation\":false,\"send\":false,\"draftSubmission\":false,\"queue\":false,\"replay\":false,\"toolDispatch\":false,\"workers\":false,\"osFallback\":false,\"goal\":false,\"automation\":false,\"provider\":false,\"plugins\":false,\"controlApi\":false,\"tunnel\":false,\"updates\":false},\"stage\":\"live\",\"timestamps\":{\"startedAt\":1764547200000,\"emittedAt\":1764547201250},\"startupOutcome\":\"observed\",\"windowObserved\":true,\"paintReady\":true,\"bootReadyAuthority\":false,\"preferences\":null,\"limitations\":{\"appLevelOnly\":true,\"osContainmentProof\":false,\"externalCustodyProof\":false,\"pixelVerificationProof\":false,\"crashAtomicPublication\":false,\"networkActive\":false}}",
  "{\"schema\":1,\"kind\":\"shutdown\",\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"discovery\",\"runId\":\"11111111-1111-4111-8111-111111111111\",\"bootId\":\"22222222-2222-4222-8222-222222222222\",\"role\":\"primary\",\"sequence\":1,\"pid\":4242,\"creationFileTime\":\"133800000001234567\",\"receiptName\":\"evidence/22222222-2222-4222-8222-222222222222-shutdown.json\",\"artifactPin\":{\"schema\":1,\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"discovery\",\"policyId\":\"track-p-native-fixture-layout-v1-discovery\",\"policySha256\":\"27e6019fc2e56012f4a58d72d5a53d0cc1adeace476171fb0d66fdadfcbb165c\",\"artifactManifestSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"exeSha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"asarSha256\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\"treeSha256\":\"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\",\"fileCount\":42,\"totalBytes\":123456789},\"policyId\":\"track-p-native-fixture-layout-v1-discovery\",\"policySha256\":\"27e6019fc2e56012f4a58d72d5a53d0cc1adeace476171fb0d66fdadfcbb165c\",\"paths\":{\"userData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\userData\",\"sessionData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\sessionData\",\"logs\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\logs\",\"crashDumps\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\crashDumps\",\"temp\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\temp\",\"localAppData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\track-p\\\\runtime-integration\\\\custody\\\\11111111-1111-4111-8111-111111111111\\\\localAppData\"},\"locks\":{\"projectLock\":true,\"secretsShield\":true,\"readOnly\":true},\"capabilities\":{\"pairing\":false,\"modelModeObservation\":false,\"send\":false,\"draftSubmission\":false,\"queue\":false,\"replay\":false,\"toolDispatch\":false,\"workers\":false,\"osFallback\":false,\"goal\":false,\"automation\":false,\"provider\":false,\"plugins\":false,\"controlApi\":false,\"tunnel\":false,\"updates\":false},\"stage\":\"closed\",\"timestamps\":{\"startedAt\":1764547200000,\"closingAt\":1764547260000,\"emittedAt\":1764547260450},\"closeDisposition\":\"closed\",\"startupCompleted\":true,\"windowObserved\":true,\"paintReady\":true,\"preferences\":null,\"ownedCleanupVerified\":true,\"limitations\":{\"appLevelOnly\":true,\"osContainmentProof\":false,\"externalCustodyProof\":false,\"pixelVerificationProof\":false,\"crashAtomicPublication\":false,\"networkActive\":false}}",
  "{\"schema\":1,\"kind\":\"shutdown\",\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"discovery\",\"runId\":\"11111111-1111-4111-8111-111111111111\",\"bootId\":\"22222222-2222-4222-8222-222222222222\",\"role\":\"primary\",\"sequence\":1,\"pid\":4242,\"creationFileTime\":\"133800000001234567\",\"receiptName\":\"evidence/22222222-2222-4222-8222-222222222222-shutdown.json\",\"artifactPin\":{\"schema\":1,\"build\":\"GF_TRACK_P_CONNECTED_V1\",\"lane\":\"track-p-connected-v1\",\"variant\":\"discovery\",\"policyId\":\"track-p-native-fixture-layout-v1-discovery\",\"policySha256\":\"27e6019fc2e56012f4a58d72d5a53d0cc1adeace476171fb0d66fdadfcbb165c\",\"artifactManifestSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"exeSha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"asarSha256\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\"treeSha256\":\"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\",\"fileCount\":42,\"totalBytes\":123456789},\"policyId\":\"track-p-native-fixture-layout-v1-discovery\",\"policySha256\":\"27e6019fc2e56012f4a58d72d5a53d0cc1adeace476171fb0d66fdadfcbb165c\",\"paths\":{\"userData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\userData\",\"sessionData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\sessionData\",\"logs\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\logs\",\"crashDumps\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\crashDumps\",\"temp\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\native-pragmatic-runs-v1\\\\11111111-1111-4111-8111-111111111111\\\\runtime\\\\temp\",\"localAppData\":\"C:\\\\Stage\\\\outputs\\\\gf-g2-20261130\\\\track-p\\\\runtime-integration\\\\custody\\\\11111111-1111-4111-8111-111111111111\\\\localAppData\"},\"locks\":{\"projectLock\":true,\"secretsShield\":true,\"readOnly\":true},\"capabilities\":{\"pairing\":false,\"modelModeObservation\":false,\"send\":false,\"draftSubmission\":false,\"queue\":false,\"replay\":false,\"toolDispatch\":false,\"workers\":false,\"osFallback\":false,\"goal\":false,\"automation\":false,\"provider\":false,\"plugins\":false,\"controlApi\":false,\"tunnel\":false,\"updates\":false},\"stage\":\"closing\",\"timestamps\":{\"startedAt\":1764547200000,\"closingAt\":1764547215000,\"emittedAt\":1764547215200},\"closeDisposition\":\"hold\",\"startupCompleted\":false,\"windowObserved\":true,\"paintReady\":false,\"preferences\":null,\"ownedCleanupVerified\":false,\"limitations\":{\"appLevelOnly\":true,\"osContainmentProof\":false,\"externalCustodyProof\":false,\"pixelVerificationProof\":false,\"crashAtomicPublication\":false,\"networkActive\":false}}"
] as const;
const pins = [[2663,"4054ce4c30ccc9e8bf61d9c82331e4f76702d7aa43b86019272dff96002119ef"],[2718,"87bbb622081a85dcdf8928d3240579790600d422f1164e49d3284655394684bb"],[2720,"70544cca9a7c3bed3077b154e2b9b9b5c17d3fac20943adfa4b7aa9f6b43d3fb"]] as const;

const REFUSED = 'TRACK_P_DISCOVERY_RECEIPT_REFUSED';
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const record = (i = 0) => JSON.parse(vectors[i]!) as TrackPNativeReceipt;
const bootIds = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444'] as const;
const start = () => publication(record(0));
const stop = () => publication(record(1));
const hold = () => publication(record(2));

function fixture(role: TrackPNativeRole = 'primary', variant: TrackPNativeVariant = 'discovery') {
  const r = record(), sequence = ({ primary: 1, secondary: 2, restart: 3 } as const)[role];
  const stageBase = 'C:\\Stage\\outputs\\gf-g2-20261130';
  const root = stageBase + '\\native-pragmatic-runs-v1\\' + r.runId;
  const candidate = stageBase + '\\candidate-pragmatic-v1\\win-unpacked', resources = candidate + '\\resources';
  const paths = { stageBase, candidate, resources, executable: candidate + '\\GemForge.exe', asar: resources + '\\app.asar',
    root, marker: root + '\\track-p-run.json', project: root + '\\synthetic-project', evidence: root + '\\evidence', ...r.paths };
  const marker = { schema: 1, build: r.build, mode: 'connected', runId: r.runId, root, createdAt: 1764547199000 };
  const markerBytes = new TextEncoder().encode(JSON.stringify(marker));
  const SystemRoot = 'S:\\Windows';
  const env = { SystemRoot, WINDIR: SystemRoot, SystemDrive: 'S:', OS: 'Windows_NT' as const,
    PROCESSOR_ARCHITECTURE: 'AMD64' as const, NUMBER_OF_PROCESSORS: '12',
    ComSpec: SystemRoot + '\\System32\\cmd.exe',
    PATH: [SystemRoot + '\\System32', SystemRoot, SystemRoot + '\\System32\\Wbem'].join(';'),
    LOCALAPPDATA: paths.localAppData, TEMP: paths.temp, TMP: paths.temp, TMPDIR: paths.temp };
  const bootId = bootIds[sequence - 1]!, policy = getTrackPNativeFixturePolicy(variant);
  const preferences = variant === 'runtime' ? { revision: role === 'primary' ? 0 : 1, sha256: 'e'.repeat(64), bytes: 356 } : null;
  const d: TrackPNativeBootDescriptor = {
    schema: 1, artifactPin: { ...r.artifactPin, variant, policyId: policy.id, policySha256: policy.digest },
    runId: r.runId, bootId, role, sequence, priorBootIds: bootIds.slice(0, sequence - 1),
    pid: r.pid, creationFileTime: r.creationFileTime,
    marker: { createdAt: marker.createdAt, byteLength: markerBytes.length, sha256: sha(markerBytes) },
    preferences, paths, argv: ['--gf-track-p-root', root, '--gf-connected'], cwd: root, env,
    descriptorName: trackPNativeDescriptorName(role),
    startupReceiptName: role === 'secondary' ? null : trackPNativeReceiptName(bootId, 'startup'),
    shutdownReceiptName: role === 'secondary' ? null : trackPNativeReceiptName(bootId, 'shutdown'),
    previousExit: role === 'restart' ? { bootId: bootIds[0], shutdownReceiptName: trackPNativeReceiptName(bootIds[0], 'shutdown'),
      shutdownSha256: '1'.repeat(64), closedLayoutSha256: '2'.repeat(64), exitCode: 0, jobActive: 0, ambiguousEffect: false, preferences } : null
  };
  const input = { descriptorBytes: encodeTrackPNativeBootDescriptor(d), descriptorName: d.descriptorName, pid: d.pid,
    platform: 'win32', arch: 'x64', packaged: true, execPath: paths.executable, resourcesPath: paths.resources,
    argv: [paths.executable, ...d.argv], cwd: root, env: { ...env }, root, runId: d.runId, markerPath: paths.marker, markerBytes };
  const publish = vi.fn((_p: TrackPNativeReceiptPublication) => true);
  return { d, input, publish, downstream: { publish } };
}
function controller() {
  const f = fixture(), binding = bind(f.input, f.downstream);
  return { ...f, binding, sink: binding.receiptSink };
}
function changed(index: number, patch: Record<string, unknown>) { return publication({ ...record(index), ...patch }); }
function withElectron<T>(work: () => T): T {
  const before = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  Object.defineProperty(process.versions, 'electron', { value: '44.3.0', configurable: true });
  try { return work(); }
  finally { if (before) Object.defineProperty(process.versions, 'electron', before); else Reflect.deleteProperty(process.versions, 'electron'); }
}
describe('RI-D3 independent discovery publication vectors', () => {
  it.each([0, 1, 2])('pins vector %i to literal bytes and SHA256', i => {
    const bytes = new TextEncoder().encode(vectors[i]!);
    const p = publication(record(i));
    expect(bytes.length).toBe(pins[i]![0]);
    expect(sha(bytes)).toBe(pins[i]![1]);
    expect(p.byteLength).toBe(pins[i]![0]); expect(p.sha256).toBe(pins[i]![1]);
    expect(p.bytes).toEqual(bytes);
    expect(decodeTrackPNativeReceipt(bytes, record(i))).toEqual(record(i));
  });
});

describe('RI-D3 observation-bound receipt fixture (no native authority)', () => {
  it('captures one snapshot and publishes exact primary startup and clean terminal once', () => {
    const f = controller(), original = start();
    expect(f.binding.bootId).toBe(f.d.bootId);
    expect(f.binding.receiptContext.pid).toBe(f.d.pid);
    expect(f.binding.receiptContext.paths).toEqual(record().paths);
    expect(Object.isFrozen(f.binding.receiptContext.paths)).toBe(true);
    f.input.descriptorBytes.fill(0); f.input.markerBytes.fill(0); f.input.argv[0] = 'foreign';
    f.input.env.TEMP = 'foreign';
    f.downstream.publish = vi.fn(() => false);
    expect(f.sink.publish(original)).toBe(true);
    const delivered = f.publish.mock.calls[0]![0];
    expect(delivered.bytes).toEqual(original.bytes); expect(delivered.bytes).not.toBe(original.bytes);
    expect(delivered.receipt).not.toBe(original.receipt);
    expect(f.sink.publish(stop())).toBe(true);
    expect(f.publish.mock.calls.map(([p]) => p.receiptName)).toEqual([f.d.startupReceiptName, f.d.shutdownReceiptName]);
    expect(f.sink.publish(stop())).toBe(false); expect(f.sink.publish(start())).toBe(false);
    expect(f.publish).toHaveBeenCalledTimes(2); expect(f.downstream.publish).not.toHaveBeenCalled();
  });

  it('binds restart to its exact boot, sequence and prior claim without proving custody', () => {
    const f = fixture('restart'), binding = bind(f.input, f.downstream);
    expect(binding.bootId).toBe(f.d.bootId);
    expect(binding.receiptContext.role).toBe('restart');
    const make = (i: number) => changed(i, { bootId: f.d.bootId, role: 'restart', sequence: 3,
      receiptName: i === 0 ? f.d.startupReceiptName : f.d.shutdownReceiptName });
    expect(binding.receiptSink.publish(make(0))).toBe(true);
    expect(binding.receiptSink.publish(make(1))).toBe(true);
    for (const [p] of f.publish.mock.calls) {
      expect(p.receipt.limitations.externalCustodyProof).toBe(false);
      expect(p.receipt.limitations.osContainmentProof).toBe(false);
      expect(p.receipt.preferences).toBeNull();
    }
  });

  it.each(['secondary', 'runtime', 'forged', 'pid', 'getter', 'proxy'] as const)('rejects %s raw observation before sink access', mode => {
    const f = fixture(mode === 'secondary' ? 'secondary' : 'primary', mode === 'runtime' ? 'runtime' : 'discovery');
    const trap = vi.fn(() => { throw Error('fixture'); });
    let input: unknown = f.input;
    if (mode === 'forged') input = { kind: 'local-observation-match', descriptorClaims: f.d };
    if (mode === 'pid') input = { ...f.input, pid: 1 };
    if (mode === 'getter') input = Object.defineProperty({ ...f.input }, 'pid', { get: trap });
    if (mode === 'proxy') input = new Proxy(f.input, { ownKeys: trap });
    const downstream = Object.defineProperty({}, 'publish', { enumerable: true, get: trap });
    expect(() => bind(input, downstream)).toThrow(REFUSED);
    expect(trap).not.toHaveBeenCalled(); expect(f.publish).not.toHaveBeenCalled();
  });

  it('rejects non-data sink and real Electron before any supplied access', () => {
    const f = fixture(), trap = vi.fn(() => { throw Error('fixture'); });
    expect(() => bind(f.input, Object.defineProperty({}, 'publish', { enumerable: true, get: trap }))).toThrow(REFUSED);
    expect(() => bind(f.input, { publish: new Proxy(f.publish, { apply: trap }) })).toThrow(REFUSED);
    withElectron(() => expect(() => bind(new Proxy(f.input, { ownKeys: trap }), {})).toThrow(REFUSED));
    expect(trap).not.toHaveBeenCalled();
    const b = bind(f.input, f.downstream);
    withElectron(() => expect(b.receiptSink.publish(new Proxy(start(), { ownKeys: trap }))).toBe(false));
    expect(trap).not.toHaveBeenCalled(); expect(f.publish).not.toHaveBeenCalled();
    expect(b.receiptSink.publish(start())).toBe(false);
  });

  it.each(['pid','filetime','boot','role','artifact','paths','localAppData','run','runtime'] as const)(
    'rejects valid canonical but foreign %s receipt and latches failure', mode => {
      const f = controller(), r = record();
      let p: TrackPNativeReceiptPublication;
      if (mode === 'pid') p = changed(0, { pid: 1 });
      else if (mode === 'filetime') p = changed(0, { creationFileTime: '1' });
      else if (mode === 'boot') p = changed(0, { bootId: bootIds[1], receiptName: trackPNativeReceiptName(bootIds[1], 'startup') });
      else if (mode === 'role') p = changed(0, { role: 'restart', sequence: 3 });
      else if (mode === 'artifact') p = changed(0, { artifactPin: { ...r.artifactPin, asarSha256: '9'.repeat(64) } });
      else if (mode === 'paths') p = changed(0, { paths: Object.fromEntries(Object.entries(r.paths).map(([k,v]) => [k, v.replace('C:\\Stage','D:\\Other')])) });
      else if (mode === 'localAppData') p = changed(0, { paths: { ...r.paths, localAppData: 'D:\\Foreign' } });
      else if (mode === 'run') {
        const runId = '55555555-5555-4555-8555-555555555555';
        p = changed(0, { runId, paths: Object.fromEntries(Object.entries(r.paths).map(([k,v]) => [k, v.replace(r.runId, runId)])) });
      } else {
        const policy = getTrackPNativeFixturePolicy('runtime');
        p = changed(0, { variant: 'runtime', policyId: policy.id, policySha256: policy.digest,
          artifactPin: { ...r.artifactPin, variant: 'runtime', policyId: policy.id, policySha256: policy.digest },
          startupOutcome: 'ready', bootReadyAuthority: true, preferences: { revision: 0, sha256: 'e'.repeat(64), bytes: 356 } });
      }
      expect(f.sink.publish(p)).toBe(false);
      expect(f.sink.publish(start())).toBe(false); expect(f.sink.publish(stop())).toBe(false);
      expect(f.publish).not.toHaveBeenCalled();
    });

  it.each(['name','length','sha','bytes','noncanonical','record','locks','capability','limit','authority','prefs','getter','proxy','extra','shared'] as const)(
    'rejects %s publication tamper without invoking traps or downstream', mode => {
      const f = controller(), p = start(), trap = vi.fn(() => { throw Error('fixture'); });
      let value: unknown = p;
      if (mode === 'name') value = { ...p, receiptName: 'evidence/foreign.json' };
      if (mode === 'length') value = { ...p, byteLength: p.byteLength + 1 };
      if (mode === 'sha') value = { ...p, sha256: '0'.repeat(64) };
      if (mode === 'bytes') { const bytes = new Uint8Array(p.bytes); bytes[0] = bytes[0]! ^ 1; value = { ...p, bytes }; }
      if (mode === 'noncanonical') value = { ...p, bytes: new TextEncoder().encode(vectors[0] + '\n') };
      if (mode === 'record') value = { ...p, receipt: { ...p.receipt, pid: 1 } };
      if (mode === 'locks') value = { ...p, receipt: { ...p.receipt, locks: { ...p.receipt.locks, readOnly: false } } };
      if (mode === 'capability') value = { ...p, receipt: { ...p.receipt, capabilities: { ...p.receipt.capabilities, send: true } } };
      if (mode === 'limit') value = { ...p, receipt: { ...p.receipt, limitations: { ...p.receipt.limitations, externalCustodyProof: true } } };
      if (mode === 'authority') value = { ...p, receipt: { ...p.receipt, bootReadyAuthority: true } };
      if (mode === 'prefs') value = { ...p, receipt: { ...p.receipt, preferences: { revision: 0, sha256: 'e'.repeat(64), bytes: 356 } } };
      if (mode === 'getter') value = Object.defineProperty({ ...p }, 'receipt', { get: trap });
      if (mode === 'proxy') value = new Proxy(p, { ownKeys: trap });
      if (mode === 'extra') value = { ...p, [Symbol('extra')]: true };
      if (mode === 'shared') { const bytes = new Uint8Array(new SharedArrayBuffer(p.byteLength)); bytes.set(p.bytes); value = { ...p, bytes }; }
      expect(f.sink.publish(value as TrackPNativeReceiptPublication)).toBe(false);
      expect(f.sink.publish(start())).toBe(false);
      expect(f.publish).not.toHaveBeenCalled(); expect(trap).not.toHaveBeenCalled();
    });

  it('allows one conservative pre-start HOLD, never a later startup or terminal', () => {
    const f = controller();
    expect(f.sink.publish(stop())).toBe(false);
    expect(f.sink.publish(hold())).toBe(true);
    expect(f.sink.publish(start())).toBe(false); expect(f.sink.publish(hold())).toBe(false);
    expect(f.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ receiptName: f.d.shutdownReceiptName }));
  });

  it.each(['duplicate-start','start-drift','clock-regression'] as const)('latches %s and permits only conservative HOLD', mode => {
    const f = controller();
    expect(f.sink.publish(start())).toBe(true);
    const invalid = mode === 'duplicate-start' ? start() : changed(1, {
      timestamps: mode === 'start-drift'
        ? { startedAt: 1764547200001, closingAt: 1764547260000, emittedAt: 1764547260450 }
        : { startedAt: 1764547200000, closingAt: 1764547201000, emittedAt: 1764547201100 }
    });
    expect(f.sink.publish(invalid)).toBe(false);
    expect(f.sink.publish(stop())).toBe(false); expect(f.sink.publish(hold())).toBe(true);
    expect(f.publish).toHaveBeenCalledTimes(2);
  });

  it.each(['false','throw','mutate','reenter','electron-drift'] as const)(
    'marks attempted startup ambiguous on %s, never retries, allows only incomplete HOLD', mode => {
      const f = controller(), p = start(), before = Object.getOwnPropertyDescriptor(process.versions,'electron');
      f.publish.mockImplementationOnce(delivered => {
        if (mode === 'false') return false;
        if (mode === 'throw') throw Error('possible write');
        if (mode === 'mutate') delivered.bytes[0] = delivered.bytes[0]! ^ 1;
        if (mode === 'reenter') expect(f.sink.publish(hold())).toBe(false);
        if (mode === 'electron-drift') Object.defineProperty(process.versions, 'electron', { value: '44.3.0', configurable: true });
        return true;
      });
      try { expect(f.sink.publish(p)).toBe(false); }
      finally { if (before) Object.defineProperty(process.versions,'electron',before); else Reflect.deleteProperty(process.versions,'electron'); }
      expect(f.publish).toHaveBeenCalledTimes(1);
      expect(f.sink.publish(start())).toBe(false); expect(f.sink.publish(stop())).toBe(false);
      expect(f.sink.publish(changed(2, { startupCompleted: true, paintReady: true }))).toBe(false);
      expect(f.sink.publish(hold())).toBe(true); expect(f.publish).toHaveBeenCalledTimes(2);
    });

  it.each(['false','throw','reenter','mutate'] as const)('never retries an attempted terminal on %s', mode => {
    const f = controller();
    expect(f.sink.publish(start())).toBe(true);
    f.publish.mockImplementationOnce(p => {
      if (mode === 'false') return false;
      if (mode === 'throw') throw Error('possible write');
      if (mode === 'reenter') expect(f.sink.publish(hold())).toBe(false);
      if (mode === 'mutate') p.bytes[0] = p.bytes[0]! ^ 1;
      return true;
    });
    expect(f.sink.publish(stop())).toBe(false);
    expect(f.sink.publish(hold())).toBe(false); expect(f.sink.publish(stop())).toBe(false);
    expect(f.publish).toHaveBeenCalledTimes(2);
  });

  it('invalidates a reentrant HOLD even when the controller was already failed', () => {
    const f = controller();
    expect(f.sink.publish({ ...start(), sha256: '0'.repeat(64) })).toBe(false);
    f.publish.mockImplementationOnce(() => { expect(f.sink.publish(hold())).toBe(false); return true; });
    expect(f.sink.publish(hold())).toBe(false);
    expect(f.sink.publish(hold())).toBe(false); expect(f.publish).toHaveBeenCalledTimes(1);
  });

  it('rejects clock regression after ambiguous startup, then permits a monotonic incomplete HOLD', () => {
    const f = controller(); f.publish.mockReturnValueOnce(false);
    expect(f.sink.publish(start())).toBe(false);
    expect(f.sink.publish(changed(2, { timestamps: { startedAt: 1764547200000,
      closingAt: 1764547201000, emittedAt: 1764547201100 } }))).toBe(false);
    expect(f.sink.publish(hold())).toBe(true);
  });
});
