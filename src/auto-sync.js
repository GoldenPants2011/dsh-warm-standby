import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { readWorkspaceState } from './environment.js'
import { snapshotDshActivity } from './source-idle.js'

export const AUTO_SYNC_SCHEMA = 'dsh-warm-standby/auto-sync@1'
export const AUTO_SYNC_STATUS_SCHEMA = 'dsh-warm-standby/auto-sync-status@1'
export const AUTO_SYNC_FILE = 'auto-sync.json'
export const AUTO_SYNC_DEFAULTS = Object.freeze({
  enabled: false,
  pollMs: 3000,
  quietMs: 10000,
})

const LIMITS = Object.freeze({
  pollMs: [500, 60000],
  quietMs: [1000, 600000],
})
const DEFAULT_RETRY_MS = 15000

export class AutoSyncError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'AutoSyncError'
    this.code = code
  }
}

function stripBom(text) {
  return String(text).replace(/^\uFEFF/, '')
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function formatDuration(ms) {
  const value = Math.max(0, Number(ms) || 0)
  return `${(value / 1000).toFixed(value < 10000 ? 1 : 0)} 秒`
}

export function normalizeAutoSyncConfig(input = {}, base = AUTO_SYNC_DEFAULTS) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new AutoSyncError('auto_sync_config_invalid', '自动同步配置必须是对象。')
  }
  const next = { ...AUTO_SYNC_DEFAULTS, ...(base ?? {}) }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      throw new AutoSyncError('auto_sync_config_invalid', 'enabled 必须是布尔值。')
    }
    next.enabled = input.enabled
  }
  for (const key of ['pollMs', 'quietMs']) {
    if (input[key] === undefined) continue
    const value = input[key]
    const [min, max] = LIMITS[key]
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new AutoSyncError(
        'auto_sync_config_invalid',
        `${key === 'pollMs' ? '检测间隔' : '安静窗口'}必须是 ${min} 到 ${max} 之间的整数毫秒。`,
      )
    }
    next[key] = value
  }
  return { enabled: next.enabled, pollMs: next.pollMs, quietMs: next.quietMs }
}

function lenientConfig(parsed) {
  const result = { ...AUTO_SYNC_DEFAULTS }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result
  if (typeof parsed.enabled === 'boolean') result.enabled = parsed.enabled
  for (const key of ['pollMs', 'quietMs']) {
    const [min, max] = LIMITS[key]
    if (Number.isInteger(parsed[key]) && parsed[key] >= min && parsed[key] <= max) result[key] = parsed[key]
  }
  return result
}

export async function readAutoSyncConfig(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return { ...AUTO_SYNC_DEFAULTS }
  try {
    const text = await readFile(path.join(path.resolve(stateDir), AUTO_SYNC_FILE), 'utf8')
    return lenientConfig(JSON.parse(stripBom(text)))
  } catch {
    return { ...AUTO_SYNC_DEFAULTS }
  }
}

export async function writeAutoSyncConfig(stateDir, patch = {}) {
  if (typeof stateDir !== 'string' || !stateDir) {
    throw new AutoSyncError('auto_sync_state_dir_missing', '缺少应用状态目录，无法保存自动同步配置。')
  }
  const current = await readAutoSyncConfig(stateDir)
  const next = normalizeAutoSyncConfig(patch, current)
  const file = path.join(path.resolve(stateDir), AUTO_SYNC_FILE)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify({
    schema: AUTO_SYNC_SCHEMA,
    ...next,
    updatedAt: new Date().toISOString(),
  }, null, 2), 'utf8')
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return next
}

/**
 * Workspace roots for activity detection. Only the registry is read here; no
 * session or attachment content is inspected.
 */
export async function readAutoSyncWorkspaces(dshHome, { reader = readWorkspaceState } = {}) {
  if (typeof dshHome !== 'string' || !dshHome) return { workspaces: [], warnings: [] }
  const warnings = []
  let state = null
  try {
    state = await reader(dshHome, warnings)
  } catch (error) {
    warnings.push(`workspace_registry_unreadable: ${error.message}`)
  }
  const workspaces = (Array.isArray(state?.items) ? state.items : [])
    .filter(item => item && typeof item.id === 'string' && item.id && typeof item.path === 'string' && item.path)
    .map(item => ({ id: item.id, title: item.title, path: item.path }))
  return { workspaces, warnings }
}

