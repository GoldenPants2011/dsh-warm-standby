const root = document.querySelector('#app')

const state = {
  loading: false,
  saving: false,
  data: null,
  error: null,
  notice: null,
  draft: {},
  excluded: new Set(),
  workspacePreview: null,
  flowGates: null,
}

const MODE_LABELS = {
  mapped: '已映射',
  mapped_missing_target: '目标目录不存在',
  identity: '同路径可用',
  unmapped: '未配置',
  missing_source_path: '源路径缺失',
  excluded: '已排除（不纳入热备）',
}

const MODE_TONES = {
  mapped: 'success',
  mapped_missing_target: 'warn',
  identity: 'success',
  unmapped: 'warn',
  missing_source_path: 'warn',
  excluded: 'warn',
}

function mappingModeLabel(item, draftValue, isExcluded) {
  if (isExcluded) return MODE_LABELS.excluded
  if (item.mode === 'unmapped' && draftValue && draftValue === item.sourcePath) {
    return '未配置（已预填原路径）'
  }
  return MODE_LABELS[item.mode] ?? item.mode
}

function workspacePreviewText(preview) {
  if (!preview) return '—'
  if (preview.ok) {
    return `workspace.json 中 ${preview.summary?.mappedWorkspaces ?? 0}/${preview.summary?.totalWorkspaces ?? 0} 个工作区路径可重写`
  }
  if (preview.error) return `不可用：${preview.error.message}`
  if (preview.summary) {
    return `已就绪 ${preview.summary.mappedWorkspaces ?? 0}/${preview.summary.totalWorkspaces ?? 0}，${preview.summary.unresolvedWorkspaces ?? 0} 个工作区待映射或目录缺失`
  }
  return '未就绪'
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

function badge(text, tone = 'neutral') {
  return h('span', { className: `badge badge-${tone}` }, text)
}

function tag(text, tone = 'neutral') {
  return h('span', { className: `tag tag-${tone}` }, text)
}

function fmtTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleString('zh-CN', { hour12: false })
}

function card({ title, badges = [], note = null }, ...body) {
  return h(
    'section',
    { className: 'card' },
    h(
      'div',
      { className: 'card-head' },
      h(
        'div',
        { className: 'card-heading' },
        h('h2', { className: 'card-title' }, title),
        note ? h('p', { className: 'card-note' }, note) : null,
      ),
      badges.length > 0 ? h('div', { className: 'card-badges' }, badges) : null,
    ),
    body,
  )
}

function kv(label, ...value) {
  return h(
    'div',
    { className: 'kv-row' },
    h('span', { className: 'kv-label' }, label),
    h('div', { className: 'kv-value' }, value),
  )
}

function fillDraft(workspaces) {
  const next = {}
  for (const item of workspaces ?? []) next[item.workspaceId] = item.prefillTargetPath ?? ''
  state.draft = next
  state.excluded = new Set(
    (workspaces ?? []).filter(item => item.excluded === true).map(item => item.workspaceId),
  )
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

async function loadMapping() {
  if (state.loading || state.saving) return
  state.loading = true
  state.error = null
  render()
  try {
    const response = await fetch('/api/target/path-mapping', { cache: 'no-store' })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `路径映射读取失败（HTTP ${response.status}）。`)
    }
    state.data = payload.pathMapping
    state.workspacePreview = payload.workspacePreview ?? null
    state.flowGates = payload.flowGates ?? null
    fillDraft(state.data?.workspaces)
    state.notice = null
  } catch (error) {
    state.error = error?.message ?? String(error)
  } finally {
    state.loading = false
    render()
  }
}

