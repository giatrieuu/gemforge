/**
 * RI-3 compiled fixture layout oracle. Pure, bounded captured metadata and
 * independent expected pins only. A match is not a native permit, filesystem
 * observation, renderer readiness, process/Job custody, or restart authority.
 * Unknown native footprint is HOLD, never automatic adoption.
 */
import { createHash } from 'node:crypto';
import { types } from 'node:util';

const HOLD = 'TRACK_P_NATIVE_LAYOUT_HOLD';
const variants = ['discovery', 'runtime'] as const;
const roles = ['primary', 'secondary', 'restart'] as const;
const stages = ['prelaunch', 'preclaim', 'postclaim', 'pre-window', 'committed-document', 'live', 'closing', 'closed'] as const;
type Variant = typeof variants[number];
type Role = typeof roles[number];
type Stage = typeof stages[number];
type Identity = Readonly<{ volume: string; fileId: string }>;
type Pin = Readonly<{ sha256: string; bytes: number }>;
type PreferencePin = Pin & Readonly<{ revision: number }>;
type EvidencePin = Pin & Readonly<{ path: string; bootId: string; identity: Identity }>;
type Marker = Readonly<{ createdAt: number; sha256: string; byteLength: number }>;
type PriorExit = Readonly<{ bootId: string; shutdownSha256: string; closedLayoutSha256: string;
  shutdownReceiptName: string;
  exitCode: 0; jobActive: 0; ambiguousEffect: false; preferences: PreferencePin | null }>;
type Row = Readonly<{ path: string; kind: 'directory' | 'file'; identity: Identity;
  bytes: number; sha256: string | null; links: 1 | null; reparse: false }>;

const LIMITS = Object.freeze({ rows: 512, relativeChars: 1024, componentChars: 255, components: 64,
  markerBytes: 8192, recordBytes: 65536, preferenceBytes: 65536, deploymentFileBytes: 8 * 1024 ** 3,
  aggregateBytes: 16 * 1024 ** 3, evidencePins: 7, identityVolumeHex: 16, identityFileHex: 32 });
const RUN_DIRS = [
  ['', 'root'], ['runtime', 'runtime'], ['runtime/userData', 'userData'], ['runtime/sessionData', 'sessionData'],
  ['runtime/logs', 'logs'], ['runtime/crashDumps', 'crashDumps'], ['runtime/temp', 'temp'],
  ['synthetic-project', 'project'], ['evidence', 'evidence']
] as const;
const DEPLOYMENT_DIRS = [
  ['', 'stageBase'], ['candidate-pragmatic-v1', 'candidate'], ['candidate-pragmatic-v1/win-unpacked', 'deployment'],
  ['candidate-pragmatic-v1/win-unpacked/resources', 'resources'], ['native-pragmatic-runs-v1', 'runParent']
] as const;
// Selected independently pinned stage-base anchors, not a whole artifact
// inventory. The external full-tree manifest is a separate RI-3 contract.
const CUSTODY_DIRS = [
  ['track-p', 'trackP'], ['track-p/runtime-integration', 'integration'],
  ['track-p/runtime-integration/custody', 'custody'],
  ['track-p/runtime-integration/custody/<runId>', 'custodyRun'],
  ['track-p/runtime-integration/custody/<runId>/localAppData', 'localAppData']
] as const;
const DEPLOYMENT_FILES = [
  ['candidate-pragmatic-v1/win-unpacked/GemForge.exe', 'executable'],
  ['candidate-pragmatic-v1/win-unpacked/resources/app.asar', 'archive']
] as const;
const MARKER_PATH = 'track-p-run.json', PREF_PATH = 'runtime/userData/track-p-preferences-v1.json',
  LOCK_PATH = 'runtime/userData/lockfile';
const ANCHOR_KEYS = [...RUN_DIRS.map(r => r[1]), 'marker', ...DEPLOYMENT_DIRS.map(r => r[1]),
  ...CUSTODY_DIRS.map(r => r[1]), ...DEPLOYMENT_FILES.map(r => r[1])] as const;
