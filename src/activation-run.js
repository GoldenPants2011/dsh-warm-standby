import { randomUUID } from 'node:crypto'
import { open, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { clearActivationConfirmation, getActivationConfirmationStatus } from './activation-confirmation.js'
import { probeTargetSystem } from './activation-preflight.js'
import { completeSourceOwnership, fenceSourceOwnership } from './role-flip.js'
import { roleStateSummary } from './role-state.js'
import { checkSourceIdle } from './source-idle.js'
import { stopSourceDsh } from './source-process-control.js'

export const ACTIVATION_RUN_SCHEMA = 'dsh-warm-standby/activation-run@1'
export const ACTIVATION_RUN_FILE = 'activation-run.json'
export const ACTIVATION_RUN_LOCK_FILE = 'activation-run.lock'

export class ActivationRunError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ActivationRunError'
    this.code = code
    this.step = options?.step ?? null
  }
}

const STEP_DEFINITIONS = [
  { key: 'validate', label: '校验激活确认与源端角色' },
  { key: 'target-check', label: '确认目标端待命角色与连接' },
  { key: 'source-drain', label: '确认源端写入安静（排空）' },
  { key: 'source-stop', label: '停止源端 DSH（可选）' },
  { key: 'source-probe', label: '确认源端 DSH 已停止' },
  { key: 'fence', label: '源端进入写栅栏' },
  { key: 'workspace-files', label: '目标端写入工作区文件' },
  { key: 'dsh-data', label: '目标端写入目标 DSH 数据' },
  { key: 'ownership', label: '完成所有权翻转（目标端 active）' },
]

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value)
  return date.toISOString()
}

function runFilePath(stateDir) {
  return path.join(path.resolve(stateDir), ACTIVATION_RUN_FILE)
}

function lockFilePath(stateDir) {
  return path.join(path.resolve(stateDir), ACTIVATION_RUN_LOCK_FILE)
}

async function persistRun(stateDir, run) {
  const file = runFilePath(stateDir)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(run, null, 2), 'utf8')
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

export async function readActivationRun(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return null
  let text
  try {
    text = await readFile(runFilePath(stateDir), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    return parsed && parsed.schema === ACTIVATION_RUN_SCHEMA ? parsed : null
  } catch {
    return null
  }
}

async function acquireRunLock(stateDir, run) {
  const file = lockFilePath(stateDir)
  let handle
  try {
    handle = await open(file, 'wx')
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new ActivationRunError(
        'activation_run_in_progress',
        '已有激活器正在运行，或上次运行未正常结束而留下了激活锁；请确认没有激活器在运行后再处理残留锁。',
      )
    }
    throw error
  }
  try {
    await handle.writeFile(JSON.stringify({
      pid: process.pid,
      runId: run.runId,
      startedAt: run.startedAt,
    }), 'utf8')
  } finally {
    await handle.close()
  }
}

async function probeSourceDshCount(probeSource, step) {
  let result
  try {
    result = await probeSource({})
  } catch (error) {
    throw new ActivationRunError(
      'activation_source_probe_failed',
      `无法确认源端 DSH 是否停止：${error.message}`,
      { step, cause: error },
    )
  }
  if (!Number.isInteger(result?.dshProcessCount)) {
    throw new ActivationRunError(
      'activation_source_probe_failed',
      '无法确认源端 DSH 进程数，拒绝执行激活器。',
      { step },
    )
  }
  return { count: result.dshProcessCount, platform: result.platform ?? null }
}

async function ensureSourceStopped(probeSource, step) {
  const { count, platform } = await probeSourceDshCount(probeSource, step)
  if (count === 0) return { dshProcessCount: 0, platform }
  throw new ActivationRunError(
    'activation_source_dsh_running',
    `源端仍有 ${count} 个 DSH 进程；请先停止源端 DSH 与所有写入任务，再执行激活器。`,
    { step },
  )
}

/**
 * Run the full controlled activation sequence on the source side.
 *
 * Order: validate the unexpired confirmation and source role, require the
 * source DSH to be stopped, check the target standby role over the encrypted
 * link, fence the source, ask the target to apply workspace files and DSH
 * data, then perform the two-end ownership flip. It never stops DSH, starts
 * the target DSH, or launches external processes.
 */
