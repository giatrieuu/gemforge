/** RI-1 pure projection of a main-owned expected asset manifest and session.
 * Lexical path/URL consistency is not filesystem identity, asset provenance,
 * native frame attribution, or OS containment. The future adapter must supply
 * independent trusted inputs and enforce these decisions before any effects. */

const REFUSED = 'TRACK_P_CONNECTED_WINDOW_POLICY_REFUSED';
const MAX_ASSETS = 256;
const MAX_RELATIVE = 1024;
const MAX_PATH = 4096;
const MAX_URL = 8192;
const policies = new WeakSet<object>();

export type TrackPConnectedAssetType = 'script' | 'stylesheet' | 'image' | 'font';
export type TrackPConnectedWindowPolicyInput = Readonly<{
  rendererRoot: string;
  rendererIndex: string;
  preload: string;
  session: object;
  assets: readonly Readonly<{ relativePath: string; resourceType: TrackPConnectedAssetType }>[];
}>;

function refuse(): never { throw new Error(REFUSED); }

function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return refuse();
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return refuse();
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(key => typeof key !== 'string' || !keys.includes(key as K))) return refuse();
  const captured = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) return refuse();
    captured[key] = d.value;
  }
  return captured;
}

function assetRows(value: unknown): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return refuse();
  const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > MAX_ASSETS ||
      Reflect.ownKeys(value).length !== length + 1) return refuse();
  const rows: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) return refuse();
    rows.push(d.value);
  }
  return rows;
}

