/**
 * Win32 Ghost Browser Mode: hides GemForge-owned browser windows off-screen and out of the taskbar
 * and Alt+Tab while they stay in Chrome's `normal` window state (>= 1280x850 CSS px), so Gemini's
 * Angular app and ChatGPT keep rendering at full speed.
 *
 * Security invariant: a native window is only ever touched when its title carries the active,
 * single-use cryptographic marker `[GF-GHOST:<nonce>:<windowId>]` that the paired extension stamped
 * on its own provider tab for that exact request, AND its class is a browser top-level class. A
 * window's class alone (every Chrome/Electron/CoS window is `Chrome_WidgetWin_1`) is never enough.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { GhostBrowserStatus, GhostWindowRole } from '../shared/types.js';

export const GHOST_WINDOW_CLASSES = ['Chrome_WidgetWin_1', 'MozillaWindowClass'] as const;
export const GHOST_ROLES: readonly GhostWindowRole[] = ['gemini', 'chatgpt-bg', 'chatgpt-main'];
export const GHOST_MIN_WIDTH = 1280;
export const GHOST_MIN_HEIGHT = 850;
export const GHOST_OFFSCREEN_GAP = 120;
export const GHOST_STAMP_TTL_MS = 20_000;
const GHOST_RETRY_BASE_MS = 15_000;
const GHOST_RETRY_MAX_MS = 5 * 60_000;
const GHOST_OWNED_STALE_MS = 2 * 60_000;
/** A window the person asked to see stays visible at least this long (and while focused). */
export const GHOST_PEEK_MS = 2 * 60_000;
const GHOST_MAX_WINDOWS = 64;

// Win32 constants.
export const SW_HIDE = 0;
export const SW_SHOWNORMAL = 1;
export const SW_SHOWMAXIMIZED = 3;
export const SW_SHOWNOACTIVATE = 4;
export const SW_SHOWMINNOACTIVE = 7;
export const GWL_EXSTYLE = -20;
export const WS_EX_TOOLWINDOW = 0x80;
export const WS_EX_APPWINDOW = 0x40000;
export const WS_EX_NOACTIVATE = 0x08000000;
export const HWND_TOP = 0;
export const HWND_BOTTOM = 1;
export const SWP_NOACTIVATE = 0x10;
export const SWP_FRAMECHANGED = 0x20;

export interface GhostRect { x: number; y: number; width: number; height: number }
export interface GhostDisplay { bounds: GhostRect; workArea: GhostRect; primary?: boolean; scaleFactor?: number }

/** The few user32 calls Ghost Mode needs; injectable so tests never load a DLL. */
export interface GhostWin32Adapter {
  /** Top-level windows of exactly this class (FindWindowExW iteration over the desktop). */
  findTopLevelWindows(className: string): number[];
  getWindowText(hwnd: number): string;
  getClassName(hwnd: number): string;
  getProcessId(hwnd: number): number;
  isWindow(hwnd: number): boolean;
  getWindowRect(hwnd: number): GhostRect | null;
  getPlacement(hwnd: number): { normalRect: GhostRect; maximized: boolean; minimized: boolean } | null;
  getExStyle(hwnd: number): number;
  setExStyle(hwnd: number, value: number): void;
  showWindow(hwnd: number, command: number): void;
  setWindowPos(hwnd: number, insertAfter: number, x: number, y: number, width: number, height: number, flags: number): void;
  setForegroundWindow(hwnd: number): void;
  /** SetWindowPlacement(showCmd=SW_HIDE, rcNormalPosition=rect): moves a hidden maximized window's restore rect. */
  setNormalPlacement?(hwnd: number, rect: GhostRect): void;
}

export interface GhostRecord {
  hwnd: number;
  pid: number;
  className: string;
  browserId: string;
  windowId: number;
  role: GhostWindowRole;
  normalRect: GhostRect;
  maximized: boolean;
  exStyle: number;
  ghostedAt: number;
}

export interface OwnedGhostWindow { windowId: number; role: GhostWindowRole; state?: string; focused?: boolean }
export interface GhostStampRequest { nonce: string; windows: Array<{ windowId: number; role: GhostWindowRole }> }

export function ghostMarker(nonce: string, windowId: number): string {
  return `[GF-GHOST:${nonce}:${windowId}]`;
}

