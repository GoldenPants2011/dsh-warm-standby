import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { compareManifestToBaseline } from './incremental.js'
import { LINK_PROTOCOL, LinkError } from './link-crypto.js'

function emptyTargetManifest(currentManifest) {
  return {
    schema: currentManifest.schema,
    ready: false,
    issues: [],
    dsh: {
      home: currentManifest.dsh.home,
      profile: currentManifest.dsh.profile,
      version: currentManifest.dsh.version,
    },
    sessions: { count: 0, totalFrames: 0, totalBytes: 0, items: [] },
    attachments: { exists: false, objects: [], aliases: [], counts: null },
    workspace: { sha256: null, defaultWorkspaceId: null, workspaces: [] },
    profile: {
      bundleCount: 0,
      extraDependencyCount: 0,
      bundles: [],
      extraDependencies: [],
      sessionPresets: [],
    },
  }
}

function uploadFilePath(currentManifest, upload) {
  if (upload.type === 'session') {
    const session = currentManifest.sessions.items.find(item => item.id === upload.ref)
    if (!session) throw new LinkError('source_file_missing', `源端清单缺少会话 ${upload.ref}。`)
    return path.join(currentManifest.dsh.home, session.relativePath)
  }
  if (upload.type === 'object') {
    const separator = upload.ref.indexOf(':')
    const kind = upload.ref.slice(0, separator)
    const digest = upload.ref.slice(separator + 1)
    const object = currentManifest.attachments.objects.find(item => item.kind === kind && item.digest === digest)
    if (!object) throw new LinkError('source_file_missing', `源端清单缺少附件对象 ${upload.ref}。`)
    return path.join(currentManifest.dsh.home, object.relativePath)
  }
  if (upload.type === 'workspace') {
    return path.join(currentManifest.dsh.home, currentManifest.workspace.file)
  }
  throw new LinkError('invalid_upload', `未知的上传类型：${upload.type}`)
}

/**
 * Sync the source's current manifest to an independent target's staging snapshot.
 * Appends send only bytes after the target's verified complete prefix; new
 * objects and full session replacements send their content. The target performs
 * its own hash/frame validation during finishBatch.
 */
export async function syncToStaging({
  currentManifest,
  client,
  relationship = null,
  onProgress = null,
  automation = null,
}) {
  if (!currentManifest?.ready) {
    throw new LinkError('source_manifest_not_ready', '源端清单尚未就绪，不能同步到目标暂存。')
  }
  const stateResponse = await client.stagingState({ relationship })
  const targetState = stateResponse.state?.exists ? stateResponse.state : null
  const baselineManifest = targetState ? targetState.manifest : emptyTargetManifest(currentManifest)
  const baselineRecord = {
    recordedAt: targetState?.updatedAt ?? null,
    manifest: baselineManifest,
  }
  const diff = await compareManifestToBaseline({
    current: currentManifest,
    baseline: baselineRecord,
    allowRoleSwitchBaseline: targetState?.roleSwitchReusable === true,
  })
  if (!diff.compatible) {
    throw new LinkError('staging_source_mismatch', diff.message ?? '目标暂存来自另一个源端。')
  }
  if (diff.blockedCount > 0 || !diff.ready) {
    throw new LinkError('staging_source_blocked', '源端增量存在阻塞项，拒绝同步到目标暂存。')
  }
  if (targetState && !diff.summary.changed) {
    return {
      synced: false,
      unchanged: true,
      summary: diff.summary,
      target: stateResponse.target ?? null,
    }
  }

  const operations = {
    sessions: [
      ...diff.sessions.added.map(item => ({ id: item.id, action: 'full' })),
      ...diff.sessions.replaced.map(item => ({ id: item.id, action: 'full' })),
      ...diff.sessions.appended.map(item => ({ id: item.id, action: 'append' })),
      ...diff.sessions.removed.map(item => ({ id: item.id, action: 'remove' })),
    ],
    objects: diff.attachments.addedObjects.map(item => ({ kind: item.kind, digest: item.digest })),
    aliases: {
      add: diff.attachments.addedAliases.map(item => ({ digest: item.digest, name: item.name })),
      remove: diff.attachments.removedAliases.map(item => ({ digest: item.digest, name: item.name })),
    },
    workspace: !targetState || diff.workspace.changed,
  }
  const batchId = randomUUID()
  onProgress?.({ phase: 'begin', message: '准备目标暂存批次' })
  const begin = await client.beginBatch({
    batchId,
    baseUpdatedAt: targetState?.updatedAt ?? null,
    sourceManifest: currentManifest,
    relationship,
    operations,
    ...(typeof automation === 'string' && automation ? { automation } : {}),
  })
  let bytes = 0
  let chunks = 0
  const totalUploadBytes = Number.isFinite(begin.totalUploadBytes)
    ? begin.totalUploadBytes
    : (begin.uploads ?? []).reduce((sum, upload) => sum + Math.max(0, upload.toByte - upload.fromByte), 0)
  onProgress?.({
    phase: 'upload',
    message: `上传暂存差异（${begin.uploads?.length ?? 0} 个上传任务）`,
    completed: 0,
    total: totalUploadBytes,
    unit: 'bytes',
  })
  for (const upload of begin.uploads ?? []) {
    const filePath = uploadFilePath(currentManifest, upload)
    const result = await client.uploadRange({
      filePath,
      startByte: upload.fromByte,
      endByte: upload.toByte,
      batchId,
      upload: upload.key,
      onProgress: progress => {
        onProgress?.({
          phase: 'upload',
          message: '上传暂存差异分块',
          completed: Math.min(totalUploadBytes, bytes + (progress.bytes ?? 0)),
          total: totalUploadBytes,
          unit: 'bytes',
        })
      },
    })
    bytes += result.bytes
    chunks += result.chunks
    onProgress?.({ phase: 'upload', message: '上传暂存差异分块', completed: bytes, total: totalUploadBytes, unit: 'bytes' })
  }
  onProgress?.({ phase: 'finish', message: '校验并提交目标暂存批次' })
  const finish = await client.finishBatch(batchId)
  return {
    synced: true,
    unchanged: false,
    batchId,
    summary: diff.summary,
    operations,
    uploaded: {
      bytes,
      chunks,
      count: begin.uploads?.length ?? 0,
      totalUploadBytes: begin.totalUploadBytes ?? bytes,
    },
    target: finish.target ?? null,
  }
}
