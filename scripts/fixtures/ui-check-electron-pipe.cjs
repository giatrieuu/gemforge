// No window, bridge, account or production data. Run only with runUiCheck.
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.GF_UI_PIPE_PROBE_PROFILE;
if (!root || !path.isAbsolute(root) || !path.basename(root).startsWith('gf-ui-pipe-electron-')) {
  app.exit(2);
} else {
  app.setPath('userData', root);
  app.whenReady().then(async () => {
    await new Promise(resolve => setTimeout(resolve, 150));
    const stdoutFile = fs.fstatSync(1).isFile();
    const stderrFile = fs.fstatSync(2).isFile();
    if (!stdoutFile || !stderrFile) { app.exit(3); return; }
    console.log(JSON.stringify({ probe: 'electron-file-logging', electron: process.versions.electron,
      stdoutFile, stderrFile, unicode: 'Tiếng Việt 🐢' }));
    console.error('late stderr from Electron');
    app.exit(process.argv.includes('--fixture-failure') ? 7 : 0);
  }).catch(() => app.exit(1));
}
