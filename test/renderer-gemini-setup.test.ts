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
  expect(text(doc, 'folderStepLead')).toBe('File tools are limited to shared folders. Commands and Desktop can reach beyond them.');
  expect(text(doc, 'accessTitle')).toBe('Choose what GemForge agents can do');
  expect(text(doc, 'accessReadDesc')).toBe('Blocks file changes, commands and desktop control. Keeps existing read permissions.');
  expect(text(doc, 'tunnelStepLead')).toBe('Optional — only needed for hybrid ChatGPT workers (GemForge Core & Desktop). Gemini already runs Core, Desktop and Plugins locally.');
  expect(text(doc, 'chatgptStepLead')).toBe('Optional — create GemForge Core (and optional GemForge Desktop; GemForge Plugins is in the Plugins tab) in ChatGPT to enable hybrid GPT-6 workers.');
  expect(text(doc, 'readyLimitedCopy')).toBe('Review individual permissions in Workspace.');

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

it('M10 re-pair calls native approval for the selected existing slot only', async () => {
  const slot = 'slot-aaaaaaaaaaaaaaaa';
  const repair = vi.fn(async (_slot: string) => ({ ok: true as const, data: { state: 'awaiting-extension' as const, slotId: slot } }));
  const enroll = vi.fn();
  const revoke = vi.fn();
  const mounted = await mountSetup('gemini', { tunnelId: '', localMcpReady: true, multiAgent: false }, {
    geminiEnrollmentStatus: async () => ({ ok: true as const, data: {
      pro: true, ultra: false, education: false, paused: true, selectedSlot: slot,
      activeSlots: { pro: slot, ultra: null, education: null },
      slots: [{ id: slot, label: 'Pro 1', tier: 'pro', profile: 'Profile 8', active: true, valid: true, slotGeneration: 1 }]
    } }), repairGeminiEnrollment: repair, startGeminiEnrollment: enroll, revokeGeminiEnrollment: revoke
  });
  const doc = mounted.window.document;
  const button = doc.getElementById('geminiEnrollRepair') as HTMLButtonElement;
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  button.click();
  await vi.waitFor(() => expect(repair).toHaveBeenCalledExactlyOnceWith(slot));
  expect(enroll).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(text(doc, 'geminiEnrollStatus')).toContain('Keep admissions and workers paused'));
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
  expect(text(doc, 'folderStepLead')).toBe('File tools are limited to shared folders. Commands and Desktop can reach beyond them.');
  expect(text(doc, 'accessTitle')).toBe('Choose what ChatGPT can do');
  expect(text(doc, 'accessReadDesc')).toBe('Blocks file changes, commands and desktop control. Keeps existing read permissions.');
  expect(text(doc, 'tunnelStepLead')).toBe('A private line from ChatGPT to this app.');
  expect(text(doc, 'chatgptStepLead')).toBe('Create the Core plugin with the name and description below.');
  expect(text(doc, 'readyLimitedCopy')).toBe('Review individual permissions in Workspace.');

  expect((doc.querySelector('[data-step="tunnel"]') as HTMLElement).hidden).toBe(false);
  expect(stepDone(doc, 'tunnel')).toBe(false);
  expect(stepDone(doc, 'key')).toBe(false);
  expect(stepDone(doc, 'chatgpt')).toBe(false);
  expect(text(doc, 'readyTitle')).toBe('Almost there');
}, 60_000);

it('GF-06: Read only keeps current switches; explicitly turning off Desktop never adds file permissions', async () => {
  const mounted = await mountSetup('gemini', { tunnelId: '', localMcpReady: true, multiAgent: true });
  const doc = mounted.window.document;
  const initial = structuredClone(mounted.state);
  initial.config.ui.newChatProvider = 'gemini';
  initial.config.capabilities.search = false;
  mounted.push(initial);
  const action = doc.getElementById('readWithoutDesktop') as HTMLButtonElement;
  expect(action.textContent).toBe('Read only and turn off Desktop');
  // The ordinary card preserves Desktop reads, so its description must not label the stricter action.
  expect(action.getAttribute('aria-describedby')).not.toBe('accessReadDesc');
  expect(mounted.calls).toHaveLength(0);
  doc.querySelector<HTMLButtonElement>('[data-access="read"]')!.click();
  await vi.waitFor(() => expect(mounted.calls).toHaveLength(1));
  expect(mounted.calls[0].readOnly).toBe(true);
  expect(mounted.calls[0].capabilities).toEqual(initial.config.capabilities);
  expect(text(doc, 'accessNote')).toBe('Read-only mode. Desktop read permissions: View browser tabs and screen, Read clipboard.');
  expect(action.disabled).toBe(false);
  action.click();
  await vi.waitFor(() => expect(mounted.calls).toHaveLength(2));
  expect(mounted.calls[1].readOnly).toBe(true);
  expect(mounted.calls[1].capabilities).toEqual({
    ...initial.config.capabilities, screen: false, control: false, clipboardRead: false, clipboardWrite: false
  });
  expect(text(doc, 'accessNote')).toBe('Read-only mode. Desktop read permissions: off.');
  expect(doc.querySelector('#readyChecks .ready-check.is-limited')?.textContent).toBe(text(doc, 'accessNote'));
  expect(action.disabled).toBe(true);
  const { setLanguage } = await import('../src/renderer/i18n.js');
  setLanguage('vi');
  expect(action.textContent).toBe('Bật chế độ chỉ đọc và tắt Desktop');
  expect(text(doc, 'accessNote')).toBe('Chế độ chỉ đọc. Quyền đọc của Desktop: tắt.');
  setLanguage('en');
}, 60_000);

it('GF-06: shows only configured Desktop reads on the current host and does not save during state pushes', async () => {
  const mounted = await mountSetup('chatgpt', { tunnelId: '', localMcpReady: true, multiAgent: false });
  const doc = mounted.window.document;
  const next = structuredClone(mounted.state);
  next.config.readOnly = true;
  next.config.capabilities.screen = false;
  mounted.push(structuredClone(next));
  expect(text(doc, 'accessNote')).toBe('Read-only mode. Desktop read permissions: Read clipboard.');
  next.platform = { family: 'linux', desktopAutomation: false };
  next.config.capabilities.screen = true;
  mounted.push(structuredClone(next));
  expect(text(doc, 'accessNote')).toBe('Read-only mode. Desktop read permissions: View browser tabs and screen.');
  expect(mounted.calls).toHaveLength(0);
  (doc.getElementById('readWithoutDesktop') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(mounted.calls).toHaveLength(1));
  expect(mounted.calls[0].capabilities).toEqual({ ...next.config.capabilities, screen: false, control: false });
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
