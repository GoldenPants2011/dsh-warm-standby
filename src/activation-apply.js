import { createHash, randomUUID } from 'node:crypto'
import { cp, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { readActivationBackup } from './activation-backup.js'
import { replaceFileWithRetry } from './atomic-file.js'
import { probeTargetSystem } from './process-probe.js'
import {
  buildRewriteRoots,
  buildSessionAlignmentPlan,
  rewriteSessionBuffer,
  SESSION_REWRITE_VERSION,
  validateRewrittenSessionBuffer,
} from './session-alignment.js'
import { rewriteWorkspaceRegistryPaths } from './workspace-registry.js'
import {
  buildSessionProjectionCacheDocument,
  sessionProjectionCacheFile,
  summarizeSessionBuffer,
  writeSessionProjectionCacheDocument,
} from './session-projections.js'

export const ACTIVATION_APPLY_RUN_SCHEMA = 'dsh-warm-standby/activation-apply-run@1'

export class ActivationApplyError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ActivationApplyError'
    this.code = code
  }
}

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function movePath(source, destination) {
  await mkdir(path.dirname(destination), { recursive: true })
  try {
    await rename(source, destination)
  } catch (error) {
    if (error.code !== 'EXDEV') throw error
    const info = await stat(source)
    await cp(source, destination, { recursive: info.isDirectory(), force: true })
    await rm(source, { recursive: true, force: true })
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function readActivationApplyRecord(stateDir) {
  try {
    const parsed = JSON.parse((await readFile(path.join(path.resolve(stateDir), 'activation-apply-run.json'), 'utf8')).replace(/^\uFEFF/, ''))
    return parsed && parsed.schema === ACTIVATION_APPLY_RUN_SCHEMA ? parsed : null
  } catch {
    return null
  }
}

function mappingFingerprint(mappingView) {
  const workspaces = (mappingView?.workspaces ?? [])
    .map(item => ({
      workspaceId: item?.workspaceId ?? null,
      sourcePath: item?.sourcePath ?? null,
      targetPath: item?.targetPath ?? null,
      mode: item?.mode ?? null,
    }))
    .sort((a, b) => String(a.workspaceId).localeCompare(String(b.workspaceId)))
  return sha256(Buffer.from(JSON.stringify({ roots: buildRewriteRoots(mappingView), workspaces }), 'utf8'))
}

async function listRelativeFiles(root) {
  const files = []
  const stack = ['']
  while (stack.length > 0) {
    const relativeDir = stack.pop()
    const absoluteDir = relativeDir ? path.join(root, ...relativeDir.split('/')) : root
    let entries
    try {
      entries = await readdir(absoluteDir, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) stack.push(relative)
      else if (entry.isFile()) files.push(relative)
    }
  }
  return files.sort()
}

async function pruneEmptyDirectories(root) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const child = path.join(root, entry.name)
    await pruneEmptyDirectories(child)
    const remaining = await readdir(child).catch(() => null)
    if (remaining && remaining.length === 0) await rm(child, { recursive: true, force: true })
  }
}

/**
 * Apply target active DSH data from the verified staging snapshot: rewritten
 * sessions, attachments and rewritten workspace.json. Builds and verifies the
 * replacement before swapping, requires an activation backup and stopped DSH,
 * and attempts to restore the old data when the swap fails.
 */
