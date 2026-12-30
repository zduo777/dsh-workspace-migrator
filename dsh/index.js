/**
 * Host half of the workspace migration plugin.
 *
 * The in-process endpoints only read the store and write a plan document.
 * They intentionally expose no apply endpoint: changing the workspace
 * registry and immutable session headers while DSH is running is unsafe.
 */
import { readdir, readFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { isAbsolute, join, resolve } from 'node:path'
import { detectHarnessHome, expandHomePath, harnessPaths, pathExists } from '../core/paths.js'
import { createPlan, defaultBackupDir, defaultDataDir, writePlanFile } from '../core/plan.js'
import { listTransactions } from '../core/apply.js'
import { readWorkspaceRegistry } from '../core/registry.js'
import { verifyHome } from '../core/verify.js'
import { API_PREFIX, PLUGIN_ID } from '../core/constants.js'

export const name = PLUGIN_ID
export const inject = ['webServer', 'connection']

const MAX_BODY = 128 * 1024

function json(response, status, payload) {
  const body = JSON.stringify(payload)
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(body)
}

/** The active profile's harness home, when the launcher supplies one. */
function profileHomeOf(ctx) {
  try {
    const profileContext = ctx.get?.('profileContext')
    return typeof profileContext?.home === 'string' && profileContext.home.trim()
      ? profileContext.home.trim()
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the harness home for this plugin instance.
 * An explicit config.home wins, then the running profile's home, then the
 * DSH_HOME environment left by a terminal launch, and finally the legacy
 * platform fallback in detectHarnessHome.
 */
export function resolveHarnessHome(ctx, config = {}) {
  const configured = typeof config.home === 'string' && config.home.trim() ? config.home.trim() : undefined
  return detectHarnessHome(configured ?? profileHomeOf(ctx) ?? process.env.DSH_HOME)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大。'), { status: 413 }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON。'), { status: 400 }))
      }
    })
    request.on('error', reject)
  })
}

function shellQuote(value) {
  if (process.platform === 'win32') return `'${String(value).replaceAll("'", "''")}'`
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

function applyCommandFor(planFile) {
  const node = process.env.DSH_NODE_EXECUTABLE?.trim() || process.execPath
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
  if (process.platform === 'win32') {
    return `$env:ELECTRON_RUN_AS_NODE = '1'; & ${shellQuote(node)} ${shellQuote(cli)} apply --plan ${shellQuote(planFile)} --yes-i-quit-dsh`
  }
  return `ELECTRON_RUN_AS_NODE=1 ${shellQuote(node)} ${shellQuote(cli)} apply --plan ${shellQuote(planFile)} --yes-i-quit-dsh`
}

function planView(plan) {
  return {
    schemaVersion: plan.schemaVersion,
    id: plan.id,
    createdAt: plan.createdAt,
    ok: plan.ok === true,
    planFile: plan.planFile,
    target: plan.target,
    workspace: plan.workspace,
    selection: plan.selection,
    summary: plan.summary,
    blockers: plan.blockers ?? [],
    warnings: plan.warnings ?? [],
    attachments: plan.attachments,
  }
}

async function readLatestResult(dataDir) {
  const directory = join(dataDir, 'results')
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name).sort()
  const latest = files.at(-1)
  if (latest === undefined) return undefined
  try {
    return JSON.parse(await readFile(join(directory, latest), 'utf8'))
  } catch {
    return undefined
  }
}

