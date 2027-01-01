import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open as openFile, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { replaceFileWithRetry } from './atomic-file.js'
import { LINK_PROTOCOL_VERSION } from './staging-engine.js'

export const PROFILE_SYNC_INVENTORY_SCHEMA = 'dsh-warm-standby/profile-sync-inventory@1'
export const PROFILE_STAGING_SCHEMA = 'dsh-warm-standby/profile-staging@1'
export const PROFILE_SYNC_SIGNATURE_SCHEMA = 'dsh-warm-standby/profile-sync-signature@1'
const PROFILE_SYNC_SIGNATURE_FILE = 'profile-sync-signature.json'
export const PROFILE_SYNC_EXCLUDED_PLUGINS = Object.freeze(['dsh-lan-migration'])
export const PROFILE_SYNC_EXCLUDED_CATEGORIES = Object.freeze([
  'credentials-and-login-state',
  'browser-cookies-and-local-storage',
  'im-bot-credentials',
  'cordis-config-files',
  'plugin-manager-state',
  'profile-backups',
  'local-link-dependencies',
  'node_modules-bin-shims',
  'symbolic-links-and-junctions',
])

const MAX_PROFILE_FILES = 20000
const MAX_PROFILE_BYTES = 512 * 1024 * 1024
const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024
const SYNC_ID_PATTERN = /^[A-Za-z0-9-]{8,80}$/
const SKIP_NODE_MODULES_FILES = new Set(['.modules.yaml', '.pnpm-workspace-state-v1.json'])
const SKIP_NODE_MODULES_DIRS = new Set(['.bin'])

export class ProfileSyncError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ProfileSyncError'
    this.code = code
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function stripBom(text) {
  return text.replace(/^\uFEFF/, '')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pluginName(item) {
  return typeof item === 'string' ? item : item?.name ?? null
}

/** Validate a profile-relative path accepted for profile staging. */
export function safeProfileRelativePath(value, excludedPlugins = PROFILE_SYNC_EXCLUDED_PLUGINS) {
  if (typeof value !== 'string' || !value || value.length > 1024) {
    throw new ProfileSyncError('profile_staging_invalid_path', 'Profile 暂存路径无效。')
  }
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/')) {
    throw new ProfileSyncError('profile_staging_invalid_path', 'Profile 暂存路径必须是正斜杠相对路径。')
  }
  const segments = value.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.includes(':'))) {
    throw new ProfileSyncError('profile_staging_invalid_path', 'Profile 暂存路径越过了允许目录。')
  }
  if (value === 'package.json') return value
  if (segments[0] !== 'node_modules' || segments.length < 2) {
    throw new ProfileSyncError('profile_staging_invalid_path', 'Profile 暂存只接受 package.json 与 node_modules 下的普通文件。')
  }
  if (SKIP_NODE_MODULES_DIRS.has(segments[1]) || SKIP_NODE_MODULES_FILES.has(segments[1])) {
    throw new ProfileSyncError('profile_staging_invalid_path', 'Profile 暂存路径属于排除的本地元数据或脚本目录。')
  }
  for (const excluded of excludedPlugins) {
    if (segments.includes(excluded)) {
      throw new ProfileSyncError('profile_staging_excluded_plugin', 'Profile 暂存包含被排除的旧迁移插件。')
    }
  }
  return value
}

