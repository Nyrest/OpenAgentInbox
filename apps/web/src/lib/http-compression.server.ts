export const compressedSuffix = { br: '.br', gzip: '.gz' } as const
type Coding = keyof typeof compressedSuffix

export function selectCompression(header: string | null, available: readonly Coding[] = ['br', 'gzip']): Coding | undefined {
  if (!header) return
  const quality = new Map<string, number>()
  for (const entry of header.toLowerCase().split(',')) {
    const [coding, ...parameters] = entry.trim().split(';')
    const q = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith('q='))
    const value = q === undefined ? 1 : Number(q.slice(2))
    if (coding && Number.isFinite(value) && value >= 0 && value <= 1) quality.set(coding.trim(), value)
  }
  let selected: Coding | undefined
  let best = 0
  for (const coding of available) {
    const value = quality.get(coding) ?? quality.get('*') ?? 0
    if (value > best) {
      selected = coding
      best = value
    }
  }
  return selected && best >= (quality.get('identity') ?? 0) ? selected : undefined
}
