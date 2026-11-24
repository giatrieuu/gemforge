import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: {},
  shell: {}
}));

const {
  GhostBrowserController, clampRectToWorkAreas, ghostMarker, ghostTargetRect, parseOwnedGhostWindows, workspaceToScreen,
  GHOST_PEEK_MS, GWL_EXSTYLE, HWND_BOTTOM, SW_HIDE, SW_SHOWMAXIMIZED, SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE,
  WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW
} = await import('../src/main/ghost-browser.js');
type Adapter = import('../src/main/ghost-browser.js').GhostWin32Adapter;
type Display = import('../src/main/ghost-browser.js').GhostDisplay;

interface FakeWindow {
  hwnd: number; pid: number; className: string; title: string;
  rect: { x: number; y: number; width: number; height: number };
  maximized?: boolean; minimized?: boolean; exStyle: number; alive?: boolean;
}

function fakeAdapter(windows: FakeWindow[]) {
  const calls: Array<[string, ...number[]]> = [];
  const byHwnd = (hwnd: number) => windows.find(window => window.hwnd === hwnd && window.alive !== false);
  const adapter: Adapter = {
    findTopLevelWindows: className => windows.filter(window => window.alive !== false && window.className === className).map(window => window.hwnd),
    getWindowText: hwnd => byHwnd(hwnd)?.title ?? '',
    getClassName: hwnd => byHwnd(hwnd)?.className ?? '',
    getProcessId: hwnd => byHwnd(hwnd)?.pid ?? 0,
    isWindow: hwnd => !!byHwnd(hwnd),
    getWindowRect: hwnd => byHwnd(hwnd)?.rect ?? null,
    getPlacement: hwnd => {
      const window = byHwnd(hwnd);
      return window ? { normalRect: window.rect, maximized: window.maximized === true, minimized: window.minimized === true } : null;
    },
    getExStyle: hwnd => byHwnd(hwnd)?.exStyle ?? 0,
    setExStyle: (hwnd, value) => { calls.push(['setExStyle', hwnd, value]); const window = byHwnd(hwnd); if (window) window.exStyle = value; },
    showWindow: (hwnd, command) => {
      calls.push(['showWindow', hwnd, command]);
      const window = byHwnd(hwnd);
      if (window && command === SW_SHOWNOACTIVATE) { window.maximized = false; window.minimized = false; }
    },
    setWindowPos: (hwnd, after, x, y, width, height, flags) => {
      calls.push(['setWindowPos', hwnd, after, x, y, width, height, flags]);
      const window = byHwnd(hwnd);
      if (window) window.rect = { x, y, width, height };
    },
    setForegroundWindow: hwnd => { calls.push(['setForegroundWindow', hwnd]); }
  };
  return { adapter, calls };
}

const DISPLAYS: Display[] = [
  { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, primary: true, scaleFactor: 1 },
  { bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, workArea: { x: 1920, y: 0, width: 2560, height: 1400 }, scaleFactor: 1 }
];
const NONCE = 'a'.repeat(32);
const BROWSER = 'browser0123456789';

let dir = '';
let statePath = '';
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'gf-ghost-'));
  statePath = path.join(dir, 'state', 'ghost-windows.json');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function controller(adapter: Adapter, nonce = NONCE) {
  return new GhostBrowserController({
    platform: 'win32', adapter: async () => adapter, statePath: async () => statePath,
    nonce: () => nonce, sleep: async () => undefined, matchAttempts: 2, matchIntervalMs: 0
  });
}

