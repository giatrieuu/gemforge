import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TrackPConnectedRun, TrackPPreferenceRun, TrackPPreferenceStore, TrackPPreferenceOwnerSlot } from '../src/main/track-p-connected-admission.js';
import { createTrackPCommitAuthority } from '../src/main/track-p-connected-commit-authority.js';
import { defaultTrackPPreferenceValues } from '../src/main/track-p-connected-preferences.js';
import { createTrackPConnectedState } from '../src/main/track-p-connected-state.js';
import { createTrackPConnectedBootIpcFixture, registerTrackPConnectedBootIpc,
  registerTrackPConnectedReadOnlyIpc, type TrackPConnectedIpcHandler,
  type TrackPConnectedBootIpcRegistration } from '../src/main/track-p-connected-ipc.js';
import { createTrackPConnectedWindowPolicy } from '../src/main/track-p-connected-window-policy.js';
import type { TrackPWindowLifecycle } from '../src/main/track-p-connected-window-lifecycle.js';
import { parseTrackPBootChallenge } from '../src/shared/track-p-connected-ui.js';

const fixture = vi.hoisted(() => ({ trusted: null as unknown, preferenceRun: null as unknown,
  store: null as unknown, live: false, authority: undefined as unknown, slot: undefined as unknown,
  boot: false, projectionBlocked: false,
  authorizedRead: vi.fn(), authorizedSave: vi.fn(), holdClose: vi.fn() }));
vi.mock('../src/main/track-p-connected-admission.js', async importOriginal => ({
  captureTrackPPreferenceAuthorityAttachment:
    (await importOriginal<typeof import('../src/main/track-p-connected-admission.js')>()).captureTrackPPreferenceAuthorityAttachment,
  assertTrackPConnectedContext(run: unknown) {
    if (run !== fixture.trusted && !(fixture.live && run === fixture.preferenceRun)) throw new Error('TRACK_P_CONNECTED_REFUSED');
  },
  assertTrackPPreferenceStore(run: unknown, store: unknown) {
    if (!fixture.live || run !== fixture.preferenceRun || store !== fixture.store) throw new Error('TRACK_P_CONNECTED_REFUSED');
  },
  assertTrackPPreferenceBootMode(run: unknown, store: unknown, boot: boolean) {
    if (!fixture.live || run !== fixture.preferenceRun || store !== fixture.store || boot !== fixture.boot)
      throw new Error('TRACK_P_CONNECTED_REFUSED');
  },
  assertTrackPNonBootProjection() {
    if (fixture.projectionBlocked) throw new Error('TRACK_P_CONNECTED_REFUSED');
  },
  assertTrackPPreferenceAuthority(run: unknown, store: unknown, authority?: unknown, slot?: unknown) {
    if (!fixture.live || run !== fixture.preferenceRun || store !== fixture.store ||
        authority !== fixture.authority || slot !== fixture.slot) throw new Error('TRACK_P_CONNECTED_REFUSED');
  },
  readTrackPPreferenceObservation(run: unknown, store: unknown, authority: unknown, slot: unknown) {
    if (!fixture.live || run !== fixture.preferenceRun || store !== fixture.store ||
        authority !== fixture.authority || slot !== fixture.slot) throw new Error('TRACK_P_CONNECTED_REFUSED');
    return { ...(slot as TrackPPreferenceOwnerSlot) };
  },
  readTrackPAuthorizedPreferences: fixture.authorizedRead,
  saveTrackPAuthorizedPreferences: fixture.authorizedSave,
  holdTrackPPreferenceAuthorityClose: fixture.holdClose
}));
const root = 'synthetic/run';
const run: TrackPConnectedRun = Object.freeze({ id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', root, createdAt: 1,
  userData: root + '/runtime/userData', sessionData: root + '/runtime/sessionData', logs: root + '/runtime/logs',
  crashDumps: root + '/runtime/crashDumps', temp: root + '/runtime/temp', project: root + '/synthetic-project',
  evidence: root + '/evidence', resources: 'synthetic/resources', executable: 'synthetic/GemForge.exe', localAppData: 'synthetic/LocalAppData',
  build: 'GF_TRACK_P_CONNECTED_V1', lane: 'track-p-connected-v1', port: 34765, rootDevice: 1, rootInode: 2 });
fixture.trusted = run;
const state = createTrackPConnectedState(run);
const rendererIndex = path.resolve('synthetic', 'renderer', 'index.html');
const url = pathToFileURL(rendererIndex).href;
const denied = { ok: false, error: 'TRACK_P_CONNECTED_IPC_REFUSED' } as const;

