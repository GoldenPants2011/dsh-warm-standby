import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { probeTargetSystem } from './activation-preflight.js'
import { readStagingState } from './staging-engine.js'
import { readWorkspaceFilesStagingState } from './workspace-files-sync.js'

export const TARGET_STARTUP_GUARD_STATUS_SCHEMA = 'dsh-warm-standby/target-startup-guard@1'
export const TARGET_STARTUP_GUARD_DEFAULTS = Object.freeze({
  pollMs: 3000,
  confirmDelayMs: 800,
  heartbeatStaleMs: 15000,
})

const SOURCE_STATUS_FILE = 'source-auto-sync-status.json'

function defaultSetTimer(fn, ms) {
  const timer = setTimeout(fn, ms)
  timer.unref?.()
  return timer
}

function defaultClearTimer(timer) {
  if (timer) clearTimeout(timer)
}

function numberOrNull(value) {
  return Number.isFinite(value) ? value : null
}

function stringOrNull(value) {
  return typeof value === 'string' && value ? value : null
}

function summaryRole(role) {
  if (!role || typeof role !== 'object') return null
  return {
    state: role.state ?? null,
    owner: role.owner ?? null,
    generation: Number.isInteger(role.generation) ? role.generation : null,
    activationId: role.activationId ?? null,
  }
}

function sanitizeSourceStatus(payload, receivedAtMs, receivedAt) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  return {
    schema: 'dsh-warm-standby/source-status@1',
    receivedAt,
    receivedAtMs,
    generatedAt: stringOrNull(source.generatedAt),
    pollMs: Number.isInteger(source.pollMs) ? source.pollMs : null,
    quietMs: Number.isInteger(source.quietMs) ? source.quietMs : null,
    sourceRole: summaryRole(source.sourceRole),
    activity: {
      drained: source.activity?.drained === true,
      quietForMs: numberOrNull(source.activity?.quietForMs),
      dshFiles: numberOrNull(source.activity?.dshFiles),
      workspaceFiles: numberOrNull(source.activity?.workspaceFiles),
      workspaces: numberOrNull(source.activity?.workspaces),
      ok: source.activity?.ok === true,
      busy: source.activity?.busy === true,
      busyReason: stringOrNull(source.activity?.busyReason),
      activeTurns: numberOrNull(source.activity?.activeTurns),
      runningJobs: numberOrNull(source.activity?.runningJobs),
      sessionsWithLogs: numberOrNull(source.activity?.sessionsWithLogs),
      lastActivityChangeAt: stringOrNull(source.activity?.lastActivityChangeAt),
    },
    autoSync: {
      enabled: source.autoSync?.enabled === true,
      state: stringOrNull(source.autoSync?.state),
      reason: stringOrNull(source.autoSync?.reason),
      lastSyncAt: stringOrNull(source.autoSync?.lastSyncAt),
      lastAttemptAt: stringOrNull(source.autoSync?.lastAttemptAt),
      lastError: stringOrNull(source.autoSync?.lastError),
    },
    sync: {
      synced: source.sync?.synced === true,
      stagingUpdatedAt: stringOrNull(source.sync?.stagingUpdatedAt),
      workspaceFilesUpdatedAt: stringOrNull(source.sync?.workspaceFilesUpdatedAt),
      completedAt: stringOrNull(source.sync?.completedAt),
    },
  }
}

/**
 * Target-side DSH startup guard.
 *
 * It polls the target machine's DSH process count and compares that with the
 * latest encrypted source-status heartbeat. When DSH is running, "safe" is
 * only reported after two consecutive checks pass: the source is drained
 * (quiet window reached), the latest incremental sync is complete, and the
 * target staging snapshots match the source's reported sync result.
 *
 * When unsafe, the guard only reports and logs. It never stops or kills DSH.
 */