export async function runSourceActivation({
  stateDir,
  roleStore,
  client,
  confirm = false,
  writeOnly = false,
  probeSource = probeTargetSystem,
  stopSource = false,
  sourceStop = stopSourceDsh,
  sourceStopTimeoutMs = 60000,
  drainSource = false,
  drainMs = 5000,
  drainTimeoutMs = 60000,
  drainPollMs = 500,
  dshHome = null,
  checkIdle = checkSourceIdle,
  now = new Date(),
  clock = () => new Date(),
  writeRecord = true,
  lock = writeRecord,
  onProgress = null,
} = {}) {
  if (confirm !== true) {
    throw new ActivationRunError('activation_run_confirmation_required', '执行激活器需要显式确认（confirm:true）。')
  }
  if (typeof stateDir !== 'string' || !stateDir || !roleStore || !client) {
    throw new ActivationRunError('activation_run_arguments_missing', '激活器缺少状态目录、角色存储或目标端连接。')
  }
  if (typeof client.ping !== 'function'
    || typeof client.activationApplyWorkspaceFiles !== 'function'
    || typeof client.activationApplyDshData !== 'function'
    || (!writeOnly && typeof client.activationClaim !== 'function')) {
    throw new ActivationRunError('activation_run_client_invalid', '激活器的目标端连接能力不完整。')
  }

  const run = {
    schema: ACTIVATION_RUN_SCHEMA,
    runId: randomUUID(),
    activationId: null,
    startedAt: toIso(clock()),
    finishedAt: null,
    state: 'running',
    ok: false,
    mode: writeOnly ? 'write-only' : 'ownership-flip',
    ownershipFlipped: false,
    currentStep: 'validate',
    steps: STEP_DEFINITIONS
      .filter(step => (step.key !== 'source-stop' || stopSource)
        && (step.key !== 'source-drain' || drainSource)
        && (step.key !== 'ownership' || !writeOnly))
      .map(step => ({
      key: step.key,
      label: step.label,
      state: 'pending',
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
    })),
    confirmation: null,
    sourceRoleBefore: null,
    sourceRoleAfter: null,
    targetRole: null,
    error: null,
    note: writeOnly
    ? '仅写入模式：按序执行目标端待命检查、源端 DSH 已停止检查、源端写栅栏、目标端写入工作区文件与目标 DSH 数据，然后停止；不会执行所有权翻转，不会启动目标 DSH。完成后源端保持 fenced/owner=source，目标端保持 standby。'
      : (stopSource
    ? '激活器按序执行目标端待命检查、源端写入安静检查（若启用）、源端停源（已显式启用）、源端写栅栏、目标端写入工作区文件、目标端写入目标 DSH 数据与所有权翻转；不会启动目标 DSH。'
    : '激活器按序执行目标端待命检查、源端 DSH 已停止检查、写栅栏、目标端写入工作区文件、目标端写入目标 DSH 数据与所有权翻转；未启用自动停源，也不会启动目标 DSH。'),
  }
  let locked = false
  const stepByKey = key => run.steps.find(step => step.key === key)
  const markStep = (key, state, extra = {}) => {
    const step = stepByKey(key)
    step.state = state
    if (state === 'running') step.startedAt = toIso(clock())
    else step.finishedAt = toIso(clock())
    Object.assign(step, extra)
    run.currentStep = state === 'running' ? key : null
    if (typeof onProgress === 'function') {
      try {
        onProgress({
          key,
          phase: key,
          label: step.label,
          message: `${step.label}${state === 'running' ? '（执行中）' : state === 'done' ? '（完成）' : state === 'failed' ? '（失败）' : ''}`,
          completed: run.steps.filter(item => item.state === 'done').length,
          total: STEP_DEFINITIONS.length,
          unit: 'steps',
        })
      } catch {
        // Progress is diagnostic only; never break the activation run.
      }
    }
  }
  const persist = async () => {
    if (writeRecord) await persistRun(stateDir, run)
  }
  const step = async (key, action) => {
    markStep(key, 'running')
    await persist()
    try {
      const result = await action()
      markStep(key, 'done', { result: result ?? null, error: null })
      await persist()
      return result
    } catch (error) {
      const wrapped = error instanceof ActivationRunError
        ? error
        : new ActivationRunError(error.code ?? 'activation_run_failed', error.message ?? String(error), {
            cause: error,
            step: key,
          })
      if (!wrapped.step) wrapped.step = key
      markStep(key, 'failed', {
        error: { code: wrapped.code, message: wrapped.message, step: wrapped.step ?? key },
      })
      throw wrapped
    }
  }

  let role = null
  let confirmation = null
  let fencedRole = null
  if (lock) {
    await acquireRunLock(stateDir, run)
    locked = true
  }
  try {
    await persist()

    await step('validate', async () => {
      const status = await getActivationConfirmationStatus(stateDir, now)
      if (!status.valid) {
        throw new ActivationRunError(
          status.confirmation ? 'activation_confirmation_expired' : 'activation_confirmation_missing',
          status.confirmation
            ? '激活确认已过期，请重新执行激活准备。'
            : '尚无激活确认，请先执行激活准备。',
          { step: 'validate' },
        )
      }
      confirmation = status.confirmation
      run.activationId = confirmation.id
      run.confirmation = {
        id: confirmation.id,
        createdAt: confirmation.createdAt ?? null,
        expiresAt: confirmation.expiresAt ?? null,
        generation: Number.isInteger(confirmation.generation) ? confirmation.generation : null,
      }
      role = await roleStore.ensure()
      run.sourceRoleBefore = roleStateSummary(role)
      if (role.owner === 'target' || (role.state === 'fenced' && role.owner === 'target')) {
        throw new ActivationRunError('activation_already_completed', '源端所有权已交给目标端，不能再次执行激活器。', { step: 'validate' })
      }
      if (role.owner !== 'source' || !['active', 'fenced'].includes(role.state)) {
        throw new ActivationRunError(
          'activation_source_role_blocked',
          `源端当前角色（${role.state}，所有者 ${role.owner}）不允许执行激活器。`,
          { step: 'validate' },
        )
      }
      if (role.state === 'fenced' && role.activationId !== confirmation.id) {
        throw new ActivationRunError(
          'activation_source_fenced_by_other',
          '源端已为另一份激活确认进入写栅栏，不能用当前确认继续。',
          { step: 'validate' },
        )
      }
      if (Number.isInteger(confirmation.generation) && confirmation.generation !== role.generation) {
        throw new ActivationRunError(
          'activation_generation_mismatch',
          '源端所有权代次与激活确认不一致，请重新执行激活准备。',
          { step: 'validate' },
        )
      }
      return {
        activationId: confirmation.id,
        sourceState: role.state,
        generation: role.generation,
        expiresAt: confirmation.expiresAt ?? null,
      }
    })

    await step('target-check', async () => {
      const currentRole = await roleStore.read()
      let ping
      try {
        ping = await client.ping({ sourceRole: roleStateSummary(currentRole) })
      } catch (error) {
        throw new ActivationRunError(
          error.code ?? 'activation_target_unreachable',
          `无法确认目标端状态：${error.message}`,
          { step: 'target-check', cause: error },
        )
      }
      const targetRole = ping?.roleState ?? null
      if (!targetRole) {
        throw new ActivationRunError('activation_target_role_missing', '目标端未返回角色状态，拒绝执行激活器。', { step: 'target-check' })
      }
      if (targetRole.state !== 'standby' || targetRole.owner !== 'source') {
        throw new ActivationRunError(
          'activation_target_not_standby',
          `目标端当前角色（${targetRole.state}，所有者 ${targetRole.owner}）不是待命角色，拒绝执行激活器。`,
          { step: 'target-check' },
        )
      }
      if (ping?.roleCheck?.ok !== true) {
        const blocker = ping?.roleCheck?.blockers?.[0]
        throw new ActivationRunError(
          blocker?.code ?? 'activation_role_check_failed',
          blocker?.message ?? '双端角色校验未通过，拒绝执行激活器。',
          { step: 'target-check' },
        )
      }
      run.targetRole = roleStateSummary(targetRole)
      return { targetRole: roleStateSummary(targetRole), roleCheck: ping?.roleCheck ?? null }
    })

    if (drainSource) {
      await step('source-drain', async () => {
        const before = await probeSourceDshCount(probeSource, 'source-drain')
        if (before.count === 0) {
          return { idle: true, skipped: true, reason: '源端 DSH 已停止', quietMs: 0, fileCount: null, observedChanges: 0, polls: 0 }
        }
        if (!dshHome) {
          throw new ActivationRunError('activation_source_dsh_home_missing', '未配置源端 DSH 数据目录，无法确认写入是否安静。', { step: 'source-drain' })
        }
        let result
        try {
          result = await checkIdle({
            dshHome,
            quietMs: drainMs,
            timeoutMs: drainTimeoutMs,
            pollMs: drainPollMs,
          })
        } catch (error) {
          throw new ActivationRunError(
            error.code ?? 'activation_source_idle_check_failed',
            `无法确认源端写入是否安静：${error.message}`,
            { step: 'source-drain', cause: error },
          )
        }
        if (!result?.idle) {
          throw new ActivationRunError(
            'activation_source_not_idle',
            `源端 DSH 数据在 ${result?.quietMs ?? drainMs} ms 安静窗口内仍有变化，拒绝自动停源；请等待任务结束后重试，或用 --drain-ms 0 显式跳过。`,
            { step: 'source-drain' },
          )
        }
        return {
          idle: true,
          skipped: result.skipped === true,
          quietMs: result.quietMs ?? drainMs,
          fileCount: result.fileCount ?? null,
          observedChanges: result.observedChanges ?? 0,
          polls: result.polls ?? 0,
        }
      })
    }

    if (stopSource) {
      await step('source-stop', async () => {
        const before = await probeSourceDshCount(probeSource, 'source-stop')
        if (before.count === 0) {
          return { alreadyStopped: true, priorProcessCount: 0, stoppedProcessCount: 0, remainingProcessCount: 0 }
        }
        if (typeof sourceStop !== 'function') {
          throw new ActivationRunError('activation_source_stop_unavailable', '未配置源端停源控制器，无法执行自动停源。', { step: 'source-stop' })
        }
        let stopped
        try {
          stopped = await sourceStop({ timeoutMs: sourceStopTimeoutMs })
        } catch (error) {
          if (error instanceof ActivationRunError) throw error
          throw new ActivationRunError(
            error.code ?? 'activation_source_stop_failed',
            `源端停源失败：${error.message}`,
            { step: 'source-stop', cause: error },
          )
        }
        if (stopped?.remainingProcessCount !== 0) {
          throw new ActivationRunError('activation_source_stop_failed', '源端停源后仍检测到 DSH 进程，未继续激活。', { step: 'source-stop' })
        }
        return {
          alreadyStopped: false,
          priorProcessCount: Number.isInteger(stopped?.priorProcessCount) ? stopped.priorProcessCount : before.count,
          stoppedProcessCount: Number.isInteger(stopped?.stoppedProcessCount) ? stopped.stoppedProcessCount : null,
          remainingProcessCount: 0,
        }
      })
    }

    await step('source-probe', async () => ensureSourceStopped(probeSource, 'source-probe'))

    await step('fence', async () => {
      fencedRole = await fenceSourceOwnership({
        roleStore,
        activationId: confirmation.id,
      })
      return roleStateSummary(fencedRole)
    })

    await step('workspace-files', async () => {
      const response = await client.activationApplyWorkspaceFiles({
        activationId: confirmation.id,
        generation: fencedRole.generation,
        sourceRole: roleStateSummary(fencedRole),
      })
      return response?.result ?? null
    })

    await step('dsh-data', async () => {
      const response = await client.activationApplyDshData({
        activationId: confirmation.id,
        generation: fencedRole.generation,
        sourceRole: roleStateSummary(fencedRole),
      })
      return response?.result ?? null
    })

    if (writeOnly) {
      run.sourceRoleAfter = roleStateSummary(await roleStore.read())
      run.ownershipFlipped = false
    } else {
      let claimedTargetRole = null
      await step('ownership', async () => {
        await ensureSourceStopped(probeSource, 'ownership')
        const finalRole = await completeSourceOwnership({
          roleStore,
          activationId: confirmation.id,
          claim: async ({ activationId, generation }) => {
            const response = await client.activationClaim({ activationId, generation })
            claimedTargetRole = response?.roleState ?? null
          },
        })
        run.sourceRoleAfter = roleStateSummary(finalRole)
        run.targetRole = claimedTargetRole ?? run.targetRole
        run.ownershipFlipped = true
        return {
          sourceRole: roleStateSummary(finalRole),
          targetRole: claimedTargetRole,
        }
      })
    }

    run.state = 'completed'
    run.ok = true
    run.finishedAt = toIso(clock())
    run.currentStep = null
    await persist()
    return run
  } catch (error) {
    const normalized = error instanceof ActivationRunError
      ? error
      : new ActivationRunError(error.code ?? 'activation_run_failed', error.message ?? String(error), {
          cause: error,
          step: run.currentStep,
        })
    if (!normalized.step) normalized.step = run.currentStep
    if (run.currentStep) {
      const current = stepByKey(run.currentStep)
      if (current && current.state === 'running') {
        markStep(run.currentStep, 'failed', {
          error: { code: normalized.code, message: normalized.message, step: normalized.step ?? run.currentStep },
        })
      }
    }
    if (run.sourceRoleBefore) {
      try {
        run.sourceRoleAfter = roleStateSummary(await roleStore.read())
      } catch {}
    }
    run.state = 'failed'
    run.ok = false
    run.finishedAt = toIso(clock())
    run.currentStep = null
    run.error = {
      code: normalized.code,
      message: normalized.message,
      step: normalized.step ?? null,
    }
    try {
      await persist()
    } catch {}
    normalized.run = run
    throw normalized
  } finally {
    if (locked) {
      await rm(lockFilePath(stateDir), { force: true }).catch(() => {})
    }
  }
}

