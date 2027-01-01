import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open as openFile, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { replaceFileWithRetry } from './atomic-file.js'
import { LINK_PROTOCOL_VERSION } from './staging-engine.js'
import { scanWorkspaceFiles } from './workspace-files.js'

export const WORKSPACE_FILES_MANIFEST_SCHEMA = 'dsh-warm-standby/workspace-files-manifest@1'
export const WORKSPACE_FILES_STAGING_SCHEMA = 'dsh-warm-standby/workspace-files-staging@1'
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024
const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024 * 1024
const SYNC_ID_PATTERN = /^[A-Za-z0-9-]{8,80}$/
const DIGEST_PATTERN = /^[a-f0-9]{64}$/

export class WorkspaceFilesSyncError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'WorkspaceFilesSyncError'
    this.code = code
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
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

function stripBom(text) {
  return text.replace(/^\uFEFF/, '')
}

/** Validate a workspace-relative path; full-mirror backups accept .gitignored paths. */
export function safeWorkspaceFileRelativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) {
    throw new WorkspaceFilesSyncError('workspace_file_invalid_path', '工作区文件路径无效。')
  }
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/')) {
    throw new WorkspaceFilesSyncError('workspace_file_invalid_path', '工作区文件路径必须是正斜杠相对路径。')
  }
  const segments = value.split('/')
  if (segments.length > 80) {
    throw new WorkspaceFilesSyncError('workspace_file_invalid_path', '工作区文件路径层级过深。')
  }
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes(':'))) {
    throw new WorkspaceFilesSyncError('workspace_file_invalid_path', '工作区文件路径越过了允许目录。')
  }
  return value
}

/** Build a workspace file manifest with SHA-256 for every selected file. */
export async function buildWorkspaceFileManifest({
  workspaces = [],
  selectedOptionals = [],
  excludedWorkspaceIds = [],
  maxFiles,
  hashCache = null,
} = {}) {
  const plan = await scanWorkspaceFiles({
    workspaces,
    selectedOptionals,
    excludedWorkspaceIds,
    ...(Number.isFinite(maxFiles) ? { maxFiles } : {}),
    collectFiles: true,
  })
  if (!plan.ok) {
    throw new WorkspaceFilesSyncError(
      'workspace_files_scan_incomplete',
      plan.fileLimitExceeded
        ? '工作区文件数量超过盘点上限，拒绝生成同步清单。'
        : '工作区文件盘点存在问题（不可读目录或文件），拒绝生成同步清单。',
    )
  }
  const manifestWorkspaces = []
  const sourceFiles = []
  const digests = new Map()
  let totalBytes = 0
  for (const item of plan.workspaces) {
    if (item.excluded) continue
    const files = []
    for (const file of item.files ?? []) {
      safeWorkspaceFileRelativePath(file.relativePath)
      let digest
      const cacheKey = file.sourcePath
      const cached = hashCache instanceof Map ? hashCache.get(cacheKey) : null
      try {
        if (cached && cached.sizeBytes === file.sizeBytes && cached.mtimeMs === file.mtimeMs) {
          digest = cached.sha256
        } else {
          digest = await sha256File(file.sourcePath)
          const info = await stat(file.sourcePath)
          if (!info.isFile() || info.size !== file.sizeBytes || info.mtimeMs !== file.mtimeMs) {
            throw new WorkspaceFilesSyncError('workspace_file_changed', `工作区文件在盘点期间发生变化：${file.relativePath}`)
          }
          hashCache?.set(cacheKey, { sizeBytes: file.sizeBytes, mtimeMs: file.mtimeMs, sha256: digest })
        }
      } catch (error) {
        if (error instanceof WorkspaceFilesSyncError) throw error
        throw new WorkspaceFilesSyncError(
          'workspace_file_read_failed',
          `工作区文件读取失败：${file.relativePath}（${error.code ?? 'read_error'}）`,
        )
      }
      files.push({ relativePath: file.relativePath, sizeBytes: file.sizeBytes, sha256: digest })
      totalBytes += file.sizeBytes
      if (!digests.has(digest)) {
        digests.set(digest, { sourcePath: file.sourcePath, sizeBytes: file.sizeBytes, relativePath: file.relativePath })
      }
      sourceFiles.push({
        workspaceId: item.workspaceId,
        relativePath: file.relativePath,
        sourcePath: file.sourcePath,
        sizeBytes: file.sizeBytes,
        sha256: digest,
      })
    }
    files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))
    manifestWorkspaces.push({
      workspaceId: item.workspaceId,
      title: item.title,
      files,
    })
  }
  const manifest = {
    schema: WORKSPACE_FILES_MANIFEST_SCHEMA,
    generatedAt: new Date().toISOString(),
    policy: {
      name: plan.policy.name,
    },
    selectedOptionals: [...selectedOptionals],
    workspaces: manifestWorkspaces,
    summary: {
      workspaceCount: manifestWorkspaces.length,
      fileCount: sourceFiles.length,
      totalBytes,
      uniqueObjects: digests.size,
    },
  }
  const serialized = JSON.stringify(manifest)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_MANIFEST_BYTES) {
    throw new WorkspaceFilesSyncError('workspace_files_manifest_too_large', '工作区文件清单超过大小上限，请减少勾选的大目录后重试。')
  }
  return { manifest, sourceFiles, digests, plan }
}

