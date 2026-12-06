import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  requested: vi.fn(), expose: vi.fn(), invoke: vi.fn(), send: vi.fn()
}));
vi.mock('electron', () => {
  electron.requested();
  return { contextBridge: { exposeInMainWorld: electron.expose },
    ipcRenderer: { invoke: electron.invoke, send: electron.send } };
});
const html = new URL('../src/renderer/track-p-connected/index.html', import.meta.url);
let dom: JSDOM | undefined;
beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });
afterEach(() => {
  if (dom) {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
  }
  dom = undefined;
  vi.unstubAllGlobals();
});

describe('RI-D1 inert discovery preload and representative renderer', () => {
  it('imports no Electron surface and exports no installer or bridge', async () => {
    const preload = await import('../src/preload/track-p-connected-discovery.js');
    expect(Object.keys(preload)).toEqual([]);
    expect(electron.requested).not.toHaveBeenCalled();
    expect(electron.expose).not.toHaveBeenCalled();
    expect(electron.invoke).not.toHaveBeenCalled();
    expect(electron.send).not.toHaveBeenCalled();
  });

  it('mounts the actual selected HTML module without state, preference or boot IPC', async () => {
    dom = new JSDOM(readFileSync(html, 'utf8'), { url: html.href });
    const window = dom.window;
    const normalApi = vi.fn(() => { throw new Error('normal API must not be read'); });
    Object.defineProperty(window, 'api', { get: normalApi });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', window.document);
    const scripts = [...window.document.querySelectorAll('script')];
    expect(scripts.map(script => [script.type, script.getAttribute('src'), script.textContent]))
      .toEqual([['module', './main.ts', '']]);
    await import('../src/preload/track-p-connected-discovery.js');
    await import('../src/renderer/track-p-connected/main.js');
    await Promise.resolve();
    for (const key of ['trackPConnected', 'trackPConnectedPreferences', 'trackPConnectedBoot']) {
      expect(key in window).toBe(false);
    }
    const doc = window.document;
    expect(doc.getElementById('status')?.textContent)
      .toBe('Local status unavailable. No connection or settings changes are authorized.');
    expect(doc.getElementById('details')?.hidden).toBe(true);
    expect(doc.getElementById('run-id')?.textContent).toBe('');
    expect(doc.getElementById('project-name')?.textContent).toBe('');
    expect(doc.getElementById('preference-host')?.hidden).toBe(true);
    expect(doc.getElementById('settings')?.textContent).toBe('Preference writes not authorized.');
    expect(doc.querySelectorAll('#preference-host input, #preference-host select, #preference-host button')).toHaveLength(0);
    expect(normalApi).not.toHaveBeenCalled();
    expect(electron.requested).not.toHaveBeenCalled();
    expect(electron.expose).not.toHaveBeenCalled();
    expect(electron.invoke).not.toHaveBeenCalled();
    expect(electron.send).not.toHaveBeenCalled();
  });
});
