import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Actual configuration object, no build, subprocess or native Electron startup.
type MainRollup = { input: string | { index: string }; external?: string[]; output?: { inlineDynamicImports?: boolean; entryFileNames?: string; chunkFileNames?: string } };
type SelectedConfig = {
  main: { build: { rollupOptions: MainRollup } };
  preload: { define?: Record<string, string>; build: { rollupOptions: { input: Record<string, string> } } };
  renderer: {
    root: string; publicDir?: string | false;
    build: { assetsInlineLimit: number | ((file: string) => boolean | undefined); rollupOptions: { input: Record<string, string>; output?: { entryFileNames?: string } } };
    plugins?: Array<{ name: string; transformIndexHtml?: () => Array<{ attrs: Record<string, string>; injectTo: string }> }>;
  };
};
async function loadConfig(disconnected?: string, connected?: string, discovery?: string, runtime?: string,
  aliases: Readonly<Record<string, string>> = {}): Promise<SelectedConfig> {
  vi.resetModules();
  vi.stubEnv('GF_NATIVE_ISOLATION_BUILD', disconnected);
  vi.stubEnv('GF_TRACK_P_CONNECTED_BUILD', connected);
  vi.stubEnv('GF_TRACK_P_RUNTIME_DISCOVERY_BUILD', discovery);
  vi.stubEnv('GF_TRACK_P_RUNTIME_BUILD', runtime);
  // Model an environment snapshot with explicit spelling, independent of
  // Windows' case-insensitive process.env property lookup.
  const originalEnv = process.env;
  try {
    if (Object.keys(aliases).length) process.env = { ...originalEnv, ...aliases };
    return (await import('../electron.vite.config')).default as unknown as SelectedConfig;
  } finally { process.env = originalEnv; }
}
function expectRestricted(config: SelectedConfig, connected = false, discovery = false): void {
  expect(config.preload.define).toEqual(connected ? undefined : { __GF_NATIVE_ISOLATION_PRELOAD__: 'true' });
  const plugin = config.renderer.plugins?.find(p => p.name === (connected ? 'gf-connected-renderer-csp' : 'gf-isolation-renderer-csp'));
  const tag = plugin?.transformIndexHtml?.()[0];
  expect(tag?.injectTo).toBe('head-prepend');
  expect(tag?.attrs['http-equiv']).toBe('Content-Security-Policy');
  const content = tag?.attrs.content;
  expect(content).toContain("default-src 'none'");
  expect(content).toContain("connect-src 'none'");
  expect(content).toContain("form-action 'none'");
  expect(content).not.toContain('https://images.openai.com');
  expect(config.main.build.rollupOptions.output).toEqual({
    entryFileNames: '[name].js', chunkFileNames: discovery ? 'discovery-adapter.js' : '[name]-[hash].js', inlineDynamicImports: false
  });
  expect(config.main.build.rollupOptions.external).toEqual(discovery ? ['original-fs'] : undefined);
  expect(config.renderer.build.rollupOptions.output).toEqual(discovery ? { entryFileNames: 'assets/discovery.js' } : undefined);
}
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function resolveFromRoot(file: string): string {
  return path.resolve(repository, file);
}
function expectLegacyInlining(config: SelectedConfig): void {
  const limit = config.renderer.build.assetsInlineLimit;
  expect(typeof limit).toBe('function');
  if (typeof limit !== 'function') throw new Error('legacy inline policy missing');
  expect(limit('font.woff2')).toBe(false);
  expect(limit('small.png')).toBeUndefined();
}
function expectLegacyAssets(config: SelectedConfig): void {
  const preload = ['index', 'pet-overlay', 'desktop-ask', 'cos-browser', 'cos-browser-worker', 'cos-browser-sign-in'];
  const renderer = ['index', 'pet-overlay', 'update-progress', 'desktop-ask', 'cos-browser', 'cos-browser-sign-in'];
  expect(config.preload.build.rollupOptions.input).toEqual(Object.fromEntries(preload.map(name => [name, resolveFromRoot('src/preload/' + name + '.ts')])));
  expect(config.renderer.root).toBe(resolveFromRoot('src/renderer'));
  expect(config.renderer.build.rollupOptions.input).toEqual(Object.fromEntries(renderer.map(name => [name, resolveFromRoot('src/renderer/' + name + '.html')])));
  expect(config.renderer.publicDir).toBeUndefined();
  expect(config.renderer.plugins?.some(p => p.name === 'gf-connected-renderer-csp') ?? false).toBe(false);
  expectLegacyInlining(config);
}

