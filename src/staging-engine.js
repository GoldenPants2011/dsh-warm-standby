import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  appendFile,
  copyFile,
  link,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { replaceFileWithRetry } from './atomic-file.js'
import { pipeline } from 'node:stream/promises'
import { APP_INFO } from './app-info.js'
import { inspectSessionFile } from './manifest.js'

export const STAGING_STATE_SCHEMA = 'dsh-warm-standby/staging-state@1'
export const STAGING_BATCH_SCHEMA = 'dsh-warm-standby/staging-batch@1'
export const LINK_PROTOCOL_VERSION = 1
const BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/

export class ReceiverError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ReceiverError'
    this.code = code
  }
}

function sha256OfBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

async function sha256File(file, endExclusive = null) {
  if (endExclusive === 0) return { sha256: sha256OfBuffer(Buffer.alloc(0)), bytes: 0 }
  const hash = createHash('sha256')
  let bytes = 0
  const stream = endExclusive === null
    ? createReadStream(file)
    : createReadStream(file, { start: 0, end: endExclusive - 1 })
  for await (const chunk of stream) {
    hash.update(chunk)
    bytes += chunk.length
  }
  return { sha256: hash.digest('hex'), bytes }
}

function safeRelative(relativePath, label) {
  if (typeof relativePath !== 'string' || !relativePath) {
    throw new ReceiverError('invalid_staging_path', `${label} 缺少路径。`)
  }
  const normalized = relativePath.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new ReceiverError('invalid_staging_path', `${label} 不是相对路径。`)
  }
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new ReceiverError('invalid_staging_path', `${label} 包含非法路径片段。`)
  }
  return normalized
}

async function atomicWriteJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, JSON.stringify(value), 'utf8')
  try {
    await replaceFileWithRetry(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

async function replaceFile(temporary, destination) {
  await mkdir(path.dirname(destination), { recursive: true })
  try {
    await replaceFileWithRetry(temporary, destination)
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error
    await rm(destination, { force: true })
    await replaceFileWithRetry(temporary, destination)
  }
}

async function createAlias(source, destination) {
  await mkdir(path.dirname(destination), { recursive: true })
  await rm(destination, { force: true })
  try {
    await link(source, destination)
  } catch (error) {
    if (error.code === 'ENOENT') throw error
    if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error.code)) throw error
    await copyFile(source, destination)
  }
}

export class StagingReceiver {
  constructor({ stateDir, stagingDir = null, batchesDir = null, roleSwitchReusable = false }) {
    this.stateDir = path.resolve(stateDir)
    this.stagingDir = path.resolve(stagingDir ?? path.join(this.stateDir, 'staging'))
    this.stateFile = path.join(this.stateDir, 'staging-state.json')
    this.batchesDir = batchesDir ? path.resolve(batchesDir) : path.join(this.stateDir, 'staging-batches')
    this.roleSwitchReusable = roleSwitchReusable === true
    this.batchCache = new Map()
  }

  stagingPath(relativePath) {
    const normalized = safeRelative(relativePath, '暂存路径')
    const resolved = path.resolve(this.stagingDir, ...normalized.split('/'))
    if (resolved !== this.stagingDir && !resolved.startsWith(`${this.stagingDir}${path.sep}`)) {
      throw new ReceiverError('invalid_staging_path', '暂存路径越过了暂存根。')
    }
    return resolved
  }

  batchDir(batchId) {
    if (typeof batchId !== 'string' || !BATCH_ID_PATTERN.test(batchId)) {
      throw new ReceiverError('invalid_batch_id', '批次 ID 格式无效。')
    }
    return path.join(this.batchesDir, batchId)
  }

