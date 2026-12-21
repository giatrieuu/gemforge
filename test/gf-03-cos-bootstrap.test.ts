import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const root = vi.hoisted(() => ({ userData: '', partition: vi.fn() }));
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => root.userData, once: vi.fn(), userAgentFallback: 'Chromium' },
  session: { fromPartition: root.partition },
  BaseWindow: class {}, BrowserWindow: class {}, WebContentsView: class {},
  nativeTheme: { shouldUseDarkColors: false }, nativeImage: {}, shell: {}
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ ui: { chatBrowser: 'cos' } }) }));
vi.mock('../src/main/browser.js', () => ({
  installedSignInBrowsers: () => [], openBrowserSignIn: vi.fn(), EXTERNAL_BROWSER_LABELS: {}
}));

const original = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
let base = '';
afterEach(async () => {
  root.partition.mockReset();
  if (original) Object.defineProperty(process, 'resourcesPath', original);
  else Reflect.deleteProperty(process, 'resourcesPath');
  if (base) await removeTempDir(base);
  base = '';
});

it.each(['pristine', '.old', '.new'])('GF-03: built-in browser boot with a missing companion (%s)', async scenario => {
  base = await makeTempDir('gf03-cos-');
  root.userData = path.join(base, 'user-data');
  const resources = path.join(base, 'resources');
  const bundled = path.join(resources, 'extension');
  const stable = path.join(root.userData, 'extension');
  Object.defineProperty(process, 'resourcesPath', { configurable: true, writable: true, value: resources });
  await fs.mkdir(bundled, { recursive: true });
  await fs.writeFile(path.join(bundled, 'manifest.json'), '{}');
  await fs.writeFile(path.join(bundled, 'background.js'), 'packaged');
  if (scenario !== 'pristine') {
    await fs.mkdir(stable + scenario, { recursive: true });
    await fs.writeFile(path.join(stable + scenario, 'manifest.json'), 'pending');
  }
  const loadExtension = vi.fn(async (dir: string) => {
    expect(dir).toBe(stable);
    expect(await fs.readFile(path.join(dir, 'background.js'), 'utf8')).toBe('packaged');
    throw new Error('fixture reached verified loader boundary');
  });
  root.partition.mockReturnValue({
    setUserAgent: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
    registerPreloadScript: vi.fn(), cookies: { on: vi.fn() }, serviceWorkers: { on: vi.fn() },
    extensions: { loadExtension }
  });
  const { CosBrowser } = await import('../src/main/cos-browser/host.js');
  const host = new CosBrowser({ preloadDir: base, rendererDir: base, rendererUrl: () => null });
  expect((host as unknown as { appMark(): string | null }).appMark()).toBeNull();
  await expect(fs.stat(stable)).rejects.toMatchObject({ code: 'ENOENT' });
  if (scenario === 'pristine') {
    await expect(host.start()).rejects.toThrow('fixture reached verified loader boundary');
    expect(loadExtension).toHaveBeenCalledExactlyOnceWith(stable);
  } else {
    await expect(host.start()).rejects.toThrow(/unfinished update/);
    expect(root.partition).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(stable + scenario, 'manifest.json'), 'utf8')).toBe('pending');
    await expect(fs.stat(stable)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});
