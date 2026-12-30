/**
 * Build a read-only migration plan. A plan never changes DSH data; it records
 * every invariant that the offline apply step will re-check before moving
 * anything.
 */
import { randomBytes } from 'node:crypto'
import { lstat, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  assertPlainTree,
  atomicWriteFile,
  canonicalIfPresent,
  encodeSegment,
  expandHomePath,
  fingerprintDirectory,
  freeBytes,
  harnessPaths,
  listFileTotals,
  pathExists,
  projectKey,
  resolveExistingDirectory,
  sessionDirFor,
  sha256Text,
} from './paths.js'
import { findWorkingDirectoryChanges, patchHeaderCwd } from './codec.js'
import { cacheLifecycleMatches, readProjectionCache } from './cache.js'
import { issue } from './errors.js'
import { PLAN_SCHEMA_VERSION, SUPPORTED_DSH_VERSION } from './constants.js'
import { withWorkspacePath, serializeWorkspaceDocument, readWorkspaceRegistry } from './registry.js'
import { countAttachments, scanSessionStore } from './scan.js'

function inside(parent, child) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function nearestExisting(path) {
  let current = resolve(path)
  for (;;) {
    try {
      await lstat(current)
      return current
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = join(current, '..')
      if (parent === current) return current
      current = resolve(parent)
    }
  }
}

function timestampId(date) {
  return `${date.toISOString().replace(/[:.]/gu, '-')}-${randomBytes(4).toString('hex')}`
}

export function defaultDataDir(home) {
  return join(home, 'state', 'workspace-migrator')
}

export function defaultBackupDir(home) {
  return join(home, 'backup', 'workspace-migrator')
}

/**
 * @param {{
 *   home: string,
 *   workspaceId: string,
 *   targetPath: string,
 *   dataDir?: string,
 *   backupDir?: string,
 * }} input
 */
