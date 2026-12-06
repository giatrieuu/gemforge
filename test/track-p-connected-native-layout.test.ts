import { describe, expect, it, vi } from 'vitest';
import { getTrackPNativeFixturePolicy, trackPNativeDescriptorName, trackPNativeReceiptName,
  matchTrackPNativeFixtureLayout, assertTrackPNativeFixtureTransition } from '../src/main/track-p-connected-native-layout.js';

const runId = '11111111-1111-4111-8111-111111111111';
const primary = '22222222-2222-4222-8222-222222222222';
const secondary = '33333333-3333-4333-8333-333333333333';
const restart = '44444444-4444-4444-8444-444444444444';
const foreign = '55555555-5555-4555-8555-555555555555';
const sha = (c: string) => c.repeat(64);
const identity = (n: number) => ({ volume: '0000000000000001', fileId: n.toString(16).padStart(32, '0') });
const marker = { createdAt: 12345, sha256: sha('a'), byteLength: 300 };
const pref0 = { revision: 0, sha256: sha('b'), bytes: 501 };
const pref1 = { revision: 1, sha256: sha('c'), bytes: 502 };
const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const anchors = {
  root: identity(1), runtime: identity(2), userData: identity(3), sessionData: identity(4),
  logs: identity(5), crashDumps: identity(6), temp: identity(7), project: identity(8),
  evidence: identity(9), marker: identity(10), stageBase: identity(11), candidate: identity(12),
  deployment: identity(13), resources: identity(14), executable: identity(15), archive: identity(16),
  runParent: identity(17), trackP: identity(51), integration: identity(52), custody: identity(53),
  custodyRun: identity(54), localAppData: identity(55)
};
const deploymentPins = { executable: { sha256: sha('d'), bytes: 246124544 }, archive: { sha256: sha('e'), bytes: 73822968 } };
const dirs = [
  ['', 'root'], ['runtime', 'runtime'], ['runtime/userData', 'userData'], ['runtime/sessionData', 'sessionData'],
  ['runtime/logs', 'logs'], ['runtime/crashDumps', 'crashDumps'], ['runtime/temp', 'temp'],
  ['synthetic-project', 'project'], ['evidence', 'evidence']
] as const;
const deploymentDirs = [
  ['', 'stageBase'], ['candidate-pragmatic-v1', 'candidate'], ['candidate-pragmatic-v1/win-unpacked', 'deployment'],
  ['candidate-pragmatic-v1/win-unpacked/resources', 'resources'], ['native-pragmatic-runs-v1', 'runParent'],
  ['track-p', 'trackP'], ['track-p/runtime-integration', 'integration'],
  ['track-p/runtime-integration/custody', 'custody'],
  ['track-p/runtime-integration/custody/' + runId, 'custodyRun'],
  ['track-p/runtime-integration/custody/' + runId + '/localAppData', 'localAppData']
] as const;
const exe = 'candidate-pragmatic-v1/win-unpacked/GemForge.exe';
const asar = 'candidate-pragmatic-v1/win-unpacked/resources/app.asar';
const prefPath = 'runtime/userData/track-p-preferences-v1.json';
const lockPath = 'runtime/userData/lockfile';
const d1 = { path: 'evidence/launch-primary.json', bootId: primary, identity: identity(21), sha256: sha('1'), bytes: 600 };
const d2 = { path: 'evidence/launch-secondary.json', bootId: secondary, identity: identity(22), sha256: sha('2'), bytes: 601 };
const d3 = { path: 'evidence/launch-restart.json', bootId: restart, identity: identity(23), sha256: sha('3'), bytes: 602 };
const s1 = { path: 'evidence/' + primary + '-startup.json', bootId: primary, identity: identity(24), sha256: sha('4'), bytes: 603 };
const c1 = { path: 'evidence/' + primary + '-shutdown.json', bootId: primary, identity: identity(25), sha256: sha('5'), bytes: 604 };
const s3 = { path: 'evidence/' + restart + '-startup.json', bootId: restart, identity: identity(26), sha256: sha('6'), bytes: 605 };
const c3 = { path: 'evidence/' + restart + '-shutdown.json', bootId: restart, identity: identity(27), sha256: sha('7'), bytes: 606 };
const directory = (path: string, id: ReturnType<typeof identity>) =>
  ({ path, kind: 'directory', identity: id, bytes: 0, sha256: null, links: null, reparse: false });
