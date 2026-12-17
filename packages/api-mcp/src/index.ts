import { automationRoutes } from "./automation-routes";
import { randomBytes } from "node:crypto";
import { extendZodWithOpenApi, OpenAPIRegistry, OpenApiGeneratorV31 } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { adminRoutes } from "./admin-routes";
import { dataRoutes } from "./data-routes";
import { mailRoutes } from "./mail-routes";
import { createRouter, restPrefix, type RestOptions } from "./route";
import type { TransportServices } from "./services";

export type { RestOptions, TransportServices };
export * from "./auth";

const routes = [...automationRoutes, ...adminRoutes, ...mailRoutes, ...dataRoutes];
const scalarOrigin = "https://cdn.jsdelivr.net";
const scalarModule = `${scalarOrigin}/npm/@scalar/api-reference@1.86.1/esm.js`;

export function createRestHandler(services: TransportServices, options?: RestOptions) {
  return createRouter(routes, services, options);
}

extendZodWithOpenApi(z);

const registry = new OpenAPIRegistry();
registry.registerComponent("securitySchemes", "ApiKey", {
  type: "apiKey", name: "X-API-Key", in: "header", description: "Scoped organization API key",
});
registry.registerComponent("securitySchemes", "OAuthBearer", {
  type: "http", scheme: "bearer", description: "Scoped API key with the oai_ prefix or OAuth access token issued for the /api/v1 resource",
});
for (const route of routes) registry.registerPath(route.definition);

let publicDocument: ReturnType<OpenApiGeneratorV31["generateDocument"]> | undefined;

export function getOpenApiDocument(baseUrl = restPrefix) {
  publicDocument ??= new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: "3.1.0",
    info: {
      title: "OpenAgentInbox API",
      version: "1.0.0",
      description: "Manage domains, inboxes, messages, drafts, attachments, and events with scoped API keys or OAuth access tokens. Discover providers and read mail metrics.",
    },
    servers: [{ url: restPrefix }],
  });
  return baseUrl === restPrefix ? publicDocument : { ...publicDocument, servers: [{ url: baseUrl }] };
}

export function renderApiReference(specUrl = "/api/openapi.json"): Response {
  if (!/^\/(?!\/)[a-zA-Z\d._/-]+$/.test(specUrl)) throw new Error("API reference needs a local specification URL");
  const nonce = randomBytes(18).toString("base64");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta property="csp-nonce" content="${nonce}">
  <title>OpenAgentInbox API</title>
</head>
<body>
  <div id="api-reference"></div>
  <script type="module" nonce="${nonce}">
    import { createApiReference } from '${scalarModule}';
    createApiReference('#api-reference', {
      url: ${JSON.stringify(specUrl)},
      proxyUrl: '',
      telemetry: false,
      showDeveloperTools: 'never',
    });
  </script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}' ${scalarOrigin}`,
        "connect-src 'self'",
        "img-src 'self' data:",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}
