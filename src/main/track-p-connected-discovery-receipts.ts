/** RI-D3 binds RI6 mock publications to a single RI-D2 supplied snapshot.
 * This controller has no native authority, filesystem destination or custody
 * proof. FILETIME and artifact pins are correlation claims, not attestations. */
import { types } from 'node:util';
import { matchTrackPDiscoveryLocalObservations, type TrackPDiscoveryLocalConsistency } from './track-p-connected-discovery-admission.js';
import { buildTrackPNativeReceiptPublication, decodeTrackPNativeReceipt,
  type TrackPNativeReceiptPaths, type TrackPNativeReceiptSink,
  type TrackPNativeReceiptPublication } from './track-p-connected-native-receipts.js';

const REFUSED = 'TRACK_P_DISCOVERY_RECEIPT_REFUSED';
const pathKeys = ['userData', 'sessionData', 'logs', 'crashDumps', 'temp', 'localAppData'] as const;
function refuse(): never { throw new Error(REFUSED); }
function mockOnly(): void { if (process.versions.electron !== undefined) refuse(); }
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) refuse();
  const proto = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(value).length !== keys.length) refuse();
  const out = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) refuse();
    out[key] = d.value;
  }
  return out;
}

/** Accept raw observations, never an externally supplied match/permit.
 * Downstream is a test-owned synchronous sink; RI6's temp writer retains its
 * own destination checks. No actual run/evidence destination is opened here. */
export function createTrackPDiscoveryReceiptFixtureBinding(observations: unknown, downstream: unknown) {
  mockOnly();
  try { return bindTrackPDiscoveryCapturedReceipts(matchTrackPDiscoveryLocalObservations(observations), downstream, mockOnly); }
  catch { return refuse(); }
}

/** Internal, non-authorizing receipt correlation/sequence helper. The native
 * caller owns an exact private admission and its fixed destination; this
 * helper alone cannot acquire that owner or open any file. */
export function bindTrackPDiscoveryCapturedReceipts(match: TrackPDiscoveryLocalConsistency, downstream: unknown,
    checkScope: () => void) {
  try {
    checkScope();
    const d = match.descriptorClaims;
    if ((d.role !== 'primary' && d.role !== 'restart') || d.startupReceiptName === null ||
        d.shutdownReceiptName === null) refuse();
    const receiptContext = Object.freeze({
      runId: match.observed.runId, role: d.role, pid: match.observed.pid,
      creationFileTime: d.creationFileTime, artifactPin: d.artifactPin,
      paths: Object.freeze(Object.fromEntries(pathKeys.map(k => [k, d.paths[k]]))) as TrackPNativeReceiptPaths
    });
    const sink = fields(downstream, ['publish']);
    if (typeof sink.publish !== 'function' || types.isProxy(sink.publish)) refuse();
    const publish = sink.publish as TrackPNativeReceiptSink['publish'];
    const expectedPin = JSON.stringify(d.artifactPin);
    let busy = false, interrupted = false, failed = false, terminalAttempted = false;
    let startup: 'none' | 'attempted' | 'accepted' = 'none';
    let startedAt: number | undefined, startupEmittedAt: number | undefined;

    function boundPublication(value: unknown): TrackPNativeReceiptPublication {
      const v = fields(value, ['receiptName', 'bytes', 'byteLength', 'sha256', 'receipt']);
      const p = buildTrackPNativeReceiptPublication(v.receipt), r = p.receipt;
      if (v.receiptName !== p.receiptName || v.byteLength !== p.byteLength || v.sha256 !== p.sha256) refuse();
      // Decoder performs strict bounded byte capture, canonical equality and
      // independent expected-record comparison; downstream receives fresh bytes.
      decodeTrackPNativeReceipt(v.bytes, r);
      if (r.variant !== 'discovery' || r.runId !== receiptContext.runId || r.bootId !== d.bootId ||
          r.role !== d.role || r.sequence !== d.sequence || r.pid !== receiptContext.pid ||
          r.creationFileTime !== d.creationFileTime || r.build !== d.artifactPin.build ||
          r.lane !== d.artifactPin.lane || r.policyId !== d.artifactPin.policyId ||
          r.policySha256 !== d.artifactPin.policySha256 || JSON.stringify(r.artifactPin) !== expectedPin ||
          pathKeys.some(k => r.paths[k] !== receiptContext.paths[k]) ||
          r.receiptName !== (r.kind === 'startup' ? d.startupReceiptName : d.shutdownReceiptName) ||
          r.preferences !== null || (r.kind === 'startup' && r.bootReadyAuthority !== false)) refuse();
      return p;
    }

    const receiptSink: TrackPNativeReceiptSink = Object.freeze({
      publish(value: TrackPNativeReceiptPublication): boolean {
        // A reentrant attempt cannot enter downstream even if it is a HOLD.
        // Invalidate the outer invocation, including one that began failed.
        if (busy) { failed = true; interrupted = true; return false; }
        if (terminalAttempted) return false;
        busy = true;
        interrupted = false;
        try {
          checkScope();
          const p = boundPublication(value), r = p.receipt;
          if (startedAt !== undefined && r.timestamps.startedAt !== startedAt) refuse();
          if (r.kind === 'startup') {
            if (failed || startup !== 'none') refuse();
            startedAt = r.timestamps.startedAt;
            startupEmittedAt = r.timestamps.emittedAt;
            startup = 'attempted'; // effect may be ambiguous; never retry.
          } else {
            if (startupEmittedAt !== undefined && r.timestamps.closingAt < startupEmittedAt) refuse();
            if (r.closeDisposition === 'closed') {
              if (failed || startup !== 'accepted') refuse();
            } else if (r.startupCompleted && startup !== 'accepted') refuse();
            // HOLD may conservatively report incomplete startup even after
            // publication success (adapter post-publication checks can fail).
            startedAt = r.timestamps.startedAt;
            terminalAttempted = true; // no second terminal, even on failure.
          }
          const accepted = publish(p);
          checkScope();
          if (accepted !== true || interrupted) refuse();
          // Publication record is frozen by RI6, but bytes are mutable. Reprove
          // them after the callback; an uncertain effect is not an absent file.
          decodeTrackPNativeReceipt(p.bytes, r);
          if (interrupted) refuse();
          if (r.kind === 'startup') startup = 'accepted';
          return true;
        } catch {
          failed = true;
          return false;
        } finally { busy = false; }
      }
    });
    return Object.freeze({ bootId: d.bootId, receiptContext, receiptSink });
  } catch { return refuse(); }
}
