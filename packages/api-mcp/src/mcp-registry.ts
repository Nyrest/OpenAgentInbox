import { McpServer, ResourceTemplate, type ResourceMetadata } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SchemaOutput, ShapeOutput, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import {
  ErrorCode, McpError, type CallToolResult, type GetPromptResult, type ReadResourceResult, type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import type { Variables } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import { AppError, type ActorContext } from "@openagentinbox/shared";
import { z } from "zod";
import type { TransportServices } from "./services";

export type McpContext = {
  actor: ActorContext;
  services: TransportServices;
  origin: string;
};

type AsyncValue<T> = T | Promise<T>;
type Installer = (server: McpServer, context: McpContext) => void;

function safeFailure(error: unknown) {
  if (error instanceof AppError) return { code: error.code, message: error.message, status: error.status };
  console.error(JSON.stringify({ event: "mcp_operation_failed" }));
  return { code: "internal_error", message: "Request failed" };
}

function protocolFailure(error: unknown): McpError {
  const failure = safeFailure(error);
  return new McpError(failure.code === "internal_error" ? ErrorCode.InternalError : ErrorCode.InvalidParams,
    failure.message, { code: failure.code });
}

export class McpExtensionRegistry {
  private readonly installers: Installer[] = [];

  registerTool<Schema extends z.ZodObject>(
    name: string,
    config: { description: string; inputSchema: Schema; annotations?: ToolAnnotations },
    run: (input: SchemaOutput<Schema>, context: McpContext, signal: AbortSignal) => AsyncValue<CallToolResult>,
  ): this {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(name) || Object.hasOwn(Object.prototype, name)) {
      throw new Error("Invalid MCP tool name");
    }
    this.installers.push((server, context) => {
      server.registerTool<z.ZodObject, z.ZodObject>(name, config, async (input, extra) => {
        try {
          return await run(input as SchemaOutput<Schema>, context, extra.signal);
        } catch (error) {
          const failure = safeFailure(error);
          return {
            isError: true,
            content: [{ type: "text", text: failure.message }],
            structuredContent: { error: failure },
          };
        }
      });
    });
    return this;
  }

  registerResource(
    name: string, uri: string | ResourceTemplate, metadata: ResourceMetadata,
    read: (uri: URL, variables: Variables, context: McpContext) => AsyncValue<ReadResourceResult>,
  ): this {
    this.installers.push((server, context) => {
      const run = async (url: URL, variables: Variables) => {
        try {
          return await read(url, variables, context);
        } catch (error) {
          throw protocolFailure(error);
        }
      };
      if (typeof uri === "string") server.registerResource(name, uri, metadata, (url) => run(url, {}));
      else server.registerResource(name, uri, metadata, (url, variables) => run(url, variables));
    });
    return this;
  }

  registerPrompt<Args extends ZodRawShapeCompat>(
    name: string, description: string, argsSchema: Args,
    read: (args: ShapeOutput<Args>, context: McpContext) => AsyncValue<GetPromptResult>,
  ): this {
    this.installers.push((server, context) => {
      server.registerPrompt<ZodRawShapeCompat>(name, { description, argsSchema }, async (args) => {
        try {
          return await read(args as ShapeOutput<Args>, context);
        } catch (error) {
          throw protocolFailure(error);
        }
      });
    });
    return this;
  }

  attach(server: McpServer, context: McpContext): void {
    for (const install of this.installers) install(server, context);
  }
}
