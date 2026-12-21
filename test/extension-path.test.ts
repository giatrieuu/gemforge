import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

let base: string | null = null;
const originalResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

beforeEach(() => vi.stubEnv('COS_GEMINI_STAGING', '1'));

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.doUnmock('electron');
  vi.doUnmock('node:fs');
  if (base) await removeTempDir(base);
  base = null;
  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: originalResourcesPath
  });
});

it.skipIf(process.platform !== 'win32')('shares one GemForge extension across GPT and Gemini profiles with safe updates', async () => {
  vi.stubEnv('COS_GEMINI_STAGING', '0');
  base = await makeTempDir('clf-extension-isolation-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  for (const [directory, stamp] of [[bundled, 'bbbbbbbbbbbb'], [stable, 'aaaaaaaaaaaa']] as const) {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'manifest.json'), '{}');
    await fs.writeFile(path.join(directory, 'build-stamp.txt'), stamp + '\n');
    await fs.writeFile(path.join(directory, 'background.js'), stamp);
  }
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  vi.doMock('electron', () => ({ app: { isPackaged: true, getPath: () => userData } }));
  const { extensionDir, extensionUpdateOffer, prepareExtensionUpdate, shippedExtensionBuild,
    materializedExtensionBuild, splitGeminiExtensionBuild, preservesSharedExtension } =
    await import('../src/main/extension-path.js');
  expect(preservesSharedExtension()).toBe(false);
  expect(shippedExtensionBuild()).toBe('bbbbbbbbbbbb');
  expect(materializedExtensionBuild()).toBe('aaaaaaaaaaaa');
  expect(splitGeminiExtensionBuild()).toBeNull();
  const offer = extensionUpdateOffer('aaaaaaaaaaaa');
  const prepared = prepareExtensionUpdate('aaaaaaaaaaaa');
  const selected = extensionDir();
  expect({ offer, prepared, selected, mirror: await fs.readFile(path.join(stable, 'background.js'), 'utf8') })
    .toEqual({ offer: { build: 'bbbbbbbbbbbb' }, prepared: { build: 'bbbbbbbbbbbb', ready: true }, selected: stable, mirror: 'bbbbbbbbbbbb' });
  expect(splitGeminiExtensionBuild()).toBeNull();
});

it('materializes a packaged extension into a stable per-user folder', async () => {
  base = await makeTempDir('clf-extension-path-');
  const resources = path.join(base, 'ephemeral-appimage-mount', 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  await fs.mkdir(path.join(bundled, 'icons'), { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '9.9.9' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'current package');
  await fs.writeFile(path.join(bundled, 'icons', 'icon128.png'), 'icon');

  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources
  });
  vi.doMock('electron', () => ({
    app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => path.join(base!, 'not-used')
    }
  }));

  const { extensionDir, prepareExtensionUpdate } = await import('../src/main/extension-path.js');
  const first = extensionDir('setup');
  expect(first).toBe(path.join(userData, 'extension'));
  expect(first).not.toContain('ephemeral-appimage-mount');
  expect(await fs.readFile(path.join(first!, 'background.js'), 'utf8')).toBe('current package');
  expect(await fs.readFile(path.join(first!, 'icons', 'icon128.png'), 'utf8')).toBe('icon');
  const publishedInode = (await fs.stat(first!)).ino;

  // An app update refreshes files at the same Chrome-visible path rather than asking the user
  // to Load unpacked again from a new versioned directory.
  await fs.writeFile(path.join(bundled, 'background.js'), 'updated package');
  await fs.writeFile(path.join(bundled, 'build-stamp.txt'), 'bbbbbbbbbbbb\n');
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: true });
  expect(extensionDir()).toBe(first);
  expect((await fs.stat(first!)).ino).toBe(publishedInode);
  expect(await fs.readFile(path.join(first!, 'background.js'), 'utf8')).toBe('updated package');

  // Once a complete stable copy exists, later package damage must not make the Finder/Chrome
  // path disappear. The source is used to refresh; the stable copy is what the user loaded.
  await fs.rm(path.join(bundled, 'manifest.json'));
  expect(extensionDir()).toBe(first);
  expect(await fs.readFile(path.join(first!, 'background.js'), 'utf8')).toBe('updated package');
});

