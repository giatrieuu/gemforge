/**
 * Builds the MCP server for one surface.
 *
 * There is no "the" tool list any more. Each connector is its own server with its own
 * `tools/list`, because that list is the unit ChatGPT discovers: a no-query discovery pull
 * returns everything one server advertises, so the only real way to bound what a
 * conversation can be handed is to publish less per server (`docs/tool-surface.md` §6.4).
 *
 * The invariant this file enforces is that the boundary is *real*. A server registers the
 * tools its surface names and nothing else, so a Core server has no handler for `computer`
 * and answers a call for it with an unknown-tool error from the protocol layer itself.
 * There is no hidden acceptance of names a server did not advertise, and there is no
 * merged list — those would both be ways of claiming a separation the product does not have.
 */

import { McpServer } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import { toolSchemaJson } from './tool-declarations.js';
import type { PluginToolSchema } from '../../shared/plugin-refresh.js';
import { createRegistrar, type SurfaceRegistrar, type ToolContext, type ToolResult } from './kernel.js';
import { registerCoreTools } from './tools-core.js';
import { registerDesktopTools } from './tools-desktop.js';
import { registerPluginTools } from './tools-plugins.js';
import { registerCodeMode } from './code-mode-tool.js';
import { getGeminiPrimeExecGuard } from './gemini-prime-exec-guard.js';
import { inboundIsLocalBridge } from './inbound.js';
import { GEMINI_PRIME_EXEC_READONLY_TOOLS } from '../session/gemini-prime-instructions.js';
import { getConfig } from '../config.js';
import { surfaceDefinition, type SurfaceId } from './surfaces.js';
import { serverInstructions } from './instructions.js';
import { APP_VERSION } from './../version.js';
import { toVirtualPath } from '../sandbox.js';
import { logWarn } from '../logger.js';
import { withManagedSkills } from '../skill-access.js';

/**
 * The resource and prompt catalogs, which no surface has, answered as empty lists (#1557).
 * ChatGPT enrolls a new connector with MCP revision 2026-07-28 and asks for resources as well.
 * In that revision the SDK answers a method that has no handler with HTTP 404 (-32601), and
 * ChatGPT then fails the whole enrollment with HTTP 424, so the connector could not be added.
 */
function answerEmptyCatalogs(server: McpServer): void {
  server.server.setRequestHandler('resources/list', async () => ({ resources: [] }));
  server.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }));
  server.server.setRequestHandler('prompts/list', async () => ({ prompts: [] }));
}

let nestedRegistrarBuildCount = 0;
let nestedRegistrarCacheEnabled = true;
export function getNestedRegistrarBuildCountForTest(): number { return nestedRegistrarBuildCount; }
export function resetNestedRegistrarBuildCountForTest(): void { nestedRegistrarBuildCount = 0; }
export function setNestedRegistrarCacheEnabledForTest(enabled: boolean): void { nestedRegistrarCacheEnabled = enabled; }

function nestedContextKey(ctx: ToolContext): { config: ReturnType<typeof getConfig>; key: string } {
  return {
    config: getConfig(),
    key: JSON.stringify({
      readOnly: ctx.readOnly,
      privacyScreenshots: ctx.privacyScreenshots ?? null,
      sessionTools: ctx.sessionTools ?? null,
      agentTools: ctx.agentTools ?? null,
      exposedSessionTools: ctx.exposedSessionTools ?? null,
      exposedAgentTools: ctx.exposedAgentTools ?? null,
      exposedFinishTool: ctx.exposedFinishTool ?? null,
      exposedUserRequests: ctx.exposedUserRequests ?? null,
      exposedFind: ctx.exposedFind ?? null,
      exposedLinuxDesktop: ctx.exposedLinuxDesktop ?? null,
      setupProfileId: ctx.setupProfileId ?? null,
      caps: ctx.caps,
      exposedCaps: ctx.exposedCaps ?? null,
      roots: ctx.roots.map(r => [
        r.name,
        r.path,
        r.remote ? [r.remote.host, r.remote.port ?? null, r.remote.path] : null
      ])
    })
  };
}

export function toolContextCacheKey(ctx: ToolContext): { config: ReturnType<typeof getConfig>; key: string } {
  return nestedContextKey(ctx);
}