type AnchorKey = typeof ANCHOR_KEYS[number];
const descriptorNames = Object.freeze({
  primary: 'evidence/launch-primary.json', secondary: 'evidence/launch-secondary.json', restart: 'evidence/launch-restart.json'
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;
const VOL = /^[0-9a-f]{16}$/;
const FILE_ID = /^[0-9a-f]{32}$/;
const COMPONENT = /^[A-Za-z0-9._-]+$/;
const RESERVED = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i;
const EMPTY_SHA = createHash('sha256').update('').digest('hex');

type StageRule = Readonly<{ startup: boolean; shutdown: boolean; optionalSecondary: boolean; lockfile: true }>;
const early = Object.freeze({ startup: false, shutdown: false, optionalSecondary: false, lockfile: true as const });
const openPrimary = Object.freeze({ ...early, startup: true, optionalSecondary: true });
const openRestart = Object.freeze({ ...early, startup: true });
// "prelaunch" denotes the captured pre-resume layout with the exact descriptor
// already provisioned. No inference about an actual process birth is made.
const primaryRules = Object.freeze({
  prelaunch: early, preclaim: early, postclaim: early, 'pre-window': early, 'committed-document': early,
  live: openPrimary, closing: openPrimary, closed: Object.freeze({ ...openPrimary, shutdown: true })
});
const secondaryRules = Object.freeze({
  prelaunch: early, preclaim: early, postclaim: early, 'pre-window': null, 'committed-document': null,
  live: null, closing: null, closed: null
});
const restartRules = Object.freeze({
  prelaunch: early, preclaim: early, postclaim: early, 'pre-window': early, 'committed-document': early,
  live: openRestart, closing: openRestart, closed: Object.freeze({ ...openRestart, shutdown: true })
});
const stageRules: Readonly<Record<Role, Readonly<Record<Stage, StageRule | null>>>> = Object.freeze({
  primary: primaryRules, secondary: secondaryRules, restart: restartRules
});
const sequences = Object.freeze({ primary: 1, secondary: 2, restart: 3 });
const crossRoleEdges = [
  ['primary', 'live', 'secondary', 'prelaunch'],
  ['secondary', 'postclaim', 'primary', 'live'],
  ['primary', 'closed', 'restart', 'prelaunch']
] as const;
const lockAdditionEdge = ['preclaim', 'postclaim'] as const;
const lockRemovalEdge = ['closing', 'closed'] as const;
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex'); }
function compilePolicy(variant: Variant): Readonly<{ id: string; digest: string }> {
  const id = 'track-p-native-fixture-layout-v1-' + variant;
  // Include the exact static stage/rule/path/limit data, never a caller's table.
  // Semantic changes to the validation rules require a reviewed policy version.
  return Object.freeze({ id, digest: digest({ schema: 1, id, variant, limits: LIMITS, runDirectories: RUN_DIRS,
    deploymentDirectories: DEPLOYMENT_DIRS, custodyDirectories: CUSTODY_DIRS, deploymentFiles: DEPLOYMENT_FILES, marker: MARKER_PATH,
    preferences: variant === 'runtime' ? PREF_PATH : null, lockfile: LOCK_PATH, emptySha256: EMPTY_SHA,
    descriptorNames, receiptTemplate: 'evidence/<lowercase-uuidv4>-{startup|shutdown}.json',
    roles, stages, stageRules, sequences, crossRoleEdges, lockAdditionEdge, lockRemovalEdge,
    priorEvidence: { primary: [], secondary: ['primary:descriptor', 'primary:startup'],
      restart: ['primary:descriptor', 'primary:startup', 'primary:shutdown', 'secondary:descriptor'] },
    identity: { volume: VOL.source, fileId: FILE_ID.source, nonzero: true, unique: 'all-rows',
      sameVolume: 'stage-base', retainedIdentityPath: 'prior-closed-and-adjacent-snapshots',
      fileLinks: 1, directoryLinks: null, reparse: false },
    lexical: { component: COMPONENT.source, reserved: RESERVED.source, separator: '/', rootSentinel: '', exactCase: true },
    uuid: UUID.source, sha256: SHA.source, markerPin: 'stable-exact', directoryPins: 'stable-exact',
    deploymentPins: 'stable-exact', evidencePins: 'append-only-exact-boot-bound',
    preferenceTransition: 'live-to-live-only;+1;new-identity;changed-sha256;independent-expected',
    restart: 'primary-closed-with-secondary;exact-prior-closed-digest;exit0;jobActive0;no-ambiguous-effect;exact-prior-pins',
    secondary: 'metadata-only;no-own-receipts;no-CAS;return-to-primary-live',
    unknown: 'HOLD', proof: 'structural-metadata-only' }) });
}
const policies = Object.freeze({ discovery: compilePolicy('discovery'), runtime: compilePolicy('runtime') });

function refuse(): never { throw new Error(HOLD); }
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) refuse();
  return value as T;
}
export function getTrackPNativeFixturePolicy(variant: unknown): Readonly<{ id: string; digest: string }> {
  return policies[oneOf(variant, variants)];
}
export function trackPNativeDescriptorName(role: unknown): string { return descriptorNames[oneOf(role, roles)]; }
function uuid(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 36 || !UUID.test(value)) refuse();
  return value;
}
export function trackPNativeReceiptName(bootId: unknown, kind: unknown): string {
  return 'evidence/' + uuid(bootId) + '-' + oneOf(kind, ['startup', 'shutdown'] as const) + '.json';
}
function sha(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 64 || !SHA.test(value)) refuse();
  return value;
}
function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) refuse();
  return value;
}
function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
function lexical(value: unknown): string {
  if (typeof value !== 'string' || value.length > LIMITS.relativeChars) refuse();
  if (value === '') return value; // root sentinel, permitted only by exact table
  const components = value.split('/');
  if (components.length > LIMITS.components || components.some(part => !part || part.length > LIMITS.componentChars ||
      part === '.' || part === '..' || part.endsWith('.') || !COMPONENT.test(part) || RESERVED.test(part))) refuse();
  return value;
}

