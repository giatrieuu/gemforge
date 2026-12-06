/** U2B: explicit synthetic preference binding; actual native entry remains fail-closed. */
import { parseTrackPConnectedStateReply, parseTrackPPreferenceSave, parseTrackPPreferenceReply,
  parseTrackPBootChallengeReply, parseTrackPPaintReadyReply,
  type TrackPConnectedUiApi, type TrackPConnectedPreferenceUiApi, type TrackPConnectedBootUiApi,
  type TrackPBootChallengeWire } from '../../shared/track-p-connected-ui.js';

type PreferenceSnapshot = Extract<ReturnType<typeof parseTrackPPreferenceReply>, { ok: true }>['data'];
type BootBinding = Readonly<{ runId: string; api: TrackPConnectedBootUiApi; signal: AbortSignal }>;
// Independent renderer bound; the main lifecycle still owns the startup deadline.
const BOOT_WAIT_MS = 15_000;
const paletteKeys = ['--background', '--surface', '--ink', '--muted', '--edge', '--accent'] as const;
const palettes = {
  light: ['#f4f7f6', '#fff', '#152e29', '#465b55', '#c9d7d2', '#176951'],
  dark: ['#13201d', '#1e2f2a', '#edf5f1', '#bacfc6', '#405b51', '#a0e5c6']
} as const;

function clearCosmetics(): void {
  const style = document.documentElement.style;
  for (const key of paletteKeys) style.removeProperty(key);
  style.removeProperty('color-scheme');
  style.removeProperty('font-size');
}

function applyCosmetics(snapshot: PreferenceSnapshot): void {
  clearCosmetics();
  const style = document.documentElement.style;
  const { theme, appearance } = snapshot.preferences;
  if (theme !== 'system') {
    style.setProperty('color-scheme', theme);
    paletteKeys.forEach((key, index) => style.setProperty(key, palettes[theme][index]!));
  }
  // Removing the font-size override restores the unchanged HTML's 15px default.
  if (appearance !== null) style.setProperty('font-size', String(appearance.fontSize) + 'px');
}

function captureBootApi(): TrackPConnectedBootUiApi | null {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'trackPConnectedBoot');
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
    const api: unknown = descriptor.value;
    if (!api || typeof api !== 'object' || Array.isArray(api)) return null;
    const prototype = Object.getPrototypeOf(api);
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return null;
    const keys = Reflect.ownKeys(api);
    if (keys.length !== 2 || !keys.includes('getBootChallenge') || !keys.includes('paintReady')) return null;
    const get = Object.getOwnPropertyDescriptor(api, 'getBootChallenge');
    const paint = Object.getOwnPropertyDescriptor(api, 'paintReady');
    if (!get?.enumerable || !paint?.enumerable ||
        !Object.prototype.hasOwnProperty.call(get, 'value') || !Object.prototype.hasOwnProperty.call(paint, 'value') ||
        typeof get.value !== 'function' || typeof paint.value !== 'function') return null;
    const getBootChallenge = get.value as TrackPConnectedBootUiApi['getBootChallenge'];
    const paintReady = paint.value as TrackPConnectedBootUiApi['paintReady'];
    return Object.freeze({ getBootChallenge: () => getBootChallenge.call(api),
      paintReady: (challenge: TrackPBootChallengeWire) => paintReady.call(api, challenge) });
  } catch { return null; }
}

/** One render opportunity, cancelled at disposal/deadline; not pixel evidence. */
function renderOpportunity(signal: AbortSignal, disposed: () => boolean): Promise<boolean> {
  return new Promise(resolve => {
    if (disposed() || signal.aborted || typeof window.requestAnimationFrame !== 'function' ||
        typeof window.cancelAnimationFrame !== 'function') { resolve(false); return; }
    let frame: number | undefined, settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', cancel);
      resolve(result);
    };
    const cancel = () => {
      try { if (frame !== undefined) window.cancelAnimationFrame(frame); }
      finally { finish(false); }
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      frame = window.requestAnimationFrame(() => finish(!disposed() && !signal.aborted));
      // A fixture callback may synchronously dispose before returning its ID.
      if (signal.aborted) window.cancelAnimationFrame(frame);
    } catch { finish(false); }
  });
}

function samePreferences(a: PreferenceSnapshot['preferences'], b: PreferenceSnapshot['preferences']): boolean {
  return a.theme === b.theme &&
    (a.appearance === null ? b.appearance === null : b.appearance !== null && a.appearance.fontSize === b.appearance.fontSize) &&
    a.dualBrainVerify === b.dualBrainVerify && a.geminiWorkerFirst === b.geminiWorkerFirst &&
    a.geminiContextMode === b.geminiContextMode;
}