const mocked = vi.hoisted(() => ({
  app: { isPackaged: true, exit: vi.fn() },
  admit: vi.fn(),
  assertContext: vi.fn(),
  refusal: vi.fn()
}));
vi.mock('electron', () => ({ app: mocked.app }));
vi.mock('../src/main/track-p-connected-admission.js', () => ({
  admitTrackPConnected: mocked.admit,
  assertTrackPConnectedContext: mocked.assertContext,
  trackPConnectedRefusal: mocked.refusal
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Track P build selection (configuration only)', () => {
  it('leaves normal entry, preload, renderer and rollup behavior unchanged', async () => {
    const config = await loadConfig();
    const input = config.main.build.rollupOptions.input;
    expect(typeof input).toBe('string');
    expect(path.normalize(input as string).endsWith(path.join('src', 'main', 'index.ts'))).toBe(true);
    expect(config.main.build.rollupOptions.output).toBeUndefined();
    expect(config.preload.define).toBeUndefined();
    expect(config.renderer.plugins?.some(p => p.name === 'gf-isolation-renderer-csp') ?? false).toBe(false);
    expectLegacyAssets(config);
  });

  it('leaves P0 entry and restricted renderer/preload unchanged', async () => {
    const config = await loadConfig('1');
    const input = config.main.build.rollupOptions.input as { index: string };
    expect(input.index.endsWith(path.join('src', 'main', 'native-isolation-entry.ts'))).toBe(true);
    expectRestricted(config);
    expectLegacyAssets(config);
    expect(config.renderer.plugins?.[0]?.transformIndexHtml?.()[0]?.attrs.content).toBe(
      "default-src 'none'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; font-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'"
    );
  });

  it('selects only the distinct Track P main, preload and renderer entry', async () => {
    const config = await loadConfig(undefined, '1');
    const input = config.main.build.rollupOptions.input as { index: string };
    expect(input.index.endsWith(path.join('src', 'main', 'track-p-connected-entry.ts'))).toBe(true);
    expectRestricted(config, true);
    expect(config.preload.build.rollupOptions.input).toEqual({ index: resolveFromRoot('src/preload/track-p-connected.ts') });
    expect(config.renderer.root).toBe(resolveFromRoot('src/renderer/track-p-connected'));
    expect(config.renderer.build.rollupOptions.input).toEqual({ index: resolveFromRoot('src/renderer/track-p-connected/index.html') });
    expect(config.renderer.publicDir).toBe(false);
    expect(config.renderer.plugins?.map(p => p.name)).toEqual(['gf-connected-renderer-csp']);
    expectLegacyInlining(config);
    expect(config.renderer.plugins?.[0]?.transformIndexHtml?.()[0]?.attrs.content).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'; " +
      "frame-src 'none'; worker-src 'none'; object-src 'none'"
    );
  });

  it.each([['1', '1'], ['0', undefined], ['', undefined], [undefined, '0'],
    [undefined, 'true'], [undefined, ''], ['bad', '1'], ['1', 'bad']])(
    'refuses conflicting/invalid selection disconnected=%s connected=%s', async (a, b) => {
      await expect(loadConfig(a, b)).rejects.toThrow(/selection/i);
    }
  );

  it('selects only the D5c Discovery entry, inert preload and fixed proposed output names', async () => {
    const config = await loadConfig(undefined, undefined, '1');
    expect(config.main.build.rollupOptions.input).toEqual({ index: resolveFromRoot('src/main/track-p-connected-discovery-entry.ts') });
    expectRestricted(config, true, true);
    expect(config.preload.build.rollupOptions.input).toEqual({ index: resolveFromRoot('src/preload/track-p-connected-discovery.ts') });
    expect(config.renderer.root).toBe(resolveFromRoot('src/renderer/track-p-connected'));
    expect(config.renderer.build.rollupOptions.input).toEqual({ index: resolveFromRoot('src/renderer/track-p-connected/index.html') });
    expect(config.renderer.publicDir).toBe(false);
    expect(config.renderer.build.assetsInlineLimit).toBe(0);
    expect(config.renderer.plugins?.map(p => p.name)).toEqual(['gf-connected-renderer-csp']);
    expect(config.renderer.plugins?.[0]?.transformIndexHtml?.()[0]?.attrs.content).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'; " +
      "frame-src 'none'; worker-src 'none'; object-src 'none'"
    );
  });

  it.each(['', '0', 'true', ' 1', '1 ', '01'])('rejects invalid discovery selection %j', async value => {
    await expect(loadConfig(undefined, undefined, value)).rejects.toThrow(/selection/i);
  });
  it.each(['', '0', '1', 'true'])('rejects unopened runtime selection %j, not normal fallback', async value => {
    await expect(loadConfig(undefined, undefined, undefined, value)).rejects.toThrow(/selection/i);
  });
  it.each([['1', undefined, '1', undefined], [undefined, '1', '1', undefined],
    ['1', '1', '1', undefined], [undefined, undefined, '1', '1'],
    ['1', undefined, undefined, '1'], [undefined, '1', undefined, '1']])(
    'refuses discovery/runtime conflicts disconnected=%s connected=%s discovery=%s runtime=%s', async (a, b, c, d) => {
      await expect(loadConfig(a, b, c, d)).rejects.toThrow(/selection/i);
    });
  const aliasCases: Array<[string | undefined, Record<string, string>]> = [
    [undefined, { gf_track_p_runtime_discovery_build: '1' }],
    [undefined, { Gf_Track_P_Runtime_Discovery_Build: '' }],
    ['1', { gf_track_p_runtime_discovery_build: '1' }],
    [undefined, { gf_track_p_runtime_build: '1' }],
    ['1', { Gf_Track_P_Runtime_Build: '' }],
    ['1', { gf_native_isolation_build: '1' }],
    ['1', { gf_track_p_connected_build: '' }]
  ];
  it.each(aliasCases)('rejects future selector aliases and old conflicts discovery=%s aliases=%j', async (discovery, aliases) => {
    await expect(loadConfig(undefined, undefined, discovery, undefined, aliases)).rejects.toThrow(/selection/i);
  });

  it('keeps the entry graph closed to normal runtime and all but the single literal Discovery adapter import', () => {
    // TypeScript 7's native compiler package exposes only version metadata at
    // runtime; the existing Babel parser dependency parses the actual TS graph.
    const { parse } = createRequire(import.meta.url)('@babel/parser') as typeof import('@babel/parser');
    const graph = [
      ['main/track-p-connected-entry.ts', ['./track-p-connected-admission.js', 'electron']],
      ['main/track-p-connected-discovery-entry.ts', ['./track-p-connected-discovery-native-admission.js', 'electron']],
      ['main/track-p-connected-discovery-admission.ts', ['./track-p-connected-native-manifest.js', 'node:crypto', 'node:util']],
      ['main/track-p-connected-discovery-local.ts', ['./track-p-connected-discovery-admission.js', './track-p-connected-discovery-disk.js', './track-p-connected-native-manifest.js', 'node:fs', 'node:os', 'node:path', 'node:util']],
      ['main/track-p-connected-discovery-disk.ts', ['./track-p-connected-discovery-admission.js', './track-p-connected-native-manifest.js', './track-p-connected-native-layout.js', 'node:crypto', 'node:fs', 'node:path']],
      ['main/track-p-connected-discovery-native-admission.ts', ['./track-p-connected-discovery-admission.js', './track-p-connected-discovery-disk.js', './track-p-connected-discovery-receipts.js', './track-p-connected-native-manifest.js', './track-p-connected-native-receipts.js', 'electron', 'node:crypto', 'node:path', 'node:process', 'original-fs']],
      ['main/track-p-connected-discovery-receipts.ts', ['./track-p-connected-discovery-admission.js', './track-p-connected-native-receipts.js', 'node:util']],
      ['main/track-p-connected-admission.ts', ['./native-isolation.js', './track-p-connected-policy.js', './track-p-connected-preferences.js', './track-p-connected-commit-authority.js', './track-p-connected-native-manifest.js', './track-p-connected-native-layout.js', 'node:crypto', 'node:fs', 'node:module', 'node:path', 'node:util']],
      ['main/track-p-connected-policy.ts', []],
      ['main/track-p-connected-preferences.ts', ['./track-p-connected-policy.js']],
      ['main/native-isolation.ts', ['node:crypto', 'node:fs', 'node:module', 'node:path']],
      ['main/track-p-connected-runtime.ts', ['./track-p-connected-admission.js', './track-p-connected-ipc.js', './track-p-connected-state.js', './track-p-connected-commit-authority.js', './track-p-connected-window-policy.js', './track-p-connected-window-lifecycle.js', 'node:crypto', 'node:util', 'node:url']],
      ['main/track-p-connected-state.ts', ['./track-p-connected-admission.js']],
      ['main/track-p-connected-ipc.ts', ['./track-p-connected-state.js', './track-p-connected-admission.js', './track-p-connected-commit-authority.js', './track-p-connected-window-policy.js', './track-p-connected-window-lifecycle.js', '../shared/track-p-connected-ui.js', 'node:path', 'node:url', 'node:util']],
      ['main/track-p-connected-commit-authority.ts', []],
      ['main/track-p-connected-window-policy.ts', []],
      ['main/track-p-connected-window-lifecycle.ts', ['./track-p-connected-commit-authority.js', './track-p-connected-window-policy.js', 'node:crypto']],
      ['main/track-p-connected-native-manifest.ts', ['./track-p-connected-policy.js', './track-p-connected-native-layout.js', 'node:util']],
      ['main/track-p-connected-native-layout.ts', ['node:crypto', 'node:util']],
      ['main/track-p-connected-native-receipts.ts', ['./track-p-connected-policy.js', './track-p-connected-native-layout.js', './track-p-connected-native-manifest.js', 'node:crypto', 'node:fs', 'node:path', 'node:util']],
      ['main/track-p-connected-electron.ts', ['./track-p-connected-admission.js', './track-p-connected-discovery-receipts.js', './track-p-connected-discovery-window.js', './track-p-connected-electron-fences.js', './track-p-connected-ipc.js', './track-p-connected-native-manifest.js', './track-p-connected-native-receipts.js', './track-p-connected-runtime.js', './track-p-connected-window-lifecycle.js', './track-p-connected-window-policy.js', 'electron', 'node:crypto', 'node:util']],
      ['main/track-p-connected-electron-fences.ts', ['./track-p-connected-native-manifest.js', './track-p-connected-native-receipts.js', './track-p-connected-window-policy.js', 'electron', 'node:url', 'node:util']],
      ['main/track-p-connected-discovery-window.ts', ['./track-p-connected-electron-fences.js', './track-p-connected-native-receipts.js', './track-p-connected-window-policy.js', 'electron', 'node:util']],
      ['main/track-p-connected-discovery-native-adapter.ts', ['./track-p-connected-discovery-native-admission.js', './track-p-connected-discovery-window.js', 'electron', 'node:path']],
      ['shared/track-p-connected-ui.ts', ['../main/track-p-connected-state.js', '../main/track-p-connected-preferences.js']],
      ['preload/track-p-connected.ts', ['../shared/track-p-connected-ui.js', 'electron']],
      ['preload/track-p-connected-discovery.ts', []],
      ['renderer/track-p-connected/main.ts', ['../../shared/track-p-connected-ui.js']]
    ] as const;
    // Closed source graph, not emitted/provenance evidence. Check even type
    // imports conservatively when computing the reachable Discovery modules.
    const pureContracts = new Set(['main/track-p-connected-native-manifest.ts', 'main/track-p-connected-native-layout.ts',
      'main/track-p-connected-discovery-admission.ts']);
    const ambientEffects = new Set(['process', 'globalThis', 'global', 'eval', 'Function', 'fetch', 'WebSocket', 'XMLHttpRequest', 'require']);
    const discoveryEntry = 'main/track-p-connected-discovery-entry.ts';
    const deferredAdapter = './track-p-connected-discovery-native-adapter.js';
    const discoveryClosure = new Set([
      discoveryEntry, 'main/track-p-connected-discovery-native-adapter.ts', 'main/track-p-connected-discovery-native-admission.ts',
      'main/track-p-connected-discovery-admission.ts', 'main/track-p-connected-discovery-disk.ts', 'main/track-p-connected-discovery-receipts.ts',
      'main/track-p-connected-discovery-window.ts', 'main/track-p-connected-electron-fences.ts', 'main/track-p-connected-native-manifest.ts',
      'main/track-p-connected-native-layout.ts', 'main/track-p-connected-native-receipts.ts',
      'main/track-p-connected-window-policy.ts', 'main/track-p-connected-policy.ts'
    ]);
    const discoveryExternals = new Set(['electron', 'original-fs', 'node:process', 'node:fs', 'node:crypto', 'node:path', 'node:url', 'node:util']);
    const reachableEdges = new Map<string, string[]>();
    let deferredCount = 0;
    for (const [file, expected] of graph) {
      const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
      const parsed = parse(source, { sourceType: 'module', plugins: ['typescript'] });
      const imports: string[] = [];
      const dynamic: string[] = [];
      function verifyDeferred(specifier: unknown): void {
        const s = specifier as { type?: string; value?: string };
        expect(file).toBe(discoveryEntry);
        expect(s?.type).toBe('StringLiteral');
        expect(s?.value).toBe(deferredAdapter);
        dynamic.push(deferredAdapter);
        deferredCount++;
      }
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          value.forEach(visit);
          return;
        }
        if (!value || typeof value !== 'object') return;
        const node = value as Record<string, unknown>;
        if (pureContracts.has(file) && node.type === 'Identifier' && typeof node.name === 'string') {
          expect(ambientEffects.has(node.name), file + ': ' + node.name).toBe(false);
        }
        if (discoveryClosure.has(file) && node.type === 'Identifier') {
          expect(['createRequire', 'require', 'eval', 'Function', 'ipcMain', 'startTrackPConnectedBootFixture'].includes(String(node.name)), file + ': ' + node.name).toBe(false);
        }
        if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
          const specifier = node.source as Record<string, unknown> | null | undefined;
          if (specifier) {
            expect(specifier.type).toBe('StringLiteral');
            expect(typeof specifier.value).toBe('string');
            imports.push(specifier.value as string);
            if (file === 'shared/track-p-connected-ui.ts') expect(node.importKind ?? node.exportKind).toBe('type');
            if (['main/track-p-connected-electron.ts', 'main/track-p-connected-electron-fences.ts', 'main/track-p-connected-discovery-window.ts'].includes(file) && specifier.value === 'electron')
              expect(node.importKind ?? node.exportKind).toBe('type');
            if (file === 'main/track-p-connected-entry.ts' && specifier.value === './track-p-connected-admission.js') {
              // Keep the existing entry on the original strict admission
              // API; the new fixture-only exports must not be imported here.
              const bindings = node.specifiers as Array<{ type: string; imported?: { name?: string }; local?: { name?: string } }>;
              expect(bindings.map(b => [b.type, b.imported?.name, b.local?.name])).toEqual(
                ['admitTrackPConnected', 'assertTrackPConnectedContext', 'trackPConnectedRefusal'].map(name => ['ImportSpecifier', name, name]));
            }
          }
        }
        expect(node.type).not.toBe('TSImportEqualsDeclaration');
        if (node.type === 'ImportExpression') {
          expect(node.options ?? null).toBeNull();
          verifyDeferred(node.source);
        }
        if (node.type === 'CallExpression') {
          const callee = node.callee as Record<string, unknown>;
          if (callee.type === 'Import') {
            const args = node.arguments as unknown[];
            expect(args).toHaveLength(1);
            verifyDeferred(args[0]);
          }
          expect(callee.type === 'Identifier' && callee.name === 'require').toBe(false);
        }
        Object.values(node).forEach(visit);
      };
      visit(parsed);
      expect(imports.sort(), file).toEqual([...expected].sort());
      reachableEdges.set(file, [...imports, ...dynamic]);
    }
    expect(deferredCount).toBe(1);
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      expect(discoveryClosure.has(file), file).toBe(true);
      seen.add(file);
      const edges = reachableEdges.get(file);
      expect(edges).toBeDefined();
      for (const edge of edges!) {
        if (edge.startsWith('.')) walk(path.posix.normalize(path.posix.join(path.posix.dirname(file), edge)).replace(/\.js$/, '.ts'));
        else expect(discoveryExternals.has(edge), edge).toBe(true);
      }
    };
    walk(discoveryEntry);
    expect([...seen].sort()).toEqual([...discoveryClosure].sort());
  });
});

