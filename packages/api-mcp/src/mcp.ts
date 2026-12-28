import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { ForbiddenError, NotFoundError } from "@openagentinbox/shared";
import { authenticateMachine, MachineRateLimiter, TransportError, transportErrorResponse, type AuthenticatedRateLimiter } from "./auth";
import { McpExtensionRegistry } from "./mcp-registry";
import { eventCapabilities, handleEventRpc, parseMcpRequest, serverInfo } from "./mcp-events";
import { registerCoreResources } from "./mcp-resources";
import { registerCoreTools } from "./mcp-tools";
import type { TransportServices } from "./services";

export { McpExtensionRegistry } from "./mcp-registry";
export type { McpContext } from "./mcp-registry";

export type McpHandlerOptions = {
  registry?: McpExtensionRegistry;
  allowedOrigins?: readonly string[];
  rateLimiter?: AuthenticatedRateLimiter;
  resourceUrl?: string;
  resourceMetadataUrl?: string;
};

export function createMcpHandler(services: TransportServices, options: McpHandlerOptions = {}) {
  const core = new McpExtensionRegistry();
  registerCoreTools(core);
  registerCoreResources(core);
  const configuredUrl = options.resourceUrl ? new URL(options.resourceUrl) : undefined;
  const rateLimiter = options.rateLimiter ?? new MachineRateLimiter(services.db);

  return async (request: Request): Promise<Response> => {
    let server: McpServer | undefined;
    try {
      const requestUrl = new URL(request.url);
      if (configuredUrl && requestUrl.pathname !== configuredUrl.pathname) throw new NotFoundError();
      const origin = configuredUrl?.origin ?? requestUrl.origin;
      const requestOrigin = request.headers.get("origin");
      // With a configured public URL the Host check blocks DNS rebinding. Credentials are header-only (never
      // cookies), so a foreign Origin cannot ride on a user's session; hosted clients such as ChatGPT send their own.
      if (configuredUrl ? requestUrl.host !== configuredUrl.host
        : requestOrigin !== null && requestOrigin !== origin && !options.allowedOrigins?.includes(requestOrigin)) {
        throw new ForbiddenError("MCP request origin is not allowed");
      }
      const actor = await authenticateMachine(request, services.authz, rateLimiter, { resourceUrl: options.resourceUrl });
      if (request.method !== "POST") {
        throw new TransportError("method_not_allowed", "This MCP endpoint accepts POST", 405, { allow: "POST" });
      }
      const parsed = await parseMcpRequest(request);
      if (parsed.error) return parsed.error;
      const native = await handleEventRpc(request, parsed.body, services.events.mcp, actor);
      if (native) {
        if (!native.headers.has("cache-control")) native.headers.set("cache-control", "no-store");
        return native;
      }
      server = new McpServer(serverInfo, { maxToolInputElements: 10_000,
        capabilities: { ...eventCapabilities } as ServerCapabilities & typeof eventCapabilities });
      const context = { actor, services, origin };
      core.attach(server, context);
      options.registry?.attach(server, context);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: 4 * 1024 * 1024,
      });
      await server.connect(transport);
      const response = await transport.handleRequest(request, { parsedBody: parsed.body });
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch (error) {
      return transportErrorResponse(error, { resourceMetadataUrl: options.resourceMetadataUrl });
    } finally {
      await server?.close().catch(() => {});
    }
  };
}
