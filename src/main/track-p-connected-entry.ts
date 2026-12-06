/**
 * Build-selected foundation. DEC-4b-1 adds only an injected headless test
 * lifecycle, not an approved launch path. Even a trusted primary must exit.
 * Never import the foundation runtime or the ordinary main graph here.
 */
import { app } from 'electron';
import { admitTrackPConnected, assertTrackPConnectedContext, trackPConnectedRefusal } from './track-p-connected-admission.js';

function main(): void {
  try {
    const admission = admitTrackPConnected({
      argv: process.argv.slice(1), env: process.env, resources: process.resourcesPath,
      executable: process.execPath, packaged: app.isPackaged, platform: process.platform
    }, app);
    if (admission.kind === 'secondary') {
      app.exit(0);
      return;
    }
    assertTrackPConnectedContext(admission.run);
    // A trusted context is still not approval of runtime/connection.
    console.error('TRACK_P_CONNECTED_REFUSED:RUNTIME_NOT_APPROVED');
    app.exit(1);
  } catch (error) {
    console.error(trackPConnectedRefusal(error));
    app.exit(1);
  }
}

main();