describe('ghost browser nonce proof', () => {
  it('ghosts only the window carrying the active nonce marker for the requested window id', async () => {
    const owned: FakeWindow = { hwnd: 101, pid: 7, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 5)} Gemini - Google Chrome`,
      rect: { x: 100, y: 100, width: 800, height: 600 }, exStyle: WS_EX_APPWINDOW };
    const personal: FakeWindow = { hwnd: 102, pid: 7, className: 'Chrome_WidgetWin_1', title: 'Inbox - Google Chrome',
      rect: { x: 0, y: 0, width: 1200, height: 900 }, exStyle: 0 };
    const { adapter, calls } = fakeAdapter([owned, personal]);
    const ghost = controller(adapter);
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 5, role: 'gemini' }], DISPLAYS);
    const request = ghost.pendingGhostStampRequest(BROWSER);
    expect(request).toEqual({ nonce: NONCE, windows: [{ windowId: 5, role: 'gemini' }] });
    // A second request is not issued while the first is outstanding.
    expect(ghost.pendingGhostStampRequest(BROWSER)).toBeNull();
    const result = await ghost.applyStampedGhostWindows(BROWSER, NONCE, [5], DISPLAYS);
    expect(result).toEqual({ ok: true, ghosted: [5] });
    expect(calls.every(call => call[1] === 101)).toBe(true);
    expect(ghost.status()).toMatchObject({ supported: true, enabled: true, ghostedCount: 1 });
  });

  it('refuses a wrong nonce, another browser, a replay, and window ids that were never requested', async () => {
    const owned: FakeWindow = { hwnd: 101, pid: 7, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 5)} x`,
      rect: { x: 0, y: 0, width: 800, height: 600 }, exStyle: 0 };
    const { adapter, calls } = fakeAdapter([owned]);
    const ghost = controller(adapter);
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 5, role: 'gemini' }], DISPLAYS);
    ghost.pendingGhostStampRequest(BROWSER);
    expect((await ghost.applyStampedGhostWindows('otherbrowser000000', NONCE, [5], DISPLAYS)).ok).toBe(false);
    expect((await ghost.applyStampedGhostWindows(BROWSER, 'b'.repeat(32), [5], DISPLAYS)).ok).toBe(false);
    expect(await ghost.applyStampedGhostWindows(BROWSER, NONCE, [6], DISPLAYS)).toEqual({ ok: true, ghosted: [] });
    // Consumed: the same nonce never works twice.
    expect((await ghost.applyStampedGhostWindows(BROWSER, NONCE, [5], DISPLAYS)).ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it('never ghosts while disabled and validates the extension report shape and roles', async () => {
    const { adapter } = fakeAdapter([]);
    const ghost = controller(adapter);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 5, role: 'gemini' }], DISPLAYS);
    expect(ghost.pendingGhostStampRequest(BROWSER)).toBeNull();
    expect(parseOwnedGhostWindows([{ windowId: 1, role: 'gemini' }, { windowId: 2, role: 'chatgpt-main' }, { windowId: -1, role: 'gemini' }, { windowId: 3, role: 'evil' }], ['gemini']))
      .toEqual([{ windowId: 1, role: 'gemini' }]);
    expect(parseOwnedGhostWindows('nope')).toBeNull();
    expect(new GhostBrowserController({ platform: 'darwin' }).status().supported).toBe(false);
  });
});

