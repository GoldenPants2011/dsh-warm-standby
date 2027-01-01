import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'

export const BACKUP_INVENTORY_SCHEMA = 'dsh-warm-standby/backup-inventory@1'

export class BackupCleanupError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'BackupCleanupError'
    this.code = code
  }
}

const KIND_ORDER = [
  'activation-backup',
  'profile-backup',
  'workspace-files-backup',
  'activation-apply-old',
]
const KIND_LABELS = Object.freeze({
  'activation-backup': 'DSH 激活前备份',
  'profile-backup': 'Profile 备份',
  'workspace-files-backup': '工作区被覆盖文件备份',
  'activation-apply-old': '激活写入旧数据',
})
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/

async function readJsonOrNull(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function parseNameTimestamp(name) {
  const match = /(?:^|-)(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/.exec(name)
  if (!match) return null
  const iso = match[1].replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z')
  const date = new Date(iso)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function kindRoot(stateDir, kind, backupsRoot = null) {
  const base = path.resolve(stateDir)
  const resolvedBackupsRoot = backupsRoot ? path.resolve(backupsRoot) : path.join(base, 'activation-backups')
  if (kind === 'activation-backup' || kind === 'profile-backup') return resolvedBackupsRoot
  if (kind === 'workspace-files-backup') return path.join(resolvedBackupsRoot, 'workspace-files')
  if (kind === 'activation-apply-old') return path.join(base, 'activation-apply')
  throw new BackupCleanupError('backup_cleanup_kind_invalid', `未知的备份类别：${String(kind)}`)
}

async function readDirectoryEntries(directory) {
  try {
    return await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  }
}

async function measureTree(root) {
  let files = 0
  let bytes = 0
  const stack = [root]
  while (stack.length > 0) {
    const directory = stack.pop()
    const entries = await readDirectoryEntries(directory)
    for (const entry of entries) {
      const full = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await lstat(full)
        if (info.isFile()) {
          files += 1
          bytes += info.size
        }
      } catch {
        // Entries removed while inspecting are skipped.
      }
    }
  }
  return { files, bytes }
}

function addReference(map, kind, name, source, record) {
  if (typeof name !== 'string' || !name) return
  const key = `${kind}\u0000${name}`
  const list = map.get(key) ?? []
  if (!list.some(item => item.source === source && item.record === record)) {
    list.push({ source, record })
  }
  map.set(key, list)
}

async function collectReferences(stateDir) {
  const references = new Map()
  const readRecordDir = async (directory, prefix, source) => {
    const activationBackup = await readJsonOrNull(path.join(directory, 'activation-backup.json'))
    if (typeof activationBackup?.backupName === 'string') {
      addReference(references, 'activation-backup', activationBackup.backupName, source, `${prefix}activation-backup.json`)
    }
    const activationApply = await readJsonOrNull(path.join(directory, 'activation-apply-run.json'))
    if (typeof activationApply?.backupName === 'string') {
      addReference(references, 'activation-backup', activationApply.backupName, source, `${prefix}activation-apply-run.json`)
    }
    if (typeof activationApply?.runId === 'string') {
      addReference(references, 'activation-apply-old', activationApply.runId, source, `${prefix}activation-apply-run.json`)
    }
    const workspaceApply = await readJsonOrNull(path.join(directory, 'workspace-files-apply-run.json'))
    if (typeof workspaceApply?.backupName === 'string') {
      addReference(references, 'workspace-files-backup', workspaceApply.backupName, source, `${prefix}workspace-files-apply-run.json`)
    }
    const profileInstallation = await readJsonOrNull(path.join(directory, 'profile-installation.json'))
    const profileBackupName = profileInstallation?.backup?.name
    if (typeof profileBackupName === 'string') {
      addReference(references, 'profile-backup', profileBackupName, source, `${prefix}profile-installation.json`)
    }
  }
  await readRecordDir(path.resolve(stateDir), '', 'current')
  for (const archiveDirectory of ['role-failback', 'activation-rollbacks']) {
    const archiveRoot = path.join(path.resolve(stateDir), archiveDirectory)
    const archiveEntries = await readDirectoryEntries(archiveRoot)
    for (const entry of archiveEntries) {
      if (!entry.isDirectory()) continue
      await readRecordDir(
        path.join(archiveRoot, entry.name),
        `${archiveDirectory}/${entry.name}/`,
        'archive',
      )
    }
  }
  return references
}

function inventoryEntry({ kind, name, createdAt, modifiedAt, files, bytes, references }) {
  const current = references.some(item => item.source === 'current')
  const archived = references.some(item => item.source === 'archive')
  const status = current ? 'current' : archived ? 'archived' : 'unreferenced'
  return {
    key: `${kind}:${name}`,
    kind,
    label: KIND_LABELS[kind],
    name,
    createdAt,
    modifiedAt,
    files,
    bytes,
    references,
    status,
    deletable: status !== 'current',
    requiresArchivedAck: status === 'archived',
  }
}

/**
 * Read-only inventory of target rollback backups and activation-apply old data.
 * It only walks known backup roots and never deletes anything. Current record
 * references are protected; legacy role-failback and activation-rollbacks
 * records are read only to mark archived references (they are not themselves
 * cleanup candidates).
 */
export async function inspectTargetBackups(stateDir, { backupsRoot = null } = {}) {
  if (typeof stateDir !== 'string' || !stateDir) {
    throw new BackupCleanupError('backup_inventory_state_dir_missing', '目标端状态目录不可用，无法盘点备份。')
  }
  const base = path.resolve(stateDir)
  const references = await collectReferences(base)
  const candidates = []
  const effectiveBackupsRoot = backupsRoot ? path.resolve(backupsRoot) : path.join(base, 'activation-backups')
  for (const entry of await readDirectoryEntries(effectiveBackupsRoot)) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('dsh-')) {
      candidates.push({ kind: 'activation-backup', name: entry.name, directory: path.join(effectiveBackupsRoot, entry.name) })
    } else if (entry.name.startsWith('profile-')) {
      candidates.push({ kind: 'profile-backup', name: entry.name, directory: path.join(effectiveBackupsRoot, entry.name) })
    }
  }
  const workspaceRoot = path.join(effectiveBackupsRoot, 'workspace-files')
  for (const entry of await readDirectoryEntries(workspaceRoot)) {
    if (!entry.isDirectory()) continue
    candidates.push({ kind: 'workspace-files-backup', name: entry.name, directory: path.join(workspaceRoot, entry.name) })
  }
  const applyRoot = path.join(base, 'activation-apply')
  for (const entry of await readDirectoryEntries(applyRoot)) {
    if (!entry.isDirectory()) continue
    candidates.push({ kind: 'activation-apply-old', name: entry.name, directory: path.join(applyRoot, entry.name) })
  }
  const entries = []
  for (const candidate of candidates) {
    let modifiedAt = null
    try {
      const info = await lstat(candidate.directory)
      if (info.isSymbolicLink() || !info.isDirectory()) continue
      modifiedAt = info.mtime.toISOString()
    } catch {
      continue
    }
    const measured = await measureTree(candidate.directory)
    entries.push(inventoryEntry({
      kind: candidate.kind,
      name: candidate.name,
      createdAt: parseNameTimestamp(candidate.name) ?? modifiedAt,
      modifiedAt,
      files: measured.files,
      bytes: measured.bytes,
      references: references.get(`${candidate.kind}\u0000${candidate.name}`) ?? [],
    }))
  }
  entries.sort((a, b) => {
    const kindDiff = KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
    if (kindDiff !== 0) return kindDiff
    const aTime = a.createdAt ?? ''
    const bTime = b.createdAt ?? ''
    if (aTime !== bTime) return aTime < bTime ? 1 : -1
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
  const totals = {
    entries: entries.length,
    files: 0,
    bytes: 0,
    byStatus: {
      current: { entries: 0, files: 0, bytes: 0 },
      archived: { entries: 0, files: 0, bytes: 0 },
      unreferenced: { entries: 0, files: 0, bytes: 0 },
    },
    byKind: Object.fromEntries(KIND_ORDER.map(kind => [kind, { entries: 0, files: 0, bytes: 0 }])),
  }
  for (const entry of entries) {
    totals.files += entry.files
    totals.bytes += entry.bytes
    for (const bucket of [totals.byStatus[entry.status], totals.byKind[entry.kind]]) {
      bucket.entries += 1
      bucket.files += entry.files
      bucket.bytes += entry.bytes
    }
  }
  return {
    schema: BACKUP_INVENTORY_SCHEMA,
    generatedAt: new Date().toISOString(),
    entries,
    totals,
    note: '仅盘点 activation-backups 与 activation-apply 中的旧备份/旧数据；不包含 staging、workspace-files-staging 当前镜像、activation-preview 缓存与历史归档记录本身。清理为永久删除，不会自动执行。',
  }
}

/**
 * Delete explicitly selected old backups after re-validating references.
 * Current-record references are always refused. Backups referenced only by
 * historical archive records require acknowledgeArchived:true.
 */
export async function cleanupTargetBackups({
  stateDir,
  targets = [],
  confirm = false,
  acknowledgeArchived = false,
  backupsRoot = null,
} = {}) {
  if (confirm !== true) {
    throw new BackupCleanupError('backup_cleanup_confirmation_required', '清理备份必须显式提交 confirm:true。')
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new BackupCleanupError('backup_cleanup_targets_invalid', '请明确选择要清理的备份条目。')
  }
  const unique = new Map()
  for (const target of targets) {
    if (!target || typeof target !== 'object' || target.kind === undefined || target.name === undefined) {
      throw new BackupCleanupError('backup_cleanup_targets_invalid', '备份清理目标必须包含 kind 与 name。')
    }
    const kind = String(target.kind)
    const name = String(target.name)
    if (!KIND_ORDER.includes(kind)) {
      throw new BackupCleanupError('backup_cleanup_kind_invalid', `未知的备份类别：${kind}`)
    }
    if (!name || !NAME_PATTERN.test(name) || name === '.' || name === '..') {
      throw new BackupCleanupError('backup_cleanup_target_invalid', `备份名称无效：${name}`)
    }
    unique.set(`${kind}\u0000${name}`, { kind, name })
  }
  const inventory = await inspectTargetBackups(stateDir, { backupsRoot })
  const byKey = new Map(inventory.entries.map(entry => [`${entry.kind}\u0000${entry.name}`, entry]))
  const selected = []
  for (const [key, target] of unique) {
    const entry = byKey.get(key)
    if (!entry) {
      throw new BackupCleanupError(
        'backup_cleanup_target_unknown',
        `备份条目不存在或已被清理：${KIND_LABELS[target.kind]} / ${target.name}`,
      )
    }
    if (entry.status === 'current') {
      const refs = entry.references.filter(item => item.source === 'current').map(item => item.record).join('、')
      throw new BackupCleanupError(
        'backup_cleanup_current_reference',
        `备份“${entry.name}”仍被当前记录引用（${refs || '当前状态'}），不能清理。`,
      )
    }
    if (entry.status === 'archived' && acknowledgeArchived !== true) {
      const refs = entry.references.filter(item => item.source === 'archive').map(item => item.record).join('、')
      throw new BackupCleanupError(
        'backup_cleanup_archived_reference',
        `备份“${entry.name}”仍被历史归档记录引用（${refs || '历史归档'}）；如需清理，请明确确认旧归档记录将失去对应备份。`,
      )
    }
    selected.push(entry)
  }
  const deleted = []
  let freedBytes = 0
  let freedFiles = 0
  for (const entry of selected) {
    const root = kindRoot(stateDir, entry.kind, backupsRoot)
    const target = path.resolve(root, entry.name)
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new BackupCleanupError('backup_cleanup_target_invalid', `备份路径越界：${entry.name}`)
    }
    try {
      const info = await lstat(target)
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new BackupCleanupError('backup_cleanup_target_invalid', `备份条目不是普通目录：${entry.name}`)
      }
      await rm(target, { recursive: true, force: true })
    } catch (error) {
      if (error instanceof BackupCleanupError) throw error
      throw new BackupCleanupError(
        'backup_cleanup_failed',
        `清理“${entry.name}”失败：${error.message}${deleted.length > 0 ? `（已清理 ${deleted.length} 项：${deleted.map(item => item.name).join('、')}）` : ''}`,
        { cause: error },
      )
    }
    deleted.push({ kind: entry.kind, name: entry.name, label: entry.label, bytes: entry.bytes, files: entry.files, status: entry.status })
    freedBytes += entry.bytes
    freedFiles += entry.files
  }
  return {
    deleted,
    freedBytes,
    freedFiles,
    archivedReferencesAcknowledged: selected.some(entry => entry.status === 'archived'),
  }
}
