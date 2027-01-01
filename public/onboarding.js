'use strict'

const el = id => document.getElementById(id)
const elms = {}
const form = {
  role: null,
  displayName: '',
  dshHome: '',
  profile: 'desktop',
  dshExecutable: '',
  paths: {},
}
let appState = null
let initialized = false
let busy = false
let actionError = null
let redirecting = false
let lastDiscoverySignature = null
let pollTimer = null
const CONNECTION_MESSAGE = '与配对服务的连接暂时中断，正在重试…'
const DEFAULT_PAGE_TITLE = 'DSH 独立暖备 · 首次配对'
const DEFAULT_HERO_TITLE = '首次配对'
const DEFAULT_HERO_SUBTITLE = '同一局域网内，两端一起开始广播、分别确认，应用会自动建立加密连接并启动对应角色。长期连接密钥不会进入广播包。'
const HISTORY_HERO_SUBTITLE = '这台电脑已经拥有角色状态和/或配对配置。它会以现有角色加入本次配对，不会重置角色状态或自动迁移所有权；确认后只更新对端地址和连接密钥。'

function roleLabel(role) {
  return role === 'source' ? '节点 A（源端机器）' : role === 'target' ? '节点 B（目标机器）' : '未选择'
}

function terminalKindLabel(kind) {
  return kind === 'historical' ? '历史终端' : '全新终端'
}

function roleStateLabel(state) {
  if (state === 'active') return '活动写者'
  if (state === 'fenced') return '写栅栏'
  if (state === 'standby') return '待命'
  if (state === 'activating') return '接管中'
  return state || '未知状态'
}

function ownerLabel(owner) {
  if (owner === 'source') return '源端'
  if (owner === 'target') return '目标端'
  return '未知'
}

function roleStateDescription(role, roleState) {
  if (!roleState) return null
  return `${roleLabel(role)} · ${roleStateLabel(roleState.state)} · 写者为${ownerLabel(roleState.owner)} · 代次 ${roleState.generation}`
}

function terminalKindTag(kind) {
  return tag(terminalKindLabel(kind), kind === 'historical' ? 'tag tag-warn' : 'tag tag-muted')
}

function roleTag(role, extra = '') {
  const text = roleLabel(role)
  const tone = role === 'source' ? 'tag-brand' : role === 'target' ? 'tag-success' : 'tag-muted'
  return tag(text, `${tone}${extra ? ` ${extra}` : ''}`)
}

function tag(text, className = 'tag') {
  return h('span', { className }, text)
}

function h(tagName, props = {}, ...children) {
  if (props === null || typeof props !== 'object' || Array.isArray(props) || props instanceof Node) {
    if (props !== null && props !== undefined) children.unshift(props)
    props = {}
  }
  const node = document.createElement(tagName)
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'className') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key === 'disabled' || key === 'hidden') node[key] = Boolean(value)
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value)
    } else if (value === true) node.setAttribute(key, '')
    else node.setAttribute(key, String(value))
  }
  const append = child => {
    if (child === null || child === undefined || child === false) return
    if (Array.isArray(child)) {
      for (const item of child) append(item)
      return
    }
    if (child instanceof Node) node.appendChild(child)
    else node.appendChild(document.createTextNode(String(child)))
  }
  for (const child of children) append(child)
  return node
}

function actionButton(label, className, action, options = {}) {
  return h('button', {
    type: 'button',
    className: `btn ${className}`,
    disabled: busy || options.disabled === true,
    title: options.title ?? null,
    onClick: event => {
      event.preventDefault()
      if (!busy) void action()
    },
  }, label)
}

function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function shortId(value) {
  const text = typeof value === 'string' ? value : ''
  return text.length > 8 ? text.slice(0, 8) : text
}

function setActionError(message) {
  actionError = message || null
}

function noticeClass(tone) {
  if (tone === 'warn') return 'notice notice-warn'
  if (tone === 'error') return 'notice notice-error'
  if (tone === 'success') return 'notice notice-success'
  return 'notice'
}

