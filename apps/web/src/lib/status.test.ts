import { expect, test } from 'bun:test'
import { messageStatusVariant } from './status'

test('only confirmed delivery is shown as success', () => {
  expect(messageStatusVariant('delivered')).toBe('success')
  expect(messageStatusVariant('accepted')).toBe('secondary')
  expect(messageStatusVariant('sent')).toBe('secondary')
})

test('failures, deferrals and pending work use distinct semantic variants', () => {
  expect(messageStatusVariant('bounced')).toBe('destructive')
  expect(messageStatusVariant('failed')).toBe('destructive')
  expect(messageStatusVariant('deferred')).toBe('warning')
  expect(messageStatusVariant('queued')).toBe('info')
  expect(messageStatusVariant('scheduled')).toBe('info')
})

test('neutral and unknown states stay quiet', () => {
  expect(messageStatusVariant('received')).toBe('outline')
  expect(messageStatusVariant('cancelled')).toBe('outline')
  expect(messageStatusVariant(undefined)).toBe('outline')
  expect(messageStatusVariant('something-new')).toBe('outline')
})
