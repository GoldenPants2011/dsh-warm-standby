const root = document.querySelector('#app')

const state = {
  loading: false,
  manifestLoading: false,
  data: null,
  error: null,
  manifest: null,
  manifestError: null,
  baseline: { exists: false },
  baselineLoading: false,
  baselineAction: null,
  baselineError: null,
  deltaLoading: false,
  delta: null,
  deltaError: null,
  staging: null,
  stagingLoading: false,
  stagingSyncing: false,
  stagingError: null,
  stagingSyncResult: null,
  profileSyncing: false,
  profileSyncError: null,
  profileSyncResult: null,
  workspacePlan: null,
  workspacePlanLoading: false,
  workspacePlanError: null,
  workspacePlanSelected: (() => {
    try {
      const raw = localStorage.getItem('dsh-warm-standby.workspaceOptionals')
      const parsed = raw ? JSON.parse(raw) : []
      return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : []
    } catch {
      return []
    }
  })(),
  workspaceSyncing: false,
  workspaceSyncError: null,
  workspaceSyncResult: null,
  storage: null,
  storageLoading: false,
  storageSaving: false,
  storageError: null,
  storageResult: null,
  storageDrafts: {},
  activationPreparing: false,
  activationPrepareError: null,
  activationPrepareResult: null,
  activationConfirmation: null,
  activationConfirmationValid: false,
  activationFencing: false,
  activationClaiming: false,
  activationFlipError: null,
  activationFlipResult: null,
  activationRun: null,
  activationRunLoading: false,
  activationExecuting: false,
  activationExecuteError: null,
  activationExecuteResult: null,
  activationWritingOnly: false,
  activationWriteOnlyError: null,
  activationWriteOnlyResult: null,
  activationReleasing: false,
  activationReleaseError: null,
  activationReleaseResult: null,
  activationCancelling: false,
  activationCancelError: null,
  activationCancelResult: null,
  preflight: null,
  preflightLoading: false,
  preflightError: null,
  operations: [],
  autoSync: null,
  autoSyncError: null,
  autoSyncDraft: null,
  autoSyncSaving: false,
  autoSyncActionError: null,
  autoSyncRunBusy: false,
  autoSyncRunError: null,
}

const collapsedCards = new Set()

const FLOW_STAGES = [
  {
    number: '01',
    title: '环境与热备目录',
    owners: ['source', 'target'],
    hint: '检测本机 DSH 数据目录、Profile 与热备目录配置。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '02',
    title: '源端清单、基线与增量',
    owners: ['source'],
    hint: '仅在本机源端执行：扫描会话/附件/工作区清单，校验 Zstd 帧与哈希；基线只保存在源端，不写目标端。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '03',
    title: '推送暂存到目标端',
    owners: ['source', 'target'],
    hint: '由本机源端发起：通过加密链路把会话、Profile 与工作区文件推送到目标暂存，由目标端接收并校验；不写目标活动 DSH 或工作区。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '04',
    title: '目标路径映射与内容对齐',
    owners: ['target'],
    hint: '由目标端配置目标路径映射与排除项；源端只读检查映射以及会话/workspace.json 重写准备情况。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '05',
    title: '激活前准备与备份',
    owners: ['source', 'target'],
    hint: '源端执行最终同步、只读预检并生成限时确认；目标端在本机 DSH 停止时单独创建激活前备份。本阶段不写目标活动数据、不翻转角色。',
    status: '已接入',
    tone: 'success',
  },
  {
    number: '06',
    title: '受控目标写入与所有权翻转',
    owners: ['source', 'target'],
    hint: '源端激活器编排：源端写栅栏，目标端写入工作区文件与目标 DSH 数据，随后声明所有权翻转（代次 +1）；不会自动启动目标 DSH。',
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

const SOURCE_LABELS = {
  builtin: '内置 bundle',
  local: '本地 link',
  git: 'Git 依赖',
  package: '包依赖',
}

const VERSION_SOURCE_LABELS = {
  env: '环境变量 DSH_VERSION',
  executable: '应用文件版本',
  package: '安装包 package.json',
}

const ROLE_STATE_LABELS = {
  active: '活动写者',
  fenced: '已隔离',
  standby: '待命',
  activating: '接管中',
}

function roleStateLabel(value) {
  return ROLE_STATE_LABELS[value] ?? value ?? '—'
}

function ownerLabel(value) {
  return { source: '源端', target: '目标端' }[value] ?? '—'
}

function scopeLabel(value) {
  return { source: '源端', target: '目标端', shared: '两端' }[value] ?? value ?? '两端'
}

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
  if (typeof value !== 'string') return '—'
  if (value.length <= 14) return value
  return `${value.slice(0, 8)}…${value.slice(-4)}`
}

function shortHash(value, head = 12, tail = 6) {
  if (typeof value !== 'string' || !value) return '—'
  if (value.length <= head + tail + 1) return value
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

function platformLabel(value) {
  return { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[value] ?? value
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
    if (/^(已|生成于|检测于|记录于|最近|激活准备确认|激活器已完成|工作区文件已|Profile 已|仅写入|保存成功|完成|成功)/.test(text)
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
      h('span', { className: 'muted small' }, '本机执行进度；源端发起的同步与目标写入会在两端分别显示。'),
    ),
    h('div', { className: 'operation-list' }, ...operations.map(renderOperationProgress)),
  )
}

async function loadProgress() {
  try {
    const response = await fetch('/api/progress', { cache: 'no-store' })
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
    '最近同步', '盘点范围', '默认纳入', '新增', '覆盖', '保持不变', '缺失对象',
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

function healthState(data) {
  if (!data) return { tone: 'neutral', text: '等待检测' }
  if (data.dsh.homeExists && data.dsh.profileExists) return { tone: 'success', text: '本机环境已检测' }
  return { tone: 'warn', text: '本机环境待检查' }
}

function isBusy() {
  return state.loading
    || state.manifestLoading
    || state.baselineLoading
    || state.deltaLoading
    || state.stagingSyncing
    || state.profileSyncing
    || state.workspacePlanLoading
    || state.workspaceSyncing
    || state.storageLoading
    || state.storageSaving
    || state.activationPreparing
    || state.activationFencing
    || state.activationClaiming
    || state.activationExecuting
    || state.activationWritingOnly
    || state.activationReleasing
    || state.activationCancelling
    || state.preflightLoading
}

function stageFlowGates() {
  return state.autoSync?.targetFlowGates ?? state.staging?.flow?.gates ?? null
}

function stageActionLock(action) {
  return stageFlowGates()?.actions?.[action] ?? null
}

function isStageActionLocked(action) {
  return stageActionLock(action)?.locked === true
}

function stageActionLockTitle(action, fallback) {
  const lock = stageActionLock(action)
  return lock?.locked ? (lock.message ?? fallback) : fallback
}

function renderStageLockBanner() {
  const gates = stageFlowGates()
  if (gates?.stage06Started !== true) return null
  const message = gates.actions?.mappingEdit?.message
    ?? gates.actions?.stagingSync?.message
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
      h('p', null, `${message} 只读查看、当前阶段动作与正式恢复入口不受影响。${partialWorkspaceOnly ? '当前只写入了目标工作区文件、尚未写入 DSH 数据：如需重新同步源端变化，请先在目标端“写入目标工作区文件”卡片执行“归档写入记录并返回准备阶段”。' : ''}`),
    ),
  )
}

async function loadEnvironment() {
  if (isBusy()) return
  state.loading = true
  state.error = null
  state.manifest = null
  state.manifestError = null
  state.delta = null
  state.deltaError = null
  state.stagingSyncResult = null
  render()

  try {
    const response = await fetch('/api/environment', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.error === 'internal_error'
        ? '环境检测接口发生内部错误。'
        : `环境检测失败（HTTP ${response.status}）。`)
    }
    state.data = payload
  } catch (error) {
    const isAbort = error?.name === 'AbortError'
    state.error = isAbort ? '环境检测超时，请重新检测。' : (error?.message ?? String(error))
  } finally {
    state.loading = false
    render()
  }
}

async function loadManifest() {
  if (isBusy() || !state.data) return
  state.manifestLoading = true
  state.manifest = null
  state.manifestError = null
  render()

  try {
    const response = await fetch('/api/manifest', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.error === 'internal_error'
        ? '清单生成接口发生内部错误。'
        : `清单生成失败（HTTP ${response.status}）。`)
    }
    state.manifest = payload
  } catch (error) {
    state.manifestError = error?.message ?? String(error)
  } finally {
    state.manifestLoading = false
    render()
  }
}

async function loadBaselineStatus() {
  state.baselineError = null
  try {
    const response = await fetch('/api/baseline', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `基线状态读取失败（HTTP ${response.status}）。`)
    }
    state.baseline = payload?.baseline ?? { exists: false }
    state.baselineError = null
  } catch (error) {
    state.baselineError = error?.message ?? String(error)
  }
  render()
}

async function recordBaseline() {
  if (isBusy() || !state.manifest?.ready) return
  state.baselineLoading = true
  state.baselineAction = 'save'
  state.baselineError = null
  render()
  try {
    const response = await fetch('/api/baseline', { method: 'POST', cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `基线记录失败（HTTP ${response.status}）。`)
    }
    state.baseline = payload?.baseline ?? { exists: false }
    if (payload?.manifest) {
      state.manifest = payload.manifest
      state.manifestError = null
    }
    state.delta = null
    state.deltaError = null
  } catch (error) {
    state.baselineError = error?.message ?? String(error)
  } finally {
    state.baselineLoading = false
    state.baselineAction = null
    render()
  }
}

async function clearBaseline() {
  if (isBusy() || !state.baseline?.exists) return
  state.baselineLoading = true
  state.baselineAction = 'clear'
  state.baselineError = null
  render()
  try {
    const response = await fetch('/api/baseline', { method: 'DELETE', cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `基线清除失败（HTTP ${response.status}）。`)
    }
    state.baseline = payload?.baseline ?? { exists: false }
    state.delta = null
    state.deltaError = null
  } catch (error) {
    state.baselineError = error?.message ?? String(error)
  } finally {
    state.baselineLoading = false
    state.baselineAction = null
    render()
  }
}

async function detectDelta() {
  if (isBusy() || !state.baseline?.exists) return
  state.deltaLoading = true
  state.delta = null
  state.deltaError = null
  render()
  try {
    const response = await fetch('/api/delta', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `增量检测失败（HTTP ${response.status}）。`)
    }
    state.baseline = payload?.baseline ?? state.baseline
    if (payload?.current) {
      state.manifest = payload.current
      state.manifestError = null
    }
    state.delta = payload?.diff ?? null
  } catch (error) {
    state.deltaError = error?.message ?? String(error)
  } finally {
    state.deltaLoading = false
    render()
  }
}

function autoSyncStateInfo(autoSync) {
  if (!autoSync) return { label: '读取状态', tone: 'neutral' }
  if (autoSync.state === 'disabled') return { label: '已关闭', tone: 'neutral' }
  if (autoSync.state === 'paused') return { label: '已暂停', tone: 'warn' }
  if (autoSync.state === 'waiting') return { label: autoSync.reason === 'quiet_window' ? '等待安静' : '等待中', tone: 'neutral' }
  if (autoSync.state === 'syncing') return { label: '正在同步', tone: 'brand' }
  if (autoSync.state === 'synced') return { label: '已同步', tone: 'success' }
  if (autoSync.state === 'error') return { label: '失败', tone: 'error' }
  return { label: autoSync.state ?? '未知', tone: 'neutral' }
}

