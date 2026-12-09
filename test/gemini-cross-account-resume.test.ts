import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';

const extensionApp = vi.hoisted(() => ({ isPackaged: false, getPath: vi.fn() }));
vi.mock('electron', () => ({
  app: extensionApp,
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'unknown'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  clipboard: {},
  shell: {}
}));

const browserWakeSpies = vi.hoisted(() => ({ wakes: 0 }));
vi.mock('../src/main/browser-wake.js', async original => {
  const real = await original<typeof import('../src/main/browser-wake.js')>();
  return {
    ...real,
    wakeBrowserWork: () => {
      browserWakeSpies.wakes += 1;
      real.wakeBrowserWork();
    }
  };
});

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } = await import('../src/main/durable.js');
const { getSecret, initSecretsPath, resetSecretsCacheForTests } = await import('../src/main/secrets.js');
const {
  createSession,
  findSessionByConversation,
  flushSessions,
  getSession,
  initSessionStore,
  observeSessionModel,
  readSessionPlan,
  rebindSession,
  resetSessionStoreForTests,
  updateSessionPlan,
  upsertMessageEvent
} = await import('../src/main/session/store.js');
const { addProject, assignSessionProject } = await import('../src/main/projects.js');
const { mainGeminiBrowserOwner } = await import('../src/main/gemini-main-browser-owner.js');
const {
  getGeminiModels,
  observeGeminiModels,
  requestGeminiModels,
  resetGeminiModelsForTests,
  restoreGeminiModels
} = await import('../src/main/gemini-models.js');
const {
  PRIME_ID,
  agentForOwnedConversation,
  bindConversation,
  finishAgent,
  primeConversation,
  resetAgentsForTests,
  spawn
} = await import('../src/main/agents.js');
const { enqueueInput, listInputs, resetInputForTests } = await import('../src/main/session/input.js');
const {
  continuationForSession,
  resetContinuationsForTests
} = await import('../src/main/session/continuation.js');
const { APP_VERSION, BRIDGE_PROTOCOL } = await import('../src/main/version.js');
const {
  DEFAULT_PORTS,
  bridgePort,
  cancelSessionCompaction,
  compactSession,
  queueWorkerRevival,
  resetBridgeForTests,
  resumeFromSavedSummary,
  sessionControlsFor,
  setBrowserOpener,
  startBridge,
  stopBridge,
  switchGeminiAndResume
} = await import('../src/main/bridge.js');
(DEFAULT_PORTS as unknown as number[]).splice(0, DEFAULT_PORTS.length, 0);

const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

interface Reply {
  status: number;
  body: any;
}

