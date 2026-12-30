import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { buildHeaderFrame } from '../core/codec.js'
import { encodeSegment, harnessPaths, projectKey } from '../core/paths.js'

export const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

export function compressLine(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

export async function writeTestLog({ dir, header, events = [], compression = 'zstd', fileName }) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const name = fileName ?? (compression === 'zstd'
    ? `session.v${header.version}.jsonl.zstd`
    : `session.v${header.version}.jsonl`)
  const frames = [buildHeaderFrame(header, compression)]
  for (const event of events) {
    const text = `${typeof event === 'string' ? event : JSON.stringify(event)}\n`
    frames.push(compression === 'zstd' ? compressLine(text) : Buffer.from(text, 'utf8'))
  }
  const path = join(dir, name)
  await writeFile(path, Buffer.concat(frames), { mode: 0o600 })
  return path
}

export function testHeader({ id, cwd, createdAt, isSeeded = false, parentSession, origin, delegationDepth = 0, agentPreset = 'standard' }) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt,
    ...(cwd === undefined ? {} : { cwd }),
    ...(parentSession === undefined ? {} : { parentSession }),
    isSeeded,
    ...(origin === undefined ? {} : { origin }),
    delegationDepth,
    agentPreset,
  }
}

export async function writeCache({ cacheRoot, header, workingDirectory = header.cwd, extraRows = {}, updateSequence = 4 }) {
  const doc = {
    version: 7,
    record: {
      identity: {
        formatVersion: header.version,
        createdAt: header.createdAt,
        ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
        isSeeded: header.isSeeded,
        inheritedEventCount: 0,
      },
      rows: {
        title: { ver: 1, seq: updateSequence, val: `Title for ${header.id}` },
        workingDirectory: { ver: 3, seq: updateSequence, val: workingDirectory },
        historyText: { ver: 1, seq: updateSequence, val: `old path mentioned in history: ${header.cwd ?? ''}` },
        ...extraRows,
      },
    },
  }
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 })
  await writeFile(join(cacheRoot, `${header.id}.json`), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 })
  return doc
}

/**
 * Create a small, fully self-contained harness home with:
 * - one source workspace containing explicit members, an archived member, a
 *   pinned member, a logless shell member, an unlisted subagent child, and a
 *   member without a projection cache;
 * - one untouched workspace;
 * - one attachment object.
 */
