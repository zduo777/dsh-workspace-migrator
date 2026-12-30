/**
 * Apply, roll back, and clean up one workspace session migration.
 *
 * The apply path is deliberately explicit: it runs only after the user has
 * fully quit DSH, re-checks every input, stages complete replacement session
 * directories, moves originals into a transaction backup, and commits the
 * registry and projection-cache changes last.
 */
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  assertPlainTree,
  atomicWriteFile,
  copyFileExact,
  copyTreeExact,
  encodeSegment,
  fingerprintDirectory,
  harnessPaths,
  pathExists,
  projectKey,
  removeEmptyDirectory,
  resolveExistingDirectory,
  sha256Buffer,
  sha256File,
} from './paths.js'
import {
  buildHeaderFrame,
  hashEventBody,
  readSessionHeader,
} from './codec.js'
import {
  readProjectionCache,
  serializeCacheDocument,
  updateCacheDocument,
} from './cache.js'
import {
  readWorkspaceRegistry,
  serializeWorkspaceDocument,
  withWorkspacePath,
} from './registry.js'
import { readPlanFile } from './plan.js'
import { scanSessionStore, countAttachments } from './scan.js'
import { MigrationError } from './errors.js'
import { RESULT_SCHEMA_VERSION } from './constants.js'

const FINAL_STATUSES = new Set(['committed', 'rolled-back', 'failed-before-apply'])
const INCOMPLETE_STATUSES = new Set([
  'created',
  'prepared',
  'moving-originals',
  'originals-moved',
  'installing',
  'installed',
  'workspace-written',
  'caches-written',
])

function nowIso() {
  return new Date().toISOString()
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/gu, '-')
}