/** Capture exact enumerable own data; no accessors, proxies, symbols,
 * coercion, inheritance, sparse arrays or supplied callbacks. */
function data<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse();
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(k => typeof k !== 'string' || !(keys as readonly string[]).includes(k))) refuse();
  const out = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
    out[key] = d.value;
  }
  return out;
}
function list(value: unknown, max: number): unknown[] {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype) refuse();
  const length = integer(Object.getOwnPropertyDescriptor(value, 'length')?.value, 0, max);
  if (Reflect.ownKeys(value).length !== length + 1) refuse();
  const out: unknown[] = [];
  for (let i = 0; i < length; ++i) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
    out.push(d.value);
  }
  return out;
}
function identity(value: unknown): Identity {
  const { volume, fileId } = data(value, ['volume', 'fileId']);
  if (typeof volume !== 'string' || volume.length !== LIMITS.identityVolumeHex || !VOL.test(volume) || /^0+$/.test(volume) ||
      typeof fileId !== 'string' || fileId.length !== LIMITS.identityFileHex || !FILE_ID.test(fileId) || /^0+$/.test(fileId)) refuse();
  return { volume, fileId };
}
function identityKey(id: Identity): string { return id.volume + ':' + id.fileId; }
function pin(value: unknown, limit: number): Pin {
  const { sha256, bytes } = data(value, ['sha256', 'bytes']);
  return { sha256: sha(sha256), bytes: integer(bytes, 1, limit) };
}
function preference(value: unknown, variant: Variant): PreferencePin | null {
  if (variant === 'discovery') { if (value !== null) refuse(); return null; }
  const { revision, sha256, bytes } = data(value, ['revision', 'sha256', 'bytes']);
  return { revision: integer(revision, 0, Number.MAX_SAFE_INTEGER), sha256: sha(sha256), bytes: integer(bytes, 1, LIMITS.preferenceBytes) };
}
function evidence(value: unknown): EvidencePin {
  const { path, bootId, identity: id, sha256, bytes } = data(value, ['path', 'bootId', 'identity', 'sha256', 'bytes']);
  return { path: lexical(path), bootId: uuid(bootId), identity: identity(id), sha256: sha(sha256), bytes: integer(bytes, 1, LIMITS.recordBytes) };
}
function byPath<T extends { path: string }>(a: T, b: T): number { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0; }