async function saveMapping() {
  if (state.saving || state.loading || !state.data) return
  state.saving = true
  state.error = null
  state.notice = null
  render()
  try {
    const mappings = {}
    for (const item of state.data.workspaces ?? []) {
      mappings[item.workspaceId] = state.draft[item.workspaceId] ?? ''
    }
    const excludedWorkspaceIds = [...state.excluded]
    const response = await fetch('/api/target/path-mapping', {
      method: 'PUT',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mappings, excludedWorkspaceIds }),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      throw new Error(payload?.message ?? `路径映射保存失败（HTTP ${response.status}）。`)
    }
    state.data = payload.pathMapping
    state.workspacePreview = payload.workspacePreview ?? null
    state.flowGates = payload.flowGates ?? state.flowGates
    fillDraft(state.data?.workspaces)
    state.notice = state.workspacePreview?.ok
      ? `路径映射已保存到 path-mapping.json；workspace.json 映射预览已就绪（${state.workspacePreview.summary?.mappedWorkspaces ?? 0}/${state.workspacePreview.summary?.totalWorkspaces ?? 0}${state.workspacePreview.summary?.excludedWorkspaces ? `，已排除 ${state.workspacePreview.summary.excludedWorkspaces}` : ''}）`
      : '路径映射已保存到 path-mapping.json；workspace.json 映射预览仍有未就绪项'
  } catch (error) {
    state.error = error?.message ?? String(error)
  } finally {
    state.saving = false
    render()
  }
}

function resetDraft() {
  if (!state.data) return
  fillDraft(state.data.workspaces)
  state.notice = '已恢复到最近保存的配置'
  state.error = null
  render()
}

function renderHeader() {
  return h(
    'header',
    { className: 'page-header' },
    h(
      'div',
      { className: 'title-block' },
      h(
        'div',
        { className: 'title-row' },
        h('h1', { className: 'page-title' }, 'DSH 独立暖备 · 路径映射'),
        badge('目标端本机配置', 'brand'),
        badge('path-mapping.json', 'neutral'),
      ),
      h(
        'p',
        { className: 'page-subtitle' },
        '按工作区把源端路径映射到本机（目标端）目录 · 只修改接收端配置文件，不修改活动 DSH 数据',
      ),
    ),
    h(
      'div',
      { className: 'header-actions' },
      badge(
        state.error
          ? '配置读取失败'
          : state.flowGates?.actions?.mappingEdit?.locked === true
            ? '流程阶段锁定'
            : state.saving ? '正在保存' : '本机配置可编辑',
        state.error
          ? 'error'
          : state.flowGates?.actions?.mappingEdit?.locked === true
            ? 'warn'
            : state.saving ? 'neutral' : 'success',
      ),
      h(
        'button',
        { className: 'btn', type: 'button', onClick: () => window.location.assign('/'), title: '返回目标端总览页；本页未保存的修改不会自动保存。' },
        '返回目标总览',
      ),
    ),
  )
}

