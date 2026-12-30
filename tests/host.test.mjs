import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { rm } from 'node:fs/promises'
import test from 'node:test'
import { apply, resolveHarnessHome } from '../dsh/index.js'
import { createFixture } from './fixture.mjs'

async function startPlugin(fixture) {
  const routes = []
  const effects = []
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    connection: {},
    logger: { warn() {}, info() {} },
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
  }
  apply(ctx, {
    home: fixture.home,
    dataDir: fixture.dataDir,
    backupDir: fixture.backupDir,
  })
  const handler = routes.find((route) => route.path === '/api/qingchen-workspace-migrator').handler
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`
  const close = () => new Promise((resolve) => server.close(resolve))
  return { base, close, routes }
}

test('host plugin exposes state and read-only planning routes, not apply', async () => {
  const fixture = await createFixture()
  const plugin = await startPlugin(fixture)
  try {
    const stateResponse = await fetch(`${plugin.base}/api/qingchen-workspace-migrator/state`)
    assert.equal(stateResponse.status, 200)
    const state = await stateResponse.json()
    assert.equal(state.workspaces.length, 2)
    assert.equal(state.workspaces.find((item) => item.id === fixture.sourceId).path, fixture.oldProject)
    assert.equal(state.transactions.length, 0)

    const planResponse = await fetch(`${plugin.base}/api/qingchen-workspace-migrator/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: fixture.sourceId, targetPath: fixture.newProject }),
    })
    assert.equal(planResponse.status, 200)
    const body = await planResponse.json()
    assert.equal(body.plan.ok, true)
    assert.match(body.applyCommand, /--yes-i-quit-dsh/u)
    assert.match(body.plan.planFile, /plans\/.+-.*\.json$/u)
    assert.equal(body.plan.summary.sessions, 4)

    const verifyResponse = await fetch(`${plugin.base}/api/qingchen-workspace-migrator/verify`, { method: 'POST' })
    assert.equal(verifyResponse.status, 200)
    const verify = await verifyResponse.json()
    assert.equal(verify.ok, true)

    const applyResponse = await fetch(`${plugin.base}/api/qingchen-workspace-migrator/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(applyResponse.status, 404)
  } finally {
    await plugin.close()
    await rm(fixture.base, { recursive: true, force: true })
  }
})

test('the active profile home wins over inherited DSH_HOME', () => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/inherited-dsh-home'
  try {
    assert.equal(
      resolveHarnessHome({ get: (key) => (key === 'profileContext' ? { home: '/tmp/profile-home' } : undefined) }),
      '/tmp/profile-home'
    )
    assert.equal(
      resolveHarnessHome(
        { get: (key) => (key === 'profileContext' ? { home: '/tmp/profile-home' } : undefined) },
        { home: '/tmp/explicit-home' }
      ),
      '/tmp/explicit-home'
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})
