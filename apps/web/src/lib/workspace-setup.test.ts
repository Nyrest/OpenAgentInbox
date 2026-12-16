import { expect, test } from 'bun:test'
import { workspaceSteps } from './workspace-setup'

const ready = {
  providers: [{ enabled: true }],
  verifiedDomains: [{ id: 'verified' }],
  inboxes: [{ active: true }],
  keys: [{ enabled: true, expiresAt: null }],
  grants: [],
}

test('workspace setup follows mail dependencies and only unlocks the first missing step', () => {
  const resources = {
    providers: [{ enabled: false }],
    verifiedDomains: [],
    inboxes: [{ active: false }],
    keys: [{ enabled: false, expiresAt: null }, { enabled: true, expiresAt: new Date(100) }],
    grants: [],
  }
  const steps = workspaceSteps(resources, 100)
  expect(steps.map(step => step.id)).toEqual(['connectProvider', 'verifyDomain', 'createInbox', 'connectAgent'])
  expect(steps.map(step => step.done)).toEqual([false, false, false, false])
  expect(steps.map(step => step.locked)).toEqual([false, true, true, true])
  expect(steps.filter(step => step.locked).map(step => step.reason)).toEqual(['needsProvider', 'needsDomain', 'needsInbox'])
  const afterProvider = workspaceSteps({ ...resources, providers: ready.providers }, 100)
  expect(afterProvider.map(step => step.locked)).toEqual([false, false, true, true])
  const afterDomain = workspaceSteps({ ...ready, inboxes: resources.inboxes, keys: [] })
  expect(afterDomain.map(step => step.locked)).toEqual([false, false, false, true])
  const disabledProvider = workspaceSteps({ ...ready, providers: [], keys: [] })
  expect(disabledProvider[3]).toMatchObject({ locked: true, reason: 'needsProvider' })
})

test('an active API key, OAuth grant or MCP subscription completes agent setup', () => {
  expect(workspaceSteps(ready)).toEqual([])
  expect(workspaceSteps({ ...ready, keys: [], grants: [{ id: 'grant' }] })).toEqual([])
  expect(workspaceSteps({ ...ready, keys: [], hasMcpSubscription: true })).toEqual([])
  expect(workspaceSteps({ ...ready, keys: [], hasMcpSubscription: false })[3]?.done).toBeFalse()
  expect(workspaceSteps({ ...ready, keys: [{ enabled: true, expiresAt: new Date(101) }] }, 100)).toEqual([])
  expect(workspaceSteps({ ...ready, keys: [] })[3]).toMatchObject({ done: false, locked: false })
})
