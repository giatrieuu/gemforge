import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const script = path.resolve('scripts/gemini-deploy-gate.mjs');
const agent = (state: string, queue: unknown[] = []) => ({
  info: { role: 'worker', state }, queue
});

function gate(runs: unknown[] | null, commands: unknown[] | null, dormantRuns: unknown[] = []) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gemini-deploy-gate-'));
  try {
    const state = path.join(tmp, 'gemini-staging-runtime', 'state');
    mkdirSync(state, { recursive: true });
    if (runs !== null)
      writeFileSync(path.join(state, 'swarm.json'),
        JSON.stringify({ activeRuns: runs, dormantRuns }));
    if (commands !== null)
      writeFileSync(path.join(state, 'bridge-commands.json'),
        JSON.stringify({ commands }));
    const proc = spawnSync(process.execPath, [script, '--status'], {
      env: { ...process.env, APPDATA: tmp }, encoding: 'utf8', timeout: 10_000
    });
    return { status: proc.status, output: JSON.parse(proc.stdout.trim()) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('Gemini staging pre-deploy read-only gate', () => {
  it('fails closed when the runtime state is absent or has an unknown schema', () => {
    expect(gate(null, null).status).toBe(2);
    expect(gate([{}], []).output.safeToConsiderStoppingStaging).toBe(false);
  });

  it('blocks active workers and a committed offer not yet consumed', () => {
    const result = gate([
      { runId: 'a', agents: [agent('active', [
        { offeredViaRevival: true, offeredAt: 123, ackedAt: null }
      ])] },
      { runId: 'b', agents: [agent('sleeping', [])] }
    ], []);
    expect(result.status).toBe(2);
    expect(result.output).toMatchObject({
      safeToConsiderStoppingStaging: false, activeWorkers: 1,
      offeredUnacked: 1, activeCommands: 0
    });
  });

  it('blocks a browser command even when no worker is active', () => {
    const result = gate([{ runId: 'a', agents: [agent('sleeping')] }], [{ id: 'pending' }]);
    expect(result.status).toBe(2);
    expect(result.output).toMatchObject({ activeCommands: 1, activeWorkers: 0 });
  });

  it('fails closed for unknown actor identity and a missing acknowledged timestamp', () => {
    const unknownActor = gate([{ runId: 'a', agents: [
      { info: { role: 'unexpected', state: 'active' }, queue: [] }
    ] }], []);
    expect(unknownActor.status).toBe(2);
    expect(unknownActor.output.unknownWorkers).toBe(1);
    const unackedWithoutNull = gate([{ runId: 'a', agents: [agent('sleeping', [
      { offeredViaRevival: true, offeredAt: 123 }
    ])] }], []);
    expect(unackedWithoutNull.status).toBe(2);
    expect(unackedWithoutNull.output.offeredUnacked).toBe(1);
  });

  it('allows considering a stop only when active families and command journal are quiescent', () => {
    const archived = [{ agents: [agent('sleeping', [
      { offeredViaRevival: true, offeredAt: 123, ackedAt: null }
    ])] }];
    const result = gate([{ runId: 'a', agents: [agent('sleeping')] }], [], archived);
    expect(result.status).toBe(0);
    expect(result.output).toMatchObject({
      safeToConsiderStoppingStaging: true, activeCommands: 0,
      activeWorkers: 0, offeredUnacked: 0, archivedRuns: 1
    });
  });
});