function setup() {
  const handlers = new Map<string, TrackPConnectedIpcHandler>();
  const frame = { url };
  const contents = { isDestroyed: vi.fn(() => false), mainFrame: frame };
  const owner = { isDestroyed: vi.fn(() => false), webContents: contents };
  const getOwner = vi.fn(() => owner);
  const isAdmitting = vi.fn(() => true);
  const ipc = {
    handle: vi.fn((channel: string, handler: TrackPConnectedIpcHandler) => {
      if (handlers.has(channel)) throw new Error('already registered');
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => { handlers.delete(channel); })
  };
  const options = { ipc, getOwner, isAdmitting, rendererIndex, state };
  const event = { sender: contents, senderFrame: frame };
  const invoke = (channel = 'state:get', ...args: unknown[]) => handlers.get(channel)!(event, ...args);
  return { handlers, frame, contents, owner, getOwner, isAdmitting, ipc, options, event, invoke };
}

describe('Track P connected local read-only IPC', () => {
  it('registers exactly four reads and returns only the trusted projection', async () => {
    const f = setup();
    const registration = registerTrackPConnectedReadOnlyIpc(f.options);
    expect([...f.handlers.keys()].sort()).toEqual(['gemini:enrollmentStatus', 'geminiModels:get', 'projects:list', 'state:get']);
    expect(await f.invoke()).toEqual({ ok: true, data: state });
    expect(await f.invoke('projects:list', undefined)).toEqual({ ok: true, data: state.projects });
    expect(await f.invoke('geminiModels:get')).toEqual({ ok: true, data: state.geminiModels });
    expect(await f.invoke('gemini:enrollmentStatus')).toEqual({ ok: true, data: state.enrollment });
    registration.closeAdmission();
    await registration.drain();
  });
  it.each([[null], [{}], [''], [false], [undefined, undefined]])('rejects invalid payload or arity %j before owner access', async (...args) => {
    const f = setup();
    registerTrackPConnectedReadOnlyIpc(f.options);
    expect(await f.invoke('state:get', ...args)).toEqual(denied);
    expect(f.getOwner).not.toHaveBeenCalled();
  });
  it.each(['wrong-sender', 'subframe', 'wrong-url', 'query', 'fragment', 'alias', 'owner-destroyed', 'contents-destroyed', 'external-closed'])('rejects %s', async (kind) => {
    const f = setup();
    registerTrackPConnectedReadOnlyIpc(f.options);
    const event = { ...f.event } as { sender: unknown; senderFrame: unknown };
    switch (kind) {
      case 'wrong-sender': event.sender = {}; break;
      case 'subframe': event.senderFrame = { url }; break;
      case 'wrong-url': f.frame.url = 'https://example.invalid'; break;
      case 'query': f.frame.url = url + '?x'; break;
      case 'fragment': f.frame.url = url + '#x'; break;
      case 'alias': f.frame.url = url.replace('/index.html', '/./index.html'); break;
      case 'owner-destroyed': f.owner.isDestroyed.mockReturnValue(true); break;
      case 'contents-destroyed': f.contents.isDestroyed.mockReturnValue(true); break;
      case 'external-closed': f.isAdmitting.mockReturnValue(false); break;
    }
    expect(await f.handlers.get('state:get')!(event)).toEqual(denied);
  });
  it.each(['owner', 'contents', 'frame', 'url', 'external-gate', 'close'])('refuses late reply after %s changes', async kind => {
    const f = setup();
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    const captured = f.handlers.get('state:get')!;
    const reply = captured(f.event);
    switch (kind) {
      case 'owner': f.getOwner.mockReturnValue({ ...f.owner }); break;
      case 'contents': f.owner.webContents = { ...f.contents }; break;
      case 'frame': f.contents.mainFrame = { url }; break;
      case 'url': f.frame.url = url + '#new'; break;
      case 'external-gate': f.isAdmitting.mockReturnValue(false); break;
      case 'close': reg.closeAdmission(); break;
    }
    expect(await reply).toEqual(denied);
    reg.closeAdmission();
    await reg.drain();
    expect(await captured(f.event)).toEqual(denied);
    expect(f.handlers.size).toBe(0);
  });
  it('denies admission while the external gate is closed and only removes its own channels once', async () => {
    const f = setup();
    f.isAdmitting.mockReturnValue(false);
    f.handlers.set('foreign', async () => denied);
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    expect(await f.invoke()).toEqual(denied);
    f.isAdmitting.mockReturnValue(true);
    expect(await f.invoke()).toEqual({ ok: true, data: state });
    reg.closeAdmission(); reg.closeAdmission();
    await reg.drain();
    expect([...f.handlers.keys()]).toEqual(['foreign']);
    expect(f.ipc.removeHandler).toHaveBeenCalledTimes(4);
  });
  it.each([2, 3, 4])('denies a reentrant close at owner check %i, including the final reply check', async check => {
    const f = setup();
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    const captured = f.handlers.get('state:get')!;
    let calls = 0;
    f.getOwner.mockImplementation(() => {
      if (++calls === check) reg.closeAdmission();
      return f.owner;
    });
    expect(await captured(f.event)).toEqual(denied);
    await reg.drain();
    expect(f.handlers.size).toBe(0);
    expect(await captured(f.event)).toEqual(denied);
    expect(f.ipc.removeHandler).toHaveBeenCalledTimes(4);
  });
  it('denies when the external gate reentrantly closes and still returns true', async () => {
    const f = setup();
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    const captured = f.handlers.get('state:get')!;
    f.isAdmitting.mockImplementationOnce(() => {
      reg.closeAdmission();
      return true;
    });
    expect(await captured(f.event)).toEqual(denied);
    expect(f.getOwner).not.toHaveBeenCalled();
    await reg.drain();
    expect(f.handlers.size).toBe(0);
  });
  it('checks external authority again after the final owner callback', async () => {
    const f = setup();
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    let calls = 0;
    f.getOwner.mockImplementation(() => {
      if (++calls === 4) f.isAdmitting.mockReturnValue(false);
      return f.owner;
    });
    expect(await f.invoke()).toEqual(denied);
    reg.closeAdmission();
    await reg.drain();
  });
  it('rolls back only successful registrations when a channel collides', () => {
    const f = setup();
    const foreign: TrackPConnectedIpcHandler = async () => denied;
    f.handlers.set('projects:list', foreign);
    expect(() => registerTrackPConnectedReadOnlyIpc(f.options)).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
    expect([...f.handlers]).toEqual([['projects:list', foreign]]);
  });
  it('refuses fabricated state or relative renderer path before installing handlers', () => {
    const f = setup();
    expect(() => registerTrackPConnectedReadOnlyIpc({ ...f.options, state: { ...state } })).toThrow();
    expect(() => registerTrackPConnectedReadOnlyIpc({ ...f.options, rendererIndex: 'relative.html' })).toThrow();
    expect(f.handlers.size).toBe(0);
  });
});

describe('U2B preference registrar boundary (mocked store authority)', () => {
  const get = 'trackP:preferencesGet', save = 'trackP:preferencesSave';
  const values = { ...defaultTrackPPreferenceValues(), theme: 'light' as const };
  const payload = { expectedRevision: 0, preferences: values };
  const defaults = { revision: 0, preferences: defaultTrackPPreferenceValues() };
  const updated = { revision: 1, preferences: values };

  function setupPreference() {
    const f = setup();
    const prefRun: TrackPPreferenceRun = Object.freeze({ ...run, id: '11111111-2222-4333-8444-555555555555',
      preferenceMode: 'synthetic-preferences-v1' });
    const store = Object.freeze({
      read: vi.fn(() => defaults),
      save: vi.fn((_revision: number, _preferences: unknown) => updated),
      close: vi.fn(() => { fixture.live = false; })
    }) satisfies TrackPPreferenceStore;
    fixture.preferenceRun = prefRun;
    fixture.store = store;
    fixture.live = true;
    fixture.boot = false;
    fixture.authority = undefined;
    fixture.slot = undefined;
    fixture.authorizedRead.mockReset();
    fixture.authorizedSave.mockReset();
    fixture.holdClose.mockReset();
    const onRevoked = vi.fn();
    const options = { ...f.options, state: createTrackPConnectedState(prefRun), preference: { run: prefRun, store, onRevoked } };
    return { ...f, run: prefRun, store, onRevoked, options };
  }

  function setupAttached() {
    const f = setupPreference();
    const slot: TrackPPreferenceOwnerSlot = { owner: f.owner, contents: f.contents, frame: f.frame, indexUrl: url,
      epoch: 1, ownerDestroyed: false, contentsDestroyed: false };
    const authority = createTrackPCommitAuthority({ run: f.run, store: f.store, owner: f.owner, contents: f.contents,
      indexUrl: url, runId: f.run.id, bootId: '99999999-8888-4777-8666-555555555555' });
    expect(authority.bindDocument(slot)).toBe(true);
    fixture.authority = authority;
    fixture.slot = slot;
    f.store.close.mockImplementation(() => { fixture.live = false; authority.revoke(); });
    fixture.authorizedRead.mockImplementation((r, s, lease) => {
      expect(r).toBe(f.run); expect(s).toBe(f.store);
      expect(authority.begin(lease, slot)).toEqual({ kind: 'read' });
      expect(authority.commit(lease, slot)).toBe(true);
      return defaults;
    });
    fixture.authorizedSave.mockImplementation((r, s, lease) => {
      expect(r).toBe(f.run); expect(s).toBe(f.store);
      expect(authority.begin(lease, slot)).toEqual({ kind: 'save', expectedRevision: 0, preferences: values });
      expect(authority.commit(lease, slot)).toBe(true);
      return updated;
    });
    const attachment = { authority, slot };
    return { ...f, authority, slot, attachment,
      options: { ...f.options, preference: { ...f.options.preference, attachment } } };
  }

  it('rejects an untrusted pair, mismatched state and duplicate registration without closing a legitimate store', () => {
    const f = setupPreference();
    expect(() => registerTrackPConnectedReadOnlyIpc({ ...f.options, state })).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
    expect(() => registerTrackPConnectedReadOnlyIpc({ ...f.options, preference: { ...f.options.preference, store: { ...f.store } } })).toThrow();
    expect(() => registerTrackPConnectedReadOnlyIpc({ ...f.options, preference: { ...f.options.preference, run } })).toThrow();
    expect(f.ipc.handle).not.toHaveBeenCalled();
    expect(f.store.close).not.toHaveBeenCalled();
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    expect(() => registerTrackPConnectedReadOnlyIpc(f.options)).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
    expect(f.store.close).not.toHaveBeenCalled();
    expect(f.handlers.size).toBe(6);
    reg.closeAdmission();
  });

  it.each(['owner', 'destroyed-owner', 'destroyed-contents', 'frame', 'url'] as const)(
    'rechecks captured %s after the final external gate before store dispatch', async kind => {
      const f = setupPreference();
      const reg = registerTrackPConnectedReadOnlyIpc(f.options);
      expect(await f.invoke(get)).toMatchObject({ ok: true });
      let checks = 0;
      f.isAdmitting.mockImplementation(() => {
        // The second gate of the current check is after the first owner check.
        if (++checks === 2) {
          switch (kind) {
            case 'owner': f.getOwner.mockReturnValue({ ...f.owner }); break;
            case 'destroyed-owner': f.owner.isDestroyed.mockReturnValue(true); break;
            case 'destroyed-contents': f.contents.isDestroyed.mockReturnValue(true); break;
            case 'frame': f.contents.mainFrame = { url }; break;
            case 'url': f.frame.url += '#loss'; break;
          }
        }
        return true;
      });
      const captured = f.handlers.get(save)!;
      expect(await captured(f.event, payload)).toEqual(denied);
      expect(f.store.save).not.toHaveBeenCalled();
      expect(f.store.close).toHaveBeenCalledTimes(1);
      expect(f.onRevoked).toHaveBeenCalledTimes(1);
      expect(f.handlers.size).toBe(0);
      await reg.drain();
    }
  );

  it('suppresses a late acknowledgement when the final post-store gate detects owner loss', async () => {
    const f = setupPreference();
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    expect(await f.invoke(get)).toMatchObject({ ok: true });
    let saved = false, postChecks = 0;
    f.store.save.mockImplementation(() => { saved = true; return updated; });
    f.isAdmitting.mockImplementation(() => {
      if (saved && ++postChecks === 2) f.getOwner.mockReturnValue({ ...f.owner });
      return true;
    });
    const captured = f.handlers.get(save)!;
    expect(await captured(f.event, payload)).toEqual(denied);
    expect(f.store.save).toHaveBeenCalledExactlyOnceWith(0, values);
    expect(f.store.close).toHaveBeenCalledTimes(1);
    await reg.drain();
  });

  it.each(['before', 'after'] as const)('rechecks the external gate invalidated by the final owner callback %s store dispatch', async phase => {
    const f = setupPreference();
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    expect(await f.invoke(get)).toMatchObject({ ok: true });
    let saved = false, owners = 0, postOwners = 0, invalidated = false;
    f.store.save.mockImplementation(() => { saved = true; return updated; });
    f.getOwner.mockImplementation(() => {
      // Two owner checks during capture, two in deferred pre-dispatch,
      // and two after the synchronous store. Invalidate at the last check.
      ++owners;
      if (saved) ++postOwners;
      if ((phase === 'before' && owners === 4) || (phase === 'after' && postOwners === 2)) {
        invalidated = true;
        f.isAdmitting.mockReturnValue(false);
      }
      return f.owner;
    });
    const captured = f.handlers.get(save)!;
    expect(await captured(f.event, payload)).toEqual(denied);
    expect(invalidated).toBe(true);
    expect(f.store.save).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1);
    expect(f.store.close).toHaveBeenCalledTimes(1);
    expect(f.onRevoked).toHaveBeenCalledTimes(1);
    expect(f.handlers.size).toBe(0);
    expect(await captured(f.event, payload)).toEqual(denied);
    await reg.drain();
  });

  it('denies with sanitized reply and reports failed cleanup when revoked during an active request', async () => {
    const f = setupPreference();
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    expect(await f.invoke(get)).toMatchObject({ ok: true });
    const captured = f.handlers.get(save)!;
    const remove = f.ipc.removeHandler.getMockImplementation()!;
    const beforeCleanup: boolean[] = [];
    f.ipc.removeHandler.mockImplementation(channel => {
      beforeCleanup.push(!fixture.live);
      if (channel === save) throw new Error('private fixture detail');
      remove(channel);
    });
    f.onRevoked.mockImplementation(() => { throw new Error('private notification detail'); });
    f.contents.mainFrame = { url };
    expect(await captured(f.event, payload)).toEqual(denied);
    expect(beforeCleanup).toEqual(Array(6).fill(true));
    expect(f.store.save).not.toHaveBeenCalled();
    expect(f.store.close).toHaveBeenCalledTimes(1);
    expect(await captured(f.event, payload)).toEqual(denied);
    expect([...f.handlers.keys()]).toEqual([save]);
    await expect(reg.drain()).rejects.toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
  });

  it('requires the exact attached pair, selected URL and genuine controller before registration', () => {
    const f = setupAttached();
    const getter = vi.fn(() => f.slot);
    const accessor = Object.defineProperty({ authority: f.authority }, 'slot', { enumerable: true, get: getter });
    const proxyTrap = vi.fn(() => { throw new Error('must not inspect proxy'); });
    for (const attachment of [
      undefined, { ...f.attachment, slot: { ...f.slot } }, { ...f.attachment, authority: { ...f.authority } },
      { ...f.attachment, extra: true }, accessor, new Proxy(f.attachment, { ownKeys: proxyTrap })
    ]) {
      expect(() => registerTrackPConnectedReadOnlyIpc({ ...f.options,
        preference: { ...f.options.preference, attachment } } as typeof f.options)).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
    }
    expect(() => registerTrackPConnectedReadOnlyIpc({ ...f.options, rendererIndex: path.resolve('other', 'index.html') })).toThrow();
    expect(getter).not.toHaveBeenCalled();
    expect(proxyTrap).not.toHaveBeenCalled();
    expect(f.ipc.handle).not.toHaveBeenCalled();
    expect(f.store.close).not.toHaveBeenCalled();
    expect(f.authority.snapshot().phase).toBe('open');
    const reg = registerTrackPConnectedReadOnlyIpc(f.options);
    reg.closeAdmission();
  });
  it('uses an opaque exact lease for reads/saves and leaves an intact authority open for foreign or malformed events', async () => {
    const f = setupAttached(), reg = registerTrackPConnectedReadOnlyIpc(f.options);
    const handler = f.handlers.get(save)!;
    const getter = vi.fn(() => f.contents);
    const bad = Object.defineProperty({ senderFrame: f.frame }, 'sender', { enumerable: true, get: getter });
    const proxy = new Proxy(f.event, { ownKeys: () => { throw new Error('proxy'); } });
    for (const event of [{ sender: {}, senderFrame: f.frame }, { sender: f.contents, senderFrame: {} }, bad, proxy])
      expect(await handler(event as typeof f.event, payload)).toEqual(denied);
    expect(getter).not.toHaveBeenCalled();
    expect(fixture.authorizedSave).not.toHaveBeenCalled();
    expect(f.authority.snapshot().phase).toBe('open');
    expect(await f.invoke(get)).toEqual({ ok: true, data: defaults });
    expect(await f.invoke(save, payload)).toEqual({ ok: true, data: updated });
    expect(f.store.read).not.toHaveBeenCalled();
    expect(f.store.save).not.toHaveBeenCalled();
    expect(fixture.authorizedRead).toHaveBeenCalledTimes(1);
    expect(fixture.authorizedSave).toHaveBeenCalledTimes(1);
    const lease = fixture.authorizedSave.mock.calls[0]![2];
    expect(Object.isFrozen(lease)).toBe(true);
    expect(f.authority.begin(lease, f.slot)).toBeNull();
    expect(f.authority.snapshot().busy).toBe(false);
    reg.closeAdmission();
    await reg.drain();
  });
  it.each(['wrong-result', 'slot-drift', 'foreign-event-after-commit'] as const)(
    'revokes an unacknowledged commit on %s and removes only owned handlers', async kind => {
      const f = setupAttached(), reg = registerTrackPConnectedReadOnlyIpc(f.options);
      const handler = f.handlers.get(save)!;
      const original = fixture.authorizedSave.getMockImplementation()!;
      fixture.authorizedSave.mockImplementation((...args: unknown[]) => {
        const result = original(...args);
        if (kind === 'slot-drift') f.slot.epoch = 2;
        if (kind === 'foreign-event-after-commit') f.event.senderFrame = { url };
        return kind === 'wrong-result' ? defaults : result;
      });
      expect(await handler(f.event, payload)).toEqual(denied);
      expect(f.authority.snapshot()).toMatchObject({ phase: 'revoked', abandonedLease: true });
      expect(await handler(f.event, payload)).toEqual(denied);
      expect(f.handlers.size).toBe(0);
      expect(f.store.close).toHaveBeenCalledTimes(1);
      await reg.drain();
    });

  it.each(['no-preference', 'unattached', 'attached'] as const)(
    'stops %s owner reads immediately after the owner contents getter closes admission', async mode => {
      const f = mode === 'no-preference' ? setup() : mode === 'unattached' ? setupPreference() : setupAttached();
      const reg = registerTrackPConnectedReadOnlyIpc(f.options);
      const handler = f.handlers.get('state:get')!;
      const frameRead = vi.fn(() => f.frame), urlRead = vi.fn(() => url);
      const senderRead = vi.fn(() => f.contents), senderFrameRead = vi.fn(() => f.frame);
      const contentsCheck = f.contents.isDestroyed;
      Object.defineProperty(f.contents, 'mainFrame', { configurable: true, get: frameRead });
      Object.defineProperty(f.frame, 'url', { configurable: true, get: urlRead });
      const event = Object.defineProperties({}, {
        sender: { enumerable: true, get: senderRead },
        senderFrame: { enumerable: true, get: senderFrameRead }
      }) as typeof f.event;
      const ownerRead = vi.fn(() => { reg.closeAdmission(); return f.contents; });
      Object.defineProperty(f.owner, 'webContents', { configurable: true, get: ownerRead });
      expect(await handler(event)).toEqual(denied);
      expect(ownerRead).toHaveBeenCalledTimes(1);
      for (const spy of [contentsCheck, frameRead, urlRead, senderRead, senderFrameRead]) expect(spy).not.toHaveBeenCalled();
      await reg.drain();
      expect(f.handlers.size).toBe(0);
    });

  it.each(['no-preference', 'unattached', 'attached'] as const)(
    'stops %s before the first owner method when getOwner reentrantly closes admission', async mode => {
      const f = mode === 'no-preference' ? setup() : mode === 'unattached' ? setupPreference() : setupAttached();
      const reg = registerTrackPConnectedReadOnlyIpc(f.options);
      const handler = f.handlers.get('state:get')!;
      const ownerCheck = f.owner.isDestroyed;
      const ownerMethod = vi.fn(() => ownerCheck);
      Object.defineProperty(f.owner, 'isDestroyed', { configurable: true, get: ownerMethod });
      f.getOwner.mockImplementationOnce(() => { reg.closeAdmission(); return f.owner; });
      expect(await handler(f.event)).toEqual(denied);
      expect(ownerMethod).not.toHaveBeenCalled(); expect(ownerCheck).not.toHaveBeenCalled();
      await reg.drain();
    });

  it('stops attached owner reads at direct revoke and denies retained handlers before inspecting payload/event descriptors', async () => {
    const f = setupAttached(), reg = registerTrackPConnectedReadOnlyIpc(f.options);
    const handler = f.handlers.get('state:get')!, saveHandler = f.handlers.get(save)!;
    const ownerRead = vi.fn(() => { f.authority.revoke(); return f.contents; });
    Object.defineProperty(f.owner, 'webContents', { configurable: true, get: ownerRead });
    const laterFrame = vi.fn(() => f.frame);
    Object.defineProperty(f.contents, 'mainFrame', { configurable: true, get: laterFrame });
    expect(await handler(f.event)).toEqual(denied);
    expect(ownerRead).toHaveBeenCalledTimes(1);
    expect(f.contents.isDestroyed).not.toHaveBeenCalled(); expect(laterFrame).not.toHaveBeenCalled();
    const trap = vi.fn(() => { throw Error('synthetic-secret'); });
    const evilEvent = new Proxy(f.event, { ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, get: trap });
    const evilPayload = new Proxy(payload, { ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap });
    expect(await saveHandler(evilEvent, evilPayload)).toEqual(denied);
    expect(trap).not.toHaveBeenCalled();
    expect(fixture.authorizedSave).not.toHaveBeenCalled();
    await reg.drain();
  });

  it('denies an attached request revoked before close before any argument, event or owner inspection', async () => {
    const f = setupAttached(), reg = registerTrackPConnectedReadOnlyIpc(f.options);
    const handler = f.handlers.get(save)!;
    const trap = vi.fn(() => { throw Error('synthetic-secret'); });
    const evilEvent = new Proxy(f.event, { ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, get: trap });
    const evilPayload = new Proxy(payload, { ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap });
    f.authority.revoke();
    expect(await handler(evilEvent, evilPayload)).toEqual(denied);
    expect(trap).not.toHaveBeenCalled();
    expect(f.getOwner).not.toHaveBeenCalled(); expect(f.isAdmitting).not.toHaveBeenCalled();
    expect(fixture.authorizedSave).not.toHaveBeenCalled();
    await reg.drain();
  });

  it('rejects nested proxy preference payloads before descriptor callbacks and keeps valid attached ownership', async () => {
    const f = setupAttached(), reg = registerTrackPConnectedReadOnlyIpc(f.options);
    const trap = vi.fn(() => { throw Error('synthetic-secret'); });
    const handler = f.handlers.get(save)!;
    for (const value of [new Proxy(payload, { ownKeys: trap }),
      { ...payload, preferences: new Proxy(values, { ownKeys: trap }) },
      { ...payload, preferences: { ...values, appearance: new Proxy({ fontSize: 18 }, { getPrototypeOf: trap }) } }]) {
      expect(await handler(f.event, value)).toEqual(denied);
    }
    expect(trap).not.toHaveBeenCalled();
    expect(f.getOwner).not.toHaveBeenCalled();
    expect(f.authority.snapshot().phase).toBe('open');
    expect(await f.invoke(save, payload)).toEqual({ ok: true, data: updated });
    reg.closeAdmission(); await reg.drain();
  });

  it.each(['no-preference', 'unattached'] as const)(
    'stops %s event reads when the first sender getter closes admission', async mode => {
      const f = mode === 'no-preference' ? setup() : setupPreference();
      const reg = registerTrackPConnectedReadOnlyIpc(f.options);
      const handler = f.handlers.get('state:get')!;
      const sender = vi.fn(() => { reg.closeAdmission(); return f.contents; });
      const senderFrame = vi.fn(() => f.frame);
      const event = Object.defineProperties({}, {
        sender: { enumerable: true, get: sender }, senderFrame: { enumerable: true, get: senderFrame }
      }) as typeof f.event;
      expect(await handler(event)).toEqual(denied);
      expect(sender).toHaveBeenCalledTimes(1); expect(senderFrame).not.toHaveBeenCalled();
      await reg.drain();
    });

  describe('RI-5 boot IPC with genuine RI-1 lifecycle and mocked store', () => {
    const challengeChannel = 'trackP:bootChallenge', ackChannel = 'trackP:paintReady';
    const all = ['state:get', 'projects:list', 'geminiModels:get', 'gemini:enrollmentStatus', get, save,
      challengeChannel, ackChannel];
    const lifecycles: TrackPWindowLifecycle[] = [];
    afterEach(async () => {
      await Promise.all(lifecycles.splice(0).map(l => l.close()));
      fixture.boot = false;
      fixture.projectionBlocked = false;
    });

    function setupBoot() {
      const f = setupPreference();
      const session = {};
      const contents = Object.assign(f.contents, { session });
      const rendererRoot = path.dirname(rendererIndex);
      const policy = createTrackPConnectedWindowPolicy({ rendererRoot, rendererIndex, session,
        preload: path.join(path.dirname(rendererRoot), 'preload', 'index.js'),
        assets: [{ relativePath: 'assets/index.js', resourceType: 'script' }] });
      const slot: TrackPPreferenceOwnerSlot = { owner: f.owner, contents, frame: f.frame, indexUrl: url,
        epoch: 1, ownerDestroyed: false, contentsDestroyed: false };
      const authority = createTrackPCommitAuthority({ run: f.run, store: f.store, owner: f.owner, contents,
        indexUrl: url, runId: f.run.id, bootId: '99999999-8888-4777-8666-555555555555' });
      fixture.boot = true; fixture.authority = authority; fixture.slot = slot;
      fixture.authorizedRead.mockImplementation((r, s, lease) => {
        expect(r).toBe(f.run); expect(s).toBe(f.store);
        expect(authority.begin(lease, slot)).toEqual({ kind: 'read' });
        expect(authority.commit(lease, slot)).toBe(true);
        return defaults;
      });
      fixture.authorizedSave.mockImplementation((r, s, lease) => {
        expect(r).toBe(f.run); expect(s).toBe(f.store);
        expect(authority.begin(lease, slot)).toEqual({ kind: 'save', expectedRevision: 0, preferences: values });
        expect(authority.commit(lease, slot)).toBe(true);
        return updated;
      });
      let lifecycle!: TrackPWindowLifecycle;
      let reg: TrackPConnectedBootIpcRegistration | undefined;
      const adapters = {
        currentObservation: () => ({ ...slot }), show: vi.fn(() => true), writeReceipt: vi.fn(() => true),
        closeStore: () => { f.store.close(); }, closeAdmission: () => { reg?.closeAdmission(); },
        drain: async () => { await reg?.drain(); return true; },
        destroy: () => { lifecycle.windowClosed(f.owner, contents); }
      };
      const boot = createTrackPConnectedBootIpcFixture({ authority, policy, adapters });
      lifecycle = boot.lifecycle; lifecycles.push(lifecycle);
      f.onRevoked.mockImplementation(() => { void lifecycle.close(); });
      const options = { ...f.options, preference: { ...f.options.preference, attachment: { authority, slot } } };
      const document = () => {
        expect(lifecycle.beginInitialLoad(url)).toBe(true);
        expect(lifecycle.navigationStarted({ owner: f.owner, contents, url, isMainFrame: true })).toBe(true);
        expect(lifecycle.documentCommitted(slot)).toBe(true);
      };
      const register = () => { reg = registerTrackPConnectedBootIpc(boot.token, options); return reg; };
      const initial = async () => {
        expect(await f.invoke()).toMatchObject({ ok: true });
        expect(await f.invoke(get)).toEqual({ ok: true, data: defaults });
        const reply = await f.invoke(challengeChannel);
        const challenge = reply.ok ? parseTrackPBootChallenge(reply.data) : null;
        expect(challenge).not.toBeNull();
        return challenge!;
      };
      return { ...f, contents, session, policy, authority, slot, adapters, boot, lifecycle, options, document, register, initial };
    }

    it('requires the genuine one-use token and exact document before installing any handlers', () => {
      const f = setupBoot();
      for (const token of [null, {}, { ...f.boot.token }, new Proxy(f.boot.token, {})])
        expect(() => registerTrackPConnectedBootIpc(token, f.options)).toThrow();
      expect(() => registerTrackPConnectedBootIpc(f.boot.token, f.options)).toThrow();
      expect(() => registerTrackPConnectedReadOnlyIpc(f.options)).toThrow();
      expect(f.ipc.handle).not.toHaveBeenCalled();
      expect(() => createTrackPConnectedBootIpcFixture({ authority: { ...f.authority }, policy: f.policy, adapters: f.adapters })).toThrow();
      f.document();
      expect(() => registerTrackPConnectedBootIpc(f.boot.token, { ...f.options, state })).toThrow();
      expect(() => registerTrackPConnectedBootIpc(f.boot.token, { ...f.options, preference: {
        ...f.options.preference, attachment: { authority: f.authority, slot: { ...f.slot } }
      } })).toThrow();
      expect(f.ipc.handle).not.toHaveBeenCalled();
      f.register();
      expect([...f.handlers.keys()]).toEqual(all);
      expect(() => registerTrackPConnectedBootIpc(f.boot.token, f.options)).toThrow();
      expect(f.ipc.handle).toHaveBeenCalledTimes(8);
    });

    it('orders state, acknowledged leased snapshot, challenge and bounded ACK before enabling save', async () => {
      const f = setupBoot(); f.document(); const reg = f.register();
      for (const channel of all.slice(1)) expect(await f.invoke(channel)).toEqual(denied);
      expect(fixture.authorizedRead).not.toHaveBeenCalled();
      expect(await f.invoke()).toMatchObject({ ok: true });
      expect(await f.invoke()).toEqual(denied);
      expect(await f.invoke(challengeChannel)).toEqual(denied);
      expect(await f.invoke(get)).toEqual({ ok: true, data: defaults });
      expect(f.authority.snapshot().busy).toBe(false);
      expect(await f.invoke(challengeChannel, undefined)).toEqual(denied);
      const reply = await f.invoke(challengeChannel);
      const challenge = reply.ok ? parseTrackPBootChallenge(reply.data)! : null;
      expect(challenge).toMatchObject({ runId: f.run.id, bootId: f.authority.binding.bootId, epoch: 1 });
      expect(await f.invoke(ackChannel, { ...challenge, extra: true })).toEqual(denied);
      expect(await f.invoke(ackChannel, challenge, undefined)).toEqual(denied);
      expect(await f.handlers.get(ackChannel)!({ sender: {}, senderFrame: f.frame }, challenge)).toEqual(denied);
      expect(f.authority.snapshot().phase).toBe('open');
      const ack = f.invoke(ackChannel, challenge);
      let settled = false; void ack.then(() => { settled = true; });
      await Promise.resolve();
      for (const channel of all) expect(await f.invoke(channel, ...(channel === save ? [payload] : channel === ackChannel ? [challenge] : []))).toEqual(denied);
      expect(settled).toBe(false);
      expect(reg.isIdleReady()).toBe(false);
      expect(f.authority.snapshot().busy).toBe(false);
      expect(f.lifecycle.loadCompleted(f.slot)).toBe(true);
      expect(f.lifecycle.paintObserved(f.slot)).toBe(true);
      expect(await reg.bootReady).toBe(true);
      expect(settled).toBe(false);
      expect(await f.invoke(save, payload)).toEqual(denied);
      expect(reg.isIdleReady()).toBe(false);
      expect(reg.confirmReady()).toBe(true);
      expect(reg.confirmReady()).toBe(false);
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(reg.isIdleReady()).toBe(false);
      expect(await f.invoke(save, payload)).toEqual(denied);
      expect(reg.publishReady()).toBe(true);
      expect(await ack).toEqual({ ok: true, data: true });
      expect(reg.confirmReady()).toBe(false);
      expect(reg.publishReady()).toBe(false);
      expect(reg.isIdleReady()).toBe(true);
      expect(await f.invoke(save, payload)).toEqual({ ok: true, data: updated });
      expect(fixture.authorizedSave).toHaveBeenCalledTimes(1);
      expect(f.store.save).not.toHaveBeenCalled();
      expect(f.store.read).not.toHaveBeenCalled();
      expect(await f.invoke(ackChannel, challenge)).toEqual(denied);
    });

    it('blocks all eight reentrant channels during a leased save', async () => {
      const f = setupBoot(); f.document(); const reg = f.register();
      const challenge = await f.initial();
      f.lifecycle.loadCompleted(f.slot); f.lifecycle.paintObserved(f.slot);
      const ack = f.invoke(ackChannel, challenge);
      expect(await reg.bootReady).toBe(true);
      expect(reg.confirmReady()).toBe(true);
      expect(reg.publishReady()).toBe(true);
      expect(await ack).toEqual({ ok: true, data: true });
      const saveImpl = fixture.authorizedSave.getMockImplementation()!;
      let nested: Promise<unknown>[] = [];
      fixture.authorizedSave.mockImplementation((...args: unknown[]) => {
        nested = all.map(channel => f.invoke(channel, ...(channel === save ? [payload] : channel === ackChannel ? [challenge] : [])));
        return saveImpl(...args);
      });
      expect(await f.invoke(save, payload)).toEqual({ ok: true, data: updated });
      expect(await Promise.all(nested)).toEqual(all.map(() => denied));
      expect(fixture.authorizedSave).toHaveBeenCalledTimes(1);
      expect(f.authority.snapshot().busy).toBe(false);
    });

    it('revokes a valid-shaped wrong owned nonce, without returning a success or leaving handlers', async () => {
      const f = setupBoot(); f.document(); const reg = f.register();
      const challenge = await f.initial();
      const wrong = { ...challenge, nonce: '12345678-1234-4234-8234-123456789abc' };
      expect(await f.invoke(ackChannel, wrong)).toEqual(denied);
      expect(await reg.bootReady).toBe(false);
      expect(f.authority.snapshot().phase).toBe('revoked');
      expect(f.handlers.size).toBe(0);
      expect(fixture.authorizedSave).not.toHaveBeenCalled();
      expect(f.adapters.show).not.toHaveBeenCalled();
    });

    it('denies a pending ACK and drains it on direct close before paint', async () => {
      const f = setupBoot(); f.document(); const reg = f.register();
      const challenge = await f.initial();
      const ack = f.invoke(ackChannel, challenge);
      await Promise.resolve();
      reg.closeAdmission();
      expect(await ack).toEqual(denied);
      expect(await reg.bootReady).toBe(false);
      await reg.drain();
      expect(f.authority.snapshot().phase).toBe('revoked');
      expect(f.handlers.size).toBe(0);
      expect(f.adapters.show).not.toHaveBeenCalled();
    });

    it('denies the outward ACK when closed after internal proof retirement but before confirmation', async () => {
      const f = setupBoot(); f.document(); const reg = f.register();
      const challenge = await f.initial();
      f.lifecycle.loadCompleted(f.slot); f.lifecycle.paintObserved(f.slot);
      const ack = f.invoke(ackChannel, challenge);
      let settled = false; void ack.then(() => { settled = true; });
      expect(await reg.bootReady).toBe(true);
      expect(settled).toBe(false);
      reg.closeAdmission();
      expect(await ack).toEqual(denied);
      await reg.drain();
      expect(reg.confirmReady()).toBe(false);
      expect(reg.publishReady()).toBe(false);
      expect(reg.isIdleReady()).toBe(false);
      expect(f.authority.snapshot().phase).toBe('revoked');
      expect(f.handlers.size).toBe(0);
    });

    it('commits without outward ACK and publishes once after the main readiness promise in the same turn', async () => {
      const f = setupBoot(); f.document(); const reg = f.register();
      const challenge = await f.initial();
      f.lifecycle.loadCompleted(f.slot); f.lifecycle.paintObserved(f.slot);
      const order: string[] = [];
      let resolveWindowReady!: (ready: boolean) => void;
      const windowReady = new Promise<boolean>(resolve => { resolveWindowReady = resolve; });
      void windowReady.then(ready => order.push('windowReady:' + ready));
      const ack = f.invoke(ackChannel, challenge);
      void ack.then(reply => order.push('ack:' + reply.ok));
      expect(await reg.bootReady).toBe(true);
      expect(reg.publishReady()).toBe(false);
      expect(reg.confirmReady()).toBe(true);
      expect((reg.publishReady as (...args: unknown[]) => boolean)(undefined)).toBe(false);
      expect(order).toEqual([]);
      resolveWindowReady(true);
      expect(reg.publishReady()).toBe(true);
      expect(await ack).toEqual({ ok: true, data: true });
      expect(order).toEqual(['windowReady:true', 'ack:true']);
      expect(reg.publishReady()).toBe(false);
    });

    it('denies the committed but unpublished ACK if close wins before publication', async () => {
      const f = setupBoot(); f.document(); const reg = f.register();
      const challenge = await f.initial();
      f.lifecycle.loadCompleted(f.slot); f.lifecycle.paintObserved(f.slot);
      const ack = f.invoke(ackChannel, challenge);
      expect(await reg.bootReady).toBe(true);
      expect(reg.confirmReady()).toBe(true);
      reg.closeAdmission();
      expect(reg.publishReady()).toBe(false);
      expect(await ack).toEqual(denied);
      expect(reg.isIdleReady()).toBe(false);
      await reg.drain();
    });

    it.each(['revoked-before-close', 'notification-noop', 'notification-throws', 'graceful-lifecycle-close'] as const)(
      'retires internal pending ACK and drains without advancing timers on %s', async kind => {
        vi.useFakeTimers();
        try {
          const f = setupBoot(); f.document(); const reg = f.register();
          const challenge = await f.initial();
          const ack = f.invoke(ackChannel, challenge);
          await Promise.resolve();
          expect(f.lifecycle.snapshot().phase).toBe('document');
          if (kind === 'revoked-before-close') f.authority.revoke();
          if (kind === 'notification-noop') f.onRevoked.mockImplementation(() => {});
          if (kind === 'notification-throws') f.onRevoked.mockImplementation(() => { throw Error('synthetic-secret'); });
          if (kind === 'graceful-lifecycle-close') void f.lifecycle.close();
          else if (kind === 'notification-throws') expect(() => reg.closeAdmission()).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
          else reg.closeAdmission();
          expect(await ack).toEqual(denied);
          expect(await reg.bootReady).toBe(false);
          let drain: 'pending' | 'closed' | 'failed' = 'pending';
          const finished = reg.drain().then(() => { drain = 'closed'; }, () => { drain = 'failed'; });
          for (let i = 0; i < 20 && drain === 'pending'; i++) await Promise.resolve();
          expect(drain).toBe(kind === 'notification-throws' ? 'failed' : 'closed');
          await finished;
          expect(f.onRevoked).toHaveBeenCalledTimes(kind === 'graceful-lifecycle-close' ? 0 : 1);
          expect(f.authority.snapshot().phase).toBe('revoked');
          expect(f.handlers.size).toBe(0);
          expect(f.adapters.show).not.toHaveBeenCalled();
          await f.lifecycle.close();
        } finally { vi.useRealTimers(); }
      });

    it('does not invoke later owner callbacks after registration owner invalidation', () => {
      const f = setupBoot(); f.document();
      const contentsCheck = vi.spyOn(f.contents, 'isDestroyed');
      vi.spyOn(f.owner, 'isDestroyed').mockImplementationOnce(() => {
        f.authority.revoke(); return false;
      });
      expect(() => f.register()).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
      expect(contentsCheck).not.toHaveBeenCalled();
      expect(f.ipc.handle).not.toHaveBeenCalled();
      expect(f.handlers.size).toBe(0);
    });

    it('does not invoke later owner callbacks after request owner invalidation', async () => {
      const f = setupBoot(); f.document(); const reg = f.register();
      const contentsCheck = vi.spyOn(f.contents, 'isDestroyed');
      contentsCheck.mockClear();
      vi.spyOn(f.owner, 'isDestroyed').mockImplementationOnce(() => {
        f.authority.revoke(); return false;
      });
      expect(await f.invoke()).toEqual(denied);
      expect(contentsCheck).not.toHaveBeenCalled();
      await reg.drain();
      expect(f.handlers.size).toBe(0);
      expect(f.authority.snapshot().phase).toBe('revoked');
    });

    it('stops per-handler installation when the exact session drifts in the first callback', () => {
      const f = setupBoot(); f.document();
      const handle = f.ipc.handle.getMockImplementation()!;
      f.ipc.handle.mockImplementation((channel, handler) => {
        handle(channel, handler); f.contents.session = {};
      });
      expect(() => f.register()).toThrow('TRACK_P_CONNECTED_IPC_REFUSED');
      expect(f.ipc.handle).toHaveBeenCalledTimes(1);
      expect(f.handlers.size).toBe(0);
      expect(f.authority.snapshot().phase).toBe('revoked');
    });
  });
});

