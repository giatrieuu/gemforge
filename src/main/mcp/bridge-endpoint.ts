import type { SurfaceId } from './surfaces.js';
import type { PluginToolSchema } from '../../shared/plugin-refresh.js';

export type BridgeMcpPublication = (
  surface: SurfaceId,
  observe: (connectorName: string, version: string, instructions: string, tools: PluginToolSchema[]) => void
) => void;

export type BridgeMcpCallTool = (
  surface: SurfaceId,
  name: string,
  args: Record<string, unknown>,
  options: { requestId: string; signal?: AbortSignal }
) => Promise<Record<string, unknown>>;

export interface McpEndpointPublication {
  urls: Partial<Record<SurfaceId, string>>;
  publication: BridgeMcpPublication | null;
  callTool?: BridgeMcpCallTool;
}

/** The currently admitted local MCP endpoint, published by the connection owner. */
let urls: Partial<Record<SurfaceId, string>> | null = null;
let publication: BridgeMcpPublication | null = null;
let publishedCallTool: BridgeMcpCallTool | null = null;
let localBridgeToken: string | null = null;

/** Live local MCP surface URL -> direct in-process tool dispatcher registered by startMcpServer(). */
const localCallToolsByUrl = new Map<string, BridgeMcpCallTool>();

export function registerLocalMcpCallTool(
  surfaceUrls: Partial<Record<SurfaceId, string>>,
  callTool: BridgeMcpCallTool
): () => void {
  const registered: string[] = [];
  for (const url of Object.values(surfaceUrls)) {
    if (typeof url === 'string' && url.length > 0) {
      localCallToolsByUrl.set(url, callTool);
      registered.push(url);
    }
  }
  return () => {
    for (const url of registered) {
      if (localCallToolsByUrl.get(url) === callTool) {
        localCallToolsByUrl.delete(url);
      }
    }
  };
}

export function publishBridgeMcpEndpoint(
  next: Partial<Record<SurfaceId, string>> | null,
  nextPublication: BridgeMcpPublication | null = null,
  nextCallTool: BridgeMcpCallTool | null = null
): void {
  urls = next ? { ...next } : null;
  publication = next ? nextPublication : null;
  publishedCallTool = next ? nextCallTool : null;
}

export function bridgeMcpEndpointUrl(surface: SurfaceId): string | null {
  return urls?.[surface] ?? null;
}

export function bridgeMcpEndpointUrls(): Partial<Record<SurfaceId, string>> | null {
  return urls ? { ...urls } : null;
}

export function bridgeMcpPublication(): BridgeMcpPublication | null {
  return publication;
}

/**
 * Returns the currently published local MCP endpoint metadata.
 * When `surface` (and optional `endpointUrl`) is supplied, `callTool` is returned only if an
 * explicit in-process dispatcher was published or `startMcpServer()` registered that exact URL —
 * custom mock HTTP test endpoints seamlessly resolve without `callTool` and use HTTP JSON-RPC.
 */
export function publishedMcpEndpoint(surface?: SurfaceId, endpointUrl?: string): McpEndpointPublication | null {
  if (!urls) return null;
  let resolvedCallTool: BridgeMcpCallTool | undefined = publishedCallTool ?? undefined;
  if (!resolvedCallTool) {
    if (surface !== undefined) {
      const targetUrl = endpointUrl ?? urls[surface];
      if (targetUrl && urls[surface] === targetUrl) {
        resolvedCallTool = localCallToolsByUrl.get(targetUrl);
      }
    } else {
      const urlList = Object.values(urls).filter((u): u is string => typeof u === 'string' && u.length > 0);
      if (urlList.length > 0) {
        const first = localCallToolsByUrl.get(urlList[0]!);
        if (first && urlList.every((u) => localCallToolsByUrl.get(u) === first)) {
          resolvedCallTool = first;
        }
      }
    }
  }
  return {
    urls: { ...urls },
    publication,
    ...(resolvedCallTool ? { callTool: resolvedCallTool } : {})
  };
}

/** The server-owned credential used only between the paired bridge and local MCP server. */
export function publishLocalBridgeToken(token: string | null): void {
  localBridgeToken = token;
}

export function localBridgeHeaders(): Record<string, string> {
  return localBridgeToken ? { 'x-local-mcp-bridge': localBridgeToken } : {};
}
