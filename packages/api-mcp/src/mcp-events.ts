import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isJSONRPCNotification, isJSONRPCRequest, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import {
  CallbackEndpointError, EventLimitError, mcpEventPoll, mcpEventStream, mcpEventSubscribe, mcpEventUnsubscribe,
  type McpEventService,
} from "@openagentinbox/core";
import { ForbiddenError, NotFoundError, ValidationError, type ActorContext } from "@openagentinbox/shared";
import { z } from "zod";
import { TransportError } from "./auth";
import { readJson } from "./route";

export const eventCapabilities = { events: {}, extensions: { "io.modelcontextprotocol/events": {} } };
export const serverInfo = { name: "OpenAgentInbox", version: "0.1.0" };
const extensionVersion = "2026-07-28";
const methods = new Set(["events/list", "events/subscribe", "events/unsubscribe", "events/poll", "events/stream", "server/discover"]);
const requestId = z.union([z.string().max(256), z.int()]);
type Id = z.infer<typeof requestId>;
const list = z.strictObject({ cursor: z.null().optional() });

function failure(id: Id | null, code: number, message: string, data?: unknown, status = 200) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message, data } }, { status });
}

// Parse once with the same body ceiling. Forward ordinary requests to the
// SDK using its parsedBody option, retaining the stateless JSON transport.
export async function parseMcpRequest(request: Request) {
  try {
    return { body: await readJson(request, 4 * 1024 * 1024) };
  } catch (error) {
    if (error instanceof TransportError) return { error: failure(null, -32000, error.message, undefined, error.status) };
    return { error: failure(null, -32700, "Parse error", undefined, 400) };
  }
}

export async function handleEventRpc(
  request: Request, body: unknown, service: McpEventService, actor: ActorContext,
): Promise<Response | undefined> {
  const cancel = isJSONRPCNotification(body) && body.method === "notifications/cancelled";
  if (!cancel && !(isJSONRPCRequest(body) && methods.has(body.method))) return;
  const { method } = body;
  const id = "id" in body ? requestId.safeParse(body.id).data ?? null : null;
  const { _meta, ...params } = body.params ?? {};
  const version = request.headers.get("mcp-protocol-version");
  const modern = version === extensionVersion || _meta?.["io.modelcontextprotocol/protocolVersion"] === extensionVersion;
  const name = request.headers.get("mcp-name");
  const rpcMethod = request.headers.get("mcp-method");
  const accept = request.headers.get("accept");
  if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) {
    return failure(id, -32000, "Accept application/json and text/event-stream", undefined, 406);
  }
  if (version && !modern && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    return failure(id, -32000, "Unsupported protocol version", undefined, 400);
  }
  if ((rpcMethod !== null && rpcMethod !== method) || (name !== null && name !== params.name)
    || (modern && (version !== extensionVersion || _meta?.["io.modelcontextprotocol/protocolVersion"] !== extensionVersion
      || rpcMethod !== method || (method.startsWith("events/") && method !== "events/list" && !name)))) {
    return failure(id, -32020, "HeaderMismatch", undefined, 400);
  }

  const ok = (result: object) => Response.json({ jsonrpc: "2.0", id, result: modern ? { resultType: "complete", ...result } : result });
  try {
    const token = actor.credential === "oauth" && /^Bearer ([^\s,]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const tokenHash = token ? createHash("sha256").update(token).digest("base64url") : undefined;
    if (cancel) {
      await service.cancelStream(actor, requestId.parse(params.requestId), tokenHash);
      return new Response(null, { status: 202 });
    }
    const streamId = requestId.parse(id);
    switch (method) {
      case "server/discover":
        return ok({ resultType: "complete", serverInfo, supportedVersions: [extensionVersion], capabilities: eventCapabilities });
      case "events/list":
        list.parse(params);
        return ok(service.list(actor));
      case "events/subscribe":
        return ok(await service.subscribe(actor, mcpEventSubscribe.parse(params), tokenHash));
      case "events/unsubscribe":
        return ok(await service.unsubscribe(actor, mcpEventUnsubscribe.parse(params), tokenHash));
      case "events/poll":
        return ok(await service.poll(actor, mcpEventPoll.parse(params)));
      case "events/stream": {
        const input = mcpEventStream.parse(params);
        const stream = await service.openStream(actor, input, streamId, tokenHash);
        return streamResponse(request.signal, streamId, stream, input.heartbeatMs);
      }
    }
  } catch (error) {
    if (error instanceof CallbackEndpointError) {
      return failure(id, modern ? -32027 : -32015, error.message, { reason: error.reason });
    }
    if (error instanceof ForbiddenError) return failure(id, -32024, "Forbidden");
    if (error instanceof NotFoundError) return failure(id, -32023, "NotFound", { kind: "event" });
    if (error instanceof EventLimitError) return failure(id, -32025, error.message, { limit: error.limit, max: error.max });
    if (error instanceof z.ZodError || error instanceof ValidationError) return failure(id, -32602, "InvalidParams");
    return failure(id, -32603, "Internal error");
  }
}