function validComponent(part: string): boolean {
  // Deliberately conservative across both path flavors. No percent spelling,
  // drive/ADS syntax, device names, 8.3 aliases or Unicode normalization drift.
  if (!part || part.length > 255 || part.normalize('NFC') !== part ||
      /[\p{Cc}\p{Cf}\uD800-\uDFFF<>:"|?*\\/%#~]/u.test(part) || /^[ ]|[. ]$/.test(part)) return false;
  const stem = part.split('.')[0]!.trimEnd();
  return !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(stem);
}

type PathFlavor = Readonly<{ separator: '/' | '\\'; parts: string[]; prefix: string }>;
function absolute(value: unknown): PathFlavor {
  if (typeof value !== 'string' || value.length > MAX_PATH) return refuse();
  const win = /^[A-Z]:\\/.test(value);
  if (!win && !value.startsWith('/')) return refuse();
  const separator = win ? '\\' : '/';
  const parts = value.slice(win ? 3 : 1).split(separator);
  if (parts.length > 64 || parts.some(part => !validComponent(part))) return refuse();
  return { separator, parts, prefix: win ? value.slice(0, 2) : '' };
}

function fileUrl(value: string): string {
  const p = absolute(value);
  // Explicit path flavor, never the host OS default. WHATWG serializes spaces
  // and Unicode; raw input paths have already excluded ambiguous URL syntax.
  const url = new URL('file:///' + (p.prefix ? p.prefix + '/' : '') + p.parts.join('/'));
  if (url.protocol !== 'file:' || url.host || url.username || url.password || url.search || url.hash ||
      url.href.length > MAX_URL) return refuse();
  return url.href;
}

function relative(value: unknown): string[] {
  if (typeof value !== 'string' || value.length > MAX_RELATIVE) return refuse();
  const parts = value.split('/');
  if (parts.length > 64 || parts.some(part => !validComponent(part))) return refuse();
  return parts;
}

function assetType(value: unknown, name: string): TrackPConnectedAssetType {
  // Type is explicit, independently supplied, and never inferred from a request.
  switch (value) {
    case 'script': if (/\.(?:js|mjs)$/.test(name)) return value; break;
    case 'stylesheet': if (/\.css$/.test(name)) return value; break;
    case 'image': if (/\.(?:png|jpe?g|gif|webp|avif|svg|ico)$/.test(name)) return value; break;
    case 'font': if (/\.(?:woff2?|ttf|otf|eot)$/.test(name)) return value; break;
  }
  return refuse();
}

const deny = (..._args: unknown[]): false => false;

export function createTrackPConnectedWindowPolicy(input: unknown) {
  try {
    const x = fields(input, ['rendererRoot', 'rendererIndex', 'preload', 'session', 'assets']);
    if (typeof x.rendererRoot !== 'string' || typeof x.rendererIndex !== 'string' || typeof x.preload !== 'string' ||
        x.session === null || typeof x.session !== 'object' || Array.isArray(x.session)) return refuse();
    const root = x.rendererRoot, p = absolute(root), sep = p.separator;
    // The selected renderer and preload are siblings in the emitted out tree.
    if (p.parts[p.parts.length - 1] !== 'renderer' || p.parts.length < 2 ||
        x.rendererIndex !== root + sep + 'index.html' ||
        x.preload !== root.slice(0, root.length - 'renderer'.length) + 'preload' + sep + 'index.js') return refuse();
    const indexUrl = fileUrl(x.rendererIndex);
    // Validate exact preload path too; retain the original path and session.
    fileUrl(x.preload);
    const expected = new Map<string, 'mainFrame' | TrackPConnectedAssetType>([[indexUrl, 'mainFrame']]);
    const names = new Map<string, { spelling: string; directory: boolean }>([['index.html', { spelling: 'index.html', directory: false }]]);
    for (const raw of assetRows(x.assets)) {
      const row = fields(raw, ['relativePath', 'resourceType']);
      const parts = relative(row.relativePath);
      const type = assetType(row.resourceType, parts[parts.length - 1]!);
      // No duplicate files, case aliases, or file/directory collisions even
      // when the manifest entries were supplied with different resource types.
      for (let i = 1; i <= parts.length; i++) {
        const spelling = parts.slice(0, i).join('/'), key = spelling.toLowerCase(), directory = i < parts.length;
        const prior = names.get(key);
        if (prior && (!directory || !prior.directory || prior.spelling !== spelling)) return refuse();
        if (!prior) names.set(key, { spelling, directory });
      }
      const url = fileUrl(root + sep + parts.join(sep));
      if (expected.has(url)) return refuse();
      expected.set(url, type);
    }
    const windowOptions = Object.freeze({ show: false, paintWhenInitiallyHidden: true,
      webPreferences: Object.freeze({ preload: x.preload, session: x.session,
        sandbox: true, contextIsolation: true, webSecurity: true, nodeIntegration: false,
        nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false, devTools: false }) } as const);
    const policy = Object.freeze({
      indexUrl, windowOptions,
      matchesInitialUrl(value: unknown): boolean { return value === indexUrl; },
      /** isMainFrame is the trusted adapter's attribution to the owned top-level
       * document, not a claim from the renderer or a raw URL proof. Lifecycle
       * owns single-use initial load/document commit, not this predicate. */
      matchesRequest(value: unknown): boolean {
        try {
          const r = fields(value, ['url', 'method', 'resourceType', 'isMainFrame']);
          if (r.method !== 'GET' || r.isMainFrame !== true || typeof r.url !== 'string' || r.url.length > MAX_URL) return false;
          const type = expected.get(r.url);
          return type !== undefined && r.resourceType === type;
        } catch { return false; }
      },
      allowsPermission: deny, allowsChooser: deny, allowsWindowOpen: deny, allowsNavigation: deny,
      allowsDownload: deny, allowsWebview: deny, allowsAuthentication: deny, allowsCertificate: deny
    });
    policies.add(policy);
    return policy;
  } catch { return refuse(); }
}

export type TrackPConnectedWindowPolicy = ReturnType<typeof createTrackPConnectedWindowPolicy>;

/** Structural lookalikes are not the exact main-created policy instance. */
export function assertTrackPConnectedWindowPolicy(value: unknown): asserts value is TrackPConnectedWindowPolicy {
  if (typeof value !== 'object' || value === null || !policies.has(value)) refuse();
}
