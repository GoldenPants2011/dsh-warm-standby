import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open as openFile, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { replaceFileWithRetry } from './atomic-file.js'
import {
  buildRewriteRoots,
  buildSessionAlignmentPlan,
  rewriteSessionBuffer,
} from './session-alignment.js'
import { LINK_PROTOCOL_VERSION, StagingReceiver, STAGING_STATE_SCHEMA } from './staging-engine.js'
import {
  computeProfileSourceSignature,
  ProfileStagingStore,
  PROFILE_STAGING_SCHEMA,
  writeProfileSyncSignature,
} from './profile-sync.js'
import {
  WORKSPACE_FILES_STAGING_SCHEMA,
  WorkspaceFilesStagingStore,
} from './workspace-files-sync.js'
import { RELATIONSHIP_SCHEMA } from './relationship.js'
import { rewriteWorkspaceRegistryPaths } from './workspace-registry.js'

const CACHE_STATES = Object.freeze([
  { kind: 'staging', file: 'staging-state.json', schema: STAGING_STATE_SCHEMA },
  { kind: 'workspace', file: 'workspace-files-staging-state.json', schema: WORKSPACE_FILES_STAGING_SCHEMA },
  { kind: 'profile', file: 'profile-staging-state.json', schema: PROFILE_STAGING_SCHEMA },
])

const DEFAULT_CHUNK_BYTES = 512 * 1024

function stripBom(text) {
  return text.replace(/^\uFEFF/, '')
}