describe('Phase 2B / 4B / 5 Gemini cross-module wiring & cross-account local-history failover', () => {
  let dir: string;
  let base: string;
  let token: string;
  const savedStaging = process.env.COS_GEMINI_STAGING;

  function request(
    method: string,
    routePath: string,
    options: {
      body?: unknown;
      browser?: string;
      geminiProof?: string;
      host?: string;
      origin?: string | null;
      auth?: string | null;
    } = {}
  ): Promise<Reply> {
    const url = new URL(routePath, base);
    const payload = options.body === undefined ? null : JSON.stringify(options.body);
    const headers: Record<string, string> = {
      'x-extension-version': APP_VERSION,
      'x-extension-protocol': String(BRIDGE_PROTOCOL),
      'x-extension-host': options.host ?? 'browser'
    };
    if (options.browser) headers['x-extension-browser'] = options.browser;
    if (options.geminiProof) headers['x-extension-gemini-proof'] = options.geminiProof;
    if (options.origin !== null) headers['origin'] = options.origin ?? EXTENSION_ORIGIN;
    const auth = options.auth === undefined ? token : options.auth;
    if (auth) headers['authorization'] = `Bearer ${auth}`;
    if (payload !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }

    return new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: any = text;
            try {
              parsed = text ? JSON.parse(text) : null;
            } catch {
              // Keep raw text on parse error.
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        }
      );
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async function makeStagingProfile(slotId: string, tier: 'pro' | 'ultra'): Promise<string> {
    const directory = tier === 'ultra' ? 'gemini-ultra-chrome-profile' : 'gemini-staging-chrome-profile';
    const marker = tier === 'ultra' ? '.cos-gemini-ultra-profile.json' : '.cos-staging-profile.json';
    const owner = tier === 'ultra' ? 'cos-gemini-ultra-v1' : 'cos-gemini-smoke-v1';
    const profileDir = path.join(dir, slotId, directory);
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(
      path.join(profileDir, marker),
      JSON.stringify({ owner, profile: profileDir }),
      'utf8'
    );
    return profileDir;
  }

  async function enrollGeminiSlot(options: {
    slotId: string;
    tier: 'pro' | 'ultra';
    label: string;
    browserId: string;
    select?: boolean;
  }): Promise<string> {
    const profilePath = await makeStagingProfile(options.slotId, options.tier);
    const proof = mainGeminiBrowserOwner.enrollAfterNativeApproval({
      approved: true,
      profilePath,
      extensionOrigin: EXTENSION_ORIGIN,
      browserId: options.browserId,
      bridgePort: bridgePort()!,
      tier: options.tier,
      slotId: options.slotId,
      label: options.label
    });
    expect(proof).toBeTruthy();
    if (options.select) {
      expect(mainGeminiBrowserOwner.selectSlot(options.slotId)).toBe(true);
    }
    return proof!;
  }

  beforeEach(async () => {
    delete process.env.COS_GEMINI_STAGING;
    browserWakeSpies.wakes = 0;
    dir = await makeTempDir('gf-cross-account-');
    extensionApp.getPath.mockImplementation(() => dir);
    initConfigPath(dir);
    initDurableStore(dir);
    initSecretsPath(dir);
    initSessionStore(dir);
    resetSecretsCacheForTests();
    resetGeminiModelsForTests();
    resetContinuationsForTests();
    resetAgentsForTests();
    resetInputForTests();
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    await writeDurableNow('session-input', []);

    const cfg = defaultConfig();
    const allCaps = Object.fromEntries(Object.keys(cfg.capabilities).map(k => [k, true])) as typeof cfg.capabilities;
    await saveConfig({
      ...cfg,
      readOnly: false,
      roots: [{ name: 'work', path: dir }],
      capabilities: allCaps,
      multiAgent: { ...cfg.multiAgent, enabled: true }
    });

    setBrowserOpener(async () => undefined);
    const listeningPort = await startBridge();
    expect(listeningPort).toBeGreaterThan(0);
    base = `http://127.0.0.1:${listeningPort}`;
    const hello = await request('GET', '/hello', { auth: null });
    const paired = await request('POST', '/pair', {
      auth: null,
      body: { nonce: hello.body.pairNonce }
    });
    expect(paired.status).toBe(200);
    token = paired.body.token;
  });

  afterEach(async () => {
    await stopBridge();
    resetBridgeForTests();
    mainGeminiBrowserOwner.revoke();
    resetGeminiModelsForTests();
    resetContinuationsForTests();
    resetAgentsForTests();
    resetInputForTests();
    await flushSessions();
    await flushDurable();
    resetSessionStoreForTests();
    resetDurableForTests();
    resetSecretsCacheForTests();
    if (savedStaging === undefined) delete process.env.COS_GEMINI_STAGING;
    else process.env.COS_GEMINI_STAGING = savedStaging;
    await removeTempDir(dir);
  });

  it('authenticates all paired slots via authenticatedSlot, serves geminiDomRules + geminiModelCatalogRequest, and persists POST /gemini/models per slot', async () => {
    const ultraBrowser = 'ultrabrowserid000001';
    const proPrimaryBrowser = 'probrowserprimary001';
    const proBackupSlot = 'slot-probackup00001';
    const proBackupBrowser = 'probrowserbackup0001';

    const ultraProof = await enrollGeminiSlot({
      slotId: 'ultra',
      tier: 'ultra',
      label: 'Ultra Carbon',
      browserId: ultraBrowser,
      select: true
    });
    const proPrimaryProof = await enrollGeminiSlot({
      slotId: 'pro',
      tier: 'pro',
      label: 'Pro #1',
      browserId: proPrimaryBrowser,
      select: true
    });
    const proBackupProof = await enrollGeminiSlot({
      slotId: proBackupSlot,
      tier: 'pro',
      label: 'Pro #2 Backup',
      browserId: proBackupBrowser,
      select: false
    });

    // Even while Pro #1 is the active Pro slot, authenticatedSlot identifies Pro #2 Backup accurately.
    expect(
      mainGeminiBrowserOwner.authenticatedSlot({
        browserId: proBackupBrowser,
        extensionOrigin: EXTENSION_ORIGIN,
        host: 'browser',
        proof: proBackupProof,
        bridgePort: bridgePort()!
      })
    ).toEqual({ slotId: proBackupSlot, tier: 'pro', slotGeneration: 1 });
    expect(
      mainGeminiBrowserOwner.authenticatedSlot({
        browserId: ultraBrowser,
        extensionOrigin: EXTENSION_ORIGIN,
        host: 'browser',
        proof: ultraProof,
        bridgePort: bridgePort()!
      })
    ).toEqual({ slotId: 'ultra', tier: 'ultra', slotGeneration: 1 });

    // Slot-targeted discovery request is offered only to that slot's authenticated browser, while geminiDomRules are always included.
    const requested = requestGeminiModels(true, proBackupSlot);
    expect(requested.state).toBe('pending');
    const proPrimaryStatus = await request('GET', '/status', {
      browser: proPrimaryBrowser,
      geminiProof: proPrimaryProof
    });
    expect(proPrimaryStatus.body.geminiDomRules).toMatchObject({ version: 1 });
    expect(proPrimaryStatus.body.geminiModelCatalogRequest).toBeNull();

    const proBackupStatus = await request('GET', '/status', {
      browser: proBackupBrowser,
      geminiProof: proBackupProof
    });
    expect(proBackupStatus.body.geminiModelCatalogRequest).toMatchObject({
      slotId: proBackupSlot,
      allowOpen: true
    });
    const nonce = proBackupStatus.body.geminiModelCatalogRequest.nonce as string;

    // Unenrolled browsers are rejected with 403 on POST /gemini/models.
    const rejected = await request('POST', '/gemini/models', {
      browser: 'unpairedchatgptbrowser1',
      body: { nonce, ok: true, state: 'open', modes: [{ modeId: 'ox-1', label: '5 Oxygen', enabled: true }] }
    });
    expect(rejected).toMatchObject({ status: 403, body: { error: 'gemini_main_browser_not_enrolled' } });

    // Authenticated backup slot settles the discovery request and persists to state/gemini-models.json.
    const observed = await request('POST', '/gemini/models', {
      browser: proBackupBrowser,
      geminiProof: proBackupProof,
      body: {
        nonce,
        ok: true,
        state: 'open',
        modes: [
          { modeId: 'oxygen-pro-id', label: '5 Oxygen Mới', enabled: true },
          { modeId: 'hydrogen-pro-id', label: '4 Hydrogen', enabled: true }
        ]
      }
    });
    expect(observed).toEqual({ status: 200, body: { ok: true } });

    // Passive scan on Ultra slot records Ultra modes without retiring Pro #2's modes.
    const passiveUltra = await request('POST', '/gemini/models', {
      browser: ultraBrowser,
      geminiProof: ultraProof,
      body: {
        passive: true,
        ok: true,
        state: 'open',
        modes: [{ modeId: 'carbon-ultra-id', label: '4 Carbon', enabled: true }]
      }
    });
    expect(passiveUltra).toEqual({ status: 200, body: { ok: true } });

    await flushDurable();
    resetGeminiModelsForTests();
    await restoreGeminiModels();
    const restored = getGeminiModels();
    expect(restored.state).toBe('ready');
    expect(restored.models.find(m => m.id === 'pro-g5-oxygen')).toMatchObject({
      modeId: 'oxygen-pro-id',
      accountTier: 'pro',
      status: 'available'
    });
    expect(restored.models.find(m => m.id === 'carbon')?.status).toBe('available');
  });

  it('rejects an explicit High worker on the selected Pro slot when only another Pro slot supports High', async () => {
    const highSlot = 'slot-prohigh0000001';
    const lowSlot = 'slot-prolow00000002';
    await enrollGeminiSlot({ slotId: highSlot, tier: 'pro', label: 'High Pro', browserId: 'prohighbrowser00001', select: true });
    await enrollGeminiSlot({ slotId: lowSlot, tier: 'pro', label: 'Low Pro', browserId: 'prolowbrowser000002', select: false });
    expect(observeGeminiModels({ ok: true, state: 'open', modes: [
      { modeId: 'neon-high-slot', label: '4 Neon', enabled: true, efforts: ['high'] }
    ] }, { slotId: highSlot, accountTier: 'pro', passive: true })).toBe(true);
    expect(observeGeminiModels({ ok: true, state: 'open', modes: [
      { modeId: 'neon-low-slot', label: '4 Neon', enabled: true, efforts: ['low'] }
    ] }, { slotId: lowSlot, accountTier: 'pro', passive: true })).toBe(true);
    const conversationId = 'a1b2c3d4e5f60099';
    await createSession({ conversationId, provider: 'gemini' });
    const workers = [{ task: 'Inspect a fixture', provider: 'gemini' as const, model: 'neon', reasoning_effort: 'high' as const }];
    expect(mainGeminiBrowserOwner.selectSlot(lowSlot)).toBe(true);
    expect(mainGeminiBrowserOwner.canServeModel('neon', Date.now(), getGeminiModels(), 'high')).toBe(false);
    expect(() => spawn({ caller: { conversationId }, workers })).toThrow(/thinking|unavailable/i);
    expect(mainGeminiBrowserOwner.selectSlot(highSlot)).toBe(true);
    expect(mainGeminiBrowserOwner.canServeModel('neon', Date.now(), getGeminiModels(), 'high')).toBe(true);
    expect(spawn({ caller: { conversationId }, workers }).created[0]).toMatchObject({
      provider: 'gemini', model: 'neon', reasoningEffort: 'high'
    });
  });

  it('switches from a quota-exhausted Ultra session to a paired Pro backup account and resumes from local history preserving session, project, plan, and swarm', async () => {
    const ultraBrowser = 'ultrabrowserid000002';
    const proBackupSlot = 'slot-probackup00002';
    const proBackupBrowser = 'probrowserbackup0002';
    const chatgptBrowser = 'chatgptbrowserid0002';

    const ultraProof = await enrollGeminiSlot({
      slotId: 'ultra',
      tier: 'ultra',
      label: 'Ultra Account',
      browserId: ultraBrowser,
      select: true
    });
    const proBackupProof = await enrollGeminiSlot({
      slotId: proBackupSlot,
      tier: 'pro',
      label: 'Pro Backup #2',
      browserId: proBackupBrowser,
      select: false
    });

    // Discover 5 Oxygen on Pro Backup #2 so gemini-flagship resolves dynamically on that slot.
    observeGeminiModels(
      {
        ok: true,
        state: 'open',
        modes: [
          { modeId: 'oxygen-pro', label: '5 Oxygen', enabled: true },
          { modeId: 'hydrogen-pro', label: '4 Hydrogen', enabled: true }
        ]
      },
      { slotId: proBackupSlot, accountTier: 'pro', passive: true }
    );

    const projectDir = path.join(dir, 'app-project');
    await fs.mkdir(projectDir, { recursive: true });
    const project = await addProject(projectDir);

    const sourceConv = 'a1b2c3d4e5f60001';
    const session = await createSession({
      conversationId: sourceConv,
      title: 'Multi-account failover build',
      provider: 'gemini'
    });
    await assignSessionProject(session.id, project.id);
    await upsertMessageEvent(session.id, {
      kind: 'user_message',
      source: 'extension',
      time: 1_000,
      messageId: 'u-1',
      model: 'carbon',
      reasoningEffort: 'high',
      message: { text: 'Implement cross-account failover and verify every invariant.', chars: 58, truncated: false }
    });
    await upsertMessageEvent(session.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: 1_020,
      messageId: 'a-1',
      final: true,
      state: 'final',
      message: { text: 'Phase 2A local handoff synthesis is landed; wiring bridge failover next.', chars: 72, truncated: false }
    });
    await updateSessionPlan(
      session.id,
      sourceConv,
      {
        plan: [
          { step: 'Synthesize local handoff', status: 'completed' },
          { step: 'Switch account & resume', status: 'in_progress' }
        ]
      },
      10
    );

    // Spawn a subordinate worker under this Gemini Prime conversation;agents.spawn also resolves gemini-flagship -> pro-g5-oxygen when Pro is enrolled!
    mainGeminiBrowserOwner.selectSlot(proBackupSlot);
    const spawned = spawn({
      caller: { conversationId: sourceConv },
      workers: [{ label: 'Gemini Reviewer', task: 'Audit failover edge cases', provider: 'gemini', model: 'gemini-flagship', reasoning_effort: 'high' }]
    });
    expect(spawned.created[0]).toMatchObject({ provider: 'gemini', model: 'pro-g5-oxygen', reasoningEffort: 'high' });
    const workerConv = 'f0e1d2c3b4a50099';
    expect(bindConversation('worker-1', workerConv, spawned.runId)).toBe(true);

    // Report Ultra browser holding sourceConv and hit Gemini quota exhaustion via /events.
    await request('POST', '/status', {
      browser: ultraBrowser,
      geminiProof: ultraProof,
      body: { openConversations: [sourceConv] }
    });
    const quotaReply = await request('POST', '/events', {
      browser: ultraBrowser,
      geminiProof: ultraProof,
      body: {
        conversationId: sourceConv,
        provider: 'gemini',
        events: [
          {
            kind: 'chat_error',
            time: Date.now(),
            text: "You've reached your usage limit for Gemini Carbon.",
            reason: 'gemini_quota_exhausted',
            blocking: true,
            recoverable: false
          }
        ]
      }
    });
    expect(quotaReply.status).toBe(200);

    const beforeSwitch = await sessionControlsFor(session.id);
    expect(beforeSwitch.geminiQuotaExhausted).toBe(true);
    expect(beforeSwitch.geminiFailoverTargets).toEqual([
      { slotId: proBackupSlot, label: 'Pro Backup #2', tier: 'pro', active: true }
    ]);

    // Trigger 1-click Switch Account & Resume from Local History onto Pro Backup #2.
    const afterSwitch = await switchGeminiAndResume(session.id, proBackupSlot);
    expect(afterSwitch.job).toMatchObject({ stage: 'opening' });
    const savedActive = JSON.parse((await getSecret('geminiOwner:active')) ?? '{}');
    expect(savedActive).toMatchObject({ pro: proBackupSlot, selected: proBackupSlot });

    // Exhausted Ultra browser and ordinary ChatGPT browser MUST NOT receive the cross-account resume placement.
    const ultraPoll = await request('POST', '/placement/poll', {
      browser: ultraBrowser,
      geminiProof: ultraProof,
      body: { windowReady: true }
    });
    expect(ultraPoll.body.placement).toBeNull();
    const chatgptStatus = await request('GET', '/status', { browser: chatgptBrowser });
    expect(chatgptStatus.body.placement).toBeNull();

    // Only the authenticated Pro Backup #2 browser collects the cross-account resume placement!
    const backupPoll = await request('POST', '/placement/poll', {
      browser: proBackupBrowser,
      geminiProof: proBackupProof,
      body: { windowReady: true }
    });
    // First poll may hand worker-1 or resume depending on queue order; drain worker-1 if queued ahead.
    let resumePlacement = backupPoll.body.placement;
    if (resumePlacement?.id && !resumePlacement.resume) {
      const secondPoll = await request('POST', '/placement/poll', {
        browser: proBackupBrowser,
        geminiProof: proBackupProof,
        body: { windowReady: true }
      });
      resumePlacement = secondPoll.body.placement;
    }
    expect(resumePlacement).toMatchObject({
      provider: 'gemini',
      model: 'pro-g5-oxygen',
      reasoningEffort: 'high',
      active: true,
      homeConversationId: sourceConv,
      resume: true,
      targetSlotId: proBackupSlot
    });

    // Exhausted Ultra browser cannot redeem the cross-account resume command either.
    const foreignRedeem = await request('POST', '/commands/redeem', {
      browser: ultraBrowser,
      geminiProof: ultraProof,
      body: { id: resumePlacement.id, client: 'ultra-tab-client', provider: 'gemini',
        source: { tab: 18, documentId: 'ultra-foreign-doc', navigationEpoch: 0 } }
    });
    expect(foreignRedeem).toMatchObject({ status: 409, body: { error: 'gemini_main_browser_not_enrolled' } });

    // Pro Backup #2 browser redeems, receives the synthesized local-history brief, and commits chat B!
    const openingSource = { tab: 19, documentId: 'pro-backup-doc-1', navigationEpoch: 0 };
    const redeem = await request('POST', '/commands/redeem', {
      browser: proBackupBrowser,
      geminiProof: proBackupProof,
      body: { id: resumePlacement.id, client: 'pro-backup-client', provider: 'gemini', source: openingSource }
    });
    expect(redeem.status).toBe(200);
    expect(redeem.body.command).toMatchObject({
      id: resumePlacement.id,
      type: 'resume',
      provider: 'gemini',
      model: 'pro-g5-oxygen',
      reasoningEffort: 'high'
    });
    expect(redeem.body.command.text).toContain('GemForge local-history handoff (reason: quota_failover)');
    expect(redeem.body.command.text).toContain('Implement cross-account failover');
    expect(redeem.body.command.text).toContain('[in_progress] Switch account & resume');

    const destConv = 'b2c3d4e5f6a70002';
    const destSource = { ...openingSource, navigationEpoch: 1 };
    const checkpoint = { token: continuationForSession(session.id)!.token,
      commandId: resumePlacement.id, client: 'pro-backup-client', provider: 'gemini', source: openingSource };
    expect(await request('POST', '/compact', { browser: ultraBrowser, geminiProof: ultraProof,
      body: { ...checkpoint, destinationAttempt: true } })).toMatchObject({ status: 409 });
    expect(await request('POST', '/compact', { browser: proBackupBrowser, geminiProof: proBackupProof,
      body: { ...checkpoint, destinationAttempt: true } })).toMatchObject({ status: 200, body: { allowed: true } });
    expect(await request('POST', '/compact', { browser: proBackupBrowser, geminiProof: proBackupProof,
      body: { ...checkpoint, destinationDispatch: true } })).toMatchObject({ status: 200, body: { armed: true } });
    const ack = await request('POST', '/commands/ack', {
      browser: proBackupBrowser,
      geminiProof: proBackupProof,
      body: {
        id: resumePlacement.id,
        client: 'pro-backup-client',
        status: 'sent',
        conversationId: destConv,
        provider: 'gemini',
        source: destSource
      }
    });
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({ ok: true, committed: true, geminiPrime: true });

    // Exact same Local Session ID, Project, saved Plan, and Sub-agent Prime ownership now live on destConv!
    const rebound = await getSession(session.id);
    expect(rebound).toMatchObject({
      id: session.id,
      conversationId: destConv,
      projectId: project.id,
      provider: 'gemini'
    });
    expect((await readSessionPlan(session.id))?.plan).toHaveLength(2);
    expect(agentForOwnedConversation(destConv)).toBe(PRIME_ID);
    expect(primeConversation(spawned.runId)).toBe(destConv);
  });

  it('routes PRIME_ID revivals exclusively to the enrolled Gemini browser and wakes Gemini Prime on worker finish (Phase 4B)', async () => {
    const proBrowser = 'probrowserprime00001';
    const proProof = await enrollGeminiSlot({
      slotId: 'pro',
      tier: 'pro',
      label: 'Pro Prime',
      browserId: proBrowser,
      select: true
    });

    const primeConv = 'c3d4e5f6a7b80003';
    await createSession({ conversationId: primeConv, provider: 'gemini', title: 'Hybrid Prime' });
    const run = spawn({
      caller: { conversationId: primeConv },
      workers: [{ label: 'GPT Worker', task: 'Build part A', provider: 'chatgpt', model: 'gpt-6-thinking', reasoning_effort: 'xhigh' }]
    });
    const gptWorkerConv = randomUUID();
    expect(bindConversation('worker-1', gptWorkerConv, run.runId)).toBe(true);

    // Completing the subordinate worker wakes Gemini Prime immediately via wakeBrowserWork().
    const wakesBeforeFinish = browserWakeSpies.wakes;
    finishAgent({ conversationId: gptWorkerConv }, 'Part A complete and verified.');
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(browserWakeSpies.wakes).toBeGreaterThan(wakesBeforeFinish);

    // Queue a PRIME_ID revival on the active run (reactivate with a second worker so the run is live).
    const run2 = spawn({
      caller: { conversationId: primeConv },
      workers: [{ label: 'Gemini Fast Worker', task: 'Check part B', provider: 'gemini', model: 'gemini-fast', reasoning_effort: 'high' }]
    });
    expect(run2.created[0]?.model).toBe('hydrogen');
    const primeRevival = queueWorkerRevival(PRIME_ID, primeConv, ['msg-prime-1'], run2.runId);
    expect(primeRevival).toBeTruthy();
    const entry = { id: primeRevival!.id, conversationId: primeConv };

    // Withheld from unapproved browsers and from GET /status; routed on /placement/poll and /commands/revivals/pending.
    expect((await request('GET', '/status', { browser: proBrowser, geminiProof: proProof })).body.revivals).toEqual([]);
    expect((await request('POST', '/placement/poll', { browser: 'foreignbrowser00001', body: { windowReady: true } })).body.revivals ?? []).toEqual([]);

    const polled = await request('POST', '/placement/poll', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { windowReady: true }
    });
    expect(polled.body.revivals).toEqual([entry]);
  });

  it('clamps geminiChatMode to chat for workers/ChatGPT and fails closed with 409 gemini_task_mode_mcp_disabled on /mcp-bridge/call (Phase 5)', async () => {
    const proBrowser = 'probrowserphase50001';
    const proProof = await enrollGeminiSlot({
      slotId: 'pro',
      tier: 'pro',
      label: 'Pro Phase 5',
      browserId: proBrowser,
      select: true
    });

    // ChatGPT and worker sessions clamp `geminiChatMode: 'task'` away at admission.
    const gptId = randomUUID();
    await enqueueInput({
      id: gptId,
      sessionId: null,
      provider: 'chatgpt',
      geminiChatMode: 'task',
      text: 'Normal ChatGPT prompt',
      mode: 'auto',
      dueAt: Date.now(),
      model: null,
      reasoningEffort: null
    });
    const workerSession = await createSession({
      conversationId: 'd4e5f6a7b8c90004',
      provider: 'gemini',
      origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'Review' }
    });
    const workerInputId = randomUUID();
    await enqueueInput({
      id: workerInputId,
      sessionId: workerSession.id,
      provider: 'gemini',
      geminiChatMode: 'task',
      text: 'Worker follow-up',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });

    // Top-level Gemini session keeps `geminiChatMode: 'task'`, omits Prime lease MCP authorization, and blocks /mcp-bridge/call with 409.
    const taskInputId = randomUUID();
    await enqueueInput({
      id: taskInputId,
      sessionId: null,
      provider: 'gemini',
      geminiChatMode: 'task',
      text: 'Run native cloud research task',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'gemini-flagship',
      reasoningEffort: 'high'
    });

    const rows = await listInputs();
    expect(rows.find(r => r.id === gptId)?.geminiChatMode).toBeUndefined();
    expect(rows.find(r => r.id === workerInputId)?.geminiChatMode).toBeUndefined();
    expect(rows.find(r => r.id === taskInputId)?.geminiChatMode).toBe('task');

    const status = await request('GET', '/status', { browser: proBrowser, geminiProof: proProof });
    expect(status.body.inputs.find((i: any) => i.id === taskInputId)).toMatchObject({
      id: taskInputId,
      provider: 'gemini',
      geminiChatMode: 'task'
    });

    const claimSource = { tab: 31, documentId: 'gemini-task-doc', navigationEpoch: 0 };
    const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
    const claimed = await request('POST', '/input/claim', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: taskInputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: claimSource }
    });
    expect(claimed.body.input).toMatchObject({
      id: taskInputId,
      geminiChatMode: 'task',
      model: 'neon',
      reasoningEffort: 'high'
    });
    expect((await request('POST', '/input/claim', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: taskInputId, owner, conversationId: null, authorize: true }
    })).body).toEqual({ ok: true });

    const taskConv = 'e5f6a7b8c9d00005';
    const ackSource = { ...claimSource, navigationEpoch: 1 };
    const ack = await request('POST', '/input/ack', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: taskInputId, owner, conversationId: taskConv, messageId: 'task-msg-1', provider: 'gemini', source: ackSource }
    });
    // Task mode does NOT grant `geminiPrime: true`.
    expect(ack.body).toEqual({ ok: true });

    const blockedCall = await request('POST', '/mcp-bridge/call', {
      browser: proBrowser,
      geminiProof: proProof,
      body: {
        callId: 'task-illegal-call-1',
        conversationId: taskConv,
        provider: 'gemini',
        agentCommandId: taskInputId,
        source: ackSource,
        surface: 'core',
        name: 'read',
        arguments: { paths: ['README.md'] }
      }
    });
    expect(blockedCall).toEqual({
      status: 409,
      body: { error: 'gemini_task_mode_mcp_disabled' }
    });
  });

  it('routes manual compactSession on Gemini Prime through local-history handoff, revokes old lease, and commits destination Prime chat', async () => {
    const proBrowser = 'probrowsercompact001';
    const proProof = await enrollGeminiSlot({
      slotId: 'pro',
      tier: 'pro',
      label: 'Pro Compact',
      browserId: proBrowser,
      select: true
    });
    observeGeminiModels(
      {
        ok: true,
        state: 'open',
        modes: [
          { modeId: 'neon-pro', label: '4 Neon', enabled: true },
          { modeId: 'hydrogen-pro', label: '4 Hydrogen', enabled: true }
        ]
      },
      { slotId: 'pro', accountTier: 'pro', passive: true }
    );

    const inputId = randomUUID();
    await enqueueInput({
      id: inputId,
      sessionId: null,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Implement manual local-history compaction for Gemini Prime',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });

    const claimSource = { tab: 41, documentId: 'gemini-manual-compact-doc', navigationEpoch: 0 };
    const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
    expect((await request('POST', '/input/claim', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: claimSource }
    })).status).toBe(200);
    expect((await request('POST', '/input/claim', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: inputId, owner, conversationId: null, authorize: true }
    })).body).toEqual({ ok: true });

    const sourceConv = 'f1a2b3c4d5e60010';
    const ackSource = { ...claimSource, navigationEpoch: 1 };
    const inputAck = await request('POST', '/input/ack', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: inputId, owner, conversationId: sourceConv, messageId: 'u-manual-1', provider: 'gemini', source: ackSource }
    });
    expect(inputAck.body).toEqual({ ok: true, geminiPrime: true });

    const session = await findSessionByConversation(sourceConv, { requireUnique: true });
    expect(session).toBeTruthy();

    await request('POST', '/events', {
      browser: proBrowser,
      geminiProof: proProof,
      body: {
        conversationId: sourceConv,
        provider: 'gemini',
        events: [
          { kind: 'model_selection', time: Date.now(), model: 'neon', reasoningEffort: 'high' }
        ]
      }
    });

    await upsertMessageEvent(session!.id, {
      kind: 'assistant_message',
      source: 'extension',
      time: Date.now(),
      messageId: 'a-manual-1',
      final: true,
      state: 'final',
      message: { text: 'Initial step complete; ready to compact manually.', chars: 50, truncated: false }
    });

    // Source document holds valid Prime catalog proof before manual compaction (503 only because MCP server is not mounted in unit test).
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { scope: 'prime', conversationId: sourceConv, agentCommandId: inputId, source: ackSource }
    })).status).toBe(503);

    const afterCompact = await compactSession(session!.id);
    expect(afterCompact.job).toMatchObject({ stage: 'opening' });
    expect(continuationForSession(session!.id)).toMatchObject({
      automatic: false,
      state: 'awaiting-chat',
      sourceSend: { state: 'sent', messageId: null }
    });

    // Old Gemini Prime lease is immediately revoked at compaction time.
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { scope: 'prime', conversationId: sourceConv, agentCommandId: inputId, source: ackSource }
    }))).toEqual({ status: 403, body: { error: 'gemini_prime_scope_unverified' } });

    const polled = await request('POST', '/placement/poll', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { windowReady: true }
    });
    const placement = polled.body.placement;
    expect(placement).toMatchObject({
      provider: 'gemini',
      model: 'neon',
      reasoningEffort: 'high',
      active: true,
      homeConversationId: sourceConv,
      resume: true
    });

    const openingSource = { tab: 42, documentId: 'gemini-manual-dest-doc', navigationEpoch: 0 };
    const redeem = await request('POST', '/commands/redeem', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: placement.id, client: 'gemini-manual-dest', provider: 'gemini', source: openingSource }
    });
    expect(redeem.status).toBe(200);
    expect(redeem.body.command.text).toContain('GemForge local-history handoff (reason: manual)');
    expect(redeem.body.command.text).toContain('Implement manual local-history compaction for Gemini Prime');

    const destConv = 'f1a2b3c4d5e60011';
    const destSource = { ...openingSource, navigationEpoch: 1 };
    const checkpoint = { token: continuationForSession(session!.id)!.token,
      commandId: placement.id, client: 'gemini-manual-dest', provider: 'gemini', source: openingSource };
    expect(await request('POST', '/compact', { browser: proBrowser, geminiProof: proProof,
      body: { ...checkpoint, destinationAttempt: true } })).toMatchObject({ status: 200, body: { allowed: true } });
    expect(await request('POST', '/compact', { browser: proBrowser, geminiProof: proProof,
      body: { ...checkpoint, destinationDispatch: true } })).toMatchObject({ status: 200, body: { armed: true } });
    const resumeAck = await request('POST', '/commands/ack', {
      browser: proBrowser,
      geminiProof: proProof,
      body: {
        id: placement.id,
        client: 'gemini-manual-dest',
        status: 'sent',
        conversationId: destConv,
        provider: 'gemini',
        source: destSource
      }
    });
    expect(resumeAck.status).toBe(200);
    expect(resumeAck.body).toMatchObject({ ok: true, committed: true, geminiPrime: true });

    const rebound = await getSession(session!.id);
    expect(rebound).toMatchObject({
      id: session!.id,
      conversationId: destConv,
      contextTokens: 0,
      provider: 'gemini'
    });
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { scope: 'prime', conversationId: destConv, agentCommandId: placement.id, source: destSource }
    })).status).toBe(503);

    // LIVE-B6: Committed Gemini resume records selectedModel on destination conversation B, and a
    // second consecutive Compact & Resume (B -> C) without a fresh desktop send still emits neon/high.
    expect(rebound?.selectedModel).toMatchObject({
      conversationId: destConv,
      model: 'neon',
      reasoningEffort: 'high'
    });
    const legacyConv = 'f1a2b3c4d5e60022';
    // Simulate a legacy rebound session already on disk where conversationId moved to legacyConv
    // while selectedModel.conversationId still points at ancestor destConv inside chatIds.
    expect(await rebindSession(session!.id, destConv, legacyConv)).toBe(true);
    expect((await getSession(session!.id))?.selectedModel?.conversationId).toBe(destConv);

    await compactSession(session!.id);
    const secondHandoffId = continuationForSession(session!.id)?.handoffId;
    expect(secondHandoffId).toBeTruthy();
    const secondPoll = await request('POST', '/placement/poll', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { windowReady: true }
    });
    expect(secondPoll.body.placement).toMatchObject({
      provider: 'gemini',
      model: 'neon',
      reasoningEffort: 'high',
      active: true,
      homeConversationId: legacyConv,
      resume: true,
      targetSlotId: 'pro'
    });

    // Saved-summary resume on the same legacy rebound session also pins targetSlotId and neon/high,
    // and survives a concurrent /compact destinationMessageId commit before /commands/ack without
    // losing the Gemini Prime MCP lease or dropping selectedModel under a future ancestor observedAt.
    await cancelSessionCompaction(session!.id);
    await resumeFromSavedSummary(session!.id, secondHandoffId!);
    const savedPoll = await request('POST', '/placement/poll', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { windowReady: true }
    });
    expect(savedPoll.body.placement).toMatchObject({
      provider: 'gemini',
      model: 'neon',
      reasoningEffort: 'high',
      active: true,
      homeConversationId: legacyConv,
      resume: true,
      targetSlotId: 'pro'
    });
    const savedToken = continuationForSession(session!.id)!.token;
    const thirdOpenSource = { tab: 43, documentId: 'gemini-manual-third-doc', navigationEpoch: 0 };
    expect((await request('POST', '/commands/redeem', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: savedPoll.body.placement.id, client: 'gemini-manual-third', provider: 'gemini', source: thirdOpenSource }
    })).status).toBe(200);
    const thirdCheckpoint = {
      token: savedToken,
      commandId: savedPoll.body.placement.id,
      client: 'gemini-manual-third',
      provider: 'gemini',
      source: thirdOpenSource
    };
    expect((await request('POST', '/compact', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { ...thirdCheckpoint, destinationAttempt: true }
    })).status).toBe(200);
    expect((await request('POST', '/compact', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { ...thirdCheckpoint, destinationDispatch: true }
    })).status).toBe(200);
    const thirdConv = 'f1a2b3c4d5e60033';
    const thirdDestSource = { ...thirdOpenSource, navigationEpoch: 1 };
    // Simulate POST /compact committing BEFORE POST /commands/ack (concurrent live race).
    const compactRace = await request('POST', '/compact', {
      browser: proBrowser,
      geminiProof: proProof,
      body: {
        token: savedToken,
        commandId: savedPoll.body.placement.id,
        client: 'gemini-manual-third',
        provider: 'gemini',
        source: thirdDestSource,
        conversationId: thirdConv,
        destinationMessageId: 'u-resume-race-3'
      }
    });
    expect(compactRace.status).toBe(200);
    expect(compactRace.body).toMatchObject({ committed: true, conversationId: thirdConv });
    expect((await getSession(session!.id))?.selectedModel).toMatchObject({
      conversationId: thirdConv,
      model: 'neon',
      reasoningEffort: 'high'
    });
    // Late /commands/ack still succeeds (not 404 no_such_command) and mints the Gemini Prime lease!
    const lateAck = await request('POST', '/commands/ack', {
      browser: proBrowser,
      geminiProof: proProof,
      body: {
        id: savedPoll.body.placement.id,
        client: 'gemini-manual-third',
        status: 'sent',
        conversationId: thirdConv,
        provider: 'gemini',
        source: thirdDestSource
      }
    });
    expect(lateAck.status).toBe(200);
    expect(lateAck.body).toMatchObject({ ok: true, committed: true, geminiPrime: true });
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { scope: 'prime', conversationId: thirdConv, agentCommandId: savedPoll.body.placement.id, source: thirdDestSource }
    })).status).toBe(503);

    // Fail closed without mutating leases when an Ultra model has only a Pro slot enrolled.
    await observeSessionModel(session!.id, thirdConv, 'carbon', Date.now() + 60_000, 'high');
    await expect(compactSession(session!.id)).rejects.toThrow(/No paired Gemini ultra account slot|Cannot confirm Gemini model/i);
    expect(continuationForSession(session!.id)).toBeNull();
    // Source Prime lease stays intact after rejected compactSession.
    expect((await request('POST', '/mcp-bridge/tools', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { scope: 'prime', conversationId: thirdConv, agentCommandId: savedPoll.body.placement.id, source: thirdDestSource }
    })).status).toBe(503);
  });

  it('auto-compacts Gemini Prime at 400k via local-history only after the active turn settles', async () => {
    const proBrowser = 'probrowserauto400k01';
    const proProof = await enrollGeminiSlot({
      slotId: 'pro',
      tier: 'pro',
      label: 'Pro Auto 400k',
      browserId: proBrowser,
      select: true
    });
    observeGeminiModels(
      {
        ok: true,
        state: 'open',
        modes: [{ modeId: 'neon-pro', label: '4 Neon', enabled: true }]
      },
      { slotId: 'pro', accountTier: 'pro', passive: true }
    );

    const inputId = randomUUID();
    await enqueueInput({
      id: inputId,
      sessionId: null,
      provider: 'gemini',
      geminiChatMode: 'chat',
      text: 'Long Gemini session heading toward 400k',
      mode: 'auto',
      dueAt: Date.now(),
      model: 'neon',
      reasoningEffort: 'high'
    });
    const claimSource = { tab: 51, documentId: 'gemini-auto400k-doc', navigationEpoch: 0 };
    const owner = `${claimSource.tab}:${claimSource.documentId}:0`;
    expect((await request('POST', '/input/claim', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: inputId, owner, conversationId: null, requiresAuthorization: true, provider: 'gemini', source: claimSource }
    })).status).toBe(200);
    expect((await request('POST', '/input/claim', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: inputId, owner, conversationId: null, authorize: true }
    })).status).toBe(200);

    const sourceConv = 'a2b3c4d5e6f70020';
    expect((await request('POST', '/input/ack', {
      browser: proBrowser,
      geminiProof: proProof,
      body: {
        id: inputId,
        owner,
        conversationId: sourceConv,
        messageId: 'u-init-1',
        provider: 'gemini',
        source: { ...claimSource, navigationEpoch: 1 }
      }
    })).body).toEqual({ ok: true, geminiPrime: true });

    const session = await findSessionByConversation(sourceConv, { requireUnique: true });
    expect(session).toBeTruthy();

    // Build history just under the 400k compaction threshold (~378k tokens across 6 recorded chunks).
    let t = Date.now() - 10_000;
    for (let i = 0; i < 6; i++) {
      const filler = `Step ${i} detail ` + 'x'.repeat(251_980);
      if (i % 2 === 0) {
        await upsertMessageEvent(session!.id, {
          kind: 'assistant_message',
          source: 'extension',
          time: (t += 10),
          messageId: `seed-400k-${i}`,
          final: true,
          state: 'final',
          message: { text: filler, chars: filler.length, truncated: false }
        });
      } else {
        await upsertMessageEvent(session!.id, {
          kind: 'user_message',
          source: 'extension',
          time: (t += 10),
          messageId: `seed-400k-${i}`,
          message: { text: filler, chars: filler.length, truncated: false }
        });
      }
    }
    const preCross = await getSession(session!.id);
    expect(preCross!.contextTokens).toBeGreaterThanOrEqual(370_000);
    expect(preCross!.contextTokens).toBeLessThan(400_000);

    // Crossing 400k mid-turn must NOT open automatic compaction yet while Gemini is still generating.
    const turnId = 'turn-gemini-400k';
    const midRes = await request('POST', '/events', {
      browser: proBrowser,
      geminiProof: proProof,
      body: {
        conversationId: sourceConv,
        provider: 'gemini',
        events: [
          { kind: 'turn_start', turnId, time: (t += 10), model: 'neon', reasoningEffort: 'high' },
          { kind: 'user_message', time: (t += 10), messageId: 'u-cross-400k', turnId, authoredNow: true,
            model: 'neon', text: `Push past 400k ${'y'.repeat(120_000)}` }
        ]
      }
    });
    expect(midRes.status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect((await getSession(session!.id))!.contextTokens).toBeGreaterThanOrEqual(400_000);
    expect(continuationForSession(session!.id)).toBeNull();

    // Settling the turn triggers automatic Gemini local-history compaction!
    const endRes = await request('POST', '/events', {
      browser: proBrowser,
      geminiProof: proProof,
      body: {
        conversationId: sourceConv,
        provider: 'gemini',
        events: [
          { kind: 'assistant_message', time: (t += 10), messageId: 'a-cross-400k', turnId, final: true,
            state: 'final', text: 'Completed the 400k milestone summary and edits.' },
          { kind: 'turn_end', time: (t += 10), turnId, outcome: 'completed' }
        ]
      }
    });
    expect(endRes.status).toBe(200);

    await vi.waitFor(() => {
      expect(continuationForSession(session!.id)).toMatchObject({
        automatic: true,
        state: 'awaiting-chat',
        sourceSend: { state: 'sent', messageId: null }
      });
    });

    const polled = await request('POST', '/placement/poll', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { windowReady: true }
    });
    expect(polled.body.placement).toMatchObject({ provider: 'gemini', resume: true, homeConversationId: sourceConv });

    const redeem = await request('POST', '/commands/redeem', {
      browser: proBrowser,
      geminiProof: proProof,
      body: { id: polled.body.placement.id, client: 'gemini-auto-dest', provider: 'gemini',
        source: { tab: 43, documentId: 'gemini-auto-dest-doc', navigationEpoch: 0 } }
    });
    expect(redeem.status).toBe(200);
    expect(redeem.body.command.text).toContain('GemForge local-history handoff (reason: auto_compaction)');
    expect(redeem.body.command.text).toContain('crossed its automatic compaction token threshold and was compacted locally.');
  });
});