  async readState() {
    let text
    try {
      text = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw new ReceiverError('staging_state_unreadable', `暂存状态读取失败：${error.message}`, { cause: error })
    }
    let parsed
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new ReceiverError('staging_state_invalid', '暂存状态不是有效 JSON。', { cause: error })
    }
    if (!parsed || parsed.schema !== STAGING_STATE_SCHEMA || parsed.role !== 'standby-target' || !parsed.manifest) {
      throw new ReceiverError('staging_state_invalid', '暂存状态结构与当前版本不一致。')
    }
    return parsed
  }

  summary(state) {
    if (!state) {
      return {
        exists: false,
        role: 'standby-target',
        updatedAt: null,
      }
    }
    const manifest = state.manifest
    return {
      exists: true,
      role: state.role,
      updatedAt: state.updatedAt,
      source: state.source,
      sessions: {
        count: manifest.sessions?.count ?? 0,
        totalFrames: manifest.sessions?.totalFrames ?? 0,
        totalBytes: manifest.sessions?.totalBytes ?? 0,
      },
      attachments: {
        counts: manifest.attachments?.counts ?? null,
      },
      workspace: {
        sha256: manifest.workspace?.sha256 ?? null,
        count: manifest.workspace?.count ?? 0,
      },
      profile: {
        dshVersion: manifest.profile?.dshVersion ?? null,
        bundleCount: manifest.profile?.bundleCount ?? 0,
        sessionPresets: manifest.profile?.sessionPresets ?? [],
      },
    }
  }

  validateSourceManifest(manifest) {
    if (!manifest || typeof manifest !== 'object') {
      throw new ReceiverError('invalid_source_manifest', '源端清单缺失。')
    }
    if (manifest.ready !== true) {
      throw new ReceiverError('source_manifest_not_ready', '源端清单尚未就绪，拒绝进入暂存。')
    }
    if (!manifest.dsh || typeof manifest.dsh.home !== 'string' || typeof manifest.dsh.profile !== 'string') {
      throw new ReceiverError('invalid_source_manifest', '源端清单缺少 DSH 数据目录或 profile。')
    }
    if (!manifest.sessions || !Array.isArray(manifest.sessions.items)) {
      throw new ReceiverError('invalid_source_manifest', '源端清单缺少会话列表。')
    }
    if (!manifest.attachments || !Array.isArray(manifest.attachments.objects)
      || !Array.isArray(manifest.attachments.aliases)) {
      throw new ReceiverError('invalid_source_manifest', '源端清单缺少附件列表。')
    }
    if (!manifest.workspace || manifest.workspace.exists !== true
      || typeof manifest.workspace.sha256 !== 'string'
      || !Number.isInteger(manifest.workspace.sizeBytes)) {
      throw new ReceiverError('invalid_source_manifest', '源端清单缺少可用的 workspace.json 摘要。')
    }
    if (manifest.workspace.file !== 'storages/workspace.json') {
      throw new ReceiverError('invalid_source_manifest', 'workspace.json 路径不在白名单内。')
    }
    if (!manifest.profile || !Array.isArray(manifest.profile.bundles)) {
      throw new ReceiverError('invalid_source_manifest', '源端清单缺少 profile 兼容信息。')
    }
    const sessionIds = new Set()
    for (const item of manifest.sessions.items) {
      if (!item || typeof item.id !== 'string' || sessionIds.has(item.id)
        || !item.valid || !item.stable
        || typeof item.relativePath !== 'string'
        || !Number.isInteger(item.completeFrames) || item.completeFrames <= 0
        || !Number.isInteger(item.completeBytes) || item.completeBytes <= 0
        || typeof item.prefixSha256 !== 'string') {
        throw new ReceiverError('invalid_source_manifest', '源端清单包含无效的会话条目。')
      }
      sessionIds.add(item.id)
    }
    const objectKeys = new Set()
    for (const item of manifest.attachments.objects) {
      if (!item || !['image', 'file'].includes(item.kind)
        || typeof item.digest !== 'string' || !/^[a-f0-9]{64}$/.test(item.digest)
        || item.verified !== true || !Number.isInteger(item.sizeBytes) || item.sizeBytes < 0
        || typeof item.relativePath !== 'string') {
        throw new ReceiverError('invalid_source_manifest', '源端清单包含无效的附件对象。')
      }
      const expected = item.kind === 'image'
        ? `attachments/v1/objects/${item.digest.slice(0, 2)}/${item.digest}`
        : `attachments/v1/file-objects/${item.digest.slice(0, 2)}/${item.digest}`
      if (item.relativePath !== expected) {
        throw new ReceiverError('invalid_source_manifest', '源端清单的附件对象路径不在内容寻址白名单内。')
      }
      const key = `${item.kind}:${item.digest}`
      if (objectKeys.has(key)) throw new ReceiverError('invalid_source_manifest', '源端清单包含重复的附件对象。')
      objectKeys.add(key)
    }
    for (const item of manifest.attachments.aliases) {
      if (!item || typeof item.digest !== 'string' || !/^[a-f0-9]{64}$/.test(item.digest)
        || typeof item.name !== 'string' || !item.name || item.valid !== true) {
        throw new ReceiverError('invalid_source_manifest', '源端清单包含无效的附件显示名别名。')
      }
      const expected = `attachments/v1/files/${item.digest.slice(0, 2)}/${item.digest}/${item.name}`
      if (item.relativePath !== expected) {
        throw new ReceiverError('invalid_source_manifest', '源端清单的附件别名路径不在白名单内。')
      }
    }
  }

  async beginBatch(payload) {
    if (!payload || payload.protocol !== LINK_PROTOCOL_VERSION) {
      throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
    }
    if (!BATCH_ID_PATTERN.test(payload.batchId ?? '')) {
      throw new ReceiverError('invalid_batch_id', '批次 ID 格式无效。')
    }
    const sourceManifest = payload.sourceManifest
    this.validateSourceManifest(sourceManifest)
    const state = await this.readState()
    const currentBase = state?.updatedAt ?? null
    if ((payload.baseUpdatedAt ?? null) !== currentBase) {
      throw new ReceiverError('staging_base_changed', '目标暂存基线已变化，请刷新后重试。')
    }
    if (state && state.roleSwitchReusable !== true
      && (state.source?.dshHome !== sourceManifest.dsh.home
        || state.source?.profile !== sourceManifest.dsh.profile)) {
      throw new ReceiverError('staging_source_mismatch', '目标暂存来自另一个 DSH 数据目录或 profile。')
    }

    const batchDir = this.batchDir(payload.batchId)
    if (await statOrNull(batchDir)) throw new ReceiverError('batch_exists', '该批次 ID 已存在。')
    const targetManifest = state?.manifest ?? null
    const operations = payload.operations && typeof payload.operations === 'object' ? payload.operations : {}
    const targetSessions = new Map((targetManifest?.sessions.items ?? []).map(item => [item.id, item]))
    const sourceSessions = new Map(sourceManifest.sessions.items.map(item => [item.id, item]))
    const uploads = []
    const sessionRemovals = []
    const aliasesAdd = []
    const aliasesRemove = []
    const sessionWrites = new Set()
    const sessionRemovalIds = new Set()
    const sessionOps = Array.isArray(operations.sessions) ? operations.sessions : []
    const seenSessionOps = new Set()
    const addUpload = (descriptor) => {
      const key = `u${uploads.length}`
      uploads.push({ key, ...descriptor })
      return key
    }

    for (const op of sessionOps) {
      const id = op?.id
      if (typeof id !== 'string' || !id || seenSessionOps.has(id)) {
        throw new ReceiverError('invalid_operations', '会话操作包含重复或无效的 ID。')
      }
      seenSessionOps.add(id)
      const sourceSession = sourceSessions.get(id)
      const baselineSession = targetSessions.get(id) ?? null
      if (op.action === 'full') {
        if (!sourceSession) throw new ReceiverError('invalid_operations', '整文件写入的会话不在源端清单中。')
        addUpload({
          type: 'session',
          ref: id,
          mode: 'full',
          fromByte: 0,
          toByte: sourceSession.completeBytes,
          uploadBytes: sourceSession.completeBytes,
          relativePath: sourceSession.relativePath,
          baselineSession: null,
        })
        sessionWrites.add(id)
      } else if (op.action === 'append') {
        if (!sourceSession || !baselineSession) {
          throw new ReceiverError('invalid_operations', '追加操作缺少源端或目标基线会话。')
        }
        if (!(sourceSession.completeFrames > baselineSession.completeFrames
          && sourceSession.completeBytes > baselineSession.completeBytes)) {
          throw new ReceiverError('invalid_operations', '追加操作没有新增完整帧。')
        }
        addUpload({
          type: 'session',
          ref: id,
          mode: 'append',
          fromByte: baselineSession.completeBytes,
          toByte: sourceSession.completeBytes,
          uploadBytes: sourceSession.completeBytes - baselineSession.completeBytes,
          relativePath: sourceSession.relativePath,
          baselineSession: {
            id: baselineSession.id,
            relativePath: baselineSession.relativePath,
            completeBytes: baselineSession.completeBytes,
            completeFrames: baselineSession.completeFrames,
            wholeSha256: baselineSession.wholeSha256,
            prefixSha256: baselineSession.prefixSha256,
          },
        })
        sessionWrites.add(id)
      } else if (op.action === 'remove') {
        if (sourceSession || !baselineSession) {
          throw new ReceiverError('invalid_operations', '移除操作与源端或目标基线不一致。')
        }
        sessionRemovalIds.add(id)
        sessionRemovals.push({ id, relativePath: baselineSession.relativePath })
      } else {
        throw new ReceiverError('invalid_operations', '存在不支持的会话操作。')
      }
    }

    for (const item of sourceManifest.sessions.items) {
      const baselineSession = targetSessions.get(item.id)
      const needsWrite = !baselineSession
        || baselineSession.completeBytes !== item.completeBytes
        || baselineSession.completeFrames !== item.completeFrames
        || baselineSession.prefixSha256 !== item.prefixSha256
      if (needsWrite && !sessionWrites.has(item.id)) {
        throw new ReceiverError('invalid_operations', '源端有会话变化但没有对应的写入操作。')
      }
    }
    for (const item of targetManifest?.sessions.items ?? []) {
      if (!sourceSessions.has(item.id) && !sessionRemovalIds.has(item.id)) {
        throw new ReceiverError('invalid_operations', '目标暂存有会话不在源端清单中，但没有移除操作。')
      }
    }

    const sourceObjects = new Map(sourceManifest.attachments.objects.map(item => [`${item.kind}:${item.digest}`, item]))
    const seenObjects = new Set()
    for (const op of Array.isArray(operations.objects) ? operations.objects : []) {
      const key = `${op?.kind}:${op?.digest}`
      if (seenObjects.has(key)) throw new ReceiverError('invalid_operations', '附件对象操作重复。')
      seenObjects.add(key)
      const sourceObject = sourceObjects.get(key)
      if (!sourceObject) {
        throw new ReceiverError('invalid_operations', '新增附件对象不在源端清单中或未通过校验。')
      }
      addUpload({
        type: 'object',
        ref: key,
        mode: 'full',
        fromByte: 0,
        toByte: sourceObject.sizeBytes,
        uploadBytes: sourceObject.sizeBytes,
        relativePath: sourceObject.relativePath,
        object: {
          kind: sourceObject.kind,
          digest: sourceObject.digest,
          sizeBytes: sourceObject.sizeBytes,
        },
      })
    }

    const sourceAliases = new Map(sourceManifest.attachments.aliases.map(item => [`${item.digest}:${item.name}`, item]))
    const targetAliases = new Map((targetManifest?.attachments.aliases ?? []).map(item => [`${item.digest}:${item.name}`, item]))
    const aliasAddSeen = new Set()
    for (const item of Array.isArray(operations.aliases?.add) ? operations.aliases.add : []) {
      const key = `${item?.digest}:${item?.name}`
      if (aliasAddSeen.has(key)) throw new ReceiverError('invalid_operations', '新增显示名别名操作重复。')
      aliasAddSeen.add(key)
      const sourceAlias = sourceAliases.get(key)
      const sourceFile = sourceObjects.get(`file:${item?.digest}`)
      if (!sourceAlias || !sourceFile) {
        throw new ReceiverError('invalid_operations', '新增显示名别名不在源端清单中或缺少规范文件对象。')
      }
      aliasesAdd.push({ digest: sourceAlias.digest, name: sourceAlias.name, relativePath: sourceAlias.relativePath })
    }
    const aliasRemoveSeen = new Set()
    for (const item of Array.isArray(operations.aliases?.remove) ? operations.aliases.remove : []) {
      const key = `${item?.digest}:${item?.name}`
      if (aliasRemoveSeen.has(key)) throw new ReceiverError('invalid_operations', '移除显示名别名操作重复。')
      aliasRemoveSeen.add(key)
      const baselineAlias = targetAliases.get(key)
      if (!baselineAlias) {
        throw new ReceiverError('invalid_operations', '移除显示名别名不在目标基线清单中。')
      }
      aliasesRemove.push({ digest: baselineAlias.digest, name: baselineAlias.name, relativePath: baselineAlias.relativePath })
    }

    const sourceWorkspace = sourceManifest.workspace
    const workspaceNeedsUpload = !targetManifest || targetManifest.workspace?.sha256 !== sourceWorkspace.sha256
    if (operations.workspace === true) {
      addUpload({
        type: 'workspace',
        ref: 'workspace',
        mode: 'full',
        fromByte: 0,
        toByte: sourceWorkspace.sizeBytes,
        uploadBytes: sourceWorkspace.sizeBytes,
        relativePath: sourceWorkspace.file,
      })
    } else if (workspaceNeedsUpload) {
      throw new ReceiverError('invalid_operations', 'workspace.json 有变化但没有上传操作。')
    }

    const batch = {
      schema: STAGING_BATCH_SCHEMA,
      batchId: payload.batchId,
      createdAt: new Date().toISOString(),
      baseUpdatedAt: currentBase,
      sourceManifest,
      baselineManifest: targetManifest,
      uploads,
      sessionRemovals,
      aliasesAdd,
      aliasesRemove,
      relationship: payload.relationship ?? null,
      roleSwitchReusable: this.roleSwitchReusable || state?.roleSwitchReusable === true,
    }
    await mkdir(path.join(batchDir, 'files'), { recursive: true })
    await writeFile(path.join(batchDir, 'batch.json'), JSON.stringify(batch), 'utf8')
    this.batchCache.set(payload.batchId, batch)
    const totalUploadBytes = uploads.reduce((sum, item) => sum + item.uploadBytes, 0)
    return {
      ok: true,
      protocol: LINK_PROTOCOL_VERSION,
      batchId: payload.batchId,
      totalUploadBytes,
      uploads: uploads.map(item => ({
        key: item.key,
        type: item.type,
        ref: item.ref,
        mode: item.mode,
        fromByte: item.fromByte,
        toByte: item.toByte,
        uploadBytes: item.uploadBytes,
      })),
      sessionsRemoved: sessionRemovals.length,
      aliasesAdd: aliasesAdd.length,
      aliasesRemove: aliasesRemove.length,
    }
  }

  async loadBatch(batchId) {
    const cached = this.batchCache.get(batchId)
    if (cached) return cached
    const batchDir = this.batchDir(batchId)
    let text
    try {
      text = await readFile(path.join(batchDir, 'batch.json'), 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') throw new ReceiverError('batch_not_found', '暂存批次不存在或已结束。')
      throw new ReceiverError('batch_unreadable', `暂存批次读取失败：${error.message}`, { cause: error })
    }
    let batch
    try {
      batch = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new ReceiverError('batch_invalid', '暂存批次不是有效 JSON。', { cause: error })
    }
    if (!batch || batch.schema !== STAGING_BATCH_SCHEMA || batch.batchId !== batchId) {
      throw new ReceiverError('batch_invalid', '暂存批次结构与当前版本不一致。')
    }
    this.batchCache.set(batchId, batch)
    return batch
  }

  partPath(batchId, upload) {
    return path.join(this.batchDir(batchId), 'files', `${upload.key}.part`)
  }

  async writeChunkPacket(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
      throw new ReceiverError('invalid_chunk_packet', '上传分块格式无效。')
    }
    const headerLength = buffer.readUInt32BE(0)
    if (headerLength <= 0 || 4 + headerLength > buffer.length) {
      throw new ReceiverError('invalid_chunk_packet', '上传分块头长度无效。')
    }
    let header
    try {
      header = JSON.parse(buffer.subarray(4, 4 + headerLength).toString('utf8'))
    } catch {
      throw new ReceiverError('invalid_chunk_packet', '上传分块头不是有效 JSON。')
    }
    if (header?.protocol !== LINK_PROTOCOL_VERSION || typeof header.batchId !== 'string'
      || typeof header.upload !== 'string' || !Number.isInteger(header.offset) || header.offset < 0) {
      throw new ReceiverError('invalid_chunk_packet', '上传分块头字段无效。')
    }
    return this.writeChunk({
      batchId: header.batchId,
      upload: header.upload,
      offset: header.offset,
      data: buffer.subarray(4 + headerLength),
    })
  }

  /**
   * Append one chunk to an already-declared batch upload. This is shared by
   * the encrypted link and the active node's local mirror so both paths run
   * the same size, offset and digest validation.
   */
  async writeChunk({ batchId, upload, offset, data }) {
    if (typeof upload !== 'string' || !upload || !Number.isInteger(offset) || offset < 0 || !Buffer.isBuffer(data)) {
      throw new ReceiverError('invalid_chunk_packet', '上传分块数据无效。')
    }
    const batch = await this.loadBatch(batchId)
    const uploadItem = batch.uploads.find(item => item.key === upload)
    if (!uploadItem) throw new ReceiverError('invalid_chunk_packet', '上传分块引用了不存在的上传项。')
    if (offset + data.length > uploadItem.uploadBytes) {
      throw new ReceiverError('chunk_out_of_range', '上传分块超出声明大小。')
    }
    const partPath = this.partPath(batchId, uploadItem)
    const existing = await statOrNull(partPath)
    const currentSize = existing?.size ?? 0
    if (offset !== currentSize) {
      throw new ReceiverError('chunk_offset_mismatch', '上传分块偏移与目标暂存临时文件不一致。')
    }
    if (data.length > 0) await appendFile(partPath, data)
    else if (!existing) await writeFile(partPath, Buffer.alloc(0))
    return {
      ok: true,
      protocol: LINK_PROTOCOL_VERSION,
      upload,
      offset,
      received: data.length,
      size: currentSize + data.length,
    }
  }

  canonicalObjectPath(object) {
    return object.kind === 'image'
      ? `attachments/v1/objects/${object.digest.slice(0, 2)}/${object.digest}`
      : `attachments/v1/file-objects/${object.digest.slice(0, 2)}/${object.digest}`
  }

  async finishBatch(payload) {
    if (!payload || payload.protocol !== LINK_PROTOCOL_VERSION) {
      throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
    }
    const batch = await this.loadBatch(payload.batchId)
    const state = await this.readState()
    const currentBase = state?.updatedAt ?? null
    if (batch.baseUpdatedAt !== currentBase) {
      throw new ReceiverError('staging_base_changed', '目标暂存基线已变化，批次不能提交。')
    }
    const sourceManifest = batch.sourceManifest
    this.validateSourceManifest(sourceManifest)
    const sourceSessions = new Map(sourceManifest.sessions.items.map(item => [item.id, item]))
    const sourceObjects = new Map(sourceManifest.attachments.objects.map(item => [`${item.kind}:${item.digest}`, item]))
    const batchDir = this.batchDir(batch.batchId)
    const preparedUploads = []
    const finalFileObjects = new Set(
      sourceManifest.attachments.objects.filter(item => item.kind === 'file').map(item => item.digest),
    )

    for (const upload of batch.uploads) {
      const partPath = this.partPath(batch.batchId, upload)
      let partInfo = await statOrNull(partPath)
      if (!partInfo && upload.uploadBytes === 0) {
        await mkdir(path.dirname(partPath), { recursive: true })
        await writeFile(partPath, Buffer.alloc(0))
        partInfo = await statOrNull(partPath)
      }
      if (!partInfo || !partInfo.isFile() || partInfo.size !== upload.uploadBytes) {
        throw new ReceiverError('upload_incomplete', `上传项 ${upload.key} 未达到声明的字节数。`)
      }

      if (upload.type === 'session') {
        const sourceEntry = sourceSessions.get(upload.ref)
        if (!sourceEntry) throw new ReceiverError('invalid_batch', '批次中的会话不在源端清单中。')
        let finalTemp = partPath
        if (upload.mode === 'append') {
          const baseline = upload.baselineSession
          if (!baseline) throw new ReceiverError('invalid_batch', '追加项缺少基线会话。')
          const basePath = this.stagingPath(baseline.relativePath)
          const baseInfo = await statOrNull(basePath)
          if (!baseInfo?.isFile() || baseInfo.size !== baseline.completeBytes) {
            throw new ReceiverError('staged_session_base_mismatch', '目标暂存中的会话前缀长度与基线不一致。')
          }
          const baseHash = await sha256File(basePath)
          if (baseHash.sha256 !== baseline.wholeSha256 || baseHash.sha256 !== baseline.prefixSha256) {
            throw new ReceiverError('staged_session_base_mismatch', '目标暂存中的会话前缀哈希与基线不一致。')
          }
          finalTemp = path.join(batchDir, 'files', `${upload.key}.final`)
          await copyFile(basePath, finalTemp)
          await pipeline(createReadStream(partPath), createWriteStream(finalTemp, { flags: 'a' }))
        }
        const analysis = await inspectSessionFile(finalTemp, {
          id: sourceEntry.id,
          modifiedAt: sourceEntry.modifiedAt,
        })
        if (!analysis.valid || !analysis.stable) {
          throw new ReceiverError(
            'staged_session_invalid',
            `目标端会话校验失败：${analysis.issues?.[0]?.message ?? '格式无效'}`,
          )
        }
        if (analysis.completeFrames !== sourceEntry.completeFrames
          || analysis.completeBytes !== sourceEntry.completeBytes
          || analysis.tornTailBytes !== 0
          || analysis.prefixSha256 !== sourceEntry.prefixSha256
          || analysis.wholeSha256 !== sourceEntry.prefixSha256) {
          throw new ReceiverError('staged_session_mismatch', '目标端会话完整前缀与源端清单不一致。')
        }
        preparedUploads.push({
          upload,
          tempPath: finalTemp,
          destination: this.stagingPath(sourceEntry.relativePath),
        })
      } else if (upload.type === 'object') {
        const object = upload.object
        const sourceObject = sourceObjects.get(`${object.kind}:${object.digest}`)
        if (!sourceObject) throw new ReceiverError('invalid_batch', '批次中的附件对象不在源端清单中。')
        const hashed = await sha256File(partPath)
        if (hashed.bytes !== object.sizeBytes || hashed.sha256 !== object.digest) {
          throw new ReceiverError('staged_object_digest_mismatch', '目标端附件对象 SHA-256 或大小校验失败。')
        }
        preparedUploads.push({
          upload,
          tempPath: partPath,
          destination: this.stagingPath(this.canonicalObjectPath(object)),
        })
      } else if (upload.type === 'workspace') {
        const hashed = await sha256File(partPath)
        if (hashed.bytes !== sourceManifest.workspace.sizeBytes
          || hashed.sha256 !== sourceManifest.workspace.sha256) {
          throw new ReceiverError('staged_workspace_mismatch', '目标端 workspace.json 的 SHA-256 或大小校验失败。')
        }
        preparedUploads.push({
          upload,
          tempPath: partPath,
          destination: this.stagingPath('storages/workspace.json'),
        })
      } else {
        throw new ReceiverError('invalid_batch', '批次包含不支持的上传类型。')
      }
    }

    const workspaceUploaded = preparedUploads.some(item => item.upload.type === 'workspace')
    if (!workspaceUploaded) {
      if (!state || state.manifest?.workspace?.sha256 !== sourceManifest.workspace.sha256) {
        throw new ReceiverError('invalid_batch', '目标暂存 workspace.json 与源端不一致且未上传。')
      }
      const workspacePath = this.stagingPath('storages/workspace.json')
      const hashed = await sha256File(workspacePath)
      if (hashed.bytes !== sourceManifest.workspace.sizeBytes
        || hashed.sha256 !== sourceManifest.workspace.sha256) {
        throw new ReceiverError('staged_workspace_mismatch', '目标暂存现有 workspace.json 与当前源端不一致。')
      }
    }

    for (const alias of batch.aliasesAdd) {
      if (!finalFileObjects.has(alias.digest)) {
        throw new ReceiverError('invalid_batch', '新增显示名别名缺少规范文件对象。')
      }
    }

    await mkdir(this.stagingDir, { recursive: true })
    for (const prepared of preparedUploads) {
      await replaceFile(prepared.tempPath, prepared.destination)
    }
    for (const alias of batch.aliasesRemove) {
      await rm(this.stagingPath(alias.relativePath), { force: true })
    }
    for (const alias of batch.aliasesAdd) {
      const canonical = this.stagingPath(this.canonicalObjectPath({ kind: 'file', digest: alias.digest }))
      if (!(await statOrNull(canonical))?.isFile()) {
        throw new ReceiverError('staged_alias_source_missing', '目标暂存缺少别名的规范文件对象。')
      }
      await createAlias(canonical, this.stagingPath(alias.relativePath))
    }
    for (const removal of batch.sessionRemovals) {
      const targetPath = this.stagingPath(removal.relativePath)
      await rm(targetPath, { force: true })
      await rm(path.dirname(targetPath)).catch(() => {})
    }

    const targetManifest = structuredClone(sourceManifest)
    targetManifest.generatedAt = new Date().toISOString()
    targetManifest.ready = true
    targetManifest.issues = []
    targetManifest.sessions.items = sourceManifest.sessions.items.map(item => ({
      ...item,
      sizeBytes: item.completeBytes,
      wholeSha256: item.prefixSha256,
      tornTailBytes: 0,
      complete: true,
      stable: true,
      valid: true,
      issues: [],
    }))
    targetManifest.sessions.count = targetManifest.sessions.items.length
    targetManifest.sessions.validCount = targetManifest.sessions.items.length
    targetManifest.sessions.invalidCount = 0
    targetManifest.sessions.tornCount = 0
    targetManifest.sessions.changingCount = 0
    targetManifest.sessions.completeBytes = targetManifest.sessions.items.reduce((sum, item) => sum + item.completeBytes, 0)
    targetManifest.sessions.totalBytes = targetManifest.sessions.completeBytes
    targetManifest.sessions.frameValidationFailures = 0

    const newState = {
      schema: STAGING_STATE_SCHEMA,
      role: 'standby-target',
      updatedAt: new Date().toISOString(),
      relationship: batch.relationship ?? null,
      roleSwitchReusable: batch.roleSwitchReusable === true,
      source: {
        dshHome: sourceManifest.dsh.home,
        profile: sourceManifest.dsh.profile,
        dshVersion: sourceManifest.dsh.version,
      },
      manifest: targetManifest,
      lastBatchId: batch.batchId,
      app: { id: APP_INFO.id, name: APP_INFO.name, version: APP_INFO.version },
    }
    await atomicWriteJson(this.stateFile, newState)
    this.batchCache.delete(batch.batchId)
    await rm(batchDir, { recursive: true, force: true }).catch(() => {})
    return {
      ok: true,
      protocol: LINK_PROTOCOL_VERSION,
      batchId: batch.batchId,
      target: this.summary(newState),
    }
  }
}

export async function readStagingState({ stateDir, stagingDir = null }) {
  return new StagingReceiver({ stateDir, stagingDir }).readState()
}