function initializeForm(state) {
  const defaults = state.defaults ?? {}
  const local = state.local ?? {}
  form.role = state.terminal?.fixedRole ?? local.role ?? state.role ?? null
  form.displayName = local.displayName ?? defaults.displayName ?? ''
  form.dshHome = local.dshHome ?? defaults.dshHome ?? ''
  form.profile = local.profile ?? defaults.profile ?? 'desktop'
  form.dshExecutable = local.dshExecutable ?? defaults.dshExecutable ?? ''
  form.paths = {}
  for (const entry of state.localPaths?.entries ?? []) {
    form.paths[entry.key] = entry.path
  }
  renderLocalPathFields(state)
  initialized = true
  const values = [
    [elms.inputName, form.displayName],
    [elms.inputDshHome, form.dshHome],
    [elms.inputProfile, form.profile],
    [elms.inputExecutable, form.dshExecutable],
  ]
  for (const [input, value] of values) input.value = value ?? ''
  updateSetupFields()
}

function renderLocalPathFields(state) {
  const container = elms.localPathsFields
  if (!container) return
  container.replaceChildren()
  for (const entry of state.localPaths?.entries ?? []) {
    const id = `input-path-${entry.key}`
    const input = document.createElement('input')
    input.id = id
    input.type = 'text'
    input.autocomplete = 'off'
    input.spellcheck = false
    input.value = form.paths[entry.key] ?? entry.path
    input.disabled = busy
    input.addEventListener('input', event => {
      form.paths[entry.key] = event.target.value
    })
    const hint = document.createElement('p')
    hint.className = 'hint'
    hint.textContent = `${entry.path === entry.defaultPath ? '默认位置' : '自定义位置'}${entry.exists === false ? '；目录尚不存在，保存后会使用此路径' : ''}`
    const field = document.createElement('div')
    field.className = 'field'
    const label = document.createElement('label')
    label.htmlFor = id
    label.textContent = entry.label
    field.append(label, input, hint)
    container.append(field)
  }
}

function updateSetupFields() {
  const fixedRole = appState?.terminal?.fixedRole ?? null
  if (fixedRole) form.role = fixedRole
  const role = form.role
  elms.roleSource.classList.toggle('is-selected', role === 'source')
  elms.roleTarget.classList.toggle('is-selected', role === 'target')
  elms.roleSource.setAttribute('aria-pressed', role === 'source' ? 'true' : 'false')
  elms.roleTarget.setAttribute('aria-pressed', role === 'target' ? 'true' : 'false')
  elms.roleSource.disabled = busy || Boolean(fixedRole)
  elms.roleTarget.disabled = busy || Boolean(fixedRole)
  elms.sourceProfileField.hidden = role !== 'source'
  elms.targetExecutableField.hidden = !role
  if (elms.executableHint && appState?.defaults) {
    elms.executableHint.textContent = appState.defaults.executableDetected
      ? '已自动检测到 DSH 可执行文件；如不正确可以手动修改。'
      : '未自动检测到可执行文件；建议填写完整路径，尤其是 DSH 安装在非默认目录时。'
  }
  if (elms.terminalNote) {
    const terminal = appState?.terminal
    if (terminal?.kind === 'historical') {
      elms.terminalNote.hidden = false
      elms.terminalNote.textContent = terminal.warnings?.[0]?.message
        ?? `历史终端：本机角色固定为${roleLabel(terminal.fixedRole)}，代次 ${terminal.roleState?.generation ?? '未知'}。重新配对不会重置角色状态。`
    } else {
      elms.terminalNote.hidden = true
      elms.terminalNote.textContent = ''
    }
  }
  elms.btnStart.disabled = busy || !role
  if (elms.btnSavePaths) elms.btnSavePaths.disabled = busy
  if (elms.localPathsStatus) {
    elms.localPathsStatus.textContent = appState?.localPathsConfigured
      ? '本机目录已保存并固定；配对后由 active 面板查看和清理。'
      : '请先保存本机目录，之后才能开始广播配对邀请。'
  }
}

function acceptState(next) {
  if (!next) return
  appState = next
  updatePageCopy(next)
  if (!initialized) initializeForm(next)
}

function updatePageCopy(state) {
  const historical = state.terminal?.kind === 'historical'
  document.title = historical ? 'DSH 独立暖备 · 历史终端配对' : DEFAULT_PAGE_TITLE
  if (elms.pageTitle) elms.pageTitle.textContent = historical ? '历史终端配对' : DEFAULT_HERO_TITLE
  if (elms.pageSubtitle) elms.pageSubtitle.textContent = historical ? HISTORY_HERO_SUBTITLE : DEFAULT_HERO_SUBTITLE
  if (elms.setupTitle) elms.setupTitle.textContent = historical ? '确认本机角色与启动设置' : '先选这台电脑的角色'
}