export async function applyActivationDshData({
  stateDir,
  stagingDir,
  dshHome,
  stagingState,
  mappingView,
  probe = probeTargetSystem,
  confirm = false,
  now = new Date(),
} = {}) {
  if (confirm !== true) {
    throw new ActivationApplyError('activation_apply_confirmation_required', '应用目标 DSH 数据需要显式确认（confirm:true）。')
  }
  if (typeof stateDir !== 'string' || !stateDir || typeof stagingDir !== 'string' || !stagingDir
    || typeof dshHome !== 'string' || !dshHome) {
    throw new ActivationApplyError('activation_apply_paths_missing', '接收端状态目录、暂存目录或目标 DSH 目录不可用。')
  }
  const backup = await readActivationBackup(stateDir)
  if (!backup) {
    throw new ActivationApplyError('activation_backup_missing', '缺少激活前备份；请先在目标端创建激活前备份。')
  }
  let probeResult
  try {
    probeResult = await probe({})
  } catch (error) {
    throw new ActivationApplyError('target_process_probe_failed', `无法确认目标端 DSH 是否停止：${error.message}`)
  }
  if (probeResult?.dshProcessCount !== 0) {
    throw new ActivationApplyError(
      'target_dsh_running',
      probeResult?.dshProcessCount > 0
        ? `目标端仍有 ${probeResult.dshProcessCount} 个 DSH 进程；应用目标 DSH 数据前必须先停止 DSH。`
        : '无法确认目标端 DSH 进程数，拒绝应用目标 DSH 数据。',
    )
  }
  if (!stagingState?.manifest?.sessions || !stagingState?.manifest?.workspace) {
    throw new ActivationApplyError('target_staging_state_invalid', '目标暂存状态不可用，无法应用 DSH 数据。')
  }
  const plan = buildSessionAlignmentPlan({ stagingState, mappingView })
  if (!plan.ok) {
    const error = new ActivationApplyError(
      'activation_sessions_blocked',
      `会话对齐存在 ${plan.blockers.length} 个阻断项，未应用目标 DSH 数据。`,
    )
    error.blockers = plan.blockers
    throw error
  }
  const stagingWorkspaceFile = path.join(path.resolve(stagingDir), 'storages', 'workspace.json')
  let stagedWorkspaceBuffer
  try {
    stagedWorkspaceBuffer = await readFile(stagingWorkspaceFile)
  } catch (error) {
    throw new ActivationApplyError('activation_workspace_registry_missing', `暂存 workspace.json 读取失败：${error.message}`)
  }
  const workspaceManifest = stagingState.manifest.workspace
  if (Number.isInteger(workspaceManifest.sizeBytes) && stagedWorkspaceBuffer.length !== workspaceManifest.sizeBytes) {
    throw new ActivationApplyError('activation_workspace_registry_mismatch', '暂存 workspace.json 大小与清单不一致。')
  }
  if (typeof workspaceManifest.sha256 === 'string' && workspaceManifest.sha256
    && sha256(stagedWorkspaceBuffer) !== workspaceManifest.sha256) {
    throw new ActivationApplyError('activation_workspace_registry_mismatch', '暂存 workspace.json 哈希与清单不一致。')
  }
  let registry
  try {
    registry = JSON.parse(stagedWorkspaceBuffer.toString('utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new ActivationApplyError('activation_workspace_registry_invalid', `暂存 workspace.json 不是有效 JSON：${error.message}`)
  }
  const rewritten = rewriteWorkspaceRegistryPaths({
    registry,
    workspaces: Array.isArray(stagingState.manifest.workspace.workspaces)
      ? stagingState.manifest.workspace.workspaces
      : [],
    mappingItems: Array.isArray(mappingView?.workspaces) ? mappingView.workspaces : [],
    sessions: Array.isArray(stagingState.manifest.sessions.items)
      ? stagingState.manifest.sessions.items
      : [],
  })
  if (!rewritten.ok) {
    const error = new ActivationApplyError(
      'activation_workspace_registry_blocked',
      `workspace.json 重写存在 ${rewritten.blockers.length} 个阻断项，未应用目标 DSH 数据。`,
    )
    error.blockers = rewritten.blockers
    throw error
  }

  const runId = now.toISOString().replace(/[:.]/g, '-')
  const runDir = path.join(path.resolve(stateDir), 'activation-apply', runId)
  const prepared = path.join(runDir, 'prepared')
  const oldRoot = path.join(runDir, 'old')
  await rm(runDir, { recursive: true, force: true }).catch(() => {})
  await mkdir(path.join(prepared, 'sessions'), { recursive: true })
  await mkdir(oldRoot, { recursive: true })

  const targetRoot = path.resolve(dshHome)
  const fingerprint = mappingFingerprint(mappingView)
  const previousRecord = await readActivationApplyRecord(stateDir)
  const previousApplied = previousRecord?.applied?.mappingFingerprint === fingerprint
    && previousRecord.applied.rewriteVersion === SESSION_REWRITE_VERSION
    ? previousRecord.applied
    : null
  const previousSessions = previousApplied?.sessions && typeof previousApplied.sessions === 'object'
    ? previousApplied.sessions
    : {}
  const manifestByRelative = new Map((stagingState.manifest.sessions.items ?? [])
    .filter(item => item && typeof item.relativePath === 'string')
    .map(item => [item.relativePath, item]))
  const roots = buildRewriteRoots(mappingView)
  const writtenSessions = []
  const sessionWrites = []
  const projectionDocuments = []
  const projectionIssues = []
  const nextAppliedSessions = {}
  let sessionsUnchanged = 0
  const alignedItems = plan.items.filter(entry => entry.status === 'aligned')
  const desiredSessionPaths = new Set()

  for (const item of alignedItems) {
    const targetRelativePath = String(item.targetRelativePath)
    desiredSessionPaths.add(targetRelativePath)
    const manifestItem = manifestByRelative.get(item.relativePath)
    const sourceDigest = manifestItem?.complete === true
      ? (typeof manifestItem.wholeSha256 === 'string'
          ? manifestItem.wholeSha256
          : (typeof manifestItem.prefixSha256 === 'string' ? manifestItem.prefixSha256 : null))
      : null
    const destination = path.join(targetRoot, ...targetRelativePath.split('/'))
    const projectionId = item.headerId ?? manifestItem?.header?.id ?? item.id
    const projectionFile = sessionProjectionCacheFile(dshHome, projectionId)
    const targetInfo = await stat(destination).catch(() => null)
    const previousEntry = previousSessions[targetRelativePath]
    if (sourceDigest && previousEntry && targetInfo?.isFile()
      && previousEntry.sourceDigest === sourceDigest
      && previousEntry.targetSizeBytes === targetInfo.size
      && previousEntry.targetMtimeMs === targetInfo.mtimeMs
      && (previousEntry.projectionExpected !== true || await exists(projectionFile))) {
      sessionsUnchanged += 1
      nextAppliedSessions[targetRelativePath] = previousEntry
      continue
    }
    const sourceFile = path.join(path.resolve(stagingDir), ...String(item.relativePath).split('/'))
    let buffer
    try {
      buffer = await readFile(sourceFile)
    } catch (error) {
      throw new ActivationApplyError('activation_session_staging_missing', `暂存会话读取失败：${item.id}（${error.message}）`)
    }
    const { buffer: rewrittenBuffer, stats } = rewriteSessionBuffer(buffer, roots)
    if (item.needsCwdRewrite && stats.changedFrames === 0) {
      throw new ActivationApplyError('activation_session_rewrite_incomplete', `会话 ${item.id} 的 cwd 未按映射改写。`)
    }
    if (stats.changedFrames > 0) {
      validateRewrittenSessionBuffer(rewrittenBuffer, item.headerId ?? item.id)
    }
    const segments = targetRelativePath.split('/')
    if (segments[0] !== 'sessions' || segments.length < 4) {
      throw new ActivationApplyError('activation_session_target_invalid', `会话 ${item.id} 的目标路径无效。`)
    }
    const preparedFile = path.join(prepared, ...segments)
    await mkdir(path.dirname(preparedFile), { recursive: true })
    await writeFile(preparedFile, rewrittenBuffer)
    writtenSessions.push(item.id)
    const writeRecord = { item, targetRelativePath, destination, preparedFile, sourceDigest, projectionId, projectionExpected: false }
    sessionWrites.push(writeRecord)
    try {
      const folded = summarizeSessionBuffer(rewrittenBuffer, { expectedId: item.headerId ?? item.id })
      projectionDocuments.push({
        sessionId: folded.header.id,
        document: buildSessionProjectionCacheDocument(folded),
      })
      writeRecord.projectionExpected = true
    } catch (error) {
      projectionIssues.push({
        sessionId: item.id,
        code: error?.code ?? 'session_projection_failed',
        message: error?.message ?? String(error),
      })
    }
  }

  // Attachments are content-addressed and immutable. Keep objects already in
  // the active DSH store and copy only missing objects, instead of replacing
  // the whole ~1 GB tree on every refresh.
  const stagingAttachments = path.join(path.resolve(stagingDir), 'attachments')
  const targetAttachmentsRoot = path.join(targetRoot, 'attachments')
  const desiredAttachments = new Map()
  for (const relative of await listRelativeFiles(stagingAttachments)) {
    const sourcePath = path.join(stagingAttachments, ...relative.split('/'))
    const info = await stat(sourcePath)
    desiredAttachments.set(`attachments/${relative}`, { sourcePath, sizeBytes: info.size })
  }
  const attachmentWrites = []
  const attachmentRemovals = []
  let attachmentsUnchanged = 0
  for (const [relativePath, source] of desiredAttachments) {
    const destination = path.join(targetRoot, ...relativePath.split('/'))
    const info = await stat(destination).catch(() => null)
    if (info?.isFile() && info.size === source.sizeBytes) {
      attachmentsUnchanged += 1
      continue
    }
    attachmentWrites.push({
      relativePath,
      sourcePath: source.sourcePath,
      destination,
      overwrite: Boolean(info),
    })
  }
  for (const relative of await listRelativeFiles(targetAttachmentsRoot)) {
    const relativePath = `attachments/${relative}`
    if (desiredAttachments.has(relativePath)) continue
    attachmentRemovals.push({
      relativePath,
      destination: path.join(targetAttachmentsRoot, ...relative.split('/')),
    })
  }

  // Remove target-only session files (matching the previous whole-directory
  // swap semantics) but back them up first so a failure can restore them.
  const targetSessionsRoot = path.join(targetRoot, 'sessions')
  const sessionRemovals = []
  for (const relative of await listRelativeFiles(targetSessionsRoot)) {
    const relativePath = `sessions/${relative}`
    if (desiredSessionPaths.has(relativePath)) continue
    sessionRemovals.push({ relativePath, destination: path.join(targetSessionsRoot, ...relative.split('/')) })
  }

  const targetWorkspaceFile = path.join(targetRoot, 'storages', 'workspace.json')
  const newWorkspaceBuffer = Buffer.from(`${JSON.stringify(rewritten.registry, null, 2)}\n`, 'utf8')
  const currentWorkspaceBuffer = await readFile(targetWorkspaceFile).catch(() => null)
  const workspaceChanged = !currentWorkspaceBuffer || !currentWorkspaceBuffer.equals(newWorkspaceBuffer)

  const rollbackEntries = []
  async function backupTarget(targetPath, backupPath) {
    const info = await stat(targetPath).catch(() => null)
    if (!info?.isFile()) return null
    await mkdir(path.dirname(backupPath), { recursive: true })
    await copyFile(targetPath, backupPath)
    return backupPath
  }
  async function installPrepared(sourcePath, destination) {
    await mkdir(path.dirname(destination), { recursive: true })
    const temporary = `${destination}.dsh-standby-${process.pid}-${randomUUID()}.tmp`
    try {
      await copyFile(sourcePath, temporary)
      await replaceFileWithRetry(temporary, destination)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  try {
    for (const write of sessionWrites) {
      const backupFile = await backupTarget(write.destination, path.join(oldRoot, ...write.targetRelativePath.split('/')))
      await installPrepared(write.preparedFile, write.destination)
      rollbackEntries.push({ targetPath: write.destination, backupFile, added: !backupFile })
      const info = await stat(write.destination)
      nextAppliedSessions[write.targetRelativePath] = {
        sourceDigest: write.sourceDigest,
        targetSizeBytes: info.size,
        targetMtimeMs: info.mtimeMs,
        projectionExpected: write.projectionExpected === true,
      }
    }
    for (const removal of sessionRemovals) {
      const backupFile = await backupTarget(removal.destination, path.join(oldRoot, ...removal.relativePath.split('/')))
      if (!backupFile) continue
      await rm(removal.destination, { force: true })
      rollbackEntries.push({ targetPath: removal.destination, backupFile, added: false })
    }
    for (const write of attachmentWrites) {
      const backupFile = write.overwrite
        ? await backupTarget(write.destination, path.join(oldRoot, ...write.relativePath.split('/')))
        : null
      await installPrepared(write.sourcePath, write.destination)
      rollbackEntries.push({ targetPath: write.destination, backupFile, added: !backupFile })
    }
    for (const removal of attachmentRemovals) {
      const backupFile = await backupTarget(removal.destination, path.join(oldRoot, ...removal.relativePath.split('/')))
      if (!backupFile) continue
      await rm(removal.destination, { force: true })
      rollbackEntries.push({ targetPath: removal.destination, backupFile, added: false })
    }
    if (workspaceChanged) {
      const backupFile = await backupTarget(targetWorkspaceFile, path.join(oldRoot, 'workspaceRegistry'))
      await mkdir(path.dirname(targetWorkspaceFile), { recursive: true })
      const temporary = `${targetWorkspaceFile}.dsh-standby-${process.pid}-${randomUUID()}.tmp`
      await writeFile(temporary, newWorkspaceBuffer)
      await replaceFileWithRetry(temporary, targetWorkspaceFile)
      rollbackEntries.push({ targetPath: targetWorkspaceFile, backupFile, added: !backupFile })
    }
  } catch (error) {
    for (const item of [...rollbackEntries].reverse()) {
      try {
        if (item.backupFile) {
          await mkdir(path.dirname(item.targetPath), { recursive: true })
          await copyFile(item.backupFile, item.targetPath)
        } else if (item.added) {
          await rm(item.targetPath, { force: true }).catch(() => {})
        }
      } catch {}
    }
    throw new ActivationApplyError(
      'activation_apply_failed',
      `应用目标 DSH 数据失败（已尝试恢复旧数据，激活备份与本次旧副本仍保留在接收端状态目录）：${error.message}`,
      { cause: error },
    )
  }

  await pruneEmptyDirectories(targetSessionsRoot)
  await pruneEmptyDirectories(targetAttachmentsRoot)

  const sessionProjections = {
    available: projectionDocuments.length,
    written: 0,
    skipped: projectionIssues.length,
    warnings: [...projectionIssues],
  }
  const projectionBackupRoot = path.join(oldRoot, 'session-projcache', 'sessions')
  for (const item of projectionDocuments) {
    try {
      const destination = sessionProjectionCacheFile(dshHome, item.sessionId)
      const existing = await stat(destination).catch(() => null)
      if (existing?.isFile()) {
        const backup = path.join(projectionBackupRoot, `${item.sessionId}.json`)
        await mkdir(path.dirname(backup), { recursive: true })
        await copyFile(destination, backup)
      }
      await writeSessionProjectionCacheDocument({
        dshHome,
        sessionId: item.sessionId,
        document: item.document,
      })
      sessionProjections.written += 1
    } catch (error) {
      sessionProjections.warnings.push({
        sessionId: item.sessionId,
        code: error?.code ?? 'session_projection_write_failed',
        message: error?.message ?? String(error),
      })
    }
  }
  const record = {
    schema: ACTIVATION_APPLY_RUN_SCHEMA,
    appliedAt: now.toISOString(),
    runId,
    sessions: writtenSessions.length,
    sessionsSkipped: plan.items.length - alignedItems.length,
    sessionsUnchanged,
    attachmentsAdded: attachmentWrites.filter(item => !item.overwrite).length,
    attachmentsOverwritten: attachmentWrites.filter(item => item.overwrite).length,
    attachmentsRemoved: attachmentRemovals.length,
    attachmentsUnchanged,
    excludedOrphans: plan.summary.excludedOrphans,
    excludedWorkspaceSessions: plan.summary.excludedWorkspaceSessions,
    workspaces: Array.isArray(stagingState.manifest.workspace.workspaces)
      ? stagingState.manifest.workspace.workspaces.length
      : 0,
    backupName: backup.backupName,
    oldRoot,
    applyBackup: '仅本次发生变化的会话、workspace.json、被移除的旧会话/附件与 Profile 会写入 oldRoot；未变化的附件不再整树复制。',
    sessionProjections,
    applied: {
      rewriteVersion: SESSION_REWRITE_VERSION,
      mappingFingerprint: fingerprint,
      sessions: nextAppliedSessions,
    },
    note: '已增量写入发生变化的会话、附件与 workspace.json；未变化的会话与附件保留原位。旧副本保留在 activation-apply/<run>/old 与既有激活备份中。目标 DSH 未启动。',
  }
  const recordFile = path.join(path.resolve(stateDir), 'activation-apply-run.json')
  const temporary = `${recordFile}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8')
  await replaceFileWithRetry(temporary, recordFile)
  return record
}
