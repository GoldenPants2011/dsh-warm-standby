import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { readActivationBackup } from './activation-backup.js'
import { assertValidRoleState, roleStateSummary } from './role-state.js'

export const SOURCE_ROLE_MIRROR_SCHEMA = 'dsh-warm-standby/source-role-mirror@1'
export const SOURCE_ROLE_MIRROR_FILE = 'source-role-mirror.json'

async function fileExists(file) {
  try {
    return (await stat(file)).isFile()
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * Single global flow stage used by both applications. Target-side durable
 * artifacts plus source/target role states are the shared facts; source-local
 * preflight or confirmation state must not advance only the source UI.
 */
export function computeFlowStageIndex({
  sourceRole = null,
  targetRole = null,
  stagingExists = false,
  activationBackup = false,
  applyRuns = null,
} = {}) {
  const sourceState = sourceRole?.state ?? null
  const targetState = targetRole?.state ?? null
  if (targetState === 'active') return 6
  if (sourceState === 'fenced' || targetState === 'activating') return 5
  if (applyRuns?.workspaceFiles || applyRuns?.activation) return 5
  if (activationBackup) return 4
  if (stagingExists) return 3
  if (targetRole || sourceRole) return 2
  return 0
}

function openActionLock() {
  return { locked: false, code: null, message: null }
}

function blockedActionLock(code, message) {
  return { locked: true, code, message }
}

/**
 * Derive action interlocks from durable target evidence and both role states.
 * Once stage 06 has started (source fenced, target activating/active, or any
 * target write record exists), earlier-stage mutating actions are locked.
 * Read-only actions and explicit recovery actions are intentionally not listed.
 */
export function computeFlowActionLocks({
  sourceRole = null,
  targetRole = null,
  applyRuns = null,
} = {}) {
  const sourceState = sourceRole?.state ?? null
  const targetState = targetRole?.state ?? null
  const targetActive = targetState === 'active'
  const dshApplied = applyRuns?.activation === true
  const writeStarted = applyRuns?.workspaceFiles === true || dshApplied
  const fenced = sourceState === 'fenced' || targetState === 'activating'
  const stage06Started = targetActive || fenced || writeStarted
  const targetWriteRoleReady = targetState === 'standby' && targetRole?.owner === 'source'
  const sourceWriteFenceReady = sourceState === 'fenced'
    && sourceRole?.owner === 'source'
    && Boolean(sourceRole?.activationId)
    && Number.isInteger(sourceRole?.generation)
    && Number.isInteger(targetRole?.generation)
    && sourceRole.generation === targetRole.generation

  let stageMessage = null
  if (targetActive) {
    stageMessage = '目标端已是活动写者，更早阶段的改动已锁定；如需回到源端，请使用正式回切流程。'
  } else if (fenced) {
    stageMessage = '源端已进入写栅栏或目标端正在激活，更早阶段的改动已锁定，避免与激活流程并发。'
  } else if (writeStarted) {
    stageMessage = '目标端已有工作区文件或目标 DSH 数据写入记录，更早阶段的改动已锁定，避免覆盖或破坏已写入的目标数据。'
  }
  const earlyAction = stage06Started
    ? blockedActionLock('stage_locked', stageMessage)
    : openActionLock()
  const workspaceFilesApply = targetActive
    ? blockedActionLock('stage_locked', stageMessage)
    : dshApplied
      ? blockedActionLock(
        'stage_locked_after_dsh_apply',
        '目标 DSH 数据已应用，不能再补写目标工作区文件；如需重新激活，请先按正式回切流程归档旧记录。',
      )
      : !targetWriteRoleReady
        ? blockedActionLock('role_state_blocked', '目标端当前不是待命角色，不能写入目标工作区文件。')
        : !sourceWriteFenceReady
          ? blockedActionLock(
            'source_not_fenced',
            '源端尚未进入同代次写栅栏（或写栅栏状态不一致）。只有源端已完成激活确认并进入写栅栏、目标端仍待命时，目标端写入按钮才可用；切勿在源端仍可能写入时直接写目标。',
          )
          : openActionLock()
  const dshDataApply = targetActive
    ? blockedActionLock('stage_locked', stageMessage)
    : dshApplied
      ? blockedActionLock(
        'stage_locked_after_dsh_apply',
        '目标 DSH 数据已写入，不能重复应用；如需重新激活，请先按正式回切流程归档旧记录。',
      )
      : !targetWriteRoleReady
        ? blockedActionLock('role_state_blocked', '目标端当前不是待命角色，不能写入目标 DSH 数据。')
        : !sourceWriteFenceReady
          ? blockedActionLock(
            'source_not_fenced',
            '源端尚未进入同代次写栅栏（或写栅栏状态不一致）。只有源端已完成激活确认并进入写栅栏、目标端仍待命时，才允许写入目标 DSH 数据；切勿在源端仍可能写入时直接切换到目标。',
          )
          : applyRuns?.workspaceFiles !== true
            ? blockedActionLock(
              'workspace_files_apply_required',
              '目标工作区文件尚未写入或写入记录已归档。请先在源端写栅栏后完成目标工作区文件写入，再写入目标 DSH 数据。',
            )
            : openActionLock()

  return {
    stage06Started,
    fenced,
    writeStarted,
    dshApplied,
    targetActive,
    actions: {
      stagingSync: earlyAction,
      profileSync: earlyAction,
      workspaceSync: earlyAction,
      baselineEdit: earlyAction,
      storageConfig: earlyAction,
      mappingEdit: earlyAction,
      sessionPreview: earlyAction,
      profileInstall: earlyAction,
      activationBackup: earlyAction,
      activationPrepare: earlyAction,
      autoSync: earlyAction,
      workspaceFilesApply,
      dshDataApply,
    },
  }
}

export async function readTargetFlowArtifacts(stateDir) {
  const backup = await readActivationBackup(stateDir).catch(() => null)
  const base = path.resolve(stateDir)
  return {
    activationBackup: Boolean(backup),
    applyRuns: {
      workspaceFiles: await fileExists(path.join(base, 'workspace-files-apply-run.json')),
      activation: await fileExists(path.join(base, 'activation-apply-run.json')),
    },
  }
}

/** Persist the last source role summary seen by the target (no DSH content). */
export async function mirrorSourceRole(stateDir, sourceRole) {
  let normalized
  try {
    normalized = roleStateSummary(assertValidRoleState(sourceRole, 'source'))
  } catch {
    return null
  }
  const file = path.join(path.resolve(stateDir), SOURCE_ROLE_MIRROR_FILE)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify({
    schema: SOURCE_ROLE_MIRROR_SCHEMA,
    updatedAt: new Date().toISOString(),
    role: normalized,
  }, null, 2), 'utf8')
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return normalized
}

export async function readSourceRoleMirror(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return null
  try {
    const parsed = JSON.parse(
      (await readFile(path.join(path.resolve(stateDir), SOURCE_ROLE_MIRROR_FILE), 'utf8')).replace(/^\uFEFF/, ''),
    )
    if (parsed?.schema !== SOURCE_ROLE_MIRROR_SCHEMA) return null
    return roleStateSummary(assertValidRoleState(parsed.role, 'source'))
  } catch {
    return null
  }
}
