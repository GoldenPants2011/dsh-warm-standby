import { randomUUID } from 'node:crypto'
import { mkdir, rename, stat } from 'node:fs/promises'
import path from 'node:path'
import { probeTargetSystem } from './activation-preflight.js'
import { assertValidRoleState, roleStateSummary } from './role-state.js'

const ARCHIVE_RECORD_FILES = [
  'activation-backup.json',
  'workspace-files-apply-run.json',
  'activation-apply-run.json',
]

export class RoleFailbackError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'RoleFailbackError'
    this.code = code
  }
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value)
  return date.toISOString()
}

async function fileExists(file) {
  try {
    return (await stat(file)).isFile()
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function restoreArchivedFiles(archiveDir, stateDir, files) {
  for (const name of files) {
    await rename(path.join(archiveDir, name), path.join(stateDir, name))
  }
}

async function archiveActivationRecords(stateDir, now) {
  const base = path.resolve(stateDir)
  const existing = []
  for (const name of ARCHIVE_RECORD_FILES) {
    if (await fileExists(path.join(base, name))) existing.push(name)
  }
  if (existing.length === 0) return { archiveDir: null, archiveName: null, files: [] }
  const stamp = toIso(now).replace(/[:.]/g, '-')
  const archiveDir = path.join(base, 'role-failback', `${stamp}-${randomUUID().slice(0, 8)}`)
  await mkdir(archiveDir, { recursive: true })
  const moved = []
  try {
    for (const name of existing) {
      await rename(path.join(base, name), path.join(archiveDir, name))
      moved.push(name)
    }
  } catch (error) {
    await restoreArchivedFiles(archiveDir, base, moved).catch(() => {})
    throw error
  }
  return { archiveDir, archiveName: path.basename(archiveDir), files: moved }
}

/**
 * Target side of a controlled failback. The target must be the active owner,
 * the source must have already entered the intermediate fenced/owner=source
 * state at generation+1, activation ids must match, and target DSH must be
 * stopped. Old activation backup/apply records are archived so a later
 * activation must create fresh artifacts.
 */
export async function demoteTargetOwnership({
  stateDir,
  roleStore,
  sourceRole,
  activationId,
  generation,
  probe = probeTargetSystem,
  now = new Date(),
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir || !roleStore) {
    throw new RoleFailbackError('role_failback_arguments_missing', '回切缺少目标端状态目录或角色存储。')
  }
  if (typeof activationId !== 'string' || !activationId.trim()) {
    throw new RoleFailbackError('role_failback_activation_missing', '回切缺少激活标识。')
  }
  if (!Number.isInteger(generation) || generation < 1) {
    throw new RoleFailbackError('role_failback_generation_invalid', '回切代次无效。')
  }
  const targetRole = await roleStore.ensure()
  if (targetRole.state !== 'active' || targetRole.owner !== 'target') {
    throw new RoleFailbackError('role_failback_target_not_active', '目标端当前不是活动写者，不能回切。')
  }
  let source
  try {
    source = assertValidRoleState(sourceRole, 'source')
  } catch (error) {
    throw new RoleFailbackError('role_failback_source_role_invalid', `源端回切角色无效：${error.message}`, { cause: error })
  }
  if (source.state !== 'fenced' || source.owner !== 'source') {
    throw new RoleFailbackError('role_failback_source_not_fenced', '源端尚未进入回切中间态（fenced/owner=source）。')
  }
  if (source.activationId !== activationId || targetRole.activationId !== activationId) {
    throw new RoleFailbackError('role_failback_activation_mismatch', '两端激活标识不一致，拒绝回切。')
  }
  if (targetRole.generation !== generation || source.generation !== generation + 1) {
    throw new RoleFailbackError('role_failback_generation_mismatch', '两端代次不符合回切序列，拒绝回切。')
  }
  let probeResult
  try {
    probeResult = await probe({})
  } catch (error) {
    throw new RoleFailbackError('role_failback_target_probe_failed', `无法确认目标端 DSH 是否停止：${error.message}`, { cause: error })
  }
  if (probeResult?.dshProcessCount !== 0) {
    throw new RoleFailbackError(
      'role_failback_target_dsh_running',
      probeResult?.dshProcessCount > 0
        ? `目标端仍有 ${probeResult.dshProcessCount} 个 DSH 进程；回切前必须停止目标 DSH。`
        : '无法确认目标端 DSH 进程数，拒绝回切。',
    )
  }
  let archived
  try {
    archived = await archiveActivationRecords(stateDir, now)
  } catch (error) {
    throw new RoleFailbackError('role_failback_archive_failed', `归档目标端旧激活记录失败：${error.message}`, { cause: error })
  }
  try {
    const demoted = await roleStore.write({
      ...targetRole,
      state: 'standby',
      owner: 'source',
      generation: targetRole.generation + 1,
      activationId: null,
      updatedAt: toIso(now),
    })
    return {
      roleState: roleStateSummary(demoted),
      archiveName: archived.archiveName,
      archivedFiles: archived.files,
    }
  } catch (error) {
    if (archived.archiveDir) {
      await restoreArchivedFiles(archived.archiveDir, path.resolve(stateDir), archived.files).catch(() => {})
    }
    throw new RoleFailbackError('role_failback_target_write_failed', `目标端降级写入失败：${error.message}`, { cause: error })
  }
}

/**
 * Source side of failback. The source enters fenced/owner=source at
 * generation+1 before asking the target to demote; if that request fails the
 * original fenced/owner=target state is restored. Only after the target is
 * standby does the source become active again.
 */
export async function failbackSourceOwnership({
  roleStore,
  activationId,
  demote,
  now = new Date(),
} = {}) {
  if (!roleStore || typeof demote !== 'function') {
    throw new RoleFailbackError('role_failback_arguments_missing', '回切缺少源端角色存储或目标端回调。')
  }
  if (typeof activationId !== 'string' || !activationId.trim()) {
    throw new RoleFailbackError('role_failback_activation_missing', '回切缺少激活标识。')
  }
  const role = await roleStore.read()
  if (role.state !== 'fenced' || role.owner !== 'target' || role.activationId !== activationId) {
    throw new RoleFailbackError(
      'role_failback_source_not_owned_by_target',
      '源端当前不是由目标端接管的 fenced/owner=target 状态，不能回切。',
    )
  }
  const previous = role
  const nextGeneration = role.generation + 1
  const intermediate = await roleStore.write({
    ...role,
    state: 'fenced',
    owner: 'source',
    generation: nextGeneration,
    activationId: role.activationId,
    updatedAt: toIso(now),
  })
  try {
    await demote({
      activationId,
      generation: role.generation,
      sourceRole: roleStateSummary(intermediate),
    })
  } catch (error) {
    await roleStore.write(previous).catch(() => {})
    throw new RoleFailbackError(
      'role_failback_target_demote_failed',
      `目标端回切失败，源端已恢复原状态：${error.message}`,
      { cause: error },
    )
  }
  try {
    return await roleStore.write({
      ...intermediate,
      state: 'active',
      owner: 'source',
      generation: nextGeneration,
      activationId: null,
      updatedAt: toIso(now),
    })
  } catch (error) {
    throw new RoleFailbackError(
      'role_failback_source_activate_failed',
      `目标端已降级，但源端恢复 active 失败：${error.message}`,
      { cause: error },
    )
  }
}
