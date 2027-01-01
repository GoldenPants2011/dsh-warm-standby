import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { ActivationApplyError, applyActivationDshData } from './activation-apply.js'
import { ActivationBackupError, createActivationBackup, readActivationBackup } from './activation-backup.js'
import { replaceFileWithRetry } from './atomic-file.js'
import { probeTargetSystem } from './process-probe.js'
import { APP_INFO } from './app-info.js'
import { BackupCleanupError, cleanupTargetBackups, inspectTargetBackups } from './backup-inventory.js'
import { getActivityLogger } from './activity-log.js'
import { deriveLinkKeys, LinkError, openLinkPayload, sealLinkPayload } from './link-crypto.js'
import { readWorkspaceState } from './environment.js'
import {
  deriveLocalTargetPathEntries,
  loadPathMappingView,
  PathMappingError,
  PathMappingStore,
} from './path-mapping.js'
import { ProfileInstallError, installStagedProfile } from './profile-install.js'
import { ProfileStagingStore, ProfileSyncError, readProfileStagingState } from './profile-sync.js'
import {
  evaluateRelationshipPair,
  evaluateStandbySender,
  planRelationshipReconciliation,
  RelationshipError,
  relationshipSummary,
} from './relationship.js'
import { createOperationTracker } from './operation-progress.js'
import { createSessionAlignmentPreviewController } from './session-alignment-preview.js'
import { LINK_PROTOCOL_VERSION, ReceiverError, StagingReceiver } from './staging-engine.js'
import { describeStandbyPaths, resolveStandbyPaths } from './standby-paths.js'
import {
  alignRoleSwitchCache,
  preparePromotedProfileBaseline,
  realignStagingCacheForRoleSwitch,
} from './role-switch-cache.js'
import {
  WorkspaceFilesStagingStore,
  WorkspaceFilesSyncError,
  readWorkspaceFilesStagingState,
} from './workspace-files-sync.js'
import { applyWorkspaceFilePlan, WorkspaceFilesApplyError } from './workspace-files-apply.js'
import { acceptPromotion } from './relationship.js'

const PURPOSE_BY_PATH = new Map([
  ['/api/link/ping', 'ping'],
  ['/api/link/source-status', 'source-status'],
  ['/api/link/staging-state', 'staging-state'],
  ['/api/link/stage/begin', 'stage-begin'],
  ['/api/link/stage/chunk', 'stage-chunk'],
  ['/api/link/stage/finish', 'stage-finish'],
  ['/api/link/profile/begin', 'profile-begin'],
  ['/api/link/profile/chunk', 'profile-chunk'],
  ['/api/link/profile/finish', 'profile-finish'],
  ['/api/link/workspace-files/begin', 'workspace-files-begin'],
  ['/api/link/workspace-files/chunk', 'workspace-object-chunk'],
  ['/api/link/workspace-files/finish', 'workspace-files-finish'],
  ['/api/link/standby/status', 'standby-status'],
  ['/api/link/standby/mapping', 'standby-mapping'],
  ['/api/link/standby/preview', 'standby-preview'],
  ['/api/link/standby/backup', 'standby-backup'],
  ['/api/link/standby/refresh-workspace-files', 'standby-refresh-workspace-files'],
  ['/api/link/standby/refresh-dsh-data', 'standby-refresh-dsh-data'],
  ['/api/link/standby/backups', 'standby-backups'],
  ['/api/link/promotion/commit', 'promotion-commit'],
])

export const STANDBY_REFRESH_SCHEMA = 'dsh-warm-standby/standby-refresh@1'
const STANDBY_REFRESH_FILE = 'standby-refresh.json'
const PEER_STATE_FILE = 'peer-state.json'
const WORKSPACE_STATE_FILE = 'workspace-files-staging-state.json'
const PROFILE_STATE_FILE = 'profile-staging-state.json'

function sendJson(response, statusCode, value) {
  const payload = Buffer.from(JSON.stringify(value))
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(payload)
}

function readRequestBody(request, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let tooLarge = false
    request.on('data', chunk => {
      total += chunk.length
      if (total > limitBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    request.on('end', () => {
      if (tooLarge) reject(new ReceiverError('payload_too_large', '请求体超过接收端限制。'))
      else resolve(Buffer.concat(chunks))
    })
    request.on('error', reject)
  })
}

function parseJsonPayload(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'))
  } catch (error) {
    throw new ReceiverError('invalid_payload', '解密后的载荷不是有效 JSON。', { cause: error })
  }
}

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function moveToArchive(source, destination) {
  if (!(await exists(source))) return false
  await mkdir(path.dirname(destination), { recursive: true })
  try {
    await rename(source, destination)
  } catch (error) {
    if (error.code === 'EXDEV') {
      await cp(source, destination, { recursive: true, force: true })
      await rm(source, { recursive: true, force: true })
    } else if (error.code === 'ENOENT') {
      return false
    } else {
      throw error
    }
  }
  await mkdir(source, { recursive: true })
  return true
}

function sameRelationship(recorded, sender) {
  return Boolean(recorded && sender
    && recorded.relationshipId === sender.relationshipId
    && recorded.nodeId === sender.nodeId
    && recorded.epoch === sender.epoch)
}

async function readStandbyRefresh(stateDir) {
  try {
    const parsed = JSON.parse((await readFile(path.join(path.resolve(stateDir), STANDBY_REFRESH_FILE), 'utf8')).replace(/^\uFEFF/, ''))
    if (!parsed || parsed.schema !== STANDBY_REFRESH_SCHEMA) return null
    return parsed
  } catch {
    return null
  }
}

