import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { resolve } from 'node:path';
import { RENDERER_CONTENT_SECURITY_POLICY } from './src/main/renderer-csp.js';

/** Fonts and WebP screenshots always ship as files; other small assets keep Vite's default inlining. */
export const rendererAssetsInlineLimit = (file: string): boolean | undefined => /\.(?:woff2?|ttf|otf|eot|webp)$/i.test(file) ? false : undefined;

const nixNodeModules = process.env.npmDeps ? resolve(process.env.npmDeps, 'node_modules') : null;
// Acceptance artifacts have separate build-selected, fail-closed entries.
// Ordinary builds keep their original entry; no runtime flag selects a lane.
const isolationBuild = process.env.GF_NATIVE_ISOLATION_BUILD === '1';
if (process.env.GF_NATIVE_ISOLATION_BUILD !== undefined && !isolationBuild) {
  throw new Error('Invalid GF_NATIVE_ISOLATION_BUILD selection');
}
const connectedBuild = process.env.GF_TRACK_P_CONNECTED_BUILD === '1';
if (process.env.GF_TRACK_P_CONNECTED_BUILD !== undefined && !connectedBuild) {
  throw new Error('Invalid GF_TRACK_P_CONNECTED_BUILD selection');
}
// Discovery has a distinct source entry and deferred adapter. The runtime
// selector is reserved, not a route back to an ordinary build.
const discoveryKey = 'GF_TRACK_P_RUNTIME_DISCOVERY_BUILD';
const runtimeKey = 'GF_TRACK_P_RUNTIME_BUILD';
let discoveryBuild = false;
for (const key of Object.keys(process.env)) {
  const canonical = key.toUpperCase();
  if (canonical !== discoveryKey && canonical !== runtimeKey) continue;
  const value = process.env[key];
  if (value === undefined) continue;
  if (canonical === runtimeKey) throw new Error('Unavailable GF_TRACK_P_RUNTIME_BUILD selection');
  if (key !== discoveryKey || value !== '1') throw new Error('Invalid GF_TRACK_P_RUNTIME_DISCOVERY_BUILD selection');
  discoveryBuild = true;
}
if (discoveryBuild && Object.keys(process.env).some(key =>
  (key.toUpperCase() === 'GF_NATIVE_ISOLATION_BUILD' || key.toUpperCase() === 'GF_TRACK_P_CONNECTED_BUILD') &&
  process.env[key] !== undefined)) throw new Error('Conflicting acceptance build selections');
if (isolationBuild && connectedBuild) throw new Error('Conflicting acceptance build selections');
const trackPBuild = connectedBuild || discoveryBuild;
const acceptanceBuild = isolationBuild || trackPBuild;

export default defineConfig({
  main: {
    // Keep node_modules external so the MCP SDK ships as real files in the asar
    // rather than being inlined by the bundler.
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: acceptanceBuild
        ? { input: { index: resolve(__dirname, discoveryBuild ? 'src/main/track-p-connected-discovery-entry.ts' : connectedBuild ? 'src/main/track-p-connected-entry.ts' : 'src/main/native-isolation-entry.ts') },
            ...(discoveryBuild ? { external: ['original-fs'] } : {}),
            output: { entryFileNames: '[name].js', chunkFileNames: discoveryBuild ? 'discovery-adapter.js' : '[name]-[hash].js', inlineDynamicImports: false } }
        : { input: resolve(__dirname, 'src/main/index.ts') }
    }
  },
  preload: {
    ...(isolationBuild ? { define: { __GF_NATIVE_ISOLATION_PRELOAD__: 'true' } } : {}),
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: trackPBuild ? { index: resolve(__dirname, discoveryBuild ? 'src/preload/track-p-connected-discovery.ts' : 'src/preload/track-p-connected.ts') } : {
          index: resolve(__dirname, 'src/preload/index.ts'),
          'pet-overlay': resolve(__dirname, 'src/preload/pet-overlay.ts'),
          'desktop-ask': resolve(__dirname, 'src/preload/desktop-ask.ts'),
          'cos-browser': resolve(__dirname, 'src/preload/cos-browser.ts'),
          'cos-browser-worker': resolve(__dirname, 'src/preload/cos-browser-worker.ts'),
          'cos-browser-sign-in': resolve(__dirname, 'src/preload/cos-browser-sign-in.ts')
        }
      }
    }
  },
  renderer: {
    // file:// may not carry response headers. Embed the same restrictive
    // policy in the isolation HTML before scripts are loaded.
    ...(trackPBuild ? { publicDir: false, plugins: [{
      name: 'gf-connected-renderer-csp',
      transformIndexHtml: () => [{
        tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy',
          content: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
            "img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'; " +
            "frame-src 'none'; worker-src 'none'; object-src 'none'" },
        injectTo: 'head-prepend' as const
      }]
    }] } : isolationBuild ? { plugins: [{
      name: 'gf-isolation-renderer-csp',
      transformIndexHtml: () => [{
        tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy',
          content: RENDERER_CONTENT_SECURITY_POLICY.replace(' https://images.openai.com', '')
            .replace("connect-src 'self'", "connect-src 'none'").replace("; frame-ancestors 'none'", '') },
        injectTo: 'head-prepend' as const
      }]
    }] } : {}),
    root: resolve(__dirname, trackPBuild ? 'src/renderer/track-p-connected' : 'src/renderer'),
    ...(discoveryBuild ? {} : { json: { namedExports: false, stringify: true }, esbuild: { charset: 'utf8' as const } }),
    // nixpkgs' development hook links dependencies from its immutable node_modules
    // derivation. Vite resolves those symlinks before its filesystem check, so allow
    // that exact derivation when `nix develop` exports it as npmDeps.
    server: nixNodeModules
      ? {
          fs: {
            allow: [resolve(__dirname), nixNodeModules]
          }
        }
      : undefined,
    build: {
      ...(discoveryBuild ? {} : { minify: 'esbuild' as const, cssMinify: true }),
      // The window's policy allows fonts from the app only (font-src 'self'). Vite inlines small
      // assets as data: URLs, which that policy blocks, so a few KaTeX fonts never loaded.
      assetsInlineLimit: discoveryBuild ? 0 : rendererAssetsInlineLimit,
      rollupOptions: {
        // Source recipe only: the offline verifier must independently prove
        // the exact emitted file set before any candidate can be launched.
        ...(discoveryBuild ? { output: { entryFileNames: 'assets/discovery.js' } } : {}),
        input: trackPBuild ? { index: resolve(__dirname, 'src/renderer/track-p-connected/index.html') } : {
          index: resolve(__dirname, 'src/renderer/index.html'),
          'pet-overlay': resolve(__dirname, 'src/renderer/pet-overlay.html'),
          'update-progress': resolve(__dirname, 'src/renderer/update-progress.html'),
          'desktop-ask': resolve(__dirname, 'src/renderer/desktop-ask.html'),
          'cos-browser': resolve(__dirname, 'src/renderer/cos-browser.html'),
          'cos-browser-sign-in': resolve(__dirname, 'src/renderer/cos-browser-sign-in.html')
        }
      }
    }
  }
});