/**
 * Release a source-side fence only for the narrow, verifiable case where the
 * latest activation stopped at the target workspace-files plan before any
 * target file was written. The target must still be the same-generation
 * standby writer. This restores the pre-fence active source role without
 * touching target data or ownership.
 */
/**
 * Cancel a source-only write fence and return this source to the active writer.
 * The target must still be same-generation standby, its DSH must be stopped,
 * and it must not have any workspace/DSH activation apply record. The current
 * activation confirmation is cleared so a new prepare is required.
 */
export async function cancelSourceFence({
  stateDir,
  roleStore,
  client,
  confirm = false,
  now = new Date(),
} = {}) {
  if (confirm !== true) {
    throw new ActivationRunError(
      'activation_fence_cancel_confirmation_required',
      '取消源端写栅栏必须显式提交 confirm:true。',
    )
  }
  if (typeof stateDir !== 'string' || !stateDir || !roleStore || !client) {
    throw new ActivationRunError('activation_fence_cancel_unavailable', '取消源端写栅栏所需的环境不可用。')
  }
  const role = await roleStore.ensure()
  if (role.state !== 'fenced' || role.owner !== 'source' || !role.activationId) {
    throw new ActivationRunError(
      'activation_fence_cancel_not_fenced',
      `源端当前角色（${role.state}/${role.owner}）不在可取消的写栅栏状态。`,
    )
  }
  let response
  try {
    response = await client.activationFenceCancel({
      sourceRole: roleStateSummary(role),
      activationId: role.activationId,
      generation: role.generation,
    })
  } catch (error) {
    if (error instanceof ActivationRunError) throw error
    throw new ActivationRunError(
      error?.code ?? 'activation_fence_cancel_target_check_failed',
      error?.message ?? '无法确认目标端状态，取消写栅栏已中止。',
      { cause: error },
    )
  }
  const targetRole = response?.roleState ?? null
  if (!targetRole
    || targetRole.state !== 'standby'
    || targetRole.owner !== 'source'
    || targetRole.generation !== role.generation) {
    throw new ActivationRunError(
      'activation_fence_cancel_unexpected_target_state',
      '目标端返回了意外的角色状态，取消写栅栏已中止。',
    )
  }
  await clearActivationConfirmation(stateDir)
  const cancelledAt = toIso(now)
  const updated = await roleStore.write({
    ...role,
    state: 'active',
    owner: 'source',
    generation: role.generation,
    activationId: null,
    updatedAt: cancelledAt,
  })
  try {
    const run = await readActivationRun(stateDir)
    if (run && run.activationId && run.activationId === role.activationId) {
      await persistRun(stateDir, {
        ...run,
        fenceCancelledAt: cancelledAt,
        fenceCancelledReason: 'manual-cancel',
        fenceCancelledActivationId: role.activationId,
      })
    }
  } catch {
    // Cancelling the fence is already complete; run annotation is best-effort.
  }
  try {
    await client.ping({ sourceRole: roleStateSummary(updated) })
  } catch {
    // The next status/heartbeat refresh will update the target's source mirror.
  }
  return {
    roleState: roleStateSummary(updated),
    previousActivationId: role.activationId,
    targetRole: roleStateSummary(targetRole),
    targetDshProcessCount: response?.targetDshProcessCount ?? null,
    fenceCancelledAt: cancelledAt,
    confirmationCleared: true,
  }
}

