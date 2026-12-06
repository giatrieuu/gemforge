/**
 * Supported chat providers. Provider identity belongs to the durable local session, not a route id.
 *
 * `BROWSER_PROVIDERS` (`['chatgpt', 'gemini']`) run inside paired browser tabs via the companion
 * extension. `'agy'` runs as an isolated local Antigravity CLI (`agy`) subprocess and MUST NEVER
 * enter browser URL construction, browser outbox polling, or Chrome profile routing.
 */
export const BROWSER_PROVIDERS = ['chatgpt', 'gemini'] as const;
export type BrowserProvider = (typeof BROWSER_PROVIDERS)[number];

export const CHAT_PROVIDERS = ['chatgpt', 'gemini', 'agy'] as const;
export type ChatProvider = (typeof CHAT_PROVIDERS)[number];

export const DEFAULT_PRIME_ROTATION_ORDER: readonly ChatProvider[] = ['gemini', 'agy', 'chatgpt'] as const;

export function isBrowserProvider(value: unknown): value is BrowserProvider {
  return value === 'chatgpt' || value === 'gemini';
}

export function isAgyProvider(value: unknown): value is 'agy' {
  return value === 'agy';
}

export function normalizeChatProvider(value: unknown): ChatProvider {
  if (value === 'gemini') return 'gemini';
  if (value === 'agy') return 'agy';
  return 'chatgpt';
}

export function normalizeBrowserProvider(value: unknown): BrowserProvider {
  return value === 'gemini' ? 'gemini' : 'chatgpt';
}

export function normalizePrimeRotationOrder(value: unknown): ChatProvider[] {
  const seen = new Set<ChatProvider>();
  const out: ChatProvider[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if ((item === 'gemini' || item === 'chatgpt' || item === 'agy') && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  for (const fallback of DEFAULT_PRIME_ROTATION_ORDER) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      out.push(fallback);
    }
  }
  return out;
}

export function providerDisplayName(provider: ChatProvider): string {
  if (provider === 'gemini') return 'Gemini';
  if (provider === 'agy') return 'AGY';
  return 'ChatGPT';
}

export function newChatUrl(provider: BrowserProvider = 'chatgpt'): string {
  return provider === 'gemini' ? 'https://gemini.google.com/app' : 'https://chatgpt.com/';
}

export function conversationUrl(provider: BrowserProvider, conversationId: string): string {
  const id = encodeURIComponent(conversationId);
  return provider === 'gemini'
    ? `https://gemini.google.com/app/${id}`
    : `https://chatgpt.com/c/${id}`;
}
