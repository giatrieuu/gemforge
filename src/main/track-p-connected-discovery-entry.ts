/** RI-D5c build-selected Discovery-only source. The external launcher
 * still owns artifact, OS custody and exit proof; build/run gates are separate. */
import { app } from 'electron';
import { admitTrackPDiscoveryNative, createTrackPDiscoveryNativeReceiptBinding } from './track-p-connected-discovery-native-admission.js';

async function main(): Promise<void> {
  let exitCode = 1;
  let diagnostic = 'TRACK_P_CONNECTED_REFUSED:DISCOVERY_ADMISSION_HOLD';
  try {
    const admission = admitTrackPDiscoveryNative();
    if (admission.kind === 'secondary') {
      exitCode = 0;
    } else if (admission.kind === 'primary' || admission.kind === 'restart') {
      // Consume while still in the pre-ready synchronous admission turn.
      // The deferred adapter may be evaluated after app readiness.
      createTrackPDiscoveryNativeReceiptBinding(admission.owner);
      diagnostic = 'TRACK_P_CONNECTED_REFUSED:DISCOVERY_LIFECYCLE_HOLD';
      const { startTrackPDiscoveryNativeAdapter } = await import('./track-p-connected-discovery-native-adapter.js');
      if (await startTrackPDiscoveryNativeAdapter(admission.owner) === 'closed') exitCode = 0;
    }
  } catch {
    // Never log raw errors, retry, or fall back to the ordinary app.
  }
  // One terminal request, outside the admission/lifecycle error handler.
  // Even a failing diagnostic must not suppress the fixed exit request.
  try { if (exitCode !== 0) console.error(diagnostic); } catch { /* exit remains mandatory */ }
  app.exit(exitCode);
}

void main();
