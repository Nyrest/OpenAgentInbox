import type { RouteConfig } from "@asteasolutions/zod-to-openapi";
import {
  errorCodeSchema, NotFoundError, ValidationError, type ActorContext, type InboxPermission, type OrgRole, type Scope,
} from "@openagentinbox/shared";
import { z } from "zod";
import { authenticateMachine, credentialFingerprint, MachineRateLimiter, TransportError, transportErrorCodes, transportErrorResponse, type AuthenticatedRateLimiter } from "./auth";
import { contentDigest, IdempotencyStore, idempotencyKeySchema, mutationHash, verifyDigest } from "./idempotency";
import type { TransportServices } from "./services";

export const restPrefix = "/api/v1";
const requestLimit = 9 * 1024 * 1024;
const uploadLimit = 40 * 1024 * 1024;
const id = z.string().min(1).max(128);
const errorSchema = z.object({ error: z.object({
  code: z.union([errorCodeSchema, z.enum(transportErrorCodes)]), message: z.string(),
}) });
const descriptions = {
  200: "Success", 201: "Created", 202: "Queued", 204: "No content",
  400: "Invalid request", 401: "Authentication required", 403: "Permission denied",
  404: "Resource unavailable", 409: "Request conflict", 413: "Payload too large",
  415: "Unsupported media type", 422: "An enabled decision model is required (decision_model_missing)", 429: "Too many requests", 500: "Internal server error",
} as const;
type Success = 200 | 201 | 202 | 204;
type Method = "get" | "post" | "patch" | "put" | "delete";
type Params<Path extends string> = Path extends `${string}{${infer Key}}${infer Rest}`
  ? Record<Key, string> & Params<Rest>
  : Record<never, never>;
type Context<Path extends string, Query extends z.ZodType, Body extends z.ZodType> = {
  request: Request;
  services: TransportServices;
  actor: ActorContext;
  params: Params<Path>;
  query: z.output<Query>;
  body: z.output<Body>;
  idempotencyKey?: string;
  stream?: ReadableStream<Uint8Array>;
};
type Guard = { kind: "inbox"; permission: InboxPermission; scope: Scope }
  | { kind: "deleteInbox"; scope: "inboxes:manage" }
  | { kind: "organization"; roles?: readonly OrgRole[]; scope: Scope }
  | { kind: "automation"; scope: "automations:manage" }
  | { kind: "event"; scope: "events:read" | "events:manage" };
type Idempotency = "core" | "memo" | "secret";
type Execution = {
  request: Request;
  url: URL;
  services: TransportServices;
  actor: ActorContext;
  params: Record<string, string>;
  store: IdempotencyStore;
};

export type RestOptions = {
  rateLimiter?: AuthenticatedRateLimiter;
  resourceUrl?: string;
  resourceMetadataUrl?: string;
};

export type Route = {
  path: string;
  method: Method;
  definition: RouteConfig;
  match(path: string): Record<string, string> | undefined;
  run(execution: Execution): Promise<Response>;
};

export function inboxWrite(scope: Scope, permission: InboxPermission = "manage"): Guard {
  return { kind: "inbox", scope, permission };
}

export function orgWrite(scope: Scope, roles: readonly OrgRole[] = ["owner", "admin"]): Guard {
  return { kind: "organization", scope, roles };
}

export function eventWrite(scope: "events:manage" = "events:manage"): Guard {
  return { kind: "event", scope };
}

function parse<Input>(schema: z.ZodType<Input>, input: unknown): Input {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const regex = parsed.error.issues.find(issue => issue.message === "Invalid regular expression");
    if (regex) throw new ValidationError("Invalid regular expression at " + regex.path.join("."));
    throw new ValidationError("Invalid API request");
  }
  return parsed.data;
}

function queryFields(url: URL): Record<string, string> {
  const query: Record<string, string> = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(query, key)) throw new ValidationError("API query parameters must be unique");
    query[key] = value;
  }
  return query;
}

function tooLarge() {
  return new TransportError("payload_too_large", "Request exceeds the size limit", 413);
}

export async function readJson(request: Request, limit = requestLimit): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    throw new TransportError("unsupported_media_type", "Use application/json for this request", 415);
  }
  if (Number(request.headers.get("content-length")) > limit) throw tooLarge();
  if (!request.body) throw new ValidationError("JSON request body is required");
  const stream = request.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        void stream.cancel().catch(() => {});
        throw tooLarge();
      }
      parts.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, length)));
  } catch (error) {
    if (error instanceof TransportError) throw error;
    throw new ValidationError("Malformed JSON request body");
  } finally {
    stream.releaseLock();
  }
}

