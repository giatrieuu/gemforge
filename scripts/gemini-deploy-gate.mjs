/**
 * Read-only, fail-closed guard before touching a running isolated Gemini staging package.
 *
 * node scripts/gemini-deploy-gate.mjs --status
 *
 * This is only a preflight. A deploy must recheck the journal and the exact
 * process tree immediately before shutdown, and must not touch production.
 */
import fs from 'node:fs';
import path from 'node:path';

if (process.argv[2] !== '--status') {
  process.stderr.write('Usage: node scripts/gemini-deploy-gate.mjs --status\n');
  process.exitCode = 2;
} else {
  const userData = path.join(process.env.APPDATA || '', 'gemini-staging-runtime');
  function load(file) {
    return JSON.parse(fs.readFileSync(path.join(userData, 'state', file), 'utf8'));
  }
  try {
    const journal = load('bridge-commands.json');
    const swarm = load('swarm.json');
    if (!Array.isArray(journal.commands) || !Array.isArray(swarm.activeRuns) ||
        !Array.isArray(swarm.dormantRuns)) throw new Error('unknown_state_schema');
    const unique = new Map();
    // Archived dormant families are not executable worker leases; their old
    // offered inbox rows must remain durable, but do not constitute live work.
    // Check the active families only and report the dormant count separately.
    for (const run of swarm.activeRuns) {
      if (!run || !Array.isArray(run.agents) || typeof run.runId !== 'string')
        throw new Error('unknown_run_shape');
      unique.set(run.runId, run);
    }
    let activeWorkers = 0;
    let offeredUnacked = 0;
    let unknownWorkers = 0;
    for (const run of unique.values()) for (const agent of run.agents) {
      if (agent?.info?.role === 'prime') continue;
      if (agent?.info?.role !== 'worker') {
        unknownWorkers++;
        continue;
      }
      const state = agent.info.state;
      if (!['active', 'waking', 'invited', 'sleeping', 'failed', 'finished', 'detached'].includes(state)) {
        unknownWorkers++;
        continue;
      }
      if (['active', 'waking', 'invited', 'detached'].includes(state)) activeWorkers++;
      if (!Array.isArray(agent.queue)) {
        unknownWorkers++;
        continue;
      }
      for (const message of agent.queue) {
        if (!message || typeof message !== 'object') {
          unknownWorkers++;
          continue;
        }
        if (message.ackedAt == null && (message.offeredViaRevival === true || message.offeredAt != null))
          offeredUnacked++;
      }
    }
    const activeCommands = journal.commands.length;
    const ready = activeCommands === 0 && activeWorkers === 0 &&
      offeredUnacked === 0 && unknownWorkers === 0;
    process.stdout.write(JSON.stringify({
      safeToConsiderStoppingStaging: ready,
      activeCommands, activeWorkers, offeredUnacked, unknownWorkers,
      checkedRuns: unique.size, archivedRuns: swarm.dormantRuns.length
    }) + '\n');
    if (!ready) process.exitCode = 2;
  } catch (error) {
    process.stdout.write(JSON.stringify({ safeToConsiderStoppingStaging: false,
      reason: 'state_unavailable_or_unrecognized' }) + '\n');
    process.exitCode = 2;
  }
}
