/**
 * Service worker: the only part of the extension that talks to the app.
 *
 * The pairing token lives here and in chrome.storage.local, never in a content
 * script and never in the page. A content script that were somehow compromised can
 * ask this worker to post observations about the page it is already reading; it
 * cannot read the token, cannot reach the app on its own (the app refuses a
 * https://chatgpt.com origin), and there is no message that makes the app touch a
 * file, run a command or change a permission.
 *
 * Discovery is a scan of five fixed loopback ports for a /hello that identifies the
 * app. Nothing is broadcast and nothing listens.
 *
 * This worker also owns the observation journal. A content script lives only as long as
 * its page: a reload, a navigation or a crash takes its memory with it, and ChatGPT
 * virtualises old turns, so what is gone is often gone for good. So a content script
 * hands an observation over immediately and the durable copy lives here, in
 * chrome.storage.session — which survives this worker being shut down (Chrome does that
 * after seconds of idling) and dies with the browser, which is the right lifetime for a
 * record the app has not accepted yet.
 */

import { createBrowserControl } from './browser-control.js';
import { createActiveTabs } from './active-tabs.js';
// Side-effect import: CLF_I18N serves catalogs to content scripts, which cannot read them.
import './i18n.js';

const activeTabs = globalThis.chrome?.debugger ? createActiveTabs(chrome) : null;

// The app's Auto order (src/shared/browser-bridge.ts): the primary range, then two fallback ranges
// for when Windows reserves 28765-28769 (#1314). Refused local ports fail at once, so scanning is cheap.
const PORTS = [28765, 28766, 28767, 28768, 28769, 29765, 29766, 29767, 29768, 29769, 39765, 39766, 39767, 39768, 39769];
const HELLO_TIMEOUT_MS = 1200;
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * Gemini's authenticated MCP bridge includes caller proof, output delivery and recording
 * after the broker's fast handler. A committed agents.message took 12.48s end to end on
 * production V14; the ordinary 10s extension deadline discarded its successful HTTP 200.
 * Keep this budget specific to Gemini MCP, never globally extend ordinary polling/reads.
 */
const GEMINI_MCP_REQUEST_TIMEOUT_MS = 65_000;
const GEMINI_COMMAND_ID = /^(?:[a-f0-9]{16}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|goal:[a-f0-9]{32})$/i;
const GEMINI_MCP_RESULT_INTENTS = 'geminiMcpResultIntents';
const GEMINI_MCP_RESULT_INTENT_LIMIT = 10_000;
let geminiMcpResultIntentWrites = Promise.resolve();
/**
 * A page's reason for releasing an input before Send: one of its own short codes, some naming what
 * moved the turn ("turn-progressed by app-tool_call"). Free text never travels (#820, #1787).
 */
const RELEASE_DETAIL = /^[a-z][a-z0-9 _-]{0,79}$/;
// Post-click diagnostics have a closed vocabulary, unlike the pre-send reason codes.
const GPT_RECEIPT_DETAILS = new Set([
  'gpt-rcpt-no-row', 'gpt-rcpt-no-source', 'gpt-rcpt-mismatch', 'gpt-rcpt-ambiguous',
  'gpt-rcpt-no-route', 'gpt-rcpt-route-lost', 'gpt-rcpt-request-rejected', 'gpt-rcpt-row-rejected'
]);
function inputFailureDetail(message, url) {
  const value = message.detail;
  if (typeof value !== 'string' || !RELEASE_DETAIL.test(value)) return undefined;
  if (message.error === 'Native Send receipt was not confirmed.') {
    return message.fail === true && isChatGptUrl(url) && GPT_RECEIPT_DETAILS.has(value) ? value : undefined;
  }
  return value.startsWith('gpt-rcpt-') ? undefined : value;
}
/** A journal receipt follows durable session writes, which can outlast an ordinary read. */
const EVENTS_REQUEST_TIMEOUT_MS = 60_000;
/**
 * The deadline for the one route that waits on a model rather than on the app's own state.
 *
 * Ordinary reads use ten seconds; journal delivery has its own durable-write budget.
 * `/goal/open` is different: it holds the
 * connection open for a whole OpenRouter completion, which the app itself allows 180s for. A
 * shorter deadline here does not cancel that work — the app keeps going and the account is
 * still billed for the answer — it only guarantees nobody is left to receive it.
 *
 * So this sits above the app's own timeout on purpose. Whichever way the request ends, the
 * app's error handling is the half that gets to say why.
 */
const MODEL_REQUEST_TIMEOUT_MS = 190_000;

/** The reason a deadline aborts with, so it is a fact the caller can act on rather than prose. */
const TIMED_OUT = 'the app took too long to answer';
/** Bumped only when the request/response shape changes; the app compares it. */
const BRIDGE_PROTOCOL = 15;
/** Browser-owned presentation preferences also exposed by the popup. */
const RENDER_STREAM_KEY = 'renderStreamEnabled';
const SHOW_TIMES_KEY = 'showStreamTimes';
let companionDiagnosticsFlight = null;

/**
 * Per-maintenance-pass tab-query snapshot reuse.
 *
 * `tabsCacheGeneration` bumps on every `chrome.tabs.onCreated` / `onUpdated` / `onRemoved`
 * lifecycle event (and after explicit tab mutations within a pass). Multiple `chrome.tabs.query`
 * calls within one `maintainOnce()` pass reuse the cached array whenever no tab lifecycle event
 * intervened; the cache is always cleared when the pass exits.
 */
let tabsCache = null;
let tabsCacheGeneration = 0;

function invalidateTabsCache() {
  tabsCacheGeneration++;
  if (tabsCache) tabsCache.clear();
}

function tabsQueryCacheKey(query) {
  if (!query || typeof query !== 'object') return '*';
  const keys = Object.keys(query).sort();
  if (keys.length === 0) return '*';
  if (keys.length === 1 && keys[0] === 'url') {
    const url = query.url;
    if (Array.isArray(url)) return `url:${url.join('\u0000')}`;
    if (typeof url === 'string') return `url:${url}`;
  }
  return null;
}

async function queryTabsCached(query) {
  const key = tabsCache ? tabsQueryCacheKey(query) : null;
  if (key !== null) {
    const cached = tabsCache.get(key);
    if (cached && cached.generation === tabsCacheGeneration) {
      return cached.tabs.slice();
    }
  }
  const genBefore = tabsCacheGeneration;
  const result = await chrome.tabs.query(query);
  if (key !== null && tabsCache && Array.isArray(result) && tabsCacheGeneration === genBefore) {
    tabsCache.set(key, { generation: genBefore, tabs: result.slice() });
  }
  return result;
}

/**
 * Journal caps. The byte figure is what actually matters — chrome.storage.session has a
 * ten-megabyte budget for the whole extension — and the count keeps a pathological run
 * of tiny events from making every write expensive.
 */
const MAX_JOURNAL = 4000;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const BATCH = 100;
const RETRY_ALARM = 'clf-bridge-drain';
/**
 * How long the worker sleeps between maintenance passes, in minutes.
 *
 * Thirty seconds, because thirty seconds is the floor. Chrome fires an alarm at most twice a
 * minute and clamps anything shorter in a packed extension — an unpacked development copy is
 * exempt, which is the trap: 0.25 works on this machine and silently becomes 0.5 for everybody
 * who installs a release.
 *
 * The app owns repair deadlines and normally wakes this worker over its socket.
 * This alarm is the fallback when that wake is unavailable; it can add up to
 * thirty seconds before the next collection pass.
 *
 * That floor is also why one pass collects *every* repair now due rather than one: the app can
 * decide three at the same instant, and handing them out one per pass would spread three
 * reloads across a minute and a half for no reason anybody chose.
 *
 * A one-shot re-armed at the end of every pass, rather than `periodInMinutes`: a period may not
 * go below a minute at all, and that periodic form was why a repair armed at T+20 could wait
 * until T+75.
 */
const RETRY_PERIOD_MIN = 0.5;
let retryAlarmScheduled = false;

let port = null;
let token = null;
let loaded = false;
/**
 * The one `load()` in flight, shared by everything that has to wait for it.
 *
 * `loaded` alone is not a guard, because it is only set after two awaited storage reads.
 * Chrome stops this worker after seconds of idling, so the cold path is the normal path:
 * two tabs report at the same moment, both see `loaded === false`, and both walk the whole
 * of load(). The first finishes, its handler enqueues an observation and persists it — and
 * then the second finishes and assigns the journal it read *before* that write straight
 * over the global. The entry the first handler already answered `ok` for is gone, and
 * nothing anywhere reports a loss, because as far as both halves are concerned each did
 * its job. Serialising initialisation is the whole fix: after this, the second caller
 * awaits the same promise and never re-reads.
 */
let loading = null;

/**
 * Set when the user disconnected on purpose, and cleared only when they connect again.
 *
 * Without it, "Disconnect" cleared the token and the very next `/hello` handed this
 * browser a new one — a button whose effect lasted until the next poll, roughly two
 * seconds. Auto-provisioning is right for a browser that has never connected and wrong
 * for one that was told to stop, and only this flag can tell those two apart.
 */
let disconnected = false;
/**
 * Persisted locally once this Chrome profile enrolls as a dedicated Gemini companion.
 * Survives browser cold restart while `chrome.storage.session`'s `geminiMainGrant` waits
 * for disk-challenge renewal, keeping this profile out of ordinary ChatGPT work/tabs.
 */
let dedicatedGeminiProfile = false;
/** True only when `dedicatedGeminiProfile` was inferred from a legacy pre-v16 `cosGeminiProfileChallenge`. */
let dedicatedGeminiFromLegacyChallenge = false;
/**
 * Monotonic user connection intent for this worker lifetime.
 *
 * `/pair` is an async mint. A user can press Disconnect after that request has left but
 * before its response arrives; without an intent fence the old response writes its token and
 * clears `disconnected`, undoing the newer click. Worker restart needs no persisted generation
 * because an in-flight fetch cannot survive it; the persisted `disconnected` flag is the
 * cross-worker authority.
 */
let connectionEpoch = 0;

/**
 * The `/pair` in flight, shared by everything that wants a token.
 *
 * Several tabs coming back at once all find no token and all call `/pair`. Each call
 * mints a fresh credential and invalidates the one before it, so the tabs rotate each
 * other's tokens: every request 401s, drops its token, and provisions again. One promise
 * means one credential no matter how many callers arrive together.
 */
let pairing = null;
let pairingEpoch = -1;
let pairingReconnect = false;
/** Most recent pairing failure, for the popup. Process-local and never a credential. */
let pairingError = null;

/**
 * When the app was last confirmed to be on `port`, and how long that is believed for.
 *
 * `discover()` used to run a `/hello` before every authenticated request, which doubled
 * the bridge traffic of an already-chatty poll and, with several tabs open, could spend
 * the 900/min budget on nothing but asking whether the app was still there. A failed
 * request re-checks immediately, so nothing is lost by believing a recent answer.
 */
let portCheckedAt = 0;
let portCheckedWithBuild = false;
let geminiProfileRenewalAvailable = false;
let portCompatible = null;
let appVersion = null;
let appProtocol = null;
const PORT_TRUST_MS = 30_000;

/**
 * Observations accepted from content scripts but not yet accepted by the app.
 *
 * Each entry carries the conversation it was observed in, captured at that moment.
 * Flushing groups by that field rather than labelling a whole batch with whatever
 * conversation happens to be current — a tab that moves from chat A to chat B while the
 * app is unreachable would otherwise file A's messages into B's history.
 */
let journal = [];
/** Two transport slots, with one in-flight batch per conversation. The journal owns custody. */
const JOURNAL_CONCURRENCY = 2;
const journalWorkers = new Set();
const journalInFlight = new Map();
const journalFailed = new Set();
const journalServed = new Set();
const journalPreferences = new Set();

/**
 * What the last /events delivery did, kept only so the popup can show it.
 *
 * Nothing in the transport reads this. It exists because "is my chat actually reaching
 * the app?" was previously answerable only by reading the app's log, and a popup that
 * cannot answer it is a popup that gets replaced by guesswork.
 */
let delivery = { at: 0, ok: null, events: 0, total: 0, conversationId: null, status: 0, error: null };
/** Idempotent conversation-close deliveries awaiting an app ACK. */
let closeOutbox = [];
/** Last autonomous close decision, without chat IDs, for the existing /diagnostics report. */
let closeOutboxDecision = null;
/** Successful managed removals awaiting onRemoved; exact document receipts survive MV3 sleep. */
let tabRemovals = {};
/**
 * Idle chats whose tab this worker borrowed for a new chat, by tab: the exact document and the
 * chat it held. That chat leaving the document is this extension's doing, not the user's (#1086).
 */
let tabReuses = {};
let closing = false;
/**
 * Command acknowledgements accepted from a content script but not yet accepted by the app.
 *
 * A fresh ChatGPT page is allowed to disappear immediately after it tells this worker that
 * its bootstrap was sent. Keeping that result only in the page, or only in the request that
 * happens to be in flight, creates a classic lost-final-ACK window: the app may commit the
 * command and the HTTP response may still be lost, after which the page is gone and nobody
 * retries. This outbox is worker-owned and storage.session-backed for exactly the same reason
 * as the observation journal. The wire payload is intentionally the existing /commands/ack
 * body unchanged; durability is a transport concern, not a protocol fork.
 */
let commandAckOutbox = [];
let commandAckDrainFlight = null;
// An exact in-memory receipt may be drained by maintenance while its caller
// is awaiting storage. Preserve the actual reply only for that object, not a
// reusable command ID or a new document.
const inputAckResults = new WeakMap();

/**
 * Which ChatGPT conversation each browser tab currently represents.
 *
 * Conversation lifetime is a browser-level fact, not a document-level one. A content
 * script dies on reload and `pagehide` fires even though the tab and conversation are
 * still alive; with two tabs on one chat, either document can disappear while the other
 * remains. Keeping this in the service worker lets a tab reload without closing the
 * app-side session and lets `/closed` mean the last live tab really left.
 *
 * Persisted in storage.session because Chrome routinely stops this worker while tabs stay
 * open. `chrome.tabs.onRemoved` wakes it again and can then retire the right conversation.
 */
let tabConversations = {};
/** Browser-supplied document owner for each tab, plus bounded retired owners. */
let tabDocuments = {};
/** Highest same-document SPA navigation generation accepted for each tab. */
let tabEpochs = {};
let retiredDocuments = {};
/** Durable terminal lease; cleared only when a different browser document speaks. */
let terminalDocuments = {};

/**
 * Command ids this browser has already delivered.
 *
 * Fresh worker/resume commands are app-opened; revivals are routed here after a fresh tab scan.
 * This latch stays because a marked page that reloads must not type the same bootstrap into a
 * second conversation.
 */
let settled = [];
/**
 * Existing-chat revivals that a content document saw while the target chat was not yet safe for
 * another user message. Marker + conversation only: the prime's actual text stays exclusively in
 * the app-side durable command/broker state until a submit-ready page redeems it.
 *
 * Unlike the observation journal this lives in storage.local. A browser restart clears
 * storage.session, and "browser closed while the worker's final answer is still settling" is a
 * normal wait, not permission to lose the wake request. Stale markers are harmless because the
 * bridge redeem is still the authority fence and rejects commands that no longer exist.
 */
let deferredRevivals = [];
// Opening custody is durable independently of a page receipt. Only the app's next outbox
// publication retires an input id; navigation, user-close and MV3 suspension do not.
let inputOpenings = {};
// Stop uses the existing command's absolute lifetime, including across browser restart.
// An elected/loading/user-closed tab never gives that command another opening attempt.
let stopOpenings = {};
/** One in-flight same-tab offer per deferred command in this MV3 worker lifetime. */
const deferredRevivalOffers = new Map();
/** App says an active agent/recovery episode still needs the maintenance cadence. */
let recoveryMonitoring = false;
/** Discard custody; command openings retain their identity until app policy takes over. */
let discardProtectedTabs = {};
const COMMAND_TAB_PROTECTION_MS = 30 * 60_000;
/**
 * This install's connector names in ChatGPT, as the paired app reports them. A computer that
 * shares its ChatGPT account with another one names its connectors with a suffix, e.g.
 * "GemForge Core (Windows)"; pages recognize exactly these names as this app's traffic.
 * Kept in local storage so a restarted service worker does not fall back to the plain names
 * and claim the other computer's calls until the app answers again. Null until the app says.
 */
let connectorNames = null;
/**
 * This install's Core app as a page last listed it: `{ appId, name }`, name being the exact Core
 * connector name at that moment. A fresh tab whose own plugin list has not arrived yet uses it for
 * the Core mention, so a worker's first message does not go out without one (and, in a workspace
 * shared with another computer, to that computer's plain Core).
 */
let ownCoreApp = null;

function cleanOwnCoreApp(value) {
  return value && typeof value === 'object' && typeof value.appId === 'string' &&
    /^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(value.appId) && typeof value.name === 'string' &&
    /^GemForge Core(?: \([\p{L}\p{N} ._-]{1,32}\))?$/u.test(value.name)
    ? { appId: value.appId, name: value.name } : null;
}

/** The app's names, or null for anything that is not three plain "GemForge …" strings. */
function cleanConnectorNames(value) {
  if (!value || typeof value !== 'object') return null;
  const names = {};
  for (const [surface, word] of [['core', 'Core'], ['desktop', 'Desktop'], ['plugins', 'Plugins']]) {
    const name = value[surface];
    if (typeof name !== 'string' || name.length > 80 || (name !== `GemForge ${word}` &&
        !/^GemForge (Core|Desktop|Plugins) \([\p{L}\p{N} ._-]{1,32}\)$/u.test(name)) ||
        !name.startsWith(`GemForge ${word}`)) return null;
    names[surface] = name;
  }
  return names;
}

async function rememberOwnCoreApp(value) {
  const next = cleanOwnCoreApp(value);
  if (JSON.stringify(next) === JSON.stringify(ownCoreApp)) return;
  ownCoreApp = next;
  try { await chrome.storage.local.set({ ownCoreApp: next }); } catch { /* Kept in memory for this worker. */ }
}

/**
 * This install's connector apps as the app proved them from its own served requests
 * (connector-identity.ts): ChatGPT keeps an app's id across a rename, so pages recognize a renamed
 * connector by these ids. At most four per surface, ids exact, names one short line.
 */
let connectorApps = null;
function cleanConnectorApps(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const surface of ['core', 'desktop', 'plugins']) {
    out[surface] = (Array.isArray(value[surface]) ? value[surface] : []).slice(0, 4)
      .filter(app => app && typeof app.appId === 'string' && /^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(app.appId))
      .map(app => ({ appId: app.appId,
        linkId: typeof app.linkId === 'string' && /^link_[A-Za-z0-9_-]{1,160}$/.test(app.linkId) ? app.linkId : null,
        name: typeof app.name === 'string' && app.name ? app.name.slice(0, 64) : null }));
  }
  return out;
}
async function rememberConnectorApps(value) {
  const apps = cleanConnectorApps(value);
  if (!apps || JSON.stringify(apps) === JSON.stringify(connectorApps)) return;
  connectorApps = apps;
  try { await chrome.storage.local.set({ connectorApps: apps }); } catch { /* Kept in memory for this worker. */ }
}

async function rememberConnectorNames(value) {
  const names = cleanConnectorNames(value);
  if (!names || JSON.stringify(names) === JSON.stringify(connectorNames)) return;
  connectorNames = names;
  try { await chrome.storage.local.set({ connectorNames: names }); } catch { /* Kept in memory for this worker. */ }
}

let geminiDomRules = null;
function cleanGeminiDomRules(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value;
}
async function rememberGeminiDomRules(value, knownTabs = null) {
  const rules = cleanGeminiDomRules(value);
  if (rules === undefined || JSON.stringify(rules) === JSON.stringify(geminiDomRules)) return;
  geminiDomRules = rules;
  try { await chrome.storage.local.set({ geminiDomRules: rules }); } catch { /* Kept in memory for this worker. */ }
  try {
    const targets = Array.isArray(knownTabs)
      ? knownTabs.filter(tab => isGeminiUrl(tab?.url))
      : await chrome.tabs.query({ url: GEMINI_TAB_URLS });
    for (const tab of targets) {
      if (Number.isInteger(tab?.id)) {
        void chrome.tabs.sendMessage(tab.id, { type: 'clf-gemini-dom-rules', rules }).catch(() => undefined);
      }
    }
  } catch { /* Tabs pick up the persisted rules on status/storage change. */ }
}

function load() {
  if (loaded) return Promise.resolve();
  if (!loading) {
    lastLiveSessionJson = null;
    lastLiveLocalJson = null;
    loading = loadOnce().finally(() => {
      // Only ever cleared after loadOnce() has run to completion or thrown. A throw leaves
      // `loaded` false, so the next caller genuinely retries rather than proceeding on
      // half-initialised globals.
      loading = null;
    });
  }
  return loading;
}

async function loadOnce() {
  const stored = await chrome.storage.local.get(['port', 'token', 'disconnected', 'cosGeminiDedicatedProfile', 'cosGeminiProfileChallenge', 'deferredRevivals', 'commandAckOutbox', 'inputOpenings', 'desktopInputTabs', 'stopOpenings', 'browserId', 'connectorNames', 'ownCoreApp', 'connectorApps', 'geminiDomRules', 'backgroundPlacement']);
  port = typeof stored.port === 'number' ? stored.port : null;
  connectorNames = cleanConnectorNames(stored.connectorNames);
  setBackgroundPlacement(stored.backgroundPlacement);
  ownCoreApp = cleanOwnCoreApp(stored.ownCoreApp);
  connectorApps = cleanConnectorApps(stored.connectorApps);
  const savedDomRules = cleanGeminiDomRules(stored.geminiDomRules);
  if (savedDomRules !== undefined) geminiDomRules = savedDomRules;
  // Tells this browser apart from another one paired with the same app, so a new chat is opened
  // and sent in one browser only. Random, local, and never tied to the profile or the user.
  browserId = typeof stored.browserId === 'string' && /^[a-z0-9]{16,64}$/.test(stored.browserId) ? stored.browserId : '';
  if (!browserId && typeof globalThis.crypto?.getRandomValues === 'function') {
    browserId = [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    await chrome.storage.local.set({ browserId });
  }
  token = typeof stored.token === 'string' ? stored.token : null;
  // Enrollment proof is session-scoped to the original bridge/browser.
  try {
    const session = await chrome.storage.session.get(['geminiMainGrant', 'geminiOwnedWindowId', 'geminiOwnedTabIds']);
    const grant = session.geminiMainGrant;
    geminiMainGrant = grant && /^[a-f0-9]{64}$/.test(grant.proof) &&
      ['pro', 'ultra', 'education'].includes(grant.tier) && grant.browserId === browserId &&
      Number.isInteger(grant.port) && grant.port === port ? grant : null;
    geminiOwnedWindowId = Number.isInteger(session.geminiOwnedWindowId)
      ? session.geminiOwnedWindowId : null;
    geminiOwnedTabIds = Array.isArray(session.geminiOwnedTabIds)
      ? session.geminiOwnedTabIds.filter(id => Number.isInteger(id) && id >= 0).slice(0, 200) : [];
  } catch { geminiMainGrant = null; geminiOwnedWindowId = null; geminiOwnedTabIds = []; }
  // Deliberately in `local` rather than `session`: a choice to disconnect that a browser
  // restart undoes is not a choice, it is a delay.
  disconnected = stored.disconnected === true;
  // Also recognize pre-v16 enrolled Gemini profiles immediately on first load via `cosGeminiProfileChallenge`,
  // while flagging legacy inference so an authenticated `/status` can clear a stale failed-pairing marker.
  const hasExplicitDedicated = stored.cosGeminiDedicatedProfile === true;
  const hasLegacyChallenge = !hasExplicitDedicated &&
    typeof stored.cosGeminiProfileChallenge === 'string' && /^[a-f0-9]{64}$/.test(stored.cosGeminiProfileChallenge);
  dedicatedGeminiProfile = hasExplicitDedicated || hasLegacyChallenge;
  dedicatedGeminiFromLegacyChallenge = hasLegacyChallenge;
  deferredRevivals = Array.isArray(stored.deferredRevivals) ? stored.deferredRevivals.slice(-100) : [];
  stored.inputOpenings = { ...(stored.desktopInputTabs || {}), ...(stored.inputOpenings || {}) };
  inputOpenings = stored.inputOpenings && typeof stored.inputOpenings === 'object' && !Array.isArray(stored.inputOpenings)
    ? Object.fromEntries(Object.entries(stored.inputOpenings).filter(([id, row]) => /^[a-f0-9-]{36}$/i.test(id) && row && (row.tab === null || Number.isInteger(row.tab))).slice(-1000)) : {};
  // Elections saved under the old key move once into `inputOpenings`: left behind, one forgotten
  // there would come back at the next start (CodeRabbit on #1980).
  if (stored.desktopInputTabs !== undefined) {
    try {
      await chrome.storage.local.set({ inputOpenings });
      await chrome.storage.local.remove('desktopInputTabs');
    } catch { /* The next start merges them again; nothing is lost. */ }
  }
  stopOpenings = stored.stopOpenings && typeof stored.stopOpenings === 'object' && !Array.isArray(stored.stopOpenings)
    ? Object.fromEntries(Object.entries(stored.stopOpenings).filter(([id, row]) => commandMarkerId(id) && row &&
      (row.tab === null || Number.isInteger(row.tab)) && cleanConversationId(row.conversationId) &&
      (row.provider === undefined || row.provider === 'chatgpt' || row.provider === 'gemini') &&
      typeof row.turnId === 'string' && row.turnId.length > 0 && row.turnId.length <= 256 &&
      Number.isFinite(row.expiresAt) && row.expiresAt > Date.now()).slice(-1000)) : {};
  const live = await chrome.storage.session.get([
    'settled',
    'journal',
    'tabConversations',
    'tabDocuments',
    'tabEpochs',
    'retiredDocuments',
    'terminalDocuments',
    'closeOutbox',
    'tabRemovals',
    'tabReuses',
    'commandAckOutbox',
    'recoveryMonitoring',
    'discardProtectedTabs',
    'delivery'
  ]);
  settled = Array.isArray(live.settled) ? live.settled : [];
  journal = Array.isArray(live.journal) ? live.journal : [];
  tabConversations =
    live.tabConversations && typeof live.tabConversations === 'object' && !Array.isArray(live.tabConversations)
      ? { ...live.tabConversations }
      : {};
  tabDocuments = live.tabDocuments && typeof live.tabDocuments === 'object' ? { ...live.tabDocuments } : {};
  tabEpochs = live.tabEpochs && typeof live.tabEpochs === 'object' ? { ...live.tabEpochs } : {};
  retiredDocuments =
    live.retiredDocuments && typeof live.retiredDocuments === 'object' ? { ...live.retiredDocuments } : {};
  terminalDocuments =
    live.terminalDocuments && typeof live.terminalDocuments === 'object' ? { ...live.terminalDocuments } : {};
  closeOutbox = Array.isArray(live.closeOutbox) ? live.closeOutbox.slice(-200) : [];
  tabRemovals = Object.fromEntries(Object.entries(
    live.tabRemovals && typeof live.tabRemovals === 'object' && !Array.isArray(live.tabRemovals) ? live.tabRemovals : {}
  ).filter(([key, row]) => row && String(row.tab) === key && Number.isInteger(row.tab) &&
    typeof row.documentId === 'string' && row.documentId === tabDocuments[key] &&
    Number.isSafeInteger(row.navigationEpoch) && row.navigationEpoch === tabEpochs[key] &&
    cleanConversationId(row.conversationId) === tabConversations[key]).slice(-1000));
  tabReuses = Object.fromEntries(Object.entries(
    live.tabReuses && typeof live.tabReuses === 'object' && !Array.isArray(live.tabReuses) ? live.tabReuses : {}
  ).filter(([key, row]) => row && /^\d+$/.test(key) && typeof row.documentId === 'string' &&
    cleanConversationId(row.conversationId) && Number.isFinite(row.at)).slice(-200));
  // Browser-close durability: a send already accepted by ChatGPT is irreversible. Its final ACK
  // therefore has to survive storage.session being cleared on browser restart. Prefer the local
  // copy, while still accepting the old session copy as an upgrade migration path.
  commandAckOutbox = Array.isArray(stored.commandAckOutbox)
    ? stored.commandAckOutbox.slice(-200)
    : Array.isArray(live.commandAckOutbox)
      ? live.commandAckOutbox.slice(-200)
      : [];
  recoveryMonitoring = live.recoveryMonitoring === true;
  const savedDiscardProtection =
    live.discardProtectedTabs && typeof live.discardProtectedTabs === 'object' && !Array.isArray(live.discardProtectedTabs)
      ? live.discardProtectedTabs
      : {};
  discardProtectedTabs = Object.fromEntries(
    Object.entries(savedDiscardProtection).filter(([id, owned]) => /^\d+$/.test(id) && (owned === true ||
      (owned && commandMarkerId(owned.commandId) && Number.isFinite(owned.at) &&
        (owned.conversationId === null || cleanConversationId(owned.conversationId))))).slice(-1000)
  );
  if (live.delivery && typeof live.delivery === 'object' && !Array.isArray(live.delivery)) {
    delivery = { ...delivery, ...live.delivery };
  }
  lastLiveSessionJson = null;
  lastLiveLocalJson = null;
  loaded = true;
}

async function persist() {
  await chrome.storage.local.set({ port, token, disconnected });
}

let liveWriteQueue = Promise.resolve();
/** The live write queued behind the one in flight; it has not taken its snapshot yet. */
let queuedLiveWrite = null;
const liveWriteOutcomes = new WeakMap();
let deferredRevivalQueue = Promise.resolve();
let lastLiveSessionJson = null;
let lastLiveLocalJson = null;

function withDeferredRevivalLock(fn) {
  const run = deferredRevivalQueue.then(fn);
  deferredRevivalQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function persistLiveNow(outcome) {
  const ackOutbox = commandAckOutbox.slice(-200);
  const sessionPayload = {
    settled: settled.slice(-40),
    tabConversations,
    tabDocuments,
    tabEpochs,
    retiredDocuments,
    terminalDocuments,
    closeOutbox: closeOutbox.slice(-200),
    tabRemovals,
    tabReuses,
    commandAckOutbox: ackOutbox,
    recoveryMonitoring,
    discardProtectedTabs,
    delivery
  };
  // Only small command-control metadata crosses browser restarts. No transcript and no
  // revival text is duplicated into extension storage.
  const localPayload = {
    commandAckOutbox: ackOutbox,
    inputOpenings,
    stopOpenings,
    deferredRevivals: deferredRevivals.slice(-100)
  };
  const sessionJson = JSON.stringify(sessionPayload);
  const localJson = JSON.stringify(localPayload);
  const ops = [];
  if (sessionJson !== lastLiveSessionJson) {
    ops.push((async () => {
      try {
        await chrome.storage.session.set(sessionPayload);
        lastLiveSessionJson = sessionJson;
      } catch (err) {
        lastLiveSessionJson = null;
        throw err;
      }
    })());
  }
  if (localJson !== lastLiveLocalJson) {
    ops.push((async () => {
      try {
        await chrome.storage.local.set(localPayload);
        lastLiveLocalJson = localJson;
      } catch (err) {
        if (outcome) outcome.localFailed = true;
        lastLiveLocalJson = null;
        throw err;
      }
    })());
  }
  if (ops.length === 0) return;
  const results = await Promise.allSettled(ops);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

function persistLive() {
  if (queuedLiveWrite) return queuedLiveWrite;
  const outcome = { localFailed: false };
  const write = liveWriteQueue.then(() => {
    queuedLiveWrite = null;
    return persistLiveNow(outcome);
  });
  liveWriteOutcomes.set(write, outcome);
  queuedLiveWrite = write;
  liveWriteQueue = write.then(
    () => undefined,
    () => undefined
  );
  return write;
}

/**
 * Writes the journal where it will survive this worker being shut down.
 *
 * Chrome stops the service worker after seconds of idling, so an in-memory journal is
 * not a journal at all. If the write is refused the size estimate was optimistic, so
 * compact harder and try once more; only if *that* fails is durability genuinely lost,
 * and then the journal says so in place rather than pretending it is safe.
 */
let durabilityGap = false;
let journalWriteQueue = Promise.resolve();

async function persistJournalNow() {
  try {
    await chrome.storage.session.set({ journal });
    durabilityGap = false;
    return true;
  } catch {
    makeRoom(true);
    try {
      await chrome.storage.session.set({ journal });
      durabilityGap = false;
      return true;
    } catch (err) {
      if (!durabilityGap) {
        durabilityGap = true;
        journal.push(
          gapEntry(
            journal.length > 0 ? journal[journal.length - 1] : null,
            'chat_error',
            '⚠ The browser refused to store this extension’s pending observations. Until the app accepts them they exist only in memory, so closing the browser or reloading the extension would lose them.'
          )
        );
      }
      return false;
    }
  }
}

/** The write queued behind the one in flight; it has not taken its snapshot yet. */
let queuedJournalWrite = null;

function persistJournal() {
  // storage.session.set is asynchronous and whole-snapshot writes may complete out of order.
  // Serialize them so an older snapshot can never land after a newer one while both callers
  // were already told their observations were durable.
  //
  // Each write stores the whole journal (up to 4 MiB), and the snapshot is taken when the write
  // starts. Callers arriving while one write is in flight therefore share the next one: it holds
  // all of their observations. One write per message cost a slow Windows machine ~29 s of service
  // worker time in seven minutes and made pages wait up to ~100 s (#1648).
  if (queuedJournalWrite) return queuedJournalWrite;
  const write = journalWriteQueue.then(() => {
    queuedJournalWrite = null;
    return persistJournalNow();
  });
  queuedJournalWrite = write;
  journalWriteQueue = write.then(
    () => undefined,
    () => undefined
  );
  return write;
}

// --------------------------------------------------------------------- journal

/**
 * Events that are dropped only when there is genuinely nothing else to give up.
 *
 * Progress lines are not among them: they are dense, repetitive, and their outline can
 * be inferred from what surrounds them. A user message cannot be inferred from anything.
 */
const ESSENTIAL = new Set(['user_message', 'assistant_message', 'chat_error', 'turn_start', 'turn_end']);

/**
 * Cached per-entry serialised size, kept out-of-band so measuring an entry does not
 * mutate the thing we later write to chrome.storage.session.
 *
 * The old cache lived as `entry.b`. That made every measured entry several bytes larger
 * after it had been measured, so the journal could report itself under the 4 MiB cap
 * while the actual JSON written to Chrome was already over it.
 */
const sizeCache = new WeakMap();
const utf8 = new TextEncoder();

function sizeOf(entry) {
  const cached = sizeCache.get(entry);
  if (typeof cached === 'number') return cached;
  let bytes = 500;
  try {
    // Chrome limits storage by bytes. JS string length counts UTF-16 code units, so German
    // text, CJK and especially emoji could make the journal several times larger than this
    // guard believed and turn an acknowledged observation back into volatile RAM.
    bytes = utf8.encode(JSON.stringify(entry)).byteLength;
  } catch {
    // A malformed observation will be rejected by the app later; keep its pressure
    // estimate conservative here so it cannot bypass the browser journal cap.
  }
  sizeCache.set(entry, bytes);
  return bytes;
}

/** Exact JSON-array size for the journal itself, including commas and brackets. */
function totalBytes() {
  if (journal.length === 0) return 2;
  let sum = 2 + journal.length - 1;
  for (const entry of journal) sum += sizeOf(entry);
  return sum;
}

/**
 * Copies the identity that decides where one queued observation may be delivered.
 *
 * A fresh chat has no conversation id yet, so `provisional` is just as important as the
 * eventual id. Worker provenance also has to stay on the exact row that carried it: combining
 * an agent label from one row with another row's command id would manufacture authority.
 */
function routeOf(entry) {
  return {
    conversationId: entry && typeof entry.conversationId === 'string' ? entry.conversationId : null,
    provisional: entry && typeof entry.provisional === 'string' ? entry.provisional : null,
    agent: entry && typeof entry.agent === 'string' ? entry.agent : null,
    agentCommandId: entry && typeof entry.agentCommandId === 'string' ? entry.agentCommandId : null
  };
}

function routeKey(entry) {
  const route = routeOf(entry);
  return JSON.stringify([route.conversationId, route.provisional, route.agent, route.agentCommandId]);
}

function gapEntry(source, kind, text) {
  return { ...routeOf(source), gap: true, event: { kind, time: Date.now(), text } };
}

/**
 * Brings the journal back inside both budgets — count *and* bytes.
 *
 * Both matter and for different reasons: the count keeps a run of tiny events from
 * making every write expensive, and the byte figure is the one Chrome enforces. Being
 * under one while over the other is what quietly turned this journal back into plain
 * RAM, because chrome.storage.session then refused the write.
 *
 * Progress lines go first, oldest first. Essentials are given up only when dropping
 * every last progress line still leaves the journal over budget — and when that
 * happens it is stated in the record, in place, rather than closed over. A history with
 * an acknowledged hole is usable; one with an invisible hole is not.
 *
 * `tighten` compacts to roughly three quarters of the budget instead of exactly to it,
 * used when Chrome has already refused a write and the estimate is evidently optimistic.
 */
function makeRoom(tighten = false) {
  const countCap = tighten ? Math.floor(MAX_JOURNAL * 0.75) : MAX_JOURNAL;
  const byteCap = tighten ? Math.floor(MAX_JOURNAL_BYTES * 0.75) : MAX_JOURNAL_BYTES;
  // Measure once. sizeOf() is cached, but summing all 4,000 retained entries on every
  // discarded row still made quota compaction quadratic under a long outage.
  let bytes = totalBytes();
  const fits = () => journal.length <= countCap && bytes <= byteCap;
  if (fits()) return;

  const removeAt = (index) => {
    const before = journal.length;
    const [entry] = journal.splice(index, 1);
    if (!entry) return null;
    bytes -= sizeOf(entry) + (before > 1 ? 1 : 0);
    return entry;
  };
  const insertAt = (index, entry) => {
    const comma = journal.length > 0 ? 1 : 0;
    journal.splice(Math.min(index, journal.length), 0, entry);
    bytes += sizeOf(entry) + comma;
  };
  /** Updates a gap and keeps the running exact serialised size in sync. */
  const setGapText = (gap, text) => {
    const before = sizeOf(gap);
    gap.event.text = text;
    sizeCache.delete(gap);
    bytes += sizeOf(gap) - before;
  };

  // Pass one: progress and other non-essential lines, oldest first. The gap marker is
  // inserted on the first removal and counts against the limits while we keep trimming,
  // so pressure can never make the algorithm delete its own evidence of what was lost.
  const progressGaps = new Map();
  let progressAt = 0;
  while (!fits()) {
    while (
      progressAt < journal.length &&
      (journal[progressAt].gap || ESSENTIAL.has(journal[progressAt].event.kind))
    ) {
      progressAt++;
    }
    if (progressAt >= journal.length) break;
    const index = progressAt;
    const entry = removeAt(index);
    if (!entry) break;
    const key = routeKey(entry);
    let bucket = progressGaps.get(key);
    if (!bucket) {
      bucket = { gap: gapEntry(entry, 'progress', ''), dropped: 0 };
      progressGaps.set(key, bucket);
      insertAt(index, bucket.gap);
      progressAt = index + 1;
    }
    bucket.dropped++;
    setGapText(
      bucket.gap,
      `⚠ ${bucket.dropped} progress line(s) observed here were dropped in the browser before the app accepted them. The app was unreachable and the local queue was full.`
    );
  }
  if (fits()) return;

  // Pass two: essentials themselves have to go. This is real loss, so keep one durable
  // marker naming exactly what kinds disappeared. As above, the marker is present while
  // trimming, which guarantees the final journal is genuinely inside both caps.
  const lossGaps = new Map();
  let lossAt = 0;
  while (!fits()) {
    while (lossAt < journal.length && journal[lossAt].gap) lossAt++;
    if (lossAt >= journal.length) break;
    const index = lossAt;
    const entry = removeAt(index);
    if (!entry) break;
    const key = routeKey(entry);
    let bucket = lossGaps.get(key);
    if (!bucket) {
      bucket = { gap: gapEntry(entry, 'chat_error', ''), lost: 0, counts: {} };
      lossGaps.set(key, bucket);
      insertAt(index, bucket.gap);
      lossAt = index + 1;
    }
    bucket.lost++;
    bucket.counts[entry.event.kind] = (bucket.counts[entry.event.kind] || 0) + 1;
    const detail = Object.entries(bucket.counts)
      .map(([kind, count]) => `${count} ${kind}`)
      .join(', ');
    setGapText(
      bucket.gap,
      `⚠ ${bucket.lost} observation(s) (${detail}) were lost in the browser before the app accepted them: the local journal hit its storage limit while the app was unreachable. This part of the history is incomplete.`
    );
  }
}

function enqueue(entries) {
  for (const entry of entries) {
    if (!entry || !entry.event || typeof entry.event.kind !== 'string') continue;
    journal.push({
      conversationId: typeof entry.conversationId === 'string' ? entry.conversationId : null,
      // Observations made before ChatGPT has assigned a conversation id are held under
      // the tab that saw them; bindProvisional() renames them once the id exists.
      provisional: typeof entry.provisional === 'string' ? entry.provisional : null,
      provider: entry.provider === 'gemini' ? 'gemini' : 'chatgpt',
      agent: typeof entry.agent === 'string' ? entry.agent : null,
      agentCommandId: typeof entry.agentCommandId === 'string' ? entry.agentCommandId : null,
      // The ChatGPT Project the recording tab showed (#1744); the app puts the chat into the
      // CoS project linked to it. Read from the tab's URL here, never from the page's report.
      chatgptProject: typeof entry.chatgptProject === 'string' && CHATGPT_PROJECT_ID.test(entry.chatgptProject) ? entry.chatgptProject : null,
      event: entry.event
    });
  }
  makeRoom();
}

/**
 * Gives a real conversation id to everything a tab observed before one existed.
 *
 * A brand new chat has no id until ChatGPT accepts the first message, and that is
 * exactly when the first user message is observed. Those entries are journalled here
 * immediately under the tab's key, so a reload in that window does not take them with
 * it, and this renames them the moment the id turns up.
 *
 * Only entries observed in the last ten minutes are bound. A tab that sat on an empty
 * composer this morning and is used for a different chat this afternoon must not have
 * the morning's observations filed into the afternoon's conversation.
 */
const PROVISIONAL_TTL_MS = 10 * 60 * 1000;

function bindProvisional(provisional, conversationId) {
  if (!provisional || !conversationId) return 0;
  const cutoff = Date.now() - PROVISIONAL_TTL_MS;
  let bound = 0;
  for (const entry of journal) {
    if (entry.provisional !== provisional || entry.conversationId) continue;
    if (typeof entry.event.time === 'number' && entry.event.time < cutoff) continue;
    entry.conversationId = conversationId;
    entry.provisional = null;
    sizeCache.delete(entry);
    bound++;
  }
  return bound;
}

/**
 * Promotes a fresh command's durable ACK gate once ChatGPT finally assigns /c/<id>.
 *
 * A command may report `sent` before the fresh route exists. Its observations are still
 * journalled under this document's provisional key, so if the ACK itself is waiting on a
 * transient bridge failure we must carry that same identity forward when `bind` happens.
 * Otherwise the newly named observations could overtake the still-pending command result.
 */
function bindCommandAckProvisional(provisional, conversationId) {
  if (!provisional || !conversationId) return 0;
  let bound = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== provisional) continue;
    entry.conversationId = conversationId;
    bound++;
  }
  return bound;
}

/**
 * Delivers what the app has not accepted yet, FIFO within each conversation.
 *
 * Nothing leaves the journal until the app answers 200 for that batch. A 413 is the one
 * case where retrying unchanged is pointless, so the batch is halved instead.
 */
/** Records one /events attempt for the popup's diagnostics. Never affects delivery. */
function noteDelivery(result, count, conversationId) {
  delivery = {
    at: Date.now(),
    ok: result.ok === true,
    events: count,
    total: delivery.total + (result.ok === true ? count : 0),
    conversationId: conversationId || null,
    status: result.status || 0,
    error: result.ok === true ? null : String(result.error || `HTTP ${result.status || 0}`)
  };
}

/** Finds the next deliverable conversation and its first batch in one journal pass. */
function nextJournalBatch(preferredConversationId = null, excluded = []) {
  const blocked = new Set(excluded);
  for (const ack of commandAckOutbox) {
    if (ack && ack.conversationId) blocked.add(ack.conversationId);
  }
  const preferred = cleanConversationId(preferredConversationId);
  let conversationId =
    preferred && !blocked.has(preferred) && journal.some((entry) => entry.conversationId === preferred)
      ? preferred
      : null;
  let agent;
  let agentCommandId;
  let chatgptProject;
  let provider;
  const mine = [];
  for (const entry of journal) {
    if (!conversationId) {
      if (!entry.conversationId || blocked.has(entry.conversationId)) continue;
      conversationId = entry.conversationId;
    }
    if (entry.conversationId !== conversationId || mine.length >= BATCH) continue;
    if (provider !== undefined && (entry.provider === 'gemini' ? 'gemini' : 'chatgpt') !== provider) continue;
    provider ??= entry.provider === 'gemini' ? 'gemini' : 'chatgpt';
    mine.push(entry);
    // Recovery provenance must come from the same journal entry. Older entries can have an
    // agent label but no command id; keep delivering them, but never upgrade that label into
    // worker-binding authority by combining it with another row's command id.
    if (!agent && entry.agent && entry.agentCommandId) {
      agent = entry.agent;
      agentCommandId = entry.agentCommandId;
    }
    if (!chatgptProject && entry.chatgptProject) chatgptProject = entry.chatgptProject;
    if (mine.length >= BATCH) break;
  }
  return conversationId ? { conversationId, mine, agent, agentCommandId, chatgptProject, provider: provider || 'chatgpt' } : null;
}

async function deliverJournalBatch(batch) {
  const { conversationId, mine, agent, agentCommandId, chatgptProject, provider } = batch;
  const result = await call('/events', {
    method: 'POST',
    timeoutMs: EVENTS_REQUEST_TIMEOUT_MS,
    body: JSON.stringify({
      conversationId,
      provider,
      agent,
      agentCommandId,
      chatgptProject,
      events: mine.map((entry) => entry.event)
    })
  });
  noteDelivery(result, mine.length, conversationId);
  if (result.status === 413 && mine.length > 1) {
    // Too big for the app to accept. Send half; the remainder stays queued.
    const half = mine.slice(0, Math.floor(mine.length / 2));
    const retry = await call('/events', {
      method: 'POST',
      timeoutMs: EVENTS_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ conversationId, provider, agent, agentCommandId, chatgptProject, events: half.map((entry) => entry.event) })
    });
    noteDelivery(retry, half.length, conversationId);
    if (!retry.ok) return false;
    const sent = new Set(half);
    journal = journal.filter((entry) => !sent.has(entry));
    return true;
  }
  if (result.status === 413 && mine.length === 1) {
    const rejected = mine[0];
    journal = journal.filter((entry) => entry !== rejected);
    journal.unshift(
      gapEntry(
        rejected,
        'chat_error',
        '⚠ One browser observation was too large for the local bridge and was replaced by this explicit gap.'
      )
    );
    return true;
  }
  if (!result.ok) {
    // A permanently malformed/authenticated item must not hold every later
    // conversation hostage. Replace it with an explicit gap and continue; transport,
    // auth, throttling and server failures remain retryable.
    if (result.status >= 400 && result.status < 500 && ![401, 408, 409, 426, 429].includes(result.status)) {
      const rejected = mine[0];
      journal = journal.filter((entry) => entry !== rejected);
      if (!rejected.gap) {
        journal.unshift(
          gapEntry(
            rejected,
            'chat_error',
            `⚠ One browser observation was rejected by the local bridge (HTTP ${result.status}) and was replaced by this explicit gap.`
          )
        );
      }
      return true;
    }
    scheduleRetry();
    return false;
  }
  const sent = new Set(mine);
  journal = journal.filter((entry) => !sent.has(entry));
  return true;
}

function selectJournalBatch() {
  const excluded = new Set([...journalInFlight.keys(), ...journalFailed]);
  for (const preference of journalPreferences) {
    const batch = nextJournalBatch(preference.conversationId, excluded);
    if (batch?.conversationId === preference.conversationId) return batch;
  }
  // A hot conversation must yield to another ready conversation between batches.
  let batch = nextJournalBatch(null, [...excluded, ...journalServed]);
  if (!batch) {
    batch = nextJournalBatch(null, excluded);
    if (batch) journalServed.clear();
  }
  return batch;
}

async function runJournalWorker(batch) {
  try {
    for (let attempt = 0; batch && attempt < 20; attempt++) {
      const id = batch.conversationId;
      journalServed.add(id);
      const work = deliverJournalBatch(batch);
      journalInFlight.set(id, work);
      try {
        if (!(await work)) journalFailed.add(id);
      } catch {
        journalFailed.add(id);
      } finally {
        if (journalInFlight.get(id) === work) journalInFlight.delete(id);
      }
      batch = selectJournalBatch();
    }
  } finally {
    // Retain the original drain-level storage cadence. App ACKs permit removal;
    // suspension before this snapshot may replay accepted rows, never lose pending ones.
    await persistJournal();
  }
}

function startJournalWorkers() {
  if (!token) return [];
  if (journalWorkers.size === 0) {
    journalFailed.clear();
    journalServed.clear();
  }
  const started = [];
  while (journalWorkers.size < JOURNAL_CONCURRENCY) {
    const batch = selectJournalBatch();
    if (!batch) break;
    const work = runJournalWorker(batch).finally(() => {
      journalWorkers.delete(work);
      if (journal.length > 0) scheduleRetry();
      else clearRetryIfIdle();
    });
    journalWorkers.add(work);
    started.push(work);
  }
  if (journal.length > 0) scheduleRetry();
  return started;
}

/** Normal callers acknowledge journal custody without joining another chat's transport. */
async function drain() {
  await load();
  const alreadyRunning = journalWorkers.size > 0;
  const started = startJournalWorkers();
  if (!alreadyRunning) await Promise.all(started);
  return { ok: true, pending: journal.length };
}

function journalCountForConversation(conversationId) {
  return journal.reduce((count, entry) => count + (entry.conversationId === conversationId ? 1 : 0), 0);
}

/** Goal joins its own batches; another conversation's slow request is not its read barrier. */
async function deliverConversationJournal(conversationId) {
  const preference = { conversationId };
  journalPreferences.add(preference);
  try {
    // Covers the bounded 4,000-row journal, including slot handoffs and split batches.
    for (let attempt = 0; attempt < 120; attempt++) {
      if (journalCountForConversation(conversationId) === 0) {
        if (attempt > 0) await persistJournal();
        return true;
      }
      startJournalWorkers();
      if (journalFailed.has(conversationId)) return false;
      const own = journalInFlight.get(conversationId);
      if (own) {
        if (!(await own)) return false;
      } else {
        // A pending command receipt forbids transcript delivery even if a slot is free.
        if (commandAckOutbox.some(ack => ack?.conversationId === conversationId)) return false;
        if (journalWorkers.size === 0) return false;
        // A slot may be finishing its storage snapshot after the last HTTP batch. Its
        // completion also frees capacity; waiting only on the other HTTP slot would stall.
        await Promise.race([...journalInFlight.values(), ...journalWorkers]);
      }
    }
    return journalCountForConversation(conversationId) === 0;
  } finally {
    journalPreferences.delete(preference);
  }
}

// -------------------------------------------------------------------- transport

async function fetchBounded(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const external = init.signal;
  const abort = () => controller.abort();
  if (external && external.aborted) controller.abort();
  else if (external && typeof external.addEventListener === 'function') external.addEventListener('abort', abort, { once: true });
  // Aborted with a reason on purpose. An abort with none rejects as the platform's opaque
  // "signal is aborted without reason", which is exactly what this worker's own deadline
  // used to put on screen in place of anything a reader could act on.
  const timer = setTimeout(() => controller.abort(new Error(TIMED_OUT)), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (external && typeof external.removeEventListener === 'function') external.removeEventListener('abort', abort);
  }
}

/**
 * Whether the periodic alarm still has something to do.
 *
 * Undelivered records are the obvious half. Open ChatGPT tabs are the other: while this
 * browser is holding chats, the app may need one of them reloaded — see maintain() — and this
 * alarm is the only thing that wakes a stopped service worker to ask. Both halves are work
 * this worker owes somebody, so they share the one alarm rather than growing a second.
 *
 * It is also what ends the cadence: the pass that finds nothing left to do arms nothing, and
 * the worker goes back to sleep until a page or the browser wakes it.
 */
function retryWanted() {
  // Paired at all is reason enough. The app hands out reopen/reload work only when this worker
  // asks for it, and after a browser restart this worker holds no tabs and no queues — which is
  // exactly when a Loop chat the user closed is waiting to be opened again. On 2026-09-02 a Loop
  // prime sat unopened for good because nothing here thought it had a reason to ask.
  return (
    token !== null ||
    // An unpaired worker has no other reason to wake up and ask. After a fresh Load unpacked
    // (new extension id, empty storage) it used to sit idle until someone opened the popup (#568).
    !disconnected ||
    journal.length > 0 ||
    closeOutbox.length > 0 ||
    commandAckOutbox.length > 0 ||
    deferredRevivals.length > 0 ||
    Object.keys(tabConversations).length > 0 ||
    Object.keys(discardProtectedTabs).length > 0 ||
    recoveryMonitoring
  );
}

function scheduleRetry() {
  if (!retryWanted()) return;
  if (retryAlarmScheduled) return;
  try {
    if (chrome.alarms && typeof chrome.alarms.create === 'function') {
      chrome.alarms.create(RETRY_ALARM, { delayInMinutes: RETRY_PERIOD_MIN });
      retryAlarmScheduled = true;
    }
  } catch {
    // A later content-script message or browser lifecycle wake still retries.
  }
}

function clearRetryIfIdle() {
  if (retryWanted()) return;
  try {
    if (chrome.alarms && typeof chrome.alarms.clear === 'function') void chrome.alarms.clear(RETRY_ALARM);
    retryAlarmScheduled = false;
  } catch {
    // No alarms API in narrow test harnesses.
  }
}

async function hello(candidate) {
  try {
    // The first greeting should already name the build, but it is a diagnostic: never let it
    // hold up discovery for longer than a packaged file read takes.
    await Promise.race([workerStampReady, new Promise(resolve => setTimeout(resolve, 500))]);
    const response = await fetchBounded(`http://127.0.0.1:${candidate}/hello`, {
      cache: 'no-store',
      headers: versionHeaders()
    }, HELLO_TIMEOUT_MS);
    if (!response.ok) return null;
    const body = await response.json();
    return body && body.app === 'gemforge' ? body : null;
  } catch {
    return null;
  }
}

/**
 * Which build of this extension is running, as written by scripts/write-extension-stamp.mjs.
 *
 * The manifest version cannot answer that: Chrome keeps a service worker alive across a folder
 * change, so a replaced extension reports the new version and runs the old code. The stamp is
 * written once per packaged build over every file the browser loads, so reading it here is one
 * fetch. A checkout that was never packaged has no stamp and sends no header.
 */
let workerStampValue = '';
let browserId = '';
const workerStampReady = (async () => {
  try {
    const stamped = await (await fetch(chrome.runtime.getURL('build-stamp.txt'))).text();
    if (/^[0-9a-f]{12}$/.test(stamped.trim())) workerStampValue = stamped.trim();
  } catch {
    // No stamp: the app simply cannot compare builds, as before there was one.
  }
})();

/** Lets the app say plainly when the two halves are out of step. */
function versionHeaders() {
  let version = '0';
  try {
    version = chrome.runtime.getManifest().version;
  } catch {
    // Not worth failing a request over.
  }
  return {
    'x-extension-version': version,
    'x-extension-protocol': String(BRIDGE_PROTOCOL),
    ...(workerStampValue ? { 'x-extension-build': workerStampValue } : {}),
    ...(browserId ? { 'x-extension-browser': browserId } : {}),
    // The app tells the person's own browser apart from the CoS browser's copy of this extension.
    'x-extension-host': globalThis.__cosBrowserWorker ? 'cos' : 'browser',
    // Firefox updates its add-on itself; the app neither offers its folder nor asks for a reload.
    ...(typeof chrome.runtime.getBrowserInfo === 'function' ? { 'x-extension-engine': 'gecko' } : {})
  };
}

/**
 * Finds the app, preferring the port that worked last time.
 *
 * A recent confirmation is believed rather than re-checked. The alternative was a
 * `/hello` in front of every authenticated request, which doubled the traffic of a poll
 * that already runs every two seconds in every open tab. Nothing is lost by it: a request
 * to a port the app has left fails, and a failure re-checks immediately.
 */
/** One unforced discovery at a time: requests arriving together share its answer. */
let discoveryFlight = null;
function discover(force = false) {
  if (force) return discoverNow(true);
  discoveryFlight ??= discoverNow(false).finally(() => { discoveryFlight = null; });
  return discoveryFlight;
}

async function discoverNow(force) {
  await load();
  if (port !== null && !force) {
    if (Date.now() - portCheckedAt < PORT_TRUST_MS) return { port, paired: token !== null, compatible: portCompatible !== false, version: appVersion, bridge: appProtocol };
    const body = await hello(port);
    if (body) {
      if (body.disconnected === true) await latchAppDisconnect();
      geminiProfileRenewalAvailable = body.geminiProfileRenewal === true;
      portCheckedAt = Date.now();
      portCheckedWithBuild = Boolean(workerStampValue);
      portCompatible = body.compatible !== false && body.bridge === BRIDGE_PROTOCOL;
      appVersion = typeof body.version === 'string' ? body.version : null;
      appProtocol = Number.isFinite(Number(body.bridge)) ? Number(body.bridge) : null;
      return { port, paired: body.paired === true, compatible: portCompatible, version: appVersion, bridge: appProtocol };
    }
  }
  for (const candidate of PORTS) {
    const body = await hello(candidate);
    if (body) {
      if (body.disconnected === true) await latchAppDisconnect();
      port = candidate;
      geminiProfileRenewalAvailable = body.geminiProfileRenewal === true;
      portCheckedAt = Date.now();
      portCheckedWithBuild = Boolean(workerStampValue);
      portCompatible = body.compatible !== false && body.bridge === BRIDGE_PROTOCOL;
      appVersion = typeof body.version === 'string' ? body.version : null;
      appProtocol = Number.isFinite(Number(body.bridge)) ? Number(body.bridge) : null;
      await persist();
      return { port: candidate, paired: body.paired === true, compatible: portCompatible, version: appVersion, bridge: appProtocol };
    }
  }
  port = null;
  geminiProfileRenewalAvailable = false;
  portCheckedAt = 0;
  portCheckedWithBuild = false;
  portCompatible = null;
  appVersion = null;
  appProtocol = null;
  await persist();
  return null;
}

/** Forgets that the app was ever confirmed, so the next call really looks. */
function forgetPort() {
  portCheckedAt = 0;
  portCheckedWithBuild = false;
  portCompatible = null;
  geminiProfileRenewalAvailable = false;
  // A transport outage does not change the browser session or its registered
  // window. mainGeminiGrantPresent still fences the exact discovered port.
}

/**
 * Mirrors an explicit app-side Disconnect into this browser's own durable latch.
 *
 * `false` from the app is deliberately not authoritative here: this browser may itself have
 * been disconnected from the popup, and merely observing an app that is willing to pair is
 * not user intent to reconnect. Only an explicit successful pair clears the local latch.
 */
async function latchAppDisconnect() {
  disconnected = true;
  clearDesktopInputRetries();
  closeWakeSocket();
  void getBrowserController().then(controller => controller?.revoke()).catch(() => undefined);
  token = null;
  geminiMainGrant = null;
  dedicatedGeminiProfile = false;
  dedicatedGeminiFromLegacyChallenge = false;
  geminiOwnedWindowId = null;
  geminiOwnedTabIds = [];
  await chrome.storage.session.remove(['geminiMainGrant', 'geminiOwnedWindowId', 'geminiOwnedTabIds']).catch(() => undefined);
  await Promise.resolve(chrome.storage.local?.remove?.(['cosGeminiDedicatedProfile', 'cosGeminiProfileChallenge'])).catch(() => undefined);
  commandRenderScopes.clear();
  activeGeminiDesktopInputs.clear();
  await renderingLeases(() => activeTabs?.revoke());
  await persist();
}

function geminiProofHeaders() {
  return mainGeminiGrantPresent() ? { 'x-extension-gemini-proof': geminiMainGrant.proof } : {};
}

/** One authenticated request. Returns { ok, status, data } and never throws. */
async function call(path, init = {}, retried = false) {
  await load();
  const found = await discover();
  if (!found) return { ok: false, status: 0, error: 'app_not_found' };
  if (found.compatible === false) return { ok: false, status: 426, error: 'incompatible_extension' };
  if (!token) {
    // Somebody disconnected this browser on purpose. Quietly getting a new token here is
    // how "Disconnect" came to mean "disconnect until the next poll".
    if (disconnected) return { ok: false, status: 401, error: 'disconnected' };
    // First use. Ask the app for a token instead of asking the user for one — see
    // provision() for why that is not a downgrade.
    const got = await provision();
    if (!got.ok) return { ok: false, status: 401, error: got.error || 'not_paired' };
  }
  const { timeoutMs = REQUEST_TIMEOUT_MS, isCurrent, headers: extraHeaders, ...rest } = init;
  if (isCurrent && !isCurrent()) return { ok: false, status: 0, error: 'stale_document' };
  try {
    const response = await fetchBounded(
      `http://127.0.0.1:${found.port}${path}`,
      {
        ...rest,
        cache: 'no-store',
        headers: {
          ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...versionHeaders(),
          ...(mainGeminiGrantPresent() && found.port === geminiMainGrant.port
            ? { 'x-extension-gemini-proof': geminiMainGrant.proof } : {}),
          authorization: `Bearer ${token}`
        }
      },
      timeoutMs
    );
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      if (data && data.error === 'browser_disconnected') {
        await latchAppDisconnect();
        return { ok: false, status: 401, error: 'disconnected', data };
      }
      // Our token no longer matches the app's — it was reset, or the app's storage was
      // rebuilt. Drop ours and provision a new one once, rather than retrying forever
      // with a credential that will never work again or making the user do it by hand.
      token = null;
      await persist();
      if (retried) return { ok: false, status: 401, error: 'not_paired' };
      return call(path, init, true);
    }
    // Any authenticated HTTP success proves the bridge is back. Reattach its wake
    // channel here, rather than making queued work wait for the 30-second alarm
    // to reach maintain(). The server sends current work immediately on auth.
    if (response.ok) {
      try { connectWakeSocket(); } catch { /* Wake availability cannot invalidate an HTTP delivery receipt. */ }
    }
    return { ok: response.ok, status: response.status, data };
  } catch (err) {
    const detail = String(err && err.message ? err.message : err);
    // A deadline disproves nothing about where the app is. It answered on this port, and the
    // request simply outlived the wait — so keep the port, and say so in a way the caller can
    // act on. Dropping it here made every slow answer cost a rediscovery as well.
    if (detail === TIMED_OUT) return { ok: false, status: 0, error: detail, retryable: true };
    // Anything else never reached anything, so the belief that the app is on this port is
    // exactly what has just been disproved. Next call looks properly.
    forgetPort();
    return { ok: false, status: 0, error: detail };
  }
}

/**
 * Gets this browser a bearer token, with nothing for the user to type.
 *
 * There used to be a six-digit code shown in the app and entered in the extension popup.
 * It bought nothing: the only callers that can reach the app at all are already on this
 * machine's loopback interface — the app refuses any web origin outright — so the code
 * was asking the user to prove something the network had already proved. What it did cost
 * was the first-run path, which failed until somebody found the popup.
 *
 * The token itself stays: it is what keeps a second local program from driving the bridge
 * by accident, and it is why the marker in a chat URL is harmless on its own.
 */
function provision(reconnect = false) {
  // Singleflight. Everything that wants a token waits on the same request. Current
  // apps honor automatic reuse across browser profiles; older apps rotate on every
  // /pair, so concurrent requests there would immediately revoke one another.
  // A pairing from an *older* connection intent is deliberately not shared: Disconnect may
  // have happened while it was in flight, and a later explicit Connect must be able to mint
  // under the new intent without waiting for/accepting that stale result.
  const intent = connectionEpoch;
  if (pairing && pairingEpoch === intent && pairingReconnect === reconnect) return pairing;
  const work = pairOnce(intent, reconnect).then((result) => {
    pairingError = result && result.ok
      ? null
      : {
          error: result && result.error ? String(result.error) : 'pair_failed',
          message: result && result.message ? String(result.message) : ''
        };
    return result;
  });
  const tracked = work.finally(() => {
    if (pairing === tracked) {
      pairing = null;
      pairingEpoch = -1;
      pairingReconnect = false;
    }
  });
  pairing = tracked;
  pairingEpoch = intent;
  pairingReconnect = reconnect;
  return tracked;
}

async function pairOnce(intent = connectionEpoch, reconnect = false) {
  const found = await discover(true);
  if (!found) return { ok: false, error: 'app_not_found' };
  if (found.compatible === false) return { ok: false, error: 'incompatible_extension' };
  try {
    const response = await fetchBounded(`http://127.0.0.1:${found.port}/pair`, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', ...versionHeaders() },
      body: JSON.stringify(reconnect ? { reconnect: true } : { reuse: true })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || typeof data.token !== 'string') {
      if (data && data.error === 'browser_disconnected') {
        await latchAppDisconnect();
        return { ok: false, error: 'disconnected', message: data.message };
      }
      return { ok: false, error: data.error || `HTTP ${response.status}`, message: data.message };
    }
    // The response belongs to the connection state that launched it. A newer Disconnect is
    // authoritative and must not be undone just because the network answered out of order.
    if (intent !== connectionEpoch) return { ok: false, error: 'disconnected' };
    token = data.token;
    // Connecting is the counterpart of disconnecting, and the only thing that clears it.
    disconnected = false;
    await persist();
    scheduleRetry();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// -------------------------------------------------------------------- commands

/**
 * Fetches the one command a marked page was opened for.
 *
 * Redeeming by id is what replaced the single global "pending bootstrap" slot. That slot
 * was consumed by whichever fresh tab asked first, so a tab that came up before the slot
 * was filled got nothing and never asked again, while a later unrelated tab could take a
 * bootstrap meant for something else. An id in the URL cannot be taken by the wrong page,
 * survives the tab being reloaded, and can be asked for as many times as it takes.
 *
 * The app answers 404 for a command that has been cancelled, superseded, or already
 * sent, so a stale marker types nothing.
 */
async function redeemCommand(id, client, conversationId = null, projectEntry = false, provider = 'chatgpt', source = null, geminiIntent = null) {
  await load();
  if (!id || settled.includes(id)) return { ok: true, command: null };
  const body = { id, client, provider };
  if (provider === 'gemini') {
    if (!source || !ownsDocument(source) || !client ||
        !Number.isSafeInteger(source.navigationEpoch) || source.navigationEpoch < 0) {
      return { ok: false, error: 'invalid_gemini_document' };
    }
    body.source = { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch };
    if (geminiIntent === 'worker') body.geminiWorkerIntent = true;
    if (geminiIntent === 'revive') body.geminiRevivalIntent = true;
  }
  if (projectEntry === true) body.projectEntry = true;
  if (typeof conversationId === 'string' && conversationId) body.conversationId = conversationId;
  const result = await call('/commands/redeem', { method: 'POST', body: JSON.stringify(body) });
  if (result.status === 404) return { ok: true, command: null, gone: true };
  // Another page already owns this command. Not an error to report: this page simply is not
  // the one the app is talking to, and it must type nothing.
  if (result.status === 409) return { ok: true, command: null, gone: true };
  if (!result.ok) return {
    ok: false,
    error: result.error || `HTTP ${result.status}`,
    // A same-document redeem is idempotent until destinationAttempt. Surface only transport,
    // throttling and server failures as retryable; ownership/validation replies stay terminal.
    retryable: result.status === 0 || result.status === 429 || result.status >= 500
  };
  const command = result.data && result.data.command ? result.data.command : null;
  // A tab the app opened runs its command before its first status reply. Without this install's
  // names it would take the plain "GemForge Core" for its own, which on a computer with a
  // suffix is the other computer's, and mention that Core in the bootstrap.
  return { ok: true, command, ...(command ? { identity: { connectorNames, connectorApps, ownCoreApp, ...(geminiDomRules !== null ? { geminiDomRules } : {}) } } : {}) };
}

function commandAckPayload(id, status, error, conversationId, agent, client, turnId, detail) {
  return {
    id,
    status,
    error: error || undefined,
    ...(typeof detail === 'string' && detail.length <= 160 ? { detail } : {}),
    conversationId: conversationId || undefined,
    agent: agent || undefined,
    client: client || undefined,
    ...(typeof turnId === 'string' && turnId.length <= 256 ? { turnId } : {})
  };
}

/**
 * Retries command ACKs independently of command redemption or page lifetime.
 *
 * 404/409 are terminal ownership answers from the current bridge contract: the command no
 * longer exists or another document owns it, so replaying the same result can never apply it.
 * Transport failures, throttling, auth repair and 426 incompatibility remain queued. A later
 * compatible app/extension pair can therefore finish an ACK that was already durable here.
 */
async function drainCommandAcks(targetId = null) {
  await load();
  // An input may enter the outbox while a maintenance drain is in flight.
  // Join that exact drain instead of acknowledging custody as if MAIN had
  // committed the receipt. A newly appended row gets at most one next batch.
  const joined = commandAckDrainFlight;
  const run = () => {
    if (commandAckDrainFlight) return commandAckDrainFlight;
    if (commandAckOutbox.length === 0 || !token) return Promise.resolve(new Map());
    const flight = drainCommandAckBatch().finally(() => {
      if (commandAckDrainFlight === flight) commandAckDrainFlight = null;
    });
    commandAckDrainFlight = flight;
    return flight;
  };
  let results = await run();
  if (joined && targetId && !results.has(targetId) && commandAckOutbox.some(entry => entry.id === targetId)) {
    results = await run();
  }
  const result = results.get(targetId);
  if (result) return { ...result, pending: commandAckOutbox.length };
  return { ok: true, pending: commandAckOutbox.length, queued: commandAckOutbox.length > 0 };
}

async function drainCommandAckBatch() {
  const results = new Map();
  let changed = false;
    for (const entry of [...commandAckOutbox]) {
      if (!entry || typeof entry.id !== 'string' || !entry.id) {
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      const inputReceipt = entry.kind === 'input';
      const payload = inputReceipt ? { id: entry.id, owner: entry.owner, conversationId: entry.conversationId, messageId: entry.messageId,
        ...(entry.provider === 'gemini' && entry.source ? { provider: 'gemini', source: entry.source,
          ...(entry.attachmentProof ? { attachmentProof: entry.attachmentProof } : {}),
          ...(entry.geminiObservedAlias ? { geminiObservedAlias: entry.geminiObservedAlias } : {}),
          ...(entry.geminiEditReceipt ? { geminiEditReceipt: entry.geminiEditReceipt } : {}) } : {}) } : {
        ...commandAckPayload(
        entry.id,
        entry.status === 'failed' ? 'failed' : 'sent',
        entry.error,
        entry.conversationId,
        entry.agent,
        entry.client,
        entry.turnId,
        entry.detail
        ),
        ...(entry.provider === 'gemini' ? { provider: 'gemini' } : {}),
        ...(entry.provider === 'gemini' && entry.source ? { source: entry.source } : {})
      };
      const result = await call(inputReceipt ? '/input/ack' : '/commands/ack', { method: 'POST', body: JSON.stringify(payload) });
      results.set(entry.id, result);
      if (inputReceipt) inputAckResults.set(entry, result);

      if (result.ok || result.status === 404 || result.status === 409) {
        if (!inputReceipt && result.ok && result.data?.outcome === 'terminal-failure' && payload.status === 'failed' && !payload.conversationId && entry.source) {
          await retireFailedCommandTab(entry);
        }
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        if (!inputReceipt && result.ok && result.data?.committed !== false && payload.status === 'sent' && !payload.agent) {
          // The app is authoritative. Settling before its ACK made a transient rejection
          // blacklist a valid superseding resume command for the rest of the browser session.
          settled = [...new Set([...settled, payload.id])].slice(-40);
        }
        continue;
      }

      // A normalized current payload should not get a permanent 4xx other than the ownership
      // answers above. Do not spin forever if the bridge explicitly rejects one, but preserve
      // the statuses that can become valid after auth/version/backoff recovery.
      if (result.status >= 400 && result.status < 500 && ![401, 408, 426, 429].includes(result.status)) {
        commandAckOutbox = commandAckOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      scheduleRetry();
      break;
    }
    if (changed) await persistLive();
    if (commandAckOutbox.length > 0) scheduleRetry();
    else clearRetryIfIdle();
    return results;
}

async function ackCommand(id, status, error, conversationId, agent, client, source = null, turnId, detail) {
  await load();
  if (!id) return { ok: false, status: 400, error: 'bad_command_id' };
  const sourceTab = Number.isInteger(source?.tab) ? await chrome.tabs.get(source.tab).catch(() => null) : null;
  const provider = isGeminiUrl(sourceTab?.pendingUrl || sourceTab?.url) ? 'gemini' : 'chatgpt';
  if (provider === 'gemini' && status === 'sent' &&
      (!ownsDocument(source) || sourceTab.pendingUrl || typeof conversationId !== 'string' ||
        !/^[0-9a-f]{16}$/i.test(conversationId) || conversationFromUrl(sourceTab.url)?.toLowerCase() !== conversationId.toLowerCase())) {
    return { ok: false, status: 409, error: 'invalid_gemini_ack_document' };
  }
  const payload = { ...commandAckPayload(id, status, error, conversationId, agent, client, turnId, detail), provider };
  const queued = {
    ...payload,
    provisional: payload.conversationId ? null : tabKey(source),
    ...(((status === 'failed' && !payload.conversationId) || provider === 'gemini') && ownsDocument(source)
      ? { source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } } : {}),
    queuedAt: Date.now()
  };
  // One command has one terminal page result. Replace an earlier replay copy rather than
  // allowing duplicate storage entries to race each other after a worker restart.
  const retained = commandAckOutbox.filter((entry) => entry && (entry.kind === 'input' || entry.id !== id));
  if (retained.length >= 200) return { ok: false, error: 'receipt_journal_full' };
  commandAckOutbox = [...retained, queued];
  // Durability is established before any network attempt. If storage itself fails the message
  // handler rejects and the page is told truthfully that this worker did not take custody.
  await persistLive();
  if (status === 'failed' && commandRenderScopes.delete(id)) {
    await renderingLeases(() => activeTabs?.set(`command:${id}`, []));
  }
  scheduleRetry();
  return drainCommandAcks(id);
}

/** Terminal failure owns this exact pre-send document, even though no conversation
 * was created. Reuse the ACK journal's durable custody and ordinary close proof. */
async function retireFailedCommandTab(entry) {
  const source = entry.source;
  if (!ownsDocument(source)) return;
  try {
    const tab = await chrome.tabs.get(source.tab);
    if (!tab || tab.pinned || tab.pendingUrl || !ownsDocument(source)) return;
    // The only chat a failed command's tab may show is the source the app opened to follow its
    // Project link (?clf=<id>&clf_project=1); a failed Project entry left that tab open every time.
    const conversation = conversationFromUrl(tab.url) || null;
    const marked = new URL(tab.url);
    if (conversation && !(marked.searchParams.get('clf') === entry.id && marked.searchParams.get('clf_project') === '1')) return;
    const url = tab.url;
    const proof = await tabReply(source.tab, { type: 'clf-tab-close-check', conversationId: conversation,
      failedCommand: { id: entry.id, client: entry.client } }, { documentId: source.documentId });
    const latest = await chrome.tabs.get(source.tab);
    if (proof?.safe === true && proof.conversationId === conversation && proof.navigationEpoch === source.navigationEpoch &&
        latest && !latest.pinned && !latest.pendingUrl && latest.url === url && ownsDocument(source)) await chrome.tabs.remove(source.tab);
  } catch { /* A busy, edited, replaced or unreadable page stays open. */ }
}

/** A proven browser send hands only its receipt to the existing durable ACK journal.
 * Replays never read the current tab or send text: the captured owner and conversation
 * remain authoritative after navigation, MV3 suspension and browser/app restart. */
async function ackDesktopInput(id, owner, conversationId, messageId, geminiSource = undefined, attachmentProof = undefined, geminiObservedAlias = undefined, geminiEditReceipt = undefined) {
  await load();
  if (!conversationId || typeof messageId !== 'string' || !messageId || messageId.length > 256) return { ok: false, error: 'missing_send_receipt' };
  if (geminiObservedAlias !== undefined) {
    const synthetic = /^gemini-turn-([a-z0-9]+)-\d+:message$/;
    const doc = synthetic.exec(messageId)?.[1];
    if (!geminiSource || typeof geminiObservedAlias !== 'string' || geminiObservedAlias.length > 200 ||
        !doc || messageId === geminiObservedAlias || synthetic.exec(geminiObservedAlias)?.[1] !== doc)
      return { ok: false, error: 'invalid_native_alias_receipt' };
  }
  if (attachmentProof !== undefined) {
    if (!geminiSource || !attachmentProof || typeof attachmentProof !== 'object' ||
        !/^[0-9a-f-]{36}$/i.test(attachmentProof.id) || !/^[0-9a-f]{64}$/.test(attachmentProof.sha256) ||
        !Number.isSafeInteger(attachmentProof.bytes) || attachmentProof.bytes <= 0 || attachmentProof.bytes > 8 * 1024 * 1024)
      return { ok: false, error: 'invalid_attachment_receipt' };
    attachmentProof = { id: attachmentProof.id, sha256: attachmentProof.sha256, bytes: attachmentProof.bytes };
  }
  if (geminiEditReceipt !== undefined) {
    const keys = ['replaces', 'previousAssistantId', 'assistantMessageId', 'turnId'];
    const path = geminiEditReceipt?.branchPath, nativeId = geminiEditReceipt?.nativeMessageId;
    const branch = path !== undefined;
    const nativeKey = id => typeof id === 'string' && id.length > 0 && id.length <= 200 &&
      (/^gemini-turn-[a-z0-9]+-\d+:message$/.test(id) || /^(?:user|assistant):[^\r\n\x00-\x1f]+$/.test(id));
    const aliasDocument = id => /^gemini-turn-([a-z0-9]+)-\d+:message$/.exec(id)?.[1];
    if (!geminiSource || owner !== `${geminiSource.tab}:${geminiSource.documentId}:${geminiSource.navigationEpoch}` ||
        geminiObservedAlias !== undefined || attachmentProof !== undefined || !geminiEditReceipt ||
        typeof geminiEditReceipt !== 'object' || Array.isArray(geminiEditReceipt) ||
        Object.keys(geminiEditReceipt).some(key => ![...keys, 'branchPath', 'nativeMessageId'].includes(key)) ||
        !keys.every(key =>
          typeof geminiEditReceipt[key] === 'string' && geminiEditReceipt[key].length > 0 && geminiEditReceipt[key].length <= 200) ||
        new Set([messageId, geminiEditReceipt.replaces, geminiEditReceipt.previousAssistantId, geminiEditReceipt.assistantMessageId]).size !== 4 ||
        (nativeId !== undefined && (!branch || !nativeKey(nativeId) || nativeId === geminiEditReceipt.replaces ||
          !aliasDocument(nativeId) || aliasDocument(nativeId) !== aliasDocument(geminiEditReceipt.replaces))) ||
        (branch && (!Array.isArray(path) || path.length < 2 || path.length > 512 || !path.every(nativeKey) ||
          new Set(path).size !== path.length || !path.includes(nativeId ?? geminiEditReceipt.replaces) ||
          path[path.indexOf(nativeId ?? geminiEditReceipt.replaces)+1] !== geminiEditReceipt.previousAssistantId ||
          path.includes(messageId) || path.includes(geminiEditReceipt.assistantMessageId))))
      return { ok: false, error: 'invalid_native_edit_receipt' };
    const { replaces, previousAssistantId, assistantMessageId, turnId } = geminiEditReceipt;
    geminiEditReceipt = { replaces, previousAssistantId, assistantMessageId, turnId,
      ...(branch ? { branchPath: [...path] } : {}), ...(nativeId !== undefined ? { nativeMessageId: nativeId } : {}) };
  }
  const previous = commandAckOutbox.find(entry => entry.kind === 'input' && entry.id === id);
  if (previous && (previous.owner !== owner || previous.conversationId !== conversationId || previous.messageId !== messageId ||
      JSON.stringify(previous.source) !== JSON.stringify(geminiSource) ||
      JSON.stringify(previous.attachmentProof) !== JSON.stringify(attachmentProof) ||
      previous.geminiObservedAlias !== geminiObservedAlias ||
      JSON.stringify(previous.geminiEditReceipt) !== JSON.stringify(geminiEditReceipt))) return { ok: false, error: 'conflicting_send_receipt' };
  let receiptEntry = previous;
  if (!receiptEntry) {
    if (commandAckOutbox.length >= 200) return { ok: false, error: 'receipt_journal_full' };
    receiptEntry = { kind: 'input', id, owner, conversationId, messageId,
      ...(geminiSource ? { provider: 'gemini', source: geminiSource, ...(attachmentProof ? { attachmentProof } : {}),
        ...(geminiObservedAlias ? { geminiObservedAlias } : {}),
        ...(geminiEditReceipt ? { geminiEditReceipt } : {}) } : {}), queuedAt: Date.now() };
    commandAckOutbox.push(receiptEntry);
  }
  await persistLive();
  scheduleRetry();
  const drained = await drainCommandAcks(id);
  const result = inputAckResults.get(receiptEntry) ?? drained;
  if (result.ok && result.data?.ok === false) return result;
  if (!result.ok && !commandAckOutbox.some(entry => entry.kind === 'input' && entry.id === id)) return result;
  // Custody is enough to retire the draft, NOT enough to authorize Prime MCP.
  // Only MAIN's actual response for this receipt can confirm the tool lease.
  const queued = commandAckOutbox.some(entry => entry.kind === 'input' && entry.id === id);
  const exactPrime = !queued && geminiSource && receiptEntry.source &&
    geminiSource.tab === receiptEntry.source.tab && geminiSource.documentId === receiptEntry.source.documentId &&
    geminiSource.navigationEpoch === receiptEntry.source.navigationEpoch && ownsDocument(geminiSource) &&
    result.ok && result.data?.geminiPrime === true;
  return { ok: true, data: { ok: true, ...(exactPrime ? { geminiPrime: true } : {}) }, queued };
}

/**
 * Bounded app command identity, shared by every marker this worker handles.
 *
 * Inert on its own: a command id names a row in the app's queue and proves nothing. Redeeming
 * it still requires the pairing bearer token, which is why a marker may travel in a URL.
 */
function commandMarkerId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id.length <= 128 ? id : null;
}

/**
 * Requested ChatGPT model slug for a worker's fresh chat, or null for the account default.
 *
 * Same vocabulary the app enforces: anything shaped like a slug passes through to the open
 * URL, anything else is dropped here rather than typed into a URL. An unknown slug is
 * ChatGPT's to ignore — the chat then opens with the default.
 */
function commandModelSlug(value) {
  const model = typeof value === 'string' ? value.trim() : '';
  return model && /^[A-Za-z0-9._:-]{1,80}$/.test(model) ? model : null;
}

/**
 * Requested reasoning level for a worker's fresh chat, or null to inherit.
 *
 * Canonical vocabulary; the app's broker is the authority and this mirrors its list.
 * Anything outside it is dropped here rather than typed into a URL. Forwarded
 * independently of model: a level never selects or changes the model.
 */
const COMMAND_REASONING_EFFORTS = ['pro', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function commandReasoningEffort(value) {
  const effort = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return effort && COMMAND_REASONING_EFFORTS.includes(effort) ? effort : null;
}

function deferredRevivalId(value) {
  return commandMarkerId(value);
}

async function rememberDeferredRevival(idValue, conversationValue, openingSpent = false) {
  await load();
  const id = deferredRevivalId(idValue);
  const conversationId = cleanConversationId(conversationValue);
  if (!id || !conversationId) return false;
  const runLocked = typeof withDeferredRevivalLock === 'function' ? withDeferredRevivalLock : (fn) => fn();
  return runLocked(async () => {
    const existing = deferredRevivals.find((entry) => entry?.id === id && cleanConversationId(entry.conversationId) === conversationId);
    if (existing) {
      const prevOpeningSpent = existing.openingSpent;
      if (openingSpent) existing.openingSpent = true;
      const write = persistLive();
      try {
        await write;
      } catch (err) {
        if (liveWriteOutcomes.get(write)?.localFailed) existing.openingSpent = prevOpeningSpent;
        throw err;
      }
      return true;
    }
    // There can only be one not-yet-redeemed wake for one existing conversation. Seeing a newer
    // marker for the same chat is app-side proof that an older extension-only recovery marker is
    // obsolete. Keeping both is worse than redundant: recoverDeferredRevivals() can put the old
    // marker into the exact document's pre-redeem wait and make the current wake bounce off `busy`.
    const previousRevivals = deferredRevivals;
    const retiredOffers = [];
    const retiredIds = deferredRevivals
      .filter((entry) => entry && entry.id !== id && cleanConversationId(entry.conversationId) === conversationId)
      .map((entry) => deferredRevivalId(entry.id))
      .filter(Boolean);
    for (const retiredId of retiredIds) {
      if (deferredRevivalOffers.has(retiredId)) retiredOffers.push([retiredId, deferredRevivalOffers.get(retiredId)]);
      deferredRevivalOffers.delete(retiredId);
    }
    deferredRevivals = [
      ...deferredRevivals.filter(
        (entry) =>
          entry &&
          entry.id !== id &&
          cleanConversationId(entry.conversationId) !== conversationId
      ),
      { id, conversationId, queuedAt: Date.now(), openingSpent }
    ].slice(-100);
    const write = persistLive();
    try {
      await write;
    } catch (err) {
      if (liveWriteOutcomes.get(write)?.localFailed) {
        deferredRevivals = previousRevivals;
        for (const [retiredId, tab] of retiredOffers) deferredRevivalOffers.set(retiredId, tab);
      }
      throw err;
    }
    return true;
  });
}

async function forgetDeferredRevival(idValue) {
  await load();
  const id = deferredRevivalId(idValue);
  if (!id) return false;
  const runLocked = typeof withDeferredRevivalLock === 'function' ? withDeferredRevivalLock : (fn) => fn();
  return runLocked(async () => {
    const before = deferredRevivals.length;
    deferredRevivals = deferredRevivals.filter((entry) => entry && entry.id !== id);
    deferredRevivalOffers.delete(id);
    if (deferredRevivals.length !== before) await persistLive();
    return deferredRevivals.length !== before;
  });
}

/**
 * A stable key for the tab an observation came from.
 *
 * The tab id, not the page: it survives a reload, which is exactly the window where an
 * un-bound observation would otherwise be lost. Falls back to a per-worker constant if
 * Chrome does not name the sender, which only costs precision when several fresh chats
 * are opened at once and never misfiles anything that already has a conversation id.
 */
function tabKey(source) {
  return source && Number.isInteger(source.tab) && source.documentId
    ? `tab-${source.tab}:${source.documentId}`
    : 'tab-unknown';
}

function reloadProvisionalKey(tab) {
  return Number.isInteger(tab) ? `reload-tab-${tab}` : null;
}

async function carryFreshReloadProvisional(tab, documentId) {
  if (!Number.isInteger(tab) || !documentId) return 0;
  const from = `tab-${tab}:${documentId}`;
  const to = reloadProvisionalKey(tab);
  if (!to) return 0;
  let moved = 0;
  for (const entry of journal) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    sizeCache.delete(entry);
    moved++;
  }
  let ackMoved = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    ackMoved++;
  }
  if (moved > 0) await persistJournal();
  if (ackMoved > 0) await persistLive();
  return moved + ackMoved;
}

async function adoptFreshReloadProvisional(tab, documentId) {
  if (!Number.isInteger(tab) || !documentId) return 0;
  const from = reloadProvisionalKey(tab);
  if (!from) return 0;
  const to = `tab-${tab}:${documentId}`;
  let moved = 0;
  for (const entry of journal) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    sizeCache.delete(entry);
    moved++;
  }
  let ackMoved = 0;
  for (const entry of commandAckOutbox) {
    if (!entry || entry.conversationId || entry.provisional !== from) continue;
    entry.provisional = to;
    ackMoved++;
  }
  if (moved > 0) await persistJournal();
  if (ackMoved > 0) await persistLive();
  return moved + ackMoved;
}

function tabId(sender) {
  return sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
}

function senderDocument(sender) {
  if (!sender || (sender.frameId !== undefined && sender.frameId !== 0)) return null;
  return typeof sender.documentId === 'string' && sender.documentId.length > 0 ? sender.documentId : null;
}

function messageEpoch(message) {
  const value = Number(message && message.navigationEpoch);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Whether a terminal lease was a wrong prediction about a document that is still running.
 *
 * `markTerminal` is speculative by construction: it fires from `chrome.tabs.onUpdated`
 * the moment Chrome says a navigation is *starting*, and stamps whichever document the tab
 * currently holds. The design then assumed a replacement document would always arrive and
 * clear the stamp. When one does not — an aborted navigation, a redirect that reports a
 * second `loading` after the replacement has already registered, a soft route change, a
 * prerender that never commits — the stamp lands on the tab's own live document, and from
 * then on `authorizeDocument` answers `tab_closed` to every message it sends while
 * `registerDocument` answers `tab_closed` to its attempt to re-register. Nothing in the
 * browser could clear it, so the tab kept reading ChatGPT perfectly and delivered none of
 * it until the user happened to reload. That is the 2026-08-21 blackout: a live tab whose
 * request-id evidence never reached the app, so `agents action=spawn` was refused with
 * UNIDENTIFIED_CALLER while the popup showed the request id it had already read.
 *
 * A message arriving here is itself the disproof. Chrome does not deliver `runtime.sendMessage`
 * from a document that no longer exists, so an inbound message from the tab's *current*
 * document means that document is alive; a tab that really went away fails `tabs.get`, and a
 * document that really was replaced is barred by `retiredDocuments`, which this never touches.
 * Only the speculative half of the lease is given up.
 */
async function terminalPredictionWrong(id, key, documentId) {
  if (!Object.prototype.hasOwnProperty.call(terminalDocuments, key)) return false;
  if (typeof tabDocuments[key] !== 'string' || tabDocuments[key] !== documentId) return false;
  let tab = null;
  try {
    tab = await chrome.tabs.get(id);
  } catch {
    return false;
  }
  if (!tab || (!isSupportedChatUrl(tab.url) && !isGeminiUsageUrl(tab.url))) return false;
  // A document can still send extension IPC during the overlap between navigation starting
  // and Chrome replacing that document. In that window tabs.get() may already describe the
  // destination ChatGPT URL, so the message proves only that the old document is *dying*, not
  // that the loading event was a false terminal prediction. Reopen the lease only after
  // Chrome itself says the tab is settled and has no destination still pending.
  if (tab.status === 'loading') return false;
  if (typeof tab.pendingUrl === 'string' && tab.pendingUrl !== '') return false;
  return true;
}

/**
 * Establishes one current browser document per tab from Chrome's MessageSender authority.
 *
 * A body field would be page-controlled and is not accepted. A different document can take
 * over a live tab (reload/update) and retires the old id permanently. A terminal lease still
 * rejects delayed IPC from a dying document and a document that was actually superseded;
 * what it no longer does is outlive the live document it was wrongly stamped on — see
 * `terminalPredictionWrong`.
 */
async function authorizeDocument(sender, message) {
  await load();
  const id = tabId(sender);
  const documentId = senderDocument(sender);
  if (id === null || !documentId) return { ok: false, error: 'document_identity_missing' };
  const key = String(id);
  const retired = Array.isArray(retiredDocuments[key]) ? retiredDocuments[key] : [];
  if (retired.includes(documentId)) return { ok: false, error: 'stale_document' };
  const current = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  const requestedEpoch = messageEpoch(message);
  const currentEpoch = Number.isSafeInteger(tabEpochs[key]) ? tabEpochs[key] : 0;
  let terminal = Object.prototype.hasOwnProperty.call(terminalDocuments, key);
  if (terminal && (await terminalPredictionWrong(id, key, documentId))) {
    if (tabDocuments[key] !== current || (retiredDocuments[key] || []).includes(documentId))
      return { ok: false, error: 'stale_document' };
    if (requestedEpoch < (tabEpochs[key] ?? 0)) return { ok: false, error: 'stale_navigation' };
    delete terminalDocuments[key];
    terminal = false;
    await persistLive();
    if (tabDocuments[key] !== current || (retiredDocuments[key] || []).includes(documentId) ||
        Object.prototype.hasOwnProperty.call(terminalDocuments, key)) return { ok: false, error: 'stale_document' };
  }
  if (terminal) {
    return { ok: false, error: !current || current === documentId ? 'tab_closed' : 'document_unregistered' };
  }
  if (current === documentId && !terminal) {
    const latestEpoch = Math.max(currentEpoch, tabEpochs[key] ?? 0);
    if (requestedEpoch < latestEpoch) return { ok: false, error: 'stale_navigation' };
    if (requestedEpoch > latestEpoch) {
      tabEpochs[key] = requestedEpoch;
      await persistLive();
    }
    const source = { tab: id, documentId, navigationEpoch: requestedEpoch };
    return ownsDocument(source) ? { ok: true, ...source } : { ok: false, error: 'stale_document' };
  }
  if (current && current !== documentId) {
    retiredDocuments[key] = [...new Set([...retired, current])].slice(-8);
  }
  tabDocuments[key] = documentId;
  tabEpochs[key] = requestedEpoch;
  delete terminalDocuments[key];
  const opening = discardProtectedTabs[key];
  if (opening && opening !== true && !opening.documentId) opening.documentId = documentId;
  await persistLive();
  // A tab this extension opened for a command (a worker, a handoff) gets its rendering lease now,
  // not at the next status pass up to 40 s later: until then the hidden page loaded, chose its model
  // and waited for ChatGPT's composer so slowly that workers missed their start deadline (#1086).
  if (opening && opening !== true && opening.commandId) void maintain(true).catch(() => undefined);
  const source = { tab: id, documentId, navigationEpoch: requestedEpoch };
  return ownsDocument(source) ? { ok: true, ...source } : { ok: false, error: 'stale_document' };
}

async function registerDocument(sender, message) {
  await load();
  const id = tabId(sender);
  const documentId = senderDocument(sender);
  if (id === null || !documentId) return { ok: false, error: 'document_identity_missing' };
  const key = String(id);
  const retired = Array.isArray(retiredDocuments[key]) ? retiredDocuments[key] : [];
  if (retired.includes(documentId)) return { ok: false, error: 'stale_document' };
  const current = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  const requestedEpoch = messageEpoch(message);
  const terminal = Object.prototype.hasOwnProperty.call(terminalDocuments, key);
  // Same rule as authorizeDocument, and it matters more here: this is the one message type
  // that bypasses authorization, so it is the only way a live document that was wrongly
  // retired can ever come back. Refusing it on the lease alone is what made the blackout
  // permanent — content.js re-sends `register_document` on every failure and simply got the
  // same `tab_closed` forever.
  if (terminal && current === documentId && !(await terminalPredictionWrong(id, key, documentId))) {
    return { ok: false, error: 'tab_closed' };
  }
  if (current && current !== documentId) await adoptFreshReloadProvisional(id, documentId);
  // Registration is not a new epoch grant for an existing document. A delayed
  // registration/reload completion must not overwrite another admitted owner.
  const latest = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  const latestRetired = Array.isArray(retiredDocuments[key]) ? retiredDocuments[key] : [];
  if (latestRetired.includes(documentId) || (latest !== current && latest !== documentId))
    return { ok: false, error: 'stale_document' };
  if (latest === documentId && requestedEpoch < (tabEpochs[key] ?? 0))
    return { ok: false, error: 'stale_navigation' };
  if (!terminal && Object.prototype.hasOwnProperty.call(terminalDocuments, key))
    return { ok: false, error: 'tab_closed' };
  if (latest && latest !== documentId) retiredDocuments[key] = [...new Set([...latestRetired, latest])].slice(-8);
  tabDocuments[key] = documentId;
  tabEpochs[key] = requestedEpoch;
  delete terminalDocuments[key];
  const opening = discardProtectedTabs[key];
  if (opening && opening !== true && !opening.documentId) opening.documentId = documentId;
  await persistLive();
  // A tab this extension opened for a command (a worker, a handoff) gets its rendering lease now,
  // not at the next status pass up to 40 s later: until then the hidden page loaded, chose its model
  // and waited for ChatGPT's composer so slowly that workers missed their start deadline (#1086).
  if (opening && opening !== true && opening.commandId) void maintain(true).catch(() => undefined);
  const source = { tab: id, documentId, navigationEpoch: requestedEpoch };
  return ownsDocument(source) ? { ok: true, ...source } : { ok: false, error: 'stale_document' };
}

function ownsDocument(source) {
  if (!source || !Number.isInteger(source.tab) || !source.documentId) return false;
  const key = String(source.tab);
  return (
    tabDocuments[key] === source.documentId &&
    (!Number.isSafeInteger(source.navigationEpoch) || tabEpochs[key] === source.navigationEpoch) &&
    !Object.prototype.hasOwnProperty.call(terminalDocuments, key) &&
    !(Array.isArray(retiredDocuments[key]) && retiredDocuments[key].includes(source.documentId))
  );
}

async function markTerminal(id) {
  await load();
  const key = String(id);
  const documentId = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
  terminalDocuments[key] = documentId;
  // Do not purge provisional fresh-chat observations here. A full ChatGPT reload is a document
  // boundary too, and onUpdated deliberately calls markTerminal() before it knows whether the
  // replacement document is the same chat. releaseTab() owns the destructive purge because it
  // runs only after the tab actually closes or concretely leaves ChatGPT.
  await persistLive();
  return documentId;
}

function cleanConversationId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[0-9a-f-]{8,64}$/i.test(id) ? id : null;
}

/**
 * The mode a goal was written under, as a body fragment or nothing at all.
 *
 * Two words are legal and everything else is silently absent rather than passed on, because
 * the app pins whatever arrives here as a durable per-chat switch. Absent is a real answer:
 * it means "this page named no mode", which leaves the standing switch deciding exactly as
 * it did before the two buttons existed.
 */
function goalMode(message) {
  const mode = message && typeof message.mode === 'string' ? message.mode : '';
  return mode === 'goal' || mode === 'loop' ? { mode } : {};
}

/** Records a tab's current conversation without writing storage on every poll. */
async function noteTabConversation(source, value) {
  const id = source && Number.isInteger(source.tab) ? source.tab : null;
  const conversationId = cleanConversationId(value);
  if (id === null || !conversationId) return false;
  if (!ownsDocument(source)) return false;
  const key = String(id);
  if (tabConversations[key] === conversationId) return false;
  const previous = cleanConversationId(tabConversations[key]);
  tabConversations[key] = conversationId;
  await persistLive();
  scheduleRetry();
  if (!ownsDocument(source)) return false;
  // A same-tab full navigation is not a close until the replacement document proves it is
  // a different conversation. This keeps ordinary reloads alive while still retiring A
  // when the new document eventually binds B.
  if (previous && previous !== conversationId && !conversationStillOpen(previous)) {
    await drain();
    await enqueueClose(previous);
    await drainCloses();
  }
  return true;
}

/**
 * Asks the app whether one of the chats this browser is holding needs putting back together.
 *
 * The app can prove that a chat's local tool calls have stopped being attributable to it —
 * usually that document's own reporting died mid-turn — but it cannot do anything about it:
 * the page it would instruct is the page that stopped listening, and opening the url would
 * make a second tab of a chat that is still on screen. This worker can, because the tab
 * registry here is the authority on which tab that chat is in, so the app hands out the
 * conversation id and nothing else and this decides whether there is a tab to reload.
 *
 * A match reloads, and never more than one tab of a chat exists afterwards: several copies are
 * resolved to the one this registry binds, not left alone. None opens the exact conversation.
 * The scan
 * happens immediately before the action; the content-script registry alone is too stale to
 * prevent duplicates. Only a browser action that actually happened is reported, because only
 * that is worth placing behind the app's per-chat cooldown.
 */
let backgroundWindowFlight = null;
let backgroundWindowBounds = { width: 800, height: 600 };
/**
 * Where background tabs go (#128): the app's own minimized window, or a collapsed tab group in the
 * user's last-focused window. The app publishes it in `/status`; it is kept in local storage so a
 * wake that arrives before this worker's first status pass already places tabs the chosen way.
 * Anything but 'group', including an app that does not send it, means the window.
 */
let backgroundPlacement = 'window';
// Isolated staging foreground mode is opt-in through the app's Background chats
// switch. A worker must never focus a Chrome window in ordinary background mode.
let stagingForegroundGeminiWorkers = false;
let geminiMainGrant = null;
let geminiOwnedWindowId = null;
let geminiOwnedTabIds = [];
function mainGeminiGrantPresent() {
  return !!geminiMainGrant && !disconnected && !!token && geminiMainGrant.port === port &&
    geminiMainGrant.browserId === browserId && PORTS.includes(port) && port !== 48765;
}

/** True when this Chrome profile is dedicated to Gemini (live session grant or cold-boot latch). */
function isDedicatedGeminiCompanion() {
  return !(PORTS.length === 1 && PORTS[0] === 48765) && (mainGeminiGrantPresent() || dedicatedGeminiProfile === true);
}

async function verifyMainGeminiProfile(challenge, current) {
  if (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge) || !current())
    return { ok: false, error: 'invalid_profile_challenge' };
  // A random, single-purpose marker, not the session proof. Chrome writes it
  // into this extension's local (non-synced) store for this exact profile.
  await chrome.storage.local.set({ cosGeminiProfileChallenge: challenge });
  if (!current()) return { ok: false, error: 'stale_profile_challenge' };
  return call('/gemini/enroll/verify-profile', { method: 'POST', body: JSON.stringify({ challenge }), isCurrent: current });
}

let geminiRenewalFlight = null;
async function restoreMainGeminiGrant(forceDiscover = false) {
  if (typeof load === 'function') await load();
  if (typeof workerStampReady !== 'undefined') await workerStampReady;
  if (mainGeminiGrantPresent() || !token || disconnected || globalThis.__cosBrowserWorker) return;
  if (geminiRenewalFlight) return geminiRenewalFlight;
  const force = forceDiscover === true || Boolean(typeof workerStampValue === 'string' && workerStampValue &&
    typeof portCheckedWithBuild === 'boolean' && !portCheckedWithBuild);
  geminiRenewalFlight = (async () => {
    await (force ? discover(true) : discover());
    if (!geminiProfileRenewalAvailable || mainGeminiGrantPresent() || !token || disconnected) return;
    const epoch = connectionEpoch, approvedPort = port, owner = browserId;
    const current = () => epoch === connectionEpoch && port === approvedPort && browserId === owner && !!token && !disconnected &&
      !mainGeminiGrantPresent();
    const begin = await call('/gemini/enroll/renew', { method: 'POST', body: '{}', isCurrent: current });
    if (!begin.ok || !current()) return;
    const result = await verifyMainGeminiProfile(begin.data?.challenge, current);
    // The browser is bound to the specific native-approved tier. A reopened Ultra
    // profile must never silently renew as Pro, or receive a Pro worker placement.
    if (!result.ok || !['pro', 'ultra', 'education'].includes(begin.data?.tier) ||
        result.data?.tier !== begin.data.tier || !/^[a-f0-9]{64}$/.test(result.data.proof || '') || !current()) return;
    const grant = { proof: result.data.proof, tier: result.data.tier, browserId: owner, port: approvedPort,
      ...(typeof result.data.slotId === 'string' ? { slotId: result.data.slotId } : {}) };
    await chrome.storage.session.set({ geminiMainGrant: grant });
    if (current()) {
      geminiMainGrant = grant;
      if (typeof connectWakeSocket === 'function') {
        try { connectWakeSocket(); } catch { /* The alarm retries, without changing enrollment. */ }
      }
    }
  })().finally(() => { geminiRenewalFlight = null; });
  return geminiRenewalFlight;
}
/**
 * One owner for "this tab may live in the dedicated Gemini window": an unpinned,
 * regular Gemini /app page. A tab still navigating inside gemini.google.com
 * (pendingUrl on that host, from a blank/new or Gemini page) stays clean; any
 * foreign destination does not.
 */
function isCleanGeminiWindowTab(tab) {
  if (!tab || !Number.isInteger(tab.id) || tab.id < 0 || tab.pinned || tab.incognito) return false;
  const geminiUsageUrl = rawUrl => /^https:\/\/gemini\.google\.com\/usage(?:\/|$|[?#])/i.test(String(rawUrl || ''));
  const geminiAppUrl = rawUrl => (typeof isGeminiUrl === 'function'
    ? isGeminiUrl(rawUrl || '')
    : /^https:\/\/gemini\.google\.com(?:\/|$)/i.test(String(rawUrl || ''))) || geminiUsageUrl(rawUrl);
  const geminiPendingUrl = rawUrl => geminiAppUrl(rawUrl) ||
    /^https:\/\/gemini\.google\.com(?:\/(?:app(?:\/[0-9a-f]{16})?\/?|usage(?:\/.*)?)?(?:[?#].*)?)?$/i.test(String(rawUrl || ''));
  if (tab.pendingUrl) {
    return geminiPendingUrl(tab.pendingUrl) && (!tab.url || tab.url === 'about:blank' || geminiPendingUrl(tab.url));
  }
  return geminiAppUrl(tab.url);
}
async function verifiedGeminiOwnedWindow() {
  if (!mainGeminiGrantPresent() || !Number.isInteger(geminiOwnedWindowId)) return null;
  const id = geminiOwnedWindowId, grant = geminiMainGrant;
  const window = await chrome.windows.get(id, { populate: true }).catch(() => null);
  if (!window || window.id !== id || geminiOwnedWindowId !== id || grant !== geminiMainGrant ||
      !mainGeminiGrantPresent() || window.incognito || window.type !== 'normal' || !Array.isArray(window.tabs) ||
      !window.tabs.length || window.tabs.some(tab =>
        !geminiOwnedTabIds.includes(tab.id) || !isCleanGeminiWindowTab(tab))) return null;
  return window;
}
/** Keeps the owned window's tab custody in step with Chrome's own tab events. */
let geminiOwnedTabSync = Promise.resolve();
function syncGeminiOwnedTab(tabId, windowId, present, isWindowClosing = false) {
  geminiOwnedTabSync = geminiOwnedTabSync.then(async () => {
    const owner = geminiOwnedWindowId;
    if (!Number.isInteger(tabId) || !Number.isInteger(owner) || (present && windowId !== owner)) return;
    if (!present && isWindowClosing && windowId === owner) {
      try { await chrome.storage.session.remove?.(['geminiOwnedWindowId', 'geminiOwnedTabIds']); } catch { return; }
      if (geminiOwnedWindowId === owner) {
        geminiOwnedWindowId = null;
        geminiOwnedTabIds = [];
      }
      return;
    }
    if (present === geminiOwnedTabIds.includes(tabId)) return;
    const next = present ? [...geminiOwnedTabIds, tabId].slice(-200) : geminiOwnedTabIds.filter(id => id !== tabId);
    try { await chrome.storage.session.set({ geminiOwnedTabIds: next }); } catch { return; }
    if (geminiOwnedWindowId === owner) geminiOwnedTabIds = next;
  }).catch(() => undefined);
  return geminiOwnedTabSync;
}
globalThis.chrome?.tabs?.onActivated?.addListener?.(() => {
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
});
globalThis.chrome?.tabs?.onAttached?.addListener?.(() => {
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
});
globalThis.chrome?.tabs?.onDetached?.addListener?.(() => {
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
});
globalThis.chrome?.tabs?.onMoved?.addListener?.(() => {
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
});
globalThis.chrome?.tabs?.onReplaced?.addListener?.(() => {
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
});
globalThis.chrome?.tabGroups?.onUpdated?.addListener?.(() => {
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
});
globalThis.chrome?.tabs?.onCreated?.addListener?.(tab => {
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
  if (tab && Number.isInteger(tab.id) && Number.isInteger(geminiOwnedWindowId) &&
      tab.windowId === geminiOwnedWindowId && isCleanGeminiWindowTab(tab)) {
    void syncGeminiOwnedTab(tab.id, tab.windowId, true);
  }
});
globalThis.chrome?.tabs?.onRemoved?.addListener?.((tabId, removeInfo) => {
  if (Number.isInteger(tabId) && (geminiOwnedTabIds.includes(tabId) ||
      (Number.isInteger(geminiOwnedWindowId) && removeInfo?.windowId === geminiOwnedWindowId))) {
    void syncGeminiOwnedTab(tabId, removeInfo?.windowId ?? geminiOwnedWindowId, false, removeInfo?.isWindowClosing === true);
  }
});

function geminiWindowReady(window) {
  return Boolean(window && window.incognito !== true &&
    (!window.type || window.type === 'normal') &&
    ['normal', 'maximized'].includes(window.state));
}
/** Trusted popup inspection only. Never reads or returns grant proof or tab IDs. */
async function mainGeminiReadinessStatus() {
  await workerStampReady;
  if (!mainGeminiGrantPresent() && typeof geminiRenewalFlight !== 'undefined' && geminiRenewalFlight) {
    await geminiRenewalFlight.catch(() => undefined);
  }
  const runningBuild = workerStampValue || null;
  const localGrant = mainGeminiGrantPresent();
  if (!localGrant) return { ok: true, localGrant: false, serverProof: 'not-checked',
    window: 'not-checked', runningBuild, shippedBuild: null, ready: false };
  // Observe Chrome's real alarm registry and socket, not the service worker's
  // optimistic retryAlarmScheduled flag. This does not create or clear alarms.
  let alarm = 'unknown';
  if (typeof chrome.alarms?.get === 'function') {
    try { alarm = await chrome.alarms.get(RETRY_ALARM) ? 'armed' : 'missing'; }
    catch { alarm = 'unknown'; }
  }
  const wake = typeof wakeSocket !== 'undefined' && wakeSocket
    ? wakeSocket.readyState === WebSocket.OPEN ? 'connected' :
      wakeSocket.readyState === WebSocket.CONNECTING ? 'connecting' : 'closed'
    : 'closed';
  const reply = await call('/gemini/placement/readiness', {
    method: 'POST', body: '{}', timeoutMs: 5_000
  });
  const serverProof = !reply.ok ? 'unreachable' :
    reply.data?.accepted === true && reply.data?.tier === geminiMainGrant?.tier ? 'accepted' : 'rejected';
  const shippedBuild = serverProof === 'accepted' && typeof reply.data?.shippedBuild === 'string' &&
    /^[0-9a-f]{12}$/.test(reply.data.shippedBuild) ? reply.data.shippedBuild : null;
  let windowState = 'missing';
  let windowRawState = null;
  if (Number.isInteger(geminiOwnedWindowId)) {
    const owned = await verifiedGeminiOwnedWindow();
    windowRawState = typeof owned?.state === 'string' ? owned.state : null;
    windowState = !owned ? 'changed' : geminiWindowReady(owned) ? 'focused' : 'not-focused';
  }
  const paused = serverProof === 'accepted' && reply.data?.paused === true;
  const lastVerifiedPollAgeSeconds = Number.isFinite(reply.data?.lastVerifiedPollAgeSeconds)
    ? reply.data.lastVerifiedPollAgeSeconds : null;
  const lastVerifiedPollOutcome = ['eligible', 'not-chosen', 'stale-build', 'window-not-ready', 'paused'].includes(reply.data?.lastVerifiedPollOutcome)
    ? reply.data.lastVerifiedPollOutcome : null;
  const recentEligiblePoll = lastVerifiedPollOutcome === 'eligible' && lastVerifiedPollAgeSeconds !== null &&
    lastVerifiedPollAgeSeconds >= 0 && lastVerifiedPollAgeSeconds <= RETRY_PERIOD_MIN * 60 * 2;
  return { ok: true, localGrant: true, serverProof, paused, window: windowState, windowRawState, alarm, wake, runningBuild, shippedBuild,
    lastVerifiedPollAgeSeconds, lastVerifiedPollOutcome,
    lastOfferAgeSeconds: Number.isFinite(reply.data?.lastOfferAgeSeconds) ? reply.data.lastOfferAgeSeconds : null,
    lastPollWhileOfferedAgeSeconds: Number.isFinite(reply.data?.lastPollWhileOfferedAgeSeconds)
      ? reply.data.lastPollWhileOfferedAgeSeconds : null,
    lastHandoutAgeSeconds: Number.isFinite(reply.data?.lastHandoutAgeSeconds)
      ? reply.data.lastHandoutAgeSeconds : null,
    ready: serverProof === 'accepted' && !paused && windowState === 'focused' && recentEligiblePoll &&
      (!shippedBuild || runningBuild === shippedBuild) };
}
/**
 * Explicit popup action BEFORE the main worker is assigned. Create or restore
 * the enrolled profile's own Gemini window without taking OS focus. Unlike a
 * worker placement, this opens NO command, sends NO model prompt and has no
 * fallback into an arbitrary user window.
 */
async function prepareMainGeminiWindow(popupWindowId = null) {
  if (!mainGeminiGrantPresent() && typeof restoreMainGeminiGrant === 'function') {
    await restoreMainGeminiGrant(true).catch(() => undefined);
  }
  if (!mainGeminiGrantPresent()) return { ok: false, error: 'gemini_main_browser_not_enrolled' };
  const restoreUnminimized = async targetId => {
    if (typeof chrome.windows?.update !== 'function') return;
    await chrome.windows.update(targetId, { state: 'normal', focused: false }).catch(() => null);
    if (typeof chrome.windows?.get === 'function') {
      const check = await chrome.windows.get(targetId).catch(() => null);
      if (check && typeof check.state === 'string' && !['normal', 'maximized'].includes(check.state)) {
        await chrome.windows.update(targetId, { state: 'normal' }).catch(() => null);
      }
    }
  };
  if (Number.isInteger(geminiOwnedWindowId)) {
    const owned = await verifiedGeminiOwnedWindow();
    if (owned) {
      if (typeof owned.state === 'string' && !['normal', 'maximized'].includes(owned.state)) {
        await restoreUnminimized(owned.id);
      }
      if (typeof collectWakePlacement === 'function') await collectWakePlacement().catch(() => undefined);
      return { ok: true, alreadyOpen: true };
    }
    // A previously registered, app-owned window can disappear when its last
    // pre-Send worker tab is closed. Recover ONLY from Chrome's affirmative
    // evidence that the exact window no longer exists. A still-existing but
    // changed/foreign/pinned/profile-switched window must NEVER be adopted or
    // silently replaced. This path is popup-only, not worker placement.
    const oldId = geminiOwnedWindowId;
    const oldWindow = await chrome.windows.get(oldId, { populate: true }).catch(() => null);
    if (oldWindow) {
      const checkPureUrl = rawUrl => typeof isGeminiUrl === 'function'
        ? isGeminiUrl(rawUrl || '')
        : /^https:\/\/gemini\.google\.com(?:\/|$)/i.test(String(rawUrl || ''));
      const cleanTab = typeof isCleanGeminiWindowTab === 'function' ? isCleanGeminiWindowTab : tab => {
        if (!tab || !Number.isInteger(tab.id) || tab.id < 0 || tab.pinned || tab.incognito) return false;
        const pendingOk = rawUrl => checkPureUrl(rawUrl) ||
          /^https:\/\/gemini\.google\.com(?:\/(?:app(?:\/[0-9a-f]{16})?\/?)?(?:[?#].*)?)?$/i.test(String(rawUrl || ''));
        return tab.pendingUrl ? pendingOk(tab.pendingUrl) && (!tab.url || tab.url === 'about:blank' || pendingOk(tab.url)) : checkPureUrl(tab.url);
      };
      if (!oldWindow.incognito && oldWindow.type === 'normal' &&
          Array.isArray(oldWindow.tabs) && oldWindow.tabs.length > 0 &&
          oldWindow.tabs.every(cleanTab)) {
        const refreshedTabIds = oldWindow.tabs.map(tab => tab.id).slice(-200);
        try {
          await chrome.storage.session.set({ geminiOwnedWindowId: oldId, geminiOwnedTabIds: refreshedTabIds });
        } catch {
          return { ok: false, error: 'gemini_owned_window_not_persisted' };
        }
        if (geminiOwnedWindowId !== oldId) return { ok: false, error: 'gemini_owned_window_race' };
        geminiOwnedTabIds = refreshedTabIds;
        if (typeof oldWindow.state === 'string' && !['normal', 'maximized'].includes(oldWindow.state)) {
          await restoreUnminimized(oldId);
        }
        if (typeof collectWakePlacement === 'function') await collectWakePlacement().catch(() => undefined);
        return { ok: true, alreadyOpen: true };
      }
      return { ok: false, error: 'gemini_owned_window_changed' };
    }
    // Failure to query one window is not proof that it was closed. Independently
    // enumerate ALL Chrome windows; any API error or still-present id refuses
    // cleanup, even when its type/tabs are no longer safe for Gemini.
    const allWindows = await chrome.windows.getAll({ populate: false }).catch(() => null);
    if (!Array.isArray(allWindows))
      return { ok: false, error: 'gemini_owned_window_absence_unverified' };
    if (allWindows.some(window => window?.id === oldId))
      return { ok: false, error: 'gemini_owned_window_changed' };
    if (geminiOwnedWindowId !== oldId) return { ok: false, error: 'gemini_owned_window_race' };
    try {
      await chrome.storage.session.remove(['geminiOwnedWindowId', 'geminiOwnedTabIds']);
    } catch {
      return { ok: false, error: 'gemini_owned_window_cleanup_not_persisted' };
    }
    if (geminiOwnedWindowId !== oldId) return { ok: false, error: 'gemini_owned_window_race' };
    geminiOwnedWindowId = null;
    geminiOwnedTabIds = [];
  }
  const pureGeminiUrl = rawUrl => typeof isGeminiUrl === 'function'
    ? isGeminiUrl(rawUrl || '')
    : /^https:\/\/gemini\.google\.com(?:\/|$)/i.test(String(rawUrl || ''));
  const cleanCandidateTab = typeof isCleanGeminiWindowTab === 'function' ? isCleanGeminiWindowTab : tab => {
    if (!tab || !Number.isInteger(tab.id) || tab.id < 0 || tab.pinned || tab.incognito) return false;
    const pendingOk = rawUrl => pureGeminiUrl(rawUrl) ||
      /^https:\/\/gemini\.google\.com(?:\/(?:app(?:\/[0-9a-f]{16})?\/?)?(?:[?#].*)?)?$/i.test(String(rawUrl || ''));
    return tab.pendingUrl ? pendingOk(tab.pendingUrl) && (!tab.url || tab.url === 'about:blank' || pendingOk(tab.url)) : pureGeminiUrl(tab.url);
  };
  if (Number.isInteger(popupWindowId) && typeof chrome.windows?.get === 'function') {
    const candidate = await chrome.windows.get(popupWindowId, { populate: true }).catch(() => null);
    if (candidate && candidate.id === popupWindowId && !candidate.incognito && candidate.type === 'normal' &&
        Array.isArray(candidate.tabs) && candidate.tabs.length > 0 &&
        candidate.tabs.every(cleanCandidateTab)) {
      const adoptedTabIds = candidate.tabs.map(tab => tab.id).slice(-200);
      try {
        await chrome.storage.session.set({
          geminiOwnedWindowId: candidate.id, geminiOwnedTabIds: adoptedTabIds
        });
      } catch {
        return { ok: false, error: 'gemini_owned_window_not_persisted' };
      }
      geminiOwnedWindowId = candidate.id;
      geminiOwnedTabIds = adoptedTabIds;
      if (typeof candidate.state === 'string' && !['normal', 'maximized'].includes(candidate.state)) {
        await restoreUnminimized(candidate.id);
      }
      if (typeof collectWakePlacement === 'function') await collectWakePlacement().catch(() => undefined);
      return { ok: true, alreadyOpen: true, adopted: true };
    }
  }
  const window = await chrome.windows.create({
    type: 'normal', state: 'normal', focused: false, url: 'https://gemini.google.com/app'
  }).catch(() => null);
  if (!window || window.incognito || !Number.isInteger(window.id) ||
      !Array.isArray(window.tabs) || window.tabs.length !== 1 ||
      !Number.isInteger(window.tabs[0].id))
    return { ok: false, error: 'gemini_owned_window_create_failed' };
  const tabId = window.tabs[0].id;
  try {
    await chrome.storage.session.set({
      geminiOwnedWindowId: window.id, geminiOwnedTabIds: [tabId]
    });
  } catch {
    // This window was just created by this exact action; if its ownership
    // cannot be persisted, close only that new window rather than leaving an
    // unregistered Gemini tab that later code could mistake for app-owned.
    await chrome.windows.remove(window.id).catch(() => undefined);
    return { ok: false, error: 'gemini_owned_window_not_persisted' };
  }
  geminiOwnedWindowId = window.id;
  geminiOwnedTabIds = [tabId];
  if (typeof window.state === 'string' && !['normal', 'maximized'].includes(window.state)) {
    await restoreUnminimized(window.id);
  }
  if (typeof chrome.tabs?.get === 'function' && (window.tabs[0].pendingUrl || !pureGeminiUrl(window.tabs[0].url))) {
    const settleBy = Date.now() + 4000;
    let currentTab = window.tabs[0];
    while (geminiOwnedWindowId === window.id && currentTab &&
           (currentTab.pendingUrl || !pureGeminiUrl(currentTab.url)) && Date.now() < settleBy) {
      await new Promise(resolve => setTimeout(resolve, 100));
      currentTab = await chrome.tabs.get(tabId).catch(() => null);
    }
  }
  if (typeof collectWakePlacement === 'function') await collectWakePlacement().catch(() => undefined);
  return { ok: true, alreadyOpen: false };
}
async function autoAdoptCleanMainGeminiWindow() {
  if (!mainGeminiGrantPresent() || typeof chrome.windows?.getAll !== 'function' ||
      typeof chrome.storage?.session?.set !== 'function') return null;
  const grant = geminiMainGrant;
  const active = autoAdoptCleanMainGeminiWindow._flight;
  if (active && active.grant === grant) return active.promise;
  const run = (async () => {
    const cleanTab = typeof isCleanGeminiWindowTab === 'function' ? isCleanGeminiWindowTab : tab => {
      if (!tab || !Number.isInteger(tab.id) || tab.id < 0 || tab.pinned || tab.incognito) return false;
      const pureGeminiUrl = rawUrl => typeof isGeminiUrl === 'function'
        ? isGeminiUrl(rawUrl || '')
        : /^https:\/\/gemini\.google\.com(?:\/|$)/i.test(String(rawUrl || ''));
      const pendingOk = rawUrl => pureGeminiUrl(rawUrl) ||
        /^https:\/\/gemini\.google\.com(?:\/(?:app(?:\/[0-9a-f]{16})?\/?)?(?:[?#].*)?)?$/i.test(String(rawUrl || ''));
      return tab.pendingUrl ? pendingOk(tab.pendingUrl) && (!tab.url || tab.url === 'about:blank' || pendingOk(tab.url)) : pureGeminiUrl(tab.url);
    };
    const initialOwnedId = Number.isInteger(geminiOwnedWindowId) ? geminiOwnedWindowId : null;
    const beforeTabIds = new Set(Array.isArray(geminiOwnedTabIds) ? geminiOwnedTabIds : []);
    const allWindows = await chrome.windows.getAll({ populate: true }).catch(() => null);
    if (!Array.isArray(allWindows) || grant !== geminiMainGrant || !mainGeminiGrantPresent()) return null;
    const currentOwnedId = Number.isInteger(geminiOwnedWindowId) ? geminiOwnedWindowId : null;
    if (currentOwnedId !== initialOwnedId) {
      // Another authority (e.g. prepareMainGeminiWindow or window close) updated ownership mid-scan.
      return currentOwnedId !== null ? verifiedGeminiOwnedWindow() : null;
    }
    if (initialOwnedId !== null) {
      const oldId = initialOwnedId;
      const currentOwned = allWindows.find(win => win?.id === oldId);
      if (currentOwned) {
        if (currentOwned.incognito || currentOwned.type !== 'normal' ||
            !Array.isArray(currentOwned.tabs) || !currentOwned.tabs.length ||
            !currentOwned.tabs.every(cleanTab)) return null;
        if (typeof geminiOwnedTabSync !== 'undefined' && geminiOwnedTabSync && typeof geminiOwnedTabSync.then === 'function') {
          await geminiOwnedTabSync.catch(() => undefined);
        }
        if (grant !== geminiMainGrant || geminiOwnedWindowId !== oldId) return null;
        const snapshotIds = currentOwned.tabs.map(tab => tab.id);
        const mergeConcurrent = base => {
          const added = Array.isArray(geminiOwnedTabIds)
            ? geminiOwnedTabIds.filter(id => Number.isInteger(id) && !beforeTabIds.has(id) && !base.includes(id))
            : [];
          return [...base, ...added].slice(-200);
        };
        let refreshedTabIds = mergeConcurrent(snapshotIds);
        try {
          await chrome.storage.session.set({ geminiOwnedWindowId: oldId, geminiOwnedTabIds: refreshedTabIds });
        } catch { return null; }
        if (grant !== geminiMainGrant || geminiOwnedWindowId !== oldId) return null;
        const postWriteIds = mergeConcurrent(refreshedTabIds);
        if (postWriteIds.length !== refreshedTabIds.length || postWriteIds.some((id, index) => id !== refreshedTabIds[index])) {
          try {
            await chrome.storage.session.set({ geminiOwnedWindowId: oldId, geminiOwnedTabIds: postWriteIds });
          } catch { return null; }
          if (grant !== geminiMainGrant || geminiOwnedWindowId !== oldId) return null;
          refreshedTabIds = postWriteIds;
        }
        geminiOwnedTabIds = refreshedTabIds;
        return verifiedGeminiOwnedWindow();
      }
      if (typeof chrome.storage?.session?.remove !== 'function') return null;
      if (grant !== geminiMainGrant || geminiOwnedWindowId !== oldId) return null;
      try {
        await chrome.storage.session.remove(['geminiOwnedWindowId', 'geminiOwnedTabIds']);
      } catch { return null; }
      if (grant !== geminiMainGrant || geminiOwnedWindowId !== oldId) return null;
      geminiOwnedWindowId = null;
      geminiOwnedTabIds = [];
    }
    const candidates = allWindows.filter(win => win && Number.isInteger(win.id) && !win.incognito &&
      win.type === 'normal' && ['normal', 'maximized'].includes(win.state) &&
      Array.isArray(win.tabs) && win.tabs.length > 0 && win.tabs.every(cleanTab));
    if (candidates.length !== 1) return null;
    const chosen = candidates[0];
    const adoptedTabIds = chosen.tabs.map(tab => tab.id).slice(-200);
    if (grant !== geminiMainGrant || geminiOwnedWindowId !== null) {
      return grant === geminiMainGrant && geminiOwnedWindowId === chosen.id ? verifiedGeminiOwnedWindow() : null;
    }
    try {
      await chrome.storage.session.set({ geminiOwnedWindowId: chosen.id, geminiOwnedTabIds: adoptedTabIds });
    } catch { return null; }
    if (grant !== geminiMainGrant) return null;
    if (geminiOwnedWindowId !== null) {
      return geminiOwnedWindowId === chosen.id ? verifiedGeminiOwnedWindow() : null;
    }
    geminiOwnedWindowId = chosen.id;
    geminiOwnedTabIds = adoptedTabIds;
    return verifiedGeminiOwnedWindow();
  })();
  const entry = { grant, promise: run };
  autoAdoptCleanMainGeminiWindow._flight = entry;
  run.finally(() => {
    if (autoAdoptCleanMainGeminiWindow._flight === entry) autoAdoptCleanMainGeminiWindow._flight = null;
  }).catch(() => undefined);
  return run;
}
let mainGeminiPlacement = Promise.resolve();
let geminiPrepareWindowFlight = null;
function serializeMainGeminiPlacement(place) {
  const next = mainGeminiPlacement.then(place);
  mainGeminiPlacement = next.catch(() => false);
  return next;
}

async function placeMainGeminiWorker(raw, id, revivalUrl = null, reserveOpening = null) {
  // Create and use only a dedicated app-owned Gemini window in the exact
  // enrolled extension profile, never the user's last-focused window.
  if (!mainGeminiGrantPresent() || raw.background === true || raw.active !== true || !id) return false;
  if (raw.targetSlotId && geminiMainGrant.slotId && geminiMainGrant.slotId !== raw.targetSlotId) return false;
  const model = commandModelSlug(raw.model);
  const effort = commandReasoningEffort(raw.reasoningEffort);
  // MAIN's reviewed model registry has already admitted the immutable worker/resume
  // identity. Recheck the tier encoded by the same identity before touching
  // an app-owned native tab: no Pro-to-Ultra or arbitrary-model fallback.
  const nativeTier = model === 'carbon' || /^ultra-(?:g[1-9][0-9]?|ng)-[a-z][a-z0-9-]{0,47}$/i.test(model || '') ||
    /^ultra:[A-Za-z0-9._:-]{1,64}$/i.test(model || '') ? 'ultra' :
    ['neon', 'argon', 'hydrogen'].includes(model) ||
      /^pro-(?:g[1-9][0-9]?|ng)-[a-z][a-z0-9-]{0,47}$/i.test(model || '') ||
      /^pro:[A-Za-z0-9._:-]{1,64}$/i.test(model || '') ? 'pro' :
      /^education-(?:g[1-9][0-9]?|ng)-[a-z][a-z0-9-]{0,47}$/i.test(model || '') ? 'education' : null;
  const isResume = raw.resume === true;
  // Match the broker's exact model/effort admission for a fresh worker too.
  // Main already checks the selected catalog/slot; the native picker must
  // still prove that same choice before redeeming or sending the task.
  const validEffort = ['low', 'medium', 'high'].includes(effort);
  // Reconciliation of a revival already proved the exact broker worker and tier.
  if (!revivalUrl && (!nativeTier || !validEffort || geminiMainGrant.tier !== nativeTier)) return false;
  const grant = geminiMainGrant;
  const marker = `clf=${encodeURIComponent(id)}`;
  const url = revivalUrl ?? `https://gemini.google.com/app?${marker}&model=${encodeURIComponent(model)}&reasoning_effort=${encodeURIComponent(effort)}#${marker}`;
  // Re-read Chrome after broker handout. A window that lost focus while the
  // poll was in flight cannot create a worker tab. Never take OS focus here.
  let owned = await verifiedGeminiOwnedWindow();
  if (!owned && isResume && typeof autoAdoptCleanMainGeminiWindow === 'function') {
    owned = await autoAdoptCleanMainGeminiWindow().catch(() => null);
  }
  if (!geminiWindowReady(owned) || grant !== geminiMainGrant) return false;
  if (reserveOpening) {
    if (!(await reserveOpening(owned))) return false;
    // The proof-bearing claim can take a network round trip. Re-check native
    // custody/readiness after it, rather than trusting the pre-claim snapshot.
    const confirmed = await verifiedGeminiOwnedWindow();
    if (!geminiWindowReady(confirmed) || confirmed.id !== owned.id) return false;
    owned = confirmed;
  }
  if (grant !== geminiMainGrant || geminiOwnedWindowId !== owned.id) return false;
  const created = await chrome.tabs.create({
    windowId: owned.id, url, active: true
  }).catch(() => null);
  if (!created) return false;
  // The tab may exist even if Chrome returns an incomplete/mismatched result.
  // Never treat that result as ownership, and only remove the exact tab created
  // by this call; never touch a pre-existing or unrelated tab.
  if (!Number.isInteger(created.id) || created.windowId !== owned.id ||
      grant !== geminiMainGrant || geminiOwnedWindowId !== owned.id) {
    if (Number.isInteger(created.id) && created.id !== owned.tabs?.find(tab => tab.id === created.id)?.id)
      await chrome.tabs.remove(created.id).catch(() => undefined);
    return false;
  }
  const nextOwnedTabIds = (geminiOwnedTabIds.includes(created.id) ? [...geminiOwnedTabIds] : [...geminiOwnedTabIds, created.id]).slice(-200);
  try {
    // Commit custody before publishing it in memory or allowing the new page
    // to proceed. A rejected session write previously left an unregistered
    // Chrome tab behind, poisoning the strict owned-window verifier.
    await chrome.storage.session.set({ geminiOwnedTabIds: nextOwnedTabIds });
  } catch {
    await chrome.tabs.remove(created.id).catch(() => undefined);
    return false;
  }
  geminiOwnedTabIds = nextOwnedTabIds;
  await protectCreatedTab(created, id);
  return true;
}
function setBackgroundPlacement(value) {
  const next = value === 'group' ? 'group' : 'window';
  const changed = next !== backgroundPlacement;
  backgroundPlacement = next;
  return changed;
}
async function rememberBackgroundPlacement(value) {
  if (!setBackgroundPlacement(value)) return;
  try { await chrome.storage.local.set({ backgroundPlacement }); } catch { /* Kept in memory for this worker. */ }
}
/** Group mode needs the setting and the browser's tab-group API; anything else uses the window. */
function groupsAvailable() {
  return backgroundPlacement === 'group' && typeof chrome.tabs?.group === 'function' &&
    typeof chrome.tabGroups?.get === 'function' && typeof chrome.tabGroups?.update === 'function' &&
    typeof chrome.tabGroups?.query === 'function' && typeof chrome.windows?.getLastFocused === 'function' &&
    typeof chrome.windows?.getAll === 'function';
}
/** One serialized owner for window adoption, consolidation and new tab placement. */
function inBackgroundWindow(work) {
  const flight = (backgroundWindowFlight || Promise.resolve()).catch(() => undefined).then(work);
  backgroundWindowFlight = flight;
  return flight.finally(() => { if (backgroundWindowFlight === flight) backgroundWindowFlight = null; });
}
/**
 * The app's Background chats window. Session storage loses it whenever the extension reloads,
 * which every self-update does, so it is mirrored to local storage. Window ids are only valid
 * for one browser session: onStartup drops the mirror, and the mirror is adopted only while
 * that window still holds nothing but supported provider tabs, never a personal browser window.
 */
const BACKGROUND_WINDOW_MIRROR = 'chatBackgroundWindowMirror';
async function rememberBackgroundWindow(id) {
  await chrome.storage.session.set({ chatBackgroundWindow: id });
  await chrome.storage.local.set({ [BACKGROUND_WINDOW_MIRROR]: id });
  if (typeof ghostBrowserModeActive !== 'undefined' && ghostBrowserModeActive && typeof maintain === 'function')
    void Promise.resolve().then(() => maintain(true)).catch(() => undefined);
}
async function forgetBackgroundWindow() {
  await chrome.storage.session.remove('chatBackgroundWindow');
  await chrome.storage.local.remove(BACKGROUND_WINDOW_MIRROR);
}
async function storedBackgroundWindow() {
  const { chatBackgroundWindow: current } = await chrome.storage.session.get('chatBackgroundWindow');
  const mirrored = Number.isInteger(current) ? null : (await chrome.storage.local.get(BACKGROUND_WINDOW_MIRROR))[BACKGROUND_WINDOW_MIRROR];
  const id = Number.isInteger(current) ? current : mirrored;
  if (!Number.isInteger(id)) return null;
  try {
    const window = await chrome.windows.get(id, { populate: !Number.isInteger(current) });
    if (!Number.isInteger(current)) {
      const tabs = Array.isArray(window?.tabs) ? window.tabs : [];
      // A staging Gemini worker can be the only tab in this background window
      // after a service worker reload. Accept that provider only on the exact
      // isolated staging port, never arbitrary pages or incognito windows.
      const stageGemini = PORTS.length === 1 && PORTS[0] === 48765;
      if (window?.type !== 'normal' || window.incognito === true || !tabs.length ||
          tabs.some(tab => !isChatGptUrl(tab.pendingUrl || tab.url || '') &&
            !(stageGemini && isGeminiUrl(tab.pendingUrl || tab.url || '')))) {
        await chrome.storage.local.remove(BACKGROUND_WINDOW_MIRROR);
        return null;
      }
      await chrome.storage.session.set({ chatBackgroundWindow: id });
    }
    return window;
  }
  catch { await forgetBackgroundWindow(); return null; }
}
/**
 * The app's tab group in tab-group mode (#128). Like the window, its id is kept in session storage
 * and mirrored to local storage, because every self-update reloads this worker. A mirrored id is
 * only trusted while the group still carries the app's title: group ids are per browser session,
 * onStartup drops the mirror, and a group the user renamed is theirs now.
 */
const BACKGROUND_GROUP_TITLE = 'GemForge';
const BACKGROUND_GROUP_MIRROR = 'chatBackgroundGroupMirror';
async function rememberBackgroundGroup(id) {
  await chrome.storage.session.set({ chatBackgroundGroup: id });
  await chrome.storage.local.set({ [BACKGROUND_GROUP_MIRROR]: id });
}
async function forgetBackgroundGroup() {
  await chrome.storage.session.remove('chatBackgroundGroup');
  await chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR);
}
async function storedBackgroundGroup() {
  const { chatBackgroundGroup: current } = await chrome.storage.session.get('chatBackgroundGroup');
  const id = Number.isInteger(current) ? current : (await chrome.storage.local.get(BACKGROUND_GROUP_MIRROR))[BACKGROUND_GROUP_MIRROR];
  if (!Number.isInteger(id)) return null;
  try {
    const group = await chrome.tabGroups.get(id);
    if (!Number.isInteger(group?.windowId)) throw new Error('group_without_window');
    if (!Number.isInteger(current)) {
      if (group.title !== BACKGROUND_GROUP_TITLE) { await chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR); return null; }
      await chrome.storage.session.set({ chatBackgroundGroup: id });
    }
    return group;
  } catch { await forgetBackgroundGroup(); return null; }
}
/**
 * Where a new group or a chat for the user goes: the user's last-focused normal window, never the app's own background
 * window and never an incognito one. Chrome can name the app's own window as last-focused
 * (measured on macOS), so the fallback is the eligible window whose tab was used most recently,
 * then the lowest id; with none, window mode.
 */
async function groupTargetWindow() {
  const excluded = (await storedBackgroundWindow())?.id;
  // A ghosted window is invisible: a chat for the person never lands there.
  const eligible = window => Number.isInteger(window?.id) && window.type === 'normal' && window.incognito !== true && window.id !== excluded &&
    !(typeof ghostedWindowIds !== 'undefined' && ghostedWindowIds.has(window.id));
  let fallbackLastId = null;
  try {
    const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (eligible(last)) {
      if (last.state !== 'minimized') return last.id;
      fallbackLastId = last.id;
    }
  } catch { /* No focused window yet; fall through to any eligible one. */ }
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const candidates = (Array.isArray(all) ? all : []).filter(eligible);
  const pool = candidates.filter(window => window.state !== 'minimized');
  if (!pool.length && Number.isInteger(fallbackLastId)) return fallbackLastId;
  const chosen = pool.length ? pool : candidates;
  if (!chosen.length) return null;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  const used = id => Math.max(0, ...(Array.isArray(tabs) ? tabs : [])
    .filter(tab => tab.windowId === id && Number.isFinite(tab.lastAccessed)).map(tab => tab.lastAccessed));
  const [first] = chosen.sort((a, b) => used(b.id) - used(a.id) || a.id - b.id);
  return first.id;
}
/**
 * A chat the user should see goes into their own window, never an incognito one (#1524): with the
 * extension allowed in incognito, Chrome put it in whichever window was last focused, and ChatGPT
 * is signed out there. Without a regular window it opens one.
 */
/** Hard choke-point preventing cross-provider tab/window creation inside an isolated Chrome profile. */
function assertTabCreationAllowedForProfile(url) {
  const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
  if (isStaging) return;
  if (isDedicatedGeminiCompanion() && !isProviderChatUrl(url, 'gemini')) {
    throw new Error('dedicated_gemini_profile_refused_chatgpt');
  }
  if (!isDedicatedGeminiCompanion() && isProviderChatUrl(url, 'gemini')) {
    throw new Error('ordinary_chatgpt_profile_refused_gemini');
  }
}

async function createUserWindowTab(url, active) {
  assertTabCreationAllowedForProfile(url);
  // Firefox for Android has no windows to choose from (and no incognito window beside them).
  if (typeof chrome.windows?.getLastFocused !== 'function' || typeof chrome.windows?.getAll !== 'function') {
    return chrome.tabs.create({ url, active });
  }
  const windowId = await groupTargetWindow();
  if (Number.isInteger(windowId)) return chrome.tabs.create({ url, windowId, active });
  const window = await chrome.windows.create({ url, type: 'normal', incognito: false, focused: active });
  if (!Number.isInteger(window?.id) || !window.tabs?.[0]) throw new Error('chat_window_not_ready');
  return window.tabs[0];
}
/**
 * One inactive tab in the app's group, creating the group collapsed the first time. Only a group
 * made here is collapsed: collapsing one that holds the window's active tab would switch the
 * user's tab. Null hands the tab to window mode before anything was created.
 */
async function createGroupedTab(url) {
  let group = await storedBackgroundGroup();
  const windowId = group ? group.windowId : await groupTargetWindow();
  if (!Number.isInteger(windowId)) return null;
  const members = group ? await chrome.tabs.query({ groupId: group.id }).catch(() => []) : [];
  const indexes = (Array.isArray(members) ? members : []).filter(tab => tab.windowId === windowId && Number.isInteger(tab.index)).map(tab => tab.index);
  const tab = await chrome.tabs.create({ url, windowId, active: false, ...(indexes.length ? { index: Math.max(...indexes) + 1 } : {}) });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (group) {
        await chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] });
        return { ...tab, windowId: group.windowId };
      }
      const created = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId ?? windowId } });
      await rememberBackgroundGroup(created);
      const titled = await chrome.tabGroups.update(created, { title: BACKGROUND_GROUP_TITLE, color: 'grey', collapsed: true });
      return { ...tab, windowId: titled?.windowId ?? tab.windowId ?? windowId };
    } catch {
      // The group vanished or moved under us. Start one fresh in the tab's window, once.
      await forgetBackgroundGroup().catch(() => undefined);
      group = null;
    }
  }
  return moveToBackgroundWindow(tab);
}
/** Last resort for a tab grouping could not place: the app's minimized window, never the user's strip. */
async function moveToBackgroundWindow(tab) {
  const existing = await storedBackgroundWindow();
  if (existing) {
    await chrome.tabs.move(tab.id, { windowId: existing.id, index: -1 });
    return { ...tab, windowId: existing.id };
  }
  const window = await chrome.windows.create({ tabId: tab.id, type: 'normal', ...backgroundWindowBounds, focused: false });
  if (!Number.isInteger(window?.id)) throw new Error('background_window_not_ready');
  await rememberBackgroundWindow(window.id);
  if (typeof ghostBrowserModeActive === 'undefined' || !ghostBrowserModeActive) await chrome.windows.update(window.id, { state: 'minimized', focused: false });
  return { ...tab, windowId: window.id };
}
/** Reconstruct ownership from the app's existing tab policy after extension reload or
 * OS browser startup. A cached window id alone never survives a browser restart. */
async function reconcileBackgroundWindow(policy) {
  const grouped = groupsAvailable();
  // Helper tabs (model catalog, successor chats) are background even with Background chats off,
  // so group mode re-finds its group either way. Window mode keeps today's gate.
  if (policy.background !== true && !grouped) return;
  const managed = new Set((Array.isArray(policy.managedConversations) ? policy.managedConversations : []).map(cleanConversationId).filter(Boolean));
  const inputIds = new Set((Array.isArray(policy.inputs) ? policy.inputs : []).map(input => input?.id).filter(id => typeof id === 'string'));
  const owns = tab => {
    // Gemini has its own authenticated, profile-bound window owner. A shared
    // managed-conversation list is not permission to move its tabs into the
    // generic ChatGPT background window/group (which can destroy the old window).
    if (!isChatGptUrl(tab.pendingUrl || tab.url || '')) return false;
    if (managed.has(conversationForTab(tab))) return true;
    try {
      const url = new URL(tab.pendingUrl || tab.url || '');
      if (url.origin !== 'https://chatgpt.com') return false;
      const hashParams = new URLSearchParams(url.hash.slice(1));
      const inputId = url.searchParams.get('cos-input') || hashParams.get('cos-input');
      const clfId = url.searchParams.get('clf') || hashParams.get('clf');
      // Catalog markers retain ownership across browser restart so the warm empty
      // document can be handed to the first authored input without another window.
      const catalogHelper = url.pathname === '/' && /^[a-f0-9-]{36}$/i.test(url.searchParams.get('cos-model-catalog') || '');
      const commandHelper = url.pathname === '/' && !conversationFromUrl(tab.pendingUrl || tab.url || '') &&
        /^[a-f0-9]{8,64}$/i.test(clfId || '');
      return (inputId && inputIds.has(inputId)) || catalogHelper || commandHelper;
    } catch { return false; }
  };
  // #128: group mode never moves tabs. Tabs the user dragged out stay out, and nothing is pulled
  // into or out of the user's own window; only the group itself is re-found.
  if (grouped) return inBackgroundWindow(() => adoptBackgroundGroup(owns));
  return inBackgroundWindow(async () => {
    let window = await storedBackgroundWindow();
    const tabs = await chrome.tabs.query({});
    const owned = tabs.filter(tab => Number.isInteger(tab.id) && Number.isInteger(tab.windowId) && !tab.pinned && owns(tab));
    if (!window) {
      // Only adopt a window made entirely of app-owned tabs. A personal window
      // containing one managed conversation is not authority over its other tabs.
      const ids = [...new Set(owned.map(tab => tab.windowId))].sort((a, b) => a - b);
      for (const id of ids) {
        if (tabs.some(tab => tab.windowId === id && !owns(tab))) continue;
        try { window = await chrome.windows.get(id); } catch { continue; }
        await rememberBackgroundWindow(id);
        break;
      }
    }
    if (!window || !Number.isInteger(window.id)) return false;
    for (const tab of owned) {
      if (tab.windowId === window.id) continue;
      // The app's policy is conversation/command scoped; re-read after every
      // async boundary so navigation cannot move an unrelated replacement tab.
      try {
        const current = await chrome.tabs.get(tab.id);
        if (current.pinned || !owns(current) || current.windowId === window.id) continue;
        await chrome.tabs.move(current.id, { windowId: window.id, index: -1 });
      } catch { /* A closing/navigating tab is reconsidered by the next ordinary status pass. */ }
    }
    return true;
  });
}
/** Re-finds the app's group after an extension reload or a browser restart that restored it. */
async function adoptBackgroundGroup(owns) {
  if (await storedBackgroundGroup()) return true;
  let groups = [];
  try { groups = await chrome.tabGroups.query({ title: BACKGROUND_GROUP_TITLE }); } catch { return false; }
  const tabs = await chrome.tabs.query({});
  // Chrome matches the title as a pattern; only the exact title counts, and the oldest group wins.
  for (const group of (Array.isArray(groups) ? groups : []).filter(group => group?.title === BACKGROUND_GROUP_TITLE).sort((a, b) => a.id - b.id)) {
    const members = tabs.filter(tab => tab.groupId === group.id);
    // Any tab the app does not own makes it the user's group.
    if (!members.length || members.some(tab => tab.incognito === true || !owns(tab))) continue;
    const window = await chrome.windows.get(group.windowId).catch(() => null);
    if (window?.type !== 'normal' || window.incognito === true) continue;
    await rememberBackgroundGroup(group.id);
    return true;
  }
  return false;
}
/** Whether this tab sits in the app's own tab group, where Chrome pauses it once collapsed (#128). */
async function inAppGroup(tab) {
  if (!groupsAvailable() || !Number.isInteger(tab?.groupId) || tab.groupId < 0) return false;
  return (await storedBackgroundGroup())?.id === tab.groupId;
}
/**
 * Ghost Browser Mode (Windows). The app hides GemForge-owned windows natively; this extension only
 * names which windows are owned and proves each one with a single-use title marker. Only two
 * windows can ever be owned: the verified dedicated Gemini window, and the app's own background
 * ChatGPT window while every tab in it is ChatGPT (or blank). A window of the person's own is never
 * named, whatever tabs it holds.
 */
let ghostBrowserModeActive = false;
let ghostStampFlight = false;
/** This browser's windows the app has ghosted right now (from /status). */
let ghostedWindowIds = new Set();
function ghostBlankTabUrl(raw) {
  const url = String(raw || '');
  return url === 'about:blank' || /^(?:chrome|edge|brave):\/\/(?:newtab|new-tab-page)\/?$/i.test(url);
}
async function collectOwnedGhostWindows(dedicated) {
  if (typeof chrome.windows?.get !== 'function') return [];
  const owned = [];
  const add = (window, role) => {
    if (!window || !Number.isInteger(window.id) || window.incognito === true || window.type !== 'normal' ||
        owned.some(entry => entry.windowId === window.id)) return;
    owned.push({ windowId: window.id, role, state: typeof window.state === 'string' ? window.state : 'normal',
      ...(window.focused === true ? { focused: true } : {}) });
  };
  if (dedicated) {
    // Adoption (a side effect) only while the app actually wants windows ghosted.
    const gemini = await verifiedGeminiOwnedWindow().catch(() => null) ??
      (ghostBrowserModeActive ? await autoAdoptCleanMainGeminiWindow().catch(() => null) : null);
    add(gemini, 'gemini');
    return owned;
  }
  const background = await storedBackgroundWindow().catch(() => null);
  if (!Number.isInteger(background?.id)) return owned;
  const window = await chrome.windows.get(background.id, { populate: true }).catch(() => null);
  const tabUrl = tab => tab?.pendingUrl || tab?.url || '';
  if (window && Array.isArray(window.tabs) && window.tabs.length > 0 &&
      window.tabs.every(tab => tab.incognito !== true && (isChatGptUrl(tabUrl(tab)) || ghostBlankTabUrl(tabUrl(tab)))))
    add(window, 'chatgpt-bg');
  return owned;
}
/** Before a ghosted window is shown to the person (Show chat), ask the app to bring it back now. */
async function unghostWindow(windowId) {
  if (!Number.isInteger(windowId) || !ghostedWindowIds.has(windowId)) return;
  const reply = await call('/ghost/restore-window', { method: 'POST', body: JSON.stringify({ windowId }) }).catch(() => null);
  if (reply?.ok) ghostedWindowIds.delete(windowId);
}
/** A tab created in or moved into a ghosted window may be the person's: let the app re-check ownership now. */
function ghostWindowTabArrived(windowId) {
  if (!ghostBrowserModeActive || !Number.isInteger(windowId) || !ghostedWindowIds.has(windowId)) return;
  if (typeof maintain === 'function') void Promise.resolve().then(() => maintain(true)).catch(() => undefined);
}
globalThis.chrome?.tabs?.onCreated?.addListener?.(tab => ghostWindowTabArrived(tab?.windowId));
globalThis.chrome?.tabs?.onAttached?.addListener?.((_tabId, attachInfo) => ghostWindowTabArrived(attachInfo?.newWindowId));
/**
 * The app asked for proof of these exact windows: prefix each one's provider tab title with
 * `[GF-GHOST:<nonce>:<windowId>] `, report it, and always take the prefix off again (and give back
 * the tab that was active). A background window the app could not ghost goes back to minimized.
 */
async function stampGhostWindows(request) {
  if (ghostStampFlight || !request || typeof request.nonce !== 'string' || !/^[a-f0-9]{32,64}$/.test(request.nonce) ||
      !Array.isArray(request.windows) || typeof chrome.scripting?.executeScript !== 'function') return;
  ghostStampFlight = true;
  const stamped = [];
  const reactivate = [];
  const roles = new Map();
  let ghosted = new Set();
  try {
    const windowIds = [];
    const providerTab = tab => tab && Number.isInteger(tab.id) && !tab.discarded && !tab.pendingUrl &&
      (isChatGptUrl(tab.url || '') || isGeminiUrl(tab.url || ''));
    for (const entry of request.windows.slice(0, 32)) {
      const windowId = entry?.windowId;
      if (!Number.isInteger(windowId)) continue;
      const window = await chrome.windows.get(windowId, { populate: true }).catch(() => null);
      if (!window || window.id !== windowId || window.incognito === true || window.type !== 'normal' || !Array.isArray(window.tabs)) continue;
      roles.set(windowId, entry.role);
      let tab = window.tabs.find(item => item.active);
      if (!providerTab(tab)) {
        // The native title follows the active tab; switching tabs inside an unfocused window takes no focus.
        const previous = tab;
        tab = window.tabs.find(providerTab);
        if (!tab || !(await chrome.tabs.update(tab.id, { active: true }).catch(() => null))) continue;
        if (Number.isInteger(previous?.id)) reactivate.push(previous.id);
      }
      if (window.state === 'minimized') await chrome.windows.update(windowId, { state: 'normal', focused: false }).catch(() => null);
      const marker = `[GF-GHOST:${request.nonce}:${windowId}] `;
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: prefix => { const original = document.title; document.title = prefix + original; return original; },
        args: [marker]
      }).catch(() => []);
      if (typeof result?.result !== 'string') continue;
      stamped.push({ tabId: tab.id, marker });
      windowIds.push(windowId);
    }
    if (windowIds.length) {
      const reply = await call('/ghost/stamp', { method: 'POST', body: JSON.stringify({ nonce: request.nonce, windows: windowIds }) });
      ghosted = new Set(Array.isArray(reply?.data?.ghosted) ? reply.data.ghosted.filter(Number.isInteger) : []);
      for (const windowId of ghosted) ghostedWindowIds.add(windowId);
    }
  } finally {
    for (const { tabId, marker } of stamped) {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: prefix => { if (document.title.startsWith(prefix)) document.title = document.title.slice(prefix.length); },
        args: [marker]
      }).catch(() => undefined);
    }
    for (const tabId of reactivate) await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
    // Not ghosted (native refused, title rewritten, …): the background window is minimized as without Ghost Mode.
    for (const [windowId, role] of roles) {
      if (role === 'chatgpt-bg' && !ghosted.has(windowId))
        await chrome.windows.update(windowId, { state: 'minimized', focused: false }).catch(() => undefined);
    }
    ghostStampFlight = false;
  }
}
/** Only app-owned windows are sized; no tab placement changes window focus/state. */
async function createChatTab(url, background = false, active = !background) {
  assertTabCreationAllowedForProfile(url);
  if (!background) return createUserWindowTab(url, active);
  return inBackgroundWindow(async () => {
    if (groupsAvailable()) {
      // A grouped tab is always inactive: selecting it would switch the user's own window.
      const grouped = await createGroupedTab(url);
      if (grouped) return grouped;
    }
    const existing = await storedBackgroundWindow();
    if (existing) {
      return chrome.tabs.create({ url, windowId: existing.id, active });
    }
    // Chrome forbids geometry together with minimized state. Establish a small,
    // unfocused restore size first, then minimize only this newly owned window.
    const window = await chrome.windows.create({ url, type: 'normal', ...backgroundWindowBounds, focused: false });
    if (!Number.isInteger(window?.id) || !window.tabs?.[0]) throw new Error('background_window_not_ready');
    await rememberBackgroundWindow(window.id);
    // Ghost Browser Mode keeps this window `normal` (full rendering); the app hides it natively.
    if (typeof ghostBrowserModeActive === 'undefined' || !ghostBrowserModeActive) await chrome.windows.update(window.id, { state: 'minimized', focused: false });
    return window.tabs[0];
  });
}

/**
 * Holds discard defence for an app-opened chat until its conversation binds and the app's
 * policy set takes over.
 *
 * A tab created for an input has no conversation yet, so the policy pass in maintainOnce
 * cannot see it; a background-window chat under memory pressure could otherwise be discarded
 * before its first Send. The maintenance pass owns release once the conversation exists.
 */
async function protectCreatedTab(tab, commandId = null) {
  if (!Number.isInteger(tab?.id)) return;
  // Keep the opening identity even if Chrome temporarily refuses the policy update.
  if (commandId) {
    discardProtectedTabs[String(tab.id)] = { commandId, at: Date.now(), conversationId: null, url: tab.pendingUrl || tab.url,
      ...(tabDocuments[String(tab.id)] ? { documentId: tabDocuments[String(tab.id)] } : {}) };
    await persistLive();
  }
  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
    if (!commandId) discardProtectedTabs[String(tab.id)] = true;
    await persistLive();
  } catch { /* The tab changed under creation; the next maintenance pass reconciles it. */ }
}

/** Bound waiting for a page; a missing reply never grants action or replay authority. */
/** How long a status pass waits for the rendering leases before it goes on to its repairs. */
const RENDERING_LEASE_WAIT_MS = 3000;
/** A rendering lease change, waited for a bounded time and never failing its caller; it goes on by itself. */
function renderingLeases(change) {
  return browserReply(async () => { await change(); return null; }, RENDERING_LEASE_WAIT_MS);
}
/** ChatGPT worker/resume commands granted FocusEmulation on redeem until ACKed or unlisted. */
const commandRenderScopes = new Set();
const activeGeminiDesktopInputs = new Map();
function rememberOfferedGeminiInput(id, conversationId) {
  if (!id || typeof id !== 'string') return;
  const now = Date.now();
  for (const [key, row] of activeGeminiDesktopInputs) {
    if (now - row.at > 180_000) activeGeminiDesktopInputs.delete(key);
  }
  if (activeGeminiDesktopInputs.size >= 64 && !activeGeminiDesktopInputs.has(id)) {
    activeGeminiDesktopInputs.delete(activeGeminiDesktopInputs.keys().next().value);
  }
  activeGeminiDesktopInputs.set(id, {
    conversationId: typeof conversationId === 'string' && conversationId ? conversationId.toLowerCase() : null,
    at: now
  });
}
function releaseDesktopInputRenderScope(id) {
  if (!id) return;
  activeGeminiDesktopInputs.delete(id);
  if (commandRenderScopes.delete(id)) {
    void renderingLeases(() => activeTabs?.set(`command:${id}`, [])).catch(() => undefined);
  }
}
function commandRenderEligible(commandId) {
  return candidate => {
    const usageScope = typeof commandId === 'string' && commandId.startsWith('gemini-usage:');
    if (!Number.isInteger(candidate?.id) || (!isSupportedChatUrl(candidate?.url) && !(usageScope && isGeminiUsageUrl(candidate?.url)))) return false;
    if (!ownsDocument({ tab: candidate.id, documentId: tabDocuments[String(candidate.id)] })) return false;
    if (usageScope) return isGeminiUsageUrl(candidate.url);
    if (conversationFromUrl(candidate.url)) return true;
    try {
      const parsed = new URL(candidate.url);
      const q = parsed.searchParams.get('clf');
      const h = new URLSearchParams(parsed.hash.slice(1)).get('clf');
      if (q || h) return (!q || !h || q === h) && (q || h) === commandId;
      const iq = parsed.searchParams.get('cos-input');
      const ih = new URLSearchParams(parsed.hash.slice(1)).get('cos-input');
      if (iq || ih) return (!iq || !ih || iq === ih) && (iq || ih) === commandId;
      const offered = activeGeminiDesktopInputs.get(commandId);
      return Boolean(offered && offered.conversationId === null && Date.now() - offered.at <= 180_000 &&
        inputOpenings[commandId]?.tab === candidate.id && isGeminiUrl(candidate.url));
    } catch { return false; }
  };
}
async function pruneCommandRenderScopes(liveCommands) {
  if (!activeTabs || !liveCommands) return;
  for (const cmdId of [...commandRenderScopes]) {
    if (liveCommands.has(cmdId)) continue;
    commandRenderScopes.delete(cmdId);
    activeGeminiDesktopInputs.delete(cmdId);
    await renderingLeases(() => activeTabs.set(`command:${cmdId}`, []));
  }
  const now = Date.now();
  for (const [id, row] of activeGeminiDesktopInputs) {
    if (!liveCommands.has(id) && now - row.at > 15_000) activeGeminiDesktopInputs.delete(id);
  }
}
function rememberCommandRenderScope(cmdId) {
  if (!cmdId) return null;
  if (commandRenderScopes.size >= 64 && !commandRenderScopes.has(cmdId)) {
    const oldest = commandRenderScopes.values().next().value;
    commandRenderScopes.delete(oldest);
    commandRenderScopes.add(cmdId);
    return oldest;
  }
  commandRenderScopes.add(cmdId);
  return null;
}
function sameUnretiredTabDocument(source) {
  if (!source || !Number.isInteger(source.tab) || !source.documentId) return false;
  const key = String(source.tab);
  return tabDocuments[key] === source.documentId &&
    (!Number.isSafeInteger(source.navigationEpoch) || tabEpochs[key] === source.navigationEpoch) &&
    !(Array.isArray(retiredDocuments[key]) && retiredDocuments[key].includes(source.documentId));
}
async function attachCommandRenderScope(cmdId, source, { fromRedeem = false } = {}) {
  if (!cmdId || !sameUnretiredTabDocument(source)) return false;
  let latestTab = await chrome.tabs.get(source.tab).catch(() => null);
  if (!latestTab || !isChatGptUrl(latestTab.pendingUrl || latestTab.url || '')) return false;
  const evicted = rememberCommandRenderScope(cmdId);
  if (evicted) await renderingLeases(() => activeTabs?.set(`command:${evicted}`, []));
  if (fromRedeem) {
    if (latestTab.pendingUrl || latestTab.status === 'loading' || !ownsDocument(source)) return false;
  } else if (latestTab.pendingUrl || latestTab.status === 'loading') {
    const settleBy = Date.now() + 2500;
    while (sameUnretiredTabDocument(source) && latestTab && (latestTab.pendingUrl || latestTab.status === 'loading') && Date.now() < settleBy) {
      await new Promise(resolve => setTimeout(resolve, 75));
      latestTab = await chrome.tabs.get(source.tab).catch(() => null);
    }
  }
  const key = String(source.tab);
  if (!fromRedeem && Object.prototype.hasOwnProperty.call(terminalDocuments, key) &&
      await terminalPredictionWrong(source.tab, key, source.documentId)) {
    delete terminalDocuments[key];
    await persistLive();
  }
  if (latestTab && !latestTab.pendingUrl && latestTab.status !== 'loading' &&
      isChatGptUrl(latestTab.url) && ownsDocument(source)) {
    await renderingLeases(() => activeTabs?.set(`command:${cmdId}`, [latestTab], commandRenderEligible(cmdId)));
  }
  return Boolean(activeTabs?.attached ? activeTabs.attached(source.tab) : activeTabs?.owns(source.tab));
}
/**
 * Restores the enrolled, unfocused dedicated Gemini window from `minimized` to `normal`
 * without stealing OS focus so background Gemini workers and revivals do not stall on
 * `window-not-ready`. Kept strictly outside `placeMainGeminiWorker`.
 */
async function restoreMinimizedGeminiOwnedWindow() {
  if (!mainGeminiGrantPresent()) return null;
  const owned = await verifiedGeminiOwnedWindow();
  if (!owned || owned.state !== 'minimized' || owned.focused === true) return owned;
  await chrome.windows.update(owned.id, { state: 'normal', focused: false }).catch(() => null);
  return verifiedGeminiOwnedWindow();
}
async function ensureMainGeminiTabRendering(source, scopeKey, { fromRedeem = false, activate = true } = {}) {
  if (!scopeKey || !mainGeminiGrantPresent() || !sameUnretiredTabDocument(source)) return false;
  let latestTab = await chrome.tabs.get(source.tab).catch(() => null);
  let owned = await verifiedGeminiOwnedWindow();
  if (owned?.state === 'minimized') {
    owned = await restoreMinimizedGeminiOwnedWindow();
  }
  if (!latestTab || !owned || latestTab.windowId !== owned.id || !geminiWindowReady(owned)) return false;
  if (activate && !latestTab.active) {
    latestTab = await chrome.tabs.update(source.tab, { active: true }).catch(() => latestTab) || latestTab;
  }
  if (fromRedeem) {
    if (latestTab.pendingUrl || latestTab.status === 'loading' || !ownsDocument(source)) return false;
  } else if (latestTab && (latestTab.pendingUrl || latestTab.status === 'loading')) {
    const settleBy = Date.now() + 2500;
    while (sameUnretiredTabDocument(source) && latestTab && (latestTab.pendingUrl || latestTab.status === 'loading') && Date.now() < settleBy) {
      await new Promise(resolve => setTimeout(resolve, 75));
      latestTab = await chrome.tabs.get(source.tab).catch(() => null);
    }
  }
  const key = String(source.tab);
  if (Object.prototype.hasOwnProperty.call(terminalDocuments, key) &&
      await terminalPredictionWrong(source.tab, key, source.documentId)) {
    delete terminalDocuments[key];
    await persistLive();
  }
  if (latestTab && !latestTab.pendingUrl && latestTab.status !== 'loading' &&
      (isGeminiUrl(latestTab.url) || (String(scopeKey).startsWith('gemini-usage:') && isGeminiUsageUrl(latestTab.url))) &&
      ownsDocument(source)) {
    const evicted = rememberCommandRenderScope(scopeKey);
    if (evicted) await renderingLeases(() => activeTabs?.set(`command:${evicted}`, []));
    await renderingLeases(() => activeTabs?.set(`command:${scopeKey}`, [latestTab], commandRenderEligible(scopeKey)));
  }
  return Boolean(activeTabs?.attached ? activeTabs.attached(source.tab) : activeTabs?.owns(source.tab));
}

async function browserReply(read, timeoutMs = 3000) {
  let timer;
  try {
    return await Promise.race([
      read(),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })
    ]);
  } catch { return null; } finally { clearTimeout(timer); }
}

function tabReply(tabId, message, options, timeoutMs = 3000) {
  return browserReply(() => chrome.tabs.sendMessage(tabId, message, options), timeoutMs);
}

function inputReuseProbe(tabId, documentId) {
  return tabReply(tabId, { type: 'clf-input-reuse-state' }, { documentId });
}

function prepareDesktopInputReceipt(tabId, id, documentId, provider = 'chatgpt') {
  // The content-side maximum is 13s: sidebar, New Chat, then Work -> Chat.
  // Timeout keeps `preparing` custody; it never authorizes another tab or Send.
  return tabReply(tabId, { type: 'clf-prepare-desktop-input', id, ...(provider === 'gemini' ? { provider } : {}) }, { documentId }, 15000);
}

const DESKTOP_INPUT_RETRY_DELAYS_MS = [250, 750, 2000, 4000, 8000];
const pendingGeminiOpeningOffers = new Map();
const desktopInputOfferRetries = new Map();

function clearDesktopInputRetry(id, expectedTabId) {
  const state = desktopInputOfferRetries.get(id);
  if (!state) return;
  if (expectedTabId !== undefined && state.tabId !== expectedTabId) return;
  if (state.timer !== null) clearTimeout(state.timer);
  desktopInputOfferRetries.delete(id);
}

function clearDesktopInputRetries() {
  for (const id of [...desktopInputOfferRetries.keys()]) clearDesktopInputRetry(id);
}

function resumeDeferredDesktopInputRetries() {
  if (!token || disconnected || extensionReloadPending) return;
  let resume = false;
  for (const [id, state] of [...desktopInputOfferRetries.entries()]) {
    if (!state.deferredWhileReloading) continue;
    state.deferredWhileReloading = false;
    if (inputOpenings[id]?.tab !== state.tabId) {
      clearDesktopInputRetry(id, state.tabId);
      continue;
    }
    resume = true;
  }
  if (resume) void maintain(true).catch(() => undefined);
}

function scheduleDesktopInputRetry(id, tabId, reason) {
  if (!token || disconnected) return;
  if (inputOpenings[id]?.tab !== tabId) { clearDesktopInputRetry(id, tabId); return; }
  const existing = desktopInputOfferRetries.get(id);
  const state = existing && existing.tabId === tabId
    ? existing
    : { tabId, attempts: 0, timer: null, exhaustedLogged: false, deferredWhileReloading: false };
  if (existing && existing !== state && existing.timer !== null) clearTimeout(existing.timer);
  if (state.timer !== null) return;
  if (state.attempts >= DESKTOP_INPUT_RETRY_DELAYS_MS.length) {
    if (!state.exhaustedLogged) {
      state.exhaustedLogged = true;
      console.info(`desktop input ${id}: fast retries exhausted on tab ${tabId} (${reason}); waiting for next alarm or page event`);
    }
    desktopInputOfferRetries.set(id, state);
    return;
  }
  const delayMs = DESKTOP_INPUT_RETRY_DELAYS_MS[state.attempts];
  state.attempts += 1;
  state.deferredWhileReloading = false;
  console.info(`desktop input ${id}: retry ${state.attempts} scheduled in ${delayMs} ms (tab ${tabId} ${reason})`);
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!token || disconnected) return;
    if (inputOpenings[id]?.tab !== tabId) { clearDesktopInputRetry(id, tabId); return; }
    if (extensionReloadPending) {
      state.deferredWhileReloading = true;
      return;
    }
    void maintain(true).catch(() => undefined);
  }, delayMs);
  desktopInputOfferRetries.set(id, state);
}

function offerDesktopInput(tabId, message) {
  const election = inputOpenings[message.id];
  // The reply is not a delivery receipt: the content script synchronously owns
  // one desktopInputBusy slot, then the app's durable browser claim and one-time
  // sendAuthorizedAt fence every later offer. Waiting here only starves repairs.
  // If the page is still hydrating or busy, schedule a bounded fast retry instead
  // of leaving the message unclaimed until the 30-second maintenance alarm.
  const options = message.temporaryHelperOwned === true ? [{ documentId: election.documentId }] : [];
  void chrome.tabs.sendMessage(tabId, message, ...options).then(
    reply => {
      if (!election || inputOpenings[message.id] !== election || election.tab !== tabId) return;
      if (reply?.ok === true) { clearDesktopInputRetry(message.id, tabId); return; }
      if (reply?.ok === false) scheduleDesktopInputRetry(message.id, tabId, 'declined');
    },
    () => {
      if (!election || inputOpenings[message.id] !== election || election.tab !== tabId) return;
      scheduleDesktopInputRetry(message.id, tabId, 'unreachable');
    }
  );
}

// Missing-tab reports only expose a pre-claim failure in main; they never
// authorize a new tab or Send. Keep their slow bridge requests off the single
// maintenance flight, with a small bound shared across consecutive passes.
// A failed report leaves the durable election intact for the next normal pass.
const openingUnavailableReports = new Map();
const MAX_OPENING_UNAVAILABLE_REPORTS = 3;
function reportUnavailableOpening(id, tab, stage) {
  if (openingUnavailableReports.has(id) || openingUnavailableReports.size >= MAX_OPENING_UNAVAILABLE_REPORTS) return;
  const pending = call('/input/opening-unavailable', { method: 'POST',
    body: JSON.stringify({ id, tab, stage }) }).then(async reply => {
    // The app proved nothing reached the lost tab and grants a fresh one: forget the old election,
    // so the next pass opens a new tab for this new chat (#1950 follow-up). Only then.
    if (reply?.ok && reply.data?.reopen === true && inputOpenings[id]?.tab === tab) {
      delete inputOpenings[id];
      await persistLive();
    }
    return reply;
  });
  openingUnavailableReports.set(id, pending);
  void pending.catch(() => undefined).finally(() => {
    if (openingUnavailableReports.get(id) === pending) openingUnavailableReports.delete(id);
  });
}

// An opening marker can be copied. When the durable election retires, a lower tab id
// or a matching hash alone is not authority to choose between copies for cleanup.
function uniqueOpeningHome(tabs, tab, id) {
  if (!Array.isArray(tabs) || !Number.isInteger(tab?.id) || tab.pinned || tab.pendingUrl || tab.incognito ||
      !isChatGptUrl(tab.url) || !isNewChatUrl(tab.url)) return false;
  const markers = raw => {
    if (!isChatGptUrl(raw)) return [];
    const url = new URL(raw);
    return [...url.searchParams.getAll('cos-input'), ...new URLSearchParams(url.hash.slice(1)).getAll('cos-input')];
  };
  const own = markers(tab.url);
  if (!own.length || own.some(value => value !== id)) return false;
  return tabs.some(row => row.id === tab.id && row.url === tab.url && !row.pendingUrl && !row.incognito && !row.pinned) &&
    !tabs.some(row => row.id !== tab.id && (markers(row.url).includes(id) || markers(row.pendingUrl).includes(id)));
}

// Only a fresh tabs.create receipt can set temporaryWindowId. A copied marker,
// a restored URL or an ordinary Gemini window member does not confer custody.
function geminiTemporaryTab(id, tab, source, requireMarker = false) {
  const row = inputOpenings[id];
  if (!tab || !source || row?.provider !== 'gemini' || row.stage !== 'ready' ||
      row.conversationId != null || !Number.isInteger(row.temporaryWindowId) ||
      row.temporaryWindowId !== tab.windowId || row.tab !== tab.id || tab.id !== source.tab ||
      tab.pinned || tab.pendingUrl || tab.discarded || tab.frozen || !isGeminiUrl(tab.url) ||
      !Number.isSafeInteger(source.navigationEpoch) || !ownsDocument(source) ||
      row.documentId !== source.documentId || row.navigationEpoch !== source.navigationEpoch ||
      modelCatalogTarget?.tab === tab.id ||
      Object.entries(inputOpenings).some(([key, other]) => key !== id && other?.tab === tab.id)) return false;
  if (!(PORTS.length === 1 && PORTS[0] === 48765) &&
      (!mainGeminiGrantPresent() || geminiOwnedWindowId !== tab.windowId || !geminiOwnedTabIds.includes(tab.id))) return false;
  const url = new URL(tab.url);
  if (url.origin !== 'https://gemini.google.com' || !/^\/app\/?$/i.test(url.pathname)) return false;
  const params = [url.searchParams, new URLSearchParams(url.hash.slice(1))];
  const markers = params.flatMap(part => part.getAll('cos-input'));
  return !params.some(part => part.has('clf')) && (!requireMarker || markers.length > 0) &&
    markers.every(marker => marker === id);
}

// Same check for immediate answer acceptance and terminal maintenance. Native
// mode activation can strip the markers, but must not replace the document.
async function closeGeminiTemporaryTab(id, owner) {
  const row = inputOpenings[id];
  if (!Number.isInteger(row?.temporaryWindowId) || !Number.isInteger(row.tab) ||
      !row.documentId || owner !== [row.tab, row.documentId, row.navigationEpoch].join(':')) return;
  try {
    const before = await chrome.tabs.get(row.tab);
    if (!geminiTemporaryTab(id, before, row)) return;
    const proof = await tabReply(row.tab, { type: 'clf-close-temporary-planner', id, owner }, { documentId: row.documentId });
    const current = await chrome.tabs.get(row.tab);
    if (proof?.safe !== true || inputOpenings[id] !== row || current.url !== before.url ||
        !geminiTemporaryTab(id, current, row)) return;
    await chrome.tabs.remove(row.tab);
    if (inputOpenings[id] === row) {
      delete inputOpenings[id];
      await persistLive();
    }
  } catch { /* An unproved or already closed tab never authorizes a replacement. */ }
}

async function createDesktopInputTab(url, provider, background) {
  if (provider === 'gemini') {
    let owned = await verifiedGeminiOwnedWindow();
    if (!owned && typeof autoAdoptCleanMainGeminiWindow === 'function') {
      owned = await autoAdoptCleanMainGeminiWindow().catch(() => null);
    }
    if (owned && Number.isInteger(owned.id)) {
      if (typeof owned.state === 'string' && !['normal', 'maximized'].includes(owned.state) && typeof chrome.windows?.update === 'function') {
        await chrome.windows.update(owned.id, { state: 'normal', focused: false }).catch(() => null);
      }
      const created = await chrome.tabs.create({ windowId: owned.id, url, active: !url.includes('temporary-chat=true') });
      if (Number.isInteger(created?.id) && created.windowId === owned.id) {
        await syncGeminiOwnedTab(created.id, owned.id, true);
      }
      return created;
    }
    // Preparation is an explicit popup action. Never create a second window
    // (plus a blank tab), or fall back to the last-focused Chrome window.
    if (!(PORTS.length === 1 && PORTS[0] === 48765)) throw new Error('gemini_owned_window_not_ready');
  }
  return createChatTab(url, background);
}

async function deliverDesktopInputs(inputs, background, reusableConversations = [], activeIds, refreshRendering = async () => {}) {
  if (!Array.isArray(inputs)) return;
  // A reload into a new build is under way: no tab is elected or message started now; the app offers
  // them again to the reloaded extension (and refuses claims meanwhile).
  if (extensionReloadPending) return;
  // Only the app's complete outbox projection retires spent opening authority.
  // Keep elected tab ids for terminal temporary-planner close passes so Gemini `/app`
  // helpers whose `cos-input=` marker was rewritten can still be located and retired.
  if (Array.isArray(activeIds)) {
    const active = new Set(activeIds);
    const closingTemporary = new Set(
      inputs
        .filter(row => row?.close === true && row?.lifetime === 'temporary-planner' && typeof row.id === 'string')
        .map(row => row.id)
    );
    let changedOpenings = false;
    for (const id of Object.keys(inputOpenings)) {
      if (!active.has(id) && !closingTemporary.has(id)) {
        delete inputOpenings[id];
        changedOpenings = true;
      }
    }
    for (const id of [...desktopInputOfferRetries.keys()]) if (!active.has(id)) clearDesktopInputRetry(id);
    for (const id of [...pendingGeminiOpeningOffers.keys()]) if (!active.has(id)) pendingGeminiOpeningOffers.delete(id);
    if (changedOpenings) await persistLive();
  } else {
    const offered = new Set(inputs.map(input => input?.id).filter(Boolean));
    for (const id of [...desktopInputOfferRetries.keys()]) if (!offered.has(id)) clearDesktopInputRetry(id);
    for (const id of [...pendingGeminiOpeningOffers.keys()]) if (!offered.has(id)) pendingGeminiOpeningOffers.delete(id);
  }
  if (!inputs.length) {
    clearDesktopInputRetries();
    pendingGeminiOpeningOffers.clear();
    return;
  }
  let tabs = await chrome.tabs.query({ url: CHAT_TAB_URLS });
  const elections = inputOpenings;
  // Observation only: a fixed pickup stage, once per row/stage; no IDs, URLs or content go to the console.
  const noteTemporaryPickup = (input, reason) => {
    if (input?.provider !== 'gemini' || input.lifetime !== 'temporary-planner' || input.close || input.retire) return;
    const notes = deliverDesktopInputs._temporaryPickupNotes ??= new Map();
    let reasons = notes.get(input.id);
    if (!reasons) {
      reasons = new Set();
      notes.set(input.id, reasons);
      if (notes.size > 100) notes.delete(notes.keys().next().value);
    }
    if (reasons.has(reason)) return;
    reasons.add(reason);
    try { console.info('Gemini Goal helper pickup:', reason); } catch { /* Diagnostics do not block delivery. */ }
  };
  const elect = async (id, record) => {
    elections[id] = record;
    await persistLive();
    // Native preparation needs rendering before it can wait for a frame.
    // Refresh the ordinary policy from this just-persisted election once a real tab exists.
    if (Number.isInteger(record?.tab)) await refreshRendering();
  };
  const matchesInput = (input, tab) => {
    if (!input || !/^[a-f0-9-]{36}$/i.test(input.id)) return false;
    const provider = input.provider === 'gemini' ? 'gemini' : 'chatgpt';
    if (!isProviderChatUrl(tab.pendingUrl || tab.url, provider)) return false;
    const target = cleanConversationId(input.conversationId);
    if (target) return conversationForTab(tab) === target;
    try {
      const url = new URL(tab.pendingUrl || tab.url || '');
      if (url.searchParams.get('cos-input') === input.id || new URLSearchParams(url.hash.slice(1)).get('cos-input') === input.id) return true;
      // A branch (#482) leaves its marker behind with the source chat: the tab elected for it now
      // shows the local draft ChatGPT made, which only that same tab can be.
      return !!input.branch && elections[input.id]?.tab === tab.id && url.origin === 'https://chatgpt.com' &&
        /^\/c\/local-chatgpt(?::|%3A)/i.test(url.pathname);
    } catch { return false; }
  };
  for (const input of inputs.slice(0, 50)) {
    if (!input || !/^[a-f0-9-]{36}$/i.test(input.id)) continue;
    // Missing provider is a legacy ChatGPT row. Never infer it from a route id or another tab.
    const provider = input.provider === 'gemini' ? 'gemini' : 'chatgpt';
    const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
    if (isDedicatedGeminiCompanion() && provider !== 'gemini') continue;
    if (!isDedicatedGeminiCompanion() && !isStaging && provider === 'gemini') {
      noteTemporaryPickup(input, 'profile-unavailable');
      continue;
    }
    const target = cleanConversationId(input.conversationId);
    if (provider === 'gemini' && target && !/^[a-f0-9]{16}$/i.test(target)) continue;
    // Never drop an invalid edit marker and offer its text as an ordinary Send.
    if (input.edit && (!target || (provider === 'gemini'
      ? input.edit.provider !== 'gemini' || input.edit.conversationId !== target ||
        typeof input.edit.messageId !== 'string' || !input.edit.messageId ||
        typeof input.edit.previousAssistantId !== 'string' || !input.edit.previousAssistantId
      : input.edit.provider !== undefined || !/^[0-9a-f-]{36}$/i.test(input.edit.messageId)))) continue;
    const mainGemini = provider === 'gemini' && !isStaging;
    const geminiTemporary = provider === 'gemini' && input.lifetime === 'temporary-planner';
    if (geminiTemporary && (input.conversationId != null || input.project || input.branch || input.opening ||
        input.edit || input.directTurn || input.recovery || input.silenceTurnId)) continue;
    // Do not reuse an active planner for a normal chat or a generic cleanup.
    if (!geminiTemporary && elections[input.id]?.temporaryWindowId != null) continue;
    const allProviderTabs = tabs.filter(candidate => isProviderChatUrl(candidate.pendingUrl || candidate.url, provider));
    let providerTabs = allProviderTabs;
    if (mainGemini) {
      if (!mainGeminiGrantPresent()) {
        noteTemporaryPickup(input, 'grant-unavailable');
        continue;
      }
      let window = await verifiedGeminiOwnedWindow();
      if (!window && typeof autoAdoptCleanMainGeminiWindow === 'function') window = await autoAdoptCleanMainGeminiWindow().catch(() => null);
      if (!window || !Number.isInteger(window.id)) {
        noteTemporaryPickup(input, 'window-not-verified');
        continue;
      }
      providerTabs = allProviderTabs.filter(candidate => candidate.windowId === window.id && geminiOwnedTabIds.includes(candidate.id));
      // Discovery and one native opening may not compete for the same profile.
      // Do not spend another election until the existing one settles.
      if (!target && !input.close && geminiModelCatalogFlight) {
        noteTemporaryPickup(input, 'catalog-flight');
        continue;
      }
      if (!target && !input.close && Object.entries(elections).some(([id, row]) =>
          id !== input.id && row.provider === 'gemini' && !row.conversationId &&
          (!Array.isArray(activeIds) || activeIds.includes(id)))) {
        noteTemporaryPickup(input, 'other-opening');
        continue;
      }
      // An existing conversation outside the verified window is not permission
      // to make a duplicate of it in another window.
      if (target && allProviderTabs.some(candidate => matchesInput(input, candidate)) &&
          !providerTabs.some(candidate => matchesInput(input, candidate))) continue;
    }
    if (geminiTemporary) {
      if (input.close === true) {
        await closeGeminiTemporaryTab(input.id, input.owner);
        continue;
      }
      const opening = elections[input.id];
      if (opening) {
        if (opening.provider !== 'gemini' || opening.stage !== 'ready' || !Number.isInteger(opening.temporaryWindowId)) {
          noteTemporaryPickup(input, 'opening-not-confirmed');
          continue;
        }
      } else if (allProviderTabs.some(candidate => matchesInput(input, candidate))) {
        // A marker without an election cannot authorize either adoption or a duplicate.
        noteTemporaryPickup(input, 'marker-without-opening');
        continue;
      }
    } else if (provider === 'gemini') {
      const helpers = new Set(Object.values(elections).filter(row => row.temporaryWindowId != null).map(row => row.tab));
      providerTabs = providerTabs.filter(candidate => !helpers.has(candidate.id));
    }
    const marker = `cos-input=${encodeURIComponent(input.id)}`;
    const candidates = providerTabs.filter(tab => matchesInput(input, tab));
    if (mainGemini && target && candidates.length > 1 && !candidates.some(candidate => candidate.id === elections[input.id]?.tab)) continue;
    let tab = candidates.sort((a, b) => a.id - b.id)[0];
    // A new chat's first message cancelled before Send: the tab the app opened for it shows only
    // ChatGPT's start page and stayed open for good (2.1.40 release round). Only that exact, still
    // owned page closes, and only when it proves nothing was typed or sent there. This entry never
    // opens, elects or reuses a tab.
    if (input.close === true && input.opening === true) {
      if (!tab || target || tab.pinned || tab.pendingUrl || conversationFromUrl(tab.url)) continue;
      if (provider === 'chatgpt' && (tab.active || !uniqueOpeningHome(tabs, tab, input.id))) continue;
      const documentId = tabDocuments[String(tab.id)];
      const source = { tab: tab.id, documentId, navigationEpoch: tabEpochs[String(tab.id)] };
      try {
        const proof = await tabReply(tab.id, { type: 'clf-close-cancelled-opening', id: input.id }, { documentId });
        if (proof?.safe !== true) continue;
        const snapshot = provider === 'chatgpt' ? await chrome.tabs.query({ url: CHATGPT_TAB_URLS }) : null;
        const current = await chrome.tabs.get(tab.id);
        if (provider === 'chatgpt' && (current?.active || !uniqueOpeningHome(snapshot, current, input.id))) continue;
        if (ownsDocument(source) && !current.pinned && !current.pendingUrl &&
            matchesInput(input, current) && !conversationFromUrl(current.url)) await chrome.tabs.remove(tab.id);
      } catch { /* only the exact, still-owned, untouched opening page closes */ }
      continue;
    }
    let elected = elections[input.id];
    if (elected && (elected.provider === 'gemini' ? 'gemini' : 'chatgpt') !== provider) continue;
    let recoveredReuse = null;
    // A fresh app offer can follow a session rebind or the user's actual return.
    // Transfer to an existing exact-chat document only. Opening authority stays
    // spent, and main still owns the exclusive claim and final Send permission.
    const returned = target && elected?.conversationId === target &&
      !candidates.some(candidate => candidate.id === elected.tab);
    if (target && elected && tab && (returned || (cleanConversationId(input.supersededConversationId) &&
        input.supersededConversationId !== target && elected.conversationId !== target))) {
      await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target, ...(provider === 'gemini' ? { provider } : {}) });
      elected = elections[input.id];
    }
    const projectInput = !target && typeof input.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(input.project) ? input.project : null;
    // Branch in new chat (#482): its first message is sent from ChatGPT's own branch of the source chat.
    const branchInput = !target && input.branch && /^[0-9a-f-]{36}$/i.test(input.branch.conversationId) &&
      /^[0-9a-f-]{36}$/i.test(input.branch.messageId) ? input.branch : null;
    // An opening made for another Project (the person retried after the earlier one was gone)
    // is spent on that one; this Project gets its own tab.
    if (projectInput && elected && elected.project !== projectInput) {
      delete elections[input.id];
      await persistLive();
      elected = null;
    }
    if (elected?.tab != null) tab = candidates.find(candidate => candidate.id === elected.tab);
    // The tab opened on this linked Project's page for this new chat finished on ChatGPT's home,
    // its marker gone: ChatGPT sends a deleted or unavailable Project there (measured 2026-10-10).
    // Say so instead of leaving the message waiting with nothing on screen.
    if (projectInput && !tab && elected?.stage === 'ready' && elected.project === projectInput && Number.isInteger(elected.tab)) {
      const landed = providerTabs.find(row => row.id === elected.tab);
      let home = false;
      try { const url = new URL(landed?.url || ''); home = isNewChatUrl(url.href) && !url.search && !url.hash; } catch {}
      if (landed && !landed.pendingUrl && landed.status === 'complete' && home) {
        await call('/project-create', { method: 'POST', body: JSON.stringify({ action: 'gone', inputId: input.id, chatgptId: projectInput }) });
        continue;
      }
    }
    // A prepare receipt can be lost after its exact document changes nothing. Do
    // not replay from elapsed time: only the still-elected, still-owned document
    // can prove that it is idle again and therefore no old preparation is live.
    if (!tab && !target && elected?.stage === 'preparing' && Number.isInteger(elected.tab)) {
      const candidate = providerTabs.find(row => row.id === elected.tab);
      const reusable = new Set(reusableConversations);
      // A completed conversation registry entry can survive New Chat and an
      // extension reload. Only a concrete current/pending /c URL may protect a
      // different conversation here; an unmarked home must reach the exact
      // document/epoch/idle probe instead of deadlocking on stale metadata.
      const concreteConversation = conversationFromUrl(candidate?.url) || conversationFromUrl(candidate?.pendingUrl);
      if (candidate) {
        if (candidate.pinned || candidate.pendingUrl || modelCatalogTarget?.tab === candidate.id ||
            (concreteConversation && !reusable.has(concreteConversation))) continue;
        const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
        if (!ownsDocument(source)) continue;
        const proof = await inputReuseProbe(candidate.id, source.documentId);
        const current = await chrome.tabs.get(candidate.id).catch(() => null);
        if (proof?.safe !== true || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
            !current || current.pinned || current.pendingUrl || current.url !== candidate.url) continue;
        // Logically clear this pass for one same-tab retry while the durable row
        // remains custody if the document changes before preparation begins.
        elected = null;
        recoveredReuse = source;
      }
    }
    if (input.close === true && input.lifetime === 'temporary-planner') {
      if (!tab || tab.pinned) continue;
      const documentId = tabDocuments[String(tab.id)];
      const source = { tab: tab.id, documentId, navigationEpoch: tabEpochs[String(tab.id)] };
      try {
        const proof = await tabReply(tab.id, { type: 'clf-close-temporary-planner', id: input.id, owner: input.owner }, { documentId });
        const current = await chrome.tabs.get(tab.id);
        const currentUrl = new URL(current.url);
        const helperUrl = currentUrl.searchParams.get('temporary-chat') === 'true' &&
          (currentUrl.searchParams.get('cos-input') === input.id || /^\/c\/[0-9a-f-]{36}$/i.test(currentUrl.pathname));
        if (proof?.safe === true && ownsDocument(source) && !current.pinned && !current.pendingUrl && helperUrl) {
          await chrome.tabs.remove(tab.id);
          if (elections[input.id]) {
            delete elections[input.id];
            await persistLive();
          }
        }
      } catch { /* only the exact still-owned temporary document may close */ }
      continue;
    }
    // An existing target spends the same opening authority as a newly created tab.
    // Losing it never authorizes another creation or a transfer to a different chat.
    if (tab && !elected) await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target, ...(provider === 'gemini' ? { provider } : {}) });
    if (!tab) {
      clearDesktopInputRetry(input.id);
      // Handout is opening authority, not a missing delivery receipt. A closed or
      // unresponsive elected document never grants another opening attempt.
      if (elections[input.id] && !recoveredReuse) {
        noteTemporaryPickup(input, 'elected-tab-not-observed');
        // Chrome tab ids do not survive every close/restart. Keep spent opening
        // authority, but let main expose a safe pre-claim failure instead of waiting
        // forever. A successful all-tab scan must prove absence, not just navigation
        // away from ChatGPT; another marked tab or an unreadable scan stays ambiguous.
        if (!target && !branchInput && !input.lifetime && Number.isInteger(elected?.tab) &&
            ['ready', 'preparing'].includes(elected.stage)) {
          const currentTabs = await chrome.tabs.query({}).catch(() => null);
          if (Array.isArray(currentTabs) && !currentTabs.some(row => row.id === elected.tab || matchesInput(input, row)))
            reportUnavailableOpening(input.id, elected.tab, elected.stage);
        }
        continue;
      }
      if (Object.keys(elections).length >= 1000) continue;
      // A new chat of a project with a native ChatGPT Project opens on that Project's own page;
      // borrowing another tab would go through ChatGPT's New chat, which is the root.
      const project = projectInput;
      const url = provider === 'gemini'
        ? target ? `https://gemini.google.com/app/${encodeURIComponent(target)}` : `https://gemini.google.com/app?${input.lifetime === 'temporary-planner' ? 'temporary-chat=true&' : ''}${marker}#${marker}`
        : target ? `https://chatgpt.com/c/${encodeURIComponent(target)}`
        : branchInput ? `https://chatgpt.com/c/${encodeURIComponent(branchInput.conversationId)}?${marker}#${marker}`
        : project ? `https://chatgpt.com/g/${project}/project?${marker}#${marker}`
        : `https://chatgpt.com/?${input.lifetime === 'temporary-planner' ? 'temporary-chat=true&' : ''}${marker}#${marker}`;
      if (!target && !project && !branchInput && input.lifetime !== 'temporary-planner') {
        const reusable = new Set(reusableConversations);
        const choices = providerTabs.filter(candidate => !candidate.pinned && !candidate.pendingUrl && modelCatalogTarget?.tab !== candidate.id &&
          // Gemini chat history remains attached to its own native document.
          // Only an empty home can be borrowed; never click an ambiguous New Chat
          // or Notebook control to recycle a conversation for a new input.
          (!mainGemini || (!conversationForTab(candidate) && isNewChatUrl(candidate.url))) &&
          (recoveredReuse ? candidate.id === recoveredReuse.tab :
            (!conversationForTab(candidate) || reusable.has(conversationForTab(candidate)))))
          .sort((a, b) => Number(!!conversationForTab(a)) - Number(!!conversationForTab(b)) || a.id - b.id);
        for (const candidate of choices) {
          const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
          if (!ownsDocument(source)) continue;
          const proof = recoveredReuse?.tab === source.tab && recoveredReuse.documentId === source.documentId && recoveredReuse.navigationEpoch === source.navigationEpoch
            ? { safe: true, navigationEpoch: source.navigationEpoch }
            : await inputReuseProbe(candidate.id, source.documentId);
          const current = await chrome.tabs.get(candidate.id).catch(() => null);
          if (proof?.safe !== true || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
              !current || current.pinned || current.pendingUrl || current.url !== candidate.url) continue;
          const borrowed = conversationForTab(candidate);
          if (borrowed) tabReuses[String(candidate.id)] = { documentId: source.documentId, conversationId: borrowed, at: Date.now() };
          await elect(input.id, { ...source, url: current.url, stage: 'preparing', ...(provider === 'gemini' ? { provider } : {}) });
          const leased = await chrome.tabs.get(candidate.id).catch(() => null);
          if (!ownsDocument(source) || !leased || leased.pinned || leased.pendingUrl || leased.url !== current.url || !token || disconnected) break;
          const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
          if (owner?.tab === candidate.id) await chrome.storage.session.set({ modelCatalogOwner: { ...owner, handedToInput: input.id } });
          const prepared = await prepareDesktopInputReceipt(candidate.id, input.id, source.documentId, provider);
          const latest = await chrome.tabs.get(candidate.id).catch(() => null);
          if (!latest || latest.pendingUrl || tabDocuments[String(candidate.id)] !== source.documentId) break;
          if (prepared?.ready === true && matchesInput(input, latest)) {
            await elect(input.id, { tab: candidate.id, stage: 'ready', ...(provider === 'gemini' ? { provider } : {}) });
            tab = latest;
            if (provider === 'gemini') rememberOfferedGeminiInput(input.id, null);
            offerDesktopInput(tab.id, { type: 'clf-desktop-input', id: input.id,
              ...(provider === 'gemini' ? { provider } : {}),
              ...(provider === 'gemini' && (input.geminiChatMode === 'chat' || input.geminiChatMode === 'task') ? { geminiChatMode: input.geminiChatMode } : {}),
              ...(provider === 'gemini' && geminiDomRules !== null ? { geminiDomRules } : {}),
              conversationId: null });
          } else if (prepared?.fallback === true && prepared.preSend === true) {
            // Explicit native transition failure, before claim/insertion/send, owns
            // exactly one replacement. Persist that expenditure before Chrome awaits.
            await elect(input.id, { tab: null, stage: 'opening', fallbackUsed: true, ...(provider === 'gemini' ? { provider } : {}) });
            tab = await createDesktopInputTab(url, provider, background);
            await protectCreatedTab(tab);
            await elect(input.id, { tab: tab.id, stage: 'ready', fallbackUsed: true, ...(provider === 'gemini' ? { provider } : {}) });
            tabs.push(tab);
            // A failed New Chat transition can leave the borrowed managed page
            // empty. Its conversation ownership is gone, so ordinary pruning can
            // never retire it. The same preparation owns this exact one-hop home;
            // close it only after the replacement exists and a fresh draft check.
            if (reusable.has(conversationFromUrl(candidate.url)) && isNewChatUrl(latest.url) &&
                tabEpochs[String(candidate.id)] === source.navigationEpoch + 1) {
              const abandoned = { ...source, navigationEpoch: source.navigationEpoch + 1 };
              try {
                const proof = await tabReply(candidate.id, { type: 'clf-tab-close-check', conversationId: null }, { documentId: source.documentId });
                const current = await chrome.tabs.get(candidate.id);
                if (proof?.safe === true && proof.conversationId === null && proof.navigationEpoch === abandoned.navigationEpoch &&
                    ownsDocument(abandoned) && current && !current.pinned && !current.pendingUrl && isNewChatUrl(current.url)) {
                  await chrome.tabs.remove(candidate.id);
                  tabs = tabs.filter(row => row.id !== candidate.id);
                }
              } catch { /* A draft, navigation or missing proof keeps the document. */ }
            }
          }
          break;
        }
        if (elections[input.id]) continue;
      }
      await elect(input.id, { tab: null, stage: 'opening', conversationId: target, ...(provider === 'gemini' ? { provider } : {}), ...(project ? { project } : {}) });
      try {
        tab = await createDesktopInputTab(url, provider, background);
      } catch (error) {
        noteTemporaryPickup(input, 'opening-failed');
        throw error;
      }
      if (geminiTemporary && (!Number.isInteger(tab?.id) || !Number.isInteger(tab.windowId) ||
          tabs.some(candidate => candidate.id === tab.id) ||
          (mainGemini && (geminiOwnedWindowId !== tab.windowId || !geminiOwnedTabIds.includes(tab.id))))) {
        noteTemporaryPickup(input, 'creation-custody-not-confirmed');
        continue;
      }
      await protectCreatedTab(tab);
      if (provider === 'gemini' && !geminiTemporary && !input.recovery && !input.edit && !input.directTurn && !input.silenceTurnId &&
          Number.isInteger(tab?.id)) {
        pendingGeminiOpeningOffers.set(input.id, {
          tabId: tab.id,
          message: {
            type: 'clf-desktop-input',
            id: input.id,
            provider: 'gemini',
            ...(input.geminiChatMode === 'chat' || input.geminiChatMode === 'task' ? { geminiChatMode: input.geminiChatMode } : {}),
            ...(geminiDomRules !== null ? { geminiDomRules } : {}),
            conversationId: target
          }
        });
      }
      await elect(input.id, { tab: tab.id, stage: 'ready', conversationId: target, ...(provider === 'gemini' ? { provider } : {}),
        ...(geminiTemporary ? { temporaryWindowId: tab.windowId } : {}), ...(project ? { project } : {}) });
      tabs.push(tab);
      continue;
    }
    if (geminiTemporary) {
      const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
      if (!ownsDocument(source) || !Number.isSafeInteger(source.navigationEpoch) || !elected || elected.tab !== tab.id ||
          tab.pinned || tab.pendingUrl || tab.windowId !== elected.temporaryWindowId) {
        noteTemporaryPickup(input, 'document-not-ready');
        continue;
      }
      // Bind the first registered document once. A reload cannot inherit the
      // permission, and a failed storage write must succeed before a retry.
      if (elected.documentId == null) {
        const binding = { ...elected, ...source };
        elections[input.id] = binding;
        try { await persistLive(); }
        catch (error) {
          if (elections[input.id] === binding) elections[input.id] = elected;
          throw error;
        }
      }
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (!geminiTemporaryTab(input.id, current, source, true)) {
        noteTemporaryPickup(input, 'marker-or-document-not-verified');
        continue;
      }
      noteTemporaryPickup(input, 'offered-unconfirmed');
    }
    if (provider === 'gemini') {
      pendingGeminiOpeningOffers.delete(input.id);
      rememberOfferedGeminiInput(input.id, target || null);
    }
    offerDesktopInput(tab.id, { type: 'clf-desktop-input', id: input.id,
      ...(geminiTemporary ? { temporaryHelperOwned: true } : {}),
      ...(provider === 'gemini' ? { provider } : {}),
      ...(provider === 'gemini' && (input.geminiChatMode === 'chat' || input.geminiChatMode === 'task') ? { geminiChatMode: input.geminiChatMode } : {}),
      ...(provider === 'gemini' && geminiDomRules !== null ? { geminiDomRules } : {}),
      conversationId: target,
      ...(provider === 'chatgpt' && !target && typeof input.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(input.project) ? { project: input.project } : {}),
      ...(input.recovery ? { recovery: input.recovery } : {}),
      ...(input.silenceTurnId ? { silenceTurnId: input.silenceTurnId } : {}),
      ...(input.directTurn ? { directTurn: input.directTurn } : {}), ...(input.lifetime ? { lifetime: input.lifetime } : {}),
      ...(branchInput ? { branch: { conversationId: branchInput.conversationId, messageId: branchInput.messageId } } : {}),
      // Edit & resubmit (#365): the question in this chat that ChatGPT's own edit replaces.
      ...(input.edit ? { edit: input.edit } : {}) });
  }
}

// A read-only catalog inspection must never hold the recovery maintenance flight.
const stopOffers = new Set();
async function offerStopTurns(requests, background = false) {
  if (!Array.isArray(requests)) return;
  await load();
  for (const [id, row] of Object.entries(stopOpenings)) if (row.expiresAt <= Date.now()) delete stopOpenings[id];
  const offers = [];
  for (const request of requests.slice(0, 40)) {
    if (!request || !commandMarkerId(request.id) || !cleanConversationId(request.conversationId) ||
        typeof request.turnId !== 'string' || !request.turnId || request.turnId.length > 256 || stopOffers.has(request.id)) continue;
    const provider = request.provider === 'gemini' || (!request.provider && /^[0-9a-f]{16}$/i.test(request.conversationId))
      ? 'gemini'
      : 'chatgpt';
    const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
    if (isDedicatedGeminiCompanion() && provider !== 'gemini') continue;
    if (!isDedicatedGeminiCompanion() && !isStaging && provider === 'gemini') continue;
    if (provider === 'gemini' && !/^[0-9a-f]{16}$/i.test(request.conversationId)) continue;
    stopOffers.add(request.id);
    offers.push((async () => {
      const current = () => !Number.isFinite(request.expiresAt) || request.expiresAt > Date.now();
      if (!current()) return;
      const mainGemini = provider === 'gemini' && !(PORTS.length === 1 && PORTS[0] === 48765);
      if (mainGemini && !mainGeminiGrantPresent()) return;
      const allTabs = await chrome.tabs.query({ url: provider === 'gemini' ? GEMINI_TAB_URLS : CHATGPT_TAB_URLS });
      if (!current()) return;
      let election = stopOpenings[request.id];
      if (election && ((election.provider === 'gemini' ? 'gemini' : 'chatgpt') !== provider ||
          election.conversationId !== request.conversationId || election.turnId !== request.turnId)) return;
      const matches = tab => {
        const candidateId = conversationFromUrl(tab.pendingUrl || tab.url);
        return provider === 'gemini'
          ? Boolean(candidateId && candidateId.toLowerCase() === request.conversationId.toLowerCase())
          : candidateId === request.conversationId;
      };
      let tabs = allTabs;
      let ownedGeminiWindow = null;
      if (mainGemini) {
        ownedGeminiWindow = await verifiedGeminiOwnedWindow();
        if (!ownedGeminiWindow && typeof autoAdoptCleanMainGeminiWindow === 'function') {
          ownedGeminiWindow = await autoAdoptCleanMainGeminiWindow().catch(() => null);
        }
        if (ownedGeminiWindow && Number.isInteger(ownedGeminiWindow.id)) {
          const ownedMatches = allTabs.filter(candidate =>
            candidate.windowId === ownedGeminiWindow.id && geminiOwnedTabIds.includes(candidate.id) && matches(candidate));
          if (ownedMatches.length > 0) tabs = ownedMatches;
        }
      }
      let tab = election && Number.isInteger(election.tab)
        ? tabs.find(candidate => candidate.id === election.tab && matches(candidate))
        : tabs.find(matches);
      if (!election) {
        // Old app versions may offer an existing document without an absolute lifetime.
        // They cannot authorize an opening that would outlive the owning Stop command.
        if (!Number.isFinite(request.expiresAt)) {
          if (!tab) return;
        } else {
          if (Object.keys(stopOpenings).length >= 1000) return;
          if (!tab && mainGemini && (!ownedGeminiWindow || !Number.isInteger(ownedGeminiWindow.id))) return;
          election = {
            tab: tab?.id ?? null,
            conversationId: request.conversationId,
            turnId: request.turnId,
            expiresAt: request.expiresAt,
            ...(provider === 'gemini' ? { provider: 'gemini' } : {})
          };
          stopOpenings[request.id] = election;
          await persistLive();
          if (!current()) return;
          if (!tab) {
            // Spend before Chrome awaits; a lost creation reply must not open another tab.
            try {
              const opened = provider === 'gemini'
                ? await createDesktopInputTab(`https://gemini.google.com/app/${encodeURIComponent(request.conversationId)}`, 'gemini', background)
                : await createChatTab(`https://chatgpt.com/c/${encodeURIComponent(request.conversationId)}`, background);
              election.tab = opened.id;
              await persistLive();
            } catch (err) {
              if (provider === 'gemini' && err?.message === 'gemini_owned_window_not_ready') {
                delete stopOpenings[request.id];
                await persistLive();
              }
              throw err;
            }
            return; // the new document must register and adopt its exact native turn first
          }
        }
      }
      if (!tab) return;
      const key = String(tab.id), documentId = tabDocuments[key], navigationEpoch = tabEpochs[key];
      const boundConversation = tabConversations[key];
      const sameBound = provider === 'gemini'
        ? typeof boundConversation === 'string' && boundConversation.toLowerCase() === request.conversationId.toLowerCase()
        : boundConversation === request.conversationId;
      if (!documentId || !sameBound) return;
      const source = { tab: tab.id, documentId, navigationEpoch };
      const latest = await chrome.tabs.get(tab.id);
      const latestId = conversationFromUrl(latest.url);
      const sameLatest = provider === 'gemini'
        ? Boolean(latestId && latestId.toLowerCase() === request.conversationId.toLowerCase())
        : latestId === request.conversationId;
      if (!current() || !ownsDocument(source) || latest.pendingUrl || !sameLatest) return;
      await chrome.tabs.sendMessage(tab.id, { type: 'clf-stop-turn', id: request.id,
        conversationId: request.conversationId, turnId: request.turnId }, { documentId });
    })().catch(() => undefined).finally(() => stopOffers.delete(request.id)));
  }
  await Promise.all(offers);
}

let modelCatalogFlight = null;
let modelCatalogTarget = null;
let pluginRefreshFlight = null;
const MODEL_CATALOG_TARGET_KEY = 'modelCatalogTarget';
function validModelCatalogTarget(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    /^[a-f0-9-]{36}$/i.test(value.nonce || '') && Number.isInteger(value.tab) && value.tab > 0 &&
    typeof value.url === 'string' && value.url.length > 0 && value.url.length <= 4096 &&
    (value.documentId === undefined || (typeof value.documentId === 'string' && value.documentId.length > 0 && value.documentId.length <= 200)) &&
    (value.navigationEpoch === undefined || (Number.isSafeInteger(value.navigationEpoch) && value.navigationEpoch >= 0));
}
/** holzhaker1's #251: the exact picker observation survives MV3 suspension. */
async function holdModelCatalogTarget(target) {
  modelCatalogTarget = target;
  try { await chrome.storage.session.set({ [MODEL_CATALOG_TARGET_KEY]: target }); }
  catch { /* A live worker still owns its in-memory observation; app nonce remains authority. */ }
}
async function currentModelCatalogTarget(nonce) {
  if (modelCatalogTarget) return modelCatalogTarget.nonce === nonce ? modelCatalogTarget : null;
  try {
    const stored = (await chrome.storage.session.get(MODEL_CATALOG_TARGET_KEY))[MODEL_CATALOG_TARGET_KEY];
    // Another request may have acquired custody while storage was read.
    if (modelCatalogTarget) return modelCatalogTarget.nonce === nonce ? modelCatalogTarget : null;
    if (!validModelCatalogTarget(stored) || stored.nonce !== nonce) return null;
    modelCatalogTarget = stored;
    return stored;
  } catch { return null; }
}
async function releaseModelCatalogTarget(nonce) {
  if (modelCatalogTarget?.nonce === nonce) modelCatalogTarget = null;
  try {
    const stored = (await chrome.storage.session.get(MODEL_CATALOG_TARGET_KEY))[MODEL_CATALOG_TARGET_KEY];
    if (validModelCatalogTarget(stored) && stored.nonce === nonce) await chrome.storage.session.remove(MODEL_CATALOG_TARGET_KEY);
  } catch { /* Stale observations still require the app's current nonce and exact document. */ }
}
/**
 * ChatGPT's Plugins settings, under either route. The older shell kept them in a hash
 * (`/#settings/Plugins/plugin_<app>`); the newer one redirects that to a real path
 * (`/settings/plugins-settings/plugin_<app>`), keeping our query, and in English reloads it as
 * `/plugins/plugin_<app>`. Reading only the old form made
 * every helper tab unrecognisable once it landed: measured 2026-09-26, five helper tabs for one
 * request, one more per extension restart, none ever reused or closed.
 */
function pluginSettingsRoute(url) {
  return url.origin === 'https://chatgpt.com' && (
    (url.pathname === '/' && /^#settings\/Plugins(?:\/plugin_asdk_app_[a-zA-Z0-9_-]+)?$/.test(url.hash)) ||
    /^\/(?:settings\/plugins-settings(?:\/plugin_asdk_app_[a-zA-Z0-9_-]+)?|plugins\/plugin_asdk_app_[a-zA-Z0-9_-]+)$/.test(url.pathname));
}
function pluginRefreshMarker(tab) {
  try { const url = new URL(tab?.pendingUrl || tab?.url || ''); return pluginSettingsRoute(url) ? url.searchParams.get('cos-plugin-refresh') : null; } catch { return null; }
}
/**
 * A new CoS project's native ChatGPT Project, created in one helper tab through ChatGPT's own
 * dialog. The tab is in the foreground: the dialog needs a laid-out page, and the person has just
 * added the project. One request at a time; the tab is closed once its request is no longer
 * pending and the page proves it holds nothing of the person's.
 */
let projectCreateFlight = null;
/** A helper the person closed is opened again, but not more often than this. */
const PROJECT_CREATE_REOPEN_MS = 120_000;
function inspectProjectCreates(requests) {
  // An unavailable catalog is not an empty/completed list. Keep the current helper and owner.
  if (!Array.isArray(requests)) return;
  if (projectCreateFlight) return projectCreateFlight;
  // A page that just finished a creation answers after the app has already asked for the next pass,
  // which this flight then turned away; so a flight that asked a page runs one more pass itself, or a
  // second project added right after the first waited for an unrelated wake (measured 2026-10-10).
  let asked = false;
  projectCreateFlight = (async () => {
    const list = requests
      .filter(request => request && /^[a-f0-9-]{36}$/i.test(String(request.id)) && typeof request.name === 'string' && request.name);
    const owner = (await chrome.storage.session.get('projectCreateOwner')).projectCreateOwner;
    if (owner && !list.some(request => request.id === owner.id)) {
      const tab = await chrome.tabs.get(owner.tab).catch(() => null);
      if (tab && !tab.pinned && !tab.pendingUrl) {
        let timer;
        const proof = await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-project-create-state', id: owner.id }).catch(() => null),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]).finally(() => clearTimeout(timer));
        if (proof?.safe === true) await chrome.tabs.remove(tab.id).catch(() => undefined);
      }
      await chrome.storage.session.remove('projectCreateOwner');
    }
    // Not maintenance: the person just added the project, so this opens its helper even when
    // maintenance may not open tabs (browserOnly).
    if (!list.length) return;
    // One at a time: the helper's own request while its page works on it, otherwise the first
    // one nobody holds. A claim whose page is gone (no helper here) does not block the others;
    // it comes back as `requested` when it lapses.
    const owned = owner ? list.find(request => request.id === owner.id) : null;
    if (owned && owned.state !== 'requested') return;
    const request = owned || list.find(candidate => candidate.state === 'requested');
    if (!request) return;
    const mine = owner && owner.id === request.id ? owner : null;
    const tab = mine ? await chrome.tabs.get(mine.tab).catch(() => null) : null;
    if (!tab) {
      // A helper the person closed comes back, at most every two minutes: never a tab on every
      // status pass, and never a request left waiting for good.
      if (mine && Date.now() - (mine.openedAt ?? 0) < PROJECT_CREATE_REOPEN_MS) return;
      const created = await createChatTab(`https://chatgpt.com/projects?cos-project-create=${request.id}`, false);
      await chrome.storage.session.set({ projectCreateOwner: { id: request.id, tab: created.id, openedAt: Date.now() } });
      return;
    }
    let timer;
    try {
      asked = true;
      await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-project-create', request: { id: request.id, name: request.name } }).catch(() => undefined),
        new Promise(resolve => { timer = setTimeout(resolve, 30000); })]);
    } finally { clearTimeout(timer); }
  })().catch(() => undefined).finally(() => { projectCreateFlight = null; if (asked) void maintain(); });
  return projectCreateFlight;
}

function inspectRequestedPluginRefresh(publications, background, browserOnly = false) {
  if (pluginRefreshFlight || !Array.isArray(publications) || !publications.length) return pluginRefreshFlight;
  pluginRefreshFlight = (async () => {
    const pending = await call('/plugin-refresh', { method: 'POST', body: JSON.stringify({ action: 'pending' }) });
    if (!pending.ok || !Array.isArray(pending.data?.requests)) return;
    const requests = pending.data.requests.slice(0, 2);
    const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
    const saved = (await chrome.storage.session.get('pluginRefreshOwner')).pluginRefreshOwner;
    const owner = saved && typeof saved.id === 'string' && Number.isInteger(saved.tab) ? saved : null;
    // A provider SPA transition strips our query. The operation still owns the same
    // tab: preserve that identity across MV3 suspension before inspecting its URL.
    if (owner && requests.some(request => request.id === owner.id)) {
      const current = await chrome.tabs.get(owner.tab).catch(() => null);
      if (!current) return; // A user-closed helper is not permission to reopen it every poll.
      if (pluginRefreshMarker(current) !== owner.id) {
        const url = new URL(current.pendingUrl || current.url || '');
        if (!pluginSettingsRoute(url)) return;
        url.searchParams.set('cos-plugin-refresh', owner.id);
        await chrome.tabs.update(current.id, { url: url.href });
        return;
      }
    }
    for (const tab of tabs) {
      const id = pluginRefreshMarker(tab);
      if (!id || tab.pinned || requests.some(request => request.id === id)) continue;
      let timer;
      const proof = await Promise.race([chrome.tabs.sendMessage(tab.id, { type: 'clf-plugin-refresh-state', id }).catch(() => null), new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]).finally(() => clearTimeout(timer));
      if (proof?.safe !== true) return;
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (current && !current.pinned && !current.pendingUrl && pluginRefreshMarker(current) === id) await chrome.tabs.remove(tab.id);
    }
    if (!requests.length) return;
    const held = tabs.find(tab => requests.some(request => request.id === pluginRefreshMarker(tab)));
    const request = requests.find(request => request.id === pluginRefreshMarker(held)) || requests[0];
    if (!held) {
      if (browserOnly) return;
      try {
        const tab = await createChatTab(request.appId && request.observeOnly !== true
          // Open the native route directly: the retired hash can land on ChatGPT's home page
          // instead of this app's settings, leaving the elected helper unable to inspect it.
          ? `https://chatgpt.com/settings/plugins-settings/plugin_${request.appId}?cos-plugin-refresh=${request.id}`
          // An observation first proves that its enrolled App Id is still visibly installed.
          : `https://chatgpt.com/settings/plugins-settings?cos-plugin-refresh=${request.id}`, background);
        await chrome.storage.session.set({ pluginRefreshOwner: { id: request.id, tab: tab.id } });
      }
      catch {
        // Preserve the pre-claim obligation and expose the failed browser boundary.
        // Swallowing this error made a due request look as if its wake never arrived.
        await call('/plugin-refresh', { method: 'POST', body: JSON.stringify({ action: 'fail', id: request.id, error: 'The background plugin refresh tab could not be created' }) });
      }
      return;
    }
    await chrome.storage.session.set({ pluginRefreshOwner: { id: request.id, tab: held.id } });
    let timer;
    try {
      await Promise.race([chrome.tabs.sendMessage(held.id, { type: 'clf-plugin-refresh', request }), new Promise(resolve => { timer = setTimeout(resolve, 25000); })]);
    } finally { clearTimeout(timer); }
  })().catch(() => undefined).finally(() => { pluginRefreshFlight = null; });
  return pluginRefreshFlight;
}
async function catalogProbe(tabId, nonce) {
  let timer;
  try {
    return await Promise.race([chrome.tabs.sendMessage(tabId, { type: 'clf-model-catalog-state', nonce }), new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })]);
  } catch { return null; } finally { clearTimeout(timer); }
}
function catalogTabNonce(tab) {
  try {
    const url = new URL(tab?.pendingUrl || tab?.url || '');
    const nonce = url.searchParams.get('cos-model-catalog');
    return url.origin === 'https://chatgpt.com' && url.pathname === '/' && /^[a-f0-9-]{36}$/i.test(nonce || '') ? nonce : null;
  } catch { return null; }
}

/** A command-owned opening is authored work, never an idle model-catalog surface. */
function catalogCandidateTab(tab) {
  const custody = discardProtectedTabs[String(tab?.id)];
  return !(custody && custody !== true && commandMarkerId(custody.commandId));
}

function inspectRequestedModels(request) {
  if (modelCatalogFlight) return modelCatalogFlight;
  const intent = connectionEpoch;
  const wanted = request && /^[a-f0-9-]{36}$/i.test(request.nonce) && Number.isFinite(request.expiresAt) && Date.now() < request.expiresAt ? request : null;
  const current = () => wanted && intent === connectionEpoch && token && !disconnected && Date.now() < wanted.expiresAt;
  const waiting = async reason => {
    if (!current()) return;
    // Bounded machine reasons, never page text. Progress cannot publish model choices.
    const known = ['generating', 'input_busy', 'draft', 'attachments', 'composer_missing', 'composer_hidden',
      'inspection_busy', 'page_unreachable', 'page_changed', 'opening', 'inspecting', 'inspection_failed', 'result_unconfirmed', 'picker_unreadable'];
    try { await call('/models', { method: 'POST', body: JSON.stringify({ nonce: wanted.nonce, waiting: known.includes(reason) ? reason : 'inspection_failed' }) }); }
    catch { /* The original app deadline still owns a broken transport. */ }
  };
  let targetNonce = null;
  modelCatalogFlight = (async () => {
    // A worker/resume tab gets command custody before it has a provider conversation. A passive
    // catalog refresh can arrive in the same maintenance pass that created that tab; borrowing
    // its still-loading composer races the bootstrap that owns it. Keep command-owned openings
    // out of discovery until their command custody is released.
    const observed = (await chrome.tabs.query({ url: CHATGPT_TAB_URLS })).filter(catalogCandidateTab);
    const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
    if (wanted && !current()) return;
    if (wanted && owner?.nonce === wanted.nonce && owner.opening) { await waiting('opening'); return; }
    // One request retains its elected tab through MV3 suspension. A missing or
    // navigated-away tab is an unfinished request, never another create instruction.
    if (owner?.nonce === wanted?.nonce && Number.isInteger(owner?.tab) &&
        (owner.handedToInput || !observed.some(tab => tab.id === owner.tab))) { await waiting('page_changed'); return; }
    const tabs = wanted ? observed : observed.filter(tab => catalogTabNonce(tab));
    if (!wanted && !tabs.length) return;
    // Reuse a loaded idle document without navigation. A dedicated helper marker
    // identifies cleanup ownership if its prior request ended before safe retirement.
    tabs.sort((a, b) => Number(!!catalogTabNonce(b)) - Number(!!catalogTabNonce(a)) || a.id - b.id);
    const proofs = await Promise.all(tabs.map(candidate => catalogProbe(candidate.id, catalogTabNonce(candidate))));
    let tab = tabs.find((candidate, index) => proofs[index]?.ready === true &&
      (!owner || owner.nonce !== wanted?.nonce || candidate.id === owner.tab));
    if (wanted && !current()) return;
    if (!wanted && !tab) return;
    if (!tab) {
      // A chat on a model the account no longer lists cannot be read; Refresh opens a fresh page instead.
      const blocked = ['generating', 'input_busy', 'draft', 'attachments', 'composer_hidden', 'picker_unreadable'];
      const proof = owner?.nonce === wanted.nonce ? proofs[tabs.findIndex(candidate => candidate.id === owner.tab)] : proofs[0];
      await waiting(proof?.reason || 'page_unreachable');
      // Only an explicit Refresh may bypass positively identified busy user pages.
      // A missing recorder, hydrating page, retained helper or spent election never
      // grants another tab. One persisted reservation survives repeated clicks/MV3.
      const bypassBusy = wanted.allowOpen === true && tabs.length > 0 &&
        tabs.every((candidate, index) => !catalogTabNonce(candidate) && proofs[index]?.ready === false && blocked.includes(proofs[index]?.reason));
      if (!current() || wanted.allowOpen === false || owner?.nonce === wanted.nonce || (tabs.length && !bypassBusy)) return;
      await chrome.storage.session.set({ modelCatalogOwner: { nonce: wanted.nonce, opening: true } });
      if (!current()) return;
      tab = await createChatTab(`https://chatgpt.com/?cos-model-catalog=${wanted.nonce}`, true);
      await chrome.storage.session.set({ modelCatalogOwner: { nonce: wanted.nonce, tab: tab.id } });
      await chrome.tabs.update(tab.id, { autoDiscardable: false });
      await waiting('opening');
      return;
    }
    // Keep the elected warm document for another discovery or the first authored
    // input. Only redundant empty helpers retire; borrowed user documents never do.
    const retireCatalogTabs = async () => {
      for (const candidate of tabs) {
        if (candidate.id === tab.id || candidate.pinned || !catalogTabNonce(candidate) || candidate.pendingUrl) continue;
        const source = { tab: candidate.id, documentId: tabDocuments[String(candidate.id)], navigationEpoch: tabEpochs[String(candidate.id)] };
        if (!ownsDocument(source)) continue;
        try {
          let timer;
          const proof = await Promise.race([
            chrome.tabs.sendMessage(candidate.id, { type: 'clf-tab-close-check', conversationId: null }, { documentId: source.documentId }),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); })
          ]).finally(() => clearTimeout(timer));
          const latest = await chrome.tabs.get(candidate.id);
          if (proof?.safe !== true || proof.conversationId !== null || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source) ||
            latest.pinned || latest.pendingUrl || latest.url !== candidate.url) continue;
          await chrome.tabs.remove(candidate.id);
        } catch { /* Busy, drafting or changed documents keep their tab for ordinary maintenance. */ }
      }
    };
    if (!wanted) { await retireCatalogTabs(); return; }
    const held = { ...(owner?.nonce === wanted.nonce ? owner : {}), nonce: wanted.nonce, tab: tab.id };
    await chrome.storage.session.set({ modelCatalogOwner: held });
    const send = async (message, documentId) => {
      let timer;
      try {
        return await Promise.race([
          documentId ? chrome.tabs.sendMessage(tab.id, message, { documentId }) : chrome.tabs.sendMessage(tab.id, message),
          // The app's deadline already bounds this non-blocking flight. A separate
          // 35-second cutoff discarded exact observation custody while a slow native
          // version scan was still running, making its later valid result unreceivable.
          new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, wanted.expiresAt - Date.now())); })
        ]);
      } finally { clearTimeout(timer); }
    };
    targetNonce = wanted.nonce;
    const key = String(tab.id);
    await holdModelCatalogTarget({ tab: tab.id, nonce: wanted.nonce, url: tab.url || tab.pendingUrl,
      ...(typeof tabDocuments[key] === 'string' ? { documentId: tabDocuments[key] } : {}),
      ...(Number.isSafeInteger(tabEpochs[key]) ? { navigationEpoch: tabEpochs[key] } : {}) });
    if (intent !== connectionEpoch || !token || disconnected || Date.now() >= wanted.expiresAt) return;
    // Bounded and never failing, like every lease change: another tab's pending release must not end this
    // inspection (CodeRabbit on #2027).
    await renderingLeases(() => activeTabs?.set(`catalog:${wanted.nonce}`, [tab]));
    await waiting('inspecting');
    if (!current()) return;
    const inspected = await send({ type: 'clf-model-catalog', nonce: wanted.nonce, expiresAt: wanted.expiresAt });
    // Work->Chat is an in-document transition owned by the content script.
    // Failure never grants navigation to New Chat or a replacement helper tab.
    if (inspected === true || inspected?.ok === true) await retireCatalogTabs();
    else await waiting(inspected?.reason || 'result_unconfirmed');
  })().catch(() => waiting('inspection_failed')).finally(async () => {
    if (targetNonce) await renderingLeases(() => activeTabs?.set(`catalog:${targetNonce}`, []));
    if (targetNonce) await releaseModelCatalogTarget(targetNonce);
    modelCatalogFlight = null;
  });
  return modelCatalogFlight;
}

const PASSIVE_GEMINI_CATALOG_INTERVAL_MS = 10 * 60 * 1000;
let geminiModelCatalogFlight = null;
let geminiDesktopInputPending = false;
let lastPassiveGeminiCatalogAt = 0;
function inspectRequestedGeminiModels(request) {
  if (!mainGeminiGrantPresent() || geminiModelCatalogFlight || geminiDesktopInputPending) return geminiModelCatalogFlight;
  const intent = connectionEpoch, grant = geminiMainGrant;
  const wanted = request && /^[a-f0-9-]{36}$/i.test(request.nonce) && Number.isFinite(request.expiresAt) && Date.now() < request.expiresAt ? request : null;
  if (wanted && wanted.slotId && grant.slotId && grant.slotId !== wanted.slotId) return Promise.resolve();
  if (!wanted && Date.now() - lastPassiveGeminiCatalogAt < PASSIVE_GEMINI_CATALOG_INTERVAL_MS) return Promise.resolve();
  const current = () => !geminiDesktopInputPending && intent === connectionEpoch && token && !disconnected && mainGeminiGrantPresent() && geminiMainGrant === grant &&
    (!wanted || Date.now() < wanted.expiresAt);
  const waiting = async reason => {
    if (!wanted || !current()) return;
    const known = ['generating', 'input_busy', 'draft', 'attachments', 'composer_missing', 'composer_hidden',
      'inspection_busy', 'page_unreachable', 'page_changed', 'opening', 'inspecting', 'inspection_failed', 'result_unconfirmed', 'picker_unreadable'];
    try {
      await call('/gemini/models', { method: 'POST', body: JSON.stringify({ nonce: wanted.nonce, waiting: known.includes(reason) ? reason : 'inspection_failed' }) });
    } catch { /* App deadline bounds broken transport. */ }
  };
  geminiModelCatalogFlight = (async () => {
    let owned = await verifiedGeminiOwnedWindow();
    if (!owned && typeof autoAdoptCleanMainGeminiWindow === 'function') {
      owned = await autoAdoptCleanMainGeminiWindow().catch(() => null);
    }
    if (!current()) return;
    // Include pending about:blank -> /app navigations, which a URL-filtered
    // Chrome query can miss before commit. A missed helper is not authority
    // to create another tab.
    const queried = await (typeof queryTabsCached === 'function' ? queryTabsCached({}) : chrome.tabs.query({})).catch(() => null);
    if (!Array.isArray(queried) || !owned) { await waiting('page_unreachable'); return; }
    const helperNonce = tab => {
      try {
        const url = new URL(tab.pendingUrl || tab.url);
        const nonce = url.searchParams.get('cos-gemini-catalog');
        return url.origin === 'https://gemini.google.com' && /^\/app\/?$/.test(url.pathname) && /^[a-f0-9-]{36}$/i.test(nonce || '') ? nonce : null;
      } catch { return null; }
    };
    const candidates = queried.filter(tab => catalogCandidateTab(tab) && !tab.pinned && !tab.incognito &&
      !tab.discarded && !tab.frozen && !tab.pendingUrl && isGeminiUrl(tab.url) &&
      isNewChatUrl(tab.url) && tab.windowId === owned.id && geminiOwnedTabIds.includes(tab.id) &&
      !Object.values(inputOpenings).some(row => row.tab === tab.id) &&
      !new URL(tab.url).searchParams.has('cos-input') && !new URL(tab.url).searchParams.has('clf'))
      .sort((a, b) => Number(!!helperNonce(b)) - Number(!!helperNonce(a)) || a.id - b.id);
    let owner = (await chrome.storage.session.get('geminiModelCatalogOwner').catch(() => ({}))).geminiModelCatalogOwner;
    if (!current()) return;
    if (wanted && owner?.opening) {
      const recovered = queried.filter(tab => helperNonce(tab) === owner.nonce);
      // Adopt an exact surviving helper after a service-worker restart; never
      // grant a second creation on a lost or ambiguous opening result.
      if (recovered.length === 1 && candidates.some(tab => tab.id === recovered[0].id)) {
        owner = { nonce: owner.nonce, tab: recovered[0].id };
        await chrome.storage.session.set({ geminiModelCatalogOwner: owner });
      } else if (recovered.length) { await waiting('opening'); return; }
    }
    const probes = await Promise.all(candidates.map(candidate => tabReply(candidate.id, { type: 'clf-gemini-model-catalog-state' }).catch(() => null)));
    let tab = candidates.find((candidate, index) => probes[index]?.ready === true &&
      (!wanted || !owner || owner.nonce !== wanted.nonce || !Number.isInteger(owner.tab) || candidate.id === owner.tab));
    if (!current()) return;
    if (!tab) {
      if (!wanted) return;
      const firstReason = probes.find(p => p?.reason)?.reason || 'page_unreachable';
      await waiting(firstReason);
      const blocked = ['generating', 'input_busy', 'draft', 'attachments', 'composer_hidden', 'picker_unreadable'];
      // A pending/unreachable helper is not evidence that it disappeared.
      // Repeated Refresh must not leave one catalog tab per nonce.
      const existingHelper = queried.some(row => !!helperNonce(row));
      const canOpen = wanted.allowOpen === true && !owner?.opening && owner?.nonce !== wanted.nonce && !existingHelper &&
        (!candidates.length || candidates.every((_, index) => probes[index]?.ready === false && blocked.includes(probes[index]?.reason)));
      if (!canOpen || !current()) return;
      if (!owned || !geminiWindowReady(owned) || !current()) return;
      await chrome.storage.session.set({ geminiModelCatalogOwner: { nonce: wanted.nonce, opening: true } });
      if (!current()) {
        await chrome.storage.session.remove('geminiModelCatalogOwner');
        return;
      }
      const created = await chrome.tabs.create({
        windowId: owned.id,
        url: `https://gemini.google.com/app?cos-gemini-catalog=${encodeURIComponent(wanted.nonce)}`,
        active: true
      }).catch(() => null);
      if (Number.isInteger(created?.id) && created.windowId === owned.id) {
        await syncGeminiOwnedTab(created.id, owned.id, true);
        await chrome.storage.session.set({ geminiModelCatalogOwner: { nonce: wanted.nonce, tab: created.id } }).catch(() => undefined);
        await chrome.tabs.update(created.id, { autoDiscardable: false }).catch(() => undefined);
        await waiting('opening');
      }
      return;
    }
    if (!wanted) lastPassiveGeminiCatalogAt = Date.now();
    if (wanted) {
      await chrome.storage.session.set({ geminiModelCatalogOwner: { nonce: wanted.nonce, tab: tab.id } }).catch(() => undefined);
      const docId = tabDocuments[String(tab.id)];
      if (docId && typeof ensureMainGeminiTabRendering === 'function') {
        await ensureMainGeminiTabRendering({ tab: tab.id, documentId: docId, navigationEpoch: tabEpochs[String(tab.id)] }, `gemini-catalog:${wanted.nonce}`).catch(() => false);
      }
      await waiting('inspecting');
      if (!current()) return;
      const inspected = await tabReply(tab.id, { type: 'clf-gemini-model-catalog', nonce: wanted.nonce, expiresAt: wanted.expiresAt, rules: geminiDomRules }, undefined, Math.max(3000, wanted.expiresAt - Date.now()));
      if (!(inspected === true || inspected?.ok === true)) await waiting(inspected?.reason || 'result_unconfirmed');
    } else {
      await tabReply(tab.id, { type: 'clf-gemini-model-catalog', passive: true }, undefined, 6000).catch(() => null);
    }
  })().catch(() => waiting('inspection_failed')).finally(() => {
    geminiModelCatalogFlight = null;
    // A waiting authored input already won priority. Wake the same serialized maintenance
    // path once, after the flight releases it; do not bypass grant/election or replay Send.
    if (geminiDesktopInputPending && intent === connectionEpoch && token && !disconnected &&
        geminiMainGrant === grant && mainGeminiGrantPresent()) void maintain(true).catch(() => undefined);
  });
  return geminiModelCatalogFlight;
}

let geminiUsageFlight = null;
let geminiUsageActiveNonce = null;
let pendingGeminiUsageNonce = null;
let pendingGeminiUsageRequest = null;
function inspectRequestedGeminiUsage(request) {
  const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
  if (!isStaging && !mainGeminiGrantPresent()) return geminiUsageFlight || Promise.resolve();
  const wanted = request && typeof request === 'object' &&
    typeof request.nonce === 'string' && /^[a-f0-9-]{36}$/i.test(request.nonce) &&
    Number.isFinite(request.expiresAt) && Date.now() < request.expiresAt
    ? request : null;
  if (!wanted) return geminiUsageFlight || Promise.resolve();
  const intent = connectionEpoch, grant = geminiMainGrant;
  if (!isStaging && wanted.slotId && grant?.slotId && grant.slotId !== wanted.slotId) {
    return geminiUsageFlight || Promise.resolve();
  }
  if (geminiUsageFlight) {
    if (wanted.nonce !== geminiUsageActiveNonce && wanted.nonce !== pendingGeminiUsageNonce) {
      pendingGeminiUsageNonce = wanted.nonce;
      pendingGeminiUsageRequest = wanted;
    }
    return geminiUsageFlight.then(() => geminiUsageFlight);
  }
  geminiUsageActiveNonce = wanted.nonce;
  if (pendingGeminiUsageNonce === wanted.nonce) {
    pendingGeminiUsageNonce = null;
    pendingGeminiUsageRequest = null;
  }
  const current = () => intent === connectionEpoch && token && !disconnected &&
    (isStaging || (mainGeminiGrantPresent() && geminiMainGrant === grant)) &&
    Date.now() < wanted.expiresAt;
  geminiUsageFlight = (async () => {
    let createdTabId = null;
    let owned = null;
    if (!isStaging) {
      owned = await verifiedGeminiOwnedWindow();
      if (!owned && typeof autoAdoptCleanMainGeminiWindow === 'function') {
        owned = await autoAdoptCleanMainGeminiWindow().catch(() => null);
      }
      if (!current() || !owned || !Number.isInteger(owned.id)) return;
    }
    try {
      const queried = await (typeof queryTabsCached === 'function' ? queryTabsCached({}) : chrome.tabs.query({})).catch(() => null);
      if (!Array.isArray(queried) || !current()) return;
      const nonceParam = `cos-gemini-usage=${encodeURIComponent(wanted.nonce)}`;
      const targetUrl = `https://gemini.google.com/usage?${nonceParam}`;
      let reusedTab = false;
      let updateHelperUrl = null;
      let tab = queried.find(candidate => candidate && Number.isInteger(candidate.id) &&
        !candidate.pinned && !candidate.incognito && !candidate.discarded && !candidate.frozen &&
        !candidate.pendingUrl && isGeminiUsageUrl(candidate.url) &&
        !String(candidate.url || '').includes('cos-gemini-usage=') &&
        (isStaging || (candidate.windowId === owned.id && geminiOwnedTabIds.includes(candidate.id))));
      if (tab) {
        reusedTab = true;
      } else {
        const existingHelper = queried.find(candidate => candidate && Number.isInteger(candidate.id) &&
          !candidate.pinned && !candidate.incognito &&
          (isStaging || candidate.windowId === owned.id) &&
          String(candidate.pendingUrl || candidate.url || '').includes('cos-gemini-usage='));
        if (existingHelper) {
          tab = existingHelper;
          const helperUrl = String(existingHelper.pendingUrl || existingHelper.url || '');
          if (!helperUrl.includes(nonceParam)) {
            updateHelperUrl = targetUrl;
          }
        } else {
          const created = await chrome.tabs.create({
            ...(owned && Number.isInteger(owned.id) ? { windowId: owned.id } : {}),
            url: targetUrl,
            active: false
          }).catch(() => null);
          if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
          if (!Number.isInteger(created?.id)) return;
          createdTabId = created.id;
          if (owned && Number.isInteger(owned.id) && created.windowId === owned.id && typeof syncGeminiOwnedTab === 'function') {
            await syncGeminiOwnedTab(created.id, owned.id, true);
          }
          tab = created;
        }
      }
      let prevDocId = null;
      let prevEpoch = null;
      let sawReloadLoading = false;
      const shouldUpdateUrl = Boolean(updateHelperUrl && typeof chrome.tabs?.update === 'function');
      const shouldReload = !shouldUpdateUrl && Boolean((reusedTab || updateHelperUrl) && typeof chrome.tabs?.reload === 'function');
      if (shouldUpdateUrl || shouldReload) {
        prevDocId = tabDocuments[String(tab.id)] || null;
        prevEpoch = tabEpochs[String(tab.id)];
        const triggered = shouldUpdateUrl
          ? await chrome.tabs.update(tab.id, { url: updateHelperUrl }).then(() => true, () => false)
          : await chrome.tabs.reload(tab.id).then(() => true, () => false);
        if (shouldUpdateUrl && typeof invalidateTabsCache === 'function') invalidateTabsCache();
        if (triggered) {
          const reloadGraceDeadline = Math.min(Date.now() + 500, wanted.expiresAt);
          let check = await chrome.tabs.get(tab.id).catch(() => null);
          while (current() && Date.now() < reloadGraceDeadline && check &&
                 check.status !== 'loading' && !check.pendingUrl &&
                 !(shouldUpdateUrl && String(check.url || '').includes(nonceParam)) &&
                 prevDocId && tabDocuments[String(tab.id)] === prevDocId &&
                 tabEpochs[String(tab.id)] === prevEpoch) {
            await new Promise(resolve => setTimeout(resolve, 100));
            check = await chrome.tabs.get(tab.id).catch(() => null);
          }
          if (check && (check.status === 'loading' || check.pendingUrl)) sawReloadLoading = true;
        }
      }
      const loadDeadline = Math.min(Date.now() + 4000, wanted.expiresAt);
      let latest = await chrome.tabs.get(tab.id).catch(() => null);
      while (current() && Date.now() < loadDeadline && latest &&
             (latest.pendingUrl || latest.status === 'loading' || !tabDocuments[String(tab.id)])) {
        if (latest.pendingUrl || latest.status === 'loading') sawReloadLoading = true;
        await new Promise(resolve => setTimeout(resolve, 150));
        latest = await chrome.tabs.get(tab.id).catch(() => null);
      }
      if (sawReloadLoading && prevDocId && tabDocuments[String(tab.id)] === prevDocId && tabEpochs[String(tab.id)] === prevEpoch) {
        const docDeadline = Math.min(Date.now() + 1000, wanted.expiresAt);
        while (current() && Date.now() < docDeadline &&
               tabDocuments[String(tab.id)] === prevDocId && tabEpochs[String(tab.id)] === prevEpoch) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      if (!current() || !latest || !isGeminiUsageUrl(latest.url)) return;
      const docId = tabDocuments[String(tab.id)];
      if (!isStaging && docId && latest.active !== true && typeof ensureMainGeminiTabRendering === 'function') {
        await ensureMainGeminiTabRendering(
          { tab: tab.id, documentId: docId, navigationEpoch: tabEpochs[String(tab.id)] },
          `gemini-usage:${wanted.nonce}`,
          { activate: false }
        ).catch(() => false);
      }
      if (!current()) return;
      const replyTimeout = Math.max(1500, Math.min(6000, wanted.expiresAt - Date.now()));
      await tabReply(
        tab.id,
        { type: 'clf-gemini-usage-inspect', nonce: wanted.nonce, expiresAt: wanted.expiresAt },
        docId ? { documentId: docId } : undefined,
        replyTimeout
      ).catch(() => null);
    } finally {
      releaseDesktopInputRenderScope(`gemini-usage:${wanted.nonce}`);
      if (Number.isInteger(createdTabId)) {
        try {
          const finalTab = await chrome.tabs.get(createdTabId).catch(() => null);
          const finalUrl = String(finalTab?.pendingUrl || finalTab?.url || '');
          if (finalTab && !finalTab.pinned && finalUrl.includes('cos-gemini-usage=')) {
            await chrome.tabs.remove(createdTabId).catch(() => undefined);
          }
        } catch { /* Helper tab already closed or navigated away. */ }
      }
    }
  })().catch(() => undefined).finally(() => {
    geminiUsageFlight = null;
    geminiUsageActiveNonce = null;
    const nextRequest = pendingGeminiUsageRequest;
    pendingGeminiUsageNonce = null;
    pendingGeminiUsageRequest = null;
    if (nextRequest && Number.isFinite(nextRequest.expiresAt) && Date.now() < nextRequest.expiresAt) {
      void inspectRequestedGeminiUsage(nextRequest);
    }
  });
  return geminiUsageFlight;
}

let maintenanceFlight = null;
let maintenanceAgain = false;
let wakeSocket = null;
let stagingWakeReconnectTimer = null;
let stagingWakeReconnectAttempts = 0;
// MV3 service workers require static imports; import() rejects before registration.
// Instantiate the backend only on hosts exposing Chrome's debugger API.
// Credentials stay in call(); pages/content scripts cannot submit browser commands.
let browserController;
function getBrowserController() {
  if (!globalThis.chrome?.debugger) return Promise.resolve(null);
  browserController ||= Promise.resolve(createBrowserControl(chrome, call,
    (tabId, url, caller) => {
      const conversation = conversationFromUrl(url);
      return activeTabs?.owns(tabId) || Boolean(conversation && (conversation === caller || discardProtectedTabs[String(tabId)]));
    }));
  return browserController;
}
function pumpBrowserControl() {
  if (isDedicatedGeminiCompanion()) return Promise.resolve();
  return getBrowserController().then(controller => controller?.pump());
}
globalThis.chrome?.debugger?.onEvent.addListener((source, method, params) => {
  void getBrowserController().then(controller => controller?.event(source, method, params)).catch(() => undefined);
});
globalThis.chrome?.debugger?.onDetach.addListener((source, reason) => {
  void activeTabs?.detached(source, reason).catch(() => undefined);
  void getBrowserController().then(controller => controller?.detached(source)).catch(() => undefined);
});
const ACTIVITY_WAKE_BURST = 6;
const ACTIVITY_WAKE_INTERVAL_MS = 200;
const ACTIVITY_WAKE_QUEUE_CAP = 64;
let activityWakeTokens = ACTIVITY_WAKE_BURST;
let activityWakeLastRefillAt = 0;
let activityWakeDrainTimer = null;
let activityWakeEpoch = 0;
const pendingActivityWakeTabs = new Map();

function resetActivityWakeLimiter() {
  activityWakeEpoch += 1;
  if (activityWakeDrainTimer !== null) {
    clearTimeout(activityWakeDrainTimer);
    activityWakeDrainTimer = null;
  }
  pendingActivityWakeTabs.clear();
  activityWakeTokens = ACTIVITY_WAKE_BURST;
  activityWakeLastRefillAt = 0;
}

function closeWakeSocket() {
  if (stagingWakeReconnectTimer !== null) {
    clearTimeout(stagingWakeReconnectTimer);
    stagingWakeReconnectTimer = null;
  }
  resetActivityWakeLimiter();
  const previous = wakeSocket; wakeSocket = null;
  if (previous) previous.close();
}
/** One fast, authenticated handout before a potentially slow maintenance pass. */
async function collectWakePlacement() {
  // A dedicated production Gemini POST carries the native browser's Origin
  // for the existing strict tier/profile verifier. Simple GETs can omit it.
  // Keep staging and ordinary un-enrolled companions on their prior GET path.
  await load();
  if (!mainGeminiGrantPresent() && isDedicatedGeminiCompanion() && typeof restoreMainGeminiGrant === 'function') {
    await restoreMainGeminiGrant(true).catch(() => undefined);
  }
  if (isDedicatedGeminiCompanion() && !mainGeminiGrantPresent()) return;
  const mainGemini = mainGeminiGrantPresent();
  const grant = geminiMainGrant;
  const epoch = connectionEpoch;
  let ownedWindow = mainGemini ? await verifiedGeminiOwnedWindow() : null;
  if (mainGemini && !ownedWindow && typeof autoAdoptCleanMainGeminiWindow === 'function') {
    ownedWindow = await autoAdoptCleanMainGeminiWindow().catch(() => null);
  }
  const windowReady = mainGemini && geminiWindowReady(ownedWindow);
  const current = () => epoch === connectionEpoch && !disconnected && (!mainGemini || grant === geminiMainGrant);
  if (!current()) return;
  const reply = await call('/placement/poll', {
    method: mainGemini ? 'POST' : 'GET',
    ...(mainGemini ? { body: JSON.stringify({ windowReady, claimPlacement: true }) } : {}),
    isCurrent: current,
    timeoutMs: 8_000
  });
  if (PORTS.length === 1 && PORTS[0] === 48765)
    console.info('gemini-staging: wake placement poll', { status: reply.status, hasPlacement: Boolean(reply.data?.placement), error: reply.error || null });
  if (!reply.ok || !current()) return;
  const revivals = mainGemini && Array.isArray(reply.data?.revivals)
    ? reply.data.revivals.slice(0, 16).filter(entry => isMainGeminiRevival(entry?.conversationId)) : [];
  // The wake is an existing inert marker. Route it through the same durable
  // recovery path without waiting for status, archive, or bootstrap work.
  if (revivals.length) void acceptBrowserRevivals({ revivals })
    .then(accepted => accepted ? recoverDeferredRevivals() : undefined)
    .catch(() => undefined);
  const placement = reply.data?.placement;
  if (mainGemini && placement?.claimRequired === true) {
    // No tab until MAIN has spent this exact offer, inside the serialized
    // window-opening path. Lost offers are harmless; a lost claim response
    // is uncertain and must never trigger another native opening.
    await serializeMainGeminiPlacement(() => placeMainGeminiWorker(placement, placement.id, null, async () => {
      if (!current()) return false;
      const claimed = await call('/placement/poll', {
        method: 'POST', body: JSON.stringify({ windowReady: true, claimId: placement.id }),
        isCurrent: current, timeoutMs: 8_000
      });
      const accepted = claimed.data?.placement;
      return current() && claimed.ok && accepted?.id === placement.id &&
        accepted.provider === 'gemini' && accepted.model === placement.model &&
        accepted.reasoningEffort === placement.reasoningEffort && accepted.claimRequired !== true;
    }));
  } else if (placement) await placeSuccessorChat(placement, null);
}

function takeActivityWakeToken(now = Date.now()) {
  if (activityWakeLastRefillAt === 0) activityWakeLastRefillAt = now;
  else if (now > activityWakeLastRefillAt) {
    const gained = Math.floor((now - activityWakeLastRefillAt) / ACTIVITY_WAKE_INTERVAL_MS);
    if (gained > 0) {
      activityWakeTokens = Math.min(ACTIVITY_WAKE_BURST, activityWakeTokens + gained);
      activityWakeLastRefillAt += gained * ACTIVITY_WAKE_INTERVAL_MS;
    }
  }
  if (activityWakeTokens <= 0) return false;
  activityWakeTokens -= 1;
  return true;
}

function dispatchActivityWakeToTab(id, target) {
  if (disconnected || typeof chrome.tabs?.sendMessage !== 'function') return;
  const message = target ? { type: 'clf-activity-wake', conversationId: target } : { type: 'clf-activity-wake' };
  try {
    void chrome.tabs.sendMessage(id, message).catch(() => undefined);
  } catch {
    // Tab may be navigating/unloading; ordinary fallback polling still delivers.
  }
}

function drainActivityWakeTabs() {
  activityWakeDrainTimer = null;
  if (disconnected || typeof chrome.tabs?.sendMessage !== 'function') {
    resetActivityWakeLimiter();
    return;
  }
  while (pendingActivityWakeTabs.size > 0 && takeActivityWakeToken()) {
    const next = pendingActivityWakeTabs.entries().next().value;
    if (!next) break;
    const [tabId, target] = next;
    pendingActivityWakeTabs.delete(tabId);
    dispatchActivityWakeToTab(tabId, target);
  }
  if (pendingActivityWakeTabs.size > 0) {
    const now = Date.now();
    const waitMs = activityWakeLastRefillAt === 0
      ? ACTIVITY_WAKE_INTERVAL_MS
      : Math.max(1, ACTIVITY_WAKE_INTERVAL_MS - (now - activityWakeLastRefillAt));
    activityWakeDrainTimer = setTimeout(drainActivityWakeTabs, waitMs);
  }
}

function queueActivityWakeTab(id, target) {
  if (pendingActivityWakeTabs.size === 0 && takeActivityWakeToken()) {
    dispatchActivityWakeToTab(id, target);
    return;
  }
  if (pendingActivityWakeTabs.has(id)) {
    const prev = pendingActivityWakeTabs.get(id);
    pendingActivityWakeTabs.set(id, prev === target ? target : null);
  } else {
    if (pendingActivityWakeTabs.size >= ACTIVITY_WAKE_QUEUE_CAP) {
      const oldest = pendingActivityWakeTabs.keys().next().value;
      if (oldest !== undefined) pendingActivityWakeTabs.delete(oldest);
    }
    pendingActivityWakeTabs.set(id, target);
  }
  if (activityWakeDrainTimer === null) {
    const now = Date.now();
    const waitMs = activityWakeLastRefillAt === 0
      ? ACTIVITY_WAKE_INTERVAL_MS
      : Math.max(1, ACTIVITY_WAKE_INTERVAL_MS - (now - activityWakeLastRefillAt));
    activityWakeDrainTimer = setTimeout(drainActivityWakeTabs, waitMs);
  }
}

/** Unions registry-known tab IDs with matching open ChatGPT/Gemini tabs (discovering unregistered tabs). */
async function unionQueriedChatGptTabs(knownIds, target = null) {
  let queried = [];
  if (typeof chrome.tabs?.query === 'function') {
    try {
      const urls = PORTS.length === 1 && PORTS[0] === 48765
        ? CHAT_TAB_URLS
        : isDedicatedGeminiCompanion() ? GEMINI_TAB_URLS : CHATGPT_TAB_URLS;
      const discovered = await chrome.tabs.query({ url: urls });
      queried = discovered
        .filter((tab) => tab && typeof tab.id === 'number' && Number.isInteger(tab.id) &&
          (!target || conversationFromUrl(tab.url) === target))
        .map((tab) => tab.id);
    } catch {
      queried = [];
    }
  }
  return [...new Set([...knownIds, ...queried])];
}

/** Wakes matching open ChatGPT tab(s) so `/activity` reacts without waiting for the poll timer. */
async function notifyActivityTabs(conversationId) {
  const epoch = activityWakeEpoch;
  await load();
  if (disconnected || epoch !== activityWakeEpoch || typeof chrome.tabs?.sendMessage !== 'function') return;
  const target = conversationId ? cleanConversationId(conversationId) : null;
  if (conversationId && !target) return;
  const known = Object.entries(tabConversations)
    .filter(([, value]) => !target || cleanConversationId(value) === target)
    .map(([key]) => Number(key))
    .filter((id) => Number.isInteger(id));
  const tabIds = await unionQueriedChatGptTabs(known, target);
  if (disconnected || epoch !== activityWakeEpoch || typeof chrome.tabs?.sendMessage !== 'function') return;
  for (const id of tabIds) queueActivityWakeTab(id, target);
}
function connectWakeSocket() {
  if (!token || disconnected || !port || typeof WebSocket === 'undefined') return;
  // Which copy this is, never a credential: the token goes in the first message, below.
  const url = `ws://127.0.0.1:${port}/wake?host=${globalThis.__cosBrowserWorker ? 'cos' : 'browser'}`;
  if (wakeSocket?.url === url && wakeSocket.readyState <= 1) return;
  closeWakeSocket();
  const connection = new WebSocket(url);
  wakeSocket = connection;
  connection.onopen = () => {
    if (wakeSocket !== connection || !token || disconnected) { connection.close(); return; }
    // Pairing credentials never enter a URL, content script or page.
    connection.send(token);
  };
  connection.onmessage = (event) => {
    if (wakeSocket !== connection) return;
    stagingWakeReconnectAttempts = 0;
    if (event.data === 'ping') connection.send('pong');
    else if (event.data === 'browser-control') void pumpBrowserControl().catch(() => undefined);
    else if (event.data === 'wake') {
      void collectWakePlacement().catch(() => undefined);
      void pumpBrowserControl().catch(() => undefined);
      void maintain(true).catch(() => undefined);
    } else if (event.data === 'activity') {
      void notifyActivityTabs(null).catch(() => undefined);
    } else if (typeof event.data === 'string' && event.data.startsWith('activity:')) {
      void notifyActivityTabs(event.data.slice('activity:'.length)).catch(() => undefined);
    }
  };
  connection.onerror = () => connection.close();
  connection.onclose = () => {
    if (wakeSocket === connection) {
      wakeSocket = null;
      resetActivityWakeLimiter();
      commandRenderScopes.clear();
      void activeTabs?.revoke().catch(() => undefined);
      // MV3 may close an authenticated wake socket between worker enqueue and delivery.
      // Reattach the *same* paired extension with exponential backoff (1s -> 30s) so live
      // wakes recover immediately without waiting up to 30s for the maintenance alarm,
      // and without ever opening a new Chrome window or tab.
      if (token && !disconnected && stagingWakeReconnectTimer === null) {
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(stagingWakeReconnectAttempts++, 5));
        stagingWakeReconnectTimer = setTimeout(() => {
          stagingWakeReconnectTimer = null;
          if (!wakeSocket && token && !disconnected) connectWakeSocket();
        }, delay);
      }
    }
  };
}
async function applyRequestedBrowserPreferences(request) {
  if (!request || !/^[a-f0-9-]{36}$/i.test(request.nonce) || !Number.isFinite(request.expiresAt) ||
      request.expiresAt <= Date.now() || request.expiresAt > Date.now() + 70000 || !request.patch ||
      Object.keys(request.patch).some(key => !['overwrite', 'durations'].includes(key) || typeof request.patch[key] !== 'boolean')) return;
  const key = 'browserPreferenceReceipt';
  const stored = await chrome.storage.session.get(key);
  let receipt = stored[key];
  if (!receipt || receipt.nonce !== request.nonce) {
    // Reserve before the write: a worker crash must not replay an ambiguous change
    // over a newer popup choice. Report uncertainty through this same request.
    receipt = { nonce: request.nonce, values: null, error: 'The previous preference write was not confirmed. Refresh before changing it again.' };
    await chrome.storage.session.set({ [key]: receipt });
    try {
      const patch = {};
      if (typeof request.patch.overwrite === 'boolean') patch.renderStreamEnabled = request.patch.overwrite;
      if (typeof request.patch.durations === 'boolean') patch.showStreamTimes = request.patch.durations;
      if (Object.keys(patch).length) await chrome.storage.local.set(patch);
      const actual = await chrome.storage.local.get(['renderStreamEnabled', 'showStreamTimes']);
      receipt = { nonce: request.nonce, values: { overwrite: actual.renderStreamEnabled !== false, durations: actual.showStreamTimes === true } };
      await chrome.storage.session.set({ [key]: receipt });
      if (request.patch.overwrite === true) await HANDLERS.overwriteNow();
    } catch {
      receipt = { nonce: request.nonce, values: null, error: 'The extension could not confirm its saved preferences. Refresh before retrying.' };
      await chrome.storage.session.set({ [key]: receipt });
    }
  }
  await call('/browser/preferences', { method: 'POST', body: JSON.stringify(receipt) });
}

/** A marked start page this old, for a message or command the app no longer lists, is left over. */
const LEFTOVER_OPENING_MS = 5 * 60_000;
/**
 * Closes a start page this extension opened for a new chat's first message, or for a worker or
 * handoff command, once the app no longer lists that message or command at all. The cancel path
 * closes a message's page through its own entry, but a claim that outlived a change of ChatGPT
 * browser and an app restart left one on ChatGPT's start page for 13 hours, and a worker that
 * failed before its first message left its page behind (2.1.41 bug hunt). Only an old, inactive,
 * unpinned page closes, and only when the page proves it untouched: its own marker, no chat,
 * nothing typed, attached or sent.
 */
async function closeLeftoverOpenings(tabs, listed, handed, liveCommands = null) {
  const bgWin = await storedBackgroundWindow().catch(() => null);
  const activeSafeInBg = candidate => !candidate.active || (Boolean(bgWin) && candidate.windowId === bgWin.id && bgWin.focused !== true);
  for (const tab of tabs) {
    if (!Number.isInteger(tab.id) || tab.pinned || !activeSafeInBg(tab) || tab.pendingUrl || conversationFromUrl(tab.url)) continue;
    if (!Number.isFinite(tab.lastAccessed) || Date.now() - tab.lastAccessed < LEFTOVER_OPENING_MS) continue;
    let id = null, command = null;
    try {
      const url = new URL(tab.url || '');
      if (url.origin !== 'https://chatgpt.com') continue;
      const hash = new URLSearchParams(url.hash.slice(1));
      id = url.searchParams.get('cos-input') || hash.get('cos-input');
      command = url.searchParams.get('clf') || hash.get('clf');
    } catch { continue; }
    const leftoverInput = !!id && /^[a-f0-9-]{36}$/i.test(id) && !listed.has(id) && !handed.has(id);
    // A command page closes only against the app's own command list, never by its absence.
    const leftoverCommand = !id && !!command && /^[a-f0-9]{8,64}$/i.test(command) && liveCommands !== null && !liveCommands.has(command);
    if (!leftoverInput && !leftoverCommand) continue;
    if (leftoverInput && !uniqueOpeningHome(tabs, tab, id)) continue;
    const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
    if (!ownsDocument(source)) continue;
    try {
      const proof = await tabReply(tab.id, leftoverInput ? { type: 'clf-close-cancelled-opening', id } : { type: 'clf-close-cancelled-opening', command },
        { documentId: source.documentId });
      if (proof?.safe !== true) continue;
      const snapshot = leftoverInput ? await chrome.tabs.query({ url: CHATGPT_TAB_URLS }) : null;
      const current = await chrome.tabs.get(tab.id);
      if (leftoverInput && !uniqueOpeningHome(snapshot, current, id)) continue;
      const currentBgWin = current?.active ? await chrome.windows.get(current.windowId).catch(() => null) : null;
      const currentActiveSafe = !current?.active || (Boolean(bgWin) && current.windowId === bgWin.id && currentBgWin?.focused === false);
      if (ownsDocument(source) && current && !current.pinned && currentActiveSafe &&
          !current.pendingUrl && current.url === tab.url) await chrome.tabs.remove(tab.id);
    } catch { /* only the exact, still-owned, untouched start page closes */ }
  }
}

/** Retire idle app-owned documents and redundant copies, preserving exact unsent drafts. */

async function pruneManagedTabs(tabs, policy, protectedChats, closable) {
  const retired = new Set((Array.isArray(policy.retiredConversations) ? policy.retiredConversations : []).map(cleanConversationId).filter(Boolean));
  const managed = new Set((Array.isArray(policy.managedConversations) ? policy.managedConversations : []).map(cleanConversationId).filter(Boolean));
  for (const id of closable) managed.add(id);
  const owned = tab => managed.has(conversationForTab(tab));
  // Keep the selected/recent copy. The oldest surplus goes first, independent of query order.
  const ordered = [...tabs].sort((a, b) => Number(b.active === true) - Number(a.active === true) || (b.lastAccessed || 0) - (a.lastAccessed || 0) || a.id - b.id);
  const keeper = new Map();
  for (const tab of ordered) if (owned(tab) && !keeper.has(conversationForTab(tab))) keeper.set(conversationForTab(tab), tab.id);
  const activity = policy.conversationActivityAt || {};
  const bgWindow = typeof storedBackgroundWindow === 'function'
    ? await storedBackgroundWindow().catch(() => null)
    : null;
  const bgWindowId = Number.isInteger(bgWindow?.id) ? bgWindow.id : null;
  const geminiBgWindowId = typeof geminiOwnedWindowId !== 'undefined' && Number.isInteger(geminiOwnedWindowId)
    ? geminiOwnedWindowId
    : null;
  const windowCache = new Map();
  const windowInfo = async (windowId, fresh = false) => {
    if (!Number.isInteger(windowId) || typeof chrome?.windows?.get !== 'function') return null;
    if (!fresh && windowCache.has(windowId)) return windowCache.get(windowId);
    const win = await chrome.windows.get(windowId).catch(() => null);
    windowCache.set(windowId, win);
    return win;
  };
  // Order by model work. Recent user access separately vetoes ordinary idle closure;
  // reading an old chat must not make its model work look active or change reuse policy.
  const recentlyAccessed = tab => {
    const age = Date.now() - tab.lastAccessed;
    return Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 && age >= 0 &&
      Number.isFinite(policy.idleCloseAfterMs) && policy.idleCloseAfterMs > 0 && age < policy.idleCloseAfterMs;
  };
  const reading = async (tab, fresh = false) => {
    if (recentlyAccessed(tab)) return true;
    if (!tab.active) return false;
    if (tab.audible === true) return true;
    // Ignore tab.active only when the window is explicitly confirmed minimized or a
    // non-focused app-owned background window AND the tab has exceeded idle grace.
    const graceMs = policy.idleCloseAfterMs;
    if (!Number.isFinite(graceMs) || graceMs <= 0) return true;
    const lastAt = Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0
      ? tab.lastAccessed
      : (activity[conversationForTab(tab)] || 0);
    if (!Number.isFinite(lastAt) || lastAt <= 0 || Date.now() - lastAt < graceMs) return true;
    const win = await windowInfo(tab.windowId, fresh);
    if (!win) return true;
    if (win.state === 'minimized') return false;
    const ownedBgWindow = (bgWindowId !== null && tab.windowId === bgWindowId) ||
      (geminiBgWindowId !== null && tab.windowId === geminiBgWindowId);
    return !(ownedBgWindow && win.focused === false);
  };
  const candidates = ordered.filter(owned).sort((a, b) =>
    Number(keeper.get(conversationForTab(b)) !== b.id) - Number(keeper.get(conversationForTab(a)) !== a.id) ||
    (activity[conversationForTab(a)] || 0) - (activity[conversationForTab(b)] || 0) || a.id - b.id);
  let remaining = [...tabs];
  for (const tab of candidates) {
    const conversationId = conversationForTab(tab);
    if (!Number.isInteger(tab.id) || tab.pinned) continue;
    // Never close the last remaining tab in the enrolled dedicated Gemini window.
    if (isGeminiUrl(tab.url) && geminiBgWindowId !== null && tab.windowId === geminiBgWindowId &&
        remaining.filter(other => other.windowId === geminiBgWindowId).length <= 1) continue;
    const duplicate = keeper.get(conversationId) !== tab.id && remaining.some(other => other.id !== tab.id && conversationForTab(other) === conversationId);
    // Gemini's /app/<id> identifies a conversation, NOT the unique browser document
    // holding the worker's authenticated MCP/native Send lease. A user-opened duplicate
    // may become the selected/recent tab without ever acquiring that lease. The generic
    // keeper heuristic can then close the real worker document. Also protect the selected
    // keeper: its retirement/idle policy is not proof that it has no active worker lease.
    // When *any* other tab shows the same Gemini conversation, leave BOTH documents alone
    // until a separate authenticated source/document authority can choose the keeper.
    // Never infer custody from title, URL marker, active selection or lastAccessed.
    if (isGeminiUrl(tab.url) && remaining.some(other => other.id !== tab.id &&
        conversationForTab(other) === conversationId)) continue;
    if (protectedChats.has(conversationId)) continue;
    // App policy can release an idle page without retiring its durable worker/chat.
    // Keep a selected or recently read page; terminal/duplicate cleanup keeps its own rules.
    if (!duplicate && !retired.has(conversationId) && !closable.has(conversationId)) continue;
    const idlePage = !duplicate && !retired.has(conversationId);
    if (idlePage && await reading(tab)) continue;
    const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
    if (!ownsDocument(source) || journalCountForConversation(conversationId) > 0) continue;
    const cancelledClaims = (Array.isArray(policy.cancelledDecisionClaims) ? policy.cancelledDecisionClaims : [])
      .filter(claim => claim.conversationId === conversationId);
    const cancelledDecisions = cancelledClaims.filter(claim => claim.owner === `${source.tab}:${source.documentId}:${source.navigationEpoch}`);
    // Cancellation names a document, not every future tab that happens to reopen its chat.
    if (cancelledClaims.length && !cancelledDecisions.length) continue;
    try {
      const current = await chrome.tabs.get(tab.id);
      if (current.pinned || (idlePage && await reading(current)) || conversationFromUrl(current.url) !== conversationId || current.pendingUrl) continue;

      const proof = await tabReply(tab.id, { type: 'clf-tab-close-check', conversationId,
        ...(cancelledDecisions.length ? { cancelledDecisions } : {}) }, { documentId: source.documentId });
      if (proof?.safe !== true || proof.conversationId !== conversationId || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source)) continue;
      // Tidying is this extension's decision, not the user's: report it as such, so the app does
      // not pause the chat's recovery as if its owner had closed it (2026-09-26: a stopped prime
      // was pruned four times and each close read as "closed deliberately", which blocked its
      // automatic restart for good).
      // Queue onRemoved behind the actual API result (the Internal host may emit it
      // before remove resolves). An attempted/rejected removal is not origin proof.
      const removed = await serializeTab(tab.id, async () => {
        const latest = await chrome.tabs.get(tab.id);
        if (latest.pinned || (idlePage && await reading(latest, true)) || latest.pendingUrl || conversationFromUrl(latest.url) !== conversationId || !ownsDocument(source) || journalCountForConversation(conversationId) > 0) return false;
        if (isGeminiUrl(latest.url) && geminiBgWindowId !== null && latest.windowId === geminiBgWindowId &&
            remaining.filter(other => other.windowId === geminiBgWindowId).length <= 1) return false;
        await chrome.tabs.remove(tab.id);
        tabRemovals[String(tab.id)] = { ...source, conversationId };
        tabRemovals = Object.fromEntries(Object.entries(tabRemovals).slice(-1000));
        await persistLive();
        return true;
      });
      if (removed) remaining = remaining.filter(other => other.id !== tab.id);
    } catch { /* Missing document, navigation or unreadable draft state is not close permission. */ }
  }
  return remaining;
}

const GEMINI_IDLE_DISCARD_MS = 10 * 60_000;
const GEMINI_KEEP_LOADED_RECENT = 2;

/**
 * Safely discards old, idle, non-worker Gemini `/app/<id>` tabs beyond the active Prime plus
 * the 2 most recently active/accessed Gemini tabs, releasing renderer RAM without closing tabs
 * or disrupting the enrolled dedicated Gemini window.
 */
async function discardIdleGeminiTabs(tabs, policy = {}) {
  if (typeof chrome?.tabs?.discard !== 'function' || !Array.isArray(tabs) || tabs.length === 0) return [];
  const idleMs = Number.isFinite(policy?.geminiIdleDiscardAfterMs) && policy.geminiIdleDiscardAfterMs > 0
    ? policy.geminiIdleDiscardAfterMs
    : GEMINI_IDLE_DISCARD_MS;
  const keepRecent = GEMINI_KEEP_LOADED_RECENT;
  const nonDiscardable = new Set(
    (Array.isArray(policy?.nonDiscardableConversations) ? policy.nonDiscardableConversations : [])
      .map(cleanConversationId)
      .filter(Boolean)
  );
  const workerChats = new Set(
    (Array.isArray(policy?.workerConversations) ? policy.workerConversations : [])
      .map(cleanConversationId)
      .filter(Boolean)
  );
  const primeChats = new Set(
    [
      ...(Array.isArray(policy?.primeConversations) ? policy.primeConversations : []),
      ...(policy?.primeConversationId ? [policy.primeConversationId] : [])
    ].map(cleanConversationId).filter(Boolean)
  );
  const activity = policy?.conversationActivityAt && typeof policy.conversationActivityAt === 'object'
    ? policy.conversationActivityAt
    : {};
  const openingMarker = rawUrl => /[?&#](?:clf|cos-input)=/.test(String(rawUrl || ''));
  const hasActiveCommand = tabId => {
    if (typeof inputOpenings !== 'undefined' && inputOpenings &&
        Object.values(inputOpenings).some(row => row?.tab === tabId)) return true;
    if (typeof stopOpenings !== 'undefined' && stopOpenings &&
        Object.values(stopOpenings).some(row => row?.tab === tabId && (!Number.isFinite(row.expiresAt) || row.expiresAt > Date.now()))) return true;
    return false;
  };
  const isProtected = tabId =>
    (typeof activeTabs !== 'undefined' && Boolean(activeTabs?.owns?.(tabId))) ||
    (typeof discardProtectedTabs !== 'undefined' && Boolean(discardProtectedTabs?.[String(tabId)]));

  const windowCache = new Map();
  const isWindowFocused = async (windowId, fresh = false) => {
    if (!Number.isInteger(windowId) || typeof chrome?.windows?.get !== 'function') return true;
    if (!fresh && windowCache.has(windowId)) return windowCache.get(windowId);
    const win = await chrome.windows.get(windowId).catch(() => null);
    // Fail-closed: treat an unreadable window as focused so active tabs stay loaded.
    const focused = !win || win.focused !== false;
    windowCache.set(windowId, focused);
    return focused;
  };

  const enrolledWindowId = typeof geminiOwnedWindowId !== 'undefined' && Number.isInteger(geminiOwnedWindowId)
    ? geminiOwnedWindowId
    : null;
  let loadedInEnrolled = enrolledWindowId === null
    ? 0
    : tabs.filter(tab => tab && !tab.discarded && tab.windowId === enrolledWindowId).length;

  const conversationCounts = new Map();
  const loadedGemini = [];
  for (const tab of tabs) {
    if (!tab || !Number.isInteger(tab.id) || tab.discarded === true) continue;
    if (!isGeminiUrl(tab.url)) continue;
    const convId = conversationFromUrl(tab.url);
    if (convId) conversationCounts.set(convId, (conversationCounts.get(convId) || 0) + 1);
    if (!convId || !/^[0-9a-f]{16}$/i.test(convId)) continue;
    loadedGemini.push({ tab, convId });
  }
  if (loadedGemini.length <= keepRecent) return [];

  const recencyOf = (tab, convId) => {
    const tabAt = Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 ? tab.lastAccessed : 0;
    const convAt = Number.isFinite(activity[convId]) && activity[convId] > 0 ? activity[convId] : 0;
    return Math.max(tabAt, convAt);
  };

  // Separate active Prime tabs (always kept) from ordinary non-worker Gemini chats,
  // then reserve the 2 most recently active/accessed Gemini tabs beyond active Prime.
  const nonPrime = [];
  for (const entry of loadedGemini) {
    const { tab, convId } = entry;
    if (workerChats.has(convId)) continue;
    const activeFocused = tab.active === true && await isWindowFocused(tab.windowId);
    const isActivePrime = nonDiscardable.has(convId) || primeChats.has(convId) || activeFocused;
    if (isActivePrime) continue;
    nonPrime.push({ ...entry, recency: recencyOf(tab, convId) });
  }
  if (nonPrime.length <= keepRecent) return [];

  nonPrime.sort((a, b) => b.recency - a.recency || b.tab.id - a.tab.id);
  const candidates = nonPrime.slice(keepRecent).reverse(); // oldest first

  const discardedIds = [];
  for (const { tab, convId } of candidates) {
    // Chrome refuses discarding active tabs regardless of window focus — skip early to avoid wasted RPCs.
    if (tab.active === true) continue;
    if (tab.pinned || tab.incognito || tab.audible === true || tab.pendingUrl || tab.status === 'loading') continue;
    if (tab.autoDiscardable === false) continue;
    if (openingMarker(tab.pendingUrl || tab.url)) continue;
    if ((conversationCounts.get(convId) || 0) > 1) continue;
    if (nonDiscardable.has(convId) || primeChats.has(convId) || workerChats.has(convId)) continue;
    if (isProtected(tab.id) || hasActiveCommand(tab.id)) continue;
    if (enrolledWindowId !== null && tab.windowId === enrolledWindowId && loadedInEnrolled <= 1) continue;

    const now = Date.now();
    const lastAt = recencyOf(tab, convId);
    if (lastAt <= 0 || now < lastAt || now - lastAt < idleMs) continue;

    const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
    if (!ownsDocument(source) || journalCountForConversation(convId) > 0) continue;

    try {
      const current = await chrome.tabs.get(tab.id);
      if (!current || current.discarded === true || current.active === true || current.pinned || current.incognito ||
          current.audible === true || current.pendingUrl || current.status === 'loading' ||
          current.autoDiscardable === false || !isGeminiUrl(current.url) ||
          openingMarker(current.url) || conversationFromUrl(current.url) !== convId) continue;
      const currentLastAt = recencyOf(current, convId);
      const checkNow = Date.now();
      if (currentLastAt <= 0 || checkNow < currentLastAt || checkNow - currentLastAt < idleMs) continue;

      const proof = await tabReply(tab.id, { type: 'clf-tab-close-check', conversationId: convId }, { documentId: source.documentId });
      if (proof?.safe !== true || proof.conversationId !== convId || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source)) continue;

      const didDiscard = await serializeTab(tab.id, async () => {
        const latest = await chrome.tabs.get(tab.id);
        if (!latest || latest.discarded === true || latest.pinned || latest.incognito ||
            latest.audible === true || latest.pendingUrl || latest.status === 'loading' ||
            latest.autoDiscardable === false || !isGeminiUrl(latest.url) ||
            openingMarker(latest.url) || conversationFromUrl(latest.url) !== convId) return false;
        if (latest.active === true && await isWindowFocused(latest.windowId, true)) return false;
        if (latest.active === true) return false;
        if (nonDiscardable.has(convId) || primeChats.has(convId) || workerChats.has(convId) ||
            isProtected(tab.id) || hasActiveCommand(tab.id)) return false;
        if (!ownsDocument(source) || journalCountForConversation(convId) > 0) return false;
        const latestLastAt = recencyOf(latest, convId);
        const discardNow = Date.now();
        if (latestLastAt <= 0 || discardNow < latestLastAt || discardNow - latestLastAt < idleMs) return false;
        if (enrolledWindowId !== null && latest.windowId === enrolledWindowId) {
          if (typeof chrome?.tabs?.query === 'function') {
            const windowTabs = await chrome.tabs.query({ windowId: enrolledWindowId }).catch(() => null);
            if (!Array.isArray(windowTabs)) return false;
            loadedInEnrolled = windowTabs.filter(t => t && t.discarded !== true).length;
          }
          if (loadedInEnrolled <= 1) return false;
        }
        const discardedTab = await chrome.tabs.discard(tab.id);
        if (!discardedTab || discardedTab.discarded === false) return false;
        if (Number.isInteger(discardedTab.id) && discardedTab.id !== tab.id &&
            enrolledWindowId !== null && latest.windowId === enrolledWindowId &&
            typeof syncGeminiOwnedTab === 'function') {
          await syncGeminiOwnedTab(discardedTab.id, discardedTab.windowId ?? latest.windowId, true);
          await syncGeminiOwnedTab(tab.id, latest.windowId, false);
        }
        return true;
      });
      if (didDiscard) {
        discardedIds.push(tab.id);
        if (enrolledWindowId !== null && tab.windowId === enrolledWindowId) loadedInEnrolled--;
      }
    } catch { /* Unreadable draft state, navigation or discard refusal leaves the tab loaded. */ }
  }
  return discardedIds;
}

const CHATGPT_IDLE_DISCARD_MS = 10 * 60_000;
const CHATGPT_KEEP_LOADED_RECENT = 2;

/**
 * Safely discards old, idle ChatGPT `/c/<id>` tabs beyond `nonDiscardableConversations`,
 * focused active tabs, and the 2 most recently active/accessed ChatGPT tabs, reclaiming
 * renderer RAM without closing tabs or losing unsent drafts / running turns.
 */
async function discardIdleChatGptTabs(tabs, policy = {}) {
  if (typeof chrome?.tabs?.discard !== 'function' || !Array.isArray(tabs) || tabs.length === 0) return [];
  const idleMs = Number.isFinite(policy?.chatGptIdleDiscardAfterMs) && policy.chatGptIdleDiscardAfterMs > 0
    ? policy.chatGptIdleDiscardAfterMs
    : CHATGPT_IDLE_DISCARD_MS;
  const keepRecent = CHATGPT_KEEP_LOADED_RECENT;
  const nonDiscardable = new Set(
    (Array.isArray(policy?.nonDiscardableConversations) ? policy.nonDiscardableConversations : [])
      .map(cleanConversationId)
      .filter(Boolean)
  );
  const activity = policy?.conversationActivityAt && typeof policy.conversationActivityAt === 'object'
    ? policy.conversationActivityAt
    : {};
  const openingMarker = rawUrl => /[?&#](?:clf|cos-input)=/.test(String(rawUrl || ''));
  const hasActiveCommand = tabId => {
    if (typeof inputOpenings !== 'undefined' && inputOpenings &&
        Object.values(inputOpenings).some(row => row?.tab === tabId)) return true;
    if (typeof stopOpenings !== 'undefined' && stopOpenings &&
        Object.values(stopOpenings).some(row => row?.tab === tabId && (!Number.isFinite(row.expiresAt) || row.expiresAt > Date.now()))) return true;
    return false;
  };
  const isProtected = tabId =>
    (typeof activeTabs !== 'undefined' && Boolean(activeTabs?.owns?.(tabId))) ||
    (typeof discardProtectedTabs !== 'undefined' && Boolean(discardProtectedTabs?.[String(tabId)]));

  const windowCache = new Map();
  const isWindowFocused = async (windowId) => {
    if (!Number.isInteger(windowId) || typeof chrome?.windows?.get !== 'function') return true;
    if (windowCache.has(windowId)) return windowCache.get(windowId);
    const win = await chrome.windows.get(windowId).catch(() => null);
    const focused = !win || win.focused !== false;
    windowCache.set(windowId, focused);
    return focused;
  };

  const conversationCounts = new Map();
  const loadedChatGpt = [];
  for (const tab of tabs) {
    if (!tab || !Number.isInteger(tab.id) || tab.discarded === true) continue;
    if (!isChatGptUrl(tab.url)) continue;
    const convId = conversationFromUrl(tab.url);
    if (convId) conversationCounts.set(convId, (conversationCounts.get(convId) || 0) + 1);
    if (!convId) continue;
    loadedChatGpt.push({ tab, convId });
  }
  if (loadedChatGpt.length <= keepRecent) return [];

  const recencyOf = (tab, convId) => {
    const tabAt = Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 ? tab.lastAccessed : 0;
    const convAt = Number.isFinite(activity[convId]) && activity[convId] > 0 ? activity[convId] : 0;
    return Math.max(tabAt, convAt);
  };

  const eligible = [];
  for (const entry of loadedChatGpt) {
    const { tab, convId } = entry;
    const activeFocused = tab.active === true && await isWindowFocused(tab.windowId);
    if (nonDiscardable.has(convId) || activeFocused) continue;
    eligible.push({ ...entry, recency: recencyOf(tab, convId) });
  }
  if (eligible.length <= keepRecent) return [];

  eligible.sort((a, b) => b.recency - a.recency || b.tab.id - a.tab.id);
  const candidates = eligible.slice(keepRecent).reverse(); // oldest first

  const discardedIds = [];
  for (const { tab, convId } of candidates) {
    if (tab.active === true) continue;
    if (tab.pinned || tab.incognito || tab.audible === true || tab.pendingUrl || tab.status === 'loading') continue;
    if (tab.autoDiscardable === false) continue;
    if (openingMarker(tab.pendingUrl || tab.url)) continue;
    if ((conversationCounts.get(convId) || 0) > 1) continue;
    if (nonDiscardable.has(convId) || isProtected(tab.id) || hasActiveCommand(tab.id)) continue;

    const now = Date.now();
    const lastAt = recencyOf(tab, convId);
    if (lastAt <= 0 || now < lastAt || now - lastAt < idleMs) continue;

    const source = { tab: tab.id, documentId: tabDocuments[String(tab.id)], navigationEpoch: tabEpochs[String(tab.id)] };
    if (!ownsDocument(source) || journalCountForConversation(convId) > 0) continue;

    try {
      const current = await chrome.tabs.get(tab.id);
      if (!current || current.discarded === true || current.active === true || current.pinned || current.incognito ||
          current.audible === true || current.pendingUrl || current.status === 'loading' ||
          current.autoDiscardable === false || !isChatGptUrl(current.url) ||
          openingMarker(current.url) || conversationFromUrl(current.url) !== convId) continue;
      const currentLastAt = recencyOf(current, convId);
      const checkNow = Date.now();
      if (currentLastAt <= 0 || checkNow < currentLastAt || checkNow - currentLastAt < idleMs) continue;

      const proof = await tabReply(tab.id, { type: 'clf-tab-close-check', conversationId: convId }, { documentId: source.documentId });
      if (proof?.safe !== true || proof.conversationId !== convId || proof.navigationEpoch !== source.navigationEpoch || !ownsDocument(source)) continue;

      const didDiscard = await serializeTab(tab.id, async () => {
        const latest = await chrome.tabs.get(tab.id);
        if (!latest || latest.discarded === true || latest.active === true || latest.pinned || latest.incognito ||
            latest.audible === true || latest.pendingUrl || latest.status === 'loading' ||
            latest.autoDiscardable === false || !isChatGptUrl(latest.url) ||
            openingMarker(latest.url) || conversationFromUrl(latest.url) !== convId) return false;
        if (nonDiscardable.has(convId) || isProtected(tab.id) || hasActiveCommand(tab.id)) return false;
        if (!ownsDocument(source) || journalCountForConversation(convId) > 0) return false;
        const latestLastAt = recencyOf(latest, convId);
        const discardNow = Date.now();
        if (latestLastAt <= 0 || discardNow < latestLastAt || discardNow - latestLastAt < idleMs) return false;
        const discardedTab = await chrome.tabs.discard(tab.id);
        return Boolean(discardedTab && discardedTab.discarded !== false);
      });
      if (didDiscard) discardedIds.push(tab.id);
    } catch { /* Unreadable draft state, navigation or discard refusal leaves the tab loaded. */ }
  }
  return discardedIds;
}

/**
 * Pairs a worker that has no token yet, unless the user disconnected it on purpose.
 *
 * Nothing else pairs on its own: `/pair` used to run only from the popup or from a request a
 * ChatGPT page triggered. A freshly loaded extension (new id, empty storage) therefore stayed
 * unpaired until someone opened the popup (#568). Once paired, the open ChatGPT pages get their
 * recorders back, since they had nothing to report to until now.
 */
async function ensurePaired() {
  if (token !== null || disconnected) return false;
  const result = await provision();
  if (!result || !result.ok) return false;
  // Attach the wake channel now rather than on the next 30-second maintenance pass.
  try { connectWakeSocket(); } catch { /* The next maintenance pass attaches it. */ }
  await restoreOpenChatgptTabs().catch(() => undefined);
  return true;
}

function maintain(woken = false) {
  // Alarm, observation-drain and startup can arrive while tabs.create is awaiting Chrome.
  // Share the whole scan/create pass so one outbox UUID cannot acquire two tabs before ACK.
  if (maintenanceFlight) { maintenanceAgain ||= woken; return maintenanceFlight; }
  maintenanceFlight = (async () => {
    do {
      maintenanceAgain = false;
      try { await maintainOnce(); }
      catch (error) {
        if (PORTS.length === 1 && PORTS[0] === 48765)
          console.warn('gemini-staging: maintenance pass failed', {
            category: /timeout|took too long/i.test(String(error?.message || error)) ? 'timeout'
              : /permission|denied/i.test(String(error?.message || error)) ? 'access_denied'
              : 'other'
          });
        throw error;
      }
    } while (maintenanceAgain);
  })().finally(() => { maintenanceFlight = null; });
  return maintenanceFlight;
}

/**
 * Reloads this extension into the newer build the app ships, when nothing would be cut off.
 *
 * Chrome keeps running the old service worker after the folder changes, so an app update used to
 * leave every user on the old extension until they found Reload in chrome://extensions. The app
 * now offers the newer build in `/status`; this waits until the app runs no tool call, no input
 * or command is in flight and every ChatGPT page answers that it is idle, then has the app update
 * the folder and reloads at once. `onInstalled` re-injects the open ChatGPT tabs afterwards.
 * One attempt per (running build, offered build): an extension loaded from some other folder
 * would come back as the same old build, and must not reload again and again.
 */
/**
 * The extension follows the app it is paired with.
 *
 * Its texts use the app's interface language (i18n.js reads `appLanguage`), not Chrome's. And a
 * reinstalled extension, whose new id starts with empty storage, takes back the preferences the
 * app kept for it; values stored here always win over the app's copy.
 */
const APP_LANGUAGE_KEY = 'appLanguage';
const APP_LANGUAGES = new Set(['en', 'de', 'es', 'fr', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'ja', 'ko', 'zh-CN', 'zh-TW']);
/*
 * 2026-10-30: the extension in one Chrome never stored the app's language in weeks (the same build
 * stored it at once elsewhere) and showed Chrome's language until its worker restarted. Nothing said
 * why: a storage read that never answers, or a refused write, was swallowed. So the read is bounded,
 * the language is written once per worker and again on a change rather than trusted to the stored copy,
 * and the outcome is kept for the diagnostics report (`appLanguageState`).
 */
const FOLLOW_READ_MS = 5_000;
let appLanguageApplied = null;
let appLanguageError = null;
/** A write that failed or timed out may still land later, so the next status writes again (CodeRabbit on #1940). */
let appLanguageUnconfirmed = false;
function appLanguageState() {
  return { applied: appLanguageApplied, error: appLanguageError };
}
/** A storage call that gives up after FOLLOW_READ_MS instead of waiting for good. */
async function boundedStorage(call, what) {
  let timer = null;
  try {
    return await Promise.race([
      call,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`storage ${what} did not answer within ${FOLLOW_READ_MS / 1000} s`)), FOLLOW_READ_MS); })
    ]);
  } finally { clearTimeout(timer); }
}
function boundedStorageGet(keys) {
  return boundedStorage(chrome.storage.local.get(keys), 'read');
}
// Statuses are applied one at a time, so a slow older read can never write its language after a
// newer one. While one runs, only the newest waiting status is kept: a burst of statuses must not
// queue a read each and hold a newer language back (CodeRabbit on #1940). A status without a
// language or kept preferences keeps the waiting one's.
let followWaiting = null;
let followRunning = null;
function followApp(data) {
  followWaiting = {
    language: data?.language ?? followWaiting?.language,
    browserPreferences: data?.browserPreferences ?? followWaiting?.browserPreferences
  };
  followRunning ??= (async () => {
    try {
      while (followWaiting) {
        const next = followWaiting;
        followWaiting = null;
        await followAppNow(next).catch(() => undefined);
      }
    } finally { followRunning = null; }
  })();
  return followRunning;
}
/**
 * Settles once no status is being applied, at most after two bounded storage calls and a little: a
 * diagnostics snapshot read just after a language change otherwise saw the old stored language,
 * and the app logged a mismatch that was not one (CodeRabbit on #1940).
 */
function followSettled() {
  let timer = null;
  return Promise.race([followRunning ?? Promise.resolve(), new Promise(resolve => { timer = setTimeout(resolve, 2 * FOLLOW_READ_MS + 1_000); })])
    .catch(() => undefined).finally(() => clearTimeout(timer));
}
async function followAppNow(data) {
  const language = APP_LANGUAGES.has(data?.language) ? data.language : null;
  const kept = data?.browserPreferences;
  const keptValid = kept && typeof kept.overwrite === 'boolean' && typeof kept.durations === 'boolean';
  if ((!language || (language === appLanguageApplied && !appLanguageUnconfirmed)) && !keptValid) return;
  let readFailed = null;
  const stored = await boundedStorageGet([APP_LANGUAGE_KEY, RENDER_STREAM_KEY, SHOW_TIMES_KEY])
    .catch(error => { readFailed = String(error?.message || error).slice(0, 200); return null; });
  const patch = {};
  // Unread storage still gets the language: it is the app's, not a preference the person set here.
  if (language && (language !== appLanguageApplied || appLanguageUnconfirmed) && (!stored || stored[APP_LANGUAGE_KEY] !== language)) patch[APP_LANGUAGE_KEY] = language;
  // Kept preferences only fill an extension that provably has none, so they need the read.
  if (keptValid && stored && !(RENDER_STREAM_KEY in stored) && !(SHOW_TIMES_KEY in stored)) {
    patch[RENDER_STREAM_KEY] = kept.overwrite;
    patch[SHOW_TIMES_KEY] = kept.durations;
  }
  // The worker takes the app's language at once, whatever storage does: a page that asks
  // (`i18n_catalog` with `current`) gets it even while the write below fails (CodeRabbit on #1940).
  // A failed write stays unconfirmed, so the next status writes again.
  if (language) appLanguageApplied = language;
  try {
    // A write that never answers is bounded too: it must not hold every later status (CodeRabbit on #1940).
    if (Object.keys(patch).length) await boundedStorage(chrome.storage.local.set(patch), 'write');
    if (language) appLanguageApplied = language;
    // Confirmed only by writing the language, or by reading it already stored: a status with kept
    // preferences alone proves nothing about it (CodeRabbit on #1940).
    if (patch[APP_LANGUAGE_KEY] || (language && stored?.[APP_LANGUAGE_KEY] === language)) appLanguageUnconfirmed = false;
    // An unconfirmed language keeps the error that left it unsaved (CodeRabbit on #1940).
    if (!appLanguageUnconfirmed) appLanguageError = readFailed;
  } catch (error) {
    if (patch[APP_LANGUAGE_KEY]) appLanguageUnconfirmed = true;
    // A failed preferences-only write does not replace the reason the language is still unsaved (CodeRabbit on #1940).
    if (patch[APP_LANGUAGE_KEY] || !appLanguageUnconfirmed) appLanguageError = String(error?.message || error).slice(0, 200);
  }
}

/**
 * The popup paints with the app's colors and theme (the app's extension-appearance.ts sends them with
 * every status). Stored when they change, so a popup opened while the app is closed keeps the last look.
 */
const APP_APPEARANCE_KEY = 'appAppearance';
const APPEARANCE_THEMES = new Set(['light', 'dark', 'system']);
// Every color the app sends (main/extension-appearance.ts); a palette missing one is no palette.
const APPEARANCE_TOKENS = ['--page', '--card', '--ink', '--soft', '--faint', '--line', '--edge', '--hover', '--track',
  '--accent', '--accent-wash', '--accent-fill', '--on-accent', '--knob-off', '--knob-on', '--green', '--green-wash',
  '--red', '--red-wash'];
let appAppearanceApplied = null;
let appAppearanceWriting = null;
let appAppearancePending = null;
function validAppearanceTokens(tokens) {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return false;
  const entries = Object.entries(tokens);
  return entries.length > 0 && entries.length <= 40 && entries.every(([name, value]) => /^--[a-z-]{2,30}$/.test(name) && /^#[0-9a-f]{6}$/i.test(value)) &&
    APPEARANCE_TOKENS.every(name => Object.hasOwn(tokens, name));
}
function followAppearance(value) {
  if (!value || !APPEARANCE_THEMES.has(value.theme) || !validAppearanceTokens(value.light) || !validAppearanceTokens(value.dark)) return;
  writeAppearance(JSON.stringify({ theme: value.theme, light: value.light, dark: value.dark }));
}
function writeAppearance(json) {
  // One write at a time. Colors that arrive meanwhile wait, and only the newest of them is written
  // after it: a theme changed during a slow write is not lost if no status follows.
  if (appAppearanceWriting) { appAppearancePending = json; return; }
  appAppearancePending = null;
  if (json === appAppearanceApplied) return;
  appAppearanceWriting = boundedStorage(chrome.storage.local.set({ [APP_APPEARANCE_KEY]: JSON.parse(json) }), 'write')
    .then(() => { appAppearanceApplied = json; })
    // A write that failed or timed out may still land later: nothing is known to be stored, so the
    // next colors are written even when they equal the last ones written (CodeRabbit on #2013).
    .catch(() => { appAppearanceApplied = null; })
    .finally(() => {
      appAppearanceWriting = null;
      if (appAppearancePending) writeAppearance(appAppearancePending);
    });
}

/**
 * "Open in ChatGPT" from the app, shown in this browser: the chat's tab if it has one, else a new
 * one. The app asks here rather than the OS, which can pick another browser or account (#882).
 */
/** Exports this worker has already handed to a page, so the next /status does not hand them out twice. */
const imageExportsInFlight = new Set();
/** How long a page may take to fetch and encode one original image. */
const IMAGE_EXPORT_PAGE_MS = 45_000;

/**
 * A generated image's original for the app's image export (#889): the tab showing the chat fetches
 * the image its own page shows, and this worker posts the bytes, or the page's refusal, to the app.
 */
async function runImageExports(jobs) {
  if (!Array.isArray(jobs)) return;
  for (const job of jobs.slice(0, 4)) {
    const nonce = typeof job?.nonce === 'string' && /^[0-9a-f-]{36}$/i.test(job.nonce) ? job.nonce : null;
    const conversationId = cleanConversationId(job?.conversationId);
    const messageId = typeof job?.messageId === 'string' ? job.messageId.slice(0, 200) : '';
    const assetId = typeof job?.assetId === 'string' ? job.assetId.slice(0, 200) : '';
    if (!nonce || !conversationId || !messageId || !assetId || imageExportsInFlight.has(nonce)) continue;
    imageExportsInFlight.add(nonce);
    void (async () => {
      let answer = null;
      try {
        const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
        const [tab] = tabs.filter(candidate => conversationForTab(candidate) === conversationId).sort((a, b) => a.id - b.id);
        answer = tab
          ? await tabReply(tab.id, { type: 'clf-image-export', conversationId, messageId, assetId }, undefined, IMAGE_EXPORT_PAGE_MS)
          : { error: 'not_open' };
      } catch { answer = null; }
      const body = answer && typeof answer.data === 'string'
        ? { nonce, data: answer.data }
        : { nonce, error: typeof answer?.error === 'string' ? answer.error.slice(0, 40) : 'not_rendered' };
      await call('/image-export', { method: 'POST', body: JSON.stringify(body) });
    })().catch(() => undefined).finally(() => setTimeout(() => imageExportsInFlight.delete(nonce), 120_000));
  }
}

/**
 * Keeps the app's grouped pages from being paused (#128).
 *
 * Chrome freezes the tabs of a collapsed tab group within seconds, and a frozen page neither
 * sends nor records. A page told to keep awake holds a Web Lock, which Chrome's freezing rules
 * exempt. This pass tells each ChatGPT page in the app's group to hold it and each page that
 * left the group (or a placement switched back to the window) to let go, once per document.
 * A page Chrome froze before it could take the lock cannot hear anything, so the group is opened
 * for it (which unfreezes it); once every grouped page holds its lock, a group opened that way
 * is collapsed again unless the user is reading one of its tabs.
 */
let keepAwakeTabs = null;
let groupOpenedForWake = null;
async function keepAwakeState() {
  if (!keepAwakeTabs) {
    const stored = (await chrome.storage.session.get('keepAwakeTabs')).keepAwakeTabs;
    keepAwakeTabs = stored && typeof stored === 'object' ? stored : {};
  }
  return keepAwakeTabs;
}
async function noteKeepAwake(tabId, documentId, on) {
  const told = await keepAwakeState();
  if (on) told[String(tabId)] = documentId;
  else delete told[String(tabId)];
  await chrome.storage.session.set({ keepAwakeTabs: told });
}
function tabNeedsKeepAwake(tab, liveChats, revivableWorkers = null) {
  // Without an authoritative nonDiscardableConversations set (e.g. a pre-status group move
  // or legacy server response), keep the grouped tab awake until the next status pass decides.
  if (!liveChats || typeof liveChats.has !== 'function') return true;
  const convId = conversationForTab(tab);
  if (convId && liveChats.has(convId)) return true;
  if (convId && revivableWorkers && typeof revivableWorkers.has === 'function' && revivableWorkers.has(convId)) return true;
  const boundConvId = typeof tabConversations !== 'undefined' && tabConversations
    ? (typeof cleanConversationId === 'function' ? cleanConversationId(tabConversations[String(tab.id)]) : tabConversations[String(tab.id)])
    : null;
  if (boundConvId && (liveChats.has(boundConvId) ||
      (revivableWorkers && typeof revivableWorkers.has === 'function' && revivableWorkers.has(boundConvId)))) return true;
  if (convId && typeof deferredRevivals !== 'undefined' && Array.isArray(deferredRevivals) &&
      deferredRevivals.some(entry => entry?.conversationId === convId)) return true;
  if (convId && typeof journalCountForConversation === 'function' && journalCountForConversation(convId) > 0) return true;
  if (/[?&#](?:clf|cos-input)=/.test(tab.pendingUrl || tab.url || '')) return true;
  if (typeof activeTabs !== 'undefined' && activeTabs?.owns?.(tab.id)) return true;
  if (Boolean(discardProtectedTabs[String(tab.id)])) return true;
  if (typeof inputOpenings !== 'undefined' && inputOpenings &&
      Object.values(inputOpenings).some(row => row?.tab === tab.id)) return true;
  if (typeof stopOpenings !== 'undefined' && stopOpenings &&
      Object.values(stopOpenings).some(row => row?.tab === tab.id && (!Number.isFinite(row.expiresAt) || row.expiresAt > Date.now()))) return true;
  return false;
}
async function syncKeepAwake(tabs, everyTab = true, liveChats = null, revivableWorkers = null) {
  const told = await keepAwakeState();
  const group = groupsAvailable() ? await storedBackgroundGroup() : null;
  let waiting = false;
  for (const tab of tabs) {
    if (!Number.isInteger(tab?.id)) continue;
    const key = String(tab.id);
    const documentId = tabDocuments[key];
    const want = Boolean(group) && tab.groupId === group.id && tabNeedsKeepAwake(tab, liveChats, revivableWorkers);
    if (want && (!documentId || told[key] !== documentId)) {
      if (tab.frozen === true || !documentId) {
        waiting = true;
        if (tab.frozen === true && group.collapsed === true && groupOpenedForWake === null) {
          await chrome.tabGroups.update(group.id, { collapsed: false }).then(() => { groupOpenedForWake = group.id; }, () => undefined);
        }
        continue;
      }
      const reply = await tabReply(tab.id, { type: 'clf-keep-awake', on: true }, { documentId });
      if (reply?.ok === true) await noteKeepAwake(tab.id, documentId, true);
      else waiting = true;
    } else if (!want && told[key] !== undefined) {
      if (documentId && told[key] === documentId) await tabReply(tab.id, { type: 'clf-keep-awake', on: false }, { documentId });
      await noteKeepAwake(tab.id, null, false);
    }
  }
  if (everyTab) {
    for (const key of Object.keys(told)) if (!tabs.some(tab => String(tab.id) === key)) await noteKeepAwake(key, null, false);
  }
  if (everyTab && groupOpenedForWake !== null && !waiting) {
    const id = groupOpenedForWake;
    groupOpenedForWake = null;
    if (group?.id === id && !tabs.some(tab => tab.groupId === id && tab.active === true)) {
      await chrome.tabGroups.update(id, { collapsed: true }).catch(() => undefined);
    }
  }
}

async function revealGeminiChats(ids) {
  if (!Array.isArray(ids) || !mainGeminiGrantPresent()) return;
  for (const raw of ids.slice(0, 5)) {
    const conversationId = cleanConversationId(raw);
    if (!conversationId || !/^[a-f0-9]{16}$/i.test(conversationId)) continue;
    try {
      let owned = await verifiedGeminiOwnedWindow();
      if (!owned && typeof autoAdoptCleanMainGeminiWindow === 'function') {
        owned = await autoAdoptCleanMainGeminiWindow().catch(() => null);
      }
      if (!owned || !Number.isInteger(owned.id)) throw new Error('no gemini window');
      const tabs = await chrome.tabs.query({ url: GEMINI_TAB_URLS, windowId: owned.id });
      const [tab] = tabs
        .filter(candidate => candidate.windowId === owned.id && conversationForTab(candidate) === conversationId)
        .sort((a, b) => a.id - b.id);
      const shown = tab
        ? await chrome.tabs.update(tab.id, { active: true })
        : await chrome.tabs.create({ windowId: owned.id, url: `https://gemini.google.com/app/${conversationId}`, active: true });
      if (!tab && Number.isInteger(shown?.id) && typeof syncGeminiOwnedTab === 'function') {
        await syncGeminiOwnedTab(shown.id, owned.id, true);
      }
      const windowId = shown?.windowId ?? owned.id;
      if (!Number.isInteger(windowId)) throw new Error('no window');
      if (typeof unghostWindow === 'function') await unghostWindow(windowId);
      const window = await chrome.windows.get(windowId).catch(() => null);
      await chrome.windows.update(windowId, window?.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true });
    } catch {
      await call('/reveal/failed', { method: 'POST', body: JSON.stringify({ conversationId }) }).catch(() => undefined);
    }
  }
}

async function revealChats(ids) {
  if (!Array.isArray(ids) || isDedicatedGeminiCompanion()) return;
  for (const raw of ids.slice(0, 5)) {
    const conversationId = cleanConversationId(raw);
    if (!conversationId) continue;
    try {
      const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS });
      const [tab] = tabs.filter(candidate => conversationForTab(candidate) === conversationId).sort((a, b) => a.id - b.id);
      const shown = tab
        ? await chrome.tabs.update(tab.id, { active: true })
        : await createUserWindowTab(`https://chatgpt.com/c/${conversationId}`, true);
      const windowId = shown?.windowId ?? tab?.windowId;
      if (!Number.isInteger(windowId)) throw new Error('no window');
      // Ghost Browser Mode: the person asked to see it, so its hidden window comes back first.
      if (typeof unghostWindow === 'function') await unghostWindow(windowId);
      // A worker tab can sit in the app's minimized background window; the user asked to see it.
      const window = await chrome.windows.get(windowId).catch(() => null);
      await chrome.windows.update(windowId, window?.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true });
    } catch {
      // Taking the chat is not showing it: say so, so the app does not count it as shown (CodeRabbit on #2027).
      await call('/reveal/failed', { method: 'POST', body: JSON.stringify({ conversationId }) }).catch(() => undefined);
    }
  }
}

/**
 * The chat selected in the app becomes the selected tab of the app's Background chats window
 * (#1249). Selecting a tab never focuses its window, and nothing is opened or moved: a chat
 * without a tab there, or a tab in the user's own windows, is left as it is.
 */
async function followChat(raw) {
  // #128: in tab-group mode a selection in the app never changes the user's window.
  if (backgroundPlacement === 'group') return;
  const conversationId = cleanConversationId(raw);
  if (!conversationId) return;
  const window = await storedBackgroundWindow();
  if (!Number.isInteger(window?.id)) return;
  const tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS, windowId: window.id });
  const [tab] = tabs.filter(candidate => candidate.windowId === window.id && conversationForTab(candidate) === conversationId)
    .sort((a, b) => a.id - b.id);
  if (tab && !tab.active) await chrome.tabs.update(tab.id, { active: true });
}

let extensionReloadPending = false;
/**
 * Why an offered extension update has not happened yet, reported with the next `/status` so the
 * app can log it once. Without it, an update that never ran left no trace anywhere: on 2026-10-03
 * an idle browser kept the old build after the app updated, and nothing said which check held it.
 */
let extensionUpdateHold = null;
/**
 * Firefox runs the signed add-on installed from its .xpi and updates it through its own update
 * manifest; the folder the app keeps for Chromium is not what Firefox loads, so reloading would
 * only reload the same build. `runtime.getBrowserInfo` exists only in Firefox.
 */
function updatedByBrowser() {
  return typeof chrome.runtime.getBrowserInfo === 'function';
}

/** How long an offered update waits only for answering ChatGPT pages before it goes ahead anyway. */
const CHAT_BUSY_UPDATE_AFTER_MS = 30 * 60_000;
/** Since when this update attempt has waited for answering pages, kept across worker restarts. */
let chatBusySince = null;
async function chatBusyWait(attempt) {
  const key = 'extensionUpdateBusySince';
  if (!chatBusySince) {
    const stored = await chrome.storage.session?.get?.(key).catch(() => null);
    const saved = stored?.[key];
    if (saved && saved.attempt === attempt && Number.isFinite(saved.at)) chatBusySince = saved;
  }
  if (!chatBusySince || chatBusySince.attempt !== attempt) {
    chatBusySince = { attempt, at: Date.now() };
    await chrome.storage.session?.set?.({ [key]: chatBusySince }).catch(() => undefined);
  }
  return Math.max(0, Date.now() - chatBusySince.at);
}

async function reloadForExtensionUpdate(offer, liveOpenings, liveCommands, liveSending = null) {
  if (extensionReloadPending) return;
  if (updatedByBrowser()) { extensionUpdateHold = offer ? 'browser-updates-itself' : null; return; }
  if (!offer || typeof offer.build !== 'string' || !/^[0-9a-f]{12}$/.test(offer.build)) { extensionUpdateHold = null; return; }
  await workerStampReady;
  if (!workerStampValue || workerStampValue === offer.build) { extensionUpdateHold = null; return; }
  // A chat with an agent or an active Goal is usually just waiting; only running work counts.
  if (offer.busy !== false) { extensionUpdateHold = 'app-busy'; return; }
  // Only a message being sent holds the update: one the browser claimed, or one whose tab this browser is
  // still preparing. A message that only waits in the queue (a blocked chat can keep one for hours) is
  // offered again after the reload. An app that does not list the ones being sent keeps the old rule.
  // A tab only kept for a message (`ready`, the send check holding it) prepares nothing (CodeRabbit).
  const sending = liveSending
    ? liveSending.size > 0 || [...liveOpenings].some(id => ['opening', 'preparing'].includes(inputOpenings[id]?.stage))
    : liveOpenings.size > 0;
  if (sending) { extensionUpdateHold = 'sending'; return; }
  if (liveCommands.size) { extensionUpdateHold = 'commands'; return; }
  const attempt = `${workerStampValue}>${offer.build}`;
  if ((await chrome.storage.local.get('extensionReloadAttempt')).extensionReloadAttempt === attempt) { extensionUpdateHold = 'already-tried'; return; }
  let busyFor = 0;
  for (const tab of await (typeof queryTabsCached === 'function' ? queryTabsCached({ url: CHATGPT_TAB_URLS }) : chrome.tabs.query({ url: CHATGPT_TAB_URLS }))) {
    if (!Number.isInteger(tab.id) || tab.discarded === true) continue;
    const ping = await tabReply(tab.id, { type: 'clf-recorder-ping' }).catch(() => null);
    // A page that cannot answer has nothing running here. One that answers without `busy` runs an
    // older recorder that cannot say, so it is treated as busy.
    if (ping && ping.busy !== false) {
      // Long Goal and Loop chats answer almost without a pause, so an update that waits for every
      // page to be idle could wait for days (2026-10-31, the maintainer's Mac). After waiting this
      // long only for answering pages, it goes ahead at a moment when no tool call runs and nothing
      // is being sent: the reload re-injects the pages, and the app recovers an answer in progress.
      busyFor = await chatBusyWait(attempt);
      if (busyFor < CHAT_BUSY_UPDATE_AFTER_MS) { extensionUpdateHold = 'chat-busy'; return; }
      break;
    }
  }
  extensionReloadPending = true;
  let reloading = false;
  try {
    const prepared = await call('/extension/update', { method: 'POST',
      body: JSON.stringify(busyFor ? { pastBusyChatsMs: busyFor } : {}) });
    // The app saw a message go out since the last status: that holds the update, as one listed would.
    if (prepared.ok && prepared.data?.hold === 'sending') { extensionUpdateHold = 'sending'; return; }
    // A tool call started after the last status: the app holds the update at the last moment too.
    if (prepared.ok && prepared.data?.hold === 'app-busy') { extensionUpdateHold = 'app-busy'; return; }
    if (!prepared.ok || prepared.data?.ready !== true || prepared.data.build !== offer.build) { extensionUpdateHold = 'folder-not-ready'; return; }
    extensionUpdateHold = null;
    await chrome.storage.local.set({ extensionReloadAttempt: attempt });
    if (typeof clearDesktopInputRetries === 'function') clearDesktopInputRetries();
    reloading = true;
    chrome.runtime.reload();
  } finally {
    extensionReloadPending = false;
    if (!reloading && typeof resumeDeferredDesktopInputRetries === 'function') resumeDeferredDesktopInputRetries();
  }
}

async function maintainOnce() {
  const ownTabsCache = tabsCache === null;
  if (ownTabsCache) tabsCache = new Map();
  try {
  // The app decides whether there is recovery work; a worker holding no tabs is not a worker
  // with nothing to do, it is the one that has to open the chat the app is owed.
  if (token === null) {
    commandRenderScopes.clear();
    activeGeminiDesktopInputs.clear();
    await renderingLeases(() => activeTabs?.revoke());
    if (!(await ensurePaired().catch(() => false)) || token === null) return;
  }
  const intent = connectionEpoch;
  const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
  if (!isStaging && !mainGeminiGrantPresent() && (dedicatedGeminiProfile || geminiProfileRenewalAvailable) &&
      typeof restoreMainGeminiGrant === 'function') {
    await restoreMainGeminiGrant(dedicatedGeminiProfile).catch(() => undefined);
    if (intent !== connectionEpoch || !token || disconnected) return;
  }
  if (!isStaging && mainGeminiGrantPresent() && (!dedicatedGeminiProfile || dedicatedGeminiFromLegacyChallenge)) {
    dedicatedGeminiProfile = true;
    dedicatedGeminiFromLegacyChallenge = false;
    await Promise.resolve(chrome.storage.local?.set?.({ cosGeminiDedicatedProfile: true })).catch(() => undefined);
  }
  const dedicatedGeminiBefore = isDedicatedGeminiCompanion();
  const statusTabUrls = isStaging ? CHAT_TAB_URLS : dedicatedGeminiBefore ? GEMINI_TAB_URLS : CHATGPT_TAB_URLS;
  let observedTabs = [];
  try { observedTabs = await queryTabsCached({ url: statusTabUrls }); } catch { /* Status/recovery still runs; no unobserved tab is pruned. */ }
  if (isStaging)
    console.info('gemini-staging: maintenance observed tabs', { count: observedTabs.length });
  const openConversations = [...new Set(observedTabs.map(conversationForTab).filter(Boolean))];
  // Observe login in an existing regular-profile page; extension pairing alone is not login.
  const loginTab = dedicatedGeminiBefore ? undefined : observedTabs.find(tab => isProviderChatUrl(tab.url, 'chatgpt') && !tab.incognito && !tab.discarded && !tab.frozen && tab.status !== 'loading' &&
    typeof tab.id === 'number' && typeof tabDocuments[String(tab.id)] === 'string' && signInStage(tab.url) === 'done');
  const loginEpoch = loginTab ? tabEpochs[String(loginTab.id)] : undefined;
  const loginDocument = loginTab ? tabDocuments[String(loginTab.id)] : undefined;
  const loginResult = !globalThis.__cosBrowserWorker && loginTab
    ? await chatGptSignedIn(loginTab.id, { background: true }).catch(() => null) : null;
  const chatGptSignedInState = loginTab && loginDocument && tabDocuments[String(loginTab.id)] === loginDocument &&
    tabEpochs[String(loginTab.id)] === loginEpoch ? loginResult : null;
  if (intent !== connectionEpoch || !token || disconnected) return;
  // A discarded or frozen tab still answers the query with its URL, but its page is gone or
  // suspended: nothing the app owes that chat — recording, input, a wake — can arrive until
  // it is reloaded, and no close or silence path will ever say so. Report the shells
  // separately so the app can tell "open" from "alive". (`frozen` exists on Chrome 132+;
  // older versions simply report undefined.)
  const stalledConversations = [...new Set(observedTabs
    .filter((tab) => tab && (tab.discarded === true || tab.frozen === true))
    .map(conversationForTab)
    .filter(Boolean))];
  // Without access to chatgpt.com no content script runs, so nothing on a page could ever answer:
  // a revoked Firefox permission, or Chrome's site access "On click". The app says so in Setup.
  const chatgptAccess = typeof chrome.permissions?.contains === 'function'
    ? await chrome.permissions.contains({ origins: ['https://chatgpt.com/*'] }).catch(() => undefined) : undefined;
  if (intent !== connectionEpoch || !token || disconnected) return;
  // Ghost Browser Mode: name this browser's GemForge-owned windows (only while the app has it on).
  const ownedGhostWindows = ghostBrowserModeActive
    ? await collectOwnedGhostWindows(mainGeminiGrantPresent()).catch(() => null) : null;
  if (intent !== connectionEpoch || !token || disconnected) return;
  const reply = await call('/status', { method: 'POST', body: JSON.stringify({ openConversations, stalledConversations, canReveal: true, canExportImages: true,
    chatGptSignedIn: chatGptSignedInState, ...(typeof chatgptAccess === 'boolean' ? { chatgptAccess } : {}),
    ...(Array.isArray(ownedGhostWindows) ? { ownedGhostWindows } : {}),
    ...(extensionUpdateHold ? { updateHold: extensionUpdateHold } : {}) }) });
  if (intent !== connectionEpoch || !token || disconnected) return;
  if (PORTS.length === 1 && PORTS[0] === 48765)
    console.info('gemini-staging: maintenance status', {
      ok: Boolean(reply.ok), hasData: Boolean(reply.data), activeEpoch: intent === connectionEpoch
    });
  if (!reply.ok || !reply.data) {
    commandRenderScopes.clear();
    activeGeminiDesktopInputs.clear();
    await renderingLeases(() => activeTabs?.revoke());
    return;
  }
  // Publish priority directly from this current status, before any rendering, repair or window awaits.
  geminiDesktopInputPending = Array.isArray(reply.data.inputs) && reply.data.inputs.some(input => input?.provider === 'gemini' && input.close !== true);
  stagingForegroundGeminiWorkers = PORTS.length === 1 && PORTS[0] === 48765 && reply.data.background === false;
  // Server-authoritative reconciliation for pre-v16 legacy `cosGeminiProfileChallenge` inference:
  // a failed wrong-profile pairing attempt must never permanently brick an ordinary ChatGPT profile.
  if (!isStaging && dedicatedGeminiFromLegacyChallenge && reply.data.dedicatedGemini === false && !mainGeminiGrantPresent()) {
    dedicatedGeminiProfile = false;
    dedicatedGeminiFromLegacyChallenge = false;
    await Promise.resolve(chrome.storage.local?.remove?.('cosGeminiProfileChallenge')).catch(() => undefined);
  } else if (!isStaging && reply.data.dedicatedGemini === true && (!dedicatedGeminiProfile || dedicatedGeminiFromLegacyChallenge)) {
    dedicatedGeminiProfile = true;
    dedicatedGeminiFromLegacyChallenge = false;
    await Promise.resolve(chrome.storage.local?.set?.({ cosGeminiDedicatedProfile: true })).catch(() => undefined);
  }
  const ghostTurnedOn = !ghostBrowserModeActive && reply.data.ghostBrowserMode === true;
  ghostBrowserModeActive = reply.data.ghostBrowserMode === true;
  // Just switched on: one more pass right away reports the owned windows, so Ghost engages in about a second.
  if (ghostTurnedOn) maintenanceAgain = true;
  ghostedWindowIds = new Set(ghostBrowserModeActive && Array.isArray(reply.data.ghostedWindows)
    ? reply.data.ghostedWindows.filter(Number.isInteger) : []);
  if (ghostBrowserModeActive && reply.data.ghostStampRequest) void stampGhostWindows(reply.data.ghostStampRequest).catch(() => undefined);
  // Worker placement has a short, unredeemed deadline. This response already
  // transferred its one-time placement authority to this authenticated browser.
  // Spend it before window layout, rendering leases, repairs or preference
  // reconciliation can block on Chrome and cause the deadline to expire.
  if (reply.data.geminiWindowWanted === true && mainGeminiGrantPresent()) {
    const ownedBefore = await verifiedGeminiOwnedWindow().catch(() => null);
    if (ownedBefore?.state === 'minimized' && ownedBefore.focused !== true) {
      const restored = await restoreMinimizedGeminiOwnedWindow().catch(() => null);
      if (restored && geminiWindowReady(restored) && typeof collectWakePlacement === 'function') {
        void collectWakePlacement().catch(() => undefined);
      }
    }
  }
  if (intent !== connectionEpoch || !token || disconnected) return;
  if (reply.data.placement) await placeSuccessorChat(reply.data.placement, null);
  if (reply.data.placement && typeof invalidateTabsCache === 'function') invalidateTabsCache();
  if (intent !== connectionEpoch || !token || disconnected) return;
  await rememberBackgroundPlacement(reply.data.backgroundPlacement);
  const liveChats = new Set(Array.isArray(reply.data.nonDiscardableConversations) ? reply.data.nonDiscardableConversations : []);
  const liveOpenings = new Set(Array.isArray(reply.data.inputOpeningIds) ? reply.data.inputOpeningIds : []);
  const liveCommands = new Set(Array.isArray(reply.data.commandIds) ? reply.data.commandIds : []);
  const liveSending = Array.isArray(reply.data.inputSendingIds) ? new Set(reply.data.inputSendingIds) : null;
  void reloadForExtensionUpdate(reply.data.extensionUpdate, liveOpenings, liveCommands, liveSending).catch(() => undefined);
  void followApp(reply.data).catch(() => undefined);
  followAppearance(reply.data.appearance);
  const dedicatedGemini = isDedicatedGeminiCompanion();
  if (dedicatedGemini) {
    void revealGeminiChats(reply.data.geminiReveals).catch(() => undefined);
  } else {
    void revealChats(reply.data.reveals).catch(() => undefined);
    void followChat(reply.data.follow).catch(() => undefined);
    void runImageExports(reply.data.imageExports).catch(() => undefined);
  }
  // Only the app's own list of open messages may call a marked page left over; an older app sends none.
  if (Array.isArray(reply.data.inputOpeningIds)) void closeLeftoverOpenings(observedTabs, liveOpenings,
    // A terminal pre-Send failure can veto cleanup, never grant an election or another Send.
    new Set([...(Array.isArray(reply.data.inputs) ? reply.data.inputs : []).map(input => input?.id),
      ...(Array.isArray(reply.data.retainedFailedOpeningIds) ? reply.data.retainedFailedOpeningIds : [])]),
    Array.isArray(reply.data.commandIds) ? liveCommands : null).catch(() => undefined);
  const renderingWanted = tab => {
    if (intent !== connectionEpoch || !token || disconnected) return false;
    if (liveChats.has(conversationForTab(tab))) return true;
    try {
      const url = new URL(tab.url);
      // A worker/resume owns a command before it owns a provider conversation.
      // Discard protection alone does not let a minimized page paint its editor.
      // Reuse the created-tab custody and the app's current command publication.
      const custody = discardProtectedTabs[String(tab.id)];
      const queryCommand = url.searchParams.get('clf'), hashCommand = new URLSearchParams(url.hash.slice(1)).get('clf');
      if (custody && custody !== true && liveCommands.has(custody.commandId) &&
          tab.status !== 'loading' && !tab.pendingUrl &&
          Date.now() >= custody.at && Date.now() - custody.at < COMMAND_TAB_PROTECTION_MS &&
          !Object.prototype.hasOwnProperty.call(terminalDocuments, String(tab.id)) &&
          (!custody.documentId || custody.documentId === tabDocuments[String(tab.id)])) {
        // Once the provider conversation is bound, its ordinary live-chat grant
        // takes over. A manual move to another chat cannot borrow this opening.
        const start = custody.url ? new URL(custody.url) : null;
        if (!conversationFromUrl(tab.url) && isSupportedChatUrl(url.href) && start &&
            url.origin === start.origin && url.pathname === start.pathname &&
            (!queryCommand || !hashCommand || queryCommand === hashCommand) &&
            (queryCommand || hashCommand) === custody.commandId) return true;
      }
      const id = url.searchParams.get('cos-input') || new URLSearchParams(url.hash.slice(1)).get('cos-input');
      const opening = inputOpenings[id];
      const inputProvider = opening?.provider === 'gemini' ? 'gemini' : 'chatgpt';
      if (liveOpenings.has(id) && opening?.tab === tab.id &&
          isProviderChatUrl(tab.pendingUrl || tab.url, inputProvider)) return true;
      // Reuse has no input marker until native New Chat/Work -> Chat finishes.
      // Its elected document owns that one transition, including the home render.
      return Object.entries(inputOpenings).some(([inputId, opening]) => {
        const provider = opening.provider === 'gemini' ? 'gemini' : 'chatgpt';
        return liveOpenings.has(inputId) && opening.stage === 'preparing' && opening.tab === tab.id &&
        opening.documentId === tabDocuments[String(tab.id)] &&
        !Object.prototype.hasOwnProperty.call(terminalDocuments, String(tab.id)) &&
        (tab.url === opening.url && tabEpochs[String(tab.id)] === opening.navigationEpoch ||
          conversationFromUrl(opening.url) && isProviderChatUrl(opening.url, provider) && isProviderChatUrl(tab.url, provider) && isNewChatUrl(url.href) && !id &&
          tabEpochs[String(tab.id)] >= opening.navigationEpoch && tabEpochs[String(tab.id)] <= opening.navigationEpoch + 1);
      });
    } catch { return false; }
  };
  const refreshRendering = async (tabs) => {
    if (!activeTabs || intent !== connectionEpoch || !token || disconnected) return;
    tabs ||= await chrome.tabs.query({ url: CHAT_TAB_URLS });
    const scopedTabs = isStaging
      ? tabs
      : tabs.filter(tab => isProviderChatUrl(tab?.pendingUrl || tab?.url, isDedicatedGeminiCompanion() ? 'gemini' : 'chatgpt'));
    // Bounded, and never fatal to the pass: a lease is a debugger command to each background chat tab,
    // and one that never answered, or failed to release, kept every later pass from reaching its repairs
    // (2026-11-01: a Loop chat's repairs were handed out ten times and never claimed, twice).
    if (intent === connectionEpoch && token && !disconnected)
      await renderingLeases(() => activeTabs.set('policy', scopedTabs.filter(renderingWanted), renderingWanted));
  };
  // Reuse the app's current work policy. Old history, pins and tab presence do not qualify.
  await refreshRendering(observedTabs);
  const tabsRenderingKey = list => list
    .map(tab => `${tab?.id ?? ''}:${tab?.pendingUrl || tab?.url || ''}:${tab?.status || ''}`)
    .sort()
    .join('|');
  const initialRenderingKey = tabsRenderingKey(observedTabs);
  const initialOpeningsJson = JSON.stringify(inputOpenings);
  const liveRenderScopes = Array.isArray(reply.data.commandIds) ? new Set([
    ...liveCommands,
    ...liveOpenings,
    ...(liveSending ?? []),
    ...(Array.isArray(reply.data.inputs) ? reply.data.inputs.map(row => row?.id).filter(Boolean) : [])
  ]) : null;
  await pruneCommandRenderScopes(liveRenderScopes);
  // Diagnostic page reads share one bounded flight and never delay recovery or input.
  publishCompanionDiagnostics();
  connectWakeSocket();
  void pumpBrowserControl().catch(() => undefined);
  // Quoted back exactly as they arrived. A token names the handout being answered, so that a
  // receipt this pass sends late cannot close a repair the app has since raised for a different
  // turn. An entry missing either half is not actionable and is dropped rather than guessed at.
  const repairs = (Array.isArray(reply.data.repairs) ? reply.data.repairs : [])
    .map((entry) => ({
      conversationId: cleanConversationId(entry && entry.conversationId),
      token: entry && typeof entry.token === 'string' ? entry.token : '',
      reason: typeof entry?.reason === 'string' ? entry.reason : '',
      provider: entry?.provider === 'gemini' ? 'gemini' : 'chatgpt',
      slotId: typeof entry?.slotId === 'string' && entry.slotId.trim() ? entry.slotId.trim() : null,
      requiresClaim: entry?.requiresClaim === true,
      continueFollows: entry?.continueFollows === true,
      suspended: entry?.reason === 'stalled',
      focus: Boolean(entry && entry.focus === true),
      // The app's own automatic sends in this chat, with their message ids (#2074): bounded, well-formed only.
      ...(Array.isArray(entry?.ownSent) ? { ownSent: entry.ownSent
        .filter((sent) => sent && typeof sent.text === 'string' && sent.text.length <= 100_000 &&
          typeof sent.messageId === 'string' && sent.messageId.length <= 200)
        .map((sent) => ({ text: sent.text, messageId: sent.messageId })).slice(0, 10) } : {})
    }))
    .filter((entry) => entry.conversationId && entry.token);
  // Fulfilling a due repair must not wait behind window layout, input preparation
  // or serial idle-tab probes. Keep the same single maintenance owner and receipt.
  // Dedicated Gemini profiles execute only Gemini repairs matching their enrolled slot;
  // ordinary profiles never claim or reopen Gemini repairs outside isolated staging.
  const actionableRepairs = dedicatedGemini
    ? repairs.filter((entry) =>
        entry.provider === 'gemini' &&
        mainGeminiGrantPresent() &&
        (!entry.slotId || geminiMainGrant?.slotId === entry.slotId)
      )
    : repairs.filter((entry) => entry.provider !== 'gemini' || (isStaging && !entry.slotId));
  if (actionableRepairs.length > 0) {
    await performBrowserRepairs(actionableRepairs, reply.data);
    if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
  }
  if (PORTS.length === 1 && PORTS[0] === 48765)
    console.info('gemini-staging: maintenance passed repairs', { count: repairs.length });
  // Reuse this maintenance scan/cadence; recorder repair must never delay owed actions.
  // A staging Gemini tab may survive an extension reload with no isolated
  // recorder. Recover it through the same bounded maintenance lease, never by
  // reloading or replaying its old native Send.
  void restoreSilentRecorders(observedTabs.filter(tab =>
    dedicatedGemini ? isProviderChatUrl(tab.url, 'gemini') : (isProviderChatUrl(tab.url, 'chatgpt') || isProviderChatUrl(tab.url, 'gemini'))), intent).catch(() => undefined);
  await applyRequestedBrowserPreferences(reply.data.browserPreferenceRequest);
  void offerStopTurns(reply.data.stopTurns, reply.data.background === true);
  const bounds = reply.data.browserWindowBounds;
  if (bounds && Number.isInteger(bounds.width) && bounds.width > 0 && bounds.width <= 800 &&
      Number.isInteger(bounds.height) && bounds.height > 0 && bounds.height <= 600) {
    backgroundWindowBounds = { width: bounds.width, height: bounds.height,
      ...(Number.isInteger(bounds.left) && Number.isInteger(bounds.top) ? { left: bounds.left, top: bounds.top } : {}) };
  }
  const backgroundReady = dedicatedGemini ? true : await reconcileBackgroundWindow(reply.data);
  if (!dedicatedGemini && typeof invalidateTabsCache === 'function') invalidateTabsCache();
  await rememberGeminiDomRules(reply.data.geminiDomRules, observedTabs);
  const repairConversations = new Set(repairs.map(entry => entry.conversationId));
  // Reloading the same document races its final input offer. Repair it now; the
  // still-durable app row is offered on the next status pass after the reload.
  const inputs = Array.isArray(reply.data.inputs)
    ? reply.data.inputs.filter(input => !repairConversations.has(cleanConversationId(input?.conversationId)))
    : reply.data.inputs;
  const hasActionableInputs = Array.isArray(inputs) && inputs.length > 0;
  if (hasActionableInputs) {
    // Deliver owed inputs ahead of non-critical keep-awake/connector metadata sync.
    await deliverDesktopInputs(inputs, reply.data.background === true, reply.data.reusableConversations, reply.data.inputOpeningIds, refreshRendering);
    if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
  }
  const keepAwakeLiveChats = Array.isArray(reply.data.nonDiscardableConversations) ? liveChats : null;
  const closableForKeepAwake = new Set(
    (Array.isArray(reply.data.closableConversations) ? reply.data.closableConversations : [])
      .map(cleanConversationId)
      .filter(Boolean)
  );
  const revivableWorkerChats = Array.isArray(reply.data.workerConversations)
    ? new Set(reply.data.workerConversations.map(cleanConversationId).filter(id => id && !closableForKeepAwake.has(id)))
    : null;
  await syncKeepAwake(observedTabs, true, keepAwakeLiveChats, revivableWorkerChats).catch(() => undefined);
  // The placement was already consumed immediately after the authenticated
  // /status response; the later rendering pass observes its created tab.
  if (!dedicatedGemini) inspectRequestedModels(reply.data.modelCatalogRequest);
  await rememberConnectorNames(reply.data.connectorNames);
  await rememberConnectorApps(reply.data.connectorApps);
  if (!dedicatedGemini) {
    inspectRequestedPluginRefresh(reply.data.pluginRefreshRequests, reply.data.background === true, reply.data.browserOnly === true);
    void inspectProjectCreates(reply.data.projectCreateRequests);
  }
  if (!hasActionableInputs) {
    await deliverDesktopInputs(inputs, reply.data.background === true, reply.data.reusableConversations, reply.data.inputOpeningIds, refreshRendering);
  }
  if (!geminiDesktopInputPending) void inspectRequestedGeminiModels(reply.data.geminiModelCatalogRequest ?? null);
  void inspectRequestedGeminiUsage(reply.data.geminiUsageRequest ?? null);
  if (!backgroundReady) {
    await reconcileBackgroundWindow(reply.data);
    if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
  }
  const monitoring = reply.data.recoveryMonitoring === true;
  if (monitoring !== recoveryMonitoring) {
    recoveryMonitoring = monitoring;
    await persistLive().catch(() => undefined);
  }
  if (await acceptBrowserRevivals(reply.data)) {
    await recoverDeferredRevivals();
    if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
  }
  const nonDiscardable = new Set(
    (Array.isArray(reply.data.nonDiscardableConversations) ? reply.data.nonDiscardableConversations : [])
      .map(cleanConversationId)
      .filter(Boolean)
  );
  const protectionWork = nonDiscardable.size > 0 || Object.keys(discardProtectedTabs).length > 0;
  // Chats the app has finished with: compacted source chats and stopped worker chats beyond
  // the ones the prime is likely to come back to. Their tabs are memory and nothing else.
  const closable = new Set(
    (Array.isArray(reply.data.closableConversations) ? reply.data.closableConversations : [])
      .map(cleanConversationId)
      .filter((conversationId) => conversationId && !nonDiscardable.has(conversationId))
  );
  const managedWork = Array.isArray(reply.data.managedConversations) && reply.data.managedConversations.length > 0;
  const geminiDiscardWork = typeof chrome?.tabs?.discard === 'function' &&
    observedTabs.filter(tab => tab && tab.discarded !== true && isGeminiUrl(tab.url)).length > GEMINI_KEEP_LOADED_RECENT;
  const chatGptDiscardWork = typeof chrome?.tabs?.discard === 'function' &&
    observedTabs.filter(tab => tab && tab.discarded !== true && isChatGptUrl(tab.url) && Boolean(conversationFromUrl(tab.url))).length > CHATGPT_KEEP_LOADED_RECENT;
  if (!protectionWork && !managedWork && closable.size === 0 && repairs.length === 0 && !geminiDiscardWork && !chatGptDiscardWork) return clearRetryIfIdle();
  let tabs = [];
  try {
    tabs = await queryTabsCached({ url: statusTabUrls });
  } catch {
    return;
  }
  // Include this pass's newly elected input tab only when an input tab was opened/elected
  // or the tab set/URLs changed since the initial refreshRendering(observedTabs) pass.
  if (JSON.stringify(inputOpenings) !== initialOpeningsJson || tabsRenderingKey(tabs) !== initialRenderingKey) {
    await refreshRendering(tabs);
  }
  tabs = await pruneManagedTabs(tabs, reply.data, nonDiscardable, closable);
  let releasedProtection = false;
  if (protectionWork) {
    let changed = false;
    for (const tab of tabs) {
      if (!Number.isInteger(tab && tab.id)) continue;
      const key = String(tab.id);
      const custody = discardProtectedTabs[key];
      const ours = Boolean(custody);
      const conversation = conversationForTab(tab);
      const carrying = custody && custody !== true && Array.isArray(reply.data.commandIds) &&
        reply.data.commandIds.includes(custody.commandId) && Date.now() >= custody.at &&
        Date.now() - custody.at < COMMAND_TAB_PROTECTION_MS &&
        (!custody.conversationId || custody.conversationId === conversation) &&
        (!tab.pendingUrl || tab.pendingUrl === tab.url ||
          !conversation && tab.pendingUrl === custody.url);
      if (carrying && conversation && !custody.conversationId) {
        custody.conversationId = conversation;
        changed = true;
      }
      // Legacy input openings still use their marker; a retired command cannot borrow it.
      const opening = custody === true && !conversation && /[?&#](?:clf|cos-input)=/.test(tab.pendingUrl || tab.url || '');
      const protect = opening || carrying || nonDiscardable.has(conversation);
      if (custody && custody !== true && !carrying && protect) {
        discardProtectedTabs[key] = true;
        changed = true;
      }
      if (protect && tab.autoDiscardable !== false) {
        try {
          await chrome.tabs.update(tab.id, { autoDiscardable: false });
          if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
          if (!ours) {
            discardProtectedTabs[key] = true;
            changed = true;
          }
        } catch {
          // The tab changed after the scan. Its lifecycle event or the next pass reconciles it.
        }
      } else if (!protect && ours) {
        try {
          await chrome.tabs.update(tab.id, { autoDiscardable: true });
          if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
          delete discardProtectedTabs[key];
          changed = true;
          releasedProtection = true;
        } catch {
          // Keep ownership so a transient failure cannot leave the tab protected forever.
        }
      }
    }
    if (changed) await persistLive().catch(() => undefined);
  }
  if (releasedProtection && keepAwakeLiveChats && typeof keepAwakeLiveChats.has === 'function') {
    await syncKeepAwake(tabs, true, keepAwakeLiveChats, revivableWorkerChats).catch(() => undefined);
  }
  if (geminiDiscardWork) {
    await discardIdleGeminiTabs(tabs, reply.data).catch(() => undefined);
  }
  if (chatGptDiscardWork) {
    await discardIdleChatGptTabs(tabs, reply.data).catch(() => undefined);
  }
  if (repairs.length === 0) return clearRetryIfIdle();
  } finally {
    if (ownTabsCache) tabsCache = null;
  }
}

/** "changed-progress:app-progress" from a second repair check that saw the page move. */
function repairChangeDetail(latest) {
  const part = ['turn', 'question', 'progress'].includes(latest.changed) ? latest.changed : 'unknown';
  const by = part === 'progress' && typeof latest.progressBy === 'string' && /^[a-z_-]{1,32}$/.test(latest.progressBy)
    ? `:${latest.progressBy}` : '';
  return `changed-${part}${by}`;
}

async function performBrowserRepairs(repairs, policy) {
  const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
  for (const { conversationId, token, reason, provider, slotId, focus, requiresClaim, continueFollows, suspended, ownSent } of repairs) {
    // P1-03: Multi-slot Gemini repair isolation. Never inspect tabs, claim `/repairs/claim`,
    // open a Gemini tab, or report repaired/repairFailed for a slot not owned by this browser's grant.
    if (provider === 'gemini' && (!isStaging || slotId)) {
      if (!isDedicatedGeminiCompanion() || !mainGeminiGrantPresent() || (slotId && geminiMainGrant?.slotId !== slotId)) {
        continue;
      }
    }
    // Re-scanned per repair rather than reused from above. Earlier entries in this same batch
    // may have created a tab, and the scan has to be the state immediately before the action or
    // the duplicate rule below is deciding on a tab list that no longer exists.
    let live = [];
    try {
      const repairTabQuery = { url: provider === 'gemini' ? GEMINI_TAB_URLS : CHATGPT_TAB_URLS };
      // The maintenance cache can predate this handout. Repair claims and
      // browser actions must use a fresh scan, even without a tab event.
      live = await chrome.tabs.query(repairTabQuery);
    } catch {
      return;
    }
    const candidates = live.filter((tab) => conversationForTab(tab) === conversationId &&
      (!suspended || tab.discarded === true || tab.frozen === true));
    // One chat is one tab. Bailing out on two copies left the chat broken *and* left the
    // duplicate sitting there, so the ambiguity is resolved instead: reload the copy this
    // worker's registry already binds to the conversation, falling back to the lowest tab id so
    // two passes never pick differently. A tab is only ever created when the chat has none.
    const owned = candidates.filter((tab) => tabConversations[tab.id] === conversationId);
    const [target] = (owned.length > 0 ? owned : candidates).sort((a, b) => a.id - b.id);
    const repairAction = target ? 'reloaded' : 'reopened';
    try {
      const documentId = target ? tabDocuments[String(target.id)] : null;
      // Suspension grants a reload of a still-suspended shell, never a new tab.
      if (suspended) {
        if (!target) continue;
        const documentId = tabDocuments[String(target.id)];
        const current = await chrome.tabs.get(target.id);
        if (current.pendingUrl || conversationForTab(current) !== conversationId ||
            (current.discarded !== true && current.frozen !== true) ||
            tabDocuments[String(target.id)] !== documentId) continue;
      }
      if (!target && policy.browserOnly === true) continue;
      // Select the working tab within Chrome without stealing OS focus from the
      // desktop app. Tab selection and window activation are separate operations.
      // In tab-group mode the tab sits in the user's own window, where selecting it would switch
      // what they are looking at (#128); only the app's background window is ours to select in.
      if (target && focus && (backgroundPlacement !== 'group' ||
          target.windowId === (await storedBackgroundWindow().catch(() => null))?.id)) {
        await chrome.tabs.update(target.id, { active: true });
        if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
      }
      // The tab scan can yield while attribution recovers or a final/new question
      // retires an interrupted-response repair. Claim only at the action boundary.
      if (requiresClaim) {
        // A responsive document flushes native progress and manual Stop before
        // main revalidates its original grant. An unresponsive page contributes
        // no evidence; main still owns its existing bounded repair authority.
        // A compaction pickup is authorized by its exact WAL token/phase. Its
        // own busy page is what it may recover, not an ordinary turn to keep idle.
        const inspectTurn = target && !suspended;
        const draftOnly = reason === 'compaction';
        // The exact texts the app sent into this chat by itself: one restored into the box is its own
        // leftover, not the person's draft (#2074).
        const own = Array.isArray(ownSent) ? { ownSent } : {};
        const check = inspectTurn ? await tabReply(target.id,
          { type: 'clf-repair-check', conversationId, draftOnly, ...own }, documentId ? { documentId } : undefined) : null;
        if (check?.cleared === 'own-sent') await call(`/status?repairCleared=${encodeURIComponent(token)}`);
        if (check?.safe === false) {
          // The repair stays handed for the next pass; the app logs once why the page held it.
          await call(`/status?repairHeld=${encodeURIComponent(token)}&why=${encodeURIComponent(check.why || 'unknown')}`);
          continue;
        }
        const claim = await call('/repairs/claim', { method: 'POST', body: JSON.stringify({ token }) });
        if (!claim.ok || claim.data?.allowed !== true) continue;
        if (target && !suspended) {
          const latest = inspectTurn ? await tabReply(target.id, { type: 'clf-repair-check', conversationId, draftOnly, ...own,
            ...(check?.safe === true ? { expected: { revision: check.revision, turnId: check.turnId, questionId: check.questionId } } : {}) },
            documentId ? { documentId } : undefined) : null;
          const tab = await chrome.tabs.get(target.id);
          // What exactly stopped the action, so the app's log can say it (#1086): the second
          // check's own reason, a first check the page never answered, or the tab itself.
          const changed = tab.pendingUrl ? 'navigating'
            : conversationForTab(tab) !== conversationId ? 'other-chat'
            : tabDocuments[String(target.id)] !== documentId ? 'new-document'
            : !inspectTurn ? null
            : latest?.safe === false ? (latest.why === 'changed' ? repairChangeDetail(latest) : latest.why || 'unknown')
            : !check?.safe && latest?.safe === true ? 'first-unanswered' : null;
          if (changed) {
            // No browser action occurred. Release only this exact claim; a
            // concurrently retired episode cannot be reconstructed by this ACK.
            await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=${encodeURIComponent(changed)}`);
            continue;
          }
        }
      }
      if (target && suspended && requiresClaim) {
        const tab = await chrome.tabs.get(target.id);
        const changed = tab.pendingUrl ? 'navigating' : conversationForTab(tab) !== conversationId ? 'other-chat'
          : tab.discarded !== true && tab.frozen !== true ? 'woke-up'
          : tabDocuments[String(target.id)] !== documentId ? 'new-document' : null;
        if (changed) {
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=${encodeURIComponent(changed)}`);
          continue;
        }
      }
      if (target && reason === 'compaction' && requiresClaim) {
        // A responsive source already owns the durable compaction ticket. Reloading that exact
        // document destroys an in-progress settle/Stop attempt and can create a two-minute loop
        // where the watchdog keeps interrupting the recovery it is meant to help. Ask the current
        // document to retry its own ticket first; only an unavailable/stale page falls through to
        // the reload path below. The content script still has to pass every source Stop/Send fence.
        const resumed = await tabReply(target.id,
          { type: 'clf-resume-compaction', conversationId }, documentId ? { documentId } : undefined);
        if (resumed?.accepted === true) {
          await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=resumed`);
          continue;
        }
      }
      if (target && (reason === 'unattributed' || reason === 'blind' || reason === 'assistant-error')) {
        // An attribution refresh exists to make a live page report again, not to rescue a
        // broken one, and a reload in the middle of a stream ends that stream: ChatGPT answers
        // it with "Resume stream unavailable" or "could not be loaded", and the turn is lost.
        // Reported in #393 and measured on 2026-09-26. Interrupted-response recovery has the
        // same destructive edge once ChatGPT has already recovered: keep a resumed stream queued
        // for another pass, and retire the episode without navigation only after its exact
        // transport error has disappeared. A still-visible error keeps the existing reload path.
        const status = await tabReply(target.id, { type: 'clf-page-status' },
          documentId ? { documentId } : undefined);
        if (status?.ok === true && status.conversationId !== conversationId) {
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=changed&detail=other-chat`);
          continue;
        }
        if (status?.ok === true && status.streaming === true &&
            (reason !== 'assistant-error' || status.assistantError === false)) {
          // Not a failure: ChatGPT is answering, and the app says so instead of "Reload failed".
          await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=streaming${status.approval === true ? '&approval=1' : ''}`);
          continue;
        }
        if (reason === 'assistant-error' && status?.ok === true && status.assistantError === false) {
          await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=preserved`);
          continue;
        }
      }
      if (target && reason === 'silence' && continueFollows) {
        // A silent chat whose page still shows ChatGPT's own transport error ("Connection
        // interrupted. Waiting for the complete answer", a delivery timeout) is not helped by a
        // reload: on 2026-10-12 each such reload left the prime on the same card or ran into
        // ChatGPT's history limit ("this conversation could not be loaded"), while Stop and a
        // Continue got it working at once. The app files that Continue when this repair is
        // confirmed, and its delivery presses Stop first when ChatGPT still shows it, so the
        // page is left as it is. Only when the app says that Continue will follow: with automatic
        // recovery off and no Goal nothing is filed, and the reload stays the chat's one chance.
        const status = await tabReply(target.id, { type: 'clf-page-status' },
          documentId ? { documentId } : undefined);
        if (status?.ok === true && status.assistantError === true) {
          await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=preserved`);
          continue;
        }
      }
      if (target && reason === 'no-tab') {
        // A no-tab repair exists to give the chat a tab. When it has one again by now, it is
        // usually the tab a worker wake or another command just opened for it, and reloading that
        // tab cut its page off in the middle of the send (#864, #882). A tab that is still loading
        // or answers is the repair; only a silent one is reloaded.
        const tab = await chrome.tabs.get(target.id);
        const loading = tab.status === 'loading' || Boolean(tab.pendingUrl);
        const status = loading ? null : await tabReply(target.id, { type: 'clf-page-status' },
          documentId ? { documentId } : undefined);
        if (loading || status?.ok === true) {
          await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=present`);
          continue;
        }
      }
      if (target) await chrome.tabs.reload(target.id);
      else if (provider === 'gemini') {
        await createDesktopInputTab(`https://gemini.google.com/app/${encodeURIComponent(conversationId)}`, 'gemini', policy.background === true);
      } else {
        await createChatTab(`https://chatgpt.com/c/${encodeURIComponent(conversationId)}`, policy.background === true, focus);
      }
      if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
    } catch {
      // A tab changed between the scan and action, or Chrome refused it. Report the exact failed
      // handout so the app can show the failure while keeping the same repair retryable. The
      // rest of the batch is unaffected: these are separate chats and separate failures.
      await call(`/status?repairFailed=${encodeURIComponent(token)}&repairAction=${repairAction}&why=error`);
      continue;
    }
    await call(`/status?repaired=${encodeURIComponent(token)}&repairAction=${repairAction}`);
  }
}

function conversationStillOpen(conversationId) {
  return Object.values(tabConversations).some((value) => value === conversationId);
}

/**
 * The persisted tab-to-chat cache is an optimization, not proof that a user closed a tab.
 * After a worker restart or a document reload, the cache can be temporarily empty even
 * while Chrome still has the conversation open. Never file a deliberate close from that
 * absence alone. A failed tab query must defer the close rather than assert departure.
 */
async function verifiedConversationGone(conversationId) {
  if (conversationStillOpen(conversationId)) return 'present';
  let tabs;
  try { tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS }); }
  catch { return 'unknown'; }
  if (!Array.isArray(tabs)) return 'unknown';
  // A navigation in progress still carries its *old* committed tab.url. The
  // pending URL is authoritative for departure so we do not keep a chat open
  // merely because the tab is on its way to a different page.
  if (tabs.some(tab => conversationFromUrl(tab.pendingUrl || tab.url) === conversationId)) return 'present';
  // A fresh content-script bind may have arrived while tabs.query was pending.
  return conversationStillOpen(conversationId) ? 'present' : 'gone';
}

// Each pending close is a distinct attempt. Repeated drains may see the same
// reason hundreds of times while a tab stays open; the activity log only needs
// the transition. Weak keys disappear with completed/replaced outbox entries and
// add no fields to persisted closeOutbox records.
const closeDecisionByEntry = new WeakMap();
function noteCloseDecision(entry, action, reason) {
  const previous = closeDecisionByEntry.get(entry);
  if (previous?.action === action && previous?.reason === reason) return;
  closeDecisionByEntry.set(entry, { action, reason });
  // Keep the reason finite and data-free. The app's existing diagnostics report
  // logs one actionable line; the worker console also shows it immediately.
  closeOutboxDecision = { at: Math.max(Date.now(), (closeOutboxDecision?.at || 0) + 1), action, reason };
  console.info(`close outbox: ${action} close; ${reason}`);
  if (typeof publishCompanionDiagnostics === 'function') void publishCompanionDiagnostics(true);
}

async function enqueueClose(conversationId, byExtension = false) {
  const id = cleanConversationId(conversationId);
  if (!id) return false;
  // Publish the final departure and let the existing maintenance pass revoke its protection.
  // The close itself never grants a replacement tab.
  recoveryMonitoring = true;
  const previous = closeOutbox.find((entry) => entry && entry.conversationId === id);
  if (!previous || (!byExtension && previous.byExtension === true)) {
    // A later user close must supersede an unacknowledged automatic departure.
    // Replace the entry so an older in-flight response cannot retire the new fact.
    closeOutbox = closeOutbox.filter((entry) => entry !== previous);
    closeOutbox.push({ conversationId: id, queuedAt: Date.now(), ...(byExtension ? { byExtension: true } : {}) });
    closeOutbox = closeOutbox.slice(-200);
    await persistLive();
  }
  scheduleRetry();
  return true;
}

async function drainCloses() {
  await load();
  if (closing || closeOutbox.length === 0 || !token) return { ok: true, pending: closeOutbox.length };
  closing = true;
  let changed = false;
  try {
    for (const entry of [...closeOutbox]) {
      const conversationId = cleanConversationId(entry && entry.conversationId);
      if (!conversationId) {
        closeOutbox = closeOutbox.filter((candidate) => candidate !== entry);
        changed = true;
        continue;
      }
      // An extension-owned navigation already has exact authority for this
      // departure. Its old tab URL may still be visible while Chrome navigates;
      // checking it would incorrectly suppress the close (#1086).
      if (entry.byExtension !== true) {
        const presence = await verifiedConversationGone(conversationId);
        if (presence === 'present') {
          if (conversationStillOpen(conversationId)) {
            // A new binding proves this queued close was superseded.
            noteCloseDecision(entry, 'discarded', 'conversation_binding_open');
            closeOutbox = closeOutbox.filter((candidate) => candidate !== entry);
            changed = true;
          } else {
            // A close can be queued before Chrome finishes the navigation.
            // Keep it for the next pass rather than discard the only departure.
            noteCloseDecision(entry, 'deferred', 'chrome_tab_open');
          }
          continue;
        }
        if (presence === 'unknown') {
          noteCloseDecision(entry, 'deferred', 'chrome_inventory_unavailable');
          continue;
        }
      }
      const result = await call('/closed', {
        method: 'POST',
        // Only a proven managed removal is non-manual; legacy/unknown departures stay conservative.
        body: JSON.stringify({ conversationId, manual: entry.byExtension !== true })
      });
      if (!result.ok) {
        scheduleRetry();
        break;
      }
      closeOutbox = closeOutbox.filter((candidate) => candidate !== entry);
      changed = true;
    }
    if (changed) await persistLive();
    clearRetryIfIdle();
    return { ok: true, pending: closeOutbox.length };
  } finally {
    closing = false;
  }
}

/**
 * Removes one tab's ownership and closes the app-side conversation only if it was last.
 *
 * `expected` protects an old page's delayed close from deleting a mapping that the same
 * tab has already replaced with a new conversation.
 */
/** A borrowed page leaves its chat within seconds; an older record belongs to a borrow that was abandoned. */
const TAB_REUSE_MS = 2 * 60_000;
/**
 * Whether this chat leaving this exact document was the borrow recorded in `tabReuses`. Spent on
 * first use: once the chat has left, any later departure of it is the user's again.
 */
function spendTabReuse(tab, conversationId, documentId) {
  const key = String(tab), row = tabReuses[key];
  if (!row || !documentId || row.documentId !== documentId || row.conversationId !== cleanConversationId(conversationId)) return false;
  delete tabReuses[key];
  void persistLive().catch(() => undefined);
  if (!(Date.now() - row.at < TAB_REUSE_MS)) return false;
  return true;
}

async function releaseTab(tab, expected = null, expectedDocument = null, expectedEpoch = null, byExtension = false) {
  await load();
  if (typeof tab !== 'number') return { ok: true, closed: false };
  const key = String(tab);
  const stillOwned = () =>
    (!expectedDocument || tabDocuments[key] === expectedDocument) &&
    (!Number.isSafeInteger(expectedEpoch) || tabEpochs[key] === expectedEpoch);
  if (!stillOwned()) return { ok: true, closed: false };
  // A fresh chat can have durable provisional observations before ChatGPT assigns /c/<id>.
  // Once this browser tab concretely leaves ChatGPT (or closes), those observations cannot be
  // safely rebound to a later unrelated chat that happens to reuse the same tab id.
  const provisional = expectedDocument ? `tab-${tab}:${expectedDocument}` : null;
  const reloadProvisional = reloadProvisionalKey(tab);
  const beforeJournal = journal.length;
  journal = journal.filter(
    (entry) =>
      (!provisional || entry.provisional !== provisional) &&
      (!reloadProvisional || entry.provisional !== reloadProvisional)
  );
  if (journal.length !== beforeJournal) await persistJournal();
  if (!stillOwned()) return { ok: true, closed: false };
  const current = cleanConversationId(tabConversations[key]);
  const wanted = cleanConversationId(expected);
  const protectedHere = Boolean(discardProtectedTabs[key]);
  if (current && (!wanted || current === wanted)) {
    delete tabConversations[key];
  }
  if (protectedHere) {
    try {
      await chrome.tabs.update(tab, { autoDiscardable: true });
    } catch {
      // A closed tab needs no restoration; navigation races are reconciled on the next pass.
    }
    delete discardProtectedTabs[key];
  }
  if ((current && (!wanted || current === wanted)) || protectedHere) await persistLive();
  if (!stillOwned()) return { ok: true, closed: false };
  const conversationId = wanted || current;
  if (!conversationId || conversationStillOpen(conversationId)) {
    return { ok: true, closed: false };
  }
  // Deliver anything still queued before telling the app the final browser view is gone.
  await drain();
  if (!stillOwned() || conversationStillOpen(conversationId)) return { ok: true, closed: false };
  await enqueueClose(conversationId, byExtension);
  const delivered = await drainCloses();
  // Closing runs inside this tab's ownership queue. Maintenance can offer input to
  // the same document and await its claim through that queue: awaiting it here
  // deadlocks New Chat reuse. Request the existing flight's next pass, then release
  // tab ownership so the elected document can claim its queued input.
  if (delivered.pending === 0) void maintain(true).catch(() => undefined);
  return { ok: true, closed: delivered.pending === 0, pendingClose: delivered.pending };
}

function conversationFromUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:') return null;
    if (url.hostname === 'gemini.google.com') {
      const gemini = /^\/app\/([0-9a-f]{16})\/?$/i.exec(url.pathname);
      return gemini ? gemini[1] : null;
    }
    if (url.hostname !== 'chatgpt.com' && url.hostname !== 'chat.openai.com') return null;
    // Matches chatgpt-dom.js: a Project conversation is `/g/<project>/c/<id>`, while
    // `/share/c/<id>` is a public snapshot the service worker must never bind a tab to.
    const match = /^\/(?:g\/[^/]+\/)?c\/([0-9a-f-]{8,64})(?:\/|$)/i.exec(url.pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * The ChatGPT Project a URL belongs to, or null.
 *
 * Matches src/main/session/continuation.ts's
 * normalizeProjectId: only `g-p-` plus 32 hex digits counts. A Project chat's path appends the
 * Project's display name to that id, so the name is stripped here rather than carried into an
 * address that a rename would invalidate. Custom GPTs are also served from `/g/`, and their
 * slugs do not have this shape, so they are correctly not Projects.
 */
function projectFromUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || (url.hostname !== 'chatgpt.com' && url.hostname !== 'chat.openai.com')) return null;
    if (url.pathname.length > 512) return null;
    const match = /^\/g\/(g-p-[0-9a-f]{32})(?:-[^/]*)?\//i.exec(url.pathname);
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

const CHATGPT_PROJECT_ID = /^g-p-[0-9a-f]{32}$/;

/**
 * The ChatGPT Project the recording tab shows this chat in (#1744), from the tab's own URL: the
 * chat's own Project route (`/g/g-p-…/c/<id>`) or, for a fresh chat's first observations before
 * ChatGPT names it, the Project home it was started on. Null when the tab is on another chat,
 * on a route without a chat for a named one, outside any Project, or cannot be read.
 */
async function tabChatgptProject(source, conversationId) {
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  if (!tab || tab.pendingUrl) return null;
  const shown = conversationFromUrl(tab.url);
  // A named chat counts only on its own route; a route without a chat (the Project home) only
  // for a fresh chat's first observations, so a late batch never takes the Project shown by then.
  if (shown ? shown !== conversationId : Boolean(conversationId)) return null;
  return projectFromUrl(tab.url);
}

function isChatGptUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:') return false;
    return url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com';
  } catch {
    return false;
  }
}

/** Gemini must be checked independently of ChatGPT and without trusting URL text. */
function isGeminiUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && url.hostname === 'gemini.google.com' &&
      /^\/app(?:\/[0-9a-f]{16})?\/?$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function isGeminiUsageUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && url.hostname === 'gemini.google.com' &&
      /^\/usage(?:\/|$)/i.test(url.pathname);
  } catch {
    return false;
  }
}

/** A supported provider's exact page lease URL, never a foreign Google page. */
function isSupportedChatUrl(value) {
  return isChatGptUrl(value) || isGeminiUrl(value);
}

/** A provider's empty chat route, before its first user message receives an id. */
function isNewChatUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:') return false;
    if (url.hostname === 'gemini.google.com') return /^\/app\/?$/.test(url.pathname);
    return (url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com') && (url.pathname === '/' || url.pathname === '');
  } catch {
    return false;
  }
}

function isProviderChatUrl(value, provider) {
  if (provider === 'gemini') return isGeminiUrl(value);
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && (url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com');
  } catch {
    return false;
  }
}

/** Serializes every ownership transition and owned side effect for one browser tab. */
const tabOperationQueues = new Map();

/**
 * Which checkpoint fields may cross to the app, and what each one has to look like.
 *
 * Named in one list rather than eight hand-copied ternaries, because this body is rebuilt
 * field by field and a field nobody remembered to list is dropped in silence with both ends
 * of the feature looking correct. `destinationLost` did exactly that: content.js sends it and
 * bridge.ts acts on it, so the page could prove a brief never left it and the app would have
 * retired the lease and re-offered the brief at once — but the relay never carried the field,
 * so that path could not run and the chat waited out the whole lease instead.
 *
 * Still an allowlist, not a passthrough: nothing reaches the app unless it is named here, and
 * every field stays token-paired, because the field only says anything about the transaction
 * the token names.
 */
const COMPACT_CHECKPOINT_FLAGS = [
  'sourceAttempt',
  'sourceDispatch',
  'sourceUndelivered',
  'sourceLost',
  'sourceDeferred',
  'destinationAttempt',
  'destinationDispatch',
  'destinationLost'
];
const COMPACT_CHECKPOINT_TEXT = ['summary', 'sourceMessageId', 'destinationMessageId', 'sourceError', 'sourceErrorCode', 'before', 'newestUserMessage'];
// Not a checkpoint of its own: it qualifies `sourceMessageId` by saying how far that exact
// marked response has grown. Sent only alongside the field it describes, so a bare count can
// never move a deadline by itself. `documentSince` likewise only qualifies the newest message a
// document reports for `sourceUndelivered`.
const COMPACT_CHECKPOINT_COUNTS = { sourceProgress: 'sourceMessageId', documentSince: 'newestUserMessage' };

function compactCheckpointFields(message) {
  if (!message || typeof message.token !== 'string') return {};
  const fields = {};
  for (const flag of COMPACT_CHECKPOINT_FLAGS) {
    if (message[flag] === true) fields[flag] = true;
  }
  for (const name of COMPACT_CHECKPOINT_TEXT) {
    if (typeof message[name] === 'string') fields[name] = message[name];
  }
  for (const [name, requires] of Object.entries(COMPACT_CHECKPOINT_COUNTS)) {
    if (Number.isSafeInteger(message[name]) && typeof fields[requires] === 'string') fields[name] = message[name];
  }
  return Object.keys(fields).length > 0 ? { token: message.token, ...fields } : {};
}

function serializeTab(tab, operation) {
  if (!Number.isInteger(tab)) return operation();
  const prior = tabOperationQueues.get(tab) || Promise.resolve();
  const current = prior.then(operation, operation);
  const tracked = current.finally(() => {
    if (tabOperationQueues.get(tab) === tracked) tabOperationQueues.delete(tab);
  });
  tabOperationQueues.set(tab, tracked);
  return tracked;
}

/** Best-effort telemetry: one HTTP flight and one coalesced successor per tab, never tab-queue I/O. */
const modelDiagnosticFlights = new Map();
function queueModelDiagnostic(body, source) {
  if (!ownsDocument(source)) return false;
  const report = { body, source, intent: connectionEpoch }, active = modelDiagnosticFlights.get(source.tab);
  if (active) {
    const prior = active.next || active.current, before = prior.body.modelSelection, after = body.modelSelection;
    if (prior.intent === report.intent && prior.source.documentId === source.documentId &&
        prior.source.navigationEpoch === source.navigationEpoch && prior.body.id === body.id && prior.body.client === body.client &&
        before && after && (before.attempt > after.attempt ||
          (before.attempt === after.attempt && before.outcome !== 'pending' && after.outcome === 'pending'))) return true;
    active.next = report;
    return true;
  }
  const flight = { current: null, next: report };
  modelDiagnosticFlights.set(source.tab, flight);
  void (async () => {
    try {
      while (flight.next) {
        const next = flight.current = flight.next;
        flight.next = null;
        const isCurrent = () => next.intent === connectionEpoch && !disconnected && ownsDocument(next.source);
        if (!isCurrent()) continue;
        await call('/commands/step', { method: 'POST', body: JSON.stringify(next.body), isCurrent });
      }
    } finally { modelDiagnosticFlights.delete(source.tab); }
  })().catch(() => undefined);
  return true;
}

async function currentConversationDocument(source, conversationId) {
  if (!conversationId || !ownsDocument(source)) return false;
  const tab = await chrome.tabs.get(source.tab).catch(() => null);
  return Boolean(tab && !tab.pendingUrl && ownsDocument(source) && conversationFromUrl(tab.url) === conversationId);
}

async function checkGeminiContextDelivery(message, source) {
  const { conversationId, agentCommandId, contextCallIds } = message;
  if (typeof conversationId !== 'string' || typeof agentCommandId !== 'string' ||
      !GEMINI_COMMAND_ID.test(agentCommandId) || !Array.isArray(contextCallIds) ||
      contextCallIds.length < 1 || contextCallIds.length > 16 ||
      new Set(contextCallIds).size !== contextCallIds.length ||
      contextCallIds.some(id => typeof id !== 'string' || !/^[a-z0-9._:-]{1,200}$/i.test(id)) ||
      !(await currentConversationDocument(source, conversationId)))
    return { ok: false, error: 'invalid_gemini_context_delivery' };
  const grant = await call('/mcp-bridge/context-delivery', {
    method: 'POST', body: JSON.stringify({ conversationId, agentCommandId, callIds: contextCallIds,
      source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } })
  });
  return grant.ok && grant.data?.ok === true && await currentConversationDocument(source, conversationId)
    ? { ok: true, authorized: true, ...(grant.data?.requestedModel ? { data: { requestedModel: grant.data.requestedModel } } : {}) }
    : { ok: false, error: 'gemini_context_delivery_revoked' };
}

// Non-consuming check before a native file upload can disclose an ordinary
// result. The final Send still needs the irreversible result intent.
async function checkGeminiResultAuthority(message, source) {
  const { conversationId, agentCommandId } = message;
  const connection = connectionEpoch;
  if (typeof conversationId !== 'string' || !/^[a-f0-9]{16}$/i.test(conversationId) ||
      typeof agentCommandId !== 'string' || !GEMINI_COMMAND_ID.test(agentCommandId) ||
      !(await currentConversationDocument(source, conversationId)))
    return { ok: false, error: 'invalid_gemini_result_intent' };
  const grant = await call('/mcp-bridge/result-authority', {
    method: 'POST', body: JSON.stringify({ conversationId, agentCommandId,
      source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } })
  });
  const current = await currentConversationDocument(source, conversationId);
  return grant.ok && grant.data?.ok === true && current && connection === connectionEpoch && !disconnected
    ? { ok: true, authorized: true } : { ok: false, error: 'gemini_result_authority_revoked' };
}

const GEMINI_MCP_RESULT_INTENT_HASH = /^[a-f0-9]{64}$/;

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function validGeminiIntentHashArray(arr) {
  if (!Array.isArray(arr) || arr.length > GEMINI_MCP_RESULT_INTENT_LIMIT) return false;
  for (let i = 0; i < arr.length; i++) {
    if (!Object.hasOwn(arr, i)) return false;
    const value = arr[i];
    if (typeof value !== 'string' || !GEMINI_MCP_RESULT_INTENT_HASH.test(value)) return false;
  }
  return true;
}

function parseGeminiMcpResultIntents(stored) {
  if (stored === undefined) return { ok: true, commands: {}, legacy: [] };
  if (Array.isArray(stored)) {
    return validGeminiIntentHashArray(stored) ? { ok: true, commands: {}, legacy: stored } : { ok: false };
  }
  if (!stored || typeof stored !== 'object') return { ok: false };
  const topKeys = Object.keys(stored);
  if (topKeys.some(key => key !== 'version' && key !== 'commands' && key !== 'legacy') ||
      !Object.hasOwn(stored, 'version') || stored.version !== 2 ||
      !Object.hasOwn(stored, 'commands') || !stored.commands ||
      typeof stored.commands !== 'object' || Array.isArray(stored.commands)) {
    return { ok: false };
  }
  const commandEntries = Object.entries(stored.commands);
  if (commandEntries.length > GEMINI_MCP_RESULT_INTENT_LIMIT) return { ok: false };
  const commands = {};
  for (let i = 0; i < commandEntries.length; i++) {
    const [key, value] = commandEntries[i];
    if (!GEMINI_MCP_RESULT_INTENT_HASH.test(key) || !Number.isSafeInteger(value) ||
        value < 0 || value >= GEMINI_MCP_RESULT_INTENT_LIMIT) {
      return { ok: false };
    }
    commands[key] = value;
  }
  let legacy = [];
  if (Object.hasOwn(stored, 'legacy') && stored.legacy !== undefined) {
    if (!validGeminiIntentHashArray(stored.legacy)) return { ok: false };
    legacy = stored.legacy;
  }
  if (commandEntries.length + legacy.length > GEMINI_MCP_RESULT_INTENT_LIMIT) return { ok: false };
  return { ok: true, commands, legacy };
}

function armGeminiMcpResultIntent(message, source) {
  const { conversationId, agentCommandId, resultTurn } = message;
  const contextCallIds = message.contextCallIds;
  const finishDeliveryToken = message.finishDeliveryToken;
  if (finishDeliveryToken !== undefined && (contextCallIds !== undefined ||
      typeof finishDeliveryToken !== 'string' || !/^[a-f0-9-]{36}$/i.test(finishDeliveryToken)))
    return { ok: false, error: 'invalid_gemini_result_intent' };
  if (typeof conversationId !== 'string' || !/^[a-f0-9]{16}$/i.test(conversationId) ||
      typeof agentCommandId !== 'string' || !GEMINI_COMMAND_ID.test(agentCommandId) ||
      !Number.isSafeInteger(resultTurn) || resultTurn < 0 || resultTurn >= GEMINI_MCP_RESULT_INTENT_LIMIT) {
    return { ok: false, error: 'invalid_gemini_result_intent' };
  }
  if (contextCallIds !== undefined && (!Array.isArray(contextCallIds) ||
      contextCallIds.length < 1 || contextCallIds.length > 16 ||
      new Set(contextCallIds).size !== contextCallIds.length ||
      contextCallIds.some(id => typeof id !== 'string' || !/^[a-z0-9._:-]{1,200}$/i.test(id))))
    return { ok: false, error: 'invalid_gemini_result_intent' };
  const connection = connectionEpoch;
  const current = async () => {
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    return connection === connectionEpoch && !disconnected && ownsDocument(source) &&
      Boolean(tab && !tab.pendingUrl && isGeminiUrl(tab.url) && conversationFromUrl(tab.url) === conversationId);
  };
  // One serialized Chrome-local publication across all tabs. Document and epoch
  // govern the current grant, but never partition the irreversible intent.
  // The committed worker Send roots turn zero. Only an accepted native result
  // can advance that command's causal turn in content.
  const operation = geminiMcpResultIntentWrites.then(async () => {
    try {
      if (!(await current())) return { ok: false, error: 'stale_document' };
      const stored = (await chrome.storage.local.get(GEMINI_MCP_RESULT_INTENTS))[GEMINI_MCP_RESULT_INTENTS];
      const parsed = parseGeminiMcpResultIntents(stored);
      if (!parsed.ok) return { ok: false, error: 'gemini_result_intent_storage_invalid' };
      const cmdHash = await sha256Hex(JSON.stringify([conversationId, agentCommandId]));
      if (parsed.legacy.length > 0) {
        const legacyKey = await sha256Hex(JSON.stringify([conversationId, agentCommandId, resultTurn]));
        if (parsed.legacy.includes(legacyKey)) return { ok: false, error: 'gemini_result_already_armed' };
      }
      const nextCommands = parsed.commands;
      if (Object.hasOwn(nextCommands, cmdHash) && resultTurn <= nextCommands[cmdHash]) {
        return { ok: false, error: 'gemini_result_already_armed' };
      }
      delete nextCommands[cmdHash];
      nextCommands[cmdHash] = resultTurn;
      const commandKeys = Object.keys(nextCommands);
      while (commandKeys.length > GEMINI_MCP_RESULT_INTENT_LIMIT) {
        delete nextCommands[commandKeys.shift()];
      }
      // Preserve pre-upgrade legacy hashes; evict only the oldest hash(es) when total entries
      // would exceed GEMINI_MCP_RESULT_INTENT_LIMIT so full legacy profiles never stay bricked.
      const maxLegacy = Math.max(0, GEMINI_MCP_RESULT_INTENT_LIMIT - commandKeys.length);
      const nextLegacy = parsed.legacy.length > maxLegacy
        ? parsed.legacy.slice(parsed.legacy.length - maxLegacy)
        : parsed.legacy;
      const nextStored = nextLegacy.length > 0
        ? { version: 2, commands: nextCommands, legacy: nextLegacy }
        : { version: 2, commands: nextCommands };
      if (!(await current())) return { ok: false, error: 'stale_document' };
      await chrome.storage.local.set({ [GEMINI_MCP_RESULT_INTENTS]: nextStored });
      if (!(await current())) return { ok: false, error: 'stale_document' };
      if (typeof mainGeminiGrantPresent === 'function' && mainGeminiGrantPresent() &&
          typeof ensureMainGeminiTabRendering === 'function') {
        await ensureMainGeminiTabRendering(source, agentCommandId);
      }
      if (contextCallIds) {
        const grant = await checkGeminiContextDelivery(message, source);
        if (!grant.ok || !(await current()))
          return { ok: false, error: 'gemini_context_delivery_revoked' };
      } else {
        // Chrome's irreversible intent prevents replay; it does not own the
        // stopped/retired command. Main must authorize ordinary errors/results too.
        const grant = await call('/mcp-bridge/result-authority', {
          method: 'POST', body: JSON.stringify({ conversationId, agentCommandId,
            ...(finishDeliveryToken ? { finishDeliveryToken } : {}),
            source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } })
        });
        if (!grant.ok || grant.data?.ok !== true || !(await current()))
          return { ok: false, error: 'gemini_result_authority_revoked' };
      }
      return { ok: true, authorized: true };
    } catch {
      return { ok: false, error: 'gemini_result_intent_storage_denied' };
    }
  });
  geminiMcpResultIntentWrites = operation;
  return operation;
}

/** Bind the exact accepted opening before any path can publish its first recorder evidence. */
async function bindPendingInputProject(message, source, conversationId) {
  const claim = message.projectInput;
  if (!claim) return { ok: true, projectBound: undefined };
  const ownerPrefix = `${source.tab}:${source.documentId}:`;
  if (!conversationId || !/^[a-f0-9-]{36}$/i.test(String(claim.id || '')) ||
      typeof claim.owner !== 'string' || !claim.owner.startsWith(ownerPrefix)) {
    return { ok: false, error: 'project_binding_pending' };
  }
  // A fresh Send legitimately promotes the same document from no route to /c/<id> and its
  // navigation epoch can advance. The stable document plus the input ledger's exact owner is
  // the authority; re-read Chrome around the app await so a later document/route cannot inherit it.
  if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'project_binding_pending' };
  const bound = await call('/input/bind', {
    method: 'POST', body: JSON.stringify({ id: claim.id, owner: claim.owner, conversationId })
  });
  if (!bound.ok || bound.data?.ok !== true || !(await currentConversationDocument(source, conversationId))) {
    return { ok: false, error: 'project_binding_pending' };
  }
  return { ok: true, projectBound: claim.id };
}

/**
 * The approval card's words and an answer's outcome, as this document reported them (2.1.38): the
 * person answers ChatGPT's card in the app, and only the page that shows the card presses it.
 * Bounded and reshaped here, so a page can send nothing else through these two parameters.
 */
function approvalQuery(message) {
  let query = '';
  const card = message.approvalCard;
  if (card && typeof card === 'object' && typeof card.id === 'string' && Array.isArray(card.lines)) {
    const lines = card.lines.filter(line => typeof line === 'string').slice(0, 8).map(line => line.slice(0, 300));
    query += `&approvalCard=${encodeURIComponent(JSON.stringify({ id: card.id.slice(0, 64), lines, allow: card.allow === true }))}`;
  }
  const result = message.approvalResult;
  if (result && typeof result === 'object' && typeof result.token === 'string' && typeof result.outcome === 'string')
    query += `&approvalResult=${encodeURIComponent(JSON.stringify({ token: result.token.slice(0, 64), outcome: result.outcome.slice(0, 20) }))}`;
  return query;
}

const HANDLERS = {
  // A user-visible popup is the only caller. Content/page scripts may never
  // submit enrollment codes; the native app has to have started the pairing.
  async gemini_enroll_claim(message, sender) {
    if (sender?.id !== chrome.runtime.id || sender.tab ||
        typeof message.code !== 'string' || !/^[a-f0-9]{16}$/.test(message.code))
      return { ok: false, error: 'invalid_enrollment_code' };
    if (typeof load === 'function') await load();
    if (disconnected && typeof provision === 'function') {
      connectionEpoch++;
      const paired = await provision(true);
      if (!paired?.ok) return { ok: false, error: paired?.error || 'not_paired' };
    }
    const epoch = connectionEpoch, owner = browserId;
    let response = await call('/gemini/enroll/claim', {
      method: 'POST', body: JSON.stringify({ code: message.code })
    });
    const approvedPort = port;
    const current = () => epoch === connectionEpoch && owner === browserId && approvedPort === port && !disconnected;
    let hadChallenge = false;
    if (response.ok && response.data?.challenge) {
      hadChallenge = true;
      response = await verifyMainGeminiProfile(response.data.challenge, current);
    }
    const clearRejectedChallenge = async () => {
      if (hadChallenge && !dedicatedGeminiProfile) {
        await Promise.resolve(chrome.storage.local?.remove?.('cosGeminiProfileChallenge')).catch(() => undefined);
      }
    };
    if (!current()) {
      await clearRejectedChallenge();
      return { ok: false, error: 'stale_profile_challenge' };
    }
    if (!response.ok || !/^[a-f0-9]{64}$/.test(response.data?.proof || '') ||
        !['pro', 'ultra', 'education'].includes(response.data?.tier)) {
      await clearRejectedChallenge();
      return { ok: false, error: response.data?.error || 'enrollment_refused' };
    }
    geminiMainGrant = { proof: response.data.proof, tier: response.data.tier, browserId, port,
      ...(typeof response.data.slotId === 'string' ? { slotId: response.data.slotId } : {}) };
    geminiOwnedWindowId = null;
    geminiOwnedTabIds = [];
    dedicatedGeminiProfile = true;
    dedicatedGeminiFromLegacyChallenge = false;
    if (typeof browserController !== 'undefined' && browserController) {
      void Promise.resolve(browserController).then(controller => controller?.revoke?.()).catch(() => undefined);
    }
    await chrome.storage.session.set({ geminiMainGrant });
    await Promise.resolve(chrome.storage.local?.set?.({ cosGeminiDedicatedProfile: true })).catch(() => undefined);
    await chrome.storage.session.remove(['geminiOwnedWindowId', 'geminiOwnedTabIds']);
    if (typeof collectWakePlacement === 'function') {
      void collectWakePlacement().catch(() => undefined);
    }
    return { ok: true, tier: geminiMainGrant.tier };
  },
  /** The trusted extension popup, never an arbitrary page, requests a new
   * UNFOCUSED, already-enrolled Gemini-only window for future main workers. */
  async gemini_prepare_window(message, sender) {
    if (sender?.id !== chrome.runtime.id || sender.tab)
      return { ok: false, error: 'gemini_window_popup_only' };
    if (!geminiPrepareWindowFlight) geminiPrepareWindowFlight = (Number.isInteger(message?.windowId)
      ? prepareMainGeminiWindow(message.windowId)
      : prepareMainGeminiWindow()).finally(() => { geminiPrepareWindowFlight = null; });
    return geminiPrepareWindowFlight;
  },
  async gemini_readiness_check(_message, sender) {
    if (sender?.id !== chrome.runtime.id || sender.tab)
      return { ok: false, error: 'gemini_readiness_popup_only' };
    return mainGeminiReadinessStatus();
  },
  async gemini_set_paused(message, sender) {
    if (sender?.id !== chrome.runtime.id || sender.tab || typeof message?.paused !== 'boolean')
      return { ok: false, error: 'gemini_pause_popup_only' };
    if (!mainGeminiGrantPresent() && typeof restoreMainGeminiGrant === 'function') {
      await restoreMainGeminiGrant(true).catch(() => undefined);
    }
    if (!mainGeminiGrantPresent()) return { ok: false, error: 'gemini_main_browser_not_enrolled' };
    const reply = await call('/gemini/placement/pause', {
      method: 'POST', body: JSON.stringify({ paused: message.paused }), timeoutMs: 5_000
    });
    if (!reply.ok || typeof reply.data?.paused !== 'boolean')
      return { ok: false, error: reply.data?.error || 'gemini_pause_failed' };
    if (typeof collectWakePlacement === 'function') await collectWakePlacement().catch(() => undefined);
    return { ok: true, paused: reply.data.paused };
  },
  /**
   * Staging or separately enrolled main Gemini window ONLY: keep the exact
   * worker document visible.
   * Ordinary background mode never focuses Chrome; a user opting out of
   * Background chats explicitly permits presenting this NEW worker in the
   * isolated staging browser, but never an arbitrary/occupied Chrome window.
   * This is pre-Send presentation, not permission to Send, ACK or invoke MCP.
   */
  async gemini_worker_visibility(message, _sender, source) {
    const stagingMode = PORTS.length === 1 && PORTS[0] === 48765;
    const mainMode = !stagingMode && typeof mainGeminiGrantPresent === 'function' && mainGeminiGrantPresent();
    if ((!stagingMode && !mainMode) || !token || disconnected ||
        !ownsDocument(source) || !/^(?:[a-f0-9]{16}|[a-f0-9-]{36}|goal:[a-f0-9]{32})$/i.test(String(message.id || '')))
      return { ok: false, error: 'visibility_not_authorized' };
    let tab = await chrome.tabs.get(source.tab).catch(() => null);
    // A matching clf marker alone is not proof of window ownership.
    if (mainMode && (typeof verifiedGeminiOwnedWindow !== 'function' ||
        (await verifiedGeminiOwnedWindow())?.id !== tab?.windowId))
      return { ok: false, error: 'visibility_window_not_owned' };
    // The isolated content recorder can redeem a marked Gemini command while
    // Chrome still calls the native page "loading" (subresources/SPA). Wait
    // briefly for a complete tab; never make this a permission to use a new
    // document, a pending URL, or an unrelated provider page.
    for (let attempt = 0; attempt < 20 && ownsDocument(source) && tab &&
         tab.status === 'loading' && !tab.pendingUrl && !tab.discarded &&
         !tab.frozen && isGeminiUrl(tab.url); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 125));
      tab = await chrome.tabs.get(source.tab).catch(() => null);
    }
    if (!ownsDocument(source) || !tab || tab.pendingUrl || tab.discarded || tab.frozen ||
        tab.status !== 'complete' || !isGeminiUrl(tab.url))
      return { ok: false, error: 'visibility_document_unavailable' };
    let queryMarker, hashMarker, inputQuery, inputHash, urlPath = '';
    try {
      const url = new URL(tab.url);
      urlPath = url.pathname;
      queryMarker = url.searchParams.get('clf');
      hashMarker = new URLSearchParams(url.hash.slice(1)).get('clf');
      inputQuery = url.searchParams.get('cos-input');
      inputHash = new URLSearchParams(url.hash.slice(1)).get('cos-input');
    } catch { return { ok: false, error: 'visibility_bad_url' }; }
    const hasClf = Boolean(queryMarker || hashMarker);
    const hasCosInput = Boolean(inputQuery || inputHash);
    const idStr = String(message.id || '');
    const isInputUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(idStr);
    const validClf = hasClf && (!queryMarker || queryMarker === idStr) && (!hashMarker || hashMarker === idStr);
    const validCosInput = !hasClf && hasCosInput && (!inputQuery || inputQuery === idStr) && (!inputHash || inputHash === idStr);
    const convMatch = /^\/app\/([0-9a-f]{16})\/?$/i.exec(urlPath);
    const offered = isInputUuid && typeof activeGeminiDesktopInputs !== 'undefined' && typeof activeGeminiDesktopInputs?.get === 'function'
      ? activeGeminiDesktopInputs.get(idStr) : undefined;
    const offeredFresh = Boolean(offered && Date.now() - offered.at <= 180_000);
    const electedRow = isInputUuid && typeof inputOpenings === 'object' && inputOpenings ? inputOpenings[idStr] : null;
    const electedMatch = Boolean(electedRow && electedRow.provider === 'gemini' && electedRow.tab === source.tab &&
      (convMatch
        ? (!electedRow.conversationId || String(electedRow.conversationId).toLowerCase() === convMatch[1].toLowerCase())
        : !electedRow.conversationId));
    // Promoted Gemini tabs retain their original `?clf=` or `?cos-input=` opening marker across
    // Angular SPA `history.replaceState`. Authorize an app-offered follow-up desktop input UUID
    // on its exact promoted conversation (or an elected reused `/app` tab) inside the verified
    // owned window without relaxing `clf`/unpromoted marker fences.
    const validPromotedInput = mainMode && Boolean(convMatch) && isInputUuid && (
      typeof activeGeminiDesktopInputs === 'undefined' && typeof inputOpenings === 'undefined'
        ? true
        : ((offeredFresh && offered.conversationId === convMatch[1].toLowerCase()) || electedMatch)
    );
    const validReusedNewChatInput = mainMode && !convMatch && /^\/app\/?$/i.test(urlPath) && !hasClf && !hasCosInput &&
      isInputUuid && offeredFresh && offered.conversationId === null && electedMatch;
    const validPrimeConversation = mainMode && Boolean(convMatch) && !hasClf && !hasCosInput;
    if (!validClf && !validCosInput && !validPrimeConversation && !validPromotedInput && !validReusedNewChatInput)
      return { ok: false, error: 'visibility_wrong_command' };
    let window = await chrome.windows.get(tab.windowId).catch(() => null);
    if (!ownsDocument(source) || !window || window.incognito === true || window.type !== 'normal')
      return { ok: false, error: 'visibility_window_unavailable' };
    if (mainMode && window.state !== 'minimized' && !geminiWindowReady(window))
      return { ok: false, error: 'visibility_main_window_minimized' };
    if (window.state === 'minimized') {
      // Background workers normally live in the app's own MINIMIZED window.
      // Restore ONLY that exact registered window, without taking OS focus;
      // never restore an arbitrary/user window merely because a tab has clf.
      const ownedWindow = stagingMode ? await storedBackgroundWindow() : await verifiedGeminiOwnedWindow();
      if (!ownsDocument(source) || window.focused === true || ownedWindow?.id !== tab.windowId)
        return { ok: false, error: 'visibility_window_unavailable' };
      await chrome.windows.update(tab.windowId, { state: 'normal', focused: false }).catch(() => null);
      window = await chrome.windows.get(tab.windowId).catch(() => null);
    }
    // A maximized Chrome window is visible just like a normal-sized window.
    // Keep minimized/fullscreen/locked windows fenced; accepting maximized must
    // not widen the document, tab, incognito or staging-port ownership checks.
    if (!ownsDocument(source) || !window || window.id !== tab.windowId ||
        !['normal', 'maximized'].includes(window.state) || window.incognito === true || window.type !== 'normal')
      return { ok: false, error: 'visibility_window_unavailable' };
    // A tab which is already active requires no foreground operation. Do not
    // switch the person's current tab in a focused Chrome window. The one
    // exception is the registered, app-owned isolated staging background
    // window already in foreground: selecting this worker tab cannot steal
    // OS focus or switch a person's unrelated browser window.
    const silentBackgroundTemp = mainMode && String(tab.url || '').includes('temporary-chat=true');
    if (!tab.active && !silentBackgroundTemp) {
      if (window.focused === true) {
        const ownedWindow = stagingMode ? await storedBackgroundWindow() : await verifiedGeminiOwnedWindow();
        if (!ownsDocument(source) ||
            ownedWindow?.id !== tab.windowId)
          return { ok: false, error: 'visibility_window_in_use' };
      }
      await chrome.tabs.update(source.tab, { active: true });
    }
    // In explicitly chosen foreground mode, a Chrome window can report normal
    // or maximized yet its document remains hidden until Chrome gains OS focus.
    // Only the exact marked staging worker tab may bring its own UNFOCUSED
    // normal/maximized window forward, after becoming its active tab. An
    // Main Gemini never auto-focuses: the user must select its dedicated window.
    // Never focus a tab-group placement or any other profile.
    if (PORTS.length === 1 && PORTS[0] === 48765)
      console.info('gemini-staging: visibility pre-send gate', {
        foregroundMode: stagingForegroundGeminiWorkers,
        placement: backgroundPlacement,
        windowState: window.state,
        windowFocused: window.focused === true,
        nativeTabActive: tab.active === true
      });
    if ((stagingMode && stagingForegroundGeminiWorkers && backgroundPlacement === 'window') &&
        window.focused !== true) {
      const current = await chrome.tabs.get(source.tab).catch(() => null);
      if (!ownsDocument(source) || !current || current.windowId !== tab.windowId ||
          current.pendingUrl || !current.active || current.url !== tab.url)
        return { ok: false, error: 'visibility_changed' };
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => null);
    }
    const latest = await chrome.tabs.get(source.tab).catch(() => null);
    const latestWindow = await chrome.windows.get(tab.windowId).catch(() => null);
    if (!ownsDocument(source) || !latest || latest.pendingUrl || latest.url !== tab.url ||
        (!latest.active && !silentBackgroundTemp) || !latestWindow || !['normal', 'maximized'].includes(latestWindow.state) ||
        latestWindow.incognito === true)
      return { ok: false, error: 'visibility_changed' };
    if (mainMode && (await verifiedGeminiOwnedWindow())?.id !== tab.windowId)
      return { ok: false, error: 'visibility_window_not_owned' };
    let renderingReady = false;
    if (mainMode && typeof ensureMainGeminiTabRendering === 'function') {
      renderingReady = silentBackgroundTemp
        ? await ensureMainGeminiTabRendering(source, String(message.id), { activate: false })
        : await ensureMainGeminiTabRendering(source, String(message.id));
    }
    return { ok: true, active: latest.active === true, ...(renderingReady ? { renderingReady: true } : {}) };
  },
  // Only the tab this worker opened for that exact request may report on it. Creating the Project
  // navigates that tab to the Project's own page, which drops the marker, so the owner is kept.
  async project_create(message, _sender, source) {
    if (!ownsDocument(source) || !/^[a-f0-9-]{36}$/i.test(String(message.id || '')) || !source.documentId) return { ok: false };
    if (!['claim', 'arm', 'done', 'fail'].includes(message.action)) return { ok: false };
    const owner = (await chrome.storage.session.get('projectCreateOwner')).projectCreateOwner;
    if (!owner || owner.id !== message.id || owner.tab !== source.tab || !ownsDocument(source)) return { ok: false };
    const body = JSON.stringify({ action: message.action, id: message.id, client: String(source.documentId).slice(0, 64),
      ...(typeof message.chatgptId === 'string' ? { chatgptId: message.chatgptId } : {}),
      ...(typeof message.error === 'string' ? { error: message.error.slice(0, 500) } : {}) });
    const result = await call('/project-create', { method: 'POST', body });
    if (['done', 'fail'].includes(message.action) && result.ok && result.data?.ok) void maintain();
    return result;
  },
  async plugin_refresh(message, _sender, source) {
    if (!ownsDocument(source) || !/^[a-f0-9-]{36}$/i.test(String(message.id || ''))) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || pluginRefreshMarker(tab) !== message.id) return { ok: false };
    if (!['claim', 'current', 'manual', 'complete', 'fail'].includes(message.action)) return { ok: false };
    // `tunnelId` is the connector's own tunnel from ChatGPT's plugin page; the app accepts it as
    // enrollment proof only when it equals the tunnel it serves for that surface.
    const tunnelId = typeof message.tunnelId === 'string' && /^tunnel_[a-zA-Z0-9]{8,80}$/.test(message.tunnelId) ? message.tunnelId : undefined;
    const body = JSON.stringify({ action: message.action, id: message.id, appId: message.appId, connectorName: message.connectorName, tools: message.tools, versionId: message.versionId, error: message.error, tunnelId });
    if (body.length > 310000) return { ok: false };
    const result = await call('/plugin-refresh', { method: 'POST', body });
    if (!ownsDocument(source) || pluginRefreshMarker(await chrome.tabs.get(source.tab)) !== message.id) return { ok: false };
    if (['current', 'manual', 'complete', 'fail'].includes(message.action) && result.ok && result.data?.ok) void maintain();
    return result;
  },
  /** The Projects a ChatGPT page's sidebar lists (#1756), for linking a project to one of them. */
  async project_catalog(message, _sender, source) {
    if (!ownsDocument(source) || !Array.isArray(message.projects) || message.projects.length > 400) return { ok: false };
    const projects = message.projects
      .filter((project) => project && typeof project.id === 'string' && /^g-p-[0-9a-f]{32}$/.test(project.id) && typeof project.name === 'string')
      .map((project) => ({ id: project.id, name: project.name.slice(0, 200) }));
    // Rows that were all invalid say nothing; an empty sidebar still names the workspace in use.
    if (message.projects.length && !projects.length) return { ok: false };
    const workspace = typeof message.workspace === 'string' && message.workspace.length <= 200 ? message.workspace : null;
    const result = await call('/chatgpt-projects', { method: 'POST', body: JSON.stringify({ projects, workspace }) });
    return { ok: result.ok === true };
  },
  async model_catalog(message, _sender, source) {
    if (!ownsDocument(source) || typeof message.nonce !== 'string' || !/^[a-f0-9-]{36}$/i.test(message.nonce)) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    const target = await currentModelCatalogTarget(message.nonce);
    const latest = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || !target || target.tab !== source.tab || target.url !== (tab.url || tab.pendingUrl) ||
        target.url !== (latest.url || latest.pendingUrl) ||
        (target.documentId !== undefined && target.documentId !== source.documentId) ||
        (target.navigationEpoch !== undefined && target.navigationEpoch !== source.navigationEpoch)) return { ok: false };
    const body = JSON.stringify({ nonce: message.nonce, models: message.models, error: message.error });
    if (body.length > 12000) return { ok: false };
    const result = await call('/models', { method: 'POST', body });
    return result;
  },
  async gemini_model_catalog(message, _sender, source) {
    if (!ownsDocument(source) || !mainGeminiGrantPresent()) return { ok: false };
    const passive = message.passive === true;
    const nonce = !passive && typeof message.nonce === 'string' && /^[a-f0-9-]{36}$/i.test(message.nonce)
      ? message.nonce : null;
    if (!passive && !nonce) return { ok: false };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!ownsDocument(source) || !tab || tab.pendingUrl || !isGeminiUrl(tab.url)) return { ok: false };
    if (Number.isInteger(geminiOwnedWindowId) && tab.windowId !== geminiOwnedWindowId) return { ok: false };
    const payload = {
      ...(nonce ? { nonce } : { passive: true }),
      ok: message.ok === true,
      state: ['open', 'closed', 'unreadable'].includes(message.state) ? message.state : 'unreadable',
      ...(typeof message.truncated === 'boolean' ? { truncated: message.truncated } : {}),
      modes: Array.isArray(message.modes) ? message.modes.slice(0, 32) : [],
      ...(typeof message.supportsThinking === 'boolean' ? { supportsThinking: message.supportsThinking } : {}),
      ...(Array.isArray(message.efforts) ? { efforts: message.efforts } : {}),
      ...(typeof message.error === 'string' && message.error ? { error: message.error.slice(0, 160) } : {})
    };
    const body = JSON.stringify(payload);
    if (body.length > 16000) return { ok: false };
    return call('/gemini/models', { method: 'POST', body });
  },
  async gemini_usage(message, sender, source) {
    await load();
    const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
    if (!isStaging && !mainGeminiGrantPresent()) return { ok: false, error: 'gemini_not_enrolled' };
    if (source && !ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tabIdNum = Number.isInteger(source?.tab) ? source.tab : (Number.isInteger(sender?.tab?.id) ? sender.tab.id : null);
    if (tabIdNum !== null) {
      const tab = await chrome.tabs.get(tabIdNum).catch(() => null);
      if (!tab || tab.pendingUrl || tab.incognito || !isGeminiUsageUrl(tab.url)) {
        return { ok: false, error: 'usage_page_required' };
      }
    }
    if (!Array.isArray(message?.windows) || message.windows.length === 0 || message.windows.length > 8) {
      return { ok: false, error: 'invalid_gemini_usage' };
    }
    const nonce = typeof message.nonce === 'string' && /^[a-f0-9-]{36}$/i.test(message.nonce)
      ? message.nonce : undefined;
    const tier = message.tier === 'pro' || message.tier === 'ultra' || message.tier === 'education'
      ? message.tier
      : null;
    const payload = {
      ...(nonce ? { nonce } : {}),
      tier,
      windows: message.windows,
      observedAt: Number.isFinite(message.observedAt) ? message.observedAt : Date.now()
    };
    const body = JSON.stringify(payload);
    if (body.length > 8000) return { ok: false, error: 'gemini_usage_too_large' };
    return call('/gemini/usage', { method: 'POST', headers: geminiProofHeaders(), body });
  },
  /**
   * This page shows ChatGPT's "could not be loaded" surface for its chat. Its Retry (pressed by the
   * page's own recovery or by the user) can take the tab to ChatGPT's home page; that chat leaving
   * this document is then not the user deciding to close it (#1086, 2026-10-06). Recorded like a
   * borrowed tab, so the departure reaches the app as non-manual and recovery is not paused.
   */
  async load_failure(message, _sender, source) {
    await load();
    const conversationId = cleanConversationId(message.conversationId);
    const key = String(source.tab);
    if (!conversationId || !ownsDocument(source) || tabConversations[key] !== conversationId) return { ok: false };
    tabReuses[key] = { documentId: source.documentId, conversationId, at: Date.now() };
    tabReuses = Object.fromEntries(Object.entries(tabReuses).slice(-200));
    void persistLive().catch(() => undefined);
    return { ok: true };
  },
  async core_plugin(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false };
    // The complete plugins list without this install's Core: the app takes its proof back.
    if (message.missing === true) {
      await rememberOwnCoreApp(null);
      return call('/core-plugin', { method: 'POST', body: JSON.stringify({ missing: true }) });
    }
    if (typeof message.appId !== 'string' || !/^asdk_app_[A-Za-z0-9_-]{1,160}$/.test(message.appId)) return { ok: false };
    // The page reports only the app listed under this install's own Core name.
    if (connectorNames?.core) await rememberOwnCoreApp({ appId: message.appId, name: connectorNames.core });
    return call('/core-plugin', { method: 'POST', body: JSON.stringify({ appId: message.appId }) });
  },
  async mcp_bridge_tools(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!tab || tab.pendingUrl || !isGeminiUrl(tab.url) || !ownsDocument(source)) return { ok: false, error: 'gemini_only' };
    // Main production Gemini requires an exact extension Origin alongside its
    // session-bound Pro proof. Chrome can omit Origin for extension GETs even
    // when a browser ID and proof header are present. A same-origin JSON POST
    // causes Chrome to supply the native Origin; never synthesize that header
    // or weaken the bridge's profile/account authorization.
    // A Prime catalog names the exact Prime work this document holds; the app
    // re-proves it against this worker-owned document identity.
    const text = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : undefined;
    const prime = message?.scope === 'prime' ? {
      scope: 'prime',
      source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch },
      conversationId: text(message.conversationId, /^[a-f0-9]{16}$/i),
      agentCommandId: text(message.agentCommandId, GEMINI_COMMAND_ID),
      inputId: text(message.inputId, /^[a-f0-9-]{36}$/i),
      inputOwner: text(message.inputOwner, /^[0-9]+:[^\s]{1,120}:[0-9]+$/),
      commandId: text(message.commandId, GEMINI_COMMAND_ID),
      client: text(message.client, /^[A-Za-z0-9_-]{1,64}$/)
    } : null;
    const result = await call('/mcp-bridge/tools', { method: 'POST', body: JSON.stringify(prime ?? {}) });
    const latest = await chrome.tabs.get(source.tab).catch(() => null);
    if (!ownsDocument(source) || !latest || latest.pendingUrl || !isGeminiUrl(latest.url)) return { ok: false, error: 'stale_document' };
    return result;
  },
  async mcp_bridge_call(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    const conversationId = tab && !tab.pendingUrl && isGeminiUrl(tab.url) ? conversationFromUrl(tab.url) : null;
    const surface = message.surface;
    const name = message.name;
    const callId = message.callId;
    const explicitCallId = message.explicitCallId;
    const args = message.arguments;
    const agentCommandId = message.agentCommandId;
    if (!conversationId || message.conversationId !== conversationId ||
        !['core', 'desktop', 'plugins'].includes(surface) || typeof name !== 'string' || !/^[a-z0-9_.-]{1,64}$/i.test(name) ||
        typeof callId !== 'string' || !/^[a-z0-9._:-]{1,200}$/i.test(callId) ||
        (explicitCallId !== undefined && (typeof explicitCallId !== 'string' || explicitCallId.length < 1 || explicitCallId.length > 200 || /[\u0000-\u0020\u007f]/.test(explicitCallId))) ||
        !args || typeof args !== 'object' || Array.isArray(args) ||
        // Bridge command ids are generated as 16 lowercase hex characters.
        // An older UUID-shaped id remains valid for compatibility, but a
        // guessed arbitrary string never authorizes a Core call: the backend
        // still checks the exact command, worker and browser document lease.
        typeof agentCommandId !== 'string' ||
        !GEMINI_COMMAND_ID.test(agentCommandId) ||
        !Number.isSafeInteger(source.navigationEpoch) || source.navigationEpoch < 0 || !source.documentId) {
      return { ok: false, error: 'invalid_mcp_call' };
    }
    let serializedArguments;
    try { serializedArguments = JSON.stringify(args); }
    catch { return { ok: false, error: 'invalid_mcp_arguments' }; }
    if (!serializedArguments || serializedArguments.length > 64_000) return { ok: false, error: 'mcp_arguments_too_large' };
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const body = JSON.stringify({ surface, name, arguments: args, conversationId, provider: 'gemini',
      agentCommandId, callId, ...(typeof explicitCallId === 'string' ? { explicitCallId } : {}),
      ...(message.suppressInbox === true ? { suppressInbox: true } : {}),
      capabilities: { durableWaitBarrier: 1 },
      ...(Array.isArray(message.priorBatchCallIds) && message.priorBatchCallIds.length > 0 ? { priorBatchCallIds: message.priorBatchCallIds } : {}),
      ...(message.sourceAssistantTurn && typeof message.sourceAssistantTurn === 'object' ? { sourceAssistantTurn: message.sourceAssistantTurn } : {}),
      ...(/^[a-f0-9]{64}$/.test(message.transcriptSha256) ? { transcriptSha256: message.transcriptSha256 } : {}),
      source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } });
    const result = await call('/mcp-bridge/call', {
      method: 'POST', body, timeoutMs: GEMINI_MCP_REQUEST_TIMEOUT_MS
    });
    if (PORTS.length === 1 && PORTS[0] === 48765) {
      // Bounded transport diagnostics only; never log tool arguments, document
      // identities, bearer tokens, paths or response contents.
      console.info('gemini-staging: MCP bridge transport', {
        surface, name, status: Number.isInteger(result.status) ? result.status : 0,
        category: result.ok ? 'accepted' : String(result.data?.error || result.error || 'unavailable').slice(0, 64)
      });
    }
    if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'stale_document' };
    return result;
  },
  gemini_mcp_result_intent(message, _sender, source) {
    return armGeminiMcpResultIntent(message, source);
  },
  gemini_context_delivery_check(message, _sender, source) {
    return checkGeminiContextDelivery(message, source);
  },
  gemini_result_authority_check(message, _sender, source) {
    return checkGeminiResultAuthority(message, source);
  },
  async mcp_barrier_reprove(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!ownsDocument(source) || !tab || tab.pendingUrl || !isGeminiUrl(tab.url) ||
        !message.conversationId || conversationFromUrl(tab.url) !== message.conversationId) {
      return { ok: false, error: 'stale_document' };
    }
    const result = await call('/gemini/reprove-turn', {
      method: 'POST',
      body: JSON.stringify({
        barrierId: String(message.barrierId || ''), conversationId: message.conversationId,
        commandId: message.commandId, geminiChatMode: message.geminiChatMode,
        transcriptSha256: message.transcriptSha256,
        sourceAssistantId: message.sourceAssistantId, sourceTurnId: message.sourceTurnId,
        ...(typeof message.expectedSourceAssistantId === 'string' && typeof message.expectedSourceTurnId === 'string'
          ? { expectedSourceAssistantId: message.expectedSourceAssistantId, expectedSourceTurnId: message.expectedSourceTurnId } : {}),
        source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch }
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async mcp_barrier_claim(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/mcp-bridge/barrier/claim', {
      method: 'POST',
      body: JSON.stringify({
        barrierId: String(message.barrierId || ''),
        conversationId: String(message.conversationId || ''),
        source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch }
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async mcp_barrier_delivery_intent(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/mcp-bridge/barrier/delivery-intent', {
      method: 'POST',
      body: JSON.stringify({
        barrierId: String(message.barrierId || ''),
        conversationId: String(message.conversationId || ''),
        deliveryAttemptId: String(message.deliveryAttemptId || ''),
        payloadText: String(message.payloadText || ''),
        ...(typeof message.resultRevision === 'string' && message.resultRevision ? { resultRevision: message.resultRevision } : {}),
        ...(message.deliveryMode === 'canonical' || message.deliveryMode === 'archived' ? { deliveryMode: message.deliveryMode } : {}),
        ...(typeof message.expectedCanonicalPayloadSha256 === 'string' && message.expectedCanonicalPayloadSha256
          ? { expectedCanonicalPayloadSha256: message.expectedCanonicalPayloadSha256 }
          : {}),
        ...(typeof message.priorRowAnchorId === 'string' && message.priorRowAnchorId ? { priorRowAnchorId: message.priorRowAnchorId } : {}),
        observedPriorAssistantId: typeof message.observedPriorAssistantId === 'string' && message.observedPriorAssistantId
          ? message.observedPriorAssistantId
          : null,
        ...(message.geminiChatMode === 'task' || message.geminiChatMode === 'chat' ? { geminiChatMode: message.geminiChatMode } : {}),
        source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch }
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async mcp_barrier_delivery_abort(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    if (message.clicked !== false) return { ok: false, error: 'pre_click_proof_required' };
    const result = await call('/mcp-bridge/barrier/delivery-abort', {
      method: 'POST',
      body: JSON.stringify({
        barrierId: String(message.barrierId || ''),
        deliveryAttemptId: String(message.deliveryAttemptId || ''),
        clicked: false
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async mcp_barrier_delivery_ack(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/mcp-bridge/barrier/delivery-ack', {
      method: 'POST',
      body: JSON.stringify({
        barrierId: String(message.barrierId || ''),
        conversationId: String(message.conversationId || ''),
        deliveryAttemptId: String(message.deliveryAttemptId || ''),
        ...(typeof message.resultRevision === 'string' && message.resultRevision ? { resultRevision: message.resultRevision } : {}),
        source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch },
        ...(message.sent === true
          ? {
              clicked: true,
              sent: true,
              acceptedUserMessageId: String(message.acceptedUserMessageId || ''),
              ...(typeof message.observedPayloadSha256 === 'string' && message.observedPayloadSha256
                ? { observedPayloadSha256: message.observedPayloadSha256 } : {}),
              ...(typeof message.observedPriorAssistantId === 'string' && message.observedPriorAssistantId
                ? { observedPriorAssistantId: message.observedPriorAssistantId } : {}),
              ...(typeof message.observedPriorUserRowId === 'string' && message.observedPriorUserRowId
                ? { observedPriorUserRowId: message.observedPriorUserRowId } : {}),
              ...(message.ambiguousManualDuplicate === true ? { ambiguousManualDuplicate: true } : { ambiguousManualDuplicate: false })
            }
          : { clicked: message.clicked === true, sent: false, reason: String(message.reason || 'post_click_receipt_missing') })
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async mcp_barrier_cancel(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/mcp-bridge/barrier/cancel', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: String(message.conversationId || ''),
        kind: String(message.kind || 'cancel_wait'),
        reason: String(message.reason || 'cancelled')
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async mcp_barrier_reconcile_unknown(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/mcp-bridge/barrier/reconcile-unknown', {
      method: 'POST',
      body: JSON.stringify({
        barrierId: String(message.barrierId || ''),
        conversationId: String(message.conversationId || ''),
        source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch },
        ...(typeof message.priorRowAnchorId === 'string' && message.priorRowAnchorId ? { priorRowAnchorId: message.priorRowAnchorId } : {}),
        observedMessageId: String(message.observedMessageId || ''),
        observedText: String(message.observedText || ''),
        ...(Number.isFinite(message.observedAt) && message.observedAt > 0 ? { observedAt: message.observedAt } : {}),
        ...(message.ambiguousManualDuplicate === true ? { ambiguousManualDuplicate: true } : {})
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async settle_wake(message, _sender, source) {
    if (!ownsDocument(source)) return { ok: false };
    const ms = Number.isFinite(message?.ms) ? Math.max(150, Math.min(18_000, Math.floor(message.ms))) : 4100;
    await new Promise(resolve => setTimeout(resolve, ms));
    return { ok: ownsDocument(source) };
  },
  // A page read ChatGPT's own `conversation_deleted` answer for this chat (usage.js).
  // A new chat's tab for a linked Project found that Project gone (#1759): ChatGPT now keeps such a
  // page on "loading" instead of sending it home, which the outbox loop above reports. Only the tab
  // opened for that message, still on that Project's page, may say so.
  async project_unavailable(message, _sender, source) {
    const id = String(message.id || '');
    const project = String(message.project || '');
    if (!ownsDocument(source) || !/^[a-f0-9-]{36}$/i.test(id) || !/^g-p-[0-9a-f]{32}$/.test(project)) return { ok: false };
    const opening = inputOpenings[id];
    if (opening?.tab !== source.tab || opening.project !== project) return { ok: false };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    // The document may have been replaced while asking, or the tab may already be leaving.
    if (!tab || !ownsDocument(source) || tab.pendingUrl) return { ok: false };
    let home = null;
    try { home = /^\/g\/(g-p-[0-9a-f]{32})(?:-[^/]+)?\/project\/?$/i.exec(new URL(tab.url).pathname)?.[1]?.toLowerCase() ?? null; } catch {}
    if (home !== project) return { ok: false };
    return call('/project-create', { method: 'POST', body: JSON.stringify({ action: 'gone', inputId: id, chatgptId: project }) });
  },
  async conversation_deleted(message, _sender, source) {
    const conversationId = String(message.conversationId || '').toLowerCase();
    if (!ownsDocument(source) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(conversationId)) return { ok: false };
    return call('/conversation-deleted', { method: 'POST', body: JSON.stringify({ conversationId }) });
  },
  async usage_observation(message, _sender, source) {
    if (!ownsDocument(source) || !Array.isArray(message.rows) || message.rows.length > 80) return { ok: false };
    const body = JSON.stringify({ rows: message.rows, observedAt: message.observedAt });
    if (body.length > 24000) return { ok: false };
    return call('/usage', { method: 'POST', body });
  },
  async desktop_input(message, sender, source) {
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const id = String(message.id || '');
    if (!/^[a-f0-9-]{36}$/i.test(id)) return { ok: false };
    const tab = await chrome.tabs.get(source.tab);
    const conversationId = conversationFromUrl(tab.url);
    const prefix = `${source.tab}:${sender.documentId}:`;
    const completed = message.ack === true || message.fail === true || typeof message.response === 'string' || typeof message.partial === 'string';
    const owner = completed ? String(message.owner || '') : `${prefix}${source.navigationEpoch}`;
    // A Gemini page names its exact document on claim and receipt: the app binds a top-level
    // Gemini Prime's tool lease to the document that delivered the message, never to the tab.
    const geminiSource = isGeminiUrl(tab.url) && Number.isSafeInteger(source.navigationEpoch) && source.documentId
      ? { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } : undefined;
    const geminiTemporary = inputOpenings[id]?.temporaryWindowId != null ||
      (isGeminiUrl(tab.url) && message.lifetime === 'temporary-planner');
    if (geminiTemporary && (!geminiSource || sender.documentId !== source.documentId ||
        !geminiTemporaryTab(id, tab, source, message.requiresAuthorization === true) ||
        (message.requiresAuthorization === true && message.lifetime !== 'temporary-planner') ||
        (completed && message.fail !== true && message.lifetime !== 'temporary-planner'))) {
      return { ok: false, error: 'temporary_helper_not_owned' };
    }
    if (completed) {
      if (!owner.startsWith(prefix) || !ownsDocument(source)) return { ok: false };
      if (message.lifetime === 'temporary-planner' && (owner !== `${prefix}${source.navigationEpoch}` ||
          (new URL(tab.url).searchParams.get('temporary-chat') !== 'true' &&
            !(isGeminiUrl(tab.url) && /^\/app\/?$/i.test(new URL(tab.url).pathname))))) return { ok: false };
    } else {
      // A branch's draft (#482) can lose its marker when ChatGPT rewrites the URL after moving
      // there; the tab elected for this message still owns it.
      const branchDraft = () => { try { return inputOpenings[id]?.tab === tab.id && /^\/c\/local-chatgpt(?::|%3A)/i.test(new URL(tab.url).pathname); } catch { return false; } };
      if (!conversationId && !geminiTemporary && !String(tab.url || '').includes(`cos-input=${id}`) && !branchDraft()) return { ok: false };
      if (message.conversationId !== conversationId || !ownsDocument(source)) return { ok: false };
    }
    if (message.ack === true && message.lifetime !== 'temporary-planner') {
      if (message.conversationId !== conversationId || !ownsDocument(source)) return { ok: false, error: 'stale_send_receipt' };
      releaseDesktopInputRenderScope(id);
      return ackDesktopInput(id, owner, conversationId, message.messageId, geminiSource, message.attachmentProof, message.geminiObservedAlias, message.geminiEditReceipt);
    }
    if (typeof message.attachmentId === 'string') {
      if (message.owner !== owner || !ownsDocument(source)) return { ok: false };
      const result = await call('/input/attachment', { method: 'POST', body: JSON.stringify({ id, owner, conversationId, attachmentId: message.attachmentId, offset: message.offset,
        ...(geminiSource ? { provider: 'gemini', source: geminiSource } : {}) }) });
      return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
    }
    if (message.recoveryAction && message.owner !== owner) return { ok: false };
    const result = await call(typeof message.partial === 'string' ? '/input/progress' : typeof message.response === 'string' ? '/input/answer' : message.fail === true ? '/input/fail' : message.ack === true ? '/input/ack' : '/input/claim', {
      method: 'POST', body: JSON.stringify({ id, owner, conversationId, recoveryAction: ['stop', 'stopped'].includes(message.recoveryAction) ? message.recoveryAction : undefined, silenceBusyTurnId: typeof message.silenceBusyTurnId === 'string' ? message.silenceBusyTurnId : undefined, recoveryVeto: message.recoveryVeto === 'page-final' ? 'page-final' : undefined, requiresAuthorization: message.requiresAuthorization === true, authorize: message.authorize === true, partial: typeof message.partial === 'string' ? message.partial.slice(-8000) : undefined, messageId: typeof message.messageId === 'string' ? message.messageId : undefined, error: message.error, detail: inputFailureDetail(message, tab.url), response: typeof message.response === 'string' ? message.response.slice(0, 16001) : undefined, project: typeof message.project === 'string' && /^g-p-[0-9a-f]{32}$/.test(message.project) ? message.project : undefined, ...(geminiSource && !completed ? { provider: 'gemini', source: geminiSource } : message.fail === true && isGeminiUrl(tab.url) ? { provider: 'gemini' } : {}) })
    });
    // The tab can be moved, pinned or replaced while the app answers a claim.
    // Do not hand content an actionable reply after custody has expired.
    if (geminiTemporary && !completed) {
      const current = await chrome.tabs.get(source.tab).catch(() => null);
      if (!geminiTemporaryTab(id, current, source, message.requiresAuthorization === true))
        return { ok: false, error: 'temporary_helper_not_owned' };
    }
    if (message.fail === true || (typeof message.response === 'string' && result.ok && result.data?.ok === true)) releaseDesktopInputRenderScope(id);
    if (typeof message.response === 'string' && message.lifetime === 'temporary-planner' && result.ok && result.data?.ok === true && ownsDocument(source)) {
      if (geminiTemporary) {
        await closeGeminiTemporaryTab(id, owner);
        return result;
      }
      // Acceptance retires this exact helper immediately. Fresh page proof still
      // protects generation, a user draft, pinning and document/navigation changes.
      try {
        const current = await chrome.tabs.get(source.tab);
        if (!current.pinned && !current.pendingUrl && ownsDocument(source) && current.url === tab.url) {
          const proof = await tabReply(source.tab, { type: 'clf-close-temporary-planner', id, owner }, { documentId: source.documentId });
          const latest = await chrome.tabs.get(source.tab);
          // The page proved it still holds this exact decision; after Send ChatGPT has usually
          // moved it to /c/<id>?temporary-chat=true, which no longer carries cos-input.
          const latestUrl = new URL(latest.url);
          const helperUrl = latestUrl.searchParams.get('cos-input') === id ||
            (latestUrl.searchParams.get('temporary-chat') === 'true' && /^\/c\/[0-9a-f-]{36}$/i.test(latestUrl.pathname));
          if (proof?.safe === true && ownsDocument(source) && !latest.pinned && !latest.pendingUrl && latest.url === tab.url &&
              helperUrl) await chrome.tabs.remove(source.tab);
        }
      } catch { /* terminal outbox maintenance can retry the same exact safe close */ }
    }
    if (typeof message.response === 'string' && message.lifetime !== 'temporary-planner' && result.ok && result.data?.ok === true && ownsDocument(source)) {
      // Accepting the answer retires the helper's work, not the user's tab or draft.
      // Use the same live page proof as maintenance before the final physical close.
      try {
        const current = await chrome.tabs.get(source.tab);
        if (!current.pinned && !current.pendingUrl && ownsDocument(source) && conversationFromUrl(current.url) === conversationId) {
          const proof = await tabReply(source.tab, { type: 'clf-tab-close-check', conversationId,
            completedDecision: { id, owner } }, { documentId: source.documentId });
          const latest = await chrome.tabs.get(source.tab);
          if (proof?.safe === true && proof.conversationId === conversationId && proof.navigationEpoch === source.navigationEpoch &&
              !latest.pinned && !latest.pendingUrl && ownsDocument(source) && conversationFromUrl(latest.url) === conversationId &&
              journalCountForConversation(conversationId) === 0) await chrome.tabs.remove(source.tab);
        }
      } catch { /* already closed; the accepted app-side answer remains authoritative */ }
    }
    return result;
  },
  async i18n_catalog(message) {
    // `current`: the language this worker applied from the app's last status (see followApp), so a
    // page whose own storage read hangs still shows it.
    const language = message?.current === true ? appLanguageApplied : String(message?.language || '');
    if (!language) return { ok: false };
    const messages = await globalThis.CLF_I18N?.catalogFor?.(language).catch(() => null);
    return messages ? { ok: true, ...(message?.current === true ? { language } : {}), messages } : { ok: false };
  },
  async register_document(_message, sender) {
    let result = await registerDocument(sender, _message);
    if (result?.ok === true) {
      // A page in the app's tab group holds its keep-awake lock from the start (#128).
      const tab = await chrome.tabs.get(result.tab).catch(() => null);
      const keepAwake = await inAppGroup(tab).catch(() => false);
      if (keepAwake) await noteKeepAwake(result.tab, result.documentId, true);
      result = { ...result, keepAwake };
    }
    if (result?.ok === true) {
      // Fast-path offer for an already-elected non-temporary Gemini tab so it starts
      // preparation immediately on document registration without waiting for a /status round-trip.
      for (const [offerId, pending] of [...pendingGeminiOpeningOffers.entries()]) {
        if (pending.tabId !== result.tab) continue;
        const election = inputOpenings[offerId];
        if (!election || election.tab !== result.tab || election.provider !== 'gemini' ||
            election.stage !== 'ready' || election.temporaryWindowId != null) {
          pendingGeminiOpeningOffers.delete(offerId);
          continue;
        }
        pendingGeminiOpeningOffers.delete(offerId);
        rememberOfferedGeminiInput(offerId, pending.message.conversationId || null);
        offerDesktopInput(result.tab, pending.message);
      }
      void maintain(true).catch(() => undefined);
    }
    if (result && result.ok === true) void recoverDeferredRevivals().catch(() => undefined);
    return result;
  },
  async cos_sign_in_transfer(message, sender) {
    // A website's content script cannot request this disclosure. The popup reads no cookies
    // itself; the worker retains them only across this one authenticated POST.
    if (sender?.id !== chrome.runtime.id || sender.tab || sender.url !== chrome.runtime.getURL('popup.html') || globalThis.__cosBrowserWorker) {
      return { ok: false, error: 'forbidden_transfer' };
    }
    if (!await chrome.permissions.contains({ permissions: ['cookies'] })) return { ok: false, error: 'permission_denied' };
    if (typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(message.id)) return { ok: false, error: 'transfer_expired' };
    try {
      const [tab] = await signInTabs();
      if (!tab || new URL(tab.url).origin !== 'https://chatgpt.com') {
        return { ok: false, error: 'chatgpt_tab_required' };
      }
      const stores = await chrome.cookies.getAllCookieStores();
      const store = stores.filter(store => store.tabIds.includes(tab.id));
      if (store.length !== 1) return { ok: false, error: 'chatgpt_tab_required' };
      const source = await chrome.cookies.getAll({ url: 'https://chatgpt.com/', storeId: store[0].id });
      const cookies = source.filter(cookie => /^__Secure-next-auth\.session-token(?:\.\d+)?$/.test(cookie.name));
      if (!cookies.length || cookies.length > 16 || cookies.some(cookie => cookie.partitionKey || cookie.value.length > 4096)) {
        return { ok: false, error: 'invalid_session' };
      }
      const latest = await chrome.tabs.get(tab.id);
      if (latest.incognito || latest.pendingUrl || new URL(latest.url).origin !== 'https://chatgpt.com') return { ok: false, error: 'chatgpt_tab_required' };
      const result = await call('/cos-browser/sign-in', { method: 'POST', timeoutMs: 30_000,
        body: JSON.stringify({ id: message.id, cookies: cookies.map(cookie => ({
          name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path,
          secure: cookie.secure, httpOnly: cookie.httpOnly, hostOnly: cookie.hostOnly,
          sameSite: cookie.sameSite, ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate })
        })) }) });
      if (!result.ok) return { ok: false, error: result.data?.error || 'transfer_failed' };
      void closeSignInTab(tab.id).catch(() => undefined);
      return { ok: true, imported: true };
    } catch { return { ok: false, error: 'transfer_failed' }; }
  },
  async status(message) {
    await load();
    const fromContent = message?.source === 'content';
    const found = await discover();
    // Provisioning here as well as in call() is what makes the popup show "Connected"
    // the first time it is opened, rather than a truthful but useless "not paired".
    // Not after a deliberate disconnect: opening the popup to check is not a request to
    // undo the thing the popup was opened to check.
    if (found && !token && !disconnected) await provision();
    if (found && token && !disconnected && !mainGeminiGrantPresent()) {
      await restoreMainGeminiGrant().catch(() => undefined);
      if (mainGeminiGrantPresent() && typeof collectWakePlacement === 'function') {
        void collectWakePlacement().catch(() => undefined);
      }
    }
    if (!fromContent && found && token) {
      void drainCommandAcks()
        .then(() => drain())
        .then(() => drainCloses())
        .catch(() => undefined);
    }
    // This read runs only while a person has the popup open, never in maintenance or
    // per-tab content-script status polling. The app owns the expiring offer, so
    // suspension/restart cannot restore an old transfer grant.
    const signIn = !fromContent && found && token && !disconnected && !globalThis.__cosBrowserWorker
      ? await call('/cos-browser/sign-in') : null;
    // The transfer button is for a finished login only: the active tab must be ChatGPT, and
    // ChatGPT itself must confirm an account there. An offer alone does not show it.
    const offer = signIn?.ok ? signIn.data?.offer ?? null : null;
    const ready = offer ? await (async () => {
      for (const tab of await signInTabs()) {
        if (signInStage(tab.url || '') !== 'done') continue;
        if (await chatGptSignedIn(tab.id, { fresh: true }).catch(() => null) === true) return true;
      }
      return false;
    })().catch(() => false) : false;
    return {
      connected: found !== null,
      port: found ? found.port : null,
      paired: token !== null,
      disconnected,
      connectorNames,
      connectorApps,
      ownCoreApp,
      geminiDomRules,
      pending: journal.length,
      pendingCommandAcks: commandAckOutbox.length,
      compatible: found ? found.compatible !== false : null,
      appVersion: found ? found.version : null,
      appProtocol: found ? found.bridge : null,
      extensionVersion: chrome.runtime.getManifest().version,
      extensionProtocol: BRIDGE_PROTOCOL,
      signInOffer: ready ? offer : null,
      ...(pairingError ? { pairError: pairingError } : {})
    };
  },
  async pair() {
    await load();
    // This message exists only behind the popup's Connect/Retry control. Advance the intent
    // generation so an older silent provision already on the wire cannot win after this
    // explicit reconnect, then tell the app this /pair is allowed to clear its durable latch.
    connectionEpoch++;
    const result = await provision(true);
    if (result && result.ok) {
      void drainCommandAcks()
        .then(() => drain())
        .then(() => drainCloses())
        .catch(() => undefined);
    }
    return result;
  },
  async unpair() {
    await load();
    closeWakeSocket();
    if (browserController) await (await browserController).revoke();
    clearDesktopInputRetries();
    // Invalidate any `/pair` already on the wire before changing the visible/persisted state.
    connectionEpoch++;
    token = null;
    // Remembered, not just cleared. Otherwise the next request — two seconds away in any
    // open tab — provisions a new token and the browser is connected again.
    disconnected = true;
    geminiMainGrant = null;
    dedicatedGeminiProfile = false;
    dedicatedGeminiFromLegacyChallenge = false;
    geminiOwnedWindowId = null;
    geminiOwnedTabIds = [];
    commandRenderScopes.clear();
    activeGeminiDesktopInputs.clear();
    await Promise.resolve(chrome.storage.session?.remove?.(['geminiMainGrant', 'geminiOwnedWindowId', 'geminiOwnedTabIds'])).catch(() => undefined);
    await Promise.resolve(chrome.storage.local?.remove?.(['cosGeminiDedicatedProfile', 'cosGeminiProfileChallenge'])).catch(() => undefined);
    await renderingLeases(() => activeTabs?.revoke());
    pairingError = null;
    await persist();
    return { ok: true };
  },
  /** Ask every eligible ChatGPT tab to rebuild its GemForge activity stream now. */
  async overwriteNow() {
    await load();
    const known = Object.keys(tabConversations)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value));
    // The registry is authoritative for session lifetime, but it is populated only after a
    // page has bound/observed something. A valid ChatGPT tab can therefore be absent at the
    // exact moment the user turns Overwrite on. Discover the same host allowlist used by
    // extension-reload recovery and union it with the durable registry. Host permissions in
    // manifest.json already authorize URL-filtered tabs.query on these origins.
    const tabs = await unionQueriedChatGptTabs(known);
    let applied = 0;
    for (const id of tabs) {
      try {
        const result = await chrome.tabs.sendMessage(id, { type: 'clf-overwrite-now' });
        if (result && result.ok === true) applied += 1;
      } catch {
        // A tab may be between navigations/reloads and temporarily have no receiver. The
        // registry is tab-lifetime state, so do not retire it merely because one send raced.
      }
    }
    return { ok: true, tabs: applied, attempted: tabs.length };
  },
  /**
   * Everything this worker and the visible page know about the chat in front of the user.
   *
   * Read-only and popup-only. It exists because the three questions people actually have
   * — did it pick up this chat, what is the chat called, is anything reaching the app —
   * were previously unanswerable without opening the app's log next to the browser's.
   */
  async tabStatus() {
    await load();
    let active = null;
    try {
      const found = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      active = found && found.length > 0 ? found[0] : null;
    } catch {
      active = null;
    }
    const tab = active && typeof active.id === 'number' ? active.id : null;
    const key = tab === null ? null : String(tab);
    const isChat = isChatGptUrl(active && active.url);
    const bound = key ? cleanConversationId(tabConversations[key]) : null;
    const documentId = key && typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
    const navigationEpoch = key ? tabEpochs[key] : null;
    const provisional = tab !== null && documentId ? `tab-${tab}:${documentId}` : null;
    const terminal = key ? Object.prototype.hasOwnProperty.call(terminalDocuments, key) : false;

    let page = null;
    if (tab !== null && isChat) {
      try {
        page = await tabReply(tab, { type: 'clf-page-status' }, documentId ? { documentId } : undefined);
        if (key && ((documentId !== null && tabDocuments[key] !== documentId) ||
            tabEpochs[key] !== navigationEpoch || terminalDocuments[key])) page = null;
      } catch {
        // No live recorder in that document: an unreloaded tab from before this extension
        // was loaded, or a page still starting up. Reported as such rather than as an error.
        page = null;
      }
    }

    let chatTabs = 0;
    try {
      chatTabs = (await chrome.tabs.query({ url: CHATGPT_TAB_URLS })).length;
    } catch {
      chatTabs = 0;
    }

    const conversationId = bound || (page && cleanConversationId(page.conversationId)) || conversationFromUrl(active && active.url);
    return {
      tab,
      isChat,
      url: isChat ? String((active && active.url) || '') : null,
      conversationId,
      bound: bound !== null,
      documentId,
      epoch: key && Number.isSafeInteger(tabEpochs[key]) ? tabEpochs[key] : null,
      terminal,
      recorder: page !== null,
      page,
      chatTabs,
      pending: journal.filter(
        (entry) =>
          (conversationId && entry.conversationId === conversationId) ||
          (provisional && entry.provisional === provisional)
      ).length,
      pendingAll: journal.length,
      pendingCloses: closeOutbox.length,
      pendingCommandAcks: commandAckOutbox.length,
      delivery
    };
  },
  /**
   * Takes observations off a content script's hands.
   *
   * Answering ok means "journalled here", not "the app has it". That is the point: the
   * page can be reloaded a moment later, and this worker will keep retrying delivery.
   * Entries with no conversation id yet are journalled too, under the tab that saw
   * them, so the very first message of a fresh chat is durable before ChatGPT has
   * decided what to call the conversation.
   */
  async events(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    const key = tabKey(source);
    const chatgptProject = await tabChatgptProject(source, conversationId);
    const entries = (Array.isArray(message.entries) ? message.entries : []).map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const placed = chatgptProject ? { ...entry, chatgptProject } : entry;
      return placed.conversationId ? placed : { ...placed, provisional: key };
    });
    enqueue(entries);
    let ackBound = 0;
    if (message.conversationId) {
      bindProvisional(key, message.conversationId);
      ackBound = bindCommandAckProvisional(key, message.conversationId);
    }
    const stored = await persistJournal();
    if (ackBound > 0) await persistLive();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    if (ackBound > 0) await drainCommandAcks();
    const result = await drain();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    return { ok: true, pending: result.pending, durable: stored, projectBound: binding.projectBound };
  },

  /**
   * The tab now knows which conversation it is in.
   *
   * Everything it observed beforehand belongs to that conversation, including anything
   * journalled during a page load that happened before the id existed — the tab key
   * survives a reload, which is the whole reason it is the tab and not the page.
   */
  async bind(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    const key = tabKey(source);
    const bound = bindProvisional(key, String(message.conversationId || ''));
    const ackBound = bindCommandAckProvisional(key, String(message.conversationId || ''));
    if (bound > 0) {
      await persistJournal();
    }
    if (ackBound > 0) await persistLive();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    if (ackBound > 0) await drainCommandAcks();
    if (bound > 0) await drain();
    if (!ownsDocument(source) || (binding.projectBound && !await currentConversationDocument(source, conversationId)))
      return { ok: false, error: 'stale_document' };
    return { ok: true, bound, ackBound, projectBound: binding.projectBound };
  },
  async drain() {
    return drain();
  },
  /**
   * Registers exact request-id ownership for the currently live ChatGPT turn.
   *
   * Unlike normal transcript events this is an acknowledged identity operation: the app
   * creates/reuses the conversation session, stores the request-id join, reads it back, and
   * tells the page which ids are actually confirmed. content.js retries unconfirmed ids on a
   * later Fiber scan, so a sleeping worker/app can delay attribution but cannot silently turn a
   * known request into a permanent Unattributed call.
   */
  async correlate(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, error: 'bad_conversation_id' };
    const binding = await bindPendingInputProject(message, source, conversationId);
    if (!binding.ok) return binding;
    await noteTabConversation(source, conversationId);
    if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'stale_document' };
    const calls = Array.isArray(message.calls) ? message.calls : [];
    if (calls.length === 0) return { ok: false, error: 'bad_request_evidence' };
    const agent = typeof message.agent === 'string' && /^[a-z0-9-]{1,40}$/i.test(message.agent) ? message.agent : null;
    const agentCommandId = agent && typeof message.agentCommandId === 'string' && message.agentCommandId.length <= 200
      ? message.agentCommandId
      : null;
    const provider = message.provider === 'gemini' ? 'gemini' : 'chatgpt';
    const result = await call('/correlations', {
      method: 'POST',
      body: JSON.stringify({ conversationId, provider, calls, ...(agent && agentCommandId ? { agent, agentCommandId } : {}) })
    });
    if (!(await currentConversationDocument(source, conversationId))) return { ok: false, error: 'stale_document' };
    return binding.projectBound && result.data && typeof result.data === 'object'
      ? { ...result, data: { ...result.data, projectBound: binding.projectBound } }
      : result;
  },
  async activity(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // Visibility is evidence for reopening a deliberately-closed Gemini barrier, not
    // a delivery grant. Forward it only from the exact live native chat document.
    let geminiVisibility = '';
    if (typeof message.visible === 'boolean' && isGeminiUrl(_sender?.url) &&
        conversationFromUrl(_sender.url) === message.conversationId) {
      // onUpdated may be queued behind this activity. Check Chrome's current tab
      // state, not just the still-owned document and its earlier sender URL.
      const tab = await chrome.tabs.get(source.tab).catch(() => null);
      if (tab && !tab.pendingUrl && tab.status !== 'loading' && !tab.frozen && !tab.discarded &&
          isGeminiUrl(tab.url) && conversationFromUrl(tab.url) === message.conversationId && ownsDocument(source)) {
        geminiVisibility = `&visible=${message.visible ? 1 : 0}`;
      }
    }
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // Goal drafts are conversation-scoped in the app but browser writes are tab-scoped. Tell
    // the app which tab is polling so two tabs showing the same chat cannot both receive and
    // submit one ready Goal draft.
    const query =
      `?conversationId=${encodeURIComponent(message.conversationId)}` +
      `&since=${Number(message.since) || 0}` +
      `&goalClient=${encodeURIComponent(String(source.tab))}` +
      // Forward only the helper states this document may report; these are diagnostics.
      (['absent', 'empty', 'ok'].includes(message.fiber) ? `&fiber=${message.fiber}` : '') +
      (typeof message.generating === 'boolean' ? `&generating=${message.generating ? 1 : 0}` : '') +
      geminiVisibility +
      (typeof message.approval === 'boolean' ? `&approval=${message.approval ? 1 : 0}` : '') +
      approvalQuery(message);
    // As for the Gemini tool catalog, Chrome can omit the extension Origin
    // on GET. Let Chrome supply it on POST. Keep the existing proof, port
    // and document checks; never synthesize Origin or retry a refusal.
    const result = await call(`/activity${query}`, isGeminiUrl(_sender?.url)
      ? { method: 'POST', body: '{}', isCurrent: () => ownsDocument(source) } : {});
    if (ownsDocument(source) && result.ok && result.data && await acceptBrowserRevivals(result.data)) {
      await recoverDeferredRevivals();
    }
    // A fresh chat the app wants opened beside this one. Offered only to the home chat's own
    // poll, so the window this tab is in is the window its successor is created in.
    if (ownsDocument(source) && result.ok && result.data && result.data.placement) {
      await placeSuccessorChat(result.data.placement, source.tab);
    }
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /** Reads one already-recorded call only for the exact currently bound page document. */
  async activity_detail(message, _sender, source) {
    await load();
    const conversationId = cleanConversationId(message.conversationId);
    const callId = typeof message.callId === 'string' && message.callId.length > 0 && message.callId.length <= 200
      ? message.callId
      : null;
    const detailRevision = Number.isSafeInteger(message.detailRevision) && message.detailRevision > 0
      ? message.detailRevision
      : null;
    if (!conversationId || !callId || detailRevision === null) {
      return { ok: false, status: 400, error: 'bad_activity_detail' };
    }
    const current = async () => {
      if (!ownsDocument(source) || cleanConversationId(tabConversations[String(source.tab)]) !== conversationId) return false;
      const tab = await chrome.tabs.get(source.tab).catch(() => null);
      return Boolean(
        tab && !tab.pendingUrl && tab.status !== 'loading' && ownsDocument(source) &&
        cleanConversationId(tabConversations[String(source.tab)]) === conversationId &&
        conversationFromUrl(tab.url) === conversationId
      );
    };
    if (!(await current())) return { ok: false, error: 'stale_document' };
    const result = await call('/activity/detail', {
      method: 'POST',
      body: JSON.stringify({ conversationId, callId, detailRevision })
    });
    return await current() ? result : { ok: false, error: 'stale_document' };
  },
  /** Repair both sides of the reader protocol in this exact browser document. */
  async repair_fiber(_message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (isGeminiUrl(tab?.pendingUrl || tab?.url)) return { ok: false, error: 'unsupported_provider' };
    // An unpacked extension can retain a cached recorder while executeScript reads
    // a newer helper from disk. Repairing only MAIN repeats that protocol mismatch
    // forever, so Continue never obtains its required fresh native-final check.
    const repaired = await restoreChatgptTab(source.tab, () => ownsDocument(source), source.documentId, 'chatgpt', tab);
    return !ownsDocument(source) ? { ok: false, error: 'stale_document' } :
      repaired ? { ok: true } : { ok: false, error: 'fiber_repair_failed' };
  },
  async closed(message, _sender, source) {
    // releaseTab drains the queue and posts /closed itself, and only when this was the
    // last live tab on the conversation.
    return releaseTab(source.tab, message.conversationId, source.documentId, source.navigationEpoch,
      spendTabReuse(source.tab, message.conversationId, source.documentId));
  },
  async compact(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    await noteTabConversation(source, message.conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // MessageSender.url can still name the document's initial New Chat address after
    // ChatGPT assigns /c/B through an SPA transition. Read Chrome's current tab and
    // retain the exact document/epoch lease across that await before accepting its route.
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    const geminiDestination = !!tab && isGeminiUrl(tab.url) &&
      (message.destinationAttempt === true || message.destinationDispatch === true || message.destinationLost === true);
    if (!ownsDocument(source) || !tab || (!isChatGptUrl(tab.url) && !geminiDestination))
      return { ok: false, error: 'stale_document' };
    const named = cleanConversationId(message.conversationId);
    if (geminiDestination && (named || !isNewChatUrl(tab.url))) return { ok: false, error: 'stale_document' };
    // Destination permits precede the first Send and therefore have no chat route.
    // Loading that same leased document is normal; leaving it for another route is not.
    // Named source checkpoints still require a fully settled matching conversation.
    if (named
      ? (tab.pendingUrl || tab.status === 'loading' || conversationFromUrl(tab.url) !== named)
      : (conversationFromUrl(tab.url) !== null ||
          (tab.pendingUrl && tab.pendingUrl !== tab.url)))
      return { ok: false, error: 'stale_document' };
    const sourceUrl = tab.url;
    const result = await call('/compact', {
      method: 'POST',
      body: JSON.stringify({
        conversationId: message.conversationId,
        ...(sourceUrl ? { project: projectFromUrl(sourceUrl) } : {}),
        resume: message.resume !== false,
        cancel: message.cancel === true,
        ticket: message.ticket === true,
        automatic: message.automatic === true,
        ...(geminiDestination ? { provider: 'gemini', source: {
          tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch
        } } : {}),
        ...((message.destinationAttempt === true || message.destinationDispatch === true || message.destinationLost === true)
          ? { commandId: String(message.commandId || ''), client: String(message.client || '') } : {}),
        // The capture. `token` names the transaction the page was given when it marked the
        // compaction turn, and `summary` is that turn's own answer. Both are forwarded
        // verbatim and only together: the app refuses a brief whose token does not name an
        // open continuation for this chat, which is what keeps some other tab's text from
        // ever becoming this session's handoff.
        ...compactCheckpointFields(message)
      })
    });
    // Chat B, for this window. The app produced it inside this very request precisely so that
    // the browser holding chat A is the browser that opens its successor — see
    // placeSuccessorChat for what the operating system does with the URL instead.
    if (ownsDocument(source) && result.ok && result.data && result.data.placement) {
      await placeSuccessorChat(result.data.placement, source.tab);
    }
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The goal loop: this page saw its turn genuinely finish and wants the next user message.
   *
   * The API key never comes near this worker. The app is handed the conversation id and the
   * generation id and answers with a draft — which is also why `turnId` is forwarded
   * verbatim: it is the app's idempotency key, and a retried send must not become a second
   * message in somebody's chat.
   */
  async goal_draft(message, sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    // Goal builds its prompt from the app's durable session transcript. The final assistant
    // row that caused this request can still be only in this worker's storage.session journal
    // when an earlier /events call was delayed or failed. Spend no OpenRouter request until
    // that row has crossed the same /events boundary normal transcript delivery uses.
    if (!(await deliverConversationJournal(conversationId))) {
      return { ok: false, status: 503, error: 'transcript_not_delivered', retryable: true };
    }
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const geminiDraft = isGeminiUrl(sender?.tab?.url);
    const documentSource = Number.isInteger(source?.tab) && Number.isSafeInteger(source?.navigationEpoch) && source?.documentId
      ? { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch }
      : undefined;
    const result = await call('/goal/draft', {
      method: 'POST',
      ...(geminiDraft ? { headers: geminiProofHeaders() } : {}),
      body: JSON.stringify({
        conversationId,
        turnId: String(message.turnId || ''),
        clientId: String(source.tab),
        ...(documentSource ? { source: documentSource } : {}),
        ...(typeof message.sourceTurnId === 'string' && message.sourceTurnId ? { sourceTurnId: message.sourceTurnId } : {}),
        ...(typeof message.sendAttemptId === 'string' && message.sendAttemptId ? { sendAttemptId: message.sendAttemptId } : {}),
        ...(message.nativeBusy === true ? { nativeBusy: true } : {}),
        ...(message.terminalRequired === true ? { terminalRequired: true } : {})
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * Selects the exact tab whose owned document is about to act on its own — a Goal draft, an
   * automatic Compact & Resume.
   *
   * The sender is the locator. Never search by conversation and never open a fallback: focus is
   * only presentation after the content script has independently decided to act. That keeps
   * background visibility out of completion/draft/compaction authority and makes a duplicate
   * tab impossible on this path.
   */
  async focus_tab(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    const key = String(source.tab);
    const registeredConversation = cleanConversationId(tabConversations[key]);
    if (registeredConversation && registeredConversation !== conversationId) {
      return { ok: false, error: 'stale_conversation' };
    }
    if (!registeredConversation) {
      await noteTabConversation(source, conversationId);
      if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    }
    // A page in the app's tab group sits in the user's own window (#128): selecting it would
    // switch what they are looking at, so the courtesy is skipped there.
    const placed = await chrome.tabs.get(source.tab).catch(() => null);
    if (await inAppGroup(placed).catch(() => false)) {
      return ownsDocument(source) ? { ok: true, focused: false } : { ok: false, error: 'stale_document' };
    }
    try {
      await chrome.tabs.update(source.tab, { active: true });
    } catch {
      // Focus is a courtesy. The page owns Goal regardless, so browser/UI refusal must not turn
      // a valid hidden completion into a failed continuation.
      return ownsDocument(source) ? { ok: false, error: 'focus_failed' } : { ok: false, error: 'stale_document' };
    }
    return ownsDocument(source) ? { ok: true, focused: true } : { ok: false, error: 'stale_document' };
  },
  /** Durable SEND_INTENT barrier before native Goal Send click. */
  async goal_send_intent(message, sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const gemini = isGeminiUrl(sender?.tab?.url);
    const conversationId = typeof cleanConversationId === 'function'
      ? cleanConversationId(message.conversationId)
      : (typeof message.conversationId === 'string' && message.conversationId ? message.conversationId : null);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    if (gemini) {
      const registeredConversation = typeof tabConversations === 'object' && tabConversations !== null
        ? (typeof cleanConversationId === 'function'
          ? cleanConversationId(tabConversations[String(source.tab)])
          : tabConversations[String(source.tab)])
        : null;
      if (registeredConversation !== conversationId) {
        return { ok: false, error: 'stale_conversation' };
      }
    }
    const geminiSource = gemini && Number.isSafeInteger(source.navigationEpoch) && source.documentId
      ? { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } : undefined;
    const result = await call('/goal/intent', {
      method: 'POST',
      ...(gemini ? { headers: geminiProofHeaders() } : {}),
      body: JSON.stringify({
        conversationId,
        token: String(message.token || ''),
        sendAttemptId: String(message.sendAttemptId || ''),
        ...(typeof message.priorRowAnchorId === 'string' && message.priorRowAnchorId ? { priorRowAnchorId: message.priorRowAnchorId } : {}),
        ...(gemini ? { provider: 'gemini' } : {}),
        ...(geminiSource ? { source: geminiSource } : {}),
        clientId: String(source.tab)
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /** Pre-click abort of a durable SEND_INTENT (allowed ONLY when clicked === false). */
  async goal_send_intent_abort(message, sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const gemini = isGeminiUrl(sender?.tab?.url);
    const conversationId = typeof cleanConversationId === 'function'
      ? cleanConversationId(message.conversationId)
      : (typeof message.conversationId === 'string' && message.conversationId ? message.conversationId : null);
    if (!conversationId || message.clicked !== false) return { ok: false, status: 400, error: 'pre_click_proof_required' };
    const result = await call('/goal/intent/abort', {
      method: 'POST',
      ...(gemini ? { headers: geminiProofHeaders() } : {}),
      body: JSON.stringify({
        conversationId,
        token: String(message.token || ''),
        sendAttemptId: String(message.sendAttemptId || ''),
        clicked: false
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /** Typed, or given up on. Either way that draft is spent. */
  async goal_ack(message, sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const geminiSent = message.sent === true && isGeminiUrl(sender?.tab?.url);
    const geminiUrl = isGeminiUrl(sender?.tab?.url);
    const conversationId = typeof cleanConversationId === 'function'
      ? cleanConversationId(message.conversationId)
      : (typeof message.conversationId === 'string' && message.conversationId ? message.conversationId : null);
    if (geminiSent) {
      if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
      const registeredConversation = typeof tabConversations === 'object' && tabConversations !== null
        ? (typeof cleanConversationId === 'function'
          ? cleanConversationId(tabConversations[String(source.tab)])
          : tabConversations[String(source.tab)])
        : null;
      if (registeredConversation !== conversationId) {
        return { ok: false, error: 'stale_conversation' };
      }
    }
    const geminiSource = geminiSent && Number.isSafeInteger(source.navigationEpoch) && source.documentId
      ? { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } : undefined;
    const geminiReceipt = geminiSent ? {
      sent: true,
      provider: 'gemini',
      ...(typeof message.reply === 'string' && message.reply ? { reply: message.reply } : {}),
      ...(typeof message.messageId === 'string' && message.messageId ? { messageId: message.messageId } : {}),
      ...(typeof message.sourceTurnId === 'string' && message.sourceTurnId
        ? { sourceTurnId: message.sourceTurnId }
        : message.sourceTurnId === null ? { sourceTurnId: null } : {}),
      ...(typeof message.sendAttemptId === 'string' && message.sendAttemptId ? { sendAttemptId: message.sendAttemptId } : {}),
      ...(typeof message.priorRowAnchorId === 'string' && message.priorRowAnchorId ? { priorRowAnchorId: message.priorRowAnchorId } : {}),
      ...(Number.isFinite(message.sentAt) && message.sentAt > 0 ? { sentAt: message.sentAt } : {}),
      ...(geminiSource ? { source: geminiSource } : {})
    } : {
      ...(message.clicked === true ? { clicked: true } : message.clicked === false ? { clicked: false } : {}),
      ...(message.sent === true ? { sent: true } : message.sent === false ? { sent: false } : {}),
      ...(typeof message.sendAttemptId === 'string' && message.sendAttemptId ? { sendAttemptId: message.sendAttemptId } : {}),
      ...(typeof message.reason === 'string' && message.reason ? { reason: message.reason } : {})
    };
    const result = await call('/goal/ack', {
      method: 'POST',
      ...(geminiSent || geminiUrl ? { headers: geminiProofHeaders() } : {}),
      body: JSON.stringify({
        conversationId: conversationId ?? message.conversationId,
        token: String(message.token || ''),
        ...(message.nativeBusy === true ? { nativeBusy: true } : {}),
        ...geminiReceipt,
        clientId: String(source.tab)
      })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * This chat's specific goal, set or cleared from the settings sheet.
   *
   * The text is the user's own and goes straight through; the app trims it and answers with
   * what it actually stored, which is what the sheet then draws.
   *
   * `mode` is the button the goal was written under — "add specific goal" or "add specific
   * loop" — and the app pins it as this chat's own switch in the same write. Only those two
   * words cross; anything else is dropped rather than passed on, so a malformed sheet cannot
   * put a third mode into a durable file.
   */
  async goal_objective(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, status: 400, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/objective', {
      method: 'POST',
      body: JSON.stringify({ conversationId, text: String(message.text || ''), ...goalMode(message) })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The opening message for a chat ChatGPT has not named yet.
   *
   * No conversation id, because there is none to send: this is the request whose answer
   * becomes the message that causes ChatGPT to issue one. Everything else about it is an
   * ordinary goal draft, and the key stays in the app exactly as it does for those.
   */
  async goal_open(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/goal/open', {
      method: 'POST',
      timeoutMs: MODEL_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ text: String(message.text || ''), ...goalMode(message) })
    });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * The same two settings, for a chat that has no feed to read them from.
   *
   * `/activity` carries them otherwise, and it needs a conversation id. A New Chat has none
   * and is still somewhere a goal can be written, so the sheet above that composer asks for
   * them directly. Read-only, and conversation-free by construction.
   */
  async settings_get(_message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const result = await call('/settings', { method: 'GET' });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /** The composer's settings menu, which owns exactly two switches. */
  async settings_set(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const requestedConversation = cleanConversationId(message.conversationId);
    const key = String(source.tab);
    const registeredConversation = cleanConversationId(tabConversations[key]);
    if (requestedConversation && registeredConversation && requestedConversation !== registeredConversation) {
      return { ok: false, error: 'stale_conversation' };
    }
    if (requestedConversation && !registeredConversation) {
      await noteTabConversation(source, requestedConversation);
      if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    }
    // A named chat's auto-compaction switch is not anonymous global authority. Pass the
    // document's proven conversation to the app so worker-role policy is enforced there even
    // if stale UI state somehow reaches this handler.
    const conversationId = cleanConversationId(tabConversations[key]) ?? requestedConversation;
    const body = {};
    if (typeof message.autoCompact === 'boolean') body.autoCompact = message.autoCompact;
    if (typeof message.loopAfterTurn === 'boolean') body.loopAfterTurn = message.loopAfterTurn;
    // Goal and Loop are one setting behind two switches, and the app refuses a body carrying
    // both. Pass through whichever one the sheet actually moved.
    if (typeof message.goal === 'boolean') body.goal = message.goal;
    else if (typeof message.loop === 'boolean') body.loop = message.loop;
    // The conversation, whichever switch moved. Auto-compaction needs it so worker-role policy
    // is enforced in the app; Goal and Loop need it because they are now that chat's own setting,
    // and a sheet drawn beside one conversation is answering about that conversation. A New Chat
    // has none, and moves the app-wide default it would have inherited.
    if (conversationId) body.conversationId = conversationId;
    const result = await call('/settings', { method: 'POST', body: JSON.stringify(body) });
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async stop_redeem(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab);
    const provider = isGeminiUrl(tab?.pendingUrl || tab?.url) ? 'gemini' : 'chatgpt';
    const currentId = conversationFromUrl(tab?.url);
    const sameConversation = provider === 'gemini'
      ? Boolean(currentId && typeof message.conversationId === 'string' && currentId.toLowerCase() === message.conversationId.toLowerCase())
      : currentId === message.conversationId;
    if (!ownsDocument(source) || tab?.pendingUrl || !sameConversation) return { ok: false, error: 'wrong_conversation' };
    const result = await redeemCommand(String(message.id || ''), String(message.client || ''), message.conversationId,
      false, provider, provider === 'gemini' ? source : null);
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  async stop_ack(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab);
    if (!ownsDocument(source) || conversationFromUrl(tab.url) !== message.conversationId ||
        typeof message.turnId !== 'string' || !message.turnId || message.turnId.length > 256) return { ok: false, error: 'wrong_turn' };
    return ackCommand(String(message.id || ''), message.status === 'sent' ? 'sent' : 'failed', message.error,
      message.conversationId, null, message.client, source, message.turnId);
  },
  /**
   * How far a redeemed command's page got: a step name only, never its text. The app keeps the
   * last one so a command that runs out of time can say where it stopped. Best effort.
   */
  /** A ChatGPT announcement the page closed (CLF_DOM.dismissAnnouncements), for one app log line. */
  async page_note(message) {
    const conversationId = cleanConversationId(message?.conversationId);
    let body = null;
    if (message?.note === 'announcement-closed') {
      const heading = typeof message.heading === 'string' ? message.heading.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
      body = { note: 'announcement-closed', heading, conversationId };
    } else if (message?.note === 'input-held' && ['page-moved', 'chat-moved-on', 'question-gone', 'still-answering', 'turn-held', 'tool-running', 'no-composer', 'composer-hidden', 'recovery-question-changed',
        'recovery-question-unreadable', 'recovery-not-ready'].includes(message.reason) &&
        typeof message.inputId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(message.inputId)) {
      // Only the question-changed hold names the question the page read, and when its document loaded (#2184).
      const named = message.reason === 'recovery-question-changed' && typeof message.newestUser === 'string' &&
        message.newestUser.length > 0 && message.newestUser.length <= 256 && !/[\u0000-\u001f\u007f]/.test(message.newestUser) &&
        Number.isFinite(message.documentSince) && message.documentSince > 0;
      body = { note: 'input-held', reason: message.reason, inputId: message.inputId, conversationId,
        ...(named ? { newestUser: message.newestUser, documentSince: Math.floor(message.documentSince) } : {}) };
    } else if (message?.note === 'gemini-mcp-diag') {
      const stage = typeof message.stage === 'string' && /^[a-z0-9_.-]{1,48}$/i.test(message.stage) ? message.stage : '';
      const detail = typeof message.detail === 'string' && /^[a-z0-9_:=,./ -]{1,220}$/i.test(message.detail) ? message.detail : '';
      if (stage && detail) body = { note: 'gemini-mcp-diag', stage, detail, conversationId };
    }
    if (!body) return { ok: false };
    // Best effort, and never in the tab's queue: a claim or receipt behind it must not wait on a log line.
    void call('/page-note', { method: 'POST', body: JSON.stringify(body) }).catch(() => undefined);
    return { ok: true };
  },
  async command_step(message, _sender, source) {
    const id = typeof message.id === 'string' ? message.id.slice(0, 128) : '';
    const step = typeof message.step === 'string' ? message.step.slice(0, 32) : '';
    if (!id || !step) return { ok: false };
    const freshWorker = step === 'gemini-worker-send-intent';
    if (freshWorker || step === 'gemini-revival-send-intent') {
      // Native Send needs the same owned route before and after MAIN's
      // durable intent write. A first Send owns the exact marked fresh route.
      const chat = typeof message.conversationId === 'string' ? message.conversationId.toLowerCase() : '';
      const ownsRoute = async () => {
        if (!ownsDocument(source)) return false;
        const current = await chrome.tabs.get(source.tab).catch(() => null);
        if (!ownsDocument(source) || !current || current.pendingUrl || !isGeminiUrl(current.url)) return false;
        if (!freshWorker) return conversationFromUrl(current.url)?.toLowerCase() === chat;
        if (conversationFromUrl(current.url)) return false;
        const url = new URL(current.url);
        const query = url.searchParams.get('clf');
        const hash = new URLSearchParams(url.hash.slice(1)).get('clf');
        return (!query || !hash || query === hash) && (query || hash) === id;
      };
      if ((freshWorker ? Boolean(chat) : !/^[0-9a-f]{16}$/.test(chat)) || !(await ownsRoute()))
        return { ok: false, error: 'invalid_gemini_intent_document' };
      const body = { id, client: String(message.client || '').slice(0, 64), step, ...(freshWorker ? {} : { conversationId: chat }),
        source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch } };
      const result = await call('/commands/step', { method: 'POST', body: JSON.stringify(body),
        isCurrent: () => ownsDocument(source) });
      return result.ok && result.data?.authorized === true && await ownsRoute()
        ? { ok: true, authorized: true } : { ok: false };
    }
    if (step === 'gemini-receipt') {
      if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
      const current = await chrome.tabs.get(source.tab).catch(() => null);
      if (!current || current.pendingUrl || !isGeminiUrl(current.url) || !ownsDocument(source))
        return { ok: false, error: 'invalid_gemini_document' };
      const raw = message.receiptProbe;
      const allowed = new Set(['native-click-issued', 'native-user-observed', 'native-user-mismatch',
        'native-user-matched', 'chat-changed', 'no-fresh-user-row', 'native-text-mismatch',
        'visible-exact-source-rejected', 'owner-rejected', 'bind-search-start', 'bind-route-missing',
        'bind-owner-mismatch', 'bind-user-missing', 'bind-row-accepted', 'bind-lifetime-revoked',
        'bind-report-sent', 'bind-report-rejected', 'bind-report-missing']);
      if (!raw || typeof raw !== 'object' || !allowed.has(raw.state)) return { ok: false };
      const number = value => Number.isSafeInteger(value) && value >= 0 && value <= 64000 ? value : 0;
      const receiptProbe = { state: raw.state,
        expectedLength: number(raw.expectedLength), observedLength: number(raw.observedLength),
        commonPrefix: number(raw.commonPrefix), commonSuffix: number(raw.commonSuffix),
        conversationBound: raw.conversationBound === true,
        nativeInnerLength: number(raw.nativeInnerLength), nativeTextLength: number(raw.nativeTextLength) };
      const body = { id, client: String(message.client || '').slice(0, 64), step,
        source: { tab: source.tab, documentId: source.documentId, navigationEpoch: source.navigationEpoch }, receiptProbe };
      // Telemetry runs outside the tab's delivery queue. Never hold a native
      // Send/ACK or retry a clicked command because logging was unavailable.
      const result = await call('/commands/step', { method: 'POST', body: JSON.stringify(body) });
      return { ok: result.ok === true };
    }
    const body = { id, client: String(message.client || '').slice(0, 64), step,
      // The app validates the fixed diagnostic shape; old apps ignore this optional field.
      ...(message.modelSelection && typeof message.modelSelection === 'object' && JSON.stringify(message.modelSelection).length <= 8192
        ? { modelSelection: message.modelSelection } : {}) };
    if (step === 'model-diagnostic') return { ok: queueModelDiagnostic(body, source) };
    const result = await call('/commands/step', { method: 'POST', body: JSON.stringify(body) });
    const stepAccepted = result.ok === true && result.data?.ok !== false;
    const renderingReady = step === 'model' && stepAccepted
      ? (await attachCommandRenderScope(id, source, { fromRedeem: false })) ||
        (await ensureMainGeminiTabRendering(source, id, { fromRedeem: false }))
      : false;
    return {
      ok: stepAccepted,
      ...(renderingReady ? { renderingReady: true } : {}),
      ...(Number.isFinite(result.data?.expiresAt) ? { expiresAt: result.data.expiresAt } : {})
    };
  },
  /** The marked page asking for the one command it was opened for. */
  async redeem(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const tab = await chrome.tabs.get(source.tab).catch(() => null);
    if (!ownsDocument(source) || !tab) return { ok: false, error: 'stale_document' };
    const url = tab.pendingUrl || tab.url;
    const provider = isGeminiUrl(url) ? 'gemini' : isChatGptUrl(url) ? 'chatgpt' : null;
    if (!provider) return { ok: false, error: 'wrong_provider_document' };
    if (provider === 'gemini' && tab.pendingUrl)
      return { ok: false, error: 'invalid_gemini_document' };
    const result = await redeemCommand(
      String(message.id || ''),
      String(message.client || ''),
      typeof message.conversationId === 'string' ? message.conversationId : null,
      message.projectEntry === true,
      provider,
      source,
      message.geminiWorkerIntent === true ? 'worker' : message.geminiRevivalIntent === true ? 'revive' : null
    );
    if (provider === 'gemini' && (!ownsDocument(source) || !(await chrome.tabs.get(source.tab).then(current =>
      !current.pendingUrl && isGeminiUrl(current.url)).catch(() => false)))) return { ok: false, error: 'stale_document' };
    if (provider === 'gemini' && result?.ok === true && result.command?.id) {
      await ensureMainGeminiTabRendering(source, String(result.command.id), { fromRedeem: true });
    }
    if (provider === 'chatgpt' && result?.ok === true && result.command?.id &&
        (result.command.model || result.command.reasoningEffort ||
         ((result.command.type === 'worker' || result.command.type === 'resume') &&
          commandRenderEligible(String(result.command.id))(tab.pendingUrl ? { ...tab, url: tab.pendingUrl } : tab)))) {
      await attachCommandRenderScope(String(result.command.id), source, { fromRedeem: true });
    }
    if (provider === 'chatgpt' && result?.ok === true && result.command?.type === 'worker' && ownsDocument(source)) {
      // Refresh just MAIN's passive request reader at the exact document's
      // bootstrap boundary. The provider may replace fetch after document_idle.
      // Never re-inject the isolated recorder or send the task from here.
      await browserReply(() => chrome.scripting.executeScript({
        target: { tabId: source.tab, documentIds: [source.documentId] }, world: 'MAIN', files: ['usage.js']
      })).catch(() => null);
    }
    return ownsDocument(source) ? result : { ok: false, error: 'stale_document' };
  },
  /**
   * A revival page has positively identified the exact target chat but it is not submit-ready
   * yet. Persist only its inert correlation marker so a service-worker/browser restart can put
   * the same durable app command back in front of that conversation. No command text is copied.
   */
  async defer_revival(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const conversationId = cleanConversationId(message.conversationId);
    if (!conversationId) return { ok: false, error: 'bad_conversation_id' };
    await noteTabConversation(source, conversationId);
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    const id = deferredRevivalId(message.id);
    if (!id) return { ok: false, error: 'bad_command_id' };
    const senderTabId = Number.isInteger(source?.tab) ? source.tab : null;
    const remembered = await rememberDeferredRevival(id, conversationId, true);
    if (remembered && senderTabId !== null) deferredRevivalOffers.set(id, senderTabId);
    return remembered ? { ok: true, deferred: true } : { ok: false, error: 'bad_command_id' };
  },
  async forget_revival(message, _sender, source) {
    await load();
    if (!ownsDocument(source)) return { ok: false, error: 'stale_document' };
    await forgetDeferredRevival(message.id);
    return { ok: true };
  },
  async ack(message, _sender, source) {
    const result = await ackCommand(
      String(message.id || ''),
      message.status === 'failed' ? 'failed' : 'sent',
      message.error,
      message.conversationId,
      message.agent,
      message.client,
      source,
      undefined,
      message.detail
    );
    // ackCommand first made this irreversible page result durable in the browser-owned outbox.
    // From that point recovery must never reopen the pre-send marker, even if the bridge HTTP
    // response itself was lost; the outbox is now the sole retry path.
    await forgetDeferredRevival(message.id);
    return result;
  }
};

/** This browser's own name and version, for the diagnostics report; nothing else about it. */
async function browserIdentity() {
  const clean = (name, version) => /^[A-Za-z0-9 ._-]{1,40}$/.test(String(name || '')) && /^[0-9][0-9.]{0,30}$/.test(String(version || ''))
    ? { name: String(name), version: String(version) } : null;
  try {
    // Firefox answers for itself; Chrome-family browsers have no such call.
    if (typeof browser !== 'undefined' && typeof browser.runtime?.getBrowserInfo === 'function') {
      const info = await browser.runtime.getBrowserInfo();
      const named = clean(info?.name, info?.version);
      if (named) return named;
    }
  } catch { /* Fall through to the Chrome-family brands. */ }
  try {
    const data = navigator.userAgentData;
    const values = data && typeof data.getHighEntropyValues === 'function' ? await data.getHighEntropyValues(['fullVersionList']) : null;
    const brands = (Array.isArray(values?.fullVersionList) ? values.fullVersionList : Array.isArray(data?.brands) ? data.brands : [])
      .filter(entry => !/not.?a.?brand/i.test(String(entry?.brand || '')));
    // "Chromium" is listed by every Chrome-family browser; the other brand says which one it is.
    const entry = brands.find(item => item.brand !== 'Chromium') || brands[0];
    const named = entry && clean(entry.brand, entry.version);
    if (named) return named;
  } catch { /* Unknown below. */ }
  return { name: 'unknown', version: null };
}

/**
 * Browser and ChatGPT tab facts for the diagnostics report (2026-10-15): the browser's name and
 * version, ChatGPT tabs counted by state, and which of ChatGPT's controls the most recently used
 * awake tab still has. Counts and booleans only.
 */
async function environmentDiagnostics() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS }); } catch { tabs = []; }
  if (!Array.isArray(tabs)) tabs = [];
  const backgroundWindow = await storedBackgroundWindow().catch(() => null);
  const count = test => tabs.filter(test).length;
  const awake = tabs.filter(tab => Number.isInteger(tab.id) && tab.status === 'complete' && tab.discarded !== true && tab.frozen !== true && tab.incognito !== true)
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  let page = null;
  if (awake.length) {
    try {
      const reply = await tabReply(awake[0].id, { type: 'clf-page-checks' });
      if (reply && typeof reply === 'object') {
        page = {
          composer: reply.composer === true, sendArea: reply.sendArea === true, modelMenu: reply.modelMenu === true, plusMenu: reply.plusMenu === true,
          language: typeof reply.language === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(reply.language) ? reply.language : null
        };
      }
    } catch { page = null; }
  }
  return {
    browser: await browserIdentity(),
    tabs: {
      open: tabs.length,
      discarded: count(tab => tab.discarded === true),
      frozen: count(tab => tab.frozen === true),
      loading: count(tab => tab.status === 'loading'),
      grouped: count(tab => Number.isInteger(tab.groupId) && tab.groupId >= 0),
      inBackgroundWindow: Number.isInteger(backgroundWindow?.id) ? count(tab => tab.windowId === backgroundWindow.id) : 0
    },
    page
  };
}

/** The snapshot is published on every maintenance pass; a page is asked at most once a minute. */
let environmentCache = null;
async function cachedEnvironmentDiagnostics() {
  if (environmentCache && Date.now() - environmentCache.at < 60_000) return environmentCache.value;
  const value = await environmentDiagnostics().catch(() => null);
  environmentCache = { at: Date.now(), value };
  return value;
}

/** Snapshot sent only to the current paired bridge; it does not grant work or recovery. */
async function companionDiagnosticSnapshot(found) {
  // Bounded like followApp's read: a storage that never answers must not hold every later report back.
  await followSettled();
  let readFailed = null;
  const preferences = await boundedStorageGet([RENDER_STREAM_KEY, SHOW_TIMES_KEY, APP_LANGUAGE_KEY])
    .catch(error => { readFailed = String(error?.message || error).slice(0, 200); return {}; });
  const languageState = appLanguageState();
  return {
    capturedAt: Date.now(),
    ...(closeOutboxDecision ? { closeOutboxDecision } : {}),
    language: { ...languageState, error: languageState.error ?? readFailed,
      stored: typeof preferences[APP_LANGUAGE_KEY] === 'string' ? preferences[APP_LANGUAGE_KEY] : null },
    status: {
      connected: found !== null,
      port: found ? found.port : null,
      paired: token !== null,
      disconnected,
      pending: journal.length,
      pendingCommandAcks: commandAckOutbox.length,
      compatible: found ? found.compatible !== false : null,
      appVersion: found ? found.version : null,
      appProtocol: found ? found.bridge : null,
      extensionVersion: chrome.runtime.getManifest().version,
      extensionProtocol: BRIDGE_PROTOCOL,
      pairError: pairingError
        ? { error: String(pairingError.error || ''), message: String(pairingError.message || '') }
        : null
    },
    preferences: { overwrite: preferences[RENDER_STREAM_KEY] !== false, durations: preferences[SHOW_TIMES_KEY] === true },
    // Defaults on a fresh install are not choices; the app keeps only values someone stored.
    preferencesStored: RENDER_STREAM_KEY in preferences || SHOW_TIMES_KEY in preferences,
    tab: await HANDLERS.tabStatus(),
    environment: await cachedEnvironmentDiagnostics(),
    errorPageReloads: await loadErrorPageReloads().then(() => ({ count: errorPageReloadCount, lastAt: lastErrorPageReloadAt,
      ...(errorPageSkip ? { skipped: errorPageSkip } : {}) }))
  };
}

// A change that must reach the app (an error-page reload) while a report is already under way:
// that report may have taken its snapshot before the change, so one more follows it.
let companionDiagnosticsDirty = false;
function publishCompanionDiagnostics(changed = false) {
  if (companionDiagnosticsFlight && changed) companionDiagnosticsDirty = true;
  if (companionDiagnosticsFlight || !token || disconnected) return companionDiagnosticsFlight;
  const intent = connectionEpoch, credential = token, endpoint = port;
  const scopeKey = `${intent}:${credential}:${endpoint}`;
  const state = publishCompanionDiagnostics._throttle || (publishCompanionDiagnostics._throttle = { at: 0, key: '', sig: '' });
  const now = Date.now();
  if (!changed && state.key === scopeKey && state.at > 0 && now >= state.at && now - state.at < 60_000) {
    return null;
  }
  const work = (async () => {
    const found = await discover();
    if (!found) return;
    const snapshot = await companionDiagnosticSnapshot(found);
    if (intent !== connectionEpoch || credential !== token || endpoint !== port || disconnected) return;
    let sig = '';
    try {
      const { capturedAt: _capturedAt, ...rest } = snapshot && typeof snapshot === 'object' ? snapshot : {};
      sig = JSON.stringify(rest);
    } catch { /* Fall back to time-based throttling if snapshot is non-serializable. */ }
    if (!changed && state.key === scopeKey && state.at > 0 && Date.now() - state.at < 60_000 && sig && sig === state.sig) return;
    await call('/diagnostics', { method: 'POST', body: JSON.stringify(snapshot) });
    state.at = Date.now();
    state.key = scopeKey;
    state.sig = sig;
  })().catch(() => undefined).finally(() => {
    if (companionDiagnosticsFlight === work) companionDiagnosticsFlight = null;
    if (companionDiagnosticsDirty) { companionDiagnosticsDirty = false; void publishCompanionDiagnostics(true); }
  });
  companionDiagnosticsFlight = work;
  return work;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = message && typeof message.type === 'string' ? HANDLERS[message.type] : null;
  if (!handler) {
    sendResponse({ ok: false, error: 'unknown_message' });
    return false;
  }
  const owned = new Set([
    'stop_redeem',
    'stop_ack',
    'desktop_input',
    'page_note',
    'model_catalog',
    'gemini_model_catalog',
    'gemini_usage',
    'project_catalog',
    'plugin_refresh',
    'project_create',
    'core_plugin',
    'mcp_bridge_tools',
    'mcp_bridge_call',
    'gemini_mcp_result_intent',
    'gemini_context_delivery_check',
    'gemini_result_authority_check',
    'settle_wake',
    'gemini_worker_visibility',
    'load_failure',
    'conversation_deleted',
    'project_unavailable',
    'usage_observation',
    'events',
    'bind',
    'activity',
    'activity_detail',
    'correlate',
    'closed',
    'compact',
    'goal_draft',
    'focus_tab',
    'goal_send_intent',
    'goal_send_intent_abort',
    'goal_ack',
    'mcp_barrier_claim',
    'mcp_barrier_reprove',
    'mcp_barrier_delivery_intent',
    'mcp_barrier_delivery_abort',
    'mcp_barrier_delivery_ack',
    'mcp_barrier_cancel',
    'mcp_barrier_reconcile_unknown',
    'goal_objective',
    'goal_open',
    'settings_set',
    'settings_get',
    'repair_fiber',
    'redeem',
    'command_step',
    'defer_revival',
    'forget_revival',
    'ack'
  ]);
  const run = async () => {
    let source = null;
    if (owned.has(message.type)) {
      source = await authorizeDocument(sender, message);
      if (!source.ok) return source;
    }
    return handler(message, sender, source);
  };
  const id = tabId(sender);
  // A settle wake is a read-only timer, not a tab mutation. Holding the tab
  // queue for up to 18 seconds blocks its final/end observations, activity,
  // input ACKs and Stop behind the very timer intended to observe completion.
  // Admit the exact document under the ordinary queue; only the sleep runs
  // outside it. The handler rechecks ownership before and after the wait.
  const operation = message.type === 'settle_wake'
    ? serializeTab(id, () => authorizeDocument(sender, message)).then(source =>
        source.ok ? handler(message, sender, source) : source)
    : owned.has(message.type) || message.type === 'register_document' ? serializeTab(id, run) : run();
  operation.then(sendResponse, (err) =>
    sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
  );
  return true;
});

/**
 * Best current conversation identity for one ChatGPT tab.
 *
 * A concrete `/c/<id>` URL wins. During full reload/startup Chrome can temporarily expose only
 * the ChatGPT root, a pending URL, or no URL at all while our tab registry still durably knows
 * which conversation this numeric tab represents. That transient shape must count as "the exact
 * worker tab is present" for revival routing, otherwise recovery creates a duplicate tab ~at
 * random depending on which lifecycle event won the race.
 *
 * The registry is deliberately ignored when a concrete *different* conversation is in the URL;
 * that is a real A->B navigation and stale registry state must not keep A artificially present.
 */
function conversationForTab(tab) {
  if (!tab || typeof tab.id !== 'number') return null;
  const current = conversationFromUrl(tab.url);
  if (current) return current;
  const pending = conversationFromUrl(tab.pendingUrl);
  if (pending) return pending;
  const urls = [tab.url, tab.pendingUrl].filter((value) => typeof value === 'string' && value);
  if (urls.some((value) => !isSupportedChatUrl(value))) return null;
  return cleanConversationId(tabConversations[String(tab.id)]);
}

// Document unload is not conversation lifetime. A real tab close is: reload keeps the
// same tab id, while closing it wakes the service worker and retires only that tab's claim.
chrome.tabs.onRemoved.addListener((id) => {
  if (typeof errorPageTickets !== 'undefined') errorPageTickets.delete(id);
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
  void activeTabs?.navigation(id).catch(() => undefined);
  clearDeferredRevivalOffersForTab(id);
  if (discardProtectedTabs[String(id)]) {
    delete discardProtectedTabs[String(id)];
    void persistLive().catch(() => undefined);
  }
  void serializeTab(id, async () => {
    await load();
    const key = String(id), removal = tabRemovals[key];
    const byExtension = Boolean(removal && removal.documentId === tabDocuments[key] &&
      removal.navigationEpoch === tabEpochs[key] && removal.conversationId === tabConversations[key]);
    const documentId = await markTerminal(id);
    const result = await releaseTab(id, null, documentId, null, byExtension);
    if (removal && tabRemovals[key] === removal) {
      delete tabRemovals[key];
      await persistLive();
    }
    return result;
  }).catch(() => undefined);
});

// A tab can survive while its ChatGPT document does not: navigating it to another site kills
// the content script, so neither pagehide nor any later observer can retire this conversation.
// onRemoved never fires because the tab itself still exists. A URL outside ChatGPT is terminal
// here, and so is a full document load of any ChatGPT URL that is concretely not chat A's own:
// the root, another chat, a project page. The user typing chatgpt.com into a Prime's tab used to
// leave A bound to that tab until some later chat happened to be given an id there, so the app
// never heard that A's page was gone and never reopened it (2026-09-03). A same-chat reload
// carries A's own URL and stays ambiguous until the replacement document binds. Chrome also
// emits loading+URL for history.replaceState; only its exact document can prove that route.
chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => {
  if (typeof invalidateTabsCache === 'function') invalidateTabsCache();
  if (!changeInfo) return;
  if ((changeInfo.status === 'loading' || typeof changeInfo.url === 'string') && typeof errorPageTickets !== 'undefined') {
    errorPageTickets.delete(id);
  }
  const documentId = tabDocuments[String(id)];
  // Chrome's InjectionResult owns document identity. Reading the new location in
  // that exact document distinguishes SPA routing from a dying page or reload,
  // without relying on tab loading/focus or running any provider handlers.
  // Chrome can report a status-only "loading" event for a Gemini SPA route
  // without repeating changeInfo.url. Read the actual supported destination
  // and prove it in the already-owned document rather than retiring a live
  // Gemini worker based solely on an absent URL. Never transfer the lease to
  // a new document or a pending cross-document navigation.
  const changedUrl = typeof changeInfo.url === 'string' ? changeInfo.url : null;
  const isTrackedGeminiOrChatUrl = value => isSupportedChatUrl(value) || isGeminiUsageUrl(value);
  const candidateUrl = changedUrl ||
    (changeInfo.status === 'loading' && isTrackedGeminiOrChatUrl(tab?.url) ? tab.url : null);
  const sameDocument = candidateUrl && isTrackedGeminiOrChatUrl(candidateUrl) &&
    documentId && tab?.url === candidateUrl && !tab.pendingUrl
    ? browserReply(() => chrome.scripting.executeScript({ target: { tabId: id, documentIds: [documentId] },
      injectImmediately: true, func: () => location.href })).then(results =>
      ownsDocument({ tab: id, documentId }) && Array.isArray(results) && results.some(result => result.frameId === 0 &&
        result.documentId === documentId && result.result === candidateUrl)).catch(() => false)
    : Promise.resolve(false);
  if (changeInfo.status === 'loading' || typeof changeInfo.url === 'string') {
    const rendering = activeTabs?.owns(id);
    void sameDocument.then(async same => {
      if (documentId && tabDocuments[String(id)] !== documentId) return;
      // The page's own once-a-second check can run far less often in a hidden tab (Firefox's
      // minimized window for app-opened chats, 2026-10-15); a Send waiting there on its new
      // chat's address learns it now. Messages reach such a page at once; its timers do not.
      if (same) void tabReply(id, { type: 'clf-route-changed' }, { documentId }).catch(() => undefined);
      await renderingLeases(() => activeTabs?.navigation(id, same ? tab : null));
      if (rendering && same) return maintain(true);
    }).catch(() => undefined);
  }
  const fullNavigation = changeInfo.status === 'loading';
  const completedNavigation = changeInfo.status === 'complete';
  const leftChatGpt = typeof changeInfo.url === 'string' && !isTrackedGeminiOrChatUrl(changeInfo.url);
  if (!fullNavigation && !completedNavigation && !leftChatGpt) return;
  // An unproved loading transition conservatively retires the old document.
  // A replacement must register its own MessageSender.documentId before IPC.
  if (completedNavigation && !leftChatGpt) {
    // Registration can offer input before this page is usable. Loading completion
    // must re-read the outbox instead of leaving that unclaimed offer until the
    // 30-second alarm. Reuse the elected tab and single maintenance flight; the
    // app's current claim/receipt still decides whether anything may be sent.
    void load().then(async () => {
      if (Object.values(inputOpenings).some(opening => opening.tab === id) ||
          discardProtectedTabs[String(id)]?.commandId) return maintain(true);
      const owner = (await chrome.storage.session.get('modelCatalogOwner')).modelCatalogOwner;
      if (owner?.tab === id && !owner.handedToInput) return maintain(true);
    }).catch(() => undefined);
    void (async () => {
      const key = String(id);
      const { documentId, epoch, conversation } = await serializeTab(id, async () => ({
        documentId: tabDocuments[key], epoch: tabEpochs[key],
        conversation: cleanConversationId(tabConversations[key])
      }));
      // With ChatGPT-only host permission Chrome hides an external destination's URL.
      // Loading alone is ambiguous. A completed tab absent from a successful ChatGPT
      // query proves departure without requesting access to the user's other sites.
      const stillDeparting = () => Boolean(documentId) && tabDocuments[key] === documentId &&
        tabEpochs[key] === epoch && terminalDocuments[key] === documentId;
      if (!conversation || !stillDeparting()) return;
      try {
        const tab = await chrome.tabs.get(id);
        const targetUrl = tab?.pendingUrl || tab?.url;
        if (tab?.status !== 'complete' || (targetUrl && isSupportedChatUrl(targetUrl))) return;
        const present = await chrome.tabs.query({ url: [...CHATGPT_TAB_URLS, ...GEMINI_TAB_URLS] });
        if (!Array.isArray(present) || present.some((tab) => tab.id === id) || !stillDeparting()) return;
      } catch {
        // Query failure is unknown presence, never permission to detach a live chat.
        return;
      }
      // Let replacement-document registration proceed while the browser query is pending.
      // Re-enter the tab's mutation queue only to commit the still-current departure.
      return serializeTab(id, () => stillDeparting() ?
        releaseTab(id, conversation, documentId, epoch) : undefined);
    })().catch(() => undefined);
    return;
  }
  void serializeTab(id, async () => {
    if (await sameDocument || (documentId && tabDocuments[String(id)] !== documentId)) return;
    if (fullNavigation || leftChatGpt) clearDeferredRevivalOffersForTab(id);
    // A brand-new chat can be reloaded before ChatGPT has assigned /c/<id>. Keep only that
    // id-less root reload's provisional journal across the document swap. It is parked under
    // a reload-only key and adopted by the replacement document when it registers. Known-chat
    // navigations do not use this path, so chat A cannot hand its provisional observations to B.
    // The known chat this tab is concretely leaving for another ChatGPT URL, or null.
    let departed = null;
    if (fullNavigation && !leftChatGpt) {
      const key = String(id);
      const knownConversation = cleanConversationId(tabConversations[key]);
      let targetUrl = typeof changeInfo.url === 'string' ? changeInfo.url : '';
      if (!targetUrl) {
        try {
          const tab = await chrome.tabs.get(id);
          targetUrl = typeof tab?.pendingUrl === 'string' && tab.pendingUrl ? tab.pendingUrl :
            typeof tab?.url === 'string' ? tab.url : '';
        } catch {
          targetUrl = '';
        }
      }
      let rootReload = false;
      try {
        rootReload = isNewChatUrl(targetUrl);
      } catch {
        rootReload = false;
      }
      const documentId = typeof tabDocuments[key] === 'string' ? tabDocuments[key] : null;
      // Not an ambiguous reload: Chrome is replacing known chat A's document with a URL that is
      // not A's. releaseTab() below retires A here and now — its provisional observations are
      // too old to be adopted by whatever loads next, and its final tab leaving is the app's
      // cue to bring it back if a turn is still running in it.
      if (knownConversation && targetUrl && (!isSupportedChatUrl(targetUrl) || conversationFromUrl(targetUrl) !== knownConversation)) {
        departed = knownConversation;
      } else if (!knownConversation && rootReload && documentId) {
        await carryFreshReloadProvisional(id, documentId);
      }
    }
    const departedDocument = await markTerminal(id);
    // A full ChatGPT navigation may be a normal reload of the same conversation. Block the
    // dying document immediately, but preserve the conversation until the replacement page
    // binds and proves whether it is the same chat or a different one.
    if (fullNavigation && !leftChatGpt && !departed) return { ok: true, closed: false };
    return releaseTab(id, departed, departedDocument, null, spendTabReuse(id, departed, departedDocument));
  }).catch(() => undefined);
});

// -------------------------------------------------------------------- recovery

/**
 * Restores the page half of the bridge after this extension itself is updated/reloaded.
 *
 * Chrome invalidates an extension's isolated content-script world when the extension is
 * reloaded, but it does not reload the user's already-open ChatGPT document. The dead
 * content.js then cannot send observations, request-id evidence or even the conversation's
 * first /events batch, while fiber.js can remain visibly alive in the page's MAIN world.
 * That exact split produces a healthy MCP tunnel plus a permanently growing Unattributed
 * session and no session at all for the ChatGPT tab.
 *
 * runtime.onInstalled fires for unpacked Reload as an update, so repair only at that real
 * lifecycle boundary — never from the service worker's ordinary wake/sleep cycle. The
 * isolated content script has its own one-instance guard because a newly loading page can
 * receive both its static manifest injection and this recovery injection.
 */
const CHATGPT_TAB_URLS = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];
const GEMINI_TAB_URLS = ['https://gemini.google.com/app*'];
const CHAT_TAB_URLS = [...CHATGPT_TAB_URLS, ...GEMINI_TAB_URLS];
const PAGE_RECORDER_VERSION = 23;

let deferredRecoveryWork = null;

function clearDeferredRevivalOffersForTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  for (const [id, offeredTab] of [...deferredRevivalOffers.entries()]) {
    if (offeredTab === tabId) deferredRevivalOffers.delete(id);
  }
}

function offerDeferredRevivalToTab(entry, tab) {
  if (!entry || !tab || typeof tab.id !== 'number') return false;
  const id = deferredRevivalId(entry.id);
  const conversationId = cleanConversationId(entry.conversationId);
  if (!id || !conversationId) return false;
  if (deferredRevivalOffers.get(id) === tab.id) return true;
  deferredRevivalOffers.set(id, tab.id);
  try {
    const offered = chrome.tabs.sendMessage(tab.id, {
      type: 'clf-run-command',
      id,
      conversationId,
      // This is browser-restart recovery of a marker that may already have been superseded by a
      // later app wake. content.js may abandon it only while it is still pre-redeem; a fresh
      // reuse handoff is never allowed to preempt an already redeeming/owned command.
      deferredRecovery: true
    });
    void Promise.resolve(offered).then(
      (reply) => {
        // A claimed response means this document crossed the durable bridge lease and remains
        // the sole owner until ACK. Every other response means this offer did not take custody;
        // allow a later document-registration/recovery signal to retry the same existing tab.
        if (!reply || reply.ok !== true || reply.claimed !== true) {
          if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
        }
      },
      () => {
        if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
      }
    );
    return true;
  } catch {
    if (deferredRevivalOffers.get(id) === tab.id) deferredRevivalOffers.delete(id);
    return false;
  }
}

function deferredRevivalUrl(entry) {
  if (!entry || !deferredRevivalId(entry.id) || !cleanConversationId(entry.conversationId)) return null;
  // Gemini conversation IDs are exactly 16 hex characters; ChatGPT worker
  // conversations use UUID-style IDs. A Gemini wake must never be routed into
  // a ChatGPT page, even when its original tab was closed or was discarded.
  const gemini = /^[a-f0-9]{16}$/i.test(entry.conversationId);
  const url = new URL(gemini
    ? `https://gemini.google.com/app/${entry.conversationId}`
    : `https://chatgpt.com/c/${entry.conversationId}`);
  url.searchParams.set('clf', entry.id);
  url.hash = `clf=${encodeURIComponent(entry.id)}`;
  return url.toString();
}

/**
 * Opens a fresh ChatGPT chat in the window of the chat it succeeds.
 *
 * The app can name which chat a resume's chat B — or a worker's first chat — belongs beside,
 * but it cannot open a tab there. Handing the URL to the operating system resolves to whichever
 * Chrome instance the platform picks, which is the one that last had focus. With two instances
 * running, the successor of a chat that had just finished in the background one was created in
 * the foreground one instead — a browser this extension was not even loaded in, so nothing ever
 * redeemed the command and the handoff died with nothing connected to it.
 *
 * Only the browser holding the home tab can put the successor in the same window, and a tab
 * this worker creates is by construction in a browser that has the extension. That is the whole
 * reason this decision lives here rather than in the app.
 *
 * The offer is spent by the app on handout, so this runs once per command; a second poll, from
 * this tab or another tab of the same chat, is never given the same id. Missing redemption
 * ends at the command deadline; it never grants another browser-opening attempt.
 */
/** Only the continuation's captured Project chooses a successor's scope. */
function successorChatBase(offered, source, provider = 'chatgpt') {
  if (provider === 'gemini') return 'https://gemini.google.com/app';
  const project = typeof offered === 'string' && /^g-p-[0-9a-f]{32}$/.test(offered) ? offered : null;
  const conversation = cleanConversationId(source);
  return project && conversation ? `https://chatgpt.com/c/${conversation}` : 'https://chatgpt.com/';
}

async function placeSuccessorChat(raw, tabId) {
  const id = commandMarkerId(raw && raw.id);
  if (PORTS.length === 1 && PORTS[0] === 48765)
    console.info('gemini-staging: placement received', { commandId: id, provider: raw?.provider, background: raw?.background === true });
  const placementError = error => error && typeof error.message === 'string' && error.message
    ? error.message
    : String(error);
  const failPlacement = async reason => {
    if (!id) return;
    if (PORTS.length === 1 && PORTS[0] === 48765)
      console.warn('gemini-staging: placement failed', { commandId: id, reason });
    try {
      await ackCommand(id, 'failed', reason, null, null, null);
    } catch {
      // ackCommand journals before transport. If local persistence itself fails, the command
      // deadline remains the only truthful fallback; do not mint another opening attempt.
    }
  };
  const provider = raw?.provider === 'gemini' ? 'gemini' : 'chatgpt';
  // ChatGPT's React Router URL-model sync locks `?model=...&reasoning_effort=...` tabs at medium
  // and reverts native Extra High picker commits after close; `selectModelSettings` applies model
  // and reasoning once the page opens. Other providers still accept URL query hints.
  const buildPlacementUrl = (includeProjectFlag = false) => {
    const base = successorChatBase(raw.project, raw.homeConversationId, provider);
    const projectSuffix = includeProjectFlag && provider === 'chatgpt' && base !== 'https://chatgpt.com/' ? '&clf_project=1' : '';
    const marker = `clf=${encodeURIComponent(id)}${projectSuffix}`;
    const query = [marker];
    if (provider !== 'chatgpt') {
      const model = commandModelSlug(raw && raw.model);
      const effort = commandReasoningEffort(raw && raw.reasoningEffort);
      if (model) query.push(`model=${encodeURIComponent(model)}`);
      if (effort) query.push(`reasoning_effort=${encodeURIComponent(effort)}`);
    }
    return `${base}?${query.join('&')}#${marker}`;
  };
  // Main CoS has not yet enrolled a dedicated Gemini browser/profile. The
  // authenticated placement token proves an app command, NOT which Chrome
  // profile this extension inhabits. Fail before creating a tab in a user's
  // last-focused window. Staging's single dedicated-port/profile path keeps
  // its already-tested behavior; this is a DENY fence, not a future production
  // enrollment mechanism.
  if (provider !== 'gemini' && isDedicatedGeminiCompanion()) {
    await failPlacement('dedicated_gemini_profile_refused_chatgpt');
    return;
  }
  if (provider === 'gemini' && (PORTS.length !== 1 || PORTS[0] !== 48765)) {
    if (typeof mainGeminiGrantPresent !== 'function' || !mainGeminiGrantPresent() ||
        typeof placeMainGeminiWorker !== 'function' || !(await serializeMainGeminiPlacement(() => placeMainGeminiWorker(raw, id)))) {
      await failPlacement('gemini_main_browser_not_enrolled_or_owned');
    }
    return;
  }
  if (id && raw.background === true) {
    let created;
    try {
      created = await createChatTab(buildPlacementUrl(false), true);
    } catch (error) {
      await failPlacement(`successor_tab_create_failed: ${placementError(error)}`);
      return;
    }
    // The tab exists and loads its marker: its page redeems the command, or the deadline reports it.
    await protectCreatedTab(created, id);
    return;
  }
  if (!id) return;
  if (typeof tabId !== 'number') {
    /*
     * A successor with nowhere to be placed is still a successor that was asked for.
     *
     * Everything below arranges the new tab *beside* its predecessor: the home conversation's
     * own tab decides the window and the index, so a handoff reads as one piece of work rather
     * than a tab appended to the far end of a long strip. That is placement, not permission —
     * and when it cannot be worked out, this used to return without opening anything and without
     * saying so. The app then waited out `WORKER_REDEEM_MS` and reported "the chat this app
     * opened did not report back in time" about a chat it had never opened.
     *
     * Two ordinary situations reach that: a command from a caller with no ChatGPT conversation
     * of its own — an unattributed MCP client spawning a worker, where the run starts "by
     * conversation null" — and a home conversation whose tab the user has since closed. Both
     * were reported from a live machine on 2026-09-25 with Background chats off, where no new
     * tab appeared at all and the only trace was the timeout twenty seconds later.
     *
     * So the fallback opens it where a person would get one: the ordinary current window. The
     * command is redeemed the same way wherever its page lands, and a tab in the wrong place is
     * something a person can see and move — unlike one that was never opened.
     */
    const conversationId = cleanConversationId(raw.homeConversationId);
    if (conversationId) {
      try {
        const tabs = await chrome.tabs.query({ url: provider === 'gemini' ? GEMINI_TAB_URLS : CHATGPT_TAB_URLS });
        tabId = tabs.filter(tab => conversationForTab(tab) === conversationId).sort((a, b) => a.id - b.id)[0]?.id;
      } catch { /* Fall through to the placeless open below. */ }
    }
    if (typeof tabId !== 'number') {
      let created;
      try {
        created = await createChatTab(buildPlacementUrl(true), false, raw.active !== false);
      } catch (error) {
        await failPlacement(`successor_tab_create_failed: ${placementError(error)}`);
        return;
      }
      try {
        await protectCreatedTab(created, id);
      } catch {
        // The tab exists and loads its marker: its page redeems the command, or the deadline reports it.
      }
      return;
    }
  }
  let home = null;
  try {
    home = await chrome.tabs.get(tabId);
  } catch (error) {
    await failPlacement(`successor_home_tab_unavailable: ${placementError(error)}`);
    return;
  }
  if (!home || typeof home.windowId !== 'number') {
    await failPlacement('successor_home_window_missing');
    return;
  }
  // Both a query and a fragment, matching the app's commandUrl(): ChatGPT rewrites its own URL
  // during boot and which of the two survives has changed between builds.
  // A chat in the app's own tab group sits in the user's window (#128): its successor joins that
  // group without being selected, since selecting it would switch what the user is looking at.
  const grouped = await inAppGroup(home).catch(() => false);
  const create = { url: buildPlacementUrl(true), windowId: home.windowId, active: !grouped && raw.active !== false };
  // Directly after the chat it continues, so a handoff reads as one piece of work instead of a
  // tab appended to the far end of a long strip.
  if (typeof home.index === 'number') create.index = home.index + 1;
  let created;
  try {
    created = await chrome.tabs.create(create);
  } catch (error) {
    await failPlacement(`successor_tab_create_failed: ${placementError(error)}`);
    return;
  }
  if (grouped && Number.isInteger(created?.id)) {
    // A group gone in between leaves the tab beside its home, inactive; nothing else changes.
    await chrome.tabs.group({ groupId: home.groupId, tabIds: [created.id] }).catch(() => undefined);
  }
  try {
    await protectCreatedTab(created, id);
  } catch {
    // The tab exists and loads its marker: its page redeems the command, or the deadline reports it.
  }
}

/** Accepts only the inert app command identity; the browser still decides the target tab. */
async function acceptBrowserRevival(raw) {
  const id = deferredRevivalId(raw?.id);
  const conversationId = cleanConversationId(raw?.conversationId);
  const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
  const geminiRevival = isMainGeminiRevival(conversationId);
  if (geminiRevival && !mainGeminiGrantPresent()) return false;
  if (!isStaging && isDedicatedGeminiCompanion() && !geminiRevival) return false;
  if (!isStaging && !isDedicatedGeminiCompanion() && geminiRevival) return false;
  return id && conversationId ? rememberDeferredRevival(id, conversationId) : false;
}

function isMainGeminiRevival(conversationId) {
  return /^[a-f0-9]{16}$/i.test(conversationId || '') && !(PORTS.length === 1 && PORTS[0] === 48765);
}

/**
 * Takes every wake an app reply hands out (#882). An app older than 2.1.27 sends only the oldest
 * one as `revival`; taking just that one held the others behind it until their deadline.
 */
async function acceptBrowserRevivals(data) {
  const list = Array.isArray(data?.revivals) ? data.revivals.slice(0, 16) : data?.revival ? [data.revival] : [];
  let accepted = false;
  for (const raw of list) if (await acceptBrowserRevival(raw)) accepted = true;
  return accepted;
}

/**
 * Reconciles browser-persisted wake markers with the app before recovery can create a tab.
 *
 * The marker deliberately survives a browser restart, while the corresponding app command can
 * be cancelled, committed, superseded or retired during the same interval. Treating the marker
 * itself as proof of live work lets a dead id reopen its old ChatGPT conversation on every
 * browser startup. The app owns command truth, so ask it once for the whole bounded set and fail
 * closed on transport/version errors: keeping an inert marker for a later retry is harmless;
 * opening an unproven tab is not.
 */
async function reconcileDeferredRevivalsWithApp() {
  const entries = deferredRevivals
    .map((entry) => ({ id: deferredRevivalId(entry?.id), conversationId: cleanConversationId(entry?.conversationId) }))
    .filter((entry) => entry.id && entry.conversationId)
    .slice(-100);
  const result = await call('/commands/revivals/pending', {
    method: 'POST',
    body: JSON.stringify({ entries })
  });
  if (!result.ok || !Array.isArray(result.data?.pending)) return null;

  const checked = new Set(entries.map(entry => entry.id));
  const pending = new Set(result.data.pending.filter(id => checked.has(id)));
  const runLocked = typeof withDeferredRevivalLock === 'function' ? withDeferredRevivalLock : (fn) => fn();
  await runLocked(async () => {
    const before = deferredRevivals.length;
    // A poll can deliver a newer marker while this batch is being checked. Keep
    // it for its own validation, instead of treating absence as rejection.
    deferredRevivals = deferredRevivals.filter(entry => !checked.has(entry.id) || pending.has(entry.id));
    if (deferredRevivals.length !== before) await persistLive();
  });
  return pending;
}

/**
 * Re-presents deferred revival markers after MV3/document/browser lifetime loss.
 *
 * There is deliberately no command text here and no local "sent" decision. An existing exact
 * conversation gets first chance to install the content-side readiness waiter. A marked exact
 * chat is created only after the app confirms a live command and the scan proves absence.
 * Either path still has to win `/commands/redeem`, so several recovery
 * triggers cannot duplicate or cross-deliver text.
 */
function recoverDeferredRevivals() {
  if (deferredRecoveryWork) return deferredRecoveryWork;
  const work = (async () => {
    await load();
    const isStaging = PORTS.length === 1 && PORTS[0] === 48765;
    if (!isStaging && dedicatedGeminiProfile && !mainGeminiGrantPresent() && typeof restoreMainGeminiGrant === 'function') {
      await restoreMainGeminiGrant(true).catch(() => undefined);
    }
    const dedicated = isDedicatedGeminiCompanion();
    // A durable terminal page result supersedes its pre-send recovery marker. This matters on a
    // browser restart between ChatGPT accepting the message and the app accepting the ACK.
    // Also purge any stale cross-provider revival markers persisted before v16 upgrade.
    const ackIds = new Set(commandAckOutbox.map((entry) => deferredRevivalId(entry?.id)).filter(Boolean));
    const runLocked = typeof withDeferredRevivalLock === 'function' ? withDeferredRevivalLock : (fn) => fn();
    await runLocked(async () => {
      const before = deferredRevivals.length;
      deferredRevivals = deferredRevivals.filter((entry) => {
        if (!deferredRevivalId(entry?.id) || !cleanConversationId(entry?.conversationId) || ackIds.has(entry.id)) return false;
        if (isStaging) return true;
        const geminiRevival = isMainGeminiRevival(entry.conversationId);
        return dedicated ? geminiRevival : !geminiRevival;
      });
      if (deferredRevivals.length !== before) await persistLive();
    });
    if (deferredRevivals.length === 0) return;

    const pending = await reconcileDeferredRevivalsWithApp();
    if (!pending?.size) return;

    const waiting = deferredRevivals.filter(entry => pending.has(entry.id)).sort((left, right) =>
      Number(isMainGeminiRevival(right.conversationId)) - Number(isMainGeminiRevival(left.conversationId)));
    let ordinaryTabs = null;
    for (const entry of waiting) {
      const nativeGemini = /^[a-f0-9]{16}$/i.test(entry.conversationId);
      const mainGemini = isMainGeminiRevival(entry.conversationId);
      const grant = geminiMainGrant;
      let owned = mainGemini ? await verifiedGeminiOwnedWindow() : null;
      if (mainGemini && owned?.state === 'minimized') {
        owned = await restoreMinimizedGeminiOwnedWindow();
      }
      const currentOwner = () => !mainGemini ||
        (grant === geminiMainGrant && mainGeminiGrantPresent() && geminiOwnedWindowId === owned?.id &&
          deferredRevivals.includes(entry));
      if (mainGemini) {
        if (!geminiWindowReady(owned) || !currentOwner()) continue;
      } else if (!ordinaryTabs) {
        try { ordinaryTabs = await chrome.tabs.query({ url: CHAT_TAB_URLS }); }
        catch { continue; }
      }
      const exact = (owned?.tabs ?? ordinaryTabs)
        .filter((tab) => tab && typeof tab.id === 'number' && conversationForTab(tab) === entry.conversationId)
        .sort((a, b) => a.id - b.id);
      if (entry.openingSpent && !exact.length) continue;
      if (!entry.openingSpent && (!mainGemini || exact.length > 0)) {
        entry.openingSpent = true;
        await persistLive();
      }
      // A discarded tab still answers for its conversation URL, but its page is gone: the
      // ping and the injection in restoreChatgptTab both fail on it, and reading that failure
      // as "the exact tab is still there" parked the revival until its deadline. Reload the
      // shell back to life instead; the reloaded document's registration re-enters this flow
      // for the offer, and the exact conversation remains the only target.
      let reloaded = false;
      for (const tab of exact) {
        if (tab.discarded !== true) continue;
        reloaded = true;
        try {
          const current = await chrome.tabs.get(tab.id);
          if (currentOwner() && !current.pendingUrl && current.discarded === true &&
              (!owned || current.windowId === owned.id) && conversationForTab(current) === entry.conversationId)
            await chrome.tabs.reload(tab.id);
        } catch { /* The tab changed under the scan; the next pass re-reads it. */ }
      }
      if (reloaded) continue;
      for (const tab of exact) {
        if (tab.frozen !== true) continue;
        try {
          if (groupsAvailable() && Number.isInteger(tab.groupId) && tab.groupId >= 0) {
            await chrome.tabGroups.update(tab.groupId, { collapsed: false }).then(() => {
              if (groupOpenedForWake === null) groupOpenedForWake = tab.groupId;
            }, () => undefined);
          }
          await syncKeepAwake([tab], false).catch(() => undefined);
          const refreshed = await chrome.tabs.get(tab.id).catch(() => null);
          if (refreshed && refreshed.frozen !== true) {
            tab.frozen = false;
            await syncKeepAwake([refreshed], false).catch(() => undefined);
          }
        } catch { /* Best-effort unfreeze before revival offer. */ }
      }
      let routed = false;
      for (const tab of exact) {
        if (await restoreChatgptTab(tab.id, currentOwner, null, nativeGemini ? 'gemini' : 'chatgpt', tab)) {
          if (owned) {
            const target = await verifiedGeminiOwnedWindow();
            if (!geminiWindowReady(target) || !currentOwner() || !target.tabs.some(current =>
              current.id === tab.id && conversationForTab(current) === entry.conversationId)) break;
          }
          offerDeferredRevivalToTab(entry, tab);
          routed = true;
          break;
        }
      }
      // A failed receiver/injection is not proof that its tab is absent. Keep the exact
      // conversation as the only target, including complete but temporarily inaccessible pages.
      if (routed || exact.length) continue;

      const url = deferredRevivalUrl(entry);
      if (!url) continue;
      if (mainGemini) {
        await serializeMainGeminiPlacement(async () => {
          if (!currentOwner() || entry.openingSpent) return false;
          return placeMainGeminiWorker({ active: true }, entry.id, url, async target => {
            const canOpen = window => geminiWindowReady(window) && currentOwner() && window.id === owned.id &&
              !window.tabs.some(tab => conversationForTab(tab) === entry.conversationId);
            if (!canOpen(target)) return false;
            entry.openingSpent = true;
            await persistLive();
            if (canOpen(await verifiedGeminiOwnedWindow())) return true;
            // Chrome creation has not been invoked. Return the same opening
            // to its command so a later focus can use it without replay.
            entry.openingSpent = false;
            await persistLive();
            return false;
          });
        });
        continue;
      }
      try {
        // A worker revival is background work; do not select its tab in the user's window. In
        // tab-group mode it joins the app's group like every other background tab (#128).
        const created = groupsAvailable() ? await createChatTab(url, true) : await createUserWindowTab(url, false);
        if (created && typeof created.id === 'number') ordinaryTabs.push({ ...created, url });
      } catch {
        // Opening authority stays spent even if Chrome rejects creation. The app's command
        // deadline reports failure; a browser/service-worker restart cannot mint another tab.
      }
    }
  })();
  const tracked = work.finally(() => {
    if (deferredRecoveryWork === tracked) deferredRecoveryWork = null;
  });
  deferredRecoveryWork = tracked;
  return tracked;
}

// A chat tab that loaded while offline shows Chrome's own error page, where nothing can be injected.
// Chrome reloads such a page by itself only in a visible tab, and the app's chat tabs usually are not
// (2.1.47 round: every send to that chat expired). It holds no draft and no answer, so once the
// browser is online again it is reloaded, at most every 1, 2, 4 … 15 minutes per tab.
// The backoff and the counter live in session storage: Chrome stops the worker between passes, and a
// fresh worker must neither reload at once again nor report old reloads as new (CodeRabbit on #1911).
const ERROR_PAGE_RELOADS_KEY = 'errorPageReloads';
// Navigation/close invalidates the current ticket, including a same-URL reload.
const errorPageTickets = new Map();
const errorPageReloads = new Map();
// For the app's log (via the diagnostics snapshot): how many, and when the last one was.
let errorPageReloadCount = 0, lastErrorPageReloadAt = 0, errorPageReloadsLoaded = null;
// The last reload skipped, and why, for the app's log; a new key reports once more.
let errorPageSkip = null, errorPageSkipKey = '';
/** True once the saved backoff is read. A failed read is retried by the next call, never taken for none. */
function loadErrorPageReloads() {
  errorPageReloadsLoaded ??= chrome.storage.session.get(ERROR_PAGE_RELOADS_KEY).then(stored => {
    const saved = stored?.[ERROR_PAGE_RELOADS_KEY];
    if (!saved || typeof saved !== 'object') return;
    for (const entry of Array.isArray(saved.tabs) ? saved.tabs.slice(-64) : []) {
      const [id, state] = Array.isArray(entry) ? entry : [];
      if (Number.isInteger(id) && Number.isFinite(state?.tries) && Number.isFinite(state?.nextAt) && !errorPageReloads.has(id))
        errorPageReloads.set(id, { tries: state.tries, nextAt: state.nextAt });
    }
    if (Number.isFinite(saved.count)) errorPageReloadCount = Math.max(errorPageReloadCount, saved.count);
    if (Number.isFinite(saved.lastAt)) lastErrorPageReloadAt = Math.max(lastErrorPageReloadAt, saved.lastAt);
  }).then(() => true, () => { errorPageReloadsLoaded = null; return false; });
  return errorPageReloadsLoaded;
}
function noteErrorPageSkip(id, reason, nextAt = 0) {
  const key = `${id}:${reason}:${nextAt}`;
  if (key === errorPageSkipKey) return;
  errorPageSkipKey = key;
  errorPageSkip = { reason, at: Date.now(), ...(nextAt ? { nextAt } : {}) };
  void publishCompanionDiagnostics(true);
}
function saveErrorPageReloads() {
  return chrome.storage.session.set({ [ERROR_PAGE_RELOADS_KEY]: { tabs: [...errorPageReloads], count: errorPageReloadCount, lastAt: lastErrorPageReloadAt } })
    .catch(() => undefined);
}
async function forgetErrorPage(id) {
  if (!await loadErrorPageReloads()) return;
  if (errorPageReloads.delete(id)) await saveErrorPageReloads();
}
async function reloadErrorPage(id, observed) {
  if (!observed?.current()) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return noteErrorPageSkip(id, 'offline');
  // Unread is not "never reloaded": reloading now could skip the backoff, and saving would overwrite it.
  const loaded = await loadErrorPageReloads();
  if (!observed.current()) return;
  if (!loaded) return noteErrorPageSkip(id, 'unreadable');
  const latest = await chrome.tabs.get(id).catch(() => null);
  if (!observed.current() || latest?.id !== id || latest.url !== observed.url || latest.windowId !== observed.windowId ||
      !isProviderChatUrl(latest.url, observed.provider) || latest.pendingUrl || latest.discarded || latest.frozen ||
      latest.status === 'loading' || latest.status === 'unloaded') return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return noteErrorPageSkip(id, 'offline');
  const now = Date.now(), prior = errorPageReloads.get(id);
  if (prior && now < prior.nextAt) return noteErrorPageSkip(id, 'backoff', prior.nextAt);
  const tries = (prior?.tries ?? 0) + 1;
  errorPageReloads.delete(id);
  errorPageReloads.set(id, { tries, nextAt: now + Math.min(15 * 60_000, 60_000 * 2 ** (tries - 1)) });
  if (errorPageReloads.size > 64) errorPageReloads.delete(errorPageReloads.keys().next().value);
  try {
    await chrome.tabs.reload(id);
    errorPageReloadCount += 1; lastErrorPageReloadAt = now;
    await saveErrorPageReloads();
    void publishCompanionDiagnostics(true);
  } catch { await saveErrorPageReloads(); /* The tab went away; nothing to reload. */ }
}

async function restoreChatgptTab(id, current = () => true, documentId = null, provider = 'chatgpt', observedTab = null) {
  if (!current()) return false;
  const observed = observedTab?.id === id && typeof observedTab.url === 'string' && !observedTab.pendingUrl
    ? { url: observedTab.url, windowId: observedTab.windowId, provider,
      current: () => current() && errorPageTickets.get(id) === observed }
    : null;
  if (observed) {
    errorPageTickets.set(id, observed);
    if (errorPageTickets.size > 64) errorPageTickets.delete(errorPageTickets.keys().next().value);
  }
  try {
    return await restoreChatgptRecorder(id, current, documentId, provider, observed);
  } finally {
    if (observed && errorPageTickets.get(id) === observed) errorPageTickets.delete(id);
  }
}

async function restoreChatgptRecorder(id, current, documentId, provider, observed) {
  if (!current()) return false;
  const nativeGemini = provider === 'gemini';
  const target = { tabId: id, ...(documentId ? { documentIds: [documentId] } : {}) };
  try {
    // A failed helper round-trip requests the matching pair even if its recorder
    // still pings. The recorder's own version guard retains a healthy equal peer.
    const live = documentId ? null : await tabReply(id, { type: 'clf-recorder-ping' });
    if (!current()) return false;
    if (live && live.ok === true && live.recorderVersion === PAGE_RECORDER_VERSION) {
      // Healthy content.js does not prove the independently running MAIN-world helper is
      // still present. Request-id ownership depends on fiber.js, and re-executing it is
      // idempotent because the helper keeps one listener per protocol version.
      if (!nativeGemini) {
        try {
          await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['usage.js', 'fiber.js'] });
        } catch {
          // The tab can navigate between the ping and repair. Static injection covers it.
        }
      }
      await forgetErrorPage(id);
      return true;
    }
  } catch {
    // No receiver is the expected signature of an already-open tab whose isolated world
    // was invalidated by an extension reload. Fall through to deterministic recovery.
  }
  try {
    if (!current()) return false;
    // Rebuild localization before the isolated-world DOM adapter and recorder that consume it.
    // Static manifest injection has the same ordering. Keeping recovery identical matters after
    // an extension reload, when the old isolated world (including its i18n helper) is invalidated.
    await chrome.scripting.executeScript({ target, files: ['i18n.js'] });
    if (!current()) return false;
    // Rebuild the isolated-world DOM adapter before the recorder that consumes it.
    await chrome.scripting.executeScript({ target, files: ['chatgpt-dom.js'] });
    if (!current()) return false;
    // The app's colors for the CoS parts of the page, before content.js, as the manifest loads them
    // (CodeRabbit on #2038): a restored tab otherwise keeps the defaults until it reloads.
    await chrome.scripting.executeScript({ target, files: ['app-palette.js'] });
    if (!current()) return false;
    // Keep the React/Fiber reader in ChatGPT's own world, exactly like the static manifest
    // declaration. An older helper may still answer too; the nonce/version gate in
    // content.js makes those replies harmless, and a future version bump rejects them.
    if (!nativeGemini) {
      await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['usage.js', 'fiber.js'] });
      if (!current()) return false;
    }
    await chrome.scripting.executeScript({ target, files: ['content.js'] });
    if (!current()) return false;
    await chrome.scripting.insertCSS({ target, files: ['overlay.css'] });
    await forgetErrorPage(id);
    // Successful injection means this exact tab is recovering. Its document registration will
    // re-run revival routing; opening a second tab during that handoff recreates the race.
    return current();
  } catch (error) {
    if (typeof PORTS !== 'undefined' && PORTS.length === 1 && PORTS[0] === 48765 && nativeGemini) {
      // Diagnostic only: do not expose URLs, tab identity, credentials or tool contents.
      const message = String(error?.message || error);
      const category = /Cannot access contents|Missing host permission|permission/i.test(message) ? 'access_denied'
        : /No tab with id|tab not found/i.test(message) ? 'tab_gone'
        : /showing error page/i.test(message) ? 'error_page'
        : /frame|document/i.test(message) ? 'document_changed'
        : 'injection_failed';
      console.warn('gemini-staging: recorder recovery failed', { category });
    }
    if (/showing error page/i.test(String(error?.message ?? ''))) await reloadErrorPage(id, observed);
    // Injection failure does not transfer ownership to a replacement tab.
    return false;
  }
}

// The existing maintenance owner repairs missing observers without reloading or opening pages.
const RECORDER_CHECK_EVERY_MS = 60_000;
// A Chrome tab/isolated world can cease responding without changing its tab.status.
// Do not let one stalled ping or script injection hold the only maintenance flight forever.
const RECORDER_REPAIR_TIMEOUT_MS = 8_000;
let lastRecorderCheckAt = 0;
let recorderCheckRunning = false;
async function restoreSilentRecorders(tabs, intent) {
  const sinceLast = Date.now() - lastRecorderCheckAt;
  if (recorderCheckRunning || sinceLast < RECORDER_CHECK_EVERY_MS) {
    if (typeof PORTS !== 'undefined' && PORTS.length === 1 && PORTS[0] === 48765)
      console.info('gemini-staging: recorder maintenance deferred', {
        inFlight: recorderCheckRunning,
        cooldownMs: Math.max(0, RECORDER_CHECK_EVERY_MS - sinceLast)
      });
    return;
  }
  lastRecorderCheckAt = Date.now();
  recorderCheckRunning = true;
  const current = () => intent === connectionEpoch && Boolean(token) && !disconnected;
  let eligible = 0, succeeded = 0, timedOutCount = 0;
  try {
    for (const tab of tabs.slice(0, 64)) {
      if (!current()) return;
      if (!Number.isInteger(tab?.id) || tab.pendingUrl || tab.status === 'loading' ||
          tab.status === 'unloaded' || tab.discarded || tab.frozen) continue;
      let timedOut = false;
      let timer;
      const boundedCurrent = () => !timedOut && current();
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => { timedOut = true; resolve(false); }, RECORDER_REPAIR_TIMEOUT_MS);
      });
      try {
        // The tab metadata lookup is also a Chrome API promise. Bound the entire
        // per-tab check, otherwise a stalled get() holds the global single-flight
        // forever before the existing injection timeout is even armed.
        const latest = await Promise.race([chrome.tabs.get(tab.id).catch(() => null), timeout]);
        if (!boundedCurrent()) continue;
        if (!latest || latest.url !== tab.url ||
            (!isProviderChatUrl(latest.url, 'chatgpt') && !isProviderChatUrl(latest.url, 'gemini')) || latest.pendingUrl ||
            (latest.status === 'loading' || latest.status === 'unloaded') || latest.discarded || latest.frozen) continue;
        // A healthy isolated recorder cannot prove that the separate MAIN helper survived.
        const provider = isProviderChatUrl(latest.url, 'gemini') ? 'gemini' : 'chatgpt';
        eligible++;
        if (await Promise.race([restoreChatgptTab(tab.id, boundedCurrent, null, provider, latest), timeout])) succeeded++;
      } finally {
        clearTimeout(timer);
        if (timedOut) timedOutCount++;
      }
    }
  } finally {
    if (typeof PORTS !== 'undefined' && PORTS.length === 1 && PORTS[0] === 48765)
      console.info('gemini-staging: recorder maintenance sweep', {
        candidateCount: Math.min(Array.isArray(tabs) ? tabs.length : 0, 64),
        eligible, succeeded, timedOut: timedOutCount, connected: current()
      });
    recorderCheckRunning = false;
  }
}

/**
 * Brings the MAIN-world usage observer of an already-open tab up to the updated code.
 *
 * Re-injection replaces content.js and fiber.js, but usage.js keeps its running instance at the
 * same protocol version — on 2026-09-26 open tabs went on reading request ids with the code from
 * before the update that fixed that reader. usage.js now swaps itself when asked. Disposal
 * cancels the reader of a response in flight, so ask only while the page says it is not
 * streaming; a busy or silent page is asked again later, bounded, instead of being reloaded.
 */
const USAGE_REPLACE_RETRY_MS = 20_000;
const USAGE_REPLACE_ATTEMPTS = 90;
async function replaceUsageObserver(tabId, attempt = 0) {
  const later = () => {
    if (attempt + 1 < USAGE_REPLACE_ATTEMPTS) setTimeout(() => { void replaceUsageObserver(tabId, attempt + 1); }, USAGE_REPLACE_RETRY_MS);
    return false;
  };
  let status = null;
  try { status = await tabReply(tabId, { type: 'clf-page-status' }); } catch { status = null; }
  if (status?.ok !== true || status.streaming !== false) return later();
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => { window.__cosUsageReplace = true; } });
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['usage.js'] });
    return true;
  } catch {
    // A tab that closed or navigated gets a fresh usage.js from its own document start.
    return false;
  }
}

async function restoreOpenChatgptTabs() {
  let tabs = [];
  try {
    // Extension reload invalidates content scripts on *both* providers' open
    // documents. Gemini requires its Angular DOM adapter and recorder again,
    // but not the ChatGPT-specific MAIN-world Fiber/usage helpers.
    tabs = await chrome.tabs.query({ url: CHAT_TAB_URLS });
  } catch {
    return;
  }
  for (const tab of tabs) {
    const id = tab && typeof tab.id === 'number' ? tab.id : null;
    if (id === null) continue;
    if (tab.discarded || tab.frozen || tab.status === 'loading' || tab.status === 'unloaded') continue;
    const provider = isProviderChatUrl(tab.url, 'gemini') ? 'gemini' : 'chatgpt';
    await restoreChatgptTab(id, () => true, null, provider, tab);
    if (provider === 'chatgpt') void replaceUsageObserver(id);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void restoreOpenChatgptTabs().then(() => recoverDeferredRevivals()).catch(() => undefined);
  void load()
    .then(() => ensurePaired())
    .catch(() => undefined)
    .then(() => scheduleRetry());
});

if (chrome.runtime.onStartup && typeof chrome.runtime.onStartup.addListener === 'function') {
  chrome.runtime.onStartup.addListener(() => {
    // A new browser session numbers its windows afresh; an old background window id means nothing.
    void chrome.storage.local.remove(BACKGROUND_WINDOW_MIRROR).catch(() => undefined);
    // Tab-group ids are per browser session too (#128).
    void chrome.storage.local.remove(BACKGROUND_GROUP_MIRROR).catch(() => undefined);
    void load()
      .then(() => drainCommandAcks())
      .then(() => drain())
      .then(() => drainCloses())
      .then(() => recoverDeferredRevivals())
      // The browser just came back; the app may have been waiting the whole time it was gone.
      .then(() => maintain())
      .catch(() => undefined)
      .then(() => scheduleRetry());
  });
}

/**
 * Archives one worker chat the app has queued (#1460), or restores one before its worker is woken
 * (#1701), from any ChatGPT page of this extension: both are account-level requests, so they need
 * no tab of that chat. At most one per pass. Without such a page the app hears `deferred`, which
 * costs no attempt.
 */
async function drainWorkerArchive() {
  await load();
  if (isDedicatedGeminiCompanion()) return;
  const next = await call('/worker-archive/next', { method: 'POST', body: '{}' });
  const unarchive = next.ok ? cleanConversationId(next.data?.unarchive) : null;
  const conversationId = unarchive || (next.ok ? cleanConversationId(next.data?.conversationId) : null);
  if (!conversationId) return;
  const archive = !unarchive;
  const done = archive ? 'archived' : 'unarchived';
  let outcome = 'deferred';
  for (const tab of await chrome.tabs.query({ url: ['https://chatgpt.com/*'] })) {
    const documentId = tab.id === undefined ? null : tabDocuments[String(tab.id)];
    if (!documentId) continue;
    let reply;
    try { reply = await chrome.tabs.sendMessage(tab.id, { type: 'clf-archive-chat', conversationId, archive }, { documentId }); }
    catch { continue; } // that document is gone; another page may still do it
    outcome = reply?.outcome === done ? done : 'failed';
    break;
  }
  await call('/worker-archive/result', { method: 'POST', body: JSON.stringify({ conversationId, outcome }) });
}

chrome.windows?.onFocusChanged?.addListener(windowId => {
  if (!Number.isInteger(windowId) || windowId < 0) return;
  void load().then(() => {
    if (windowId === geminiOwnedWindowId && mainGeminiGrantPresent()) return collectWakePlacement();
  }).catch(() => undefined);
});

if (chrome.alarms && chrome.alarms.onAlarm && typeof chrome.alarms.onAlarm.addListener === 'function') {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== RETRY_ALARM) return;
    // This is a *one-shot* MV3 alarm. Re-arm it immediately, not after a
    // possibly stalled ACK/close/journal request or an interrupted maintenance
    // pass. Otherwise an authenticated wake socket stays up while every new
    // input times out because /status is never polled again. Single-flight
    // maintain() still prevents duplicate tab creation/claim.
    retryAlarmScheduled = false;
    scheduleRetry();
    // The Pro/Ultra browser owns an independent, proof-gated Gemini placement
    // channel. A generic maintenance pass serially awaits archive, outbox and
    // close recovery before /status, and those steps can exceed the main
    // worker's bounded pre-Send placement window. Poll the SAME authenticated
    // bridge immediately on each MV3 alarm, independently of that slow chain.
    // On an MV3 cold wake the session proof has not yet been hydrated into
    // geminiMainGrant. Load first, but independently of the serialized archive
    // and outbox drains. Non-enrolled and staging browsers skip this extra
    // path. Bootstrap offers are consumed once and revival markers share their
    // durable browser lease, so concurrent wake/poll cannot open a second tab.
    void load().then(restoreMainGeminiGrant)
      .then(() => mainGeminiGrantPresent() ? collectWakePlacement() : undefined)
      .catch(() => undefined);
    // A prior unacknowledged command can stall its transport independently of
    // current input. Only in that case detach a maintenance pass from its ACK
    // sequence. In the ordinary empty-ACK case keep the original serialization
    // to avoid racing tab reconciliation and existing browser recovery.
    if (commandAckOutbox.length > 0) void maintain(true).catch(() => undefined);
    // Independent of the command passes below: a failure in either never holds up the other.
    void drainWorkerArchive().catch(() => undefined);
    void drainCommandAcks()
      .then(() => drain())
      .then(() => drainCloses())
      .then(() => maintain())
      .catch(() => undefined);
  });
}

// A Google sign-in the CoS browser handed to this browser runs through ChatGPT's auth pages and
// lands back on chatgpt.com. When a tab finishes that way and the app still has its transfer
// offer, the popup opens on the transfer button, so the person does not have to find the
// extension. Opening it transfers nothing: only the button does. Tabs in flight survive worker
// suspension in session storage, because 2FA easily outlasts an idle worker.
const SIGN_IN_FLOWS = 'cosSignInFlowTabs';
const SIGN_IN_FLOW_MS = 15 * 60_000;
/** Tabs whose watched login finished while the app waited: the only tabs a transfer may close. */
const SIGN_IN_FINISHED = 'cosSignInFinishedTabs';
/** Long enough to see the popup's receipt before its tab, and with it the popup, goes. */
const SIGN_IN_CLOSE_DELAY_MS = 1500;
/** One read-modify-write of the flows at a time: a URL change and its completion arrive together. */
let signInFlowQueue = Promise.resolve();

function signInStage(url) {
  try {
    const { protocol, hostname, pathname } = new URL(url);
    if (protocol !== 'https:') return null;
    if (hostname === 'auth.openai.com' || hostname === 'accounts.google.com') return 'auth';
    if (hostname === 'chatgpt.com') return /^\/(?:api\/)?auth\//.test(pathname) ? 'auth' : 'done';
  } catch { /* Not a URL this flow passes through. */ }
  return null;
}

/**
 * Whether ChatGPT in this tab has an account signed in, asked of ChatGPT itself with that tab's
 * own cookies. Landing on chatgpt.com proves nothing: a logout also ends there. null: unknown.
 *
 * One page load asks this from several places (the login watcher, Setup's presence report,
 * maintenance), and a sign-in passes through several loads in a row. They share one answer for
 * that load, for a few seconds at most; the popup passes fresh, because a person is looking.
 */
const SESSION_ANSWER_MS = 5000;
const SESSION_POSITIVE_MS = 120_000;
const sessionAnswers = new Map();
function chatGptSignedIn(tabId, { fresh = false, background = false } = {}) {
  const now = Date.now();
  const held = sessionAnswers.get(tabId);
  if (!fresh && held) {
    const ttl = held.value === true ? SESSION_POSITIVE_MS : SESSION_ANSWER_MS;
    if (now - held.at < ttl) return held.answer;
    if (background && held.settled && typeof held.value === 'boolean') {
      if (!held.refreshing) {
        held.refreshing = true;
        const refresh = askChatGptSignedIn(tabId);
        const next = { at: now, answer: refresh, settled: false, value: null, refreshing: false };
        refresh.then(result => {
          if (sessionAnswers.get(tabId) !== held) return;
          if (typeof result === 'boolean') {
            next.at = Date.now();
            next.settled = true;
            next.value = result;
            sessionAnswers.set(tabId, next);
          } else {
            // Unknown/null after expiry must evict the stale cached answer so logout or auth faults cannot stick at true.
            sessionAnswers.delete(tabId);
          }
        }, () => {
          if (sessionAnswers.get(tabId) === held) sessionAnswers.delete(tabId);
        });
      }
      return held.answer;
    }
  }
  const answer = askChatGptSignedIn(tabId);
  const entry = { at: now, answer, settled: false, value: null, refreshing: false };
  sessionAnswers.set(tabId, entry);
  // Unknown is not an answer to share: the next caller asks again.
  answer.then(result => {
    if (sessionAnswers.get(tabId) !== entry) return;
    if (result === null) { sessionAnswers.delete(tabId); return; }
    entry.settled = true;
    entry.value = result;
    entry.at = Date.now();
  }, () => { if (sessionAnswers.get(tabId) === entry) sessionAnswers.delete(tabId); });
  return answer;
}

if (chrome.tabs?.onUpdated && typeof chrome.tabs.onUpdated.addListener === 'function') {
  // A navigation is a new page: whatever the last one said no longer holds.
  chrome.tabs.onUpdated.addListener((id, changeInfo) => {
    if (changeInfo.url || changeInfo.status === 'loading') sessionAnswers.delete(id);
  });
}
if (chrome.tabs?.onRemoved && typeof chrome.tabs.onRemoved.addListener === 'function') {
  chrome.tabs.onRemoved.addListener(id => sessionAnswers.delete(id));
}

async function askChatGptSignedIn(tabId) {
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: async () => {
    try {
      const response = await fetch('/api/auth/session', { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (!response.ok) return null;
      const session = await response.json();
      return Boolean(session && typeof session === 'object' && (session.accessToken || session.user));
    } catch { return null; }
  } });
  return typeof frame?.result === 'boolean' ? frame.result : null;
}

/**
 * The tabs a transfer may read from, best first: a login tab the watcher saw finish, then the
 * active tab of the last focused window. The CoS browser opens its login in a window of its own
 * that need not have focus, so the active tab alone can be some other page.
 */
async function signInTabs() {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  const ids = Object.entries(finished).filter(([, at]) => Date.now() - at < SIGN_IN_FLOW_MS).map(([id]) => Number(id));
  const tabs = (await Promise.all(ids.map(id => chrome.tabs.get(id).catch(() => null)))).filter(Boolean);
  const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active.length === 1 && !tabs.some(tab => tab.id === active[0].id)) tabs.push(active[0]);
  return tabs.filter(tab => Number.isInteger(tab.id) && !tab.incognito && !tab.pendingUrl &&
    /^https:\/\/chatgpt\.com\//.test(tab.url || ''));
}

async function signInFinished(tab) {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  await chrome.storage.session.set({ [SIGN_IN_FINISHED]: { ...finished, [String(tab.id)]: Date.now() } });
  try { await chrome.action.openPopup({ windowId: tab.windowId }); }
  catch {
    // Browsers before Chrome 127 cannot open it: mark the button on this tab instead.
    await chrome.action.setBadgeBackgroundColor({ color: '#1fbf75', tabId: tab.id }).catch(() => undefined);
    await chrome.action.setBadgeText({ text: '1', tabId: tab.id }).catch(() => undefined);
  }
}

/**
 * After a transfer, the login tab this worker watched has done its job: it was opened in a window
 * of its own by the CoS browser, so closing it closes that window. A tab the person signed in
 * from by hand was never recorded and stays open.
 */
async function closeSignInTab(tabId) {
  const finished = (await chrome.storage.session.get(SIGN_IN_FINISHED))[SIGN_IN_FINISHED] || {};
  const at = finished[String(tabId)];
  if (!at) return;
  delete finished[String(tabId)];
  await chrome.storage.session.set({ [SIGN_IN_FINISHED]: finished });
  if (Date.now() - at > SIGN_IN_FLOW_MS) return;
  await new Promise(resolve => setTimeout(resolve, SIGN_IN_CLOSE_DELAY_MS));
  await chrome.tabs.remove(tabId);
}

if (!globalThis.__cosBrowserWorker) {
  chrome.tabs.onUpdated.addListener((id, changeInfo, tab) => {
    const url = changeInfo.url || (changeInfo.status === 'complete' ? tab?.url : null);
    if (!url || tab?.incognito) return;
    const stage = signInStage(url);
    signInFlowQueue = signInFlowQueue.then(async () => {
      const flows = (await chrome.storage.session.get(SIGN_IN_FLOWS))[SIGN_IN_FLOWS] || {};
      const key = String(id);
      const flow = flows[key];
      const save = () => chrome.storage.session.set({ [SIGN_IN_FLOWS]: flows });
      if (stage === 'auth') {
        if (!flow) { flows[key] = { at: Date.now(), retried: false }; await save(); }
        return;
      }
      if (!flow || (stage === 'done' && changeInfo.status !== 'complete')) return;
      const drop = () => { delete flows[key]; return save(); };
      if (stage !== 'done' || Date.now() - flow.at >= SIGN_IN_FLOW_MS) return drop();
      const reply = await call('/cos-browser/sign-in');
      if (!reply.ok || !reply.data?.offer) return drop();
      const signedIn = await chatGptSignedIn(id).catch(() => null);
      if (signedIn === true) {
        await drop();
        void signInFinished(tab).catch(() => undefined);
      } else if (signedIn === false && !flow.retried) {
        // A stale session sends auth/login through auth/logout to ChatGPT's signed-out home.
        // The CoS browser asked for the login form, so go back to it, once.
        flows[key] = { ...flow, retried: true };
        await save();
        await chrome.tabs.update(id, { url: 'https://chatgpt.com/auth/login' });
      }
      // Otherwise keep watching: signing in from here passes through auth again.
    }).catch(() => undefined);
  });
}

// `chrome://extensions` Reload does not provide a dependable install/update event across
// development/reload paths. The service worker itself *must* start, though. Ping first, so
// ordinary worker wake-ups are one cheap message per ChatGPT tab and inject nothing; only a
// dead or stale recorder pays the scripting cost.
void restoreOpenChatgptTabs().then(() => recoverDeferredRevivals()).catch(() => undefined);
/**
 * Tells the app this browser has the extension, and whether ChatGPT is signed in here, without
 * asking for work. Setup waits for exactly this, and a browser that was just set up has no chat
 * for the bridge to hear about. The CoS browser's own copy never reports: it is not the person's
 * browser. Only a yes/no about the session leaves the page, never the session itself.
 */
let presenceFlight = null;
function reportPresence() {
  if (globalThis.__cosBrowserWorker) return Promise.resolve();
  presenceFlight ??= (async () => {
    let tabs = [];
    try { tabs = await chrome.tabs.query({ url: CHATGPT_TAB_URLS }); } catch { /* Report presence without a login answer. */ }
    const tab = tabs.find(candidate => !candidate.incognito && !candidate.discarded && candidate.status === 'complete' &&
      typeof candidate.id === 'number' && signInStage(candidate.url || '') === 'done');
    const signedIn = tab ? await chatGptSignedIn(tab.id).catch(() => null) : null;
    await call('/browser/presence', { method: 'POST', body: JSON.stringify({ chatGptSignedIn: signedIn }) });
  })().catch(() => undefined).finally(() => { presenceFlight = null; });
  return presenceFlight;
}

if (!globalThis.__cosBrowserWorker) {
  chrome.tabs.onUpdated.addListener((_id, changeInfo, tab) => {
    if (changeInfo.status === 'complete' && signInStage(tab?.url || '') === 'done') void reportPresence();
    if (changeInfo.status === 'complete' && tab && !tab.incognito && isGeminiUrl(tab.url || '')) {
      void load()
        .then(() => mainGeminiGrantPresent() ? undefined : restoreMainGeminiGrant())
        .then(() => mainGeminiGrantPresent() && (!Number.isInteger(geminiOwnedWindowId) || !geminiOwnedTabIds.includes(_id))
          ? collectWakePlacement() : undefined)
        .catch(() => undefined);
    }
  });
}
// A tab moved into or out of the app's tab group is told at once: Chrome pauses a collapsed
// group's tabs within seconds, long before the next maintenance pass (#128).
chrome.tabs.onUpdated.addListener((_id, changeInfo, tab) => {
  if (changeInfo.groupId === undefined || !tab || !isChatGptUrl(tab.pendingUrl || tab.url || '')) return;
  void load().then(() => syncKeepAwake([tab], false)).catch(() => undefined);
});

void load()
  .then(() => {
    // A previously paired Pro browser can have no ChatGPT tabs. Its presence
    // report is independent, and a slow or interrupted one must not postpone
    // the only MV3 alarm capable of collecting the next Gemini placement.
    scheduleRetry();
    // runtime.reload() need not deliver an install/update event. Reuse the
    // existing bounded repair owner on a paired cold wake, before an input can
    // wait an entire maintenance interval for its invalidated recorder.
    if (token && !disconnected) {
      void chrome.tabs.query({ url: CHAT_TAB_URLS })
        .then(tabs => restoreSilentRecorders(tabs, connectionEpoch))
        .catch(() => undefined);
    }
    // The dedicated Pro browser has already been explicitly enrolled. Rejoin
    // that exact local bridge on a cold wake instead of waiting for /status;
    // the server's authenticated socket wakes an already queued command.
    if (mainGeminiGrantPresent()) {
      try { connectWakeSocket(); } catch { /* The alarm retries, without changing enrollment. */ }
    }
    return ensurePaired().then(() => {
      void restoreMainGeminiGrant()
        .then(() => mainGeminiGrantPresent() ? collectWakePlacement() : undefined)
        .catch(() => undefined);
    });
  })
  .catch(() => undefined)
  .then(() => reportPresence());
