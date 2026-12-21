import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { JSDOM } from 'jsdom';
const domSource = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
export const contentSource = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const CONVERSATION = '4f8a9b2c1d3e5f60';
let page: JSDOM;
export const closeGeminiContentPage = () => page?.window.close();

export function startContentPage(pathname: string, markup: string, options: {
  runtimeTransport?: (message: any) => Promise<any>;
  opening?: boolean;
  toolRows?: any[];
  toolCatalog?: (message: any, callNumber: number) => any;
  deferFirstBridgeCall?: boolean;
  unavailableToolsFirst?: boolean;
  mcpReply?: (message: any) => any;
  settleWake?: (ms: number) => any;
  resultIntent?: (message: any) => any;
  resultAuthority?: (message: any) => any;
  contextDelivery?: (message: any) => any;
  signedOut?: boolean;
  hiddenWorker?: boolean;
  grantVisibility?: boolean;
  renderingReady?: boolean;
  keepHiddenAfterGrant?: boolean;
  visibilityError?: string;
  ackReplies?: any[];
  inputAckReply?: any;
  inputAckReplies?: any[];
  longText?: { file: any; bytes: Buffer; instruction: string };
  inputText?: string;
  revivalIntentReplies?: any[];
  workerIntentReplies?: any[];
  holdStatus?: boolean;
  geminiDomRules?: any;
  geminiChatMode?: 'chat' | 'task';
  geminiAccountTier?: 'pro' | 'ultra' | 'education';
  activityData?: Record<string, unknown>;
  activityFailure?: () => boolean;
  barrierReply?: (message: any) => any;
  historyDigest?: (algorithm: any, data: any) => Promise<ArrayBuffer>;
  stopRedeem?: (message: any) => any;
  stopAck?: (message: any) => any;
  command?: { id: string; type: 'worker' | 'revive' | 'resume'; provider: 'gemini'; model?: string | null;
    reasoningEffort?: string | null; text: string; agent?: string; conversationId?: string | null };
} = {}) {
  const account = options.signedOut
    ? '<nav><button type="button">Sign in</button></nav>'
    : '<nav><a aria-label="Google Account: Gemini staging fixture" href="#account"></a></nav>';
  page = new JSDOM(`<!doctype html><title>Gemini</title>${account}<main>${markup}</main>`, {
    url: `https://gemini.google.com${pathname}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const win = page.window as any;
  if (options.runtimeTransport || options.activityData || options.longText || options.stopRedeem) {
    Object.defineProperty(win.crypto, 'subtle', { value: options.historyDigest ? { digest: options.historyDigest } : webcrypto.subtle });
    win.TextEncoder = TextEncoder;
  }
  let nativeVisibility = options.hiddenWorker ? 'hidden' : 'visible';
  Object.defineProperty(win.document, 'visibilityState', { configurable: true, get: () => nativeVisibility });
  const sent: any[] = [];
  const bridgeCalls: any[] = [];
  let toolCatalogCalls = 0;
  let releaseFirstBridgeCall: (() => void) | null = null;
  let releaseStatus: (() => void) | null = null;
  let hook: any;
  let runtimeListener: any;
  Object.defineProperty(win.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{}]; } });
  win.postMessage = (data: unknown, targetOrigin: string) => queueMicrotask(() => {
    win.dispatchEvent(new win.MessageEvent('message', { data, source: win, origin: targetOrigin === '*' ? win.location.origin : targetOrigin }));
  });
  win.CLF_TEST_HOOK = (value: unknown) => { hook = value; };
  win.setInterval = () => 0;
  win.chrome = {
    runtime: {
      id: 'gemini-fixture',
      getManifest: () => ({ name: 'CoS Gemini Staging (isolated test)' }),
      onMessage: { addListener(listener: unknown) { runtimeListener = listener; }, removeListener() {} },
      sendMessage: async (message: any) => {
        sent.push(message);
        if (options.runtimeTransport) return options.runtimeTransport(message);
        if (message.type === 'ack' && options.ackReplies?.length) {
          return options.ackReplies.shift();
        }
        if (message.type === 'command_step' && message.step === 'gemini-revival-send-intent') {
          return options.revivalIntentReplies?.length ? options.revivalIntentReplies.shift() : { ok: true, authorized: true };
        }
        if (message.type === 'command_step' && message.step === 'gemini-worker-send-intent') {
          return options.workerIntentReplies?.length ? options.workerIntentReplies.shift() : { ok: true, authorized: true };
        }
        if (message.type === 'status') {
          if (options.holdStatus) return await new Promise(resolve => {
            releaseStatus = () => resolve({ connected: true, paired: true, pending: 0, ...(options.geminiDomRules !== undefined ? { geminiDomRules: options.geminiDomRules } : {}) });
          });
          return { connected: true, paired: true, pending: 0, ...(options.geminiDomRules !== undefined ? { geminiDomRules: options.geminiDomRules } : {}) };
        }
        if (message.type === 'defer_revival') return { ok: true, deferred: true };
        if (message.type === 'redeem' && options.command) return { ok: true, command: {
          ...options.command, expiresAt: Date.now() + 60_000
        } };
        if (message.type.startsWith('mcp_barrier_') && options.barrierReply) return options.barrierReply(message);
        if (message.type === 'activity' && options.activityFailure?.()) return { ok: false, status: 503, error: 'startup_pending' };
        if (message.type === 'activity') return { ok: true, data: { entries: [], stream: [], pendingTools: 0, ...options.activityData } };
        if (message.type === 'correlate') return { ok: true, data: { conversationId: CONVERSATION, confirmed: [] } };
        if (message.type === 'gemini_worker_visibility') {
          if (options.grantVisibility && !options.keepHiddenAfterGrant) nativeVisibility = 'visible';
          return options.grantVisibility ? { ok: true, active: true, ...(options.renderingReady ? { renderingReady: true } : {}) } :
            { ok: false, error: options.visibilityError ?? 'visibility_window_in_use' };
        }
        if (message.type === 'desktop_input' && message.requiresAuthorization) return { ok: true, data: { input: {
          id: message.id, owner: 'gemini-input-fixture', text: options.longText?.instruction ?? options.inputText ?? 'Summarize this page', model: null,
          sessionId: 'session-gemini-opening-0001', reasoningEffort: null, attachments: options.longText ? [options.longText.file] : [], images: [], lifetime: 'chat',
          provider: 'gemini',
          ...(options.geminiChatMode ? { geminiChatMode: options.geminiChatMode } : {}),
          ...(options.geminiAccountTier ? { geminiAccountTier: options.geminiAccountTier } : {}),
          ...(options.opening ? { opening: true } : {})
        } } };
        if (message.type === 'desktop_input' && message.attachmentId === options.longText?.file.id && options.longText)
          return { ok: true, data: { chunk: options.longText.bytes.subarray(message.offset, message.offset + 524288).toString('base64') } };
        if (message.type === 'desktop_input' && message.ack) return options.inputAckReplies?.shift() ?? options.inputAckReply ?? { ok: true, data: { ok: true, geminiPrime: true } };
        if (message.type === 'desktop_input' && message.authorize) return { ok: true, data: { ok: true } };
        if (message.type === 'compact' && (message.destinationAttempt || message.destinationDispatch)) {
          return { ok: true, data: { allowed: true, armed: true } };
        }
        if (message.type === 'mcp_bridge_tools') {
          toolCatalogCalls++;
          if (options.unavailableToolsFirst && toolCatalogCalls === 1) return { ok: false, error: 'mcp_unavailable' };
          if (options.toolCatalog) return options.toolCatalog(message, toolCatalogCalls);
          return { ok: true, status: 200, data: {
          surfaces: [{ surface: 'core', tools: options.toolRows || [] }],
          tools: (options.toolRows || []).map(tool => ({ surface: 'core', tool }))
          } };
        }
        if (message.type === 'gemini_mcp_result_intent')
          return options.resultIntent ? options.resultIntent(message) : { ok: true, authorized: true };
        if (message.type === 'gemini_result_authority_check')
          return options.resultAuthority ? options.resultAuthority(message) : { ok: true, authorized: true };
        if (message.type === 'gemini_context_delivery_check')
          return options.contextDelivery ? options.contextDelivery(message) : { ok: false, error: 'context_delivery_unconfigured' };
        if (message.type === 'mcp_bridge_call') {
          bridgeCalls.push(message);
          if (options.mcpReply) return options.mcpReply(message);
          if (options.deferFirstBridgeCall && bridgeCalls.length === 1) {
            return await new Promise(resolve => {
              releaseFirstBridgeCall = () => resolve({ ok: true, status: 200,
                data: { ok: true, content: [{ type: 'text', text: 'mock tool output' }] } });
            });
          }
          return { ok: true, status: 200, data: {
            ok: message.name !== 'read_file',
            ...(message.name === 'read_file' ? { isError: true } : {}),
            content: [{ type: 'text', text: message.name === 'read_file' ? 'read failed safely' : `result for ${message.name}` }]
          } };
        }
        if (message.type === 'settle_wake' && options.settleWake) {
          return await options.settleWake(message.ms);
        }
        if (message.type === 'stop_redeem' && options.stopRedeem) {
          return await options.stopRedeem(message);
        }
        if (message.type === 'stop_ack' && options.stopAck) {
          return await options.stopAck(message);
        }
        return { ok: true, pending: 0, durable: true };
      }
    },
    storage: { onChanged: { addListener() {}, removeListener() {} } }
  };
  win.eval(domSource);
  win.eval(contentSource);
  return {
    win,
    close: () => { win.__CLF_CONTENT_RECORDER__?.stop(); win.close(); },
    sent,
    bridgeCalls,
    releaseFirstBridgeCall: () => releaseFirstBridgeCall?.(),
    releaseStatus: () => releaseStatus?.(),
    hook: () => hook,
    events: () => sent.filter(message => message.type === 'events').flatMap(message => message.entries.map((entry: any) => entry.event)),
    runtime: (message: any) => new Promise<any>(resolve => {
      if (typeof runtimeListener !== 'function') return resolve(undefined);
      const asynchronous = runtimeListener(message, {}, resolve);
      if (asynchronous !== true) resolve(asynchronous);
    })
  };
}

