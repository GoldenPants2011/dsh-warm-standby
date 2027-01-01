import { probeTargetSystem } from './process-probe.js'
import { isActiveNode } from './relationship.js'

export const STANDBY_GUARD_SCHEMA = 'dsh-warm-standby/standby-guard@1'
export const STANDBY_GUARD_DEFAULTS = Object.freeze({ intervalMs: 3000 })

/**
 * Local process detector for the symmetric pair. There is no pre-start hook:
 * the application cannot stop or intercept an externally launched DSH. While
 * this node is the standby, a running DSH is unsafe because it can write data
 * that the active node's snapshot sync does not know about.
 */
export function createStandbyGuard({
  relationshipStore,
  probe = null,
  dshExecutable = null,
  log = async () => {},
  intervalMs = STANDBY_GUARD_DEFAULTS.intervalMs,
  now = () => new Date(),
} = {}) {
  if (!relationshipStore) throw new Error('standby guard requires relationshipStore')
  let timer = null
  let lastStatus = {
    schema: STANDBY_GUARD_SCHEMA,
    state: 'unknown',
    ready: false,
    dshProcessCount: null,
    localIsActive: null,
    blockers: [],
    message: '尚未检测。',
    checkedAt: null,
  }
  let lastSignature = null

  async function probeCount() {
    const run = probe ?? probeTargetSystem
    const result = await run({ ...(dshExecutable ? { dshExecutable } : {}) })
    if (!result || !Number.isInteger(result.dshProcessCount)) return null
    return result.dshProcessCount
  }

  async function checkNow() {
    let relationship
    try {
      relationship = await relationshipStore.ensure()
    } catch (error) {
      lastStatus = {
        schema: STANDBY_GUARD_SCHEMA,
        state: 'unknown',
        ready: false,
        dshProcessCount: null,
        localIsActive: null,
        blockers: [{ code: 'relationship_unavailable', message: error.message ?? '关系状态不可用。' }],
        message: '关系状态不可用，无法判断本机 DSH 是否应该运行。',
        checkedAt: now().toISOString(),
      }
      return lastStatus
    }
    const localIsActive = isActiveNode(relationship)
    let dshProcessCount = null
    let probeError = null
    try {
      dshProcessCount = await probeCount()
    } catch (error) {
      probeError = error
    }
    const blockers = []
    let state
    let message
    if (dshProcessCount === null) {
      state = 'unknown'
      message = '无法确认本机 DSH 进程状态。'
      blockers.push({ code: 'dsh_probe_failed', message: probeError?.message ?? 'DSH 进程探测失败。' })
    } else if (localIsActive) {
      state = 'active'
      message = dshProcessCount > 0
        ? '本机是 active 节点，DSH 运行中。'
        : '本机是 active 节点，DSH 当前未运行。'
    } else if (dshProcessCount > 0) {
      state = 'standby_dsh_running'
      message = '本机是待命节点，但检测到 DSH 正在运行；这可能在待命端产生未同步的写入。请立即停止 DSH。'
      blockers.push({
        code: 'standby_dsh_running',
        message: `本机仍有 ${dshProcessCount} 个 DSH 进程；待在待命端启动 DSH 不安全。`,
      })
    } else {
      state = 'standby_dsh_stopped'
      message = '本机是待命节点，DSH 已停止。'
    }
    lastStatus = {
      schema: STANDBY_GUARD_SCHEMA,
      state,
      ready: state === 'standby_dsh_stopped' || state === 'active',
      dshProcessCount,
      localIsActive,
      activeNodeId: relationship.activeNodeId,
      nodeId: relationship.nodeId,
      epoch: relationship.epoch,
      blockers,
      message,
      checkedAt: now().toISOString(),
    }
    const signature = `${state}:${dshProcessCount ?? 'unknown'}:${relationship.nodeId}:${relationship.activeNodeId}:${relationship.epoch}`
    if (signature !== lastSignature) {
      lastSignature = signature
      await log('standby_guard', message, {
        state,
        dshProcessCount,
        localIsActive,
        activeNodeId: relationship.activeNodeId,
        epoch: relationship.epoch,
      }).catch(() => {})
    }
    return lastStatus
  }

  function start() {
    if (timer) return
    void checkNow().catch(() => {})
    timer = setInterval(() => {
      void checkNow().catch(() => {})
    }, intervalMs)
    timer.unref?.()
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
  }

  return {
    checkNow,
    getStatus: () => lastStatus,
    start,
    stop,
  }
}
