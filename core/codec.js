/**
 * Released DSH session-format helpers needed for a lossless cwd migration.
 *
 * This module deliberately understands only the current v4 physical header
 * and the concatenated Zstandard frame container. Event bodies are copied
 * byte-for-byte and never decoded or re-encoded during a migration.
 */
import { createHash } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { SESSION_FORMAT_VERSION } from './constants.js'

const ZSTD_MAGIC = 0xFD2FB528
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const HEADER_REQUIRED = ['type', 'version', 'id', 'createdAt', 'isSeeded', 'delegationDepth']
const HEADER_OPTIONAL = ['cwd', 'parentSession', 'origin', 'agentPreset']
const HEADER_KEYS = new Set([...HEADER_REQUIRED, ...HEADER_OPTIONAL])

/** Scan a concatenated Zstandard buffer for complete frame ranges. */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

/** Read only the first complete Zstandard frame of a file. */
export async function readFirstZstdFrame(filePath) {
  const handle = await open(filePath, 'r')
  try {
    const fileSize = (await handle.stat()).size
    let buffer = Buffer.alloc(0)
    let position = 0
    while (position < fileSize) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, fileSize - position))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0) break
      position += bytesRead
      const next = chunk.subarray(0, bytesRead)
      buffer = buffer.length === 0 ? Buffer.from(next) : Buffer.concat([buffer, next])
      const scanned = scanZstdFrames(buffer, 1)
      if (scanned.frames.length === 1) {
        return { frame: buffer.subarray(0, scanned.frames[0].end), frameLength: scanned.frames[0].end, fileSize }
      }
      if (buffer.length > 16 * 1024 * 1024) {
        throw new Error(`Zstandard session header frame is unexpectedly large: ${filePath}`)
      }
    }
    throw new Error(`session log has no complete Zstandard header frame: ${filePath}`)
  } finally {
    await handle.close()
  }
}

/** Read the first raw JSONL line, including its line terminator. */
export async function readFirstLine(filePath) {
  const handle = await open(filePath, 'r')
  try {
    const fileSize = (await handle.stat()).size
    let buffer = Buffer.alloc(0)
    let position = 0
    while (position < fileSize) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, fileSize - position))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0) break
      position += bytesRead
      const next = chunk.subarray(0, bytesRead)
      buffer = buffer.length === 0 ? Buffer.from(next) : Buffer.concat([buffer, next])
      const newline = buffer.indexOf(0x0a)
      if (newline >= 0) return { headerBytes: buffer.subarray(0, newline + 1), headerLength: newline + 1, fileSize }
      if (buffer.length > 16 * 1024 * 1024) throw new Error(`raw session header line is unexpectedly long: ${filePath}`)
    }
    throw new Error(`session log is missing its header line terminator: ${filePath}`)
  } finally {
    await handle.close()
  }
}

export function compressionOf(filePath) {
  return filePath.endsWith('.zstd') ? 'zstd' : 'none'
}

export function assertSessionLogName(filePath) {
  const name = filePath.split(/[\\/]/u).pop() ?? ''
  const match = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/.exec(name)
  if (!match) throw new Error(`not a session log filename: ${name}`)
  return { version: match[1] === undefined ? 0 : Number(match[1]), compression: name.endsWith('.zstd') ? 'zstd' : 'none' }
}

function parseHeaderBytes(bytes, filePath) {
  let text
  try {
    text = bytes.toString('utf8')
  } catch (error) {
    throw new Error(`session header is not UTF-8: ${filePath}`, { cause: error })
  }
  if (!text.endsWith('\n')) throw new Error(`session header frame must end with one line break: ${filePath}`)
  const line = text.slice(0, -1)
  if (line.includes('\n')) throw new Error(`session header frame must contain exactly one line: ${filePath}`)
  let header
  try {
    header = JSON.parse(line)
  } catch (error) {
    throw new Error(`session header is not valid JSON: ${filePath}`, { cause: error })
  }
  validatePhysicalHeader(header, filePath)
  return header
}