/**
 * Concurrent metadata-only walk of the selected workspace files. It follows
 * the same inclusion rules as scanWorkspaceFiles (ordinary files, no
 * symlinks/special files, top-level `_work` is opt-in) but only gathers the
 * name/size/mtime data needed for the activity fingerprint. Content is never
 * opened. Concurrency keeps the idle check inexpensive on large workspaces.
 */
export async function scanWorkspaceActivity({
  workspaces = [],
  selectedOptionals = [],
  excludedWorkspaceIds = [],
  maxFiles = 2000000,
} = {}) {
  const excludedSet = new Set(excludedWorkspaceIds)
  const selectedSet = new Set(selectedOptionals)
  const files = []
  const issues = []
  let ok = true
  let includedWorkspaces = 0
  let limitReached = false
  const addIssue = (workspaceId, code, relativePath) => {
    ok = false
    if (issues.length < 20) issues.push({ workspaceId, code, relativePath })
  }
  const walk = async (directory, relativePrefix, depth, workspaceId) => {
    if (limitReached) return
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      addIssue(workspaceId, error.code ?? 'read_error', relativePrefix || '.')
      return
    }
    const jobs = []
    for (const entry of entries) {
      const full = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (depth >= 80) {
          addIssue(workspaceId, 'max_depth', relativePrefix || '.')
          continue
        }
        if (depth === 0 && /^_work$/i.test(entry.name) && !selectedSet.has(`${workspaceId}::${entry.name}`)) continue
        jobs.push(walk(full, `${relativePrefix}${entry.name}/`, depth + 1, workspaceId))
      } else if (entry.isFile()) {
        jobs.push(lstat(full).then(info => {
          if (!info.isFile()) return
          if (files.length >= maxFiles) {
            limitReached = true
            addIssue(workspaceId, 'file_limit', relativePrefix || '.')
            return
          }
          files.push({
            workspaceId,
            relativePath: `${relativePrefix}${entry.name}`,
            sizeBytes: info.size,
            mtimeMs: info.mtimeMs,
          })
        }).catch(() => addIssue(workspaceId, 'read_error', `${relativePrefix}${entry.name}`)))
      }
    }
    await Promise.all(jobs)
  }
  for (const workspace of workspaces) {
    if (!workspace || typeof workspace.id !== 'string' || !workspace.id) continue
    if (excludedSet.has(workspace.id)) continue
    includedWorkspaces += 1
    const root = typeof workspace.path === 'string' ? workspace.path : null
    if (!root) {
      addIssue(workspace.id, 'workspace_path_missing', '.')
      continue
    }
    let info
    try {
      info = await stat(root)
    } catch (error) {
      addIssue(workspace.id, error.code ?? 'read_error', '.')
      continue
    }
    if (!info.isDirectory()) {
      addIssue(workspace.id, 'workspace_not_directory', '.')
      continue
    }
    await walk(root, '', 0, workspace.id)
  }
  files.sort((a, b) => {
    if (a.workspaceId !== b.workspaceId) return a.workspaceId < b.workspaceId ? -1 : 1
    return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0
  })
  return { ok: ok && !limitReached, issues, files, workspaces: includedWorkspaces }
}

/**
 * Metadata-only fingerprint of the DSH runtime data (sessions, attachments,
 * storages) and all selected workspace files. It never reads file content.
 */
