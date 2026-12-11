import { logInfo, logWarn } from './logger.js';
import { readDurable, statDurable, writeDurableNow } from './durable.js';

/**
 * The Continue a fresh turn is owed after the app's own rotation Stop (`ui.rotateStopFallback`, #2131).
 *
 * The Continue used to be filed once, when the stopped turn first ended. If the page refused it before
 * Send ("The composer changed; your draft was preserved", half a second after the Stop) it was recorded as
 * not sent and nothing filed it again; and when ChatGPT kept running the stopped request, the answers
 * never became final, so Goal had nothing to reply to and the chat sat idle until somebody wrote.
 *
 * Now the Continue stays owed until it is sent, the person moves the chat on, or the chat is gone. It is
 * filed again once the chat has been quiet for `OWED_QUIET_MS` (page and call activity restart that wait),
 * at most `OWED_MAX_ATTEMPTS` times in all and for at most `OWED_MAX_MS`.
 */
export const OWED_QUIET_MS = 45_000;
let quietMs = OWED_QUIET_MS;
/** Test seam: a shorter quiet wait (omit to restore). */
export function setOwedQuietForTests(ms = OWED_QUIET_MS): void { quietMs = ms; }
export const OWED_MAX_ATTEMPTS = 4;
export const OWED_MAX_MS = 2 * 60 * 60_000;

/** Where the owed Continue stands, read from the session and its inputs at the time of the check. */
export type OwedState = 'delivered' | 'moved' | 'gone' | 'busy' | 'open';

export interface OwedDeps {
  /** `delivered`: the Continue was sent. `moved`: a newer message of the person, or another chat. `busy`: a turn is running. */
  state(sessionId: string, conversationId: string, since: number): Promise<OwedState>;
  /** Files the Continue again; null when something else is waiting or the chat is busy or blocked. */
  file(sessionId: string, turnId: string): Promise<unknown | null>;
  now(): number;
}

interface Owed { sessionId: string; turnId: string; since: number; attempts: number; timer: ReturnType<typeof setTimeout> | null; deps: OwedDeps; checking: boolean; strictFileCustody: boolean }
const owed = new Map<string, Owed>();
// A detached entry can still be filing to the input store. Custody survives
// replacement/clear until the exact flight settles. Durable denial markers
// preserve retirement and ambiguous controlled file custody across restart.
// Legacy OFF keeps its quiet retry policy until exact retirement is requested.
type OwedIdentity = { conversationId: string; sessionId: string; turnId: string };
const fileFlights = new Map<string, OwedIdentity & { promise: Promise<unknown | null>; strictFileCustody: boolean }>();
const retiredTurns = new Map<string, OwedIdentity>();
const unknownFileTurns = new Map<string, OwedIdentity>();
const identityKey = (conversationId: string, sessionId: string, turnId: string): string =>
  JSON.stringify([conversationId, sessionId, turnId]);

// Denial-only custody: a pending file may have reached the outbox. Never
// recreate it after a restart. A retired tuple also remains denied across OFF.
// This is not delivery authority, an input receipt, or a recovery grant.
const CUSTODY_STATE = 'owed-continue-custody';
const MAX_CUSTODY_ROWS = 4096;
const MAX_CUSTODY_BYTES = 4 * 1024 * 1024;
type OwedCustody = OwedIdentity & { retired: boolean; filePending: boolean };
type OwedCustodyRows = Map<string, OwedCustody>;
class OwedCustodyCapacityError extends Error {}
let custodyTail: Promise<void> = Promise.resolve();
let custodyUnavailable = false;

function validIdentity(identity: OwedIdentity): boolean {
  return [identity.conversationId, identity.sessionId, identity.turnId].every(value =>
    typeof value === 'string' && value.length > 0 && value.length <= 256);
}

function custodyRecord(identity: OwedIdentity, retired: boolean, filePending: boolean): OwedCustody {
  const { conversationId, sessionId, turnId } = identity;
  return { conversationId, sessionId, turnId, retired, filePending };
}