const file = (path: string, id: ReturnType<typeof identity>, bytes: number, digest: string) =>
  ({ path, kind: 'file', identity: id, bytes, sha256: digest, links: 1, reparse: false });

interface FixtureExpected {
  variant: string; policyId: string; policySha256: string; runId: string; bootId: string; role: string;
  sequence: number; priorBootIds: string[]; stage: string; marker: typeof marker;
  preferences: typeof pref0 | null; anchors: typeof anchors; deploymentPins: typeof deploymentPins;
  preferenceIdentity: ReturnType<typeof identity> | null; evidencePins: Array<typeof d1>;
  lockfile: ReturnType<typeof identity> | null; previousExit: { bootId: string; shutdownReceiptName: string;
    shutdownSha256: string; closedLayoutSha256: string; exitCode: number; jobActive: number; ambiguousEffect: boolean;
    preferences: typeof pref0 | null } | null;
}
function fixture(stage = 'prelaunch', role = 'primary', variant = 'runtime', extras: Record<string, unknown> = {}) {
  const policy = getTrackPNativeFixturePolicy(variant);
  const later = ['live', 'closing', 'closed'].includes(stage);
  const evidencePins = role === 'secondary' ? [d1, s1, d2] : role === 'restart'
    ? [d1, s1, d2, c1, d3, ...(later ? [s3] : []), ...(stage === 'closed' ? [c3] : [])]
    : [d1, ...(later ? [s1] : []), ...(stage === 'closed' ? [c1] : [])];
  const expected: FixtureExpected = { variant, policyId: policy.id, policySha256: policy.digest,
    runId, bootId: role === 'primary' ? primary : role === 'secondary' ? secondary : restart,
    role, sequence: role === 'primary' ? 1 : role === 'secondary' ? 2 : 3,
    priorBootIds: role === 'primary' ? [] : role === 'secondary' ? [primary] : [primary, secondary],
    stage, marker, preferences: variant === 'runtime' ? pref0 : null, anchors, deploymentPins,
    preferenceIdentity: variant === 'runtime' ? identity(30) : null, evidencePins, lockfile: null, previousExit: null,
    ...extras };
  return { expected, metadata: metadataFor(expected) };
}
function metadataFor(expected: FixtureExpected) {
  const { anchors: a, deploymentPins: dp, preferences: p, preferenceIdentity: pi, evidencePins: ep, lockfile: lock } = expected;
  const rows: Array<ReturnType<typeof file> | ReturnType<typeof directory>> = dirs.map(([name, key]) => directory(name, a[key]));
  rows.push(file('track-p-run.json', a.marker, expected.marker.byteLength, expected.marker.sha256));
  if (p && pi) rows.push(file(prefPath, pi, p.bytes, p.sha256));
  if (lock) rows.push(file(lockPath, lock, 0, emptySha));
  for (const e of ep) rows.push(file(e.path, e.identity, e.bytes, e.sha256));
  const deployment: typeof rows = deploymentDirs.map(([name, key]) => directory(name.replace(runId, expected.runId), a[key]));
  deployment.push(file(exe, a.executable, dp.executable.bytes, dp.executable.sha256),
    file(asar, a.archive, dp.archive.bytes, dp.archive.sha256));
  return { rows, deployment };
}
const match = (f: ReturnType<typeof fixture>, prior?: unknown) => matchTrackPNativeFixtureLayout(f.expected, f.metadata, prior);
const transition = (a: ReturnType<typeof fixture>, b: ReturnType<typeof fixture>, prior?: unknown) =>
  assertTrackPNativeFixtureTransition(a.expected, a.metadata, b.expected, b.metadata, prior);
const held = (fn: () => unknown) => expect(fn).toThrow('TRACK_P_NATIVE_LAYOUT_HOLD');
function row(f: ReturnType<typeof fixture>, path: string) { return f.metadata.rows.find(r => r.path === path)!; }

