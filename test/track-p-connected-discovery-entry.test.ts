import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({
  exit: vi.fn(),
  forbidden: vi.fn((_key: PropertyKey) => { throw new Error('refused discovery entry must not acquire app authority'); }),
  admit: vi.fn(() => { throw new Error('private admission failure'); }),
  bind: vi.fn(),
  deferred: vi.fn()
}));
vi.mock('electron', () => ({
  app: new Proxy({ exit: mocked.exit }, {
    get(target, key) { return key === 'exit' ? target.exit : mocked.forbidden(key); }
  })
}));
vi.mock('../src/main/track-p-connected-admission.js', () => { throw new Error('admission not approved'); });
vi.mock('../src/main/track-p-connected-electron.js', () => { throw new Error('adapter not approved'); });
vi.mock('../src/main/track-p-connected-discovery-native-admission.js', () => ({
  admitTrackPDiscoveryNative: mocked.admit, createTrackPDiscoveryNativeReceiptBinding: mocked.bind
}));
vi.mock('../src/main/track-p-connected-discovery-native-adapter.js', () => {
  mocked.deferred(); throw new Error('adapter must not load on admission refusal');
});

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('RI-D5c admission-refused discovery entry (mocked Electron only)', () => {
  it('refuses with fixed text and exit1; no app authority or deferred import', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../src/main/track-p-connected-discovery-entry.js');
    expect(error.mock.calls).toEqual([['TRACK_P_CONNECTED_REFUSED:DISCOVERY_ADMISSION_HOLD']]);
    expect(mocked.exit.mock.calls).toEqual([[1]]);
    expect(mocked.forbidden).not.toHaveBeenCalled();
    expect(mocked.admit).toHaveBeenCalledTimes(1);
    expect(mocked.bind).not.toHaveBeenCalled();
    expect(mocked.deferred).not.toHaveBeenCalled();
    expect(error.mock.invocationCallOrder[0]!).toBeLessThan(mocked.exit.mock.invocationCallOrder[0]!);
  });

  it('still requests exit1 if the refusal logger throws', async () => {
    const failure = new Error('synthetic logger failure');
    vi.spyOn(console, 'error').mockImplementation(() => { throw failure; });
    await import('../src/main/track-p-connected-discovery-entry.js');
    expect(mocked.exit.mock.calls).toEqual([[1]]);
    expect(mocked.forbidden).not.toHaveBeenCalled();
    expect(mocked.bind).not.toHaveBeenCalled();
    expect(mocked.deferred).not.toHaveBeenCalled();
  });
});