async function mountPreferences(disposed: () => boolean, boot?: BootBinding): Promise<void> {
  const settings = document.getElementById('settings');
  const host = document.getElementById('preference-host');
  const template = document.getElementById('preference-template') as HTMLTemplateElement | null;
  if (!settings || !host || !template || disposed()) return;
  const unavailable = 'Synthetic preferences unavailable.';
  const uncertain = 'Save outcome unconfirmed. Further saves disabled for this page.';
  try {
    const api = (window as Window & { trackPConnectedPreferences?: TrackPConnectedPreferenceUiApi }).trackPConnectedPreferences;
    if (disposed() || api === undefined) {
      if (boot && !disposed()) settings.textContent = unavailable;
      return;
    }
    const getPreferences = api?.getPreferences, savePreferences = api?.savePreferences;
    if (typeof getPreferences !== 'function' || typeof savePreferences !== 'function' || disposed()) {
      if (!disposed()) settings.textContent = unavailable;
      return;
    }
    host.appendChild(template.content.cloneNode(true));
    const status = document.getElementById('preference-status');
    const revision = document.getElementById('preference-revision');
    const theme = document.getElementById('preference-theme') as HTMLSelectElement | null;
    const font = document.getElementById('preference-font') as HTMLSelectElement | null;
    const dual = document.getElementById('preference-dual') as HTMLInputElement | null;
    const worker = document.getElementById('preference-worker') as HTMLInputElement | null;
    const context = document.getElementById('preference-context') as HTMLInputElement | null;
    const save = document.getElementById('preference-save') as HTMLButtonElement | null;
    if (!status || !revision || !theme || !font || !dual || !worker || !context || !save || disposed()) throw new Error();
    const controls = [theme, font, dual, worker, context, save];
    let acknowledged: PreferenceSnapshot | undefined;
    let pending = false, blocked = false;
    const enable = (enabled: boolean) => {
      for (const control of controls) control.disabled = !enabled;
    };
    const display = (snapshot: PreferenceSnapshot) => {
      const p = snapshot.preferences;
      theme.value = p.theme;
      font.value = p.appearance === null ? 'default' : String(p.appearance.fontSize);
      dual.checked = p.dualBrainVerify;
      worker.checked = p.geminiWorkerFirst;
      context.checked = p.geminiContextMode;
      revision.textContent = String(snapshot.revision);
      if (boot && !disposed()) applyCosmetics(snapshot);
    };
    const denySave = () => {
      if (disposed()) return;
      blocked = true;
      if (acknowledged) display(acknowledged);
      enable(false);
      status.textContent = uncertain;
    };
    enable(false);
    host.hidden = false;
    settings.textContent = 'Synthetic preferences only; execution remains inactive.';
    const initialValue: unknown = await getPreferences.call(api);
    if (disposed()) return;
    const initial = parseTrackPPreferenceReply(initialValue);
    if (disposed()) return;
    if (!initial.ok) { status.textContent = unavailable; return; }
    acknowledged = initial.data;
    display(acknowledged);
    if (boot) {
      if (disposed()) return;
      status.textContent = 'Waiting for boot readiness.';
      const challengeValue: unknown = await boot.api.getBootChallenge();
      if (disposed()) return;
      const challenge = parseTrackPBootChallengeReply(challengeValue);
      if (disposed()) return;
      if (!challenge.ok || challenge.data.runId !== boot.runId) { status.textContent = unavailable; return; }
      if (!await renderOpportunity(boot.signal, disposed) || disposed()) return;
      if (!await renderOpportunity(boot.signal, disposed) || disposed()) return;
      const readyValue: unknown = await boot.api.paintReady(challenge.data);
      if (disposed()) return;
      const ready = parseTrackPPaintReadyReply(readyValue);
      if (disposed()) return;
      if (!ready.ok) { status.textContent = unavailable; return; }
    }
    status.textContent = acknowledged.revision === Number.MAX_SAFE_INTEGER
      ? 'Revision limit reached. Further saves disabled.' : 'Committed preferences received.';
    enable(acknowledged.revision < Number.MAX_SAFE_INTEGER);
    save.addEventListener('click', () => {
      if (disposed() || pending || blocked || !acknowledged || save.disabled) return;
      pending = true;
      enable(false);
      const submitted = parseTrackPPreferenceSave({
        expectedRevision: acknowledged.revision,
        preferences: { theme: theme.value, appearance: font.value === 'default' ? null : { fontSize: Number(font.value) },
          dualBrainVerify: dual.checked, geminiWorkerFirst: worker.checked, geminiContextMode: context.checked }
      });
      if (disposed()) return;
      if (!submitted || !['default', '12', '13', '14', '15', '16', '17', '18'].includes(font.value)) {
        pending = false;
        status.textContent = 'Invalid preferences. Nothing submitted.';
        enable(true);
        return;
      }
      status.textContent = 'Saving preferences…';
      void (async () => {
        try {
          if (disposed()) return;
          const response = await savePreferences.call(api, submitted);
          if (disposed()) return;
          const reply = parseTrackPPreferenceReply(response);
          if (disposed()) return;
          if (!reply.ok || reply.data.revision !== submitted.expectedRevision + 1 ||
              !samePreferences(reply.data.preferences, submitted.preferences)) { denySave(); return; }
          acknowledged = reply.data;
          display(acknowledged);
          status.textContent = 'Preferences saved.';
          enable(acknowledged.revision < Number.MAX_SAFE_INTEGER);
        } catch { denySave(); }
        finally { pending = false; }
      })();
    });
  } catch {
    if (!disposed()) {
      host.replaceChildren();
      host.hidden = true;
      settings.textContent = unavailable;
    }
  }
}

