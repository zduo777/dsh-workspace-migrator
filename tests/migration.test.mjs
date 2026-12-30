import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { zlibSyncFrame } from './zlib-helper.mjs'
import {
  createFixture,
  readJson,
  testHeader,
  writeTestLog,
} from './fixture.mjs'
import { createPlan, writePlanFile } from '../core/plan.js'
import { applyPlanFile, cleanupTransaction, rollbackTransaction, runningDshInstances } from '../core/apply.js'
import { verifyHome } from '../core/verify.js'
import { readSessionHeader, hashEventBody } from '../core/codec.js'
import { encodeSegment, projectKey, sessionDirFor } from '../core/paths.js'
import { readWorkspaceRegistry } from '../core/registry.js'

const planInput = (fixture) => ({
  home: fixture.home,
  workspaceId: fixture.sourceId,
  targetPath: fixture.newProject,
  dataDir: fixture.dataDir,
  backupDir: fixture.backupDir,
})

test('plan, apply, verify, rollback preserves sessions, membership, parent links, caches, and attachments', async () => {
  const fixture = await createFixture()
  try {
    const sourceLog = join(fixture.sessionDirs.get('s-a'), 'session.v4.jsonl.zstd')
    const sourceHeader = await readSessionHeader(sourceLog)
    const originalBodyHash = await hashEventBody(sourceLog, sourceHeader.frameLength)
    const originalCache = await readFile(join(fixture.paths.projectionCacheRoot, 's-a.json'))
    const originalWorkspace = await readFile(fixture.paths.workspaceFile)

    const plan = await createPlan(planInput(fixture))
    assert.equal(plan.ok, true, JSON.stringify(plan.blockers))
    assert.equal(plan.sessions.length, 4)
    assert.equal(plan.shells.length, 1)
    assert.equal(plan.selection.subagentCount, 1)
    assert.deepEqual(plan.selection.unlistedIds, ['child-1'])
    assert.equal(plan.selection.cacheUpdateCount, 3)
    assert.equal(plan.workspace.memberCount, 4)
    assert.equal(plan.workspace.archivedCount, 1)
    assert.equal(plan.workspace.pinnedCount, 1)
    assert.equal(plan.sessions.find((item) => item.id === 's-a').cache.update.workingDirectory, true)
    assert.equal(plan.sessions.find((item) => item.id === 's-a').newHeader.parentSession, undefined)
    assert.equal(plan.sessions.find((item) => item.id === 'child-1').newHeader.parentSession, 's-a')
    assert.equal(plan.sessions.find((item) => item.id === 'child-1').newHeader.origin, 'subagent')

    await writePlanFile(plan)

    // The presence of a live profile pid must refuse an offline apply.
    const lockDir = join(fixture.home, 'profiles', 'desktop')
    await mkdir(lockDir, { recursive: true })
    const lockPath = join(lockDir, '.desktop-profile-use.lock')
    await writeFile(lockPath, `${process.pid}\n`)
    assert.equal((await runningDshInstances(fixture.home)).length, 1)
    await assert.rejects(
      () => applyPlanFile({ planPath: plan.planFile, confirmation: true }),
      (error) => error?.code === 'DSH_RUNNING',
    )
    await rm(lockPath)

    const applied = await applyPlanFile({ planPath: plan.planFile, confirmation: true })
    assert.equal(applied.journal.status, 'committed')
    assert.equal(applied.verification.ok, true)

    const registry = await readWorkspaceRegistry(fixture.paths.workspaceFile)
    const workspace = registry.byId.get(fixture.sourceId)
    assert.equal(workspace.path, fixture.newProject)
    assert.deepEqual(workspace.sessionIds, fixture.sourceMembers)
    assert.deepEqual(registry.order, fixture.workspaceDocument.global.workspaceIds)
    assert.deepEqual(registry.archivedSessionIds, ['s-b'])
    assert.deepEqual(registry.pinnedSessionIds, ['s-a'])

    const movedHeader = await readSessionHeader(join(
      sessionDirFor(fixture.paths.sessionsRoot, fixture.newProject, 's-a'),
      'session.v4.jsonl.zstd',
    ))
    assert.equal(movedHeader.header.cwd, fixture.newProject)
    assert.equal(
      await hashEventBody(join(sessionDirFor(fixture.paths.sessionsRoot, fixture.newProject, 's-a'), 'session.v4.jsonl.zstd'), movedHeader.frameLength),
      originalBodyHash,
    )
    const movedChild = await readSessionHeader(join(
      sessionDirFor(fixture.paths.sessionsRoot, fixture.newProject, 'child-1'),
      'session.v4.jsonl.zstd',
    ))
    assert.equal(movedChild.header.parentSession, 's-a')
    assert.equal(movedChild.header.origin, 'subagent')
    assert.equal(await readFile(fixture.attachmentPath).then((value) => value.equals(fixture.attachmentBytes)), true)

    const movedCache = await readJson(join(fixture.paths.projectionCacheRoot, 's-a.json'))
    assert.equal(movedCache.record.identity.cwd, fixture.newProject)
    assert.equal(movedCache.record.rows.workingDirectory.val, fixture.newProject)
    assert.equal(
      movedCache.record.rows.historyText.val,
      `old path mentioned in history: ${fixture.oldProject}`,
    )

    const verify = await verifyHome(fixture.home)
    assert.equal(verify.ok, true)
    assert.equal(verify.summary.cacheMismatched, 0)
    assert.equal(verify.summary.sessionCount, 5)
    assert.equal(verify.summary.shellCount, 1)

    const rolled = await rollbackTransaction({
      txnDir: applied.txnDir,
      confirmation: true,
      skipRunningCheck: true,
    })
    assert.equal(rolled.journal.status, 'rolled-back')
    const restoredRegistry = await readWorkspaceRegistry(fixture.paths.workspaceFile)
    assert.equal(restoredRegistry.byId.get(fixture.sourceId).path, fixture.oldProject)
    assert.equal(
      (await readFile(join(fixture.sessionDirs.get('s-a'), 'session.v4.jsonl.zstd'))).length > 0,
      true,
    )
    assert.equal(await readFile(join(fixture.paths.projectionCacheRoot, 's-a.json')).then((value) => value.equals(originalCache)), true)
    assert.equal(await readFile(fixture.paths.workspaceFile).then((value) => value.equals(originalWorkspace)), true)
    assert.equal(await readFile(fixture.attachmentPath).then((value) => value.equals(fixture.attachmentBytes)), true)

    await cleanupTransaction({ txnDir: applied.txnDir, yes: true })
    await assert.rejects(() => readFile(join(applied.txnDir, 'journal.json')))
  } finally {
    await rm(fixture.base, { recursive: true, force: true })
  }
})

