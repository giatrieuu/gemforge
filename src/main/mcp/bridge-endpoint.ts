import type { SurfaceId } from './surfaces.js';
import type { PluginToolSchema } from '../../shared/plugin-refresh.js';

export type BridgeMcpPublication = (
  surface: SurfaceId,
  observe: (connectorName: string, version: string, instructions: string, tools: PluginToolSchema[]) => void
) => void;

/** The currently admitted local MCP endpoint, published by the connection owner. */
let urls: Partial<Record<SurfaceId, string>> | null = null;
let publication: BridgeMcpPublication | null = null;
let localBridgeToken: string | null = null;

export function publishBridgeMcpEndpoint(
  next: Partial<Record<SurfaceId, string>> | null,
  nextPublication: BridgeMcpPublication | null = null
): void {
  urls = next ? { ...next } : null;
  publication = next ? nextPublication : null;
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

/** The server-owned credential used only between the paired bridge and local MCP server. */
export function publishLocalBridgeToken(token: string | null): void {
  localBridgeToken = token;
}

export function localBridgeHeaders(): Record<string, string> {
  return localBridgeToken ? { 'x-local-mcp-bridge': localBridgeToken } : {};
}