function renderNotices() {
  if (!appState) {
    elms.actionError.hidden = true
    elms.notice.hidden = false
    elms.notice.className = actionError ? 'notice notice-error' : 'notice'
    elms.notice.textContent = actionError || '正在连接本机配对服务…'
    return
  }
  if (appState.paired) {
    elms.notice.hidden = true
    elms.actionError.hidden = true
    return
  }
  const notice = appState.notice
  if (notice && notice.message) {
    elms.notice.hidden = false
    elms.notice.className = noticeClass(notice.tone)
    elms.notice.textContent = notice.message
  } else {
    elms.notice.hidden = true
    elms.notice.textContent = ''
  }
  if (actionError) {
    elms.actionError.hidden = false
    elms.actionError.textContent = actionError
  } else {
    elms.actionError.hidden = true
    elms.actionError.textContent = ''
  }
}

function render() {
  if (!appState) {
    elms.setupView.hidden = true
    elms.discoveryView.hidden = true
    elms.pairedView.hidden = true
    renderNotices()
    return
  }
  renderNotices()
  if (appState.paired) {
    elms.setupView.hidden = true
    elms.discoveryView.hidden = true
    elms.pairedView.hidden = false
    lastDiscoverySignature = null
    renderPaired()
    if (appState.redirectTo && !redirecting) {
      redirecting = true
      window.location.replace(appState.redirectTo)
    }
    return
  }
  elms.pairedView.hidden = true
  const showDiscovery = Boolean(appState.discovery?.active || appState.pairing || (appState.incomingRequests?.length ?? 0) > 0)
  if (showDiscovery) {
    elms.setupView.hidden = true
    elms.discoveryView.hidden = false
    renderDiscoveryHeader()
    renderDiscoveryContent()
    updateCountdowns()
  } else {
    elms.setupView.hidden = false
    elms.discoveryView.hidden = true
    lastDiscoverySignature = null
    updateSetupFields()
    updateCountdowns()
  }
}

function renderDiscoveryHeader() {
  const state = appState
  const role = state.role
  const pairing = state.pairing
  let title = '正在配对'
  let subtitle = ''
  if (role === 'source') {
    if (pairing) {
      if (pairing.committing) {
        title = '正在完成配对'
        subtitle = '正在保存配置并启动应用，请稍候。'
      } else if (pairing.stage === 'accepted') {
        title = '核对验证码'
        subtitle = '目标端已接受请求。确认两台设备显示相同验证码后完成配对。'
      } else {
        title = '等待目标端确认'
        subtitle = '请求已发送。请让目标端在它的页面上接受这次配对请求。'
      }
    } else if (state.discovery.active) {
      title = '选择一台目标端'
      subtitle = '在下面的目标端列表中选择对端并发起配对。'
    } else {
      title = '广播已停止'
      subtitle = '需要再次配对时，请回到第一步重新开始广播。'
    }
  } else {
    if (state.acceptedRequestId) {
      title = '等待源端最终确认'
      subtitle = '本机已接受验证码匹配的请求，等待源端完成最后确认。'
    } else if ((state.incomingRequests?.length ?? 0) > 0) {
      title = '核对配对请求'
      subtitle = '确认请求来自你认识的终端，并且两端验证码一致后再接受。'
    } else if (state.discovery.active) {
      title = '等待源端发起配对'
      subtitle = '在源端选择这台目标端并发起配对后，请求会显示在下面。'
    } else {
      title = '广播已停止'
      subtitle = '需要再次接收配对请求时，请回到第一步重新开始广播。'
    }
  }
  elms.discoveryTitle.textContent = title
  elms.discoverySubtitle.textContent = subtitle
  const terminal = state.terminal
  const roleText = terminal?.kind === 'historical'
    ? `${roleLabel(role)} · 历史终端${terminal.roleState ? ` · ${roleStateLabel(terminal.roleState.state)} · 代次 ${terminal.roleState.generation}` : ''}`
    : `${roleLabel(role)} · 全新终端`
  elms.discoveryRole.textContent = roleText
  elms.discoveryRole.title = state.displayName || ''
  elms.discoveryRole.className = role === 'source' ? 'tag tag-brand' : 'tag tag-success'
  elms.btnStop.hidden = !state.discovery?.active
  elms.btnStop.disabled = busy
}

