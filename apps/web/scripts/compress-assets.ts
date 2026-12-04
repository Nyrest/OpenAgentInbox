import { readdir } from 'node:fs/promises'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

const directory = new URL('../dist/client/assets/', import.meta.url)
for (const name of await readdir(directory)) {
  if (!/\.(?:js|css|svg|json)$/i.test(name)) continue
  const asset = Bun.file(new URL(name, directory))
  if (asset.size < 1024) continue
  const bytes = await asset.bytes()
  const brotli = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
  const gzip = gzipSync(bytes)
  if (brotli.length < bytes.length) await Bun.write(new URL(name + '.br', directory), brotli)
  if (gzip.length < bytes.length) await Bun.write(new URL(name + '.gz', directory), gzip)
}