async function readCustody(requirePresent = false): Promise<OwedCustodyRows> {
  const before = await statDurable(CUSTODY_STATE);
  if (before === 'error' || (before && before.size > MAX_CUSTODY_BYTES)) throw new Error('Invalid owed custody file');
  const raw = await readDurable<unknown>(CUSTODY_STATE, { strict: true });
  const after = await statDurable(CUSTODY_STATE);
  if (after === 'error' || (before === null) !== (after === null) ||
      (before && after && (before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)))
    throw new Error('Unstable owed custody file');
  const records: OwedCustodyRows = new Map();
  if (raw === null && before === null && !requirePresent) return records;
  if (!before || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid owed custody state');
  const snapshot = raw as { version?: unknown; rows?: unknown };
  if (Object.keys(snapshot).length !== 2 || snapshot.version !== 1 || !Array.isArray(snapshot.rows) ||
      snapshot.rows.length > MAX_CUSTODY_ROWS) throw new Error('Invalid owed custody state');
  for (const row of snapshot.rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 5 ||
        !validIdentity(row) || typeof row.retired !== 'boolean' || typeof row.filePending !== 'boolean' ||
        (!row.retired && !row.filePending)) throw new Error('Invalid owed custody row');
    const key = identityKey(row.conversationId, row.sessionId, row.turnId);
    if (records.has(key)) throw new Error('Duplicate owed custody row');
    records.set(key, custodyRecord(row, row.retired, row.filePending));
  }
  return records;
}

function custodySnapshot(records: OwedCustodyRows): { version: 1; rows: OwedCustody[] } {
  return { version: 1, rows: [...records.values()] };
}

async function persistCustody(records: OwedCustodyRows): Promise<void> {
  const snapshot = custodySnapshot(records);
  if (records.size > MAX_CUSTODY_ROWS || Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_CUSTODY_BYTES)
    throw new OwedCustodyCapacityError('Owed custody capacity exhausted');
  // Do not evict denial rows to make space. A write can silently no-op before
  // durable store initialization, so require the exact on-disk readback too.
  await writeDurableNow(CUSTODY_STATE, snapshot, { sync: true });
  const readback = await readCustody(true);
  if (JSON.stringify(custodySnapshot(readback)) !== JSON.stringify(snapshot)) throw new Error('Owed custody write not durable');
}

function withCustody<T>(work: (records: OwedCustodyRows) => Promise<T>): Promise<T> {
  const result = custodyTail.then(async () => {
    if (custodyUnavailable) throw new Error('Owed Continue custody unavailable');
    try { return await work(await readCustody()); }
    catch (error) {
      // A known pre-write capacity refusal has no uncertain storage effect.
      // Existing denial facts and unrelated ordinary OFF remain readable.
      if (error instanceof OwedCustodyCapacityError) throw error;
      // In particular P0 can retain a failed write for background retry. Do
      // not race that generation with a newer snapshot after an uncertain save.
      custodyUnavailable = true;
      throw new Error('Owed Continue custody unavailable');
    }
  });
  custodyTail = result.then(() => undefined, () => undefined);
  return result;
}

function foreignCustody(records: OwedCustodyRows, identity: OwedIdentity): boolean {
  return [...records.values()].some(row => row.conversationId === identity.conversationId &&
    row.turnId === identity.turnId && row.sessionId !== identity.sessionId);
}

async function settleKnownFile(identity: OwedIdentity): Promise<void> {
  await withCustody(async records => {
    const key = identityKey(identity.conversationId, identity.sessionId, identity.turnId);
    const previous = records.get(key);
    // Only the same live filing invocation, after a known result (including a
    // known pre-call refusal), may remove its own pending marker.
    if (!previous?.filePending) throw new Error('Missing owed file custody');
    if (previous.retired) records.set(key, custodyRecord(identity, true, false));
    else records.delete(key);
    await persistCustody(records);
  });
}

function fileOwed(conversationId: string, entry: Owed): Promise<unknown | null> {
  const { sessionId, turnId } = entry;
  const key = identityKey(conversationId, sessionId, turnId);
  const blocked = (): boolean => owed.get(conversationId) !== entry || retiredTurns.has(key) ||
    (entry.strictFileCustody && unknownFileTurns.has(key));
  if (blocked()) return Promise.resolve(null);
  const existing = fileFlights.get(key);
  if (existing) return existing.promise;
  const identity = { conversationId, sessionId, turnId };
  // Publish the flight before calling the dependency. A synchronous retirement
  // before this microtask prevents filing; one after invocation waits for it.
  const promise = Promise.resolve().then(async () => {
    if (blocked()) return null;
    const admitted = await withCustody(async records => {
      if (blocked() || records.has(key) || (entry.strictFileCustody && foreignCustody(records, identity))) return false;
      if (entry.strictFileCustody) {
        records.set(key, custodyRecord(identity, false, true));
        await persistCustody(records);
      }
      // Ordinary OFF does not write a marker. It still reads denial facts:
      // switching modes cannot grant a previously denied exact tuple.
      return true;
    });
    if (!admitted) {
      if (owed.get(conversationId) === entry) drop(conversationId, entry);
      return null;
    }
    if (blocked()) {
      if (entry.strictFileCustody) await settleKnownFile(identity);
      return null;
    }
    const result = await entry.deps.file(sessionId, turnId);
    if (entry.strictFileCustody) await settleKnownFile(identity);
    return result;
  }).catch(error => {
    unknownFileTurns.set(key, identity);
    if ((entry.strictFileCustody || custodyUnavailable) && owed.get(conversationId) === entry) drop(conversationId, entry);
    throw error;
  });
  const flight = { ...identity, promise, strictFileCustody: entry.strictFileCustody };
  fileFlights.set(key, flight);
  const settle = (): void => { if (fileFlights.get(key) === flight) fileFlights.delete(key); };
  void promise.then(settle, settle);
  return promise;
}