interface Expected {
  variant: Variant; policyId: string; policySha256: string; runId: string; bootId: string;
  role: Role; sequence: number; priorBootIds: string[]; stage: Stage; marker: Marker;
  preferences: PreferencePin | null; anchors: Record<AnchorKey, Identity>; deploymentPins: { executable: Pin; archive: Pin };
  preferenceIdentity: Identity | null; evidencePins: EvidencePin[]; lockfile: Identity | null; previousExit: PriorExit | null;
}
function captureExpected(input: unknown): Expected {
  const x = data(input, ['variant', 'policyId', 'policySha256', 'runId', 'bootId', 'role', 'sequence',
    'priorBootIds', 'stage', 'marker', 'preferences', 'anchors', 'deploymentPins', 'preferenceIdentity',
    'evidencePins', 'lockfile', 'previousExit']);
  const variant = oneOf(x.variant, variants), policy = policies[variant];
  if (x.policyId !== policy.id || x.policySha256 !== policy.digest) refuse();
  const runId = uuid(x.runId), bootId = uuid(x.bootId), role = oneOf(x.role, roles), stage = oneOf(x.stage, stages);
  const rule = stageRules[role][stage], sequence = integer(x.sequence, 1, 3);
  if (!rule || sequence !== sequences[role]) refuse();
  const priorBootIds = list(x.priorBootIds, 2).map(uuid);
  if (priorBootIds.length !== sequence - 1 || new Set([runId, bootId, ...priorBootIds]).size !== sequence + 1) refuse();
  const m = data(x.marker, ['createdAt', 'sha256', 'byteLength']);
  const marker = { createdAt: integer(m.createdAt, 1, Number.MAX_SAFE_INTEGER), sha256: sha(m.sha256),
    byteLength: integer(m.byteLength, 1, LIMITS.markerBytes) };
  const a = data(x.anchors, ANCHOR_KEYS);
  const anchors = Object.create(null) as Record<AnchorKey, Identity>;
  for (const key of ANCHOR_KEYS) anchors[key] = identity(a[key]);
  const dp = data(x.deploymentPins, ['executable', 'archive']);
  const deploymentPins = { executable: pin(dp.executable, LIMITS.deploymentFileBytes), archive: pin(dp.archive, LIMITS.deploymentFileBytes) };
  const preferences = preference(x.preferences, variant);
  if (role === 'primary' && !rule.startup && preferences && preferences.revision !== 0) refuse();
  if ((preferences === null) !== (x.preferenceIdentity === null)) refuse();
  const preferenceIdentity = x.preferenceIdentity === null ? null : identity(x.preferenceIdentity);
  const lockfile = x.lockfile === null ? null : identity(x.lockfile);
  if (lockfile && !rule.lockfile) refuse();
  const evidencePins = list(x.evidencePins, LIMITS.evidencePins).map(evidence).sort(byPath);
  const expectedNames = new Map<string, string>();
  function descriptor(r: Role, id: string) { expectedNames.set(descriptorNames[r], id); }
  function receipt(id: string, kind: 'startup' | 'shutdown') { expectedNames.set(trackPNativeReceiptName(id, kind), id); }
  if (role !== 'primary') {
    descriptor('primary', priorBootIds[0]!);
    receipt(priorBootIds[0]!, 'startup');
    if (role === 'restart') {
      receipt(priorBootIds[0]!, 'shutdown');
      descriptor('secondary', priorBootIds[1]!);
    }
  }
  descriptor(role, bootId);
  if (rule.startup) receipt(bootId, 'startup');
  if (rule.shutdown) receipt(bootId, 'shutdown');
  if (rule.optionalSecondary) {
    const secondary = evidencePins.find(p => p.path === descriptorNames.secondary);
    if (secondary) {
      if (secondary.bootId === runId || secondary.bootId === bootId) refuse();
      descriptor('secondary', secondary.bootId);
    }
  }
  if (evidencePins.length !== expectedNames.size || new Set(evidencePins.map(p => p.path)).size !== evidencePins.length ||
      evidencePins.some(p => expectedNames.get(p.path) !== p.bootId)) refuse();
  let previousExit: PriorExit | null = null;
  if (role !== 'restart') { if (x.previousExit !== null) refuse(); }
  else {
    const prev = data(x.previousExit, ['bootId', 'shutdownReceiptName', 'shutdownSha256', 'closedLayoutSha256', 'exitCode', 'jobActive', 'ambiguousEffect', 'preferences']);
    const shutdownReceiptName = trackPNativeReceiptName(priorBootIds[0], 'shutdown');
    if (prev.bootId !== priorBootIds[0] || prev.exitCode !== 0 || Object.is(prev.exitCode, -0) ||
        prev.jobActive !== 0 || Object.is(prev.jobActive, -0) || prev.ambiguousEffect !== false ||
        prev.shutdownReceiptName !== shutdownReceiptName) refuse();
    previousExit = { bootId: priorBootIds[0]!, shutdownReceiptName, shutdownSha256: sha(prev.shutdownSha256),
      closedLayoutSha256: sha(prev.closedLayoutSha256), exitCode: 0, jobActive: 0, ambiguousEffect: false,
      preferences: preference(prev.preferences, variant) };
    const shutdown = evidencePins.find(p => p.path === trackPNativeReceiptName(priorBootIds[0], 'shutdown'));
    if (shutdown?.sha256 !== previousExit.shutdownSha256) refuse();
  }
  return { variant, policyId: policy.id, policySha256: policy.digest, runId, bootId, role, sequence, priorBootIds, stage,
    marker, preferences, anchors, deploymentPins, preferenceIdentity, evidencePins, lockfile, previousExit };
}
function captureRow(input: unknown): Row {
  const r = data(input, ['path', 'kind', 'identity', 'bytes', 'sha256', 'links', 'reparse']);
  const path = lexical(r.path), kind = oneOf(r.kind, ['directory', 'file'] as const), id = identity(r.identity);
  if (r.reparse !== false) refuse();
  const bytes = integer(r.bytes, 0, LIMITS.deploymentFileBytes);
  if (kind === 'directory') {
    if (bytes !== 0 || r.sha256 !== null || r.links !== null) refuse();
    return { path, kind, identity: id, bytes, sha256: null, links: null, reparse: false };
  }
  if (!path || r.links !== 1) refuse();
  return { path, kind, identity: id, bytes, sha256: sha(r.sha256), links: 1, reparse: false };
}
function dirRow(path: string, id: Identity): Row {
  return { path, kind: 'directory', identity: id, bytes: 0, sha256: null, links: null, reparse: false };
}
function fileRow(path: string, id: Identity, p: Pin): Row {
  return { path, kind: 'file', identity: id, bytes: p.bytes, sha256: p.sha256, links: 1, reparse: false };
}
function expectedRows(e: Expected): { rows: Row[]; deployment: Row[] } {
  const rows = RUN_DIRS.map(([p, key]) => dirRow(p, e.anchors[key]));
  rows.push(fileRow(MARKER_PATH, e.anchors.marker, { bytes: e.marker.byteLength, sha256: e.marker.sha256 }));
  if (e.preferences && e.preferenceIdentity) rows.push(fileRow(PREF_PATH, e.preferenceIdentity, e.preferences));
  if (e.lockfile) rows.push(fileRow(LOCK_PATH, e.lockfile, { bytes: 0, sha256: EMPTY_SHA }));
  for (const p of e.evidencePins) rows.push(fileRow(p.path, p.identity, p));
  const deployment = DEPLOYMENT_DIRS.map(([p, key]) => dirRow(p, e.anchors[key]));
  for (const [p, key] of CUSTODY_DIRS) deployment.push(dirRow(p.replace('<runId>', e.runId), e.anchors[key]));
  for (const [p, key] of DEPLOYMENT_FILES) deployment.push(fileRow(p, e.anchors[key], e.deploymentPins[key]));
  return { rows: rows.sort(byPath), deployment: deployment.sort(byPath) };
}