/** Send the selected workspace files to target staging as content-addressed objects. */
export async function syncWorkspaceFilesToTarget({
  workspaces,
  selectedOptionals = [],
  excludedWorkspaceIds = [],
  client,
  relationship = null,
  chunkBytes = null,
  maxFiles,
  onProgress = null,
  automation = null,
  hashCache = null,
} = {}) {
  if (!client) throw new Error('client is required')
  onProgress?.({ phase: 'manifest', message: '盘点并生成工作区文件清单' })
  const { manifest, sourceFiles, digests } = await buildWorkspaceFileManifest({
    workspaces,
    selectedOptionals,
    excludedWorkspaceIds,
    ...(hashCache instanceof Map ? { hashCache } : {}),
    ...(Number.isFinite(maxFiles) ? { maxFiles } : {}),
  })
  const syncId = randomUUID()
  const begin = await client.workspaceFilesBegin({
    syncId,
    manifest,
    relationship,
    ...(typeof automation === 'string' && automation ? { automation } : {}),
  })
  const needed = Array.isArray(begin.neededDigests) ? begin.neededDigests : []
  const neededSet = new Set()
  for (const digest of needed) {
    if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest) || !digests.has(digest)) {
      throw new WorkspaceFilesSyncError('workspace_files_invalid_needed', '目标端请求了清单之外的对象。')
    }
    if (neededSet.has(digest)) continue
    neededSet.add(digest)
  }
  const totalUploadBytes = Number.isFinite(begin.neededBytes)
    ? begin.neededBytes
    : [...neededSet].reduce((sum, digest) => sum + (digests.get(digest)?.sizeBytes ?? 0), 0)
  onProgress?.({
    phase: 'upload',
    message: `上传工作区文件对象（${neededSet.size} 个）`,
    completed: 0,
    total: totalUploadBytes,
    unit: 'bytes',
  })
  const chunkSize = Number.isInteger(chunkBytes) && chunkBytes > 0 ? chunkBytes : client.chunkBytes
  let uploadedBytes = 0
  let chunks = 0
  for (const digest of neededSet) {
    const source = digests.get(digest)
    let handle
    try {
      handle = await openFile(source.sourcePath, 'r')
    } catch (error) {
      throw new WorkspaceFilesSyncError(
        'workspace_file_read_failed',
        `工作区文件读取失败：${source.relativePath}（${error.code ?? 'read_error'}）`,
      )
    }
    const hash = createHash('sha256')
    try {
      let offset = 0
      while (offset < source.sizeBytes) {
        const wanted = Math.min(chunkSize, source.sizeBytes - offset)
        const buffer = Buffer.allocUnsafe(wanted)
        let bytesRead
        try {
          ;({ bytesRead } = await handle.read(buffer, 0, wanted, offset))
        } catch (error) {
          throw new WorkspaceFilesSyncError(
            'workspace_file_read_failed',
            `工作区文件读取失败：${source.relativePath}（${error.code ?? 'read_error'}）`,
          )
        }
        if (bytesRead <= 0) {
          throw new WorkspaceFilesSyncError('workspace_file_short_read', '工作区文件在同步期间提前结束。')
        }
        const data = bytesRead === wanted ? buffer : buffer.subarray(0, bytesRead)
        hash.update(data)
        const result = await client.sendWorkspaceObjectChunk({ syncId, digest, offset, data })
        if (result.received !== data.length) {
          throw new WorkspaceFilesSyncError('workspace_files_upload_ack_mismatch', '目标端确认的工作区分块字节数不一致。')
        }
        offset += bytesRead
        uploadedBytes += bytesRead
        chunks += 1
        onProgress?.({
          phase: 'upload',
          message: '上传工作区文件分块',
          completed: uploadedBytes,
          total: totalUploadBytes,
          unit: 'bytes',
        })
      }
      if (hash.digest('hex') !== digest) {
        throw new WorkspaceFilesSyncError(
          'workspace_file_changed',
          `工作区文件内容在同步期间发生变化，请重试：${source.relativePath}`,
        )
      }
    } finally {
      await handle.close()
    }
  }
  onProgress?.({ phase: 'finish', message: '校验并提交工作区文件暂存' })
  const finished = await client.workspaceFilesFinish(syncId)
  return {
    synced: true,
    syncId,
    files: manifest.summary.fileCount,
    totalBytes: manifest.summary.totalBytes,
    uploadedObjects: neededSet.size,
    uploadedBytes,
    chunks,
    reusedObjects: manifest.summary.uniqueObjects - neededSet.size,
    staged: finished.staged ?? null,
  }
}

