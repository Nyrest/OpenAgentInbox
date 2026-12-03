---
name: openagentinbox-mcp-extension
description: Add OpenAgentInbox MCP tools, resources, or prompts using the extension registry and scoped Streamable HTTP.
metadata:
  library_version: "0.1.0"
---

# OpenAgentInbox MCP extension

- Inspect `packages/api-mcp/src/mcp.ts` and its integration tests. Register through `McpExtensionRegistry` using a compliant MCP discovery name.
- Reuse a transport-independent Zod contract and call a core service with the registry's authenticated actor. Resource templates must validate IDs and stay scoped even when the caller supplies a complete URI.
- Delimit every email body and extracted attachment text entrusted to an agent with `wrapUntrustedEmailContent`. Use an allowlist for returned metadata. Large attachments use bounded byte ranges or the authenticated HTTP stream.
- Test discovery and invocation against the official Streamable HTTP SDK client. Include a cross-tenant rejection or insufficient-scope case for any extension that accesses protected data.
