// This is the complete main entry ONLY for GF_NATIVE_ISOLATION_DISCONNECTED_V1.
import { app } from 'electron';
import {
  readIsolationRun, claimIsolationInstance, validateIsolationTree, ISOLATION_BUILD,
  isolationRefusalMessage, isolationStageError, type IsolationRefusalStage
} from './native-isolation.js';

function fail(error: unknown, stage: IsolationRefusalStage): void {
  console.error(isolationRefusalMessage(error, stage));
  app.exit(1);
}
let stage: IsolationRefusalStage = 'BUILD';
try {
  if (ISOLATION_BUILD !== 'GF_NATIVE_ISOLATION_DISCONNECTED_V1') throw isolationStageError(stage);
  stage = 'ADMISSION';
  const run = readIsolationRun({ argv: process.argv.slice(1), env: process.env,
    resources: process.resourcesPath, executable: process.execPath, packaged: app.isPackaged,
    platform: process.platform });
  stage = 'CLAIM';
  if (!claimIsolationInstance(app, run)) {
    app.exit(0);
  } else {
    stage = 'TREE';
    validateIsolationTree(run, true);
    stage = 'ENTRY_ENVIRONMENT';
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = run.temp;
    stage = 'ENTRY_CWD';
    process.chdir(run.root);
    stage = 'ENTRY_SWITCHES';
    app.commandLine.appendSwitch('disable-background-networking');
    app.commandLine.appendSwitch('disable-component-update');
    // No normal startup, pairing, owner restoration, tunnel, plugin or browser imports.
    // This chunk must remain behind the validated paths and primary lock.
    stage = 'RUNTIME_IMPORT';
    void import('./native-isolation-runtime.js').then(m => m.startIsolationRuntime(run))
      .catch(error => fail(error, 'RUNTIME_IMPORT'));
  }
} catch (error) { fail(error, stage); }
