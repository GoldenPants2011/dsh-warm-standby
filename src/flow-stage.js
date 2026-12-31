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
