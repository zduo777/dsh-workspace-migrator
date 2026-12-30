/** Read-only consistency verification for a harness home. */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readProjectionCache } from './cache.js'
import { countAttachments, scanSessionStore } from './scan.js'
import { readWorkspaceRegistry } from './registry.js'
import { canonicalIfPresent, harnessPaths, isSafeRecordKey } from './paths.js'
import { issue } from './errors.js'

export async function verifyHome(home) {
  const paths = harnessPaths(home)
  const errors = []
  const warnings = []
  let registry
  try {
    registry = await readWorkspaceRegistry(paths.workspaceFile)
  } catch (error) {
    return {
      ok: false,
      errors: [issue(error?.code ?? 'WORKSPACE_REGISTRY_ERROR', String(error?.message ?? error))],
      warnings,
      summary: {},
    }
  }
  let scan
  try {
    scan = await scanSessionStore(paths.sessionsRoot)
  } catch (error) {
    return {
      ok: false,
      errors: [issue(error?.code ?? 'SESSION_STORE_ERROR', String(error?.message ?? error))],
      warnings,
      summary: { workspaceCount: registry.workspaces.length },
    }
  }

  const missingMembers = []
  const invalidMembers = []
  for (const workspace of registry.workspaces) {
    const wsPath = await canonicalIfPresent(workspace.path)
    for (const id of workspace.sessionIds) {
      const session = scan.byId.get(id)
      if (session === undefined) {
        missingMembers.push({ workspaceId: workspace.id, sessionId: id })
        continue
      }
      const cwd = session.header.cwd
      if (cwd === undefined) {
        invalidMembers.push({ workspaceId: workspace.id, sessionId: id, reason: 'header has no cwd' })
        continue
      }
      const effective = await canonicalIfPresent(cwd)
      if (effective !== wsPath) {
        invalidMembers.push({ workspaceId: workspace.id, sessionId: id, cwd, workspacePath: workspace.path })
      }
    }
  }
  if (missingMembers.length > 0) {
    warnings.push(issue('MEMBER_MISSING', `${missingMembers.length} 个注册成员在当前会话存储中不存在`, missingMembers.slice(0, 20)))
  }
  if (invalidMembers.length > 0) {
    warnings.push(issue('MEMBER_CWD_MISMATCH', `${invalidMembers.length} 个注册成员的 header.cwd 不指向其工作区`, invalidMembers.slice(0, 20)))
  }

  const cacheRootEntries = await readdir(join(paths.projectionCacheRoot), { withFileTypes: true }).catch(() => [])
  const cacheFiles = new Map()
  for (const entry of cacheRootEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const id = entry.name.slice(0, -'.json'.length)
    if (!isSafeRecordKey(id)) continue
    cacheFiles.set(id, join(paths.projectionCacheRoot, entry.name))
  }
  const cacheMismatches = []
  const cacheUnreadable = []
  let matched = 0
  for (const session of scan.sessions) {
    if (!cacheFiles.has(session.id)) continue
    const cache = await readProjectionCache(paths.projectionCacheRoot, session.id)
    if (cache.status !== 'ok') {
      cacheUnreadable.push({ id: session.id, status: cache.status, error: cache.error })
      continue
    }
    const identity = cache.document.record.identity
    const matches = identity.formatVersion === session.header.version
      && identity.createdAt === session.header.createdAt
      && identity.cwd === session.header.cwd
      && identity.isSeeded === session.header.isSeeded
    if (matches) matched += 1
    else {
      cacheMismatches.push({
        id: session.id,
        headerCwd: session.header.cwd,
        cacheCwd: identity.cwd,
        reason: 'projection cache lifecycle does not match session header',
      })
    }
  }
  const orphans = [...cacheFiles.keys()].filter((id) => !scan.byId.has(id))
  if (cacheMismatches.length > 0) {
    warnings.push(issue('CACHE_MISMATCH', `${cacheMismatches.length} 条投影缓存与当前会话 header 不匹配（下一次打开会重建）`, cacheMismatches.slice(0, 20)))
  }
  if (cacheUnreadable.length > 0) {
    warnings.push(issue('CACHE_UNREADABLE', `${cacheUnreadable.length} 条投影缓存不可用或版本不受本插件支持`, cacheUnreadable.slice(0, 20)))
  }
  if (orphans.length > 0) {
    warnings.push(issue('CACHE_ORPHANS', `${orphans.length} 条投影缓存没有对应会话`, orphans.slice(0, 20)))
  }
  if (scan.missingParents.length > 0) {
    warnings.push(issue('MISSING_PARENTS', `${scan.missingParents.length} 个会话的子代理父会话不存在`, scan.missingParents.slice(0, 20)))
  }
  if (scan.shells.length > 0) {
    warnings.push(issue('LOGLESS_SHELLS', `${scan.shells.length} 个会话目录只有锁文件而没有日志`, scan.shells.slice(0, 20).map((shell) => shell.dir)))
  }

  const attachments = await countAttachments(paths.attachmentsRoot)
  const multiGeneration = scan.sessions.filter((session) => session.logFiles.length !== 1)
  if (multiGeneration.length > 0) {
    warnings.push(issue('MULTIPLE_GENERATIONS', `${multiGeneration.length} 个会话存在多个日志代际；当前迁移版本不会迁移这类会话`))
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      home,
      workspaceCount: registry.workspaces.length,
      sessionCount: scan.sessionCount,
      shellCount: scan.shellCount,
      duplicateIds: scan.duplicates,
      missingParentCount: scan.missingParents.length,
      cacheFiles: cacheFiles.size,
      cacheMatched: matched,
      cacheMismatched: cacheMismatches.length,
      cacheUnreadable: cacheUnreadable.length,
      cacheOrphans: orphans.length,
      attachments,
      sessionIdsByCwd: Object.fromEntries(scan.projectCounts),
    },
    details: {
      cacheMismatches: cacheMismatches.slice(0, 50),
      cacheOrphans: orphans.slice(0, 50),
      missingMembers: missingMembers.slice(0, 50),
      invalidMembers: invalidMembers.slice(0, 50),
      loglessShells: scan.shells.slice(0, 50),
      multiGeneration: multiGeneration.map((session) => session.id).slice(0, 50),
    },
  }
}