export async function releaseFailedSourceFence({
  stateDir,
  roleStore,
  client,
  confirm = false,
  now = new Date(),
} = {}) {
  if (confirm !== true) {
    throw new ActivationRunError(
      'activation_release_confirmation_required',
      '解除源端写栅栏必须显式提交 confirm:true。',
    )
  }
  if (typeof stateDir !== 'string' || !stateDir || !roleStore || !client) {
    throw new ActivationRunError('activation_release_unavailable', '解除源端写栅栏所需的运行环境不可用。')
  }
  const role = await roleStore.ensure()
  if (role.state !== 'fenced' || role.owner !== 'source') {
    throw new ActivationRunError(
      'activation_release_role_invalid',
      `源端当前角色（${role.state}，所有者 ${role.owner}）不在可解除的写栅栏状态。`,
    )
  }
  const run = await readActivationRun(stateDir)
  if (!run || run.state !== 'failed') {
    throw new ActivationRunError(
      'activation_release_run_missing',
      '没有可核对的失败激活记录，不能解除源端写栅栏。',
    )
  }
  if (!run.activationId || role.activationId !== run.activationId) {
    throw new ActivationRunError(
      'activation_release_run_mismatch',
      '当前写栅栏与最近一次失败的激活记录不匹配，不能解除源端写栅栏。',
    )
  }
  const failed = (run.steps ?? []).find(step => step.state === 'failed')
  const failureCode = failed?.error?.code ?? run.error?.code ?? null
  if (!failed || failed.key !== 'workspace-files' || failureCode !== 'workspace_files_apply_plan_blocked') {
    throw new ActivationRunError(
      'activation_release_not_safe',
      '只有最近一次激活在写入任何目标文件之前失败时，才允许解除源端写栅栏；其他失败请按运行记录处理或走正式回切流程。',
    )
  }
  let ping
  try {
    ping = await client.ping({ sourceRole: roleStateSummary(role) })
  } catch (error) {
    throw new ActivationRunError(
      'activation_release_target_unreachable',
      `无法确认目标端状态：${error.message}`,
      { cause: error },
    )
  }
  const targetRole = ping?.roleState ?? null
  if (
    !targetRole
    || targetRole.state !== 'standby'
    || targetRole.owner !== 'source'
    || targetRole.generation !== role.generation
  ) {
    throw new ActivationRunError(
      'activation_release_target_not_standby',
      '目标端当前不是同一代次的待命角色（standby/owner=source），不能解除源端写栅栏。',
    )
  }
  if (ping?.roleCheck?.ok !== true) {
    throw new ActivationRunError(
      'activation_release_role_check_failed',
      '双端角色校验未通过，不能解除源端写栅栏。',
    )
  }
  const releasedAt = toIso(now)
  const updated = await roleStore.write({
    state: 'active',
    owner: 'source',
    generation: role.generation,
    activationId: null,
    updatedAt: releasedAt,
  })
  try {
    await persistRun(stateDir, {
      ...run,
      fenceReleasedAt: releasedAt,
      fenceReleasedReason: failureCode,
      fenceReleasedActivationId: role.activationId,
    })
  } catch {
    // The role state is already safely restored; the history annotation is best-effort.
  }
  return {
    roleState: roleStateSummary(updated),
    previousActivationId: role.activationId,
    targetRole: roleStateSummary(targetRole),
    fenceReleasedAt: releasedAt,
  }
}
