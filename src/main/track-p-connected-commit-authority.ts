/**
 * RI-1: main-owned data-only commit/ack authority. No native observation,
 * filesystem, store effect, authentication or OS custody is proved here.
 * A future main adapter supplies observations of the already-owned objects.
 */
const REFUSED = 'TRACK_P_COMMIT_AUTHORITY_REFUSED';
type Identity = object;
export interface TrackPAuthorityBinding {
  readonly run: Identity;
  readonly store: Identity;
  readonly owner: Identity;
  readonly contents: Identity;
  readonly indexUrl: string;
  readonly runId: string;
  readonly bootId: string;
}
export interface TrackPAuthorityObservation {
  readonly owner: Identity;
  readonly contents: Identity;
  readonly frame: Identity;
  readonly indexUrl: string;
  readonly epoch: number;
  readonly ownerDestroyed: boolean;
  readonly contentsDestroyed: boolean;
}
export type TrackPAuthorityPreferenceValues = Readonly<{
  theme: 'dark' | 'light' | 'system';
  appearance: Readonly<{ fontSize: number }> | null;
  dualBrainVerify: boolean;
  geminiWorkerFirst: boolean;
  geminiContextMode: boolean;
}>;
export type TrackPAuthorityRequest = Readonly<{ kind: 'read' }> |
  Readonly<{ kind: 'save'; expectedRevision: number; preferences: TrackPAuthorityPreferenceValues }>;
declare const leaseBrand: unique symbol;
export type TrackPOperationLease = Readonly<{ [leaseBrand]: true }>;
export interface TrackPAuthoritySnapshot {
  readonly phase: 'prepared' | 'open' | 'revoked';
  readonly epoch: 0 | 1;
  readonly busy: boolean;
  /** Sticky record that revocation discarded an unreleased lease. It does
   * not prove an effect occurred, but forbids claiming a clean handoff. */
  readonly abandonedLease: boolean;
}
export interface TrackPCommitAuthority {
  readonly binding: TrackPAuthorityBinding;
  bindDocument(observation: unknown): boolean;
  observe(observation: unknown): boolean;
  snapshot(): TrackPAuthoritySnapshot;
  revoke(): void;
  reserve(observation: unknown, request: unknown, sender: unknown): TrackPOperationLease | null;
  begin(lease: unknown, observation: unknown): TrackPAuthorityRequest | null;
  checkEffect(lease: unknown, observation: unknown): boolean;
  commit(lease: unknown, observation: unknown): boolean;
  acknowledge(lease: unknown, observation: unknown): boolean;
  release(lease: unknown): boolean;
}

const controllers = new WeakSet<TrackPCommitAuthority>();
// Identity ownership survives revocation for as long as these exact objects
// survive. Fresh boot/context requires fresh main-owned identities.
const claimed = new WeakSet<Identity>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const bindingKeys = ['run', 'store', 'owner', 'contents', 'indexUrl', 'runId', 'bootId'] as const;
const observationKeys = ['owner', 'contents', 'frame', 'indexUrl', 'epoch', 'ownerDestroyed', 'contentsDestroyed'] as const;
const preferenceKeys = ['theme', 'appearance', 'dualBrainVerify', 'geminiWorkerFirst', 'geminiContextMode'] as const;
function refuse(): never { throw new Error(REFUSED); }
function isIdentity(value: unknown): value is Identity { return typeof value === 'object' && value !== null; }
export function assertTrackPCommitAuthority(value: unknown): asserts value is TrackPCommitAuthority {
  if (!isIdentity(value) || !controllers.has(value as TrackPCommitAuthority)) refuse();
}

