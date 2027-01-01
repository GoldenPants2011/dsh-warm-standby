const root = document.querySelector('#app')

const state = {
  status: null,
  statusError: null,
  busy: null,
  notice: null,
  operations: [],
  logs: [],
  plan: null,
  planError: null,
  planSelected: null,
  backups: null,
  backupsError: null,
  backupCandidates: null,
  cleanupSelected: new Set(),
  cleanupAck: false,
  mappingDraft: null,
  mappingDirty: false,
  mappingOpen: false,
  logsOpen: false,
  envInfo: null,
  manifestInfo: null,
  manifestError: null,
}

const numberFormatter = new Intl.NumberFormat('zh-CN')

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

const HIGHLIGHT_LABELS = new Set([
  '检测时间', '最近检测', '最近保存', '最近备份', '暂存时间', '生成时间', '有效期',
  '最近同步', '最近成功同步', '盘点范围', '默认纳入', '新增', '覆盖', '保持不变', '缺失对象',
  '活动节点', '关系 epoch', '双端校验', '对端关系', '本机 DSH', '待命端 DSH',
  'DSH 快照', '工作区文件快照', 'Profile 快照', '刷新状态', '当前快照刷新状态',
  '工作区文件', 'DSH 数据', 'Profile', '最终同步', '待命端刷新',
  '已纳入文件', '可选目录', '可清理候选', '会话', '工作区', '清单',
])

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
  const bodyElement = h('div', { className: 'card-body' }, ...body)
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
    bodyElement,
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
    error.status = response.status
    error.issues = payload?.issues
    throw error
  }
  return payload
}

function peerStatus() {
  return state.status?.peer?.status ?? null
}

function peerMappingWorkspaces() {
  return peerStatus()?.mapping?.workspaces ?? []
}

function excludedWorkspaceIds() {
  return peerMappingWorkspaces().filter(item => item.excluded).map(item => item.workspaceId)
}

function selectedOptionals() {
  return [...(state.planSelected ?? new Set())]
}

function refreshPartRows(refresh) {
  if (!refresh) return [kv('刷新状态', '尚未调用刷新接口')]
  return [
    kv('刷新状态', refresh.fresh ? '已刷新到最新快照' : '尚未全部刷新'),
    kv('工作区文件', refresh.parts.workspaceFiles
      ? '已刷新到当前快照'
      : '需刷新 → 点击「刷新待命端工作区文件」'),
    kv('DSH 数据', refresh.parts.dshData
      ? '已刷新到当前快照'
      : '需刷新 → 点击「刷新待命端 DSH 数据」'),
    kv('Profile', refresh.parts.profile
      ? '无需刷新，或已随 DSH 数据刷新安装'
      : '需刷新 → 点击「刷新待命端 DSH 数据」（会同时安装 Profile）'),
  ]
}