test('a stale plan is rejected after a selected session log changes', async () => {
  const fixture = await createFixture()
  try {
    const plan = await createPlan(planInput(fixture))
    assert.equal(plan.ok, true)
    await writePlanFile(plan)
    const log = join(fixture.sessionDirs.get('s-a'), 'session.v4.jsonl.zstd')
    await writeFile(log, Buffer.concat([await readFile(log), zlibSyncFrame('{"type":"user/message","seq":1,"time":2,"data":{}}\n')]))
    await assert.rejects(
      () => applyPlanFile({ planPath: plan.planFile, confirmation: true, skipRunningCheck: true }),
      (error) => error?.code === 'PLAN_STALE_FILES',
    )
    assert.equal((await readWorkspaceRegistry(fixture.paths.workspaceFile)).byId.get(fixture.sourceId).path, fixture.oldProject)
  } finally {
    await rm(fixture.base, { recursive: true, force: true })
  }
})

test('a destination already registered as a workspace is blocked', async () => {
  const fixture = await createFixture()
  try {
    const doc = await readJson(fixture.paths.workspaceFile)
    doc.global.workspaceIds.push('ws-destination')
    doc.tables.workspaces['ws-destination'] = {
      path: fixture.newProject,
      title: '目标项目',
      sessionIds: [],
      createdAt: '2026-12-17T00:00:02.000Z',
      updatedAt: '2026-12-17T00:00:02.000Z',
    }
    await writeFile(fixture.paths.workspaceFile, `${JSON.stringify(doc, null, 2)}\n`)
    const plan = await createPlan(planInput(fixture))
    assert.equal(plan.ok, false)
    assert.ok(plan.blockers.some((entry) => entry.code === 'TARGET_WORKSPACE_EXISTS'))
  } finally {
    await rm(fixture.base, { recursive: true, force: true })
  }
})

test('duplicate session ids across storage buckets are rejected', async () => {
  const fixture = await createFixture()
  try {
    const duplicateHeader = testHeader({
      id: 's-a',
      cwd: fixture.keepProject,
      createdAt: 9999,
    })
    await writeTestLog({
      dir: join(fixture.paths.sessionsRoot, projectKey(fixture.keepProject), encodeSegment('s-a')),
      header: duplicateHeader,
    })
    await assert.rejects(
      () => createPlan(planInput(fixture)),
      (error) => error?.code === 'DUPLICATE_SESSION_ID',
    )
  } finally {
    await rm(fixture.base, { recursive: true, force: true })
  }
})

