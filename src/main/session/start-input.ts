/** Explicit desktop sends bring up the existing connection/browser authorities. */
import { connect, getStatus, onStatusChange } from '../connection.js';
import { startBridge } from '../bridge.js';
import { wakeBrowserUrl, resetBrowserStartupForTests } from '../browser-startup.js';
import { getConfig } from '../config.js';
import { normalizeChatProvider, isBrowserProvider, conversationUrl, newChatUrl } from '../../shared/chat-provider.js';
import { executeAgySessionInput } from '../agy-session-runner.js';
import { enqueueInput, cancelInput, foregroundOpeningTransportAllowed, listInputs, noteInputStartupError, retireRemovedOpening, type InputArgs, type InputEntry } from './input.js';

function wakeBrowser(entry: InputEntry, retry = false): Promise<void> {
  const provider = normalizeChatProvider(entry.provider);
  if (!isBrowserProvider(provider)) return Promise.resolve();
  const marker = `cos-input=${encodeURIComponent(entry.id)}`;
  const base = entry.conversationId ? conversationUrl(provider, entry.conversationId) : newChatUrl(provider);
  const url = entry.conversationId ? base : `${base}?${marker}#${marker}`;
  return wakeBrowserUrl(url, retry, getConfig().ui.backgroundChats === true);
}
/**
 * Connection setup, not the browser, stopped this send (#882 VM test, 2026-10-04: a fresh install
 * said "Browser startup failed: Add a folder before connecting"). Its own prefix says what to do;
 * retry accepts both, so the message still goes out once Setup is done.
 */
const SETUP_PREFIX = 'Message queued. Finish Setup to send: ';
const BROWSER_PREFIX = 'Message queued. Browser startup failed: ';
class SetupNotReady extends Error {}
const startupError = (error: unknown): string =>
  (error instanceof SetupNotReady ? SETUP_PREFIX : BROWSER_PREFIX) + (error as Error).message;

async function readyGeminiLocalMcp(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let connectSettled = false;
  await new Promise<void>((resolve, reject) => {
    let done = false;
    let unsubscribe = () => {};
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', abort);
      if (error === undefined) resolve();
      else reject(error);
    };
    const timer = setTimeout(() => {
      finish(new Error('The connector did not become ready. Check its connection status and try again.'));
    }, 65000);
    timer.unref?.();
    const abort = () => finish(signal?.reason ?? new Error('Aborted'));
    signal?.addEventListener('abort', abort, { once: true });
    const inspect = () => {
      if (done) return;
      const status = getStatus();
      // Gemini talks to the local loopback MCP server via the paired extension;
      // do not block behind an optional remote ChatGPT tunnel once local MCP is ready.
      if (status.localMcpReady === true) {
        finish();
        return;
      }
      if (!connectSettled) return;
      if (['starting-server', 'connecting-tunnel', 'offline'].includes(status.state)) return;
      finish(new SetupNotReady(status.detail || 'Finish connection setup before sending.'));
    };
    unsubscribe = onStatusChange(inspect);
    let pending: unknown;
    try {
      pending = connect('gemini');
    } catch (error) {
      finish(error);
      return;
    }
    inspect();
    Promise.resolve(pending).then(
      () => { connectSettled = true; inspect(); },
      (error) => finish(error)
    );
  });
}

async function ready(provider: InputEntry['provider'], signal?: AbortSignal): Promise<void> {
  if (provider === 'gemini') {
    await readyGeminiLocalMcp(signal);
    signal?.throwIfAborted();
    if (!await startBridge()) throw new Error('The browser bridge could not start.');
    signal?.throwIfAborted();
    return;
  }
  await connect(provider);
  signal?.throwIfAborted();
  // startTunnel returns a lifecycle handle before OpenAI /readyz or cloudflared's URL.
  // Await the existing status authority before browser work; local admission is already durable.
  await new Promise<void>((resolve, reject) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => { unsubscribe(); signal?.removeEventListener('abort', abort); reject(new Error('The connector did not become ready. Check its connection status and try again.')); }, 65000);
    timer.unref?.();
    const abort = () => { clearTimeout(timer); unsubscribe(); reject(signal?.reason); };
    signal?.addEventListener('abort', abort, { once: true });
    const inspect = () => {
      const status = getStatus();
      if (['starting-server', 'connecting-tunnel', 'offline'].includes(status.state)) return;
      clearTimeout(timer); unsubscribe(); signal?.removeEventListener('abort', abort);
      if (status.state === 'connected') resolve();
      else reject(new SetupNotReady(status.detail || 'Finish connection setup before sending.'));
    };
    unsubscribe = onStatusChange(inspect); inspect();
  });
  signal?.throwIfAborted();
  if (!await startBridge()) throw new Error('The browser bridge could not start.');
  signal?.throwIfAborted();
}
async function deliver(entry: InputEntry, retry = false): Promise<InputEntry> {
  try {
    await wakeBrowser(entry, retry);
    return await noteInputStartupError(entry.id, null) ?? entry;
  } catch (error) {
    return await noteInputStartupError(entry.id, `Message queued. Browser startup failed: ${(error as Error).message}`) ?? entry;
  }
}
// Only transient startup work lives here; the outbox owns accepted messages.
const starting = new Map<string, AbortController>();
const readinessControllers = new Set<AbortController>();
let stopped = false;

