import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { readActivationBackup } from './activation-backup.js'
import { probeTargetSystem } from './activation-preflight.js'

export const ROLE_FLIP_ERROR_CODES = Object.freeze({
  sourceNotActive: 'role_flip_source_not_active',
  sourceNotFenced: 'role_flip_source_not_fenced',
  targetNotStandby: 'role_flip_target_not_standby',
  generationMismatch: 'role_flip_generation_mismatch',
  backupMissing: 'role_flip_activation_backup_missing',
  notApplied: 'role_flip_apply_steps_not_completed',
  targetDshRunning: 'role_flip_target_dsh_running',
  claimFailed: 'role_flip_target_claim_failed',
})

export class RoleFlipError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'RoleFlipError'
    this.code = code
  }
}

function nowIso() {
  return new Date().toISOString()
}

async function fileExistsWithSchema(file, schema) {
  try {
    const parsed = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    return parsed && parsed.schema === schema ? parsed : null
  } catch {
    return null
  }
}

/** Put the source into the fenced state for a specific activation. */
export async function fenceSourceOwnership({ roleStore, activationId } = {}) {
  if (typeof activationId !== 'string' || !activationId.trim()) {
    throw new RoleFlipError('role_flip_activation_missing', '缺少激活标识，不能进入写栅栏。')
  }
  const role = await roleStore.read()
  if (role.state === 'fenced' && role.owner === 'source' && role.activationId === activationId) {
    return role
  }
  if (role.state !== 'active' || role.owner !== 'source') {
    throw new RoleFlipError(ROLE_FLIP_ERROR_CODES.sourceNotActive, '源端当前不是活动写者，不能进入写栅栏。')
  }
  return roleStore.write({
    ...role,
    state: 'fenced',
    owner: 'source',
    activationId,
    updatedAt: nowIso(),
  })
}

/**
 * Target-side claim: only allowed after activation backup and both target
 * apply runs exist, target is standby owned by source at the expected
 * generation, and target DSH is stopped. Writes active/target generation+1.
 */
export async function claimTargetOwnership({
  stateDir,
  roleStore,
  activationId,
  generation,
  probe = probeTargetSystem,
} = {}) {
  if (typeof activationId !== 'string' || !activationId.trim()) {
    throw new RoleFlipError('role_flip_activation_missing', '缺少激活标识。')
  }
  const role = await roleStore.read()
  if (role.state !== 'standby' || role.owner !== 'source') {
    throw new RoleFlipError(ROLE_FLIP_ERROR_CODES.targetNotStandby, '目标端当前不是待命角色（owner=source），不能接管。')
  }
  if (!Number.isInteger(generation) || role.generation !== generation) {
    throw new RoleFlipError(ROLE_FLIP_ERROR_CODES.generationMismatch, '所有权代次与目标端当前代次不一致。')
  }
  const backup = await readActivationBackup(stateDir)
  if (!backup) {
    throw new RoleFlipError(ROLE_FLIP_ERROR_CODES.backupMissing, '缺少激活前备份，不能接管。')
  }
  const applyRun = await fileExistsWithSchema(
    path.join(path.resolve(stateDir), 'activation-apply-run.json'),
    'dsh-warm-standby/activation-apply-run@1',
  )
  const workspaceApplyRun = await fileExistsWithSchema(
    path.join(path.resolve(stateDir), 'workspace-files-apply-run.json'),
    'dsh-warm-standby/workspace-files-apply-run@1',
  )
  if (!applyRun || !workspaceApplyRun) {
    throw new RoleFlipError(
      ROLE_FLIP_ERROR_CODES.notApplied,
        '目标端尚未完成工作区文件写入和目标 DSH 数据写入，不能接管所有权。',
    )
  }
  let probeResult
  try {
    probeResult = await probe({})
  } catch (error) {
    throw new RoleFlipError('role_flip_target_probe_failed', `无法确认目标端 DSH 是否停止：${error.message}`)
  }
  if (probeResult?.dshProcessCount !== 0) {
    throw new RoleFlipError(
      ROLE_FLIP_ERROR_CODES.targetDshRunning,
      probeResult?.dshProcessCount > 0
        ? `目标端仍有 ${probeResult.dshProcessCount} 个 DSH 进程；必须先停止目标 DSH 才能接管。`
        : '无法确认目标端 DSH 进程数，拒绝接管。',
    )
  }
  return roleStore.write({
    ...role,
    state: 'active',
    owner: 'target',
    generation: role.generation + 1,
    activationId,
    updatedAt: nowIso(),
  })
}

/**
 * Source side of the flip: write fenced/owner=target generation+1, ask target
 * to claim, and restore the previous source state if the target claim fails.
 */
export async function completeSourceOwnership({ roleStore, activationId, claim } = {}) {
  if (typeof activationId !== 'string' || !activationId.trim()) {
    throw new RoleFlipError('role_flip_activation_missing', '缺少激活标识。')
  }
  if (typeof claim !== 'function') throw new Error('claim callback is required')
  const role = await roleStore.read()
  if (role.state !== 'fenced' || role.owner !== 'source' || role.activationId !== activationId) {
    throw new RoleFlipError(ROLE_FLIP_ERROR_CODES.sourceNotFenced, '源端尚未进入本次激活的写栅栏状态，不能完成所有权翻转。')
  }
  const nextGeneration = role.generation + 1
  const previous = role
  await roleStore.write({
    ...role,
    state: 'fenced',
    owner: 'target',
    generation: nextGeneration,
    activationId,
    updatedAt: nowIso(),
  })
  try {
    await claim({ activationId, generation: role.generation })
  } catch (error) {
    await roleStore.write(previous).catch(() => {})
    throw new RoleFlipError(
      ROLE_FLIP_ERROR_CODES.claimFailed,
      `目标端接管失败，源端已恢复写栅栏状态：${error.message}`,
      { cause: error },
    )
  }
  return roleStore.read()
}
