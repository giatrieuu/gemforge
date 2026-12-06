/**
 * Owns the lifecycle: local MCP server up, then tunnel(s) up, then connected.
 * Everything the UI shows about connection state comes from here.
 *
 * One local server publishes Core plus optional Desktop and Plugins connectors.
 * Optional tunnel failures stay on their own Settings cards and cannot fail Core.
 */

import { loadKeptPort, loadSurfaceTokens, rememberSurfaceTokens } from './mcp/persistent-paths.js';
import { connectorProof } from './connector-proof.js';
import type { ChatProvider } from '../shared/chat-provider.js';
import type { ConnectionState, ConnectionStatus, SurfaceStatus, TunnelSettings } from '../shared/types.js';
import { requiresApprovedFilesystemRoot } from '../shared/capabilities.js';
import { prewarmComputerHelper } from './computer/index.js';
import { effectiveCapabilities, getConfig } from './config.js';
import { logError, logInfo, logWarn } from './logger.js';
import { lastRequestAt, startMcpServer, tunnelProbeHeaders, type McpEndpoint } from './mcp/server.js';
import { publishBridgeMcpEndpoint } from './mcp/bridge-endpoint.js';
import { lastToolCallAt } from './mcp/tools.js';
import { SURFACE_LIST, configuredConnectorName, liveConnectorName, surfaceIsUseful, desktopToolNames, type SurfaceId } from './mcp/surfaces.js';
import { getSecret } from './secrets.js';
import { setupApiKeySlot } from '../shared/setup-profile.js';
import { startTunnel, TunnelError, type TunnelHandle } from './tunnel/index.js';
import { tunnelRouteSettlingUntil } from './tunnel/route-settle.js';
import { desktopAutomationSupported } from './platform.js';
import { publishPluginSurface, unpublishPluginSurface, pluginRefreshPublications } from './plugin-refresh.js';
import { pluginManager } from './plugins/manager.js';

let endpoint: McpEndpoint | null = null;
/** Retain custody while draining so final shutdown can bound that same stop. */
let drainingEndpoint: McpEndpoint | null = null;
let pendingDisconnect: Promise<void> | null = null;
/** All callers join one teardown, including final shutdown overtaking a stalled connect. */
let pendingTeardown: Promise<void> | null = null;
/** The Core tunnel. Also the only tunnel on the cloudflared and manual paths. */
let tunnel: TunnelHandle | null = null;
/** Independent optional tunnel lifetimes on the OpenAI path. */
type OptionalSurface = 'desktop' | 'plugins';
const optionalTunnels = new Map<OptionalSurface, {
  handle: TunnelHandle | null;
  tunnelId: string;
  lossReporter: ConnectionLossReporter;
}>();
const optionalSurfaces: OptionalSurface[] = ['desktop', 'plugins'];
const optionalTunnelId = (settings: TunnelSettings, id: OptionalSurface): string =>
  (id === 'desktop' ? settings.desktopTunnelId : settings.pluginsTunnelId) ?? '';
/**
 * Says so when two connectors are configured on one Secure Tunnel ID.
 *
 * OpenAI's tunnel dispatches round-robin between every client registered on an ID, so two
 * surfaces sharing one means every other call reaches the wrong connector — which answers
 * `UNKNOWN_TOOL: This tool name is not in the current Plugins catalog` about a tool that exists
 * and is published, on the surface next door.
 *
 * Measured and reported in #352: twenty consecutive Core `exec_command` calls with byte-identical
 * payloads, ten succeeded and ten failed, alternating exactly, with the app's own log alternating
 * `POST mcp/core` and `POST mcp/plugins` in step. Nothing about the failure names its cause —
 * restarting the app, refreshing the connectors and using fresh chats all left it in place — so
 * three people reached this the long way before anybody suspected the configuration.
 *
 * Only a warning: the IDs are the user's to choose, a tunnel they deliberately share is their
 * business, and refusing to connect over it would be worse than a 50% failure they can now read
 * the reason for. Ids are never logged.
 */
function warnOnSharedTunnelIds(settings: TunnelSettings): void {
  const named: Array<[SurfaceId, string]> = [
    ['core', settings.tunnelId ?? ''],
    ['desktop', settings.desktopTunnelId ?? ''],
    ['plugins', settings.pluginsTunnelId ?? '']
  ];
  const byId = new Map<string, SurfaceId[]>();
  for (const [surface, id] of named) {
    const trimmed = id.trim();
    if (!trimmed) continue;
    byId.set(trimmed, [...(byId.get(trimmed) ?? []), surface]);
  }
  for (const surfaces of byId.values()) {
    if (surfaces.length < 2) continue;
    logWarn(
      `connection: ${surfaces.join(' and ')} are configured on the same Secure Tunnel ID. ` +
        'OpenAI dispatches round-robin across every client on one ID, so roughly one call in ' +
        `${surfaces.length} will reach the wrong connector and come back as UNKNOWN_TOOL for a tool ` +
        'that exists. Give each connector its own tunnel ID.'
    );
  }
}