const key = (browserId: string, windowId: number): string => `${browserId}:${windowId}`;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const validRect = (value: unknown): value is GhostRect => {
  const rect = value as GhostRect;
  return !!rect && finite(rect.x) && finite(rect.y) && finite(rect.width) && finite(rect.height) && rect.width > 0 && rect.height > 0;
};

/** Validates the extension's owned-window report; anything malformed is dropped, never guessed. */
export function parseOwnedGhostWindows(raw: unknown, allowedRoles: readonly GhostWindowRole[] = GHOST_ROLES): OwnedGhostWindow[] | null {
  if (!Array.isArray(raw) || raw.length > GHOST_MAX_WINDOWS) return null;
  const out: OwnedGhostWindow[] = [];
  for (const entry of raw) {
    const item = entry as Record<string, unknown> | null;
    if (!item || typeof item !== 'object') continue;
    const windowId = item['windowId'];
    const role = item['role'];
    if (!Number.isInteger(windowId) || (windowId as number) < 0 || (windowId as number) > 0x7fffffff) continue;
    if (typeof role !== 'string' || !allowedRoles.includes(role as GhostWindowRole)) continue;
    if (out.some(window => window.windowId === windowId)) continue;
    const state = typeof item['state'] === 'string' ? (item['state'] as string).slice(0, 20) : undefined;
    out.push({ windowId: windowId as number, role: role as GhostWindowRole, ...(state ? { state } : {}),
      ...(item['focused'] === true ? { focused: true } : {}) });
  }
  return out;
}