test('a member whose header.cwd does not point at the source workspace blocks migration', async () => {
  const fixture = await createFixture()
  try {
    const doc = await readJson(fixture.paths.workspaceFile)
    doc.tables.workspaces[fixture.sourceId].sessionIds.push('keep-1')
    await writeFile(fixture.paths.workspaceFile, `${JSON.stringify(doc, null, 2)}\n`)
    const plan = await createPlan(planInput(fixture))
    assert.equal(plan.ok, false)
    assert.ok(plan.blockers.some((entry) => entry.code === 'MEMBER_CWD_MISMATCH'))
  } finally {
    await rm(fixture.base, { recursive: true, force: true })
  }
})

test('a host working-directory change keeps the current-dir cache on the recorded path', async () => {
  const fixture = await createFixture()
  try {
    const header = fixture.headers.get('s-a')
    await writeTestLog({
      dir: fixture.sessionDirs.get('s-a'),
      header,
      events: [{ type: 'workspace-root/change', seq: 0, time: 1, data: { cwd: fixture.oldProject } }],
    })
    const plan = await createPlan(planInput(fixture))
    assert.equal(plan.ok, true)
    assert.ok(plan.warnings.some((entry) => entry.code === 'WORKING_DIRECTORY_CHANGE_EVENT'))
    const session = plan.sessions.find((item) => item.id === 's-a')
    assert.equal(session.cache.update.identityCwd, true)
    assert.equal(session.cache.update.workingDirectory, false)
    assert.equal(plan.selection.hostDirChangeIds.includes('s-a'), true)
    await writePlanFile(plan)
    await applyPlanFile({ planPath: plan.planFile, confirmation: true, skipRunningCheck: true })
    const cache = await readJson(join(fixture.paths.projectionCacheRoot, 's-a.json'))
    assert.equal(cache.record.identity.cwd, fixture.newProject)
    assert.equal(cache.record.rows.workingDirectory.val, fixture.oldProject)
  } finally {
    await rm(fixture.base, { recursive: true, force: true })
  }
})

test('read-only verify reports a stale cache without declaring the store corrupt', async () => {
  const fixture = await createFixture()
  try {
    const cachePath = join(fixture.paths.projectionCacheRoot, 's-b.json')
    const cache = await readJson(cachePath)
    cache.record.identity.cwd = '/somewhere/else'
    await writeFile(cachePath, `${JSON.stringify(cache, null, 2)}\n`)
    const result = await verifyHome(fixture.home)
    assert.equal(result.ok, true)
    assert.equal(result.summary.cacheMismatched, 1)
    assert.ok(result.warnings.some((entry) => entry.code === 'CACHE_MISMATCH'))
  } finally {
    await rm(fixture.base, { recursive: true, force: true })
  }
})

test('workspace v3 rewrites the default environment and preserves the registry shape', async () => {
  const fixture = await createFixture({ workspaceVersion: 3 })
  try {
    const plan = await createPlan(planInput(fixture))
    assert.equal(plan.ok, true, JSON.stringify(plan.blockers))
    assert.equal(plan.workspace.pathBefore, fixture.oldProject)
    await writePlanFile(plan)

    const applied = await applyPlanFile({ planPath: plan.planFile, confirmation: true, skipRunningCheck: true })
    assert.equal(applied.verification.ok, true)

    const document = await readJson(fixture.paths.workspaceFile)
    assert.equal(document.unit.version, 3)
    assert.equal(document.tables.workspaces[fixture.sourceId].defaultEnvironmentId, fixture.sourceEnvId)
    assert.equal(document.tables.workspaces[fixture.sourceId].path, undefined)
    assert.deepEqual(document.tables.environments[fixture.sourceEnvId].resources, [
      { kind: 'dir', path: fixture.newProject },
    ])
    assert.deepEqual(document.tables.environments[fixture.keepEnvId].resources, [
      { kind: 'dir', path: fixture.keepProject },
    ])

    const registry = await readWorkspaceRegistry(fixture.paths.workspaceFile)
    assert.equal(registry.byId.get(fixture.sourceId).path, fixture.newProject)
    const moved = await readSessionHeader(join(
      sessionDirFor(fixture.paths.sessionsRoot, fixture.newProject, 's-a'),
      'session.v4.jsonl.zstd',
    ))
    assert.equal(moved.header.cwd, fixture.newProject)
    assert.equal((await verifyHome(fixture.home)).ok, true)

    const rolled = await rollbackTransaction({
      txnDir: applied.txnDir,
      confirmation: true,
      skipRunningCheck: true,
    })
    assert.equal(rolled.journal.status, 'rolled-back')
    const restored = await readJson(fixture.paths.workspaceFile)
    assert.equal(restored.tables.environments[fixture.sourceEnvId].resources[0].path, fixture.oldProject)
    assert.equal(restored.tables.workspaces[fixture.sourceId].path, undefined)
  } finally {
    await rm(fixture.base, { recursive: true, force: true })
  }
})