export interface TrackPNativeFixtureLayoutMatch {
  readonly variant: Variant;
  readonly policyId: string;
  readonly policySha256: string;
  readonly runId: string;
  readonly bootId: string;
  readonly role: Role;
  readonly stage: Stage;
  readonly layoutSha256: string;
  readonly rowCount: number;
  readonly totalBytes: number;
  readonly preferenceMode: 'none' | 'metadata-only' | 'pinned-metadata';
}
type Captured = { expected: Expected; rows: Row[]; deployment: Row[]; result: TrackPNativeFixtureLayoutMatch };
function capture(expected: unknown, metadata: unknown): Captured {
  const e = captureExpected(expected), m = data(metadata, ['rows', 'deployment']);
  const rawRows = list(m.rows, LIMITS.rows), rawDeployment = list(m.deployment, LIMITS.rows - rawRows.length);
  const rows = rawRows.map(captureRow).sort(byPath), deployment = rawDeployment.map(captureRow).sort(byPath);
  const ids = new Set<string>(); let totalBytes = 0;
  for (const r of [...rows, ...deployment]) {
    const id = identityKey(r.identity);
    if (r.identity.volume !== e.anchors.stageBase.volume || ids.has(id) || r.bytes > LIMITS.aggregateBytes - totalBytes) refuse();
    ids.add(id); totalBytes += r.bytes;
  }
  const wanted = expectedRows(e);
  if (!same(rows, wanted.rows) || !same(deployment, wanted.deployment)) refuse();
  const result = Object.freeze({ variant: e.variant, policyId: e.policyId, policySha256: e.policySha256,
    runId: e.runId, bootId: e.bootId, role: e.role, stage: e.stage,
    layoutSha256: digest({ schema: 1, expected: e, rows, deployment }), rowCount: rows.length + deployment.length,
    totalBytes, preferenceMode: e.role === 'secondary' ? 'metadata-only' as const :
      e.variant === 'discovery' ? 'none' as const : 'pinned-metadata' as const });
  return { expected: e, rows, deployment, result };
}
function immutableRun(a: Expected, b: Expected): void {
  if (a.runId !== b.runId || a.variant !== b.variant || a.policyId !== b.policyId || a.policySha256 !== b.policySha256 ||
      !same(a.marker, b.marker) || !same(a.anchors, b.anchors) || !same(a.deploymentPins, b.deploymentPins)) refuse();
}
function retainedEvidence(a: Expected, b: Expected): void {
  for (const p of a.evidencePins) if (!same(p, b.evidencePins.find(x => x.path === p.path))) refuse();
}
function samePreference(a: Expected, b: Expected): boolean {
  return same(a.preferences, b.preferences) && same(a.preferenceIdentity, b.preferenceIdentity);
}
function checkRestart(current: Captured, prior: Captured): void {
  const e = current.expected, old = prior.expected, exit = e.previousExit;
  if (e.role !== 'restart' || !exit || old.role !== 'primary' || old.stage !== 'closed' ||
      old.bootId !== e.priorBootIds[0] || old.evidencePins.find(p => p.path === descriptorNames.secondary)?.bootId !== e.priorBootIds[1] ||
      exit.bootId !== old.bootId || exit.closedLayoutSha256 !== prior.result.layoutSha256 ||
      exit.shutdownSha256 !== old.evidencePins.find(p => p.path === trackPNativeReceiptName(old.bootId, 'shutdown'))?.sha256 ||
      !same(exit.preferences, old.preferences)) refuse();
  immutableRun(old, e);
  retainedEvidence(old, e);
  assertNewIdentities(prior, current);
  // Restart must begin with the exact previously committed revision, bytes
  // and file identity. Only later matched live snapshots may differ; the
  // transition API below is required to prove the +1 CAS sequence.
  if (!samePreference(old, e)) {
    if (!stageRules.restart[e.stage]?.startup || !old.preferences || !e.preferences ||
        e.preferences.revision <= old.preferences.revision || e.preferences.sha256 === old.preferences.sha256 ||
        same(old.preferenceIdentity, e.preferenceIdentity)) refuse();
  }
  if (e.stage === 'prelaunch' || e.stage === 'preclaim') {
    if (!same(old.lockfile, e.lockfile)) refuse();
  }
}
function priorSnapshot(input: unknown): Captured {
  const p = data(input, ['expected', 'metadata']);
  const closed = capture(p.expected, p.metadata);
  if (closed.expected.role !== 'primary' || closed.expected.stage !== 'closed') refuse();
  return closed;
}