function initMappingDraft(force = false) {
  const workspaces = peerMappingWorkspaces()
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

async function loadStatus() {
  try {
    const status = await api('/api/status')
    state.status = status
    state.statusError = null
    const savedSelection = status.selection?.selectedOptionals
    if (state.planSelected === null && Array.isArray(savedSelection)) {
      state.planSelected = new Set(savedSelection)
    }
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

async function runAction(label, action, { refresh = true } = {}) {
  if (state.busy) return
  state.busy = label
  setNotice(null, null)
  render()
  try {
    await action()
    setNotice('success', `${label}完成。`)
  } catch (error) {
    setNotice('error', `${label}失败：${error.message}${error.code ? `（${error.code}）` : ''}`)
  } finally {
    state.busy = null
    if (refresh) {
      await loadStatus()
      await loadProgress()
      await loadLogs()
    }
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
        badge(`epoch ${local?.epoch ?? '—'}`, 'neutral'),
        badge(status.peer?.online ? '对端在线' : '对端离线', status.peer?.online ? 'success' : 'warn'),
        badge(`v${status.app?.version ?? ''}`, 'neutral'),
      ),
      h(
        'p',
        { className: 'page-subtitle' },
        '控制台始终跟随 active 节点：活动节点可操作；待命节点只读。同步方向永远是 active → standby，待命端只保存已验证快照。应用不会启动或停止 DSH。',
      ),
    ),
    h(
      'div',
      { className: 'header-actions' },
      h(
        'button',
        {
          className: 'btn btn-primary',
          type: 'button',
          disabled: Boolean(state.busy),
          onClick: () => loadStatus().then(() => { void loadProgress(); void loadLogs(); render() }),
        },
        state.busy ?? '刷新',
      ),
    ),
  )
}

function renderProgress() {
  const now = Date.now()
  const operations = state.operations.filter(operation => operation && (
    operation.state === 'running'
    || (operation.finishedAt && now - Date.parse(operation.finishedAt) < 25_000)
  ))
  if (operations.length === 0) return null
  return card(
    { title: '操作进度', note: '本机执行进度；对端操作由待命端接收代理执行，并在切换后由新活动节点显示。' },
    ...operations.map(operation => {
      const total = Number.isFinite(operation.total) ? operation.total : null
      const completed = Number.isFinite(operation.completed) ? operation.completed : null
      let progressText = null
      if (operation.unit === 'bytes') {
        if (total && completed !== null) progressText = `${fmtBytes(completed)} / ${fmtBytes(total)}`
        else if (completed !== null) progressText = fmtBytes(completed)
        else if (total) progressText = fmtBytes(total)
      } else if (total && completed !== null) {
        progressText = `${numberFormatter.format(completed)} / ${numberFormatter.format(total)} ${operation.unit ?? ''}`
      }
      const stateClass = operation.state === 'completed' ? ' is-completed' : operation.state === 'failed' ? ' is-failed' : ''
      return h(
        'div',
        { className: `console-progress-item${stateClass}` },
        h('div', { className: 'console-progress-head' },
          h('strong', null, operation.label ?? operation.key ?? '操作'),
          h('span', { className: `tag tag-${operation.state === 'failed' ? 'error' : operation.state === 'completed' ? 'success' : 'neutral'}` }, operation.state ?? 'running')),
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
  const blockers = status.blockers ?? []
  if (blockers.length > 0 && status.localIsActive) {
    nodes.push(alertBox('warn', '当前有阻止或需要注意的关系状态', blockers.map(item => item.message)))
  }
  if (!status.localIsActive) {
    const activeLabel = status.activeNodeId === 'source' ? '节点 A（源端机器）' : '节点 B（目标机器）'
    nodes.push(alertBox('warn', '本机是待命节点，控制台只读', [
      `当前活动节点是 ${activeLabel}。请到该节点的控制台（本机回环地址 43160 端口）执行同步、刷新和切换操作。`,
      '本机 DSH 应保持停止；如果检测到 DSH 运行，页面会告警，但应用无法拦截或结束该进程。',
    ]))
  }
  if (status.handover) {
    nodes.push(alertBox('warn', '计划内提升进行中', [
      `目标：节点 ${status.handover.toNodeId === 'source' ? 'A' : 'B'}，epoch ${status.handover.toEpoch}。`,
      '完成前不要启动任一端的 DSH；如待命端尚未确认，可获取最新状态后取消。',
    ]))
  }
  const guard = status.guard
  if (guard?.state === 'standby_dsh_running') {
    nodes.push(alertBox('error', '本机是待命节点，但检测到 DSH 正在运行', [
      guard.message,
      '请立即停止本机 DSH；待命端产生的写入不会进入活动节点的快照。',
    ]))
  }
  const peerGuard = peerStatus()?.guard
  if (status.localIsActive && peerGuard?.state === 'standby_dsh_running') {
    nodes.push(alertBox('error', '待命端 DSH 正在运行', [peerGuard.message, '提升将在待命端 DSH 停止前被拒绝。']))
  }
  if (status.peer?.error && !status.peer?.online) {
    nodes.push(alertBox('warn', '对端当前不可达', [status.peer.error.message ?? '无法连接对端接收端。', '本地仍可按关系状态显示；对端操作与提升会失败。']))
  }
  if (state.statusError) nodes.push(alertBox('error', '状态读取失败', [state.statusError.message]))
  return nodes
}

function renderOverview(status) {
  const local = status.local
  const peerRel = status.peer?.relationship
  const peerSt = status.peer?.status
  const guard = status.guard
  const peerGuard = peerSt?.guard
  const nodes = [
    card(
      { title: '关系与节点状态', badges: [badge(status.localIsActive ? '本机 active' : '本机 standby', status.localIsActive ? 'brand' : 'success')] },
      kv('本机节点', `${status.nodeLabel}（${local?.nodeId}）`),
      kv('活动节点', status.activeNodeId === 'source' ? '节点 A（源端机器）' : '节点 B（目标机器）'),
      kv('关系 epoch', String(local?.epoch ?? '—')),
      kv('关系标识', h('span', { className: 'mono' }, local?.relationshipId ?? '—')),
      kv('对端关系', status.peer?.online
        ? (peerRel
            ? `${peerRel.activeNodeId === 'source' ? '节点 A' : '节点 B'} 为 active · epoch ${peerRel.epoch}`
            : '已连接，但未取得关系状态')
        : (status.peer?.error?.message ?? '未连接')),
      kv('双端校验', status.pair?.ok === true ? badge('一致', 'success') : status.pair?.ok === false
        ? h('span', null, badge('存在阻断', 'error'), ...(status.pair.blockers ?? []).map(item => h('p', { className: 'muted small' }, item.message)))
        : badge('对端状态未知', 'warn')),
      kv('本机 DSH', guard
        ? `${guard.dshProcessCount ?? '未知'} 个进程 · ${guard.state}`
        : '尚未检测'),
      kv('待命端 DSH', status.localIsActive
        ? (peerGuard ? `${peerGuard.dshProcessCount ?? '未知'} 个进程 · ${peerGuard.state}` : (status.peer?.online ? '尚未取得' : '对端离线'))
        : '—'),
    ),
  ]
  const peerInfo = peerSt
  if (peerInfo) {
    const staging = peerInfo.staging
    const ws = peerInfo.workspaceFiles
    const prof = peerInfo.profile
    const refresh = peerInfo.refresh
    nodes.push(card(
      { title: status.localIsActive ? '待命端快照' : '待命端快照（只读）', note: '待命端保存唯一已提交快照；首次或关系/epoch 不匹配时自动重新全量同步。' },
      kv('DSH 快照', staging?.exists
        ? `${staging.sessions?.count ?? 0} 个会话 · ${staging.attachments?.counts?.verifiedObjects ?? 0} 个附件对象 · 更新于 ${fmtTime(staging.updatedAt)}`
        : '尚无已提交快照'),
      kv('工作区文件快照', ws?.exists
        ? `${ws.summary?.fileCount ?? 0} 个文件 · ${fmtBytes(ws.summary?.totalBytes)} · 更新于 ${fmtTime(ws.updatedAt)}`
        : '尚无已提交工作区快照'),
      kv('Profile 快照', prof?.exists
        ? `${prof.profile?.bundles?.length ?? 0} 个 bundle · 更新于 ${fmtTime(prof.updatedAt)}`
        : '尚无 Profile 快照'),
      ...refreshPartRows(refresh),
    ))
  }
  return nodes
}

function renderAutoSync(status) {
  const auto = status.autoSync
  const active = status.localIsActive && status.canControl
  const tone = auto?.state === 'synced' ? 'success' : auto?.state === 'error' ? 'error' : 'warn'
  return card(
    { title: '自动同步', badges: [badge(auto?.enabled ? '已开启' : '已关闭', auto?.enabled ? 'success' : 'neutral'), badge(auto?.state ?? '—', tone)] },
    h('p', { className: 'card-note' }, active
      ? '自动同步是一个聚合任务：安静后同时检查并推送 DSH 快照与工作区快照到待命端；不会写入任何活动数据。它与下方“手动同步”单类按钮互斥，不会同时运行。'
      : '只有活动节点运行自动同步。待命节点只接收活动节点推送并保存快照。'),
    kv('状态', `${auto?.state ?? '—'} · ${auto?.message ?? ''}`),
    kv('最近成功同步', fmtTime(auto?.lastSyncAt)),
    kv('安静窗口', auto ? `${auto.quietMs} ms` : '—'),
    active
      ? h('div', { className: 'console-actions' },
          h('button', { className: 'btn', type: 'button', disabled: Boolean(state.busy), onClick: () => runAction('切换自动同步', () => api('/api/auto-sync', { method: 'POST', body: { enabled: !auto?.enabled } })) }, auto?.enabled ? '关闭自动同步' : '开启自动同步'),
          h('button', { className: 'btn', type: 'button', disabled: Boolean(state.busy), onClick: () => runAction('手动触发自动同步', () => api('/api/auto-sync/run', { method: 'POST' })) }, '立即运行自动同步'),
        )
      : null,
  )
}

function renderSyncCard(status) {
  const active = status.localIsActive && status.canControl
  if (!active) return null
  return card(
    { title: '快照同步（active → standby）', note: '这里的按钮只手动执行单一类别，不会触发自动同步；自动同步是上方包含 DSH + 工作区的聚合任务，两者互斥。只更新待命端快照，不写待命端活动数据。' },
    h('div', { className: 'console-actions' },
      h('button', { className: 'btn', type: 'button', disabled: Boolean(state.busy), title: '手动生成活动节点当前清单并增量推送 DSH 数据到待命端快照；不会启动自动同步。', onClick: () => runAction('手动同步 DSH 快照', () => api('/api/staging/sync', { method: 'POST' })) }, '手动同步 DSH 快照'),
      h('button', { className: 'btn', type: 'button', disabled: Boolean(state.busy), title: '手动按当前勾选与排除项推送工作区文件对象到待命端快照；不会启动自动同步。', onClick: () => runAction('手动同步工作区快照', () => api('/api/workspace-files/sync', { method: 'POST', body: workspaceSelection() })) }, '手动同步工作区快照'),
      h('button', { className: 'btn', type: 'button', disabled: Boolean(state.busy), title: '手动推送 Profile 插件投影到待命端快照；凭据与登录态不参与。', onClick: () => runAction('手动同步 Profile 快照', () => api('/api/profile/sync', { method: 'POST' })) }, '手动同步 Profile 快照'),
    ),
    h('p', { className: 'muted small' }, '最终切换前请先停止活动节点 DSH，再执行“最终同步”，随后刷新待命端。'),
  )
}

function workspaceSelection() {
  return { selectedOptionals: selectedOptionals(), excludedWorkspaceIds: excludedWorkspaceIds() }
}

function renderWorkspaceCard(status) {
  const active = status.localIsActive && status.canControl
  const plan = state.plan
  return card(
    { title: '工作区文件盘点与选择', badges: [badge(`${peerMappingWorkspaces().length} 个工作区`, 'neutral')] },
    h('p', { className: 'card-note' }, '可选 _work 目录默认不选。排除工作区由待命端路径映射中的“排除”决定。盘点与同步都只写待命端快照。'),
    h('div', { className: 'console-actions' },
      h('button', {
        className: 'btn',
        type: 'button',
        disabled: Boolean(state.busy) || !active,
        onClick: () => runAction('盘点工作区文件', async () => {
          const result = await api('/api/workspace-files/plan', { method: 'POST', body: workspaceSelection() })
          state.plan = result.plan
          state.planError = null
        }),
      }, '盘点工作区文件'),
    ),
    state.planError ? alertBox('error', '盘点失败', [state.planError]) : null,
    plan
      ? h('div', null,
          kv('已纳入文件', `${numberFormatter.format(plan.totals?.includedFiles ?? 0)} 个 · ${fmtBytes(plan.totals?.includedBytes)}`),
          kv('可选目录', `${plan.totals?.optionalDirectories ?? 0} 个（已选 ${plan.totals?.selectedOptionalDirectories ?? 0}）`),
          ...plan.workspaces.map(workspace => h(
            'div',
            { className: 'console-workspace' },
            h('div', { className: 'item-head' },
              h('strong', null, workspace.title || workspace.id || '未命名工作区'),
              badge(workspace.excluded ? '已排除' : `${workspace.includedFiles ?? 0} 个文件`, workspace.excluded ? 'warn' : 'neutral'),
            ),
            h('div', { className: 'item-path mono small' }, workspace.path ?? ''),
            ...(workspace.optionalDirectories ?? []).map(entry => h(
              'label',
              { className: 'console-check' },
              h('input', {
                type: 'checkbox',
                checked: (state.planSelected ?? new Set()).has(entry.key),
                disabled: Boolean(state.busy) || !active,
                onChange: event => {
                  if (!state.planSelected) state.planSelected = new Set()
                  if (event.target.checked) state.planSelected.add(entry.key)
                  else state.planSelected.delete(entry.key)
                  render()
                },
              }),
              ` ${entry.name}（${entry.files} 个文件 · ${fmtBytes(entry.bytes)}）`,
            )),
          )),
          plan.issues?.length
            ? alertBox('warn', `盘点有 ${plan.issues.length} 个提示`, plan.issues.slice(0, 10).map(item => item.message ?? String(item)))
            : null,
        )
      : null,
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
          h('div', { className: 'item-path mono small' }, entry.sourcePath || '—'),
          h('input', {
            className: 'mapping-input console-input',
            type: 'text',
            placeholder: '待命端目标目录绝对路径',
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
          h('button', {
            className: 'btn',
            type: 'button',
            disabled: Boolean(state.busy) || !active,
            title: '在待命端生成只读会话改写预览，不修改任何数据。',
            onClick: () => runAction('生成会话改写预览', () => api('/api/standby/preview', { method: 'POST' })),
          }, '生成会话改写预览'),
        ),
      )
  return card(
    { title: '待命端路径映射', note: '路径映射属于待命端本机；由 active 面板经加密链路查看和修改。修改后需同步工作区快照并刷新待命端。' },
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

function renderPreview(status) {
  const preview = peerStatus()?.preview
  if (!preview) return null
  const job = preview.job
  const report = preview.lastReport
  return card(
    { title: '会话改写预览', badges: [badge(job?.state ?? (report ? '已有结果' : '未运行'), job?.state === 'failed' ? 'error' : job?.state === 'completed' ? 'success' : 'neutral')] },
    preview.planError ? alertBox('warn', '预览计划', [preview.planError.message ?? String(preview.planError)]) : null,
    preview.plan?.summary ? kv('计划摘要', `${preview.plan.summary.total ?? '—'} 个会话；改写 ${preview.plan.summary.changed ?? '—'} 个；阻断 ${preview.plan.summary.blocked ?? '—'} 个`) : null,
    job ? kv('任务', `${job.message ?? ''}（${job.state ?? '—'}）`) : null,
    report?.stats ? kv('最近报告', JSON.stringify(report.stats)) : null,
    report?.warnings?.length ? alertBox('warn', '预览警告', report.warnings.slice(0, 8).map(item => item.message ?? String(item))) : null,
  )
}

function renderBackupCard(status) {
  const active = status.localIsActive && status.canControl
  const backups = state.backups
  return card(
    { title: '待命端备份与清理', note: '备份与清理只针对待命端；当前快照、活动数据与当前引用受保护。清理前必须显式确认。' },
    h('div', { className: 'console-actions' },
      h('button', {
        className: 'btn',
        type: 'button',
        disabled: Boolean(state.busy) || !active,
        title: '在待命端 DSH 已停止时，备份将被刷新覆盖的会话、附件、workspace 与 Profile。',
        onClick: () => runAction('创建待命端备份', () => api('/api/standby/backup', { method: 'POST' })),
      }, '创建待命端备份'),
      h('button', {
        className: 'btn',
        type: 'button',
        disabled: Boolean(state.busy) || !active,
        onClick: () => runAction('盘点待命端备份', async () => {
          const inventory = await api('/api/standby/backups')
          state.backups = inventory
          state.backupCandidates = inventory.candidates ?? []
          state.cleanupSelected = new Set()
          state.cleanupAck = false
        }),
      }, '盘点待命端备份'),
    ),
    state.backupsError ? alertBox('error', '备份盘点失败', [state.backupsError]) : null,
    backups
      ? h('div', null,
          kv('可清理候选', String((backups.candidates ?? []).length)),
          ...(backups.candidates ?? []).map(item => h(
            'label',
            { className: 'console-check console-backup-item' },
            h('input', {
              type: 'checkbox',
              disabled: Boolean(state.busy) || !active || !item.deletable,
              checked: state.cleanupSelected.has(item.key),
              onChange: event => {
                if (event.target.checked) state.cleanupSelected.add(item.key)
                else state.cleanupSelected.delete(item.key)
              },
            }),
            ` ${item.label ?? item.kind} · ${item.name} · ${fmtBytes(item.bytes)} · ${item.status}${item.references?.length ? ` · 引用 ${item.references.length}` : ''}`,
          )),
          h('label', { className: 'console-check' },
            h('input', {
              type: 'checkbox',
              checked: state.cleanupAck,
              disabled: Boolean(state.busy) || !active,
              onChange: event => { state.cleanupAck = event.target.checked },
            }),
            ' 我确认清理被归档引用的旧备份',
          ),
          h('div', { className: 'console-actions' },
            h('button', {
              className: 'btn btn-danger',
              type: 'button',
              disabled: Boolean(state.busy) || !active || state.cleanupSelected.size === 0,
              onClick: () => {
                if (!window.confirm('确认清理所选待命端旧备份？此操作不可恢复，当前快照与活动数据不会被删除。')) return
                const targets = (state.backups?.candidates ?? [])
                  .filter(item => state.cleanupSelected.has(item.key))
                  .map(item => ({ kind: item.kind, name: item.name }))
                void runAction('清理待命端旧备份', async () => {
                  await api('/api/standby/backups/cleanup', {
                    method: 'POST',
                    body: { confirm: true, targets, acknowledgeArchived: state.cleanupAck },
                  })
                  state.cleanupSelected = new Set()
                  const inventory = await api('/api/standby/backups')
                  state.backups = inventory
                })
              },
            }, '清理所选旧备份'),
          ),
        )
      : h('p', { className: 'muted small' }, '点击“盘点待命端备份”查看待命端当前备份与可清理项。'),
  )
}

function renderRefreshCard(status) {
  const active = status.localIsActive && status.canControl
  const peer = peerStatus()
  const refresh = peer?.refresh
  const guard = peer?.guard
  const dshRunning = guard && Number.isInteger(guard.dshProcessCount) && guard.dshProcessCount > 0
  return card(
    { title: '刷新待命端副本数据', note: '刷新只写待命端活动工作区/DSH 数据，不动 active。写入前自动备份；待命端 DSH 必须停止。刷新完成后才能提升。' },
    kv('待命端 DSH', guard ? `${guard.dshProcessCount ?? '未知'} 个进程（${guard.state}）` : (peer ? '尚未取得' : '对端离线')),
    ...refreshPartRows(refresh),
    h('div', { className: 'console-actions' },
      h('button', {
        className: 'btn',
        type: 'button',
        disabled: Boolean(state.busy) || !active || dshRunning,
        title: '把待命端已提交的工作区快照写入待命端映射目录；覆盖前自动备份。待命端 DSH 必须停止。',
        onClick: () => runAction('刷新待命端工作区文件', () => api('/api/standby/refresh/workspace-files', { method: 'POST' })),
      }, '刷新待命端工作区文件'),
      h('button', {
        className: 'btn',
        type: 'button',
        disabled: Boolean(state.busy) || !active || dshRunning,
        title: '在待命端备份后写入已提交的会话、附件与 workspace.json；需要待命端 DSH 已停止。',
        onClick: () => runAction('刷新待命端 DSH 数据', () => api('/api/standby/refresh/dsh-data', { method: 'POST' })),
      }, '刷新待命端 DSH 数据'),
    ),
    dshRunning ? alertBox('error', '待命端 DSH 正在运行', ['请先停止待命端 DSH，再刷新副本数据或提升。']) : null,
  )
}

function renderHandoverCard(status) {
  const active = status.localIsActive && status.canControl
  const peer = peerStatus()
  const guard = status.guard
  const peerGuard = peer?.guard
  const refresh = peer?.refresh
  const finalSync = status.finalSync
  const localDshStopped = guard && guard.dshProcessCount === 0
  const peerDshStopped = peerGuard && peerGuard.dshProcessCount === 0
  const finalSyncCurrent = Boolean(finalSync && finalSync.nodeId === status.nodeId && finalSync.activeNodeId === status.activeNodeId && finalSync.epoch === status.epoch)
  const refreshed = refresh?.fresh === true
  const canPromote = active && !status.handover && finalSyncCurrent && refreshed && localDshStopped && peerDshStopped
  const promoteHints = []
  if (!localDshStopped) promoteHints.push('先停止本机（活动节点）DSH')
  if (!finalSyncCurrent) promoteHints.push('执行“最终同步”')
  if (!refreshed) promoteHints.push('使用「刷新待命端工作区文件」与「刷新待命端 DSH 数据」')
  if (!peerDshStopped) promoteHints.push('确认待命端 DSH 已停止')
  return card(
    { title: '计划内切换', badges: [badge(status.handover ? '提升进行中' : '空闲', status.handover ? 'warn' : 'neutral')] },
    h('p', { className: 'card-note' }, '只做计划内切换：停活动节点 DSH → 最终同步 → 刷新待命端 → 提升（epoch+1，面板跟随新 active）→ 手动启动新 active DSH。回切重复同一流程。应用不自动停/启 DSH，也不做故障自动接管。'),
    kv('本机 DSH', guard ? `${guard.dshProcessCount ?? '未知'} 个进程` : '尚未检测'),
    kv('最终同步', finalSyncCurrent ? `完成于 ${fmtTime(finalSync.completedAt)}` : '尚未执行或已过期'),
    kv('待命端刷新', refreshed
      ? '已刷新到最新快照'
      : '尚未刷新到最新快照 → 使用「刷新待命端工作区文件」「刷新待命端 DSH 数据」'),
    h('div', { className: 'console-actions' },
      h('button', {
        className: 'btn',
        type: 'button',
        disabled: Boolean(state.busy) || !active || !localDshStopped || Boolean(status.handover),
        title: '要求活动节点 DSH 已停止；完成后才能刷新待命端并提升。',
        onClick: () => runAction('切换前最终同步', () => api('/api/handover/final-sync', { method: 'POST' })),
      }, '最终同步'),
      h('button', {
        className: 'btn btn-primary',
        type: 'button',
        disabled: Boolean(state.busy) || !canPromote,
        title: canPromote ? '把待命节点提升为 active（epoch+1）；完成后两端同步方向反转，控制台跟随新 active。' : `暂不可提升：${promoteHints.join('；')}`,
        onClick: () => {
          if (!window.confirm('确认把待命节点提升为 active？将把本机降为待命并翻转同步方向；请确保待命端已完成刷新且两端 DSH 都已停止。')) return
          void runAction('提升待命节点', () => api('/api/handover/promote', { method: 'POST' }))
        },
      }, '提升待命节点为 active'),
    ),
    status.handover
      ? h('div', { className: 'console-actions' },
          h('button', {
            className: 'btn',
            type: 'button',
            disabled: Boolean(state.busy),
            onClick: () => runAction('取消提升', () => api('/api/handover/cancel', { method: 'POST' })),
          }, '取消进行中的提升'),
        )
      : null,
    canPromote
      ? h('p', { className: 'muted small' }, '满足提升条件：本机 DSH 已停止，最终同步为当前状态，待命端已刷新到最新快照且 DSH 已停止。')
      : h('p', { className: 'muted small' }, `提升前还需要：${promoteHints.join('；')}。`),
    status.localIsActive ? null : h('p', { className: 'muted small' }, '切换由当前活动节点的控制台发起；本机只读。'),
  )
}

function renderEnvironmentCard(status) {
  const active = status.localIsActive && status.canControl
  if (!active) return null
  const env = state.envInfo
  return card(
    { title: '活动节点环境与清单', note: '只读检测当前活动节点的 DSH 数据；清单与增量用于同步。' },
    h('div', { className: 'console-actions' },
      h('button', { className: 'btn', type: 'button', disabled: Boolean(state.busy), onClick: () => runAction('检测活动节点环境', async () => {
        state.envInfo = await api('/api/environment')
      }) }, '检测环境'),
      h('button', { className: 'btn', type: 'button', disabled: Boolean(state.busy), onClick: () => runAction('生成活动节点清单', async () => {
        try {
          state.manifestInfo = await api('/api/manifest')
          state.manifestError = null
        } catch (error) {
          state.manifestError = error
          throw error
        }
      }) }, '生成清单'),
    ),
    env
      ? h('div', null,
          kv('DSH', `${env.dsh?.home ?? '—'} · 版本 ${env.dsh?.version ?? '—'} · profile ${env.dsh?.profile ?? '—'}`),
          kv('会话', String(env.sessions?.count ?? '—')),
          kv('工作区', String(env.workspace?.count ?? '—')),
          kv('警告', String(env.warnings?.length ?? 0)),
        )
      : null,
    state.manifestInfo
      ? h('div', null,
          kv('清单', `${state.manifestInfo.ready ? '就绪' : '存在阻断项'} · 会话 ${state.manifestInfo.sessions?.count ?? 0} · 附件对象 ${state.manifestInfo.attachments?.counts?.verifiedObjects ?? 0}`),
          state.manifestInfo.issues?.length ? alertBox('warn', '清单提示', state.manifestInfo.issues.slice(0, 6).map(item => item.message ?? String(item))) : null,
        )
      : null,
  )
}

function renderLocalDirs(status) {
  const paths = status.localPaths
  return card(
    { title: '本机目录（只读）', note: '根目录在配对前配置；配对后固定。活动节点可查看和清理待命端目录，但不能远程改动根路径。' },
    ...(paths?.entries ?? []).map(entry => kv(entry.label, h('span', { className: 'mono small' }, `${entry.path}${entry.exists === false ? '（不存在）' : ''}`))),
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

function render() {
  const focused = document.activeElement
  const editing = focused && ['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName)
  if (editing && state.status) return
  if (!state.status) {
    root.replaceChildren(h('div', { className: 'card loading-card', role: 'status' }, state.statusError ? `状态读取失败：${state.statusError.message}` : '正在加载控制台…'))
    return
  }
  const status = state.status
  root.setAttribute('aria-busy', state.busy ? 'true' : 'false')
  const nodes = [
    renderHeader(status),
    ...renderAlerts(status),
    renderProgress(),
    ...renderOverview(status),
    renderAutoSync(status),
    renderSyncCard(status),
    renderWorkspaceCard(status),
    renderMappingCard(status),
    renderPreview(status),
    renderRefreshCard(status),
    renderBackupCard(status),
    renderHandoverCard(status),
    renderEnvironmentCard(status),
    renderLocalDirs(status),
    renderLogs(status),
  ].filter(Boolean)
  root.replaceChildren(...nodes)
}

async function poll() {
  await loadStatus()
  void loadProgress()
  void loadLogs()
  render()
}

document.addEventListener('focusout', () => {
  setTimeout(() => render(), 0)
})

initMappingDraft()
void poll()
setInterval(() => { void poll() }, 2000)
