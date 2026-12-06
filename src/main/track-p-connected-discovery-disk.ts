/** Shared D4a/D5a selected disk observation. No process/app collection,
 * authority, writer or native custody claim. The owner supplies only its
 * independently scoped fixed plan; production code uses original-fs. */
import type NodeFs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { type planTrackPDiscoveryLocalLaunch, parseUntrustedTrackPNativeBootDescriptor,
  type TrackPNativeBootDescriptor } from './track-p-connected-native-manifest.js';
import { trackPNativeDescriptorName, trackPNativeReceiptName } from './track-p-connected-native-layout.js';
import { matchTrackPDiscoveryLocalObservations } from './track-p-connected-discovery-admission.js';
const RECORD_LIMIT = 65536, MARKER_LIMIT = 8192, FIXTURE_DEPLOYMENT_LIMIT = 1024 * 1024;
const NATIVE_DEPLOYMENT_LIMIT = 512 * 1024 * 1024;
const runtimeDirs = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const;
const NATIVE_SESSION_DATA_DIRS = Object.freeze([
  'Cache', 'Code Cache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GPUCache',
  'Local Storage', 'Network', 'Session Storage', 'Shared Dictionary', 'blob_storage'
]);
const NATIVE_SESSION_DATA_FILES = Object.freeze([
  'DIPS', 'DIPS-journal', 'DIPS-shm', 'DIPS-wal', 'Local State', 'Preferences',
  'declarative_performance_observer.db', 'declarative_performance_observer.db-journal',
  'declarative_performance_observer.db-shm', 'declarative_performance_observer.db-wal'
]);
const nativeSessionDataAtomicTmp = /^(?:Local State|Preferences)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$|^~RF[0-9A-Fa-f]{1,16}\.TMP$/;
const NATIVE_SESSION_DATA_MAX_CHILDREN = 64;
const roles = ['primary', 'secondary', 'restart'] as const;
const receiptBasename = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-(?:startup|shutdown)\.json$/;
const descriptorBasenames = roles.map(role => path.win32.basename(trackPNativeDescriptorName(role)));
type Launch = ReturnType<typeof planTrackPDiscoveryLocalLaunch>;
type Pin = Readonly<{ kind: 'directory' | 'file'; dev: string; ino: string; size: string | null;
  modified: string | null; changed: string | null }>;
function refuse(): never { throw new Error('TRACK_P_DISCOVERY_DISK_REFUSED'); }
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
function statPin(st: NodeFs.BigIntStats, kind: Pin['kind'], limit = 0, empty = false): Pin {
  if (st.dev < 0n || st.ino <= 0n || st.isSymbolicLink()) refuse();
  if (kind === 'directory') {
    if (!st.isDirectory()) refuse();
    return Object.freeze({ kind, dev: String(st.dev), ino: String(st.ino), size: null, modified: null, changed: null });
  }
  if (!st.isFile() || st.nlink !== 1n || st.size < (empty ? 0n : 1n) || st.size > BigInt(limit)) refuse();
  return Object.freeze({ kind, dev: String(st.dev), ino: String(st.ino), size: String(st.size),
    modified: String(st.mtimeNs), changed: String(st.ctimeNs) });
}
function exactNames(actual: readonly string[], expected: readonly string[]): void {
  if (actual.length !== expected.length || !same([...actual].sort(), [...expected].sort())) refuse();
}

export type TrackPDiscoveryClaimPhase = 'preclaim' | 'postclaim';
export interface TrackPDiscoveryOwnedEvidence {
  readonly descriptor: TrackPNativeBootDescriptor;
  readonly receipts: readonly Readonly<{ receiptName: string; byteLength: number; sha256: string }>[];
}
/** Internal selected reader. Only scoped fixture/native admission callers own
 * its plan. This is not an admission or an external custody proof. */