/** Capture exact own enumerable data descriptors, no accessor/coercion calls.
 * JS cannot identify every transparent Proxy; traps can run on descriptor
 * operations. Entry guards handle reentry, exceptions and notified revocation.
 * Opaque identity objects themselves are never inspected. */
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (!isIdentity(value) || Array.isArray(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse();
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(k => typeof k !== 'string' || !keys.includes(k as K))) refuse();
  const out = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) refuse();
    out[key] = desc.value;
  }
  return out;
}
function checkedId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && uuid.test(value);
}
function canonicalIndex(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith('file:///') ||
      !value.endsWith('/index.html') || /[\\?#\x00-\x20\x7f]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'file:' || parsed.hostname || parsed.username || parsed.password ||
        parsed.search || parsed.hash || parsed.href !== value) return false;
    // This is lexical URL identity only; the independent window policy must
    // check the actual expected emitted path. Reject aliases and encoded
    // separators/controls rather than decoding an arbitrary file authority.
    return parsed.pathname.slice(1).split('/').every((part, i) => {
      if (!part || /%(?![0-9A-F]{2})/.test(part)) return false;
      const decoded = decodeURIComponent(part);
      if (decoded === '.' || decoded === '..' || /[\\/\x00-\x1f\x7f]/.test(decoded) ||
          /[. ]$/.test(decoded) || /%[0-9A-F]{2}/.test(decoded)) return false;
      for (const encoded of part.matchAll(/%([0-9A-F]{2})/g))
        if (/^[A-Za-z0-9_.~-]$/.test(String.fromCharCode(Number.parseInt(encoded[1]!, 16)))) return false;
      return !decoded.includes(':') || (i === 0 && /^[A-Za-z]:$/.test(part));
    });
  } catch { return false; }
}
function captureBinding(input: unknown): TrackPAuthorityBinding {
  const { run, store, owner, contents, indexUrl, runId, bootId } = fields(input, bindingKeys);
  if (!isIdentity(run) || !isIdentity(store) || !isIdentity(owner) || !isIdentity(contents) ||
      !canonicalIndex(indexUrl) || !checkedId(runId) || !checkedId(bootId) || runId === bootId) refuse();
  const identities = [run, store, owner, contents];
  if (new Set(identities).size !== identities.length || identities.some(id => claimed.has(id))) refuse();
  return Object.freeze({ run, store, owner, contents, indexUrl, runId, bootId });
}
function captureObservation(input: unknown, binding: TrackPAuthorityBinding): TrackPAuthorityObservation {
  const { owner, contents, frame, indexUrl, epoch, ownerDestroyed, contentsDestroyed } = fields(input, observationKeys);
  if (owner !== binding.owner || contents !== binding.contents || !isIdentity(frame) ||
      indexUrl !== binding.indexUrl || epoch !== 1 || ownerDestroyed !== false || contentsDestroyed !== false) refuse();
  return Object.freeze({ owner: binding.owner, contents: binding.contents, frame, indexUrl: binding.indexUrl,
    epoch: 1, ownerDestroyed: false, contentsDestroyed: false });
}
function captureRequest(input: unknown): TrackPAuthorityRequest {
  // Read only the data descriptor to choose the exact allowed key set.
  if (!isIdentity(input)) refuse();
  const kind = Object.getOwnPropertyDescriptor(input, 'kind');
  if (!kind?.enumerable || !Object.hasOwn(kind, 'value')) refuse();
  if (kind.value === 'read') {
    if (fields(input, ['kind']).kind !== 'read') refuse();
    return Object.freeze({ kind: 'read' });
  }
  if (kind.value !== 'save') refuse();
  const value = fields(input, ['kind', 'expectedRevision', 'preferences']);
  if (value.kind !== 'save' || typeof value.expectedRevision !== 'number' ||
      !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0 ||
      Object.is(value.expectedRevision, -0) || value.expectedRevision === Number.MAX_SAFE_INTEGER) refuse();
  const { theme, appearance, dualBrainVerify, geminiWorkerFirst, geminiContextMode } =
    fields(value.preferences, preferenceKeys);
  if ((theme !== 'dark' && theme !== 'light' && theme !== 'system') ||
      typeof dualBrainVerify !== 'boolean' || typeof geminiWorkerFirst !== 'boolean' ||
      typeof geminiContextMode !== 'boolean') refuse();
  let size: TrackPAuthorityPreferenceValues['appearance'] = null;
  if (appearance !== null) {
    const { fontSize } = fields(appearance, ['fontSize']);
    if (typeof fontSize !== 'number' || !Number.isInteger(fontSize) || fontSize < 12 || fontSize > 18) refuse();
    size = Object.freeze({ fontSize });
  }
  return Object.freeze({ kind: 'save', expectedRevision: value.expectedRevision,
    preferences: Object.freeze({ theme, appearance: size, dualBrainVerify, geminiWorkerFirst, geminiContextMode }) });
}

type OperationPhase = 'reserved' | 'effect' | 'committed' | 'acknowledged';
interface Operation {
  readonly lease: TrackPOperationLease;
  readonly request: TrackPAuthorityRequest;
  phase: OperationPhase;
}