function arm(conversationId: string, entry: Owed): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => { entry.timer = null; void check(conversationId, entry); }, quietMs);
  entry.timer.unref?.();
}

function drop(conversationId: string, entry: Owed): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  if (owed.get(conversationId) === entry) owed.delete(conversationId);
}

async function check(conversationId: string, entry: Owed): Promise<void> {
  if (owed.get(conversationId) !== entry || entry.checking) return;
  if (fileFlights.has(identityKey(conversationId, entry.sessionId, entry.turnId))) {
    arm(conversationId, entry);
    return;
  }
  entry.checking = true;
  try {
    if (entry.deps.now() - entry.since > OWED_MAX_MS) {
      drop(conversationId, entry);
      logWarn(`turn rotation: ${conversationId} — the Continue after turn ${entry.turnId}'s Stop was never sent within 2 hours; giving up`);
      return;
    }
    const state = await entry.deps.state(entry.sessionId, conversationId, entry.since);
    if (owed.get(conversationId) !== entry) return;
    if (state === 'delivered' || state === 'moved' || state === 'gone') {
      drop(conversationId, entry);
      if (state !== 'delivered') logInfo(`turn rotation: ${conversationId} — the Continue after turn ${entry.turnId}'s Stop is no longer owed (${state === 'moved' ? 'the chat moved on' : 'the chat is gone'})`);
      return;
    }
    if (state === 'busy') { arm(conversationId, entry); return; }
    if (entry.attempts >= OWED_MAX_ATTEMPTS) {
      drop(conversationId, entry);
      logWarn(`turn rotation: ${conversationId} — the Continue after turn ${entry.turnId}'s Stop was not sent after ${entry.attempts} tries; the chat needs a message or Continue`);
      return;
    }
    const row = await fileOwed(conversationId, entry);
    if (owed.get(conversationId) !== entry) return;
    if (row) {
      entry.attempts++;
      logInfo(`turn rotation: ${conversationId} — the Continue after turn ${entry.turnId}'s Stop was not sent and the chat is quiet; filing it again (try ${entry.attempts} of ${OWED_MAX_ATTEMPTS})`);
    }
    arm(conversationId, entry);
  } catch (error) {
    logWarn(`turn rotation: ${conversationId} — could not check the owed Continue: ${String(error)}`);
    if (owed.get(conversationId) === entry) arm(conversationId, entry);
  } finally {
    entry.checking = false;
  }
}

/** The first Continue of a stopped turn was just filed: it stays owed until it is sent. */
export function noteOwedContinue(conversationId: string, sessionId: string, turnId: string, deps: OwedDeps): void {
  registerOwedContinue(conversationId, sessionId, turnId, deps, false);
}

function registerOwedContinue(conversationId: string, sessionId: string, turnId: string, deps: OwedDeps, strictFileCustody: boolean): Owed | null {
  if (strictFileCustody && !validIdentity({ conversationId, sessionId, turnId })) return null;
  const key = identityKey(conversationId, sessionId, turnId);
  if (retiredTurns.has(key) || (strictFileCustody && unknownFileTurns.has(key)) || fileFlights.has(key)) return null;
  const previous = owed.get(conversationId);
  if (strictFileCustody && previous?.sessionId === sessionId && previous.turnId === turnId) return null;
  if (previous) drop(conversationId, previous);
  const entry: Owed = { sessionId, turnId, since: deps.now(), attempts: 1, timer: null, deps, checking: false, strictFileCustody };
  owed.set(conversationId, entry);
  arm(conversationId, entry);
  return entry;
}

/** File the first Continue through the same custody boundary as later retries.
 * Controlled callers refuse an unknown file commit; verified OFF retains the legacy retry cadence. */
