import { describe, expect, it, vi } from 'vitest';
import {
  assertTrackPConnectedWindowPolicy, createTrackPConnectedWindowPolicy
} from '../src/main/track-p-connected-window-policy.js';

const refusal = 'TRACK_P_CONNECTED_WINDOW_POLICY_REFUSED';
const fixture = (windows = false) => {
  const parent = windows ? 'E:\\Synthetic Run\\out' : '/synthetic run/out';
  const sep = windows ? '\\' : '/';
  const rendererRoot = parent + sep + 'renderer';
  return { rendererRoot, rendererIndex: rendererRoot + sep + 'index.html', preload: parent + sep + 'preload' + sep + 'index.js',
    session: { opaque: true }, assets: [
      { relativePath: 'assets/index-A1.js', resourceType: 'script' },
      { relativePath: 'assets/index-B2.css', resourceType: 'stylesheet' },
      { relativePath: 'assets/icon.png', resourceType: 'image' },
      { relativePath: 'assets/font.woff2', resourceType: 'font' }
    ] };
};
const request = (url: string, resourceType = 'mainFrame') => ({ url, method: 'GET', resourceType, isMainFrame: true });
const posix = 'file:///synthetic%20run/out/renderer/';
const windows = 'file:///E:/Synthetic%20Run/out/renderer/';