export async function createPlan(input) {
  if (typeof input.workspaceId !== 'string' || input.workspaceId.length === 0) throw new Error('缺少 workspaceId')
  if (typeof input.targetPath !== 'string' || input.targetPath.length === 0) throw new Error('缺少目标目录')
  const home = resolve(input.home)
  const paths = harnessPaths(home)
  const dataDir = resolve(input.dataDir ?? defaultDataDir(home))
  const backupDir = resolve(input.backupDir ?? defaultBackupDir(home))
  const requestedTarget = expandHomePath(input.targetPath)
  if (!isAbsolute(requestedTarget)) throw new Error('目标目录必须是绝对路径')
  if (inside(paths.sessionsRoot, dataDir) || inside(paths.sessionsRoot, backupDir)) {
    throw new Error('插件数据目录和备份目录不能位于 sessions 目录内')
  }
  const now = new Date()
  const planId = timestampId(now)
  const plan = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    id: planId,
    createdAt: now.toISOString(),
    supportedDshVersion: SUPPORTED_DSH_VERSION,
    home,
    paths,
    dataDir,
    backupDir,
    targetPath: input.targetPath,
    planFile: planFilePath(dataDir, planId),
    ok: false,
    workspace: undefined,
    target: undefined,
    selection: undefined,
    sessions: [],
    attachments: undefined,
    global: undefined,
    blockers: [],
    warnings: [],
  }
  const blockers = plan.blockers
  const warnings = plan.warnings

  const registry = await readWorkspaceRegistry(paths.workspaceFile)
  const workspace = registry.byId.get(input.workspaceId)
  if (workspace === undefined) throw new Error(`找不到工作区 ${input.workspaceId}`)

  let targetReal
  try {
    targetReal = await resolveExistingDirectory(requestedTarget)
  } catch (error) {
    blockers.push(issue('TARGET_INVALID', String(error?.message ?? error)))
    return plan
  }
  const sourceEffective = await canonicalIfPresent(workspace.path)
  if (sourceEffective === targetReal) blockers.push(issue('TARGET_SAME', '目标目录与源工作区路径相同'))
  for (const other of registry.workspaces) {
    if (other.id === workspace.id) continue
    const otherEffective = await canonicalIfPresent(other.path)
    if (otherEffective === targetReal || other.path === targetReal) {
      blockers.push(issue('TARGET_WORKSPACE_EXISTS', `目标目录已登记为工作区「${other.title}」(${other.id})；本版本不支持合并工作区`))
      break
    }
  }
  const sessionsRootStat = await stat(paths.sessionsRoot).catch(() => undefined)
  if (sessionsRootStat === undefined || !sessionsRootStat.isDirectory()) {
    throw new Error(`session 根目录不存在：${paths.sessionsRoot}`)
  }
  const backupAncestor = await nearestExisting(backupDir)
  const backupStat = await stat(backupAncestor)
  if (backupStat.dev !== sessionsRootStat.dev) {
    blockers.push(issue('BACKUP_FILESYSTEM_MISMATCH', `备份目录与 sessions 不在同一文件系统：${backupDir}`))
  }

  const scan = await scanSessionStore(paths.sessionsRoot)
  const attachments = await countAttachments(paths.attachmentsRoot)
  plan.attachments = { root: paths.attachmentsRoot, ...attachments }
  if (scan.missingParents.length > 0) {
    warnings.push(issue(
      'MISSING_PARENT',
      `${scan.missingParents.length} 个会话引用了不存在的父会话；迁移不会改动这些父子字段`,
      scan.missingParents.slice(0, 20),
    ))
  }

  // Cache canonical cwd resolution across the whole inventory.
  const cwdCache = new Map()
  const effectiveFor = async (cwd) => {
    if (cwd === undefined) return undefined
    if (cwdCache.has(cwd)) return cwdCache.get(cwd)
    const effective = await canonicalIfPresent(cwd)
    cwdCache.set(cwd, effective)
    return effective
  }

  const memberIds = new Set(workspace.sessionIds)
  const selected = new Map()
  const missingMemberIds = []
  const memberMismatches = []
  const missingMemberLogs = []

  for (const id of workspace.sessionIds) {
    const session = scan.byId.get(id)
    if (session !== undefined) {
      const effective = await effectiveFor(session.header.cwd)
      if (session.header.cwd === undefined) {
        memberMismatches.push({ id, reason: 'header has no cwd' })
        continue
      }
      if (effective !== sourceEffective) {
        memberMismatches.push({ id, cwd: session.header.cwd, effective, expected: sourceEffective })
        continue
      }
      selected.set(id, { session, member: true })
      continue
    }
    const encoded = encodeSegment(id)
    const candidates = (scan.byEncodedId.get(encoded) ?? []).filter((shell) =>
      shell.bucket === projectKey(sourceEffective) || shell.bucket === projectKey(workspace.path))
    if (candidates.length === 1) {
      selected.set(id, { shell: candidates[0], member: true })
    } else if (candidates.length > 1) {
      missingMemberLogs.push({ id, reason: 'multiple headerless session shells match this member' })
    } else {
      missingMemberIds.push(id)
    }
  }

  for (const session of scan.sessions) {
    if (selected.has(session.id)) continue
    if (session.header.cwd === undefined) continue
    if (await effectiveFor(session.header.cwd) === sourceEffective) {
      selected.set(session.id, { session, member: memberIds.has(session.id) })
    }
  }
  for (const mismatch of memberMismatches) {
    blockers.push(issue('MEMBER_CWD_MISMATCH', `工作区成员 ${mismatch.id} 的会话头路径不指向源工作区，拒绝隐式重建成员关系`))
  }
  for (const item of missingMemberLogs) {
    blockers.push(issue('MEMBER_SHELL_AMBIGUOUS', `工作区成员 ${item.id} 对应多个无日志会话目录，无法确定要移动哪一个`))
  }
  for (const id of missingMemberIds) {
    warnings.push(issue('MEMBER_MISSING', `工作区成员 ${id} 在当前会话存储中不存在；成员记录会原样保留`))
  }

  const selectedSessions = [...selected.entries()].sort(([left], [right]) => left.localeCompare(right))
  if (selectedSessions.length === 0) {
    warnings.push(issue('NO_SESSIONS', '该工作区当前没有可迁移的物理会话'))
  }

  const newDirToId = new Map()
  const backupAvailable = freeBytes(backupAncestor)
  let stagingBytes = 0
  for (const [id, item] of selectedSessions) {
    if (item.session !== undefined) {
      const session = item.session
      if (session.logFiles.length !== 1) {
        blockers.push(issue('MULTIPLE_LOG_GENERATIONS', `会话 ${id} 有 ${session.logFiles.length} 个日志代际；当前版本只迁移单代际会话`))
      }
      try {
        await assertPlainTree(session.dir)
        const fingerprint = await fingerprintDirectory(session.dir)
        const totals = await listFileTotals(session.dir)
        stagingBytes += totals.bytes
        const header = session.header
        const newHeader = patchHeaderCwd(header, targetReal)
        const newDir = sessionDirFor(paths.sessionsRoot, targetReal, id)
        if (newDirToId.has(newDir) && newDirToId.get(newDir) !== id) {
          blockers.push(issue('DESTINATION_COLLISION', `多个会话会落到同一目录：${newDir}`))
        }
        newDirToId.set(newDir, id)
        if (newDir !== session.dir && await pathExists(newDir)) {
          blockers.push(issue('DESTINATION_ALREADY_EXISTS', `目标会话目录已存在，拒绝覆盖：${newDir}`))
        }
        const cache = await inspectCache({
          id,
          header,
          cacheRoot: paths.projectionCacheRoot,
          targetReal,
          sourceEffective,
          logPath: session.activeLogPath,
          compression: session.compression,
          warnings,
        })
        selected.set(id, {
          ...item,
          kind: 'session',
          id,
          oldCwd: header.cwd,
          newCwd: targetReal,
          oldDir: session.dir,
          newDir,
          logName: session.activeLogName,
          compression: session.compression,
          header,
          newHeader,
          headerHash: sha256Text(JSON.stringify(header)),
          dirFingerprint: fingerprint,
          files: session.files,
          cache,
        })
      } catch (error) {
        blockers.push(issue('SESSION_INVALID', `会话 ${id} 无法纳入迁移：${String(error?.message ?? error)}`))
      }
    } else if (item.shell !== undefined) {
      const shell = item.shell
      try {
        await assertPlainTree(shell.dir)
      } catch (error) {
        blockers.push(issue('SESSION_INVALID', `无日志会话 ${id} 无法纳入迁移：${String(error?.message ?? error)}`))
      }
      const fingerprint = await fingerprintDirectory(shell.dir)
      const totals = await listFileTotals(shell.dir)
      stagingBytes += totals.bytes
      const newDir = sessionDirFor(paths.sessionsRoot, targetReal, id)
      if (newDirToId.has(newDir) && newDirToId.get(newDir) !== id) {
        blockers.push(issue('DESTINATION_COLLISION', `多个会话会落到同一目录：${newDir}`))
      }
      newDirToId.set(newDir, id)
      if (newDir !== shell.dir && await pathExists(newDir)) {
        blockers.push(issue('DESTINATION_ALREADY_EXISTS', `目标会话目录已存在，拒绝覆盖：${newDir}`))
      }
      selected.set(id, {
        ...item,
        kind: 'shell',
        id,
        oldDir: shell.dir,
        newDir,
        dirFingerprint: fingerprint,
        files: shell.files,
      })
    }
  }

  if (backupAvailable !== null && backupAvailable < stagingBytes + 1024 * 1024) {
    blockers.push(issue('INSUFFICIENT_SPACE', `备份文件系统可用空间不足：需要约 ${stagingBytes + 1024 * 1024} 字节，可用 ${backupAvailable}`))
  }

  const selectedList = [...selected.values()].sort((left, right) => left.id.localeCompare(right.id))
  const selectedIds = selectedList.map((item) => item.id)
  const unlistedIds = selectedList.filter((item) => !item.member).map((item) => item.id)
  const sessions = selectedList.filter((item) => item.kind === 'session')
  const shells = selectedList.filter((item) => item.kind === 'shell')
  const subagentCount = sessions.filter((item) => item.header.origin === 'subagent').length
  const cacheUpdates = sessions.filter((item) => item.cache?.update !== null && item.cache?.update !== undefined).length
  const hostDirChangeIds = sessions.filter((item) => (item.cache?.eventsToOld ?? 0) > 0).map((item) => item.id)
  let workspaceAfterHash = null
  try {
    const currentWorkspace = withWorkspacePath(registry.doc, workspace.id, targetReal)
    workspaceAfterHash = sha256Text(serializeWorkspaceDocument(currentWorkspace))
  } catch (error) {
    blockers.push(issue('WORKSPACE_AFTER_INVALID', `目标路径会破坏工作区注册表约束：${String(error?.message ?? error)}`))
  }
  const sessionIdsHash = scan.sessionIdsHash

  plan.workspace = {
    id: workspace.id,
    title: workspace.title,
    pathBefore: workspace.path,
    sourceEffective,
    targetPath: targetReal,
    workspaceFile: paths.workspaceFile,
    workspaceFileHash: registry.hash,
    workspaceAfterHash,
    memberCount: workspace.sessionIds.length,
    archivedCount: workspace.sessionIds.filter((id) => registry.archivedSessionIds.includes(id)).length,
    pinnedCount: workspace.sessionIds.filter((id) => registry.pinnedSessionIds.includes(id)).length,
    order: registry.order,
  }
  plan.target = { requested: input.targetPath, expanded: requestedTarget, path: targetReal }
  plan.selection = {
    memberIds: workspace.sessionIds,
    selectedIds,
    unlistedIds,
    sessionIdsHash,
    sessionCountAtPlan: scan.sessionCount,
    shellCountAtPlan: scan.shellCount,
    sessionCount: sessions.length,
    shellCount: shells.length,
    subagentCount,
    archivedSelectedCount: selectedIds.filter((id) => registry.archivedSessionIds.includes(id)).length,
    pinnedSelectedCount: selectedIds.filter((id) => registry.pinnedSessionIds.includes(id)).length,
    cacheCount: sessions.filter((item) => item.cache?.exists).length,
    cacheUpdateCount: cacheUpdates,
    hostDirChangeIds,
    missingMemberIds,
  }
  plan.global = {
    sessionStoreRoot: paths.sessionsRoot,
    sessionIdsHash: scan.sessionIdsHash,
    sessionCountAtPlan: scan.sessionCount,
    shellCountAtPlan: scan.shellCount,
    missingParentCount: scan.missingParents.length,
    missingParentIds: scan.missingParents,
    duplicateIds: scan.duplicates,
  }
  plan.sessions = sessions
  plan.shells = shells
  plan.blockers = blockers
  plan.warnings = warnings
  plan.ok = blockers.length === 0
  plan.summary = {
    selected: selectedList.length,
    sessions: sessions.length,
    shells: shells.length,
    unlisted: unlistedIds.length,
    subagents: subagentCount,
    cacheUpdates,
    hostDirChanges: hostDirChangeIds.length,
    stagingBytes,
    backupAvailable,
  }
  return plan
}