async function readInstalledVersion(profileDir, name) {
  try {
    const file = path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
    const parsed = JSON.parse(stripBom(await readFile(file, 'utf8')))
    return typeof parsed?.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

async function walkNodeModules({ profileDir, excludedPlugins, files, excluded }) {
  const root = path.join(profileDir, 'node_modules')
  const stack = ['']
  while (stack.length > 0) {
    const relativeDir = stack.pop()
    const absoluteDir = relativeDir ? path.join(root, ...relativeDir.split('/')) : root
    const entries = await readdir(absoluteDir, { withFileTypes: true })
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
      const absolute = path.join(absoluteDir, entry.name)
      if (entry.isSymbolicLink()) {
        excluded.add(`symlink:node_modules/${relative}`)
        continue
      }
      if (entry.isDirectory()) {
        if (!relativeDir && (SKIP_NODE_MODULES_DIRS.has(entry.name) || excludedPlugins.includes(entry.name))) {
          excluded.add(`excluded-dir:node_modules/${entry.name}`)
          continue
        }
        stack.push(relative)
        continue
      }
      if (!entry.isFile()) continue
      if (!relativeDir && SKIP_NODE_MODULES_FILES.has(entry.name)) {
        excluded.add(`excluded-file:node_modules/${entry.name}`)
        continue
      }
      if (files.length >= MAX_PROFILE_FILES) {
        throw new ProfileSyncError('profile_sync_too_many_files', `Profile node_modules 超过 ${MAX_PROFILE_FILES} 个文件的安全上限。`)
      }
      const info = await lstat(absolute)
      if (info.size > MAX_SINGLE_FILE_BYTES) {
        throw new ProfileSyncError('profile_sync_file_too_large', `Profile 文件超过单文件安全上限：node_modules/${relative}`)
      }
      files.push({
        relativePath: `node_modules/${relative}`,
        sizeBytes: info.size,
        sha256: await sha256File(absolute),
        sourcePath: absolute,
      })
    }
  }
}

async function walkNodeModulesMetadata({ profileDir, excludedPlugins, entries }) {
  const root = path.join(profileDir, 'node_modules')
  const stack = ['']
  while (stack.length > 0) {
    const relativeDir = stack.pop()
    const absoluteDir = relativeDir ? path.join(root, ...relativeDir.split('/')) : root
    const children = await readdir(absoluteDir, { withFileTypes: true })
    for (const entry of children) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
      const absolute = path.join(absoluteDir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!relativeDir && (SKIP_NODE_MODULES_DIRS.has(entry.name) || excludedPlugins.includes(entry.name))) continue
        stack.push(relative)
        continue
      }
      if (!entry.isFile()) continue
      if (!relativeDir && SKIP_NODE_MODULES_FILES.has(entry.name)) continue
      if (entries.length >= MAX_PROFILE_FILES) {
        throw new ProfileSyncError('profile_sync_too_many_files', `Profile node_modules 超过 ${MAX_PROFILE_FILES} 个文件的安全上限。`)
      }
      const info = await lstat(absolute)
      if (info.size > MAX_SINGLE_FILE_BYTES) {
        throw new ProfileSyncError('profile_sync_file_too_large', `Profile 文件超过单文件安全上限：node_modules/${relative}`)
      }
      entries.push({ relativePath: `node_modules/${relative}`, sizeBytes: info.size, mtimeMs: info.mtimeMs })
    }
  }
}

/**
 * Cheap source-side change detector for the Profile projection. File content
 * hashes and the upload are skipped only when every included node_modules
 * entry keeps the same path, size and mtime and package.json content matches.
 */
export async function computeProfileSourceSignature({
  profileDir,
  excludedPlugins = PROFILE_SYNC_EXCLUDED_PLUGINS,
} = {}) {
  if (typeof profileDir !== 'string' || !profileDir) {
    throw new ProfileSyncError('profile_dir_missing', '源端 Profile 目录不可用。')
  }
  const packageText = await readFile(path.join(profileDir, 'package.json'), 'utf8')
  const pkg = JSON.parse(stripBom(packageText))
  if (!isPlainObject(pkg)) throw new ProfileSyncError('profile_package_invalid', '源端 Profile package.json 结构无效。')
  const excludedSet = new Set(excludedPlugins)
  const bundles = (Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [])
    .filter(name => typeof name === 'string' && name && !excludedSet.has(name))
  const entries = []
  await walkNodeModulesMetadata({ profileDir, excludedPlugins, entries })
  entries.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))
  const hash = createHash('sha256')
  hash.update(`package.json\0${sha256(Buffer.from(packageText, 'utf8'))}\n`)
  for (const entry of entries) {
    hash.update(`${entry.relativePath}\0${entry.sizeBytes}\0${entry.mtimeMs}\n`)
  }
  return {
    signature: hash.digest('hex'),
    profileFolder: path.basename(path.resolve(profileDir)),
    files: entries.length + 1,
    bytes: entries.reduce((sum, entry) => sum + entry.sizeBytes, 0) + Buffer.byteLength(packageText),
    bundles: bundles.length,
  }
}

