import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const ROLE_STATE_SCHEMA = 'dsh-warm-standby/role-state@1'
export const ROLE_STATE_FILE = 'role-state.json'

const LOCAL_ROLES = new Set(['source', 'target'])
const OWNERS = new Set(['source', 'target'])

const PRIOR_STATE_FILES = [
  'activation-confirmation.json',
  'activation-run.json',
  'activation-run.lock',
  'activation-backup.json',
  'activation-apply-run.json',
  'workspace-files-apply-run.json',
  'workspace-files-selection.json',
  'baseline.json',
  'staging-state.json',
  'workspace-files-staging-state.json',
  'path-mapping.json',
  'paths.json',
  'profile-installation.json',
  'profile-staging-state.json',
  'source-role-mirror.json',
]

const PRIOR_STATE_DIRECTORIES = [
  'activation-apply',
  'activation-backups',
  'activation-preview',
  'profile-staging',
  'role-failback',
  'staging-batches',
  'workspace-files-staging',
]

export class RoleStateError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'RoleStateError'
    this.code = code
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function blocker(code, message, scope) {
  return { code, message, scope }
}

/**
 * A missing role-state file is allowed to bootstrap only a genuinely fresh
 * state directory. Any durable operation artifacts mean the role file was
 * lost, moved, or deleted, and silently recreating generation 1 would risk a
 * dual writer. `link-key.txt` and the launcher script are configuration, not
 * evidence of a previous role lifecycle.
 */
export async function findPriorRoleStateArtifacts(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return []
  const base = path.resolve(stateDir)
  const found = []
  for (const name of PRIOR_STATE_FILES) {
    try {
      if ((await stat(path.join(base, name))).isFile()) found.push(name)
    } catch {}
  }
  for (const name of PRIOR_STATE_DIRECTORIES) {
    try {
      if ((await stat(path.join(base, name))).isDirectory()) found.push(`${name}/`)
    } catch {}
  }
  try {
    const log = await stat(path.join(base, 'logs', 'activity.jsonl'))
    if (log.isFile() && log.size > 0) found.push('logs/activity.jsonl')
  } catch {}
  return found
}

export function createInitialRoleState(localRole, now = new Date()) {
  if (!LOCAL_ROLES.has(localRole)) {
    throw new RoleStateError('role_state_invalid_role', `未知的本机角色：${String(localRole)}`)
  }
  const updatedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  return {
    schema: ROLE_STATE_SCHEMA,
    localRole,
    owner: 'source',
    generation: 1,
    state: localRole === 'source' ? 'active' : 'standby',
    activationId: null,
    updatedAt,
  }
}

export function assertValidRoleState(value, expectedLocalRole = null) {
  if (!isObject(value)) {
    throw new RoleStateError('role_state_invalid', '角色状态不是有效对象。')
  }
  if (value.schema !== ROLE_STATE_SCHEMA) {
    throw new RoleStateError('role_state_schema_mismatch', `角色状态模式版本不受支持：${String(value.schema)}`)
  }
  if (!LOCAL_ROLES.has(value.localRole)) {
    throw new RoleStateError('role_state_invalid_role', '角色状态的本机角色无效。')
  }
  if (expectedLocalRole && value.localRole !== expectedLocalRole) {
    throw new RoleStateError('role_state_role_mismatch', '角色状态与本机角色不一致。')
  }
  if (!OWNERS.has(value.owner)) {
    throw new RoleStateError('role_state_invalid_owner', '角色状态的活动写者无效。')
  }
  if (!Number.isInteger(value.generation) || value.generation < 1) {
    throw new RoleStateError('role_state_invalid_generation', '角色状态的所有权代次无效。')
  }
  if (typeof value.updatedAt !== 'string' || Number.isNaN(Date.parse(value.updatedAt))) {
    throw new RoleStateError('role_state_invalid_time', '角色状态缺少有效的更新时间。')
  }
  if (value.activationId !== null && value.activationId !== undefined && !isNonEmptyString(value.activationId)) {
    throw new RoleStateError('role_state_invalid_activation', '角色状态的激活标识无效。')
  }

  if (value.localRole === 'source') {
    if (value.state === 'active') {
      if (value.owner !== 'source') {
        throw new RoleStateError('role_state_invalid', '源端只有在拥有活动写者身份时才能处于 active。')
      }
    } else if (value.state === 'fenced') {
      if (!OWNERS.has(value.owner)) {
        throw new RoleStateError('role_state_invalid', '源端隔离状态的所有者无效。')
      }
    } else {
      throw new RoleStateError('role_state_invalid_state', '源端的角色状态无效。')
    }
  } else if (value.state === 'standby') {
    if (value.owner !== 'source') {
      throw new RoleStateError('role_state_invalid', '目标端在源端拥有写者身份时才能处于 standby。')
    }
  } else if (value.state === 'activating') {
    if (value.owner !== 'source') {
      throw new RoleStateError('role_state_invalid', '目标端接管期间所有者仍应为源端。')
    }
    if (!isNonEmptyString(value.activationId)) {
      throw new RoleStateError('role_state_invalid_activation', '目标端接管期间缺少激活标识。')
    }
  } else if (value.state === 'active') {
    if (value.owner !== 'target') {
      throw new RoleStateError('role_state_invalid', '目标端只有在拥有活动写者身份时才能处于 active。')
    }
  } else {
    throw new RoleStateError('role_state_invalid_state', '目标端的角色状态无效。')
  }
  return value
}

