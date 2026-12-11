import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = process.cwd();

describe('runtime multi-agent enable regression', () => {
  it('wires persistence before unconditional restore and preserves history while disabled', async () => {
    const source = await readFile(path.join(repo, 'src/main/index.ts'), 'utf8');
    const persistSink = source.indexOf('onSwarmPersistNow((snapshot) => writeDurableNow(SWARM_STATE, snapshot, { sync: true }))');
    const retiredSink = source.indexOf('onRetiredWorkersPersistNow((snapshot) => writeDurableNow(RETIRED_WORKERS_STATE, snapshot, { sync: true }))');
    const restoreRead = source.indexOf('const swarmAuthorityHealth = await restoreSwarmAuthorityNow()');
    const shutdownFence = source.indexOf('if (windowActivation.isDisabled()) return;', restoreRead);
    const restore = source.indexOf('const restoredSwarm = isSwarmAuthorityHealthy() ? snapshotSwarm() : null;', restoreRead);
    const disabledGuard = source.indexOf('if (!getConfig().multiAgent.enabled && isSwarmAuthorityHealthy())', restore);
    const disabledPause = source.indexOf("pauseSwarmForDisable('multi-agent mode is disabled')");
    const pausedSnapshot = source.indexOf('const pausedSnapshot = snapshotSwarm();', disabledPause);
    const persistPaused = source.indexOf('await writeDurableNow(SWARM_STATE, pausedSnapshot, { sync: true })', pausedSnapshot);

    expect(persistSink).toBeGreaterThanOrEqual(0);
    expect(restoreRead).toBeGreaterThanOrEqual(0);
    expect(shutdownFence).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThanOrEqual(0);
    expect(disabledPause).toBeGreaterThanOrEqual(0);
    expect(persistSink).toBeLessThan(restoreRead);
    expect(retiredSink).toBeGreaterThan(persistSink);
    expect(retiredSink).toBeLessThan(restoreRead);
    expect(restoreRead).toBeLessThan(shutdownFence);
    expect(shutdownFence).toBeLessThan(restore);
    expect(disabledGuard).toBeGreaterThan(restore);
    expect(disabledPause).toBeGreaterThan(disabledGuard);
    expect(pausedSnapshot).toBeGreaterThan(disabledPause);
    expect(persistPaused).toBeGreaterThan(pausedSnapshot);
    expect(source).not.toContain('await writeDurableNow(SWARM_STATE, null)');

    // Boot now delegates to the strict authority loader rather than reading a
    // nullable snapshot directly. Preserve the ordering of both validated stores.
    const agents = await readFile(path.join(repo, 'src/main/agents.ts'), 'utf8');
    const start = agents.indexOf('export async function restoreSwarmAuthorityNow(');
    const end = agents.indexOf('export async function verifySwarmAuthorityStoreHealthNow(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const loader = agents.slice(start, end);
    const retiredRead = loader.indexOf('await readDurable<unknown>(RETIRED_WORKERS_AUTHORITY_STATE, { strict: true })');
    const retiredValidation = loader.indexOf('!validRetiredWorkersSnapshotStrict(rawRetired)');
    const swarmRead = loader.indexOf('await readDurable<unknown>(SWARM_AUTHORITY_STATE, { strict: true })');
    const swarmValidation = loader.indexOf('validateSwarmSnapshotSemanticStrict(rawSwarm)');
    const restoreRetired = loader.indexOf('restoreRetiredWorkers(rawRetired)');
    const restoreSwarm = loader.indexOf('restoreSwarm(rawSwarm as SwarmSnapshot | null)');
    expect(retiredRead).toBeGreaterThanOrEqual(0);
    expect(retiredValidation).toBeGreaterThan(retiredRead);
    expect(swarmRead).toBeGreaterThan(retiredValidation);
    expect(swarmValidation).toBeGreaterThan(swarmRead);
    expect(restoreRetired).toBeGreaterThan(swarmValidation);
    expect(restoreSwarm).toBeGreaterThan(restoreRetired);
  });
});

describe('companion extension setup contract', () => {
  it('keeps standalone recovery visible without pointing an installed app at releases/latest', async () => {
    const [html, renderer, preload, ipc] = await Promise.all([
      readFile(path.join(repo, 'src/renderer/index.html'), 'utf8'),
      readFile(path.join(repo, 'src/renderer/main.ts'), 'utf8'),
      readFile(path.join(repo, 'src/preload/index.ts'), 'utf8'),
      readFile(path.join(repo, 'src/main/ipc.ts'), 'utf8')
    ]);

    expect(html).toMatch(/id="bridgeDownload"[\s\S]*?Download extension ZIP/i);
    expect(html).toMatch(/id="browserExtensionStage"/);
    expect(html).toMatch(/id="browserContinue"[^>]*disabled/);
    expect(html).toMatch(/Needs the browser extension to be connected/i);
    expect(html).not.toContain('/releases/latest/');
    expect(ipc).not.toContain('/releases/latest/');
    expect(renderer).toContain('api.downloadExtension()');
    expect(preload).toContain("call<boolean>('bridge:downloadExtension')");
    expect(ipc).toContain("handle('bridge:downloadExtension'");
  });
});
