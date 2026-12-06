/** DEC-4a: proposed P1a ceiling only. No runtime admission or authority. */
export const TRACK_P_CONNECTED_BUILD = 'GF_TRACK_P_CONNECTED_V1';
export const TRACK_P_CONNECTED_LANE = 'track-p-connected-v1';
export const TRACK_P_CONNECTED_PORT = 34765;
export const TRACK_P_CONNECTED_HOST = '127.0.0.1';

/** Immutable proposed maximum, never a capability grant or an effective
 * configuration. Future runtime must enforce this at every authority boundary;
 * even the two permitted activities require separate authorization. */
export const TRACK_P_CONNECTED_P1A_CEILING = Object.freeze({
  pairing: true,
  modelModeObservation: true,
  send: false,
  draftSubmission: false,
  queue: false,
  replay: false,
  toolDispatch: false,
  workers: false,
  osFallback: false,
  projectLock: true,
  secretsShield: true,
  readOnly: true,
  projectScope: 'synthetic-only'
} as const);

export function isTrackPConnectedEndpoint(host: unknown, port: unknown): boolean {
  return host === TRACK_P_CONNECTED_HOST && port === TRACK_P_CONNECTED_PORT;
}

export function isTrackPConnectedOrigin(value: unknown): value is string {
  return typeof value === 'string' && /^chrome-extension:\/\/[a-p]{32}(?![\s\S])/.test(value);
}

export function isTrackPConnectedStamp(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{12}(?![\s\S])/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Compare observed identity against independently pinned deployment values.
 * A match does not prove a browser, profile, grant, credential or epoch.
 * Never derive expected values from request headers or the observed peer.
 */
export function matchesTrackPConnectedIdentity(expected: unknown, observed: unknown): boolean {
  if (!record(expected) || !record(observed)) return false;
  return isTrackPConnectedOrigin(expected.extensionOrigin) &&
    isTrackPConnectedStamp(expected.extensionStamp) &&
    observed.extensionOrigin === expected.extensionOrigin &&
    observed.extensionStamp === expected.extensionStamp &&
    observed.app === 'gemforge' && observed.build === TRACK_P_CONNECTED_BUILD &&
    observed.lane === TRACK_P_CONNECTED_LANE &&
    isTrackPConnectedEndpoint(observed.host, observed.port);
}

/** Match the raw request target, before URL decoding or normalization.
 * Each future handler still needs independent authorization, validation and
 * review of its effects. In particular pairing is human-confirmed and model
 * reporting requires the enrolled owner and a restricted observation payload.
 * Normal /status is excluded: it offers queued work and performs recovery.
 * Readiness itself only reads enrollment and diagnostic state; its normal
 * shared request preamble updates extension/presence state. Do not register
 * or delegate to the existing normal handler unmodified.
 * CORS preflight is excluded pending a separate bounded transport review.
 */
export function isTrackPConnectedRouteWithinCeiling(method: unknown, path: unknown): boolean {
  if (method === 'GET') return path === '/hello';
  if (method !== 'POST') return false;
  switch (path) {
    case '/pair':
    case '/gemini/enroll/claim':
    case '/gemini/enroll/verify-profile':
    case '/gemini/placement/readiness':
    case '/gemini/models':
      return true;
    default:
      return false;
  }
}

/** Candidate IPC/action names only. No normal handler registration, renderer
 * authority, arbitrary dispatch, settings writes or active model discovery.
 */
export function isTrackPConnectedIpcWithinCeiling(channel: unknown): boolean {
  switch (channel) {
    case 'gemini:enrollmentStart':
    case 'gemini:enrollmentStatus':
    case 'gemini:enrollmentRevoke':
    case 'geminiModels:get':
      return true;
    default:
      return false;
  }
}