function wireCodeMode(
  registrar: SurfaceRegistrar,
  surface: SurfaceId,
  liveContext: () => ToolContext
): void {
  let cachedNested: { config: ReturnType<typeof getConfig>; key: string; reg: ReturnType<typeof createRegistrar> } | null = null;
  let cachedExtraFind: { config: ReturnType<typeof getConfig>; key: string; reg: ReturnType<typeof createRegistrar> } | null = null;
  const getNestedRegistrar = (exposedFind = false): ReturnType<typeof createRegistrar> => {
    const raw = liveContext();
    const effective = surface === 'core' ? withManagedSkills(raw) : raw;
    const targetCtx = exposedFind ? { ...effective, exposedFind: true } : effective;
    const stamp = nestedContextKey(targetCtx);
    const slot = exposedFind ? cachedExtraFind : cachedNested;
    if (nestedRegistrarCacheEnabled && slot && slot.config === stamp.config && slot.key === stamp.key) return slot.reg;
    nestedRegistrarBuildCount++;
    const nested = createRegistrar(null, targetCtx, surface);
    if (surface === 'core') registerCoreTools(nested);
    else registerDesktopTools(nested);
    if (nestedRegistrarCacheEnabled) {
      const next = { config: stamp.config, key: stamp.key, reg: nested };
      if (exposedFind) cachedExtraFind = next;
      else cachedNested = next;
    }
    return nested;
  };
  registerCodeMode(registrar, (name, args, parent, childSignal) => {
    // Reuse the same registration/validation/handler authority, memoized only while
    // getConfig() identity, caps, and approved roots remain identical across child calls.
    return getNestedRegistrar(false).invokeNested(name, args, parent, childSignal);
  }, {
    windowsDesktop: surface === 'desktop' && process.platform === 'win32',
    surface,
    ...(surface === 'core' ? {
      extraLocalBridgeTools: () => {
        if (registrar.descriptions().some(tool => tool.name === 'find')) return [];
        const live = liveContext();
        if (!live.caps.search) return [];
        const probe = getNestedRegistrar(true);
        const findDesc = probe.descriptions().find(tool => tool.name === 'find');
        if (!findDesc) return [];
        return [{
          description: findDesc,
          invoke: (args, parent) => getNestedRegistrar(true).invokeNested('find', args, parent)
        }];
      },
      resolveChildPolicy: (parent) => {
        if (!inboundIsLocalBridge()) return null;
        const execGuard = getGeminiPrimeExecGuard(parent.caller.requestId);
        if (!execGuard) return null;
        return {
          allowedTools: execGuard.allowedTools,
          ...(execGuard.signal ? { signal: execGuard.signal } : {}),
          validateChild: async (name, args) => {
            const reason = await execGuard.validateChild(name, args);
            if (reason !== null) return reason;
            if (!GEMINI_PRIME_EXEC_READONLY_TOOLS.has(name)) {
              return `${name} is not permitted in Gemini Prime read-only exec.`;
            }
            const live = liveContext();
            const sessionLive = live.sessionTools ?? getConfig().sessions.record;
            const permitted =
              name === 'read' ? (live.caps.read || live.caps.browse || live.caps.metadata) :
              name === 'find' ? live.caps.search :
              name === 'view_image' ? live.caps.read :
              name === 'read_session_document' ? (live.caps.read && sessionLive) :
              name === 'inspect_session_document' ? (live.caps.read && sessionLive && getConfig().ui.geminiContextMode === true) :
              false;
            return permitted ? null : `${name} is disabled under current permissions.`;
          }
        };
      }
    } : {})
  });
}

function projectDirectToolResult(result: ToolResult): ToolResult {
  const sc = result.structuredContent;
  if (sc !== undefined && (typeof sc !== 'object' || sc === null || Array.isArray(sc))) {
    const content = Array.isArray(result.content) && result.content.length > 0
      ? result.content
      : [{ type: 'text' as const, text: JSON.stringify(sc) }];
    return { ...result, content, structuredContent: { result: sc } };
  }
  return result;
}

export interface DirectSurfaceDispatcher {
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>>;
}

/**
 * Builds a direct in-process tool dispatcher for one surface without constructing `McpServer`
 * or rebuilding server instructions. Preserves exact Zod input validation, `kernel.ts` `dispatch`
 * hooks (identity, permissions, secrets shield, recorder, cancellation), and code-mode wiring.
 */
