/** One browser startup owner for explicit work and durable recovery. */
import { bridgeStatus, browserWakeConnected } from './bridge.js';
import { isPreferredBrowserRunning, openInPreferredBrowser } from './browser.js';
import { getConfig } from './config.js';
import { splitGeminiExtensionBuild } from './extension-path.js';
import { wakeBrowserWork } from './browser-wake.js';

let waking: { lastSeenAt: number | null; selected: string; work: Promise<void>; failed: boolean; finished: boolean } | null = null;
/** One browser startup per absence episode, shared by authored sends, discovery and owed recovery. */
export async function wakeBrowserUrl(url: string, retry = false, backgroundStartup = false,
  authority?: { current(): boolean | Promise<boolean> }): Promise<void> {
  if (authority && !await authority.current()) return;
  // The OS/default-profile launcher cannot prove the enrolled Gemini account.
  // All Gemini tiers use the existing authenticated companion's one tab owner.
  if (url.startsWith('https://gemini.google.com/')) { wakeBrowserWork(); return; }
  const browser = await bridgeStatus();
  if (browserWakeConnected()) { waking = null; return; }
  const selected = getConfig().ui.chatBrowser ?? 'chrome';
  // Even a stopped Chrome opens its last profile. Leave ChatGPT work for the
  // ordinary companion when this installation has a separate Gemini profile.
  if (selected === 'chrome' && url.startsWith('https://chatgpt.com/') && splitGeminiExtensionBuild()) return;
  // The companion can be missing because its protocol is incompatible or MV3 is
  // suspended. Only process absence permits an OS launch; forwarding a URL to
  // an existing Chrome process can activate it even with minimized startup flags.
  const prior = waking;
  const absent = await isPreferredBrowserRunning() === false;
  // The process query yields. Off, a collected reply or a new navigation can revoke
  // the exact recovery meanwhile; a missing socket alone never proves Chrome exited.
  if (authority && !await authority.current()) return;
  // Both the process probe and durable recovery validation may yield.
  if (selected !== (getConfig().ui.chatBrowser ?? 'chrome')) return;
  if (browserWakeConnected()) { waking = null; return; }
  if (!absent) return;
  if (retry && waking === prior && (waking?.failed || waking?.finished)) waking = null;
  // Until the extension registers, another explicit send belongs to the same startup.
  // A changed browser choice starts a distinct attempt without adopting the old family.
  if (waking?.lastSeenAt === browser.lastSeenAt && waking.selected === selected) return waking.work;
  const work = (async () => {
    await (backgroundStartup ? openInPreferredBrowser(url, { backgroundStartup: true }) : openInPreferredBrowser(url));
  })();
  const attempt = { lastSeenAt: browser.lastSeenAt, selected, work, failed: false, finished: false };
  waking = attempt;
  try { await work; } catch (error) { attempt.failed = true; throw error; } finally { attempt.finished = true; }
}
export function resetBrowserStartupForTests(): void { waking = null; }
