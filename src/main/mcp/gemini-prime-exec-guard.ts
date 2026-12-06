/**
 * Per-request policy guard for Gemini Prime read-only `core.exec`.
 *
 * Registered by the local HTTP bridge (`bridge.ts`) around an admitted
 * `core.exec` call (`cosmcp_...`) and consumed inside `codeModeHandler` so
 * QuickJS only sees allowed read-only Core tools and revalidates live authority
 * before every nested child dispatch. ChatGPT connector `exec` never uses this.
 */

export interface GeminiPrimeExecGuard {
  allowedTools: ReadonlySet<string>;
  validateChild: (name: string, args: unknown) => Promise<string | null> | string | null;
  signal?: AbortSignal;
}

const activeGuards = new Map<string, GeminiPrimeExecGuard>();

export function registerGeminiPrimeExecGuard(requestId: string, guard: GeminiPrimeExecGuard): () => void {
  activeGuards.set(requestId, guard);
  return () => {
    if (activeGuards.get(requestId) === guard) activeGuards.delete(requestId);
  };
}

export function getGeminiPrimeExecGuard(requestId: string | null | undefined): GeminiPrimeExecGuard | null {
  if (!requestId) return null;
  return activeGuards.get(requestId) ?? null;
}
