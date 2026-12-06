// Real Electron process proof, without a BrowserWindow or any installed app.
// Simulates loss of the caller's stdout while the managed child is still alive.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const logs = path.join(root, 'outputs', 'ui-check-logs');
mkdirSync(logs, { recursive: true });
const resultDir = mkdtempSync(path.join(logs, 'gf-ui-pipe-proof-'));
const report = path.join(resultDir, 'result.json');
const runner = new URL('./ui-check-process.mjs', import.meta.url).href;
const electron = createRequire(import.meta.url)('electron');
const fixture = path.join(root, 'scripts', 'fixtures', 'ui-check-electron-pipe.cjs');
const wrapper = `
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runUiCheck } from ${JSON.stringify(runner)};
const resultDir = ${JSON.stringify(resultDir)};
const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE;
const run = failure => {
  const profile = mkdtempSync(path.join(resultDir, 'gf-ui-pipe-electron-'));
  return runUiCheck(${JSON.stringify(electron)}, [${JSON.stringify(fixture)}, ...(failure ? ['--fixture-failure'] : [])],
    {cwd:${JSON.stringify(root)}, env:{...env,GF_UI_PIPE_PROBE_PROFILE:profile},timeoutMs:20000,logRoot:resultDir});
};
const success = await run(false), failure = await run(true);
writeFileSync(${JSON.stringify(report)},JSON.stringify({success,failure},null,2)+'\\n','utf8');
`;
const caller = spawn(process.execPath, ['--input-type=module', '-e', wrapper],
  { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
caller.stdout.destroy();
const code = await new Promise((resolve, reject) => { caller.once('error', reject); caller.once('close', resolve); });
assert.equal(code, 0, 'Managed wrapper exits after both children');
const result = JSON.parse(readFileSync(report, 'utf8'));
for (const [name, expected] of [['success', 0], ['failure', 7]]) {
  assert.equal(result[name].code, expected, JSON.stringify(result[name]));
  assert.match(result[name].output, /"stdoutFile":true,"stderrFile":true/);
  assert.match(result[name].output, /Tiếng Việt 🐢/);
  assert.match(result[name].output, /late stderr from Electron/);
  assert.doesNotMatch(result[name].output, /EPIPE|UnhandledPromiseRejection/);
}
console.log('PASS: actual Electron logging and both exit codes survive closed caller stdout. Report: ' + report);