export async function readProfileSyncSignature(stateDir) {
  try {
    const parsed = JSON.parse((await readFile(path.join(path.resolve(stateDir), PROFILE_SYNC_SIGNATURE_FILE), 'utf8')).replace(/^\uFEFF/, ''))
    return parsed && parsed.schema === PROFILE_SYNC_SIGNATURE_SCHEMA ? parsed : null
  } catch {
    return null
  }
}

export async function writeProfileSyncSignature(stateDir, record) {
  const file = path.join(path.resolve(stateDir), PROFILE_SYNC_SIGNATURE_FILE)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify({ schema: PROFILE_SYNC_SIGNATURE_SCHEMA, ...record }, null, 2), 'utf8')
  await replaceFileWithRetry(temporary, file)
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

/**
 * Build the safe source profile projection: package.json with denied plugins
 * removed, plus installed node_modules files. Configuration files, credentials,
 * plugin-manager state, backups and symbolic links are never included.
 */
export async function buildProfileSyncInventory({
  profileDir,
  excludedPlugins = PROFILE_SYNC_EXCLUDED_PLUGINS,
} = {}) {
  if (typeof profileDir !== 'string' || !profileDir) {
    throw new ProfileSyncError('profile_dir_missing', '源端 Profile 目录不可用。')
  }
  const packageFile = path.join(profileDir, 'package.json')
  let packageText
  try {
    packageText = await readFile(packageFile, 'utf8')
  } catch (error) {
    throw new ProfileSyncError('profile_package_missing', `源端 Profile 声明读取失败：${error.message}`, { cause: error })
  }
  let pkg
  try {
    pkg = JSON.parse(stripBom(packageText))
  } catch (error) {
    throw new ProfileSyncError('profile_package_invalid', '源端 Profile package.json 不是有效 JSON。', { cause: error })
  }
  if (!isPlainObject(pkg)) {
    throw new ProfileSyncError('profile_package_invalid', '源端 Profile package.json 结构无效。')
  }
  const excludedSet = new Set(excludedPlugins)
  const originalBundles = Array.isArray(pkg?.dsh?.profile?.bundles)
    ? pkg.dsh.profile.bundles.filter(name => typeof name === 'string' && name)
    : []
  const bundles = originalBundles.filter(name => !excludedSet.has(name))
  const excludedBundles = [...new Set(originalBundles.filter(name => excludedSet.has(name)))]
  const dependencies = {}
  for (const [name, spec] of Object.entries(isPlainObject(pkg.dependencies) ? pkg.dependencies : {})) {
    if (excludedSet.has(name)) {
      if (!excludedBundles.includes(name)) excludedBundles.push(name)
      continue
    }
    if (typeof spec !== 'string') {
      throw new ProfileSyncError('profile_package_invalid', `源端 Profile 依赖 ${name} 的版本说明无效。`)
    }
    if (/^(link|file):/i.test(spec)) {
      throw new ProfileSyncError(
        'profile_local_dependency_unsupported',
        `源端 Profile 依赖 ${name} 使用本地 link/file 路径，不能安全同步到目标端；请改为可分发版本或排除该插件。`,
      )
    }
    dependencies[name] = spec
  }
  if (excludedBundles.length === 0 && excludedPlugins.length > 0) {
    // No-op: the denylist only materializes when the source actually uses it.
  }
  const projected = {
    ...pkg,
    dsh: {
      ...(isPlainObject(pkg.dsh) ? pkg.dsh : {}),
      profile: {
        ...(isPlainObject(pkg?.dsh?.profile) ? pkg.dsh.profile : {}),
        bundles,
      },
    },
    dependencies,
  }
  const projectedBuffer = Buffer.from(`${JSON.stringify(projected, null, 2)}\n`, 'utf8')
  const files = [{
    relativePath: 'package.json',
    sizeBytes: projectedBuffer.length,
    sha256: sha256(projectedBuffer),
    content: projectedBuffer,
  }]
  const excluded = new Set()
  await walkNodeModules({ profileDir, excludedPlugins, files, excluded })
  const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0)
  if (totalBytes > MAX_PROFILE_BYTES) {
    throw new ProfileSyncError('profile_sync_too_large', `Profile 同步内容超过 ${MAX_PROFILE_BYTES} 字节的安全上限。`)
  }
  const extraDependencyNames = Object.keys(dependencies).filter(name => !new Set(bundles).has(name))
  const bundlesWithVersions = []
  for (const name of bundles) {
    bundlesWithVersions.push({ name, installedVersion: await readInstalledVersion(profileDir, name) })
  }
  const extrasWithVersions = []
  for (const name of extraDependencyNames) {
    extrasWithVersions.push({ name, installedVersion: await readInstalledVersion(profileDir, name) })
  }
  const inventory = {
    schema: PROFILE_SYNC_INVENTORY_SCHEMA,
    generatedAt: new Date().toISOString(),
    profileName: typeof pkg.name === 'string' ? pkg.name : null,
    profileFolder: path.basename(path.resolve(profileDir)),
    files: files.map(({ relativePath, sizeBytes, sha256: digest }) => ({
      relativePath,
      sizeBytes,
      sha256: digest,
    })),
    bundles: bundlesWithVersions,
    extraDependencies: extrasWithVersions,
    excludedBundles,
    excludedCategories: [...PROFILE_SYNC_EXCLUDED_CATEGORIES],
    excludedPaths: [...excluded].sort().slice(0, 200),
    configIncluded: false,
    summary: {
      fileCount: files.length,
      totalBytes,
      bundleCount: bundlesWithVersions.length,
      extraDependencyCount: extrasWithVersions.length,
    },
  }
  return { inventory, entries: files }
}

