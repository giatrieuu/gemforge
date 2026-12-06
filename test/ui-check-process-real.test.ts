import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it('keeps a real child logging and settling after the caller stdout pipe closes', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gf-ui-log-proof-'));
  const report = path.join(root, 'result.json');
  // The wrapper never logs to its disconnected stdout. The actual UI runner
  // must give its child regular-file handles, independent of that stdout.
  const runner = new URL('../scripts/ui-check-process.mjs', import.meta.url).href;
  const source = `
    import { writeFileSync } from 'node:fs';
    import { runUiCheck } from ${JSON.stringify(runner)};
    const opts = { env: process.env, timeoutMs: 10000, logRoot: ${JSON.stringify(root)} };
    const childCode = "const fs=require('node:fs'); if(!fs.fstatSync(1).isFile()||!fs.fstatSync(2).isFile())process.exit(9); setTimeout(()=>{console.log('late Unicode 🐢 Tiếng Việt'); console.error('late stderr');},100)";
    const normal = await runUiCheck(process.execPath, ['-e', childCode], opts);
    const failed = await runUiCheck(process.execPath, ['-e', "console.error('fixture failure'); process.exit(7)"], opts);
    const timed = await runUiCheck(process.execPath, ['-e', "console.log('timeout child PID='+process.pid);setInterval(()=>{},100)"], {...opts,timeoutMs:1000});
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({normal, failed, timed}), 'utf8');
  `;
  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
    });
    child.stdout!.destroy();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect(code).toBe(0);
    const result = JSON.parse(readFileSync(report, 'utf8'));
    expect(result.normal).toMatchObject({ code: 0, output: expect.stringContaining('late Unicode 🐢 Tiếng Việt') });
    expect(result.normal.output).toContain('late stderr');
    expect(result.failed).toMatchObject({ code: 7, output: expect.stringContaining('fixture failure') });
    expect(result.timed).toMatchObject({ code: 'timeout', output: expect.stringMatching(/timeout child PID=\d+/) });
    expect(result.timed.output).not.toContain('did not close after termination');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
