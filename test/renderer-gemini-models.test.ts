import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultGeminiCatalogModels, type GeminiModelCatalog } from '../src/shared/gemini-models.js';
import type { Config } from '../src/shared/types.js';
import { mountChat, waitFor } from './renderer-state.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({
  createWorkspaceTerminal: () => ({
    update: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
    newTab: vi.fn(() => null),
    tabs: vi.fn(() => []),
    selectTab: vi.fn(),
    closeTab: vi.fn()
  })
}));
vi.mock('../src/renderer/pet.js', () => ({
  initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false })
}));

let localDom: JSDOM | null = null;

afterEach(() => {
  localDom?.window.close();
  localDom = null;
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('Gemini dynamic model catalog renderer (Phase 2B)', () => {
  it('populates Gemini Flagship, Gemini Fast, discovered available modes, and legacy neon/hydrogen/carbon', async () => {
    localDom = new JSDOM(await readFile('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
    vi.stubGlobal('window', localDom.window);
    vi.stubGlobal('document', localDom.window.document);

    const catalog: GeminiModelCatalog = {
      state: 'ready',
      requestedAt: 10,
      observedAt: 20,
      models: [
        {
          id: 'pro-g5-oxygen',
          candidateId: 'g5-oxygen',
          modeId: 'mode-oxygen',
          label: '5 Oxygen',
          generation: 5,
          nativeName: 'Oxygen',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          observedAt: 20
        },
        {
          id: 'pro-ng-flash',
          candidateId: 'ng-flash',
          modeId: 'mode-flash',
          label: 'Flash',
          generation: null,
          nativeName: 'Flash',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'high'],
          status: 'available',
          observedAt: 20
        },
        {
          id: 'pro-g5-locked',
          candidateId: 'g5-locked',
          modeId: 'mode-locked',
          label: '5 Locked',
          generation: 5,
          nativeName: 'Locked',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['high'],
          status: 'disabled',
          observedAt: 20
        },
        {
          id: 'neon',
          candidateId: 'g4-neon',
          modeId: null,
          label: '4 Neon',
          generation: 4,
          nativeName: 'Neon',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'retired',
          seeded: true,
          observedAt: 20
        }
      ]
    };

    let pushCatalog: ((next: GeminiModelCatalog) => void) | undefined;
    const requestGeminiModels = vi.fn(async (_slotId?: string | null) => ({
      ok: true as const,
      data: catalog
    }));

    Object.assign(localDom.window, {
      api: {
        getGeminiModels: async () => ({ ok: true as const, data: catalog }),
        requestGeminiModels,
        onGeminiModelsChanged: (listener: (next: GeminiModelCatalog) => void) => {
          pushCatalog = listener;
          return () => undefined;
        }
      }
    });

    const {
      initGeminiModels,
      applyGeminiModels,
      geminiComposerSendModel,
      setGeminiActiveSlot
    } = await import('../src/renderer/gemini-models.js');

    initGeminiModels();
    applyGeminiModels({
      ui: { geminiSuccessorMap: { neon: 'pro-g5-oxygen' } },
      multiAgent: {},
      goal: {}
    } as unknown as Config);
    await waitFor(() => {
      const select = localDom!.window.document.getElementById('geminiComposerModel') as HTMLSelectElement;
      const flagship = [...select.options].find(opt => opt.value === 'gemini-flagship');
      expect(flagship?.textContent).toContain('5 Oxygen');
    });

    const doc = localDom.window.document;
    const select = doc.getElementById('geminiComposerModel') as HTMLSelectElement;
    const values = [...select.options].map(opt => opt.value);
    expect(values).toEqual(['gemini-flagship', 'gemini-fast', 'neon', 'hydrogen', 'carbon']);
    expect(values).not.toContain('pro-g5-oxygen');
    expect(values).not.toContain('pro-ng-flash');
    expect(values).not.toContain('pro-g5-locked');

    // Flagship alias resolves dynamically to 5 Oxygen; retired neon displays successor arrow.
    const flagshipOption = [...select.options].find(opt => opt.value === 'gemini-flagship')!;
    expect(flagshipOption.textContent).toContain('Gemini Flagship');
    expect(flagshipOption.textContent).toContain('5 Oxygen');
    const neonOption = [...select.options].find(opt => opt.value === 'neon')!;
    expect(neonOption.textContent).toBe('4 Neon → 5 Oxygen');
    expect(geminiComposerSendModel()).toEqual({ model: 'gemini-flagship', reasoningEffort: 'high' });

    // Both Settings and Composer refresh buttons sit in place and trigger requestGeminiModels.
    const settingsRefresh = doc.getElementById('refreshGeminiModels') as HTMLButtonElement;
    const composerRefresh = doc.getElementById('refreshComposerGeminiModels') as HTMLButtonElement;
    expect(settingsRefresh.closest('.appearance-settings-card')?.querySelector('.gemini-account-setting')).not.toBeNull();
    setGeminiActiveSlot('slot-pro-a');
    settingsRefresh.click();
    await waitFor(() => {
      expect(requestGeminiModels).toHaveBeenCalledWith('slot-pro-a');
      expect(settingsRefresh.disabled).toBe(false);
    });

    composerRefresh.click();
    await waitFor(() => expect(requestGeminiModels).toHaveBeenCalledTimes(2));

    // Live push updates options immediately.
    pushCatalog?.({
      ...catalog,
      models: [
        ...catalog.models,
        {
          id: 'ultra-g5-carbon',
          candidateId: 'g5-carbon',
          modeId: 'mode-carbon-5',
          label: '5 Carbon',
          generation: 5,
          nativeName: 'Carbon',
          accountTier: 'ultra',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          observedAt: 30
        }
      ]
    });
    expect([...select.options].map(opt => opt.value)).toContain('ultra-g5-carbon');
  });

  it('formats Gemini quota exhaustion errors cleanly in chatErrorPresentation', async () => {
    localDom = new JSDOM(await readFile('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
    vi.stubGlobal('window', localDom.window);
    vi.stubGlobal('document', localDom.window.document);
    const { chatErrorPresentation } = await import('../src/renderer/chat-error.js');
    const presented = chatErrorPresentation({
      seq: 2,
      time: 1000,
      source: 'extension',
      kind: 'chat_error',
      blocking: true,
      reason: 'gemini_quota_exhausted',
      message: { text: "You've reached your usage limit for this model.", truncated: false, chars: 46 }
    });
    expect(presented.title).toBe('Gemini quota reached');
    expect(presented.next).toContain('Switch to another paired Gemini account');
    expect(presented.resolved).toBe(false);
  });
});

describe('Setup hybrid GemForge Core tunnel card & Composer Gemini wiring (Phases 2B, 4B, 5)', () => {
  it('shows the GemForge Core tunnel setup card when multiAgent.enabled is true even with Gemini as default provider', async () => {
    const mounted = await mountChat();
    mounted.state.config = {
      ...mounted.state.config,
      ui: { ...mounted.state.config.ui, newChatProvider: 'gemini' },
      multiAgent: { ...mounted.state.config.multiAgent, enabled: false }
    };
    mounted.push(structuredClone(mounted.state));
    const doc = mounted.window.document;
    const step = (name: string) => doc.querySelector<HTMLElement>(`[data-step="${name}"]`)!;

    // Pure Gemini without sub-agents hides remote ChatGPT tunnel steps.
    await waitFor(() => {
      expect(step('tunnel').hidden).toBe(true);
      expect(step('key').hidden).toBe(true);
      expect(step('chatgpt').hidden).toBe(true);
    });

    // Enabling multi-agent exposes the tunnel & GemForge Core connector card for GPT sub-agents.
    mounted.state.config = {
      ...mounted.state.config,
      multiAgent: { ...mounted.state.config.multiAgent, enabled: true }
    };
    mounted.state.status = {
      ...mounted.state.status,
      surfaces: [
        {
          id: 'core',
          connectorName: 'GemForge Core',
          chatgptName: null,
          description: 'Workspace tools',
          cardSummary: 'Read and edit workspace files.',
          detail: '',
          available: true,
          optional: false,
          state: 'live',
          tools: ['read', 'apply_patch'],
          localUrl: 'http://127.0.0.1:8787/mcp',
          publicUrl: 'https://example.trycloudflare.com/mcp',
          lastRequestAt: null,
          lastToolCallAt: null
        }
      ]
    };
    mounted.push(structuredClone(mounted.state));
    await waitFor(() => {
      expect(step('tunnel').hidden).toBe(false);
      expect(step('key').hidden).toBe(false);
      expect(step('chatgpt').hidden).toBe(false);
      expect(doc.getElementById('connectorCards')!.textContent).toContain('GemForge Core');
    });
  });

  it('shows Chat/Task toggle only for top-level Gemini sessions, localizes to Vietnamese, persists ui.geminiChatMode, and renders 1-click quota failover actions', async () => {
    const sentInputs: any[] = [];
    const switchedCalls: Array<{ id: string; targetSlotId: string }> = [];
    const now = Date.now();
    const sessions = [
      {
        id: 'session-gemini-prime',
        conversationId: 'gem-conv-1',
        provider: 'gemini' as const,
        title: 'Gemini Prime',
        createdAt: now - 5000,
        updatedAt: now - 1000,
        events: 2,
        turns: 1,
        toolCalls: 0,
        agents: ['prime'],
        tokens: 120,
        activeTurnId: null,
        chatIds: ['gem-conv-1']
      },
      {
        id: 'session-gemini-worker',
        conversationId: 'gem-worker-1',
        provider: 'gemini' as const,
        title: 'Gemini Worker',
        origin: { kind: 'worker' as const, fromSessionId: 'session-gemini-prime', agentId: 'worker-1', role: 'reviewer' as const, task: 'Check diff' },
        createdAt: now - 4000,
        updatedAt: now - 900,
        events: 1,
        turns: 1,
        toolCalls: 0,
        agents: ['worker-1'],
        tokens: 80,
        activeTurnId: null,
        chatIds: ['gem-worker-1']
      },
      {
        id: 'session-gpt-prime',
        conversationId: 'gpt-conv-1',
        provider: 'chatgpt' as const,
        title: 'GPT Prime',
        createdAt: now - 3000,
        updatedAt: now - 800,
        events: 1,
        turns: 1,
        toolCalls: 0,
        agents: [],
        tokens: 60,
        activeTurnId: null,
        chatIds: ['gpt-conv-1']
      }
    ];

    let quotaExhausted = true;
    const mounted = await mountChat(
      {},
      [],
      {
        listSessions: () => Promise.resolve({ ok: true, data: { sessions, activeId: null, pressure: [] } }),
        listProjects: () => Promise.resolve({ ok: true, data: [] }),
        listInputs: () => Promise.resolve({ ok: true, data: [] }),
        getGeminiModels: () =>
          Promise.resolve({
            ok: true,
            data: {
              state: 'ready',
              requestedAt: 1,
              observedAt: now,
              models: [
                {
                  id: 'pro-g5-oxygen',
                  candidateId: 'g5-oxygen',
                  modeId: 'm-ox',
                  label: '5 Oxygen',
                  generation: 5,
                  nativeName: 'Oxygen',
                  accountTier: 'pro',
                  supportsThinking: true,
                  efforts: ['low', 'medium', 'high'],
                  status: 'available',
                  observedAt: now
                }
              ]
            }
          }),
        getSession: (id: string) =>
          Promise.resolve({
            ok: true,
            data: {
              summary: sessions.find(s => s.id === id) ?? sessions[0],
              events: [],
              totalEvents: 0,
              hasMoreBefore: false
            }
          }),
        getSessionControls: (id: string) =>
          Promise.resolve({
            ok: true,
            data: {
              sessionId: id,
              conversationId: id === 'session-gemini-prime' ? 'gem-conv-1' : 'other-conv',
              plan: null,
              automation: 'off',
              objective: '',
              activeTurnId: null,
              finishHeld: false,
              blocked: id === 'session-gemini-worker' ? 'worker' : '',
              job: null,
              ...(id === 'session-gemini-prime' && quotaExhausted
                ? {
                    geminiQuotaExhausted: true,
                    geminiFailoverTargets: [
                      { slotId: 'slot-pro-1', label: 'Pro Backup #1', tier: 'pro', active: true },
                      { slotId: 'slot-pro-2', label: 'Pro Backup #2', tier: 'pro', active: false }
                    ]
                  }
                : { geminiQuotaExhausted: false, geminiFailoverTargets: [] })
            }
          }),
        switchGeminiAndResume: (id: string, targetSlotId: string) => {
          switchedCalls.push({ id, targetSlotId });
          quotaExhausted = false;
          return Promise.resolve({
            ok: true,
            data: {
              sessionId: id,
              conversationId: 'gem-conv-1',
              plan: null,
              automation: 'off',
              objective: '',
              activeTurnId: null,
              finishHeld: false,
              blocked: '',
              job: null,
              geminiQuotaExhausted: false,
              geminiFailoverTargets: []
            }
          });
        },
        sendInput: (input: any) => {
          sentInputs.push(input);
          return Promise.resolve({ ok: true, data: { ...input, state: 'queued', owner: null, createdAt: now, conversationId: null } });
        }
      }
    );

    const doc = mounted.window.document;
    mounted.state.config = {
      ...mounted.state.config,
      ui: { ...mounted.state.config.ui, newChatProvider: 'gemini' }
    };
    mounted.push(structuredClone(mounted.state));
    const modeSwitch = doc.getElementById('geminiChatModeSwitch')!;
    const chatBtn = doc.getElementById('geminiChatModeChat') as HTMLButtonElement;
    const taskBtn = doc.getElementById('geminiChatModeTask') as HTMLButtonElement;

    // Top-level Gemini New Chat shows Gemini model menu and Chat/Task toggle.
    await waitFor(() => {
      expect(modeSwitch.hidden).toBe(false);
      expect(doc.getElementById('geminiModelMenu')!.hidden).toBe(false);
      expect(doc.getElementById('modelMenu')!.hidden).toBe(true);
    });
    expect(chatBtn.textContent).toBe('Chat');
    expect(taskBtn.textContent).toBe('Task');

    // Switch interface language to Vietnamese: labels become "Cuộc trò chuyện" / "Nhiệm vụ".
    const langSelect = doc.getElementById('uiLanguage') as HTMLSelectElement;
    langSelect.value = 'vi';
    langSelect.dispatchEvent(new mounted.window.Event('change', { bubbles: true }));
    expect(chatBtn.textContent).toBe('Cuộc trò chuyện');
    expect(taskBtn.textContent).toBe('Nhiệm vụ');

    // Selecting Task persists ui.geminiChatMode = 'task' and passes geminiChatMode in sendInput.
    taskBtn.click();
    await waitFor(() => {
      expect(taskBtn.getAttribute('aria-checked')).toBe('true');
      expect(mounted.calls.some(patch => patch.ui?.geminiChatMode === 'task')).toBe(true);
    });

    const chatInput = doc.getElementById('chatInput') as HTMLTextAreaElement;
    chatInput.value = 'Run deep Gemini task';
    chatInput.dispatchEvent(new mounted.window.Event('input', { bubbles: true }));
    (doc.getElementById('chatSend') as HTMLButtonElement).click();
    await waitFor(() => expect(sentInputs).toHaveLength(1));
    expect(sentInputs[0]).toMatchObject({
      provider: 'gemini',
      geminiChatMode: 'task',
      model: 'gemini-flagship',
      reasoningEffort: 'high'
    });

    // Open top-level Gemini session with quota exhausted -> shows 1-click failover buttons in VI.
    const { openScheduledChat } = await import('../src/renderer/chat.js');
    await openScheduledChat('session-gemini-prime');
    const failoverHost = doc.getElementById('geminiFailover')!;
    await waitFor(() => {
      expect(failoverHost.hidden).toBe(false);
      expect(failoverHost.querySelectorAll('[data-gemini-failover-slot]')).toHaveLength(2);
    });
    const firstFailover = failoverHost.querySelector<HTMLButtonElement>('[data-gemini-failover-slot="slot-pro-1"]')!;
    expect(firstFailover.textContent).toContain('Chuyển tài khoản & tiếp tục từ lịch sử cục bộ');
    expect(firstFailover.textContent).toContain('Pro Backup #1');

    // Switch back to English and verify English label too, then click failover button.
    langSelect.value = 'en';
    langSelect.dispatchEvent(new mounted.window.Event('change', { bubbles: true }));
    expect(firstFailover.textContent).toContain('Switch Account & Resume from Local History');
    firstFailover.click();
    await waitFor(() => {
      expect(switchedCalls).toEqual([{ id: 'session-gemini-prime', targetSlotId: 'slot-pro-1' }]);
      expect(failoverHost.hidden).toBe(true);
    });

    // Subordinate Gemini worker session hides the Chat/Task toggle.
    await openScheduledChat('session-gemini-worker');
    await waitFor(() => {
      expect(modeSwitch.hidden).toBe(true);
    });

    // ChatGPT session hides the Chat/Task toggle and shows ChatGPT model menu.
    await openScheduledChat('session-gpt-prime');
    await waitFor(() => {
      expect(modeSwitch.hidden).toBe(true);
      expect(doc.getElementById('modelMenu')!.hidden).toBe(false);
      expect(doc.getElementById('geminiModelMenu')!.hidden).toBe(true);
    });
  });

  it('resolves Gemini Flagship alias and aria-pressed checkmark according to the active Pro or Ultra slot tier', async () => {
    localDom = new JSDOM(await readFile('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
    vi.stubGlobal('window', localDom.window);
    vi.stubGlobal('document', localDom.window.document);
    Object.assign(localDom.window, {
      api: {
        getGeminiModels: vi.fn(async () => ({
          ok: true,
          data: { state: 'unknown', requestedAt: null, observedAt: null, models: defaultGeminiCatalogModels() }
        })),
        onGeminiModelsChanged: () => () => undefined
      }
    });
    const push = await import('../src/renderer/gemini-models.js');

    push.initGeminiModels();
    push.applyGeminiModels({ ui: {}, multiAgent: {}, goal: {} } as unknown as Config);
    await waitFor(() => expect(localDom!.window.document.getElementById('geminiComposerModelLabel')).not.toBeNull());

    push.setGeminiActiveSlot('slot-ultra-1', 'ultra');
    expect(localDom.window.document.getElementById('geminiComposerModelLabel')!.textContent).toContain('Gemini Flagship (4 Carbon)');
    expect(localDom.window.document.getElementById('geminiComposerPowerModel')!.textContent).toBe('Gemini Flagship (4 Carbon)');
    const pressedUltra = [...localDom.window.document.querySelectorAll('#geminiComposerModelOptions .model-choice[aria-pressed="true"]')];
    expect(pressedUltra).toHaveLength(1);
    expect(pressedUltra[0]!.getAttribute('data-model')).toBe('gemini-flagship');

    push.setGeminiActiveSlot('slot-pro-1', 'pro');
    expect(localDom.window.document.getElementById('geminiComposerModelLabel')!.textContent).toContain('Gemini Flagship (4 Neon)');
    expect(localDom.window.document.getElementById('geminiComposerPowerModel')!.textContent).toBe('Gemini Flagship (4 Neon)');
  });

  it('deduplicates concrete Gemini choices per active Ultra tier without repeating Pro seeded 4 Neon or 4 Hydrogen', async () => {
    localDom = new JSDOM(await readFile('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
    vi.stubGlobal('window', localDom.window);
    vi.stubGlobal('document', localDom.window.document);
    const mixedCatalog: GeminiModelCatalog = {
      state: 'ready',
      requestedAt: 100,
      observedAt: 200,
      models: [
        {
          id: 'neon',
          candidateId: 'g4-neon',
          modeId: null,
          label: '4 Neon',
          generation: 4,
          nativeName: 'Neon',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: true,
          observedAt: null
        },
        {
          id: 'hydrogen',
          candidateId: 'g4-hydrogen',
          modeId: null,
          label: '4 Hydrogen',
          generation: 4,
          nativeName: 'Hydrogen',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: true,
          observedAt: null
        },
        {
          id: 'carbon',
          candidateId: 'g4-carbon',
          modeId: '95a4c0abcba24364',
          label: '4 Carbon',
          generation: 4,
          nativeName: 'Carbon',
          accountTier: 'ultra',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: false,
          observedAt: 200
        },
        {
          id: 'ultra-g4-hydrogen',
          candidateId: 'g4-hydrogen',
          modeId: '56fdd199312815e2',
          label: '4 Hydrogen',
          generation: 4,
          nativeName: 'Hydrogen',
          accountTier: 'ultra',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: false,
          observedAt: 200
        },
        {
          id: 'ultra-g4-neon',
          candidateId: 'g4-neon',
          modeId: '797f3d0293f288ad',
          label: '4 Neon',
          generation: 4,
          nativeName: 'Neon',
          accountTier: 'ultra',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: false,
          observedAt: 200
        }
      ]
    };
    Object.assign(localDom.window, {
      api: {
        getGeminiModels: vi.fn(async () => ({ ok: true, data: mixedCatalog })),
        onGeminiModelsChanged: () => () => undefined
      }
    });
    const mod = await import('../src/renderer/gemini-models.js');
    mod.initGeminiModels();
    mod.applyGeminiModels({ ui: {}, multiAgent: {}, goal: {} } as unknown as Config);
    await waitFor(() => expect(mod.getGeminiCatalogSnapshot().state).toBe('ready'));

    mod.setGeminiActiveSlot('slot-ultra-1', 'ultra');
    const choices = mod.geminiModelChoices();
    expect(choices.map(item => item.id)).toEqual([
      'gemini-flagship',
      'gemini-fast',
      'ultra-g4-neon'
    ]);
    expect(choices.map(item => item.label())).toEqual([
      'Gemini Flagship (4 Carbon)',
      'Gemini Fast (4 Hydrogen)',
      '4 Neon'
    ]);
  });

  it('deduplicates Pro 4 Neon/4 Hydrogen into aliases, canonicalizes concrete IDs, and renders the live Web fallback pill without changing selection', async () => {
    localDom = new JSDOM(await readFile('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
    vi.stubGlobal('window', localDom.window);
    vi.stubGlobal('document', localDom.window.document);
    const proCatalog: GeminiModelCatalog = {
      state: 'ready',
      requestedAt: 100,
      observedAt: 200,
      models: [
        {
          id: 'neon',
          candidateId: 'g4-neon',
          modeId: 'pro-neon-mode',
          label: '4 Neon',
          generation: 4,
          nativeName: 'Neon',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: false,
          observedAt: 200
        },
        {
          id: 'hydrogen',
          candidateId: 'g4-hydrogen',
          modeId: 'pro-hydrogen-mode',
          label: '4 Hydrogen',
          generation: 4,
          nativeName: 'Hydrogen',
          accountTier: 'pro',
          supportsThinking: true,
          efforts: ['low', 'medium', 'high'],
          status: 'available',
          seeded: false,
          observedAt: 200
        }
      ]
    };
    Object.assign(localDom.window, {
      api: {
        getGeminiModels: vi.fn(async () => ({ ok: true, data: proCatalog })),
        onGeminiModelsChanged: () => () => undefined
      }
    });
    const mod = await import('../src/renderer/gemini-models.js');
    mod.initGeminiModels();
    mod.applyGeminiModels({ ui: {}, multiAgent: {}, goal: {} } as unknown as Config);
    await waitFor(() => expect(mod.getGeminiCatalogSnapshot().state).toBe('ready'));

    mod.setGeminiActiveSlot('slot-pro-1', 'pro');
    const choices = mod.geminiModelChoices();
    expect(choices.map(item => item.id)).toEqual(['gemini-flagship', 'gemini-fast']);
    expect(choices.map(item => item.label())).toEqual(['Gemini Flagship (4 Neon)', 'Gemini Fast (4 Hydrogen)']);

    // Saved/observed concrete 'neon' canonicalizes cleanly to 'gemini-flagship'.
    const select = localDom.window.document.getElementById('geminiComposerModel') as HTMLSelectElement;
    const label = localDom.window.document.getElementById('geminiComposerModelLabel')!;
    mod.applyGeminiComposerSessionModel('sess-pro:1', {
      model: 'neon',
      reasoningEffort: 'high',
      observedAt: 210
    });
    expect(select.value).toBe('gemini-flagship');
    expect(mod.geminiComposerConfirmedModel()).toEqual({ model: 'gemini-flagship', reasoningEffort: 'high' });
    expect(label.querySelector('.gemini-fallback-badge')).toBeNull();

    // Live Web fallback displays ' · Web: 4 Hydrogen' without switching <select> away from 'gemini-flagship'.
    mod.applyGeminiComposerSessionModel('sess-pro:1', {
      model: 'neon',
      reasoningEffort: 'high',
      observedAt: 210,
      nativeObserved: {
        model: 'hydrogen',
        fallbackReason: 'high_demand',
        observedAt: 250
      }
    });
    expect(select.value).toBe('gemini-flagship');
    expect(mod.geminiComposerConfirmedModel()).toEqual({ model: 'gemini-flagship', reasoningEffort: 'high' });
    const badge = label.querySelector<HTMLElement>('.gemini-fallback-badge');
    expect(badge).not.toBeNull();
    expect(badge!.dataset.geminiWebFallback).toBe('true');
    expect(badge!.textContent).toBe(' · Web: 4 Hydrogen');
    expect(badge!.title).toContain('4 Hydrogen');
    expect(badge!.title).toContain('high demand');
    expect(badge!.title).toContain('4 Neon');

    // Clearing fallback (or recovering to 4 Neon) removes the badge immediately.
    mod.applyGeminiComposerSessionModel('sess-pro:1', {
      model: 'neon',
      reasoningEffort: 'high',
      observedAt: 210,
      nativeObserved: {
        model: 'neon',
        observedAt: 280
      }
    });
    expect(label.querySelector('.gemini-fallback-badge')).toBeNull();
    expect(label.dataset.geminiWebFallback).toBeUndefined();

    // Re-trigger fallback, then verify manual selection clears the fallback indicator.
    mod.applyGeminiComposerSessionModel('sess-pro:1', {
      model: 'gemini-flagship',
      reasoningEffort: 'high',
      observedAt: 300,
      nativeObserved: {
        model: '4 Hydrogen',
        fallbackReason: 'picker_drift',
        observedAt: 300
      }
    });
    expect(label.querySelector<HTMLElement>('.gemini-fallback-badge')?.title).toContain('picker drift');
    select.value = 'gemini-fast';
    select.dispatchEvent(new localDom.window.Event('change', { bubbles: true }));
    expect(label.querySelector('.gemini-fallback-badge')).toBeNull();
  });

  it('renders provider-aware Gemini speaker labels, suppresses streaming cos_mcp JSON, and gates refreshChatEdits by toolCalls', async () => {
    const now = Date.now();
    let emitChanged: ((change?: unknown) => void) | undefined;
    const chatEditsCalls: Array<{ id: string; projectId: string }> = [];
    const sessions: any[] = [
      {
        id: 'session-gem-stream',
        conversationId: 'gem-stream-1',
        provider: 'gemini' as const,
        projectId: 'proj-1',
        title: 'Gemini Stream',
        createdAt: now - 5000,
        updatedAt: now - 1000,
        events: 3,
        turns: 1,
        toolCalls: 1,
        agents: [],
        tokens: 100,
        activeTurnId: 'turn-gem-1',
        chatIds: ['gem-stream-1']
      },
      {
        id: 'session-gpt-stream',
        conversationId: 'gpt-stream-1',
        provider: 'chatgpt' as const,
        title: 'GPT Stream',
        createdAt: now - 4000,
        updatedAt: now - 900,
        events: 2,
        turns: 1,
        toolCalls: 0,
        agents: [],
        tokens: 80,
        activeTurnId: 'turn-gpt-1',
        chatIds: ['gpt-stream-1']
      }
    ];
    const eventsBySession: Record<string, any[]> = {
      'session-gem-stream': [
        { seq: 1, time: now - 3000, source: 'extension', kind: 'turn_start', turnId: 'turn-gem-1' },
        {
          seq: 2,
          time: now - 2000,
          source: 'extension',
          kind: 'assistant_message',
          turnId: 'turn-gem-1',
          messageId: 'gem-tool-msg',
          state: 'streaming',
          final: false,
          message: { text: 'JSON\n{"cos_mcp":true,"surface":"core","name":"read"', truncated: false, chars: 50 }
        },
        {
          seq: 3,
          time: now - 1000,
          source: 'extension',
          kind: 'assistant_message',
          turnId: 'turn-gem-1',
          messageId: 'gem-prose-msg',
          state: 'streaming',
          final: false,
          message: { text: 'Working on it.\n\n', truncated: false, chars: 16 }
        }
      ],
      'session-gpt-stream': [
        { seq: 1, time: now - 2000, source: 'extension', kind: 'turn_start', turnId: 'turn-gpt-1' },
        {
          seq: 2,
          time: now - 1000,
          source: 'extension',
          kind: 'assistant_message',
          turnId: 'turn-gpt-1',
          messageId: 'gpt-prose-msg',
          state: 'streaming',
          final: false,
          message: { text: 'GPT streaming answer.\n\n', truncated: false, chars: 23 }
        }
      ]
    };

    const mounted = await mountChat(
      {},
      [],
      {
        listSessions: () => Promise.resolve({ ok: true, data: { sessions: structuredClone(sessions), activeId: 'session-gem-stream', pressure: [] } }),
        listProjects: () => Promise.resolve({ ok: true, data: [{ id: 'proj-1', name: 'GemForge', path: 'E:/Project/gemforge' }] }),
        listInputs: () => Promise.resolve({ ok: true, data: [] }),
        getSession: (id: string) =>
          Promise.resolve({
            ok: true,
            data: {
              summary: structuredClone(sessions.find(s => s.id === id) ?? sessions[0]),
              events: structuredClone(eventsBySession[id] ?? []),
              total: (eventsBySession[id] ?? []).length,
              nextFrom: (eventsBySession[id] ?? []).length + 1
            }
          }),
        getChatEdits: (id: string, projectId: string) => {
          chatEditsCalls.push({ id, projectId });
          return Promise.resolve({ ok: true, data: { rows: [], limited: false } });
        },
        onSessionChanged: (listener: (change?: unknown) => void) => {
          emitChanged = listener;
          return () => undefined;
        }
      }
    );

    const doc = mounted.window.document;
    const { openScheduledChat } = await import('../src/renderer/chat.js');
    await openScheduledChat('session-gem-stream');
    await waitFor(() => {
      const speakers = [...doc.querySelectorAll('#timeline .said > b')].map(node => node.textContent);
      expect(speakers).toEqual(['Gemini (partial)', 'Gemini (partial)']);
    });
    const timelineText = doc.getElementById('timeline')!.textContent ?? '';
    expect(timelineText).not.toContain('"cos_mcp"');
    expect(timelineText).toContain('Gemini requested local tools. This is not a final answer.');
    expect(timelineText).toContain('Working on it.');

    // Finalize Gemini messages -> speaker becomes 'Gemini'.
    eventsBySession['session-gem-stream'] = [
      eventsBySession['session-gem-stream']![0],
      {
        ...eventsBySession['session-gem-stream']![1],
        seq: 4,
        state: 'final',
        final: true,
        message: { text: 'JSON\n{"cos_mcp":true,"surface":"core","name":"read","arguments":{}}', truncated: false, chars: 66 }
      },
      {
        ...eventsBySession['session-gem-stream']![2],
        seq: 5,
        state: 'final',
        final: true,
        message: { text: 'Done reading.', truncated: false, chars: 13 }
      }
    ];
    sessions[0].updatedAt = now + 1000;
    sessions[0].events = 5;
    emitChanged?.({ sessionIds: ['session-gem-stream'] });
    await waitFor(() => {
      const speakers = [...doc.querySelectorAll('#timeline .said > b')].map(node => node.textContent);
      expect(speakers).toEqual(['Gemini', 'Gemini']);
    });

    // Mount the real Review dock panel so refreshChatEdits() hits api.getChatEdits().
    (doc.getElementById('rightDockToggle') as HTMLButtonElement).click();
    const reviewLauncher = [...doc.querySelectorAll<HTMLButtonElement>('#workDockRight .work-dock-launch button')]
      .find(button => button.textContent?.includes('Review'));
    expect(reviewLauncher).toBeDefined();
    reviewLauncher!.click();
    await waitFor(() => expect(chatEditsCalls.length).toBeGreaterThan(0));

    // Prose-only session:changed with unchanged toolCalls must NOT re-invoke getChatEdits()
    // even after the 400ms catalog refresh timer fires.
    const callsBeforeProsePush = chatEditsCalls.length;
    sessions[0].updatedAt = now + 2000;
    sessions[0].events = 6;
    emitChanged?.({ sessionIds: ['session-gem-stream'] });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(chatEditsCalls.length).toBe(callsBeforeProsePush);

    // Incrementing toolCalls MUST re-invoke getChatEdits().
    sessions[0].updatedAt = now + 3000;
    sessions[0].events = 7;
    sessions[0].toolCalls = 2;
    emitChanged?.({ sessionIds: ['session-gem-stream'] });
    await waitFor(() => expect(chatEditsCalls.length).toBeGreaterThan(callsBeforeProsePush));

    // ChatGPT session keeps 'ChatGPT (partial)' speaker label.
    await openScheduledChat('session-gpt-stream');
    await waitFor(() => {
      const speakers = [...doc.querySelectorAll('#timeline .said > b')].map(node => node.textContent);
      expect(speakers).toEqual(['ChatGPT (partial)']);
    });
  });

  it('shows Education Neon High only for the discovered student profile and returns its concrete model ID', async () => {
    localDom = new JSDOM(await readFile('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
    vi.stubGlobal('window', localDom.window);
    vi.stubGlobal('document', localDom.window.document);
    const studentSlot = 'slot-eeeeeeeeeeeeeeee';
    const studentCatalog: GeminiModelCatalog = { state: 'ready', requestedAt: 100, observedAt: 200, models: [
      { id: 'education-g4-neon', candidateId: 'g4-neon', modeId: 'edu-neon', label: '4 Neon', generation: 4,
        nativeName: 'Neon', accountTier: 'education', supportsThinking: true, efforts: ['high'], status: 'available', observedAt: 200,
        slots: { [studentSlot]: { status: 'available', modeId: 'edu-neon', observedAt: 200, efforts: ['high'] } } }
    ] };
    Object.assign(localDom.window, { api: {
      getGeminiModels: vi.fn(async () => ({ ok: true, data: studentCatalog })),
      onGeminiModelsChanged: () => () => undefined
    } });
    const mod = await import('../src/renderer/gemini-models.js');
    mod.initGeminiModels();
    mod.applyGeminiModels({ ui: {}, multiAgent: {}, goal: {} } as unknown as Config);
    await waitFor(() => expect(mod.getGeminiCatalogSnapshot().state).toBe('ready'));
    mod.setGeminiActiveSlot('slot-ffffffffffffffff', 'education');
    expect(mod.geminiModelChoices()).toEqual([]);
    expect(mod.geminiComposerConfirmedModel()).toBeNull();
    mod.setGeminiActiveSlot(studentSlot, 'education');
    expect(mod.geminiModelChoices().map(item => item.id)).toContain('education-g4-neon');
    expect(mod.geminiModelChoices().map(item => item.id)).not.toContain('neon');
    const select = localDom.window.document.getElementById('geminiComposerModel') as HTMLSelectElement;
    select.value = 'education-g4-neon';
    select.dispatchEvent(new localDom.window.Event('change', { bubbles: true }));
    expect(mod.geminiComposerConfirmedModel()).toEqual({ model: 'education-g4-neon', reasoningEffort: 'high' });
    mod.setGeminiActiveSlot('slot-ffffffffffffffff', 'education');
    expect(mod.geminiComposerConfirmedModel()).toBeNull();
  });

  it.each(['pro', 'ultra', 'education'] as const)('keeps requested High when the selected %s slot only proves Low', async (tier) => {
    localDom = new JSDOM(await readFile('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
    vi.stubGlobal('window', localDom.window);
    vi.stubGlobal('document', localDom.window.document);
    const a = 'slot-aaaaaaaaaaaaaaaa', b = 'slot-bbbbbbbbbbbbbbbb';
    const id = `${tier}-g4-neon`;
    const catalog: GeminiModelCatalog = { state: 'ready', requestedAt: 100, observedAt: 200, models: [{
      id, candidateId: 'g4-neon', modeId: 'mode-b', label: '4 Neon', generation: 4,
      nativeName: 'Neon', accountTier: tier, supportsThinking: true, efforts: ['low'], status: 'available', observedAt: 200,
      slots: {
        [a]: { status: 'available', modeId: 'mode-a', observedAt: 100, efforts: ['high'] },
        [b]: { status: 'available', modeId: 'mode-b', observedAt: 200, efforts: ['low'] }
      }
    }] };
    Object.assign(localDom.window, { api: {
      getGeminiModels: vi.fn(async () => ({ ok: true, data: catalog })),
      onGeminiModelsChanged: () => () => undefined
    } });
    const mod = await import('../src/renderer/gemini-models.js');
    mod.initGeminiModels();
    mod.applyGeminiModels({ ui: {}, multiAgent: {}, goal: {} } as unknown as Config);
    await waitFor(() => expect(mod.getGeminiCatalogSnapshot().state).toBe('ready'));
    mod.setGeminiActiveSlot(a, tier);
    const model = localDom.window.document.getElementById('geminiComposerModel') as HTMLSelectElement;
    const effort = localDom.window.document.getElementById('geminiComposerReasoning') as HTMLSelectElement;
    const expectedModel = tier === 'education' ? id : 'gemini-flagship';
    model.value = expectedModel;
    model.dispatchEvent(new localDom.window.Event('change', { bubbles: true }));
    expect(mod.geminiComposerConfirmedModel()).toEqual({ model: expectedModel, reasoningEffort: 'high' });
    mod.setGeminiActiveSlot(b, tier);
    expect(effort.value).toBe('high');
    expect(mod.geminiComposerConfirmedModel()).toBeNull();
    mod.setGeminiActiveSlot(a, tier);
    expect(mod.geminiComposerConfirmedModel()).toEqual({ model: expectedModel, reasoningEffort: 'high' });
  });
});