function emptyState(title, text) {
  return h('div', { className: 'empty-state' },
    h('strong', { text: title }),
    h('p', { text }))
}

function codeBox(label, code, hint) {
  return h('div', { className: 'code-box' },
    h('span', { className: 'code-box-label', text: label }),
    h('span', { className: 'code', text: code }),
    h('p', { className: 'code-hint', text: hint }))
}

function renderSourcePairingCard(pairing) {
  const accepted = pairing.stage === 'accepted'
  const classes = ['pairing-card']
  if (accepted) classes.push('is-accepted')
  if (pairing.error) classes.push('is-error')
  const statusTone = pairing.targetCommitted
    ? 'tag-warn'
    : pairing.committing
      ? 'tag-muted'
      : accepted
        ? 'tag-success'
        : 'tag-warn'
  const statusText = pairing.targetCommitted
    ? 'tag-warn'
    : accepted
      ? (pairing.committing ? '正在配对' : '已接受')
      : '等待确认'
  let text
  if (pairing.targetCommitted) {
    text = '目标端已记录这次配对，请再次点击“确认配对”完成本机保存。'
  } else if (pairing.committing) {
    text = '正在完成配对并保存本机配置…'
  } else if (accepted) {
    text = '目标端已接受。请确认两台设备显示相同的验证码，然后点击“确认配对”。'
  } else {
    text = '配对请求已发出，等待目标端接受。请在目标端屏幕上核对同一个验证码。'
  }
  const actions = []
  if (accepted && !pairing.committing) {
    actions.push(actionButton('验证码一致，确认配对', 'btn-primary', () => postAction('/api/onboarding/confirm', {})))
  }
  if (!pairing.committing) {
    actions.push(actionButton('取消请求', 'btn-secondary', () => postAction('/api/onboarding/cancel', {})))
  }
  const targetState = roleStateDescription('target', pairing.target?.roleState)
  const historicalTarget = pairing.target?.terminalKind === 'historical'
  return h('div', { className: classes.join(' ') },
    h('div', { className: 'pairing-head' },
      h('h3', null, `与目标端 ${pairing.target?.displayName || ''} 配对`),
      h('div', { className: 'pairing-tags' },
        terminalKindTag(pairing.target?.terminalKind),
        tag(statusText, statusTone))),
    h('p', { className: 'pairing-target' },
      `目标端地址：${pairing.target?.address || '未知'} · 邀请 ${shortId(pairing.target?.deviceId)}${targetState ? ` · ${targetState}` : ''}`),
    historicalTarget
      ? h('p', { className: 'pairing-note' }, '对方是历史终端。重新配对会替换它原有的对端地址和连接密钥；请确认旧对端已停止写入或不再使用。')
      : null,
    codeBox('一次性验证码', pairing.verificationCode, '两台设备必须显示完全相同的验证码。请勿在聊天、截图或公开页面中分享。'),
    h('p', { className: 'pairing-status' },
      pairing.committing ? h('span', { className: 'spinner', 'aria-hidden': 'true' }) : null,
      text),
    pairing.error ? h('p', { className: 'pairing-error', text: pairing.error }) : null,
    h('div', { className: 'pairing-actions' },
      actions,
      h('span', { 'data-countdown': 'pairing', className: 'muted' })))
}

