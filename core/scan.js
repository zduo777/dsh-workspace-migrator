/** Read-only inventory of a DSH home before a workspace path migration. */
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readSessionHeader } from './codec.js'
import { MigrationError } from './errors.js'
import { encodeSegment, projectKey, sha256Text } from './paths.js'
import { SESSION_FORMAT_VERSION } from './constants.js'

const LOG_NAME = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/

function parseLogName(name) {
  const match = LOG_NAME.exec(name)
  if (match === null) return undefined
  return { version: match[1] === undefined ? 0 : Number(match[1]), compression: name.endsWith('.zstd') ? 'zstd' : 'none' }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Read every physical session header under `<home>/sessions` without loading
 * event bodies. A session directory with no log is returned as a shell.
 */
export async function scanSessionStore(sessionsRoot) {
  let buckets
  try {
    buckets = await readdir(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new MigrationError(`session root not found: ${sessionsRoot}`, { code: 'SESSIONS_ROOT_MISSING' })
    }
    throw error
  }
  const sessions = []
  const shells = []
  const failures = []

  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue
    const bucketPath = join(sessionsRoot, bucket.name)
    let entries
    try {
      entries = await readdir(bucketPath, { withFileTypes: true })
    } catch (error) {
      failures.push({ path: bucketPath, error: String(error?.message ?? error) })
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(bucketPath, entry.name)
      let files
      try {
        files = await readdir(dir, { withFileTypes: true })
      } catch (error) {
        failures.push({ path: dir, error: String(error?.message ?? error) })
        continue
      }
      const logs = []
      for (const file of files) {
        if (!file.isFile()) continue
        const parsed = parseLogName(file.name)
        if (parsed !== undefined) logs.push({ name: file.name, ...parsed })
      }
      if (logs.length === 0) {
        shells.push({
          kind: 'shell',
          encodedId: entry.name,
          bucket: bucket.name,
          dir,
          files: files.map((file) => file.name),
        })
        continue
      }
      const maxVersion = Math.max(...logs.map((log) => log.version))
      const activeLogs = logs.filter((log) => log.version === maxVersion)
      if (activeLogs.length !== 1) {
        failures.push({
          path: dir,
          error: `ambiguous active log generation: ${activeLogs.map((log) => log.name).join(', ')}`,
        })
        continue
      }
      const active = activeLogs[0]
      const logPath = join(dir, active.name)
      try {
        const read = await readSessionHeader(logPath)
        const header = read.header
        if (header.version !== SESSION_FORMAT_VERSION) {
          throw new Error(`session format v${header.version} is unsupported`)
        }
        const expectedDirName = encodeSegment(header.id)
        if (expectedDirName !== entry.name) {
          throw new Error(`session id does not match its directory name: ${entry.name} (expected ${expectedDirName})`)
        }
        const expectedBucket = header.cwd === undefined ? '_no-cwd' : projectKey(header.cwd)
        if (expectedBucket !== bucket.name) {
          throw new Error(`session cwd ${header.cwd ?? '(none)'} does not belong under bucket ${bucket.name}`)
        }
        sessions.push({
          kind: 'session',
          id: header.id,
          header,
          dir,
          bucket: bucket.name,
          encodedId: entry.name,
          activeLogName: active.name,
          activeLogPath: logPath,
          activeLogVersion: active.version,
          compression: active.compression,
          headerFrameLength: read.frameLength,
          logSize: read.fileSize,
          logFiles: logs,
          files: files.map((file) => file.name),
        })
      } catch (error) {
        failures.push({ path: dir, error: String(error?.message ?? error) })
      }
    }
  }

  if (failures.length > 0) {
    throw new MigrationError(
      `session store contains files this migration cannot safely read (${failures.length}): ${failures.slice(0, 3).map((item) => item.path).join(', ')}`,
      { code: 'SESSION_STORE_UNREADABLE', details: failures },
    )
  }

  const byId = new Map()
  const duplicates = []
  for (const session of sessions) {
    if (byId.has(session.id)) {
      duplicates.push({ id: session.id, paths: [byId.get(session.id).dir, session.dir] })
      continue
    }
    byId.set(session.id, session)
  }
  if (duplicates.length > 0) {
    throw new MigrationError(
      `duplicate session ids across storage directories: ${duplicates.slice(0, 3).map((item) => item.id).join(', ')}`,
      { code: 'DUPLICATE_SESSION_ID', details: duplicates },
    )
  }

  const byEncodedId = new Map()
  for (const shell of shells) {
    const list = byEncodedId.get(shell.encodedId) ?? []
    list.push(shell)
    byEncodedId.set(shell.encodedId, list)
  }

  const missingParents = []
  for (const session of sessions) {
    if (session.header.parentSession !== undefined && !byId.has(session.header.parentSession)) {
      missingParents.push({ id: session.id, parentSession: session.header.parentSession })
    }
  }

  const sortedIds = sessions.map((session) => session.id).sort()
  const projects = new Map()
  for (const session of sessions) {
    const key = session.header.cwd ?? '(no-cwd)'
    projects.set(key, (projects.get(key) ?? 0) + 1)
  }

  return {
    sessions,
    shells,
    byId,
    byEncodedId,
    duplicates,
    missingParents,
    sessionIdsHash: sha256Text(stableJson(sortedIds)),
    sessionCount: sessions.length,
    shellCount: shells.length,
    projectCounts: projects,
  }
}

export async function countAttachments(attachmentsRoot) {
  let files = 0
  let bytes = 0
  const walk = async (dir) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        files += 1
        bytes += (await stat(full)).size
      }
    }
  }
  await walk(attachmentsRoot)
  return { files, bytes }
}
