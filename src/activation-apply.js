import { createHash, randomUUID } from 'node:crypto'
import { cp, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { readActivationBackup } from './activation-backup.js'
import { probeTargetSystem } from './activation-preflight.js'
import {
  buildRewriteRoots,
  buildSessionAlignmentPlan,
  rewriteSessionBuffer,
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
  await mkdir(path.join(prepared, 'storages'), { recursive: true })
  const roots = buildRewriteRoots(mappingView)
  const writtenSessions = []
  const projectionDocuments = []
  const projectionIssues = []
  for (const item of plan.items.filter(entry => entry.status === 'aligned')) {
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
    const segments = String(item.targetRelativePath).split('/')
    if (segments[0] !== 'sessions' || segments.length < 4) {
      throw new ActivationApplyError('activation_session_target_invalid', `会话 ${item.id} 的目标路径无效。`)
    }
    const destination = path.join(prepared, 'sessions', ...segments.slice(1))
    await mkdir(path.dirname(destination), { recursive: true })
    await writeFile(destination, rewrittenBuffer)
    writtenSessions.push(item.id)
    try {
      const folded = summarizeSessionBuffer(rewrittenBuffer, { expectedId: item.headerId ?? item.id })
      projectionDocuments.push({
        sessionId: folded.header.id,
        document: buildSessionProjectionCacheDocument(folded),
      })
    } catch (error) {
      projectionIssues.push({
        sessionId: item.id,
        code: error?.code ?? 'session_projection_failed',
        message: error?.message ?? String(error),
      })
    }
  }
  const stagingAttachments = path.join(path.resolve(stagingDir), 'attachments')
  if (await exists(stagingAttachments)) {
    await cp(stagingAttachments, path.join(prepared, 'attachments'), { recursive: true, force: true })
  } else {
    await mkdir(path.join(prepared, 'attachments'), { recursive: true })
  }
  await writeFile(
    path.join(prepared, 'storages', 'workspace.json'),
    `${JSON.stringify(rewritten.registry, null, 2)}\n`,
    'utf8',
  )

  const targetSessions = path.join(path.resolve(dshHome), 'sessions')
  const targetAttachments = path.join(path.resolve(dshHome), 'attachments')
  const targetWorkspaceFile = path.join(path.resolve(dshHome), 'storages', 'workspace.json')
  const swaps = [
    { key: 'sessions', active: targetSessions, prepared: path.join(prepared, 'sessions') },
    { key: 'attachments', active: targetAttachments, prepared: path.join(prepared, 'attachments') },
    { key: 'workspaceRegistry', active: targetWorkspaceFile, prepared: path.join(prepared, 'storages', 'workspace.json') },
  ]
  const swapped = []
  try {
    for (const swap of swaps) {
      const oldPath = path.join(oldRoot, swap.key)
      if (await exists(swap.active)) await movePath(swap.active, oldPath)
      await movePath(swap.prepared, swap.active)
      swapped.push({ ...swap, oldPath })
    }
  } catch (error) {
    for (const item of [...swapped].reverse()) {
      await rm(item.active, { recursive: true, force: true }).catch(() => {})
      if (await exists(item.oldPath)) await movePath(item.oldPath, item.active).catch(() => {})
    }
    for (const swap of swaps) {
      if (!swapped.some(item => item.key === swap.key) && !(await exists(swap.active))) {
        const oldPath = path.join(oldRoot, swap.key)
        if (await exists(oldPath)) await movePath(oldPath, swap.active).catch(() => {})
      }
    }
    throw new ActivationApplyError(
      'activation_apply_failed',
      `应用目标 DSH 数据失败（已尝试恢复旧数据，激活备份与旧副本仍保留在接收端状态目录）：${error.message}`,
      { cause: error },
    )
  }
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
    sessionsSkipped: plan.items.length - writtenSessions.length,
    excludedOrphans: plan.summary.excludedOrphans,
    excludedWorkspaceSessions: plan.summary.excludedWorkspaceSessions,
    workspaces: Array.isArray(stagingState.manifest.workspace.workspaces)
      ? stagingState.manifest.workspace.workspaces.length
      : 0,
    backupName: backup.backupName,
    oldRoot,
    sessionProjections,
    note: '已把改写会话、attachments 与重写后的 workspace.json 切换到目标活动 DSH，并尽力为已恢复会话写入标题/列表元数据投影缓存；旧数据保留在 activation-apply/<run>/old 与激活备份中。目标 DSH 未启动。',
  }
  const recordFile = path.join(path.resolve(stateDir), 'activation-apply-run.json')
  const temporary = `${recordFile}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8')
  await rename(temporary, recordFile)
  return record
}