/** Core-affecting transport settings the current run actually started with. */
let activeCoreTransport: Pick<TunnelSettings, 'kind' | 'tunnelId' | 'binaryPath' | 'profileEpoch'> | null = null;
let status: ConnectionStatus = {
  state: 'disconnected',
  detail: '',
  publicUrl: null,
  localUrl: null,
  handshakeAt: null,
  lastRequestAt: null,
  lastToolCallAt: null,
  health: null,
  localMcpReady: false,
  surfaces: []
};

const listeners = new Set<(status: ConnectionStatus) => void>();
// Connect/disconnect can be triggered by the renderer, tray, auto-connect and app
// shutdown. Serialize those lifecycle transitions so a fast double click or a
// connect racing shutdown cannot stop resources another connect just created.
let lifecycleQueue: Promise<void> = Promise.resolve();
/** Invalidates late async reports from a tunnel that has already been replaced/stopped. */
let connectionGeneration = 0;
/**
 * Final app shutdown is a terminal lifecycle boundary, unlike an ordinary Disconnect.
 *
 * Merely enqueueing shutdown behind an in-flight connect let that connect finish publishing an
 * MCP endpoint/tunnel first. Cmd+Q can arrive while startMcpServer/startTunnel/Keychain awaits;
 * mark shutdown synchronously so each resumed await tears down what it just created instead of
 * briefly bringing a connector online while the app is already leaving.
 */
let shutdownRequested = false;

let notifyConnectionLoss: ((surface: SurfaceId) => boolean | void) | null = null;
const CONNECTION_LOSS_GRACE_MS = 30_000;
const connectionLossReporters = new Set<ConnectionLossReporter>();
let connectionLossNoticesSuspended = false;

interface ConnectionLossReporter {
  report(state: ConnectionState): void;
  suspend(): void;
  resume(): void;
  retire(): void;
}

/** The main process owns desktop presentation; connection reports stay independent of Electron. */
export function setConnectionLossNotifier(notifier: typeof notifyConnectionLoss): void {
  notifyConnectionLoss = notifier;
}

/** One delayed notice budget per tunnel lifetime, driven only by its generation-fenced reports. */
function connectionLossReporter(surface: SurfaceId): ConnectionLossReporter {
  let armed = false;
  let outage = false;
  let retired = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancelTimer = (): void => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };
  const schedule = (): void => {
    if (retired || connectionLossNoticesSuspended || !armed || !outage || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (retired || connectionLossNoticesSuspended || !armed || !outage) return;
      // Consume even if focused, unsupported or refused: never defer/repeat the same outage.
      armed = false;
      try { notifyConnectionLoss?.(surface); } catch { /* A notice cannot change tunnel health. */ }
    }, CONNECTION_LOSS_GRACE_MS);
  };

  const reporter: ConnectionLossReporter = {
    report: state => {
      if (retired) return;
      if (state === 'connected') {
        outage = false;
        cancelTimer();
        armed = true;
        return;
      }
      // Unknown health/retry reports do not prove recovery or erase an established outage.
      if (!armed || (state !== 'offline' && state !== 'auth-failed' && state !== 'tunnel-unavailable')) return;
      outage = true;
      schedule();
    },
    suspend: () => cancelTimer(),
    resume: () => schedule(),
    retire: () => {
      if (retired) return;
      retired = true;
      cancelTimer();
      connectionLossReporters.delete(reporter);
    }
  };
  connectionLossReporters.add(reporter);
  return reporter;
}

function retireConnectionLossReporters(): void {
  for (const reporter of [...connectionLossReporters]) reporter.retire();
}

/** Sleep never counts toward an outage grace period. Electron calls this on powerMonitor suspend. */
export function suspendConnectionLossNotices(): void {
  connectionLossNoticesSuspended = true;
  for (const reporter of connectionLossReporters) reporter.suspend();
}

/** An outage that survived sleep gets a fresh full grace window after resume. */
export function resumeConnectionLossNotices(): void {
  connectionLossNoticesSuspended = false;
  for (const reporter of connectionLossReporters) reporter.resume();
}

function enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
  const run = lifecycleQueue.then(operation, operation);
  lifecycleQueue = run.catch(() => {});
  return run;
}

export function getStatus(): ConnectionStatus {
  // Read live rather than trusting the last stored copy: both clocks are set by
  // incoming requests, which do not go past setStatus, so a stored value would lag
  // behind reality by up to one tunnel report. The surface cards are rebuilt for the
  // same reason — what each connector would advertise follows the permission
  // checkboxes, which change without any connection event to recompute them.
  return {
    ...status,
    localMcpReady: endpoint !== null,
    lastRequestAt: lastRequestAt(),
    lastToolCallAt: lastToolCallAt(),
    routeSettlingUntil: tunnelRouteSettlingUntil(),
    surfaces: describeSurfaces()
  };
}

