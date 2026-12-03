---
name: openagentinbox-mail-provider
description: Implement or update inbound and outbound mail providers, vendor webhook verification, and provider capability reporting in OpenAgentInbox.
metadata:
  library_version: "0.1.0"
---

# OpenAgentInbox mail provider

- Read `docs/provider-capabilities.md` and the current official vendor documentation before selecting fields, endpoints, or events.
- Implement the appropriate interface in `packages/providers/src/contracts.ts` and register the adapter and discovery capabilities in `packages/providers/src/index.ts`. Model acceptance, delivery, bounce and complaint as distinct evidence.
- Verify inbound signatures against the original request bytes before parsing or retrieving messages. Bind a receipt to its configured channel, tenant and provider connection before mutating mail state.
- Use fixed vendor endpoints or validated, DNS-pinned network access. Place credentials in the existing encrypted provider configuration and omit them from public views.
- Verify MIME preservation, idempotency, and declared capabilities in offline tests under `packages/providers/test/`. Update the matrix when vendor behavior or adapter coverage changes.