/** Compare the source profile summary against the staged profile summary. */
export function compareStagedProfile(sourceProfile, stagedProfile, { excludedPlugins = PROFILE_SYNC_EXCLUDED_PLUGINS } = {}) {
  const excluded = new Set(excludedPlugins)
  const sourceBundles = (Array.isArray(sourceProfile?.bundles) ? sourceProfile.bundles : [])
    .filter(item => !excluded.has(pluginName(item)))
  const sourceExtras = (Array.isArray(sourceProfile?.extraDependencies) ? sourceProfile.extraDependencies : [])
    .filter(item => !excluded.has(pluginName(item)))
  const sourceBundleNames = new Set(sourceBundles.map(pluginName).filter(Boolean))
  const sourceExtraNames = new Set(sourceExtras.map(pluginName).filter(Boolean))
  const stagedBundles = Array.isArray(stagedProfile?.bundles) ? stagedProfile.bundles : []
  const stagedExtras = Array.isArray(stagedProfile?.extraDependencies) ? stagedProfile.extraDependencies : []
  const stagedBundleNames = new Set(stagedBundles.map(pluginName).filter(Boolean))
  const stagedExtraNames = new Set(stagedExtras.map(pluginName).filter(Boolean))
  const stagedVersions = new Map()
  for (const item of [...stagedBundles, ...stagedExtras]) {
    if (item && typeof item.name === 'string' && typeof item.installedVersion === 'string') {
      stagedVersions.set(item.name, item.installedVersion)
    }
  }
  const missingBundles = [...sourceBundleNames].filter(name => !stagedBundleNames.has(name)).sort()
  const extraBundles = [...stagedBundleNames].filter(name => !sourceBundleNames.has(name)).sort()
  const missingDependencies = [...sourceExtraNames].filter(name => !stagedExtraNames.has(name)).sort()
  const extraDependencies = [...stagedExtraNames].filter(name => !sourceExtraNames.has(name)).sort()
  const versionMismatches = []
  for (const item of sourceBundles) {
    const name = pluginName(item)
    const sourceVersion = item?.installedVersion
    const stagedVersion = stagedVersions.get(name)
    if (sourceVersion && stagedVersion && sourceVersion !== stagedVersion) {
      versionMismatches.push({ name, sourceVersion, stagedVersion })
    }
  }
  return {
    ok: missingBundles.length === 0 && extraBundles.length === 0
      && missingDependencies.length === 0 && extraDependencies.length === 0
      && versionMismatches.length === 0,
    sourceBundleCount: sourceBundleNames.size,
    stagedBundleCount: stagedBundleNames.size,
    sourceExtraDependencyCount: sourceExtraNames.size,
    stagedDependencyCount: stagedExtraNames.size,
    missingBundles,
    extraBundles,
    missingDependencies,
    extraDependencies,
    versionMismatches,
    excludedPlugins: [...excluded],
  }
}