function intersection(a: GhostRect, b: GhostRect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * GetWindowPlacement's rcNormalPosition is in workspace coordinates: offset by the work area of
 * the window's monitor (a top/left taskbar). Translate to screen coordinates.
 */
export function workspaceToScreen(rect: GhostRect, displays: readonly GhostDisplay[]): GhostRect {
  let best: GhostDisplay | null = null;
  let bestArea = 0;
  for (const display of displays) {
    const offsetX = display.workArea.x - display.bounds.x, offsetY = display.workArea.y - display.bounds.y;
    const area = intersection({ ...rect, x: rect.x + offsetX, y: rect.y + offsetY }, display.bounds);
    if (area > bestArea) { best = display; bestArea = area; }
  }
  const display = best ?? displays.find(item => item.primary) ?? displays[0];
  if (!display) return rect;
  return { ...rect, x: rect.x + display.workArea.x - display.bounds.x, y: rect.y + display.workArea.y - display.bounds.y };
}

/** Keeps a restored window fully inside a visible work area (monitor unplugged, resolution changed). */
export function clampRectToWorkAreas(rect: GhostRect, displays: readonly GhostDisplay[]): GhostRect {
  if (!displays.length) return rect;
  const primary = displays.find(display => display.primary) ?? displays[0]!;
  let best: GhostDisplay | null = null;
  let bestArea = 0;
  for (const display of displays) {
    const area = intersection(rect, display.workArea);
    if (area > bestArea) { best = display; bestArea = area; }
  }
  // Mostly off every monitor: bring it home to the primary work area.
  const area = best && bestArea * 2 >= rect.width * rect.height ? best.workArea : primary.workArea;
  const width = Math.min(rect.width, area.width);
  const height = Math.min(rect.height, area.height);
  const x = Math.min(Math.max(rect.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(rect.y, area.y), area.y + area.height - height);
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** Where a ghost window goes: right of every monitor, primary work-area top, never smaller than desktop layout. */
export function ghostTargetRect(normalRect: GhostRect, displays: readonly GhostDisplay[]): GhostRect {
  const primary = displays.find(display => display.primary) ?? displays[0];
  const maxRight = Math.max(0, ...displays.map(display => display.bounds.x + display.bounds.width));
  const scale = Math.max(1, ...displays.map(display => finite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1));
  return {
    x: maxRight + GHOST_OFFSCREEN_GAP,
    y: primary?.workArea.y ?? 0,
    width: Math.max(Math.round(normalRect.width), Math.round(GHOST_MIN_WIDTH * scale)),
    height: Math.max(Math.round(normalRect.height), Math.round(GHOST_MIN_HEIGHT * scale))
  };
}

function parseRecords(raw: unknown): GhostRecord[] {
  const list = (raw as { windows?: unknown } | null)?.windows;
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is GhostRecord => {
    const record = item as GhostRecord;
    return !!record && Number.isInteger(record.hwnd) && record.hwnd > 0 && Number.isInteger(record.pid) &&
      typeof record.className === 'string' && (GHOST_WINDOW_CLASSES as readonly string[]).includes(record.className) &&
      typeof record.browserId === 'string' && Number.isInteger(record.windowId) && GHOST_ROLES.includes(record.role) &&
      validRect(record.normalRect) && typeof record.maximized === 'boolean' && finite(record.exStyle) && finite(record.ghostedAt);
  }).slice(0, GHOST_MAX_WINDOWS);
}

export interface GhostBrowserControllerOptions {
  platform?: NodeJS.Platform;
  /** Resolves the native adapter; null means unavailable (ghosting is then refused). */
  adapter?: () => Promise<GhostWin32Adapter | null>;
  /** Absolute path of `<userData>/state/ghost-windows.json`; null disables persistence (and ghosting). */
  statePath?: () => Promise<string | null>;
  now?: () => number;
  nonce?: () => string;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for Chrome to propagate a stamped tab title to its native window title. */
  matchAttempts?: number;
  matchIntervalMs?: number;
  /** Called after the set of ghosted windows changed (ghosted, restored, or found dead). */
  onChanged?: () => void;
}

/** How a restored window comes back: focused, shown without focus, or as it would have been without Ghost Mode. */
type RestoreMode = 'activate' | 'show' | 'quiet';

export class GhostBrowserController {
  readonly supported: boolean;
  private enabledState = false;
  private nativeState: 'unknown' | 'ok' | 'failed' = 'unknown';
  private readonly records = new Map<string, GhostRecord>();
  private readonly owned = new Map<string, { seenAt: number; windows: Map<number, OwnedGhostWindow> }>();
  private readonly pending = new Map<string, { nonce: string; windows: Map<number, GhostWindowRole>; expiresAt: number }>();
  private readonly retries = new Map<string, { failures: number; nextAt: number }>();
  private adapterPromise: Promise<GhostWin32Adapter | null> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly options: Required<Omit<GhostBrowserControllerOptions, 'platform'>>;

  constructor(options: GhostBrowserControllerOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.supported = platform === 'win32';
    this.options = {
      adapter: options.adapter ?? (() => loadWin32GhostAdapter()),
      statePath: options.statePath ?? defaultGhostStatePath,
      now: options.now ?? Date.now,
      nonce: options.nonce ?? (() => randomBytes(16).toString('hex')),
      sleep: options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
      matchAttempts: options.matchAttempts ?? 15,
      matchIntervalMs: options.matchIntervalMs ?? 100,
      onChanged: options.onChanged ?? (() => undefined)
    };
  }

  get enabled(): boolean { return this.supported && this.enabledState; }

  /** One serialized owner for every native mutation and its ledger write; reports ghost-set changes. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const wrapped = async (): Promise<T> => {
      const before = [...this.records.keys()].join('|');
      try { return await work(); }
      finally { if ([...this.records.keys()].join('|') !== before) this.options.onChanged(); }
    };
    const run = this.queue.then(wrapped, wrapped);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private adapter(): Promise<GhostWin32Adapter | null> {
    if (!this.supported) return Promise.resolve(null);
    this.adapterPromise ??= this.options.adapter().catch(() => null).then(adapter => {
      this.nativeState = adapter ? 'ok' : 'failed';
      return adapter;
    });
    return this.adapterPromise;
  }

  /** Whether the Win32 window API actually loaded; the extension keeps minimizing otherwise. */
  async nativeAvailable(): Promise<boolean> {
    return (await this.adapter()) !== null;
  }

  private async persist(): Promise<boolean> {
    const file = await this.options.statePath().catch(() => null);
    if (!file) return false;
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (!this.records.size) {
      await fs.rm(file, { force: true });
      return true;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ version: 1, windows: [...this.records.values()] }, null, 2), 'utf8');
    await fs.rename(tmp, file);
    return true;
  }

  setEnabled(enabled: boolean): void {
    this.enabledState = enabled;
    if (!enabled) { this.pending.clear(); this.retries.clear(); }
  }

  isGhosted(browserId: string, windowId: number): boolean { return this.records.has(key(browserId, windowId)); }
  ghostRecords(): GhostRecord[] { return [...this.records.values()]; }
  ghostedWindowIds(browserId: string): number[] {
    return [...this.records.values()].filter(record => record.browserId === browserId).map(record => record.windowId);
  }

  status(): GhostBrowserStatus {
    const now = this.options.now();
    const windows: GhostBrowserStatus['windows'] = [];
    for (const [browserId, entry] of this.owned) {
      if (now - entry.seenAt > GHOST_OWNED_STALE_MS) continue;
      for (const window of entry.windows.values())
        windows.push({ browserId, windowId: window.windowId, role: window.role, ghosted: this.records.has(key(browserId, window.windowId)) });
    }
    for (const record of this.records.values()) {
      if (!windows.some(window => window.browserId === record.browserId && window.windowId === record.windowId))
        windows.push({ browserId: record.browserId, windowId: record.windowId, role: record.role, ghosted: true });
    }
    return {
      supported: this.supported && this.nativeState !== 'failed',
      enabled: this.enabled,
      ghostedCount: this.records.size,
      ownedCount: windows.length,
      windows
    };
  }

  /**
   * The extension's authoritative list of this browser's GemForge-owned windows. A ghosted window
   * that is no longer owned (a personal tab joined it, a sign-in page took it over, it closed) is
   * restored at once; a ghosted window Chrome minimized again is re-ghosted on its known handle;
   * a record whose native window is gone (any browser) is dropped.
   */
  noteBrowserOwnedWindows(browserId: string, windows: readonly OwnedGhostWindow[], displays: readonly GhostDisplay[]): Promise<{ restored: number; reghosted: number; dropped: number }> {
    this.owned.set(browserId, { seenAt: this.options.now(), windows: new Map(windows.map(window => [window.windowId, window])) });
    if (!this.records.size) return Promise.resolve({ restored: 0, reghosted: 0, dropped: 0 });
    return this.serial(async () => {
      const adapter = await this.adapter();
      const reported = new Map((this.owned.get(browserId)?.windows ?? new Map<number, OwnedGhostWindow>()));
      let restored = 0, reghosted = 0, dropped = 0;
      for (const record of [...this.records.values()]) {
        const id = key(record.browserId, record.windowId);
        if (!adapter || !this.sameWindow(adapter, record)) { this.records.delete(id); dropped++; continue; }
        if (record.browserId !== browserId) continue;
        const window = reported.get(record.windowId);
        if (!window) {
          if (await this.restoreRecord(adapter, record, displays, 'quiet')) restored++;
          continue;
        }
        if (this.enabled && window.state === 'minimized') {
          this.applyGhost(adapter, record.hwnd, record.exStyle, record.normalRect, record.maximized, displays);
          reghosted++;
        }
      }
      if (restored || dropped) await this.persist().catch(() => false);
      return { restored, reghosted, dropped };
    });
  }

  /** A single-use stamp request for this browser's owned windows that are not ghosted yet. */
  pendingGhostStampRequest(browserId: string): GhostStampRequest | null {
    if (!this.enabled || this.nativeState === 'failed') return null;
    const now = this.options.now();
    const current = this.pending.get(browserId);
    if (current && current.expiresAt > now) return null;
    if (current) {
      this.pending.delete(browserId);
      for (const windowId of current.windows.keys()) this.noteFailure(key(browserId, windowId), now);
    }
    const owned = this.owned.get(browserId);
    if (!owned || now - owned.seenAt > GHOST_OWNED_STALE_MS) return null;
    // The window the person is looking at right now is never taken away from them.
    const due = [...owned.windows.values()].filter(window => {
      const id = key(browserId, window.windowId);
      return window.focused !== true && !this.records.has(id) && (this.retries.get(id)?.nextAt ?? 0) <= now;
    });
    if (!due.length) return null;
    const nonce = this.options.nonce();
    if (!/^[a-f0-9]{32,64}$/.test(nonce)) return null;
    this.pending.set(browserId, { nonce, windows: new Map(due.map(window => [window.windowId, window.role])), expiresAt: now + GHOST_STAMP_TTL_MS });
    return { nonce, windows: due.map(window => ({ windowId: window.windowId, role: window.role })) };
  }

  private noteFailure(id: string, now: number): void {
    const failures = (this.retries.get(id)?.failures ?? 0) + 1;
    this.retries.set(id, { failures, nextAt: now + Math.min(GHOST_RETRY_MAX_MS, GHOST_RETRY_BASE_MS * 2 ** (failures - 1)) });
  }

  /**
   * The extension reports its stamped titles are live. Consume the nonce (exactly once, for exactly
   * this browser), find each window by its marker + browser class, save, then ghost it.
   */
  applyStampedGhostWindows(browserId: string, nonce: unknown, windowIds: unknown, displays: readonly GhostDisplay[]): Promise<{ ok: boolean; ghosted: number[] }> {
    const request = this.pending.get(browserId);
    const now = this.options.now();
    if (!request || typeof nonce !== 'string' || nonce.length !== request.nonce.length ||
        !timingSafeEqual(Buffer.from(nonce), Buffer.from(request.nonce)) || request.expiresAt <= now) {
      return Promise.resolve({ ok: false, ghosted: [] });
    }
    this.pending.delete(browserId);
    const wanted = (Array.isArray(windowIds) ? windowIds : [])
      .filter((id): id is number => Number.isInteger(id) && request.windows.has(id as number))
      .filter((id, index, list) => list.indexOf(id) === index);
    for (const windowId of request.windows.keys())
      if (!wanted.includes(windowId)) this.noteFailure(key(browserId, windowId), now);
    if (!wanted.length || !this.enabled || !displays.length) return Promise.resolve({ ok: true, ghosted: [] });
    return this.serial(async () => {
      const adapter = await this.adapter();
      if (!adapter || !this.enabled) return { ok: true, ghosted: [] };
      const found = await this.findStamped(adapter, request.nonce, wanted);
      const ghosted: number[] = [];
      for (const windowId of wanted) {
        const hwnd = found.get(windowId);
        const id = key(browserId, windowId);
        if (!hwnd || this.records.has(id) || [...this.records.values()].some(record => record.hwnd === hwnd)) {
          if (!hwnd) this.noteFailure(id, this.options.now());
          continue;
        }
        if (await this.ghostWindow(adapter, hwnd, browserId, windowId, request.windows.get(windowId)!, displays)) {
          ghosted.push(windowId);
          this.retries.delete(id);
        } else this.noteFailure(id, this.options.now());
      }
      return { ok: true, ghosted };
    });
  }

  /** Marker + class proof. A marker seen on two windows is ambiguous and matches neither. */
  private async findStamped(adapter: GhostWin32Adapter, nonce: string, windowIds: number[]): Promise<Map<number, number>> {
    const found = new Map<number, number>();
    for (let attempt = 0; attempt < this.options.matchAttempts; attempt++) {
      const hits = new Map<number, number[]>();
      for (const className of GHOST_WINDOW_CLASSES) {
        for (const hwnd of adapter.findTopLevelWindows(className)) {
          if (adapter.getClassName(hwnd) !== className) continue;
          const title = adapter.getWindowText(hwnd);
          if (!title.includes(`[GF-GHOST:${nonce}:`)) continue;
          for (const windowId of windowIds) {
            if (title.includes(ghostMarker(nonce, windowId))) hits.set(windowId, [...(hits.get(windowId) ?? []), hwnd]);
          }
        }
      }
      for (const [windowId, hwnds] of hits) if (hwnds.length === 1) found.set(windowId, hwnds[0]!);
      if (windowIds.every(windowId => found.has(windowId))) break;
      if (attempt + 1 < this.options.matchAttempts) await this.options.sleep(this.options.matchIntervalMs);
    }
    return found;
  }

  private sameWindow(adapter: GhostWin32Adapter, record: GhostRecord): boolean {
    return adapter.isWindow(record.hwnd) && adapter.getClassName(record.hwnd) === record.className &&
      adapter.getProcessId(record.hwnd) === record.pid;
  }

  private async ghostWindow(adapter: GhostWin32Adapter, hwnd: number, browserId: string, windowId: number,
    role: GhostWindowRole, displays: readonly GhostDisplay[]): Promise<boolean> {
    const className = adapter.getClassName(hwnd);
    if (!(GHOST_WINDOW_CLASSES as readonly string[]).includes(className) || !adapter.isWindow(hwnd)) return false;
    const pid = adapter.getProcessId(hwnd);
    const placement = adapter.getPlacement(hwnd);
    const rect = adapter.getWindowRect(hwnd);
    if (!pid || !placement) return false;
    const normalRect = !placement.maximized && !placement.minimized && rect && validRect(rect)
      ? rect : workspaceToScreen(placement.normalRect, displays);
    if (!validRect(normalRect)) return false;
    const exStyle = adapter.getExStyle(hwnd) >>> 0;
    const record: GhostRecord = { hwnd, pid, className, browserId, windowId, role, normalRect,
      maximized: placement.maximized, exStyle, ghostedAt: this.options.now() };
    this.records.set(key(browserId, windowId), record);
    // Saved BEFORE anything moves: a crash after this point is recoverable on next start.
    if (!await this.persist().catch(() => false)) {
      this.records.delete(key(browserId, windowId));
      return false;
    }
    this.applyGhost(adapter, hwnd, exStyle, normalRect, placement.maximized, displays);
    return true;
  }

  private applyGhost(adapter: GhostWin32Adapter, hwnd: number, exStyle: number, normalRect: GhostRect,
    maximized: boolean, displays: readonly GhostDisplay[]): void {
    const target = ghostTargetRect(normalRect, displays);
    const flags = SWP_NOACTIVATE | SWP_FRAMECHANGED;
    adapter.showWindow(hwnd, SW_HIDE);
    adapter.setExStyle(hwnd, ((exStyle & ~WS_EX_APPWINDOW) | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) >>> 0);
    adapter.setWindowPos(hwnd, HWND_BOTTOM, target.x, target.y, target.width, target.height, flags);
    // A hidden maximized window would un-maximize to its old restore rect (one visible frame): move that rect too.
    if (maximized) adapter.setNormalPlacement?.(hwnd, target);
    adapter.showWindow(hwnd, SW_SHOWNOACTIVATE);
    // SW_SHOWNOACTIVATE leaves a maximized/minimized window at its normal rect: re-assert the ghost rect.
    if (maximized || adapter.getPlacement(hwnd)?.minimized)
      adapter.setWindowPos(hwnd, HWND_BOTTOM, target.x, target.y, target.width, target.height, flags);
  }

  private async restoreRecord(adapter: GhostWin32Adapter, record: GhostRecord, displays: readonly GhostDisplay[], mode: RestoreMode): Promise<boolean> {
    this.records.delete(key(record.browserId, record.windowId));
    if (!this.sameWindow(adapter, record)) return false;
    const rect = clampRectToWorkAreas(record.normalRect, displays);
    const activate = mode === 'activate';
    adapter.showWindow(record.hwnd, SW_HIDE);
    // Exactly the style it had before Ghost Mode touched it.
    adapter.setExStyle(record.hwnd, record.exStyle >>> 0);
    adapter.setWindowPos(record.hwnd, HWND_TOP, rect.x, rect.y, rect.width, rect.height,
      SWP_FRAMECHANGED | (activate ? 0 : SWP_NOACTIVATE));
    // Quiet: the app's background window goes back to being minimized, as it was before Ghost Mode.
    const command = record.maximized && mode !== 'quiet' ? SW_SHOWMAXIMIZED
      : activate ? SW_SHOWNORMAL
        : mode === 'quiet' && record.role === 'chatgpt-bg' ? SW_SHOWMINNOACTIVE
          : record.maximized ? SW_SHOWMAXIMIZED : SW_SHOWNOACTIVATE;
    adapter.showWindow(record.hwnd, command);
    if (activate) adapter.setForegroundWindow(record.hwnd);
    return true;
  }

  /** Every ghost back on a visible monitor, taskbar and Alt+Tab; clears ghost-windows.json. */
  restoreAll(displays: readonly GhostDisplay[], options: { activate?: boolean } = {}): Promise<number> {
    this.pending.clear();
    return this.serial(async () => {
      const records = [...this.records.values()];
      if (!records.length) return 0;
      const adapter = await this.adapter();
      let restored = 0;
      for (const record of records) {
        const mode: RestoreMode = options.activate === true && restored === 0 ? 'activate' : 'quiet';
        if (adapter && await this.restoreRecord(adapter, record, displays, mode)) restored++;
        else this.records.delete(key(record.browserId, record.windowId));
      }
      await this.persist().catch(() => false);
      return restored;
    });
  }

  /**
   * The person asked to see a chat in one ghosted window (Show chat, approval): show just that
   * window, and keep it visible for at least GHOST_PEEK_MS and while it stays focused.
   */
  restoreWindow(browserId: string, windowId: unknown, displays: readonly GhostDisplay[]): Promise<boolean> {
    if (!Number.isInteger(windowId)) return Promise.resolve(false);
    const id = key(browserId, windowId as number);
    return this.serial(async () => {
      const record = this.records.get(id);
      if (!record) return false;
      const adapter = await this.adapter();
      const shown = !!adapter && await this.restoreRecord(adapter, record, displays, 'show');
      this.records.delete(id);
      this.retries.set(id, { failures: 0, nextAt: this.options.now() + GHOST_PEEK_MS });
      await this.persist().catch(() => false);
      return shown;
    });
  }

  /** Monitors changed: keep every ghost right of the (new) rightmost monitor edge. */
  reposition(displays: readonly GhostDisplay[]): Promise<number> {
    if (!this.records.size || !displays.length) return Promise.resolve(0);
    return this.serial(async () => {
      const adapter = await this.adapter();
      let moved = 0;
      for (const record of [...this.records.values()]) {
        if (!adapter || !this.sameWindow(adapter, record)) { this.records.delete(key(record.browserId, record.windowId)); continue; }
        const target = ghostTargetRect(record.normalRect, displays);
        adapter.setWindowPos(record.hwnd, HWND_BOTTOM, target.x, target.y, target.width, target.height, SWP_NOACTIVATE);
        moved++;
      }
      await this.persist().catch(() => false);
      return moved;
    });
  }

  /**
   * After a crash the ledger names windows that may still be hidden. A record is only acted on
   * while its handle still names the same browser class and process; Ghost Mode off restores
   * them, Ghost Mode on adopts them back as ghosts.
   */
  recoverOrphanedOnStartup(enabled: boolean, displays: readonly GhostDisplay[]): Promise<{ restored: number; adopted: number; dropped: number }> {
    this.setEnabled(enabled);
    return this.serial(async () => {
      const file = await this.options.statePath().catch(() => null);
      if (!file) return { restored: 0, adopted: 0, dropped: 0 };
      let raw: unknown = null;
      try { raw = JSON.parse(await fs.readFile(file, 'utf8')); } catch { raw = null; }
      const saved = parseRecords(raw);
      const adapter = await this.adapter();
      let restored = 0, adopted = 0, dropped = 0;
      for (const record of saved) {
        if (!adapter || !this.sameWindow(adapter, record)) { dropped++; continue; }
        if (this.enabled) {
          this.records.set(key(record.browserId, record.windowId), record);
          adopted++;
        } else if (await this.restoreRecord(adapter, record, displays, 'quiet')) restored++;
        else dropped++;
      }
      if (saved.length || raw !== null) await this.persist().catch(() => false);
      return { restored, adopted, dropped };
    });
  }
}

