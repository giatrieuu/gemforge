import { describe, expect, it } from 'vitest';
import {
  TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE, TRACK_P_CONNECTED_PORT,
  TRACK_P_CONNECTED_HOST, TRACK_P_CONNECTED_P1A_CEILING, matchesTrackPConnectedIdentity,
  isTrackPConnectedEndpoint, isTrackPConnectedOrigin, isTrackPConnectedStamp,
  isTrackPConnectedRouteWithinCeiling, isTrackPConnectedIpcWithinCeiling
} from '../src/main/track-p-connected-policy';

const expected = { extensionOrigin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', extensionStamp: '012345abcdef' };
const observed = { ...expected, host: '127.0.0.1', port: 34765, lane: 'track-p-connected-v1', build: 'GF_TRACK_P_CONNECTED_V1', app: 'gemforge' };

describe('Track P connected policy foundation (not runtime authorization)', () => {
  it('declares a frozen ceiling with mandatory safety locks and no delivery or execution authority', () => {
    expect(TRACK_P_CONNECTED_P1A_CEILING).toEqual({
      pairing: true, modelModeObservation: true,
      send: false, draftSubmission: false, queue: false, replay: false,
      toolDispatch: false, workers: false, osFallback: false,
      projectLock: true, secretsShield: true, readOnly: true,
      projectScope: 'synthetic-only'
    });
    expect(Object.isFrozen(TRACK_P_CONNECTED_P1A_CEILING)).toBe(true);
    expect(Reflect.set(TRACK_P_CONNECTED_P1A_CEILING, 'send', true)).toBe(false);
    expect(Reflect.deleteProperty(TRACK_P_CONNECTED_P1A_CEILING, 'projectLock')).toBe(false);
    expect(Reflect.set(TRACK_P_CONNECTED_P1A_CEILING, 'unknown', true)).toBe(false);
  });
  it('pins the distinct identity and exact endpoint', () => {
    expect([TRACK_P_CONNECTED_BUILD, TRACK_P_CONNECTED_LANE, TRACK_P_CONNECTED_PORT, TRACK_P_CONNECTED_HOST]).toEqual([
      'GF_TRACK_P_CONNECTED_V1', 'track-p-connected-v1', 34765, '127.0.0.1'
    ]);
    expect(isTrackPConnectedEndpoint('127.0.0.1', 34765)).toBe(true);
    expect(matchesTrackPConnectedIdentity(expected, observed)).toBe(true);
  });
  it.each([['localhost', 34765], ['0.0.0.0', 34765], ['::1', 34765], ['127.0.0.1', 28765], ['127.0.0.1', '34765'], ['127.0.0.1', 34766]])('rejects nonexact endpoint %s:%s', (host, port) => {
    expect(isTrackPConnectedEndpoint(host, port)).toBe(false);
  });
  it.each([
    { lane: 'track-p-connected-v2' }, { build: 'GF_NATIVE_ISOLATION_DISCONNECTED_V1' }, { app: 'cos' },
    { host: 'localhost' }, { port: 28765 }, { extensionOrigin: 'chrome-extension://pppppppppppppppppppppppppppppppp' },
    { extensionStamp: 'abcdef012345' }, { extensionStamp: undefined }, { extensionOrigin: undefined },
    { lane: undefined }, { build: undefined }, { app: undefined }, { port: '34765' }
  ])('rejects mismatched observed identity %j', change => {
    expect(matchesTrackPConnectedIdentity(expected, { ...observed, ...change })).toBe(false);
  });
  it.each(['', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop\n', 'chrome-extension://qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq', 'moz-extension://abcdefghijklmnopabcdefghijklmnop', 'https://abcdefghijklmnopabcdefghijklmnop', undefined])('rejects malformed expected origin %s even if observed agrees', extensionOrigin => {
    expect(isTrackPConnectedOrigin(extensionOrigin)).toBe(false);
    expect(matchesTrackPConnectedIdentity({ ...expected, extensionOrigin }, { ...observed, extensionOrigin })).toBe(false);
  });
  it.each(['', '012345ABCDEF', '012345abcdef\n', '012345abcde', '012345abcdef0', undefined])('rejects malformed expected stamp %s even if observed agrees', extensionStamp => {
    expect(isTrackPConnectedStamp(extensionStamp)).toBe(false);
    expect(matchesTrackPConnectedIdentity({ ...expected, extensionStamp }, { ...observed, extensionStamp })).toBe(false);
  });
  it('rejects missing expected/observed identity and header-only claims', () => {
    expect(matchesTrackPConnectedIdentity(null, observed)).toBe(false);
    expect(matchesTrackPConnectedIdentity(expected, null)).toBe(false);
    expect(matchesTrackPConnectedIdentity(expected, { authorization: 'Bearer fake', 'x-extension-build': expected.extensionStamp })).toBe(false);
  });
  it.each([['GET', '/hello'], ['POST', '/pair'], ['POST', '/gemini/enroll/claim'], ['POST', '/gemini/enroll/verify-profile'], ['POST', '/gemini/placement/readiness'], ['POST', '/gemini/models']])('includes only the exact proposed operation %s %s', (method, path) => {
    expect(isTrackPConnectedRouteWithinCeiling(method, path)).toBe(true);
  });
  it.each([
    ['POST', '/hello'], ['GET', '/pair'], ['OPTIONS', '/pair'], ['post', '/pair'], ['POST', '/pair/'],
    ['POST', '/pair?reuse=true'], ['POST', '/%70air'], ['POST', '/x/../pair'], ['POST', '//pair'],
    ['GET', '/status'], ['POST', '/status'], ['POST', '/gemini/enroll/renew'], ['POST', '/gemini/placement/pause'],
    ['POST', '/placement/poll'], ['POST', '/input/claim'], ['POST', '/input/ack'], ['POST', '/commands/redeem'],
    ['POST', '/commands/revivals/pending'], ['POST', '/commands/step'], ['POST', '/mcp-bridge/call'],
    ['GET', '/mcp-bridge/tools'], ['POST', '/mcp-bridge/context-delivery'], ['POST', '/goal/draft'],
    ['POST', '/events'], ['POST', '/models'], ['POST', '/settings'], ['POST', '/extension/update'],
    ['POST', '/unknown'], ['POST', '/gemini/models/send'], ['POST', '/worker-archive/next']
  ])('excludes %s %s', (method, path) => {
    expect(isTrackPConnectedRouteWithinCeiling(method, path)).toBe(false);
  });
  it.each(['gemini:enrollmentStart', 'gemini:enrollmentStatus', 'gemini:enrollmentRevoke', 'geminiModels:get'])('includes proposed IPC %s', channel => {
    expect(isTrackPConnectedIpcWithinCeiling(channel)).toBe(true);
  });
  it.each(['gemini:enrollmentSelect', 'gemini:workersSetPaused', 'geminiModels:request', 'settings:save', 'settings:importApply', 'state:get', 'sessions:send', 'sessions:stageLongText', 'sessions:retainDraftAttachments', 'sessions:sendQueuedNow', 'sessions:outbox', 'automation:resumeNow', 'sessions:resumeFromHandoff', 'swarm:reset', 'desktop:requestAccessibility', 'chatModels:request', 'secret:set', 'bridge:downloadExtension', 'update:install', 'unknown', 'geminiModels:get ', 'toString', '__proto__'])('excludes IPC %s', channel => {
    expect(isTrackPConnectedIpcWithinCeiling(channel)).toBe(false);
  });
});