export function onStatusChange(listener: (status: ConnectionStatus) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setStatus(next: Partial<ConnectionStatus>): void {
  status = { ...status, ...next, localMcpReady: endpoint !== null };
  for (const listener of listeners) listener(status);
}

/**
 * The setup-facing description of every connector, whether or not it is running.
 *
 * Built even while disconnected, because this is what the setup screen reads: the user
 * needs the exact name and description to paste into ChatGPT *before* anything is live,
 * and asking them to invent either is how a connector ends up named "my pc" — a name the
 * model cannot address and a description it cannot route on.
 */
function describeSurfaces(): SurfaceStatus[] {
  const config = getConfig();
  const caps = effectiveCapabilities(config);
  // A remembered surface report belongs to the currently running local endpoint. Once that
  // endpoint is gone, carrying its state/public URL forward makes a completed disconnect
  // internally contradictory: the headline says disconnected while a connector card can
  // still say live and expose the dead tunnel URL. Preserve reports only while there is an
  // endpoint for them to describe; a fresh connect will populate its own generation again.
  const running = endpoint !== null;
  return SURFACE_LIST.map((surface) => {
    const available = surfaceIsUseful(surface.id, caps);
    const previous = status.surfaces.find((entry) => entry.id === surface.id);
    return {
      id: surface.id,
      connectorName: configuredConnectorName(surface.id),
      chatgptName: liveConnectorName(surface.id) !== configuredConnectorName(surface.id) ? liveConnectorName(surface.id) : null,
      description: surface.description,
      cardSummary: surface.cardSummary,
      optional: !surface.required,
      available,
      localUrl: endpoint?.urls[surface.id] ?? null,
      publicUrl: running ? (previous?.publicUrl ?? null) : null,
      tools: toolsFor(surface.id),
      state: available && running ? (previous?.state ?? 'off') : 'off',
      detail: available ? (running ? (previous?.detail ?? '') : '') : desktopUnavailableDetail(surface.id),
      // Per connector, because a Core call proves nothing about whether the user ever
      // created the Desktop connector in ChatGPT. Publication is our side of the wire;
      // these two are the only evidence of the other side.
      lastRequestAt: lastRequestAt(surface.id),
      lastToolCallAt: lastToolCallAt(surface.id),
      // The same evidence from earlier runs, on the tunnel this connector uses now: Setup's
      // proof that the plugin exists in ChatGPT before it calls again this session.
      proof: connectorProof(surface.id)
    };
  });
}

function desktopUnavailableDetail(id: SurfaceId): string {
  if (id === 'desktop' && !desktopAutomationSupported()) {
    return 'Enable screen or input access for browser control through the companion extension. Native desktop input requires Windows or supported macOS.';
  }
  return id === 'desktop'
    ? 'Turn on "See the screen", "Control mouse and keyboard" or a clipboard permission to use this connector.'
    : '';
}

/** The tools this surface would advertise right now, for the "what you get" list. */
function toolsFor(id: SurfaceId): string[] {
  if (id === 'plugins') return pluginManager.tools().map(tool => tool.name);
  const config = getConfig();
  const caps = effectiveCapabilities(config);
  if (id === 'desktop') {
    return desktopToolNames(caps);
  }
  const tools: string[] = [];
  if (caps.read || caps.browse || caps.metadata) tools.push('read');
  if (caps.read) tools.push('view_image');
  if (!caps.command && caps.search) tools.push('find');
  if (caps.create || caps.edit || caps.move || caps.deleteFile) tools.push('apply_patch');
  if (caps.command) tools.push('exec_command', 'write_stdin');
  if (config.sessions.record) tools.push('update_plan');
  if ((caps.command || (config.readOnly && config.capabilities.command)) && config.sessions.record) tools.push('ask_user_to_run', 'user_request_status');
  if (config.multiAgent.enabled) tools.push('agents');
  return tools;
}

function updateSurface(id: SurfaceId, next: Partial<SurfaceStatus>): void {
  const before = status.surfaces.find(entry => entry.id === id)?.state;
  setStatus({
    surfaces: status.surfaces.map((entry) => (entry.id === id ? { ...entry, ...next } : entry))
  });
  if (next.state !== undefined && next.state !== before) refreshPluginPublication(id);
}

export function refreshPluginPublication(id: SurfaceId): void {
  // Installing no external plugins must not create browser maintenance work for existing users.
  // Once enrolled, an empty declaration still matters: it withdraws previously enabled tools.
  if (id === 'plugins' && !pluginManager.tools().length && !pluginRefreshPublications().some(row => row.surface === id)) return;
  const surface = describeSurfaces().find(entry => entry.id === id);
  if (!endpoint || surface?.state !== 'live' || !surface.available) { unpublishPluginSurface(id); return; }
  endpoint.publication?.(id, (name, version, instructions, tools) => publishPluginSurface(id, name, version, instructions, tools));
}

/** Projects a whole-connection tunnel report onto one connector card. */
function surfaceStateForConnection(state: ConnectionStatus['state']): SurfaceStatus['state'] {
  if (state === 'connected') return 'live';
  if (state === 'starting-server' || state === 'connecting-tunnel') return 'starting';
  return 'error';
}

/**
 * Settings whose change means the existing Core tunnel can no longer represent the config.
 *
 * `desktopTunnelId` is intentionally absent: that second OpenAI tunnel is hot-swappable.
 * Irrelevant fields are normalised out too, so editing a hidden OpenAI id while Cloudflare is
 * active does not bounce a perfectly good connection.
 */
function coreTransport(settings: TunnelSettings): Pick<TunnelSettings, 'kind' | 'tunnelId' | 'binaryPath' | 'profileEpoch'> {
  return {
    kind: settings.kind,
    profileEpoch: settings.kind === 'openai' ? settings.profileEpoch ?? 0 : 0,
    tunnelId: settings.kind === 'openai' ? settings.tunnelId : '',
    binaryPath: settings.kind === 'manual' ? '' : settings.binaryPath
  };
}

function sameCoreTransport(
  left: Pick<TunnelSettings, 'kind' | 'tunnelId' | 'binaryPath' | 'profileEpoch'>,
  right: Pick<TunnelSettings, 'kind' | 'tunnelId' | 'binaryPath' | 'profileEpoch'>
): boolean {
  return left.profileEpoch === right.profileEpoch && left.kind === right.kind && left.tunnelId === right.tunnelId && left.binaryPath === right.binaryPath;
}

/**
 * Derives a second surface's public URL from the first one's.
 *
 * Only correct for a transport that publishes a whole origin — cloudflared and a manual
 * reverse proxy — where both surfaces are already reachable at their own paths on the URL
 * the user was given. It is deliberately not used for the OpenAI tunnel, where a tunnel id
 * maps to one local URL and the second surface genuinely needs its own tunnel.
 */
function siblingPublicUrl(publicUrl: string | null, localUrl: string | null): string | null {
  if (!publicUrl || !localUrl) return null;
  try {
    const target = new URL(publicUrl);
    target.pathname = new URL(localUrl).pathname;
    return target.toString();
  } catch {
    return null;
  }
}

function wantsGeminiHybridTunnel(config: ReturnType<typeof getConfig>): boolean {
  if (config.tunnel.kind === 'openai') {
    return Boolean(config.tunnel.tunnelId?.trim());
  }
  return Boolean(config.multiAgent?.enabled === true || config.tunnel.binaryPath?.trim());
}

async function attachRemoteTunnels(
  generation: number,
  config: ReturnType<typeof getConfig>,
  current: () => boolean,
  preserveLocalOnError: boolean
): Promise<boolean> {
  if (!endpoint || shutdownRequested || pendingDisconnect || generation !== connectionGeneration || !current()) {
    return false;
  }
  let starting = true;
  const startupCurrent = () => !starting || current();
  try {
    const coreConnectorLabel = configuredConnectorName('core');
    if (preserveLocalOnError) {
      setStatus({
        state: 'connecting-tunnel',
        detail: `Local MCP bridge ready. Connecting ${coreConnectorLabel}…`
      });
    }
    updateSurface('core', { state: 'starting', detail: `Connecting ${coreConnectorLabel}…` });

    const apiKey = await getSecret(setupApiKeySlot(config.tunnel.profileId));
    if (shutdownRequested || generation !== connectionGeneration || !current()) {
      await disconnectImpl();
      return false;
    }
    if (preserveLocalOnError && config.tunnel.kind === 'openai' && (!config.tunnel.tunnelId?.trim() || !apiKey?.trim())) {
      updateSurface('core', {
        state: 'off',
        detail: 'Not published remotely. Add a Secure Tunnel ID and API key in Settings to connect hybrid ChatGPT workers.'
      });
      setStatus({
        state: 'disconnected',
        detail: 'Local MCP bridge ready. Remote tunnel credentials are not configured yet.'
      });
      return false;
    }
    activeCoreTransport = coreTransport(config.tunnel);
    const reportLoss = connectionLossReporter('core');
    const startedTunnel = await startTunnel({
      localUrl: endpoint.url,
      settings: config.tunnel,
      apiKey,
      discoveryHeaders: tunnelProbeHeaders(),
      label: 'core',
      report: (report) => {
        if (generation !== connectionGeneration || !startupCurrent()) return;
        setStatus({
          state: report.state,
          detail: report.detail,
          offlineCause: report.state === 'offline' ? report.offlineCause ?? null : null,
          lastRequestAt: lastRequestAt(),
          ...(report.publicUrl === undefined ? {} : { publicUrl: report.publicUrl }),
          ...(report.handshakeAt === undefined ? {} : { handshakeAt: report.handshakeAt }),
          ...(report.health === undefined ? {} : { health: report.health })
        });
        updateSurface('core', {
          state: surfaceStateForConnection(report.state),
          detail: report.detail,
          ...(report.publicUrl === undefined ? {} : { publicUrl: report.publicUrl })
        });
        // On a whole-origin transport the Desktop surface is already published by this
        // same tunnel; it just needs its own path on the URL the user was handed.
        if (config.tunnel.kind !== 'openai' && report.publicUrl !== undefined) {
          for (const id of optionalSurfaces) {
            const optional = status.surfaces.find((entry) => entry.id === id);
            if (!optional?.available) continue;
            updateSurface(id, {
              publicUrl: siblingPublicUrl(report.publicUrl, optional.localUrl),
              state: surfaceStateForConnection(report.state),
              detail: report.detail
            });
          }
        }
        // A shared-origin transport has one tunnel/outage; optional cards are its projections.
        if (generation === connectionGeneration) reportLoss.report(report.state);
      }
    });
    if (shutdownRequested) {
      // Final shutdown can finish without waiting for startup. A late handle still
      // belongs to this attempt, and its transport must outlive the accepted drain.
      await disconnectImpl(30_000);
      await startedTunnel.stop().catch(() => {});
      return false;
    }
    tunnel = startedTunnel;
    if (generation !== connectionGeneration || !current()) {
      await disconnectImpl();
      return false;
    }

    warnOnSharedTunnelIds(config.tunnel);
    for (const id of optionalSurfaces) {
      if (!current()) { await disconnectImpl(); return false; }
      await startOptionalTunnel(id, generation, config.tunnel, apiKey, startupCurrent);
    }
    if (!current()) {
      await disconnectImpl();
      return false;
    }
    return true;
  } catch (err) {
    if (shutdownRequested || generation !== connectionGeneration || !current()) {
      await disconnectImpl();
      return false;
    }
    const message = err instanceof TunnelError ? err.message : (err as Error).message;
    if (preserveLocalOnError && endpoint) {
      activeCoreTransport = null;
      logWarn(`hybrid remote tunnel unavailable while local MCP remains active: ${message}`);
      updateSurface('core', { state: 'error', detail: message, publicUrl: null });
      setStatus({
        state: err instanceof TunnelError ? 'tunnel-unavailable' : 'disconnected',
        publicUrl: null,
        detail: `Local MCP bridge ready. ${configuredConnectorName('core')} tunnel unavailable: ${message}`
      });
      return false;
    }
    logError(`connect failed: ${message}`);
    await disconnectImpl();
    setStatus({
      state: err instanceof TunnelError ? 'tunnel-unavailable' : 'disconnected',
      detail: message
    });
    return false;
  } finally {
    // Once startup commits, ordinary health belongs to the connection generation. An
    // unrelated later config save must not disable that established report stream.
    starting = false;
  }
}

async function connectImpl(current: () => boolean = () => true, provider: ChatProvider = 'chatgpt'): Promise<void> {
  if (shutdownRequested || pendingDisconnect || !current()) return;
  // Offline counts as running: the tunnel is alive and retrying on its own.
  if (
    status.state === 'connected' ||
    status.state === 'offline' ||
    status.state === 'starting-server' ||
    status.state === 'connecting-tunnel'
  ) {
    return;
  }
  if (provider === 'gemini' && endpoint) {
    const liveConfig = getConfig();
    if (!tunnel && wantsGeminiHybridTunnel(liveConfig)) {
      await attachRemoteTunnels(connectionGeneration, liveConfig, current, true);
    }
    return;
  }
  await disconnectImpl();
  // disconnectImpl can itself await a live endpoint/tunnel. Final shutdown may be requested
  // while that stop is in progress; never mint a fresh generation afterwards and thereby undo
  // the synchronous invalidation performed by shutdownConnection().
  if (shutdownRequested || pendingDisconnect || !current()) return;
  const generation = ++connectionGeneration;

  const config = getConfig();
  // The endpoint generation belongs to the Setup profile selected when it was created. Keep
  // this immutable while live config remains dynamic for permissions/roots: a profile switch
  // commits config before the old endpoint has fully drained, so reading getConfig() inside a
  // late old-profile call would otherwise relabel that call as the new connection.
  const setupProfileId = config.tunnel.profileId ?? 'default';
  const caps = effectiveCapabilities(config);
  // A root is required by the capabilities that actually cross the filesystem boundary,
  // not by the mere presence or absence of Desktop. Otherwise enabling screen/clipboard
  // could accidentally waive the root needed by Core's file or command semantics.
  if (config.roots.length === 0 && requiresApprovedFilesystemRoot(config)) {
    setStatus({ state: 'disconnected', detail: 'Add a folder before connecting.' });
    return;
  }

  try {
    setStatus({ state: 'starting-server', detail: 'Starting the local server…', publicUrl: null });
    // Opt-in stable URLs for a tunnel of the user's own (#924): the stored tokens, else fresh ones.
    const keepUrls = getConfig().mcp?.persistentUrls === true;
    const kept = keepUrls ? await loadSurfaceTokens().catch(() => ({})) : {};
    const keptPort = keepUrls ? await loadKeptPort().catch(() => null) : null;
    const startedEndpoint = await startMcpServer(() => {
      const live = getConfig();
      return {
        setupProfileId,
        roots: live.roots,
        caps: effectiveCapabilities(live),
        readOnly: live.readOnly,
        privacyScreenshots: live.ui.privacyScreenshots
      };
    }, kept, keptPort ? { port: keptPort } : {});
    if (keepUrls && !(await rememberSurfaceTokens(startedEndpoint.urls))) {
      logWarn('connector URLs: secure storage is unavailable, so they change at the next start');
    }
    if (shutdownRequested) {
      await startedEndpoint.stop({ forceAfterMs: 30_000 }).catch(() => {});
      return;
    }
    if (!current()) {
      await startedEndpoint.stop();
      await disconnectImpl();
      return;
    }
    endpoint = startedEndpoint;
    publishBridgeMcpEndpoint(startedEndpoint.urls, startedEndpoint.publication ?? null);
    if (generation !== connectionGeneration) {
      await disconnectImpl();
      return;
    }
    setStatus({ localUrl: endpoint.url, keptPortMoved: keptPort && endpoint.port !== keptPort ? { from: keptPort, to: endpoint.port } : null,
      surfaces: describeSurfaces() });
    if (desktopAutomationSupported() && (caps.screen || caps.control)) void prewarmComputerHelper();
    if (provider === 'gemini' && !wantsGeminiHybridTunnel(config)) {
      updateSurface('core', { state: 'off', detail: 'Not published remotely. The local MCP bridge is available to the paired Gemini extension.' });
      setStatus({ state: 'disconnected', detail: 'Local MCP bridge ready. Remote tunnel and native ChatGPT connector are not required for Gemini.' });
      return;
    }
    await attachRemoteTunnels(generation, config, current, provider === 'gemini');
  } catch (err) {
    if (shutdownRequested || generation !== connectionGeneration || !current()) {
      await disconnectImpl();
      return;
    }
    const message = err instanceof TunnelError ? err.message : (err as Error).message;
    logError(`connect failed: ${message}`);
    await disconnectImpl();
    setStatus({
      state: err instanceof TunnelError ? 'tunnel-unavailable' : 'disconnected',
      detail: message
    });
  }
}

/**
 * Publishes one optional connector with its own report lifetime and failure state.
 */
async function startOptionalTunnel(
  id: OptionalSurface,
  generation: number,
  settings: TunnelSettings,
  apiKey: string | null,
  current: () => boolean = () => true
): Promise<void> {
  if (shutdownRequested || pendingDisconnect || generation !== connectionGeneration || !current()) return;
  if (settings.kind !== 'openai') return;
  const surface = status.surfaces.find((entry) => entry.id === id);
  if (!surface?.available || !endpoint) return;
  const tunnelId = optionalTunnelId(settings, id);
  if (!tunnelId) {
    updateSurface(id, {
      state: 'off',
      detail: 'Not published yet. Create a separate Secure Tunnel for it and paste its tunnel id in Settings.'
    });
    return;
  }

  updateSurface(id, { state: 'starting', detail: 'Connecting…' });
  const lossReporter = connectionLossReporter(id);
  const lifetime = { handle: null as TunnelHandle | null, tunnelId, lossReporter };
  optionalTunnels.set(id, lifetime);
  try {
    const started = await startTunnel({
      localUrl: endpoint.urls[id],
      settings: { ...settings, tunnelId },
      apiKey,
      discoveryHeaders: tunnelProbeHeaders(),
      label: id,
      report: (report) => {
        if (generation !== connectionGeneration || optionalTunnels.get(id) !== lifetime || !current()) return;
        updateSurface(id, {
          state: surfaceStateForConnection(report.state),
          detail: report.detail,
          ...(report.publicUrl === undefined ? {} : { publicUrl: report.publicUrl })
        });
        if (generation === connectionGeneration && optionalTunnels.get(id) === lifetime) lossReporter.report(report.state);
      }
    });
    if (shutdownRequested) {
      await disconnectImpl(30_000);
      await started.stop().catch(() => {});
      return;
    }
    // The serialized teardown owns retirement, including when Disconnect arrived
    // during startup. Keep the transport until its accepted responses drain.
    lifetime.handle = started;
  } catch (err) {
    if (optionalTunnels.get(id) === lifetime) optionalTunnels.delete(id);
    lossReporter.retire();
    if (shutdownRequested || generation !== connectionGeneration || !current()) {
      return;
    }
    const message = err instanceof TunnelError ? err.message : (err as Error).message;
    logWarn(`${id} connector not published: ${message}`);
    updateSurface(id, { state: 'error', detail: message });
  }
}

/** Retires report authority before stopping the optional tunnel. */
async function stopOptionalTunnel(id: OptionalSurface, detail: string): Promise<void> {
  const current = optionalTunnels.get(id);
  if (!current) return;
  optionalTunnels.delete(id);
  current.lossReporter.retire();
  await current.handle?.stop().catch(() => {});
  logInfo(`${id} connector unpublished`);
  updateSurface(id, { state: 'off', detail, publicUrl: null });
}

/**
 * Re-applies connector settings to a connection that is already up.
 *
 * Desktop-only settings are applied without disturbing Core. A setting that actually changes
 * Core's transport is different: leaving the old tunnel running made saved config, setup cards
 * and the transport doing the work disagree, and could even start a new-method Desktop tunnel
 * beside an old-method Core tunnel. Those deliberate connection-setting changes reconnect the
 * serialized lifecycle here; unrelated settings saves do not.
 */
async function applySettingsImpl(): Promise<void> {
  if (shutdownRequested || pendingDisconnect) return;
  const config = getConfig();
  if (!endpoint) {
    // Gemini's DOM bridge needs the authenticated local listener, not a public tunnel or a
    // native ChatGPT connector. Explicit provider selection is enough to start that listener.
    if (config.ui.newChatProvider === 'gemini') await connectImpl(() => true, 'gemini');
    return;
  }
  const caps = effectiveCapabilities(config);
  if (desktopAutomationSupported() && (caps.screen || caps.control)) void prewarmComputerHelper();
  if (!tunnel && !activeCoreTransport) {
    setStatus({ surfaces: describeSurfaces() });
    if (config.ui.newChatProvider === 'gemini' && wantsGeminiHybridTunnel(config)) {
      await attachRemoteTunnels(connectionGeneration, config, () => true, true);
    }
    return;
  }
  const desiredCoreTransport = coreTransport(config.tunnel);
  if (activeCoreTransport && !sameCoreTransport(activeCoreTransport, desiredCoreTransport)) {
    logInfo('core connection settings changed; reconnecting');
    await disconnectImpl();
    await connectImpl();
    return;
  }
  // Rebuild the cards first: permissions may have changed which tools each surface would
  // advertise, and on a whole-origin transport that is all there is to do.
  setStatus({ surfaces: describeSurfaces() });

  if (config.tunnel.kind !== 'openai') {
    for (const id of optionalSurfaces) {
      if (!surfaceIsUseful(id, caps)) continue;
      const surface = status.surfaces.find((entry) => entry.id === id);
      updateSurface(id, {
        publicUrl: siblingPublicUrl(status.publicUrl, surface?.localUrl ?? null),
        state: surfaceStateForConnection(status.state),
        detail: status.detail
      });
    }
    return;
  }

  for (const id of optionalSurfaces) {
    if (!surfaceIsUseful(id, caps)) {
      await stopOptionalTunnel(id, 'Turn a desktop permission back on to publish this connector.');
      continue;
    }
    if (optionalTunnels.get(id)?.tunnelId === optionalTunnelId(config.tunnel, id)) continue;
    await stopOptionalTunnel(id, 'Reconnecting with the new tunnel…');
    await startOptionalTunnel(id, connectionGeneration, config.tunnel, await getSecret(setupApiKeySlot(config.tunnel.profileId)));
  }
}

/** Applies a settings change to a live connection. Safe to call while disconnected. */
export function applySettings(): Promise<void> {
  return enqueueLifecycle(async () => { await applySettingsImpl(); for (const surface of SURFACE_LIST) refreshPluginPublication(surface.id); });
}

function disconnectImpl(endpointForceAfterMs?: number): Promise<void> {
  return pendingTeardown ??= disconnectResources(endpointForceAfterMs).finally(() => { pendingTeardown = null; });
}

async function disconnectResources(endpointForceAfterMs?: number): Promise<void> {
  for (const surface of SURFACE_LIST) unpublishPluginSurface(surface.id);
  // Invalidate callbacks first; stopping a child can itself cause exit/health events.
  retireConnectionLossReporters();
  connectionGeneration += 1;
  if (status.state !== 'disconnected') {
    setStatus({ state: 'disconnecting', detail: 'Disconnecting; waiting for accepted requests to finish…' });
  }
  // Stop local admission first and let accepted MCP calls finish recording before any
  // command process or durable writer is retired by the app-wide shutdown sequence.
  // The public tunnel may briefly see the now-closed loopback endpoint, which is preferable
  // to accepting a mutation after shutdown has already begun.
  if (endpoint) {
    const stopping = endpoint;
    endpoint = null;
    publishBridgeMcpEndpoint(null);
    drainingEndpoint = stopping;
    try {
      const forceAfterMs = endpointForceAfterMs ?? (shutdownRequested ? 30_000 : undefined);
      if (forceAfterMs === undefined) await stopping.stop().catch(() => {});
      else await stopping.stop({ forceAfterMs }).catch(() => {});
    } finally {
      drainingEndpoint = null;
    }
  }
  for (const { handle } of optionalTunnels.values()) await handle?.stop().catch(() => {});
  optionalTunnels.clear();
  if (tunnel) {
    await tunnel.stop().catch(() => {});
    tunnel = null;
  }
  activeCoreTransport = null;
  if (status.state !== 'disconnected') logInfo('disconnected');
  setStatus({
    state: 'disconnected',
    detail: '',
    publicUrl: null,
    localUrl: null,
    keptPortMoved: null,
    handshakeAt: null,
    health: null,
    surfaces: describeSurfaces()
  });
}

/** Keeps the running connector URLs from now on (the option was just turned on); false if it could not. */
export async function rememberRunningSurfaceTokens(): Promise<boolean> {
  return endpoint ? rememberSurfaceTokens(endpoint.urls) : true;
}

export function connect(current?: (() => boolean) | ChatProvider, providerArg?: ChatProvider): Promise<void> {
  if (shutdownRequested) return Promise.resolve();
  const currentFn = typeof current === 'function' ? current : () => true;
  const targetProvider = typeof current === 'string' ? current : (providerArg ?? 'chatgpt');
  return enqueueLifecycle(() => connectImpl(currentFn, targetProvider));
}

/**
 * Ensures the remote `GemForge Core` tunnel is published for hybrid ChatGPT workers without
 * restarting or interrupting an already-running local MCP endpoint serving Gemini Prime.
 */
export async function ensureRemoteTunnelConnected(current: () => boolean = () => true): Promise<boolean> {
  if (shutdownRequested) return false;
  let connected = false;
  await enqueueLifecycle(async () => {
    if (shutdownRequested || pendingDisconnect || !current()) return;
    if (tunnel !== null || status.state === 'connected' || status.state === 'offline') {
      connected = true;
      return;
    }
    if (!endpoint) {
      await connectImpl(current, 'gemini');
      if (shutdownRequested || pendingDisconnect || !current()) return;
      if (tunnel !== null) {
        connected = true;
        return;
      }
    }
    if (!endpoint) return;
    connected = await attachRemoteTunnels(connectionGeneration, getConfig(), current, true);
  });
  return connected;
}

export function disconnect(): Promise<void> {
  if (pendingDisconnect) return pendingDisconnect;
  connectionGeneration += 1;
  retireConnectionLossReporters();
  logInfo('disconnect requested');
  setStatus({ state: 'disconnecting', detail: 'Disconnecting; waiting for accepted requests to finish…' });
  pendingDisconnect = enqueueLifecycle(disconnectImpl).finally(() => { pendingDisconnect = null; });
  return pendingDisconnect;
}

/**
 * Final app shutdown may bound the HTTP drain because the process itself is about to exit.
 * User disconnects and settings reconnects deliberately do not use this path: they keep
 * running afterward, so dropping a committed response there could make ChatGPT retry it.
 */
export function shutdownConnection(): Promise<void> {
  // Invalidate reports/publication immediately rather than after the lifecycle queue catches up.
  // Ordinary disconnect does not set this flag, so Settings can still disconnect/reconnect.
  shutdownRequested = true;
  connectionGeneration += 1;
  retireConnectionLossReporters();
  // Do not enqueue the force deadline behind the ordinary drain it must bound.
  void drainingEndpoint?.stop({ forceAfterMs: 30_000 }).catch(() => {});
  // Quit is terminal: it must not inherit an unfinished startup/keychain wait.
  // Join the whole teardown if it is already running, not just its HTTP drain.
  return disconnectImpl(30_000);
}

/** The running tunnel's own local health address, for the self-test. Null if none. */
export function tunnelHealthBase(): string | null {
  return tunnel?.healthBase?.() ?? null;
}

/** True while the local server is listening, regardless of tunnel state. */
export function isServerRunning(): boolean {
  return endpoint !== null;
}