/** `<userData>/state/ghost-windows.json`, resolved only inside the Electron main process. */
export async function defaultGhostStatePath(): Promise<string | null> {
  try {
    const { app } = await import('electron');
    return path.join(app.getPath('userData'), 'state', 'ghost-windows.json');
  } catch { return null; }
}

/** Physical-pixel display geometry (SetWindowPos coordinates in a per-monitor DPI-aware process). */
export async function currentGhostDisplays(): Promise<GhostDisplay[]> {
  try {
    const { screen } = await import('electron');
    const primaryId = screen.getPrimaryDisplay().id;
    const physical = (rect: GhostRect): GhostRect => process.platform === 'win32' && typeof screen.dipToScreenRect === 'function'
      ? screen.dipToScreenRect(null, rect) : rect;
    return screen.getAllDisplays().map(display => ({
      bounds: physical(display.bounds), workArea: physical(display.workArea),
      primary: display.id === primaryId, scaleFactor: display.scaleFactor
    }));
  } catch { return []; }
}

/** Lazy koffi user32 binding: no FFI module or DLL is loaded off Windows or with Ghost Mode unused. */
export async function loadWin32GhostAdapter(): Promise<GhostWin32Adapter | null> {
  if (process.platform !== 'win32') return null;
  const { load } = await import('koffi');
  const user32 = load('user32.dll');
  const findWindowEx = user32.func('uintptr_t __stdcall FindWindowExW(uintptr_t parent, uintptr_t after, str16 cls, str16 title)');
  const getWindowText = user32.func('int32_t __stdcall GetWindowTextW(uintptr_t hwnd, void *buffer, int32_t max)');
  const getClassName = user32.func('int32_t __stdcall GetClassNameW(uintptr_t hwnd, void *buffer, int32_t max)');
  const getThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32_t *pid)');
  const isWindow = user32.func('int32_t __stdcall IsWindow(uintptr_t hwnd)');
  const isZoomed = user32.func('int32_t __stdcall IsZoomed(uintptr_t hwnd)');
  const isIconic = user32.func('int32_t __stdcall IsIconic(uintptr_t hwnd)');
  const getWindowRect = user32.func('int32_t __stdcall GetWindowRect(uintptr_t hwnd, void *rect)');
  const getWindowPlacement = user32.func('int32_t __stdcall GetWindowPlacement(uintptr_t hwnd, void *placement)');
  const setWindowPlacement = user32.func('int32_t __stdcall SetWindowPlacement(uintptr_t hwnd, void *placement)');
  const showWindow = user32.func('int32_t __stdcall ShowWindow(uintptr_t hwnd, int32_t command)');
  const setWindowPos = user32.func('int32_t __stdcall SetWindowPos(uintptr_t hwnd, intptr_t after, int32_t x, int32_t y, int32_t cx, int32_t cy, uint32_t flags)');
  const setForegroundWindow = user32.func('int32_t __stdcall SetForegroundWindow(uintptr_t hwnd)');
  // 32-bit user32 exports no *LongPtr* functions (they are macros there).
  const ia32 = process.arch === 'ia32';
  const getLong = ia32
    ? user32.func('int32_t __stdcall GetWindowLongW(uintptr_t hwnd, int32_t index)')
    : user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hwnd, int32_t index)');
  const setLong = ia32
    ? user32.func('int32_t __stdcall SetWindowLongW(uintptr_t hwnd, int32_t index, int32_t value)')
    : user32.func('intptr_t __stdcall SetWindowLongPtrW(uintptr_t hwnd, int32_t index, intptr_t value)');
  const text = (fn: (hwnd: number, buffer: Buffer, max: number) => unknown, hwnd: number): string => {
    const buffer = Buffer.alloc(1024);
    const length = Number(fn(hwnd, buffer, 512));
    return length > 0 ? buffer.toString('utf16le', 0, Math.min(length, 511) * 2) : '';
  };
  const rectAt = (buffer: Buffer, offset: number): GhostRect => {
    const left = buffer.readInt32LE(offset), top = buffer.readInt32LE(offset + 4);
    return { x: left, y: top, width: buffer.readInt32LE(offset + 8) - left, height: buffer.readInt32LE(offset + 12) - top };
  };
  return {
    findTopLevelWindows: className => {
      const out: number[] = [];
      let after = 0;
      for (let guard = 0; guard < 4096; guard++) {
        const hwnd = Number(findWindowEx(0, after, className, null));
        if (!hwnd) break;
        out.push(hwnd);
        after = hwnd;
      }
      return out;
    },
    getWindowText: hwnd => text(getWindowText as never, hwnd),
    getClassName: hwnd => text(getClassName as never, hwnd),
    getProcessId: hwnd => {
      const pid = new Uint32Array(1);
      getThreadProcessId(hwnd, pid);
      return pid[0] ?? 0;
    },
    isWindow: hwnd => Number(isWindow(hwnd)) !== 0,
    getWindowRect: hwnd => {
      const buffer = Buffer.alloc(16);
      return Number(getWindowRect(hwnd, buffer)) ? rectAt(buffer, 0) : null;
    },
    getPlacement: hwnd => {
      // WINDOWPLACEMENT: length, flags, showCmd, ptMinPosition, ptMaxPosition, rcNormalPosition.
      const buffer = Buffer.alloc(44);
      buffer.writeUInt32LE(44, 0);
      if (!Number(getWindowPlacement(hwnd, buffer))) return null;
      return { normalRect: rectAt(buffer, 28), maximized: Number(isZoomed(hwnd)) !== 0, minimized: Number(isIconic(hwnd)) !== 0 };
    },
    getExStyle: hwnd => Number(getLong(hwnd, GWL_EXSTYLE)),
    setExStyle: (hwnd, value) => { setLong(hwnd, GWL_EXSTYLE, ia32 ? value | 0 : value); },
    showWindow: (hwnd, command) => { showWindow(hwnd, command); },
    setWindowPos: (hwnd, insertAfter, x, y, width, height, flags) => { setWindowPos(hwnd, insertAfter, x, y, width, height, flags); },
    setForegroundWindow: hwnd => { setForegroundWindow(hwnd); },
    setNormalPlacement: (hwnd, rect) => {
      const buffer = Buffer.alloc(44);
      buffer.writeUInt32LE(44, 0); // length
      if (!Number(getWindowPlacement(hwnd, buffer))) return;
      buffer.writeUInt32LE(0, 4); // flags
      buffer.writeUInt32LE(SW_HIDE, 8); // showCmd: stay hidden
      buffer.writeInt32LE(rect.x, 28);
      buffer.writeInt32LE(rect.y, 32);
      buffer.writeInt32LE(rect.x + rect.width, 36);
      buffer.writeInt32LE(rect.y + rect.height, 40);
      setWindowPlacement(hwnd, buffer);
    }
  };
}