it('repairs a stale destination shape with a complete staged extension instead of failing mid-copy', async () => {
  base = await makeTempDir('clf-extension-repair-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  await fs.mkdir(path.join(bundled, 'icons'), { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.2' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'new background');
  await fs.writeFile(path.join(bundled, 'icons', 'icon128.png'), 'new icon');

  // This is a deterministic failure for the previous direct `cpSync(bundled, stable)` design:
  // the destination has `icons` as a file while the package has it as a directory. A fresh staged
  // tree has no such type collision and replaces the old copy only after the whole copy succeeds.
  await fs.mkdir(stable, { recursive: true });
  await fs.writeFile(path.join(stable, 'manifest.json'), JSON.stringify({ version: '1.0.0' }));
  await fs.writeFile(path.join(stable, 'background.js'), 'old background');
  await fs.writeFile(path.join(stable, 'icons'), 'stale file where a directory belongs');
  const publishedInode = (await fs.stat(stable)).ino;

  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources
  });
  vi.doMock('electron', () => ({
    app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => path.join(base!, 'not-used')
    }
  }));

  const { extensionDir, prepareExtensionUpdate } = await import('../src/main/extension-path.js');
  await fs.writeFile(path.join(bundled, 'build-stamp.txt'), 'bbbbbbbbbbbb\n');
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: true });
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(publishedInode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('new background');
  expect(await fs.readFile(path.join(stable, 'icons', 'icon128.png'), 'utf8')).toBe('new icon');
  await expect(fs.access(`${stable}.new`)).rejects.toBeDefined();
  await expect(fs.access(`${stable}.old`)).rejects.toBeDefined();
});

it('recovers an interrupted promotion from the valid old copy before trusting stale new or package data', async () => {
  base = await makeTempDir('clf-extension-crash-recovery-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = `${stable}.old`;
  const stage = `${stable}.new`;

  // Model a crash after the previous good directory was renamed to `.old`: `stable` has since
  // become a corrupt/incomplete directory, `.old` is the only known-good published copy and
  // `.new` is stale staging. Also damage the package source so recovery cannot rely on a recopy.
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'background.js'), 'package without manifest');
  await fs.mkdir(stable, { recursive: true });
  await fs.writeFile(path.join(stable, 'background.js'), 'corrupt stable');
  const publishedInode = (await fs.stat(stable)).ino;
  await fs.mkdir(backup, { recursive: true });
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify({ version: '1.9.9' }));
  await fs.writeFile(path.join(backup, 'background.js'), 'last known good');
  await sealLegacyFixture(backup);
  await fs.mkdir(stage, { recursive: true });
  await fs.writeFile(path.join(stage, 'manifest.json'), JSON.stringify({ version: '2.0.2' }));
  await fs.writeFile(path.join(stage, 'background.js'), 'uncommitted staging');

  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources
  });
  vi.doMock('electron', () => ({
    app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => path.join(base!, 'not-used')
    }
  }));

  const { extensionDir, prepareExtensionUpdate, setShippedExtensionBuildForTest } = await import('../src/main/extension-path.js');
  // The app had already observed its shipped build before the package was damaged.
  setShippedExtensionBuildForTest('bbbbbbbbbbbb');
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: false });
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(publishedInode);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('last known good');
  expect(JSON.parse(await fs.readFile(path.join(stable, 'manifest.json'), 'utf8'))).toEqual({ version: '1.9.9' });
  await expect(fs.access(backup)).rejects.toBeDefined();
  await expect(fs.access(stage)).rejects.toBeDefined();
});

it('restores an interrupted in-place update even when the mixed published tree still has a manifest', async () => {
  base = await makeTempDir('clf-extension-in-place-recovery-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = `${stable}.old`;
  const stage = `${stable}.new`;

  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '2.0.3' }));
  await fs.writeFile(path.join(bundled, 'background.js'), 'next package');

  await fs.mkdir(stable, { recursive: true });
  await fs.writeFile(path.join(stable, 'manifest.json'), JSON.stringify({ version: '2.0.2' }));
  await fs.writeFile(path.join(stable, 'background.js'), 'partially replaced');
  const publishedInode = (await fs.stat(stable)).ino;

  await fs.mkdir(backup, { recursive: true });
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify({ version: '2.0.2' }));
  await fs.writeFile(path.join(backup, 'background.js'), 'last complete package');
  await sealLegacyFixture(backup);
  await fs.mkdir(stage, { recursive: true });
  await fs.writeFile(path.join(stage, 'manifest.json'), JSON.stringify({ version: '2.0.3' }));
  await fs.writeFile(path.join(stage, 'background.js'), 'next package');
  await fs.writeFile(path.join(stage, '.gemforge-source'), 'complete-stage');

  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    writable: true,
    value: resources
  });
  vi.doMock('electron', () => ({
    app: {
      isPackaged: true,
      getPath: (name: string) => (name === 'userData' ? userData : ''),
      getAppPath: () => path.join(base!, 'not-used')
    }
  }));

  const { extensionDir, prepareExtensionUpdate } = await import('../src/main/extension-path.js');
  await fs.writeFile(path.join(bundled, 'build-stamp.txt'), 'bbbbbbbbbbbb\n');
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: true });
  expect(extensionDir()).toBe(stable);
  expect((await fs.stat(stable)).ino).toBe(publishedInode);
  // Recovery first restores the complete old copy, then this same startup safely applies the
  // complete bundled update. The important invariant is that neither step replaces the root.
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('next package');
  expect(JSON.parse(await fs.readFile(path.join(stable, 'manifest.json'), 'utf8'))).toEqual({ version: '2.0.3' });
  await expect(fs.access(backup)).rejects.toBeDefined();
  await expect(fs.access(stage)).rejects.toBeDefined();
});

