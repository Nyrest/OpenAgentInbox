import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { ForbiddenError, NotFoundError } from "@openagentinbox/shared";
import { authenticateMachine, MachineRateLimiter, TransportError, transportErrorResponse, type AuthenticatedRateLimiter } from "./auth";
import { McpExtensionRegistry } from "./mcp-registry";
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

export const mcpEventToolAliases = Object.freeze({
  "events/list": "events_list",
  "events/subscribe": "events_subscribe",
  "events/unsubscribe": "events_unsubscribe",
});

function acceptEventAliases(transport: WebStandardStreamableHTTPServerTransport): void {
  const onmessage = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if (isJSONRPCRequest(message) && message.method === "tools/call" && typeof message.params?.name === "string") {
      const { name } = message.params;
      if (Object.hasOwn(mcpEventToolAliases, name)) {
        const alias = mcpEventToolAliases[name as keyof typeof mcpEventToolAliases];
        onmessage?.({ ...message, params: { ...message.params, name: alias } }, extra);
        return;
      }
    }
    onmessage?.(message, extra);
  };
}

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
      if ((configuredUrl && requestUrl.host !== configuredUrl.host)
        || (requestOrigin !== null && requestOrigin !== origin && !options.allowedOrigins?.includes(requestOrigin))) {
        throw new ForbiddenError("MCP request origin is not allowed");
      }
      const actor = await authenticateMachine(request, services.authz, rateLimiter, { resourceUrl: options.resourceUrl });
      if (request.method !== "POST") {
        throw new TransportError("method_not_allowed", "This MCP endpoint accepts POST", 405, { allow: "POST" });
      }
      server = new McpServer({ name: "OpenAgentInbox", version: "0.1.0" }, { maxToolInputElements: 10_000 });
      const context = { actor, services, origin };
      core.attach(server, context);
      options.registry?.attach(server, context);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: 4 * 1024 * 1024,
      });
      await server.connect(transport);
      acceptEventAliases(transport);
      const response = await transport.handleRequest(request);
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