function renderMappingCard(data) {
  const summary = data.summary ?? {}
  const duplicateTitles = duplicateWorkspaceTitles(data.workspaces ?? [])
  const mappingLock = state.flowGates?.actions?.mappingEdit ?? null
  const mappingLocked = mappingLock?.locked === true
  const badges = []
  if (data.error) badges.push(badge('配置文件不可用', 'error'))
  else if (data.configExists) badges.push(badge('配置文件已保存', 'success'))
  else badges.push(badge('尚无配置文件', 'neutral'))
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
  const workspacePreview = state.workspacePreview
  if (workspacePreview?.summary) {
    badges.push(badge(
      `workspace 重写 ${workspacePreview.summary.mappedWorkspaces ?? 0}/${workspacePreview.summary.totalWorkspaces ?? 0}`,
      workspacePreview.ok ? 'success' : 'warn',
    ))
  } else if (workspacePreview?.error) {
    badges.push(badge('workspace 预览不可用', 'warn'))
  }

  const body = []
  if (data.error) {
    body.push(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, '路径映射配置不可用'),
        h('p', null, data.error.message ?? data.error.code),
        h('p', null, '请直接修正接收端状态目录中的 path-mapping.json，或保存一次有效映射覆盖。'),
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
          `${duplicateTitles.map(group => `“${group.title}” ${group.count} 个`).join('、')}：它们是不同工作区（源路径不同），路径映射按工作区 ID 分别保存。需要纳入热备的请分别填写本机目标路径，不能合并或互相覆盖；不需要纳入的可取消勾选排除，不要求填写目标路径。`,
        ),
        h('p', null, '下方带“同名工作区”标签的行请分别核对源路径与本机目标路径。'),
      ),
    ))
  }
  if (data.workspaces?.length) {
    body.push(h(
      'div',
      { className: 'kv-list' },
      kv(
        '路径解析',
        `${summary.total ?? 0} 个工作区 · 已映射 ${summary.mappedCount ?? 0} · 同路径可用 ${summary.identityCount ?? 0} · 未配置 ${summary.unresolvedCount ?? 0} · 目标目录缺失 ${summary.missingTargetCount ?? 0} · 已排除 ${summary.excludedCount ?? 0}`,
      ),
      kv('最近保存', fmtTime(data.updatedAt)),
      kv('workspace 预览', workspacePreviewText(workspacePreview)),
      kv('配置文件', h('code', { className: 'mono' }, 'path-mapping.json'), h('span', { className: 'muted small' }, '接收端状态目录，可修改并重新保存')),
    ))
    const list = h('div', { className: 'mapping-list' })
    for (const item of data.workspaces) {
      const draftValue = state.draft[item.workspaceId] ?? ''
      const isDuplicateTitle = duplicateTitles.some(group => group.title === item.title)
      const isExcluded = state.excluded.has(item.workspaceId)
      const includeCheckbox = h('input', {
        type: 'checkbox',
        className: 'mapping-checkbox',
        checked: !isExcluded,
        'aria-label': `${item.title} 是否纳入热备映射`,
      })
      includeCheckbox.checked = !isExcluded
      includeCheckbox.disabled = mappingLocked
      includeCheckbox.addEventListener('change', event => {
        const next = new Set(state.excluded)
        if (event.target.checked) next.delete(item.workspaceId)
        else next.add(item.workspaceId)
        state.excluded = next
        state.notice = null
        render()
      })
      const input = h('input', {
        className: 'mapping-input',
        type: 'text',
        placeholder: '本机目标绝对路径（默认预填源端原路径）',
        autocomplete: 'off',
        spellcheck: 'false',
        'aria-label': `${item.title} 的本机目标路径`,
        disabled: isExcluded || mappingLocked,
      })
      input.value = draftValue
      input.addEventListener('input', event => {
        state.draft = { ...state.draft, [item.workspaceId]: event.target.value }
      })
      const prefilledHint = h(
        'span',
        { className: 'muted small' },
        isExcluded
          ? '已排除：该工作区登记、会话与文件不会进入目标端；源端与暂存保持原样。重新勾选“纳入热备映射”即可恢复。'
          : item.mode === 'unmapped' && draftValue === item.sourcePath
            ? '已预填源端原路径，可只修改盘符或目录前缀。'
            : '目标路径必须是本机（目标端）上的绝对路径。',
      )
      list.append(h(
        'div',
        { className: 'mapping-item' },
        h(
          'div',
          { className: 'mapping-head' },
          h(
            'label',
            { className: 'mapping-include' },
            includeCheckbox,
            h('span', null, '纳入热备映射'),
            isExcluded ? tag('已排除', 'warn') : tag('已纳入', 'success'),
          ),
          h(
            'div',
            { className: 'mapping-title' },
            item.title,
            isDuplicateTitle ? tag('同名工作区', 'warn') : null,
          ),
          tag(mappingModeLabel(item, draftValue, isExcluded), MODE_TONES[item.mode] ?? 'neutral'),
        ),
        h(
          'div',
          { className: 'mapping-source' },
          '源路径：',
          h('code', { className: 'mono path', title: item.sourcePath ?? '' }, item.sourcePath ?? '—'),
        ),
        h(
          'label',
          { className: 'mapping-label' },
          h(
            'span',
            { className: 'mapping-label-row' },
            h('span', null, '本机目标路径'),
            tag('本机', 'brand'),
          ),
          input,
          prefilledHint,
        ),
      ))
    }
    body.push(list)
  } else if (!data.error) {
    body.push(h('div', { className: 'empty' }, '暂存快照中没有可配置的工作区。请先等待源端完成同步。'))
  }

  const dirty = (data.workspaces ?? []).some(item =>
    (state.draft[item.workspaceId] ?? '') !== (item.configuredTargetPath ?? '')
    || state.excluded.has(item.workspaceId) !== (item.excluded === true))
  const includedCount = (data.workspaces ?? []).length - state.excluded.size
  const actions = h(
    'div',
    { className: 'mapping-actions' },
    h(
      'button',
      {
        className: 'btn btn-primary',
        type: 'button',
        onClick: saveMapping,
        disabled: state.saving || state.loading || !data.workspaces?.length || includedCount <= 0 || mappingLocked,
        title: mappingLocked
          ? (mappingLock.message ?? '目标端已进入写入或所有权翻转阶段，不能修改路径映射。')
          : '保存全部工作区的目标路径与纳入/排除选择到 path-mapping.json；只改接收端配置，不写活动 DSH 数据。',
      },
      state.saving ? '正在保存…' : '保存映射',
    ),
    h(
      'button',
      {
        className: 'btn',
        type: 'button',
        onClick: loadMapping,
        disabled: state.saving || state.loading,
        title: '重新读取已保存的 path-mapping.json；未保存的编辑会丢失。',
      },
      state.loading ? '读取中…' : '重读配置',
    ),
    h(
      'button',
      {
        className: 'btn',
        type: 'button',
        onClick: resetDraft,
        disabled: state.saving || state.loading || !dirty,
        title: '撤销尚未保存的路径与勾选修改，恢复为最近保存的配置。',
      },
      '撤销未保存修改',
    ),
    h('span', { className: 'muted small' }, includedCount > 0
      ? '未保存的编辑不会进入激活预检；已勾选的工作区目标路径必须是绝对路径。'
      : '至少需要保留一个纳入热备映射的工作区。'),
  )
  body.push(actions)

  return card(
    {
      title: '工作区路径映射',
      badges,
      note: '映射按工作区 ID 保存为可修改的 path-mapping.json。每个工作区可勾选“纳入热备映射”，默认全选；取消勾选表示该工作区不纳入热备（其登记、会话与文件不会进入目标端，源端与暂存保持原样）。同名工作区按工作区 ID 分别勾选，可同时纳入，不会自动合并。目标路径均指本机（目标端）目录；未保存映射时输入框已预填源端原路径。',
    },
    ...body,
  )
}