async function writeStandbyRefresh(stateDir, record) {
  const file = path.join(path.resolve(stateDir), STANDBY_REFRESH_FILE)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await replaceFileWithRetry(temporary, file)
}

function newRefreshRecord(relationship) {
  return {
    schema: STANDBY_REFRESH_SCHEMA,
    relationshipId: relationship.relationshipId,
    activeNodeId: relationship.nodeId,
    epoch: relationship.epoch,
    parts: {},
    updatedAt: null,
  }
}

export function createReceiverServer({
  stateDir,
  stagingDir = null,
  nodeId = 'target',
  relationshipStore,
  linkKey,
  maxBodyBytes = 64 * 1024 * 1024,
  dshHome = null,
  dshExecutable = null,
  profileName = null,
  systemProbe = null,
  pathMappingStore = null,
  standbyPaths = null,
  progress = null,
  guard = null,
}) {
  if (!stateDir) throw new Error('stateDir is required')
  if (!relationshipStore) throw new Error('relationshipStore is required')
  if (!linkKey) throw new Error('linkKey is required')
  const paths = standbyPaths ?? resolveStandbyPaths({ stateDir, side: 'node', stagingDirOverride: stagingDir })
  const receiver = new StagingReceiver({
    stateDir,
    stagingDir: paths.effective.stagingDir,
    batchesDir: paths.effective.stagingBatchesDir,
  })
  const keys = deriveLinkKeys(linkKey)
  const localNode = nodeId
  const openKey = localNode === 'target' ? keys.sourceToTarget : keys.targetToSource
  const sealKey = localNode === 'target' ? keys.targetToSource : keys.sourceToTarget
  const mappingStore = pathMappingStore ?? new PathMappingStore({ stateDir })
  const profileStore = new ProfileStagingStore({ stateDir, stagingRoot: paths.effective.profileStagingDir })
  const workspaceFilesStore = new WorkspaceFilesStagingStore({ stateDir, rootDir: paths.effective.workspaceFilesStagingDir })
  const activityLog = getActivityLogger({ stateDir, app: 'node', logsDir: paths.effective.logsDir })
  const operations = progress ?? createOperationTracker()
  let mappingQueue = Promise.resolve()
  const withMappingLock = task => {
    const run = mappingQueue.then(task, task)
    mappingQueue = run.then(() => {}, () => {})
    return run
  }

  async function localMappingWorkspaces() {
    if (!dshHome) return []
    try {
      const state = await readWorkspaceState(dshHome, [])
      return Array.isArray(state.items) ? state.items : []
    } catch {
      return []
    }
  }

  async function derivedTargetMappings(state) {
    const workspaces = Array.isArray(state?.manifest?.workspace?.workspaces)
      ? state.manifest.workspace.workspaces
      : []
    if (workspaces.length === 0 || !dshHome) return []
    const localWorkspaces = await localMappingWorkspaces()
    if (localWorkspaces.length === 0) return []
    return deriveLocalTargetPathEntries({ workspaces, localWorkspaces })
  }

  async function loadMappingViewForState(state) {
    // Derived targets are presented in the view (and used by refresh/apply)
    // but are not persisted automatically. Writing path-mapping.json here
    // would advance its updatedAt after a refresh and falsely invalidate the
    // standby freshness record. A user save persists the prefilled paths.
    const derivedEntries = await derivedTargetMappings(state)
    return loadPathMappingView({ store: mappingStore, stagingState: state, derivedEntries })
  }

  /** Serialize mapping reads/writes; a cached staging snapshot may fill blanks automatically. */
  function mappingView(state) {
    return withMappingLock(() => loadMappingViewForState(state))
  }

  const sessionPreview = createSessionAlignmentPreviewController({
    receiver,
    stateDir,
    loadMappingView: mappingView,
    previewRoot: paths.effective.activationPreviewDir,
    progress: operations,
  })
  const probe = systemProbe ?? probeTargetSystem
  const profileFolder = profileName ?? 'desktop'
  const probeDsh = () => probe({ ...(dshExecutable ? { dshExecutable } : {}) })
  const inbound = { stage: null, profile: null, workspace: null }
  const beginInbound = (kind, key, options) => {
    const operation = operations.start(key, options)
    inbound[kind] = { received: 0, total: Number.isFinite(options.total) ? options.total : null, operation }
  }
  const updateInbound = (kind, bytes) => {
    const state = inbound[kind]
    if (!state) return
    if (Number.isFinite(bytes) && bytes > 0) state.received += bytes
    state.operation.update({
      phase: 'receive',
      message: `正在接收活动节点推送（已接收 ${state.received} 字节）`,
      completed: state.received,
      total: state.total,
      unit: 'bytes',
    })
  }
  const completeInbound = (kind, { message, result = null }) => {
    const state = inbound[kind]
    if (!state) return
    state.operation.complete({ message, result })
    inbound[kind] = null
  }
  const failInbound = (kind, error) => {
    const state = inbound[kind]
    if (!state) return
    state.operation.fail(error)
    inbound[kind] = null
  }

  async function writePeerState(peer) {
    if (!peer) return
    try {
      const file = path.join(path.resolve(stateDir), PEER_STATE_FILE)
      const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify({
        schema: 'dsh-warm-standby/peer-state@1',
        updatedAt: new Date().toISOString(),
        relationship: peer,
      }, null, 2), 'utf8')
      await replaceFileWithRetry(temporary, file)
    } catch {}
  }

  async function requireStandbyLocal() {
    const local = await relationshipStore.ensure()
    if (local.activeNodeId === local.nodeId) {
      throw new ReceiverError('relationship_local_not_standby', '本机当前是活动节点，拒绝写入本机待命数据。')
    }
    return local
  }

  async function reconcilePayloadSender(payload) {
    const sender = payload?.relationship
    if (!sender || typeof sender !== 'object') {
      throw new ReceiverError('relationship_missing', '链路请求缺少发送方关系状态。')
    }
    let local = await relationshipStore.ensure()
    const plan = planRelationshipReconciliation(local, sender)
    if (plan.adopted) {
      local = await relationshipStore.write(plan.state)
      await activityLog.action('relationship.adopt_promotion', '采用对端已提交的计划内提升结果', {
        activeNodeId: local.activeNodeId,
        epoch: local.epoch,
      })
    } else if (!plan.check?.ok && !plan.peerMustAdopt) {
      const first = plan.blockers[0]
      throw new ReceiverError(
        first?.code ?? 'relationship_blocked',
        first?.message ?? '两端关系状态不一致，拒绝请求。',
      )
    }
    await writePeerState(relationshipSummary(sender))
    return { local, sender }
  }

  async function requireActiveSender(payload) {
    const { local, sender } = await reconcilePayloadSender(payload)
    const evaluation = evaluateStandbySender({ localState: local, senderState: sender })
    if (!evaluation.ok) {
      const first = evaluation.blockers[0]
      throw new ReceiverError(first?.code ?? 'relationship_blocked', first?.message ?? '发送方不是当前活动节点，拒绝写入。')
    }
    return { local, sender }
  }

  async function archiveStagingBaseline() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const root = path.join(path.resolve(stateDir), 'baseline-resets', `${stamp}-dsh`)
    await moveToArchive(paths.effective.stagingDir, path.join(root, 'staging'))
    await moveToArchive(paths.effective.stagingBatchesDir, path.join(root, 'batches'))
    await rm(path.join(path.resolve(stateDir), 'staging-state.json'), { force: true })
  }

  async function archiveWorkspaceBaseline() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const root = path.join(path.resolve(stateDir), 'baseline-resets', `${stamp}-workspace`)
    await moveToArchive(paths.effective.workspaceFilesStagingDir, path.join(root, 'workspace-files'))
    await rm(path.join(path.resolve(stateDir), WORKSPACE_STATE_FILE), { force: true })
  }

  async function archiveProfileBaseline() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const root = path.join(path.resolve(stateDir), 'baseline-resets', `${stamp}-profile`)
    await moveToArchive(paths.effective.profileStagingDir, path.join(root, 'profile'))
    await rm(path.join(path.resolve(stateDir), PROFILE_STATE_FILE), { force: true })
  }

  async function ensureBaselineForSender(sender) {
    // A cache written while this node was active is a valid baseline for the
    // peer once it becomes active in the next epoch. Adopt it instead of
    // archiving it, which would force every object to be uploaded again.
    await alignRoleSwitchCache({
      stateDir,
      relationship: sender,
      trusted: false,
      localNodeId: localNode,
    })
    const staging = await receiver.readState().catch(() => null)
    if (staging && !sameRelationship(staging.relationship, sender)) {
      await archiveStagingBaseline()
    }
    const workspaceState = await readWorkspaceFilesStagingState(stateDir).catch(() => null)
    if (workspaceState && !sameRelationship(workspaceState.relationship, sender)) {
      await archiveWorkspaceBaseline()
    }
    const profileState = await readProfileStagingState(stateDir).catch(() => null)
    if (profileState && !sameRelationship(profileState.relationship, sender)) {
      await archiveProfileBaseline()
    }
  }

  async function snapshotForSender(sender) {
    const staging = await receiver.readState().catch(() => null)
    const workspaceState = await readWorkspaceFilesStagingState(stateDir).catch(() => null)
    const profileState = await readProfileStagingState(stateDir).catch(() => null)
    const usableStaging = sameRelationship(staging?.relationship, sender) ? staging : null
    const usableWorkspace = sameRelationship(workspaceState?.relationship, sender) ? workspaceState : null
    const usableProfile = sameRelationship(profileState?.relationship, sender) ? profileState : null
    return { staging, workspaceState, profileState, usableStaging, usableWorkspace, usableProfile }
  }

  async function refreshFreshness(sender) {
    const { usableStaging, usableWorkspace, usableProfile } = await snapshotForSender(sender)
    const refresh = await readStandbyRefresh(stateDir)
    const view = usableStaging ? await mappingView(usableStaging).catch(() => null) : null
    const mappingUpdatedAt = view?.updatedAt ?? null
    const relationshipMatches = Boolean(refresh
      && refresh.relationshipId === sender.relationshipId
      && refresh.activeNodeId === sender.nodeId
      && refresh.epoch === sender.epoch)
    const workspaceFresh = Boolean(relationshipMatches && usableWorkspace
      && refresh.parts?.workspaceFiles?.updatedAt === usableWorkspace.updatedAt
      && (refresh.parts?.workspaceFiles?.mappingUpdatedAt ?? null) === mappingUpdatedAt)
    const dshFresh = Boolean(relationshipMatches && usableStaging
      && refresh.parts?.dshData?.updatedAt === usableStaging.updatedAt
      && (refresh.parts?.dshData?.mappingUpdatedAt ?? null) === mappingUpdatedAt)
    const profileFresh = !usableProfile
      || Boolean(relationshipMatches && refresh.parts?.profile?.updatedAt === usableProfile.updatedAt)
    return {
      fresh: workspaceFresh && dshFresh && profileFresh,
      relationshipMatches,
      parts: { workspaceFiles: workspaceFresh, dshData: dshFresh, profile: profileFresh },
      refresh,
      usableStaging: Boolean(usableStaging),
      usableWorkspace: Boolean(usableWorkspace),
      usableProfile: Boolean(usableProfile),
    }
  }

  async function recordRefreshPart(sender, part, updatedAt, mappingUpdatedAt = null) {
    let record = await readStandbyRefresh(stateDir)
    if (!record
      || record.schema !== STANDBY_REFRESH_SCHEMA
      || record.relationshipId !== sender.relationshipId
      || record.activeNodeId !== sender.nodeId
      || record.epoch !== sender.epoch) {
      record = newRefreshRecord(sender)
    }
    const entry = { updatedAt: updatedAt ?? null, completedAt: new Date().toISOString() }
    if (part !== 'profile') entry.mappingUpdatedAt = mappingUpdatedAt ?? null
    record.parts = { ...(record.parts ?? {}), [part]: entry }
    record.updatedAt = new Date().toISOString()
    await writeStandbyRefresh(stateDir, record)
    return record
  }

  async function requireDshStopped() {
    let result
    try {
      result = await probeDsh()
    } catch (error) {
      throw new ReceiverError('target_process_probe_failed', `无法确认本机 DSH 是否停止：${error.message}`)
    }
    if (!result || result.dshProcessCount !== 0) {
      throw new ReceiverError(
        'target_dsh_running',
        result?.dshProcessCount > 0
          ? `待命端仍有 ${result.dshProcessCount} 个 DSH 进程；必须先停止待命端 DSH 才能更新副本数据或提升。`
          : '无法确认待命端 DSH 进程数为 0，拒绝写入或提升。',
      )
    }
    return 0
  }

  async function saveMapping(payload, state) {
    const input = payload.mapping
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || !input.mappings || typeof input.mappings !== 'object' || Array.isArray(input.mappings)) {
      throw new ReceiverError('invalid_path_mapping_request', '路径映射请求需要 mappings 对象。')
    }
    // Keep paths derived from this standby's own DSH registry when a partial
    // save does not resubmit every workspace.
    const derivedEntries = await derivedTargetMappings(state)
    const derivedById = new Map(derivedEntries.map(entry => [entry.workspaceId, entry]))
    const workspaces = Array.isArray(state?.manifest?.workspace?.workspaces)
      ? state.manifest.workspace.workspaces
      : []
    const workspaceById = new Map(workspaces.filter(item => item && typeof item.id === 'string').map(item => [item.id, item]))
    const existing = await mappingStore.readOrNull()
    const existingById = new Map((existing?.entries ?? []).map(entry => [entry.workspaceId, entry]))
    const rawExcluded = input.excludedWorkspaceIds ?? []
    if (!Array.isArray(rawExcluded) || rawExcluded.some(id => typeof id !== 'string')) {
      throw new ReceiverError('path_mapping_invalid', 'excludedWorkspaceIds 必须是工作区 ID 字符串数组。')
    }
    for (const [workspaceId, rawTargetPath] of Object.entries(input.mappings)) {
      if (!workspaceById.has(workspaceId)) throw new ReceiverError('path_mapping_unknown_workspace', '路径映射包含当前暂存快照中不存在的工作区。')
      if (typeof rawTargetPath !== 'string') throw new ReceiverError('path_mapping_invalid', '路径映射的目标路径必须是字符串。')
    }
    for (const workspaceId of rawExcluded) {
      if (!workspaceById.has(workspaceId)) throw new ReceiverError('path_mapping_unknown_workspace', '排除列表包含当前暂存快照中不存在的工作区。')
    }
    const excludedIds = new Set(rawExcluded)
    const entries = []
    for (const workspace of workspaces) {
      if (!workspace || typeof workspace.id !== 'string') continue
      const hasSubmitted = Object.prototype.hasOwnProperty.call(input.mappings, workspace.id)
      const previous = existingById.get(workspace.id)
      entries.push({
        workspaceId: workspace.id,
        title: typeof workspace.title === 'string' ? workspace.title : '',
        sourcePath: typeof workspace.path === 'string' ? workspace.path : '',
        targetPath: hasSubmitted
          ? input.mappings[workspace.id].trim()
          : (previous?.targetPath || derivedById.get(workspace.id)?.targetPath || ''),
        excluded: excludedIds.has(workspace.id),
      })
    }
    for (const [workspaceId, entry] of existingById) {
      if (!workspaceById.has(workspaceId)) entries.push(entry)
    }
    await mappingStore.write({ entries })
    return loadMappingViewForState(state)
  }

  async function statusPayload(local, sender) {
    if (sender) {
      await alignRoleSwitchCache({
        stateDir,
        relationship: sender,
        trusted: false,
        localNodeId: localNode,
      })
    }
    const state = await receiver.readState().catch(() => null)
    const workspaceState = await readWorkspaceFilesStagingState(stateDir).catch(() => null)
    const profileState = await readProfileStagingState(stateDir).catch(() => null)
    const snapshot = sender ? await snapshotForSender(sender) : null
    const displayState = snapshot ? snapshot.usableStaging : state
    const displayWorkspace = snapshot ? snapshot.usableWorkspace : workspaceState
    const displayProfile = snapshot ? snapshot.usableProfile : profileState
    const view = await mappingView(displayState).catch(() => null)
    const freshness = sender ? await refreshFreshness(sender) : null
    const guardStatus = guard?.getStatus ? guard.getStatus() : null
    const preview = await sessionPreview.getStatus({ stagingState: state, mappingView: view }).catch(() => null)
    return {
      ok: true,
      protocol: LINK_PROTOCOL_VERSION,
      app: { name: APP_INFO.name, version: APP_INFO.version },
      receivedAt: new Date().toISOString(),
      relationship: relationshipSummary(local),
      localIsActive: local.activeNodeId === local.nodeId,
      staging: {
        ...receiver.summary(displayState),
        roleSwitchReusable: displayState?.roleSwitchReusable === true,
      },
      workspaceFiles: displayWorkspace
        ? {
            exists: true,
            updatedAt: displayWorkspace.updatedAt,
            relationship: displayWorkspace.relationship ?? null,
            roleSwitchReusable: displayWorkspace.roleSwitchReusable === true,
            summary: displayWorkspace.summary ?? null,
          }
        : { exists: false, updatedAt: null, relationship: null, roleSwitchReusable: false, summary: null },
      profile: displayProfile
        ? {
            exists: true,
            updatedAt: displayProfile.updatedAt,
            relationship: displayProfile.relationship ?? null,
            roleSwitchReusable: displayProfile.roleSwitchReusable === true,
            profile: displayProfile.profile ?? null,
            bundleId: displayProfile.bundleId ?? null,
          }
        : { exists: false, updatedAt: null, relationship: null, roleSwitchReusable: false, profile: null, bundleId: null },
      mapping: view
        ? {
            configExists: view.configExists,
            updatedAt: view.updatedAt,
            summary: view.summary,
            workspaces: view.workspaces,
          }
        : null,
      paths: describeStandbyPaths(paths),
      refresh: freshness,
      preview,
      guard: guardStatus,
      sourceDshHome: state?.source?.dshHome ?? null,
    }
  }

  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://receiver.local')
      const purpose = PURPOSE_BY_PATH.get(url.pathname)
      if (!purpose) {
        sendJson(response, 404, { error: 'not_found' })
        return
      }
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST')
        sendJson(response, 405, { error: 'method_not_allowed' })
        return
      }

      let envelope
      try {
        envelope = JSON.parse((await readRequestBody(request, maxBodyBytes)).toString('utf8'))
      } catch (error) {
        if (error instanceof ReceiverError) {
          sendJson(response, 413, { error: error.code })
          return
        }
        sendJson(response, 400, { error: 'invalid_link_request' })
        return
      }

      let opened
      try {
        opened = openLinkPayload({ key: openKey, purpose, envelope })
      } catch (error) {
        if (error instanceof LinkError) {
          sendJson(response, 400, { error: 'invalid_link_request' })
          return
        }
        throw error
      }

      let payload
      try {
        if (purpose === 'ping') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          const { local, sender } = await reconcilePayloadSender(requestPayload)
          payload = await statusPayload(local, sender)
        } else if (purpose === 'source-status') {
          const statusPayloadValue = parseJsonPayload(opened.plaintext)
          if (statusPayloadValue.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          const { local } = await reconcilePayloadSender(statusPayloadValue)
          await writePeerState({
            ...relationshipSummary(statusPayloadValue.relationship),
            heartbeat: {
              generatedAt: statusPayloadValue.generatedAt ?? null,
              activity: statusPayloadValue.activity ?? null,
              sync: statusPayloadValue.sync ?? null,
            },
          })
          payload = {
            ok: true,
            protocol: LINK_PROTOCOL_VERSION,
            relationship: relationshipSummary(local),
          }
        } else if (purpose === 'staging-state') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          const { local, sender } = await reconcilePayloadSender(requestPayload)
          const evaluation = evaluateStandbySender({ localState: local, senderState: sender })
          if (!evaluation.ok) {
            const first = evaluation.blockers[0]
            throw new ReceiverError(first?.code ?? 'relationship_blocked', first?.message ?? '发送方不是当前活动节点。')
          }
          await ensureBaselineForSender(sender)
          const state = await receiver.readState()
          const usable = state && sameRelationship(state.relationship, sender) ? state : null
          payload = {
            ok: true,
            protocol: LINK_PROTOCOL_VERSION,
            target: receiver.summary(usable),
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
        } else if (purpose === 'stage-begin' || purpose === 'profile-begin' || purpose === 'workspace-files-begin') {
          const beginPayload = parseJsonPayload(opened.plaintext)
          if (beginPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          const { sender } = await requireActiveSender(beginPayload)
          await ensureBaselineForSender(sender)
          if (purpose === 'stage-begin') {
            payload = await receiver.beginBatch(beginPayload)
            beginInbound('stage', 'stage-receive', {
              label: '接收活动节点 DSH 快照',
              message: `准备接收 ${Array.isArray(payload.uploads) ? payload.uploads.length : 0} 个上传任务`,
              total: Number.isFinite(payload.totalUploadBytes) ? payload.totalUploadBytes : null,
              unit: 'bytes',
            })
          } else if (purpose === 'profile-begin') {
            payload = await profileStore.begin({
              syncId: beginPayload.syncId,
              inventory: beginPayload.inventory,
              relationship: beginPayload.relationship ?? null,
            })
            beginInbound('profile', 'profile-receive', {
              label: '接收活动节点 Profile 快照',
              message: `准备接收 ${beginPayload.inventory?.summary?.fileCount ?? '若干'} 个文件`,
              total: Number.isFinite(beginPayload.inventory?.summary?.totalBytes) ? beginPayload.inventory.summary.totalBytes : null,
              unit: 'bytes',
            })
          } else {
            payload = await workspaceFilesStore.begin({
              syncId: beginPayload.syncId,
              manifest: beginPayload.manifest,
              relationship: beginPayload.relationship ?? null,
            })
            beginInbound('workspace', 'workspace-receive', {
              label: '接收活动节点工作区快照',
              message: `准备接收 ${Array.isArray(payload.neededDigests) ? payload.neededDigests.length : 0} 个文件对象`,
              total: Number.isFinite(payload.neededBytes) ? payload.neededBytes : null,
              unit: 'bytes',
            })
          }
        } else if (purpose === 'stage-chunk' || purpose === 'profile-chunk' || purpose === 'workspace-object-chunk') {
          await requireStandbyLocal()
          if (purpose === 'stage-chunk') {
            payload = await receiver.writeChunkPacket(opened.plaintext)
            updateInbound('stage', payload?.received ?? 0)
          } else if (purpose === 'profile-chunk') {
            payload = await profileStore.writeChunkPacket(opened.plaintext)
            updateInbound('profile', payload?.received ?? 0)
          } else {
            payload = await workspaceFilesStore.writeChunkPacket(opened.plaintext)
            updateInbound('workspace', payload?.received ?? 0)
          }
        } else if (purpose === 'stage-finish' || purpose === 'profile-finish' || purpose === 'workspace-files-finish') {
          const finishPayload = parseJsonPayload(opened.plaintext)
          if (finishPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          await requireStandbyLocal()
          if (purpose === 'stage-finish') {
            payload = await receiver.finishBatch(finishPayload)
            completeInbound('stage', {
              message: 'DSH 快照已接收并提交',
              result: { targetUpdatedAt: payload?.target?.updatedAt ?? null, sessions: payload?.target?.sessions?.count ?? null },
            })
          } else if (purpose === 'profile-finish') {
            payload = await profileStore.finish({ syncId: finishPayload.syncId })
            completeInbound('profile', {
              message: 'Profile 快照已接收并提交',
              result: { files: payload?.staged?.profile?.fileCount ?? null, bundles: payload?.staged?.profile?.bundles?.length ?? null },
            })
          } else {
            payload = await workspaceFilesStore.finish({ syncId: finishPayload.syncId })
            completeInbound('workspace', {
              message: '工作区快照已接收并提交',
              result: { files: payload?.staged?.summary?.fileCount ?? null, bytes: payload?.staged?.summary?.totalBytes ?? null },
            })
          }
        } else if (purpose === 'standby-status') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          const { local, sender } = await reconcilePayloadSender(requestPayload)
          payload = await statusPayload(local, sender)
        } else if (purpose === 'standby-mapping') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          const { sender } = await requireActiveSender(requestPayload)
          await ensureBaselineForSender(sender)
          const state = await receiver.readState()
          let view
          const saving = requestPayload.mapping !== undefined && requestPayload.mapping !== null
          await withMappingLock(async () => {
            if (saving) {
              try {
                view = await saveMapping(requestPayload, state)
              } catch (error) {
                if (error instanceof PathMappingError) throw new ReceiverError(error.code, error.message)
                throw error
              }
            } else {
              view = await loadMappingViewForState(state)
            }
          })
          if (saving) {
            await activityLog.action('path_mapping.save', '保存待命端路径映射', {
              workspaceCount: view.workspaces.length,
              mappedCount: view.summary?.mappedCount ?? 0,
              excludedCount: view.summary?.excludedCount ?? 0,
            })
          }
          payload = { ok: true, protocol: LINK_PROTOCOL_VERSION, mapping: view }
        } else if (purpose === 'standby-preview') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          await requireActiveSender(requestPayload)
          const state = await receiver.readState()
          if (!state) throw new ReceiverError('staging_missing', '待命端还没有可预览的已提交快照。')
          const view = await mappingView(state)
          const result = await sessionPreview.start({ stagingState: state, mappingView: view })
          if (result.busy) {
            throw new ReceiverError('session_preview_busy', '已有会话改写预览任务正在运行，请等待其完成。')
          }
          payload = { ok: true, protocol: LINK_PROTOCOL_VERSION, job: result.job ?? null }
        } else if (purpose === 'standby-backup') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          if (requestPayload.confirm !== true) throw new ReceiverError('backup_confirmation_required', '创建待命端备份需要显式确认。')
          await requireActiveSender(requestPayload)
          if (!dshHome) throw new ReceiverError('target_dsh_home_unconfigured', '待命端未配置 DSH 数据目录。')
          const record = await createActivationBackup({
            stateDir,
            dshHome,
            profileName: profileFolder,
            backupsRoot: paths.effective.activationBackupsDir,
            probe: probeDsh,
          })
          payload = { ok: true, protocol: LINK_PROTOCOL_VERSION, backup: record }
        } else if (purpose === 'standby-refresh-workspace-files') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          if (requestPayload.confirm !== true) throw new ReceiverError('refresh_confirmation_required', '刷新待命端工作区文件需要显式确认。')
          const { sender } = await requireActiveSender(requestPayload)
          await requireDshStopped()
          if (!dshHome) throw new ReceiverError('target_dsh_home_unconfigured', '待命端未配置 DSH 数据目录。')
          await ensureBaselineForSender(sender)
          const state = await receiver.readState()
          if (!state) throw new ReceiverError('staging_missing', '待命端还没有已提交的 DSH 快照。')
          const workspaceState = await readWorkspaceFilesStagingState(stateDir)
          if (!workspaceState) throw new ReceiverError('workspace_files_missing', '待命端还没有已提交的工作区文件快照。')
          const view = await mappingView(state)
          const freshness = await refreshFreshness(sender)
          const operation = operations.start('standby-refresh-workspace-files', {
            label: '刷新待命端工作区文件',
            message: '写入映射目录并保留覆盖前备份',
            unit: 'files',
            total: null,
          })
          try {
            if (freshness.parts.workspaceFiles) {
              payload = {
                ok: true,
                protocol: LINK_PROTOCOL_VERSION,
                result: {
                  skipped: true,
                  reason: 'already_fresh',
                  addedFiles: 0,
                  overwrittenFiles: 0,
                  unchangedFiles: workspaceState.summary?.fileCount ?? 0,
                  bytesWritten: 0,
                },
              }
              operation.complete({ message: '待命端工作区活动数据已是最新，跳过写入', result: payload.result })
            } else {
              if (!await readActivationBackup(stateDir)) {
              await createActivationBackup({
                stateDir,
                dshHome,
                profileName: profileFolder,
                backupsRoot: paths.effective.activationBackupsDir,
                probe: probeDsh,
              })
              }
              const record = await applyWorkspaceFilePlan({
                stateDir,
                mappingView: view,
                objectsRoot: path.join(paths.effective.workspaceFilesStagingDir, 'objects'),
                backupsRoot: paths.effective.activationBackupsDir,
                confirm: true,
                probe: probeDsh,
              })
              await recordRefreshPart(sender, 'workspaceFiles', workspaceState.updatedAt, view?.updatedAt ?? null)
              await activityLog.action('standby.refresh_workspace', '刷新待命端工作区文件', {
                addedFiles: record.addedFiles,
                overwrittenFiles: record.overwrittenFiles,
                unchangedFiles: record.unchangedFiles,
                bytesWritten: record.bytesWritten,
                backupName: record.backupName,
              })
              payload = {
                ok: true,
                protocol: LINK_PROTOCOL_VERSION,
                result: {
                  addedFiles: record.addedFiles,
                  overwrittenFiles: record.overwrittenFiles,
                  unchangedFiles: record.unchangedFiles,
                  bytesWritten: record.bytesWritten,
                  backupName: record.backupName,
                },
              }
              operation.complete({ message: '待命端工作区文件已刷新', result: payload.result })
            }
          } catch (error) {
            operation.fail(error)
            throw error
          }
        } else if (purpose === 'standby-refresh-dsh-data') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          if (requestPayload.confirm !== true) throw new ReceiverError('refresh_confirmation_required', '刷新待命端 DSH 数据需要显式确认。')
          const { sender } = await requireActiveSender(requestPayload)
          await requireDshStopped()
          await ensureBaselineForSender(sender)
          if (!dshHome) throw new ReceiverError('target_dsh_home_unconfigured', '待命端未配置 DSH 数据目录。')
          const state = await receiver.readState()
          if (!state) throw new ReceiverError('staging_missing', '待命端还没有已提交的 DSH 快照。')
          const view = await mappingView(state)
          const freshness = await refreshFreshness(sender)
          const operation = operations.start('standby-refresh-dsh-data', {
            label: '刷新待命端 DSH 数据',
            message: '增量写入变化的会话、附件与 workspace.json',
            unit: 'steps',
            total: null,
          })
          try {
            let record = null
            const skippedDshData = freshness.parts.dshData === true
            if (!skippedDshData) {
              if (!await readActivationBackup(stateDir)) {
                await createActivationBackup({
                  stateDir,
                  dshHome,
                  profileName: profileFolder,
                  backupsRoot: paths.effective.activationBackupsDir,
                  probe: probeDsh,
                })
              }
              record = await applyActivationDshData({
                stateDir,
                stagingDir: paths.effective.stagingDir,
                dshHome,
                stagingState: state,
                mappingView: view,
                confirm: true,
                probe: probeDsh,
              })
              await recordRefreshPart(sender, 'dshData', state.updatedAt, view?.updatedAt ?? null)
            }
            const profileState = await readProfileStagingState(stateDir).catch(() => null)
            let profileInstalled = false
            let profileSkipped = true
            if (profileState && sameRelationship(profileState.relationship, sender)) {
              if (freshness.parts.profile) {
                profileSkipped = true
              } else {
                await installStagedProfile({
                  stateDir,
                  dshHome,
                  profileName: profileFolder,
                  profileStagingRoot: paths.effective.profileStagingDir,
                  backupRoot: paths.effective.activationBackupsDir,
                  probe: probeDsh,
                })
                await recordRefreshPart(sender, 'profile', profileState.updatedAt)
                profileInstalled = true
                profileSkipped = false
              }
            }
            const backupName = record?.backupName ?? (await readActivationBackup(stateDir))?.backupName ?? null
            await activityLog.action('standby.refresh_dsh', '刷新待命端 DSH 数据', {
              runId: record?.runId ?? null,
              sessions: record?.sessions ?? 0,
              sessionsUnchanged: record?.sessionsUnchanged ?? 0,
              sessionsSkipped: record?.sessionsSkipped ?? 0,
              workspaces: record?.workspaces ?? 0,
              skippedDshData,
              profileInstalled,
              profileSkipped,
              backupName,
            })
            payload = {
              ok: true,
              protocol: LINK_PROTOCOL_VERSION,
              result: {
                skippedDshData,
                runId: record?.runId ?? null,
                sessions: record?.sessions ?? 0,
                sessionsUnchanged: record?.sessionsUnchanged ?? 0,
                sessionsSkipped: record?.sessionsSkipped ?? 0,
                attachmentsAdded: record?.attachmentsAdded ?? 0,
                attachmentsUnchanged: record?.attachmentsUnchanged ?? 0,
                workspaces: record?.workspaces ?? 0,
                profileInstalled,
                profileSkipped,
                backupName,
              },
            }
            operation.complete({
              message: skippedDshData
                ? (profileInstalled ? '待命端 DSH 数据已是最新，仅安装更新的 Profile' : '待命端 DSH 与 Profile 活动数据已是最新，跳过写入')
                : '待命端 DSH 数据已按变化增量刷新',
              result: payload.result,
            })
          } catch (error) {
            operation.fail(error)
            throw error
          }
        } else if (purpose === 'standby-backups') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          await requireActiveSender(requestPayload)
          if (requestPayload.action === 'cleanup') {
            if (requestPayload.confirm !== true) throw new ReceiverError('backup_cleanup_confirmation_required', '清理待命端旧备份需要显式确认。')
            const result = await cleanupTargetBackups({
              stateDir,
              targets: requestPayload.targets ?? [],
              confirm: true,
              acknowledgeArchived: requestPayload.acknowledgeArchived === true,
              backupsRoot: paths.effective.activationBackupsDir,
            })
            await activityLog.action('backup.cleanup', '清理待命端旧备份', {
              deleted: result.deleted.map(item => ({ kind: item.kind, name: item.name, bytes: item.bytes })),
              freedBytes: result.freedBytes,
              freedFiles: result.freedFiles,
            })
            payload = { ok: true, protocol: LINK_PROTOCOL_VERSION, result }
          } else {
            payload = {
              ok: true,
              protocol: LINK_PROTOCOL_VERSION,
              inventory: await inspectTargetBackups(stateDir, { backupsRoot: paths.effective.activationBackupsDir }),
            }
          }
        } else if (purpose === 'promotion-commit') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          if (requestPayload.confirm !== true) throw new ReceiverError('promotion_confirmation_required', '提升待命节点需要显式确认。')
          const { local, sender } = await reconcilePayloadSender(requestPayload)
          if (local.activeNodeId === local.nodeId) {
            throw new ReceiverError('promotion_receiver_not_standby', '本机已经是活动节点，无需提升。')
          }
          if (sender.activeNodeId !== sender.nodeId) {
            throw new ReceiverError('promotion_sender_not_active', '发起提升的节点当前不是活动节点。')
          }
          const pairCheck = evaluateRelationshipPair(local, sender)
          if (!pairCheck.ok) {
            const first = pairCheck.blockers[0]
            throw new ReceiverError(first?.code ?? 'promotion_relationship_blocked', first?.message ?? '两端关系状态不一致，拒绝提升。')
          }
          const freshness = await refreshFreshness(sender)
          const dshProcessCount = await requireDshStopped()
          let accepted
          try {
            accepted = acceptPromotion({
              receiverState: local,
              senderState: sender,
              promotion: requestPayload.promotion ?? null,
              dshProcessCount,
              standbyFresh: freshness.fresh,
            })
          } catch (error) {
            throw new ReceiverError(error.code ?? 'promotion_rejected', error.message)
          }
          const written = await relationshipStore.write(accepted)
          // The former standby cache now becomes this active node's local
          // mirror baseline. Re-key it to the sender view receivers will use
          // for this node and let the next final sync reuse the mirrored
          // Profile without uploading it again.
          const cacheAlignment = await alignRoleSwitchCache({
            stateDir,
            relationship: written,
            trusted: true,
            localNodeId: localNode,
          })
          const cacheStateForMapping = await receiver.readState().catch(() => null)
          const mappingForAlignment = cacheStateForMapping
            ? await mappingView(cacheStateForMapping).catch(() => null)
            : null
          const cacheRealignment = await realignStagingCacheForRoleSwitch({
            stateDir,
            stagingDir: paths.effective.stagingDir,
            mappingView: mappingForAlignment,
            sender: written,
          })
          const promotedProfile = await preparePromotedProfileBaseline({
            stateDir,
            dshHome,
            profileName: profileFolder,
          }).catch(() => null)
          await activityLog.action('relationship.promote', `待命节点提升为 active（epoch ${written.epoch}）`, {
            previousActiveNodeId: sender.nodeId,
            activeNodeId: written.activeNodeId,
            epoch: written.epoch,
            refresh: freshness.parts,
            cacheAlignment,
            cacheRealignment,
            profileBaselinePrepared: Boolean(promotedProfile),
          })
          payload = {
            ok: true,
            protocol: LINK_PROTOCOL_VERSION,
            relationship: relationshipSummary(written),
            guard: guard?.checkNow ? await guard.checkNow().catch(() => null) : null,
          }
        } else {
          throw new ReceiverError('unsupported_endpoint', '不支持的链路端点。')
        }
      } catch (error) {
        if (purpose === 'stage-begin' || purpose === 'stage-chunk' || purpose === 'stage-finish') failInbound('stage', error)
        if (purpose === 'profile-begin' || purpose === 'profile-chunk' || purpose === 'profile-finish') failInbound('profile', error)
        if (purpose === 'workspace-files-begin' || purpose === 'workspace-object-chunk' || purpose === 'workspace-files-finish') failInbound('workspace', error)
        if (error instanceof ReceiverError || error instanceof ProfileSyncError
          || error instanceof WorkspaceFilesSyncError || error instanceof WorkspaceFilesApplyError
          || error instanceof ActivationApplyError || error instanceof ActivationBackupError
          || error instanceof PathMappingError || error instanceof BackupCleanupError
          || error instanceof ProfileInstallError || error instanceof RelationshipError) {
          await activityLog.action('link_request_failed', '待命端处理链路请求失败', {
            purpose,
            code: error.code,
            message: error.message,
          }).catch(() => {})
          payload = { ok: false, error: { code: error.code, message: error.message } }
        } else {
          console.error('[dsh-warm-standby] receiver failed:', error?.message ?? error)
          payload = { ok: false, error: { code: 'internal_error', message: '待命端处理失败。' } }
        }
      }

      const reply = sealLinkPayload({
        key: sealKey,
        purpose,
        id: opened.id,
        plaintext: Buffer.from(JSON.stringify(payload), 'utf8'),
      })
      sendJson(response, 200, reply)
    } catch (error) {
      console.error('[dsh-warm-standby] receiver request failed:', error?.message ?? error)
      if (!response.headersSent) sendJson(response, 500, { error: 'internal_error' })
      else response.destroy()
    }
  })
}