describe('Track P connected window policy — pure main-supplied manifest', () => {
  it.each([[false, posix], [true, windows]] as const)('matches exact canonical projection independent of host platform (%s)', (win, base) => {
    const policy = createTrackPConnectedWindowPolicy(fixture(win));
    assertTrackPConnectedWindowPolicy(policy);
    expect(policy.indexUrl).toBe(base + 'index.html');
    expect(policy.matchesInitialUrl(base + 'index.html')).toBe(true);
    expect(policy.matchesRequest(request(base + 'index.html'))).toBe(true);
    expect(policy.matchesRequest(request(base + 'assets/index-A1.js', 'script'))).toBe(true);
    expect(policy.matchesRequest(request(base + 'assets/index-B2.css', 'stylesheet'))).toBe(true);
    expect(policy.matchesRequest(request(base + 'assets/icon.png', 'image'))).toBe(true);
    expect(policy.matchesRequest(request(base + 'assets/font.woff2', 'font'))).toBe(true);
    expect(policy.matchesInitialUrl(base + 'assets/index-A1.js')).toBe(false);
  });
  it('fixes immutable secure BrowserWindow options and preserves the exact opaque session without freezing or reading it', () => {
    const input = fixture();
    const getter = vi.fn(() => { throw Error('private'); });
    Object.defineProperty(input.session, 'private', { get: getter });
    const policy = createTrackPConnectedWindowPolicy(input);
    expect(policy.windowOptions).toEqual({ show: false, paintWhenInitiallyHidden: true,
      webPreferences: { preload: input.preload, session: input.session, sandbox: true, contextIsolation: true,
        webSecurity: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
        webviewTag: false, devTools: false } });
    expect(policy.windowOptions.webPreferences.session).toBe(input.session);
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.windowOptions)).toBe(true);
    expect(Object.isFrozen(policy.windowOptions.webPreferences)).toBe(true);
    expect(Object.isFrozen(input.session)).toBe(false);
    expect(Reflect.set(policy.windowOptions.webPreferences, 'sandbox', false)).toBe(false);
    expect(Reflect.set(policy.windowOptions.webPreferences, 'partition', 'persist:foreign')).toBe(false);
    expect(Reflect.set(policy.windowOptions.webPreferences, 'additionalArguments', ['--unsafe'])).toBe(false);
    expect(getter).not.toHaveBeenCalled();
  });
  it('never grants user navigation, popup, permission, chooser, download, webview, auth or certificate actions', () => {
    const policy = createTrackPConnectedWindowPolicy(fixture());
    for (const deny of [policy.allowsNavigation, policy.allowsWindowOpen, policy.allowsPermission, policy.allowsChooser,
      policy.allowsDownload, policy.allowsWebview, policy.allowsAuthentication, policy.allowsCertificate]) {
      expect(deny(policy.indexUrl, 'approved')).toBe(false);
      expect(deny(new Proxy({}, { get() { throw Error('must not inspect'); } }))).toBe(false);
    }
  });
  it('captures manifest, path and session identity independently of later input mutations', () => {
    const input = fixture(); const expectedSession = input.session;
    const policy = createTrackPConnectedWindowPolicy(input);
    input.assets[0]!.relativePath = 'assets/foreign.js'; input.assets.push({ relativePath: 'normal.js', resourceType: 'script' });
    input.rendererIndex = '/foreign/index.html'; input.preload = '/foreign/preload.js'; input.session = { opaque: false };
    expect(policy.matchesRequest(request(posix + 'assets/index-A1.js', 'script'))).toBe(true);
    expect(policy.matchesRequest(request(posix + 'assets/foreign.js', 'script'))).toBe(false);
    expect(policy.matchesRequest(request(posix + 'normal.js', 'script'))).toBe(false);
    expect(policy.windowOptions.webPreferences.session).toBe(expectedSession);
    expect(policy.windowOptions.webPreferences.preload).toBe('/synthetic run/out/preload/index.js');
    expect(policy.indexUrl).toBe(posix + 'index.html');
  });
  it.each([
    'file://localhost/synthetic%20run/out/renderer/index.html', 'file://host/synthetic%20run/out/renderer/index.html',
    'file://user@host/synthetic%20run/out/renderer/index.html', 'FILE:///synthetic%20run/out/renderer/index.html',
    'file:/synthetic%20run/out/renderer/index.html', 'file:////synthetic%20run/out/renderer/index.html',
    posix + 'index.html?', posix + 'index.html#', posix + 'index.html?x=1', posix + 'index.html#top',
    posix + '%69ndex.html', posix + './index.html', posix + 'assets/../index.html', posix + '%2e/index.html',
    posix + '%2findex.html', posix + '%5cindex.html', posix + 'index.html%00', posix + 'Index.html',
    posix + 'index.html/', posix + 'index.html ', posix + 'index.html\n',
    'file:///synthetic run/out/renderer/index.html', 'file:///synthetic%2520run/out/renderer/index.html',
    'file:///foreign/index.html', 'http://127.0.0.1:34765/index.html', 'http://localhost/index.html',
    'https://example.invalid/index.html', 'data:text/html,hi', 'blob:file:///index.html', 'about:blank'
  ])('rejects URL alias/foreign target %s', url => {
    const policy = createTrackPConnectedWindowPolicy(fixture());
    expect(policy.matchesInitialUrl(url)).toBe(false);
    expect(policy.matchesRequest(request(url))).toBe(false);
  });
  it.each(['file:///e:/Synthetic%20Run/out/renderer/index.html', 'file:///E|/Synthetic%20Run/out/renderer/index.html',
    'file:///E:/Synthetic%20Run/out/Renderer/index.html', 'file:///E:\\Synthetic%20Run\\out\\renderer\\index.html',
    windows + 'index.html:stream', windows + 'index.html.', windows + 'index.html%20'])('rejects Windows URL aliases %s', url => {
    const policy = createTrackPConnectedWindowPolicy(fixture(true));
    expect(policy.matchesInitialUrl(url)).toBe(false);
    expect(policy.matchesRequest(request(url))).toBe(false);
  });
  it.each([
    { ...request(posix + 'index.html'), method: 'POST' }, { ...request(posix + 'index.html'), method: 'get' },
    { ...request(posix + 'index.html'), method: 'HEAD' }, { ...request(posix + 'index.html'), isMainFrame: false },
    { ...request(posix + 'assets/index-A1.js', 'script'), isMainFrame: false },
    request(posix + 'index.html', 'subFrame'), request(posix + 'index.html', 'script'),
    request(posix + 'assets/index-A1.js', 'mainFrame'), request(posix + 'assets/index-A1.js', 'xhr'),
    request(posix + 'assets/index-A1.js', 'other'), request(posix + 'assets/index-A1.js', 'stylesheet'),
    request(posix + 'assets/other.js', 'script'), request(posix + 'assets/index-A1.js?x', 'script'),
    request(posix + 'assets/index-A1.js#x', 'script'), request(posix + 'assets/', 'script'),
    { ...request(posix + 'index.html'), grant: true }, { url: posix + 'index.html', method: 'GET', resourceType: 'mainFrame' }, null
  ])('rejects wrong request method/type/frame/manifest or shape %j', value => {
    expect(createTrackPConnectedWindowPolicy(fixture()).matchesRequest(value)).toBe(false);
  });
  it.each([
    '/relative/../out/renderer', 'relative/out/renderer', '//host/out/renderer', '/a//out/renderer', '/a/out/renderer/',
    '/a/./out/renderer', '/a/%2e/out/renderer', '/a/out/renderer#fragment', '/a/out/renderer?query', '/a/out/renderer.',
    'e:\\a\\out\\renderer', 'E:/a/out/renderer', 'E:\\a\\..\\out\\renderer', 'E:\\A~1\\out\\renderer',
    'E:\\CON\\out\\renderer', 'E:\\NUL.txt\\out\\renderer', 'E:\\COM1\\out\\renderer', 'E:\\CONIN$\\out\\renderer',
    'E:\\a.\\out\\renderer', 'E:\\a \\out\\renderer', 'E:\\a:stream\\out\\renderer', '\\\\host\\share\\out\\renderer'
  ])('rejects ambiguous canonical root even if all supplied paths agree: %s', rendererRoot => {
    const sep = rendererRoot.includes('\\') ? '\\' : '/';
    const parent = rendererRoot.slice(0, rendererRoot.lastIndexOf(sep));
    expect(() => createTrackPConnectedWindowPolicy({ ...fixture(), rendererRoot, rendererIndex: rendererRoot + sep + 'index.html',
      preload: parent + sep + 'preload' + sep + 'index.js' })).toThrow(refusal);
  });
  it.each([
    '', '/assets/a.js', 'C:/a.js', '../a.js', './a.js', 'assets/../a.js', 'assets//a.js', 'assets\\a.js',
    'assets/%61.js', 'assets/a.js?x', 'assets/a.js#x', 'assets/a.js.', 'assets/a.js ', 'assets/A~1.js',
    'assets/NUL.js', 'assets/a.js:stream', 'index.html', 'assets/' + 'a'.repeat(1025) + '.js'
  ])('rejects malformed/ambiguous relative asset %s', relativePath => {
    expect(() => createTrackPConnectedWindowPolicy({ ...fixture(), assets: [{ relativePath, resourceType: 'script' }] })).toThrow(refusal);
  });
  it.each([
    [{ relativePath: 'a.js', resourceType: 'xhr' }], [{ relativePath: 'a.js', resourceType: 'mainFrame' }],
    [{ relativePath: 'a.js', resourceType: 'script', grant: true }], [{ relativePath: 'a.css', resourceType: 'script' }],
    [{ relativePath: 'a.js', resourceType: 'script' }, { relativePath: 'a.js', resourceType: 'script' }],
    [{ relativePath: 'a.js', resourceType: 'script' }, { relativePath: 'A.js', resourceType: 'script' }],
    [{ relativePath: 'assets/a.js', resourceType: 'script' }, { relativePath: 'Assets/b.js', resourceType: 'script' }],
    [{ relativePath: 'a.js', resourceType: 'script' }, { relativePath: 'a.js/b.js', resourceType: 'script' }]
  ].map(assets => [assets]))('refuses unsupported type, extra fields, duplicate/colliding manifest %j', assets => {
    expect(() => createTrackPConnectedWindowPolicy({ ...fixture(), assets })).toThrow(refusal);
  });
  it('bounds manifest, paths and request URL lengths', () => {
    const assets = Array.from({ length: 257 }, (_, i) => ({ relativePath: `${i}.js`, resourceType: 'script' }));
    expect(() => createTrackPConnectedWindowPolicy({ ...fixture(), assets })).toThrow(refusal);
    expect(() => createTrackPConnectedWindowPolicy({ ...fixture(), assets: assets.slice(0, 256) })).not.toThrow();
    expect(() => createTrackPConnectedWindowPolicy({ ...fixture(), assets: [{ relativePath: 'x'.repeat(256) + '.js', resourceType: 'script' }] })).toThrow(refusal);
    const policy = createTrackPConnectedWindowPolicy({ ...fixture(), assets: [] });
    expect(policy.matchesRequest(request(posix + 'index.html'))).toBe(true);
    expect(policy.matchesRequest(request(posix + 'a'.repeat(5000), 'script'))).toBe(false);
  });
  it.each([
    { rendererIndex: '/foreign/index.html' }, { rendererIndex: '/synthetic run/out/renderer/other.html' },
    { preload: '/foreign/preload/index.js' }, { preload: '/synthetic run/out/preload/normal.js' },
    { session: null }, { session: 'defaultSession' }, { session: [] }, { session: () => ({}) },
    { partition: 'persist:normal' }, { additionalArguments: ['--anything'] }, { nodeIntegration: true }
  ])('refuses unsafe window inputs %j', change => {
    expect(() => createTrackPConnectedWindowPolicy({ ...fixture(), ...change })).toThrow(refusal);
  });
  it('refuses fabricated/cloned policy identity before inspecting object properties', () => {
    const original = createTrackPConnectedWindowPolicy(fixture());
    expect(() => assertTrackPConnectedWindowPolicy({ ...original })).toThrow(refusal);
    const getter = vi.fn(() => { throw Error('private'); });
    expect(() => assertTrackPConnectedWindowPolicy(Object.defineProperty({}, 'indexUrl', { get: getter }))).toThrow(refusal);
    expect(getter).not.toHaveBeenCalled();
  });
  it('sanitizes accessor/symbol/inherited/proxy failures without calling data getters', () => {
    const getter = vi.fn(() => { throw Error('secret/path'); });
    const assets = fixture().assets;
    Object.defineProperty(assets, '0', { get: getter });
    const bad = [Object.defineProperty(fixture(), 'preload', { get: getter }),
      Object.assign(fixture(), { [Symbol('secret')]: true }), Object.create(fixture()),
      { ...fixture(), assets }, { ...fixture(), assets: Object.assign(fixture().assets, { extra: true }) },
      { ...fixture(), assets: [Object.defineProperty({ resourceType: 'script' }, 'relativePath', { enumerable: true, get: getter })] },
      new Proxy(fixture(), { ownKeys() { throw Error('secret/path'); } })];
    for (const value of bad) expect(() => createTrackPConnectedWindowPolicy(value)).toThrow(new Error(refusal));
    const policy = createTrackPConnectedWindowPolicy(fixture());
    expect(policy.matchesRequest(Object.defineProperty(request(posix + 'index.html'), 'url', { get: getter }))).toBe(false);
    expect(policy.matchesRequest(new Proxy(request(posix + 'index.html'), { ownKeys() { throw Error('secret/path'); } }))).toBe(false);
    expect(policy.matchesInitialUrl({ toString: getter })).toBe(false);
    expect(getter).not.toHaveBeenCalled();
  });
});
