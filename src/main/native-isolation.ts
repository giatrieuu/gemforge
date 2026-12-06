/**
 * Disconnected acceptance lane, NOT an OS sandbox. This module does not import
 * normal main/bridge/provider code. The external containment gate must precede
 * even Electron's native entrypoint; a marker is not an OS credential.
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

// Electron's patched fs treats ASAR as a virtual folder. Validate actual
// physical archive/extension/run paths using the same OS filesystem semantics
// as the existing path sandbox, never the virtual ASAR filesystem.
const fs: typeof nodeFs = process.versions.electron
  ? createRequire(path.join(process.cwd(), '__gf_isolation__.cjs'))('original-fs') as typeof nodeFs
  : nodeFs;

export const ISOLATION_BUILD = 'GF_NATIVE_ISOLATION_DISCONNECTED_V1';
export const ISOLATION_REFUSAL = 'NATIVE_ISOLATION_REFUSED';
const REFUSAL_STAGES = [
  'BUILD', 'ADMISSION', 'PLATFORM', 'ENVIRONMENT', 'ARGUMENTS', 'DEPLOYMENT',
  'RUN_ROOT', 'MARKER', 'LAYOUT', 'CLAIM', 'CLAIM_READY', 'CLAIM_PATHS',
  'CLAIM_LOCKFILE', 'CLAIM_LOCK', 'TREE', 'ENTRY_ENVIRONMENT', 'ENTRY_CWD',
  'ENTRY_SWITCHES', 'RUNTIME_IMPORT', 'RUNTIME_READY', 'RUNTIME_PATHS',
  'RUNTIME_CONFIG', 'RUNTIME_PROJECT', 'RUNTIME_EXTENSION', 'RUNTIME_SESSION',
  'RUNTIME_DIAGNOSTIC', 'RUNTIME_IPC', 'RUNTIME_WINDOW', 'RUNTIME_RENDERER',
  'RUNTIME_RECEIPT', 'RUNTIME_SHUTDOWN'
] as const;
export type IsolationRefusalStage = typeof REFUSAL_STAGES[number];
class IsolationStageError extends Error {
  constructor(readonly stage: IsolationRefusalStage) { super(ISOLATION_REFUSAL); }
}
export function isolationStageError(stage: IsolationRefusalStage): Error {
  return new IsolationStageError(stage);
}
// Never serialize an OS error, supplied path, argv, env value, cause or stack.
export function isolationRefusalMessage(error: unknown, fallback: IsolationRefusalStage): string {
  const stage = error instanceof IsolationStageError && REFUSAL_STAGES.includes(error.stage)
    ? error.stage : REFUSAL_STAGES.includes(fallback) ? fallback : 'ADMISSION';
  return ISOLATION_REFUSAL + ':' + stage;
}
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REJECT_ENV = [
  'COS_GEMINI_STAGING', 'COS_GEMINI_STAGING_DATA', 'CLF_BRIDGE_PORTS',
  'ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ASAR',
  'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_EXTRA_LAUNCH_ARGS',
  'ELECTRON_DISABLE_SECURITY_WARNINGS', 'ELECTRON_ENABLE_LOGGING',
  'ELECTRON_LOG_FILE', 'ELECTRON_ENABLE_STACK_DUMPING'
] as const;

function refuse(): never { throw new Error(ISOLATION_REFUSAL); }
function identity(p: string): string {
  const normalized = path.resolve(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
function same(a: string, b: string): boolean { return identity(a) === identity(b); }
export function isolationLocalPath(p: string): string {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.length > 4096 ||
      /[\x00-\x1f]/.test(p) || p.split(/[\\/]/).some(part => part === '.' || part === '..' || /[. ]$/.test(part))) refuse();
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(p) || p.slice(2).includes(':') ||
      p.slice(3).split(/[\\/]/).some(part => !part || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))) refuse();
  return path.resolve(p);
}

/** Node detects symlinks/junctions and native realpath aliases; the external OS
 * gate must additionally reject other NTFS reparse tags and concurrent tampering. */
