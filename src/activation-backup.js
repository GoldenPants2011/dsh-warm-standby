import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile, copyFile } from 'node:fs/promises'
import path from 'node:path'
import { replaceFileWithRetry } from './atomic-file.js'
import { probeTargetSystem } from './process-probe.js'

export const ACTIVATION_BACKUP_SCHEMA = 'dsh-warm-standby/activation-backup@1'
export const ACTIVATION_BACKUP_RECORD_FILE = 'activation-backup.json'

export class ActivationBackupError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ActivationBackupError'
    this.code = code
  }
}

function recordPath(stateDir) {
  return path.join(path.resolve(stateDir), ACTIVATION_BACKUP_RECORD_FILE)
}

const SENSITIVE_NAME_PATTERN = /^\.credentials(\.|$)|^\.env($|\.)|^cookies$/i

async function backupFilter(source) {
  const name = path.basename(source)
  if (SENSITIVE_NAME_PATTERN.test(name)) return false
  // Never recreate symlinks or Windows directory junctions in the backup:
  // copying them may require privileges (EPERM) and can point outside the
  // backed-up tree. The backup summary already excludes them as well.
  const info = await lstat(source).catch(() => null)
  return Boolean(info) && !info.isSymbolicLink()
}

async function measureTree(root) {
  let files = 0
  let bytes = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const info = await lstat(full).catch(() => null)
      if (!info || info.isSymbolicLink()) continue
      if (info.isDirectory()) stack.push(full)
      else if (info.isFile()) {
        files += 1
        bytes += info.size
      }
    }
  }
  return { files, bytes }
}

export async function readActivationBackup(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return null
  let text
  try {
    text = await readFile(recordPath(stateDir), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (!parsed || parsed.schema !== ACTIVATION_BACKUP_SCHEMA) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Create a read-only rollback backup of target active DSH data that activation
 * will replace: sessions, attachments, workspace.json and the target profile.
 * Credentials, cookies and .env files are excluded; DSH must be stopped.
 */
export async function createActivationBackup({
  stateDir,
  dshHome,
  profileName = 'desktop',
  backupsRoot = null,
  probe = probeTargetSystem,
  now = new Date(),
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw new ActivationBackupError('state_dir_missing', '接收端状态目录不可用。')
  if (typeof dshHome !== 'string' || !dshHome) {
    throw new ActivationBackupError('target_dsh_home_unconfigured', '目标端未配置活动 DSH 数据目录。')
  }
  if (typeof profileName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(profileName)) {
    throw new ActivationBackupError('profile_name_invalid', '目标 Profile 名称无效。')
  }
  let dshInfo
  try {
    dshInfo = await stat(dshHome)
  } catch (error) {
    if (error.code === 'ENOENT') throw new ActivationBackupError('target_dsh_home_missing', '目标端活动 DSH 数据目录不存在。')
    throw error
  }
  if (!dshInfo.isDirectory()) throw new ActivationBackupError('target_dsh_home_missing', '目标端活动 DSH 数据目录不是目录。')
  let probeResult
  try {
    probeResult = await probe({})
  } catch (error) {
    throw new ActivationBackupError('target_process_probe_failed', `无法确认目标端 DSH 是否停止：${error.message}`)
  }
  if (probeResult?.dshProcessCount !== 0) {
    throw new ActivationBackupError(
      'target_dsh_running',
      probeResult?.dshProcessCount > 0
        ? `目标端仍有 ${probeResult.dshProcessCount} 个 DSH 进程；创建激活前备份前必须先停止 DSH。`
        : '无法确认目标端 DSH 进程数，拒绝创建激活前备份。',
    )
  }

  const backupName = `dsh-${now.toISOString().replace(/[:.]/g, '-')}`
  const backupDir = path.join(
    backupsRoot ? path.resolve(backupsRoot) : path.join(path.resolve(stateDir), 'activation-backups'),
    backupName,
  )
  const summary = {
    sessions: { files: 0, bytes: 0 },
    attachments: { files: 0, bytes: 0 },
    workspace: { files: 0, bytes: 0 },
    profile: { files: 0, bytes: 0 },
  }
  try {
    await mkdir(backupDir, { recursive: true })
    for (const key of ['sessions', 'attachments']) {
      const source = path.join(dshHome, key)
      const info = await stat(source).catch(() => null)
      if (!info?.isDirectory()) continue
      const destination = path.join(backupDir, key)
      await cp(source, destination, { recursive: true, force: true, filter: backupFilter })
      summary[key] = await measureTree(destination)
    }
    const workspaceSource = path.join(dshHome, 'storages', 'workspace.json')
    const workspaceInfo = await stat(workspaceSource).catch(() => null)
    if (workspaceInfo?.isFile()) {
      const destination = path.join(backupDir, 'storages', 'workspace.json')
      await mkdir(path.dirname(destination), { recursive: true })
      await copyFile(workspaceSource, destination)
      summary.workspace = { files: 1, bytes: workspaceInfo.size }
    }
    const profileSource = path.join(dshHome, 'profiles', profileName)
    const profileInfo = await stat(profileSource).catch(() => null)
    if (profileInfo?.isDirectory()) {
      const destination = path.join(backupDir, 'profiles', profileName)
      await cp(profileSource, destination, { recursive: true, force: true, filter: backupFilter })
      summary.profile = await measureTree(destination)
    }
  } catch (error) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    throw new ActivationBackupError('activation_backup_failed', `激活前备份失败：${error.message}`, { cause: error })
  }
  const totalFiles = Object.values(summary).reduce((sum, item) => sum + item.files, 0)
  const totalBytes = Object.values(summary).reduce((sum, item) => sum + item.bytes, 0)
  const record = {
    schema: ACTIVATION_BACKUP_SCHEMA,
    createdAt: now.toISOString(),
    backupName,
    profileName,
    summary: { ...summary, totalFiles, totalBytes },
    excluded: ['credentials', 'login-state', 'cookies', 'dotenv-files', 'symlinks-and-junctions'],
    note: '仅备份激活会替换的目标活动 DSH 数据；不包含凭据、Cookie、.env 文件以及符号链接/目录联接。',
  }
  const temporary = `${recordPath(stateDir)}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8')
  await replaceFileWithRetry(temporary, recordPath(stateDir))
  return record
}