async function verifyReplayedUpload(body: ReadableStream<Uint8Array>, digest: string): Promise<void> {
  const reader = verifyDigest(body, digest).getReader();
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      length += value.byteLength;
      if (length > uploadLimit) throw tooLarge();
    }
  } finally {
    // Bun can defer cancellation of a wrapped request body until the response is sent.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parsePath(path: string, template: string) {
  const actual = path.split("/");
  const expected = (restPrefix + template).split("/");
  if (actual.length !== expected.length) return;
  const params: Record<string, string> = {};
  for (const [index, segment] of expected.entries()) {
    const raw = actual[index]!;
    if (!segment.startsWith("{")) {
      if (segment !== raw) return;
      continue;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return;
    }
    if (!decoded || /[\u0000-\u001f\u007f/\\]/.test(decoded)) return;
    params[segment.slice(1, -1)] = decoded;
  }
  return params;
}

async function authorizeKeyedMutation(execution: Execution, guard: Guard, data: unknown) {
  const { actor, params, services } = execution;
  if (guard.kind === "automation" || guard.kind === "deleteInbox") {
    // Both services authorize fresh writes in their transaction. A deleted inbox
    // cannot be looked up again to replay its credential-bound 204.
    services.authz.requireScope(actor, guard.scope);
    return;
  }
  if (guard.kind === "inbox" && params.inboxId) {
    await services.authz.requireInbox(actor, params.inboxId, guard.permission, guard.scope);
    return;
  }
  if (guard.kind === "event" && params.organizationId && params.inboxId) {
    const { organizationId } = await services.authz.requireInbox(actor, params.inboxId, "manage", guard.scope);
    if (organizationId !== params.organizationId) throw new NotFoundError();
    return;
  }
  if (guard.kind === "event" && params.organizationId && data && typeof data === "object"
    && "inboxId" in data && typeof data.inboxId === "string") {
    const { organizationId } = await services.authz.requireInbox(actor, data.inboxId, "manage", guard.scope);
    if (organizationId !== params.organizationId) throw new NotFoundError();
    return;
  }
  if (guard.kind === "event" && params.organizationId && params.subscriptionId) {
    await services.events.listWebhookDeliveries(actor, {
      organizationId: params.organizationId, subscriptionId: params.subscriptionId, limit: 1,
    });
    return;
  }
  if (params.organizationId) {
    const roles = guard.kind === "organization" ? guard.roles : ["owner", "admin"] as const;
    await services.authz.requireOrganization(actor, params.organizationId, roles, guard.scope);
  }
}

export function defineRoute<
  const Path extends string,
  Query extends z.ZodObject = z.ZodObject<Record<never, never>>,
  Body extends z.ZodType = z.ZodUndefined,
