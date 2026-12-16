import { expect, test } from 'bun:test'
import { workspaceSteps } from './workspace-setup'

const ready = {
  domains: [{ status: 'verified', receiveProviderId: 'mail', sendProviderId: null }],
  inboxes: [{ active: true }],
  keys: [{ enabled: true, expiresAt: null }],
  grants: [],
}

test('workspace setup follows mail dependencies and only unlocks the first missing step', () => {
  const resources = {
    domains: [],
    inboxes: [{ active: false }],
    keys: [{ enabled: false, expiresAt: null }, { enabled: true, expiresAt: new Date(100) }],
    grants: [],
  }
  const steps = workspaceSteps(resources, 100)
  expect(steps.map(step => step.id)).toEqual(['verifyDomain', 'createInbox', 'connectAgent'])
  expect(steps.map(step => step.done)).toEqual([false, false, false])
  expect(steps.map(step => step.locked)).toEqual([false, true, true])
  expect(steps.filter(step => step.locked).map(step => step.reason)).toEqual(['needsDomain', 'needsInbox'])
  const afterDomain = workspaceSteps({ ...ready, inboxes: resources.inboxes, keys: [] })
  expect(afterDomain.map(step => step.locked)).toEqual([false, false, true])
  const unlinked = { status: 'verified', receiveProviderId: null, sendProviderId: null }
  for (const domain of [unlinked, { ...unlinked, status: 'pending', sendProviderId: 'mail' }]) {
    const unfinished = workspaceSteps({ ...ready, domains: [domain], keys: [] })
    expect(unfinished[0]?.done).toBeFalse()
    expect(unfinished[2]).toMatchObject({ locked: true, reason: 'needsDomain' })
  }
  expect(workspaceSteps({ ...ready, domains: [{ ...unlinked, sendProviderId: 'mail' }] })).toEqual([])
})

test('an active API key, OAuth grant or MCP subscription completes agent setup', () => {
  expect(workspaceSteps(ready)).toEqual([])
  expect(workspaceSteps({ ...ready, keys: [], grants: [{ id: 'grant' }] })).toEqual([])
  expect(workspaceSteps({ ...ready, keys: [], hasMcpSubscription: true })).toEqual([])
  expect(workspaceSteps({ ...ready, keys: [], hasMcpSubscription: false })[2]?.done).toBeFalse()
  expect(workspaceSteps({ ...ready, keys: [{ enabled: true, expiresAt: new Date(101) }] }, 100)).toEqual([])
  expect(workspaceSteps({ ...ready, keys: [] })[2]).toMatchObject({ done: false, locked: false })
})