export function assertIsolationPlain(p: string, kind: 'directory' | 'file'): nodeFs.Stats {
  const absolute = isolationLocalPath(p);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  const parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (let i = 0; i <= parts.length; i++) {
    if (i > 0) current = path.join(current, parts[i - 1]!);
    const st = fs.lstatSync(current);
    if (st.isSymbolicLink() || !same(fs.realpathSync.native(current), current) ||
        (i < parts.length || kind === 'directory' ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) refuse();
    if (i === parts.length) return st;
  }
  return refuse();
}
function assertTree(root: string): void {
  let count = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 32) refuse();
    assertIsolationPlain(dir, 'directory');
    for (const name of fs.readdirSync(dir)) {
      if (++count > 50000) refuse();
      const child = path.join(dir, name);
      const st = fs.lstatSync(child);
      if (st.isDirectory()) walk(child, depth + 1);
      else assertIsolationPlain(child, 'file');
    }
  };
  walk(root, 0);
}
function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('|') === [...keys].sort().join('|');
}
export interface IsolationRun {
  readonly id: string;
  readonly root: string;
  readonly createdAt: number;
  readonly userData: string;
  readonly sessionData: string;
  readonly logs: string;
  readonly crashDumps: string;
  readonly temp: string;
  readonly project: string;
  readonly evidence: string;
  readonly resources: string;
  readonly executable: string;
  readonly rootDevice: number;
  readonly rootInode: number;
}
const layout = (root: string) => ({
  userData: path.join(root, 'runtime', 'userData'),
  sessionData: path.join(root, 'runtime', 'sessionData'),
  logs: path.join(root, 'runtime', 'logs'),
  crashDumps: path.join(root, 'runtime', 'crashDumps'),
  temp: path.join(root, 'runtime', 'temp'),
  project: path.join(root, 'synthetic-project'),
  evidence: path.join(root, 'evidence')
});
/** Derive the allowed parent from the verified deployment layout, not argv or
 * Windows Known Folders. The external launch receipt binds the actual EXE hash. */