export function createDirectSurfaceDispatcher(
  ctx: ToolContext,
  surface: SurfaceId,
  liveContext: () => ToolContext = () => ctx
): DirectSurfaceDispatcher {
  if (surface === 'plugins') {
    let toolsCallHandler: ((
      request: { params: { name: string; arguments?: Record<string, unknown> } },
      context: { sessionId?: string; mcpReq?: { signal?: AbortSignal } }
    ) => Promise<unknown>) | null = null;
    const fakeServer = {
      server: {
        setRequestHandler(method: string, handler: typeof toolsCallHandler) {
          if (method === 'tools/call') toolsCallHandler = handler;
        },
        projectCallToolResult(result: ToolResult) {
          return projectDirectToolResult(result);
        }
      }
    } as unknown as McpServer;
    registerPluginTools(fakeServer, ctx.setupProfileId ?? null);
    return {
      async callTool(name, args, signal) {
        if (!toolsCallHandler) {
          return { error: { code: -32601, message: `Tool ${name} not found` } };
        }
        try {
          const result = await toolsCallHandler(
            { params: { name, arguments: args ?? {} } },
            { sessionId: undefined, mcpReq: { signal } }
          );
          return { result };
        } catch (error) {
          return {
            result: {
              content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
              isError: true
            }
          };
        }
      }
    };
  }

  if (surface === 'core') ctx = withManagedSkills(ctx);
  type RegisteredExecutor = (
    args: unknown,
    mcpCtx?: { sessionId?: string; mcpReq?: { signal?: AbortSignal } }
  ) => Promise<ToolResult>;
  const schemas = new Map<string, z.ZodType>();
  const executors = new Map<string, RegisteredExecutor>();
  const collector = {
    registerTool(name: string, _config: unknown, cb: RegisteredExecutor) {
      executors.set(name, cb);
    }
  } as unknown as McpServer;
  const registrar = createRegistrar(collector, ctx, surface, (name, config) => {
    schemas.set(name, config.inputSchema);
  });
  if (surface === 'core') registerCoreTools(registrar);
  else registerDesktopTools(registrar);
  wireCodeMode(registrar, surface, liveContext);

  return {
    async callTool(name, args, signal) {
      const execute = executors.get(name);
      const inputSchema = schemas.get(name);
      if (!execute || !inputSchema) {
        return { error: { code: -32601, message: `Tool ${name} not found` } };
      }
      const parsed = await inputSchema.safeParseAsync(args ?? {});
      if (!parsed.success) {
        const details = parsed.error.issues.slice(0, 5).map(issue =>
          `${issue.path.map(String).join('.').slice(0, 80) || 'arguments'}: ${issue.message.slice(0, 300)}`
        ).join('; ');
        return {
          result: {
            content: [{ type: 'text', text: `Input validation error: Invalid arguments for tool ${name}: ${details}` }],
            isError: true
          }
        };
      }
      try {
        const result = await execute(parsed.data, signal ? { sessionId: undefined, mcpReq: { signal } } : undefined);
        return { result: projectDirectToolResult(result) };
      } catch (error) {
        return {
          result: {
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
            isError: true
          }
        };
      }
    }
  };
}

export function buildServer(
  ctx: ToolContext,
  surface: SurfaceId,
  observe?: (connectorName: string, version: string, instructions: string, tools: PluginToolSchema[]) => void,
  liveContext: () => ToolContext = () => ctx,
  precomputedInstructions?: string
): McpServer {
  if (surface === 'core') ctx = withManagedSkills(ctx);
  const definition = surfaceDefinition(surface);
  const instructions = precomputedInstructions ?? serverInstructions(ctx, surface);
  const server = new McpServer(
    { name: definition.serverName, version: APP_VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions }
  );
  answerEmptyCatalogs(server);

  const tools: PluginToolSchema[] = [];
  if (surface === 'plugins') {
    const declarations = registerPluginTools(server, ctx.setupProfileId ?? null);
    observe?.(definition.connectorName, APP_VERSION, instructions, declarations);
    return server;
  }
  const registrar = createRegistrar(server, ctx, surface, observe ? (name, config) => {
    // Match the SDK's Standard Schema conversion target and object-root normalization.
    const schema = toolSchemaJson(config.inputSchema);
    tools.push({ name, description: config.description, inputSchema: { type: 'object', ...schema }, ...(config.annotations ? { annotations: { ...config.annotations } } : {}) });
  } : undefined);
  if (surface === 'core') registerCoreTools(registrar);
  else registerDesktopTools(registrar);
  wireCodeMode(registrar, surface, liveContext);

  // Cheap self-check on a property the tests assert and the design depends on: a surface
  // may register fewer tools than it declares — permissions decide that — but it may never
  // register one it does not declare. Logged rather than thrown, because refusing to serve
  // would turn a naming slip into a dead connector for the user.
  const declared = new Set(definition.tools);
  for (const name of registrar.registered()) {
    if (!declared.has(name)) {
      logWarn(`MCP surface ${surface} registered "${name}", which it does not declare — check surfaces.ts`);
    }
  }

  observe?.(definition.connectorName, APP_VERSION, instructions, tools);
  return server;
}

export { toVirtualPath };
export type { ToolContext };
export { chunkText, lastToolCallAt, resetToolClock, transportIdentityStatus } from './kernel.js';