/** Send the safe profile projection to the target receiver's profile staging. */
export async function syncProfileToTarget({ profileDir, client, relationship = null, onProgress = null }) {
  if (!client) throw new Error('client is required')
  onProgress?.({ phase: 'inventory', message: '盘点 Profile 插件文件' })
  const { inventory, entries } = await buildProfileSyncInventory({ profileDir })
  const syncId = randomUUID()
  await client.profileBegin({
    syncId,
    inventory,
    relationship,
  })
  let bytes = 0
  let chunks = 0
  const totalBytes = Number.isFinite(inventory?.summary?.totalBytes)
    ? inventory.summary.totalBytes
    : entries.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0)
  onProgress?.({ phase: 'upload', message: `上传 Profile 文件（${entries.length} 个）`, completed: 0, total: totalBytes, unit: 'bytes' })
  for (const entry of entries) {
    const data = entry.content ?? await readFile(entry.sourcePath)
    if (data.length !== entry.sizeBytes || sha256(data) !== entry.sha256) {
      throw new ProfileSyncError('profile_source_changed', `源端 Profile 文件在同步期间发生变化：${entry.relativePath}`)
    }
    let offset = 0
    while (offset < data.length) {
      const end = Math.min(offset + client.chunkBytes, data.length)
      const part = data.subarray(offset, end)
      const result = await client.sendProfileChunk({
        syncId,
        relativePath: entry.relativePath,
        offset,
        data: part,
      })
      if (result.received !== part.length) {
        throw new ProfileSyncError('profile_upload_ack_mismatch', '目标端确认的 Profile 分块字节数不一致。')
      }
      offset = end
      bytes += part.length
      chunks += 1
      onProgress?.({ phase: 'upload', message: '上传 Profile 文件分块', completed: bytes, total: totalBytes, unit: 'bytes' })
    }
  }
  onProgress?.({ phase: 'finish', message: '校验并提交暂存 Profile' })
  const finished = await client.profileFinish(syncId)
  return {
    synced: true,
    syncId,
    files: entries.length,
    bytes,
    chunks,
    staged: finished.staged ?? null,
  }
}

function profileStagingPaths(stateDir, stagingRoot = null) {
  const root = stagingRoot ? path.resolve(stagingRoot) : path.join(path.resolve(stateDir), 'profile-staging')
  return {
    root,
    uploads: path.join(root, 'uploads'),
    bundles: path.join(root, 'bundles'),
    stateFile: path.join(path.resolve(stateDir), 'profile-staging-state.json'),
  }
}

