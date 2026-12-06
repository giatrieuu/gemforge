import { spawn, spawnSync } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createProfile, removeProfile } from './ui-check-profile.cjs';

const CLOSE_WAIT_MS = 2_000;

// Keep Electron's stdout/stderr on a regular file, not anonymous pipes.
// A disconnected terminal or a retired runner must never turn console.log
// in an Electron fixture into an uncaught EPIPE / modal error.
function readOutput(file) {
  const fd = openSync(file, 'r');
  try {
    const end = fstatSync(fd).size;
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.alloc(64 * 1024);
    let offset = 0, tail = '', overlap = '', unhandled = false;
    const accept = value => {
      unhandled ||= /UnhandledPromiseRejection/.test(overlap + value);
      overlap = (overlap + value).slice(-64);
      tail = (tail + value).slice(-4000);
    };
    while (offset < end) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, end - offset), offset);
      if (!count) break;
      offset += count;
      accept(decoder.write(buffer.subarray(0, count)));
    }
    accept(decoder.end());
    return { tail, unhandled };
  } finally { closeSync(fd); }
}

function stopTree(child) {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    // Only the group created for this check, including Electron helpers.
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    return;
  }
  // A root that already exited can still have open pipes, but no longer owns its PID.
  if (child.exitCode !== null || child.signalCode !== null) return;
  const system = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const result = spawnSync(path.win32.join(system, 'System32', 'taskkill.exe'),
    ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 1_000 });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 128) throw new Error(`taskkill exited with ${result.status}`);
}

export function runUiCheck(command, args, { cwd, env, timeoutMs, profileRoot, logRoot }) {
  return new Promise(resolve => {
    let profile, child, logDir, logFile, fd;
    try {
      if (profileRoot) profile = createProfile(profileRoot);
      const root = logRoot ?? (cwd ? path.join(cwd, 'outputs', 'ui-check-logs') : os.tmpdir());
      mkdirSync(root, { recursive: true });
      logDir = mkdtempSync(path.join(root, 'ui-check-'));
      logFile = path.join(logDir, 'child.log');
      fd = openSync(logFile, 'wx');
      child = spawn(command, args, {
        cwd, env: profile ? { ...env, COS_TERMINAL_CHECK_PROFILE: profile } : env,
        stdio: ['ignore', fd, fd],
        windowsHide: true, detached: process.platform !== 'win32'
      });
    } catch (error) {
      if (profile) removeProfile(profile);
      resolve({ code: 'start failed', output: String(error) });
      return;
    } finally { if (fd !== undefined) closeSync(fd); }
    let diagnostics = '', timedOut = false, settled = false, closeTimer;
    // Keep Ctrl-C/termination working after placing the check in a separate group.
    const interrupt = signal => {
      try { stopTree(child); } catch (error) { console.warn('Could not stop interrupted UI check:', error.message); }
      process.exit(signal === 'SIGINT' ? 130 : 143);
    };
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const keep = chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000); };
    const finish = (code, closed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(closeTimer);
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
      if (closed && profile) removeProfile(profile);
      if (!closed) {
        keep('\nUI check did not close after termination; retaining file-backed output and profile.');
        child.unref();
      }
      let result;
      try { result = readOutput(logFile); }
      catch (error) {
        result = { tail: '', unhandled: false };
        keep('\nCould not read child log: ' + error.message);
        if (code === 0) code = 'log read failed';
      }
      if (code === 0 && result.unhandled) code = 'unhandled rejection';
      if (!closed) keep('\nChild log: ' + logFile);
      const output = (result.tail + diagnostics).slice(-4000);
      // Keep a bounded diagnostic in the caller; complete logs are available
      // on disk even if the caller disconnects or the child fails.
      resolve({ code, output });
    };
    child.on('error', error => keep(String(error)));
    child.once('close', (code, signal) => {
      finish(timedOut ? 'timeout' : code ?? `signal ${signal}`, true);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      closeTimer = setTimeout(() => finish('timeout', false), CLOSE_WAIT_MS);
      try { stopTree(child); }
      catch (error) { keep(`\nUI check tree termination failed: ${error}`); }
    }, timeoutMs);
  });
}