function renderFooter() {
  return h(
    'footer',
    { className: 'page-footer' },
    'DSH 独立暖备 · 目标端路径映射配置 · 仅本机回环地址提供',
  )
}

function render() {
  const main = h('main', { className: 'content' })
  if (state.error) {
    main.append(h(
      'div',
      { className: 'alert alert-error', role: 'alert' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, '路径映射读取或保存失败'),
        h('p', null, state.error),
        h(
          'button',
          { className: 'btn', type: 'button', onClick: loadMapping, disabled: state.loading, title: '重新读取路径映射配置；只读，不写活动 DSH 数据。' },
          '重试读取',
        ),
      ),
    ))
  }
  if (state.notice) {
    main.append(h(
      'div',
      { className: 'alert', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '✓'),
      h('div', { className: 'alert-body' }, h('strong', null, state.notice)),
    ))
  }
  if (state.flowGates?.actions?.mappingEdit?.locked === true) {
    main.append(h(
      'div',
      { className: 'alert alert-warn', role: 'status' },
      h('div', { className: 'alert-icon', 'aria-hidden': 'true' }, '!'),
      h(
        'div',
        { className: 'alert-body' },
        h('strong', null, '阶段锁已启用：路径映射当前只读'),
        h('p', null, state.flowGates.actions.mappingEdit.message ?? '目标端已进入写入或所有权翻转阶段，不能修改路径映射。'),
      ),
    ))
  }
  if (!state.data && state.loading) {
    main.append(h(
      'div',
      { className: 'card loading-card', role: 'status' },
      h('span', { className: 'spinner', 'aria-hidden': 'true' }),
      h('span', null, '正在读取路径映射配置…'),
    ))
  } else if (state.data) {
    main.append(renderMappingCard(state.data))
  }
  main.append(renderFooter())

  const shell = h(
    'div',
    { className: 'app-shell' },
    renderHeader(),
    main,
  )
  root.replaceChildren(shell)
  root.setAttribute('aria-busy', state.loading || state.saving ? 'true' : 'false')
}

render()
loadMapping()