it('offers a newer extension build without touching the folder until an idle extension asks', async () => {
  base = await makeTempDir('clf-extension-offer-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), JSON.stringify({ version: '9.9.9' }));
  await fs.writeFile(path.join(bundled, 'build-stamp.txt'), 'bbbbbbbbbbbb\n');
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  vi.doMock('electron', () => ({ app: { isPackaged: true, getPath: (name: string) => (name === 'userData' ? userData : ''), getAppPath: () => base! } }));
  const { extensionUpdateOffer, prepareExtensionUpdate, materializedExtensionBuild } = await import('../src/main/extension-path.js');
  expect(extensionUpdateOffer(null)).toBeNull(); // an unstamped checkout cannot be compared
  expect(extensionUpdateOffer('bbbbbbbbbbbb')).toBeNull();
  expect(extensionUpdateOffer('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb' });
  // Offering must not replace the folder a live service worker still runs from.
  expect(materializedExtensionBuild()).toBeNull();
  expect(prepareExtensionUpdate('bbbbbbbbbbbb')).toBeNull();
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: true });
  expect(materializedExtensionBuild()).toBe('bbbbbbbbbbbb');
});

it('GF-03: looking up a first install has no side effects; an explicit open can bootstrap it once', async () => {
  base = await makeTempDir('gf03-bootstrap-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), '{}');
  await fs.writeFile(path.join(bundled, 'background.js'), 'first');
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  vi.doMock('electron', () => ({ app: { isPackaged: true, getPath: () => userData } }));
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  await expect(fs.stat(userData)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(extensionDir('setup')).toBe(stable);
  await fs.writeFile(path.join(bundled, 'background.js'), 'next');
  expect(extensionDir()).toBe(stable);
  expect(extensionDir('setup')).toBe(stable);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('first');
  expect(await fs.readdir(userData)).toEqual(['extension']);
});

it.each(['.new', '.old', ''])('GF-03: setup never replaces or cleans up a pre-existing incomplete tree (%s)', async suffix => {
  base = await makeTempDir('gf03-interrupted-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const pending = stable + suffix;
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), '{}');
  await fs.mkdir(pending, { recursive: true });
  await fs.writeFile(path.join(pending, 'background.js'), 'pending');
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  vi.doMock('electron', () => ({ app: { isPackaged: true, getPath: () => userData } }));
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  expect(() => extensionDir('setup')).toThrow(/unfinished update/);
  expect(await fs.readdir(userData)).toEqual(['extension' + suffix]);
  expect(await fs.readdir(pending)).toEqual(['background.js']);
  expect(await fs.readFile(path.join(pending, 'background.js'), 'utf8')).toBe('pending');
});

it('GF-03: inspecting or opening the published folder must not run recovery or an update', async () => {
  base = await makeTempDir('gf03-live-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  for (const [dir, contents] of [[bundled, 'next'], [stable, 'live'], [stable + '.old', 'prior'], [stable + '.new', 'staged']] as const) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'manifest.json'), '{}');
    await fs.writeFile(path.join(dir, 'background.js'), contents);
  }
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  vi.doMock('electron', () => ({ app: { isPackaged: true, getPath: () => userData } }));
  const { extensionDir } = await import('../src/main/extension-path.js');
  expect(extensionDir()).toBe(stable);
  expect(extensionDir('setup')).toBe(stable);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('live');
  expect(await fs.readFile(path.join(stable + '.old', 'background.js'), 'utf8')).toBe('prior');
  expect(await fs.readFile(path.join(stable + '.new', 'background.js'), 'utf8')).toBe('staged');
});

// This is the original .gemforge-source format (not version labels or timestamps).
async function sealLegacyFixture(dir: string): Promise<void> {
  const hash = createHash('sha256');
  for (const file of ['background.js', 'manifest.json']) {
    hash.update('f\0' + file + '\0');
    hash.update(await fs.readFile(path.join(dir, file)));
    hash.update('\0');
  }
  await fs.writeFile(path.join(dir, '.gemforge-source'), hash.digest('hex'));
}

async function recoveryCase() {
  base = await makeTempDir('gf07-recovery-');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const userData = path.join(base, 'user-data');
  const stable = path.join(userData, 'extension');
  const backup = stable + '.old', stage = stable + '.new';
  for (const [dir, contents, stamp] of [[bundled, 'next', 'bbbbbbbbbbbb'], [stable, 'live', 'aaaaaaaaaaaa']] as const) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'manifest.json'), '{}');
    await fs.writeFile(path.join(dir, 'background.js'), contents);
    await fs.writeFile(path.join(dir, 'build-stamp.txt'), stamp);
  }
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  vi.doMock('electron', () => ({ app: { isPackaged: true, getPath: () => userData } }));
  return { stable, backup, stage };
}

