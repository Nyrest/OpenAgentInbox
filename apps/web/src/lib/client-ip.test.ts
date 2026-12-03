import { expect, test } from 'bun:test'
import { createTrustedClientIP } from './client-ip.server'

test('accepts a forwarding chain only through explicitly trusted peers and hops', () => {
  const resolve = createTrustedClientIP('10.0.0.0/24, 2001:db8:1::/64')
  expect(resolve('192.0.2.1', '192.0.2.2')).toBe('192.0.2.1')
  expect(resolve('10.0.0.1', '192.0.2.2, 2001:db8:2::001, 2001:db8:1::1')).toBe('2001:db8:2::1')
  expect(resolve('::ffff:10.0.0.1', 'bad-data, 192.0.2.3, 10.0.0.2')).toBe('192.0.2.3')
  expect(resolve('10.0.0.1', '192.0.2.3, bad-hop')).toBe('10.0.0.1')
  expect(resolve('10.0.0.1', '10.0.0.2')).toBe('10.0.0.1')
  expect(createTrustedClientIP()('10.0.0.1', '192.0.2.3')).toBe('10.0.0.1')
  expect(() => createTrustedClientIP('0.0.0.0/0')).toThrow()
  expect(() => createTrustedClientIP('example.com')).toThrow()
})