describe('personal Chrome and CoS Chrome immunity', () => {
  it('ignores unmarked Chrome_WidgetWin_1 windows, other nonces, non-browser classes and ambiguous markers', async () => {
    const windows: FakeWindow[] = [
      { hwnd: 201, pid: 1, className: 'Chrome_WidgetWin_1', title: 'Personal - Google Chrome', rect: { x: 0, y: 0, width: 900, height: 700 }, exStyle: 0 },
      // CoS Chrome (Profiles 3/7) stamped by a different install: a different nonce never matches.
      { hwnd: 202, pid: 2, className: 'Chrome_WidgetWin_1', title: `${ghostMarker('c'.repeat(32), 5)} ChatGPT - Google Chrome`, rect: { x: 0, y: 0, width: 900, height: 700 }, exStyle: 0 },
      // Correct marker on a non-browser class.
      { hwnd: 203, pid: 3, className: 'Notepad', title: `${ghostMarker(NONCE, 5)}`, rect: { x: 0, y: 0, width: 900, height: 700 }, exStyle: 0 },
      // Same marker on two browser windows: ambiguous, neither moves.
      { hwnd: 204, pid: 4, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 9)} a`, rect: { x: 0, y: 0, width: 900, height: 700 }, exStyle: 0 },
      { hwnd: 205, pid: 5, className: 'MozillaWindowClass', title: `${ghostMarker(NONCE, 9)} b`, rect: { x: 0, y: 0, width: 900, height: 700 }, exStyle: 0 }
    ];
    const { adapter, calls } = fakeAdapter(windows);
    const ghost = controller(adapter);
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 5, role: 'chatgpt-bg' }, { windowId: 9, role: 'chatgpt-main' }], DISPLAYS);
    ghost.pendingGhostStampRequest(BROWSER);
    expect(await ghost.applyStampedGhostWindows(BROWSER, NONCE, [5, 9], DISPLAYS)).toEqual({ ok: true, ghosted: [] });
    expect(calls).toEqual([]);
  });

  it('restores a ghost as soon as the extension stops naming it as owned (a personal tab joined)', async () => {
    const owned: FakeWindow = { hwnd: 301, pid: 9, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 4)} ChatGPT`,
      rect: { x: 50, y: 60, width: 1000, height: 700 }, exStyle: WS_EX_APPWINDOW };
    const { adapter, calls } = fakeAdapter([owned]);
    const changes = vi.fn();
    const ghost = new GhostBrowserController({ platform: 'win32', adapter: async () => adapter, statePath: async () => statePath,
      nonce: () => NONCE, sleep: async () => undefined, matchAttempts: 1, onChanged: changes });
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 4, role: 'chatgpt-bg' }], DISPLAYS);
    ghost.pendingGhostStampRequest(BROWSER);
    await ghost.applyStampedGhostWindows(BROWSER, NONCE, [4], DISPLAYS);
    expect(changes).toHaveBeenCalledTimes(1);
    calls.length = 0;
    expect(await ghost.noteBrowserOwnedWindows(BROWSER, [], DISPLAYS)).toEqual({ restored: 1, reghosted: 0, dropped: 0 });
    expect(calls).toContainEqual(['setWindowPos', 301, 0, 50, 60, 1000, 700, SWP_FRAMECHANGED | SWP_NOACTIVATE]);
    // The app's background window returns minimized, exactly as without Ghost Mode, with its original style.
    expect(calls).toContainEqual(['showWindow', 301, SW_SHOWMINNOACTIVE]);
    expect(owned.exStyle).toBe(WS_EX_APPWINDOW);
    expect(ghost.status().ghostedCount).toBe(0);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('never stamps the window the person is focused on, and drops records whose window died', async () => {
    const owned: FakeWindow = { hwnd: 311, pid: 9, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 6)} Gemini`,
      rect: { x: 0, y: 0, width: 1300, height: 900 }, exStyle: 0 };
    const { adapter } = fakeAdapter([owned]);
    const ghost = controller(adapter);
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 6, role: 'gemini', focused: true }], DISPLAYS);
    expect(ghost.pendingGhostStampRequest(BROWSER)).toBeNull();
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 6, role: 'gemini' }], DISPLAYS);
    ghost.pendingGhostStampRequest(BROWSER);
    await ghost.applyStampedGhostWindows(BROWSER, NONCE, [6], DISPLAYS);
    expect(ghost.ghostedWindowIds(BROWSER)).toEqual([6]);
    owned.alive = false;
    expect(await ghost.noteBrowserOwnedWindows('anotherbrowser0000', [], DISPLAYS)).toEqual({ restored: 0, reghosted: 0, dropped: 1 });
    expect(ghost.status().ghostedCount).toBe(0);
  });

  it('refuses to ghost when the native window API is unavailable', async () => {
    const ghost = new GhostBrowserController({ platform: 'win32', adapter: async () => null, statePath: async () => statePath, nonce: () => NONCE });
    ghost.setEnabled(true);
    expect(await ghost.nativeAvailable()).toBe(false);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 1, role: 'chatgpt-bg' }], DISPLAYS);
    expect(ghost.pendingGhostStampRequest(BROWSER)).toBeNull();
    expect(ghost.status().supported).toBe(false);
  });
});

describe('Win32 ghost flags and coordinates', () => {
  it('saves the original before moving, then hides, strips taskbar/Alt+Tab and parks >= 1280x850 off-screen', async () => {
    const owned: FakeWindow = { hwnd: 401, pid: 11, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 8)} Gemini`,
      rect: { x: 10, y: 20, width: 800, height: 600 }, exStyle: WS_EX_APPWINDOW | 0x100 };
    const { adapter, calls } = fakeAdapter([owned]);
    let savedBeforeFirstMove: { windows: Array<Record<string, unknown>> } | 'missing' | null = null;
    const wrapped: Adapter = { ...adapter, showWindow: (hwnd, command) => {
      if (savedBeforeFirstMove === null) {
        try { savedBeforeFirstMove = JSON.parse(readFileSync(statePath, 'utf8')); } catch { savedBeforeFirstMove = 'missing'; }
      }
      adapter.showWindow(hwnd, command);
    } };
    const ghost = controller(wrapped);
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 8, role: 'gemini' }], DISPLAYS);
    ghost.pendingGhostStampRequest(BROWSER);
    await ghost.applyStampedGhostWindows(BROWSER, NONCE, [8], DISPLAYS);
    expect(savedBeforeFirstMove).not.toBe('missing');
    const saved = savedBeforeFirstMove as unknown as { windows: Array<Record<string, unknown>> };
    expect(saved.windows[0]).toMatchObject({ hwnd: 401, pid: 11, className: 'Chrome_WidgetWin_1', browserId: BROWSER, windowId: 8,
      role: 'gemini', normalRect: { x: 10, y: 20, width: 800, height: 600 }, maximized: false, exStyle: WS_EX_APPWINDOW | 0x100 });
    const expectedStyle = ((WS_EX_APPWINDOW | 0x100) & ~WS_EX_APPWINDOW | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) >>> 0;
    expect(calls.slice(0, 4)).toEqual([
      ['showWindow', 401, SW_HIDE],
      ['setExStyle', 401, expectedStyle],
      ['setWindowPos', 401, HWND_BOTTOM, 1920 + 2560 + 120, 0, 1280, 850, SWP_NOACTIVATE | SWP_FRAMECHANGED],
      ['showWindow', 401, SW_SHOWNOACTIVATE]
    ]);
    expect(GWL_EXSTYLE).toBe(-20);
    expect(owned.exStyle & WS_EX_APPWINDOW).toBe(0);
  });

  it('keeps a larger window size and scales the desktop minimum by DPI', () => {
    expect(ghostTargetRect({ x: 0, y: 0, width: 1600, height: 1000 }, DISPLAYS)).toEqual({ x: 4600, y: 0, width: 1600, height: 1000 });
    const hiDpi: Display[] = [{ bounds: { x: 0, y: 0, width: 3840, height: 2160 }, workArea: { x: 0, y: 40, width: 3840, height: 2080 }, primary: true, scaleFactor: 1.5 }];
    expect(ghostTargetRect({ x: 0, y: 0, width: 800, height: 600 }, hiDpi)).toEqual({ x: 3960, y: 40, width: 1920, height: 1275 });
  });

  it('re-ghosts on the known handle when Chrome reports a ghost minimized again', async () => {
    const owned: FakeWindow = { hwnd: 402, pid: 12, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 3)} x`,
      rect: { x: 0, y: 0, width: 1300, height: 900 }, exStyle: 0 };
    const { adapter, calls } = fakeAdapter([owned]);
    const ghost = controller(adapter);
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 3, role: 'chatgpt-bg' }], DISPLAYS);
    ghost.pendingGhostStampRequest(BROWSER);
    await ghost.applyStampedGhostWindows(BROWSER, NONCE, [3], DISPLAYS);
    calls.length = 0;
    expect(await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 3, role: 'chatgpt-bg', state: 'minimized' }], DISPLAYS))
      .toEqual({ restored: 0, reghosted: 1, dropped: 0 });
    expect(calls[0]).toEqual(['showWindow', 402, SW_HIDE]);
  });

  it('keeps ghosts past the new rightmost edge when a monitor is added', async () => {
    const owned: FakeWindow = { hwnd: 403, pid: 12, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 3)} x`,
      rect: { x: 0, y: 0, width: 1300, height: 900 }, exStyle: 0 };
    const { adapter, calls } = fakeAdapter([owned]);
    const ghost = controller(adapter);
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 3, role: 'chatgpt-bg' }], [DISPLAYS[0]!]);
    ghost.pendingGhostStampRequest(BROWSER);
    await ghost.applyStampedGhostWindows(BROWSER, NONCE, [3], [DISPLAYS[0]!]);
    expect(owned.rect.x).toBe(1920 + 120);
    calls.length = 0;
    expect(await ghost.reposition(DISPLAYS)).toBe(1);
    expect(calls).toEqual([['setWindowPos', 403, HWND_BOTTOM, 4600, 0, 1300, 900, SWP_NOACTIVATE]]);
  });
});

