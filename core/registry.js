/**
 * Read-only workspace registry decoding and a minimal path-only rewrite.
 * The rest of the document, including ordering, membership, archive and pin
 * sets, and timestamps, is never regenerated.
 */
import { readFile } from 'node:fs/promises'
import { sha256Buffer } from './paths.js'
import { WORKSPACE_UNIT_VERSIONS } from './constants.js'
import { MigrationError } from './errors.js'

export class WorkspaceRegistry {
  constructor({ file, raw, hash, doc, workspaces, order, archivedSessionIds, pinnedSessionIds, pendingMutation, initialized }) {
    this.file = file
    this.raw = raw
    this.hash = hash
    this.doc = doc
    this.workspaces = workspaces
    this.order = order
    this.archivedSessionIds = archivedSessionIds
    this.pinnedSessionIds = pinnedSessionIds
    this.pendingMutation = pendingMutation
    this.initialized = initialized
    this.byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]))
  }
}

function isString(value) {
  return typeof value === 'string'
}

export function validateWorkspaceDocument(doc, label = 'workspace registry') {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new MigrationError(`${label}: document must be an object`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  const version = doc.unit?.version
  if (doc.unit?.name !== 'workspace' || !WORKSPACE_UNIT_VERSIONS.includes(version)) {
    throw new MigrationError(
      `${label}: expected workspace unit version ${WORKSPACE_UNIT_VERSIONS.join(' or ')}, got ${doc.unit?.name} v${String(version)}`,
      { code: 'WORKSPACE_REGISTRY_VERSION_UNSUPPORTED' },
    )
  }
  const global = doc.global
  if (typeof global !== 'object' || global === null || Array.isArray(global)) {
    throw new MigrationError(`${label}: global state is missing`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  if (typeof global.initialized !== 'boolean') {
    throw new MigrationError(`${label}: global.initialized must be boolean`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  if (!Array.isArray(global.workspaceIds)) {
    throw new MigrationError(`${label}: global.workspaceIds must be an array`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  for (const field of ['archivedSessionIds', 'pinnedSessionIds']) {
    if (global[field] !== undefined && !Array.isArray(global[field])) {
      throw new MigrationError(`${label}: global.${field} must be an array`, { code: 'WORKSPACE_REGISTRY_INVALID' })
    }
  }
  if (global.pendingMutation !== undefined) {
    throw new MigrationError(
      `${label}: a workspace mutation marker is pending; let DSH finish its recovery before migrating`,
      { code: 'WORKSPACE_PENDING_MUTATION' },
    )
  }
  const tables = doc.tables
  if (typeof tables !== 'object' || tables === null || typeof tables.workspaces !== 'object' || tables.workspaces === null) {
    throw new MigrationError(`${label}: tables.workspaces is missing`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  const versionThree = version === 3
  if (versionThree && (typeof tables.environments !== 'object' || tables.environments === null || Array.isArray(tables.environments))) {
    throw new MigrationError(`${label}: tables.environments is missing for workspace v3`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  const workspaces = []
  const environmentIds = new Set()
  for (const [id, record] of Object.entries(tables.workspaces)) {
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
      throw new MigrationError(`${label}: workspace ${id} is not an object`, { code: 'WORKSPACE_REGISTRY_INVALID' })
    }
    let path
    if (versionThree) {
      if (Object.hasOwn(record, 'path')) {
        throw new MigrationError(
          `${label}: workspace ${id} still carries a v2 path field inside a v3 registry`,
          { code: 'WORKSPACE_REGISTRY_INVALID' },
        )
      }
      if (!isString(record.defaultEnvironmentId) || record.defaultEnvironmentId.length === 0) {
        throw new MigrationError(`${label}: workspace ${id} has no defaultEnvironmentId`, { code: 'WORKSPACE_REGISTRY_INVALID' })
      }
      if (environmentIds.has(record.defaultEnvironmentId)) {
        throw new MigrationError(
          `${label}: workspaces share default environment ${record.defaultEnvironmentId}`,
          { code: 'WORKSPACE_REGISTRY_INVALID' },
        )
      }
      environmentIds.add(record.defaultEnvironmentId)
      const environment = tables.environments[record.defaultEnvironmentId]
      if (typeof environment !== 'object' || environment === null || Array.isArray(environment)) {
        throw new MigrationError(
          `${label}: workspace ${id} points at missing environment ${record.defaultEnvironmentId}`,
          { code: 'WORKSPACE_REGISTRY_INVALID' },
        )
      }
      const resources = environment.resources
      const main = Array.isArray(resources) ? resources[0] : undefined
      if (typeof main !== 'object' || main === null || main.kind !== 'dir' || !isString(main.path) || main.path.length === 0) {
        throw new MigrationError(
          `${label}: workspace ${id} environment has no main directory`,
          { code: 'WORKSPACE_REGISTRY_INVALID' },
        )
      }
      path = main.path
    } else {
      if (!isString(record.path) || record.path.length === 0) {
        throw new MigrationError(`${label}: workspace ${id} has no path`, { code: 'WORKSPACE_REGISTRY_INVALID' })
      }
      path = record.path
    }
    if (!isString(record.title)) {
      throw new MigrationError(`${label}: workspace ${id} has no title`, { code: 'WORKSPACE_REGISTRY_INVALID' })
    }
    if (!Array.isArray(record.sessionIds) || record.sessionIds.some((value) => !isString(value))) {
      throw new MigrationError(`${label}: workspace ${id} has an invalid sessionIds array`, { code: 'WORKSPACE_REGISTRY_INVALID' })
    }
    if (new Set(record.sessionIds).size !== record.sessionIds.length) {
      throw new MigrationError(`${label}: workspace ${id} has duplicate sessionIds`, { code: 'WORKSPACE_REGISTRY_INVALID' })
    }
    if (!isString(record.createdAt) || !isString(record.updatedAt)) {
      throw new MigrationError(`${label}: workspace ${id} has invalid timestamps`, { code: 'WORKSPACE_REGISTRY_INVALID' })
    }
    workspaces.push({ id, ...record, path })
  }
  const order = global.workspaceIds
  if (new Set(order).size !== order.length) {
    throw new MigrationError(`${label}: workspaceIds contains duplicates`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  const tableIds = new Set(Object.keys(tables.workspaces))
  const orderIds = new Set(order)
  for (const id of tableIds) {
    if (!orderIds.has(id)) throw new MigrationError(`${label}: workspace ${id} is present in the table but not in workspaceIds`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  for (const id of orderIds) {
    if (!tableIds.has(id)) throw new MigrationError(`${label}: workspace ${id} is present in workspaceIds but missing from the table`, { code: 'WORKSPACE_REGISTRY_INVALID' })
  }
  const paths = new Map()
  for (const workspace of workspaces) {
    const prior = paths.get(workspace.path)
    if (prior !== undefined) {
      throw new MigrationError(
        `${label}: workspaces ${prior} and ${workspace.id} both use path ${workspace.path}`,
        { code: 'WORKSPACE_REGISTRY_INVALID' },
      )
    }
    paths.set(workspace.path, workspace.id)
  }
  return {
    workspaces,
    order,
    archivedSessionIds: global.archivedSessionIds ?? [],
    pinnedSessionIds: global.pinnedSessionIds ?? [],
    initialized: global.initialized,
  }
}

export async function readWorkspaceRegistry(file) {
  let raw
  try {
    raw = await readFile(file)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new MigrationError(`workspace registry not found: ${file}`, { code: 'WORKSPACE_REGISTRY_MISSING' })
    }
    throw error
  }
  let doc
  try {
    doc = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    throw new MigrationError(`workspace registry is not valid JSON: ${file}`, {
      code: 'WORKSPACE_REGISTRY_INVALID',
      cause: error,
    })
  }
  const parsed = validateWorkspaceDocument(doc)
  if (!parsed.initialized) {
    throw new MigrationError('workspace registry has not finished first-use initialization', {
      code: 'WORKSPACE_REGISTRY_NOT_INITIALIZED',
    })
  }
  return new WorkspaceRegistry({
    file,
    raw,
    hash: sha256Buffer(raw),
    doc,
    workspaces: parsed.workspaces,
    order: parsed.order,
    archivedSessionIds: parsed.archivedSessionIds,
    pinnedSessionIds: parsed.pinnedSessionIds,
    pendingMutation: doc.global.pendingMutation,
    initialized: parsed.initialized,
  })
}

/** Return a fresh object with exactly one workspace path changed. */
export function withWorkspacePath(doc, workspaceId, newPath) {
  if (!doc?.tables?.workspaces?.[workspaceId]) {
    throw new MigrationError(`workspace ${workspaceId} is not present in the registry`, { code: 'WORKSPACE_NOT_FOUND' })
  }
  const next = structuredClone(doc)
  if (next.unit?.version === 3) {
    const environmentId = next.tables.workspaces[workspaceId].defaultEnvironmentId
    const environment = next.tables.environments?.[environmentId]
    const main = Array.isArray(environment?.resources) ? environment.resources[0] : undefined
    if (typeof main !== 'object' || main === null || main.kind !== 'dir') {
      throw new MigrationError(
        `workspace ${workspaceId} has no v3 main directory environment`,
        { code: 'WORKSPACE_REGISTRY_INVALID' },
      )
    }
    main.path = newPath
  } else {
    next.tables.workspaces[workspaceId].path = newPath
  }
  validateWorkspaceDocument(next)
  return next
}

export function serializeWorkspaceDocument(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`
}
