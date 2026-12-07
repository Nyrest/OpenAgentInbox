import { BlockList, isIP } from 'node:net'

function normalizeIP(value: string): string | undefined {
  const version = isIP(value)
  if (version === 4) return value
  if (version !== 6 || value.includes('%')) return undefined
  const address = new URL(`http://[${value}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(address)
  if (!mapped) return address
  const high = Number.parseInt(mapped[1]!, 16)
  const low = Number.parseInt(mapped[2]!, 16)
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
}

export function createTrustedClientIP() {
  const rules = new BlockList()
  rules.addSubnet('127.0.0.0', 8)
  rules.addSubnet('10.0.0.0', 8)
  rules.addSubnet('172.16.0.0', 12)
  rules.addSubnet('192.168.0.0', 16)
  rules.addSubnet('::1', 128, 'ipv6')
  rules.addSubnet('fc00::', 7, 'ipv6')

  const isTrusted = (address: string) => rules.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6')
  return (peer: string | undefined, forwarded: string | null): string | undefined => {
    const address = peer && normalizeIP(peer)
    if (!address || !forwarded || !isTrusted(address)) return address || undefined
    for (const hop of forwarded.split(',').reverse()) {
      const candidate = normalizeIP(hop.trim())
      if (!candidate) return address
      if (!isTrusted(candidate)) return candidate
    }
    return address
  }
}