function candidateCard(candidate, localRole) {
  const compatible = candidate.compatible === true
  const canRequest = localRole === 'source' && candidate.role === 'target' && compatible && candidate.address
  let side = null
  if (localRole === 'source') {
    if (canRequest) {
      side = actionButton('选择并请求配对', 'btn-primary btn-small', () => postAction('/api/onboarding/request', {
        targetSessionId: candidate.sessionId,
      }), { title: '向这台目标端发送加密配对请求。' })
    } else if (!compatible) {
      side = tag('不能配对', 'tag tag-warn')
    } else if (!candidate.address) {
      side = tag('地址不可用', 'tag tag-warn')
    } else {
      side = tag('不能配对', 'tag tag-warn')
    }
  } else if (compatible && candidate.address) {
    side = tag('等待源端发起', 'tag tag-muted')
  } else if (!compatible) {
    side = tag('不能配对', 'tag tag-warn')
  } else {
    side = tag('地址不可用', 'tag tag-warn')
  }
  const stateDescription = roleStateDescription(candidate.role, candidate.roleState)
  const blocker = !compatible ? candidate.compatibility?.blockers?.[0]?.message ?? null : null
  return h('div', { className: 'candidate' },
    h('div', { className: 'candidate-main' },
      h('div', { className: 'candidate-title' },
        h('strong', { text: candidate.displayName }),
        roleTag(candidate.role),
        terminalKindTag(candidate.terminalKind)),
      h('div', { className: 'candidate-meta' },
        h('span', null, `地址 ${candidate.address || '未知'}`),
        h('span', null, `邀请 ${shortId(candidate.sessionId)}`),
        stateDescription ? h('span', null, stateDescription) : null),
      blocker ? h('div', { className: 'candidate-note', text: blocker }) : null),
    h('div', { className: 'candidate-side' }, side))
}

function renderCandidateSection(localRole) {
  const candidates = appState.candidates ?? []
  const title = localRole === 'source' ? '同一局域网内的目标端' : '发现的源端终端'
  const nodes = [
    h('div', { className: 'section-head' },
      h('h3', { text: title }),
      h('span', { className: 'muted', text: `发现 ${candidates.length} 台` })),
  ]
  if (candidates.length === 0) {
    nodes.push(emptyState(
      localRole === 'source' ? '还没有发现目标端' : '还没有发现源端',
      localRole === 'source'
        ? '请确认目标端已启动首次配对、开始广播，并且两端处于同一 Wi-Fi/网段且防火墙允许发现。'
        : '请让源端启动首次配对并开始广播；同一 Wi-Fi/网段内的终端才会互相发现。'))
  } else {
    nodes.push(h('div', { className: 'candidate-list' },
      candidates.map(candidate => candidateCard(candidate, localRole))))
  }
  return nodes
}

function requestCard(request) {
  const pending = request.status === 'pending'
  const accepted = request.status === 'accepted'
  const classes = ['request-card']
  if (accepted) classes.push('is-accepted')
  if (request.committing) classes.push('is-committing')
  let statusTag
  if (pending) statusTag = tag('待确认', 'tag tag-warn')
  else if (request.committing) statusTag = tag('正在保存…', 'tag tag-muted')
  else statusTag = tag('已接受，等待源端最终确认', 'tag tag-success')
  const sourceStateDescription = roleStateDescription('source', request.source?.roleState)
  const actions = []
  if (pending) {
    actions.push(actionButton('接受并继续', 'btn-primary btn-small', () => postAction('/api/onboarding/accept', {
      requestId: request.requestId,
    }), { title: '接受后本机将停止广播，并等待源端核对验证码后完成最终确认。' }))
    actions.push(actionButton('拒绝', 'btn-secondary btn-small', () => postAction('/api/onboarding/reject', {
      requestId: request.requestId,
    })))
  } else if (accepted && !request.committing) {
    actions.push(actionButton('取消请求', 'btn-secondary btn-small', () => postAction('/api/onboarding/reject', {
      requestId: request.requestId,
    })))
  }
  return h('div', { className: classes.join(' ') },
    h('div', { className: 'request-main' },
      h('div', { className: 'request-title' },
        h('strong', { text: request.source?.displayName || '未知终端' }),
        terminalKindTag(request.source?.terminalKind),
        statusTag),
      h('div', { className: 'request-meta' },
        h('span', null, `来源 ${request.source?.address || '未知地址'}`),
        sourceStateDescription ? h('span', null, sourceStateDescription) : null,
        h('span', { 'data-countdown': `request:${request.requestId}` })),
      codeBox('一次性验证码', request.verificationCode, '请与源端屏幕上的验证码核对；不一致或不确定时请拒绝。')),
    h('div', { className: 'request-actions' }, actions))
}

function renderIncomingRequests() {
  const requests = appState.incomingRequests ?? []
  const nodes = [
    h('div', { className: 'section-head' },
      h('h3', null, '收到的配对请求'),
      h('span', { className: 'muted', text: `${requests.length} 个` })),
  ]
  if (requests.length === 0) {
    nodes.push(emptyState(
      '还没有收到配对请求',
      '让源端在它的配对页面选择本机并发起请求。请求到达后会显示在此处，接受后还需要源端进行最终确认。'))
  } else {
    nodes.push(h('div', { className: 'request-list' }, requests.map(requestCard)))
  }
  return nodes
}