it.each(['unsealed-old', 'missing-old-script', 'changed-old-script', 'damaged-stage'] as const)(
  'GF-07: keeps the published folder and pending evidence when recovery is ambiguous (%s)', async scenario => {
    const { stable, backup, stage } = await recoveryCase();
    const pending = scenario === 'damaged-stage' ? stage : backup;
    await fs.mkdir(pending);
    await fs.writeFile(path.join(pending, 'manifest.json'), '{}');
    await fs.writeFile(path.join(pending, 'background.js'), 'old');
    if (scenario !== 'unsealed-old') await sealLegacyFixture(pending);
    if (scenario === 'missing-old-script') await fs.unlink(path.join(pending, 'background.js'));
    if (scenario === 'changed-old-script' || scenario === 'damaged-stage')
      await fs.writeFile(path.join(pending, 'background.js'), 'bad');
    const snapshot = async (dir: string) => Promise.all((await fs.readdir(dir)).sort().map(async name =>
      [name, await fs.readFile(path.join(dir, name), 'utf8')]));
    const oldState = await snapshot(pending), liveState = await snapshot(stable);
    const { prepareExtensionUpdate } = await import('../src/main/extension-path.js');
    expect(prepareExtensionUpdate('aaaaaaaaaaaa')).toEqual({ build: 'bbbbbbbbbbbb', ready: false });
    expect(await snapshot(stable)).toEqual(liveState);
    expect(await snapshot(pending)).toEqual(oldState);
  }
);

it('GF-07: a backup-copy fault after the manifest cannot authorize rollback or remove a live script', async () => {
  const { stable, backup } = await recoveryCase();
  const original = await vi.importActual<typeof import('node:fs')>('node:fs');
  let interrupted = false;
  vi.doMock('node:fs', () => ({
    ...original,
    cpSync(from: string, to: string, options: import('node:fs').CopySyncOptions) {
      if (to !== backup) return original.cpSync(from, to, options);
      original.mkdirSync(backup, { recursive: true });
      original.copyFileSync(path.join(stable, 'manifest.json'), path.join(backup, 'manifest.json'));
      interrupted = true;
      throw new Error('simulated write interruption');
    }
  }));
  const { prepareExtensionUpdate } = await import('../src/main/extension-path.js');
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')?.ready).toBe(false);
  expect(interrupted).toBe(true);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('live');
  expect(await fs.readdir(backup)).toEqual(['manifest.json']);
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')?.ready).toBe(false);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('live');
});

it('GF-07: post-copy corruption blocks ready and restores only a verified predecessor in place', async () => {
  const { stable, backup } = await recoveryCase();
  const inode = (await fs.stat(stable)).ino;
  const original = await vi.importActual<typeof import('node:fs')>('node:fs');
  let damaged = false;
  vi.doMock('node:fs', () => ({
    ...original,
    renameSync(from: string, to: string) {
      original.renameSync(from, to);
      if (!damaged && to === path.join(stable, 'background.js')) {
        original.writeFileSync(to, 'incomplete');
        damaged = true;
      }
    }
  }));
  const { prepareExtensionUpdate } = await import('../src/main/extension-path.js');
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')?.ready).toBe(false);
  expect(damaged).toBe(true);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('live');
  expect(await fs.readFile(path.join(stable, 'build-stamp.txt'), 'utf8')).toBe('aaaaaaaaaaaa');
  expect((await fs.stat(stable)).ino).toBe(inode);
  expect(await fs.readFile(path.join(backup, 'background.js'), 'utf8')).toBe('live');
  expect(prepareExtensionUpdate('aaaaaaaaaaaa')?.ready).toBe(true);
  expect(await fs.readFile(path.join(stable, 'background.js'), 'utf8')).toBe('next');
  await expect(fs.stat(backup)).rejects.toMatchObject({ code: 'ENOENT' });
});