type EventStream = Awaited<ReturnType<McpEventService["openStream"]>>;

function streamResponse(signal: AbortSignal, id: Id, stream: EventStream, suggested = 5000) {
  // Keep idle POST responses alive under Bun.serve's default 10-second timeout.
  const heartbeatMs = Math.min(5000, Math.max(1000, suggested));
  const _meta = { "io.modelcontextprotocol/subscriptionId": id };
  const encoder = new TextEncoder();
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let nextRead = 0;
  let lastWrite = 0;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const write = (message: object) => {
    controller.enqueue(encoder.encode("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n\n"));
    lastWrite = Date.now();
  };
  const notify = (type: string, params: object) => write({ method: "notifications/events/" + type, params: { ...params, _meta } });
  const finish = (cancelled = false) => {
    if (stop.signal.aborted) return;
    stop.abort();
    clearTimeout(timer);
    signal.removeEventListener("abort", disconnect);
    void stream.close().catch(() => {});
    if (!cancelled) {
      write({ id, result: { resultType: "complete", _meta } });
      controller.close();
    }
  };
  const disconnect = () => {
    finish(true);
    controller.close();
  };
  const readable = new ReadableStream<Uint8Array>({
    start(output) {
      controller = output;
      timer = setTimeout(() => finish(), stream.expiresAt.getTime() - Date.now());
      signal.addEventListener("abort", disconnect, { once: true });
      notify("active", { cursor: stream.cursor, truncated: stream.truncated, heartbeatMs });
      if (signal.aborted) disconnect();
    },
    // Pull only when the consumer is ready. At most one page is buffered.
    async pull() {
      try {
        while (!stop.signal.aborted) {
          if (nextRead > Date.now()) await delay(nextRead - Date.now(), undefined, { signal: stop.signal });
          const page = await stream.next();
          if (stop.signal.aborted) return;
          if (!page) return finish();
          nextRead = page.hasMore ? 0 : Date.now() + 1000;
          if (page.truncated) notify("active", { cursor: page.start, truncated: true, heartbeatMs });
          for (const event of page.events) notify("event", event);
          if (page.events.length || page.truncated) return;
          if (Date.now() - lastWrite >= heartbeatMs) {
            notify("heartbeat", { cursor: page.cursor });
            return;
          }
        }
      } catch (error) {
        if (stop.signal.aborted) return;
        const denied = error instanceof ForbiddenError;
        notify(denied ? "terminated" : "error", {
          error: denied ? { code: -32024, message: "Forbidden" } : { code: -32603, message: "Internal error" },
        });
        finish();
      }
    },
    cancel: () => finish(true),
  });
  return new Response(readable, { headers: {
    "content-type": "text/event-stream", "cache-control": "no-store, no-transform", "x-accel-buffering": "no",
  } });
}