export async function readProfileStagingState(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return null
  let text
  try {
    text = await readFile(profileStagingPaths(stateDir).stateFile, 'utf8')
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
  if (!parsed || parsed.schema !== PROFILE_STAGING_SCHEMA || typeof parsed.bundleId !== 'string') return null
  return parsed
}

function validateInventory(inventory) {
  if (!isPlainObject(inventory) || inventory.schema !== PROFILE_SYNC_INVENTORY_SCHEMA) {
    throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单结构无效。')
  }
  if (!Array.isArray(inventory.files) || inventory.files.length === 0) {
    throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单缺少文件列表。')
  }
  if (inventory.files.length > MAX_PROFILE_FILES) {
    throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单文件数超过安全上限。')
  }
  const seen = new Set()
  let total = 0
  for (const item of inventory.files) {
    if (!isPlainObject(item)) throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单包含无效文件项。')
    const relativePath = safeProfileRelativePath(item.relativePath)
    if (seen.has(relativePath)) throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单包含重复文件。')
    seen.add(relativePath)
    if (!Number.isInteger(item.sizeBytes) || item.sizeBytes < 0 || item.sizeBytes > MAX_SINGLE_FILE_BYTES) {
      throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单包含无效文件大小。')
    }
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单包含无效文件哈希。')
    }
    total += item.sizeBytes
  }
  if (total > MAX_PROFILE_BYTES) {
    throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单总大小超过安全上限。')
  }
  if (!Array.isArray(inventory.bundles) || !Array.isArray(inventory.extraDependencies)) {
    throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单缺少插件摘要。')
  }
  for (const item of [...inventory.bundles, ...inventory.extraDependencies]) {
    if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name
      || (item.installedVersion !== null && typeof item.installedVersion !== 'string')) {
      throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单包含无效插件摘要。')
    }
  }
  if (!seen.has('package.json')) throw new ProfileSyncError('profile_inventory_invalid', 'Profile 同步清单缺少 package.json。')
}

/** Receiver-side transactional staging of the safe profile projection. */
export class ProfileStagingStore {
  constructor({ stateDir, stagingRoot = null, roleSwitchReusable = false }) {
    if (!stateDir) throw new Error('stateDir is required')
    this.stateDir = path.resolve(stateDir)
    this.paths = profileStagingPaths(stateDir, stagingRoot)
    this.roleSwitchReusable = roleSwitchReusable === true
  }

  async readState() {
    return readProfileStagingState(this.stateDir)
  }

  uploadDir(syncId) {
    if (!SYNC_ID_PATTERN.test(syncId ?? '')) {
      throw new ProfileSyncError('profile_invalid_sync_id', 'Profile 同步会话 ID 无效。')
    }
    return path.join(this.paths.uploads, syncId)
  }

  async begin({ syncId, inventory, relationship = null }) {
    validateInventory(inventory)
    const excluded = new Set(PROFILE_SYNC_EXCLUDED_PLUGINS)
    for (const item of [...(inventory.bundles ?? []), ...(inventory.extraDependencies ?? [])]) {
      const name = pluginName(item)
      if (!name || excluded.has(name)) {
        throw new ProfileSyncError('profile_staging_excluded_plugin', 'Profile 同步清单包含被排除或无效的插件。')
      }
    }
    const dir = this.uploadDir(syncId)
    try {
      await stat(dir)
      throw new ProfileSyncError('profile_upload_exists', '该 Profile 同步会话已存在。')
    } catch (error) {
      if (error instanceof ProfileSyncError) throw error
      if (error.code !== 'ENOENT') throw error
    }
    await mkdir(path.join(dir, 'files'), { recursive: true })
    await writeFile(path.join(dir, 'plan.json'), JSON.stringify({
      protocol: LINK_PROTOCOL_VERSION,
      syncId,
      inventory,
      relationship,
      startedAt: new Date().toISOString(),
    }, null, 2), 'utf8')
    return { ok: true, syncId }
  }