/** Bring up Gemini's local loopback MCP server + bridge before cold-start resume/handoff. */
export async function ensureGeminiLocalMcpReady(timeoutMs = 15_000): Promise<void> {
  if (stopped) throw new Error('The app is shutting down');
  const boundedMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(Math.floor(timeoutMs), 65_000)
    : 15_000;
  const controller = new AbortController();
  readinessControllers.add(controller);
  const timer = setTimeout(() => {
    controller.abort(new Error('Local MCP did not become ready before resuming. Check connection setup and try again.'));
  }, boundedMs);
  timer.unref?.();
  try {
    await ready('gemini', controller.signal);
  } finally {
    clearTimeout(timer);
    readinessControllers.delete(controller);
  }
}
export async function cancelDesktopInput(id: string, options?: { reason?: string }): Promise<boolean> {
  const start = starting.get(id);
  start?.abort(new Error('Input cancelled'));
  return await cancelInput(id, options) || !!start;
}
export async function retireDesktopOpening(sessionId: string): Promise<void> {
  for (const id of await retireRemovedOpening(sessionId)) starting.get(id)?.abort(new Error('Input cancelled'));
}
async function startAcceptedInput(entry: InputEntry, controller: AbortController): Promise<void> {
  try {
    if (!foregroundOpeningTransportAllowed(entry)) return;
    if (normalizeChatProvider(entry.provider) === 'agy') {
      await executeAgySessionInput(entry, controller.signal);
      return;
    }
    await ready(entry.provider, controller.signal);
    controller.signal.throwIfAborted();
    const current = (await listInputs()).find(row => row.id === entry.id);
    controller.signal.throwIfAborted();
    if (current?.state === 'queued' && foregroundOpeningTransportAllowed(current)) await deliver(current);
  } catch (error) {
    if (!controller.signal.aborted) await noteInputStartupError(entry.id, startupError(error));
  } finally {
    if (starting.get(entry.id) === controller) starting.delete(entry.id);
  }
}
export async function sendDesktopInput(input: InputArgs): Promise<InputEntry> {
  if (stopped) throw new Error('The app is shutting down');
  if (input.mode === 'finish' || starting.has(input.id)) return enqueueInput(input);
  const controller = new AbortController(); starting.set(input.id, controller);
  try {
    const entry = await enqueueInput(input);
    if (controller.signal.aborted) { await cancelInput(input.id); controller.signal.throwIfAborted(); }
    if (entry.state !== 'queued' || !foregroundOpeningTransportAllowed(entry) ||
        entry.transportIntent === 'tool' || entry.attachmentDelivery === 'tool') {
      starting.delete(input.id); return entry;
    }
    // Return after durable admission, not after connection startup or native delivery.
    void startAcceptedInput(entry, controller).catch(() => undefined);
    return entry;
  } catch (error) {
    if (starting.get(input.id) === controller) starting.delete(input.id);
    throw error;
  }
}
export function stopInputStartup(): void {
  stopped = true;
  for (const controller of starting.values()) controller.abort(new Error('The app is shutting down'));
  starting.clear();
  for (const controller of readinessControllers) controller.abort(new Error('The app is shutting down'));
  readinessControllers.clear();
}
export async function retryQueuedInputBrowser(id: string): Promise<InputEntry | null> {
  if (stopped || starting.has(id)) return null;
  const eligible = (entry: InputEntry | undefined): entry is InputEntry => !!entry && foregroundOpeningTransportAllowed(entry) && entry.state === 'queued' && entry.purpose !== 'decision' && isBrowserProvider(normalizeChatProvider(entry.provider)) && !!(entry.error?.startsWith(BROWSER_PREFIX) || entry.error?.startsWith(SETUP_PREFIX) || entry.error?.startsWith('Local chat setup failed:'));
  if (!eligible((await listInputs()).find(entry => entry.id === id)) || stopped || starting.has(id)) return null;
  const controller = new AbortController(); starting.set(id, controller);
  try {
    const repaired = await noteInputStartupError(id, null);
    if (repaired?.error?.startsWith('Local chat setup failed:')) return repaired;
    const entry = (await listInputs()).find(row => row.id === id);
    if (!entry || !isBrowserProvider(normalizeChatProvider(entry.provider))) return null;
    await ready(entry.provider, controller.signal);
    controller.signal.throwIfAborted();
    return entry?.state === 'queued' ? await deliver(entry, true) : null;
  } catch (error) {
    if (controller.signal.aborted) return null;
    return await noteInputStartupError(id, startupError(error));
  } finally { if (starting.get(id) === controller) starting.delete(id); }
}
export function resetInputStartupForTests(): void { stopInputStartup(); stopped = false; resetBrowserStartupForTests(); }