export async function sourceActivitySnapshot({
  dshHome,
  workspaces = [],
  selectedOptionals = [],
  excludedWorkspaceIds = [],
  snapshotDsh = snapshotDshActivity,
  scanActivity = scanWorkspaceActivity,
  now = () => new Date(),
} = {}) {
  const dsh = await snapshotDsh({ dshHome })
  const plan = await scanActivity({
    workspaces,
    selectedOptionals,
    excludedWorkspaceIds,
  })
  const selectionKey = JSON.stringify({
    selectedOptionals: [...selectedOptionals].map(String).sort(),
    excludedWorkspaceIds: [...excludedWorkspaceIds].map(String).sort(),
  })
  const entries = []
  let workspaceFiles = 0
  let workspaceBytes = 0
  const includedWorkspaces = plan.workspaces ?? 0
  const issues = [...(plan.issues ?? [])]
  for (const file of plan.files ?? []) {
    workspaceFiles += 1
    workspaceBytes += Number.isFinite(file.sizeBytes) ? file.sizeBytes : 0
    entries.push(`${file.workspaceId}\u0000${file.relativePath}\u0000${file.sizeBytes}\u0000${Math.trunc(file.mtimeMs ?? 0)}`)
  }
  const workspaceSignature = sha256(`${selectionKey}\n${entries.join('\n')}`)
  const stagingSignature = sha256(dsh.signature)
  const signature = sha256(`${stagingSignature}\n${workspaceSignature}`)
  return {
    signature,
    stagingSignature,
    workspaceSignature,
    dshFiles: Number.isFinite(dsh.fileCount) ? dsh.fileCount : 0,
    workspaceFiles,
    workspaceBytes,
    workspaces: includedWorkspaces,
    ok: plan.ok !== false && issues.length === 0,
    issues,
    generatedAt: now().toISOString(),
  }
}

function defaultSetTimer(fn, ms) {
  const timer = setTimeout(fn, ms)
  timer.unref?.()
  return timer
}

function defaultClearTimer(timer) {
  if (timer) clearTimeout(timer)
}

function roleSummary(role) {
  if (!role || typeof role !== 'object') return null
  return {
    state: role.state ?? null,
    owner: role.owner ?? null,
    generation: Number.isInteger(role.generation) ? role.generation : null,
    activationId: role.activationId ?? null,
  }
}

function describeSessionActivity(activity) {
  const parts = []
  if (Number.isInteger(activity?.activeTurns) && activity.activeTurns > 0) {
    parts.push(`${activity.activeTurns} 个进行中的回合`)
  }
  if (Number.isInteger(activity?.runningJobs) && activity.runningJobs > 0) {
    parts.push(`${activity.runningJobs} 个未结束的后台任务`)
  }
  return parts.join('、') || '回合或后台任务仍在进行'
}

/**
 * Source-side auto-sync controller.
 *
 * It polls metadata-only signatures for DSH runtime data and workspace files.
 * Nothing is pushed until all signatures stay unchanged for quietMs. Changes
 * are pushed incrementally to target staging (never to active target data).
 * The controller also sends a small encrypted source-status heartbeat so the
 * target can verify "source drained + sync complete" before starting its DSH.
 */