function mount(): void {
  const status = document.getElementById('status');
  const details = document.getElementById('details');
  const runId = document.getElementById('run-id');
  const project = document.getElementById('project-name');
  const projectLock = document.getElementById('project-lock');
  const secretsShield = document.getElementById('secrets-shield');
  const readOnly = document.getElementById('read-only');
  const unavailable = 'Local status unavailable. No connection or settings changes are authorized.';
  if (!status || !details || !runId || !project || !projectLock || !secretsShield || !readOnly) {
    if (status) status.textContent = unavailable;
    if (details) details.hidden = true;
    return;
  }
  const fields = [runId, project, projectLock, secretsShield, readOnly];
  let disposed = false;
  // Presence, including a present-but-undefined property, selects boot mode.
  // It cannot be downgraded to the older fixture path after state delivery.
  const bootPresent = 'trackPConnectedBoot' in window;
  const bootAbort = bootPresent ? new AbortController() : undefined;
  const deadline = bootPresent ? performance.now() + BOOT_WAIT_MS : 0;
  let bootPending = bootPresent;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopDeadline = () => {
    bootPending = false;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  };
  const clear = (message: string): void => {
    details.hidden = true;
    for (const field of fields) field.textContent = '';
    const preferenceHost = document.getElementById('preference-host');
    if (preferenceHost) { preferenceHost.replaceChildren(); preferenceHost.hidden = true; }
    const settings = document.getElementById('settings');
    if (settings) settings.textContent = 'Preference writes not authorized.';
    if (bootPresent) clearCosmetics();
    status.textContent = message;
  };
  const expire = () => {
    if (disposed || !bootPending) return;
    disposed = true;
    stopDeadline();
    bootAbort?.abort();
    clear(unavailable);
  };
  const isDisposed = () => {
    if (bootPending && performance.now() >= deadline) expire();
    return disposed;
  };
  window.addEventListener('pagehide', () => {
    disposed = true;
    stopDeadline();
    bootAbort?.abort();
    clear('Page closed.');
  }, { once: true });
  if (bootPresent) timer = setTimeout(expire, BOOT_WAIT_MS);

  void (async () => {
    try {
      const api = (window as Window & { trackPConnected?: TrackPConnectedUiApi }).trackPConnected;
      const getState = api?.getState;
      if (typeof getState !== 'function' || isDisposed()) throw new Error();
      const value: unknown = await getState.call(api);
      if (isDisposed()) return;
      const reply = parseTrackPConnectedStateReply(value);
      if (isDisposed()) return;
      if (!reply.ok) {
        clear(unavailable);
        return;
      }
      // The validator requires the exact synthetic identity and closed
      // capabilities. Paths, raw errors and arbitrary markup are never shown.
      const state = reply.data;
      const projectInfo = state.projects[0];
      if (!projectInfo) {
        clear(unavailable);
        return;
      }
      if (('trackPConnectedBoot' in window) !== bootPresent) throw new Error();
      let boot: BootBinding | undefined;
      if (bootPresent) {
        const api = captureBootApi();
        if (!api || !bootAbort || isDisposed()) throw new Error();
        boot = { runId: state.runId, api, signal: bootAbort.signal };
      }
      runId.textContent = state.runId;
      project.textContent = projectInfo.name;
      projectLock.textContent = state.config.ui.projectLock ? 'On' : 'Off';
      secretsShield.textContent = state.config.ui.secretsShield ? 'On' : 'Off';
      readOnly.textContent = state.config.readOnly ? 'On' : 'Off';
      details.hidden = false;
      status.textContent = 'Local read-only status received.';
      await mountPreferences(isDisposed, boot);
    } catch {
      if (!isDisposed()) clear(unavailable);
    } finally {
      stopDeadline();
    }
  })();
}

mount();

