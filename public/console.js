const root = document.querySelector('#app')

let pointerDownInside = false
root.addEventListener('pointerdown', () => { pointerDownInside = true })
window.addEventListener('pointerup', () => { pointerDownInside = false })
window.addEventListener('pointercancel', () => { pointerDownInside = false })

const state = {
  status: null,
  statusError: null,
  busy: null,
  notice: null,
  operations: [],
  logs: [],
  mappingDraft: null,
  mappingDirty: false,
  mappingOpen: false,
  logsOpen: false,
}

const numberFormatter = new Intl.NumberFormat('zh-CN')

const HIGHLIGHT_LABELS = new Set([
  '本机角色', '活动节点', '关系 epoch', '匹配状态', '对端',
  '本机 DSH', '待命端 DSH', 'DSH', '工作区', 'Profile', '后台自动同步', '待命端活动数据',
  'DSH 快照', '工作区快照', 'Profile 快照', '工作区文件', 'DSH 数据', '刷新状态', '最近成功同步',
  '最终同步', '待命端刷新', '已纳入文件', '可选目录',
])

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${numberFormatter.format(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[index]}`
}

function fmtTime(value) {
  if (!value) return '—'
  const time = Date.parse(value)
  if (Number.isNaN(time)) return String(value)
  return new Date(time).toLocaleString('zh-CN', { hour12: false })
}

function h(tag, props = {}, ...children) {
  const element = document.createElement(tag)
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'className') element.className = value
    else if (key === 'text') element.textContent = value
    else if (key === 'onClick') element.addEventListener('click', value)
    else if (key === 'onInput' || key === 'onChange') element.addEventListener(key === 'onInput' ? 'input' : 'change', value)
    else if (key === 'onToggle') element.addEventListener('toggle', value)
    else if (key === 'disabled') element.disabled = Boolean(value)
    else if (key === 'checked') element.checked = Boolean(value)
    else if (key === 'value') element.value = value ?? ''
    else if (key === 'title') element.title = value
    else element.setAttribute(key, value)
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    if (child instanceof Node) element.appendChild(child)
    else element.appendChild(document.createTextNode(String(child)))
  }
  return element
}

function badge(text, tone = 'neutral', title) {
  return h('span', { className: `badge badge-${tone}`, title }, text)
}

function kv(label, value, { highlight = null } = {}) {
  const shouldHighlight = highlight === null ? HIGHLIGHT_LABELS.has(String(label)) : highlight
  return h(
    'div',
    { className: `kv-row${shouldHighlight ? ' kv-highlight' : ''}` },
    h('span', { className: 'kv-label' }, label),
    h('div', { className: 'kv-value' }, value),
  )
}

function card({ title, badges = [], note = null, className = '' }, ...body) {
  return h(
    'section',
    { className: `card ${className}`.trim() },
    h(
      'div',
      { className: 'card-head' },
      h(
        'div',
        { className: 'card-heading' },
        h('h2', { className: 'card-title' }, h('span', { className: 'card-title-text' }, title)),
        note ? h('p', { className: 'card-note' }, note) : null,
      ),
      badges.length > 0 ? h('div', { className: 'card-badges' }, ...badges) : null,
    ),
    h('div', { className: 'card-body' }, ...body),
  )
}

function alertBox(tone, title, lines = []) {
  return h(
    'div',
    { className: `alert alert-${tone}`, role: tone === 'error' ? 'alert' : 'status' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, tone === 'error' ? '!' : tone === 'success' ? '✓' : 'i'),
    h(
      'div',
      { className: 'alert-body' },
      h('strong', null, title),
      ...lines.filter(Boolean).map(line => h('p', null, line)),
    ),
  )
}

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  if (!response.ok) {
    const error = new Error(payload?.message ?? `HTTP ${response.status}`)
    error.code = payload?.error ?? 'http_error'
    throw error
  }
  return payload
}

function peerStatus() {
  return state.status?.peer?.status ?? null
}

function initMappingDraft(force = false) {
  const workspaces = peerStatus()?.mapping?.workspaces ?? []
  if (workspaces.length === 0) {
    state.mappingDraft = null
    return
  }
  if (state.mappingDirty && !force) return
  const draft = {}
  for (const item of workspaces) {
    draft[item.workspaceId] = {
      title: item.title ?? '',
      sourcePath: item.sourcePath ?? '',
      targetPath: item.configuredTargetPath ?? item.prefillTargetPath ?? '',
      excluded: item.excluded === true,
    }
  }
  state.mappingDraft = draft
  state.mappingDirty = false
}

function hasTextSelection() {
  const selection = window.getSelection?.()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false
  return root.contains(selection.anchorNode) || root.contains(selection.focusNode)
}

async function loadStatus() {
  try {
    const status = await api('/api/status')
    state.status = status
    state.statusError = null
    initMappingDraft()
  } catch (error) {
    state.statusError = error
  }
}

async function loadProgress() {
  try {
    const progress = await api('/api/progress')
    state.operations = progress.operations ?? []
  } catch {}
}

async function loadLogs() {
  try {
    const logs = await api('/api/logs?limit=40')
    state.logs = logs.entries ?? []
  } catch {}
}

function setNotice(tone, text) {
  state.notice = text ? { tone, text } : null
}

async function runAction(label, action) {
  if (state.busy) return
  if (serverIsBusy()) {
    setNotice('warn', '后台仍有同步或提升操作在执行，请等“操作进度”中的任务完成后再试。')
    render()
    return
  }
  state.busy = label
  setNotice(null, null)
  render(true)
  try {
    await action()
    setNotice('success', `${label}完成。`)
  } catch (error) {
    setNotice('error', `${label}失败：${error.message}${error.code ? `（${error.code}）` : ''}`)
  } finally {
    state.busy = null
    await loadStatus()
    await loadProgress()
    await loadLogs()
    render()
  }
}

function renderHeader(status) {
  const local = status.local
  const roleTone = status.localIsActive ? 'brand' : 'success'
  return h(
    'header',
    { className: 'page-header' },
    h(
      'div',
      { className: 'title-block' },
      h(
        'div',
        { className: 'title-row' },
        h('h1', { className: 'page-title' }, `${status.app?.name ?? 'DSH 独立暖备'} · 控制台`),
        badge(status.nodeLabel ?? status.nodeId, 'neutral'),
        badge(status.localIsActive ? 'active · 可操作' : 'standby · 只读', roleTone),
        badge(status.pair?.ok === true ? '匹配通过' : '匹配需核对', status.pair?.ok === true ? 'success' : 'warn'),
        badge(status.peer?.online ? '对端在线' : '对端离线', status.peer?.online ? 'success' : 'warn'),
        badge(`v${status.app?.version ?? ''}`, 'neutral'),
      ),
      h('p', { className: 'page-subtitle' }, '控制台跟随 active 节点；待命节点只读。同步与提升在后台执行，应用不会启动或停止 DSH。'),
    ),
  )
}

function runningOperations() {
  return (state.operations ?? []).filter(operation => operation?.state === 'running')
}

function serverIsBusy() {
  return runningOperations().length > 0
}

function renderProgress() {
  const now = Date.now()
  const operations = state.operations.filter(operation => operation && (
    operation.state === 'running'
    || (operation.finishedAt && now - Date.parse(operation.finishedAt) < 25_000)
  ))
  if (operations.length === 0) {
    return card(
      { title: '操作进度', note: '本机同步、刷新与提升的执行进度；后台任务在刷新页面后仍会显示在这里。' },
      h('p', { className: 'muted small' }, '当前没有同步或提升操作。后台自动同步与手动操作开始后会在这里显示步骤、数量与结果。'),
    )
  }
  return card(
    { title: '操作进度', note: '本机执行进度；后台最终同步、刷新与提升也会在这里显示。' },
    ...operations.map(operation => {
      const total = Number.isFinite(operation.total) ? operation.total : null
      const completed = Number.isFinite(operation.completed) ? operation.completed : null
      let progressText = null
      if (operation.unit === 'bytes') {
        if (total > 0 && completed !== null) progressText = `${fmtBytes(completed)} / ${fmtBytes(total)}`
        else if (completed > 0) progressText = fmtBytes(completed)
        else if (total > 0) progressText = fmtBytes(total)
      } else if (total && completed !== null) {
        progressText = `${numberFormatter.format(completed)} / ${numberFormatter.format(total)} ${operation.unit ?? ''}`
      }
      const stateClass = operation.state === 'completed' ? ' is-completed' : operation.state === 'failed' ? ' is-failed' : ''
      return h(
        'div',
        { className: `console-progress-item${stateClass}` },
        h('div', { className: 'console-progress-head' },
          h('strong', null, operation.label ?? operation.key ?? '操作'),
          h('span', { className: `tag tag-${operation.state === 'failed' ? 'error' : operation.state === 'completed' ? 'success' : 'neutral'}` },
            operation.state === 'failed' ? '失败' : operation.state === 'completed' ? '完成' : operation.state === 'running' ? '进行中' : (operation.state ?? '进行中'))),
        h('p', { className: 'muted small' }, operation.message ?? ''),
        progressText ? h('p', { className: 'small mono' }, progressText) : null,
      )
    }),
  )
}

function renderAlerts(status) {
  const nodes = []
  if (state.notice) {
    nodes.push(alertBox(
      state.notice.tone === 'error' ? 'error' : state.notice.tone === 'success' ? 'success' : 'warn',
      state.notice.text,
    ))
  }
  if (status.localIsActive && (status.blockers?.length ?? 0) > 0) {
    nodes.push(alertBox('warn', '关系状态需要核对', status.blockers.map(item => item.message)))
  }
  if (!status.localIsActive) {
    const activeLabel = status.activeNodeId === 'source' ? '节点 A（源端机器）' : '节点 B（目标机器）'
    nodes.push(alertBox('warn', '本机是待命节点，控制台只读', [
      `当前活动节点是 ${activeLabel}。请到该节点控制台执行同步与切换操作。`,
      '本机 DSH 应保持停止；如检测到 DSH 运行，页面会告警，但不会拦截或结束进程。',
    ]))
  }
  if (status.handover) {
    nodes.push(alertBox('warn', '计划内提升进行中', [
      `目标：节点 ${status.handover.toNodeId === 'source' ? 'A' : 'B'}，epoch ${status.handover.toEpoch}。`,
    ]))
  }
  if (status.guard?.state === 'standby_dsh_running') {
    nodes.push(alertBox('error', '本机是待命节点，但检测到 DSH 正在运行', [status.guard.message]))
  }
  const peerGuard = peerStatus()?.guard
  if (status.localIsActive && peerGuard?.state === 'standby_dsh_running') {
    nodes.push(alertBox('error', '待命端 DSH 正在运行', [peerGuard.message]))
  }
  if (status.peer?.error && !status.peer?.online) {
    nodes.push(alertBox('warn', '对端当前不可达', [status.peer.error.message ?? '无法连接对端接收端。']))
  }
  if (state.statusError) nodes.push(alertBox('error', '状态读取失败', [state.statusError.message]))
  return nodes
}

function renderRoleCard(status) {
  const local = status.local
  const peer = status.peer?.relationship
  const blockers = status.blockers ?? []
  return card(
    { title: '节点与匹配状态', badges: [badge(status.localIsActive ? '本机 active' : '本机 standby', status.localIsActive ? 'brand' : 'success')] },
    kv('本机角色', status.localIsActive ? 'active（可操作）' : 'standby（只读）'),
    kv('活动节点', status.activeNodeId === 'source' ? '节点 A（源端机器）' : '节点 B（目标机器）'),
    kv('关系 epoch', String(local?.epoch ?? '—')),
    kv('匹配状态', status.pair?.ok === true
      ? badge('双端匹配', 'success')
      : h('div', null,
          badge(status.peer?.online ? '需核对' : '对端离线', 'warn'),
          ...(blockers.length ? blockers.map(item => h('p', { className: 'muted small' }, item.message)) : []))),
    kv('对端', status.peer?.online
      ? (peer ? `${peer.nodeId === 'source' ? '节点 A' : '节点 B'} · active=${peer.activeNodeId === 'source' ? 'A' : 'B'} · epoch ${peer.epoch}` : '已连接')
      : '离线'),
    kv('本机 DSH', status.guard
      ? `${status.guard.dshProcessCount ?? '未知'} 个进程 · ${status.guard.state}`
      : '尚未检测'),
  )
}

function syncBadge(text, tone) {
  return badge(text, tone)
}

function renderSyncCard(status) {
  const active = status.localIsActive && status.canControl
  // The standby node owns the snapshot stores. The active console reads them
  // from the peer receiver; the standby console reads the same local snapshot
  // so both views show identical DSH / workspace / Profile state.
  const standby = status.localIsActive ? status.peer?.status : status.localStandby
  const staging = standby?.staging
  const workspace = standby?.workspaceFiles
  const profile = standby?.profile
  const refresh = standby?.refresh
  const auto = status.autoSync
  const autoState = status.localIsActive
    ? (auto?.enabled
        ? (auto.state === 'synced' ? badge('后台已同步', 'success') : badge(auto.state ?? '后台运行中', 'warn'))
        : badge('后台自动同步未开启', 'warn'))
    : badge('后台自动同步由 active 节点运行', 'neutral')
  const autoMessage = status.localIsActive
    ? (auto?.message ?? '—')
    : (status.peer?.online ? '待命节点不运行后台同步；由活动节点推送快照并发送心跳。' : '对端离线，无法确认后台同步状态。')
  const missing = standby ? syncBadge('快照尚未生成', 'warn') : syncBadge('无法确认', 'warn')
  const activityData = !standby
    ? syncBadge('无法确认', 'warn')
    : refresh?.fresh
      ? h('div', null,
          syncBadge('已写入', 'success'),
          h('span', { className: 'muted small' }, ` 已刷新到最新快照${refresh.refresh?.updatedAt ? ` · ${fmtTime(refresh.refresh.updatedAt)}` : ''}`))
      : h('div', null,
          syncBadge('待写入', 'warn'),
          h('span', { className: 'muted small' }, ' 当前只有待命端快照；点击“立即同步”或“提升待命节点为 active”后由后台写入活动数据并显示进度'))
  return card(
    {
      title: '同步',
      badges: [autoState],
      note: '“快照已同步”表示待命端快照已生成；“待命端活动数据”单独显示是否已写入。后台自动同步只写快照；点击“立即同步”会先生成最新快照，再由后台写入待命端工作区、DSH 与 Profile 活动数据（待命端 DSH 必须停止），提升时也会确保活动数据是最新快照。',
    },
    kv('后台自动同步', autoMessage),
    kv('DSH 快照', staging?.exists
      ? h('div', null,
          syncBadge('快照已同步', 'success'),
          h('span', { className: 'muted small' }, ` ${staging.sessions?.count ?? 0} 个会话 · 更新于 ${fmtTime(staging.updatedAt)}`))
      : missing),
    kv('工作区快照', workspace?.exists
      ? h('div', null,
          syncBadge('快照已同步', 'success'),
          h('span', { className: 'muted small' }, ` ${workspace.summary?.fileCount ?? 0} 个文件 · ${fmtBytes(workspace.summary?.totalBytes)} · 更新于 ${fmtTime(workspace.updatedAt)}`))
      : missing),
    kv('Profile 快照', profile?.exists
      ? h('div', null,
          syncBadge('快照已同步', 'success'),
          h('span', { className: 'muted small' }, ` ${profile.profile?.bundles?.length ?? 0} 个 bundle · 更新于 ${fmtTime(profile.updatedAt)}`))
      : missing),
    kv('待命端活动数据', activityData),
    active
      ? h('div', { className: 'console-actions' },
          h('button', {
            className: 'btn btn-primary',
            type: 'button',
            disabled: Boolean(state.busy) || serverIsBusy(),
            title: '生成最新 DSH、工作区与 Profile 快照，并写入待命端活动数据；需要待命端 DSH 已停止。',
            onClick: () => runAction('立即同步', () => api('/api/sync/all', { method: 'POST' })),
          }, state.busy === '立即同步' ? '正在同步并写入活动数据…' : (serverIsBusy() ? '后台操作进行中…' : '立即同步')),
        )
      : h('p', { className: 'muted small' }, '待命节点只读，不提供同步按钮。'),
  )
}

function renderMappingCard(status) {
  const active = status.localIsActive && status.canControl
  const draft = state.mappingDraft
  const entries = draft ? Object.entries(draft) : []
  const dirtyLabel = state.mappingDirty ? ' · 有未保存修改' : ''
  const content = entries.length === 0
    ? h('p', { className: 'muted' }, status.peer?.online ? '待命端尚无已提交的 DSH 快照，暂无可映射工作区。' : '对端离线，无法读取待命端映射。')
    : h('div', null,
        ...entries.map(([workspaceId, entry]) => h(
          'div',
          { className: 'console-workspace' },
          h('div', { className: 'item-head' }, h('strong', null, entry.title || workspaceId)),
          h('div', { className: 'item-path mono small' }, `当前 active 路径：${entry.sourcePath || '—'}`),
          h('input', {
            className: 'mapping-input console-input',
            type: 'text',
            placeholder: '待命端目标目录绝对路径（需在待命端本机存在）',
            value: entry.targetPath,
            disabled: Boolean(state.busy) || !active,
            onInput: event => {
              entry.targetPath = event.target.value
              state.mappingDirty = true
            },
          }),
          h('label', { className: 'console-check' },
            h('input', {
              type: 'checkbox',
              checked: entry.excluded,
              disabled: Boolean(state.busy) || !active,
              onChange: event => {
                entry.excluded = event.target.checked
                state.mappingDirty = true
                render()
              },
            }),
            ' 从热备与刷新中排除此工作区',
          ),
        )),
        h('div', { className: 'console-actions' },
          h('button', {
            className: 'btn btn-primary',
            type: 'button',
            disabled: Boolean(state.busy) || !active,
            onClick: () => runAction('保存路径映射', async () => {
              const mappings = {}
              const excluded = []
              for (const [workspaceId, entry] of Object.entries(state.mappingDraft ?? {})) {
                mappings[workspaceId] = entry.targetPath?.trim() ?? ''
                if (entry.excluded) excluded.push(workspaceId)
              }
              await api('/api/standby/mapping', { method: 'PUT', body: { mappings, excludedWorkspaceIds: excluded } })
              state.mappingDirty = false
              state.mappingDraft = null
            }),
          }, '保存待命端路径映射'),
        ),
      )
  return card(
    { title: '待命端路径映射', note: '路径映射属于待命端本机；由 active 面板经加密链路查看和修改。上方是当前 active 的工作区路径；下方应填待命端本机实际存在的目录，不能直接照抄不存在的 active 路径。' },
    h('details', {
      className: 'console-collapse',
      open: state.mappingOpen,
      onToggle: event => { state.mappingOpen = event.target.open },
    },
      h('summary', null, `展开/收起待命端路径映射（${entries.length} 个工作区${dirtyLabel}）`),
      content,
    ),
  )
}

function renderHandoverCard(status) {
  const active = status.localIsActive && status.canControl
  const peer = peerStatus()
  const guard = status.guard
  const peerGuard = peer?.guard
  const localDshStopped = guard?.dshProcessCount === 0
  const peerDshStopped = peerGuard?.dshProcessCount === 0
  const busyOnServer = serverIsBusy()
  const canPromote = active && !status.handover && localDshStopped && peerDshStopped && status.peer?.online === true && !busyOnServer
  const hints = []
  if (!localDshStopped) hints.push('先在桌面停止本机 DSH')
  if (!status.peer?.online) hints.push('确认对端在线')
  if (!peerDshStopped) hints.push('确认待命端 DSH 已停止')
  if (busyOnServer) hints.push('等待“操作进度”中的同步或提升操作完成')
  return card(
    { title: '计划内切换', badges: [badge(status.handover ? '提升进行中' : '空闲', status.handover ? 'warn' : 'neutral')] },
    h('p', { className: 'card-note' }, '先在桌面手动停止本机 DSH，再点击按钮。后台会顺序完成最终同步、刷新待命端工作区/DSH/Profile，然后提升为 epoch+1；应用不会启动或停止 DSH。'),
    kv('本机 DSH', guard ? `${guard.dshProcessCount ?? '未知'} 个进程 · ${guard.state}` : '尚未检测'),
    kv('待命端 DSH', peerGuard ? `${peerGuard.dshProcessCount ?? '未知'} 个进程 · ${peerGuard.state}` : (status.peer?.online ? '尚未取得' : '对端离线')),
    active
      ? h('div', { className: 'console-actions' },
          h('button', {
            className: 'btn btn-primary',
            type: 'button',
            disabled: Boolean(state.busy) || !canPromote,
            title: canPromote
              ? '后台最终同步、刷新待命端并提升为 active；完成后请到新 active 节点手动启动 DSH。'
              : `暂不可提升：${hints.join('；')}`,
            onClick: () => {
              if (!window.confirm('确认把待命节点提升为 active？请确保本机与待命端 DSH 都已停止。后台会完成最终同步、刷新待命端并切换活动节点。')) return
              void runAction('提升待命节点为 active', () => api('/api/handover/orchestrate', { method: 'POST' }))
            },
          }, busyOnServer ? '同步/提升进行中…' : '提升待命节点为 active'),
          status.handover
            ? h('button', {
                className: 'btn',
                type: 'button',
                disabled: Boolean(state.busy) || busyOnServer,
                onClick: () => runAction('取消提升', () => api('/api/handover/cancel', { method: 'POST' })),
              }, '取消进行中的提升')
            : null,
        )
      : h('p', { className: 'muted small' }, '待命节点只读；提升由当前 active 节点发起。'),
    canPromote
      ? h('p', { className: 'muted small' }, '满足提升条件：两端 DSH 均已停止、对端在线。点击后后台会自动准备并提升。')
      : h('p', { className: 'muted small' }, `提升前还需要：${hints.join('；')}。`),
  )
}

function renderLogs(status) {
  const content = state.logs.length === 0
    ? h('p', { className: 'muted small' }, '暂无日志。')
    : h('div', { className: 'console-log' }, ...state.logs.slice(-30).reverse().map(entry => h(
        'div',
        { className: 'console-log-line' },
        h('span', { className: 'mono small' }, fmtTime(entry.at ?? entry.time)),
        ' ',
        h('strong', null, entry.event ?? ''),
        ' ',
        h('span', null, entry.message ?? ''),
      )))
  return card(
    { title: '本机活动日志', note: `最近 ${state.logs.length} 条；日志只记录脱敏摘要，不包含会话内容。` },
    h('details', {
      className: 'console-collapse',
      open: state.logsOpen,
      onToggle: event => { state.logsOpen = event.target.open },
    },
      h('summary', null, `展开/收起活动日志（最近 ${state.logs.length} 条）`),
      content,
    ),
  )
}

function render(force = false) {
  const focused = document.activeElement
  const editing = focused && ['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName)
  if (!force && state.status) {
    if (editing) return
    // Polling must not replace the DOM while the user is dragging or holding
    // a text selection. Replacing nodes collapses the selection and makes it
    // hard to copy a single line of panel text.
    if (pointerDownInside || hasTextSelection()) return
  }
  if (!state.status) {
    root.replaceChildren(h('div', { className: 'card loading-card', role: 'status' }, state.statusError ? `状态读取失败：${state.statusError.message}` : '正在加载控制台…'))
    return
  }
  const status = state.status
  root.setAttribute('aria-busy', state.busy ? 'true' : 'false')
  root.replaceChildren(...[
    renderHeader(status),
    ...renderAlerts(status),
    renderProgress(),
    renderRoleCard(status),
    renderSyncCard(status),
    renderMappingCard(status),
    renderHandoverCard(status),
    renderLogs(status),
  ].filter(Boolean))
}

async function poll() {
  await loadStatus()
  await Promise.all([loadProgress(), loadLogs()])
  render()
}

document.addEventListener('focusout', () => {
  setTimeout(() => render(), 0)
})

initMappingDraft()
void poll()
setInterval(() => { void poll() }, 2000)