function pathInside(parent, child) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function writeJsonAtomic(path, value, mode = 0o600) {
  await atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`, mode)
}

async function readJournal(txnDir) {
  const path = join(txnDir, 'journal.json')
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    throw new MigrationError(`transaction journal not found: ${path}`, { code: 'TXN_JOURNAL_MISSING', cause: error })
  }
  let journal
  try {
    journal = JSON.parse(raw)
  } catch (error) {
    throw new MigrationError(`transaction journal is not valid JSON: ${path}`, { code: 'TXN_JOURNAL_INVALID', cause: error })
  }
  return journal
}

async function saveJournal(txnDir, journal) {
  journal.updatedAt = nowIso()
  await writeJsonAtomic(join(txnDir, 'journal.json'), journal)
}

/**
 * DSH Desktop records the owning process in a small lock file while a profile
 * is in use. A live pid means at least one Desktop instance is still using the
 * same harness home. A CLI launch without that lock still requires the user's
 * explicit quit confirmation supplied to apply/rollback.
 */
export async function runningDshInstances(home) {
  const roots = [home, join(home, 'profiles')]
  const alive = []
  for (const root of roots) {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const lock = join(root, entry.name, '.desktop-profile-use.lock')
      let text
      try {
        text = await readFile(lock, 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      const match = /\b(\d+)\b/u.exec(text)
      if (match === null) continue
      const pid = Number(match[1])
      let running = false
      try {
        process.kill(pid, 0)
        running = true
      } catch (error) {
        if (error?.code === 'EPERM') running = true
      }
      if (running) alive.push({ pid, lock })
    }
  }
  return alive
}

export async function assertNoRunningDsh(home) {
  const alive = await runningDshInstances(home)
  if (alive.length > 0) {
    throw new MigrationError(
      `DSH 仍在运行（pid ${alive.map((item) => item.pid).join(', ')}）；请完全退出 DSH 后再执行`,
      { code: 'DSH_RUNNING', details: alive },
    )
  }
}

/** List transactions that still hold the DSH store in an intermediate state. */
export async function listTransactions(backupDir) {
  let entries
  try {
    entries = await readdir(backupDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const transactions = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const txnDir = join(backupDir, entry.name)
    const journalPath = join(txnDir, 'journal.json')
    let journal
    try {
      journal = JSON.parse(await readFile(journalPath, 'utf8'))
    } catch {
      continue
    }
    transactions.push({
      txnDir,
      planId: journal.planId,
      status: journal.status,
      createdAt: journal.createdAt,
      updatedAt: journal.updatedAt,
      targetPath: journal.targetPath,
      sourceWorkspaceId: journal.workspace?.id,
      sessionCount: journal.sessions?.length ?? 0,
      error: journal.error,
    })
  }
  transactions.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
  return transactions
}

async function assertNoIncompleteTransactions(backupDir) {
  const transactions = await listTransactions(backupDir)
  const incomplete = transactions.filter((item) => INCOMPLETE_STATUSES.has(item.status))
  if (incomplete.length > 0) {
    throw new MigrationError(
      `存在未完成的迁移事务，请先执行 rollback：${incomplete.map((item) => item.txnDir).join(', ')}`,
      { code: 'INCOMPLETE_TRANSACTION', details: incomplete },
    )
  }
}

/** Re-check that a plan still describes the exact current data. */
async function validatePlanStillCurrent(plan) {
  const paths = harnessPaths(plan.home)
  const registry = await readWorkspaceRegistry(paths.workspaceFile)
  if (registry.hash !== plan.workspace.workspaceFileHash) {
    throw new MigrationError('workspace 注册表在生成计划后已变化，请重新生成计划', { code: 'PLAN_STALE_WORKSPACE' })
  }
  const workspace = registry.byId.get(plan.workspace.id)
  if (workspace === undefined || workspace.path !== plan.workspace.pathBefore) {
    throw new MigrationError('源工作区记录在生成计划后已变化，请重新生成计划', { code: 'PLAN_STALE_WORKSPACE' })
  }
  if (!isDeepStrictEqual(workspace.sessionIds, plan.selection.memberIds)) {
    throw new MigrationError('工作区 sessionIds 在生成计划后已变化，请重新生成计划', { code: 'PLAN_STALE_MEMBERSHIP' })
  }
  if (plan.workspace.order !== undefined && !isDeepStrictEqual(registry.order, plan.workspace.order)) {
    throw new MigrationError('工作区顺序在生成计划后已变化，请重新生成计划', { code: 'PLAN_STALE_ORDER' })
  }
  const targetReal = await resolveExistingDirectory(plan.target.path)
  if (targetReal !== plan.target.path) {
    throw new MigrationError(`目标目录在生成计划后发生了变化：${targetReal}`, { code: 'PLAN_STALE_TARGET' })
  }
  const scan = await scanSessionStore(paths.sessionsRoot)
  if (scan.sessionIdsHash !== plan.global.sessionIdsHash) {
    throw new MigrationError('会话集合在生成计划后已变化，请重新生成计划', { code: 'PLAN_STALE_SESSIONS' })
  }
  for (const expected of plan.sessions) {
    const current = scan.byId.get(expected.id)
    if (current === undefined) throw new MigrationError(`会话 ${expected.id} 在生成计划后消失`, { code: 'PLAN_STALE_SESSION' })
    if (!isDeepStrictEqual(current.header, expected.header)) {
      throw new MigrationError(`会话 ${expected.id} 的 header 在生成计划后发生变化`, { code: 'PLAN_STALE_HEADER' })
    }
    const fingerprint = await fingerprintDirectory(expected.oldDir)
    if (fingerprint !== expected.dirFingerprint) {
      throw new MigrationError(`会话 ${expected.id} 的目录在生成计划后发生变化`, { code: 'PLAN_STALE_FILES' })
    }
    if (current.dir !== expected.oldDir || current.activeLogName !== expected.logName) {
      throw new MigrationError(`会话 ${expected.id} 的日志位置在生成计划后发生变化`, { code: 'PLAN_STALE_FILES' })
    }
    const cache = await readProjectionCache(paths.projectionCacheRoot, expected.id)
    if ((cache.hash ?? null) !== (expected.cache?.sha256 ?? null)) {
      throw new MigrationError(`会话 ${expected.id} 的投影缓存在生成计划后发生变化`, { code: 'PLAN_STALE_CACHE' })
    }
  }
  for (const shell of plan.shells) {
    if (!await pathExists(shell.oldDir)) {
      throw new MigrationError(`无日志会话目录在生成计划后消失：${shell.oldDir}`, { code: 'PLAN_STALE_SHELL' })
    }
    const fingerprint = await fingerprintDirectory(shell.oldDir)
    if (fingerprint !== shell.dirFingerprint) {
      throw new MigrationError(`无日志会话目录在生成计划后发生变化：${shell.oldDir}`, { code: 'PLAN_STALE_SHELL' })
    }
  }
  // Guard against a new selected directory appearing at the destination, and
  // against a plan whose destination was replaced with another workspace.
  for (const expected of [...plan.sessions, ...plan.shells]) {
    if (expected.newDir !== expected.oldDir && await pathExists(expected.newDir)) {
      throw new MigrationError(`目标会话目录在生成计划后出现：${expected.newDir}`, { code: 'PLAN_STALE_DESTINATION' })
    }
  }
  const attachments = await countAttachments(paths.attachmentsRoot)
  if (plan.attachments !== undefined
    && (attachments.files !== plan.attachments.files || attachments.bytes !== plan.attachments.bytes)) {
    throw new MigrationError('附件目录在生成计划后发生变化，请重新生成计划', { code: 'PLAN_STALE_ATTACHMENTS' })
  }
  return { paths, registry, workspace, scan }
}

async function writeAll(handle, buffer, position) {
  let written = 0
  while (written < buffer.length) {
    const result = await handle.write(buffer, written, buffer.length - written, position + written)
    if (result.bytesWritten === 0) throw new Error('short write while creating a session log')
    written += result.bytesWritten
  }
}

/**
 * Create a replacement log containing the new header frame and exactly the
 * original bytes after the old header frame. Event frames are never decoded
 * or re-encoded.
 */
async function writePatchedLog({ source, destination, oldHeader, newHeader, compression }) {
  const oldRead = await readSessionHeader(source)
  if (!isDeepStrictEqual(oldRead.header, oldHeader)) {
    throw new MigrationError('session header changed while building the replacement log', { code: 'PLAN_STALE_HEADER' })
  }
  const frame = buildHeaderFrame(newHeader, compression)
  const sourceInfo = await stat(source)
  const handle = await open(destination, 'wx', sourceInfo.mode & 0o777)
  try {
    await handle.writeFile(frame)
    const sourceHandle = await open(source, 'r')
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024)
      let position = oldRead.frameLength
      let destinationPosition = frame.length
      const size = (await sourceHandle.stat()).size
      while (position < size) {
        const { bytesRead } = await sourceHandle.read(buffer, 0, Math.min(buffer.length, size - position), position)
        if (bytesRead === 0) break
        await writeAll(handle, buffer.subarray(0, bytesRead), destinationPosition)
        position += bytesRead
        destinationPosition += bytesRead
      }
    } finally {
      await sourceHandle.close()
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
  await chmod(destination, sourceInfo.mode & 0o777)

  const newRead = await readSessionHeader(destination)
  if (!isDeepStrictEqual(newRead.header, newHeader)) {
    throw new MigrationError(`replacement log header verification failed: ${destination}`, { code: 'NEW_LOG_VERIFY_FAILED' })
  }
  const oldBodyHash = await hashEventBody(source, oldRead.frameLength)
  const newBodyHash = await hashEventBody(destination, newRead.frameLength)
  if (oldBodyHash !== newBodyHash) {
    throw new MigrationError(`event body changed while creating ${destination}`, { code: 'BODY_HASH_MISMATCH' })
  }
  const fullHash = await sha256File(destination)
  const size = (await stat(destination)).size
  return {
    frameLength: newRead.frameLength,
    size,
    bodySha256: newBodyHash,
    sha256: fullHash,
  }
}

async function copyTreeExceptTopLevel(source, target, excludedName) {
  await assertPlainTree(source)
  const info = await stat(source)
  await mkdir(target, { recursive: true, mode: info.mode & 0o777 })
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === excludedName) continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) await copyTreeExceptTopLevel(from, to, null)
    else await copyFileExact(from, to)
  }
}

async function fsyncDirectory(path) {
  try {
    const dir = await open(path, 'r')
    try { await dir.sync() } finally { await dir.close() }
  } catch {
    // Best effort: some platforms do not allow opening directories for fsync.
  }
}

function journalBase(plan, paths) {
  const targetBucket = join(paths.sessionsRoot, projectKey(plan.target.path))
  const all = [
    ...plan.sessions.map((session) => ({ ...session })),
    ...plan.shells.map((shell) => ({ ...shell })),
  ].sort((left, right) => left.id.localeCompare(right.id))
  return {
    schemaVersion: 1,
    planId: plan.id,
    planFile: plan.planFile,
    planDataDir: plan.dataDir,
    createdAt: plan.createdAt,
    updatedAt: nowIso(),
    status: 'created',
    home: plan.home,
    paths,
    targetPath: plan.target.path,
    workspace: {
      id: plan.workspace.id,
      title: plan.workspace.title,
      beforePath: plan.workspace.pathBefore,
      afterPath: plan.target.path,
      file: paths.workspaceFile,
      backupPath: undefined,
      beforeHash: plan.workspace.workspaceFileHash,
      afterHash: plan.workspace.workspaceAfterHash,
      mode: undefined,
    },
    targetBucket: {
      path: targetBucket,
      existedBefore: false,
      createdByMigration: false,
    },
    sessions: all.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      member: entry.member,
      oldDir: entry.oldDir,
      newDir: entry.newDir,
      backupPath: join(resolve(plan.backupDir), plan.id, 'originals', encodeSegment(entry.id)),
      stagedPath: join(resolve(plan.backupDir), plan.id, 'new', encodeSegment(entry.id)),
      logName: entry.logName ?? null,
      logFormat: entry.compression ?? null,
      cache: entry.kind === 'session' && entry.cache !== undefined
        ? {
            path: entry.cache.path,
            exists: entry.cache.exists,
            beforeHash: entry.cache.sha256 ?? null,
            afterHash: entry.cache.sha256 ?? null,
            update: entry.cache.update ?? null,
            backupPath: entry.cache.update
              ? join(resolve(plan.backupDir), plan.id, 'cache', `${encodeSegment(entry.id)}.json`)
              : undefined,
            mode: undefined,
          }
        : null,
      newLog: null,
    })),
    error: undefined,
  }
}

async function prepareCacheWrites(journal, plan, paths) {
  const writes = new Map()
  for (const session of plan.sessions) {
    const entry = journal.sessions.find((item) => item.id === session.id)
    if (entry?.cache === null || entry?.cache === undefined) continue
    const read = await readProjectionCache(paths.projectionCacheRoot, session.id)
    if ((read.hash ?? null) !== (session.cache?.sha256 ?? null)) {
      throw new MigrationError(`会话 ${session.id} 的投影缓存发生变化，请重新生成计划`, { code: 'PLAN_STALE_CACHE' })
    }
    if (entry.cache.update === null) {
      entry.cache.afterHash = read.hash ?? null
      continue
    }
    if (read.status !== 'ok') throw new MigrationError(`projection cache for ${session.id} is no longer valid`, { code: 'CACHE_INVALID' })
    const update = entry.cache.update
    const document = read.document
    if (update.identityCwd && document.record.identity.cwd !== session.header.cwd) {
      throw new MigrationError(`projection cache identity for ${session.id} no longer matches the plan`, { code: 'CACHE_STALE' })
    }
    if (update.workingDirectory && document.record.rows.workingDirectory?.val !== session.header.cwd) {
      throw new MigrationError(`projection cache workingDirectory for ${session.id} no longer matches the plan`, { code: 'CACHE_STALE' })
    }
    const next = updateCacheDocument(document, {
      newCwd: plan.target.path,
      identityCwd: update.identityCwd,
      workingDirectory: update.workingDirectory,
    })
    const text = serializeCacheDocument(next)
    const bytes = Buffer.from(text, 'utf8')
    const afterHash = sha256Buffer(bytes)
    if (read.status === 'ok') {
      const info = await stat(read.path)
      entry.cache.mode = info.mode & 0o777
      writes.set(session.id, { path: read.path, bytes, afterHash, mode: info.mode & 0o777, backupPath: entry.cache.backupPath })
    }
    entry.cache.afterHash = afterHash
  }
  return writes
}

/**
 * Public apply entry used by the offline CLI.
 */
export async function applyPlanFile({ planPath, confirmation = false, skipRunningCheck = false }) {
  const plan = await readPlanFile(planPath)
  if (plan.ok !== true || (plan.blockers?.length ?? 0) > 0) {
    throw new MigrationError('该计划还有阻塞项，不能执行 apply', { code: 'PLAN_BLOCKED', details: plan.blockers })
  }
  return applyPlan(plan, { planPath, confirmation, skipRunningCheck })
}

/**
 * @param {object} plan parsed plan (or read by applyPlanFile)
 * @param {{planPath?: string, confirmation: boolean, skipRunningCheck?: boolean, force?: boolean}} options
 */
export async function applyPlan(plan, options = {}) {
  if (options.confirmation !== true) {
    throw new MigrationError('必须显式确认 DSH 已完全退出（--yes-i-quit-dsh）', { code: 'CONFIRMATION_REQUIRED' })
  }
  if (plan.ok !== true || (plan.blockers?.length ?? 0) > 0) {
    throw new MigrationError('该计划还有阻塞项，不能执行 apply', { code: 'PLAN_BLOCKED', details: plan.blockers })
  }
  if (!options.skipRunningCheck) await assertNoRunningDsh(plan.home)
  const paths = harnessPaths(plan.home)
  const { registry, workspace } = await validatePlanStillCurrent(plan)
  if (!isDeepStrictEqual(workspace.sessionIds, plan.selection.memberIds)) {
    throw new MigrationError('workspace membership changed after planning', { code: 'PLAN_STALE_MEMBERSHIP' })
  }
  const afterDoc = withWorkspacePath(registry.doc, plan.workspace.id, plan.target.path)
  const afterWorkspaceBytes = Buffer.from(serializeWorkspaceDocument(afterDoc), 'utf8')
  const afterWorkspaceHash = sha256Buffer(afterWorkspaceBytes)
  if (afterWorkspaceHash !== plan.workspace.workspaceAfterHash) {
    throw new MigrationError('workspace after-state hash no longer matches the plan', { code: 'PLAN_STALE_WORKSPACE' })
  }
  const targetBucket = join(paths.sessionsRoot, projectKey(plan.target.path))
  const txnParent = resolve(plan.backupDir)
  await mkdir(txnParent, { recursive: true, mode: 0o700 })
  const rootStat = await stat(paths.sessionsRoot)
  const txnParentStat = await stat(txnParent)
  if (rootStat.dev !== txnParentStat.dev) {
    throw new MigrationError('backup directory and sessions are no longer on the same filesystem', { code: 'BACKUP_FILESYSTEM_MISMATCH' })
  }
  await assertNoIncompleteTransactions(plan.backupDir)
  const txnDir = join(txnParent, plan.id)
  if (await pathExists(txnDir)) throw new MigrationError(`transaction directory already exists: ${txnDir}`, { code: 'TXN_EXISTS' })

  const journal = journalBase(plan, paths)
  journal.planFile = options.planPath ?? plan.planFile
  journal.workspace.mode = (await stat(paths.workspaceFile)).mode & 0o777
  journal.targetBucket.existedBefore = await pathExists(targetBucket)
  journal.targetBucket.createdByMigration = false
  const cacheWrites = await prepareCacheWrites(journal, plan, paths)

  await mkdir(txnDir, { mode: 0o700 })
  await writeJsonAtomic(join(txnDir, 'journal.json'), journal)
  let liveTouched = false
  try {
    // Back up the two single-file domains before touching the live tree.
    await copyFileExact(paths.workspaceFile, join(txnDir, 'workspace.json'))
    journal.workspace.backupPath = join(txnDir, 'workspace.json')
    await mkdir(join(txnDir, 'cache'), { recursive: true, mode: 0o700 })
    for (const [id, write] of cacheWrites.entries()) {
      if (write.backupPath === undefined) continue
      await copyFileExact(write.path, write.backupPath)
    }
    await saveJournal(txnDir, journal)

    // Stage complete replacement session directories. Nothing in the live
    // session tree has changed at this point.
    for (const session of plan.sessions) {
      const entry = journal.sessions.find((item) => item.id === session.id)
      await copyTreeExceptTopLevel(session.oldDir, entry.stagedPath, session.logName)
      const newLog = await writePatchedLog({
        source: join(session.oldDir, session.logName),
        destination: join(entry.stagedPath, session.logName),
        oldHeader: session.header,
        newHeader: session.newHeader,
        compression: session.compression,
      })
      entry.newLog = newLog
    }
    for (const shell of plan.shells) {
      const entry = journal.sessions.find((item) => item.id === shell.id)
      await copyTreeExact(shell.oldDir, entry.stagedPath)
    }
    journal.status = 'prepared'
    await saveJournal(txnDir, journal)

    // Move originals to the transaction backup. From here on, a failure must
    // be rolled back before DSH is started again.
    liveTouched = true
    journal.status = 'moving-originals'
    await saveJournal(txnDir, journal)
    for (const session of journal.sessions) {
      await mkdir(dirname(session.backupPath), { recursive: true, mode: 0o700 })
      await rename(session.oldDir, session.backupPath)
    }
    await fsyncDirectory(join(txnDir, 'originals'))
    journal.status = 'originals-moved'
    await saveJournal(txnDir, journal)

    journal.status = 'installing'
    await saveJournal(txnDir, journal)
    if (!await pathExists(targetBucket)) {
      await mkdir(targetBucket, { mode: 0o700 })
      journal.targetBucket.createdByMigration = true
    }
    for (const session of journal.sessions) {
      await rename(session.stagedPath, session.newDir)
    }
    journal.status = 'installed'
    await saveJournal(txnDir, journal)

    await atomicWriteFile(paths.workspaceFile, afterWorkspaceBytes, journal.workspace.mode)
    journal.status = 'workspace-written'
    await saveJournal(txnDir, journal)

    for (const [id, write] of cacheWrites.entries()) {
      await atomicWriteFile(write.path, write.bytes, write.mode)
      const entry = journal.sessions.find((item) => item.id === id)
      if (entry?.cache) entry.cache.afterHash = write.afterHash
    }
    journal.status = 'caches-written'
    await saveJournal(txnDir, journal)

    const verification = await verifyAppliedPlan(plan, journal, paths)
    journal.status = 'committed'
    journal.completedAt = nowIso()
    journal.verification = verification
    await saveJournal(txnDir, journal)
    await writeResult(plan, journal, 'committed', verification)
    return { txnDir, journal, verification }
  } catch (error) {
    if (!liveTouched) {
      journal.status = 'failed-before-apply'
      journal.error = String(error?.message ?? error)
      try { await saveJournal(txnDir, journal) } catch {}
      throw error
    }
    try {
      await rollbackInternal({ txnDir, force: true })
    } catch (rollbackError) {
      throw new MigrationError(
        `迁移失败且自动回滚失败，请在确认 DSH 已退出后手动执行 rollback：${txnDir}`,
        { code: 'ROLLBACK_FAILED', cause: { error, rollbackError } },
      )
    }
    throw error
  }
}

async function readHeaderOrNull(filePath) {
  try {
    return await readSessionHeader(filePath)
  } catch {
    return undefined
  }
}

async function verifyAppliedPlan(plan, journal, paths) {
  const registry = await readWorkspaceRegistry(paths.workspaceFile)
  if (registry.hash !== plan.workspace.workspaceAfterHash) {
    throw new MigrationError('workspace registry did not reach the planned after-state', { code: 'VERIFY_FAILED' })
  }
  const workspace = registry.byId.get(plan.workspace.id)
  if (workspace === undefined || workspace.path !== plan.target.path) {
    throw new MigrationError('workspace path did not reach the target', { code: 'VERIFY_FAILED' })
  }
  if (!isDeepStrictEqual(workspace.sessionIds, plan.selection.memberIds)) {
    throw new MigrationError('workspace membership changed during migration', { code: 'VERIFY_FAILED' })
  }
  const scan = await scanSessionStore(paths.sessionsRoot)
  if (scan.sessionIdsHash !== plan.global.sessionIdsHash) {
    throw new MigrationError('session id set changed during migration', { code: 'VERIFY_FAILED' })
  }
  for (const entry of journal.sessions) {
    if (entry.kind === 'session') {
      const current = scan.byId.get(entry.id)
      if (current === undefined) throw new MigrationError(`migrated session is missing: ${entry.id}`, { code: 'VERIFY_FAILED' })
      if (current.dir !== entry.newDir) throw new MigrationError(`migrated session is in the wrong directory: ${entry.id}`, { code: 'VERIFY_FAILED' })
      if (current.header.cwd !== plan.target.path) throw new MigrationError(`migrated session cwd is wrong: ${entry.id}`, { code: 'VERIFY_FAILED' })
      if (entry.newLog !== null) {
        const hash = await sha256File(current.activeLogPath)
        if (hash !== entry.newLog.sha256) throw new MigrationError(`migrated session log hash changed: ${entry.id}`, { code: 'VERIFY_FAILED' })
      }
    } else if (!await pathExists(entry.newDir)) {
      throw new MigrationError(`migrated shell directory is missing: ${entry.id}`, { code: 'VERIFY_FAILED' })
    }
    if (entry.oldDir !== entry.newDir && await pathExists(entry.oldDir)) {
      throw new MigrationError(`old session directory still exists: ${entry.oldDir}`, { code: 'VERIFY_FAILED' })
    }
    if (entry.cache?.exists) {
      const read = await readProjectionCache(paths.projectionCacheRoot, entry.id)
      if ((read.hash ?? null) !== entry.cache.afterHash) {
        throw new MigrationError(`migrated projection cache hash mismatch: ${entry.id}`, { code: 'VERIFY_FAILED' })
      }
    }
  }
  const attachments = await countAttachments(paths.attachmentsRoot)
  if (plan.attachments !== undefined
    && (attachments.files !== plan.attachments.files || attachments.bytes !== plan.attachments.bytes)) {
    throw new MigrationError('attachment store changed during migration', { code: 'VERIFY_FAILED' })
  }
  return {
    ok: true,
    sessionCount: scan.sessionCount,
    workspacePath: workspace.path,
    targetBucket: journal.targetBucket.path,
    attachments,
  }
}

async function writeResult(plan, journal, status, verification) {
  const result = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    planId: plan.id,
    status,
    completedAt: nowIso(),
    transactionDir: join(resolve(plan.backupDir), plan.id),
    workspace: {
      id: plan.workspace.id,
      title: plan.workspace.title,
      before: plan.workspace.pathBefore,
      after: plan.target.path,
    },
    counts: plan.summary,
    verification,
    journalStatus: journal.status,
  }
  await writeJsonAtomic(join(plan.dataDir, 'results', `${plan.id}.json`), result)
  await writeJsonAtomic(join(join(resolve(plan.backupDir), plan.id), 'result.json'), result)
  return result
}

/**
 * Restore a transaction from its backup. With guard=true this is the public
 * rollback path and refuses if data no longer matches the migration's final
 * state; the apply failure path calls the same function with force=true.
 */
async function rollbackInternal({ txnDir, force = false, confirmation = false, skipRunningCheck = false }) {
  const resolvedTxn = resolve(txnDir)
  const journal = await readJournal(resolvedTxn)
  if (!force && confirmation !== true) {
    throw new MigrationError('回滚也必须显式确认 DSH 已完全退出（--yes-i-quit-dsh）', { code: 'CONFIRMATION_REQUIRED' })
  }
  if (!force && !skipRunningCheck) await assertNoRunningDsh(journal.home)
  if (journal.status === 'rolled-back') return { already: true, journal }
  const paths = harnessPaths(journal.home)
  const committed = journal.status === 'committed'
  if (committed && !force) {
    await assertCommittedDataUnchanged(journal, paths)
  }
  // The transaction has already been finalized, DSH has run on top of it and
  // the current files do not match the recorded after-state.
  const preDataStatus = journal.status === 'created' || journal.status === 'prepared'
  if (!preDataStatus) {
    // Restore restored files and sessions before marking the journal state.
    for (const entry of journal.sessions) {
      const backupExists = await pathExists(entry.backupPath)
      const newExists = await pathExists(entry.newDir)
      if (backupExists) {
        if (newExists) {
          if (!force && entry.kind === 'session' && entry.newLog !== null) {
            const current = await readHeaderOrNull(join(entry.newDir, entry.logName))
            const hash = await sha256File(join(entry.newDir, entry.logName))
            if (current === undefined || hash !== entry.newLog.sha256) {
              throw new MigrationError(`目标会话已被修改，拒绝回滚：${entry.newDir}`, { code: 'ROLLBACK_TARGET_CHANGED' })
            }
          }
          await rm(entry.newDir, { recursive: true, force: true })
        } else if (!force && entry.kind === 'session' && entry.newLog !== null && journal.status === 'committed') {
          throw new MigrationError(`已迁移会话目录缺失，拒绝回滚：${entry.newDir}`, { code: 'ROLLBACK_TARGET_MISSING' })
        }
        if (await pathExists(entry.oldDir)) {
          throw new MigrationError(`恢复原会话目录时发现路径已被占用：${entry.oldDir}`, { code: 'ROLLBACK_DESTINATION_OCCUPIED' })
        }
        await mkdir(dirname(entry.oldDir), { recursive: true, mode: 0o700 })
        await rename(entry.backupPath, entry.oldDir)
      } else if (!await pathExists(entry.oldDir)) {
        throw new MigrationError(`回滚备份缺失且原会话目录不存在：${entry.id}`, { code: 'ROLLBACK_BACKUP_MISSING' })
      }
      if (await pathExists(entry.stagedPath)) await rm(entry.stagedPath, { recursive: true, force: true })
    }
    if (journal.workspace.backupPath !== undefined && await pathExists(journal.workspace.backupPath)) {
      const backup = await readFile(journal.workspace.backupPath)
      await atomicWriteFile(paths.workspaceFile, backup, journal.workspace.mode ?? 0o600)
    }
    for (const entry of journal.sessions) {
      if (entry.cache?.backupPath !== undefined && await pathExists(entry.cache.backupPath)) {
        const backup = await readFile(entry.cache.backupPath)
        await atomicWriteFile(entry.cache.path, backup, entry.cache.mode ?? 0o600)
      }
    }
    if (journal.targetBucket?.createdByMigration) {
      await removeEmptyDirectory(journal.targetBucket.path)
    }
    await fsyncDirectory(paths.sessionsRoot)
  }
  journal.status = 'rolled-back'
  journal.completedAt = nowIso()
  journal.rollbackAt = nowIso()
  await saveJournal(resolvedTxn, journal)
  await writeRollbackResult(journal, resolvedTxn)
  return { already: false, journal }
}

async function assertCommittedDataUnchanged(journal, paths) {
  const workspaceHash = await sha256File(paths.workspaceFile)
  if (workspaceHash !== journal.workspace.afterHash) {
    throw new MigrationError(
      'workspace 注册表在迁移后已发生变化，无法安全回滚；请人工核对后处理',
      { code: 'ROLLBACK_AFTER_DSH_CHANGED' },
    )
  }
  for (const entry of journal.sessions) {
    if (entry.kind === 'session' && entry.newLog !== null) {
      if (!await pathExists(join(entry.newDir, entry.logName))) {
        throw new MigrationError(`已迁移会话日志缺失，无法安全回滚：${entry.id}`, { code: 'ROLLBACK_TARGET_MISSING' })
      }
      const hash = await sha256File(join(entry.newDir, entry.logName))
      if (hash !== entry.newLog.sha256) {
        throw new MigrationError(`已迁移会话日志在迁移后发生变化，无法安全回滚：${entry.id}`, { code: 'ROLLBACK_AFTER_DSH_CHANGED' })
      }
    }
  }
  for (const entry of journal.sessions) {
    if (entry.cache?.exists) {
      const read = await readProjectionCache(paths.projectionCacheRoot, entry.id)
      if ((read.hash ?? null) !== entry.cache.afterHash) {
        throw new MigrationError(`投影缓存在迁移后发生变化，无法安全回滚：${entry.id}`, { code: 'ROLLBACK_AFTER_DSH_CHANGED' })
      }
    }
  }
}

async function writeRollbackResult(journal, txnDir) {
  if (journal.planId === undefined) return
  const result = {
    schemaVersion: RESULT_SCHEMA_VERSION,
    planId: journal.planId,
    status: 'rolled-back',
    rolledBackAt: nowIso(),
    transactionDir: txnDir,
    workspace: {
      id: journal.workspace?.id,
      before: journal.workspace?.beforePath,
      after: journal.workspace?.afterPath,
    },
  }
  try {
    if (typeof journal.planFile === 'string') {
      const plan = JSON.parse(await readFile(journal.planFile, 'utf8'))
      if (typeof plan.dataDir === 'string') {
        await writeJsonAtomic(join(plan.dataDir, 'results', `${journal.planId}.json`), result)
      }
    } else if (typeof journal.planDataDir === 'string') {
      await writeJsonAtomic(join(journal.planDataDir, 'results', `${journal.planId}.json`), result)
    }
  } catch {
    // The journal is still authoritative when a custom plan/data directory is
    // no longer available.
  }
}

/** Public rollback: requires an explicit quit confirmation. */
export async function rollbackTransaction({ txnDir, confirmation = false, skipRunningCheck = false }) {
  return rollbackInternal({ txnDir, confirmation, skipRunningCheck })
}

/** Delete a completed transaction backup after the user has accepted it. */
export async function cleanupTransaction({ txnDir, yes = false }) {
  if (yes !== true) throw new MigrationError('清理备份需要显式 --yes', { code: 'CONFIRMATION_REQUIRED' })
  const journal = await readJournal(txnDir)
  if (!FINAL_STATUSES.has(journal.status)) {
    throw new MigrationError(`事务仍处于 ${journal.status}，请先回滚或完成它`, { code: 'TXN_NOT_FINAL' })
  }
  const base = resolve(journal.home)
  const target = resolve(txnDir)
  if (!pathInside(join(base, 'backup'), target) && !pathInside(join(base, 'state'), target)) {
    throw new MigrationError(`拒绝清理 harness 之外的路径：${target}`, { code: 'TXN_PATH_INVALID' })
  }
  await rm(target, { recursive: true, force: true })
  return { removed: target }
}