export async function createFixture({
  eventsBySession = {},
  cachelessIds = ['s-cacheless'],
  shellIds = ['s-shell'],
  workspaceVersion = 2,
} = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'dsh-wm-test-')))
  const home = join(base, 'harness')
  const paths = harnessPaths(home)
  const oldProject = join(base, 'old project')
  const newProject = join(base, 'new project')
  const keepProject = join(base, 'keep project')
  await mkdir(oldProject, { recursive: true })
  await mkdir(newProject, { recursive: true })
  await mkdir(keepProject, { recursive: true })
  await mkdir(paths.sessionsRoot, { recursive: true, mode: 0o700 })
  await mkdir(join(home, 'storages'), { recursive: true, mode: 0o700 })
  await mkdir(paths.attachmentsRoot, { recursive: true, mode: 0o700 })

  const sourceId = 'ws-source'
  const keepId = 'ws-keep'
  const sourceMembers = ['s-a', 's-b', 's-cacheless', ...shellIds]
  const keptMembers = ['keep-1']
  const headers = new Map()
  const sessionDirs = new Map()
  const cachedIds = []

  const addSession = async ({ id, cwd, parentSession, origin, createdAt, events = [] }) => {
    const header = testHeader({
      id,
      cwd,
      createdAt,
      ...(parentSession === undefined ? {} : { parentSession }),
      ...(origin === undefined ? {} : { origin }),
      ...(origin === 'subagent' ? { delegationDepth: 1 } : {}),
    })
    headers.set(id, header)
    const dir = join(paths.sessionsRoot, projectKey(cwd), encodeSegment(id))
    sessionDirs.set(id, dir)
    await writeTestLog({ dir, header, events })
    await writeFile(join(dir, 'session.lock'), '')
    return header
  }

  await addSession({
    id: 's-a',
    cwd: oldProject,
    createdAt: 1001,
    events: eventsBySession['s-a'] ?? [{ type: 'user/message', seq: 0, time: 1, data: { message: 'hello from old project' } }],
  })
  await addSession({ id: 's-b', cwd: oldProject, createdAt: 1002, events: eventsBySession['s-b'] ?? [] })
  await addSession({ id: 's-cacheless', cwd: oldProject, createdAt: 1003, events: eventsBySession['s-cacheless'] ?? [] })
  await addSession({
    id: 'child-1',
    cwd: oldProject,
    parentSession: 's-a',
    origin: 'subagent',
    createdAt: 1004,
    events: eventsBySession['child-1'] ?? [],
  })
  for (const shellId of shellIds) {
    const dir = join(paths.sessionsRoot, projectKey(oldProject), encodeSegment(shellId))
    sessionDirs.set(shellId, dir)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'session.lock'), '')
  }
  await addSession({ id: 'keep-1', cwd: keepProject, createdAt: 2001, events: [] })

  for (const id of ['s-a', 's-b', 'child-1', 'keep-1']) {
    if (cachelessIds.includes(id)) continue
    await writeCache({ cacheRoot: paths.projectionCacheRoot, header: headers.get(id) })
    cachedIds.push(id)
  }

  const sourceEnvId = 'env-source'
  const keepEnvId = 'env-keep'
  const sourceRecord = workspaceVersion === 3
    ? {
        defaultEnvironmentId: sourceEnvId,
        title: '源项目',
        sessionIds: sourceMembers,
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
      }
    : {
        path: oldProject,
        title: '源项目',
        sessionIds: sourceMembers,
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
      }
  const keepRecord = workspaceVersion === 3
    ? {
        defaultEnvironmentId: keepEnvId,
        title: '保留项目',
        sessionIds: keptMembers,
        createdAt: '2026-12-17T00:00:01.000Z',
        updatedAt: '2026-12-17T00:00:01.000Z',
      }
    : {
        path: keepProject,
        title: '保留项目',
        sessionIds: keptMembers,
        createdAt: '2026-12-17T00:00:01.000Z',
        updatedAt: '2026-12-17T00:00:01.000Z',
      }
  const workspaceDocument = {
    unit: { name: 'workspace', version: workspaceVersion },
    global: {
      initialized: true,
      defaultWorkspaceId: sourceId,
      workspaceIds: [sourceId, keepId],
      archivedSessionIds: ['s-b'],
      pinnedSessionIds: ['s-a'],
    },
    tables: {
      workspaces: {
        [sourceId]: sourceRecord,
        [keepId]: keepRecord,
      },
      ...(workspaceVersion === 3
        ? {
            environments: {
              [sourceEnvId]: {
                resources: [{ kind: 'dir', path: oldProject }],
                createdAt: '2026-12-17T00:00:00.000Z',
                updatedAt: '2026-12-17T00:00:00.000Z',
              },
              [keepEnvId]: {
                resources: [{ kind: 'dir', path: keepProject }],
                createdAt: '2026-12-17T00:00:01.000Z',
                updatedAt: '2026-12-17T00:00:01.000Z',
              },
            },
          }
        : {}),
    },
  }
  await writeFile(paths.workspaceFile, `${JSON.stringify(workspaceDocument, null, 2)}\n`, { mode: 0o600 })

  const attachmentPath = join(paths.attachmentsRoot, 'v1', 'objects', 'ab', 'cd')
  await mkdir(join(paths.attachmentsRoot, 'v1', 'objects', 'ab'), { recursive: true })
  const attachmentBytes = Buffer.from('attachment payload for migration test\n', 'utf8')
  await writeFile(attachmentPath, attachmentBytes, { mode: 0o600 })

  return {
    base,
    home,
    paths,
    oldProject,
    newProject,
    keepProject,
    sourceId,
    keepId,
    sourceEnvId,
    keepEnvId,
    sourceMembers,
    keptMembers,
    headers,
    sessionDirs,
    cachedIds,
    workspaceDocument,
    attachmentPath,
    attachmentBytes,
    dataDir: join(home, 'state', 'workspace-migrator'),
    backupDir: join(home, 'backup', 'workspace-migrator'),
  }
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

export async function snapshotFile(path) {
  return await readFile(path)
}
