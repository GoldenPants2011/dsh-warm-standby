const root = document.querySelector('#app')

const REFRESH_INTERVAL_MS = 5000

const state = {
  loading: false,
  startingPreview: false,
  previewStartError: null,
  data: null,
  error: null,
  loadedAt: null,
  installingProfile: false,
  profileInstallError: null,
  profileInstallResult: null,
  backingUpActivation: false,
  activationBackupError: null,
  activationBackupResult: null,
  storageDrafts: {},
  storageSaving: false,
  storageError: null,
  storageResult: null,
  workspaceApplyPlan: null,
  workspaceApplyPlanLoading: false,
  workspaceApplyPlanError: null,
  applyingWorkspaceFiles: false,
  workspaceApplyError: null,
  workspaceApplyResult: null,
  rewindingWorkspaceRecord: false,
  workspaceRewindError: null,
  workspaceRewindResult: null,
  applyingDshData: false,
  dshDataApplyError: null,
  dshDataApplyResult: null,
  operations: [],
  togglingAutoSync: false,
  autoSyncError: null,
  backups: null,
  backupsLoading: false,
  backupsError: null,
  backupSelected: [],
  backupDeleting: false,
  backupDeleteError: null,
  backupDeleteResult: null,
}

const collapsedCards = new Set()

const FLOW_STAGES = [
  {
    number: '01',
    title: '环境与热备目录',
    owners: ['source', 'target'],
    hint: '检测目标端 DSH 数据目录、Profile 与热备目录配置。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '02',
    title: '源端清单、基线与增量',
    owners: ['source'],
    hint: '仅由源端执行：扫描源端会话/附件/工作区清单与增量，校验 Zstd 帧与哈希；本机目标端不生成源端基线。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '03',
    title: '推送暂存到目标端',
    owners: ['source', 'target'],
    hint: '源端发起推送，本机目标端接收并校验到暂存；不写本机活动 DSH 或工作区。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '04',
    title: '目标路径映射与内容对齐',
    owners: ['target'],
    hint: '在本机配置目标路径映射与排除项，预览会话改写并准备重写 workspace.json；不写活动 DSH。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '05',
    title: '激活前准备与备份',
    owners: ['source', 'target'],
    hint: '本机目标端在本机 DSH 停止时创建激活前备份；源端负责最终同步、只读预检与确认记录。本阶段不写活动 DSH、不翻转角色。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '06',
    title: '受控目标写入与所有权翻转',
    owners: ['source', 'target'],
    hint: '本机目标端按源端激活器请求写入工作区文件与目标 DSH 数据；所有权翻转由源端声明，不会自动启动目标 DSH。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '07',
    title: '启动目标 DSH 与验证',
    owners: ['target'],
    hint: '在目标交互式桌面启动 DSH，并验证会话、工作区与数据可用（尚未接入）。',
    status: '待接入',
    tone: 'neutral',
  },
]

const FLOW_LANES = [
  {
    key: 'source',
    label: '源端',
    stageNumbers: FLOW_STAGES.filter(stage => stage.owners.includes('source')).map(stage => stage.number),
  },
  {
    key: 'target',
    label: '目标端',
    stageNumbers: FLOW_STAGES.filter(stage => stage.owners.includes('target')).map(stage => stage.number),
  },
]

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})
const numberFormatter = new Intl.NumberFormat('zh-CN')

function appendChildren(parent, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === true) continue
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
}

function h(tag, props = {}, ...children) {
  const element = document.createElement(tag)
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'className') element.className = value
    else if (key === 'text') element.textContent = value
    else if (key === 'onClick') element.addEventListener('click', value)
    else if (key === 'disabled') element.disabled = Boolean(value)
    else if (key === 'title') element.title = value
    else element.setAttribute(key, value)
  }
  appendChildren(element, children)
  return element
}

function badge(text, tone = 'neutral', title) {
  return h('span', { className: `badge badge-${tone}`, title }, text)
}

