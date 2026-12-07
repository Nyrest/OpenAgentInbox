import { expect, test } from 'bun:test'
import { createTrustedClientIP } from './client-ip.server'

test('accepts a forwarding chain through private and loopback peers', () => {
  const resolve = createTrustedClientIP()
  expect(resolve('192.0.2.1', '192.0.2.2')).toBe('192.0.2.1')
  expect(resolve('192.168.2.1', '192.0.2.2')).toBe('192.0.2.2')
  expect(resolve('::1', '192.0.2.2, 2001:db8:2::001, fd00:1::1, 172.31.0.2, 127.0.0.2')).toBe('2001:db8:2::1')
  expect(resolve('::ffff:10.0.0.1', 'bad-data, 192.0.2.3, 10.0.0.2')).toBe('192.0.2.3')
  expect(resolve('10.0.0.1', '192.0.2.3, bad-hop')).toBe('10.0.0.1')
  expect(resolve('10.0.0.1', '10.0.0.2')).toBe('10.0.0.1')
})
