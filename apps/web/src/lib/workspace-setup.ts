type SetupResources = {
  domains: { status: string; receiveProviderId: string | null; sendProviderId: string | null }[]
  inboxes: { active: boolean }[]
  keys: { enabled: boolean | null; expiresAt: Date | string | null }[]
  grants: { id: string }[]
  hasMcpSubscription?: boolean
}

export function hasAgentCredential(keys: SetupResources['keys'], grants: SetupResources['grants'], now = Date.now()) {
  return grants.length > 0 || keys.some(k => k.enabled && (!k.expiresAt || new Date(k.expiresAt).getTime() > now))
}

export function hasMailService(domain: SetupResources['domains'][number]) {
  return domain.status === 'verified' && Boolean(domain.receiveProviderId || domain.sendProviderId)
}

export function workspaceSteps({ domains, inboxes, keys, grants, hasMcpSubscription }: SetupResources, now = Date.now()) {
  const steps = [
    { id: 'verifyDomain', action: 'domains.addDomain', to: '/domains',
      done: domains.some(hasMailService), unlockMessage: 'needsDomain' },
    { id: 'createInbox', action: 'inboxes.createButton', to: '/inboxes',
      done: inboxes.some(i => i.active), unlockMessage: 'needsInbox' },
    { id: 'connectAgent', action: 'nav.developer', to: '/developer',
      done: hasMcpSubscription === true || hasAgentCredential(keys, grants, now) },
  ] as const
  const firstIncomplete = steps.findIndex(step => !step.done)
  if (firstIncomplete < 0) return []
  return steps.map((step, index) => {
    const previous = steps[index - 1]?.done ? steps[firstIncomplete] : steps[index - 1]
    return {
      ...step,
      locked: !step.done && index > firstIncomplete,
      reason: previous && 'unlockMessage' in previous ? previous.unlockMessage : undefined,
    }
  })
}