function buildDiscoverySignature() {
  const state = appState
  const pairing = state.pairing
  return JSON.stringify({
    role: state.role,
    active: state.discovery?.active === true,
    pairing: pairing
      ? {
          stage: pairing.stage,
          committing: pairing.committing,
          targetCommitted: pairing.targetCommitted,
          target: pairing.target,
          code: pairing.verificationCode,
          error: pairing.error,
        }
      : null,
    requests: (state.incomingRequests ?? []).map(request => [
      request.requestId,
      request.source?.displayName,
      request.source?.address,
      request.source?.terminalKind,
      request.source?.roleState,
      request.status,
      request.committing,
      request.verificationCode,
    ]),
    candidates: (state.candidates ?? []).map(candidate => [
      candidate.sessionId,
      candidate.role,
      candidate.displayName,
      candidate.address,
      candidate.compatible,
      candidate.terminalKind,
      candidate.roleState,
      candidate.compatibility?.blockers?.map(item => item.message) ?? [],
    ]),
    accepted: state.acceptedRequestId,
  })
}

function renderDiscoveryContent() {
  const signature = buildDiscoverySignature()
  if (signature === lastDiscoverySignature) {
    updateCountdowns()
    return
  }
  lastDiscoverySignature = signature
  const state = appState
  let nodes = []
  if (state.role === 'source') {
    if (state.pairing) {
      nodes = [renderSourcePairingCard(state.pairing)]
    } else {
      nodes = renderCandidateSection('source')
    }
  } else if (state.role === 'target') {
    nodes = [
      ...renderIncomingRequests(),
      ...renderCandidateSection('target'),
    ]
  }
  if (state.terminal?.kind === 'historical') {
    const warning = state.terminal.warnings?.[0]?.message
      ?? '本机是历史终端，重新配对会替换现有对端和连接密钥。'
    nodes.unshift(h('div', { className: 'notice notice-warn', role: 'note' }, warning))
  }
  elms.discoveryContent.replaceChildren(...nodes)
  updateCountdowns()
}

function updateCountdowns() {
  if (!appState) return
  if (appState.discovery?.active) {
    elms.broadcastCountdown.hidden = false
    elms.broadcastCountdown.textContent = `广播剩余 ${formatRemaining(appState.discovery.remainingMs)}（到时会自动停止）`
  } else {
    elms.broadcastCountdown.hidden = true
    elms.broadcastCountdown.textContent = ''
  }
  for (const node of elms.discoveryContent.querySelectorAll('[data-countdown]')) {
    const key = node.getAttribute('data-countdown') ?? ''
    let remaining = null
    if (key === 'pairing') remaining = appState.pairing?.expiresInMs ?? null
    else if (key.startsWith('request:')) {
      const requestId = key.slice('request:'.length)
      remaining = (appState.incomingRequests ?? []).find(request => request.requestId === requestId)?.expiresInMs ?? null
    }
    node.textContent = remaining === null ? '' : `剩余 ${formatRemaining(remaining)}`
  }
}

function renderPaired() {
  const state = appState
  const role = roleLabel(state.role)
  const peerName = state.setup?.peer?.displayName
  let message = state.notice?.message || `配对完成，正在启动${role}应用…`
  if (state.paired) {
    message = `本机角色：${role}${peerName ? `；对端：${peerName}` : ''}。${message}`
  }
  elms.pairedMessage.textContent = message
  if (state.launchError) {
    elms.pairedError.hidden = false
    elms.pairedError.textContent = state.launchError
    elms.pairedHint.textContent = '配对结果已保存在本机。请先确认两端应用都已启动，然后关闭本页面并再次双击桌面入口。'
  } else {
    elms.pairedError.hidden = true
    elms.pairedError.textContent = ''
    elms.pairedHint.textContent = '应用界面会自动打开。之后可直接双击桌面入口启动；首次进入后请按 01–07 流程完成路径映射、Provider 配置与同步。'
  }
}

function schedulePoll(delay = 700) {
  if (redirecting) return
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = setTimeout(() => {
    pollTimer = null
    void refresh()
  }, delay)
}