export function roleStateSummary(state) {
  if (!state) return null
  return {
    schema: state.schema ?? ROLE_STATE_SCHEMA,
    localRole: state.localRole ?? null,
    owner: state.owner ?? null,
    generation: state.generation ?? null,
    state: state.state ?? null,
    activationId: state.activationId ?? null,
    updatedAt: state.updatedAt ?? null,
  }
}

function summarizeUnsafe(state) {
  if (!isObject(state)) return { localRole: null, owner: null, generation: null, state: null }
  return {
    localRole: state.localRole ?? null,
    owner: state.owner ?? null,
    generation: state.generation ?? null,
    state: state.state ?? null,
  }
}

/**
 * Check the cooperative single-writer invariant across the two role states.
 * Missing/invalid/inconsistent peer state is reported as a blocker, never as
 * permission to write.
 */
export function evaluateRolePair(sourceState, targetState) {
  const blockers = []
  if (!sourceState) {
    blockers.push(blocker('role_state_source_missing', '源端角色状态缺失。', 'source'))
  }
  if (!targetState) {
    blockers.push(blocker('role_state_target_missing', '目标端角色状态缺失。', 'target'))
  }
  if (blockers.length > 0) {
    return { ok: false, blockers, source: summarizeUnsafe(sourceState), target: summarizeUnsafe(targetState) }
  }

  let source
  let target
  try {
    source = assertValidRoleState(sourceState, 'source')
  } catch (error) {
    blockers.push(blocker('role_state_source_invalid', error.message, 'source'))
  }
  try {
    target = assertValidRoleState(targetState, 'target')
  } catch (error) {
    blockers.push(blocker('role_state_target_invalid', error.message, 'target'))
  }
  if (blockers.length > 0) {
    return { ok: false, blockers, source: summarizeUnsafe(sourceState), target: summarizeUnsafe(targetState) }
  }

  if (source.generation !== target.generation) {
    blockers.push(blocker(
      'role_state_generation_mismatch',
      `源端代次 ${source.generation} 与目标端代次 ${target.generation} 不一致。`,
      'shared',
    ))
  }
  if (source.owner !== target.owner) {
    blockers.push(blocker(
      'role_state_owner_mismatch',
      '源端与目标端记录的活动写者不一致。',
      'shared',
    ))
  }
  if (source.state === 'active' && target.state === 'active') {
    blockers.push(blocker('role_state_dual_writer', '源端与目标端同时处于活动写者状态。', 'shared'))
  }
  if (source.owner === 'source' && target.owner === 'source') {
    if (target.state === 'activating') {
      if (source.state !== 'fenced') {
        blockers.push(blocker(
          'role_state_source_not_fenced',
          '目标端正在接管，但源端尚未进入写栅栏（fenced）状态。',
          'source',
        ))
      }
    } else if (target.state !== 'standby') {
      blockers.push(blocker('role_state_target_not_standby', '目标端当前不是待命状态。', 'target'))
    } else if (!['active', 'fenced'].includes(source.state)) {
      blockers.push(blocker('role_state_source_invalid_state', '源端当前状态不允许配合待命目标。', 'source'))
    }
  } else if (source.owner === 'target' && target.owner === 'target') {
    if (target.state !== 'active') {
      blockers.push(blocker('role_state_target_not_active', '活动写者已切换到目标端，但目标端角色状态不是 active。', 'target'))
    }
    if (source.state !== 'fenced') {
      blockers.push(blocker('role_state_source_not_fenced', '活动写者已切换到目标端，但源端尚未隔离。', 'source'))
    }
  } else if (source.owner === 'target' || target.owner === 'target') {
    if (target.state !== 'active' || source.state !== 'fenced') {
      blockers.push(blocker('role_state_incomplete_transition', '活动写者切换尚未在两端完成确认。', 'shared'))
    }
  }

  return {
    ok: blockers.length === 0,
    blockers,
    source: roleStateSummary(source),
    target: roleStateSummary(target),
  }
}