async function stateView(home, dataDir, backupDir) {
  const paths = harnessPaths(home)
  const registry = await readWorkspaceRegistry(paths.workspaceFile)
  const workspaces = []
  for (const workspace of registry.workspaces) {
    workspaces.push({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      directoryExists: await pathExists(workspace.path),
      sessionCount: workspace.sessionIds.length,
      archivedCount: workspace.sessionIds.filter((id) => registry.archivedSessionIds.includes(id)).length,
      pinnedCount: workspace.sessionIds.filter((id) => registry.pinnedSessionIds.includes(id)).length,
      updatedAt: workspace.updatedAt,
    })
  }
  workspaces.sort((left, right) => {
    const leftIndex = registry.order.indexOf(left.id)
    const rightIndex = registry.order.indexOf(right.id)
    return leftIndex - rightIndex
  })
  const transactions = await listTransactions(backupDir)
  return {
    home,
    dataDir,
    backupDir,
    workspaces,
    transactions,
    latestResult: await readLatestResult(dataDir),
    workspaceOrder: registry.order,
    defaultWorkspaceId: registry.doc.global.defaultWorkspaceId ?? null,
  }
}

export function apply(ctx, config = {}) {
  const home = resolveHarnessHome(ctx, config)
  const dataDir = resolve(
    typeof config.dataDir === 'string' && config.dataDir.trim()
      ? expandHomePath(config.dataDir.trim())
      : defaultDataDir(home),
  )
  const backupDir = resolve(
    typeof config.backupDir === 'string' && config.backupDir.trim()
      ? expandHomePath(config.backupDir.trim())
      : defaultBackupDir(home),
  )

  const handleState = async () => ({
    status: 200,
    payload: await stateView(home, dataDir, backupDir),
  })

  const handlePlan = async (request) => {
    const body = await readBody(request)
    if (typeof body.workspaceId !== 'string' || body.workspaceId.trim() === '') {
      return { status: 400, payload: { error: '请选择要迁移的工作区。' } }
    }
    if (typeof body.targetPath !== 'string' || body.targetPath.trim() === '') {
      return { status: 400, payload: { error: '请输入已存在的目标目录绝对路径。' } }
    }
    const targetPath = body.targetPath.trim()
    if (!isAbsolute(expandHomePath(targetPath))) {
      return { status: 400, payload: { error: '目标目录必须是绝对路径。' } }
    }
    const plan = await createPlan({
      home,
      workspaceId: body.workspaceId.trim(),
      targetPath,
      dataDir,
      backupDir,
    })
    await writePlanFile(plan)
    const preview = planView(plan)
    return {
      status: 200,
      payload: {
        plan: preview,
        applyCommand: plan.ok ? applyCommandFor(plan.planFile) : null,
      },
    }
  }

  const handleVerify = async () => ({
    status: 200,
    payload: await verifyHome(home),
  })

  const handleTransactions = async () => ({
    status: 200,
    payload: { transactions: await listTransactions(backupDir) },
  })

  const route = async (request) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const path = url.pathname
    if (path === `${API_PREFIX}/state` && request.method === 'GET') return handleState()
    if (path === `${API_PREFIX}/plan` && request.method === 'POST') return handlePlan(request)
    if (path === `${API_PREFIX}/verify` && request.method === 'POST') return handleVerify()
    if (path === `${API_PREFIX}/transactions` && request.method === 'GET') return handleTransactions()
    return { status: 404, payload: { error: '接口不存在。' } }
  }

  const handler = async (request, response) => {
    try {
      if (typeof ctx.connection?.requestRejection === 'function') {
        const rejection = ctx.connection.requestRejection(request)
        if (rejection !== undefined) return json(response, rejection, { error: '请求被 DSH 拒绝。' })
      }
      const result = await route(request)
      json(response, result.status, result.payload)
    } catch (error) {
      const status = Number(error?.status) || 500
      json(response, status, {
        error: error?.message ?? '工作区迁移服务处理失败。',
        code: error?.code,
      })
      if (status >= 500) ctx.logger?.warn?.(`${PLUGIN_ID}: ${error?.stack ?? String(error)}`)
    }
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler })
    return dispose
  }, `${PLUGIN_ID}: api`)

  ctx.effect(() => {
    void mkdir(dataDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
    void mkdir(backupDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
    return () => undefined
  }, `${PLUGIN_ID}: data-dirs`)
}