export function createTargetStartupGuard({
  stateDir = null,
  stagingDir = null,
  dshExecutable = null,
  probe = probeTargetSystem,
  readRole = null,
  readLocalStagingUpdatedAt = null,
  readLocalWorkspaceFilesUpdatedAt = null,
  now = () => new Date(),
  pollMs = TARGET_STARTUP_GUARD_DEFAULTS.pollMs,
  confirmDelayMs = TARGET_STARTUP_GUARD_DEFAULTS.confirmDelayMs,
  heartbeatStaleMs = TARGET_STARTUP_GUARD_DEFAULTS.heartbeatStaleMs,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log = async () => {},
  setTimer = defaultSetTimer,
  clearTimer = defaultClearTimer,
} = {}) {
  let heartbeat = null
  let started = false
  let timer = null
  let checking = false
  let lastDshRunning = null
  let lastStartedAt = null
  let lastStoppedAt = null
  let lastLogSignature = null

  const readLocalStaging = typeof readLocalStagingUpdatedAt === 'function'
    ? readLocalStagingUpdatedAt
    : async () => {
        if (!stateDir) return null
        const state = await readStagingState({ stateDir, stagingDir })
        return state?.updatedAt ?? null
      }
  const readLocalWorkspaceFiles = typeof readLocalWorkspaceFilesUpdatedAt === 'function'
    ? readLocalWorkspaceFilesUpdatedAt
    : async () => {
        if (!stateDir) return null
        const state = await readWorkspaceFilesStagingState(stateDir)
        return state?.updatedAt ?? null
      }

  function initialStatus() {
    return {
      schema: TARGET_STARTUP_GUARD_STATUS_SCHEMA,
      ok: true,
      state: 'initial',
      verdict: 'unknown',
      dshRunning: null,
      targetDshProcessCount: null,
      ready: false,
      preStartReady: false,
      blockers: [],
      warnings: [],
      confirmations: [],
      source: null,
      sync: null,
      targetRole: null,
      checkedAt: null,
      lastStartedAt,
      lastStoppedAt,
      pollMs,
      confirmDelayMs,
      heartbeatStaleMs,
    }
  }

  let status = initialStatus()

  function staleThresholdFor(record) {
    const sourcePoll = Number.isInteger(record?.pollMs) && record.pollMs > 0
      ? Math.max(500, Math.min(60000, record.pollMs))
      : null
    const dynamic = sourcePoll ? sourcePoll * 3 + 5000 : 0
    return Math.max(heartbeatStaleMs, Math.min(60000, dynamic))
  }

  function verifyBase({ targetRole = null, localStagingUpdatedAt = null, localWorkspaceFilesUpdatedAt = null, extraBlockers = [] } = {}) {
    const t = now().getTime()
    const blockers = [...extraBlockers]
    const warnings = []
    const record = heartbeat
    const ageMs = record ? Math.max(0, t - record.receivedAtMs) : null
    const staleMs = record ? staleThresholdFor(record) : heartbeatStaleMs
    const fresh = Boolean(record && ageMs !== null && ageMs <= staleMs)
    const drained = record?.activity?.drained === true
    const sourceBusy = record?.activity?.busy === true
    const synced = record?.sync?.synced === true
    const auto = record?.autoSync ?? null
    let pauseExplanation = null
    if (auto) {
      if (auto.enabled !== true) {
        pauseExplanation = {
          code: 'source_auto_sync_disabled',
          message: '源端自动同步已关闭',
        }
      } else if (auto.state === 'paused') {
        if (auto.reason === 'target_auto_sync_disabled') {
          pauseExplanation = {
            code: 'target_auto_sync_disabled',
            message: '目标端自动同步开关已关闭，源端自动同步暂停',
          }
        } else if (auto.reason === 'source_not_active') {
          pauseExplanation = {
            code: 'source_auto_sync_paused',
            message: '源端自动同步已暂停：源端当前不是活动写者（写栅栏或所有权已翻转）',
          }
        } else {
          pauseExplanation = {
            code: 'source_auto_sync_paused',
            message: `源端自动同步已暂停（${auto.reason ?? '原因未知'}）`,
          }
        }
      }
    }
    if (!record) {
      blockers.push({
        code: 'source_status_missing',
        message: '尚未收到源端自动同步状态心跳，无法确认源已排空或同步完成。',
      })
    } else if (!fresh) {
      blockers.push({
        code: 'source_status_stale',
        message: `源端自动同步状态心跳已过期（${(Math.max(0, ageMs) / 1000).toFixed(1)} 秒前，允许 ${Math.round(staleMs / 1000)} 秒）；不能确认源端当前已排空或同步完成。`,
      })
    } else {
      if (!drained) {
        blockers.push({
          code: 'source_not_drained',
          message: pauseExplanation
            ? `${pauseExplanation.message}，未进行排空检测，无法确认源端已排空。`
            : sourceBusy
              ? '源端 DSH 仍有进行中的回合或未结束的后台任务，源端未排空。'
              : '源端 DSH 会话/附件/工作区数据尚未达到安静窗口，源端未排空。',
        })
      }
      if (!synced) {
        if (pauseExplanation) {
          blockers.push({
            code: pauseExplanation.code,
            message: `${pauseExplanation.message}，最新变化未由自动同步覆盖，目标暂存可能不是最新。`,
          })
        } else if (auto?.state === 'syncing') {
          blockers.push({
            code: 'source_sync_in_progress',
            message: '源端自动同步正在进行中，完成前不能确认同步完成。',
          })
        } else {
          blockers.push({
            code: 'source_sync_incomplete',
            message: '源端最近一轮自动同步尚未覆盖当前变化，目标暂存可能不是最新。',
          })
        }
      } else if (fresh && drained) {
        if (!stringOrNull(localStagingUpdatedAt) || record.sync.stagingUpdatedAt !== localStagingUpdatedAt) {
          blockers.push({
            code: 'target_staging_out_of_sync',
            message: '目标暂存快照与源端最近同步结果不一致。',
          })
        }
        if (!stringOrNull(localWorkspaceFilesUpdatedAt) || record.sync.workspaceFilesUpdatedAt !== localWorkspaceFilesUpdatedAt) {
          blockers.push({
            code: 'target_workspace_files_out_of_sync',
            message: '目标工作区文件暂存与源端最近同步结果不一致。',
          })
        }
      }
    }
    if (targetRole) {
      if (targetRole.state !== 'active') {
        blockers.push({
          code: 'target_role_not_active',
          message: '目标端当前不是活动写者；在完成所有权翻转前启动 DSH，可能在两端同时写入。',
        })
      } else if (targetRole.owner !== 'target') {
        blockers.push({
          code: 'target_owner_unexpected',
          message: '目标端处于活动状态但所有权不在目标端，请先核对两端角色。',
        })
      }
    } else {
      blockers.push({ code: 'target_role_unavailable', message: '无法读取目标端角色状态。' })
    }
    if (record?.sourceRole && record.sourceRole.state !== 'fenced') {
      blockers.push({
        code: 'source_role_not_fenced',
        message: '源端角色尚未进入写栅栏；请在确认源端 DSH 已停止并完成所有权翻转后再启动目标 DSH。',
      })
    }
    return {
      ready: blockers.length === 0,
      blockers,
      warnings,
      source: {
        heartbeatAt: record?.receivedAt ?? null,
        ageMs,
        staleMs,
        fresh,
        drained,
        quietForMs: record?.activity?.quietForMs ?? null,
        quietMs: record?.quietMs ?? null,
        role: record?.sourceRole ?? null,
        autoSync: record
          ? {
              enabled: record.autoSync.enabled,
              state: record.autoSync.state,
              reason: record.autoSync.reason ?? null,
              lastSyncAt: record.autoSync.lastSyncAt,
              lastError: record.autoSync.lastError,
            }
          : null,
        sync: record
          ? {
              synced: record.sync.synced,
              stagingUpdatedAt: record.sync.stagingUpdatedAt,
              workspaceFilesUpdatedAt: record.sync.workspaceFilesUpdatedAt,
              completedAt: record.sync.completedAt,
            }
          : null,
      },
      targetRole: summaryRole(targetRole),
      local: {
        stagingUpdatedAt: stringOrNull(localStagingUpdatedAt),
        workspaceFilesUpdatedAt: stringOrNull(localWorkspaceFilesUpdatedAt),
      },
    }
  }

  async function verifyPass(extraBlockers = []) {
    let targetRole = null
    let roleError = null
    if (typeof readRole === 'function') {
      try {
        targetRole = await readRole()
      } catch (error) {
        roleError = error
      }
    }
    let localStagingUpdatedAt = null
    let localWorkspaceFilesUpdatedAt = null
    try {
      localStagingUpdatedAt = await readLocalStaging()
    } catch {
      localStagingUpdatedAt = null
    }
    try {
      localWorkspaceFilesUpdatedAt = await readLocalWorkspaceFiles()
    } catch {
      localWorkspaceFilesUpdatedAt = null
    }
    const result = verifyBase({ targetRole, localStagingUpdatedAt, localWorkspaceFilesUpdatedAt, extraBlockers })
    if (roleError) {
      result.warnings.push({
        code: 'target_role_unavailable',
        message: `目标端角色状态不可用：${roleError.message ?? roleError}`,
      })
    }
    return { ...result, at: now().toISOString() }
  }

  async function probeProcessCount() {
    try {
      const result = await probe({ dshExecutable })
      const count = Number.isInteger(result?.dshProcessCount) ? result.dshProcessCount : null
      return { count, error: null }
    } catch (error) {
      return { count: null, error }
    }
  }

  async function safeLog(event, message, details) {
    try {
      await log(event, message, details)
    } catch {
      // Logging must never break the guard.
    }
  }

  async function logTransition() {
    const key = `${status.state}:${status.ready}:${status.blockers.map(item => item.code).sort().join(',')}`
    if (key === lastLogSignature) return
    lastLogSignature = key
    const message = status.state === 'dsh_running_ready'
      ? '目标端 DSH 已启动，源端排空与同步完成双重确认通过'
      : status.state === 'dsh_running_unsafe'
        ? '目标端 DSH 已启动，但源端排空/同步完成确认未通过'
        : status.state === 'dsh_stopped'
          ? (status.ready ? '目标 DSH 已停止，启动前检查通过' : '目标 DSH 已停止，启动前检查存在阻断')
          : status.state === 'unknown'
            ? '无法探测目标 DSH 进程状态'
            : '目标 DSH 启动安全闸门状态更新'
    await safeLog('target.startup_guard', message, {
      state: status.state,
      dshProcessCount: status.targetDshProcessCount,
      ready: status.ready,
      blockers: status.blockers.map(item => item.code),
      warnings: status.warnings.map(item => item.code),
      confirmations: status.confirmations.map(item => ({ at: item.at, pass: item.pass })),
    })
  }

  async function checkNow() {
    if (checking) return status
    checking = true
    try {
      const t = now()
      const firstProbe = await probeProcessCount()
      const dshRunning = firstProbe.count === null ? null : firstProbe.count > 0
      if (dshRunning === true && lastDshRunning !== true) {
        lastStartedAt = t.toISOString()
        await safeLog('target.dsh_started', '检测到目标端 DSH 启动', {
          processCount: firstProbe.count,
          at: lastStartedAt,
        })
      }
      if (dshRunning === false && lastDshRunning === true) {
        lastStoppedAt = t.toISOString()
        await safeLog('target.dsh_stopped', '检测到目标端 DSH 已退出', {
          processCount: firstProbe.count,
          at: lastStoppedAt,
        })
      }
      if (dshRunning !== null) lastDshRunning = dshRunning

      const probeBlockers = []
      if (firstProbe.count === null) {
        probeBlockers.push({
          code: firstProbe.error ? 'target_dsh_probe_failed' : 'target_dsh_probe_unavailable',
          message: firstProbe.error
            ? `无法探测目标端 DSH 进程：${firstProbe.error.message ?? firstProbe.error}`
            : '当前系统无法探测目标端 DSH 进程数量。',
        })
      }
      const confirmations = []
      let finalCheck = null
      let state

      if (dshRunning === true) {
        const first = await verifyPass(probeBlockers)
        confirmations.push({ at: first.at, pass: first.ready, blockers: first.blockers })
        finalCheck = first
        if (first.ready) {
          await sleep(confirmDelayMs)
          const secondProbe = await probeProcessCount()
          const secondBlockers = []
          if (secondProbe.count === null) {
            secondBlockers.push({
              code: secondProbe.error ? 'target_dsh_probe_failed' : 'target_dsh_probe_unavailable',
              message: secondProbe.error
                ? `二次确认时无法探测目标端 DSH 进程：${secondProbe.error.message ?? secondProbe.error}`
                : '二次确认时无法探测目标端 DSH 进程数量。',
            })
          }
          const stillRunning = secondProbe.count === null ? null : secondProbe.count > 0
          const second = await verifyPass(secondBlockers)
          const secondPass = second.ready && stillRunning === true
          confirmations.push({ at: second.at, pass: secondPass, blockers: second.blockers })
          finalCheck = second
          if (stillRunning === true && second.ready) state = 'dsh_running_ready'
          else if (stillRunning === false) {
            state = 'dsh_stopped'
            lastDshRunning = false
            lastStoppedAt = second.at
          } else state = 'dsh_running_unsafe'
        } else {
          state = 'dsh_running_unsafe'
        }
      } else if (dshRunning === false) {
        const check = await verifyPass(probeBlockers)
        confirmations.push({ at: check.at, pass: check.ready, blockers: check.blockers })
        finalCheck = check
        state = 'dsh_stopped'
      } else {
        const check = await verifyPass(probeBlockers)
        check.ready = false
        confirmations.push({ at: check.at, pass: false, blockers: check.blockers })
        finalCheck = check
        state = 'unknown'
      }

      const ready = finalCheck?.ready === true && (state === 'dsh_stopped' || state === 'dsh_running_ready')
      status = {
        schema: TARGET_STARTUP_GUARD_STATUS_SCHEMA,
        ok: true,
        state,
        verdict: state === 'dsh_running_ready'
          ? 'ready'
          : state === 'dsh_running_unsafe'
            ? 'unsafe'
            : state === 'dsh_stopped'
              ? (ready ? 'prestart_ok' : 'prestart_blocked')
              : 'unknown',
        dshRunning,
        targetDshProcessCount: firstProbe.count,
        ready,
        preStartReady: ready,
        blockers: finalCheck?.blockers ?? [],
        warnings: finalCheck?.warnings ?? [],
        confirmations,
        source: finalCheck?.source ?? null,
        sync: finalCheck
          ? {
              localStagingUpdatedAt: finalCheck.local.stagingUpdatedAt,
              localWorkspaceFilesUpdatedAt: finalCheck.local.workspaceFilesUpdatedAt,
            }
          : null,
        targetRole: finalCheck?.targetRole ?? null,
        checkedAt: now().toISOString(),
        lastStartedAt,
        lastStoppedAt,
        pollMs,
        confirmDelayMs,
        heartbeatStaleMs,
      }
      await logTransition()
      return status
    } catch (error) {
      status = {
        ...initialStatus(),
        state: 'error',
        verdict: 'error',
        blockers: [{ code: error?.code ?? 'startup_guard_failed', message: error?.message ?? String(error) }],
        checkedAt: now().toISOString(),
      }
      return status
    } finally {
      checking = false
    }
  }

  async function noteSourceStatus(payload) {
    const t = now()
    heartbeat = sanitizeSourceStatus(payload, t.getTime(), t.toISOString())
    if (stateDir) {
      const file = path.join(path.resolve(stateDir), SOURCE_STATUS_FILE)
      const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
      try {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(temporary, JSON.stringify(heartbeat, null, 2), 'utf8')
        await rename(temporary, file)
      } catch {
        await rm(temporary, { force: true }).catch(() => {})
      }
    }
    return heartbeat
  }

  function getStatus() {
    return status
  }

  function start() {
    if (started) return
    started = true
    const loop = async () => {
      if (!started) return
      try {
        await checkNow()
      } catch {
        // checkNow records its own failures.
      }
      if (!started) return
      timer = setTimer(loop, pollMs)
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
    checkNow,
    noteSourceStatus,
    getStatus,
    getHeartbeat: () => heartbeat,
    start,
    stop,
  }
}