describe('restore and monitor clamping', () => {
  it('clamps a rect from an unplugged monitor back into the primary work area', () => {
    expect(clampRectToWorkAreas({ x: 6000, y: 300, width: 1000, height: 800 }, DISPLAYS)).toEqual({ x: 920, y: 240, width: 1000, height: 800 });
    expect(clampRectToWorkAreas({ x: 2000, y: 100, width: 1000, height: 800 }, DISPLAYS)).toEqual({ x: 2000, y: 100, width: 1000, height: 800 });
    expect(clampRectToWorkAreas({ x: -50, y: -50, width: 3000, height: 2000 }, [DISPLAYS[0]!])).toEqual({ x: 0, y: 0, width: 1920, height: 1040 });
  });

  it('translates GetWindowPlacement workspace coordinates past a top/left taskbar', () => {
    const topTaskbar: Display[] = [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 60, y: 40, width: 1860, height: 1040 }, primary: true }];
    expect(workspaceToScreen({ x: 100, y: 100, width: 800, height: 600 }, topTaskbar)).toEqual({ x: 160, y: 140, width: 800, height: 600 });
  });

  it('restoreAll restores maximized windows, activates on request and clears ghost-windows.json', async () => {
    const owned: FakeWindow = { hwnd: 501, pid: 13, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 2)} Gemini`,
      rect: { x: 5000, y: 100, width: 1200, height: 900 }, maximized: true, exStyle: 0 };
    const { adapter, calls } = fakeAdapter([owned]);
    const ghost = controller(adapter);
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 2, role: 'gemini' }], DISPLAYS);
    ghost.pendingGhostStampRequest(BROWSER);
    await ghost.applyStampedGhostWindows(BROWSER, NONCE, [2], DISPLAYS);
    calls.length = 0;
    ghost.setEnabled(false);
    expect(await ghost.restoreAll(DISPLAYS, { activate: true })).toBe(1);
    expect(calls).toEqual([
      ['showWindow', 501, SW_HIDE],
      ['setExStyle', 501, 0],
      ['setWindowPos', 501, 0, 720, 100, 1200, 900, SWP_FRAMECHANGED],
      ['showWindow', 501, SW_SHOWMAXIMIZED],
      ['setForegroundWindow', 501]
    ]);
    await expect(readFile(statePath, 'utf8')).rejects.toThrow();
  });

  it('Show chat restores just one ghost and keeps it visible for the peek window', async () => {
    let now = 1_000_000;
    const owned: FakeWindow = { hwnd: 511, pid: 13, className: 'Chrome_WidgetWin_1', title: `${ghostMarker(NONCE, 2)} ChatGPT`,
      rect: { x: 100, y: 100, width: 1300, height: 900 }, exStyle: 0 };
    const { adapter, calls } = fakeAdapter([owned]);
    const ghost = new GhostBrowserController({ platform: 'win32', adapter: async () => adapter, statePath: async () => statePath,
      nonce: () => NONCE, sleep: async () => undefined, matchAttempts: 1, now: () => now });
    ghost.setEnabled(true);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 2, role: 'chatgpt-bg' }], DISPLAYS);
    ghost.pendingGhostStampRequest(BROWSER);
    await ghost.applyStampedGhostWindows(BROWSER, NONCE, [2], DISPLAYS);
    calls.length = 0;
    expect(await ghost.restoreWindow('otherbrowser000000', 2, DISPLAYS)).toBe(false);
    expect(await ghost.restoreWindow(BROWSER, 2, DISPLAYS)).toBe(true);
    expect(calls).toContainEqual(['showWindow', 511, SW_SHOWNOACTIVATE]);
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 2, role: 'chatgpt-bg' }], DISPLAYS);
    expect(ghost.pendingGhostStampRequest(BROWSER)).toBeNull();
    now += GHOST_PEEK_MS + 1;
    await ghost.noteBrowserOwnedWindows(BROWSER, [{ windowId: 2, role: 'chatgpt-bg' }], DISPLAYS);
    expect(ghost.pendingGhostStampRequest(BROWSER)?.windows).toEqual([{ windowId: 2, role: 'chatgpt-bg' }]);
  });
});

describe('startup orphan recovery', () => {
  async function writeLedger(records: unknown[]) {
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(statePath, JSON.stringify({ version: 1, windows: records }), 'utf8');
  }
  const record = (hwnd: number, pid: number) => ({ hwnd, pid, className: 'Chrome_WidgetWin_1', browserId: BROWSER, windowId: hwnd,
    role: 'gemini', normalRect: { x: 100, y: 100, width: 900, height: 700 }, maximized: false, exStyle: WS_EX_APPWINDOW, ghostedAt: 1 });

  it('restores live orphans when Ghost Mode is off and drops reused or dead handles', async () => {
    await writeLedger([record(601, 20), record(602, 21), record(603, 22)]);
    const windows: FakeWindow[] = [
      { hwnd: 601, pid: 20, className: 'Chrome_WidgetWin_1', title: 'Gemini', rect: { x: 4600, y: 0, width: 1280, height: 850 }, exStyle: WS_EX_TOOLWINDOW },
      // Handle reused by another process: never touched.
      { hwnd: 602, pid: 99, className: 'Chrome_WidgetWin_1', title: 'Personal', rect: { x: 0, y: 0, width: 900, height: 700 }, exStyle: 0 }
    ];
    const { adapter, calls } = fakeAdapter(windows);
    const ghost = controller(adapter);
    expect(await ghost.recoverOrphanedOnStartup(false, DISPLAYS)).toEqual({ restored: 1, adopted: 0, dropped: 2 });
    expect(calls.every(call => call[1] === 601)).toBe(true);
    expect(calls).toContainEqual(['setWindowPos', 601, 0, 100, 100, 900, 700, SWP_FRAMECHANGED | SWP_NOACTIVATE]);
    await expect(readFile(statePath, 'utf8')).rejects.toThrow();
  });

  it('adopts live orphans as ghosts when Ghost Mode stays on', async () => {
    await writeLedger([record(701, 30)]);
    const { adapter, calls } = fakeAdapter([{ hwnd: 701, pid: 30, className: 'Chrome_WidgetWin_1', title: 'Gemini', rect: { x: 4600, y: 0, width: 1280, height: 850 }, exStyle: WS_EX_TOOLWINDOW }]);
    const ghost = controller(adapter);
    expect(await ghost.recoverOrphanedOnStartup(true, DISPLAYS)).toEqual({ restored: 0, adopted: 1, dropped: 0 });
    expect(calls).toEqual([]);
    expect(ghost.isGhosted(BROWSER, 701)).toBe(true);
    expect(JSON.parse(await readFile(statePath, 'utf8')).windows).toHaveLength(1);
  });
});

describe('Gemini quota autopilot target selection', () => {
  it('switches only within the same tier, never crosses Pro <-> Ultra, and never retries exhausted slots', async () => {
    const { selectGeminiQuotaAutopilotTarget } = await import('../src/main/bridge.js');
    const slots = [
      { id: 'slot-ultra000000001', tier: 'ultra' as const, valid: true, active: true },
      { id: 'slot-pro00000000001', tier: 'pro' as const, valid: true, active: true },
      { id: 'slot-pro00000000002', tier: 'pro' as const, valid: true, active: false },
      { id: 'slot-pro00000000003', tier: 'pro' as const, valid: false, active: false },
      { id: 'slot-pro00000000004', tier: 'pro' as const, valid: true, active: false }
    ];
    expect(selectGeminiQuotaAutopilotTarget(slots, 'slot-pro00000000001', 'pro', [])?.id).toBe('slot-pro00000000002');
    expect(selectGeminiQuotaAutopilotTarget(slots, 'slot-pro00000000001', 'pro', ['slot-pro00000000002'])?.id).toBe('slot-pro00000000004');
    // Pro exhausted everywhere: no silent jump to Ultra.
    expect(selectGeminiQuotaAutopilotTarget(slots, 'slot-pro00000000001', 'pro', ['slot-pro00000000002', 'slot-pro00000000004'])).toBeNull();
    // Ultra has no second Ultra slot: no silent downgrade to Pro.
    expect(selectGeminiQuotaAutopilotTarget(slots, 'slot-ultra000000001', 'ultra', [])).toBeNull();
    // Unknown source tier: never guess.
    expect(selectGeminiQuotaAutopilotTarget(slots, 'slot-pro00000000001', null, [])).toBeNull();
    // The source itself is never a target, even if not yet marked exhausted.
    expect(selectGeminiQuotaAutopilotTarget([slots[1]!], 'slot-pro00000000001', 'pro', [])).toBeNull();
  });
});