/**
 * Guard for source -> target staging writes. The target must still be a
 * standby owned by the source, and the source must be either active or
 * explicitly fenced (the fenced state is used for the final sync before a
 * future ownership flip). Any unknown or conflicting state denies the write.
 */
export function evaluateStagingGuard({ sourceRole, targetRole }) {
  const blockers = []
  let source = null
  let target = null
  try {
    source = assertValidRoleState(sourceRole, 'source')
  } catch (error) {
    blockers.push(blocker('role_state_source_invalid', error.message, 'source'))
  }
  try {
    target = assertValidRoleState(targetRole, 'target')
  } catch (error) {
    blockers.push(blocker('role_state_target_invalid', error.message, 'target'))
  }
  if (source && target) {
    if (target.state !== 'standby') {
      blockers.push(blocker('role_state_target_not_standby', '目标端不在待命状态，拒绝写入暂存。', 'target'))
    }
    if (source.owner !== 'source' || target.owner !== 'source') {
      blockers.push(blocker('role_state_owner_not_source', '目标暂存只允许当前拥有写者身份的源端写入。', 'shared'))
    }
    if (source.generation !== target.generation) {
      blockers.push(blocker('role_state_generation_mismatch', '两端所有权代次不一致，拒绝写入暂存。', 'shared'))
    }
  }
  blockers.push(...evaluateRolePair(sourceRole, targetRole).blockers)
  const unique = []
  const seen = new Set()
  for (const item of blockers) {
    const key = `${item.code}:${item.scope}:${item.message}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  return { ok: unique.length === 0, blockers: unique }
}

export class RoleStateStore {
  constructor({ stateDir, localRole }) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) throw new Error('stateDir is required')
    if (!LOCAL_ROLES.has(localRole)) throw new Error(`unknown local role: ${String(localRole)}`)
    this.stateDir = path.resolve(stateDir)
    this.localRole = localRole
    this.stateFile = path.join(this.stateDir, ROLE_STATE_FILE)
    this._ensuring = null
  }

  async ensure() {
    if (!this._ensuring) {
      this._ensuring = (async () => {
        try {
          return await this.read()
        } catch (error) {
          if (error instanceof RoleStateError && error.code === 'role_state_missing') {
            const artifacts = await findPriorRoleStateArtifacts(this.stateDir)
            if (artifacts.length > 0) {
              throw new RoleStateError(
                'role_state_missing_with_existing_state',
                `角色状态文件缺失，但状态目录中仍有历史状态（${artifacts.slice(0, 5).join('、')}${artifacts.length > 5 ? ' 等' : ''}）；已拒绝自动初始化为初始角色。请先停止两端写入，核对状态目录位置或备份，由操作者恢复角色状态后再启动。`,
              )
            }
            const initial = createInitialRoleState(this.localRole)
            await this.write(initial)
            return initial
          }
          throw error
        }
      })().finally(() => {
        this._ensuring = null
      })
    }
    return this._ensuring
  }

  async read() {
    let text
    try {
      text = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new RoleStateError('role_state_missing', '角色状态尚未初始化。', { cause: error })
      }
      throw new RoleStateError('role_state_read_failed', `角色状态读取失败：${error.message}`, { cause: error })
    }
    let parsed
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new RoleStateError('role_state_invalid', '角色状态不是有效 JSON。', { cause: error })
    }
    return assertValidRoleState(parsed, this.localRole)
  }

  async write(value) {
    const normalized = {
      schema: ROLE_STATE_SCHEMA,
      localRole: this.localRole,
      owner: value.owner,
      generation: value.generation,
      state: value.state,
      activationId: value.activationId ?? null,
      updatedAt: value.updatedAt ?? new Date().toISOString(),
    }
    assertValidRoleState(normalized, this.localRole)
    await mkdir(this.stateDir, { recursive: true })
    const temporary = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(normalized, null, 2), 'utf8')
    try {
      await rename(temporary, this.stateFile)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw new RoleStateError('role_state_write_failed', `角色状态写入失败：${error.message}`, { cause: error })
    }
    return normalized
  }

  async summary() {
    return roleStateSummary(await this.ensure())
  }
}