async function readJsonIfExists(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    return JSON.parse(stripBom(text))
  } catch {
    return null
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await replaceFileWithRetry(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function sameSenderRelationship(recorded, sender) {
  return Boolean(recorded && sender
    && recorded.relationshipId === sender.relationshipId
    && recorded.nodeId === sender.nodeId
    && recorded.epoch === sender.epoch)
}

function sha256OfBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function manifestWorkspacesFromRegistry(registry) {
  const tables = registry?.tables ?? {}
  const workspaces = tables.workspaces && typeof tables.workspaces === 'object' ? tables.workspaces : {}
  const environments = tables.environments && typeof tables.environments === 'object' ? tables.environments : {}
  const global = registry?.global && typeof registry.global === 'object' ? registry.global : {}
  const defaultWorkspaceId = typeof global.defaultWorkspaceId === 'string' ? global.defaultWorkspaceId : null
  const declared = Array.isArray(global.workspaceIds)
    ? global.workspaceIds.filter(id => typeof id === 'string')
    : []
  const ids = [...new Set([...declared, ...Object.keys(workspaces)])]
  const items = []
  for (const id of ids) {
    const workspace = workspaces[id]
    if (!workspace || typeof workspace !== 'object') continue
    const environment = environments[workspace.defaultEnvironmentId]
    const resources = Array.isArray(environment?.resources) ? environment.resources : []
    const directory = resources.find(resource => resource && resource.kind === 'dir' && typeof resource.path === 'string')
    if (!directory) continue
    items.push({
      id,
      title: typeof workspace.title === 'string' && workspace.title ? workspace.title : '（未命名工作区）',
      path: directory.path,
      sessionIds: Array.isArray(workspace.sessionIds)
        ? workspace.sessionIds.filter(sessionId => typeof sessionId === 'string')
        : [],
      isDefault: id === defaultWorkspaceId,
    })
  }
  return items
}

/**
 * The relationship payload a receiver records is always the active sender's
 * own view: nodeId === activeNodeId. After a planned promotion the old active
 * knows the new owner from the committed relationship state and can prepare
 * its local mirror for that new sender without another round trip.
 */
export function activeSenderRelationship(relationship) {
  if (!relationship || typeof relationship !== 'object') return null
  const nodeId = relationship.activeNodeId ?? relationship.nodeId
  if (!nodeId) return null
  return {
    schema: relationship.schema ?? RELATIONSHIP_SCHEMA,
    nodeId,
    relationshipId: relationship.relationshipId ?? null,
    activeNodeId: nodeId,
    epoch: relationship.epoch ?? null,
    handover: null,
    updatedAt: relationship.updatedAt ?? new Date().toISOString(),
  }
}

/**
 * Strict receiver-side rule for accepting a cache written while this node was
 * active as the baseline for its peer, which has just become active in the next
 * epoch. Only caches explicitly marked reusable and belonging to the same
 * relationship lineage qualify.
 */
export function canAdoptRoleSwitchCache(state, sender, localNodeId = null) {
  if (!state || state.roleSwitchReusable !== true) return false
  if (!sender || sender.activeNodeId !== sender.nodeId) return false
  const recorded = state.relationship
  if (!recorded || recorded.relationshipId !== sender.relationshipId) return false
  if (recorded.nodeId === sender.nodeId || recorded.activeNodeId !== recorded.nodeId) return false
  if (localNodeId && (recorded.nodeId !== localNodeId || sender.nodeId === localNodeId)) return false
  return Number.isInteger(recorded.epoch) && recorded.epoch + 1 === sender.epoch
}

/**
 * Re-key local cache state files to the sender that will own the next epoch.
 * `trusted` is only for local state on this machine (after a promotion or
 * before writing the active's own mirror). Receiver-side adoption uses the
 * stricter `canAdoptRoleSwitchCache` lineage check.
 */
export async function alignRoleSwitchCache({
  stateDir,
  relationship,
  trusted = false,
  localNodeId = null,
} = {}) {
  const sender = activeSenderRelationship(relationship) ?? relationship
  if (!sender || typeof stateDir !== 'string' || !stateDir) return {}
  const root = path.resolve(stateDir)
  const outcomes = {}
  for (const definition of CACHE_STATES) {
    const file = path.join(root, definition.file)
    const state = await readJsonIfExists(file)
    if (!state || state.schema !== definition.schema || !state.relationship) {
      outcomes[definition.kind] = 'missing'
      continue
    }
    if (sameSenderRelationship(state.relationship, sender)) {
      if (trusted && state.roleSwitchReusable !== true) {
        await writeJsonAtomic(file, {
          ...state,
          roleSwitchReusable: true,
          roleSwitchAlignedAt: new Date().toISOString(),
        })
        outcomes[definition.kind] = 'marked'
      } else {
        outcomes[definition.kind] = 'current'
      }
      continue
    }
    const adoptable = trusted
      // The active node owns its local mirror: stale content from an earlier
      // pairing is still a safe diff baseline because sessions are matched by
      // id + verified prefix and objects by content digest.
      ? Boolean(state.relationship)
      : canAdoptRoleSwitchCache(state, sender, localNodeId)
    if (!adoptable) {
      outcomes[definition.kind] = 'mismatch'
      continue
    }
    await writeJsonAtomic(file, {
      ...state,
      relationship: sender,
      roleSwitchReusable: true,
      roleSwitchAlignedAt: new Date().toISOString(),
    })
    outcomes[definition.kind] = 'adopted'
  }
  return outcomes
}

/**
 * After a promotion commits on the newly active node, its installed profile
 * was just refreshed from the old active's staged projection. Record a source
 * signature with an as-yet unresolved peer bundle id so the first final sync
 * can adopt the old active's mirrored Profile snapshot without re-uploading
 * the same files. The bundle id is resolved against the peer's status on that
 * first sync; any later profile change invalidates the signature and uploads.
 */
export async function preparePromotedProfileBaseline({ stateDir, dshHome, profileName = 'desktop' } = {}) {
  if (!stateDir || !dshHome) return null
  const root = path.resolve(stateDir)
  const profileState = await readJsonIfExists(path.join(root, 'profile-staging-state.json'))
  if (!profileState || profileState.schema !== PROFILE_STAGING_SCHEMA) return null
  const folder = typeof profileState?.profile?.folder === 'string' && profileState.profile.folder
    ? profileState.profile.folder
    : profileName
  if (!folder) return null
  const profileDir = path.join(path.resolve(dshHome), 'profiles', folder)
  const info = await stat(profileDir).catch(() => null)
  if (!info?.isDirectory()) return null
  const signature = await computeProfileSourceSignature({ profileDir })
  await writeProfileSyncSignature(root, {
    signature: signature.signature,
    profileFolder: signature.profileFolder,
    files: signature.files,
    bytes: signature.bytes,
    bundles: signature.bundles,
    bundleId: null,
    awaitingPeerBundle: true,
    promotedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  return signature
}

/**
 * When the role switches, the new active's DSH data has already been rewritten
 * to its own workspace paths by the standby refresh. The cached snapshot still
 * carries the old active's paths, and sessions grouped by the old workspace
 * path plus a workspace.json with old roots. Re-run the same alignment on the
 * cache so it becomes a byte-level baseline for the new active instead of
 * forcing every path-bearing session to be uploaded again.
 *
 * Returns `{ realigned: false }` when the plan is incomplete; callers keep the
 * previous behavior (incremental upload) in that case.
 */
export async function realignStagingCacheForRoleSwitch({
  stateDir,
  stagingDir,
  mappingView,
  sender = null,
} = {}) {
  if (!stateDir || !stagingDir) return { realigned: false, reason: 'missing_arguments' }
  const root = path.resolve(stateDir)
  const stateFile = path.join(root, 'staging-state.json')
  const state = await readJsonIfExists(stateFile)
  if (!state || state.schema !== STAGING_STATE_SCHEMA || !state.manifest) {
    return { realigned: false, reason: 'missing_state' }
  }
  const senderSummary = sender ? activeSenderRelationship(sender) : state.relationship
  if (!senderSummary || state.relationship?.relationshipId !== senderSummary.relationshipId) {
    return { realigned: false, reason: 'relationship_mismatch' }
  }
  const manifest = state.manifest
  if (!Array.isArray(manifest.sessions?.items) || !manifest.workspace) {
    return { realigned: false, reason: 'manifest_incomplete' }
  }
  const plan = buildSessionAlignmentPlan({ stagingState: state, mappingView })
  if (!plan.ok) return { realigned: false, reason: 'session_plan_blocked', blockers: plan.blockers }

  const cacheRoot = path.resolve(stagingDir)
  const workspaceFile = path.join(cacheRoot, 'storages', 'workspace.json')
  let originalWorkspaceRaw
  let registry
  try {
    originalWorkspaceRaw = await readFile(workspaceFile, 'utf8')
    registry = JSON.parse(originalWorkspaceRaw.replace(/^\uFEFF/, ''))
  } catch {
    return { realigned: false, reason: 'workspace_registry_unreadable' }
  }
  const rewritten = rewriteWorkspaceRegistryPaths({
    registry,
    workspaces: Array.isArray(manifest.workspace.workspaces) ? manifest.workspace.workspaces : [],
    mappingItems: Array.isArray(mappingView?.workspaces) ? mappingView.workspaces : [],
    sessions: manifest.sessions.items,
  })
  if (!rewritten.ok) {
    return { realigned: false, reason: 'workspace_plan_blocked', blockers: rewritten.blockers }
  }
  const workspaceBuffer = Buffer.from(`${JSON.stringify(rewritten.registry, null, 2)}\n`, 'utf8')
  const workspaceItems = manifestWorkspacesFromRegistry(rewritten.registry)
  const roots = buildRewriteRoots(mappingView)
  const alignedItems = plan.items.filter(item => item.status === 'aligned')
  const manifestByRelative = new Map(manifest.sessions.items.map(item => [item.relativePath, item]))
  const workspaceSha256 = sha256OfBuffer(workspaceBuffer)
  const sessionsAlreadyAligned = alignedItems.length === plan.items.length
    && alignedItems.every(item => !item.needsCwdRewrite && !item.needsGroupMove)
  const workspaceAlreadyAligned = manifest.workspace?.sha256 === workspaceSha256
    && manifest.workspace?.sizeBytes === workspaceBuffer.length
    && manifest.workspace?.count === workspaceItems.length
    && JSON.stringify(manifest.workspace?.workspaces ?? []) === JSON.stringify(workspaceItems)
    && Buffer.from(originalWorkspaceRaw, 'utf8').equals(workspaceBuffer)
  if (sessionsAlreadyAligned && workspaceAlreadyAligned) {
    // Idempotent: a cache already rewritten to this path space (for example
    // pre-aligned before the promotion commit) must not advance updatedAt
    // again. Advancing it would invalidate a new active's in-flight batch.
    return { realigned: false, reason: 'already_aligned' }
  }
  const tempRoot = path.join(path.dirname(cacheRoot), `.realign-${process.pid}-${randomUUID()}`)
  const tempSessions = path.join(tempRoot, 'sessions')
  const tempWorkspaceFile = path.join(tempRoot, 'workspace.json')
  const oldSessionsBackup = path.join(tempRoot, 'old-sessions')
  const sessionsDir = path.join(cacheRoot, 'sessions')
  let hadSessions = false
  let sessionsSwapped = false
  let workspaceSwapped = false
  try {
    await mkdir(tempSessions, { recursive: true })
    const newSessionItems = []
    const targetPaths = new Set()
    for (const item of alignedItems) {
      const oldRelative = String(item.relativePath)
      const manifestItem = manifestByRelative.get(oldRelative)
      if (!manifestItem) throw new Error(`realign source manifest entry missing: ${oldRelative}`)
      const oldBuffer = await readFile(path.join(cacheRoot, ...oldRelative.split('/')))
      const { buffer: newBuffer, stats } = rewriteSessionBuffer(oldBuffer, roots)
      if (item.needsCwdRewrite && stats.changedFrames === 0) {
        throw new Error(`realign did not rewrite session cwd: ${item.id}`)
      }
      const targetRelative = String(item.targetRelativePath)
      const segments = targetRelative.split('/')
      if (segments[0] !== 'sessions' || segments.some(segment => !segment || segment === '.' || segment === '..')) {
        throw new Error(`realign target path invalid: ${targetRelative}`)
      }
      if (targetPaths.has(targetRelative)) throw new Error(`realign target path collision: ${targetRelative}`)
      targetPaths.add(targetRelative)
      const destination = path.join(tempSessions, ...segments.slice(1))
      await mkdir(path.dirname(destination), { recursive: true })
      await writeFile(destination, newBuffer)
      const digest = sha256OfBuffer(newBuffer)
      newSessionItems.push({
        ...manifestItem,
        group: item.targetGroup,
        relativePath: targetRelative,
        sessionFile: item.sessionFile ?? manifestItem.sessionFile,
        valid: true,
        stable: true,
        complete: true,
        sizeBytes: newBuffer.length,
        completeFrames: manifestItem.completeFrames ?? item.completeFrames,
        completeBytes: newBuffer.length,
        tornTailBytes: 0,
        frameValidationFailures: 0,
        wholeSha256: digest,
        prefixSha256: digest,
        header: manifestItem.header
          ? { ...manifestItem.header, cwd: item.targetCwd }
          : manifestItem.header,
        issues: [],
      })
    }
    await writeFile(tempWorkspaceFile, workspaceBuffer, 'utf8')
    hadSessions = await stat(sessionsDir).then(info => info.isDirectory()).catch(() => false)
    if (hadSessions) await rename(sessionsDir, oldSessionsBackup)
    try {
      await rename(tempSessions, sessionsDir)
    } catch (error) {
      if (hadSessions) await rename(oldSessionsBackup, sessionsDir).catch(() => {})
      throw error
    }
    sessionsSwapped = true
    await replaceFileWithRetry(tempWorkspaceFile, workspaceFile)
    workspaceSwapped = true

    const completeBytes = newSessionItems.reduce((sum, item) => sum + (item.completeBytes ?? 0), 0)
    const totalFrames = newSessionItems.reduce((sum, item) => sum + (item.completeFrames ?? 0), 0)
    const newManifest = {
      ...manifest,
      generatedAt: new Date().toISOString(),
      ready: true,
      issues: [],
      sessions: {
        ...manifest.sessions,
        count: newSessionItems.length,
        validCount: newSessionItems.length,
        invalidCount: 0,
        tornCount: 0,
        changingCount: 0,
        completeBytes,
        totalBytes: completeBytes,
        totalFrames,
        frameValidationFailures: 0,
        items: newSessionItems,
      },
      workspace: {
        ...manifest.workspace,
        exists: true,
        sizeBytes: workspaceBuffer.length,
        modifiedAt: new Date().toISOString(),
        sha256: workspaceSha256,
        count: workspaceItems.length,
        workspaces: workspaceItems,
      },
    }
    const newState = {
      ...state,
      updatedAt: new Date().toISOString(),
      relationship: senderSummary,
      roleSwitchReusable: true,
      manifest: newManifest,
    }
    await writeJsonAtomic(stateFile, newState)
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
    return {
      realigned: true,
      sessions: newSessionItems.length,
      removedSessions: manifest.sessions.items.length - newSessionItems.length,
      workspaceCount: workspaceItems.length,
      rewrites: plan.summary,
    }
  } catch (error) {
    // Roll the cache files back so the previous manifest still matches them.
    if (sessionsSwapped) {
      await rm(sessionsDir, { recursive: true, force: true }).catch(() => {})
      if (hadSessions) await rename(oldSessionsBackup, sessionsDir).catch(() => {})
    }
    if (workspaceSwapped) {
      try {
        const restore = path.join(tempRoot, 'restore-workspace.json')
        await mkdir(tempRoot, { recursive: true })
        await writeFile(restore, originalWorkspaceRaw, 'utf8')
        await replaceFileWithRetry(restore, workspaceFile)
      } catch {}
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
    return { realigned: false, reason: 'error', error: error?.message ?? String(error) }
  }
}

/**
 * Local client with the same surface as LinkClient for the three snapshot
 * stores. Active nodes use it to keep an identical copy of what they upload to
 * the peer in their own configured standby directories.
 */
export class LocalMirrorLinkClient {
  constructor({ stateDir, paths, chunkBytes = DEFAULT_CHUNK_BYTES }) {
    if (!stateDir) throw new Error('stateDir is required')
    if (!paths?.stagingDir || !paths?.stagingBatchesDir || !paths?.profileStagingDir || !paths?.workspaceFilesStagingDir) {
      throw new Error('standby paths are required for the local mirror')
    }
    this.stateDir = path.resolve(stateDir)
    this.chunkBytes = Number.isInteger(chunkBytes) && chunkBytes > 0 ? chunkBytes : DEFAULT_CHUNK_BYTES
    this.staging = new StagingReceiver({
      stateDir: this.stateDir,
      stagingDir: paths.stagingDir,
      batchesDir: paths.stagingBatchesDir,
      roleSwitchReusable: true,
    })
    this.profile = new ProfileStagingStore({
      stateDir: this.stateDir,
      stagingRoot: paths.profileStagingDir,
      roleSwitchReusable: true,
    })
    this.workspace = new WorkspaceFilesStagingStore({
      stateDir: this.stateDir,
      rootDir: paths.workspaceFilesStagingDir,
      roleSwitchReusable: true,
    })
  }

  async stagingState({ relationship = null } = {}) {
    const state = await this.staging.readState().catch(() => null)
    const usable = state && sameSenderRelationship(state.relationship, relationship) ? state : null
    return {
      ok: true,
      protocol: LINK_PROTOCOL_VERSION,
      target: this.staging.summary(usable),
      state: usable
        ? {
            exists: true,
            updatedAt: usable.updatedAt,
            source: usable.source,
            manifest: usable.manifest,
            relationship: usable.relationship ?? null,
            roleSwitchReusable: usable.roleSwitchReusable === true,
          }
        : { exists: false },
    }
  }

  async beginBatch(payload) {
    return this.staging.beginBatch({ protocol: LINK_PROTOCOL_VERSION, ...payload })
  }

  async uploadRange({ filePath, startByte, endByte, batchId, upload, onProgress = null }) {
    const length = endByte - startByte
    if (!Number.isInteger(startByte) || !Number.isInteger(endByte) || length < 0) {
      throw new Error('invalid upload range')
    }
    let chunks = 0
    let bytes = 0
    if (length === 0) return { bytes: 0, chunks: 0 }
    const handle = await openFile(filePath, 'r')
    try {
      let position = startByte
      while (position < endByte) {
        const wanted = Math.min(this.chunkBytes, endByte - position)
        const buffer = Buffer.allocUnsafe(wanted)
        const { bytesRead } = await handle.read(buffer, 0, wanted, position)
        if (bytesRead <= 0) throw new Error(`源文件在偏移 ${position} 处提前结束。`)
        const data = bytesRead === wanted ? buffer : buffer.subarray(0, bytesRead)
        const result = await this.staging.writeChunk({
          batchId,
          upload,
          offset: position - startByte,
          data,
        })
        if (result.received !== data.length) throw new Error('本地缓存确认的暂存分块字节数不一致。')
        position += bytesRead
        bytes += bytesRead
        chunks += 1
        onProgress?.({ bytes, chunks })
      }
    } finally {
      await handle.close()
    }
    return { bytes, chunks }
  }

  async finishBatch(batchId) {
    return this.staging.finishBatch({ protocol: LINK_PROTOCOL_VERSION, batchId })
  }

  async profileBegin(payload) {
    return this.profile.begin({ ...payload })
  }

  async sendProfileChunk({ syncId, relativePath, offset, data }) {
    return this.profile.writeChunk({ syncId, relativePath, offset, data })
  }

  async profileFinish(syncId) {
    return this.profile.finish({ syncId })
  }

  async workspaceFilesBegin(payload) {
    return this.workspace.begin({ ...payload })
  }

  async sendWorkspaceObjectChunk({ syncId, digest, offset, data }) {
    return this.workspace.writeChunk({ syncId, digest, offset, data })
  }

  async workspaceFilesFinish(syncId) {
    return this.workspace.finish({ syncId })
  }
}