export function createTrackPDiscoveryDiskReader(plan: Launch, anchor: string, fs: typeof NodeFs, mode: 'fixture' | 'native') {
  const deployment = new Map<string, { pin: Pin; hash: string }>();
  function capture(phase: TrackPDiscoveryClaimPhase, deadline = Infinity, owned?: TrackPDiscoveryOwnedEvidence,
      allowPostReadySessionData = false) {
  const guard = () => {
    const now = performance.now();
    if (!Number.isFinite(now) || now >= deadline || Number.isNaN(deadline)) refuse();
  };
  function step<T>(fn: () => T): T { guard(); const v = fn(); guard(); return v; }
  guard();
  const pins = new Map<string, Pin>(), identities = new Map<string, string>(), hashes = new Map<string, string>();
  const p = plan.paths;
  function remember(at: string, observed: Pin): Pin {
    const prior = pins.get(at);
    if (prior && !same(prior, observed)) refuse();
    const key = observed.dev + ':' + observed.ino;
    const owner = identities.get(key);
    if (owner !== undefined && owner !== at) refuse();
    const rootPin = pins.get(anchor);
    if (rootPin && (at === anchor || at.startsWith(anchor + '\\')) && observed.dev !== rootPin.dev) refuse();
    identities.set(key, at); pins.set(at, observed);
    return observed;
  }
  function directory(at: string): Pin {
    const parent = path.dirname(at);
    if (parent !== at) directory(parent);
    const pin = remember(at, statPin(step(() => fs.lstatSync(at, { bigint: true })), 'directory'));
    if (step(() => fs.realpathSync.native(at)) !== at) refuse();
    if (!same(pin, statPin(step(() => fs.lstatSync(at, { bigint: true })), 'directory'))) refuse();
    return pin;
  }
  function file(at: string, limit: number, empty: boolean): Pin {
    directory(path.dirname(at));
    const pin = remember(at, statPin(step(() => fs.lstatSync(at, { bigint: true })), 'file', limit, empty));
    if (step(() => fs.realpathSync.native(at)) !== at || !same(pin, statPin(step(() => fs.lstatSync(at, { bigint: true })), 'file', limit, empty))) refuse();
    return pin;
  }
  function read(at: string, limit: number, empty = false): Buffer {
    const pin = file(at, limit, empty), size = Number(pin.size);
    guard(); const fd = fs.openSync(at, 'r');
    let bytes: Buffer;
    try {
      if (!same(pin, statPin(step(() => fs.fstatSync(fd, { bigint: true })), 'file', limit, empty))) refuse();
      guard(); const buffer = Buffer.alloc(size + 1);
      let count = 0;
      while (count < buffer.length) {
        const n = step(() => fs.readSync(fd, buffer, count, buffer.length - count, count));
        if (!Number.isSafeInteger(n) || n < 0 || n > buffer.length - count) refuse();
        if (n === 0) break;
        count += n;
      }
      if (count !== size || !same(pin, statPin(step(() => fs.fstatSync(fd, { bigint: true })), 'file', limit, empty))) refuse();
      bytes = buffer.subarray(0, count);
    } finally { fs.closeSync(fd); }
    if (!same(pin, file(at, limit, empty))) refuse();
    const hash = sha(bytes), prior = hashes.get(at);
    if (prior !== undefined && prior !== hash) refuse();
    hashes.set(at, hash);
    return bytes;
  }
  function names(at: string, max: number): string[] {
    directory(at);
    guard(); const entries = fs.opendirSync(at, { bufferSize: max + 1 });
    const out: string[] = [];
    try {
      for (;;) {
        const entry = step(() => entries.readSync());
        if (entry === null) break;
        if (out.length >= max) refuse();
        out.push(entry.name);
      }
    } finally { entries.closeSync(); }
    directory(at);
    return out;
  }

  // The complete path plan and fixture scope were checked before any target
  // lookup. Only fixed paths are visited; no recursive child traversal.
  directory(anchor);
  exactNames(names(p.root, 4), ['runtime', 'synthetic-project', 'evidence', 'track-p-run.json']);
  exactNames(names(path.join(p.root, 'runtime'), runtimeDirs.length), runtimeDirs);
  if (owned && (mode !== 'native' || phase !== 'postclaim' || owned.descriptor.role === 'secondary' ||
      owned.receipts.length > 2)) refuse();
  const evidenceLimit = owned ? 7 : 5;
  const listed = names(p.evidence, evidenceLimit);
  if (listed.some(name => !descriptorBasenames.includes(name) && !receiptBasename.test(name))) refuse();
  const role = owned ? owned.descriptor.role : listed.includes(descriptorBasenames[2]!) ? 'restart' :
    listed.includes(descriptorBasenames[1]!) ? 'secondary' : 'primary';
  if (!listed.includes(descriptorBasenames[0]!) || (!owned && listed.length !== ({ primary: 1, secondary: 3, restart: 5 })[role]) ||
      (role === 'restart' && !listed.includes(descriptorBasenames[1]!))) refuse();

  const allowSessionDataFootprint = mode === 'native' &&
    (role !== 'primary' || owned !== undefined || allowPostReadySessionData);
  function verifyNativeSessionDataDir(dirPath: string): void {
    const children = names(dirPath, NATIVE_SESSION_DATA_MAX_CHILDREN);
    const rootPin = pins.get(anchor);
    const seen = new Set<string>();
    for (const child of children) {
      const lower = child.toLowerCase();
      if (seen.has(lower)) refuse();
      seen.add(lower);
      const isAllowedDir = NATIVE_SESSION_DATA_DIRS.includes(child);
      const isTransientAtomicTmp = nativeSessionDataAtomicTmp.test(child);
      const isAllowedFile = NATIVE_SESSION_DATA_FILES.includes(child) || isTransientAtomicTmp;
      if (!isAllowedDir && !isAllowedFile) refuse();
      const isTransientFile = isTransientAtomicTmp ||
        (isAllowedFile && (child.endsWith('-journal') || child.endsWith('-wal') || child.endsWith('-shm')));
      const childPath = path.join(dirPath, child);
      let st: NodeFs.BigIntStats;
      try {
        st = step(() => fs.lstatSync(childPath, { bigint: true }));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (isTransientFile && code === 'ENOENT') continue;
        if (isTransientFile && (code === 'EPERM' || code === 'EACCES')) {
          try {
            st = step(() => fs.lstatSync(childPath, { bigint: true }));
          } catch (retryErr) {
            if ((retryErr as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
            throw retryErr;
          }
        } else {
          throw err;
        }
      }
      if (st.dev < 0n || st.ino <= 0n || st.isSymbolicLink()) refuse();
      if (rootPin && String(st.dev) !== rootPin.dev) refuse();
      if (isAllowedDir ? !st.isDirectory() : (!st.isFile() || st.nlink !== 1n)) refuse();
    }
  }

  const lockExpected = role === 'secondary' || phase === 'postclaim';
  const lockPath = path.join(p.userData, 'lockfile');
  for (const key of runtimeDirs) {
    if (key === 'sessionData' && allowSessionDataFootprint) {
      verifyNativeSessionDataDir(p.sessionData);
      continue;
    }
    const expected = key === 'userData' && lockExpected ? ['lockfile'] : [];
    exactNames(names(p[key], expected.length), expected);
  }
  exactNames(names(p.project, 0), []);
  exactNames(names(p.localAppData, 0), []);
  if (lockExpected) {
    if (mode === 'native') file(lockPath, 0, true); // held lock: metadata only, never a byte digest
    else if (read(lockPath, 0, true).length !== 0) refuse();
  }

  const descriptorName = trackPNativeDescriptorName(role);
  const descriptorBytes = read(path.join(p.evidence, path.win32.basename(descriptorName)), RECORD_LIMIT);
  const markerBytes = read(p.marker, MARKER_LIMIT);
  const match = matchTrackPDiscoveryLocalObservations({
    descriptorBytes, descriptorName, pid: plan.pid, platform: plan.platform, arch: plan.arch, packaged: plan.packaged,
    execPath: plan.execPath, resourcesPath: plan.resourcesPath, argv: plan.argv, cwd: plan.cwd, env: plan.env,
    root: plan.root, runId: plan.runId, markerPath: p.marker, markerBytes
  });
  const d = match.descriptorClaims;
  if (d.role !== role || (owned && !same(d, owned.descriptor))) refuse();
  const expectedNames = [path.win32.basename(descriptorName)];
  const prior: Array<{ role: 'primary' | 'secondary'; bootId: string }> = [];
  if (role !== 'primary') {
    prior.push({ role: 'primary', bootId: d.priorBootIds[0]! });
    expectedNames.push(descriptorBasenames[0]!, path.win32.basename(trackPNativeReceiptName(d.priorBootIds[0], 'startup')));
  }
  if (role === 'restart') {
    prior.push({ role: 'secondary', bootId: d.priorBootIds[1]! });
    expectedNames.push(descriptorBasenames[1]!, path.win32.basename(trackPNativeReceiptName(d.priorBootIds[0], 'shutdown')));
  }
  // Only the owner's exact append-only receipt slots and, after its startup,
  // one provisioned primary->secondary descriptor may extend the postclaim
  // evidence set. Never open an unknown file just to decide whether it fits.
  const additions = new Set<string>();
  let secondary = false;
  if (owned) {
    const receiptNames = owned.receipts.map(r => r.receiptName);
    if (new Set(receiptNames).size !== receiptNames.length ||
        receiptNames.some(n => n !== d.startupReceiptName && n !== d.shutdownReceiptName) ||
        (receiptNames.length === 2 && receiptNames[0] !== d.startupReceiptName)) refuse();
    for (const r of owned.receipts) {
      if (!Number.isSafeInteger(r.byteLength) || r.byteLength <= 0 || r.byteLength > RECORD_LIMIT ||
          !/^[a-f0-9]{64}$/.test(r.sha256)) refuse();
      const base = path.win32.basename(r.receiptName);
      expectedNames.push(base); additions.add(path.join(p.evidence, base));
    }
    secondary = role === 'primary' && receiptNames.includes(d.startupReceiptName!) && listed.includes(descriptorBasenames[1]!);
    if (secondary) {
      expectedNames.push(descriptorBasenames[1]!);
      additions.add(path.join(p.evidence, descriptorBasenames[1]!));
    }
  }
  exactNames(listed, expectedNames);
  function checkPrior(old: TrackPNativeBootDescriptor, expected: typeof prior[number]): void {
    if (old.role !== expected.role || old.bootId !== expected.bootId || old.runId !== d.runId ||
        !same(old.priorBootIds, d.priorBootIds.slice(0, old.sequence - 1)) ||
        !same(old.artifactPin, d.artifactPin) || !same(old.marker, d.marker) || !same(old.paths, d.paths) ||
        !same(old.env, d.env) || !same(old.argv, d.argv) || old.cwd !== d.cwd) refuse();
  }
  for (const old of prior) {
    const bytes = read(path.join(p.evidence, path.win32.basename(trackPNativeDescriptorName(old.role))), RECORD_LIMIT);
    checkPrior(parseUntrustedTrackPNativeBootDescriptor(bytes), old);
  }
  if (role !== 'primary') {
    read(path.join(p.evidence, path.win32.basename(trackPNativeReceiptName(d.priorBootIds[0], 'startup'))), RECORD_LIMIT);
  }
  if (role === 'restart') {
    const old = read(path.join(p.evidence, path.win32.basename(d.previousExit!.shutdownReceiptName)), RECORD_LIMIT);
    if (sha(old) !== d.previousExit!.shutdownSha256) refuse();
  }
  if (owned) {
    for (const r of owned.receipts) {
      const bytes = read(path.join(p.evidence, path.win32.basename(r.receiptName)), RECORD_LIMIT);
      if (bytes.length !== r.byteLength || sha(bytes) !== r.sha256) refuse();
    }
    if (secondary) {
      const old = parseUntrustedTrackPNativeBootDescriptor(read(path.join(p.evidence, descriptorBasenames[1]!), RECORD_LIMIT));
      if (old.role !== 'secondary' || old.pid === d.pid || old.runId !== d.runId ||
          !same(old.priorBootIds, [d.bootId]) || !same(old.artifactPin, d.artifactPin) ||
          !same(old.marker, d.marker) || !same(old.paths, d.paths) || !same(old.env, d.env) ||
          !same(old.argv, d.argv) || old.cwd !== d.cwd) refuse();
    }
  }
  // Selected deployment only; the launcher owns full-tree provenance.
  // Native reads at most one bounded stream per selected file, then rechecks
  // the exact observed metadata. Fixture reads retain their old semantics.
  function deploymentHash(at: string): { hash: string; size: number } {
    if (mode === 'fixture') {
      const bytes = read(at, FIXTURE_DEPLOYMENT_LIMIT);
      return { hash: sha(bytes), size: bytes.length };
    }
    const pin = file(at, NATIVE_DEPLOYMENT_LIMIT, false), size = Number(pin.size);
    const prior = deployment.get(at);
    if (prior) {
      if (!same(pin, prior.pin)) refuse();
      hashes.set(at, prior.hash);
      return { hash: prior.hash, size };
    }
    const hash = createHash('sha256');
    guard(); const fd = fs.openSync(at, 'r');
    try {
      guard();
      if (!same(pin, statPin(step(() => fs.fstatSync(fd, { bigint: true })), 'file', NATIVE_DEPLOYMENT_LIMIT))) refuse();
      const chunk = Buffer.alloc(1024 * 1024);
      let offset = 0;
      while (offset < size) {
        const count = Math.min(chunk.length, size - offset);
        const n = step(() => fs.readSync(fd, chunk, 0, count, offset));
        if (!Number.isSafeInteger(n) || n <= 0 || n > count) refuse();
        hash.update(chunk.subarray(0, n)); offset += n;
      }
      if (step(() => fs.readSync(fd, chunk, 0, 1, size)) !== 0 ||
          !same(pin, statPin(step(() => fs.fstatSync(fd, { bigint: true })), 'file', NATIVE_DEPLOYMENT_LIMIT))) refuse();
    } finally { fs.closeSync(fd); }
    guard();
    if (!same(pin, file(at, NATIVE_DEPLOYMENT_LIMIT, false))) refuse();
    const digest = hash.digest('hex');
    deployment.set(at, { pin, hash: digest }); hashes.set(at, digest);
    return { hash: digest, size };
  }
  const exe = deploymentHash(p.executable), asar = deploymentHash(p.asar);
  if (exe.hash !== d.artifactPin.exeSha256 || asar.hash !== d.artifactPin.asarSha256 ||
      exe.size + asar.size > d.artifactPin.totalBytes ||
      (mode === 'native' && exe.size + asar.size > 2 * NATIVE_DEPLOYMENT_LIMIT)) refuse();
  exactNames(names(p.evidence, evidenceLimit), expectedNames);
  exactNames(names(p.root, 4), ['runtime', 'synthetic-project', 'evidence', 'track-p-run.json']);
  exactNames(names(path.join(p.root, 'runtime'), runtimeDirs.length), runtimeDirs);
  for (const key of runtimeDirs) {
    if (key === 'sessionData' && allowSessionDataFootprint) {
      verifyNativeSessionDataDir(p.sessionData);
      continue;
    }
    exactNames(names(p[key], 1), key === 'userData' && lockExpected ? ['lockfile'] : []);
  }
  exactNames(names(p.project, 0), []); exactNames(names(p.localAppData, 0), []);
  // Reprove every selected identity/metadata after the reads. A second full
  // capture additionally compares byte digests, without claiming atomicity.
  for (const [at, pin] of pins) {
    if (pin.kind === 'directory') directory(at);
    else file(at, Number(pin.size), true);
  }
  const ordered = <T>(map: Map<string, T>) => [...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const fingerprint = JSON.stringify({ match, pins: ordered(pins), hashes: ordered(hashes) });
  // Only the fixed lock slot is omitted from the transition comparison.
  // Full snapshots still bind its unique identity and zero-byte digest.
  const invariantFingerprint = JSON.stringify({ match, pins: ordered(pins).filter(([at]) => at !== lockPath),
    hashes: ordered(hashes).filter(([at]) => at !== lockPath) });
  const baseFingerprint = JSON.stringify({ match, pins: ordered(pins).filter(([at]) => !additions.has(at)),
    hashes: ordered(hashes).filter(([at]) => !additions.has(at)) });
  const extraEvidence = Object.freeze([...additions].sort().map(at => {
    const pin = pins.get(at), sha256 = hashes.get(at);
    if (!pin || pin.kind !== 'file' || !sha256) refuse();
    return Object.freeze({ at, pin, sha256 });
  }));
  const directoryPins = Object.freeze(ordered(pins).filter(([,pin]) => pin.kind === 'directory')
    .map(([at,pin]) => Object.freeze({ at, pin })));
  guard();
  return Object.freeze({ match, fingerprint, invariantFingerprint, baseFingerprint, extraEvidence, directoryPins });
  }
  return Object.freeze({ capture, stableCapture(phase: TrackPDiscoveryClaimPhase = 'preclaim', deadline = Infinity,
      owned?: TrackPDiscoveryOwnedEvidence, allowPostReadySessionData = false) {
    const first = capture(phase, deadline, owned, allowPostReadySessionData);
    const second = capture(phase, deadline, owned, allowPostReadySessionData);
    if (first.fingerprint !== second.fingerprint) refuse();
    return first;
  } });
}