export function isolationParent(resources: string, executable: string): string {
  resources = isolationLocalPath(resources);
  executable = isolationLocalPath(executable);
  const unpacked = path.dirname(resources);
  const candidate = path.dirname(unpacked);
  const base = path.dirname(candidate);
  if (path.basename(resources) !== 'resources' ||
      path.basename(unpacked) !== 'win-unpacked' ||
      path.basename(candidate) !== 'candidate-isolation-v2' ||
      path.basename(base) !== 'gf-g2-20261130' ||
      path.basename(path.dirname(base)) !== 'outputs' ||
      !same(executable, path.join(unpacked, 'GemForge.exe'))) refuse();
  assertIsolationPlain(resources, 'directory');
  assertIsolationPlain(executable, 'file');
  assertIsolationPlain(path.join(resources, 'app.asar'), 'file');
  const parent = path.join(base, 'native-isolation-runs-v2');
  assertIsolationPlain(parent, 'directory');
  return parent;
}
export function readIsolationRun(input: {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  resources: string;
  executable: string;
  packaged: boolean;
  platform: NodeJS.Platform;
}): IsolationRun {
  let stage: IsolationRefusalStage = 'PLATFORM';
  try {
    if (!input.packaged || input.platform !== 'win32') refuse();
    stage = 'ENVIRONMENT';
    if (REJECT_ENV.some(key => Object.keys(input.env).some(k => k.toUpperCase() === key && input.env[k] !== undefined && input.env[k] !== ''))) refuse();
    stage = 'ARGUMENTS';
    if (input.argv.length !== 3 || input.argv[0] !== '--gf-isolated-root' || input.argv[2] !== '--gf-disconnected') refuse();
    // Lexical admission precedes all inspection of the requested path.
    stage = 'DEPLOYMENT';
    const parent = isolationParent(input.resources, input.executable);
    stage = 'RUN_ROOT';
    const root = isolationLocalPath(input.argv[1]!);
    const id = path.basename(root);
    if (!RUN_ID.test(id) || !same(path.dirname(root), parent)) refuse();
    const stat = assertIsolationPlain(root, 'directory');
    stage = 'MARKER';
    const markerPath = path.join(root, 'isolation-run.json');
    const markerStat = assertIsolationPlain(markerPath, 'file');
    if (markerStat.size > 8192) refuse();
    const marker: unknown = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (!exactObject(marker, ['schema', 'build', 'mode', 'runId', 'root', 'createdAt']) ||
        marker.schema !== 1 || marker.build !== ISOLATION_BUILD || marker.mode !== 'disconnected' ||
        marker.runId !== id || marker.root !== root ||
        typeof marker.createdAt !== 'number' || !Number.isSafeInteger(marker.createdAt) || marker.createdAt <= 0) refuse();
    stage = 'LAYOUT';
    const dirs = layout(root);
    for (const dir of Object.values(dirs)) assertIsolationPlain(dir, 'directory');
    return Object.freeze({ id, root, createdAt: marker.createdAt, ...dirs,
      resources: input.resources, executable: input.executable, rootDevice: stat.dev, rootInode: stat.ino });
  } catch { throw isolationStageError(stage); }
}
export function assertIsolationRoot(run: IsolationRun): void {
  const st = assertIsolationPlain(run.root, 'directory');
  if (st.dev !== run.rootDevice || st.ino !== run.rootInode) refuse();
}
// Chromium's Windows ProcessSingleton creates this exact zero-byte file
// with delete-on-close when acquiring the userData lock. Validate an existing
// entry before the native API can open it, and again after a primary claim.
// The native realpath, single-link and regular-file checks still apply.
function validateWindowsLockfile(run: IsolationRun): void {
  assertIsolationPlain(run.userData, 'directory');
  const names = fs.readdirSync(run.userData).filter(name => name.toLowerCase() === 'lockfile');
  const file = path.join(run.userData, 'lockfile');
  if (names.length === 0) {
    // An absent directory entry must also be absent at the exact Win32 lookup
    // path (including short-name aliases). Only ENOENT establishes absence.
    try { fs.lstatSync(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    refuse();
  }
  if (names.length !== 1 || names[0] !== 'lockfile' ||
      assertIsolationPlain(file, 'file').size !== 0) refuse();
}
/** Run under the primary lock; secondary instances never initialize stores.
 * The standalone/default validator does not permit the transient lockfile. */
export function validateIsolationTree(run: IsolationRun, primaryClaimed = false): void {
  assertIsolationRoot(run);
  const expected = ['evidence', 'isolation-run.json', 'runtime', 'synthetic-project'];
  if (fs.readdirSync(run.root).sort().join('|') !== expected.join('|')) refuse();
  if (fs.readdirSync(path.join(run.root, 'runtime')).sort().join('|') !==
      ['crashDumps', 'logs', 'sessionData', 'temp', 'userData'].sort().join('|')) refuse();
  assertTree(run.root);
  // Never load legacy grants or queues, even if someone copied them into the run.
  const allowed = new Set(['config.json', 'state', 'extension', 'app.log']);
  const allowLockfile = primaryClaimed && process.platform === 'win32';
  if (allowLockfile) validateWindowsLockfile(run);
  for (const name of fs.readdirSync(run.userData))
    if (!allowed.has(name) && !(allowLockfile && name === 'lockfile')) refuse();
  const state = path.join(run.userData, 'state');
  if (fs.existsSync(state) && fs.readdirSync(state).some(name => name !== 'projects.json')) refuse();
}
export function guardIsolationConfig(run: IsolationRun, file: string): void {
  assertIsolationRoot(run);
  assertIsolationPlain(run.userData, 'directory');
  if (!same(file, path.join(run.userData, 'config.json'))) refuse();
  try {
    if (assertIsolationPlain(file, 'file').size > 512 * 1024) refuse();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Never resume/overwrite an interrupted or foreign transaction.
  try { fs.lstatSync(file + '.tmp'); refuse(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
/** Provision only a new empty run under the approved deployment parent. Caller
 * must already hold the external containment approval. Does not launch Electron. */
export function prepareIsolationRun(resources: string, executable: string, id: string = randomUUID(), createdAt = Date.now()): string {
  const parent = isolationParent(resources, executable);
  if (!RUN_ID.test(id) ||
      !Number.isSafeInteger(createdAt) || createdAt <= 0) refuse();
  const root = path.join(parent, id);
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, 'runtime'));
  for (const dir of Object.values(layout(root))) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(root, 'isolation-run.json'), JSON.stringify({
    schema: 1, build: ISOLATION_BUILD, mode: 'disconnected', runId: id, root, createdAt
  }), { flag: 'wx' });
  return root;
}
export interface IsolationAppPaths {
  isReady(): boolean;
  setName(name: string): void;
  setPath(name: string, value: string): void;
  getPath(name: 'userData'|'sessionData'|'logs'|'crashDumps'|'temp'): string;
  requestSingleInstanceLock(additionalData?: Record<string, unknown>): boolean;
}
export function claimIsolationInstance(app: IsolationAppPaths, run: IsolationRun): boolean {
  let stage: IsolationRefusalStage = 'CLAIM_READY';
  try {
    if (app.isReady()) refuse();
    stage = 'CLAIM_PATHS';
    assertIsolationRoot(run);
    app.setName('GemForge');
    for (const name of ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const) {
      assertIsolationPlain(run[name], 'directory');
      app.setPath(name, run[name]);
      if (!same(app.getPath(name), run[name])) refuse();
    }
    stage = 'CLAIM_LOCKFILE';
    if (process.platform === 'win32') validateWindowsLockfile(run);
    stage = 'CLAIM_LOCK';
    return app.requestSingleInstanceLock({ build: ISOLATION_BUILD, runId: run.id });
  } catch { throw isolationStageError(stage); }
}
function treeDigest(root: string): string {
  assertTree(root);
  const hash = createHash('sha256');
  let bytes = 0;
  const visit = (dir: string, prefix = ''): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const rel = prefix + name;
      if (fs.lstatSync(p).isDirectory()) { hash.update('d\0' + rel + '\0'); visit(p, rel + '/'); }
      else {
        const st = assertIsolationPlain(p, 'file');
        bytes += st.size;
        if (st.size > 32 * 1024 * 1024 || bytes > 128 * 1024 * 1024) refuse();
        hash.update('f\0' + rel + '\0');
        hash.update(createHash('sha256').update(fs.readFileSync(p)).digest());
      }
    }
  };
  visit(root);
  return hash.digest('hex');
}
/** No old-copy fallback, no Chrome access, no recursive delete. A failed copy is
 * retained as evidence and its mismatch refuses subsequent startup. */
export function copyIsolationExtension(run: IsolationRun): { path: string; stamp: string; sha256: string } {
  assertIsolationRoot(run);
  const source = path.join(run.resources, 'extension');
  const target = path.join(run.userData, 'extension');
  assertIsolationPlain(run.userData, 'directory');
  const sha256 = treeDigest(source);
  assertIsolationPlain(path.join(source, 'manifest.json'), 'file');
  const stampPath = path.join(source, 'build-stamp.txt');
  if (assertIsolationPlain(stampPath, 'file').size > 64) refuse();
  const stamp = fs.readFileSync(stampPath, 'utf8').trim();
  if (!/^[a-f0-9]{12}$/.test(stamp)) refuse();
  if (!fs.existsSync(target)) {
    fs.mkdirSync(target);
    const copy = (src: string, dst: string): void => {
      for (const name of fs.readdirSync(src)) {
        const from = path.join(src, name), to = path.join(dst, name);
        if (fs.lstatSync(from).isDirectory()) {
          assertIsolationPlain(from, 'directory'); fs.mkdirSync(to); copy(from, to);
        } else { assertIsolationPlain(from, 'file'); fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); }
      }
    };
    copy(source, target);
  }
  if (treeDigest(target) !== sha256) refuse();
  return { path: target, stamp, sha256 };
}
export function isolationPortAllowed(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535 && port !== 48765 &&
    ![8765, 18765, 38765, 28765, 29765, 39765].some(start => port >= start && port <= start + 4);
}
