/** Disconnected-only main runtime; loaded after validated paths and lock. */
import { app, BrowserWindow, ipcMain, session } from 'electron';
import { createServer, type Server } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { initDisconnectedConfig, loadConfig, getConfig } from './config.js';
import { registerIsolationIpc, isolationState } from './native-isolation-ipc.js';
import { UI_BASE_ZOOM } from './window-layout.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from './version.js';
import { RENDERER_CONTENT_SECURITY_POLICY } from './renderer-csp.js';
import {
  assertIsolationPlain, assertIsolationRoot, copyIsolationExtension, isolationPortAllowed, guardIsolationConfig,
  ISOLATION_BUILD, ISOLATION_REFUSAL, isolationStageError, isolationRefusalMessage,
  type IsolationRun, type IsolationRefusalStage
} from './native-isolation.js';
import type { LocalProject } from '../shared/projects.js';
import type { LogEntry } from '../shared/types.js';

export const ISOLATION_STATUS_PATH = '/native-isolation/status';
export const ISOLATION_CSP = RENDERER_CONTENT_SECURITY_POLICY.replace(' https://images.openai.com', '').replace("connect-src 'self'", "connect-src 'none'");
export function isolationRendererRequest(url: string, method: string, resourceType: string, rendererRoot: string): boolean {
  if (method !== 'GET') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'data:') return resourceType === 'image' && /^data:image\//i.test(url);
    // Only locally-created workers; CSP separately restricts their origin.
    if (parsed.protocol === 'blob:') return (resourceType === 'script' || resourceType === 'other') && url.startsWith('blob:null/');
    if (parsed.protocol !== 'file:' || parsed.host || parsed.username || parsed.password) return false;
    const relative = path.relative(rendererRoot, fileURLToPath(parsed));
    return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  } catch { return false; }
}
export interface IsolationDiagnostic {
  port: number;
  close(): Promise<void>;
}
/** No normal bridge code, tokens, version publication, CORS, body or wake
 * socket. Even an untrusted localhost client receives no mutable authority. */
