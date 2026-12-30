import { constants, zstdCompressSync } from 'node:zlib'

const CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

export function zlibSyncFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM)
}