function closedPrimary(variant = 'runtime', withSecondary = true) {
  return fixture('closed', 'primary', variant, { evidencePins: [d1, s1, ...(withSecondary ? [d2] : []), c1] });
}
function restartFixture(prior = closedPrimary(), stage = 'prelaunch', extras: Record<string, unknown> = {}) {
  const p = prior.expected;
  return fixture(stage, 'restart', p.variant, { preferences: p.preferences, preferenceIdentity: p.preferenceIdentity,
    previousExit: { bootId: primary, shutdownReceiptName: c1.path, shutdownSha256: c1.sha256, closedLayoutSha256: match(prior).layoutSha256,
      exitCode: 0, jobActive: 0, ambiguousEffect: false, preferences: p.preferences }, ...extras });
}

describe('compiled Track P fixture policy and metadata-only layout', () => {
  it('provides distinct immutable compiled policies and only exact fixed names', () => {
    const a = getTrackPNativeFixturePolicy('runtime'), b = getTrackPNativeFixturePolicy('discovery');
    expect(a.digest).toMatch(/^[a-f0-9]{64}$/); expect(b.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(a.id).not.toBe(b.id); expect(a.digest).not.toBe(b.digest);
    expect(getTrackPNativeFixturePolicy('runtime')).toBe(a); expect(Object.isFrozen(a)).toBe(true);
    expect(trackPNativeDescriptorName('primary')).toBe('evidence/launch-primary.json');
    expect(trackPNativeDescriptorName('secondary')).toBe('evidence/launch-secondary.json');
    expect(trackPNativeDescriptorName('restart')).toBe('evidence/launch-restart.json');
    expect(trackPNativeReceiptName(primary, 'startup')).toBe('evidence/' + primary + '-startup.json');
    expect(trackPNativeReceiptName(primary, 'shutdown')).toBe('evidence/' + primary + '-shutdown.json');
    const trap = vi.fn(() => { throw Error('trap'); });
    for (const v of [null, 'Runtime', 'runtime\n', { toString: trap }, new Proxy({}, { get: trap })]) {
      held(() => getTrackPNativeFixturePolicy(v)); held(() => trackPNativeDescriptorName(v));
    }
    for (const v of ['../foreign', primary + '\n', '22222222-2222-1222-8222-222222222222', primary.replace('22222222', 'AAAAAAAA')])
      held(() => trackPNativeReceiptName(v, 'startup'));
    held(() => trackPNativeReceiptName(primary, 'ready')); expect(trap).not.toHaveBeenCalled();
  });
  it.each(['runtime', 'discovery'])('accepts complete %s structural stages, without inferring readiness or authority', variant => {
    const stages = ['prelaunch', 'preclaim', 'postclaim', 'pre-window', 'committed-document', 'live', 'closing', 'closed'];
    const fs = stages.map(stage => fixture(stage, 'primary', variant));
    for (const f of fs) {
      const out = match(f);
      expect(out).toMatchObject({ stage: f.expected.stage, role: 'primary', runId, bootId: primary, variant });
      expect(out.layoutSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(Object.isFrozen(out)).toBe(true);
      expect(Object.keys(out)).not.toContain('ready');
      expect(Object.keys(out)).not.toContain('permit');
      expect(out.rowCount).toBe(f.metadata.rows.length + f.metadata.deployment.length);
      expect(out.totalBytes).toBe([...f.metadata.rows, ...f.metadata.deployment].reduce((n, r) => n + r.bytes, 0));
      const shuffled = { ...f, metadata: { rows: [...f.metadata.rows].reverse(), deployment: [...f.metadata.deployment].reverse() } };
      expect(match(shuffled)).toEqual(out);
    }
    for (let i = 1; i < fs.length; i++) expect(transition(fs[i-1]!, fs[i]!)).toEqual(match(fs[i]!));
    expect(match(closedPrimary(variant, false)).stage).toBe('closed');
  });
  it('uses secondary metadata only, requires the live primary pins and never allows secondary receipts or runtime stages', () => {
    const live = fixture('live'), secondaryStages = ['prelaunch', 'preclaim', 'postclaim'].map(s => fixture(s, 'secondary'));
    const secondaryLive = fixture('live', 'secondary');
    held(() => match(secondaryLive));
    expect(transition(live, secondaryStages[0]!).preferenceMode).toBe('metadata-only');
    expect(transition(secondaryStages[0]!, secondaryStages[1]!).stage).toBe('preclaim');
    expect(transition(secondaryStages[1]!, secondaryStages[2]!).stage).toBe('postclaim');
    expect(transition(secondaryStages[2]!, fixture('live', 'primary', 'runtime', { evidencePins: [d1, s1, d2] })).role).toBe('primary');
    held(() => transition(fixture('live', 'primary', 'runtime', { evidencePins: [d1, s1, d2] }), secondaryStages[0]!));
    held(() => match(fixture('preclaim', 'secondary', 'runtime', { evidencePins: [d1, d2] })));
    held(() => match(fixture('postclaim', 'secondary', 'runtime', { evidencePins: [d1, s1, d2, { ...s1, path: 'evidence/' + secondary + '-startup.json', bootId: secondary, identity: identity(40) }] })));
    held(() => transition(secondaryStages[1]!, fixture('postclaim', 'secondary', 'runtime', { preferences: pref1, preferenceIdentity: identity(40) })));
  });
  it.each(['runtime', 'discovery'])('recomputes the exact prior closed snapshot for clean %s restart', variant => {
    const prior = closedPrimary(variant), fresh = restartFixture(prior);
    held(() => match(fresh));
    expect(match(fresh, prior)).toMatchObject({ bootId: restart, stage: 'prelaunch', role: 'restart' });
    expect(transition(prior, fresh)).toEqual(match(fresh, prior));
    const preclaim = restartFixture(prior, 'preclaim');
    expect(transition(fresh, preclaim, prior)).toEqual(match(preclaim, prior));
    const only = closedPrimary(variant, false);
    held(() => match(restartFixture(only), only));
    held(() => match(fresh, closedPrimary(variant, false)));
    held(() => match(fresh, { ...prior, expected: { ...prior.expected, runId: foreign } }));
    const changed = closedPrimary(variant);
    changed.metadata.rows.find(r => r.path === c1.path)!.sha256 = sha('9');
    held(() => match(fresh, changed));
  });
  it('allows only independent live CAS +1 with replacement identity, keeps the verified pin through close', () => {
    const live = fixture('live');
    const next = fixture('live', 'primary', 'runtime', { preferences: pref1, preferenceIdentity: identity(31) });
    expect(transition(live, next)).toEqual(match(next));
    const closing = fixture('closing', 'primary', 'runtime', { preferences: pref1, preferenceIdentity: identity(31) });
    expect(transition(next, closing)).toEqual(match(closing));
    for (const bad of [
      fixture('live', 'primary', 'runtime', { preferences: { ...pref0, sha256: sha('9') } }),
      fixture('live', 'primary', 'runtime', { preferences: { ...pref0, bytes: pref0.bytes + 1 } }),
      fixture('live', 'primary', 'runtime', { preferenceIdentity: identity(31) }),
      fixture('live', 'primary', 'runtime', { preferences: { ...pref1, revision: 2 }, preferenceIdentity: identity(31) }),
      fixture('live', 'primary', 'runtime', { preferences: pref1 }),
      fixture('live', 'primary', 'runtime', { preferences: { ...pref1, sha256: pref0.sha256 }, preferenceIdentity: identity(31) }),
      closing
    ]) held(() => transition(live, bad));
    held(() => transition(next, live));
    held(() => transition(fixture('pre-window'), next));
    const altered = fixture('live'); row(altered, prefPath).sha256 = pref1.sha256;
    held(() => match(altered));
  });
  it('retains exact prior closed proof while restart progresses and performs a new +1 CAS', () => {
    const prior = closedPrimary(), first = restartFixture(prior);
    const subsequent = ['preclaim', 'postclaim', 'pre-window', 'committed-document', 'live']
      .map(stage => restartFixture(prior, stage));
    const chain = [first, ...subsequent];
    for (let i = 1; i < chain.length; i++) expect(transition(chain[i-1]!, chain[i]!, prior)).toEqual(match(chain[i]!, prior));
    const advanced = restartFixture(prior, 'live', { preferences: pref1, preferenceIdentity: identity(31) });
    expect(transition(chain.at(-1)!, advanced, prior)).toEqual(match(advanced, prior));
    const closing = restartFixture(prior, 'closing', { preferences: pref1, preferenceIdentity: identity(31) });
    expect(transition(advanced, closing, prior).stage).toBe('closing');
    expect(transition(closing, restartFixture(prior, 'closed', { preferences: pref1, preferenceIdentity: identity(31) }), prior).stage).toBe('closed');
    const repinned = closedPrimary('runtime');
    repinned.expected.preferences = pref1; repinned.expected.preferenceIdentity = identity(31);
    repinned.metadata = metadataFor(repinned.expected);
    held(() => transition(chain.at(-1)!, restartFixture(repinned, 'live'), repinned));
  });
  it('allows only bounded known zero-byte lockfile metadata and modeled lock lifecycle', () => {
    const before = fixture('preclaim'), after = fixture('postclaim', 'primary', 'runtime', { lockfile: identity(41) });
    expect(transition(before, after).stage).toBe('postclaim');
    const bad = fixture('postclaim', 'primary', 'runtime', { lockfile: identity(41) });
    row(bad, lockPath).bytes = 1; held(() => match(bad));
    held(() => transition(after, fixture('pre-window')));
    const close = fixture('closing', 'primary', 'runtime', { lockfile: identity(41) });
    expect(transition(close, closedPrimary('runtime', false)).stage).toBe('closed');
  });
  it.each(['Cache', 'runtime/sessionData/Cache', 'runtime/userData/track-p-preferences-v1.json.tmp', 'evidence/other.json',
    'runtime/userData/config.json', 'Runtime', 'runtime/userData/../logs', 'runtime/userData/track-p-preferences-v1.json:stream',
    'runtime/userData/CON', 'runtime\\userData', 'runtime/userData/lockfile.', 'runtime/userData/' + 'x'.repeat(256),
    'runtime/' + 'a/'.repeat(65) + 'x', 'runtime/' + 'x'.repeat(1025)])('HOLD unknown or noncanonical entry %s; no automatic adoption', name => {
    const f = fixture();
    f.metadata.rows.push(file(name, identity(50), 1, sha('f')));
    held(() => match(f)); held(() => match(f));
    f.metadata.rows.pop(); expect(match(f).stage).toBe('prelaunch');
  });
  it.each(['missing', 'duplicate path', 'duplicate identity', 'wrong kind', 'hardlink', 'reparse', 'changed marker identity',
    'changed marker size', 'changed marker digest', 'changed dir identity', 'changed deployment identity', 'changed archive digest',
    'changed descriptor digest', 'oversize', 'negative zero', 'unknown digest', 'unsafe number', 'extra row field', 'too many rows',
    'wrong volume'])('rejects %s metadata', kind => {
    const f = fixture();
    switch (kind) {
      case 'missing': f.metadata.rows.pop(); break;
      case 'duplicate path': f.metadata.rows.push({ ...f.metadata.rows[0]! }); break;
      case 'duplicate identity': row(f, prefPath).identity = anchors.marker; break;
      case 'wrong kind': row(f, 'runtime/logs').kind = 'file'; break;
      case 'hardlink': row(f, prefPath).links = 2; break;
      case 'reparse': row(f, 'runtime/temp').reparse = true; break;
      case 'changed marker identity': row(f, 'track-p-run.json').identity = identity(99); break;
      case 'changed marker size': row(f, 'track-p-run.json').bytes++; break;
      case 'changed marker digest': row(f, 'track-p-run.json').sha256 = sha('f'); break;
      case 'changed dir identity': row(f, 'runtime/logs').identity = identity(99); break;
      case 'changed deployment identity': f.metadata.deployment[0]!.identity = identity(99); break;
      case 'changed archive digest': f.metadata.deployment.find(r => r.path === asar)!.sha256 = sha('f'); break;
      case 'changed descriptor digest': row(f, d1.path).sha256 = sha('f'); break;
      case 'oversize': row(f, prefPath).bytes = 65537; break;
      case 'negative zero': row(f, 'runtime').bytes = -0; break;
      case 'unknown digest': row(f, prefPath).sha256 = 'F'.repeat(64); break;
      case 'unsafe number': row(f, prefPath).bytes = Number.MAX_SAFE_INTEGER + 1; break;
      case 'extra row field': Object.assign(row(f, prefPath), { payload: 'secret' }); break;
      case 'too many rows': f.metadata.rows.push(...Array.from({ length: 513 }, (_, i) => file('evidence/x' + i, identity(100+i), 1, sha('f')))); break;
      case 'wrong volume': row(f, prefPath).identity = { ...identity(30), volume: '0000000000000002' }; break;
    }
    held(() => match(f));
  });
  it('accepts the exact 16 GiB aggregate boundary but holds on overflow even when both deployment files independently fit', () => {
    // Synthetic metadata only: no allocation or read of these claimed file sizes.
    const fileLimit = 8 * 1024 ** 3, totalLimit = 16 * 1024 ** 3;
    const overhead = marker.byteLength + pref0.bytes + d1.bytes;
    const withSizes = (executableBytes: number, archiveBytes: number) =>
      fixture('prelaunch', 'primary', 'runtime', { deploymentPins: {
        executable: { ...deploymentPins.executable, bytes: executableBytes },
        archive: { ...deploymentPins.archive, bytes: archiveBytes }
      } });
    const boundary = withSizes(fileLimit, fileLimit - overhead);
    expect(match(boundary).totalBytes).toBe(totalLimit);
    held(() => match(withSizes(fileLimit, fileLimit - overhead + 1)));
    held(() => match(withSizes(fileLimit, fileLimit)));
  });
  it('holds on an unknown child of the exact pinned candidate-owned LOCALAPPDATA directory without adopting it', () => {
    const f = fixture();
    const original = match(f);
    const child = directory('track-p/runtime-integration/custody/' + runId + '/localAppData/Cache', identity(99));
    const observed = { ...f.metadata, deployment: [...f.metadata.deployment, child] };
    held(() => matchTrackPNativeFixtureLayout(f.expected, observed));
    held(() => matchTrackPNativeFixtureLayout(f.expected, observed));
    expect(match(f)).toEqual(original);
  });
  it('rejects malformed own data, array holes, proxies, getters, symbols and extra fields without callback execution', () => {
    const f = fixture(), trap = vi.fn(() => { throw Error('trap'); });
    const expectBad = (expected: unknown, metadata: unknown) => held(() => matchTrackPNativeFixtureLayout(expected, metadata));
    expectBad(new Proxy(f.expected, { ownKeys: trap }), f.metadata);
    expectBad(Object.defineProperty({ ...f.expected }, 'marker', { enumerable: true, get: trap }), f.metadata);
    expectBad({ ...f.expected, [Symbol('extra')]: 0 }, f.metadata);
    expectBad(Object.create(f.expected), f.metadata);
    expectBad({ ...f.expected, evidencePins: new Proxy(f.expected.evidencePins, { get: trap }) }, f.metadata);
    expectBad(f.expected, { ...f.metadata, rows: new Proxy(f.metadata.rows, { get: trap }) });
    const holes = f.metadata.rows.slice(); delete holes[1]; expectBad(f.expected, { ...f.metadata, rows: holes });
    expectBad(f.expected, { ...f.metadata, rows: Object.assign(f.metadata.rows.slice(), { extra: true }) });
    expectBad(f.expected, { ...f.metadata, rows: [Object.defineProperty({ ...f.metadata.rows[0] }, 'path', { enumerable: true, get: trap }), ...f.metadata.rows.slice(1)] });
    expect(trap).not.toHaveBeenCalled();
  });
  it('rejects foreign policy, role/sequence/boot/stage, invalid pins and discovery preferences even if metadata agrees', () => {
    for (const extra of [
      { policyId: 'custom' }, { policySha256: sha('f') }, { role: 'primary', sequence: 2 }, { bootId: runId },
      { priorBootIds: [secondary] }, { stage: 'ready' }, { marker: { ...marker, byteLength: 8193 } },
      { marker: { ...marker, createdAt: 0 } }, { preferences: { ...pref0, bytes: 65537 } },
      { preferences: { ...pref0, revision: -0 } }, { preferences: pref1 },
      { evidencePins: [{ ...d1, bootId: foreign }] }, { evidencePins: [{ ...d1, bytes: 65537 }] },
      { preferenceIdentity: { ...identity(30), volume: '0000000000000002' } },
      { evidencePins: [d1, s1] }, { evidencePins: [] },
      { deploymentPins: { ...deploymentPins, executable: { ...deploymentPins.executable, bytes: Number.MAX_SAFE_INTEGER } } }
    ]) held(() => match(fixture('prelaunch', 'primary', 'runtime', extra)));
    held(() => match(fixture('preclaim', 'primary', 'discovery', { preferences: pref0, preferenceIdentity: identity(30) })));
  });
  it('does not let callers repin immutable anchors, marker, deployment, descriptors or receipts across stages', () => {
    const live = fixture('live');
    for (const extra of [
      { anchors: { ...anchors, root: identity(99) } },
      { anchors: { ...anchors, resources: identity(99) } },
      { anchors: { ...anchors, localAppData: identity(99) } },
      { marker: { ...marker, sha256: sha('f') } },
      { deploymentPins: { ...deploymentPins, archive: { ...deploymentPins.archive, sha256: sha('f') } } },
      { evidencePins: [{ ...d1, sha256: sha('f') }, s1] },
      { evidencePins: [d1, { ...s1, identity: identity(99) }] },
      { runId: foreign }, { bootId: foreign, evidencePins: [{ ...d1, bootId: foreign }, { ...s1, path: 'evidence/' + foreign + '-startup.json', bootId: foreign }] }
    ]) held(() => transition(live, fixture('closing', 'primary', 'runtime', extra)));
    held(() => transition(live, fixture('closed')));
  });
  it('restart denies stale exit/Job/effect/boot/shutdown/layout/preference proof, duplicate IDs and replaced anchors', () => {
    const prior = closedPrimary(), fresh = restartFixture(prior);
    const { shutdownReceiptName: _missingName, ...missingName } = fresh.expected.previousExit!;
    held(() => match(restartFixture(prior, 'prelaunch', { previousExit: missingName }), prior));
    for (const extra of [
      { exitCode: 1 }, { jobActive: 1 }, { ambiguousEffect: true }, { bootId: foreign },
      { shutdownReceiptName: 'evidence/' + secondary + '-shutdown.json' },
      { shutdownSha256: sha('f') }, { closedLayoutSha256: sha('f') }, { preferences: pref1 }
    ]) {
      held(() => match(restartFixture(prior, 'prelaunch', { previousExit: { ...fresh.expected.previousExit!, ...extra } }), prior));
    }
    held(() => match(restartFixture(prior, 'prelaunch', { priorBootIds: [primary, primary] }), prior));
    held(() => match(restartFixture(prior, 'prelaunch', { priorBootIds: [primary, foreign] }), prior));
    held(() => match(restartFixture(prior, 'prelaunch', { anchors: { ...anchors, root: identity(99) } }), prior));
    held(() => match(restartFixture(prior, 'prelaunch', { preferences: pref1, preferenceIdentity: identity(31) }), prior));
    held(() => match(restartFixture(prior, 'prelaunch', { evidencePins: [d1, d2, s1, { ...c1, sha256: sha('f') }, d3] }), prior));
    held(() => match(restartFixture(prior, 'live', { preferences: pref1, preferenceIdentity: identity(31),
      evidencePins: [d1, s1, d2, c1, { ...d3, identity: identity(30) }, s3] }), prior));
    held(() => match(fresh, { expected: { ...prior.expected, role: 'secondary' }, metadata: prior.metadata }));
  });
});