describe('Track P entry (mocked Electron)', () => {
  it('exits a secondary without a runtime error or fallback', async () => {
    mocked.admit.mockReturnValueOnce({ kind: 'secondary' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../src/main/track-p-connected-entry.js');
    expect(mocked.admit).toHaveBeenCalledTimes(1);
    expect(mocked.app.exit.mock.calls).toEqual([[0]]);
    expect(mocked.assertContext).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('refuses a valid primary because connected runtime is not approved', async () => {
    const run = Object.freeze({});
    mocked.admit.mockReturnValueOnce({ kind: 'primary', run });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../src/main/track-p-connected-entry.js');
    expect(mocked.admit).toHaveBeenCalledTimes(1);
    expect(mocked.assertContext).toHaveBeenCalledExactlyOnceWith(run);
    expect(mocked.app.exit.mock.calls).toEqual([[1]]);
    expect(error.mock.calls).toEqual([['TRACK_P_CONNECTED_REFUSED:RUNTIME_NOT_APPROVED']]);
  });

  it('refuses an untrusted primary without activating any runtime', async () => {
    const run = Object.freeze({});
    const failure = new Error('private fixture context');
    mocked.admit.mockReturnValueOnce({ kind: 'primary', run });
    mocked.assertContext.mockImplementationOnce(() => { throw failure; });
    mocked.refusal.mockReturnValueOnce('TRACK_P_CONNECTED_REFUSED:CONTEXT');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../src/main/track-p-connected-entry.js');
    expect(mocked.assertContext).toHaveBeenCalledExactlyOnceWith(run);
    expect(mocked.refusal).toHaveBeenCalledWith(failure);
    expect(error.mock.calls).toEqual([['TRACK_P_CONNECTED_REFUSED:CONTEXT']]);
    expect(mocked.app.exit.mock.calls).toEqual([[1]]);
  });

  it('does not emit arbitrary thrown error text or attempt a normal fallback', async () => {
    const failure = new Error('private fixture detail');
    mocked.admit.mockImplementationOnce(() => { throw failure; });
    mocked.refusal.mockReturnValueOnce('TRACK_P_CONNECTED_REFUSED:ADMISSION');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../src/main/track-p-connected-entry.js');
    expect(mocked.refusal).toHaveBeenCalledWith(failure);
    expect(error.mock.calls).toEqual([['TRACK_P_CONNECTED_REFUSED:ADMISSION']]);
    expect(mocked.app.exit.mock.calls).toEqual([[1]]);
  });
});
