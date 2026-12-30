/**
 * Workspace migration panel — browser half.
 *
 * This panel is intentionally read-only against DSH data. It builds a plan
 * and shows the offline command that applies it after DSH has been quit.
 */

const MODULE_ID = '@qingchen/dsh-workspace-migrator'
const PANEL_ID = 'qingchen-workspace-migrator'
const STYLE_ID = `${PANEL_ID}-style`
const API = '/api/qingchen-workspace-migrator'

let React = null

const CSS = `
.wm-root {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  gap: 14px;
  padding: calc(var(--dsh-frame-top-clearance, 0px) + 18px) 22px 20px;
  box-sizing: border-box;
  overflow: auto;
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-bg-base, transparent);
  font-size: 13px;
}
.wm-head { display: flex; flex-direction: column; gap: 4px; }
.wm-title { font-size: 18px; font-weight: 600; margin: 0; }
.wm-sub { margin: 0; color: var(--dsw-alias-label-secondary, #888); font-size: 12px; line-height: 1.45; }
.wm-panel {
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2));
  border-radius: 10px;
  padding: 12px;
  background: var(--dsw-alias-bg-layer-1, transparent);
  min-width: 0;
}
.wm-panelHead { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.wm-panelTitle { font-size: 13px; font-weight: 600; margin: 0; }
.wm-hint { color: var(--dsw-alias-label-secondary, #888); font-size: 12px; line-height: 1.5; }
.wm-list { display: flex; flex-direction: column; gap: 6px; }
.wm-ws {
  display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 8px;
  border: 1px solid transparent; cursor: pointer; background: transparent; color: inherit;
  text-align: left; font: inherit; width: 100%;
}
.wm-ws:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.1)); }
.wm-ws[data-on='true'] { border-color: var(--dsw-alias-border-l2, rgba(127,127,127,.45)); background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); }
.wm-wsTitle { font-weight: 600; min-width: 0; }
.wm-wsPath { color: var(--dsw-alias-label-secondary, #888); font-size: 11px; overflow-wrap: anywhere; }
.wm-wsMeta { margin-left: auto; color: var(--dsw-alias-label-secondary, #888); font-size: 11px; white-space: nowrap; }
.wm-field { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 10px; }
.wm-label { font-size: 12px; color: var(--dsw-alias-label-secondary, #888); width: 100%; }
.wm-input {
  flex: 1 1 280px; min-width: 0; font: inherit; font-size: 12px; padding: 7px 9px;
  border-radius: 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
  background: var(--dsw-alias-bg-layer-1, transparent); color: inherit;
}
.wm-btn {
  font: inherit; font-size: 12px; line-height: 1.1; padding: 7px 11px; border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
  background: var(--dsw-alias-bg-layer-1, transparent); color: inherit; cursor: pointer; white-space: nowrap;
}
.wm-btn:hover { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12)); }
.wm-btn:disabled { opacity: .5; cursor: default; }
.wm-btnPrimary {
  background: var(--dsw-alias-label-primary, #111); color: var(--dsw-alias-bg-base, #fff); border-color: transparent;
}
.wm-badge {
  display: inline-block; font-size: 11px; line-height: 1.5; padding: 1px 6px; border-radius: 5px;
  border: 1px solid transparent; white-space: nowrap;
}
.wm-badge[data-tone='ok'] { color: var(--dsw-alias-state-success-primary, #22c55e); background: rgba(34,197,94,.12); border-color: rgba(34,197,94,.3); }
.wm-badge[data-tone='warn'] { color: var(--dsw-alias-state-warn-primary, #b26a00); background: rgba(178,106,0,.12); border-color: rgba(178,106,0,.3); }
.wm-badge[data-tone='error'] { color: var(--dsw-alias-state-error-primary, #d33); background: rgba(211,51,51,.12); border-color: rgba(211,51,51,.3); }
.wm-badge[data-tone='idle'] { color: var(--dsw-alias-label-secondary, #888); background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.16)); border-color: var(--dsw-alias-border-l1, rgba(127,127,127,.3)); }
.wm-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; margin: 10px 0; }
.wm-stat { border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18)); border-radius: 8px; padding: 7px 9px; min-width: 0; }
.wm-statLabel { font-size: 11px; color: var(--dsw-alias-label-secondary, #888); }
.wm-statValue { font-size: 15px; font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; }
.wm-issues { margin: 8px 0 0; padding-left: 18px; line-height: 1.55; }
.wm-issues li { margin: 3px 0; }
.wm-error { color: var(--dsw-alias-state-error-primary, #d33); background: rgba(211,51,51,.1); border: 1px solid rgba(211,51,51,.3); border-radius: 8px; padding: 8px 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
.wm-ok { color: var(--dsw-alias-state-success-primary, #22c55e); }
.wm-command {
  margin: 8px 0 0; padding: 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.1));
  font: 11px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere;
}
.wm-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.wm-muted { color: var(--dsw-alias-label-secondary, #888); font-size: 12px; }
.wm-verifyList { margin: 8px 0 0; padding-left: 18px; line-height: 1.55; }
.wm-verifyList li { margin: 2px 0; }
.wm-footer { color: var(--dsw-alias-label-secondary, #888); font-size: 11px; line-height: 1.5; }
@media (max-width: 720px) {
  .wm-root { padding-left: 14px; padding-right: 14px; }
  .wm-ws { align-items: flex-start; flex-direction: column; }
  .wm-wsMeta { margin-left: 0; }
}
`