export async function startIsolationDiagnostic(runId: string, portCheck = isolationPortAllowed): Promise<IsolationDiagnostic> {
  let port = 0;
  const server: Server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 3000 }, (req, res) => {
    const h = req.headers;
    const allowed = port > 0 && req.method === 'GET' && req.url === ISOLATION_STATUS_PATH &&
      h.host === '127.0.0.1:' + port && h.origin === undefined && h.referer === undefined &&
      !Object.keys(h).some(key => key.startsWith('sec-fetch-') || key.startsWith('access-control-')) &&
      h['content-length'] === undefined && h['transfer-encoding'] === undefined &&
      h.upgrade === undefined && h.expect === undefined && req.socket.remoteAddress === '127.0.0.1';
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!allowed) { res.writeHead(403); res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ app: 'gemforge', version: APP_VERSION, bridge: BRIDGE_PROTOCOL,
      build: ISOLATION_BUILD, mode: 'disconnected', runId, paired: false, diagnosticOnly: true }));
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(5000, socket => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('checkContinue', (_req, res) => { res.writeHead(403, { Connection: 'close' }); res.end(); });
  server.on('checkExpectation', (_req, res) => { res.writeHead(403, { Connection: 'close' }); res.end(); });
  const close = (): Promise<void> => new Promise((resolve, reject) => {
    port = 0;
    server.close(error => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
    server.closeAllConnections();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        server.removeListener('error', reject); resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1' ||
        !isolationPortAllowed(address.port) || !portCheck(address.port)) throw new Error(ISOLATION_REFUSAL);
    port = address.port;
    return { port, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
/** The real durable catalog shape, with exactly one synthetic, Shield-on
 * local project. No normal project linking/restoration or worker workspace. */
export function isolationProject(run: IsolationRun): LocalProject {
  assertIsolationRoot(run);
  assertIsolationPlain(run.project, 'directory');
  const state = path.join(run.userData, 'state');
  assertIsolationPlain(run.userData, 'directory');
  if (!fs.existsSync(state)) fs.mkdirSync(state);
  assertIsolationPlain(state, 'directory');
  const file = path.join(state, 'projects.json');
  const project: LocalProject = { id: run.id, name: 'Synthetic isolation project', path: run.project, createdAt: run.createdAt };
  const expected = JSON.stringify([project], null, 2);
  if (!fs.existsSync(file)) fs.writeFileSync(file, expected, { flag: 'wx' });
  if (assertIsolationPlain(file, 'file').size > 4096 || fs.readFileSync(file, 'utf8') !== expected ||
      fs.readdirSync(state).some(name => name !== 'projects.json')) throw new Error(ISOLATION_REFUSAL);
  return Object.freeze(project);
}

export async function startIsolationRuntime(run: IsolationRun): Promise<void> {
  try { await app.whenReady(); }
  catch { throw isolationStageError('RUNTIME_READY'); }
  let stage: IsolationRefusalStage = 'RUNTIME_READY';
  let window: BrowserWindow | null = null;
  let stopping = false;
  let stopped = false;
  let bootReady = false;
  let rendererFailed = false;
  let diagnostic: IsolationDiagnostic | undefined;
  let ipc: ReturnType<typeof registerIsolationIpc> | undefined;
  const log: LogEntry[] = [];
  const boot = randomUUID();
  const receipt = (phase: 'startup' | 'shutdown', facts: object): void => {
    assertIsolationRoot(run);
    assertIsolationPlain(run.evidence, 'directory');
    fs.writeFileSync(path.join(run.evidence, boot + '-' + phase + '.json'), JSON.stringify({
      build: ISOLATION_BUILD, runId: run.id, boot, phase, pid: process.pid, at: Date.now(), ...facts
    }, null, 2), { flag: 'wx' });
  };
  let closeWork: Promise<void> | undefined;
  const close = (): Promise<void> => closeWork ??= (async () => {
    await ipc?.close();
    await diagnostic?.close();
  })();
  let startup: Promise<void> | undefined;
  let shutdown: Promise<void> | undefined;
  let rejectReady: (() => void) | undefined;
  app.on('before-quit', () => { stopping = true; rejectReady?.(); });
  app.on('will-quit', event => {
    if (stopped) return;
    event.preventDefault();
    stopping = true;
    rejectReady?.();
    if (shutdown) return;
    // Do not emit a shutdown receipt while startup may still create a listener
    // or register handlers. Deny new IPC immediately and drain admitted work.
    shutdown = (startup ?? Promise.resolve()).catch(() => undefined).then(close).then(() => {
      receipt('shutdown', { diagnosticClosed: true, ipcClosed: true,
        startupCompleted: bootReady, rendererFailed });
      stopped = true; app.quit();
    }).catch(() => {
      console.error(isolationRefusalMessage(undefined, 'RUNTIME_SHUTDOWN'));
      app.exit(1);
    });
  });
  app.on('window-all-closed', () => app.quit());
  startup = (async () => {
    stage = 'RUNTIME_PATHS';
    const actualPaths = Object.fromEntries((['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const).map(name => {
      const actual = app.getPath(name);
      if (path.relative(run[name], actual) !== '') throw new Error(ISOLATION_REFUSAL);
      assertIsolationPlain(actual, 'directory');
      return [name, actual];
    }));
    stage = 'RUNTIME_CONFIG';
    initDisconnectedConfig(run, file => guardIsolationConfig(run, file));
    await loadConfig();
    if (stopping) throw new Error(ISOLATION_REFUSAL);
    stage = 'RUNTIME_PROJECT';
    const project = isolationProject(run);
    stage = 'RUNTIME_EXTENSION';
    const extension = copyIsolationExtension(run);
    stage = 'RUNTIME_SESSION';
    const rendererRoot = path.resolve(__dirname, '../renderer');
    const rendererIndex = path.join(rendererRoot, 'index.html');
    const ses = session.defaultSession;
    // One policy, installed before the first renderer. No external renderer
    // request or native download, no permissions, no new browsing surface.
    ses.webRequest.onBeforeRequest((details, callback) => callback({
      cancel: !isolationRendererRequest(details.url, details.method, details.resourceType, rendererRoot)
    }));
    ses.webRequest.onHeadersReceived((details, callback) => callback({
      responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [ISOLATION_CSP] }
    }));
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.on('will-download', event => event.preventDefault());
    stage = 'RUNTIME_DIAGNOSTIC';
    diagnostic = await startIsolationDiagnostic(run.id);
    if (stopping) throw new Error(ISOLATION_REFUSAL);
    const port = diagnostic.port;
    const state = () => isolationState(run.id, port, APP_VERSION, extension.stamp);
    let resolveReady!: () => void;
    const rendererReady = new Promise<void>(resolve => { resolveReady = resolve; });
    stage = 'RUNTIME_IPC';
    ipc = registerIsolationIpc({ ipc: ipcMain, getWindow: () => stopping ? null : window,
      rendererIndex, state, project, log: () => [...log], rendererReady: resolveReady });
    stage = 'RUNTIME_WINDOW';
    window = new BrowserWindow({
      width: 1200, height: 820, minWidth: 640, minHeight: 480, show: false,
      title: 'GemForge — Native Isolation (Disconnected)', autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'), contextIsolation: true,
        nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false,
        devTools: false, zoomFactor: UI_BASE_ZOOM
      }
    });
    const owner = window;
    owner.removeMenu();
    owner.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    owner.webContents.on('will-navigate', event => event.preventDefault());
    owner.webContents.on('will-redirect', event => event.preventDefault());
    owner.webContents.on('will-attach-webview', event => event.preventDefault());
    owner.webContents.on('render-process-gone', () => { rendererFailed = true; rejectReady?.(); app.quit(); });
    owner.on('page-title-updated', event => event.preventDefault());
    owner.on('closed', () => { window = null; });
    app.on('second-instance', (_event, _argv, _cwd, data) => {
      const identity = data as { build?: unknown; runId?: unknown } | undefined;
      if (bootReady && !stopping && identity?.build === ISOLATION_BUILD && identity.runId === run.id && window && !window.isDestroyed()) {
        if (window.isMinimized()) window.restore();
        window.show(); window.focus();
      }
    });
    stage = 'RUNTIME_RENDERER';
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    // The deadline/cancellation is independent of the renderer acknowledgment.
    // An acknowledged but hung navigation must not prevent shutdown.
    const bootCancelled = new Promise<never>((_resolve, reject) => {
      rejectReady = () => reject(new Error(ISOLATION_REFUSAL));
      readyTimer = setTimeout(rejectReady, 15000);
    });
    try {
      if (stopping) throw new Error(ISOLATION_REFUSAL);
      await Promise.race([bootCancelled, Promise.all([owner.loadFile(rendererIndex), rendererReady])]);
    } finally {
      if (readyTimer) clearTimeout(readyTimer);
      rejectReady = undefined;
    }
    if (stopping) throw new Error(ISOLATION_REFUSAL);
    log.push({ time: Date.now(), level: 'info', message: 'Native isolation: disconnected diagnostic lane; no provider or normal bridge initialized.' });
    stage = 'RUNTIME_RECEIPT';
    const config = getConfig();
    receipt('startup', { paths: actualPaths, extension, diagnosticPort: port,
      diagnosticOnly: true, paired: false, rendererReady: true, projectLock: config.ui.projectLock, secretsShield: config.ui.secretsShield,
      readOnly: config.readOnly, roots: config.roots, capabilities: config.capabilities,
      // These are app-level facts, NOT an OS process/write/network trace.
      normalRuntimeInitialized: false, providerInitialized: false, osContainmentProof: false });
    bootReady = true;
    stage = 'RUNTIME_WINDOW';
    owner.show();
  })();
  try {
    await startup;
  } catch (error) {
    if (shutdown) { await shutdown; return; }
    stopping = true;
    await close().catch(() => undefined);
    throw isolationStageError(stage);
  }
}