  async writeChunkPacket(plaintext) {
    if (!Buffer.isBuffer(plaintext) || plaintext.length < 4) {
      throw new ProfileSyncError('profile_chunk_invalid', 'Profile 分块数据无效。')
    }
    const headerLength = plaintext.readUInt32BE(0)
    if (headerLength <= 0 || headerLength > 16 * 1024 || 4 + headerLength > plaintext.length) {
      throw new ProfileSyncError('profile_chunk_invalid', 'Profile 分块头无效。')
    }
    let header
    try {
      header = JSON.parse(plaintext.subarray(4, 4 + headerLength).toString('utf8'))
    } catch {
      throw new ProfileSyncError('profile_chunk_invalid', 'Profile 分块头不是有效 JSON。')
    }
    return this.writeChunk({
      syncId: header.syncId,
      relativePath: header.relativePath,
      offset: header.offset,
      data: plaintext.subarray(4 + headerLength),
    })
  }

  async loadPlan(syncId) {
    const planFile = path.join(this.uploadDir(syncId), 'plan.json')
    try {
      return JSON.parse(stripBom(await readFile(planFile, 'utf8')))
    } catch (error) {
      if (error.code === 'ENOENT') throw new ProfileSyncError('profile_upload_missing', 'Profile 同步会话不存在或已结束。')
      throw error
    }
  }

