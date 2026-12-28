import type { Scope } from '@openagentinbox/shared'
import { ACCOUNT_SCOPES } from './auth-constants'

export type ConsentScope = Scope | (typeof ACCOUNT_SCOPES)[number]
export type ConsentPreset = 'readOnly' | 'mail' | 'full'

const READ_ONLY: readonly Scope[] = [
  'inboxes:read', 'messages:read', 'attachments:read', 'events:read', 'automations:read', 'metrics:read', 'organizations:read',
]
const MAIL: readonly Scope[] = [...READ_ONLY, 'messages:send', 'drafts:manage', 'labels:manage']

export function isAccountScope(scope: ConsentScope) {
  return (ACCOUNT_SCOPES as readonly string[]).includes(scope)
}

/** Presets only narrow what the app requested. A preset that adds no choice over the previous one is left out. */
export function consentPresets(requested: ConsentScope[]) {
  const presets: { id: ConsentPreset; scopes: ConsentScope[] }[] = []
  const total = requested.filter((scope) => !isAccountScope(scope)).length
  for (const [id, allowed] of [['readOnly', READ_ONLY], ['mail', MAIL]] as const) {
    // Account scopes stay in every preset: clients such as ChatGPT cannot finish connecting without them.
    const scopes = requested.filter((scope) => isAccountScope(scope) || (allowed as readonly string[]).includes(scope))
    const granted = scopes.filter((scope) => !isAccountScope(scope)).length
    if (granted > 0 && granted < total && scopes.length !== presets.at(-1)?.scopes.length) presets.push({ id, scopes })
  }
  presets.push({ id: 'full', scopes: requested })
  return presets
}