function manifestValidationError(message) {
  return new WorkspaceFilesSyncError('workspace_files_manifest_invalid', message)
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || manifest.schema !== WORKSPACE_FILES_MANIFEST_SCHEMA) {
    throw manifestValidationError('工作区文件清单结构无效。')
  }
  if (!Array.isArray(manifest.workspaces)) throw manifestValidationError('工作区文件清单缺少工作区列表。')
  const workspaceIds = new Set()
  let fileCount = 0
  let totalBytes = 0
  const digests = new Map()
  for (const workspace of manifest.workspaces) {
    if (!workspace || typeof workspace.workspaceId !== 'string' || !workspace.workspaceId
      || workspaceIds.has(workspace.workspaceId) || !Array.isArray(workspace.files)) {
      throw manifestValidationError('工作区文件清单包含无效或重复的工作区。')
    }
    workspaceIds.add(workspace.workspaceId)
    const paths = new Set()
    for (const file of workspace.files) {
      if (!file || typeof file !== 'object') throw manifestValidationError('工作区文件清单包含无效文件项。')
      const relativePath = safeWorkspaceFileRelativePath(file.relativePath)
      if (paths.has(relativePath)) throw manifestValidationError('工作区文件清单包含重复文件路径。')
      paths.add(relativePath)
      if (!Number.isInteger(file.sizeBytes) || file.sizeBytes < 0 || file.sizeBytes > MAX_SINGLE_FILE_BYTES) {
        throw manifestValidationError('工作区文件清单包含无效文件大小。')
      }
      if (typeof file.sha256 !== 'string' || !DIGEST_PATTERN.test(file.sha256)) {
        throw manifestValidationError('工作区文件清单包含无效文件哈希。')
      }
      if (!digests.has(file.sha256)) digests.set(file.sha256, file.sizeBytes)
      else if (digests.get(file.sha256) !== file.sizeBytes) {
        throw manifestValidationError('工作区文件清单中相同哈希对应了不同大小。')
      }
      fileCount += 1
      totalBytes += file.sizeBytes
    }
  }
  if (fileCount > 200000) throw manifestValidationError('工作区文件清单条目超过安全上限。')
  return { digests, fileCount, totalBytes }
}