async function refresh() {
  if (redirecting) return
  if (busy) {
    schedulePoll(200)
    return
  }
  try {
    const response = await fetch('/api/onboarding/state', {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok || !payload?.state) throw new Error('invalid state response')
    if (actionError === CONNECTION_MESSAGE) actionError = null
    acceptState(payload.state)
    render()
  } catch {
    actionError = CONNECTION_MESSAGE
    render()
  }
  schedulePoll(700)
}

async function postAction(route, body) {
  if (busy) return
  busy = true
  actionError = null
  document.body.classList.add('is-busy')
  updateSetupFields()
  try {
    const response = await fetch(route, {
      method: 'POST',
      cache: 'no-store',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      actionError = payload?.message || `操作失败（HTTP ${response.status}）。`
    } else if (payload?.state) {
      acceptState(payload.state)
    }
  } catch (error) {
    actionError = `无法连接本机配对服务：${error instanceof Error ? error.message : String(error)}`
  } finally {
    busy = false
    document.body.classList.remove('is-busy')
    render()
    schedulePoll(0)
  }
}

function startPairing() {
  if (busy) return
  if (!form.role) {
    actionError = '请先选择本机是源端还是目标端。'
    render()
    return
  }
  const displayName = form.displayName.trim()
  const dshHome = form.dshHome.trim()
  if (!displayName) {
    actionError = '请填写本机显示名称。'
    render()
    return
  }
  if (!dshHome) {
    actionError = '请填写本机 DSH 数据目录。'
    render()
    return
  }
  if (form.role === 'source' && !form.profile.trim()) {
    actionError = '请填写 DSH Profile 名称。'
    render()
    return
  }
  if (!appState?.localPathsConfigured) {
    actionError = '请先点击“保存本机目录配置”，再开始广播配对邀请。'
    render()
    return
  }
  const body = {
    role: form.role,
    displayName,
    dshHome,
    ...(form.role === 'source' ? { profile: form.profile.trim() } : {}),
    ...(form.dshExecutable.trim() ? { dshExecutable: form.dshExecutable.trim() } : {}),
  }
  void postAction('/api/onboarding/start', body)
}

function saveLocalPaths() {
  if (busy) return
  actionError = null
  const paths = {}
  for (const entry of appState?.localPaths?.entries ?? []) {
    const value = form.paths[entry.key]
    if (typeof value === 'string' && value.trim()) paths[entry.key] = value.trim()
  }
  void postAction('/api/onboarding/paths', { paths })
}

function chooseRole(role) {
  if (busy) return
  if (appState?.terminal?.fixedRole) return
  form.role = role
  actionError = null
  render()
}

function bindInput(key, field) {
  elms[key].addEventListener('input', event => {
    form[field] = event.target.value
  })
}

function init() {
  for (const id of [
    'notice', 'action-error', 'setup-view', 'discovery-view', 'paired-view',
    'role-source', 'role-target', 'input-name', 'input-dsh-home', 'input-profile',
    'input-executable', 'source-profile-field', 'target-executable-field',
    'executable-hint', 'terminal-note', 'page-title', 'page-subtitle', 'setup-title',
    'btn-start', 'discovery-title', 'discovery-subtitle',
    'discovery-role', 'btn-stop', 'broadcast-countdown', 'discovery-content',
    'paired-message', 'paired-error', 'paired-hint', 'local-paths-fields',
    'btn-save-paths', 'local-paths-status',
  ]) {
    const camel = id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
    elms[camel] = el(id)
  }
  bindInput('inputName', 'displayName')
  bindInput('inputDshHome', 'dshHome')
  bindInput('inputProfile', 'profile')
  bindInput('inputExecutable', 'dshExecutable')
  elms.roleSource.addEventListener('click', () => chooseRole('source'))
  elms.roleTarget.addEventListener('click', () => chooseRole('target'))
  elms.btnStart.addEventListener('click', () => startPairing())
  elms.btnSavePaths?.addEventListener('click', () => saveLocalPaths())
  elms.btnStop.addEventListener('click', () => { void postAction('/api/onboarding/stop', {}) })
  for (const input of [elms.inputName, elms.inputDshHome, elms.inputProfile, elms.inputExecutable]) {
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault()
        startPairing()
      }
    })
  }
  render()
  void refresh()
}

init()
