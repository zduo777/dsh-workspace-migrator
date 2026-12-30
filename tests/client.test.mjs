import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))

test('built client registers and renders the migration page from host state', async () => {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:43129/',
  })
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  try {
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  } catch {}
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const state = {
    home: '/tmp/harness',
    dataDir: '/tmp/harness/state/workspace-migrator',
    backupDir: '/tmp/harness/backup/workspace-migrator',
    workspaces: [
      { id: 'ws-1', title: '示例项目', path: '/tmp/old', directoryExists: true, sessionCount: 4, archivedCount: 1, pinnedCount: 1, updatedAt: '2026-12-17T00:00:00.000Z' },
    ],
    transactions: [],
    latestResult: undefined,
    workspaceOrder: ['ws-1'],
    defaultWorkspaceId: 'ws-1',
  }
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith('/state')) {
      return { ok: true, status: 200, json: async () => state }
    }
    if (String(url).endsWith('/plan')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plan: {
            id: 'plan-1',
            ok: true,
            planFile: '/tmp/harness/state/workspace-migrator/plans/plan-1.json',
            target: { path: '/tmp/new' },
            workspace: { title: '示例项目', pathBefore: '/tmp/old' },
            selection: { cacheCount: 4 },
            summary: { sessions: 4, unlisted: 1, subagents: 1, shells: 0, cacheUpdates: 4 },
            blockers: [],
            warnings: [{ code: 'CACHE_ORPHANS', message: '测试警告' }],
          },
          applyCommand: 'ELECTRON_RUN_AS_NODE=1 helper cli.js apply --plan /tmp/plan.json --yes-i-quit-dsh',
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, errors: [], warnings: [], summary: {} }) }
  }

  let loaded
  dom.window.__ModuleLoader__ = {
    load({ id, factory }) {
      loaded = factory((name) => {
        if (name === 'react') return React
        throw new Error(`unexpected client module: ${name}`)
      })
      loaded.id = id
    },
  }
  await import(`${pathToFileURL(join(rootDir, 'lib', 'client.js')).href}?client-test=${Date.now()}`)
  assert.equal(loaded.id, '@qingchen/dsh-workspace-migrator')
  assert.deepEqual(loaded.inject, ['slots'])

  const registered = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return () => (typeof dispose === 'function' ? dispose() : undefined)
    },
    slots: {
      register(spec, Component) {
        registered.push({ spec, Component })
        return () => {}
      },
      inject(_slot, factory) {
        factory()
      },
    },
  }
  loaded.apply(ctx)
  assert.ok(registered.some((item) => item.spec.name === 'main' && item.spec.key === 'qingchen-workspace-migrator'))
  assert.ok(registered.some((item) => item.spec.name === 'sidebar.panellist' && item.spec.id === 'qingchen-workspace-migrator'))

  const Panel = registered.find((item) => item.spec.name === 'main').Component
  const container = document.getElementById('root')
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const initialText = container.textContent
  assert.match(initialText, /工作区迁移/u)
  assert.match(initialText, /示例项目/u)

  const input = container.querySelector('#wm-target')
  await act(async () => {
    Simulate.change(input, { target: { value: '/tmp/new' } })
  })
  const planButton = [...container.querySelectorAll('button')].find((button) => button.textContent.includes('生成预检'))
  await act(async () => {
    Simulate.click(planButton)
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const text = container.textContent
  assert.match(text, /预检通过/u)
  assert.match(text, /ELECTRON_RUN_AS_NODE=1/u)
  assert.match(text, /测试警告/u)
  assert.ok(calls.some((call) => call.url.endsWith('/plan')))
  await act(async () => root.unmount())

  if (previous.window === undefined) delete globalThis.window
  else globalThis.window = previous.window
  if (previous.document === undefined) delete globalThis.document
  else globalThis.document = previous.document
  if (previous.navigator !== undefined) Object.defineProperty(globalThis, 'navigator', previous.navigator)
  globalThis.fetch = previous.fetch
  globalThis.IS_REACT_ACT_ENVIRONMENT = previous.IS_REACT_ACT_ENVIRONMENT
  dom.window.close()
})