export function createAutoSyncController({
  stateDir = null,
  initialConfig = null,
  collectSnapshot,
  getRole,
  isConfigured = () => true,
  isBusy = () => false,
  performSync,
  sendHeartbeat = null,
  log = async () => {},
  now = () => new Date(),
  retryMs = DEFAULT_RETRY_MS,
  setTimer = defaultSetTimer,
  clearTimer = defaultClearTimer,
} = {}) {
  if (typeof collectSnapshot !== 'function' || typeof getRole !== 'function' || typeof performSync !== 'function') {
    throw new Error('auto-sync controller requires collectSnapshot, getRole and performSync callbacks')
  }
  let config = normalizeAutoSyncConfig(initialConfig ?? {}, AUTO_SYNC_DEFAULTS)
  let started = false
  let timer = null
  let running = false
  let busySyncing = false
  let phase = { state: 'waiting', reason: 'starting', message: '正在等待首次活动检测。' }
  let lastObservedSignature = null
  let lastChangeAtMs = null
  let lastSnapshot = null
  let snapshotError = null
  let role = null
  let roleError = null
  let peerConfigured = null
  let lastSynced = {
    staging: { signature: null, targetUpdatedAt: null },
    workspaceFiles: { signature: null, targetUpdatedAt: null },
  }
  let lastSyncedAt = null
  let lastAttemptAt = null
  let lastError = null
  let lastResult = null
  let nextAttemptAtMs = 0
  let lastHeartbeatSentAt = null
  let lastHeartbeatError = null
  let targetGuard = null
  let targetAutoSyncEnabled = null
  let targetFlowGates = null
  let lastSessionBusy = false

  const nowMs = () => now().getTime()
  const iso = ms => new Date(ms).toISOString()

  function partsSynced(snapshot) {
    return Boolean(snapshot)
      && lastSynced.staging.signature != null
      && lastSynced.workspaceFiles.signature != null
      && lastSynced.staging.signature === snapshot.stagingSignature
      && lastSynced.workspaceFiles.signature === snapshot.workspaceSignature
  }

  function quietForMs(t) {
    return lastChangeAtMs === null ? 0 : Math.max(0, t - lastChangeAtMs)
  }

  function setPhase(next) {
    phase = {
      state: next.state,
      reason: next.reason ?? null,
      message: next.message ?? null,
      updatedAt: iso(nowMs()),
    }
  }

  function evaluatePhase(t) {
    if (!config.enabled) {
      return { state: 'disabled', reason: 'auto_sync_disabled', message: '自动同步已关闭：不会自动检测或推送；仍会发送源端状态心跳。' }
    }
    if (!role) {
      return {
        state: 'paused',
        reason: roleError?.code ?? 'role_state_unavailable',
        message: '无法读取源端角色状态，自动同步暂停。',
      }
    }
    if (role.state !== 'active' || role.owner !== 'source') {
      return {
        state: 'paused',
        reason: 'source_not_active',
        message: '源端当前不是活动写者（已写栅栏或所有权已翻转）；自动同步已暂停，不会向目标推送。',
      }
    }
    if (peerConfigured !== true) {
      return { state: 'paused', reason: 'peer_not_configured', message: '尚未配置目标接收端或连接密钥；自动同步暂停。' }
    }
    if (targetAutoSyncEnabled === null) {
      return {
        state: 'paused',
        reason: 'target_auto_sync_unknown',
        message: '尚未取得目标端自动同步开关状态；需要两端都开启才会自动推送。',
      }
    }
    if (targetAutoSyncEnabled !== true) {
      return {
        state: 'paused',
        reason: 'target_auto_sync_disabled',
        message: '目标端已关闭自动同步；需要两端都开启才会自动推送。',
      }
    }
    const autoSyncLock = targetFlowGates?.actions?.autoSync
    if (autoSyncLock?.locked === true) {
      return {
        state: 'paused',
        reason: 'target_flow_locked',
        message: autoSyncLock.message ?? '目标端已进入写入或所有权翻转阶段，自动同步已暂停。',
      }
    }
    if (snapshotError) {
      return { state: 'error', reason: 'activity_scan_failed', message: `活动检测失败：${snapshotError.message ?? snapshotError}` }
    }
    if (!lastSnapshot) {
      return { state: 'waiting', reason: 'starting', message: '正在等待首次活动检测。' }
    }
    if (!lastSnapshot.ok) {
      return { state: 'error', reason: 'workspace_scan_incomplete', message: '工作区文件盘点存在未解决问题，自动同步暂不执行。' }
    }
    const sessionActivity = lastSnapshot.sessionActivity ?? null
    if (sessionActivity && sessionActivity.ok === false) {
      const detail = sessionActivity.errors?.[0]?.message ?? '无法读取 DSH 会话日志'
      return { state: 'error', reason: 'session_activity_failed', message: `DSH 会话活动检测失败：${detail}` }
    }
    if (sessionActivity?.busy === true) {
      return {
        state: 'waiting',
        reason: 'dsh_busy',
        message: `DSH 正在工作（${describeSessionActivity(sessionActivity)}），等待回合或后台任务结束后再开始安静计时。`,
      }
    }
    if (quietForMs(t) < config.quietMs) {
      return {
        state: 'waiting',
        reason: 'quiet_window',
        message: `等待 DSH 数据与工作区安静（已安静 ${formatDuration(quietForMs(t))} / ${formatDuration(config.quietMs)}）。`,
      }
    }
    if (partsSynced(lastSnapshot)) {
      return { state: 'synced', reason: 'up_to_date', message: '源端数据已安静且目标暂存为最新。' }
    }
    if (t < nextAttemptAtMs) {
      return {
        state: 'error',
        reason: lastError?.code ?? 'auto_sync_retry_wait',
        message: lastError?.message ?? '等待重试。',
      }
    }
    if (isBusy()) {
      return { state: 'waiting', reason: 'other_operation', message: '其他同步或激活操作进行中，自动同步暂缓。' }
    }
    return { state: 'ready', reason: 'pending_changes', message: '检测到源端增量，准备自动同步。' }
  }

  async function refreshIdentity() {
    try {
      role = await getRole()
      roleError = null
    } catch (error) {
      role = null
      roleError = error
    }
    peerConfigured = Boolean(isConfigured())
  }

  async function refreshSnapshot(t) {
    try {
      const snapshot = await collectSnapshot()
      lastSnapshot = snapshot
      snapshotError = null
      if (lastObservedSignature === null) {
        lastObservedSignature = snapshot.signature
        lastChangeAtMs = t
      } else if (snapshot.signature !== lastObservedSignature) {
        lastObservedSignature = snapshot.signature
        lastChangeAtMs = t
      }
      const sessionActivity = snapshot.sessionActivity ?? null
      const sessionBlocking = sessionActivity
        ? sessionActivity.busy === true || sessionActivity.ok === false
        : false
      if (sessionBlocking) {
        lastChangeAtMs = t
        lastSessionBusy = true
      } else if (lastSessionBusy) {
        lastChangeAtMs = t
        lastSessionBusy = false
      }
    } catch (error) {
      snapshotError = error
      lastSnapshot = null
      lastObservedSignature = null
      lastChangeAtMs = null
      lastSessionBusy = false
    }
  }

  async function refresh(t) {
    await refreshIdentity()
    await refreshSnapshot(t)
  }

  function buildHeartbeat(t) {
    const snapshot = lastSnapshot
    const quiet = snapshot && lastChangeAtMs !== null ? Math.max(0, t - lastChangeAtMs) : 0
    const sessionActivity = snapshot?.sessionActivity ?? null
    const busy = sessionActivity?.busy === true
    const drained = Boolean(
      snapshot?.ok === true
      && sessionActivity?.ok !== false
      && !busy
      && quiet >= config.quietMs,
    )
    const synced = partsSynced(snapshot)
    return {
      generatedAt: iso(t),
      pollMs: config.pollMs,
      quietMs: config.quietMs,
      sourceRole: roleSummary(role),
      activity: {
        drained,
        quietForMs: quiet,
        dshFiles: snapshot?.dshFiles ?? 0,
        workspaceFiles: snapshot?.workspaceFiles ?? 0,
        workspaces: snapshot?.workspaces ?? 0,
        ok: snapshot?.ok === true,
        busy,
        busyReason: sessionActivity?.reason ?? null,
        activeTurns: sessionActivity?.activeTurns ?? 0,
        runningJobs: sessionActivity?.runningJobs ?? 0,
        sessionsWithLogs: sessionActivity?.sessions ?? 0,
        lastActivityChangeAt: lastChangeAtMs !== null ? iso(lastChangeAtMs) : null,
      },
      autoSync: {
        enabled: config.enabled,
        state: phase.state,
        reason: phase.reason ?? null,
        lastSyncAt: lastSyncedAt,
        lastAttemptAt,
        lastError: lastError?.message ?? null,
      },
      sync: {
        synced,
        stagingUpdatedAt: lastSynced.staging.targetUpdatedAt ?? null,
        workspaceFilesUpdatedAt: lastSynced.workspaceFiles.targetUpdatedAt ?? null,
        completedAt: lastSyncedAt ?? null,
      },
    }
  }

  async function sendHeartbeatSafe() {
    if (peerConfigured !== true || typeof sendHeartbeat !== 'function') return
    try {
      const response = await sendHeartbeat(buildHeartbeat(nowMs()))
      lastHeartbeatSentAt = iso(nowMs())
      lastHeartbeatError = null
      if (response && typeof response === 'object' && Object.prototype.hasOwnProperty.call(response, 'startupGuard')) {
        targetGuard = response.startupGuard ?? null
      }
      if (response && typeof response === 'object' && typeof response.autoSyncEnabled === 'boolean') {
        targetAutoSyncEnabled = response.autoSyncEnabled
      } else {
        targetAutoSyncEnabled = null
      }
      targetFlowGates = response && typeof response === 'object' && Object.prototype.hasOwnProperty.call(response, 'flowGates')
        ? (response.flowGates ?? null)
        : null
    } catch (error) {
      lastHeartbeatError = {
        code: error?.code ?? 'heartbeat_failed',
        message: error?.message ?? String(error),
        at: iso(nowMs()),
      }
      targetGuard = null
      targetAutoSyncEnabled = null
      targetFlowGates = null
    }
  }

  async function safeLog(event, message, details) {
    try {
      await log(event, message, details)
    } catch {
      // Logging is diagnostic only.
    }
  }

  async function runCycle(reason) {
    const startSnapshot = lastSnapshot
    if (!startSnapshot) {
      setPhase(evaluatePhase(nowMs()))
      return
    }
    const needed = []
    if (lastSynced.staging.signature !== startSnapshot.stagingSignature) needed.push('staging')
    if (lastSynced.workspaceFiles.signature !== startSnapshot.workspaceSignature) needed.push('workspaceFiles')
    if (needed.length === 0) {
      lastAttemptAt = iso(nowMs())
      const evaluated = evaluatePhase(nowMs())
      setPhase(evaluated.state === 'ready'
        ? { state: 'synced', reason: 'up_to_date', message: '源端数据已安静且目标暂存为最新。' }
        : evaluated)
      return
    }
    busySyncing = true
    lastAttemptAt = iso(nowMs())
    setPhase({ state: 'syncing', reason, message: reason === 'manual' ? '正在执行手动触发的自动同步。' : '正在自动同步增量到目标暂存。' })
    try {
      const result = await performSync({ snapshot: startSnapshot, parts: needed, reason })
      const partsResult = result?.parts ?? {}
      for (const key of needed) {
        const info = partsResult[key]
        if (!info || info.ok !== true) {
          throw new AutoSyncError(
            'auto_sync_part_failed',
            `自动同步未完成：${key === 'staging' ? '会话/附件/工作区暂存' : '工作区文件暂存'}。`,
          )
        }
        lastSynced = {
          ...lastSynced,
          [key]: {
            signature: key === 'staging' ? startSnapshot.stagingSignature : startSnapshot.workspaceSignature,
            targetUpdatedAt: info.targetUpdatedAt ?? null,
          },
        }
      }
      const tAfter = nowMs()
      let after = null
      try {
        after = await collectSnapshot()
        lastSnapshot = after
        snapshotError = null
      } catch (error) {
        snapshotError = error
        lastSnapshot = null
      }
      if (after) {
        if (lastObservedSignature === null) {
          lastObservedSignature = after.signature
          lastChangeAtMs = tAfter
        } else if (after.signature !== lastObservedSignature) {
          lastObservedSignature = after.signature
          lastChangeAtMs = tAfter
        }
      } else {
        lastObservedSignature = null
        lastChangeAtMs = null
      }
      lastSyncedAt = iso(tAfter)
      lastError = null
      nextAttemptAtMs = 0
      lastResult = {
        reason,
        at: lastSyncedAt,
        parts: needed,
        summary: result?.summary ?? null,
        delta: result?.delta ?? null,
        targetUpdatedAt: {
          staging: lastSynced.staging.targetUpdatedAt,
          workspaceFiles: lastSynced.workspaceFiles.targetUpdatedAt,
        },
        afterSignatureChanged: after ? after.signature !== startSnapshot.signature : null,
      }
      busySyncing = false
      const evaluated = evaluatePhase(nowMs())
      setPhase(evaluated.state === 'ready'
        ? { state: 'waiting', reason: 'pending_changes', message: '检测到新的源端变化，等待再次安静。' }
        : evaluated)
      await safeLog('auto_sync.complete', reason === 'manual' ? '手动触发同步完成' : '自动同步完成', {
        reason,
        parts: needed,
        summary: result?.summary ?? null,
        targetUpdatedAt: lastResult.targetUpdatedAt,
        afterSignatureChanged: lastResult.afterSignatureChanged,
      })
    } catch (error) {
      const code = error?.code ?? 'auto_sync_failed'
      const message = error?.message ?? String(error)
      lastError = { code, message, at: iso(nowMs()) }
      nextAttemptAtMs = nowMs() + retryMs
      busySyncing = false
      setPhase({ state: 'error', reason: code, message })
      await safeLog('auto_sync.failed', '自动同步失败', { reason, code, message, parts: needed })
    } finally {
      busySyncing = false
    }
  }

  async function tickOnce() {
    if (running) return getStatus()
    running = true
    try {
      const t = nowMs()
      await refreshIdentity()
      const evaluated = evaluatePhase(t)
      setPhase(evaluated)
      await sendHeartbeatSafe()
      const bothEnabled = config.enabled === true
        && peerConfigured === true
        && targetAutoSyncEnabled === true
        && targetFlowGates?.actions?.autoSync?.locked !== true
      if (!bothEnabled) {
        lastSnapshot = null
        lastObservedSignature = null
        lastChangeAtMs = null
        lastSessionBusy = false
        setPhase(evaluatePhase(t))
        await sendHeartbeatSafe()
        return getStatus()
      }
      await refreshSnapshot(t)
      const afterScan = evaluatePhase(t)
      setPhase(afterScan)
      if (afterScan.state === 'ready') {
        await runCycle('idle')
      }
      await sendHeartbeatSafe()
    } catch (error) {
      lastError = { code: error?.code ?? 'auto_sync_internal', message: error?.message ?? String(error), at: iso(nowMs()) }
      nextAttemptAtMs = nowMs() + retryMs
      setPhase({ state: 'error', reason: lastError.code, message: lastError.message })
    } finally {
      running = false
    }
    return getStatus()
  }

  async function runNow() {
    if (running || busySyncing) {
      throw new AutoSyncError('auto_sync_busy', '自动同步正在运行，请稍后再试。')
    }
    running = true
    try {
      const t = nowMs()
      await refresh(t)
      if (!role || role.state !== 'active' || role.owner !== 'source') {
        throw new AutoSyncError('role_state_not_active', '本机当前不是活动写者（已写栅栏或所有权已翻转），不能同步到目标暂存。')
      }
      if (peerConfigured !== true) {
        throw new AutoSyncError('staging_not_configured', '尚未配置目标接收端或连接密钥。')
      }
      await sendHeartbeatSafe()
      const autoSyncLock = targetFlowGates?.actions?.autoSync
      if (autoSyncLock?.locked === true) {
        throw new AutoSyncError(autoSyncLock.code ?? 'stage_locked', autoSyncLock.message ?? '目标端已进入写入或所有权翻转阶段，不能执行同步。')
      }
      if (snapshotError) {
        throw new AutoSyncError('activity_scan_failed', `活动检测失败：${snapshotError.message ?? snapshotError}`)
      }
      if (!lastSnapshot) throw new AutoSyncError('activity_scan_missing', '尚未完成源端活动检测。')
      if (!lastSnapshot.ok) throw new AutoSyncError('workspace_scan_incomplete', '工作区文件盘点存在未解决问题，不能执行同步。')
      if (isBusy()) throw new AutoSyncError('auto_sync_other_operation', '其他同步或激活操作正在运行，请稍后再试。')
      setPhase({ state: 'syncing', reason: 'manual', message: '正在执行手动触发的自动同步。' })
      await runCycle('manual')
      await sendHeartbeatSafe()
      return getStatus()
    } finally {
      running = false
    }
  }

  async function configure(patch = {}, { silent = false, persist = true } = {}) {
    const previousEnabled = config.enabled
    const next = normalizeAutoSyncConfig(patch, config)
    if (stateDir && persist) await writeAutoSyncConfig(stateDir, next)
    config = next
    if (!previousEnabled && config.enabled) {
      lastObservedSignature = null
      lastChangeAtMs = null
      lastError = null
      nextAttemptAtMs = 0
    }
    if (!config.enabled) {
      lastSnapshot = null
      lastObservedSignature = null
      lastChangeAtMs = null
      lastSessionBusy = false
    }
    setPhase(evaluatePhase(nowMs()))
    if (!silent) {
      await safeLog('auto_sync.config', config.enabled ? '自动同步设置已更新：开启' : '自动同步设置已更新：关闭', {
        enabled: config.enabled,
        pollMs: config.pollMs,
        quietMs: config.quietMs,
      })
    }
    return getStatus()
  }

  function getStatus() {
    const t = nowMs()
    const snapshot = lastSnapshot
    const quiet = quietForMs(t)
    return {
      ok: true,
      schema: AUTO_SYNC_STATUS_SCHEMA,
      enabled: config.enabled,
      pollMs: config.pollMs,
      quietMs: config.quietMs,
      state: phase.state,
      reason: phase.reason ?? null,
      message: phase.message ?? null,
      configured: peerConfigured === true,
      syncing: busySyncing,
      sourceRole: roleSummary(role),
      roleError: roleError ? { code: roleError.code ?? 'role_state_error', message: roleError.message } : null,
      targetFlowGates,
      activity: snapshot
        ? {
            ok: snapshot.ok === true,
            signature: snapshot.signature,
            stagingSignature: snapshot.stagingSignature,
            workspaceSignature: snapshot.workspaceSignature,
            dshFiles: snapshot.dshFiles ?? 0,
            workspaceFiles: snapshot.workspaceFiles ?? 0,
            workspaceBytes: snapshot.workspaceBytes ?? 0,
            workspaces: snapshot.workspaces ?? 0,
            issues: snapshot.issues ?? [],
            busy: snapshot.sessionActivity?.busy === true,
            activeTurns: snapshot.sessionActivity?.activeTurns ?? 0,
            runningJobs: snapshot.sessionActivity?.runningJobs ?? 0,
            sessionsWithLogs: snapshot.sessionActivity?.sessions ?? 0,
            checkedAt: snapshot.generatedAt ?? null,
          }
        : null,
      sessionActivity: snapshot?.sessionActivity ?? null,
      snapshotError: snapshotError
        ? { code: snapshotError.code ?? 'activity_scan_failed', message: snapshotError.message ?? String(snapshotError) }
        : null,
      quietForMs: quiet,
      quietMs: config.quietMs,
      lastChangeAt: lastChangeAtMs !== null ? iso(lastChangeAtMs) : null,
      lastAttemptAt,
      lastSyncAt: lastSyncedAt,
      lastError,
      lastResult,
      nextAttemptAt: nextAttemptAtMs > 0 ? iso(nextAttemptAtMs) : null,
      parts: {
        staging: {
          ...lastSynced.staging,
          synced: Boolean(snapshot && lastSynced.staging.signature === snapshot.stagingSignature),
        },
        workspaceFiles: {
          ...lastSynced.workspaceFiles,
          synced: Boolean(snapshot && lastSynced.workspaceFiles.signature === snapshot.workspaceSignature),
        },
      },
      synced: partsSynced(snapshot),
      heartbeat: {
        lastSentAt: lastHeartbeatSentAt,
        lastError: lastHeartbeatError,
      },
      targetGuard: targetGuard ?? null,
      targetAutoSyncEnabled,
      serverTime: iso(t),
    }
  }

  function start() {
    if (started) return
    started = true
    const loop = async () => {
      if (!started) return
      try {
        await tickOnce()
      } catch {
        // tickOnce records its own failures.
      }
      if (!started) return
      timer = setTimer(loop, config.pollMs)
    }
    loop()
  }

  function stop() {
    started = false
    if (timer) {
      clearTimer(timer)
      timer = null
    }
  }

  return {
    start,
    stop,
    tickOnce,
    runNow,
    configure,
    getStatus,
    isSyncing: () => busySyncing,
    getConfig: () => ({ ...config }),
  }
}