/** Parse and validate one physical v4 session header. */
export function validatePhysicalHeader(header, label = 'session header') {
  if (typeof header !== 'object' || header === null || Array.isArray(header)) {
    throw new Error(`${label} must be a JSON object`)
  }
  for (const key of Object.keys(header)) {
    if (!HEADER_KEYS.has(key)) throw new Error(`${label} has unknown key: ${key}`)
  }
  for (const key of HEADER_REQUIRED) {
    if (!Object.hasOwn(header, key)) throw new Error(`${label} is missing ${key}`)
  }
  if (header.type !== 'session') throw new Error(`${label} must have type "session"`)
  if (header.version !== SESSION_FORMAT_VERSION) {
    throw new Error(`${label} is format v${String(header.version)}; this migration supports only v${SESSION_FORMAT_VERSION}`)
  }
  if (typeof header.id !== 'string' || header.id.length === 0) throw new Error(`${label} id must be a non-empty string`)
  if (!Number.isSafeInteger(header.createdAt) || header.createdAt < 0) {
    throw new Error(`${label} createdAt must be a non-negative safe integer`)
  }
  if (typeof header.isSeeded !== 'boolean') throw new Error(`${label} isSeeded must be a boolean`)
  if (!Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 0) {
    throw new Error(`${label} delegationDepth must be a non-negative safe integer`)
  }
  if (header.cwd !== undefined && (typeof header.cwd !== 'string' || !isAbsolute(header.cwd))) {
    throw new Error(`${label} cwd must be an absolute path`)
  }
  for (const key of ['parentSession', 'agentPreset']) {
    if (header[key] !== undefined && typeof header[key] !== 'string') {
      throw new Error(`${label} ${key} must be a string`)
    }
  }
  if (header.origin !== undefined && header.origin !== 'subagent' && header.origin !== 'side') {
    throw new Error(`${label} origin must be "subagent" or "side"`)
  }
  return header
}

/** Read the physical header and the exact first-frame length. */
export async function readSessionHeader(filePath) {
  const compression = compressionOf(filePath)
  if (compression === 'zstd') {
    const { frame, frameLength, fileSize } = await readFirstZstdFrame(filePath)
    let plain
    try {
      plain = zstdDecompressSync(frame)
    } catch (error) {
      throw new Error(`Zstandard header frame failed to decode: ${filePath}`, { cause: error })
    }
    return {
      header: parseHeaderBytes(plain, filePath),
      frameLength,
      frameBytes: frame,
      fileSize,
      compression,
    }
  }
  const { headerBytes, headerLength, fileSize } = await readFirstLine(filePath)
  return {
    header: parseHeaderBytes(headerBytes, filePath),
    frameLength: headerLength,
    frameBytes: headerBytes,
    fileSize,
    compression,
  }
}

export function buildHeaderFrame(header, compression) {
  validatePhysicalHeader(header, 'new session header')
  const line = Buffer.from(`${JSON.stringify(header)}\n`, 'utf8')
  if (compression === 'zstd') return zstdCompressSync(line, CHECKSUM_OPTIONS)
  return line
}

export function assertHeaderFrame(frame, compression, expected, label = 'session header') {
  const plain = compression === 'zstd' ? zstdDecompressSync(frame) : frame
  const actual = parseHeaderBytes(plain, label)
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`rewritten header does not match the expected header: ${label}`)
  return actual
}

export function patchHeaderCwd(header, targetPath) {
  if (!isAbsolute(targetPath)) throw new Error(`new cwd must be absolute: ${targetPath}`)
  const next = { ...header, cwd: targetPath }
  validatePhysicalHeader(next)
  if (!sameHeaderExceptCwd(header, next)) throw new Error('header changed beyond cwd')
  return next
}

export function sameHeaderExceptCwd(left, right) {
  const strip = (value) => {
    const copy = { ...value }
    delete copy.cwd
    return copy
  }
  return isDeepStrictEqual(strip(left), strip(right))
}

/**
 * Find real `workspace-root/change` events that record one of the supplied
 * cwds. Text in ordinary messages that merely mentions the event type is
 * ignored. A torn final frame is an uncommitted tail and is not scanned.
 */
export async function findWorkingDirectoryChanges(filePath, compression, cwds) {
  const wanted = new Set(cwds)
  const countByCwd = new Map()
  const data = await readFile(filePath)
  const lines = []
  if (compression === 'zstd') {
    const scanned = scanZstdFrames(data)
    if (scanned.frames.length === 0) throw new Error(`Zstandard session log has no frames: ${filePath}`)
    for (const frame of scanned.frames.slice(1)) {
      const plain = zstdDecompressSync(data.subarray(frame.start, frame.end))
      lines.push(plain.toString('utf8'))
    }
  } else {
    const firstNewline = data.indexOf(0x0a)
    if (firstNewline < 0) throw new Error(`raw session log has no header line: ${filePath}`)
    lines.push(data.subarray(firstNewline + 1).toString('utf8'))
  }
  for (const text of lines) {
    if (!text.includes('workspace-root/change')) continue
    for (const line of text.split('\n')) {
      if (!line.includes('workspace-root/change')) continue
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      if (record?.type !== 'workspace-root/change') continue
      const cwd = record?.data?.cwd
      if (typeof cwd !== 'string' || !wanted.has(cwd)) continue
      countByCwd.set(cwd, (countByCwd.get(cwd) ?? 0) + 1)
    }
  }
  return countByCwd
}

/** Hash the complete event-body byte range after the active header frame. */
export async function hashEventBody(filePath, headerFrameLength) {
  const hash = createHash('sha256')
  const handle = await open(filePath, 'r')
  try {
    const size = (await handle.stat()).size
    let position = headerFrameLength
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    while (position < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}
