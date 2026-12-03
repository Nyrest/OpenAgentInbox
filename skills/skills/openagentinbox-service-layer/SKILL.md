---
name: openagentinbox-service-layer
description: Add or change OpenAgentInbox core services, Postgres persistence, TanStack Start functions, and transport authorization.
metadata:
  library_version: "0.1.0"
---

# OpenAgentInbox service layer

- Start with `docs/architecture.md` and the nearest service test under `packages/core/test/`.
- Place policy and tenant-scoped database operations in `packages/core`. Feed the same Zod contract to the applicable web, REST, and MCP handlers. Each handler authenticates first and passes an `ActorContext` to core.
- Use `AuthzService.requireInbox` for explicit inbox access. Unified lists combine a checked scope with `visibleInboxPredicate` and the caller's org filters. Include the authorized tenant key on every query that reads or changes scoped rows.
- Place outbox events and job enqueues in the same transaction as the corresponding state mutation. Worker paths use an existing claimed job and derive scope from stored tenant relationships.
- Keep outbound credentials and raw storage keys out of transport DTOs. Add a PGlite test for the allowed path and a cross-tenant denial, then run `bun run typecheck` and `bun test`.
