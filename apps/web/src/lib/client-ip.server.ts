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

export function createTrustedClientIP(config?: string) {
  const rules = new BlockList()
  for (const item of config?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? []) {
    const [host, prefix, extra] = item.split('/')
    const address = normalizeIP(host ?? '')
    if (!address || extra !== undefined || (prefix !== undefined && !/^\d{1,3}$/.test(prefix))) {
      throw new Error('AUTH_TRUSTED_PROXY_CIDRS must contain IP addresses or CIDR ranges')
    }
    const family = isIP(address) === 4 ? 'ipv4' : 'ipv6'
    const bits = family === 'ipv4' ? 32 : 128
    // An IPv4-mapped IPv6 subnet translates directly into its IPv4 counterpart.
    const length = prefix === undefined ? bits : Number(prefix) - (family === 'ipv4' && isIP(host!) === 6 ? 96 : 0)
    if (length < 1 || length > bits) throw new Error('AUTH_TRUSTED_PROXY_CIDRS contains an invalid prefix')
    rules.addSubnet(address, length, family)
  }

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
