/**
 * Path and filesystem helpers for DeepSeek Harness data that must be read
 * and rewritten while DSH is not running.
 *
 * The session directory key and the session id path segment mirror the
 * released DSH JSONL persistence format. They are intentionally implemented
 * here instead of importing DSH internals so the offline CLI can run after
 * DSH has been fully quit.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, statfsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  stat,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/** Expand only the current user's `~` and `~/...`; leave other spellings alone. */
export function expandHomePath(value) {
  if (value === '~') return homedir()
  if (typeof value === 'string' && (value.startsWith('~/') || value.startsWith('~\\'))) {
    return join(homedir(), value.slice(2))
  }
  return value
}

/** Default harness home used by DSH Desktop on this platform. */
export function desktopHarnessHome() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'dsh-desktop', 'harness')
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'dsh-desktop', 'harness')
  }
  return join(homedir(), '.config', 'dsh-desktop', 'harness')
}

/**
 * Resolve the harness home used by the offline command. The running plugin
 * receives `DSH_HOME`; a terminal launch on a Desktop machine may not, so a
 * populated Desktop data directory is recognized before falling back to the
 * source installation default `~/.dsh`.
 */
export function detectHarnessHome(configured, env = process.env) {
  const explicit = typeof configured === 'string' && configured.trim() ? configured.trim() : undefined
  if (explicit !== undefined) return resolve(expandHomePath(explicit))
  const fromEnv = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : undefined
  if (fromEnv !== undefined) return resolve(expandHomePath(fromEnv))
  const desktop = desktopHarnessHome()
  if (
    existsSync(join(desktop, 'sessions'))
    || existsSync(join(desktop, 'storages', 'workspace.json'))
  ) return resolve(desktop)
  return resolve(join(homedir(), '.dsh'))
}

/** Canonical locations inside one harness home. */
export function harnessPaths(home) {
  const root = resolve(home)
  return {
    home: root,
    sessionsRoot: join(root, 'sessions'),
    workspaceFile: join(root, 'storages', 'workspace.json'),
    projectionCacheRoot: join(root, 'storages', 'session_projcache', 'sessions'),
    attachmentsRoot: join(root, 'attachments'),
  }
}

/**
 * Encode an arbitrary string into one collision-free path segment. This is
 * the released DSH session-id encoding: safe ASCII characters stay literal,
 * every other UTF-16 code unit becomes `~XXXX`, and `.`/`..` are escaped.
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Readable project directory key for a session cwd. This mirrors the
 * lossy grouping key used by DSH; it is not an identity by itself because
 * session ids still select distinct session directories under it.
 */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** Session directory beneath its project directory. */
export function sessionDirFor(sessionsRoot, cwd, id) {
  if (cwd === undefined) return join(sessionsRoot, '_no-cwd', encodeSegment(id))
  return join(sessionsRoot, projectKey(cwd), encodeSegment(id))
}

export function isSafeRecordKey(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id)
}

export async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

export async function regularFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

export async function directory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/** Resolve an existing directory through realpath. */
export async function resolveExistingDirectory(path) {
  if (typeof path !== 'string' || path.length === 0) throw new Error('路径不能为空')
  if (!isAbsolute(path)) throw new Error(`目标路径必须是绝对路径：${path}`)
  let canonical
  try {
    canonical = await realpath(path)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`目标目录不存在：${path}`)
    throw error
  }
  const info = await stat(canonical)
  if (!info.isDirectory()) throw new Error(`目标不是目录：${canonical}`)
  return canonical
}

/** Canonicalize path when it exists; otherwise return the recorded spelling. */
export async function canonicalIfPresent(path) {
  try {
    return await realpath(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return path
    throw error
  }
}

export function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function sha256Buffer(value) {
  return createHash('sha256').update(value).digest('hex')
}

export async function sha256File(path) {
  const hash = createHash('sha256')
  const data = await readFile(path)
  hash.update(data)
  return hash.digest('hex')
}

export async function sha256Range(path, start = 0, end = undefined) {
  const hash = createHash('sha256')
  const handle = await open(path, 'r')
  try {
    const size = (await handle.stat()).size
    const stop = end === undefined ? size : Math.min(end, size)
    let position = start
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    while (position < stop) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stop - position), position)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

/**
 * Stat-level directory fingerprint used to accept a plan only while the
 * selected session directories have not changed. It includes names, types,
 * sizes, modes, and nanosecond mtimes.
 */
export async function fingerprintDirectory(root) {
  const rows = []
  const walk = async (dir, relative) => {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      const info = await lstat(full, { bigint: true })
      if (entry.isSymbolicLink()) {
        rows.push({ path: rel, type: 'symlink' })
        continue
      }
      if (entry.isDirectory()) {
        rows.push({ path: rel, type: 'dir', mode: String(info.mode) })
        await walk(full, rel)
      } else if (entry.isFile()) {
        rows.push({
          path: rel,
          type: 'file',
          size: String(info.size),
          mode: String(info.mode),
          mtimeNs: String(info.mtimeNs),
        })
      } else {
        rows.push({ path: rel, type: 'other' })
      }
    }
  }
  await walk(root, '')
  return sha256Text(JSON.stringify(rows))
}

/** Reject symlinks or special files inside a session directory before it is copied. */
export async function assertPlainTree(root) {
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(root, entry.name)
    const info = await lstat(full)
    if (info.isSymbolicLink()) throw new Error(`会话目录中存在符号链接，拒绝迁移：${full}`)
    if (info.isDirectory()) await assertPlainTree(full)
    else if (!info.isFile()) throw new Error(`会话目录中存在特殊文件，拒绝迁移：${full}`)
  }
}

export async function listFileTotals(root) {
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
  await walk(root)
  return { files, bytes }
}

/** Copy one regular file and preserve its permission bits. */
export async function copyFileExact(source, target) {
  const info = await stat(source)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await copyFile(source, target)
  await chmod(target, info.mode & 0o777)
}

/** Recursively copy a small directory tree while preserving modes. */
export async function copyTreeExact(source, target) {
  await assertPlainTree(source)
  const info = await stat(source)
  await mkdir(target, { recursive: true, mode: info.mode & 0o777 })
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) await copyTreeExact(from, to)
    else await copyFileExact(from, to)
  }
}

/** Atomically replace a file and flush the new file and its directory. */
export async function atomicWriteFile(path, data, mode = 0o600) {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const handle = await open(temp, 'wx', mode)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temp, path)
    try {
      const dir = await open(dirname(path), 'r')
      try {
        await dir.sync()
      } finally {
        await dir.close()
      }
    } catch {
      // Directory fsync is not available on every platform.
    }
  } catch (error) {
    try { await rename(temp, `${temp}.failed`) } catch {}
    throw error
  }
}

/** Delete only an empty directory; missing is success. */
export async function removeEmptyDirectory(path) {
  try {
    await rmdir(path)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') throw error
  }
}

export function freeBytes(path) {
  try {
    const info = statfsSync(path)
    return Number(info.bsize) * Number(info.bavail)
  } catch {
    return null
  }
}