/** One structural snapshot. At restart, an exact independent prior closed
 * expectation and captured metadata must be supplied as {expected, metadata};
 * a caller's shutdown/layout hash or success booleans alone are insufficient.
 * No content is read. Secondary digest metadata is externally supplied,
 * never a preference payload or a runtime authority. */
export function matchTrackPNativeFixtureLayout(expected: unknown, metadata: unknown, previousClosed?: unknown): TrackPNativeFixtureLayoutMatch {
  try {
    const current = capture(expected, metadata);
    if (current.expected.role === 'restart') checkRestart(current, priorSnapshot(previousClosed));
    else if (previousClosed !== undefined) refuse();
    return current.result;
  } catch { return refuse(); }
}

function assertNewIdentities(before: Captured, after: Captured): void {
  const oldIds = new Map<string, string>();
  for (const [namespace, rows] of [['run:', before.rows], ['deployment:', before.deployment]] as const)
    for (const r of rows) oldIds.set(identityKey(r.identity), namespace + r.path);
  for (const [namespace, rows] of [['run:', after.rows], ['deployment:', after.deployment]] as const)
    for (const r of rows) {
      const oldPath = oldIds.get(identityKey(r.identity));
      if (oldPath !== undefined && oldPath !== namespace + r.path) refuse();
    }
}

