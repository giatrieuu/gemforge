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
      expect([...select.options].map(opt => opt.value)).toContain('pro-g5-oxygen');
    });

    const doc = localDom.window.document;
    const select = doc.getElementById('geminiComposerModel') as HTMLSelectElement;
    const values = [...select.options].map(opt => opt.value);
    expect(values.slice(0, 4)).toEqual(['gemini-flagship', 'gemini-fast', 'pro-g5-oxygen', 'pro-ng-flash']);
    expect(values).toContain('neon');
    expect(values).toContain('hydrogen');
    expect(values).toContain('carbon');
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
      'carbon',
      'ultra-g4-hydrogen',
      'ultra-g4-neon'
    ]);
    expect(choices.map(item => item.label())).toEqual([
      'Gemini Flagship (4 Carbon)',
      'Gemini Fast (4 Hydrogen)',
      '4 Carbon',
      '4 Hydrogen',
      '4 Neon'
    ]);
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
    model.value = id;
    model.dispatchEvent(new localDom.window.Event('change', { bubbles: true }));
    expect(mod.geminiComposerConfirmedModel()).toEqual({ model: id, reasoningEffort: 'high' });
    mod.setGeminiActiveSlot(b, tier);
    expect(effort.value).toBe('high');
    expect(mod.geminiComposerConfirmedModel()).toBeNull();
    mod.setGeminiActiveSlot(a, tier);
    expect(mod.geminiComposerConfirmedModel()).toEqual({ model: id, reasoningEffort: 'high' });
  });
});