function tag(text, tone = 'neutral', title) {
  return h('span', { className: `tag tag-${tone}`, title }, text)
}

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
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`
}

function fmtTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : dateFormatter.format(date)
}

function shortId(value) {
  if (typeof value !== 'string' || !value) return '—'
  if (value.length <= 14) return value
  return `${value.slice(0, 8)}…${value.slice(-4)}`
}

function shortHash(value, head = 18, tail = 10) {
  if (typeof value !== 'string' || !value) return '—'
  if (value.length <= head + tail + 1) return value
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

function duplicateWorkspaceTitles(workspaces) {
  const counts = new Map()
  for (const item of workspaces ?? []) {
    const title = typeof item?.title === 'string' ? item.title : ''
    if (!title || title === '（未命名工作区）') continue
    counts.set(title, (counts.get(title) ?? 0) + 1)
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([title, count]) => ({ title, count }))
}

function toggleCardCollapsed(title) {
  if (collapsedCards.has(title)) collapsedCards.delete(title)
  else collapsedCards.add(title)
  render()
}

function renderCardNote(note) {
  const text = typeof note === 'string' ? note.trim() : ''
  if (!text) return note ? h('div', { className: 'card-note' }, note) : null
  const sentences = text.split(/(?<=[。；])/).map(part => part.trim()).filter(Boolean)
  if (sentences.length >= 2 && text.length >= 48) {
    return h(
      'div',
      { className: 'card-note card-note-structured' },
      h('ul', { className: 'card-points' }, ...sentences.map(sentence => h('li', null, sentence))),
    )
  }
  return h('p', { className: 'card-note' }, text)
}

function highlightResultNotes(container) {
  for (const element of container.querySelectorAll('p.card-footnote')) {
    const text = (element.textContent ?? '').trim()
    if (/^(已|生成于|检测于|记录于|最近|激活前备份已|激活准备确认|工作区文件已|Profile 已|保存成功|完成|成功)/.test(text)
      || /(生成于|检测于|记录于|已写入|已创建|已同步|已推送|已应用|有效期|有效至|完成于|已释放|新增 \d)/.test(text)) {
      element.classList.add('result-highlight')
    }
  }
  for (const element of container.querySelectorAll('span.muted.small, div.muted.small')) {
    const text = (element.textContent ?? '').trim()
    if (/(生成于|检测于|记录于|完成于|有效至|检测时间|数据更新于)/.test(text)) {
      element.classList.add('result-inline-highlight')
    }
  }
}

function appendButtonGuide(bodyElement) {
  const entries = []
  for (const button of bodyElement.querySelectorAll('button')) {
    if (button.classList.contains('card-toggle') || button.classList.contains('phase-jump')) continue
    const label = (button.textContent ?? '').replace(/\s+/g, ' ').trim()
    const help = (button.getAttribute('title') ?? '').trim()
    if (!label || !help) continue
    entries.push({ label, help })
  }
  if (entries.length === 0) return
  bodyElement.append(h(
    'details',
    { className: 'button-guide', open: '' },
    h('summary', null, `按钮说明（${entries.length} 个）`),
    h(
      'ul',
      { className: 'button-guide-list' },
      ...entries.map(entry => h('li', null, h('strong', null, entry.label), h('span', null, `：${entry.help}`))),
    ),
  ))
}

function card({ stage = null, title, badges = [], note = null, className = '' }, ...body) {
  const collapsed = collapsedCards.has(title)
  const displayTitle = stage ? `阶段 ${stage} · ${title}` : title
  const bodyElement = collapsed ? null : h('div', { className: 'card-body' }, body)
  if (bodyElement) {
    highlightResultNotes(bodyElement)
    appendButtonGuide(bodyElement)
  }
  return h(
    'section',
    {
      className: `card ${className}`.trim(),
      'data-collapsed': collapsed ? 'true' : 'false',
      ...(stage ? { 'data-stage': stage } : {}),
    },
    h(
      'div',
      { className: 'card-head' },
      h(
        'div',
        { className: 'card-heading' },
        h(
          'h2',
          { className: 'card-title' },
          stage ? h('span', { className: 'card-stage', title: `流程阶段 ${stage}` }, stage) : null,
          h('span', { className: 'card-title-text' }, title),
        ),
        renderCardNote(note),
      ),
      h(
        'div',
        { className: 'card-controls' },
        badges.length > 0 ? h('div', { className: 'card-badges' }, badges) : null,
        h(
          'button',
          {
            className: 'card-toggle',
            type: 'button',
            'aria-expanded': collapsed ? 'false' : 'true',
            'aria-label': `${collapsed ? '展开' : '收起'}${displayTitle}`,
            title: collapsed ? '展开栏目' : '收起栏目',
            onClick: () => toggleCardCollapsed(title),
          },
          collapsed ? '展开' : '收起',
        ),
      ),
    ),
    bodyElement,
  )
}

function formatProgressCount(operation, value) {
  if (!Number.isFinite(value)) return '—'
  if (operation.unit === 'bytes') return fmtBytes(value)
  if (operation.unit === 'files') return `${numberFormatter.format(value)} 个文件`
  if (operation.unit === 'objects') return `${numberFormatter.format(value)} 个对象`
  if (operation.unit === 'steps') return `${numberFormatter.format(value)} 步`
  if (operation.unit === 'items') return `${numberFormatter.format(value)} 项`
  return numberFormatter.format(value)
}

function renderOperationProgress(operation) {
  const total = Number.isFinite(operation.total) && operation.total > 0 ? operation.total : null
  const completed = Number.isFinite(operation.completed) ? operation.completed : null
  const percent = total !== null && completed !== null
    ? Math.max(0, Math.min(100, Math.round((completed / total) * 100)))
    : null
  const stateLabel = operation.state === 'running' ? '进行中' : operation.state === 'completed' ? '已完成' : '失败'
  const countText = total !== null && completed !== null
    ? `${formatProgressCount(operation, completed)} / ${formatProgressCount(operation, total)}`
    : (completed !== null ? formatProgressCount(operation, completed) : '')
  return h(
    'div',
    { className: `operation-item operation-${operation.state}` },
    h(
      'div',
      { className: 'operation-head' },
      h('strong', null, operation.label ?? operation.key ?? '操作'),
      h('span', { className: `operation-state operation-state-${operation.state}` }, stateLabel),
      percent !== null ? h('span', { className: 'operation-percent' }, `${percent}%`) : null,
    ),
    h(
      'div',
      {
        className: `progress-track${percent === null ? ' is-indeterminate' : ''}`,
        role: 'progressbar',
        'aria-label': operation.label ?? operation.key ?? '操作进度',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        ...(percent !== null ? { 'aria-valuenow': String(percent) } : {}),
      },
      h('div', { className: 'progress-fill', ...(percent !== null ? { style: `width:${percent}%` } : {}) }),
    ),
    h(
      'div',
      { className: 'operation-meta' },
      operation.message ? h('span', null, operation.message) : null,
      countText ? h('span', { className: 'mono' }, countText) : null,
      operation.finishedAt
        ? h('span', null, `${operation.state === 'failed' ? '结束于' : '完成于'} ${fmtTime(operation.finishedAt)}`)
        : (operation.startedAt ? h('span', null, `开始于 ${fmtTime(operation.startedAt)}`) : null),
    ),
  )
}

function renderProgressPanel() {
  const now = Date.now()
  const operations = (state.operations ?? []).filter(operation => operation
    && (operation.state === 'running'
      || (operation.finishedAt && now - Date.parse(operation.finishedAt) < 20_000)))
  if (operations.length === 0) {
    return h('section', { id: 'operation-progress', className: 'operation-progress', 'aria-label': '操作进度', hidden: true })
  }
  return h(
    'section',
    { id: 'operation-progress', className: 'operation-progress', 'aria-label': '操作进度', 'aria-live': 'polite' },
    h(
      'div',
      { className: 'operation-progress-head' },
      h('strong', null, '操作进度'),
      h('span', { className: 'muted small' }, '本机执行进度；源端发起的推送与目标写入在两端分别显示。'),
    ),
    h('div', { className: 'operation-list' }, ...operations.map(renderOperationProgress)),
  )
}

async function loadProgress() {
  try {
    const response = await fetch('/api/target/progress', { cache: 'no-store' })
    if (!response.ok) return
    const payload = await response.json().catch(() => null)
    state.operations = Array.isArray(payload?.operations) ? payload.operations : []
  } catch {
    return
  }
  const current = document.getElementById('operation-progress')
  if (current) current.replaceWith(renderProgressPanel())
}

function kv(label, ...value) {
  const highlighted = [
    '检测时间', '最近检测', '最近保存', '最近备份', '暂存时间', '生成时间', '有效期',
    '最近同步', '盘点时间', '写入范围（不含已排除工作区）', '已排除（不参与写入）',
    '新增', '覆盖', '保持不变', '缺失对象',
  ].includes(String(label))
  return h(
    'div',
    { className: `kv-row${highlighted ? ' kv-highlight' : ''}` },
    h('span', { className: 'kv-label' }, label),
    h('div', { className: 'kv-value' }, value),
  )
}

function stat(label, value, foot = null) {
  return h(
    'div',
    { className: 'stat' },
    h('div', { className: 'stat-label' }, label),
    h('div', { className: 'stat-value' }, value),
    foot ? h('div', { className: 'stat-foot' }, foot) : null,
  )
}

function phaseItem(number, title, status, tone, hint = null) {
  return h(
    'button',
    {
      type: 'button',
      className: 'phase-item phase-jump',
      title: `${hint ?? title} 点击跳转到对应栏目。`,
      onClick: () => scrollToStage(number),
    },
    h('span', { className: 'phase-number' }, number),
    h(
      'div',
      { className: 'phase-main' },
      h('div', { className: 'phase-title' }, title),
      h('div', { className: 'phase-status' }, tag(status, tone)),
      hint ? h('div', { className: 'phase-hint' }, hint) : null,
    ),
  )
}

function targetRoleBadge(role) {
  if (role?.state === 'active') return badge('目标端 · 活动写者', 'success')
  if (role?.state === 'activating') return badge('目标端 · 接管中', 'warn')
  return badge('目标端 · 待命', 'brand')
}

function targetRoleStateLabel(state) {
  return {
    standby: '待命',
    activating: '接管中',
    active: '活动写者',
  }[state] ?? (state ?? '—')
}

async function loadStatus() {
  if (state.loading) return
  state.loading = true
  render()
  try {
    const response = await fetch('/api/target/status', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `目标端状态读取失败（HTTP ${response.status}）。`)
    }
    state.data = payload
    state.error = null
    state.loadedAt = new Date()
  } catch (error) {
    state.error = error?.message ?? String(error)
  } finally {
    state.loading = false
    render()
  }
}

async function startSessionPreview() {
  if (state.startingPreview) return
  state.startingPreview = true
  state.previewStartError = null
  render()
  let started = false
  try {
    const response = await fetch('/api/target/session-alignment/preview', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `启动会话改写预览失败（HTTP ${response.status}）。`)
    }
    started = true
  } catch (error) {
    state.previewStartError = error?.message ?? String(error)
  } finally {
    state.startingPreview = false
    render()
  }
  if (started) await loadStatus()
}

async function installProfile() {
  if (state.installingProfile) return
  state.installingProfile = true
  state.profileInstallError = null
  state.profileInstallResult = null
  render()
  try {
    const response = await fetch('/api/target/profile/install', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `Profile 安装失败（HTTP ${response.status}）。`)
    }
    state.profileInstallResult = payload?.installation ?? null
  } catch (error) {
    state.profileInstallError = error?.message ?? String(error)
  } finally {
    state.installingProfile = false
    render()
  }
  if (state.profileInstallResult) await loadStatus()
}

async function createActivationBackupFromUi() {
  if (state.backingUpActivation) return
  state.backingUpActivation = true
  state.activationBackupError = null
  state.activationBackupResult = null
  render()
  try {
    const response = await fetch('/api/target/activation/backup', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `创建激活前备份失败（HTTP ${response.status}）。`)
    }
    state.activationBackupResult = payload?.backup ?? null
  } catch (error) {
    state.activationBackupError = error?.message ?? String(error)
  } finally {
    state.backingUpActivation = false
    render()
  }
  if (state.activationBackupResult) await loadStatus()
}

async function saveStoragePaths() {
  if (state.storageSaving || !state.data?.storage) return
  const changed = {}
  for (const entry of state.data.storage.entries ?? []) {
    const draft = Object.prototype.hasOwnProperty.call(state.storageDrafts, entry.key)
      ? state.storageDrafts[entry.key]
      : entry.path
    if (typeof draft === 'string' && draft.trim() !== entry.path) changed[entry.key] = draft.trim()
  }
  if (Object.keys(changed).length === 0) {
    state.storageResult = '没有修改的目录'
    render()
    return
  }
  state.storageSaving = true
  state.storageError = null
  state.storageResult = null
  render()
  try {
    const response = await fetch('/api/target/storage', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paths: changed }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `保存热备目录配置失败（HTTP ${response.status}）。`)
    }
    state.storageDrafts = {}
    state.storageResult = '热备目录配置已保存；重启接收端后生效。已有暂存/日志/备份数据不会自动迁移，请在进入热备流程前配置。'
  } catch (error) {
    state.storageError = error?.message ?? String(error)
  } finally {
    state.storageSaving = false
    render()
  }
  if (state.storageResult && !state.storageError) await loadStatus()
}

async function loadWorkspaceApplyPlan() {
  if (state.workspaceApplyPlanLoading) return
  state.workspaceApplyPlanLoading = true
  state.workspaceApplyPlanError = null
  render()
  try {
    const response = await fetch('/api/target/workspace-files/plan', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `计算目标工作区文件写入计划失败（HTTP ${response.status}）。`)
    }
    state.workspaceApplyPlan = payload?.plan ?? null
  } catch (error) {
    state.workspaceApplyPlanError = error?.message ?? String(error)
  } finally {
    state.workspaceApplyPlanLoading = false
    render()
  }
}

async function applyWorkspaceFilesFromUi() {
  const plan = state.workspaceApplyPlan
  if (state.applyingWorkspaceFiles || !plan?.ok) return
  if (!window.confirm(`将把暂存的工作区文件写入本机目标映射目录：新增 ${plan.summary.add.files} 个、覆盖 ${plan.summary.overwrite.files} 个（覆盖前备份约 ${fmtBytes(plan.summary.overwrite.bytes)}）、保持不变 ${plan.summary.unchanged.files} 个。已排除的工作区不参与写入；仅当源端已进入同代次写栅栏、目标端待命且目标 DSH 已停止时此按钮可用，本按钮不会自动写栅栏。确认继续？`)) return
  state.applyingWorkspaceFiles = true
  state.workspaceApplyError = null
  state.workspaceApplyResult = null
  render()
  try {
    const response = await fetch('/api/target/workspace-files/apply', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      const blockers = (payload?.blockers ?? []).map(item => item.message ?? item.code).join('；')
      throw new Error(`${payload?.message ?? `写入目标工作区文件失败（HTTP ${response.status}）。`}${blockers ? `：${blockers}` : ''}`)
    }
    state.workspaceApplyResult = payload?.result ?? null
  } catch (error) {
    state.workspaceApplyError = error?.message ?? String(error)
  } finally {
    state.applyingWorkspaceFiles = false
    render()
  }
}

async function rewindWorkspaceRecordFromUi() {
  if (state.rewindingWorkspaceRecord) return
  if (!window.confirm('将把“已写入工作区文件、尚未写入 DSH 数据”的写入记录归档并返回准备阶段。\n\n不会删除激活备份或覆盖前备份，也不会自动恢复已经写入目标工作区的文件；重新同步并重新写入时会覆盖相应文件并再次备份。\n\n仅在源端仍是活动写者、目标端待命、目标 DSH 已停止时可用。确认继续？')) return
  state.rewindingWorkspaceRecord = true
  state.workspaceRewindError = null
  state.workspaceRewindResult = null
  render()
  try {
    const response = await fetch('/api/target/workspace-files/rewind', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `归档工作区写入记录失败（HTTP ${response.status}）。`)
    }
    state.workspaceRewindResult = payload?.result ?? null
    state.workspaceApplyPlan = null
    state.workspaceApplyResult = null
    state.workspaceApplyError = null
  } catch (error) {
    state.workspaceRewindError = error?.message ?? String(error)
  } finally {
    state.rewindingWorkspaceRecord = false
    render()
  }
  if (state.workspaceRewindResult) await loadStatus()
}

async function applyActivationDshDataFromUi() {
  if (state.applyingDshData) return
  if (!window.confirm('将把改写后的会话、attachments 与重写后的 workspace.json 写入本机目标活动 DSH；旧数据会被保留在 activation-apply 与激活备份中。仅当源端已进入同代次写栅栏、目标工作区文件写入记录存在、目标端待命且目标 DSH 已停止时此按钮可用；本按钮不会自动写栅栏或翻转所有权。确认继续？')) return
  state.applyingDshData = true
  state.dshDataApplyError = null
  state.dshDataApplyResult = null
  render()
  try {
    const response = await fetch('/api/target/activation/apply', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      const blockers = (payload?.blockers ?? []).map(item => item.message ?? item.code).join('；')
      throw new Error(`${payload?.message ?? `写入目标 DSH 数据失败（HTTP ${response.status}）。`}${blockers ? `：${blockers}` : ''}`)
    }
    state.dshDataApplyResult = payload?.result ?? null
  } catch (error) {
    state.dshDataApplyError = error?.message ?? String(error)
  } finally {
    state.applyingDshData = false
    render()
  }
}

function renderHeader(data) {
  const health = state.error && !data
    ? { tone: 'error', text: '状态读取失败' }
    : state.loading && !data
      ? { tone: 'neutral', text: '正在读取状态' }
      : state.error
        ? { tone: 'warn', text: '刷新失败，显示上次状态' }
        : { tone: 'success', text: '接收端运行中' }

  return h(
    'header',
    { className: 'page-header' },
    h(
      'div',
      { className: 'title-block' },
      h(
        'div',
        { className: 'title-row' },
        h('h1', { className: 'page-title' }, data?.app?.name ?? 'DSH 独立暖备'),
        targetRoleBadge(data?.roleState),
      badge(data?.app?.phaseLabel ?? '预览版', 'neutral'),
        data?.app?.version ? badge(`v${data.app.version}`, 'neutral') : null,
      ),
      h(
        'p',
        { className: 'page-subtitle' },
        '本页是目标端（本机）界面：只接收源端推送的暂存快照并校验；目标工作区与目标 DSH 数据写入都在本页显式确认后执行，写入期间目标 DSH 必须保持停止。应用不会启动目标 DSH；所有权翻转由源端声明。',
      ),
    ),
    h(
      'div',
      { className: 'header-actions' },
      badge(health.text, health.tone),
      h(
        'button',
        {
          className: 'btn btn-primary',
          type: 'button',
          disabled: state.loading,
          onClick: loadStatus,
          title: '重新读取目标端角色、暂存、映射、备份与运行状态；只读，不写目标数据。',
        },
        state.loading ? '刷新中…' : '刷新状态',
      ),
    ),
  )
}

function renderGlance(data) {
  const item = (label, value) => h(
    'div',
    { className: 'glance-item' },
    h('div', { className: 'glance-label' }, label),
    h('div', { className: 'glance-value' }, value),
  )
  const staging = data?.staging
  const role = data?.roleState
  return h(
    'div',
    { className: 'glance-bar' },
    item(
      '目标端角色',
      role
        ? `${targetRoleStateLabel(role.state)}${role.owner === 'target' ? ' · 活动写者' : ' · 源端所有权'} · 代次 ${role.generation ?? '—'}`
        : '—',
    ),
    item('本机界面地址', h('code', { className: 'mono' }, window.location.origin)),
    item('最近同步', staging?.exists ? fmtTime(staging.updatedAt) : '尚无暂存快照'),
  )
}

function renderStats(data) {
  const staging = data.staging
  const sessions = staging.sessions ?? { count: 0, totalFrames: 0, totalBytes: 0 }
  const counts = staging.attachments?.counts
  const workspace = staging.workspace ?? { count: 0, sizeBytes: 0 }
  const workspaceBytes = Number.isFinite(workspace.sizeBytes) ? workspace.sizeBytes : 0
  const totalBytes = (sessions.totalBytes ?? 0) + (counts?.objectBytes ?? 0) + workspaceBytes
  return h(
    'section',
    { className: 'stats', 'aria-label': '目标暂存摘要' },
    stat('会话', numberFormatter.format(sessions.count ?? 0), `日志 ${fmtBytes(sessions.totalBytes ?? 0)}`),
    stat('完整帧', numberFormatter.format(sessions.totalFrames ?? 0), '目标端已校验'),
    stat(
      '附件对象',
      numberFormatter.format(counts?.verifiedObjects ?? 0),
      `对象 ${fmtBytes(counts?.objectBytes ?? 0)} · 别名 ${numberFormatter.format(counts?.validAliases ?? 0)}`,
    ),
    stat(
      '暂存内容大小',
      fmtBytes(totalBytes),
      `含 workspace · ${numberFormatter.format(workspace.count ?? 0)} 个工作区`,
    ),
  )
}

async function toggleTargetAutoSync() {
  if (state.togglingAutoSync || !state.data) return
  state.togglingAutoSync = true
  state.autoSyncError = null
  render()
  try {
    const response = await fetch('/api/target/auto-sync', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: state.data.autoSync?.enabled !== true }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `更新目标端自动同步开关失败（HTTP ${response.status}）。`)
    }
  } catch (error) {
    state.autoSyncError = error?.message ?? String(error)
  } finally {
    state.togglingAutoSync = false
  }
  await loadStatus()
}

function renderAutoSyncCard(data) {
  const autoSync = data.autoSync ?? { enabled: false, sourceEnabled: null }
  const both = autoSync.enabled === true && autoSync.sourceEnabled === true
  const sourceLabel = autoSync.sourceEnabled === true ? '源端开启' : autoSync.sourceEnabled === false ? '源端关闭' : '源端未知'
  const body = []
  if (state.autoSyncError) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h('div', { className: 'alert-body' }, h('strong', null, '更新自动同步开关失败'), h('p', null, state.autoSyncError)),
    ))
  }
  if (autoSync.sourceEnabled === true && autoSync.enabled !== true) {
    body.push(h(
      'div',
      { className: 'alert alert-warn', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h('div', { className: 'alert-body' }, h('strong', null, '等待目标端开启自动同步'), h('p', null, '源端已开启自动同步，但目标端开关关闭，自动推送被阻止。请点击下方“开启目标端自动同步”按钮恢复自动推送。')),
    ))
  }
  body.push(
    h(
      'div',
      { className: 'kv-list' },
      kv('目标端自动同步开关', autoSync.enabled ? '已开启' : '已关闭'),
      kv('源端自动同步开关（最近心跳）', autoSync.sourceEnabled === true ? '已开启' : autoSync.sourceEnabled === false ? '已关闭' : '未知（尚未收到源端状态心跳）'),
      kv('自动推送是否生效', both ? '两端都开启；源端空闲时会自动推送到目标暂存' : '未生效：需要源端与目标端都开启'),
    ),
    h(
      'div',
      { className: 'manifest-actions' },
      h(
        'button',
        {
          className: autoSync.enabled ? 'btn' : 'btn btn-primary',
          type: 'button',
          onClick: toggleTargetAutoSync,
          disabled: state.togglingAutoSync || !data.autoSync,
          title: '切换目标端自动同步开关。关闭后接收端会拒绝源端的自动推送批次；源端的手动同步与激活流程仍可用。',
        },
        state.togglingAutoSync ? '保存中…' : (autoSync.enabled ? '关闭目标端自动同步' : '开启目标端自动同步'),
      ),
    ),
  )
  return card(
    {
      title: '自动同步两端开关（目标端）',
      badges: [
        badge(autoSync.enabled ? '目标端开启' : '目标端关闭', autoSync.enabled ? 'success' : 'neutral'),
        badge(sourceLabel, autoSync.sourceEnabled === true ? 'success' : 'neutral'),
      ],
      note: '自动同步默认关闭，需要源端与目标端都开启；任一端关闭时源端不会自动推送。目标端开关只限制源端的自动同步批次，手动同步、激活流程与启动闸门不受影响。',
    },
    ...body,
  )
}

function guardStateInfo(guard) {
  if (!guard) return { label: '尚未运行', tone: 'neutral' }
  if (guard.state === 'initial') return { label: '等待首次检测', tone: 'neutral' }
  if (guard.state === 'dsh_running_ready') return { label: '目标 DSH 运行中 · 确认通过', tone: 'success' }
  if (guard.state === 'dsh_running_unsafe') return { label: '目标 DSH 运行中 · 确认未通过', tone: 'error' }
  if (guard.state === 'dsh_stopped') {
    return guard.ready === true
      ? { label: '目标 DSH 已停止 · 启动前检查通过', tone: 'success' }
      : { label: '目标 DSH 已停止 · 启动前检查未通过', tone: 'warn' }
  }
  if (guard.state === 'unknown') return { label: '目标 DSH 进程状态未知', tone: 'warn' }
  if (guard.state === 'error') return { label: '启动闸门检测失败', tone: 'error' }
  return { label: guard.state ?? '未知', tone: 'neutral' }
}

function renderStartupGuardCard(data) {
  const guard = data.startupGuard
  const info = guardStateInfo(guard)
  const body = []
  if (!guard) {
    body.push(h(
      'div',
      { className: 'manifest-loading', role: 'status' },
      h('span', { className: 'spinner', 'aria-hidden': 'true' }),
      h('span', null, '等待启动安全闸门首次检测…（接收端需要运行 0.2.5 或更新版本）'),
    ))
  } else {
    const alertClass = guard.state === 'dsh_running_unsafe' || guard.state === 'error'
      ? 'alert alert-error'
      : guard.state === 'dsh_running_ready' || (guard.state === 'dsh_stopped' && guard.ready === true)
        ? 'alert alert-success'
        : 'alert alert-warn'
    const alertText = guard.state === 'dsh_running_unsafe'
      ? '目标端 DSH 正在运行，但安全确认未通过：需要源端已排空且同步完成，同时目标端已完成所有权翻转、源端已进入写栅栏。请立即确认源端 DSH 已停止且未在写入；本应用只检测并告警，无法阻止外部启动，也不会结束 DSH 进程。'
      : guard.state === 'dsh_running_ready'
        ? '已检测到目标端 DSH 运行，两次连续确认均通过：源端数据已安静、自动同步完成、暂存一致、目标端已取得所有权且源端已进入写栅栏。仍请自行确认源端 DSH 已停止以避免双写。'
        : guard.state === 'dsh_stopped'
          ? (guard.ready === true
              ? '目标端 DSH 已停止；启动前检查通过（源端已排空、同步已完成、暂存一致）。此时启动目标 DSH 仍需完成所有权翻转等正式流程。'
              : '目标端 DSH 已停止；启动前检查尚未通过，请查看下方阻断原因。')
          : guard.state === 'unknown'
            ? '无法探测目标端 DSH 进程状态，不能给出启动确认。'
            : guard.state === 'error'
              ? '启动安全闸门检测失败，不能给出启动确认。'
              : '尚未完成检测。'
    body.push(h(
      'div',
      { className: alertClass, role: alertClass.includes('error') ? 'alert' : 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, guard.state === 'dsh_running_unsafe' || guard.state === 'error' ? '!' : guard.state === 'dsh_stopped' && !guard.ready ? '!' : '✓'),
      h('div', { className: 'alert-body' }, h('strong', null, info.label), h('p', null, alertText)),
    ))
    const source = guard.source
    const local = guard.sync ?? {}
    const stagingMatch = Boolean(source?.sync?.stagingUpdatedAt) && source.sync.stagingUpdatedAt === local.localStagingUpdatedAt
    const workspaceMatch = Boolean(source?.sync?.workspaceFilesUpdatedAt) && source.sync.workspaceFilesUpdatedAt === local.localWorkspaceFilesUpdatedAt
    const confirmations = Array.isArray(guard.confirmations) ? guard.confirmations : []
    const confirmationText = confirmations.length === 0
      ? '尚未确认'
      : confirmations.map((item, index) => `第 ${index + 1} 次：${item.pass ? '通过' : '未通过'}`).join(' · ')
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv('目标 DSH 进程', `${guard.targetDshProcessCount ?? '—'} 个${guard.dshRunning === true ? '（正在运行）' : guard.dshRunning === false ? '（未运行）' : '（未知）'}`),
      kv('最近检测', fmtTime(guard.checkedAt)),
      kv('目标端角色', guard.targetRole ? `${guard.targetRole.state} / ${guard.targetRole.owner} / 代次 ${guard.targetRole.generation ?? '—'}` : '—'),
      kv('源端状态心跳', source?.heartbeatAt ? `${fmtTime(source.heartbeatAt)}（${Math.round((source.ageMs ?? 0) / 100) / 10} 秒前${source.fresh ? '，新鲜' : '，已过期'}）` : '尚未收到'),
      kv('源端已排空', source ? `${source.drained ? '是' : '否'}（已安静 ${Math.round((source.quietForMs ?? 0) / 100) / 10} 秒 / 窗口 ${Math.round((source.quietMs ?? 0) / 1000)} 秒）` : '—'),
      kv('源端自动同步完成', source ? `${source.sync?.synced ? '是' : '否'}（最近完成 ${fmtTime(source.sync?.completedAt)}）` : '—'),
      kv('目标暂存与源端同步结果一致', source ? (stagingMatch ? '是' : '否') : '—'),
      kv('目标工作区文件暂存一致', source ? (workspaceMatch ? '是' : '否') : '—'),
      kv('双重确认记录', confirmationText),
    ))
    if (guard.blockers?.length) {
      body.push(h(
        'div',
        { className: 'alert alert-error', role: 'alert' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
        h('div', { className: 'alert-body' }, h('strong', null, '阻断原因'), ...guard.blockers.map(item => h('p', null, item.message))),
      ))
    }
    if (guard.warnings?.length) {
      body.push(h(
        'div',
        { className: 'alert alert-warn', role: 'status' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
        h('div', { className: 'alert-body' }, h('strong', null, '注意事项'), ...guard.warnings.map(item => h('p', null, item.message))),
      ))
    }
  }
  return card(
    {
      title: '目标 DSH 启动安全闸门',
      badges: [badge(info.label, info.tone)],
      note: '目标端持续探测本机 DSH 进程；检测到 DSH 启动时，自动连续两次确认源端已排空、最近自动同步完成、暂存一致、目标端已取得所有权且源端已进入写栅栏。这是检测告警而非启动拦截：应用不会启动或终止 DSH，也无法阻止从桌面外部启动；安全条件未满足时应立即停止目标 DSH。',
    },
    ...body,
  )
}

function renderStagingCard(data) {
  const staging = data.staging
  const badges = staging.exists
    ? [badge('已有暂存', 'success'), badge('目标端已校验', 'success')]
    : [badge('尚无快照', 'neutral')]
  const body = []

  if (!staging.exists) {
    body.push(h(
      'div',
      { className: 'empty' },
      '尚无暂存快照。等待源端在其界面中执行“同步到目标暂存”。',
    ))
  } else {
    const sessions = staging.sessions
    const counts = staging.attachments?.counts
    const workspace = staging.workspace
    body.push(h(
      'div',
      { className: 'tag-row manifest-meta' },
      tag(`最近同步 ${fmtTime(staging.updatedAt)}`, 'neutral'),
      tag(`源端 Profile ${staging.source?.profile ?? '—'}`, 'neutral'),
      tag(`源端 DSH ${staging.source?.dshVersion ?? staging.profile?.dshVersion ?? '未知'}`, 'neutral'),
      tag(`最近批次 ${shortId(staging.lastBatchId)}`, 'neutral'),
    ))
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv(
        '会话',
        h(
          'div',
          { className: 'value-stack' },
          h('strong', { className: 'value-strong' }, `${numberFormatter.format(sessions.count)} 个会话`),
          h(
            'span',
            { className: 'muted small' },
            `${numberFormatter.format(sessions.totalFrames)} 个完整帧 · ${fmtBytes(sessions.totalBytes)}`,
          ),
        ),
      ),
      kv(
        '附件对象',
        h(
          'div',
          { className: 'value-stack' },
          h(
            'strong',
            { className: 'value-strong' },
            `${numberFormatter.format(counts?.verifiedObjects ?? 0)} 个已校验对象`,
          ),
          h(
            'span',
            { className: 'muted small' },
            `图像 ${numberFormatter.format(counts?.imageObjects ?? 0)} · 文件 ${numberFormatter.format(counts?.fileObjects ?? 0)} · 别名 ${numberFormatter.format(counts?.validAliases ?? 0)}`,
          ),
        ),
      ),
      kv(
        'workspace.json',
        h(
          'div',
          { className: 'value-stack' },
          h(
            'span',
            null,
            `${numberFormatter.format(workspace?.count ?? 0)} 个工作区 · ${fmtBytes(workspace?.sizeBytes ?? 0)}`,
          ),
          h(
            'code',
            { className: 'mono path', title: workspace?.sha256 ?? '' },
            shortHash(workspace?.sha256, 20, 12),
          ),
        ),
      ),
    ))
    body.push(h(
      'p',
      { className: 'card-footnote' },
      '以上是目标暂存快照的摘要，不代表活动 DSH 数据已切换。',
    ))
  }

  return card(
    {
      stage: '03',
      title: '目标暂存快照',
      badges,
      note: '目标端独立校验收到的会话完整帧、逐帧校验和、首帧 header、完整前缀哈希、附件哈希和 workspace.json 哈希；校验通过后才提交暂存。',
    },
    ...body,
  )
}

function backupEntryKey(entry) {
  return `${entry.kind}:${entry.name}`
}

function backupReferenceText(entry) {
  const refs = Array.isArray(entry.references) ? entry.references : []
  if (refs.length === 0) return '引用状态：未被任何当前或归档记录引用'
  return '引用来源：' + refs.map(ref => `${ref.source === 'current' ? '当前' : '归档'} ${ref.record}`).join('；')
}

async function loadBackups() {
  if (state.backupsLoading) return
  state.backupsLoading = true
  state.backupsError = null
  render()
  try {
    const response = await fetch('/api/target/backups', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `读取备份占用失败（HTTP ${response.status}）。`)
    }
    state.backups = payload
    const selectable = new Set((payload.entries ?? []).filter(entry => entry.status !== 'current').map(backupEntryKey))
    state.backupSelected = (state.backupSelected ?? []).filter(key => selectable.has(key))
  } catch (error) {
    state.backupsError = error?.message ?? String(error)
  } finally {
    state.backupsLoading = false
    render()
  }
}

async function cleanupSelectedBackups() {
  if (state.backupDeleting || !state.backups) return
  const selectedKeys = new Set(state.backupSelected ?? [])
  const selected = (state.backups.entries ?? []).filter(entry =>
    selectedKeys.has(backupEntryKey(entry)) && entry.status !== 'current')
  if (selected.length === 0) return
  const totalBytes = selected.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0)
  const archived = selected.filter(entry => entry.status === 'archived')
  const lines = selected.map(entry =>
    `- ${entry.label}：${entry.name}（${fmtBytes(entry.bytes)}，${entry.status === 'archived' ? '历史归档引用' : '未被引用'}）`).join('\n')
  const warning = archived.length > 0
    ? `\n\n其中 ${archived.length} 项仍被历史归档记录引用；清理后旧归档记录将失去对应备份。`
    : ''
  if (!window.confirm(`将永久删除以下备份，删除后无法恢复：\n\n${lines}\n\n合计 ${fmtBytes(totalBytes)}。${warning}\n\n确认清理？`)) return
  state.backupDeleting = true
  state.backupDeleteError = null
  state.backupDeleteResult = null
  render()
  try {
    const response = await fetch('/api/target/backups/cleanup', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        confirm: true,
        targets: selected.map(entry => ({ kind: entry.kind, name: entry.name })),
        acknowledgeArchived: archived.length > 0,
      }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `清理备份失败（HTTP ${response.status}）。`)
    }
    state.backupDeleteResult = payload
    state.backupSelected = []
  } catch (error) {
    state.backupDeleteError = error?.message ?? String(error)
  } finally {
    state.backupDeleting = false
  }
  await loadBackups()
  render()
}

function renderBackupCleanupCard() {
  const inventory = state.backups
  const entries = Array.isArray(inventory?.entries) ? inventory.entries : []
  const selectedKeys = new Set(state.backupSelected ?? [])
  const selectedEntries = entries.filter(entry =>
    selectedKeys.has(backupEntryKey(entry)) && entry.status !== 'current')
  const selectedBytes = selectedEntries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0)
  const badges = []
  if (inventory) badges.push(badge(`共 ${inventory.totals.entries} 项 / ${fmtBytes(inventory.totals.bytes)}`, 'neutral'))
  else badges.push(badge(state.backupsLoading ? '读取占用中' : '尚未读取', 'neutral'))
  if (selectedEntries.length > 0) badges.push(badge(`已选择 ${selectedEntries.length} 项`, 'warn'))
  const body = []
  if (state.backupsError) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h('div', { className: 'alert-body' }, h('strong', null, '读取备份占用失败'), h('p', null, state.backupsError)),
    ))
  }
  if (state.backupDeleteError) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h('div', { className: 'alert-body' }, h('strong', null, '清理备份失败'), h('p', null, state.backupDeleteError)),
    ))
  }
  if (state.backupDeleteResult) {
    const result = state.backupDeleteResult
    body.push(h(
      'div',
      { className: 'alert alert-success', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '✓'),
      h('div', { className: 'alert-body' },
        h('strong', null, '旧备份已清理'),
        h('p', null, `已删除 ${result.deleted?.length ?? 0} 项，释放 ${fmtBytes(result.freedBytes ?? 0)}（${result.freedFiles ?? 0} 个文件）。`),
      ),
    ))
  }
  if (!inventory) {
    body.push(h(
      'p',
      { className: 'muted small' },
      state.backupsLoading ? '正在盘点备份占用…' : '点击“刷新备份占用”读取各备份的大小、时间与引用状态。',
    ))
  } else {
    const totals = inventory.totals
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv('备份总占用', `${fmtBytes(totals.bytes)} · ${totals.files} 个文件 · ${totals.entries} 项`),
      kv('当前引用（受保护）', `${totals.byStatus.current.entries} 项 · ${fmtBytes(totals.byStatus.current.bytes)}`),
      kv('仅历史归档引用', `${totals.byStatus.archived.entries} 项 · ${fmtBytes(totals.byStatus.archived.bytes)}`),
      kv('未被引用', `${totals.byStatus.unreferenced.entries} 项 · ${fmtBytes(totals.byStatus.unreferenced.bytes)}`),
      kv('已选择', `${selectedEntries.length} 项 · ${fmtBytes(selectedBytes)}`),
    ))
    if (entries.length === 0) {
      body.push(h('p', { className: 'muted small' }, '没有可盘点的激活备份或旧 apply 数据。'))
    } else {
      const rows = []
      for (const entry of entries) {
        const checkbox = h('input', {
          className: 'backup-check',
          type: 'checkbox',
          'aria-label': `选择清理 ${entry.label} ${entry.name}`,
        })
        const entryKey = backupEntryKey(entry)
        checkbox.checked = selectedKeys.has(entryKey) && entry.status !== 'current'
        checkbox.disabled = state.backupDeleting || entry.status === 'current'
        checkbox.addEventListener('change', event => {
          if (event.target.checked) {
            state.backupSelected = [...new Set([...(state.backupSelected ?? []), entryKey])]
          } else {
            state.backupSelected = (state.backupSelected ?? []).filter(key => key !== entryKey)
          }
          render()
        })
        const statusLabel = entry.status === 'current'
          ? '当前引用（受保护）'
          : entry.status === 'archived'
            ? '仅历史归档引用'
            : '未被引用'
        const statusTone = entry.status === 'current' ? 'neutral' : entry.status === 'archived' ? 'warn' : 'success'
        const cleanupBadge = entry.status === 'current' ? '不可清理' : entry.status === 'archived' ? '归档引用·需确认' : '可清理'
        rows.push(h(
          'div',
          { className: 'backup-row' },
          checkbox,
          h(
            'div',
            { className: 'backup-info' },
            h(
              'div',
              { className: 'backup-title' },
              h('strong', null, entry.label),
              ' ',
              badge(cleanupBadge, statusTone),
            ),
            h('div', { className: 'muted small' }, `${entry.name} · ${fmtTime(entry.createdAt)} · ${fmtBytes(entry.bytes)} · ${entry.files} 个文件`),
            h('div', { className: 'muted small' }, `${statusLabel} · ${backupReferenceText(entry)}`),
          ),
        ))
      }
      body.push(h('div', { className: 'backup-list' }, ...rows))
    }
  }
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: loadBackups,
        disabled: state.backupsLoading,
        title: '重新盘点目标状态目录中的备份/旧数据大小、时间与引用关系；只读，不删除任何文件。',
      },
      state.backupsLoading ? '正在盘点…' : '刷新备份占用',
    ),
    h(
      'button',
      {
        className: 'btn btn-danger',
        type: 'button',
        onClick: cleanupSelectedBackups,
        disabled: state.backupDeleting || selectedEntries.length === 0,
        title: '永久删除已勾选的旧备份；当前引用项不可勾选，历史归档引用需额外确认。不会自动清理。',
      },
      state.backupDeleting ? '正在清理…' : `清理选中备份${selectedEntries.length > 0 ? `（${selectedEntries.length} 项）` : ''}`,
    ),
  ))
  return card(
    {
      title: '备份占用与清理（目标端）',
      badges,
      note: '仅列出目标状态目录下 activation-backups（DSH 激活前备份、Profile 备份、工作区被覆盖文件备份）与 activation-apply 旧数据；不包含 staging、workspace-files-staging 当前镜像、activation-preview 缓存及 role-failback 归档记录本身。当前被记录引用的备份永远不可清理；未被引用或仅被历史归档引用的备份可在勾选并明确确认后永久删除；本页不会自动删除任何备份。',
    },
    ...body,
  )
}

function renderStatusCard(data) {
  const receiver = data.receiver
  const role = data.roleState
  return card(
    {
      stage: '01',
      title: '目标端接收状态',
      badges: [targetRoleBadge(role)],
      note: '本页由目标端接收进程直接提供，只监听本机回环地址；同步由源端发起。激活写入步骤均需明确确认，且不会由本页启动 DSH。',
    },
    h(
      'div',
      { className: 'kv-list' },
      kv(
        '角色',
        h(
          'div',
          { className: 'value-stack' },
          h('strong', { className: 'value-strong' }, `目标端 · ${targetRoleStateLabel(role?.state)}`),
          h(
            'span',
            { className: 'muted small' },
            `活动写者：${role?.owner === 'target' ? '目标端' : role?.owner === 'source' ? '源端' : '—'} · 所有权代次 ${role?.generation ?? '—'}`,
          ),
        ),
      ),
      kv('加密接收端口', `TCP ${receiver.linkPort ?? '—'} · 链路协议 ${receiver.linkProtocol ?? '—'}`),
      kv('目标端界面', '仅本机回环地址 · 不暴露到局域网'),
      kv('活动 DSH', '本接收端不会自动启动 DSH；确认后的激活写入步骤要求目标 DSH 保持停止'),
      kv('当前阶段', `${FLOW_STAGES[targetFlowCurrentIndex(data)].number} ${FLOW_STAGES[targetFlowCurrentIndex(data)].title}`),
    ),
  )
}

function renderPathMappingCard(data) {
  const mapping = data.pathMapping
  const mappingLock = targetStageActionLock('mappingEdit')
  const summary = mapping?.summary ?? {}
  const duplicateTitles = duplicateWorkspaceTitles(mapping?.workspaces ?? [])
  const badges = []
  if (mapping?.error) badges.push(badge('配置文件不可用', 'error'))
  else badges.push(badge(mapping?.configExists ? '配置文件已保存' : '尚无配置文件', mapping?.configExists ? 'success' : 'neutral'))
  if (summary.total) {
    badges.push(badge(
      `已映射 ${summary.mappedCount ?? 0}/${summary.total}`,
      (summary.unresolvedCount ?? 0) === 0 && (summary.missingTargetCount ?? 0) === 0 ? 'success' : 'warn',
    ))
  }
  if (summary.unresolvedCount) badges.push(badge(`未配置 ${summary.unresolvedCount}`, 'warn'))
  if (summary.missingTargetCount) badges.push(badge(`目录缺失 ${summary.missingTargetCount}`, 'warn'))
  if (summary.excludedCount) badges.push(badge(`已排除 ${summary.excludedCount}`, 'warn'))
  if (duplicateTitles.length) badges.push(badge(`同名工作区 ${duplicateTitles.length} 组`, 'warn'))

  const body = []
  if (mapping?.error) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, '路径映射配置文件不可用'),
        h('p', null, mapping.error.message ?? mapping.error.code),
      ),
    ))
  }
  if (duplicateTitles.length) {
    body.push(h(
      'div',
      { className: 'alert alert-warn', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, `检测到 ${duplicateTitles.length} 组同名工作区`),
        h(
          'p',
          null,
          `${duplicateTitles.map(group => `“${group.title}” ${group.count} 个`).join('、')}：它们是不同工作区（源路径不同），路径映射按工作区 ID 分别保存，必须分别映射，不能合并或互相覆盖；如某个不需要纳入热备，可在映射页取消勾选将其排除。`,
        ),
      ),
    ))
  }
  if (mapping?.workspaces?.length) {
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv(
        '路径解析',
        `${summary.total ?? 0} 个工作区 · 已映射 ${summary.mappedCount ?? 0} · 同路径可用 ${summary.identityCount ?? 0} · 未配置 ${summary.unresolvedCount ?? 0} · 目标目录缺失 ${summary.missingTargetCount ?? 0} · 已排除 ${summary.excludedCount ?? 0}`,
      ),
      kv('配置文件', h('code', { className: 'mono' }, 'path-mapping.json'), h('span', { className: 'muted small' }, '接收端状态目录，可随时修改')),
      kv('最近保存', fmtTime(mapping.updatedAt)),
    ))
    const attention = mapping.workspaces.filter(item =>
      item.mode !== 'mapped' && item.mode !== 'identity' && item.mode !== 'excluded')
    if (attention.length > 0) {
      body.push(h('p', { className: 'card-footnote' }, `${attention.length} 个工作区尚未解析到可用目标目录。`))
    }
    const excluded = mapping.workspaces.filter(item => item.mode === 'excluded')
    if (excluded.length > 0) {
      body.push(h('p', { className: 'card-footnote' }, `已勾选排除 ${excluded.length} 个工作区（${excluded.map(item => `“${item.title}”`).join('、')}）：其登记、会话与文件不会进入目标端；如需纳入，请在映射页重新勾选。`))
    }
  } else if (!mapping?.error) {
    body.push(h('div', { className: 'empty' }, '暂存快照中没有需要映射的工作区。'))
  }
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        disabled: mappingLock?.locked === true,
        title: mappingLock?.locked
          ? mappingLock.message
          : '打开路径映射配置页，按工作区分别设置本机目标路径与排除项；保存后需重新运行源端激活预检。',
        onClick: () => window.location.assign('/mapping'),
      },
      '编辑路径映射',
    ),
    h('span', { className: 'muted small' }, '保存后重新运行源端激活预检。'),
  ))

  return card(
    {
      stage: '04',
      title: '路径映射配置',
      badges,
      note: '按工作区把源端路径映射到本机（目标端）目录；保存为可修改的 path-mapping.json，不修改活动 DSH 数据。',
    },
    ...body,
  )
}

function previewJobStateLabel(job) {
  return {
    running: '生成中',
    completed: '已完成',
    failed: '失败',
  }[job?.state] ?? '—'
}

function renderSessionAlignmentCard(data) {
  const alignment = data.sessionAlignment
  const preview = data.sessionPreview ?? {}
  const job = preview.job
  const previewLock = targetStageActionLock('sessionPreview')
  const summary = alignment?.summary
  const planError = preview.planError
  const runningJob = job?.state === 'running'
  const badges = []
  if (!alignment || planError) {
    badges.push(badge('会话对齐计划不可用', 'warn'))
  } else if (alignment.ok) {
    badges.push(badge('会话对齐计划就绪', 'success'))
  } else {
    badges.push(badge('会话对齐被阻断', 'error'))
  }
  if (summary) {
    badges.push(badge(
      `会话对齐 ${summary.alignedSessions ?? 0}/${summary.totalSessions ?? 0}`,
      alignment?.ok && summary.alignedSessions === summary.totalSessions ? 'success' : 'warn',
    ))
  }
  if (runningJob) badges.push(badge('正在生成预览', 'warn'))
  else if (job?.state === 'completed') badges.push(badge('预览已完成', 'success'))
  else if (job?.state === 'failed') badges.push(badge('预览失败', 'error'))
  else if (preview.lastReport) badges.push(badge('已有历史预览', 'neutral'))

  const body = []
  if (planError) {
    body.push(h(
      'div',
      { className: 'alert alert-warn', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, '无法生成会话对齐计划'),
        h('p', null, planError.message ?? planError.code),
      ),
    ))
  }
  if (summary) {
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv('会话分类', `已对齐 ${summary.alignedSessions ?? 0} · 映射未完成 ${summary.mappingIncomplete ?? 0} · 未挂接历史会话 ${summary.orphanSessions ?? 0}（已排除 ${summary.excludedOrphans ?? 0}） · 已排除工作区会话 ${summary.excludedWorkspaceSessions ?? 0} · 缺少 cwd ${summary.missingCwd ?? 0} · 分组异常 ${summary.groupMismatches ?? 0}`),
      kv('改写计划', `cwd 改写 ${summary.cwdRewrites ?? 0} · 分组移动 ${summary.groupMoves ?? 0} · 待处理会话 ${summary.pendingSessionChanges ?? 0} · 同一目标分组冲突 ${summary.duplicateTargetGroups ?? 0}`),
      kv('预览输出', '仅写入接收端状态目录的 activation-preview · 不修改暂存快照与活动 DSH'),
    ))
  }
  if (alignment?.blockers?.length) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, `会话对齐阻断项（${alignment.blockers.length}）`),
        h('ul', { className: 'warning-list' }, alignment.blockers.map(item => h('li', null, item.message ?? item.code))),
      ),
    ))
  }
  if (alignment?.warnings?.length) {
    body.push(h(
      'div',
      { className: 'alert alert-warn', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, `会话对齐提示（${alignment.warnings.length}）`),
        h('ul', { className: 'warning-list' }, alignment.warnings.map(item => h('li', null, item.message ?? item.code))),
      ),
    ))
  }

  if (job) {
    const rows = [kv('预览任务', `${previewJobStateLabel(job)} · ${job.message ?? ''}`)]
    if (job.state === 'running') {
      rows.push(kv(
        '处理进度',
        `${numberFormatter.format(job.completedSessions ?? 0)}/${numberFormatter.format(job.totalSessions ?? 0)} 个会话 · ${numberFormatter.format(job.processedFrames ?? 0)} 帧 · ${fmtBytes(job.processedBytes ?? 0)}`,
      ))
    }
    if (job.state === 'completed') {
      rows.push(kv(
        '改写结果',
        `改写 ${numberFormatter.format(job.changedSessions ?? 0)} 个会话 / ${numberFormatter.format(job.rewrittenFields ?? 0)} 处路径 · 分组移动 ${numberFormatter.format(job.groupMovedSessions ?? 0)} 个 · 跳过 ${numberFormatter.format(job.skippedSessions ?? 0)} 个（其中未挂接历史会话 ${numberFormatter.format(job.skippedOrphans ?? 0)} 个、已排除工作区会话 ${numberFormatter.format(job.skippedExcludedWorkspaceSessions ?? 0)} 个）`,
      ))
      rows.push(kv(
        '处理量',
        `${numberFormatter.format(job.completedSessions ?? 0)} 个会话 · ${numberFormatter.format(job.processedFrames ?? 0)} 帧 · ${fmtBytes(job.processedBytes ?? 0)} · 完成于 ${fmtTime(job.finishedAt)}`,
      ))
    }
    body.push(h('div', { className: 'kv-list' }, ...rows))
    if (job.state === 'failed') {
      body.push(h(
        'div',
        { className: 'alert alert-error', role: 'alert' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
        h(
          'div',
          { className: 'alert-body' },
          h('strong', null, '会话改写预览失败'),
          h('p', null, job.error?.message ?? job.message ?? '未知错误'),
          h('p', null, '已清理本轮部分预览输出；未修改暂存快照与活动 DSH。'),
        ),
      ))
    }
  }
  if (preview.lastReport) {
    const stats = preview.lastReport.stats ?? {}
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `最近一次已完成预览：${fmtTime(preview.lastReport.generatedAt)} · ${numberFormatter.format(stats.completedSessions ?? 0)} 个会话 · 改写 ${numberFormatter.format(stats.changedSessions ?? 0)} 个 · 分组移动 ${numberFormatter.format(stats.groupMovedSessions ?? 0)} 个 · 跳过 ${numberFormatter.format(stats.skippedSessions ?? 0)} 个。`,
    ))
  }
  const canStart = Boolean(alignment?.ok) && !runningJob && !state.startingPreview && previewLock?.locked !== true
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: startSessionPreview,
        disabled: !canStart,
        title: previewLock?.locked
          ? previewLock.message
          : !alignment?.ok ? '先解决会话对齐阻断项' : runningJob ? '预览任务正在运行' : undefined,
      },
      state.startingPreview ? '正在启动…' : runningJob ? '正在生成预览…' : '生成会话改写预览',
    ),
    h('span', { className: 'muted small' }, '只读暂存快照；结果仅写入接收端状态目录，不会移动或改写暂存会话，也不会写入活动 DSH。'),
  ))
  if (state.previewStartError) {
    body.push(h('p', { className: 'card-footnote' }, `启动失败：${state.previewStartError}`))
  }

  return card(
    {
      stage: '04',
      title: '会话路径改写预览',
      badges,
      note: '按已保存的工作区路径映射，预览会话 cwd/嵌套 path 改写与存储分组对齐结果，并显示逐会话进度。当前只生成预览，不执行实际改写或激活。',
    },
    ...body,
  )
}

function renderProfileCard(data) {
  const staged = data.profileStaging
  const installation = data.profileInstallation
  const sameInstalled = Boolean(staged && installation && installation.bundleId === staged.bundleId)
  const profileLock = targetStageActionLock('profileInstall')
  const badges = []
  if (!staged) badges.push(badge('尚无暂存 Profile', 'neutral'))
  else badges.push(badge('Profile 已暂存', 'success'))
  if (sameInstalled) badges.push(badge('已安装到活动 Profile', 'success'))
  else if (installation && staged) badges.push(badge('安装记录与暂存不一致', 'warn'))
  else if (staged) badges.push(badge('待安装', 'warn'))
  const body = []
  if (staged) {
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv('暂存 Profile', `${staged.profile?.bundles?.length ?? 0} 个启用插件 · ${staged.profile?.extraDependencies?.length ?? 0} 个额外依赖 · ${numberFormatter.format(staged.profile?.fileCount ?? 0)} 个文件 · ${fmtBytes(staged.profile?.totalBytes ?? 0)}`),
      kv('暂存时间', fmtTime(staged.updatedAt)),
      kv('配置同步', staged.configIncluded ? '包含配置文件' : '未包含 cordis 配置文件（只同步插件包）'),
      kv('安装记录', installation
        ? `${fmtTime(installation.installedAt)} · 备份 ${installation.backup?.name ?? '—'}`
        : '尚未安装到目标活动 Profile'),
    ))
  } else {
    body.push(h('div', { className: 'empty' }, '目标端还没有暂存的 Profile；请在源端点击“同步 Profile 插件”。'))
  }
  const disabled = state.installingProfile || !staged || sameInstalled || profileLock?.locked === true
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: installProfile,
        disabled,
        title: profileLock?.locked
          ? profileLock.message
          : !staged ? '尚无暂存 Profile' : sameInstalled ? '当前暂存 Profile 已安装' : '需要目标 DSH 已停止',
      },
      state.installingProfile ? '正在备份并安装…' : sameInstalled ? '暂存 Profile 已安装' : '备份并安装暂存 Profile',
    ),
    h('span', { className: 'muted small' }, '必须在目标 DSH 停止时执行；先完整备份目标 Profile，再替换 package.json 与 node_modules；保留目标 cordis.yml/cordis.patch.yml 等配置。'),
  ))
  if (state.profileInstallError) {
    body.push(h('p', { className: 'card-footnote' }, `Profile 安装失败：${state.profileInstallError}`))
  }
  if (state.profileInstallResult) {
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `Profile 已安装：${numberFormatter.format(state.profileInstallResult.summary?.bundles ?? 0)} 个启用插件 · ${numberFormatter.format(state.profileInstallResult.summary?.files ?? 0)} 个文件 · 备份 ${state.profileInstallResult.backup?.name ?? '—'}`,
    ))
  }
  return card(
    {
      stage: '03',
      title: 'Profile 暂存与安装',
      badges,
      note: '把源端 Profile 插件投影安装到目标活动 Profile（目标 DSH 停止时）；安装前自动备份。凭据与 cordis 配置不参与同步。',
    },
    ...body,
  )
}

function renderActivationBackupCard(data) {
  const backup = data.activationBackup
  const backupLock = targetStageActionLock('activationBackup')
  const badges = []
  badges.push(backup ? badge('已有激活前备份', 'success') : badge('尚无激活前备份', 'warn'))
  const body = []
  if (backup) {
    const summary = backup.summary ?? {}
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv('最近备份', `${fmtTime(backup.createdAt)} · ${backup.backupName ?? '—'}`),
      kv('备份内容', `${numberFormatter.format(summary.sessions?.files ?? 0)} 个会话文件 · ${numberFormatter.format(summary.attachments?.files ?? 0)} 个附件文件 · ${numberFormatter.format(summary.profile?.files ?? 0)} 个 Profile 文件 · 约 ${fmtBytes(summary.totalBytes ?? 0)}`),
      kv('不包含', '凭据、登录态、Cookie 与 .env 文件'),
    ))
  } else {
    body.push(h('div', { className: 'empty' }, '尚未创建激活前备份。备份用于切换失败时回滚目标活动 DSH 数据。'))
  }
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: createActivationBackupFromUi,
        disabled: state.backingUpActivation || backupLock?.locked === true,
        title: backupLock?.locked
          ? backupLock.message
          : '在目标 DSH 停止时创建激活前备份；只读复制目标活动数据到备份，不写活动 DSH。',
      },
      state.backingUpActivation ? '正在创建备份…' : '创建激活前备份',
    ),
    h('span', { className: 'muted small' }, '要求目标 DSH 已停止；备份 sessions、attachments、workspace.json 与目标 Profile 到接收端状态目录的 activation-backups；不写活动 DSH。'),
  ))
  if (state.activationBackupError) {
    body.push(h('p', { className: 'card-footnote' }, `创建备份失败：${state.activationBackupError}`))
  }
  if (state.activationBackupResult) {
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `激活前备份已创建：${numberFormatter.format(state.activationBackupResult.summary?.totalFiles ?? 0)} 个文件 · ${fmtBytes(state.activationBackupResult.summary?.totalBytes ?? 0)} · ${state.activationBackupResult.backupName ?? '—'}`,
    ))
  }
  return card(
    {
      stage: '05',
      title: '激活前备份',
      badges,
      note: '真正切换前必须创建；备份只读复制目标活动 DSH 数据，用于失败回滚，不含凭据与 Cookie。',
    },
    ...body,
  )
}

function renderWorkspaceApplyCard() {
  const plan = state.workspaceApplyPlan
  const applyLock = targetStageActionLock('workspaceFilesApply')
  const data = state.data
  const canRewind = canRewindWorkspaceOnly(data)
  const badges = []
  if (state.workspaceApplyPlanLoading) badges.push(badge('计算中', 'neutral'))
  else if (plan) badges.push(badge(plan.ok ? '写入计划就绪' : '写入计划有阻断', plan.ok ? 'success' : 'error'))
  else badges.push(badge('尚未计算', 'neutral'))
  if (canRewind) badges.push(badge('可返回准备阶段', 'warn'))
  const body = []
  if (state.workspaceApplyPlanError) {
    body.push(h('p', { className: 'card-footnote' }, `计算失败：${state.workspaceApplyPlanError}`))
  }
  if (plan) {
    const summary = plan.summary
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv('写入范围（不含已排除工作区）', `${numberFormatter.format(summary.workspaces)} 个工作区 · ${numberFormatter.format(summary.files)} 个文件`),
      kv('已排除（不参与写入）', `${numberFormatter.format(summary.excludedWorkspaces ?? 0)} 个工作区`),
      kv('新增', `${numberFormatter.format(summary.add.files)} 个文件 · ${fmtBytes(summary.add.bytes)}`),
      kv('覆盖', `${numberFormatter.format(summary.overwrite.files)} 个文件 · 将先备份现有 ${fmtBytes(summary.overwrite.bytes)}`),
      kv('保持不变', `${numberFormatter.format(summary.unchanged.files)} 个文件 · ${fmtBytes(summary.unchanged.bytes)}`),
      kv('缺失对象', numberFormatter.format(summary.missingObjects)),
    ))
    if (plan.blockers?.length) {
      body.push(h(
        'div',
        { className: 'alert alert-error', role: 'alert' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
        h(
          'div',
          { className: 'alert-body' },
          h('strong', null, `写入计划阻断项（${plan.blockers.length}）`),
          h('ul', { className: 'warning-list' }, plan.blockers.map(item => h('li', null, item.message ?? item.code))),
        ),
      ))
    }
    const rows = h('div', { className: 'mapping-list' })
    for (const workspace of plan.workspaces ?? []) {
      rows.append(h(
        'div',
        { className: 'mapping-item' },
        h('div', { className: 'mapping-head' }, h('div', { className: 'mapping-title' }, workspace.title)),
        h('p', { className: 'card-footnote' }, `${numberFormatter.format(workspace.files)} 个文件：新增 ${workspace.add.files} · 覆盖 ${workspace.overwrite.files}（${fmtBytes(workspace.overwrite.bytes)}）· 不变 ${workspace.unchanged.files}`),
      ))
    }
    body.push(rows)
    if (plan.excludedWorkspaces?.length) {
      body.push(h('p', { className: 'card-footnote' }, `已排除不参与写入的工作区：${plan.excludedWorkspaces.map(item => `“${item.title}”`).join('、')}（由路径映射配置的排除项决定）。`))
    }
    body.push(h('p', { className: 'card-footnote' }, plan.note ?? ''))
  }
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      { className: 'btn btn-primary', type: 'button', onClick: loadWorkspaceApplyPlan, disabled: state.workspaceApplyPlanLoading, title: '只读比较暂存清单与本机目标映射目录，得到新增/覆盖/不变数量；不写目标文件，已排除的工作区不参与。' },
      state.workspaceApplyPlanLoading ? '正在计算…' : (plan ? '重新计算写入计划' : '计算目标工作区文件写入计划（只读）'),
    ),
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: applyWorkspaceFilesFromUi,
        disabled: state.applyingWorkspaceFiles || state.workspaceApplyPlanLoading || !plan?.ok || applyLock?.locked === true,
        title: applyLock?.locked
          ? applyLock.message
          : '把暂存工作区文件写入目标映射目录；仅在源端已进入同代次写栅栏、目标端待命且目标 DSH 停止时可用，本按钮不会改变角色。',
      },
      state.applyingWorkspaceFiles ? '正在写入目标工作区文件…' : '写入目标工作区文件（先备份覆盖项）',
    ),
    h('span', { className: 'muted small' }, '计算计划为只读；写入时会先备份将被覆盖的目标文件，写完逐文件校验，失败时回滚已写入项；已排除的工作区不参与写入，不删除目标目录中未列入源端清单的文件。'),
  ))
  body.push(h('p', { className: 'card-footnote' }, '此按钮只写入本机目标工作区文件，不写会话/附件/workspace.json，也不会让源端进入写栅栏或翻转所有权。按钮仅在源端已进入同代次写栅栏、目标端待命、目标 DSH 停止且写入计划无阻断时可用；推荐由源端激活器的“仅写入目标数据（不翻转所有权）”统一完成工作区与 DSH 数据两步写入。'))
  if (canRewind) {
    body.push(h(
      'div',
      { className: 'alert alert-warn', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, '只写入了目标工作区文件，尚未写入目标 DSH 数据'),
        h('p', null, '如果源端文件或选择已经变化、需要在阶段锁下重新同步，可先归档这次工作区文件写入记录并返回准备阶段。归档不会恢复已经写入目标工作区的文件，也不会删除激活备份或覆盖前备份；重新写入时会再次备份被覆盖文件。'),
      ),
    ))
    body.push(h(
      'div',
      { className: 'manifest-actions' },
      h(
        'button',
        {
          className: 'btn btn-danger',
          type: 'button',
          onClick: rewindWorkspaceRecordFromUi,
          disabled: state.rewindingWorkspaceRecord,
          title: '仅在源端仍活动、目标端待命、目标 DSH 已停止且尚未写入目标 DSH 数据时可用；移动写入记录到 activation-resets 归档，解除阶段锁但不恢复目标文件。',
        },
        state.rewindingWorkspaceRecord ? '正在归档…' : '归档写入记录并返回准备阶段',
      ),
      h('span', { className: 'muted small' }, '归档后源端重新同步、激活准备和两端自动同步可重新启用；自动同步只刷新目标暂存，不写目标活动工作区。重新写入目标工作区文件后需重新计算计划并完成预检。'),
    ))
  }
  if (state.workspaceApplyError) {
    body.push(h('p', { className: 'card-footnote' }, `写入目标工作区文件失败：${state.workspaceApplyError}`))
  }
  if (state.workspaceApplyResult) {
    const result = state.workspaceApplyResult
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `已写入目标工作区文件：新增 ${result.addedFiles} 个 · 覆盖 ${result.overwrittenFiles} 个 · 不变 ${result.unchangedFiles} 个 · 写入 ${fmtBytes(result.bytesWritten)} · 覆盖备份 ${result.backupName}`,
    ))
  }
  if (state.workspaceRewindError) {
    body.push(h('p', { className: 'card-footnote' }, `归档工作区写入记录失败：${state.workspaceRewindError}`))
  }
  if (state.workspaceRewindResult) {
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `已归档工作区写入记录 ${state.workspaceRewindResult.archiveName ?? '—'} 并返回准备阶段。目标工作区文件不会自动恢复；请在源端重新同步后重新计算并写入目标工作区文件。自动同步仅在两端开关都开启时刷新目标暂存，不写目标活动工作区。`,
    ))
  }
  return card(
    {
      stage: '06',
      title: '写入目标工作区文件',
      badges,
      note: '目标端激活写入步骤，仅在本机执行：先只读比较暂存清单与目标映射目录，再显式确认写入；不写会话/附件/workspace.json，不改角色。已排除的工作区不参与；不会删除目标目录中不在源端清单里的文件。',
    },
    ...body,
  )
}

function renderDshDataApplyCard(data) {
  const backup = data.activationBackup
  const applyLock = targetStageActionLock('dshDataApply')
  const badges = []
  badges.push(backup ? badge('已有激活备份', 'success') : badge('缺少激活备份', 'warn'))
  if (data.profileInstallation) badges.push(badge('Profile 已安装', 'success'))
  else badges.push(badge('Profile 未安装', 'warn'))
  const body = []
  body.push(h(
    'div',
    { className: 'kv-list' },
    kv('将写入', '改写后的会话（按目标分组）、attachments 与重写后的 workspace.json'),
    kv('要求', '目标 DSH 进程为 0、目标角色 standby、已有激活备份；会替换目标活动 DSH 的 sessions/attachments/workspace.json'),
    kv('旧数据保留', '移动到接收端状态目录 activation-apply/<运行>/old，并保留激活备份'),
    kv('当前会话预览', data.sessionAlignment?.summary
      ? `已对齐 ${data.sessionAlignment.summary.alignedSessions ?? 0} · 排除未挂接 ${data.sessionAlignment.summary.excludedOrphans ?? 0} · 排除工作区会话 ${data.sessionAlignment.summary.excludedWorkspaceSessions ?? 0}`
      : '—'),
  ))
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: applyActivationDshDataFromUi,
        disabled: state.applyingDshData || !backup || applyLock?.locked === true,
        title: applyLock?.locked
          ? applyLock.message
          : !backup
          ? '请先创建激活前备份'
          : '会替换目标活动 DSH 数据；仅在源端已进入同代次写栅栏、目标工作区文件写入记录存在、目标端待命且目标 DSH 停止时可用',
      },
      state.applyingDshData ? '正在写入目标 DSH 数据…' : '写入目标 DSH 数据（会话/附件/workspace.json）',
    ),
    h('span', { className: 'muted small' }, '会先构建并校验完整新数据再切换；失败会尝试恢复旧数据。不会启动目标 DSH，也不会翻转角色。'),
  ))
  body.push(h('p', { className: 'card-footnote' }, '此按钮只写入本机目标 DSH 数据，不写目标工作区文件，也不会让源端进入写栅栏或翻转所有权。按钮仅在源端已进入同代次写栅栏、目标工作区写入记录存在、目标端待命且目标 DSH 停止时可用；推荐由源端激活器的“仅写入目标数据（不翻转所有权）”统一执行，之后再单独完成所有权翻转。'))
  if (state.dshDataApplyError) {
    body.push(h('p', { className: 'card-footnote' }, `写入目标 DSH 数据失败：${state.dshDataApplyError}`))
  }
  if (state.dshDataApplyResult) {
    const result = state.dshDataApplyResult
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `已写入目标 DSH 数据：${numberFormatter.format(result.sessions ?? 0)} 个会话 · 跳过 ${numberFormatter.format(result.sessionsSkipped ?? 0)} 个 · 运行 ${result.runId ?? '—'}`,
    ))
  }
  return card(
    {
      stage: '06',
      title: '写入目标 DSH 数据（会话/附件/workspace.json）',
      badges,
      note: '目标端激活写入步骤，仅在本机执行：把暂存快照中改写后的会话、attachments 与重写后的 workspace.json 写入目标活动 DSH；不写目标工作区文件，不会启动 DSH 或翻转所有权。',
    },
    ...body,
  )
}

function renderStorageCard(data) {
  const storage = data.storage
  const storageLock = targetStageActionLock('storageConfig')
  const badges = [badge(`热备目录 ${storage?.entries?.length ?? 0} 个`, 'neutral')]
  const body = []
  if (storage?.entries?.length) {
    const list = h('div', { className: 'mapping-list' })
    for (const entry of storage.entries) {
      const input = h('input', {
        className: 'mapping-input',
        type: 'text',
        autocomplete: 'off',
        spellcheck: 'false',
        'aria-label': `${entry.label} 目录`,
      })
      input.value = state.storageDrafts[entry.key] ?? entry.path
      input.addEventListener('input', event => {
        state.storageDrafts = { ...state.storageDrafts, [entry.key]: event.target.value }
      })
      list.append(h(
        'div',
        { className: 'mapping-item' },
        h(
          'div',
          { className: 'mapping-head' },
          h('div', { className: 'mapping-title' }, entry.label),
          tag(entry.origin === 'config' ? '配置文件' : entry.origin === 'cli' ? '命令行' : '默认', entry.origin === 'default' ? 'neutral' : 'brand'),
          tag(entry.exists ? '已存在' : '尚未创建', entry.exists ? 'success' : 'warn'),
        ),
        h(
          'label',
          { className: 'mapping-label' },
          h('span', { className: 'mapping-label-row' }, h('span', null, entry.key)),
          input,
        ),
      ))
    }
    body.push(list)
  }
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      { className: 'btn btn-primary', type: 'button', onClick: saveStoragePaths, disabled: state.storageSaving || storageLock?.locked === true, title: storageLock?.locked ? storageLock.message : '保存目标端热备目录配置到 paths.json，重启接收端后生效；不会自动迁移已有数据。' },
      state.storageSaving ? '正在保存…' : '保存热备目录配置',
    ),
    h('span', { className: 'muted small' }, '修改写入状态目录的 paths.json，重启接收端后生效；目录必须为绝对路径、不能相同或互相包含。已有数据不会自动迁移，请在进入热备流程前配置。'),
  ))
  if (state.storageError) {
    body.push(h('p', { className: 'card-footnote' }, `保存失败：${state.storageError}`))
  }
  if (state.storageResult) {
    body.push(h('p', { className: 'card-footnote' }, state.storageResult))
  }
  return card(
    {
      stage: '01',
      title: '热备目录配置',
      badges,
      note: '列出目标端与热备流程相关的临时/工作目录；可在进入热备流程前配置到其他磁盘或路径。',
    },
    ...body,
  )
}

function scrollToStage(stageNumber) {
  const stageCard = document.querySelector(`.card[data-stage="${stageNumber}"]`)
  const overview = document.querySelector('.flow-overview-card')
  const target = stageCard ?? overview
  if (!target) return
  target.scrollIntoView({ behavior: 'smooth', block: 'start' })
  if (stageCard) {
    stageCard.classList.remove('is-jump-target')
    void stageCard.offsetWidth
    stageCard.classList.add('is-jump-target')
    window.setTimeout(() => stageCard.classList.remove('is-jump-target'), 1800)
  }
}

function scrollToPageTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

function renderBackToTop() {
  return h(
    'button',
    {
      className: 'back-to-top',
      type: 'button',
      title: '返回页面顶部',
      'aria-label': '返回页面顶部',
      onClick: scrollToPageTop,
    },
    '↑ 顶部',
  )
}

function targetFlowCurrentIndex(data) {
  if (Number.isInteger(data?.flow?.index)) return data.flow.index
  const role = data?.roleState?.state ?? null
  if (role === 'active') return 6
  if (role === 'activating') return 5
  if (data?.applyRuns?.workspaceFiles || data?.applyRuns?.activation) return 5
  if (data?.activationBackup) return 4
  if (data?.staging?.exists) return 3
  if (data) return 2
  return 0
}

function targetStageActionLock(action) {
  return state.data?.flow?.gates?.actions?.[action] ?? null
}

function isTargetStageLocked(action) {
  return targetStageActionLock(action)?.locked === true
}

function targetStageLockTitle(action, fallback) {
  const lock = targetStageActionLock(action)
  return lock?.locked ? (lock.message ?? fallback) : fallback
}

function renderTargetStageLockBanner() {
  const gates = state.data?.flow?.gates
  if (gates?.stage06Started !== true) return null
  const message = gates.actions?.mappingEdit?.message
    ?? gates.actions?.profileInstall?.message
    ?? '目标端已进入写入或所有权翻转阶段，更早阶段的改动已锁定。'
  const partialWorkspaceOnly = gates.writeStarted === true
    && gates.dshApplied !== true
    && gates.fenced !== true
    && gates.targetActive !== true
  return h(
    'div',
    { className: 'alert alert-warn', role: 'status' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
    h(
      'div',
      { className: 'alert-body' },
      h('strong', null, '阶段锁已启用'),
      h('p', null, `${message} 只读查看、当前阶段动作与正式恢复入口不受影响。${partialWorkspaceOnly ? '当前只写入了目标工作区文件：如需重新同步源端变化，可在“写入目标工作区文件”卡片使用“归档写入记录并返回准备阶段”。' : ''}`),
    ),
  )
}

function canRewindWorkspaceOnly(data = state.data) {
  return data?.applyRuns?.workspaceFiles === true
    && data?.applyRuns?.activation !== true
    && data?.roleState?.state === 'standby'
    && data?.roleState?.owner === 'source'
    && data?.sourceRole?.state === 'active'
    && data?.sourceRole?.owner === 'source'
    && data?.sourceRole?.generation === data?.roleState?.generation
    && data?.startupGuard?.state === 'dsh_stopped'
}

function renderWorkspaceRecoveryBanner(data = state.data) {
  if (!canRewindWorkspaceOnly(data)) return null
  return h(
    'div',
    { className: 'alert alert-warn', role: 'status' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
    h(
      'div',
      { className: 'alert-body' },
      h('strong', null, '仅写了工作区文件：可安全返回准备阶段'),
      h('p', null, '源端文件或选择变化时，先归档这次工作区文件写入记录并返回准备阶段，再重新同步和写入。归档不会恢复已写入的目标工作区文件，也不会删除激活备份或覆盖前备份。'),
      h(
        'div',
        { className: 'manifest-actions' },
        h(
          'button',
          {
            className: 'btn btn-danger',
            type: 'button',
            onClick: rewindWorkspaceRecordFromUi,
            disabled: state.rewindingWorkspaceRecord,
            title: '仅在源端仍活动、目标端待命且同代次、目标 DSH 已停止且尚未写入目标 DSH 数据时可用；移动写入记录到 activation-resets 归档，解除阶段锁但不恢复目标文件。',
          },
          state.rewindingWorkspaceRecord ? '正在归档…' : '归档写入记录并返回准备阶段',
        ),
      ),
    ),
  )
}

function renderDshRuntimeBanner(data = state.data) {
  const guard = data?.startupGuard
  if (guard?.state !== 'dsh_running_unsafe') return null
  return h(
    'div',
    { className: 'alert alert-error', role: 'alert' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
    h(
      'div',
      { className: 'alert-body' },
      h('strong', null, '目标 DSH 正在运行，但切换安全条件未全部满足'),
      h('p', null, '请立即停止目标 DSH，确认源端已停止写入且所有权/写栅栏状态正确。本应用只检测并告警，不能阻止你从桌面启动 DSH，也不会终止 DSH 进程。'),
      ...(guard.blockers ?? []).map(item => h('p', null, item.message)),
    ),
  )
}

function renderFlowChain(currentIndex) {
  const currentStage = FLOW_STAGES[currentIndex] ?? FLOW_STAGES[0]
  const ownerNames = currentStage.owners.map(owner => owner === 'source' ? '源端' : '目标端')
  const ownerLabel = ownerNames.length >= 2 ? '双端' : (ownerNames[0] ?? '—')
  const lanes = FLOW_LANES.map(lane => {
    const stages = lane.stageNumbers
      .map(number => FLOW_STAGES.find(stage => stage.number === number))
      .filter(Boolean)
    const nodes = []
    stages.forEach((stage, index) => {
      const stageIndex = FLOW_STAGES.indexOf(stage)
      if (index > 0) nodes.push(h('span', { className: 'flow-arrow', 'aria-hidden': 'true' }, '›'))
      const tone = stageIndex < currentIndex ? 'is-done' : stageIndex === currentIndex ? 'is-current' : ''
      nodes.push(h(
        'button',
        {
          type: 'button',
          className: ['flow-step', tone].filter(Boolean).join(' '),
          title: `${stage.hint} 点击跳转到对应栏目。`,
          'aria-current': stageIndex === currentIndex ? 'step' : null,
          onClick: () => scrollToStage(stage.number),
        },
        h('span', { className: 'flow-step-number' }, stage.number),
        h('span', { className: 'flow-step-title' }, stage.title),
      ))
    })
    const hasCurrent = stages.some(stage => FLOW_STAGES.indexOf(stage) === currentIndex)
    const allDone = stages.every(stage => FLOW_STAGES.indexOf(stage) < currentIndex)
    const laneState = hasCurrent ? '当前阶段' : allDone ? '已完成' : '等待'
    return h(
      'div',
      { className: `flow-lane flow-lane-${lane.key}` },
      h('span', { className: 'flow-lane-label' }, lane.label),
      h('div', { className: 'flow-lane-steps' }, nodes),
      h('span', { className: ['flow-lane-state', hasCurrent ? 'is-active' : ''].filter(Boolean).join(' ') }, laneState),
    )
  })
  return h(
    'nav',
    { className: 'flow-chain flow-timeline', 'aria-label': '双端激活时序' },
    h(
      'div',
      { className: 'flow-chain-head' },
      h('span', { className: 'flow-chain-label' }, '双端时序'),
      h('span', { className: 'flow-chain-current', title: '顶部阶段按两端角色与目标端持久记录计算，表示当前流程所处步骤（如目标写入记录仍存在时会保持 06）；不因单次暂存同步回退。最近一次操作见各栏目结果与顶部进度。' }, `当前：${currentStage.number} ${currentStage.title}`),
      h('span', { className: 'flow-owner' }, ownerLabel),
      h('span', { className: 'flow-chain-hint' }, '阶段编号与下方栏目对应；阶段按两端角色与目标端持久记录计算，表示当前流程所处步骤，不因单次同步回退；最近操作见栏目结果与顶部进度。'),
    ),
    ...lanes,
  )
}

function renderFlowOverview() {
  return h(
    'div',
    { className: 'flow-overview' },
    ...FLOW_LANES.map(lane => {
      const stages = lane.stageNumbers
        .map(number => FLOW_STAGES.find(stage => stage.number === number))
        .filter(Boolean)
      return h(
        'div',
        { className: `flow-overview-lane flow-lane-${lane.key}` },
        h(
          'div',
          { className: 'flow-overview-lane-head' },
          h('span', { className: 'flow-lane-label' }, lane.label),
          h('span', { className: 'flow-overview-count' }, `${stages.length} 个阶段`),
        ),
        h(
          'div',
          { className: 'phase-grid' },
          ...stages.map(stage => phaseItem(stage.number, stage.title, stage.status, stage.tone, stage.hint)),
        ),
      )
    }),
  )
}

function renderRoadmapCard() {
  return card(
    {
      title: '流程总览（01–07 阶段）',
      className: 'flow-overview-card',
      badges: [badge('按阶段推进', 'brand')],
      note: '按 01–07 顺序推进：接收、暂存、路径映射、激活前准备与备份、目标写入与所有权翻转已接入；07 启动目标 DSH 与验证尚未接入，仍需在目标交互式桌面完成。顶部双端时序按源端职责与目标端职责分列；本页是目标端界面，源端负责扫描、推送暂存与发起激活。',
    },
    renderFlowOverview(),
  )
}

function renderError() {
  return h(
    'div',
    { className: 'alert alert-error', role: 'alert' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
    h(
      'div',
      { className: 'alert-body' },
      h('strong', null, '目标端状态读取失败'),
      h('p', null, state.error),
      h(
        'button',
        { className: 'btn', type: 'button', onClick: loadStatus, disabled: state.loading, title: '重新读取目标端状态；只读，不写目标数据。' },
        '重试',
      ),
    ),
  )
}

function renderLoading() {
  return h(
    'div',
    { className: 'card loading-card', role: 'status', 'aria-live': 'polite' },
    h('span', { className: 'spinner', 'aria-hidden': 'true' }),
    h('span', null, '正在读取目标端暂存状态…'),
  )
}

function renderFooter(data) {
  const refreshed = state.loadedAt ? ` · 最近读取 ${fmtTime(state.loadedAt.toISOString())}` : ''
  return h(
    'footer',
    { className: 'page-footer' },
    data
      ? `${data.app.name} v${data.app.version} · 目标端回环界面 · 激活写入需确认 · 每 ${REFRESH_INTERVAL_MS / 1000} 秒自动刷新${refreshed}`
      : 'DSH 独立暖备 · 目标端回环界面',
  )
}

function render() {
  const data = state.data
  const main = h('main', { className: 'content' })

  if (!data && state.loading) main.append(renderLoading())
  if (state.error) main.append(renderError())

  if (data) {
    main.append(renderStats(data))
    const grid = h('div', { className: 'grid two-col' })
    grid.append(renderStatusCard(data))
    grid.append(renderStorageCard(data))
    main.append(grid)
    main.append(renderStartupGuardCard(data))
    main.append(renderAutoSyncCard(data))
    main.append(renderStagingCard(data))
    main.append(renderProfileCard(data))
    main.append(renderPathMappingCard(data))
    main.append(renderSessionAlignmentCard(data))
    main.append(renderActivationBackupCard(data))
    main.append(renderWorkspaceApplyCard())
    main.append(renderDshDataApplyCard(data))
    main.append(renderBackupCleanupCard())
    main.append(renderRoadmapCard())
  }

  const lockBanner = renderTargetStageLockBanner()
  const recoveryBanner = renderWorkspaceRecoveryBanner(data)
  const runtimeBanner = renderDshRuntimeBanner(data)
  const shell = h(
    'div',
    { className: 'app-shell' },
    renderHeader(data),
    renderFlowChain(targetFlowCurrentIndex(data)),
    ...(lockBanner ? [lockBanner] : []),
    ...(recoveryBanner ? [recoveryBanner] : []),
    ...(runtimeBanner ? [runtimeBanner] : []),
    renderProgressPanel(),
    data ? renderGlance(data) : null,
    main,
    renderFooter(data),
    renderBackToTop(),
  )
  root.replaceChildren(shell)
  root.setAttribute('aria-busy', state.loading ? 'true' : 'false')
}

loadStatus()
loadBackups()
setInterval(() => {
  if (document.visibilityState === 'visible') loadStatus()
}, REFRESH_INTERVAL_MS)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') loadStatus()
})
setInterval(() => {
  if (document.visibilityState === 'visible') loadProgress()
}, 800)
loadProgress()