/** Exact adjacent fixture transition; returns the after snapshot, never a
 * permit. Live CAS needs independent expected pins for BOTH snapshots; only
 * +1 with replacement identity and changed digest may advance. All evidence
 * and anchors are immutable and retained. A primary-only closure is valid
 * structural data, but cannot qualify for the modeled three-role restart. */
export function assertTrackPNativeFixtureTransition(beforeExpected: unknown, beforeMetadata: unknown,
  afterExpected: unknown, afterMetadata: unknown, previousClosed?: unknown): TrackPNativeFixtureLayoutMatch {
  try {
    const before = capture(beforeExpected, beforeMetadata), after = capture(afterExpected, afterMetadata);
    const a = before.expected, b = after.expected;
    immutableRun(a, b); retainedEvidence(a, b); assertNewIdentities(before, after);
    if (a.role === b.role) {
      if (a.bootId !== b.bootId || !same(a.priorBootIds, b.priorBootIds) || !same(a.previousExit, b.previousExit) ||
          !(stages.indexOf(b.stage) === stages.indexOf(a.stage) + 1 || (a.stage === 'live' && b.stage === 'live'))) refuse();
      // Secondary can only be introduced via its explicit cross-role edge.
      if (a.role === 'primary' && !a.evidencePins.some(p => p.path === descriptorNames.secondary) &&
          b.evidencePins.some(p => p.path === descriptorNames.secondary)) refuse();
      if (a.role === 'restart') {
        const prior = priorSnapshot(previousClosed); checkRestart(before, prior); checkRestart(after, prior);
      } else if (previousClosed !== undefined) refuse();
    } else {
      if (previousClosed !== undefined || !crossRoleEdges.some(edge => same(edge, [a.role, a.stage, b.role, b.stage]))) refuse();
      if (a.role === 'primary' && b.role === 'secondary') {
        if (b.priorBootIds[0] !== a.bootId || a.evidencePins.some(p => p.path === descriptorNames.secondary)) refuse();
      } else if (a.role === 'secondary' && b.role === 'primary') {
        if (a.priorBootIds[0] !== b.bootId || b.evidencePins.find(p => p.path === descriptorNames.secondary)?.bootId !== a.bootId) refuse();
      } else if (a.role === 'primary' && b.role === 'restart') checkRestart(after, before);
      else refuse();
    }
    if (!samePreference(a, b)) {
      if (a.role !== b.role || a.role === 'secondary' || a.stage !== 'live' || b.stage !== 'live' ||
          !a.preferences || !b.preferences || a.preferences.revision === Number.MAX_SAFE_INTEGER ||
          b.preferences.revision !== a.preferences.revision + 1 || b.preferences.sha256 === a.preferences.sha256 ||
          same(a.preferenceIdentity, b.preferenceIdentity)) refuse();
    }
    if (!same(a.lockfile, b.lockfile)) {
      if (a.role !== b.role || a.role === 'secondary' ||
          !((a.lockfile === null && b.lockfile !== null && same([a.stage, b.stage], lockAdditionEdge)) ||
            (a.lockfile !== null && b.lockfile === null && same([a.stage, b.stage], lockRemovalEdge)))) refuse();
    }
    return after.result;
  } catch { return refuse(); }
}
