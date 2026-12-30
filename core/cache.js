/**
 * Read and update the current per-record projection-cache documents. A cache
 * is derived data, but preserving it avoids rebuilding every projection after
 * a migration. Unknown or stale documents are left untouched for DSH to
 * rebuild rather than being guessed at.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isSafeRecordKey } from './paths.js'
import { PROJECTION_CACHE_VERSION, SESSION_FORMAT_VERSION } from './constants.js'
import { sha256Buffer } from './paths.js'

export function cacheFileFor(cacheRoot, id) {
  if (!isSafeRecordKey(id)) return undefined
  return join(cacheRoot, `${id}.json`)
}

/**
 * @returns {Promise<{
 *   path: string|undefined, exists: boolean, hash: string|undefined,
 *   version: number|undefined, document: unknown,
 *   status: 'missing'|'invalid'|'unsupported-version'|'ok', error?: string
 * }>}
 */
export async function readProjectionCache(cacheRoot, id) {
  const path = cacheFileFor(cacheRoot, id)
  if (path === undefined) return { path: undefined, exists: false, status: 'missing', document: undefined }
  let raw
  try {
    raw = await readFile(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return { path, exists: false, status: 'missing', document: undefined }
    throw error
  }
  const hash = sha256Buffer(raw)
  let document
  try {
    document = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    return { path, exists: true, hash, status: 'invalid', document: undefined, error: String(error?.message ?? error) }
  }
  if (typeof document !== 'object' || document === null || typeof document.version !== 'number'
    || typeof document.record !== 'object' || document.record === null) {
    return { path, exists: true, hash, status: 'invalid', document, error: 'projection cache document shape is invalid' }
  }
  if (document.version !== PROJECTION_CACHE_VERSION) {
    return { path, exists: true, hash, status: 'unsupported-version', document, error: `cache unit version ${document.version}` }
  }
  if (typeof document.record.identity !== 'object' || document.record.identity === null
    || typeof document.record.rows !== 'object' || document.record.rows === null) {
    return { path, exists: true, hash, status: 'invalid', document, error: 'projection cache record shape is invalid' }
  }
  return { path, exists: true, hash, status: 'ok', document }
}

/**
 * Whether this cache was folded from exactly the same session lifecycle as
 * the header. The inherited-event count is not in the header and is not
 * changed by a cwd migration, so it is left as-is.
 */
export function cacheLifecycleMatches(header, identity) {
  if (identity === undefined || identity === null || typeof identity !== 'object') return false
  return identity.formatVersion === SESSION_FORMAT_VERSION
    && identity.createdAt === header.createdAt
    && identity.isSeeded === header.isSeeded
}

export function validateCacheDocument(document) {
  if (typeof document !== 'object' || document === null) return false
  if (document.version !== PROJECTION_CACHE_VERSION) return false
  const record = document.record
  if (typeof record !== 'object' || record === null) return false
  if (typeof record.identity !== 'object' || record.identity === null) return false
  return typeof record.rows === 'object' && record.rows !== null
}

/** Return a clone with only the requested lifecycle and current-dir fields changed. */
export function updateCacheDocument(document, { newCwd, identityCwd, workingDirectory }) {
  if (!validateCacheDocument(document)) throw new Error('projection cache document is not a supported v7 record')
  const next = structuredClone(document)
  const record = next.record
  if (identityCwd) record.identity.cwd = newCwd
  if (workingDirectory) {
    const row = record.rows.workingDirectory
    if (row === undefined || typeof row !== 'object' || row === null) {
      throw new Error('projection cache has no workingDirectory row to update')
    }
    row.val = newCwd
  }
  return next
}

export function serializeCacheDocument(document) {
  return `${JSON.stringify(document, null, 2)}\n`
}