function workspaceFilesPaths(stateDir, rootDir = null) {
  const root = rootDir ? path.resolve(rootDir) : path.join(path.resolve(stateDir), 'workspace-files-staging')
  return {
    root,
    uploads: path.join(root, 'uploads'),
    objects: path.join(root, 'objects'),
    stateFile: path.join(path.resolve(stateDir), 'workspace-files-staging-state.json'),
  }
}

export async function readWorkspaceFilesStagingState(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return null
  let text
  try {
    text = await readFile(workspaceFilesPaths(stateDir).stateFile, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(stripBom(text))
  } catch {
    return null
  }
  if (!parsed || parsed.schema !== WORKSPACE_FILES_STAGING_SCHEMA) return null
  return parsed
}

/** Stable manifest fingerprint independent of generation timestamps. */
export function workspaceManifestFingerprint(manifest) {
  const canonical = {
    schema: manifest?.schema ?? null,
    policy: manifest?.policy ?? null,
    selectedOptionals: Array.isArray(manifest?.selectedOptionals) ? manifest.selectedOptionals : [],
    workspaces: (Array.isArray(manifest?.workspaces) ? manifest.workspaces : []).map(workspace => ({
      workspaceId: workspace?.workspaceId ?? null,
      title: workspace?.title ?? null,
      files: (Array.isArray(workspace?.files) ? workspace.files : []).map(file => ({
        relativePath: file?.relativePath ?? null,
        sizeBytes: file?.sizeBytes ?? null,
        sha256: file?.sha256 ?? null,
      })),
    })),
  }
  return sha256(Buffer.from(JSON.stringify(canonical), 'utf8'))
}

function selectionPath(stateDir) {
  return path.join(path.resolve(stateDir), 'workspace-files-selection.json')
}

function normalizeSelection(selection) {
  if (!selection || typeof selection !== 'object') return { selectedOptionals: [], excludedWorkspaceIds: [] }
  const selectedOptionals = Array.isArray(selection.selectedOptionals)
    ? selection.selectedOptionals.filter(item => typeof item === 'string')
    : []
  const excludedWorkspaceIds = Array.isArray(selection.excludedWorkspaceIds)
    ? selection.excludedWorkspaceIds.filter(item => typeof item === 'string')
    : []
  return { selectedOptionals, excludedWorkspaceIds }
}

export async function readWorkspaceFilesSelection(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return null
  let text
  try {
    text = await readFile(selectionPath(stateDir), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    return normalizeSelection(JSON.parse(stripBom(text)))
  } catch {
    return null
  }
}

export async function writeWorkspaceFilesSelection(stateDir, selection) {
  if (typeof stateDir !== 'string' || !stateDir) return
  const record = {
    schema: 'dsh-warm-standby/workspace-files-selection@1',
    updatedAt: new Date().toISOString(),
    ...normalizeSelection(selection),
  }
  await mkdir(path.dirname(selectionPath(stateDir)), { recursive: true })
  await writeFile(selectionPath(stateDir), JSON.stringify(record, null, 2), 'utf8')
}

/** Receiver-side content-addressed workspace file staging with hash verification. */
export class WorkspaceFilesStagingStore {
  constructor({ stateDir, rootDir = null, roleSwitchReusable = false }) {
    if (!stateDir) throw new Error('stateDir is required')
    this.stateDir = path.resolve(stateDir)
    this.paths = workspaceFilesPaths(stateDir, rootDir)
    this.roleSwitchReusable = roleSwitchReusable === true
    this._activePlan = null
  }

  async readState() {
    return readWorkspaceFilesStagingState(this.stateDir)
  }

  uploadDir(syncId) {
    if (!SYNC_ID_PATTERN.test(syncId ?? '')) {
      throw new WorkspaceFilesSyncError('workspace_files_invalid_sync_id', '工作区文件同步会话 ID 无效。')
    }
    return path.join(this.paths.uploads, syncId)
  }

  objectPath(digest) {
    return path.join(this.paths.objects, digest.slice(0, 2), digest)
  }

  async begin({ syncId, manifest, relationship = null }) {
    const validated = validateManifest(manifest)
    const dir = this.uploadDir(syncId)
    try {
      await stat(dir)
      throw new WorkspaceFilesSyncError('workspace_files_upload_exists', '该工作区文件同步会话已存在。')
    } catch (error) {
      if (error instanceof WorkspaceFilesSyncError) throw error
      if (error.code !== 'ENOENT') throw error
    }
    const uploadsRoot = this.paths.uploads
    let otherUploads = []
    try {
      otherUploads = (await readdir(uploadsRoot, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && entry.name !== syncId)
        .map(entry => entry.name)
    } catch {}
    const neededDigests = []
    const neededSizes = {}
    const reusable = new Map()
    const reusedDigests = []
    let neededBytes = 0
    for (const [digest, sizeBytes] of validated.digests) {
      const existing = await stat(this.objectPath(digest)).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (existing && existing.size === sizeBytes) continue
      let found = null
      for (const name of otherUploads) {
        const candidate = path.join(uploadsRoot, name, 'objects', digest)
        const info = await stat(candidate).catch(() => null)
        if (info?.isFile() && info.size === sizeBytes) {
          found = candidate
          break
        }
      }
      if (found) reusable.set(digest, found)
      else {
        neededDigests.push(digest)
        neededSizes[digest] = sizeBytes
        neededBytes += sizeBytes
      }
    }
    await mkdir(path.join(dir, 'objects'), { recursive: true })
    for (const [digest, source] of reusable) {
      const target = path.join(dir, 'objects', digest)
      try {
        await rename(source, target)
        reusedDigests.push(digest)
      } catch {
        neededDigests.push(digest)
        neededSizes[digest] = validated.digests.get(digest)
        neededBytes += validated.digests.get(digest)
      }
    }
    const plan = {
      protocol: LINK_PROTOCOL_VERSION,
      syncId,
      manifest,
      neededDigests,
      neededSizes,
      reusedDigests,
      relationship,
      startedAt: new Date().toISOString(),
    }
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8')
    this._activePlan = { syncId, plan }
    return {
      ok: true,
      syncId,
      neededDigests,
      neededBytes,
      fileCount: validated.fileCount,
      totalBytes: validated.totalBytes,
    }
  }

  async loadPlan(syncId) {
    if (this._activePlan?.syncId === syncId) return this._activePlan.plan
    const planFile = path.join(this.uploadDir(syncId), 'plan.json')
    let plan
    try {
      plan = JSON.parse(stripBom(await readFile(planFile, 'utf8')))
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new WorkspaceFilesSyncError('workspace_files_upload_missing', '工作区文件同步会话不存在或已结束。')
      }
      throw error
    }
    this._activePlan = { syncId, plan }
    return plan
  }

  async writeChunkPacket(plaintext) {
    if (!Buffer.isBuffer(plaintext) || plaintext.length < 4) {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_invalid', '工作区文件分块数据无效。')
    }
    const headerLength = plaintext.readUInt32BE(0)
    if (headerLength <= 0 || headerLength > 16 * 1024 || 4 + headerLength > plaintext.length) {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_invalid', '工作区文件分块头无效。')
    }
    let header
    try {
      header = JSON.parse(plaintext.subarray(4, 4 + headerLength).toString('utf8'))
    } catch {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_invalid', '工作区文件分块头不是有效 JSON。')
    }
    return this.writeChunk({
      syncId: header.syncId,
      digest: header.digest,
      offset: header.offset,
      data: plaintext.subarray(4 + headerLength),
    })
  }

  async writeChunk({ syncId, digest, offset, data }) {
    const plan = await this.loadPlan(syncId)
    if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_invalid', '工作区文件对象哈希无效。')
    }
    if (!Array.isArray(plan.neededDigests) || !plan.neededDigests.includes(digest)) {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_invalid', '工作区文件对象不属于该同步会话。')
    }
    const expectedSize = plan.neededSizes?.[digest]
    if (!Number.isInteger(expectedSize)) {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_invalid', '工作区文件对象大小不在同步会话中。')
    }
    if (!Number.isInteger(offset) || offset < 0 || !Buffer.isBuffer(data)) {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_invalid', '工作区文件分块偏移或数据无效。')
    }
    const destination = path.join(this.uploadDir(syncId), 'objects', digest)
    const info = await stat(destination).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    const currentSize = info ? info.size : 0
    if (offset !== currentSize) {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_offset_mismatch', '工作区文件分块偏移与已接收字节数不一致。')
    }
    if (offset + data.length > expectedSize) {
      throw new WorkspaceFilesSyncError('workspace_files_chunk_too_large', '工作区文件分块超过清单声明的文件大小。')
    }
    const handle = await openFile(destination, 'a')
    try {
      await handle.write(data)
    } finally {
      await handle.close()
    }
    return { ok: true, received: data.length }
  }

  async finish({ syncId }) {
    const plan = await this.loadPlan(syncId)
    const validated = validateManifest(plan.manifest)
    const uploadDir = this.uploadDir(syncId)
    for (const digest of [...(plan.neededDigests ?? []), ...(plan.reusedDigests ?? [])]) {
      const file = path.join(uploadDir, 'objects', digest)
      let info = await stat(file).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      const expectedSize = validated.digests.get(digest)
      if (!info && expectedSize === 0) {
        await mkdir(path.dirname(file), { recursive: true })
        await writeFile(file, Buffer.alloc(0))
        info = await stat(file)
      }
      if (!info || info.size !== expectedSize) {
        throw new WorkspaceFilesSyncError('workspace_files_object_size_mismatch', '工作区文件对象大小与清单不一致。')
      }
      if (await sha256File(file) !== digest) {
        throw new WorkspaceFilesSyncError('workspace_files_object_hash_mismatch', '工作区文件对象哈希与清单不一致。')
      }
      const destination = this.objectPath(digest)
      await mkdir(path.dirname(destination), { recursive: true })
      await rm(destination, { force: true })
      await rename(file, destination)
    }
    const objectBytes = [...validated.digests.entries()]
      .reduce((sum, [, size]) => sum + size, 0)
    const previousState = await readWorkspaceFilesStagingState(this.stateDir).catch(() => null)
    const state = {
      schema: WORKSPACE_FILES_STAGING_SCHEMA,
      updatedAt: new Date().toISOString(),
      relationship: plan.relationship ?? null,
      roleSwitchReusable: this.roleSwitchReusable || previousState?.roleSwitchReusable === true,
      manifest: plan.manifest,
      summary: {
        workspaceCount: plan.manifest.workspaces.length,
        fileCount: validated.fileCount,
        totalBytes: validated.totalBytes,
        uniqueObjects: validated.digests.size,
        objectBytes,
      },
      note: '工作区文件仅暂存在接收端状态目录的内容寻址对象库；未写入目标活动工作区或活动 DSH。',
    }
    const temporary = `${this.paths.stateFile}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(state, null, 2), 'utf8')
    await replaceFileWithRetry(temporary, this.paths.stateFile)
    await rm(uploadDir, { recursive: true, force: true }).catch(() => {})
    if (this._activePlan?.syncId === syncId) this._activePlan = null
    try {
      for (const entry of await readdir(this.paths.uploads, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          await rm(path.join(this.paths.uploads, entry.name), { recursive: true, force: true }).catch(() => {})
        }
      }
    } catch {}
    await this.pruneObjects(new Set(validated.digests.keys()))
    return {
      ok: true,
      staged: {
        schema: state.schema,
        updatedAt: state.updatedAt,
        summary: state.summary,
      },
    }
  }

  async pruneObjects(keepDigests) {
    let prefixes
    try {
      prefixes = await readdir(this.paths.objects, { withFileTypes: true })
    } catch {
      return
    }
    for (const prefix of prefixes) {
      if (!prefix.isDirectory()) continue
      const dir = path.join(this.paths.objects, prefix.name)
      for (const file of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!file.isFile() || !DIGEST_PATTERN.test(file.name)) continue
        if (keepDigests.has(file.name)) continue
        await rm(path.join(dir, file.name), { force: true }).catch(() => {})
      }
    }
  }
}
