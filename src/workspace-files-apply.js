import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { readActivationBackup } from './activation-backup.js'
import { replaceFileWithRetry } from './atomic-file.js'
import { probeTargetSystem } from './process-probe.js'
import { readWorkspaceFilesStagingState } from './workspace-files-sync.js'

export const WORKSPACE_FILES_APPLY_PLAN_SCHEMA = 'dsh-warm-standby/workspace-files-apply-plan@1'

export class WorkspaceFilesApplyError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'WorkspaceFilesApplyError'
    this.code = code
  }
}

function blocker(code, message) {
  return { code, message, scope: 'target' }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function targetFile(root, relativePath) {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, ...String(relativePath).split('/'))
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new WorkspaceFilesApplyError('workspace_file_invalid_path', `工作区文件路径越过了目标目录：${relativePath}`)
  }
  return resolved
}

async function readWorkspaceFilesApplyRun(stateDir) {
  try {
    const parsed = JSON.parse((await readFile(path.join(path.resolve(stateDir), 'workspace-files-apply-run.json'), 'utf8')).replace(/^\uFEFF/, ''))
    return parsed && parsed.schema === 'dsh-warm-standby/workspace-files-apply-run@1' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Read-only plan for materializing staged workspace files into mapped target
 * directories. It never writes target workspace content.
 */
export async function buildWorkspaceFileApplyPlan({
  stagingState,
  mappingView,
  objectsRoot = null,
  stateDir = null,
  collectOperations = false,
  previousRecord = undefined,
  now = new Date(),
} = {}) {
  let state = stagingState
  let resolvedObjectsRoot = objectsRoot
  if (!state) {
    const dir = stateDir ?? null
    state = dir ? await readWorkspaceFilesStagingState(dir) : null
    if (!resolvedObjectsRoot && dir) resolvedObjectsRoot = path.join(path.resolve(dir), 'workspace-files-staging', 'objects')
  }
  if (!state?.manifest) {
    throw new WorkspaceFilesApplyError('workspace_files_not_staged', '目标端尚无已提交的工作区文件暂存清单。')
  }
  const mappingById = new Map((mappingView?.workspaces ?? [])
    .filter(item => item && typeof item.workspaceId === 'string')
    .map(item => [item.workspaceId, item]))
  const blockers = []
  const workspaces = []
  const excludedWorkspaces = []
  const objectExists = new Map()
  const operations = []
  const verifiedFiles = []
  const prior = previousRecord === undefined && stateDir
    ? await readWorkspaceFilesApplyRun(stateDir)
    : previousRecord
  const verifiedCache = new Map((prior?.verifiedFiles ?? [])
    .filter(item => item && typeof item.workspaceId === 'string' && typeof item.relativePath === 'string')
    .map(item => [`${item.workspaceId}\u0000${item.relativePath}`, item]))
  const totals = {
    workspaces: 0,
    files: 0,
    add: { files: 0, bytes: 0 },
    overwrite: { files: 0, bytes: 0 },
    unchanged: { files: 0, bytes: 0 },
    missingObjects: 0,
  }

  for (const workspace of state.manifest.workspaces ?? []) {
    const mapping = mappingById.get(workspace.workspaceId)
    const title = workspace.title ?? mapping?.title ?? workspace.workspaceId
    if (mapping?.mode === 'excluded') {
      excludedWorkspaces.push({ workspaceId: workspace.workspaceId, title })
      continue
    }
    const item = {
      workspaceId: workspace.workspaceId,
      title,
      targetPath: mapping?.targetPath ?? null,
      files: 0,
      add: { files: 0, bytes: 0 },
      overwrite: { files: 0, bytes: 0 },
      unchanged: { files: 0, bytes: 0 },
    }
    if (!mapping || !['mapped', 'identity'].includes(mapping.mode) || !mapping.targetPath) {
      const sourcePath = typeof mapping?.sourcePath === 'string' && mapping.sourcePath ? `（源路径 ${mapping.sourcePath}）` : ''
      blockers.push(blocker('workspace_files_mapping_unresolved', `工作区“${title}”${sourcePath}缺少可用的本机目标路径。`))
      workspaces.push(item)
      continue
    }
    let targetRootInfo
    try {
      targetRootInfo = await stat(mapping.targetPath)
    } catch {
      targetRootInfo = null
    }
    if (!targetRootInfo?.isDirectory()) {
      blockers.push(blocker('workspace_files_target_root_missing', `工作区“${title}”的目标根目录不存在或不是目录。`))
      workspaces.push(item)
      continue
    }
    totals.workspaces += 1
    for (const file of workspace.files ?? []) {
      item.files += 1
      totals.files += 1
      let destination
      try {
        destination = targetFile(mapping.targetPath, file.relativePath)
      } catch (error) {
        blockers.push(blocker('workspace_file_invalid_path', `${title}：${error.message}`))
        continue
      }
      if (resolvedObjectsRoot) {
        const objectFile = path.join(path.resolve(resolvedObjectsRoot), file.sha256.slice(0, 2), file.sha256)
        let exists = objectExists.get(file.sha256)
        if (exists === undefined) {
          const info = await stat(objectFile).catch(() => null)
          exists = Boolean(info?.isFile() && info.size === file.sizeBytes)
          objectExists.set(file.sha256, exists)
        }
        if (!exists) {
          totals.missingObjects += 1
          blockers.push(blocker('workspace_files_object_missing', `工作区“${title}”缺少暂存对象：${file.relativePath}`))
          continue
        }
      }
      const targetInfo = await stat(destination).catch(() => null)
      if (!targetInfo) {
        item.add.files += 1
        item.add.bytes += file.sizeBytes
        totals.add.files += 1
        totals.add.bytes += file.sizeBytes
        if (collectOperations) {
          operations.push({
            workspaceId: workspace.workspaceId,
            title,
            relativePath: file.relativePath,
            targetPath: destination,
            sha256: file.sha256,
            sizeBytes: file.sizeBytes,
            action: 'add',
          })
        }
      } else if (!targetInfo.isFile()) {
        blockers.push(blocker('workspace_files_target_conflict', `目标路径不是普通文件，无法写入：${title}/${file.relativePath}`))
      } else if (targetInfo.size !== file.sizeBytes) {
        item.overwrite.files += 1
        item.overwrite.bytes += targetInfo.size
        totals.overwrite.files += 1
        totals.overwrite.bytes += targetInfo.size
        if (collectOperations) {
          operations.push({
            workspaceId: workspace.workspaceId,
            title,
            relativePath: file.relativePath,
            targetPath: destination,
            sha256: file.sha256,
            sizeBytes: file.sizeBytes,
            action: 'overwrite',
          })
        }
      } else {
        const cacheKey = `${workspace.workspaceId}\u0000${file.relativePath}`
        const cached = verifiedCache.get(cacheKey)
        const hashMatches = cached
          && cached.sha256 === file.sha256
          && cached.sizeBytes === file.sizeBytes
          && cached.mtimeMs === targetInfo.mtimeMs
          ? true
          : await sha256File(destination) === file.sha256
        if (hashMatches) {
          item.unchanged.files += 1
          item.unchanged.bytes += file.sizeBytes
          totals.unchanged.files += 1
          totals.unchanged.bytes += file.sizeBytes
          if (collectOperations) {
            verifiedFiles.push({
              workspaceId: workspace.workspaceId,
              relativePath: file.relativePath,
              sha256: file.sha256,
              sizeBytes: file.sizeBytes,
              mtimeMs: targetInfo.mtimeMs,
            })
          }
        } else {
        item.overwrite.files += 1
        item.overwrite.bytes += targetInfo.size
        totals.overwrite.files += 1
        totals.overwrite.bytes += targetInfo.size
        if (collectOperations) {
          operations.push({
            workspaceId: workspace.workspaceId,
            title,
            relativePath: file.relativePath,
            targetPath: destination,
            sha256: file.sha256,
            sizeBytes: file.sizeBytes,
            action: 'overwrite',
          })
        }
        }
      }
    }
    workspaces.push(item)
  }
  return {
    schema: WORKSPACE_FILES_APPLY_PLAN_SCHEMA,
    generatedAt: now.toISOString(),
    ok: blockers.length === 0,
    blockers,
    summary: {
      ...totals,
      excludedWorkspaces: excludedWorkspaces.length,
      targetOnlyNote: '未扫描/不删除目标目录中不在源端清单里的文件。',
    },
    workspaces,
    excludedWorkspaces,
    ...(collectOperations ? { operations, verifiedFiles } : {}),
    note: '只读比较计划：仅比较目标映射目录现有文件与暂存清单；已排除的工作区不参与后续写入；本计划不写入、不删除任何目标文件。',
  }
}

export async function applyWorkspaceFilePlan({
  stateDir,
  mappingView,
  objectsRoot,
  backupsRoot = null,
  probe = probeTargetSystem,
  confirm = false,
  now = new Date(),
} = {}) {
  if (confirm !== true) {
    throw new WorkspaceFilesApplyError('workspace_files_apply_confirmation_required', '应用工作区文件需要显式确认（confirm:true）。')
  }
  if (typeof stateDir !== 'string' || !stateDir) {
    throw new WorkspaceFilesApplyError('state_dir_missing', '接收端状态目录不可用。')
  }
  if (typeof objectsRoot !== 'string' || !objectsRoot) {
    throw new WorkspaceFilesApplyError('workspace_files_objects_root_missing', '工作区文件对象目录不可用。')
  }
  const activationBackup = await readActivationBackup(stateDir)
  if (!activationBackup) {
    throw new WorkspaceFilesApplyError('activation_backup_missing', '缺少激活前备份；请先在目标端创建激活前备份。')
  }
  let probeResult
  try {
    probeResult = await probe({})
  } catch (error) {
    throw new WorkspaceFilesApplyError('target_process_probe_failed', `无法确认目标端 DSH 是否停止：${error.message}`)
  }
  if (probeResult?.dshProcessCount !== 0) {
    throw new WorkspaceFilesApplyError(
      'target_dsh_running',
      probeResult?.dshProcessCount > 0
        ? `目标端仍有 ${probeResult.dshProcessCount} 个 DSH 进程；应用工作区文件前必须先停止 DSH。`
        : '无法确认目标端 DSH 进程数，拒绝应用工作区文件。',
    )
  }
  const plan = await buildWorkspaceFileApplyPlan({
    stateDir,
    mappingView,
    objectsRoot,
    collectOperations: true,
    now,
  })
  if (!plan.ok) {
    const details = plan.blockers.slice(0, 3).map(item => item.message ?? item.code).join('；')
    const error = new WorkspaceFilesApplyError(
      'workspace_files_apply_plan_blocked',
      `目标工作区文件写入计划存在 ${plan.blockers.length} 个阻断项，未写入任何目标文件。${details ? `阻断原因：${details}${plan.blockers.length > 3 ? '（仅显示前 3 项）' : ''}` : ''}`,
    )
    error.blockers = plan.blockers
    throw error
  }
  const runId = now.toISOString().replace(/[:.]/g, '-')
  const backupRoot = backupsRoot ? path.resolve(backupsRoot) : path.join(path.resolve(stateDir), 'activation-backups')
  const backupDir = path.join(backupRoot, 'workspace-files', runId)
  const operations = plan.operations ?? []
  const applied = []
  let addedFiles = 0
  let overwrittenFiles = 0
  let bytesWritten = 0
  try {
    for (const operation of operations) {
      const objectFile = path.join(
        path.resolve(objectsRoot),
        operation.sha256.slice(0, 2),
        operation.sha256,
      )
      const objectInfo = await stat(objectFile)
      if (!objectInfo.isFile() || objectInfo.size !== operation.sizeBytes) {
        throw new WorkspaceFilesApplyError('workspace_files_object_missing', `暂存对象缺失或大小不符：${operation.relativePath}`)
      }
      let backupFile = null
      if (operation.action === 'overwrite') {
        backupFile = path.join(backupDir, operation.workspaceId, ...operation.relativePath.split('/'))
        await mkdir(path.dirname(backupFile), { recursive: true })
        await copyFile(operation.targetPath, backupFile)
      }
      await mkdir(path.dirname(operation.targetPath), { recursive: true })
      const temporary = `${operation.targetPath}.dsh-standby-${process.pid}.tmp`
      try {
        await copyFile(objectFile, temporary)
      await replaceFileWithRetry(temporary, operation.targetPath)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw error
      }
      const writtenInfo = await stat(operation.targetPath)
      if (writtenInfo.size !== operation.sizeBytes || await sha256File(operation.targetPath) !== operation.sha256) {
        throw new WorkspaceFilesApplyError('workspace_files_apply_verify_failed', `写入后校验失败：${operation.relativePath}`)
      }
      applied.push({ operation, backupFile })
      if (operation.action === 'overwrite') overwrittenFiles += 1
      else addedFiles += 1
      bytesWritten += operation.sizeBytes
    }
  } catch (error) {
    let rolledBack = false
    try {
      for (const item of [...applied].reverse()) {
        if (item.backupFile) {
          await mkdir(path.dirname(item.operation.targetPath), { recursive: true })
          await copyFile(item.backupFile, item.operation.targetPath)
        } else {
          await rm(item.operation.targetPath, { force: true })
        }
      }
      rolledBack = true
    } catch {}
    const failure = error instanceof WorkspaceFilesApplyError
      ? error
      : new WorkspaceFilesApplyError('workspace_files_apply_failed', `应用工作区文件失败：${error.message}`, { cause: error })
    failure.rolledBack = rolledBack
    failure.backupDir = backupDir
    throw failure
  }
  const verifiedFiles = [...(plan.verifiedFiles ?? [])]
  for (const item of applied) {
    const info = await stat(item.operation.targetPath)
    verifiedFiles.push({
      workspaceId: item.operation.workspaceId,
      relativePath: item.operation.relativePath,
      sha256: item.operation.sha256,
      sizeBytes: item.operation.sizeBytes,
      mtimeMs: info.mtimeMs,
    })
  }
  const record = {
    schema: 'dsh-warm-standby/workspace-files-apply-run@1',
    appliedAt: now.toISOString(),
    backupName: runId,
    backupDir: backupDir,
    addedFiles,
    overwrittenFiles,
    unchangedFiles: plan.summary.unchanged.files,
    bytesWritten,
    workspaces: plan.summary.workspaces,
    verifiedFiles,
    note: '仅写入/覆盖映射目录中源端清单列出的文件；目标目录中未列入源端清单的文件保持不变。',
  }
  const recordFile = path.join(path.resolve(stateDir), 'workspace-files-apply-run.json')
  const temporaryRecord = `${recordFile}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporaryRecord, JSON.stringify(record, null, 2), 'utf8')
  await replaceFileWithRetry(temporaryRecord, recordFile)
  return record
}

/**
 * Explicit recovery from a partial activation that only wrote workspace files.
 * The apply record is archived (never deleted) so stage locks derived from it
 * can clear and the operator can prepare again. Target workspace files are not
 * restored; a later apply writes the newly staged files with overwrite backups.
 */
export async function archiveWorkspaceFilesApplyRecord({
  stateDir,
  confirm = false,
  probe = probeTargetSystem,
  now = new Date(),
} = {}) {
  if (confirm !== true) {
    throw new WorkspaceFilesApplyError(
      'workspace_files_rewind_confirmation_required',
      '归档工作区写入记录并返回准备阶段需要显式确认（confirm:true）。',
    )
  }
  if (typeof stateDir !== 'string' || !stateDir) {
    throw new WorkspaceFilesApplyError('state_dir_missing', '接收端状态目录不可用。')
  }
  const base = path.resolve(stateDir)
  const recordFile = path.join(base, 'workspace-files-apply-run.json')
  try {
    await stat(recordFile)
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new WorkspaceFilesApplyError(
        'workspace_files_rewind_record_missing',
        '当前没有工作区文件写入记录，不需要返回准备阶段。',
      )
    }
    throw error
  }
  const activationRecord = path.join(base, 'activation-apply-run.json')
  try {
    await stat(activationRecord)
    throw new WorkspaceFilesApplyError(
      'workspace_files_rewind_activation_applied',
      '目标 DSH 数据已经写入，不能仅归档工作区写入记录；请按当前阶段完成或使用正式回切流程。',
    )
  } catch (error) {
    if (error instanceof WorkspaceFilesApplyError) throw error
    if (error.code !== 'ENOENT') throw error
  }
  let probeResult
  try {
    probeResult = await probe({})
  } catch (error) {
    throw new WorkspaceFilesApplyError(
      'workspace_files_rewind_probe_failed',
      `无法确认目标端 DSH 是否停止：${error.message}`,
      { cause: error },
    )
  }
  if (probeResult?.dshProcessCount !== 0) {
    throw new WorkspaceFilesApplyError(
      'target_dsh_running',
      probeResult?.dshProcessCount > 0
        ? `目标端仍有 ${probeResult.dshProcessCount} 个 DSH 进程；归档写入记录前必须先停止 DSH。`
        : '无法确认目标端 DSH 进程数，拒绝归档工作区写入记录。',
    )
  }
  const archivedAt = now.toISOString()
  const stamp = archivedAt.replace(/[:.]/g, '-')
  const archiveDir = path.join(base, 'activation-resets', `${stamp}-${randomUUID().slice(0, 8)}`)
  const archivedFile = path.join(archiveDir, 'workspace-files-apply-run.json')
  await mkdir(archiveDir, { recursive: true })
  await writeFile(
    path.join(archiveDir, 'reset.json'),
    JSON.stringify({
      schema: 'dsh-warm-standby/workspace-files-rewind@1',
      archivedAt,
      archivedFile: 'workspace-files-apply-run.json',
      reason: '仅归档工作区文件写入记录并返回准备阶段；不恢复已写入的目标工作区文件，不删除激活备份或覆盖前备份。',
    }, null, 2),
    'utf8',
  )
  try {
    await rename(recordFile, archivedFile)
  } catch (error) {
    await rm(archiveDir, { recursive: true, force: true }).catch(() => {})
    throw new WorkspaceFilesApplyError(
      'workspace_files_rewind_archive_failed',
      `归档工作区文件写入记录失败：${error.message}`,
      { cause: error },
    )
  }
  return {
    schema: 'dsh-warm-standby/workspace-files-rewind-result@1',
    archivedAt,
    archiveName: path.basename(archiveDir),
    archiveDir,
    archivedFile: 'workspace-files-apply-run.json',
  }
}
