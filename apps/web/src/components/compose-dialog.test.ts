import { expect, test } from 'bun:test'
import { updateDraftSchema } from '@openagentinbox/core'
import { composeValues, draftPayload, sendFields } from './compose-dialog'

test('send now preserves edited and empty subjects after prefilling each mode', () => {
  const original = { inboxId: 'i', messageId: 'm', subject: 'Topic' }
  for (const [mode, initial] of [
    [{ kind: 'new' }, ''],
    [{ kind: 'reply', ...original }, 'Re: Topic'],
    [{ kind: 'forward', ...original }, 'Fwd: Topic'],
  ] as const) {
    const values = composeValues(mode)
    expect(sendFields(values).subject).toBe(initial)
    for (const subject of ['  edited  ', '']) {
      expect(sendFields({ ...values, subject }).subject).toBe(subject)
    }
  }
})

test('draft updates explicitly clear subject, bodies and recipients through the server validator', () => {
  const data = draftPayload({ inboxId: 'i', to: '', cc: '', bcc: '', subject: '', textBody: '', htmlBody: '' })
  expect(updateDraftSchema.parse({ ...data, draftId: 'd', revision: 1 })).toEqual({
    inboxId: 'i', draftId: 'd', revision: 1, recipients: [], subject: '', textBody: null, htmlBody: null,
  })
})