export function planFilePath(dataDir, planId) {
  return join(resolve(dataDir), 'plans', `${planId}.json`)
}

export async function writePlanFile(plan) {
  const path = planFilePath(plan.dataDir, plan.id)
  await atomicWriteFile(path, `${JSON.stringify(plan, null, 2)}\n`, 0o600)
  return path
}

/**
 * Decide which cached fields can be updated without guessing about derived
 * history. Only the lifecycle cwd and a header-derived current directory are
 * rewritten; title, outline, inbox, and other historical text stay untouched.
 */
async function inspectCache({ id, header, cacheRoot, targetReal, sourceEffective, logPath, compression, warnings }) {
  const read = await readProjectionCache(cacheRoot, id)
  const base = {
    path: read.path ?? null,
    exists: read.exists,
    sha256: read.hash ?? null,
    status: read.status,
    version: read.document?.version,
    update: null,
    eventsToOld: 0,
  }
  if (read.status === 'missing') return base
  if (read.status !== 'ok') {
    warnings.push(issue('CACHE_UNREADABLE', `会话 ${id} 的投影缓存不会被本次迁移更新（${read.status}${read.error ? `: ${read.error}` : ''}）`))
    return base
  }
  const identity = read.document.record.identity
  if (!cacheLifecycleMatches(header, identity)) {
    warnings.push(issue('CACHE_STALE', `会话 ${id} 的投影缓存与当前 header 生命周期不一致，保持原样由 DSH 重建`))
    return base
  }
  const identityCwd = identity.cwd
  const identityChange = identityCwd === header.cwd
  if (!identityChange && identityCwd !== targetReal) {
    warnings.push(issue('CACHE_CWD_MISMATCH', `会话 ${id} 的投影缓存 cwd 与 header 不一致，保持原样由 DSH 重建`))
    return base
  }
  let workingDirectoryChange = false
  let workingDirectoryOld
  const row = read.document.record.rows.workingDirectory
  if (typeof row?.val === 'string' && row.val === header.cwd) {
    workingDirectoryOld = row.val
    const changes = await findWorkingDirectoryChanges(logPath, compression, new Set([header.cwd, sourceEffective]))
    const count = [...changes.values()].reduce((sum, value) => sum + value, 0)
    base.eventsToOld = count
    if (count === 0) workingDirectoryChange = true
    else {
      warnings.push(issue(
        'WORKING_DIRECTORY_CHANGE_EVENT',
        `会话 ${id} 有 ${count} 条把工作目录改回旧路径的 workspace-root/change 事件，当前目录仍按历史记录保留旧路径`,
      ))
    }
  }
  if (identityChange || workingDirectoryChange) {
    base.update = {
      path: read.path,
      sha256Before: read.hash,
      identityCwd: identityChange,
      workingDirectory: workingDirectoryChange,
      workingDirectoryOld,
    }
  }
  return base
}

export async function readPlanFile(path) {
  const plan = JSON.parse((await readFile(path)).toString('utf8'))
  if (plan?.schemaVersion !== PLAN_SCHEMA_VERSION) {
    throw new Error(`unsupported migration plan schema: ${String(plan?.schemaVersion)}`)
  }
  if (typeof plan.id !== 'string' || typeof plan.home !== 'string' || typeof plan.backupDir !== 'string') {
    throw new Error('migration plan is missing required fields')
  }
  return plan
}