/** Single-document, single-operation controller. Observations are main data,
 * never a callback that can grant authority inside a store. Commit and ack
 * mark caller-observed phases, not proof of an actual disk transaction. */
export function createTrackPCommitAuthority(input: unknown): TrackPCommitAuthority {
  let binding: TrackPAuthorityBinding;
  try { binding = captureBinding(input); }
  catch { return refuse(); }
  for (const id of [binding.run, binding.store, binding.owner, binding.contents]) claimed.add(id);
  let phase: TrackPAuthoritySnapshot['phase'] = 'prepared';
  let epoch: 0 | 1 = 0;
  let frame: Identity | undefined;
  let active: Operation | undefined;
  let abandonedLease = false;
  let checking = false;

  function revoke(): void {
    if (active !== undefined) abandonedLease = true;
    phase = 'revoked';
    active = undefined;
  }
  const isOpen = () => phase === 'open';
  // Reserve the synchronous boundary before inspecting any untrusted shape.
  // Revocation remains callable reentrantly; no other transition can reenter.
  function guarded<T>(fallback: T, work: () => T): T {
    if (checking || phase === 'revoked') return fallback;
    checking = true;
    try { return work(); }
    catch { return fallback; }
    finally { checking = false; }
  }
  function current(input: unknown): boolean {
    if (!isOpen()) return false;
    try {
      const observed = captureObservation(input, binding);
      if (observed.frame !== frame || !isOpen()) { revoke(); return false; }
      return true;
    } catch { revoke(); return false; }
  }
  function operation(lease: unknown, wanted: OperationPhase): Operation | undefined {
    return isOpen() && active && active.lease === lease && active.phase === wanted ? active : undefined;
  }
  function advance(lease: unknown, observation: unknown, from: OperationPhase, to: OperationPhase): boolean {
    return guarded(false, () => {
      const op = operation(lease, from);
      if (!op || !current(observation) || active !== op) return false;
      op.phase = to;
      return true;
    });
  }

  const authority: TrackPCommitAuthority = Object.freeze({
    binding,
    bindDocument: (observation: unknown) => guarded(false, () => {
      if (phase !== 'prepared') { revoke(); return false; }
      try {
        const observed = captureObservation(observation, binding);
        if (phase !== 'prepared' || claimed.has(observed.frame)) { revoke(); return false; }
        claimed.add(observed.frame);
        frame = observed.frame;
        epoch = 1;
        phase = 'open';
        return true;
      } catch { revoke(); return false; }
    }),
    observe: (observation: unknown) => guarded(false, () => current(observation)),
    snapshot: () => Object.freeze({ phase, epoch, busy: active !== undefined, abandonedLease }),
    revoke,
    reserve: (observation: unknown, request: unknown, sender: unknown) => guarded<TrackPOperationLease | null>(null, () => {
      if (!isOpen() || active) return null;
      // Foreign/malformed IPC identity is not a main observation of owner loss.
      const origin = fields(sender, ['sender', 'senderFrame']);
      if (origin.sender !== binding.contents || origin.senderFrame !== frame || !isOpen()) return null;
      const captured = captureRequest(request);
      if (!current(observation)) return null;
      const lease = Object.freeze({}) as TrackPOperationLease;
      active = { lease, request: captured, phase: 'reserved' };
      return lease;
    }),
    begin: (lease: unknown, observation: unknown) => guarded<TrackPAuthorityRequest | null>(null, () => {
      const op = operation(lease, 'reserved');
      if (!op || !current(observation) || active !== op) return null;
      op.phase = 'effect';
      return op.request;
    }),
    checkEffect: (lease: unknown, observation: unknown) => guarded(false, () => {
      const op = operation(lease, 'effect');
      return !!op && current(observation) && active === op;
    }),
    commit: (lease: unknown, observation: unknown) => advance(lease, observation, 'effect', 'committed'),
    acknowledge: (lease: unknown, observation: unknown) => advance(lease, observation, 'committed', 'acknowledged'),
    release: (lease: unknown) => guarded(false, () => {
      if (!isOpen() || !active || active.lease !== lease) return false;
      // Abandoning an effect or an unacknowledged commit cannot establish
      // a healthy outcome. Keep this authority terminal; no automatic retry.
      if (active.phase === 'effect' || active.phase === 'committed') revoke();
      else active = undefined;
      return true;
    })
  });
  controllers.add(authority);
  return authority;
}

