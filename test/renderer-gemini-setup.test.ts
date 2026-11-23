import { expect, it, vi } from 'vitest';
import { mountChat } from './renderer-state.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), newTab: vi.fn(() => null),
  tabs: vi.fn(() => []), selectTab: vi.fn(), closeTab: vi.fn()
}) }));
// Native animation/media APIs are covered by pet DOM and real Electron tests.
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));

type Provider = 'gemini' | 'chatgpt';

/** A setup whose browser extension is paired and current, with one shared folder. */
async function mountSetup(
  provider: Provider,
  options: { tunnelId: string; localMcpReady: boolean; multiAgent: boolean },
  apiOverrides: Record<string, (...args: any[]) => any> = {}
) {
  vi.resetModules();
  const mounted = await mountChat({}, [], apiOverrides);
  const next = structuredClone(mounted.state);
  next.config.ui = { ...next.config.ui, newChatProvider: provider, chatBrowser: 'chrome' };
  next.config.tunnel = { ...next.config.tunnel, tunnelId: options.tunnelId };
  next.config.multiAgent = { ...next.config.multiAgent, enabled: options.multiAgent };
  next.status = { ...next.status, localMcpReady: options.localMcpReady };
  next.bridge = {
    ...next.bridge, running: true, paired: true, present: true,
    externalExtension: { present: true, version: next.update.current, lastSeenAt: Date.now(), signedIn: null }
  };
  mounted.push(next);
  return mounted;
}

const text = (doc: Document, id: string) => doc.getElementById(id)!.textContent;
const stepDone = (doc: Document, name: string) => doc.querySelector(`[data-step="${name}"]`)!.classList.contains('is-done');