function autoSyncDuration(ms) {
  if (!Number.isFinite(ms)) return '—'
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} 秒`
  return `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`
}

function autoSyncResultText(result) {
  if (!result) return '—'
  const parts = Array.isArray(result.parts) ? result.parts : []
  const bits = []
  if (parts.includes('staging')) bits.push('会话/附件/workspace.json 暂存')
  if (parts.includes('workspaceFiles')) bits.push('工作区文件暂存')
  if (parts.length === 0) bits.push('没有需要推送的变化')
  const summary = result.summary ?? null
  const counts = []
  if (summary?.sessions != null) counts.push(`会话 ${summary.sessions}`)
  if (summary?.workspaceFiles?.files != null) counts.push(`工作区文件 ${summary.workspaceFiles.files}`)
  if (summary?.delta) {
    counts.push(`相对基线：新增会话 ${summary.delta.sessions?.added ?? 0}、追加 ${summary.delta.sessions?.appended ?? 0}、新增附件对象 ${summary.delta.attachments?.addedObjects ?? 0}、工作区文件变更 ${summary.delta.workspaceChanged === true ? '有' : '无'}`)
  }
  return `${result.reason === 'manual' ? '手动触发' : '自动运行'} · ${bits.join(' + ')}${counts.length ? `（${counts.join('，')}）` : ''}`
}

function autoSyncAlert(className, icon, title, text) {
  return h(
    'div',
    { className, role: className.includes('error') ? 'alert' : 'status' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, icon),
    h('div', { className: 'alert-body' }, h('strong', null, title), h('p', null, text)),
  )
}

function autoSyncStatusNodes() {
  const autoSync = state.autoSync
  const info = autoSyncStateInfo(autoSync)
  const nodes = []
  const badges = h(
    'div',
    { className: 'tag-row manifest-meta' },
    badge(info.label, info.tone),
    ...(autoSync?.configured === false ? [badge('未配置目标端', 'warn')] : []),
    ...(autoSync
      ? [
          tag(`源端开关：${autoSync.enabled ? '开启' : '关闭'}`, autoSync.enabled ? 'success' : 'neutral'),
          tag(
            `目标端开关：${autoSync.targetAutoSyncEnabled === true ? '开启' : autoSync.targetAutoSyncEnabled === false ? '关闭' : '未知'}`,
            autoSync.targetAutoSyncEnabled === true ? 'success' : 'warn',
          ),
        ]
      : []),
  )
  nodes.push(badges)
  if (state.autoSyncError) {
    nodes.push(autoSyncAlert('alert alert-warn', '!', '自动同步状态读取失败', state.autoSyncError))
  }
  if (state.autoSyncActionError) {
    nodes.push(autoSyncAlert('alert alert-error', '!', '自动同步操作失败', state.autoSyncActionError))
  }
  if (autoSync) {
    const tone = autoSync.state === 'error'
      ? 'alert alert-error'
      : autoSync.state === 'synced'
        ? 'alert alert-success'
        : 'alert alert-warn'
    const icon = autoSync.state === 'error' ? '!' : autoSync.state === 'synced' ? '✓' : 'i'
    if (autoSync.message) nodes.push(autoSyncAlert(tone, icon, info.label, autoSync.message))
    const activity = autoSync.activity
    const result = autoSync.lastResult
    const guard = autoSync.targetGuard
    nodes.push(h(
      'div',
      { className: 'kv-list' },
      kv('当前结论', autoSync.message ?? '—'),
      kv('最近变化', fmtTime(autoSync.lastChangeAt)),
      kv('已安静', `${autoSyncDuration(autoSync.quietForMs)} / 窗口 ${autoSyncDuration(autoSync.quietMs)}`),
      kv('上次尝试', fmtTime(autoSync.lastAttemptAt)),
      kv('最近同步', fmtTime(autoSync.lastSyncAt)),
      kv('上次结果', autoSyncResultText(result)),
      kv(
        '目标端 DSH 闸门',
        guard
          ? guard.state === 'dsh_running_ready'
            ? '目标端 DSH 正在运行，源端排空与同步完成双重确认通过'
            : guard.state === 'dsh_running_unsafe'
              ? '目标端 DSH 正在运行，但源端排空/同步完成确认未通过'
              : guard.state === 'dsh_stopped'
                ? '目标端 DSH 已停止（等待启动）'
                : guard.state === 'unknown'
                  ? '目标端 DSH 进程状态未知'
                  : '等待检测'
          : '尚未取得目标端状态',
      ),
      kv(
        'DSH 活动',
        activity
          ? (activity.busy
              ? `工作中：进行中的回合 ${activity.activeTurns ?? 0} 个、未结束的后台任务 ${activity.runningJobs ?? 0} 个`
              : `空闲（已检查 ${activity.sessionsWithLogs ?? 0} 个会话日志）`)
          : '等待首次检测',
      ),
      kv(
        '最近活动',
        activity
          ? `DSH ${activity.dshFiles} 个文件 · 工作区 ${activity.workspaces} 个工作区 / ${activity.workspaceFiles} 个文件${activity.ok ? '' : '（盘点存在问题）'}`
          : '等待首次检测',
      ),
      ...(autoSync.lastError ? [kv('最近错误', autoSync.lastError.message)] : []),
      ...(autoSync.heartbeat?.lastError ? [kv('状态心跳', `发送失败：${autoSync.heartbeat.lastError.message}`)] : []),
      ...(guard?.state === 'dsh_running_unsafe'
        ? [kv('目标端告警', (guard.blockers ?? []).map(item => item.message).join('；') || '安全确认未通过')]
        : []),
    ))
  }
  return nodes
}

function updateAutoSyncPanel() {
  const host = document.querySelector('#auto-sync-status')
  if (!host) return
  host.replaceChildren(...autoSyncStatusNodes())
}

async function loadAutoSync() {
  try {
    const response = await fetch('/api/auto-sync', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `读取自动同步状态失败（HTTP ${response.status}）。`)
    }
    const previousGates = JSON.stringify(state.autoSync?.targetFlowGates ?? null)
    state.autoSync = payload
    state.autoSyncError = null
    if (!state.autoSyncDraft) {
      state.autoSyncDraft = {
        pollSeconds: String((payload.pollMs ?? 3000) / 1000),
        quietSeconds: String((payload.quietMs ?? 10000) / 1000),
      }
    }
    if (previousGates !== JSON.stringify(payload?.targetFlowGates ?? null)) {
      void loadStagingStatus()
    }
  } catch (error) {
    state.autoSyncError = error?.message ?? String(error)
  }
  updateAutoSyncPanel()
}

function readAutoSyncDraft() {
  const draft = state.autoSyncDraft ?? {}
  const pollMs = Math.round(Number(draft.pollSeconds) * 1000)
  const quietMs = Math.round(Number(draft.quietSeconds) * 1000)
  if (!Number.isFinite(pollMs) || pollMs < 500 || pollMs > 60000) {
    throw new Error('检测间隔必须在 0.5 到 60 秒之间。')
  }
  if (!Number.isFinite(quietMs) || quietMs < 1000 || quietMs > 600000) {
    throw new Error('安静窗口必须在 1 到 600 秒之间。')
  }
  return { pollMs, quietMs }
}

async function toggleAutoSync() {
  if (state.autoSyncSaving || !state.autoSync) return
  state.autoSyncSaving = true
  state.autoSyncActionError = null
  render()
  try {
    const response = await fetch('/api/auto-sync', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: !state.autoSync.enabled }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `更新自动同步开关失败（HTTP ${response.status}）。`)
    }
    state.autoSync = payload
  } catch (error) {
    state.autoSyncActionError = error?.message ?? String(error)
  } finally {
    state.autoSyncSaving = false
  }
  await loadAutoSync()
  render()
}

async function saveAutoSyncSettings() {
  if (state.autoSyncSaving) return
  let settings
  try {
    settings = readAutoSyncDraft()
  } catch (error) {
    state.autoSyncActionError = error?.message ?? String(error)
    updateAutoSyncPanel()
    return
  }
  state.autoSyncSaving = true
  state.autoSyncActionError = null
  render()
  try {
    const response = await fetch('/api/auto-sync', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(settings),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `保存自动同步设置失败（HTTP ${response.status}）。`)
    }
    state.autoSync = payload
    state.autoSyncDraft = {
      pollSeconds: String((payload.pollMs ?? settings.pollMs) / 1000),
      quietSeconds: String((payload.quietMs ?? settings.quietMs) / 1000),
    }
  } catch (error) {
    state.autoSyncActionError = error?.message ?? String(error)
  } finally {
    state.autoSyncSaving = false
  }
  await loadAutoSync()
  render()
}

async function runAutoSyncNow() {
  if (state.autoSyncRunBusy) return
  state.autoSyncRunBusy = true
  state.autoSyncRunError = null
  state.autoSyncActionError = null
  render()
  try {
    const response = await fetch('/api/auto-sync/run', {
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
      throw new Error(payload?.message ?? `立即同步失败（HTTP ${response.status}）。`)
    }
    state.autoSync = payload
  } catch (error) {
    state.autoSyncRunError = error?.message ?? String(error)
    state.autoSyncActionError = state.autoSyncRunError
  } finally {
    state.autoSyncRunBusy = false
  }
  await loadAutoSync()
  render()
}

function renderAutoSyncCard() {
  const autoSync = state.autoSync
  const autoLock = stageActionLock('autoSync')
  const autoLocked = autoLock?.locked === true
  const badges = []
  if (autoSync?.enabled) badges.push(badge('源端开启', 'success'))
  else if (autoSync) badges.push(badge('源端关闭', 'neutral'))
  else badges.push(badge('读取状态', 'neutral'))
  const draft = state.autoSyncDraft ?? { pollSeconds: '3', quietSeconds: '10' }
  const numberInput = (key, label, min, max) => {
    const input = h('input', {
      className: 'mapping-input',
      type: 'number',
      min: String(min),
      max: String(max),
      step: '1',
      'aria-label': label,
    })
    input.value = String(draft[key] ?? '')
    input.addEventListener('input', event => {
      state.autoSyncDraft = { ...(state.autoSyncDraft ?? {}), [key]: event.target.value }
    })
    return input
  }
  const controls = h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: toggleAutoSync,
        disabled: state.autoSyncSaving || !autoSync || (autoLocked && autoSync?.enabled !== true),
        title: autoLocked && autoSync?.enabled !== true
          ? autoLock.message
          : '切换源端自动同步开关。只有源端与目标端都开启、且源端为活动写者时才会自动推送；只影响自动同步，不影响手动同步与激活流程。',
      },
      state.autoSyncSaving ? '保存中…' : (autoSync?.enabled ? '关闭源端自动同步' : '开启源端自动同步'),
    ),
    h(
      'button',
      {
        className: 'btn',
        type: 'button',
        onClick: runAutoSyncNow,
        disabled: state.autoSyncRunBusy || !autoSync || autoLocked,
        title: autoLocked
          ? autoLock.message
          : '忽略安静窗口立即执行一次自动同步：生成清单、与基线比较并推送会话/附件/workspace.json 与工作区文件的增量到目标暂存；不写目标活动数据。',
      },
      state.autoSyncRunBusy ? '正在同步…' : '立即同步一次',
    ),
  )
  const settings = h(
    'div',
    { className: 'manifest-actions' },
    h('label', { className: 'muted small' }, '检测间隔（秒）'),
    numberInput('pollSeconds', '自动同步检测间隔（秒）', 0.5, 60),
    h('label', { className: 'muted small' }, '安静窗口（秒）'),
    numberInput('quietSeconds', '自动同步安静窗口（秒）', 1, 600),
    h(
      'button',
      {
        className: 'btn',
        type: 'button',
        onClick: saveAutoSyncSettings,
        disabled: state.autoSyncSaving || !autoSync,
        title: '保存检测间隔与安静窗口。检测间隔范围 0.5–60 秒，安静窗口范围 1–600 秒；保存后立即生效。',
      },
      state.autoSyncSaving ? '保存中…' : '保存自动同步设置',
    ),
  )
  return card(
    {
      stage: '03',
      title: '自动同步（空闲时增量推送）',
      badges,
      note: '默认关闭。只有源端与目标端都开启、且源端为活动写者时才会自动检测。约每 3 秒只读检查 DSH 会话/附件/工作区注册与工作区文件的元数据，并增量读取 DSH 会话日志中的 turn/start、turn/end 与 job/registered、job/settled 事件：只要还有进行中的回合（思考/工具执行/编辑）或未结束的后台任务，就不会开始或继续安静计时。回合结束、后台任务清理且数据连续安静达到安静窗口、没有其他同步或激活操作时，才自动生成清单、与本地基线比较，并把会话/附件/workspace.json 与工作区文件增量推送到目标暂存。不写目标活动数据、不自动启动 DSH，也不同步 Profile 插件。',
    },
    h('div', { id: 'auto-sync-status' }, ...autoSyncStatusNodes()),
    controls,
    settings,
    h(
      'p',
      { className: 'card-footnote' },
      '安静判定已覆盖 DSH 自己的活动回合与已登记作业：即使思考或长命令执行期间暂不写盘也会保持等待，直到 turn/end 且后台任务 settle。DSH 会话日志不记录的独立外部进程或手工脚本写入仍只能通过文件变化与安静窗口判断。源端为活动写者且两端开关都开启后，自动同步才会推送；这不是激活流程，不包含停源或所有权翻转。',
    ),
  )
}

function roleStateSignature(roleState) {
  if (!roleState) return 'null'
  const local = roleState.local ?? null
  const target = roleState.target ?? null
  return [
    local?.state ?? null,
    local?.owner ?? null,
    local?.generation ?? null,
    target?.state ?? null,
    target?.owner ?? null,
    target?.generation ?? null,
    roleState.check?.ok ?? null,
  ].join('|')
}

async function loadStagingStatus() {
  if (state.stagingLoading || state.stagingSyncing) return
  state.stagingLoading = true
  state.stagingError = null
  render()
  try {
    const response = await fetch('/api/staging/status', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `目标状态读取失败（HTTP ${response.status}）。`)
    }
    state.staging = payload
    if (state.preflight && roleStateSignature(state.preflight.roleState) !== roleStateSignature(payload?.roleState)) {
      state.preflight = null
      state.preflightError = null
    }
    if (payload?.configured && payload?.online === false) {
      state.stagingError = payload.error?.message ?? '目标接收端不可达。'
    }
  } catch (error) {
    state.stagingError = error?.message ?? String(error)
  } finally {
    state.stagingLoading = false
    render()
  }
}

async function syncStaging() {
  if (isBusy() || state.stagingLoading) return
  state.stagingSyncing = true
  state.stagingError = null
  state.stagingSyncResult = null
  render()
  try {
    const response = await fetch('/api/staging/sync', { method: 'POST', cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `目标暂存同步失败（HTTP ${response.status}）。`)
    }
    state.stagingSyncResult = payload?.result ?? null
    const next = { ...(state.staging ?? {}), configured: true, online: true }
    delete next.error
    if (payload?.result?.target) next.target = payload.result.target
    state.staging = next
  } catch (error) {
    state.stagingError = error?.message ?? String(error)
  } finally {
    state.stagingSyncing = false
    render()
  }
}

async function syncProfile() {
  if (isBusy() || state.stagingLoading) return
  state.profileSyncing = true
  state.profileSyncError = null
  state.profileSyncResult = null
  render()
  try {
    const response = await fetch('/api/profile/sync', { method: 'POST', cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `Profile 同步失败（HTTP ${response.status}）。`)
    }
    state.profileSyncResult = payload?.result ?? null
  } catch (error) {
    state.profileSyncError = error?.message ?? String(error)
  } finally {
    state.profileSyncing = false
    render()
  }
}

async function loadActivationConfirmation() {
  try {
    const response = await fetch('/api/activation/confirmation', { cache: 'no-store' })
    if (!response.ok) return
    const payload = await response.json()
    state.activationConfirmation = payload?.confirmation ?? null
    state.activationConfirmationValid = payload?.valid === true
  } catch {}
}

async function prepareActivation() {
  if (isBusy()) return
  state.activationPreparing = true
  state.activationPrepareError = null
  state.activationPrepareResult = null
  render()
  try {
    const response = await fetch('/api/activation/prepare', {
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
      const blockers = (payload?.blockers ?? []).map(item => item.message ?? item.code).join('；')
      throw new Error(`${payload?.message ?? `激活准备失败（HTTP ${response.status}）。`}${blockers ? `：${blockers}` : ''}`)
    }
    state.activationPrepareResult = payload?.confirmation ?? null
    state.activationConfirmation = payload?.confirmation ?? null
    state.activationConfirmationValid = true
  } catch (error) {
    state.activationPrepareError = error?.message ?? String(error)
  } finally {
    state.activationPreparing = false
    render()
  }
  await loadActivationConfirmation()
  render()
}

async function fenceActivation() {
  if (isBusy()) return
  if (!window.confirm('进入写栅栏只修改本机源端角色为 fenced/owner=source，不会向目标端写入文件或暂存，也不会翻转所有权。之后源端应用会拒绝同步/预检写入操作；目标端写入与所有权翻转需要继续使用后续单步或完整激活器。请确认源端已无正在写入的 Agent/后台任务。继续？')) return
  state.activationFencing = true
  state.activationFlipError = null
  state.activationFlipResult = null
  render()
  try {
    const response = await fetch('/api/activation/fence', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) throw new Error(payload?.message ?? `进入写栅栏失败（HTTP ${response.status}）。`)
    state.activationFlipResult = `源端已进入写栅栏（${payload?.roleState?.state}，代次 ${payload?.roleState?.generation}）`
  } catch (error) {
    state.activationFlipError = error?.message ?? String(error)
  } finally {
    state.activationFencing = false
    render()
  }
  await loadStagingStatus()
}

async function claimActivation() {
  if (isBusy()) return
  if (!window.confirm('将请求目标端声明 active（代次 +1）并把源端标记为 fenced/owner=target；目标端必须在已停止 DSH 且已完成工作区文件与 DSH 数据应用后才能接管。继续？')) return
  state.activationClaiming = true
  state.activationFlipError = null
  state.activationFlipResult = null
  render()
  try {
    const response = await fetch('/api/activation/claim', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) throw new Error(payload?.message ?? `所有权翻转失败（HTTP ${response.status}）。`)
    state.activationFlipResult = `所有权翻转完成：源端 ${payload?.roleState?.state}/owner=${payload?.roleState?.owner}/代次 ${payload?.roleState?.generation}`
  } catch (error) {
    state.activationFlipError = error?.message ?? String(error)
  } finally {
    state.activationClaiming = false
    render()
  }
  await loadStagingStatus()
}

async function loadActivationRun() {
  try {
    const response = await fetch('/api/activation/run', { cache: 'no-store' })
    if (!response.ok) return
    const payload = await response.json().catch(() => null)
    state.activationRun = payload?.run ?? null
  } catch {}
}

async function cancelFence() {
  if (isBusy()) return
  if (!window.confirm('取消写栅栏将把本机源端恢复为 active/owner=source（代次不变、activationId 清空），并使当前激活确认失效。\n\n仅当目标端仍为同代次待命、目标 DSH 已停止，且目标端没有工作区文件或目标 DSH 数据写入记录时可用；不会修改目标端数据或所有权。\n\n继续？')) return
  state.activationCancelling = true
  state.activationCancelError = null
  state.activationCancelResult = null
  render()
  try {
    const response = await fetch('/api/activation/cancel-fence', {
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
    if (!response.ok) throw new Error(payload?.message ?? `取消写栅栏失败（HTTP ${response.status}）。`)
    state.activationCancelResult = payload
  } catch (error) {
    state.activationCancelError = error?.message ?? String(error)
  } finally {
    state.activationCancelling = false
    render()
  }
  await loadStagingStatus()
  await loadActivationConfirmation()
  await loadActivationRun()
  render()
}

async function releaseFailedFence() {
  if (isBusy()) return
  if (!window.confirm('仅当最近一次激活在写入任何目标文件之前失败、且目标端仍为同一代次的待命角色时，才允许解除源端写栅栏。\n\n解除后源端恢复为 active/owner=source，代次不变；不会修改目标端数据或所有权。请确认两端 DSH 与所有写入任务都已停止。继续？')) return
  state.activationReleasing = true
  state.activationReleaseError = null
  state.activationReleaseResult = null
  render()
  try {
    const response = await fetch('/api/activation/release-fence', {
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
      throw new Error(payload?.message ?? `解除源端写栅栏失败（HTTP ${response.status}）。`)
    }
    state.activationReleaseResult = payload
  } catch (error) {
    state.activationReleaseError = error?.message ?? String(error)
  } finally {
    state.activationReleasing = false
    render()
  }
  await loadStagingStatus()
  await loadActivationConfirmation()
  await loadActivationRun()
  render()
}

async function executeActivation() {
  if (isBusy()) return
  if (!window.confirm('激活器将按顺序执行：确认源端 DSH 已停止 → 源端写栅栏 → 目标端写入工作区文件（覆盖前备份）→ 目标端写入目标 DSH 数据（旧数据保留）→ 所有权翻转（目标端 active）。\n\n请确认源端 DSH 与所有写入任务已停止、目标 DSH 保持停止、激活确认有效。此操作会改变目标活动数据和两端角色，不会自动启动目标 DSH。继续？')) return
  state.activationExecuting = true
  state.activationExecuteError = null
  state.activationExecuteResult = null
  state.activationWriteOnlyError = null
  state.activationWriteOnlyResult = null
  render()
  try {
    const response = await fetch('/api/activation/execute', {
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
    if (payload?.run) state.activationRun = payload.run
    if (!response.ok) {
      const stepText = payload?.step ? `（步骤 ${payload.step}）` : ''
      throw new Error(`${payload?.message ?? `激活器执行失败（HTTP ${response.status}）。`}${stepText}`)
    }
    state.activationExecuteResult = payload?.run ?? null
  } catch (error) {
    state.activationExecuteError = error?.message ?? String(error)
  } finally {
    state.activationExecuting = false
    render()
  }
  await loadStagingStatus()
  await loadActivationConfirmation()
  await loadActivationRun()
  render()
}

async function writeOnlyActivation() {
  if (isBusy()) return
  if (!window.confirm('仅写入目标数据（不翻转所有权）将按顺序执行：校验激活确认与目标端待命 → 确认源端 DSH 已停止 → 源端写栅栏 → 目标端写入工作区文件（覆盖前备份）→ 目标端写入目标 DSH 数据（旧数据保留），然后停止。\n\n目标端会保持待命，源端会保持 fenced/owner=source；不会翻转所有权，不会启动目标 DSH，也不会自动停源。完成后需要再点击“单步：完成所有权翻转”。\n\n请确认源端 DSH 与所有写入任务已停止、目标 DSH 保持停止、激活确认有效。继续？')) return
  state.activationWritingOnly = true
  state.activationWriteOnlyError = null
  state.activationWriteOnlyResult = null
  state.activationExecuteError = null
  state.activationExecuteResult = null
  render()
  try {
    const response = await fetch('/api/activation/execute', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, writeOnly: true }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (payload?.run) state.activationRun = payload.run
    if (!response.ok) {
      const stepText = payload?.step ? `（步骤 ${payload.step}）` : ''
      throw new Error(`${payload?.message ?? `仅写入目标数据失败（HTTP ${response.status}）。`}${stepText}`)
    }
    state.activationWriteOnlyResult = payload?.run ?? null
  } catch (error) {
    state.activationWriteOnlyError = error?.message ?? String(error)
  } finally {
    state.activationWritingOnly = false
    render()
  }
  await loadStagingStatus()
  await loadActivationConfirmation()
  await loadActivationRun()
  render()
}

async function scanWorkspacePlan() {
  if (isBusy() && !state.workspacePlanLoading) return
  if (state.workspacePlanLoading) return
  state.workspacePlanLoading = true
  state.workspacePlanError = null
  render()
  try {
    const excludedWorkspaceIds = (state.preflight?.target?.pathMapping?.workspaces ?? [])
      .filter(item => item.mode === 'excluded')
      .map(item => item.workspaceId)
    const response = await fetch('/api/workspace-files/plan', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selectedOptionals: state.workspacePlanSelected, excludedWorkspaceIds }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `工作区文件盘点失败（HTTP ${response.status}）。`)
    }
    state.workspacePlan = payload?.plan ?? null
  } catch (error) {
    state.workspacePlanError = error?.message ?? String(error)
  } finally {
    state.workspacePlanLoading = false
    render()
  }
}

function toggleWorkspaceOptional(key, checked) {
  const next = new Set(state.workspacePlanSelected)
  if (checked) next.add(key)
  else next.delete(key)
  state.workspacePlanSelected = [...next]
  try {
    localStorage.setItem('dsh-warm-standby.workspaceOptionals', JSON.stringify(state.workspacePlanSelected))
  } catch {}
  scanWorkspacePlan()
}

async function syncWorkspaceFiles() {
  if (isBusy()) return
  state.workspaceSyncing = true
  state.workspaceSyncError = null
  state.workspaceSyncResult = null
  render()
  try {
    const excludedWorkspaceIds = (state.preflight?.target?.pathMapping?.workspaces ?? [])
      .filter(item => item.mode === 'excluded')
      .map(item => item.workspaceId)
    const response = await fetch('/api/workspace-files/sync', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        selectedOptionals: state.workspacePlanSelected,
        excludedWorkspaceIds,
      }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `工作区文件同步失败（HTTP ${response.status}）。`)
    }
    state.workspaceSyncResult = payload?.result ?? null
  } catch (error) {
    state.workspaceSyncError = error?.message ?? String(error)
  } finally {
    state.workspaceSyncing = false
    render()
  }
}

async function loadStorage() {
  if (state.storageLoading || state.storageSaving) return
  state.storageLoading = true
  state.storageError = null
  render()
  try {
    const response = await fetch('/api/storage', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) throw new Error(payload?.message ?? `读取热备目录失败（HTTP ${response.status}）。`)
    state.storage = payload
    state.storageDrafts = {}
  } catch (error) {
    state.storageError = error?.message ?? String(error)
  } finally {
    state.storageLoading = false
    render()
  }
}

async function saveSourceStoragePaths() {
  if (state.storageSaving || !state.storage) return
  const changed = {}
  for (const entry of state.storage.entries ?? []) {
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
    const response = await fetch('/api/storage', {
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
    if (!response.ok) throw new Error(payload?.message ?? `保存热备目录失败（HTTP ${response.status}）。`)
    state.storage = payload
    state.storageDrafts = {}
    state.storageResult = '热备目录配置已保存；重启源端应用后生效。请在进入热备流程前完成配置。'
  } catch (error) {
    state.storageError = error?.message ?? String(error)
  } finally {
    state.storageSaving = false
    render()
  }
}

async function loadPreflight() {
  if (state.preflightLoading || state.stagingLoading || state.stagingSyncing) return
  state.preflightLoading = true
  state.preflightError = null
  render()
  try {
    const response = await fetch('/api/activation/preflight', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `激活预检失败（HTTP ${response.status}）。`)
    }
    state.preflight = payload
    if (payload?.roleState) {
      state.staging = { ...(state.staging ?? {}), roleState: payload.roleState }
    }
  } catch (error) {
    state.preflightError = error?.message ?? String(error)
  } finally {
    state.preflightLoading = false
    render()
  }
}

function renderHeader(data) {
  const app = data?.app
  const health = state.loading && data
    ? { tone: 'neutral', text: '正在重新检测' }
    : state.manifestLoading && data
      ? { tone: 'neutral', text: '正在生成清单' }
      : state.deltaLoading && data
        ? { tone: 'neutral', text: '正在检测增量' }
        : state.baselineLoading && data
          ? { tone: 'neutral', text: '正在处理基线' }
          : state.stagingSyncing && data
            ? { tone: 'neutral', text: '正在同步目标暂存' }
            : healthState(data)

  return h(
    'header',
    { className: 'page-header' },
    h(
      'div',
      { className: 'title-block' },
      h(
        'div',
        { className: 'title-row' },
        h('h1', { className: 'page-title' }, app?.name ?? 'DSH 独立暖备'),
        badge('独立应用', 'brand'),
    badge(app?.phaseLabel ?? '预览版', 'neutral'),
        app?.version ? badge(`v${app.version}`, 'neutral') : null,
      ),
      h(
        'p',
        { className: 'page-subtitle' },
        '本页是源端（本机）界面：清单扫描、推送暂存、激活前只读预检与激活编排都在本机点击；目标工作区文件与目标 DSH 数据由目标端执行写入。应用不会启动目标 DSH。',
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
          title: '重新读取本机 DSH 数据目录、Profile 与工作区元数据；只读，不写 DSH 数据，也不改变角色。',
          disabled: isBusy(),
          onClick: loadEnvironment,
        },
        state.loading ? '检测中…' : '重新检测',
      ),
    ),
  )
}

function renderRoleIndicator() {
  const staging = state.staging
  const roleState = staging?.roleState ?? null
  const local = roleState?.local ?? null
  const target = roleState?.target ?? null
  const check = roleState?.check ?? null
  const startup = staging?.startupCheck ?? null
  const items = [
    h('span', { className: 'role-indicator-title' }, '角色'),
  ]
  if (local) {
    const localName = local.localRole === 'target' ? '目标端' : '源端'
    const tone = local.state === 'active' ? 'brand' : local.state === 'fenced' ? 'warn' : 'success'
    items.push(badge(`本机：${localName} · ${roleStateLabel(local.state)}`, tone))
    items.push(h(
      'span',
      { className: 'role-indicator-detail' },
      `写者：${ownerLabel(local.owner)} · 代次 ${local.generation ?? '—'}`,
    ))
  } else {
    items.push(badge(
      state.stagingLoading ? '角色读取中…' : '角色状态未知',
      state.stagingError ? 'error' : 'neutral',
    ))
  }
  if (target) {
    items.push(badge(
      `对端：${target.localRole === 'source' ? '源端' : '目标端'} · ${roleStateLabel(target.state)}`,
      target.state === 'standby' ? 'success' : 'warn',
    ))
  }
  if (staging?.online === true && check) {
    items.push(badge(check.ok ? '双端一致' : '双端冲突', check.ok ? 'success' : 'error'))
  } else if (staging?.configured) {
    items.push(badge('对端离线 · 无法核对', 'warn'))
  } else if (staging && staging.configured === false) {
    items.push(badge('未配置对端', 'neutral'))
  }
  if (startup) {
    const text = startup.blocked
      ? '启动核对：阻断'
      : startup.online === true
        ? (startup.ok === false ? '启动核对：双端不一致' : '启动核对：一致')
        : startup.configured
          ? '启动核对：对端不可达'
          : '启动核对：未配置对端'
    const tone = startup.blocked || startup.ok === false
      ? 'error'
      : startup.online === true && startup.ok === true ? 'success' : 'warn'
    items.push(badge(text, tone, startup.message ?? startup.error?.message ?? ''))
  }
  return h('section', { className: 'role-indicator', 'aria-label': '角色指示' }, ...items)
}

function renderGlance(data) {
  const item = (label, value) => h(
    'div',
    { className: 'glance-item' },
    h('div', { className: 'glance-label' }, label),
    h('div', { className: 'glance-value' }, value),
  )
  return h(
    'div',
    { className: 'glance-bar' },
    item('DSH 数据目录', h('code', { className: 'mono path', title: data.dsh.home }, data.dsh.home)),
    item('DSH Profile', data.dsh.profile),
    item('DSH 版本', data.dsh.version ?? '未检测到'),
  )
}

function renderWarnings(warnings) {
  return h(
    'div',
    { className: 'alert alert-warn', role: 'status' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
    h(
      'div',
      { className: 'alert-body' },
      h('strong', null, `检测提示（${warnings.length}）`),
      h('ul', { className: 'warning-list' }, warnings.map(warning => h('li', null, warning.message))),
    ),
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
      h('strong', null, '环境检测失败'),
      h('p', null, state.error),
      !state.data
        ? h(
            'button',
        { className: 'btn', type: 'button', onClick: loadEnvironment, disabled: state.loading, title: '重新执行本机环境检测；只读，不修改 DSH 数据或角色。' },
            '重试检测',
          )
        : null,
    ),
  )
}

function renderLoading() {
  return h(
    'div',
    { className: 'card loading-card', role: 'status', 'aria-live': 'polite' },
    h('span', { className: 'spinner', 'aria-hidden': 'true' }),
    h('span', null, '正在读取本机 DSH 环境…'),
  )
}

function renderStats(data) {
  const versionSource = data.dsh.versionSource
    ? `来源：${VERSION_SOURCE_LABELS[data.dsh.versionSource] ?? data.dsh.versionSource}`
    : '版本未解析'
  return h(
    'section',
    { className: 'stats', 'aria-label': '环境摘要' },
    stat('DSH 版本', data.dsh.version ?? '—', versionSource),
    stat('启用 Bundle', String(data.plugins.bundleCount), `额外依赖 ${data.plugins.extraDependencyCount}`),
    stat(
      '会话',
      numberFormatter.format(data.sessions.count),
      `${fmtBytes(data.sessions.totalBytes)} · ${data.sessions.groupCount} 个分组`,
    ),
    stat(
      '工作区',
      numberFormatter.format(data.workspaces.count),
      data.workspaces.defaultWorkspaceId ? '注册表包含默认工作区' : '未设置默认工作区',
    ),
  )
}

function renderEnvironmentCard(data) {
  const dsh = data.dsh
  const rows = [
    kv(
      'DSH 数据目录',
      h('div', { className: 'value-stack' },
        h('code', { className: 'mono path', title: dsh.home }, dsh.home),
        badge(dsh.homeExists ? '目录存在' : '目录缺失', dsh.homeExists ? 'success' : 'warn'),
      ),
    ),
    kv(
      'DSH Profile',
      h('div', { className: 'value-stack' },
        h('strong', { className: 'value-strong' }, dsh.profile),
        h('code', { className: 'mono path', title: dsh.profileDir }, dsh.profileDir),
      ),
    ),
    kv(
      'DSH 应用目录',
      dsh.appDir
        ? h('code', { className: 'mono path', title: dsh.appDir }, dsh.appDir)
        : h('span', { className: 'muted' }, '未检测到'),
    ),
    kv(
      '可执行文件',
      dsh.executable
        ? h('code', { className: 'mono path', title: dsh.executable }, dsh.executable)
        : h('span', { className: 'muted' }, '未检测到'),
    ),
    kv(
      '本机运行环境',
      `${platformLabel(data.host.platform)} · ${data.host.arch} · Node ${data.host.nodeVersion}`,
    ),
    kv('检测时间', fmtTime(data.detectedAt)),
  ]

  return card(
    {
      stage: '01',
      title: '本机 DSH 环境',
      badges: [badge('只读读取', 'success')],
      note: '只读取本机目录、profile 与元数据，不读取会话正文，不写入 DSH 数据。',
    },
    h('div', { className: 'kv-list' }, rows),
  )
}

function renderWorkspacesCard(data) {
  const workspaces = data.workspaces.items
  const body = workspaces.length === 0
    ? h('div', { className: 'empty' }, '当前未读取到工作区列表。')
    : h(
        'div',
        { className: 'list-scroll' },
        workspaces.map(workspace => h(
          'article',
          { className: 'list-item workspace-item' },
          h(
            'div',
            { className: 'item-head' },
            h('strong', { className: 'item-title', title: workspace.id }, workspace.title),
            workspace.isDefault ? tag('默认', 'brand') : null,
            tag(`${workspace.sessionIds.length} 个会话`, 'neutral'),
          ),
          workspace.path
            ? h('code', { className: 'mono path item-path', title: workspace.path }, workspace.path)
            : h('div', { className: 'muted small' }, '未关联目录'),
          workspace.updatedAt
            ? h('div', { className: 'item-meta' }, `更新：${fmtTime(workspace.updatedAt)}`)
            : null,
        )),
      )

  return card(
    {
      stage: '02',
      title: '工作区列表',
      badges: [badge(`共 ${data.workspaces.count} 个`, 'neutral')],
      note: '来自 storages/workspace.json；标题、路径与会话引用均按当前 DSH 数据目录读取。',
    },
    body,
  )
}

function pluginItem(item) {
  const sourceLabel = SOURCE_LABELS[item.source] ?? item.source
  const versionText = item.installedVersion
    ? `v${item.installedVersion}`
    : (item.source === 'builtin' ? '由 DSH 提供' : '版本未解析')
  const versionTone = item.installedVersion || item.source === 'builtin' ? 'neutral' : 'warn'
  const tooltip = item.spec ? `声明：${item.spec}` : (item.source === 'builtin' ? 'DSH 内置或由上级 bundle 提供' : item.name)
  return h(
    'div',
    { className: `plugin-item${item.enabledBundle ? '' : ' is-extra'}`, title: tooltip },
    h('code', { className: 'mono plugin-name' }, item.name),
    h(
      'div',
      { className: 'plugin-meta' },
      tag(versionText, versionTone),
      tag(sourceLabel, item.source === 'local' ? 'brand' : 'neutral'),
      item.enabledBundle ? null : tag('额外依赖', 'warn'),
    ),
  )
}

function renderPluginsCard(data) {
  const plugins = data.plugins
  const bundles = plugins.items.filter(item => item.enabledBundle)
  const extras = plugins.items.filter(item => !item.enabledBundle)
  const body = plugins.items.length === 0
    ? h('div', { className: 'empty' }, '未读取到 profile 的启用 bundles 或依赖。')
    : h(
        'div',
        null,
        h('div', { className: 'subhead' }, '启用的 Bundles'),
        h('div', { className: 'plugin-grid' }, bundles.map(pluginItem)),
        extras.length > 0
          ? h('div', { className: 'extra-group' },
              h('div', { className: 'subhead' }, '额外依赖（未列入启用 bundles）'),
              h('div', { className: 'plugin-grid' }, extras.map(pluginItem)),
            )
          : null,
      )

  return card(
    {
      stage: '02',
      title: '插件与 Bundle',
      badges: [
        badge(`启用 ${plugins.bundleCount}`, 'brand'),
        badge(`额外依赖 ${plugins.extraDependencyCount}`, plugins.extraDependencyCount > 0 ? 'warn' : 'neutral'),
      ],
      note: '启用清单来自 profile 的 dsh.profile.bundles；版本从 profile/node_modules 读取。后续同步不会直接复制 node_modules 或本地 link 依赖。',
    },
    body,
  )
}

function renderSessionsCard(data) {
  const sessions = data.sessions
  const badges = [
    badge(`共 ${sessions.count} 个`, 'neutral'),
    badge(fmtBytes(sessions.totalBytes), 'neutral'),
  ]
  if (sessions.latestModifiedAt) badges.push(badge(`最新 ${fmtTime(sessions.latestModifiedAt)}`, 'neutral'))

  const body = sessions.items.length === 0
    ? h('div', { className: 'empty' }, '当前未读取到会话日志。')
    : h(
        'div',
        null,
        h(
          'div',
          { className: 'table-wrap' },
          h(
            'table',
            { className: 'session-table', 'aria-label': '会话日志元数据' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, '会话'),
                h('th', null, '工作区'),
                h('th', null, '会话文件'),
                h('th', { className: 'num' }, '大小'),
                h('th', null, '更新时间'),
                h('th', null, '标记'),
              ),
            ),
            h(
              'tbody',
              null,
              sessions.items.map(session => h(
                'tr',
                null,
                h('td', null, h('code', { className: 'mono strong', title: session.id }, shortId(session.id))),
                h(
                  'td',
                  null,
                  session.workspaceTitles.length > 0
                    ? session.workspaceTitles.join('、')
                    : h('span', { className: 'muted', title: session.group }, '未匹配工作区'),
                ),
                h('td', null, h('code', { className: 'mono session-file', title: session.relativePath }, session.sessionFile)),
                h('td', { className: 'num' }, fmtBytes(session.sizeBytes)),
                h('td', { className: 'nowrap' }, fmtTime(session.modifiedAt)),
                h(
                  'td',
                  null,
                  session.pinned || session.archived
                    ? h(
                        'div',
                        { className: 'tag-row' },
                        session.pinned ? tag('固定', 'brand') : null,
                        session.archived ? tag('归档', 'warn') : null,
                      )
                    : h('span', { className: 'muted' }, '—'),
                ),
              )),
            ),
          ),
        ),
        sessions.truncated
          ? h('p', { className: 'card-footnote' }, `仅显示最近 ${sessions.items.length} 条，共 ${sessions.count} 条。`)
          : null,
      )

  return card(
    {
      stage: '02',
      title: '会话日志',
      badges,
      note: '仅统计会话日志文件元数据，不读取会话正文；Zstd 帧级校验在下方“同步清单与格式校验”中按需生成，增量复制尚未接入。',
    },
    body,
  )
}

function renderManifestStats(manifest) {
  const sessions = manifest.sessions
  const attachments = manifest.attachments
  const counts = attachments.counts
  const totalObjects = counts.imageObjects + counts.fileObjects
  const sessionState = sessions.count === 0
    ? '无会话'
    : (sessions.invalidCount === 0 ? '全部有效' : `${sessions.invalidCount} 个无效`)
  const objectFoot = attachments.exists
    ? `${fmtBytes(counts.objectBytes)} · 无效 ${counts.invalidObjects}`
    : '未发现 attachments/v1 目录'

  return h(
    'div',
    { className: 'manifest-stats' },
    stat(
      '会话日志',
      `${numberFormatter.format(sessions.count)} 个文件`,
      `${numberFormatter.format(sessions.totalFrames)} 个完整帧 · ${fmtBytes(sessions.totalBytes)}`,
    ),
    stat(
      '会话完整性',
      sessionState,
      `未完成尾 ${sessions.tornCount} · 变化中 ${sessions.changingCount} · 帧失败 ${sessions.frameValidationFailures} · 无校验和 ${sessions.framesWithoutChecksum}`,
    ),
    stat(
      '附件规范对象',
      `${numberFormatter.format(counts.verifiedObjects)} / ${numberFormatter.format(totalObjects)}`,
      objectFoot,
    ),
    stat(
      '显示名别名',
      numberFormatter.format(counts.aliases),
      `有效 ${counts.validAliases} · 无效 ${counts.invalidAliases}`,
    ),
    stat(
      'workspace.json',
      manifest.workspace.sha256 ? shortHash(manifest.workspace.sha256, 10, 6) : '未记录',
      manifest.workspace.exists
        ? `${fmtBytes(manifest.workspace.sizeBytes)} · ${fmtTime(manifest.workspace.modifiedAt)}`
        : '文件不存在',
    ),
    stat(
      '本次生成',
      `${(manifest.durationMs / 1000).toFixed(1)} s`,
      `缓存命中 ${manifest.hashCache.hashesFromCache} · 新计算 ${manifest.hashCache.hashesComputed}`,
    ),
  )
}

function renderManifestIssues(manifest) {
  const issues = manifest.issues ?? []
  if (issues.length === 0) return null
  const errorCount = issues.filter(issue => issue.level === 'error').length
  const tone = errorCount > 0 ? 'error' : 'warn'
  const title = errorCount > 0
    ? `清单发现问题：${errorCount} 个错误，共 ${issues.length} 条`
    : `清单提示：${issues.length} 条`
  const visible = issues.slice(0, 12)

  return h(
    'div',
    { className: `alert alert-${tone}`, role: 'status' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
    h(
      'div',
      { className: 'alert-body' },
      h('strong', null, title),
      h(
        'ul',
        { className: 'warning-list' },
        visible.map(issue => h('li', null, issue.message)),
        issues.length > visible.length
          ? h('li', { className: 'muted' }, `仅显示前 ${visible.length} 条，共 ${issues.length} 条。`)
          : null,
      ),
    ),
  )
}

function renderManifestScope(manifest) {
  return h(
    'div',
    { className: 'manifest-scope' },
    h(
      'div',
      { className: 'scope-line' },
      h('span', { className: 'scope-label' }, '纳入'),
      h('div', { className: 'tag-row' }, manifest.whitelist.included.map(item =>
        tag(item.label, 'brand', `${item.pattern} — ${item.policy}`))),
    ),
    h(
      'div',
      { className: 'scope-line' },
      h('span', { className: 'scope-label' }, '排除'),
      h('div', { className: 'tag-row' }, manifest.whitelist.excluded.map(item =>
        tag(item.label, 'neutral', `${item.pattern} — ${item.reason}`))),
    ),
    h('p', { className: 'card-footnote' }, 'workspace.json 只记录原文哈希；当前阶段不会把清单写入目标端。'),
  )
}

function renderManifestSessionTable(manifest) {
  const sessions = manifest.sessions.items
  if (sessions.length === 0) return h('div', { className: 'empty' }, '清单中没有会话日志。')

  return h(
    'div',
    { className: 'table-wrap manifest-table-wrap' },
    h(
      'table',
      { className: 'session-table manifest-table', 'aria-label': '会话帧校验清单' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, '会话'),
          h('th', { className: 'num' }, '完整帧'),
          h('th', { className: 'num' }, '完整前缀'),
          h('th', { className: 'num' }, '未完成尾'),
          h('th', null, '校验'),
          h('th', null, '读取'),
        ),
      ),
      h(
        'tbody',
        null,
        sessions.map(session => {
          const headerBits = [
            `header：${session.headerLineValid ? '单行有效' : '无效'}`,
            session.header
              ? `type=${session.header.type}，version=${session.header.version}，id匹配=${session.headerIdMatchesDirectory ? '是' : '否'}`
              : 'header 不可用',
            `帧失败 ${session.frameValidationFailures}`,
            `缺少校验和 ${session.framesWithoutChecksum}`,
          ].join('；')
          return h(
            'tr',
            null,
            h('td', null, h('code', { className: 'mono strong', title: session.id }, shortId(session.id))),
            h('td', { className: 'num' }, numberFormatter.format(session.completeFrames)),
            h('td', { className: 'num' }, fmtBytes(session.completeBytes)),
            h('td', { className: 'num' }, session.tornTailBytes > 0 ? fmtBytes(session.tornTailBytes) : '—'),
            h(
              'td',
              null,
              session.valid
                ? tag(`有效 v${session.header?.version ?? '?'}`, 'success')
                : tag('无效', 'error', headerBits),
            ),
            h(
              'td',
              null,
              session.stable ? tag('稳定', 'neutral') : tag('变化中', 'warn'),
            ),
          )
        }),
      ),
    ),
  )
}

function renderManifestError() {
  return h(
    'div',
    { className: 'alert alert-error', role: 'alert' },
    h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
    h(
      'div',
      { className: 'alert-body' },
      h('strong', null, '清单生成失败'),
      h('p', null, state.manifestError),
      h(
        'button',
        { className: 'btn', type: 'button', onClick: loadManifest, disabled: isBusy(), title: '重新生成只读源端清单；不写目标端或 DSH 数据。' },
        '重试生成',
      ),
    ),
  )
}

function renderInventoryCard(data) {
  const manifest = state.manifest
  const badges = [badge('只读清单', 'success')]
  if (state.manifestLoading) badges.push(badge('正在生成', 'neutral'))
  else if (manifest) badges.push(manifest.ready ? badge('清单就绪', 'success') : badge('需要处理', 'warn'))
  else badges.push(badge('尚未生成', 'neutral'))

  const body = []
  if (state.manifestLoading) {
    body.push(h(
      'div',
      { className: 'manifest-loading', role: 'status', 'aria-live': 'polite' },
      h('span', { className: 'spinner', 'aria-hidden': 'true' }),
      h('span', null, '正在生成只读清单，校验 Zstd 帧和附件内容哈希…'),
    ))
  } else if (state.manifestError) {
    body.push(renderManifestError())
  } else if (manifest) {
    body.push(h(
      'div',
      { className: 'manifest-status-line' },
      badge(manifest.ready ? '清单可用' : '尚未就绪', manifest.ready ? 'success' : 'warn'),
      h('span', { className: 'muted small' }, `生成于 ${fmtTime(manifest.generatedAt)} · 耗时 ${(manifest.durationMs / 1000).toFixed(1)} s`),
    ))
    body.push(h(
      'div',
      { className: 'tag-row manifest-meta' },
      tag(`DSH ${manifest.profile.dshVersion ?? '版本未知'}`, 'neutral'),
      tag(`Profile ${manifest.profile.name}`, 'neutral'),
      tag(`${manifest.profile.bundleCount} 个启用 bundle`, 'neutral'),
      manifest.profile.sessionPresets.map(preset => tag(`preset ${preset}`, 'brand')),
    ))
    body.push(renderManifestStats(manifest))
    if (!manifest.ready && manifest.issues.length === 0) {
      body.push(h(
        'div',
        { className: 'alert alert-warn', role: 'status' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
        h('div', { className: 'alert-body' }, h('strong', null, '清单尚未就绪'), h('p', null, '当前缺少可用的会话、附件或 workspace.json 来源。')),
      ))
    }
    const issues = renderManifestIssues(manifest)
    if (issues) body.push(issues)
    body.push(renderManifestScope(manifest))
    body.push(h('h3', { className: 'subhead manifest-subhead' }, '会话帧校验'))
    body.push(renderManifestSessionTable(manifest))
    body.push(h(
      'div',
      { className: 'manifest-actions' },
      h(
        'button',
        { className: 'btn', type: 'button', onClick: loadManifest, disabled: isBusy(), title: '重新生成只读源端清单；只更新本机清单，不传输、不写目标端。' },
        '重新生成清单',
      ),
      h('span', { className: 'muted small' }, '附件内容哈希按文件元数据缓存在本次运行内存中。'),
    ))
    body.push(h(
      'p',
      { className: 'card-footnote' },
      '存在未完成尾的会话时，完整前缀只包含最后一个完整 Zstd 帧之前的字节；当前阶段未写入任何目标端数据。',
    ))
  } else {
    body.push(h(
      'div',
      { className: 'manifest-intro' },
      h(
        'p',
        { className: 'manifest-intro-text' },
        '尚未生成清单。将扫描白名单内的会话日志、附件与 workspace.json；会解压会话帧校验格式与校验和，但不展示或落盘会话正文，也不会写入 DSH 数据。',
      ),
      h(
        'div',
        { className: 'scope-line' },
        h('span', { className: 'scope-label' }, '范围'),
        h(
          'div',
          { className: 'tag-row' },
          tag('sessions/ 完整 Zstd 帧', 'brand'),
          tag('attachments/ 规范对象 + 显示名别名', 'brand'),
          tag('storages/workspace.json', 'brand'),
        ),
      ),
      h(
        'div',
        { className: 'manifest-actions' },
        h(
          'button',
          { className: 'btn btn-primary', type: 'button', onClick: loadManifest, disabled: isBusy(), title: '生成只读源端清单：扫描会话、校验 Zstd 帧与附件哈希；不写目标端或 DSH 数据。' },
          '生成清单',
        ),
        h('span', { className: 'muted small' }, '首次会校验全部附件内容哈希，数据量大时可能需要十几秒。'),
      ),
    ))
  }

  return card(
    {
      stage: '02',
      title: '同步清单与格式校验',
      badges,
      note: '按白名单生成只读清单：会话按完整 Zstd 帧逐帧校验并记录前缀哈希；附件规范对象按 SHA-256 内容校验；workspace.json 记录原文哈希。',
    },
    ...body,
  )
}

function deltaBadge(diff) {
  if (!diff.compatible) return badge('基线不匹配', 'warn')
  if (!diff.ready) return badge('需要处理', 'warn')
  if (diff.summary.changed) return badge(diff.summary.needsTransfer ? '检测到增量' : '检测到变化', 'brand')
  return badge('无增量', 'success')
}

function renderBaselineSummary(baseline) {
  if (!baseline?.exists) {
    return h(
      'div',
      { className: 'manifest-status-line' },
      badge('未记录基线', 'neutral'),
      h('span', { className: 'muted small' }, '先完成清单校验，再把当前清单记录为本机基线。'),
    )
  }
  const counts = baseline.attachments?.counts
  return h(
    'div',
    { className: 'baseline-summary' },
    h(
      'div',
      { className: 'manifest-status-line' },
      badge('基线已记录', 'success'),
      h('span', { className: 'muted small' }, `记录于 ${fmtTime(baseline.recordedAt)}`),
    ),
    h(
      'div',
      { className: 'tag-row' },
      tag(`会话 ${numberFormatter.format(baseline.sessions?.count ?? 0)}`, 'neutral'),
      tag(`完整帧 ${numberFormatter.format(baseline.sessions?.totalFrames ?? 0)}`, 'neutral'),
      tag(
        `附件对象 ${numberFormatter.format(counts?.verifiedObjects ?? 0)}`,
        'neutral',
      ),
      tag(`DSH ${baseline.dsh?.version ?? '未知'}`, 'neutral'),
    ),
  )
}

function renderDeltaSessionRows(diff) {
  const rows = []
  for (const item of diff.sessions.added) {
    rows.push({
      id: item.id,
      change: '新增会话',
      tone: 'brand',
      detail: `${numberFormatter.format(item.completeFrames)} 个完整帧 / ${fmtBytes(item.completeBytes)}；需要复制完整前缀`,
    })
  }
  for (const item of diff.sessions.appended) {
    rows.push({
      id: item.id,
      change: '追加帧',
      tone: 'success',
      detail: `+${numberFormatter.format(item.addedFrames)} 帧 / +${fmtBytes(item.addedBytes)}；已核对基线前缀（字节 ${item.fromByte} → ${item.toByte}）`,
    })
  }
  for (const item of diff.sessions.replaced) {
    rows.push({
      id: item.id,
      change: '整文件替换',
      tone: 'warn',
      detail: `${numberFormatter.format(item.completeFrames)} 帧 / ${fmtBytes(item.completeBytes)}；${item.reason}`,
    })
  }
  for (const item of diff.sessions.tailPending) {
    rows.push({
      id: item.id,
      change: '仅尾部增长',
      tone: 'warn',
      detail: `无新增完整帧；未完成尾 ${item.previousTornTailBytes} → ${item.currentTornTailBytes} 字节`,
    })
  }
  for (const item of diff.sessions.removed) {
    rows.push({
      id: item.id,
      change: '已删除',
      tone: 'error',
      detail: `基线有 ${numberFormatter.format(item.previousCompleteFrames)} 帧 / ${fmtBytes(item.previousCompleteBytes)}；仅检测，未删除目标数据`,
    })
  }
  for (const item of diff.sessions.blocked) {
    rows.push({
      id: item.id,
      change: '阻塞',
      tone: 'error',
      detail: item.reason,
    })
  }

  if (rows.length === 0) return h('p', { className: 'muted small' }, '会话没有变化。')
  return h(
    'div',
    { className: 'table-wrap manifest-table-wrap' },
    h(
      'table',
      { className: 'session-table manifest-table', 'aria-label': '会话增量' },
      h(
        'thead',
        null,
        h('tr', null, h('th', null, '会话'), h('th', null, '变化'), h('th', null, '说明')),
      ),
      h(
        'tbody',
        null,
        rows.map(row => h(
          'tr',
          null,
          h('td', null, h('code', { className: 'mono strong', title: row.id }, shortId(row.id))),
          h('td', null, tag(row.change, row.tone)),
          h('td', null, row.detail),
        )),
      ),
    ),
  )
}

function deltaObjectList(title, items, tone, label) {
  if (items.length === 0) return null
  const shown = items.slice(0, 12)
  return h(
    'div',
    { className: 'delta-subsection' },
    h('div', { className: 'subhead' }, `${title}（${items.length}）`),
    h(
      'div',
      { className: 'plugin-grid' },
      shown.map(item => h(
        'div',
        { className: 'plugin-item', title: item.relativePath },
        h(
          'code',
          { className: 'mono plugin-name' },
          `${item.kind === 'image' ? '图片' : '文件'} · ${shortHash(item.digest, 10, 6)}`,
        ),
        h(
          'div',
          { className: 'plugin-meta' },
          tag(fmtBytes(item.sizeBytes), 'neutral'),
          tag(label, tone),
        ),
      )),
    ),
    items.length > shown.length
      ? h('p', { className: 'card-footnote' }, `仅展开前 ${shown.length} 项，共 ${items.length} 项。`)
      : null,
  )
}

function deltaAliasList(title, items, tone, label) {
  if (items.length === 0) return null
  const shown = items.slice(0, 24)
  return h(
    'div',
    { className: 'delta-subsection' },
    h('div', { className: 'subhead' }, `${title}（${items.length}）`),
    h(
      'div',
      { className: 'tag-row' },
      shown.map(item => tag(`${item.name} · ${shortHash(item.digest, 8, 6)}`, tone, item.relativePath)),
    ),
    h(
      'p',
      { className: 'card-footnote' },
      `${label}显示名别名 ${items.length} 项${items.length > shown.length ? `，仅展开前 ${shown.length} 项` : ''}。`,
    ),
  )
}

function renderAttachmentDelta(diff) {
  const attachments = diff.attachments
  const blocks = [
    deltaObjectList('新增附件对象', attachments.addedObjects, 'success', '新增'),
    deltaObjectList('移除附件对象', attachments.removedObjects, 'warn', '移除'),
    deltaAliasList('新增显示名别名', attachments.addedAliases, 'success', '新增'),
    deltaAliasList('移除显示名别名', attachments.removedAliases, 'warn', '移除'),
    deltaObjectList('无效附件对象', attachments.invalidObjects, 'error', '无效'),
    deltaAliasList('无效显示名别名', attachments.invalidAliases, 'error', '无效'),
  ].filter(Boolean)
  if (blocks.length === 0) return h('p', { className: 'muted small' }, '附件对象与显示名别名没有变化。')
  return h('div', { className: 'delta-sections' }, blocks)
}

function renderDeltaWorkspaceProfile(diff) {
  const workspaceTags = []
  if (diff.workspace.changed) {
    workspaceTags.push(tag('workspace.json 哈希变化', 'warn'))
    if (diff.workspace.defaultChanged) workspaceTags.push(tag('默认工作区变化', 'warn'))
    for (const item of diff.workspace.added) workspaceTags.push(tag(`新增 ${item.title}`, 'brand'))
    for (const item of diff.workspace.removed) workspaceTags.push(tag(`移除 ${item.title}`, 'warn'))
    for (const item of diff.workspace.changedEntries) {
      workspaceTags.push(tag(`${item.title}：${item.changedFields.join('、')}`, 'warn'))
    }
    if (workspaceTags.length === 1) workspaceTags.push(tag('结构摘要未见差异', 'neutral'))
  } else {
    workspaceTags.push(tag('未变化', 'neutral'))
  }

  const profileTags = []
  if (diff.profile.changed) {
    if (diff.profile.dshVersion.changed) {
      profileTags.push(tag(
        `DSH ${diff.profile.dshVersion.previous ?? '未知'} → ${diff.profile.dshVersion.current ?? '未知'}`,
        'warn',
      ))
    }
    for (const item of diff.profile.bundles.added) profileTags.push(tag(`+ bundle ${item.name}`, 'brand'))
    for (const item of diff.profile.bundles.removed) profileTags.push(tag(`- bundle ${item.name}`, 'warn'))
    for (const item of diff.profile.bundles.changed) {
      profileTags.push(tag(
        `bundle ${item.name} ${item.previousInstalledVersion ?? '?'} → ${item.installedVersion ?? '?'}`,
        'warn',
      ))
    }
    for (const item of diff.profile.extraDependencies.added) profileTags.push(tag(`+ 依赖 ${item.name}`, 'brand'))
    for (const item of diff.profile.extraDependencies.removed) profileTags.push(tag(`- 依赖 ${item.name}`, 'warn'))
    for (const item of diff.profile.extraDependencies.changed) {
      profileTags.push(tag(
        `依赖 ${item.name} ${item.previousInstalledVersion ?? '?'} → ${item.installedVersion ?? '?'}`,
        'warn',
      ))
    }
    for (const preset of diff.profile.sessionPresets.added) profileTags.push(tag(`+ preset ${preset}`, 'brand'))
    for (const preset of diff.profile.sessionPresets.removed) profileTags.push(tag(`- preset ${preset}`, 'warn'))
    if (profileTags.length === 0) profileTags.push(tag('已有变化', 'warn'))
  } else {
    profileTags.push(tag('未变化', 'neutral'))
  }

  return h(
    'div',
    { className: 'delta-sections' },
    h(
      'div',
      { className: 'scope-line' },
      h('span', { className: 'scope-label' }, '工作区'),
      h('div', { className: 'tag-row' }, workspaceTags),
    ),
    h(
      'div',
      { className: 'scope-line' },
      h('span', { className: 'scope-label' }, 'Profile'),
      h('div', { className: 'tag-row' }, profileTags),
    ),
  )
}

function renderDeltaResult(diff) {
  if (!diff.compatible) {
    return h(
      'div',
      { className: 'alert alert-warn', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, '基线不匹配'),
        h('p', null, diff.message ?? '基线不属于当前 DSH 数据目录或 profile。'),
      ),
    )
  }

  const summary = diff.summary
  const sessions = summary.sessions
  const attachments = summary.attachments
  const sessionChanged = sessions.added + sessions.appended + sessions.replaced + sessions.removed + sessions.tailPending > 0
  const sessionValue = sessionChanged ? '有变化' : (sessions.blocked > 0 ? '有阻塞' : '无变化')
  const issues = renderManifestIssues({ issues: diff.issues ?? [] })

  return h(
    'div',
    { className: 'delta-result' },
    h(
      'div',
      { className: 'manifest-status-line' },
      deltaBadge(diff),
      h(
        'span',
        { className: 'muted small' },
        `检测于 ${fmtTime(diff.comparedAt)} · ${summary.changed ? '源端相对基线有变化' : '源端相对基线无变化'}`,
      ),
    ),
    h(
      'div',
      { className: 'tag-row manifest-meta' },
      tag(`待复制 ${fmtBytes(summary.transferBytes)}`, summary.needsTransfer ? 'brand' : 'neutral'),
      tag(`阻塞 ${summary.blockedCount}`, summary.blockedCount > 0 ? 'error' : 'neutral'),
    ),
    h(
      'div',
      { className: 'manifest-stats' },
      stat(
        '会话变化',
        sessionValue,
        `新增 ${sessions.added} · 追加 ${sessions.appended} · 替换 ${sessions.replaced} · 删除 ${sessions.removed} · 尾部增长 ${sessions.tailPending}`,
      ),
      stat(
        '待复制会话数据',
        fmtBytes(sessions.bytesToCopy),
        `新增完整帧 ${numberFormatter.format(sessions.addedFrames)} · 阻塞 ${sessions.blocked}`,
      ),
      stat(
        '附件规范对象',
        `+${attachments.addedObjects} / -${attachments.removedObjects}`,
        `新增 ${fmtBytes(attachments.bytesToAdd)} · 无效 ${attachments.invalidObjects}`,
      ),
      stat(
        '显示名别名',
        `+${attachments.addedAliases} / -${attachments.removedAliases}`,
        `无效 ${attachments.invalidAliases}`,
      ),
      stat(
        'workspace.json',
        summary.workspaceChanged ? '已变化' : '未变化',
        diff.workspace.defaultChanged ? '默认工作区变化' : '默认工作区未变化',
      ),
      stat(
        'Profile / DSH',
        summary.profileChanged ? '已变化' : '未变化',
        diff.profile.dshVersion.changed ? 'DSH 版本变化' : 'DSH 版本未变化',
      ),
    ),
    !diff.ready
      ? h(
          'div',
          { className: 'alert alert-warn', role: 'status' },
          h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
          h(
            'div',
            { className: 'alert-body' },
            h('strong', null, '当前结果未就绪'),
            h('p', null, '当前源端清单未就绪或存在阻塞项，检测结果仅供查看，不能作为传输或激活依据。'),
          ),
        )
      : null,
    issues,
    h('h3', { className: 'subhead manifest-subhead' }, '会话增量'),
    renderDeltaSessionRows(diff),
    h('h3', { className: 'subhead manifest-subhead' }, '附件增量'),
    renderAttachmentDelta(diff),
    h('h3', { className: 'subhead manifest-subhead' }, '工作区与 Profile'),
    renderDeltaWorkspaceProfile(diff),
    h(
      'p',
      { className: 'card-footnote' },
      '当前只做增量检测：不发送文件、不删除目标数据。本机基线只是上次记录的源端清单，不是目标端确认状态。',
    ),
  )
}

function renderIncrementalCard() {
  const baseline = state.baseline ?? { exists: false }
  let statusBadge
  if (state.deltaLoading) statusBadge = badge('正在检测', 'neutral')
  else if (state.delta) statusBadge = deltaBadge(state.delta)
  else if (baseline.exists) statusBadge = badge('已有基线', 'success')
  else statusBadge = badge('未记录基线', 'neutral')

  const body = [renderBaselineSummary(baseline)]
  if (state.baselineError) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h('div', { className: 'alert-body' }, h('strong', null, '基线操作失败'), h('p', null, state.baselineError)),
    ))
  }

  let hint
  if (isStageActionLocked('baselineEdit')) hint = stageActionLock('baselineEdit')?.message
  else if (!state.manifest) hint = '请先生成清单；清单就绪后才能记录本机基线。'
  else if (!state.manifest.ready) hint = '当前清单尚未就绪，不能记录基线。'
  else if (!baseline.exists) hint = '将当前已验证的清单保存为本机基线；之后可继续产生变化并检测增量。'
  else hint = '基线已记录；源端继续产生变化后点击“检测增量”。'

  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: `btn${baseline.exists ? '' : ' btn-primary'}`,
        type: 'button',
        onClick: recordBaseline,
        disabled: isBusy() || !state.manifest?.ready || isStageActionLocked('baselineEdit'),
        title: stageActionLockTitle('baselineEdit', '把当前已验证的源端清单保存为本机基线；不会发送或删除目标数据。'),
      },
      state.baselineAction === 'save' ? '正在记录基线…' : '记录当前清单为基线',
    ),
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: detectDelta,
        disabled: isBusy() || !baseline.exists,
        title: '重新读取源端清单并与基线比较；只读检测，不传输、不删除目标数据。',
      },
      state.deltaLoading ? '检测中…' : '检测增量',
    ),
    h(
      'button',
      {
        className: 'btn btn-danger',
        type: 'button',
        onClick: clearBaseline,
        disabled: isBusy() || !baseline.exists || isStageActionLocked('baselineEdit'),
        title: stageActionLockTitle('baselineEdit', '只清除本机保存的基线；不修改清单、目标端或 DSH 数据。'),
      },
      state.baselineAction === 'clear' ? '正在清除基线…' : '清除基线',
    ),
    h('span', { className: 'muted small' }, hint),
  ))

  if (state.deltaError) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h('div', { className: 'alert-body' }, h('strong', null, '增量检测失败'), h('p', null, state.deltaError)),
    ))
  }

  if (state.deltaLoading) {
    body.push(h(
      'div',
      { className: 'manifest-loading', role: 'status', 'aria-live': 'polite' },
      h('span', { className: 'spinner', 'aria-hidden': 'true' }),
      h('span', null, '正在重新读取源端清单并与本机基线比较…'),
    ))
  } else if (state.delta) {
    body.push(renderDeltaResult(state.delta))
  } else if (baseline.exists) {
    body.push(h('p', { className: 'muted small' }, '尚未执行增量检测。'))
  }

  return card(
    {
      stage: '02',
      title: '增量检测',
      badges: [badge('只读检测', 'success'), statusBadge],
      note: '基线保存在本机应用状态目录，是上次记录的源端清单，不是目标端确认；检测只重新读取源端并与基线比较，不传输、不删除目标数据。',
    },
    ...body,
  )
}

function renderStagingTargetSummary(target) {
  if (!target?.exists) {
    return h('p', { className: 'muted small' }, '目标暂存尚无快照；首次同步会建立完整暂存副本。')
  }
  const counts = target.attachments?.counts
  return h(
    'div',
    { className: 'tag-row' },
    tag(`暂存更新 ${fmtTime(target.updatedAt)}`, 'neutral'),
    tag(`会话 ${numberFormatter.format(target.sessions?.count ?? 0)}`, 'neutral'),
    tag(`完整帧 ${numberFormatter.format(target.sessions?.totalFrames ?? 0)}`, 'neutral'),
    tag(`附件对象 ${numberFormatter.format(counts?.verifiedObjects ?? 0)}`, 'neutral'),
    tag(`workspace ${shortHash(target.workspace?.sha256, 8, 6)}`, 'neutral'),
    tag(`源 DSH ${target.source?.dshVersion ?? target.profile?.dshVersion ?? '未知'}`, 'neutral'),
  )
}

function renderStagingSyncResult(result) {
  if (!result) return null
  if (result.unchanged) {
    return h(
      'div',
      { className: 'manifest-status-line' },
      badge('目标暂存已是最新', 'success'),
      h('span', { className: 'muted small' }, '没有需要传输或应用的差异。'),
    )
  }
  const summary = result.summary
  const uploaded = result.uploaded ?? { bytes: 0, chunks: 0, count: 0 }
  return h(
    'div',
    { className: 'delta-result' },
    h(
      'div',
      { className: 'manifest-status-line' },
      badge('已同步到目标暂存', 'success'),
      h('span', { className: 'muted small' }, `批次 ${shortId(result.batchId ?? '')}`),
    ),
    h(
      'div',
      { className: 'manifest-stats' },
      stat(
        '会话',
        `+${summary.sessions.added + summary.sessions.appended + summary.sessions.replaced}`,
        `新增 ${summary.sessions.added} · 追加 ${summary.sessions.appended} · 替换 ${summary.sessions.replaced} · 删除 ${summary.sessions.removed}`,
      ),
      stat(
        '上传数据',
        fmtBytes(uploaded.bytes),
        `${uploaded.count} 个上传项 · ${uploaded.chunks} 个加密分块`,
      ),
      stat(
        '附件对象',
        `+${summary.attachments.addedObjects}`,
        `新增 ${fmtBytes(summary.attachments.bytesToAdd)} · 别名 +${summary.attachments.addedAliases}/-${summary.attachments.removedAliases}`,
      ),
      stat(
        'workspace.json',
        summary.workspaceChanged ? '已更新' : '未变化',
        `Profile ${summary.profileChanged ? '有变化' : '未变化'}`,
      ),
    ),
    h(
      'p',
      { className: 'card-footnote' },
      '目标端已校验收到的会话完整帧/首帧与附件 SHA-256；只写暂存快照，未激活目标 DSH。',
    ),
  )
}

function renderStagingCard() {
  const staging = state.staging
  const badges = [badge('独立接收端', 'brand')]
  if (state.stagingSyncing) badges.push(badge('正在同步', 'neutral'))
  else if (state.stagingLoading && !staging) badges.push(badge('读取目标状态', 'neutral'))
  else if (staging?.configured === false) badges.push(badge('未配置目标端', 'neutral'))
  else if (staging?.online === false) badges.push(badge('目标端不可达', 'warn'))
  else if (staging?.target?.exists) badges.push(badge('已有暂存', 'success'))
  else if (staging?.configured) badges.push(badge('待首次同步', 'neutral'))
  else badges.push(badge('等待目标状态', 'neutral'))

  const body = []
  if (state.stagingError) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h('div', { className: 'alert-body' }, h('strong', null, '目标暂存连接或同步失败'), h('p', null, state.stagingError)),
    ))
  }

  if (state.stagingSyncing) {
    body.push(h(
      'div',
      { className: 'manifest-loading', role: 'status', 'aria-live': 'polite' },
      h('span', { className: 'spinner', 'aria-hidden': 'true' }),
      h('span', null, '正在将清单与增量传输到目标暂存并等待目标端校验…'),
    ))
  } else if (!staging) {
    body.push(h(
      'div',
      { className: 'manifest-loading', role: 'status' },
      h('span', { className: 'spinner', 'aria-hidden': 'true' }),
      h('span', null, '正在读取目标接收端状态…'),
    ))
  } else if (!staging.configured) {
    body.push(h(
      'div',
      { className: 'alert alert-warn', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, '尚未配置目标接收端'),
        h('p', null, staging.reason ?? '需要目标端地址和共享连接密钥。'),
        h('p', { className: 'mono path' }, '--peer-url <目标地址>  --link-key-file <密钥文件>'),
        h('p', { className: 'muted small' }, '也可用 DSH_STANDBY_PEER_URL 与 DSH_STANDBY_LINK_KEY_FILE 环境变量；密钥文件由 node src/link-keygen.js 生成并安全复制到目标端。'),
      ),
    ))
  } else {
    body.push(h(
      'div',
      { className: 'tag-row manifest-meta' },
      tag('加密链路', 'success'),
      tag(staging.peerUrl, 'neutral', staging.peerUrl),
      ...(staging.app?.version ? [tag(`目标应用 v${staging.app.version}`, 'neutral')] : []),
    ))
    if (staging.online === false) {
      body.push(h(
        'div',
        { className: 'alert alert-warn', role: 'status' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
        h(
          'div',
          { className: 'alert-body' },
          h('strong', null, '目标接收端当前不可达'),
          h('p', null, staging.error?.message ?? '请确认目标端接收服务正在运行且地址、密钥一致。'),
        ),
      ))
    } else {
      body.push(renderStagingTargetSummary(staging.target))
    }
    body.push(h(
      'div',
      { className: 'manifest-actions' },
      h(
        'button',
        { className: 'btn', type: 'button', onClick: loadStagingStatus, disabled: isBusy() || state.stagingLoading, title: '重新读取对端接收端的角色、暂存与一致性状态；只读。' },
        state.stagingLoading ? '刷新中…' : '刷新目标状态',
      ),
      h(
        'button',
        {
          className: 'btn btn-primary',
          type: 'button',
          onClick: syncStaging,
          disabled: isBusy() || state.stagingLoading || staging.online !== true || isStageActionLocked('stagingSync'),
          title: stageActionLockTitle('stagingSync', '由本机源端发起：通过加密链路把当前源端清单和差异推送到目标暂存；不写目标活动 DSH 或工作区。'),
        },
        state.stagingSyncing ? '正在推送…' : '推送到目标暂存',
      ),
      h(
        'button',
        {
          className: 'btn',
          type: 'button',
          onClick: syncProfile,
          disabled: isBusy() || state.stagingLoading || staging.online !== true || isStageActionLocked('profileSync'),
          title: stageActionLockTitle('profileSync', '只把 Profile 插件投影推送到目标暂存；不安装、不写目标活动 Profile，不含凭据与配置。'),
        },
        state.profileSyncing ? '正在推送 Profile…' : '推送 Profile 插件',
      ),
      h('span', { className: 'muted small' }, '会话/附件只传清单差异；Profile 只同步 package.json 投影与 node_modules，排除旧迁移插件、凭据与配置；目标端只写暂存并独立校验。'),
    ))
    if (state.profileSyncError) {
      body.push(h('p', { className: 'card-footnote' }, `Profile 同步失败：${state.profileSyncError}`))
    }
    if (state.profileSyncResult) {
      const profileResult = state.profileSyncResult
      body.push(h(
        'p',
        { className: 'card-footnote' },
        `Profile 已同步到目标暂存：${numberFormatter.format(profileResult.files ?? 0)} 个文件 · ${fmtBytes(profileResult.bytes ?? 0)} · ${numberFormatter.format(profileResult.staged?.profile?.bundles?.length ?? 0)} 个启用插件 · 旧迁移插件已排除。`,
      ))
    }
  }

  if (!state.stagingSyncing) {
    if (!staging?.configured) {
      body.push(h(
        'div',
        { className: 'manifest-actions' },
        h(
          'button',
          { className: 'btn', type: 'button', onClick: loadStagingStatus, disabled: state.stagingLoading, title: '重新读取目标暂存配置状态；只读。' },
          state.stagingLoading ? '刷新中…' : '刷新配置状态',
        ),
      ))
    }
    if (state.stagingSyncResult) body.push(renderStagingSyncResult(state.stagingSyncResult))
  }

  return card(
    {
      stage: '03',
      badges,
      title: '推送暂存到目标端（源端发起）',
      note: '由本机源端发起推送；目标端运行同一独立应用的接收端，不启动 DSH。链路使用共享密钥加密，目标端只写暂存快照并校验会话帧、附件哈希和 workspace.json；不写目标活动 DSH 或工作区，不停源、不翻转所有权。',
    },
    ...body,
  )
}

function renderActivationCard() {
  const roleState = state.staging?.roleState ?? state.preflight?.roleState ?? null
  const local = roleState?.local ?? null
  const target = roleState?.target ?? null
  const check = roleState?.check ?? null
  const badges = []
  if (local) {
    badges.push(badge(
      `源端 · ${roleStateLabel(local.state)}`,
      local.state === 'active' ? 'brand' : 'warn',
    ))
  }
  if (target) {
    badges.push(badge(
      `目标端 · ${roleStateLabel(target.state)}`,
      target.state === 'standby' || target.state === 'active' ? 'success' : 'warn',
    ))
  }
  if (state.preflight) {
    badges.push(badge(
      state.preflight.ready ? '激活预检通过' : '激活预检有阻断',
      state.preflight.ready ? 'success' : 'warn',
    ))
  }

  const body = []
  if (state.preflightError) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h('div', { className: 'alert-body' }, h('strong', null, '激活预检失败'), h('p', null, state.preflightError)),
    ))
  }
  if (roleState) {
    if (check && !check.ok) {
      body.push(h(
        'div',
        { className: 'alert alert-warn', role: 'status' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
        h(
          'div',
          { className: 'alert-body' },
          h('strong', null, '双端角色状态存在冲突'),
          h('ul', { className: 'warning-list' }, (check.blockers ?? []).map(item => h('li', null, item.message ?? item.code))),
        ),
      ))
    }
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv(
        '源端角色',
        local
          ? `${roleStateLabel(local.state)} · 活动写者 ${ownerLabel(local.owner)} · 代次 ${local.generation ?? '—'}`
          : '—',
      ),
      kv(
        '目标端角色',
        target
          ? `${roleStateLabel(target.state)} · 活动写者 ${ownerLabel(target.owner)} · 代次 ${target.generation ?? '—'}`
          : '尚未读取到目标端角色状态',
      ),
      kv('写栅栏校验', check ? (check.ok ? '单写者状态一致' : '校验未通过') : '尚未校验'),
    ))
  } else {
    body.push(h('div', { className: 'empty' }, '等待读取双端角色状态。请先刷新目标状态。'))
  }

  if (state.preflightLoading) {
    body.push(h(
      'div',
      { className: 'manifest-loading', role: 'status', 'aria-live': 'polite' },
      h('span', { className: 'spinner', 'aria-hidden': 'true' }),
      h('span', null, '正在生成源端最新清单并执行目标端激活预检…（可能需要十几秒）'),
    ))
  } else if (state.preflight) {
    const blockers = state.preflight.blockers ?? []
    const warnings = state.preflight.warnings ?? []
    if (state.preflight.ready) {
      body.push(h(
        'div',
        { className: 'alert', role: 'status' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '✓'),
        h(
          'div',
          { className: 'alert-body' },
          h('strong', null, '激活预检通过'),
          h('p', null, '当前没有发现阻塞项；可在 06 阶段显式确认后执行写栅栏、目标写入与所有权翻转。执行器不会自动停源或启动目标 DSH。'),
        ),
      ))
    } else {
      body.push(h(
        'div',
        { className: 'alert alert-warn', role: 'status' },
        h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
        h(
          'div',
          { className: 'alert-body' },
          h('strong', null, `激活预检阻断项（${blockers.length}）`),
          h(
            'ul',
            { className: 'warning-list' },
            blockers.map(item => h('li', null, `${item.message ?? item.code}（${scopeLabel(item.scope)}）`)),
          ),
        ),
      ))
    }
    if (warnings.length > 0) {
      body.push(h(
        'p',
        { className: 'card-footnote' },
        `提示：${warnings.map(item => item.message ?? item.code).join('；')}`,
      ))
    }
    if (state.preflight.credentials?.sync) {
      const credentialPolicy = state.preflight.credentials.sync
      body.push(h(
        'p',
        { className: 'card-footnote' },
        `凭据同步：默认关闭。DeepSeek 登录凭据永不同步；模型 API Key 与 IM 机器人凭据需同账号可信验证和双端确认。${credentialPolicy.accountIdentity?.message ?? ''}`,
      ))
    }
    body.push(h(
      'div',
      { className: 'tag-row manifest-meta' },
      tag(`预检时间 ${fmtTime(state.preflight.generatedAt)}`, 'neutral'),
      tag(`源端清单 ${state.preflight.source?.manifestReady ? '就绪' : '未就绪'}`, state.preflight.source?.manifestReady ? 'success' : 'warn'),
      ...(state.preflight.target?.pathMapping?.summary
        ? [
            tag(
              `路径映射 ${numberFormatter.format(state.preflight.target.pathMapping.summary.mappedCount ?? 0)}/${numberFormatter.format(state.preflight.target.pathMapping.summary.total ?? 0)}`,
              (state.preflight.target.pathMapping.summary.unresolvedCount ?? 0) === 0
                && (state.preflight.target.pathMapping.summary.missingTargetCount ?? 0) === 0
                ? 'success'
                : 'warn',
            ),
          ]
        : []),
      ...(state.preflight.target?.workspaceRegistry?.supported
        ? [
            tag(
              `workspace 重写 ${numberFormatter.format(state.preflight.target.workspaceRegistry.mappedWorkspaces ?? 0)}/${numberFormatter.format(state.preflight.target.workspaceRegistry.totalWorkspaces ?? 0)}${state.preflight.target.workspaceRegistry.excludedWorkspaces ? `（已排除 ${numberFormatter.format(state.preflight.target.workspaceRegistry.excludedWorkspaces)}）` : ''}`,
              state.preflight.target.workspaceRegistry.ok ? 'success' : 'warn',
            ),
          ]
        : []),
      ...(state.preflight.target?.sessionAlignment?.summary
        ? [
            tag(
              `会话对齐 ${numberFormatter.format(state.preflight.target.sessionAlignment.summary.alignedSessions ?? 0)}/${numberFormatter.format(state.preflight.target.sessionAlignment.summary.totalSessions ?? 0)}${(state.preflight.target.sessionAlignment.summary.excludedOrphans || state.preflight.target.sessionAlignment.summary.excludedWorkspaceSessions) ? `（已排除 ${numberFormatter.format((state.preflight.target.sessionAlignment.summary.excludedOrphans ?? 0) + (state.preflight.target.sessionAlignment.summary.excludedWorkspaceSessions ?? 0))}）` : ''}`,
              state.preflight.target.sessionAlignment.ok
                && (state.preflight.target.sessionAlignment.summary.alignedSessions ?? 0)
                  + (state.preflight.target.sessionAlignment.summary.excludedOrphans ?? 0)
                  + (state.preflight.target.sessionAlignment.summary.excludedWorkspaceSessions ?? 0)
                  === state.preflight.target.sessionAlignment.summary.totalSessions
                ? 'success'
                : 'warn',
            ),
          ]
        : []),
      ...(state.preflight.target?.workspaceFiles?.supported
        ? [
            tag(
              `工作区文件 ${state.preflight.target.workspaceFiles.synced ? '已暂存' : '未同步或有变化'}`,
              state.preflight.target.workspaceFiles.synced ? 'success' : 'warn',
            ),
          ]
        : []),
      ...(state.preflight.credentials?.sync
        ? [
            tag(
              '凭据同步：关闭',
              'neutral',
              state.preflight.credentials.sync.accountIdentity?.message ?? '',
            ),
          ]
        : []),
      ...(state.preflight.target?.staging?.exists
        ? [
            tag(`目标暂存 ${numberFormatter.format(state.preflight.target.staging.sessions?.count ?? 0)} 个会话`, 'neutral'),
            tag(`完整帧 ${numberFormatter.format(state.preflight.target.staging.sessions?.totalFrames ?? 0)}`, 'neutral'),
          ]
        : []),
    ))
  }

  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: loadPreflight,
        disabled: isBusy() || state.stagingLoading,
        title: '只读预检：刷新源端清单并检查目标角色、Provider、路径映射、DSH 进程与磁盘；不写目标活动 DSH、不翻转角色。',
      },
      state.preflightLoading ? '预检中…' : '运行激活预检',
    ),
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: prepareActivation,
        disabled: isBusy() || state.staging?.online !== true || isStageActionLocked('activationPrepare'),
        title: stageActionLockTitle('activationPrepare', '执行最终暂存同步、Profile 与工作区文件增量同步并生成限时确认；不会创建目标端激活前备份，不写目标活动数据、不翻转角色。'),
      },
      state.activationPreparing ? '正在做最终同步与预检…' : '执行激活准备（最终同步）',
    ),
    h('span', { className: 'muted small' }, '预检只读：刷新源端清单并检查目标端角色、Profile、工作区路径、DSH 进程与磁盘；不会停源或写入活动 DSH。写入与所有权翻转在 06 阶段另行确认。'),
  ))
  if (state.activationPrepareError) {
    body.push(h('p', { className: 'card-footnote' }, `激活准备失败：${state.activationPrepareError}`))
  }
  if (state.activationConfirmation) {
    const confirmation = state.activationConfirmation
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `激活准备确认：${confirmation.id} · 生成于 ${fmtTime(confirmation.createdAt)} · 有效至 ${fmtTime(confirmation.expiresAt)}（${state.activationConfirmationValid ? '有效' : '已过期或待复核'}）。${confirmation.note ?? ''}`,
    ))
    body.push(h('p', { className: 'card-footnote' }, '激活准备不会停源、不会写目标活动 DSH、不会翻转所有权。真正切换需在 06 阶段由激活器显式确认执行。'))
  } else {
    body.push(h('p', { className: 'card-footnote' }, '激活准备会依次执行最终暂存同步、Profile 同步、工作区文件增量同步，并复核目标预检；只生成带有效期的确认记录，不改变角色或目标活动数据。'))
  }

  return card(
    {
      stage: '05',
      title: '激活前准备与只读预检（源端）',
      badges,
      note: '单写者约束：同一时刻只有一个活动写者。本阶段由本机源端执行最终同步、只读预检与确认记录，不写目标活动数据、不停源、不翻转所有权；目标端激活前备份需在对端界面单独创建。写入与所有权翻转由 06 阶段激活器显式确认后执行，不会自动启动目标 DSH。',
    },
    ...body,
  )
}

function activationRunStateLabel(value) {
  return { running: '进行中', completed: '已完成', failed: '失败' }[value] ?? (value ?? '—')
}

function renderExecutorCard() {
  const roleState = state.staging?.roleState ?? state.preflight?.roleState ?? null
  const local = roleState?.local ?? null
  const target = roleState?.target ?? null
  const run = state.activationRun
  const failedStep = (run?.steps ?? []).find(step => step.state === 'failed')
  const releaseEligible = run?.state === 'failed'
    && failedStep?.key === 'workspace-files'
    && failedStep?.error?.code === 'workspace_files_apply_plan_blocked'
    && local?.state === 'fenced'
    && local?.owner === 'source'
    && target?.state === 'standby'
    && target?.owner === 'source'
    && local?.generation === target?.generation
    && run?.activationId === local?.activationId
  const activationCompleted = local?.owner === 'target' || target?.owner === 'target' || target?.state === 'active'
  const fenceActive = local?.state === 'fenced' && local?.owner === 'source'
  const cancelFenceEligible = fenceActive && !activationCompleted
  const badges = []
  if (local) {
    badges.push(badge(
      `源端 · ${roleStateLabel(local.state)}`,
      local.state === 'active' ? 'brand' : 'warn',
    ))
  }
  if (target) {
    badges.push(badge(
      `目标端 · ${roleStateLabel(target.state)}`,
      target.state === 'standby' || target.state === 'active' ? 'success' : 'warn',
    ))
  }
  if (run) {
    const runMode = run.mode === 'write-only' ? '仅写入（未翻转所有权）' : '完整流程'
    badges.push(badge(
      `最近运行：${run.state === 'completed' && run.mode === 'write-only' ? '仅写入完成' : `${runMode} · ${activationRunStateLabel(run.state)}`}`,
      run.state === 'completed' ? 'success' : run.state === 'failed' ? 'warn' : 'neutral',
    ))
  } else {
    badges.push(badge('尚无运行记录', 'neutral'))
  }

  const body = []
  body.push(h(
    'div',
    { className: 'kv-list' },
    kv('执行顺序', '确认源端 DSH 已停止 → 源端写栅栏 → 目标端写入工作区文件 → 目标端写入目标 DSH 数据 → 所有权翻转'),
    kv('前置条件', '激活确认有效；目标端为待命角色且已有激活前备份；界面执行器要求源端与目标端 DSH 进程数均为 0；目标工作区文件写入计划与会话对齐无阻断'),
    kv('不会自动做', '界面执行器不会停止源端 DSH，也不会启动目标 DSH；不会删除目标目录中未列入源端清单的文件；旧数据保留在激活备份与 activation-apply 目录'),
    kv('仅写入（不翻转）', '执行写栅栏、目标工作区文件写入与目标 DSH 数据写入后停止；目标端保持待命，源端保持 fenced/owner=source；之后可再点“单步：完成所有权翻转”'),
    kv('单步写栅栏', '只修改本机源端角色为 fenced/owner=source，不写对端、不翻转所有权；目标写入与翻转由后续单步或完整激活器执行'),
    kv('取消写栅栏', '仅当目标端同代次待命、目标 DSH 已停止且无工作区/DSH 激活写入记录时可用；恢复源端 active/owner=source、代次不变，清空当前激活确认，不修改目标端。'),
  ))
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: executeActivation,
        disabled: isBusy() || !state.activationConfirmationValid || activationCompleted,
        title: activationCompleted
          ? '所有权已交给目标端'
          : (!state.activationConfirmationValid ? '需要有效的激活确认' : '执行激活器（写入 + 翻转）'),
      },
      state.activationExecuting ? '正在执行激活器…' : '执行激活器（写入 + 翻转）',
    ),
    h(
      'button',
      {
        className: 'btn',
        type: 'button',
        onClick: writeOnlyActivation,
        disabled: isBusy() || !state.activationConfirmationValid || activationCompleted,
        title: activationCompleted
          ? '所有权已交给目标端'
          : (!state.activationConfirmationValid ? '需要有效的激活确认' : '仅写入目标数据：写栅栏与目标写入，不翻转所有权'),
      },
      state.activationWritingOnly ? '正在写入目标数据…' : '仅写入目标数据（不翻转所有权）',
    ),
    h(
      'button',
      {
        className: 'btn',
        type: 'button',
        onClick: fenceActivation,
        disabled: isBusy() || !state.activationConfirmationValid || activationCompleted || fenceActive,
        title: activationCompleted
          ? '所有权已交给目标端'
          : fenceActive
            ? '源端已处于写栅栏；如需退出请使用“取消写栅栏（恢复活动源端）”'
            : (!state.activationConfirmationValid ? '需要有效的激活确认' : '仅进入写栅栏'),
      },
      state.activationFencing ? '正在进入写栅栏…' : fenceActive ? '已在写栅栏' : '单步：进入写栅栏',
    ),
    h(
      'button',
      {
        className: 'btn',
        type: 'button',
        onClick: claimActivation,
        disabled: isBusy() || !state.activationConfirmation || state.staging?.roleState?.local?.state !== 'fenced' || activationCompleted,
        title: activationCompleted
          ? '所有权已交给目标端'
          : (state.staging?.roleState?.local?.state !== 'fenced' ? '需要源端先进入写栅栏' : '仅完成所有权翻转'),
      },
      state.activationClaiming ? '正在完成所有权翻转…' : '单步：完成所有权翻转',
    ),
    cancelFenceEligible && !releaseEligible
      ? h(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: cancelFence,
            disabled: isBusy(),
            title: '仅当目标端仍为同代次待命、目标 DSH 已停止，且目标端没有工作区文件或目标 DSH 数据写入记录时可用；恢复源端为 active/owner=source、代次不变，清空激活确认且不修改目标端。',
          },
          state.activationCancelling ? '正在取消写栅栏…' : '取消写栅栏（恢复活动源端）',
        )
      : null,
    releaseEligible && !activationCompleted
      ? h(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: releaseFailedFence,
            disabled: isBusy(),
            title: '仅当最近一次激活在写入任何目标文件之前失败、目标端仍为同一代次待命时可用；恢复源端为活动写者，不修改目标端数据或所有权。',
          },
          state.activationReleasing ? '正在解除写栅栏…' : '解除源端写栅栏（未写入目标文件）',
        )
      : null,
  ))
  if (releaseEligible) {
    body.push(h('p', { className: 'card-footnote' }, '最近一次激活在目标工作区文件写入计划阶段失败，未写入任何目标文件，且激活确认可能已过期。修复阻断原因后，可点击“解除源端写栅栏”恢复源端为活动写者，再重新执行激活前准备；该操作不会修改目标端数据或所有权。'))
  }
  body.push(h('p', { className: 'card-footnote' }, '如果源端应用会随 DSH 停止而退出，请在独立终端运行 node src/activate.js --confirm（状态目录、目标地址与连接密钥沿用源端配置）。也可加 --stop-source 让独立执行器在确认目标端待命后停止源端 DSH；必须从不受 DSH 管理的独立终端运行。'))
  if (state.activationExecuteError) {
    body.push(h('p', { className: 'card-footnote' }, `激活器失败：${state.activationExecuteError}`))
  }
  if (state.activationExecuteResult) {
    const result = state.activationExecuteResult
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `激活器已完成：运行 ${result.runId} · 源端 ${result.sourceRoleAfter?.state}/${result.sourceRoleAfter?.owner} · 目标端 ${result.targetRole?.state}/${result.targetRole?.owner} · 代次 ${result.sourceRoleAfter?.generation}`,
    ))
  }
  if (state.activationWriteOnlyError) {
    body.push(h('p', { className: 'card-footnote' }, `仅写入目标数据失败：${state.activationWriteOnlyError}`))
  }
  if (state.activationWriteOnlyResult) {
    const result = state.activationWriteOnlyResult
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `仅写入完成（未翻转所有权）：运行 ${result.runId} · 源端 ${result.sourceRoleAfter?.state}/${result.sourceRoleAfter?.owner} · 目标端 ${result.targetRole?.state}/${result.targetRole?.owner} · 代次 ${result.sourceRoleAfter?.generation}。目标端保持待命，可继续点击“单步：完成所有权翻转”。`,
    ))
  }
  if (state.activationFlipError) {
    body.push(h('p', { className: 'card-footnote' }, `写栅栏/所有权翻转失败：${state.activationFlipError}`))
  }
  if (state.activationFlipResult) {
    body.push(h('p', { className: 'card-footnote' }, state.activationFlipResult))
  }
  if (run) {
    const stepLabels = { pending: '待执行', running: '执行中', done: '完成', failed: '失败', skipped: '已跳过' }
    const stepTones = { pending: 'neutral', running: 'warn', done: 'success', failed: 'error', skipped: 'neutral' }
    body.push(h('p', { className: 'card-footnote' }, `最近运行 ${run.runId ?? '—'} · 开始 ${fmtTime(run.startedAt)} · 模式 ${run.mode === 'write-only' ? '仅写入（未翻转所有权）' : '完整流程'} · 状态 ${activationRunStateLabel(run.state)}`))
    body.push(h(
      'div',
      { className: 'tag-row manifest-meta' },
      ...(run.steps ?? []).map(step => tag(
        `${step.label}：${stepLabels[step.state] ?? step.state ?? '—'}`,
        stepTones[step.state] ?? 'neutral',
        step.error?.message ?? null,
      )),
    ))
  if (run.error) {
      const errorStep = failedStep ?? (run.steps ?? []).find(step => step.key === run.error.step)
      body.push(h('p', { className: 'card-footnote' }, `失败详情：${run.error.message ?? run.error.code}${run.error.step || errorStep?.label ? `（步骤 ${errorStep?.label ?? run.error.step}）` : ''}`))
    }
  }
  if (state.activationReleaseError) {
    body.push(h('p', { className: 'card-footnote' }, `解除源端写栅栏失败：${state.activationReleaseError}`))
  }
  if (state.activationReleaseResult) {
    const released = state.activationReleaseResult
    body.push(h('p', { className: 'card-footnote' }, `已解除源端写栅栏：源端 ${released.roleState?.state}/${released.roleState?.owner} · 代次 ${released.roleState?.generation}。目标端未被修改。可以重新执行激活前准备。`))
  }
  if (state.activationCancelError) {
    body.push(h('p', { className: 'card-footnote' }, `取消写栅栏失败：${state.activationCancelError}`))
  }
  if (state.activationCancelResult) {
    const cancelled = state.activationCancelResult
    body.push(h('p', { className: 'card-footnote' }, `已取消写栅栏：源端 ${cancelled.roleState?.state}/${cancelled.roleState?.owner} · 代次 ${cancelled.roleState?.generation}；当前激活确认已清除，请重新执行激活前准备。目标端未被修改。`))
  }
  return card(
    {
      stage: '06',
      title: '激活执行器（源端编排，目标端写入）与所有权翻转',
      badges,
      note: '由本机源端编排：支持完整流程，或仅写入目标数据（写栅栏、目标端写入工作区文件、目标端写入目标 DSH 数据后停止，不翻转所有权）；两者均需显式确认，任一步失败会停止并保留运行记录。',
    },
    ...body,
  )
}

function renderWorkspaceFilesCard() {
  const plan = state.workspacePlan
  const badges = []
  if (state.workspacePlanLoading) badges.push(badge('盘点中', 'neutral'))
  else if (plan) badges.push(badge(plan.ok ? '盘点完成' : '盘点有提示', plan.ok ? 'success' : 'warn'))
  else badges.push(badge('尚未盘点', 'neutral'))
  if (plan) badges.push(badge(`默认纳入 ${numberFormatter.format(plan.totals.includedFiles)} 个文件`, 'neutral'))
  const body = []
  if (state.workspacePlanError) {
    body.push(h('p', { className: 'card-footnote' }, `盘点失败：${state.workspacePlanError}`))
  }
  if (plan) {
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv('默认纳入', `${numberFormatter.format(plan.totals.includedFiles)} 个文件 · ${fmtBytes(plan.totals.includedBytes)}`),
      kv('可选 _work 目录', `${numberFormatter.format(plan.totals.optionalDirectories)} 个 · ${numberFormatter.format(plan.totals.optionalFiles)} 个文件 · ${fmtBytes(plan.totals.optionalBytes)}；已勾选 ${numberFormatter.format(plan.totals.selectedOptionalDirectories)} 个`),
      kv('已排除', Object.entries(plan.totals.excludedCounts).map(([key, value]) => `${key} ${value}`).join(' · ') || '—'),
      kv('盘点范围', `${numberFormatter.format(plan.workspaces.filter(item => !item.excluded).length)} 个工作区 · 耗时 ${numberFormatter.format(plan.durationMs)} ms`),
    ))
    if (plan.issues?.length) {
      body.push(h('p', { className: 'card-footnote' }, `提示：${plan.issues.map(issue => issue.code).join('、')}`))
    }
    const optionalRows = plan.workspaces.flatMap(workspace =>
      (workspace.optionalDirectories ?? []).map(entry => ({ workspace, entry })))
    if (optionalRows.length) {
      const list = h('div', { className: 'mapping-list' })
      for (const { workspace, entry } of optionalRows) {
        const checkbox = h('input', {
          type: 'checkbox',
          className: 'mapping-checkbox',
          checked: entry.selected,
          'aria-label': `纳入 ${workspace.title} 的 ${entry.name}`,
        })
        checkbox.checked = entry.selected
        checkbox.addEventListener('change', event => toggleWorkspaceOptional(entry.key, event.target.checked))
        list.append(h(
          'label',
          { className: 'mapping-include', style: 'padding:6px 0' },
          checkbox,
          h('span', null, `${workspace.title} · ${entry.name}（${numberFormatter.format(entry.files)} 个文件 / ${fmtBytes(entry.bytes)}）`),
          tag(entry.selected ? '已勾选纳入' : '默认不选', entry.selected ? 'success' : 'warn'),
        ))
      }
      body.push(list)
    }
  }
  body.push(h(
    'div',
    { className: 'manifest-actions' },
    h(
      'button',
      { className: 'btn btn-primary', type: 'button', onClick: scanWorkspacePlan, disabled: isBusy(), title: '只读扫描工作区文件元数据，显示纳入范围与可选 _work；不读取文件内容、不写目标。' },
      state.workspacePlanLoading ? '盘点中…' : (plan ? '重新盘点工作区文件' : '盘点工作区文件'),
    ),
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: syncWorkspaceFiles,
        disabled: isBusy() || state.staging?.online !== true || isStageActionLocked('workspaceSync'),
        title: stageActionLockTitle('workspaceSync', '由本机源端把选中的工作区文件推送到目标暂存；不写目标活动工作区，源端进入写栅栏后会拒绝推送。'),
      },
      state.workspaceSyncing ? '正在推送工作区文件…' : '推送工作区文件到目标暂存',
    ),
    h('span', { className: 'muted small' }, '盘点只读元数据；推送只写目标暂存，不写目标活动工作区，目标端文件由目标端界面或激活器稍后显式写入映射目录。完整镜像包含被 .gitignore 忽略的依赖、构建产物、缓存、临时文件及凭据/私钥；只跳过符号链接/目录联接与特殊文件；_work 默认不选。大目录或大文件传输可能需要数分钟。'),
  ))
  if (state.workspaceSyncError) {
    body.push(h('p', { className: 'card-footnote' }, `工作区文件推送失败：${state.workspaceSyncError}`))
  }
  if (state.workspaceSyncResult) {
    const result = state.workspaceSyncResult
    body.push(h(
      'p',
      { className: 'card-footnote' },
      `工作区文件已推送到目标暂存：${numberFormatter.format(result.files ?? 0)} 个文件 · ${fmtBytes(result.totalBytes ?? 0)} · 新上传 ${numberFormatter.format(result.uploadedObjects ?? 0)} 个对象（${fmtBytes(result.uploadedBytes ?? 0)}）· 复用 ${numberFormatter.format(result.reusedObjects ?? 0)} 个对象。`,
    ))
  }
  return card(
    {
      stage: '03',
      title: '业务工作区文件：源端盘点与推送暂存',
      badges,
      note: '本机源端按完整镜像策略盘点各工作区普通文件，并把选中文件推送到目标暂存：盘点只读元数据，推送不写目标工作区文件。目标端后续由目标端界面或源端激活器写入映射目录；目标端将保存与源端相同的普通文件，请确保两端处在同一信任边界内。',
    },
    ...body,
  )
}

function renderStorageCard() {
  const storage = state.storage
  const badges = []
  if (state.storageLoading) badges.push(badge('读取中', 'neutral'))
  else if (storage) badges.push(badge(`热备目录 ${storage.entries?.length ?? 0} 个`, 'neutral'))
  else badges.push(badge('尚未读取', 'neutral'))
  const body = []
  if (state.storageError) {
    body.push(h('p', { className: 'card-footnote' }, `读取或保存热备目录失败：${state.storageError}`))
  }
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
          tag(entry.origin === 'config' ? '配置文件' : '默认', entry.origin === 'config' ? 'brand' : 'neutral'),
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
      { className: 'btn', type: 'button', onClick: loadStorage, disabled: isBusy(), title: '重新读取当前热备目录配置；只读，不移动已有数据。' },
      state.storageLoading ? '读取中…' : (storage ? '重读热备目录' : '读取热备目录'),
    ),
    h(
      'button',
      { className: 'btn btn-primary', type: 'button', onClick: saveSourceStoragePaths, disabled: isBusy() || !storage || isStageActionLocked('storageConfig'), title: stageActionLockTitle('storageConfig', '保存本机热备目录配置到状态目录的 paths.json，重启源端应用后生效；不会自动迁移已有数据。') },
      state.storageSaving ? '正在保存…' : '保存热备目录配置',
    ),
    h('span', { className: 'muted small' }, '修改写入状态目录的 paths.json，重启源端应用后生效；目录必须为绝对路径。请在进入热备流程前配置。'),
  ))
  if (state.storageResult) {
    body.push(h('p', { className: 'card-footnote' }, state.storageResult))
  }
  return card(
    {
      stage: '01',
      title: '热备目录配置（源端）',
      badges,
      note: '列出源端与热备流程相关的日志等目录；可在进入热备流程前配置到其他磁盘或路径。源端基线/清单等核心状态文件仍在状态目录。',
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

function flowCurrentIndex() {
  if (Number.isInteger(state.staging?.flow?.index)) return state.staging.flow.index
  const localRole = state.staging?.roleState?.local?.state ?? null
  const targetRole = state.staging?.roleState?.target?.state ?? null
  if (targetRole === 'active') return 6
  if (localRole === 'fenced') return 5
  if (state.activationConfirmationValid) return 5
  if (state.preflight?.ready) return 4
  if (state.staging?.online) return 3
  if (state.staging?.configured) return 2
  if (state.data) return 1
  return 0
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

function renderRoadmap() {
  return card(
    {
      title: '流程总览（01–07 阶段）',
      className: 'flow-overview-card',
      badges: [badge('按阶段推进', 'brand')],
      note: '按 01–07 顺序推进：环境、清单、暂存、路径映射、激活前准备与备份、受控激活执行器（写入与所有权翻转）已接入；07 启动目标 DSH 与验证尚未接入，仍需在目标交互式桌面完成。顶部双端时序按源端职责与目标端职责分列；本页是源端界面，目标端写入步骤需在对端界面完成或由本机激活器编排后执行。',
    },
    renderFlowOverview(),
  )
}

function renderFooter(data) {
  return h(
    'footer',
    { className: 'page-footer' },
    data
      ? `DSH 独立暖备 v${data.app.version} · 本机环境只读读取 · 页面仅由本机回环地址提供`
    : 'DSH 独立暖备 · 预览版',
  )
}

function render() {
  const data = state.data
  const main = h('main', { className: 'content' })

  if (state.error) main.append(renderError())
  if (data?.warnings?.length) main.append(renderWarnings(data.warnings))
  if (!data && state.loading) main.append(renderLoading())

  if (data) {
    main.append(renderStats(data))
    main.append(h(
      'div',
      { className: 'grid two-col' },
      renderEnvironmentCard(data),
      renderStorageCard(),
    ))
    main.append(renderWorkspacesCard(data))
    main.append(renderPluginsCard(data))
    main.append(renderSessionsCard(data))
    main.append(renderInventoryCard(data))
    main.append(renderIncrementalCard())
    main.append(renderStagingCard())
    main.append(renderAutoSyncCard())
    main.append(renderWorkspaceFilesCard())
    main.append(renderActivationCard())
    main.append(renderExecutorCard())
    main.append(renderRoadmap())
  }

  main.append(renderFooter(data))
  const lockBanner = renderStageLockBanner()
  const top = [
    renderHeader(data),
    renderRoleIndicator(),
    renderFlowChain(flowCurrentIndex()),
    ...(lockBanner ? [lockBanner] : []),
    renderProgressPanel(),
  ]
  if (data) top.push(renderGlance(data))
  top.push(main)
  top.push(renderBackToTop())
  root.replaceChildren(...top)
  root.setAttribute('aria-busy', isBusy() ? 'true' : 'false')
}

render()
loadAutoSync()
loadEnvironment()
loadBaselineStatus()
loadStagingStatus()
loadStorage()
loadActivationConfirmation().then(() => render())
loadActivationRun().then(() => render())
setInterval(() => {
  if (document.visibilityState === 'visible') loadProgress()
}, 800)
loadProgress()
setInterval(() => {
  if (document.visibilityState === 'visible') loadAutoSync()
}, 3000)