  async writeChunk({ syncId, relativePath, offset, data }) {
    const plan = await this.loadPlan(syncId)
    const safePath = safeProfileRelativePath(relativePath)
    const expected = plan.inventory.files.find(item => item.relativePath === safePath)
    if (!expected) throw new ProfileSyncError('profile_chunk_invalid', 'Profile 分块不属于该同步清单。')
    if (!Number.isInteger(offset) || offset < 0 || !Buffer.isBuffer(data)) {
      throw new ProfileSyncError('profile_chunk_invalid', 'Profile 分块偏移或数据无效。')
    }
    const destination = path.join(this.uploadDir(syncId), 'files', ...safePath.split('/'))
    if (!destination.startsWith(path.join(this.uploadDir(syncId), 'files') + path.sep)) {
      throw new ProfileSyncError('profile_staging_invalid_path', 'Profile 暂存路径越界。')
    }
    const info = await stat(destination).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    const currentSize = info ? info.size : 0
    if (offset !== currentSize) {
      throw new ProfileSyncError('profile_chunk_offset_mismatch', 'Profile 分块偏移与已接收字节数不一致。')
    }
    if (offset + data.length > expected.sizeBytes) {
      throw new ProfileSyncError('profile_chunk_too_large', 'Profile 分块超过清单声明的文件大小。')
    }
    await mkdir(path.dirname(destination), { recursive: true })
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
    validateInventory(plan.inventory)
    const filesDir = path.join(this.uploadDir(syncId), 'files')
    for (const expected of plan.inventory.files) {
      const destination = path.join(filesDir, ...expected.relativePath.split('/'))
      let info = await stat(destination).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (!info && expected.sizeBytes === 0) {
        await mkdir(path.dirname(destination), { recursive: true })
        await writeFile(destination, Buffer.alloc(0))
        info = await stat(destination)
      }
      if (!info || info.size !== expected.sizeBytes) {
        throw new ProfileSyncError('profile_staging_size_mismatch', `Profile 暂存文件大小与清单不一致：${expected.relativePath}`)
      }
      if (await sha256File(destination) !== expected.sha256) {
        throw new ProfileSyncError('profile_staging_hash_mismatch', `Profile 暂存文件哈希与清单不一致：${expected.relativePath}`)
      }
    }
    const packageFile = path.join(filesDir, 'package.json')
    let pkg
    try {
      pkg = JSON.parse(stripBom(await readFile(packageFile, 'utf8')))
    } catch {
      throw new ProfileSyncError('profile_staging_package_invalid', 'Profile 暂存 package.json 不是有效 JSON。')
    }
    const bundleNames = Array.isArray(pkg?.dsh?.profile?.bundles)
      ? pkg.dsh.profile.bundles.filter(name => typeof name === 'string' && name)
      : []
    if (bundleNames.some(name => PROFILE_SYNC_EXCLUDED_PLUGINS.includes(name))) {
      throw new ProfileSyncError('profile_staging_excluded_plugin', 'Profile 暂存包含被排除的旧迁移插件。')
    }
    const dependencyNames = Object.keys(isPlainObject(pkg.dependencies) ? pkg.dependencies : {})
    for (const [name, spec] of Object.entries(isPlainObject(pkg.dependencies) ? pkg.dependencies : {})) {
      if (typeof spec !== 'string' || /^(link|file):/i.test(spec)) {
        throw new ProfileSyncError('profile_staging_local_dependency', `Profile 暂存包含本地 link/file 依赖：${name}`)
      }
    }
    const expectedBundles = (plan.inventory.bundles ?? []).map(pluginName).filter(Boolean).sort()
    const expectedExtras = (plan.inventory.extraDependencies ?? []).map(pluginName).filter(Boolean).sort()
    const actualExtras = dependencyNames.filter(name => !new Set(bundleNames).has(name)).sort()
    if (JSON.stringify([...bundleNames].sort()) !== JSON.stringify(expectedBundles)
      || JSON.stringify(actualExtras) !== JSON.stringify(expectedExtras)) {
      throw new ProfileSyncError('profile_staging_inventory_mismatch', 'Profile 暂存 package.json 与同步清单不一致。')
    }
    const bundleId = randomUUID()
    await mkdir(this.paths.bundles, { recursive: true })
    await rename(filesDir, path.join(this.paths.bundles, bundleId))
    await writeFile(path.join(this.paths.bundles, bundleId, '.profile-inventory.json'), JSON.stringify(plan.inventory, null, 2), 'utf8')
    const previousState = await this.readState().catch(() => null)
    const state = {
      schema: PROFILE_STAGING_SCHEMA,
      updatedAt: new Date().toISOString(),
      relationship: plan.relationship ?? null,
      roleSwitchReusable: this.roleSwitchReusable || previousState?.roleSwitchReusable === true,
      bundleId,
      profile: {
        name: plan.inventory.profileName ?? null,
        folder: plan.inventory.profileFolder ?? null,
        bundles: plan.inventory.bundles ?? [],
        extraDependencies: plan.inventory.extraDependencies ?? [],
        excludedBundles: plan.inventory.excludedBundles ?? [],
        fileCount: plan.inventory.files.length,
        totalBytes: plan.inventory.summary?.totalBytes ?? 0,
      },
      excludedCategories: plan.inventory.excludedCategories ?? [],
      configIncluded: false,
      note: 'Profile 仅暂存在接收端状态目录；凭据、登录态与配置不参与同步，需在激活阶段由目标端确认安装。',
    }
    const temporary = `${this.paths.stateFile}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(state, null, 2), 'utf8')
    await replaceFileWithRetry(temporary, this.paths.stateFile)
    await rm(this.uploadDir(syncId), { recursive: true, force: true }).catch(() => {})
    await this.pruneBundles()
    return { ok: true, staged: state }
  }

  async pruneBundles() {
    let entries
    try {
      entries = await readdir(this.paths.bundles, { withFileTypes: true })
    } catch {
      return
    }
    const state = await this.readState().catch(() => null)
    const keep = new Set()
    if (typeof state?.bundleId === 'string' && state.bundleId) keep.add(state.bundleId)
    const dirs = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const info = await stat(path.join(this.paths.bundles, entry.name)).catch(() => null)
      if (info?.isDirectory()) dirs.push({ name: entry.name, mtimeMs: info.mtimeMs })
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const dir of dirs) {
      if (keep.size >= 2) break
      keep.add(dir.name)
    }
    for (const dir of dirs) {
      if (keep.has(dir.name)) continue
      await rm(path.join(this.paths.bundles, dir.name), { recursive: true, force: true }).catch(() => {})
    }
  }
}