export function noteOwedContinueAndFileInitial(
  conversationId: string, sessionId: string, turnId: string, deps: OwedDeps, strictFileCustody = true
): Promise<unknown | null> {
  const entry = registerOwedContinue(conversationId, sessionId, turnId, deps, strictFileCustody);
  return entry ? fileOwed(conversationId, entry) : Promise.resolve(null);
}

function ambiguousTurn(conversationId: string, sessionId: string, turnId: string): boolean {
  const current = owed.get(conversationId);
  if (current?.turnId === turnId && current.sessionId !== sessionId) return true;
  for (const records of [fileFlights, retiredTurns, unknownFileTurns]) {
    for (const record of records.values()) {
      if (record.conversationId === conversationId && record.turnId === turnId && record.sessionId !== sessionId) return true;
    }
  }
  return false;
}

/** Retire only this stopped turn's obligation, including a detached file flight.
 * This does not withdraw a filed input or prove native delivery/cancellation. */
export async function retireOwedContinueForStoppedTurn(
  conversationId: string, sessionId: string, turnId: string, ownerCurrent: () => boolean
): Promise<boolean> {
  try {
    const identity = { conversationId, sessionId, turnId };
    if (!validIdentity(identity) || !ownerCurrent() || ambiguousTurn(conversationId, sessionId, turnId)) return false;
    const current = owed.get(conversationId);
    const key = identityKey(conversationId, sessionId, turnId);
    retiredTurns.set(key, identity);
    if (current?.sessionId === sessionId && current.turnId === turnId) drop(conversationId, current);
    // A known result (even a queued input) is left for the exact input owner to
    // reconcile. An unknown file commit is not proof of retirement.
    const flight = fileFlights.get(key);
    const retirement = await withCustody(async records => {
      if (!ownerCurrent() || ambiguousTurn(conversationId, sessionId, turnId) || foreignCustody(records, identity)) return null;
      const previous = records.get(key);
      const legacyFlight = !!flight && !flight.strictFileCustody;
      const unknown = unknownFileTurns.has(key);
      // A previously unmarked OFF flight becomes a denial-only pending fact
      // when exact controlled retirement takes responsibility for joining it.
      const pending = previous?.filePending === true || unknown || legacyFlight;
      if (!previous?.retired || previous.filePending !== pending) {
        records.set(key, custodyRecord(identity, true, pending));
        await persistCustody(records);
      }
      return { clearLegacy: legacyFlight && !previous?.filePending && !unknown };
    });
    if (!retirement) return false;
    if (flight) await flight.promise;
    return await withCustody(async records => {
      if (!ownerCurrent() || unknownFileTurns.has(key) || ambiguousTurn(conversationId, sessionId, turnId) || foreignCustody(records, identity)) return false;
      const previous = records.get(key);
      if (!previous?.retired) return false;
      if (previous.filePending) {
        // A pending marker loaded from a prior process is never cleared by
        // retirement or by a new refused file. Only this joined legacy flight
        // (not an older unknown) may settle its known local result.
        if (!retirement.clearLegacy) return false;
        records.set(key, custodyRecord(identity, true, false));
        await persistCustody(records);
      }
      return ownerCurrent() && !ambiguousTurn(conversationId, sessionId, turnId);
    });
  } catch {
    return false;
  }
}

/** The chat did something (a page report, a tool call): the quiet wait starts over. */
export function noteOwedActivity(conversationId: string): void {
  const entry = owed.get(conversationId);
  if (entry) arm(conversationId, entry);
}

/** A person's Stop, or anything else that ends the obligation. */
export function clearOwedContinue(conversationId: string, sessionId?: string, turnId?: string,
  allowEarlierTurn?: (owedTurnId: string) => boolean): void {
  const entry = owed.get(conversationId);
  if (!entry || (sessionId !== undefined && entry.sessionId !== sessionId) ||
      (turnId !== undefined && entry.turnId !== turnId && allowEarlierTurn?.(entry.turnId) !== true)) return;
  drop(conversationId, entry);
}

export function owedContinueFor(conversationId: string): { attempts: number } | null {
  const entry = owed.get(conversationId);
  return entry ? { attempts: entry.attempts } : null;
}

/** Test seam: whether a check is booked for this chat (none is once the obligation ended). */
export function owedTimerPendingForTests(conversationId: string): boolean {
  return owed.get(conversationId)?.timer != null;
}

export function resetOwedContinuesForTests(): void {
  quietMs = OWED_QUIET_MS;
  for (const [id, entry] of [...owed]) drop(id, entry);
  retiredTurns.clear();
  unknownFileTurns.clear();
  custodyUnavailable = false;
}
