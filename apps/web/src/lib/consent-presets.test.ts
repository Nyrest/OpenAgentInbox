import { scopeSchema } from '@openagentinbox/shared'
import { expect, test } from 'bun:test'
import { ACCOUNT_SCOPES } from './auth-constants'
import { consentPresets } from './consent-presets'

test('presets narrow the requested scopes and keep account scopes', () => {
  const requested = [...scopeSchema.options, ...ACCOUNT_SCOPES]
  const [readOnly, mail, full] = consentPresets(requested)
  expect(readOnly?.id).toBe('readOnly')
  expect(readOnly?.scopes.filter((scope) => /:(manage|send)$/.test(scope))).toEqual([])
  expect(mail?.id).toBe('mail')
  expect(mail?.scopes.filter((scope) => /:(manage|send)$/.test(scope))).toEqual(['messages:send', 'drafts:manage', 'labels:manage'])
  expect(full).toEqual({ id: 'full', scopes: requested })
  for (const preset of [readOnly, mail, full]) expect(preset?.scopes).toEqual(expect.arrayContaining([...ACCOUNT_SCOPES]))
})

test('presets never add unrequested scopes and drop duplicate choices', () => {
  expect(consentPresets(['messages:read', 'openid'])).toEqual([{ id: 'full', scopes: ['messages:read', 'openid'] }])
  expect(consentPresets(['domains:manage'])).toEqual([{ id: 'full', scopes: ['domains:manage'] }])
  expect(consentPresets(['messages:read', 'messages:send', 'offline_access'])).toEqual([
    { id: 'readOnly', scopes: ['messages:read', 'offline_access'] },
    { id: 'full', scopes: ['messages:read', 'messages:send', 'offline_access'] },
  ])
  expect(consentPresets(['messages:read', 'domains:manage']).map(({ id }) => id)).toEqual(['readOnly', 'full'])
})