>(config: {
  path: Path;
  method: Method;
  operationId: string;
  summary: string;
  tag: string;
  query?: Query;
  body?: Body;
  status?: Success;
  response?: z.ZodType;
  binary?: "upload" | "download";
  idempotency?: Idempotency;
  requiresDecisionModel?: boolean;
  guard?: Guard;
  handle(context: Context<Path, Query, Body>): Promise<unknown> | unknown;
}): Route {
  const success = config.status ?? 200;
  const pathParameters = Object.fromEntries([...config.path.matchAll(/\{(\w+)\}/g)].map((value) => [value[1]!, id]));
  const paramsSchema = z.object(pathParameters);
  const keyDescription = config.idempotency === "core"
    ? "A client-generated key for this mail submission. Reuse it when retrying the same payload."
    : "A client-generated key for this mutation. Reuse it with the same payload within 24 hours.";
  const documentedKey = idempotencyKeySchema.describe(keyDescription);
  const headerSchema = config.idempotency
    ? z.object({
      "Idempotency-Key": config.idempotency === "core" ? documentedKey : documentedKey.optional(),
      ...(config.binary === "upload" ? {
        "Content-Digest": z.string().describe("SHA-256 digest in the RFC 9530 format. Required when using an idempotency key.").optional(),
      } : {}),
    })
    : undefined;
  const response = success === 204 ? {} : config.binary === "download"
    ? { content: { "application/octet-stream": { schema: { type: "string" as const, format: "binary" } } } }
    : { content: { "application/json": { schema: config.response } } };
  const body = config.binary === "upload"
    ? { required: true, description: "Raw attachment bytes up to 40 MiB. Send the actual attachment MIME type.",
      content: { "application/octet-stream": { schema: { type: "string" as const, format: "binary" } } } }
    : config.body ? { required: true, content: { "application/json": { schema: config.body } } } : undefined;
  const commonErrors = Object.fromEntries(([400, 401, 403, 404, 409, 413, 415, 429, 500] as const).map((status) => [status, {
    description: descriptions[status],
    ...(status === 429 ? { headers: { "Retry-After": { schema: { type: "integer" } } } } : {}),
    content: { "application/json": { schema: errorSchema } },
  }]));
  const definition: RouteConfig = {
    method: config.method, path: config.path, operationId: config.operationId,
    summary: config.summary, tags: [config.tag],
    security: [{ ApiKey: [] }, { OAuthBearer: [] }],
    request: {
      params: Object.keys(pathParameters).length ? paramsSchema : undefined,
      query: config.query, body, headers: headerSchema,
    },
    responses: { ...commonErrors,
      ...(config.requiresDecisionModel ? { 422: {
        description: descriptions[422], content: { "application/json": { schema: errorSchema } },
      } } : {}),
      [success]: {
        description: descriptions[success],
        ...(config.idempotency === "memo" ? {
          headers: { "Idempotency-Replayed": { description: "Present on a successful replay", schema: { type: "boolean" } } },
        } : {}),
        ...response,
      },
    },
  };
  return {
    path: config.path, method: config.method, definition,
    match: (pathname) => parsePath(pathname, config.path),
    async run(execution) {
      const { request, url, services, actor, store } = execution;
      const params = parse(paramsSchema, execution.params) as Params<Path>;
      const query = (config.query ? parse(config.query, queryFields(url)) : undefined) as z.output<Query>;
      const body = (config.body ? parse(config.body, await readJson(request)) : undefined) as z.output<Body>;
      const keyHeader = request.headers.get("idempotency-key");
      const key = config.idempotency && (config.idempotency === "core" || keyHeader !== null)
        ? parse(idempotencyKeySchema, keyHeader) : undefined;
      let stream: ReadableStream<Uint8Array> | undefined;
      let digest: string | undefined;
      if (config.binary === "upload") {
        if (Number(request.headers.get("content-length")) > uploadLimit) throw tooLarge();
        if (!request.body) throw new ValidationError("Attachment body is required");
        stream = request.body;
        if (key) {
          digest = contentDigest(request.headers.get("content-digest"));
        }
      }

      const perform = () => config.handle({
        request, services, actor, params, query, body, idempotencyKey: key,
        stream: stream && digest ? verifyDigest(stream, digest) : stream,
      });
      if (config.binary === "download") {
        const download = await perform();
        if (!(download instanceof Response)) throw new Error("Download did not return a response");
        return download;
      }
      const execute = async () => {
        const result = await perform();
        const serialized: unknown = result === undefined ? null : JSON.parse(JSON.stringify(result));
        const data = config.response ? config.response.parse(serialized) : serialized;
        return { status: success, data };
      };
      if (key && config.idempotency !== "core") {
        if (!config.guard) throw new Error("An idempotent route needs a permission guard");
        await authorizeKeyedMutation(execution, config.guard, body ?? query);
        const result = await store.execute({
          credentialHash: credentialFingerprint(request, actor),
          method: config.method.toUpperCase(),
          resource: config.path + JSON.stringify(params),
          key, bodyHash: mutationHash({ body, query, digest, contentType: config.binary === "upload" ? request.headers.get("content-type") : undefined }),
        }, { replayable: config.idempotency !== "secret" }, execute);
        if (result.replayed && config.guard.kind === "automation" && result.data) {
          const saved = z.object({ inboxIds: z.array(id).nullable() }).parse(result.data);
          await services.automations.requireManage(actor, execution.params.organizationId!, saved.inboxIds);
        }
        if (stream && digest && result.replayed) await verifyReplayedUpload(stream, digest);
        return writeReply(result.status, result.data, result.replayed);
      }
      const result = await execute();
      return writeReply(result.status, result.data);
    },
  };
}

function writeReply(status: number, data: unknown, replayed?: true) {
  const headers = new Headers({ "cache-control": "no-store" });
  if (replayed) headers.set("idempotency-replayed", "true");
  if (status === 204) return new Response(null, { status, headers });
  return Response.json(data, { status, headers });
}

export function createRouter(routes: readonly Route[], services: TransportServices, options: RestOptions = {}) {
  const store = new IdempotencyStore(services.db);
  const rateLimiter = options.rateLimiter ?? new MachineRateLimiter(services.db);
  return async (request: Request) => {
    try {
      const url = new URL(request.url);
      const matched = routes.flatMap((route) => {
        const params = route.match(url.pathname);
        return params ? [{ route, params }] : [];
      });
      if (!matched.length) throw new NotFoundError();
      const method = request.method.toLowerCase();
      const selected = matched.find(({ route }) => route.method === method);
      if (!selected) {
        throw new TransportError("method_not_allowed", "Method not allowed", 405,
          { allow: matched.map(({ route }) => route.method.toUpperCase()).join(", ") });
      }
      const actor = await authenticateMachine(request, services.authz, rateLimiter, options);
      return await selected.route.run({ request, url, services, actor, params: selected.params, store });
    } catch (error) {
      return transportErrorResponse(error, options);
    }
  };
}