function request(path, init) {
  return fetch(`${API}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  }).then(async (response) => {
    let payload
    try {
      payload = await response.json()
    } catch {
      payload = undefined
    }
    if (!response.ok) throw new Error(payload?.error ?? `请求失败 (${response.status})`)
    return payload
  })
}

function shortPath(path) {
  if (typeof path !== 'string') return ''
  return path
}

function Badge(text, tone) {
  return React.createElement('span', { className: 'wm-badge', 'data-tone': tone }, text)
}

function IssueList(items, tone) {
  if (!Array.isArray(items) || items.length === 0) return null
  return React.createElement(
    'ul',
    { className: `wm-issues ${tone === 'error' ? 'wm-error' : ''}` },
    items.map((item, index) => React.createElement(
      'li',
      { key: `${item.code ?? 'issue'}-${index}` },
      `${item.code ? `[${item.code}] ` : ''}${item.message ?? String(item)}`,
    )),
  )
}

function Summary({ plan }) {
  if (plan === undefined || plan === null) return null
  if (!plan.ok) {
    return React.createElement(
      React.Fragment,
      null,
      React.createElement('div', { className: 'wm-row' }, Badge('有阻塞项', 'error')),
      IssueList(plan.blockers, 'error'),
      IssueList(plan.warnings, 'warn'),
    )
  }
  const summary = plan.summary ?? {}
  return React.createElement(
    React.Fragment,
    null,
    React.createElement('div', { className: 'wm-row' }, Badge('预检通过', 'ok')),
    React.createElement(
      'div',
      { className: 'wm-stats' },
      [
        ['会话', summary.sessions ?? 0],
        ['未挂接', summary.unlisted ?? 0],
        ['子代理', summary.subagents ?? 0],
        ['空壳', summary.shells ?? 0],
        ['缓存更新', summary.cacheUpdates ?? 0],
      ].map(([label, value]) => React.createElement(
        'div',
        { key: label, className: 'wm-stat' },
        React.createElement('div', { className: 'wm-statLabel' }, label),
        React.createElement('div', { className: 'wm-statValue' }, String(value)),
      )),
    ),
    IssueList(plan.warnings, 'warn'),
  )
}

function WorkspaceMigrationPanel() {
  const [state, setState] = React.useState(null)
  const [loadError, setLoadError] = React.useState('')
  const [selected, setSelected] = React.useState('')
  const [target, setTarget] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [plan, setPlan] = React.useState(null)
  const [applyCommand, setApplyCommand] = React.useState('')
  const [planError, setPlanError] = React.useState('')
  const [verify, setVerify] = React.useState(null)
  const [verifyBusy, setVerifyBusy] = React.useState(false)
  const [copyState, setCopyState] = React.useState('')

  const load = React.useCallback(async () => {
    setLoadError('')
    try {
      const data = await request('/state')
      setState(data)
      setSelected((current) => {
        if (current && data.workspaces.some((workspace) => workspace.id === current)) return current
        return data.workspaces[0]?.id ?? ''
      })
    } catch (error) {
      setLoadError(error?.message ?? String(error))
    }
  }, [])

  React.useEffect(() => {
    void load()
  }, [load])

  const createPlanAction = async () => {
    if (!selected || !target.trim()) return
    setBusy(true)
    setPlanError('')
    setPlan(null)
    setApplyCommand('')
    setCopyState('')
    try {
      const data = await request('/plan', {
        method: 'POST',
        body: JSON.stringify({ workspaceId: selected, targetPath: target.trim() }),
      })
      setPlan(data.plan)
      setApplyCommand(data.applyCommand ?? '')
    } catch (error) {
      setPlanError(error?.message ?? String(error))
    } finally {
      setBusy(false)
    }
  }

  const verifyAction = async () => {
    setVerifyBusy(true)
    try {
      setVerify(await request('/verify', { method: 'POST' }))
    } catch (error) {
      setVerify({ ok: false, errors: [{ code: 'REQUEST_FAILED', message: error?.message ?? String(error) }], warnings: [], summary: {} })
    } finally {
      setVerifyBusy(false)
    }
  }

  const copyAction = async () => {
    try {
      await navigator.clipboard.writeText(applyCommand)
      setCopyState('已复制')
    } catch {
      setCopyState('复制失败，请手动选择命令')
    }
  }

  const workspaces = state?.workspaces ?? []
  const selectedWorkspace = workspaces.find((workspace) => workspace.id === selected)
  const pendingTransactions = (state?.transactions ?? []).filter((item) =>
    item.status !== 'committed' && item.status !== 'rolled-back' && item.status !== 'failed-before-apply')

  return React.createElement(
    'div',
    { className: 'wm-root' },
    React.createElement(
      'div',
      { className: 'wm-head' },
      React.createElement('h1', { className: 'wm-title' }, '工作区迁移'),
      React.createElement(
        'p',
        { className: 'wm-sub' },
        '这里只做只读预检并生成离线命令。真正迁移必须在完全退出 DSH 后执行；本页不会修改工作区、会话、附件或缓存。',
      ),
    ),
    loadError ? React.createElement('div', { className: 'wm-error' }, loadError) : null,
    state === null && !loadError
      ? React.createElement('div', { className: 'wm-muted' }, '正在读取工作区…')
      : null,
    state !== null
      ? React.createElement(
          React.Fragment,
          null,
          React.createElement(
            'section',
            { className: 'wm-panel' },
            React.createElement(
              'div',
              { className: 'wm-panelHead' },
              React.createElement('h2', { className: 'wm-panelTitle' }, '1. 选择源工作区'),
              React.createElement('span', { className: 'wm-hint' }, '成员关系、标题、顺序、归档和置顶都会原样保留'),
            ),
            React.createElement(
              'div',
              { className: 'wm-list' },
              workspaces.map((workspace) => React.createElement(
                'button',
                {
                  key: workspace.id,
                  type: 'button',
                  className: 'wm-ws',
                  'data-on': workspace.id === selected ? 'true' : 'false',
                  onClick: () => setSelected(workspace.id),
                },
                React.createElement(
                  'span',
                  null,
                  React.createElement('div', { className: 'wm-wsTitle' }, workspace.title || '未命名工作区'),
                  React.createElement('div', { className: 'wm-wsPath' }, shortPath(workspace.path)),
                ),
                React.createElement(
                  'span',
                  { className: 'wm-wsMeta' },
                  `${workspace.sessionCount} 个登记会话${workspace.archivedCount ? ` · ${workspace.archivedCount} 归档` : ''}`,
                ),
              )),
            ),
          ),
          React.createElement(
            'section',
            { className: 'wm-panel' },
            React.createElement('h2', { className: 'wm-panelTitle' }, '2. 目标目录'),
            React.createElement(
              'div',
              { className: 'wm-field' },
              React.createElement('label', { className: 'wm-label', htmlFor: 'wm-target' }, '目标目录必须已经存在，且不是另一个已登记工作区；插件不会移动项目文件。'),
              React.createElement('input', {
                id: 'wm-target',
                className: 'wm-input',
                type: 'text',
                value: target,
                placeholder: '/绝对路径/到已有项目目录',
                onChange: (event) => setTarget(event.target.value),
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'wm-btn wm-btnPrimary',
                  disabled: busy || !selected || !target.trim() || pendingTransactions.length > 0,
                  onClick: () => void createPlanAction(),
                },
                busy ? '预检中…' : '生成预检',
              ),
            ),
            planError ? React.createElement('div', { className: 'wm-error', style: { marginTop: 10 } }, planError) : null,
            plan !== null
              ? React.createElement(
                  'div',
                  { style: { marginTop: 12 } },
                  React.createElement(Summary, { plan }),
                  plan.ok
                    ? React.createElement(
                        React.Fragment,
                        null,
                        React.createElement(
                          'div',
                          { className: 'wm-hint', style: { marginTop: 8 } },
                          `计划文件：${plan.planFile}`,
                        ),
                        React.createElement(
                          'div',
                          { className: 'wm-row', style: { marginTop: 10 } },
                          React.createElement('span', { className: 'wm-hint' }, '确认 DSH 已完全退出后，执行：'),
                          React.createElement('button', { type: 'button', className: 'wm-btn', onClick: () => void copyAction() }, '复制命令'),
                          copyState ? React.createElement('span', { className: 'wm-muted' }, copyState) : null,
                        ),
                        React.createElement('pre', { className: 'wm-command' }, applyCommand),
                      )
                    : null,
                )
              : null,
            selectedWorkspace
              ? React.createElement(
                  'div',
                  { className: 'wm-hint', style: { marginTop: 10 } },
                  `源工作区：${selectedWorkspace.title} · ${selectedWorkspace.path}`,
                )
              : null,
          ),
          React.createElement(
            'section',
            { className: 'wm-panel' },
            React.createElement(
              'div',
              { className: 'wm-panelHead' },
              React.createElement('h2', { className: 'wm-panelTitle' }, '3. 迁移后核对'),
              React.createElement(
                'button',
                { type: 'button', className: 'wm-btn', disabled: verifyBusy, onClick: () => void verifyAction() },
                verifyBusy ? '核对中…' : '核对当前数据',
              ),
            ),
            React.createElement(
              'p',
              { className: 'wm-hint' },
              '只读扫描当前 DSH 数据：重复 session ID、会话目录与 header 是否一致、父子引用、投影缓存和附件计数。迁移完成并重启 DSH 后可在这里复核。',
            ),
            verify !== null
              ? React.createElement(
                  React.Fragment,
                  null,
                  React.createElement(
                    'div',
                    { className: 'wm-row', style: { marginTop: 8 } },
                    Badge(verify.ok ? '结构核对通过' : '存在错误', verify.ok ? 'ok' : 'error'),
                    verify.summary?.sessionCount !== undefined
                      ? React.createElement('span', { className: 'wm-muted' }, `${verify.summary.sessionCount} 个会话 · ${verify.summary.workspaceCount ?? 0} 个工作区 · ${verify.summary.cacheMismatched ?? 0} 条缓存待重建`)
                      : null,
                  ),
                  (verify.errors ?? []).length > 0
                    ? React.createElement('ul', { className: 'wm-verifyList' }, verify.errors.map((item, index) => React.createElement('li', { key: `we-${index}` }, `[${item.code}] ${item.message}`)))
                    : null,
                  (verify.warnings ?? []).length > 0
                    ? React.createElement('ul', { className: 'wm-verifyList' }, verify.warnings.map((item, index) => React.createElement('li', { key: `ww-${index}` }, `[${item.code}] ${item.message}`)))
                    : null,
                )
              : null,
          ),
          pendingTransactions.length > 0
            ? React.createElement(
                'div',
                { className: 'wm-error' },
                `存在未完成的迁移事务：${pendingTransactions.map((item) => item.txnDir).join('；')}。请先完全退出 DSH并按日志目录提示执行 rollback，再重新迁移。`,
              )
            : null,
          state.latestResult
            ? React.createElement(
                'div',
                { className: 'wm-footer' },
                `最近结果：${state.latestResult.status} · ${state.latestResult.workspace?.title ?? ''} · ${state.latestResult.workspace?.before ?? ''} → ${state.latestResult.workspace?.after ?? ''}`,
              )
            : null,
          React.createElement(
            'div',
            { className: 'wm-footer' },
            `DSH home：${state.home} · 备份：${state.backupDir} · 本插件不会删除项目目录或附件对象。`,
          ),
        )
      : null,
  )
}

function PanelIcon(props) {
  const size = props?.size ?? 16
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    React.createElement('path', { d: 'M2 4.2h4.1l1.2 1.4H14v6.2H2z' }),
    React.createElement('path', { d: 'M5.1 8.1h5.7M8.6 6.1l2 2-2 2' }),
  )
}

export function useReact(runtime) {
  React = runtime
}

export const inject = ['slots']

export function apply(ctx) {
  const head = typeof document !== 'undefined' ? document.head : undefined
  if (head) {
    ctx.effect(() => {
      const existing = document.getElementById(STYLE_ID)
      if (existing) return () => {}
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      head.appendChild(style)
      return () => document.getElementById(STYLE_ID)?.remove()
    }, `${PANEL_ID}: styles`)
  }
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, WorkspaceMigrationPanel))
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => '工作区迁移' }, PanelIcon)
  )
}
