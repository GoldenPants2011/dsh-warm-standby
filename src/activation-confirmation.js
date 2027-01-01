import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const ACTIVATION_CONFIRMATION_SCHEMA = 'dsh-warm-standby/activation-confirmation@1'
export const ACTIVATION_CONFIRMATION_FILE = 'activation-confirmation.json'
export const DEFAULT_CONFIRMATION_TTL_MS = 15 * 60 * 1000

export class ActivationConfirmationError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ActivationConfirmationError'
    this.code = code
  }
}

function confirmationPath(stateDir) {
  return path.join(path.resolve(stateDir), ACTIVATION_CONFIRMATION_FILE)
}

export function isActivationConfirmationExpired(record, now = new Date()) {
  if (!record || typeof record.expiresAt !== 'string') return true
  const expires = Date.parse(record.expiresAt)
  if (!Number.isFinite(expires)) return true
  return (now instanceof Date ? now : new Date(now)).getTime() >= expires
}

export async function readActivationConfirmation(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return null
  let text
  try {
    text = await readFile(confirmationPath(stateDir), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (!parsed || parsed.schema !== ACTIVATION_CONFIRMATION_SCHEMA || typeof parsed.id !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

export async function createActivationConfirmation({
  stateDir,
  generation = null,
  sourceRole = null,
  targetRole = null,
  fingerprints = {},
  prepared = {},
  ttlMs = DEFAULT_CONFIRMATION_TTL_MS,
  now = new Date(),
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir) {
    throw new ActivationConfirmationError('state_dir_missing', '状态目录不可用，无法创建激活确认。')
  }
  const created = now instanceof Date ? now : new Date(now)
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, 60 * 60 * 1000) : DEFAULT_CONFIRMATION_TTL_MS
  const record = {
    schema: ACTIVATION_CONFIRMATION_SCHEMA,
    id: randomUUID(),
    createdAt: created.toISOString(),
    expiresAt: new Date(created.getTime() + ttl).toISOString(),
    generation: Number.isInteger(generation) ? generation : null,
    sourceRole: sourceRole
      ? { state: sourceRole.state ?? null, owner: sourceRole.owner ?? null, generation: sourceRole.generation ?? null }
      : null,
    targetRole: targetRole
      ? { state: targetRole.state ?? null, owner: targetRole.owner ?? null, generation: targetRole.generation ?? null }
      : null,
    fingerprints: {
      workspaceFiles: fingerprints.workspaceFiles ?? null,
      targetStagingUpdatedAt: fingerprints.targetStagingUpdatedAt ?? null,
      profileStagedAt: fingerprints.profileStagedAt ?? null,
    },
    prepared,
    note: '仅表示源端已完成最终暂存同步并通过目标预检；尚未停源、未写目标活动 DSH、未翻转所有权。真正切换需要执行器与用户确认。',
  }
  const file = confirmationPath(stateDir)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8')
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw new ActivationConfirmationError('activation_confirmation_write_failed', `激活确认写入失败：${error.message}`, { cause: error })
  }
  return record
}

export async function getActivationConfirmationStatus(stateDir, now = new Date()) {
  const record = await readActivationConfirmation(stateDir)
  return {
    confirmation: record,
    valid: Boolean(record) && !isActivationConfirmationExpired(record, now),
    expired: Boolean(record) && isActivationConfirmationExpired(record, now),
  }
}

/** Make any pending activation confirmation unusable after a fence cancel. */
export async function clearActivationConfirmation(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return false
  await rm(confirmationPath(stateDir), { force: true })
  return true
}
