/** RI-D5c deferred Discovery-only native adapter. The exact consumed owner
 * supplies the immutable archive and receipt binding; no caller-supplied
 * paths, Electron surface, sink or runtime authority. Option A app-level only. */
import { app, session, BrowserWindow } from 'electron';
import path from 'node:path';
import { takeTrackPDiscoveryNativeWindowBinding, reproveTrackPDiscoveryNativeBeforeWindow,
  type TrackPDiscoveryNativeOwner } from './track-p-connected-discovery-native-admission.js';
import { startTrackPDiscoveryWindow } from './track-p-connected-discovery-window.js';

export async function startTrackPDiscoveryNativeAdapter(owner: TrackPDiscoveryNativeOwner): Promise<'closed' | 'hold'> {
  try {
    const binding = takeTrackPDiscoveryNativeWindowBinding(owner);
    const archive = binding.archivePath;
    function verifyArchive(): void {
      if (app.getAppPath() !== archive) throw new Error('TRACK_P_DISCOVERY_ARCHIVE_REFUSED');
    }
    verifyArchive();
    const rendererRoot = path.win32.join(archive, 'out', 'renderer');
    const lifecycle = startTrackPDiscoveryWindow({
      electron: { app, session, BrowserWindow },
      bootId: binding.bootId,
      window: {
        rendererRoot,
        rendererIndex: path.win32.join(rendererRoot, 'index.html'),
        preload: path.win32.join(archive, 'out', 'preload', 'index.js'),
        assets: [{ relativePath: 'assets/discovery.js', resourceType: 'script' }]
      },
      receiptContext: binding.receiptContext,
      receiptSink: binding.receiptSink,
      showWindow: true
    }, () => {
      verifyArchive();
      reproveTrackPDiscoveryNativeBeforeWindow(owner);
      verifyArchive();
    });
    // Observation alone never authorizes exit or premature close. The shared
    // lifecycle owns the window/session and its terminal publication/drain.
    return await lifecycle.completion === 'closed' ? 'closed' : 'hold';
  } catch {
    // Never retry an uncertain effect or claim native cleanup/exit proof.
    return 'hold';
  }
}