it('leads Setup with Gemini Prime and finishes on the local bridge without a tunnel id', async () => {
  const mounted = await mountSetup('gemini', { tunnelId: '', localMcpReady: true, multiAgent: true });
  const doc = mounted.window.document;

  expect(text(doc, 'setupSubtitle')).toBe('Connect your workspace to Gemini and optional ChatGPT sub-agents.');
  expect(text(doc, 'browserPhaseLocationLabel')).toBe('Where Gemini & workers run');
  expect(text(doc, 'browserLocationTitle')).toBe('Where should Gemini & workers run?');
  expect(text(doc, 'extensionStepChatGpt')).toBe('Open Gemini in Chrome');
  expect(text(doc, 'openProviderBrowserLabel')).toBe('Open Gemini');
  expect(text(doc, 'openGeminiPairLabel')).toBe('Pair Gemini Chrome profile');
  expect(doc.getElementById('openGeminiPairSettings')!.hidden).toBe(false);
  expect(text(doc, 'folderStepLead')).toBe('GemForge agents can only work inside the folders you share.');
  expect(text(doc, 'accessTitle')).toBe('Choose what GemForge agents can do');
  expect(text(doc, 'accessReadDesc')).toBe("Read and search files. Agents can't change anything or run commands.");
  expect(text(doc, 'tunnelStepLead')).toBe('Optional — only needed for hybrid ChatGPT workers (GemForge Core & Desktop). Gemini already runs Core, Desktop and Plugins locally.');
  expect(text(doc, 'chatgptStepLead')).toBe('Optional — create GemForge Core (and optional GemForge Desktop; GemForge Plugins is in the Plugins tab) in ChatGPT to enable hybrid GPT-6 workers.');
  expect(text(doc, 'readyLimitedCopy')).toBe("Access is limited, so Gemini can't edit files or run commands. If you change your mind, choose Full access in Setup's Access step, or turn permissions on in Workspace.");

  // The optional hybrid-worker steps stay on screen but do not hold Setup back.
  for (const name of ['tunnel', 'key', 'chatgpt']) {
    expect((doc.querySelector(`[data-step="${name}"]`) as HTMLElement).hidden).toBe(false);
    expect(stepDone(doc, name)).toBe(true);
  }
  for (const name of ['browser', 'folder', 'access', 'connect']) expect(stepDone(doc, name)).toBe(true);
  expect(text(doc, 'readyTitle')).toBe('You’re all set!');

  // Once a tunnel id is entered, the hybrid steps are judged again.
  const withTunnel = structuredClone(mounted.state);
  withTunnel.config.ui = { ...withTunnel.config.ui, newChatProvider: 'gemini', chatBrowser: 'chrome' };
  withTunnel.config.multiAgent = { ...withTunnel.config.multiAgent, enabled: true };
  withTunnel.config.tunnel = { ...withTunnel.config.tunnel, tunnelId: 'tunnel_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
  withTunnel.status = { ...withTunnel.status, localMcpReady: true };
  withTunnel.bridge = {
    ...withTunnel.bridge, running: true, paired: true, present: true,
    externalExtension: { present: true, version: withTunnel.update.current, lastSeenAt: Date.now(), signedIn: null }
  };
  mounted.push(withTunnel);
  expect(stepDone(doc, 'key')).toBe(false);
  expect(text(doc, 'readyTitle')).toBe('Almost there');
}, 60_000);

it('opens Gemini pairing in Appearance from the browser step', async () => {
  const mounted = await mountSetup('gemini', { tunnelId: '', localMcpReady: true, multiAgent: false });
  const doc = mounted.window.document;
  doc.getElementById('openGeminiPairSettings')!.click();
  expect(doc.querySelector('.panel.is-active')?.getAttribute('data-panel')).toBe('appearance');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(doc.activeElement?.id).toBe('geminiEnrollStart');
}, 60_000);

it('keeps the ChatGPT wording and still requires the tunnel for ChatGPT', async () => {
  const mounted = await mountSetup('chatgpt', { tunnelId: '', localMcpReady: true, multiAgent: false });
  const doc = mounted.window.document;

  expect(text(doc, 'setupSubtitle')).toBe('Connect your workspace to ChatGPT.');
  expect(text(doc, 'browserPhaseLocationLabel')).toBe('Where ChatGPT runs');
  expect(text(doc, 'browserLocationTitle')).toBe('Where should ChatGPT run?');
  expect(text(doc, 'extensionStepChatGpt')).toBe('Open ChatGPT in Chrome');
  expect(text(doc, 'openProviderBrowserLabel')).toBe('Open ChatGPT');
  expect(doc.getElementById('openGeminiPairSettings')!.hidden).toBe(true);
  expect(text(doc, 'folderStepLead')).toBe('ChatGPT can only work inside the folders you share.');
  expect(text(doc, 'accessTitle')).toBe('Choose what ChatGPT can do');
  expect(text(doc, 'accessReadDesc')).toBe("Read and search files. ChatGPT can't change anything or run commands.");
  expect(text(doc, 'tunnelStepLead')).toBe('A private line from ChatGPT to this app.');
  expect(text(doc, 'chatgptStepLead')).toBe('Create the Core plugin with the name and description below.');
  expect(text(doc, 'readyLimitedCopy')).toBe("Access is limited, so ChatGPT can't edit files or run commands. If you change your mind, choose Full access in Setup's Access step, or turn permissions on in Workspace.");

  expect((doc.querySelector('[data-step="tunnel"]') as HTMLElement).hidden).toBe(false);
  expect(stepDone(doc, 'tunnel')).toBe(false);
  expect(stepDone(doc, 'key')).toBe(false);
  expect(stepDone(doc, 'chatgpt')).toBe(false);
  expect(text(doc, 'readyTitle')).toBe('Almost there');
}, 60_000);

it('opens Gemini in the chosen external browser from the install stage', async () => {
  const opened: Array<{ browser: string; page: string }> = [];
  const openSetupBrowser = vi.fn((browser: string, page: string) => {
    opened.push({ browser, page });
    return Promise.resolve({ ok: true as const, data: true });
  });

  const geminiMounted = await mountSetup('gemini', { tunnelId: '', localMcpReady: true, multiAgent: false }, { openSetupBrowser });
  geminiMounted.window.document.getElementById('openChatGptBrowser')!.click();
  expect(opened).toEqual([{ browser: 'chrome', page: 'gemini' }]);

  const chatgptMounted = await mountSetup('chatgpt', { tunnelId: '', localMcpReady: true, multiAgent: false }, { openSetupBrowser });
  chatgptMounted.window.document.getElementById('openChatGptBrowser')!.click();
  expect(opened).toEqual([
    { browser: 'chrome', page: 'gemini' },
    { browser: 'chrome', page: 'chatgpt' }
  ]);
}, 60_000);
