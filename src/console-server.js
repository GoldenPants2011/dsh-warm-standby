import { createReadStream } from 'node:fs'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_INFO } from './app-info.js'
import { replaceFileWithRetry } from './atomic-file.js'
import { getActivityLogger } from './activity-log.js'
import {
  createAutoSyncController,
  AutoSyncError,
  readAutoSyncWorkspaces,
  sourceActivitySnapshot,
} from './auto-sync.js'
import { detectEnvironment } from './environment.js'
import { createDshSessionActivityDetector } from './dsh-session-activity.js'
import { LinkError } from './link-crypto.js'
import { createLinkClientFromFile } from './link-client.js'
import { buildInventoryManifest } from './manifest.js'
import { PATH_MAPPING_FILE } from './path-mapping.js'
import { createOperationTracker } from './operation-progress.js'
import { probeTargetSystem } from './process-probe.js'
import {
  evaluateRelationshipPair,
  isActiveNode,
  planRelationshipReconciliation,
  relationshipSummary,
} from './relationship.js'
import { syncToStaging } from './staging-sync.js'
import { readStagingState } from './staging-engine.js'
import { resolveStandbyPaths, describeStandbyPaths } from './standby-paths.js'
import {
  activeSenderRelationship,
  alignRoleSwitchCache,
  LocalMirrorLinkClient,
  realignStagingCacheForRoleSwitch,
} from './role-switch-cache.js'
import { scanWorkspaceFiles } from './workspace-files.js'
import {
  computeProfileSourceSignature,
  ProfileSyncError,
  readProfileStagingState,
  readProfileSyncSignature,
  syncProfileToTarget,
  writeProfileSyncSignature,
} from './profile-sync.js'
import {
  buildWorkspaceFileManifest,
  readWorkspaceFilesSelection,
  readWorkspaceFilesStagingState,
  syncWorkspaceFilesToTarget,
  writeWorkspaceFilesSelection,
  WorkspaceFilesSyncError,
} from './workspace-files-sync.js'
import { completePromotionOnSender, createPromotionIntent } from './relationship.js'

const defaultPublicDir = fileURLToPath(new URL('../public/', import.meta.url))

const STATIC_ROUTES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/console.js', 'console.js'],
  ['/styles.css', 'styles.css'],
])

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
])

const DEFAULT_ALLOWED_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]']
const FINAL_SYNC_FILE = 'final-sync.json'
const FINAL_SYNC_SCHEMA = 'dsh-warm-standby/final-sync@1'

function normalizeHostname(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function applyCommonHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '))
}

function sendJson(response, statusCode, body) {
  const payload = Buffer.from(JSON.stringify(body))
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
  })
  response.end(payload)
}

function sendText(response, statusCode, text) {
  const payload = Buffer.from(text, 'utf8')
  response.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': payload.length,
  })
  response.end(payload)
}

function readRequestBody(request, limitBytes = 64 * 1024) {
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
      if (tooLarge) reject(Object.assign(new Error('请求体超过限制。'), { code: 'payload_too_large' }))
      else resolve(Buffer.concat(chunks))
    })
    request.on('error', reject)
  })
}

function sendFailure(response, statusCode, error) {
  sendJson(response, statusCode, {
    error: error?.code ?? 'internal_error',
    message: error?.message ?? String(error),
    ...(Array.isArray(error?.issues) ? { issues: error.issues } : {}),
  })
}

function formatBytesShort(bytes) {
  if (!Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[index]}`
}

function progressDetail(patch) {
  if (!patch || typeof patch !== 'object') return ''
  if (patch.unit === 'bytes' && Number.isFinite(patch.completed) && Number.isFinite(patch.total)) {
    if (patch.total <= 0) return ''
    return `（${formatBytesShort(patch.completed)} / ${formatBytesShort(patch.total)}）`
  }
  if (Number.isFinite(patch.completed) && Number.isFinite(patch.total) && patch.total > 0) {
    return `（${patch.completed} / ${patch.total} ${patch.unit ?? ''}）`
  }
  return ''
}

function compactSnapshotSyncResult(result) {
  if (!result) return null
  return {
    dsh: {
      sessions: result.staging?.sessions ?? null,
      unchanged: result.staging?.unchanged === true,
      uploadedBytes: result.staging?.uploadedBytes ?? 0,
      uploadedItems: result.staging?.uploadedItems ?? result.staging?.uploaded?.count ?? 0,
    },
    workspaceFiles: {
      files: result.workspaceFiles?.files ?? 0,
      uploadedObjects: result.workspaceFiles?.uploadedObjects ?? 0,
      uploadedBytes: result.workspaceFiles?.uploadedBytes ?? 0,
    },
    profile: result.profile
      ? {
          files: result.profile.files ?? 0,
          bytes: result.profile.bytes ?? 0,
          bundles: result.profile.bundles ?? 0,
          skipped: result.profile.skipped === true,
        }
      : null,
  }
}

function describeWorkspaceActivityRefresh(result) {
  if (!result) return '未返回结果'
  if (result.skipped === true) return '已是最新，跳过'
  const added = result.addedFiles ?? 0
  const overwritten = result.overwrittenFiles ?? 0
  const unchanged = result.unchangedFiles ?? 0
  return `已写入 ${added + overwritten} 个文件（新增 ${added}、覆盖 ${overwritten}、未变化 ${unchanged}）`
}

function describeDshActivityRefresh(result) {
  if (!result) return '未返回结果'
  const parts = []
  if (result.skippedDshData === true) parts.push('DSH 数据已是最新，跳过')
  else {
    const changed = result.sessions ?? 0
    const unchanged = result.sessionsUnchanged ?? 0
    parts.push(`会话写入 ${changed} 个${unchanged ? `（未变化 ${unchanged} 个）` : ''}`)
  }
  if (result.profileInstalled === true) parts.push('Profile 已安装')
  else if (result.profileSkipped === true) parts.push('Profile 已是最新，跳过')
  return parts.join('；') || '已是最新'
}

async function readFinalSyncRecord(stateDir) {
  try {
    const parsed = JSON.parse((await readFile(path.join(path.resolve(stateDir), FINAL_SYNC_FILE), 'utf8')).replace(/^\uFEFF/, ''))
    if (!parsed || parsed.schema !== FINAL_SYNC_SCHEMA) return null
    return parsed
  } catch {
    return null
  }
}

async function writeFinalSyncRecord(stateDir, record) {
  const file = path.join(path.resolve(stateDir), FINAL_SYNC_FILE)
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await replaceFileWithRetry(temporary, file)
}

export function createNodeConsole({
  stateDir,
  nodeId,
  relationshipStore,
  peerUrl,
  linkKeyFile,
  linkChunkBytes = null,
  dshHome = null,
  dshExecutable = null,
  profile = null,
  detectionOptions = {},
  publicDir = defaultPublicDir,
  allowedHosts = DEFAULT_ALLOWED_HOSTS,
  systemProbe = null,
  autoSync = false,
  guard = null,
} = {}) {
  if (!stateDir) throw new Error('stateDir is required')
  if (!nodeId) throw new Error('nodeId is required')
  if (!relationshipStore) throw new Error('relationshipStore is required')
  const allowed = new Set(allowedHosts.map(host => host.toLowerCase()))
  const effectiveStateDir = path.resolve(stateDir)
  const attachmentHashCache = new Map()
  const workspaceFileHashCache = new Map()
  let manifestInFlight = null
  let stagingSyncInFlight = null
  let profileSyncInFlight = null
  let workspaceSyncInFlight = null
  let finalSyncInFlight = null
  let handoverInFlight = false
  const operations = createOperationTracker()
  const standbyPaths = resolveStandbyPaths({ stateDir: effectiveStateDir, side: 'node' })
  const activityLog = getActivityLogger({
    stateDir: effectiveStateDir,
    app: 'node',
    logsDir: standbyPaths.effective.logsDir,
  })
  const effectiveDshHome = path.resolve(
    dshHome ?? detectionOptions.dshHome ?? detectionOptions.env?.DSH_HOME ?? path.join(os.homedir(), '.dsh'),
  )
  const probe = systemProbe ?? probeTargetSystem
  const peerBaseUrl = peerUrl ?? null
  let peerCache = { status: null, checkedAt: null, error: null, checkedAtMs: 0 }
  let peerRefreshInFlight = null

  const effectiveDetection = {
    ...detectionOptions,
    dshHome: effectiveDshHome,
    ...(profile ? { profile } : {}),
    env: {
      ...(detectionOptions.env ?? process.env),
      ...(dshExecutable ? { DSH_NODE_EXECUTABLE: path.resolve(dshExecutable) } : {}),
    },
  }

  const currentManifest = (onProgress = null) => {
    if (!manifestInFlight) {
      manifestInFlight = buildInventoryManifest({
        ...effectiveDetection,
        ...(typeof onProgress === 'function' ? { onProgress } : {}),
        hashCache: attachmentHashCache,
      }).finally(() => {
        manifestInFlight = null
      })
    }
    return manifestInFlight
  }

  const createPeerClient = async (options = {}) => {
    if (!peerBaseUrl) throw new LinkError('peer_not_configured', '尚未配置对端接收端地址。')
    return createLinkClientFromFile({
      baseUrl: peerBaseUrl,
      keyFile: linkKeyFile,
      localNode: nodeId,
      ...(Number.isInteger(linkChunkBytes) && linkChunkBytes > 0 ? { chunkBytes: linkChunkBytes } : {}),
      ...options,
    })
  }

  const createLocalMirrorClient = () => new LocalMirrorLinkClient({
    stateDir: effectiveStateDir,
    paths: standbyPaths.effective,
    ...(Number.isInteger(linkChunkBytes) && linkChunkBytes > 0 ? { chunkBytes: linkChunkBytes } : {}),
  })

  const alignLocalMirrorForActive = async local => {
    await alignRoleSwitchCache({
      stateDir: effectiveStateDir,
      relationship: activeSenderRelationship(relationshipSummary(local)),
      trusted: true,
      localNodeId: nodeId,
    })
  }

  const isOperationInFlight = () => Boolean(
    stagingSyncInFlight || profileSyncInFlight || workspaceSyncInFlight || finalSyncInFlight || handoverInFlight,
  )

  const probeLocalDsh = () => probe({ ...(dshExecutable ? { dshExecutable } : {}) })

  async function requireLocalActive({ noHandover = false } = {}) {
    let local
    try {
      local = await relationshipStore.ensure()
    } catch (error) {
      throw Object.assign(new Error(error.message), { code: error.code ?? 'relationship_unavailable', statusCode: 409 })
    }
    if (!isActiveNode(local)) {
      throw Object.assign(new Error('本机当前是待命节点；只有活动节点可以执行控制操作。'), { code: 'node_not_active', statusCode: 409 })
    }
    if (handoverInFlight || (noHandover && local.handover)) {
      throw Object.assign(new Error('目前有进行中的计划内提升；请等待完成或先取消。'), { code: 'handover_in_progress', statusCode: 409 })
    }
    return local
  }

  async function requireDshStoppedLocal() {
    let result
    try {
      result = await probeLocalDsh()
    } catch (error) {
      throw Object.assign(new Error(`无法确认本机 DSH 是否停止：${error.message}`), { code: 'process_probe_failed', statusCode: 409 })
    }
    if (!result || result.dshProcessCount !== 0) {
      throw Object.assign(
        new Error(result?.dshProcessCount > 0
          ? `本机仍有 ${result.dshProcessCount} 个 DSH 进程；请先停止活动节点 DSH，再做最终同步或提升。`
          : '无法确认本机 DSH 进程数为 0，拒绝最终同步或提升。'),
        { code: 'active_dsh_running', statusCode: 409 },
      )
    }
    return 0
  }

  async function reconcileFromPeer(peerRelationship) {
    if (!peerRelationship) return null
    const local = await relationshipStore.ensure()
    const plan = planRelationshipReconciliation(local, peerRelationship)
    if (plan.adopted) {
      const written = await relationshipStore.write(plan.state)
      await alignRoleSwitchCache({
        stateDir: effectiveStateDir,
        relationship: activeSenderRelationship(relationshipSummary(written)),
        trusted: true,
        localNodeId: nodeId,
      })
      await activityLog.action('relationship.adopt_promotion', '采用对端已提交的计划内提升结果', {
        activeNodeId: written.activeNodeId,
        epoch: written.epoch,
      })
      return { local: written, plan }
    }
    return { local: plan.state, plan }
  }

  async function refreshPeerStatus({ timeoutMs = 4000 } = {}) {
    if (!peerBaseUrl) {
      peerCache = { status: null, checkedAt: new Date().toISOString(), error: { code: 'peer_not_configured', message: '尚未配置对端接收端地址。' }, checkedAtMs: Date.now() }
      return peerCache
    }
    if (peerRefreshInFlight) return peerRefreshInFlight
    peerRefreshInFlight = (async () => {
      try {
        const local = await relationshipStore.ensure()
        const client = await createPeerClient({ timeoutMs })
        const status = await client.ping({ relationship: relationshipSummary(local) })
        await reconcileFromPeer(status?.relationship ?? null)
        peerCache = { status, checkedAt: new Date().toISOString(), error: null, checkedAtMs: Date.now() }
        return peerCache
      } catch (error) {
        peerCache = {
          ...peerCache,
          checkedAt: new Date().toISOString(),
          error: { code: error?.code ?? 'peer_unreachable', message: error?.message ?? String(error) },
          checkedAtMs: Date.now(),
        }
        return peerCache
      } finally {
        peerRefreshInFlight = null
      }
    })()
    return peerRefreshInFlight
  }

  async function readPeerStateFile() {
    try {
      const { readFile } = await import('node:fs/promises')
      const parsed = JSON.parse((await readFile(path.join(effectiveStateDir, 'peer-state.json'), 'utf8')).replace(/^\uFEFF/, ''))
      return parsed?.relationship ?? null
    } catch {
      return null
    }
  }

  async function readLocalStandbySnapshot(local) {
    const staging = await readStagingState({
      stateDir: effectiveStateDir,
      stagingDir: standbyPaths.effective.stagingDir,
    }).catch(() => null)
    const workspaceState = await readWorkspaceFilesStagingState(effectiveStateDir).catch(() => null)
    const profileState = await readProfileStagingState(effectiveStateDir).catch(() => null)
    const matches = record => Boolean(record?.relationship
      && record.relationship.relationshipId === local.relationshipId
      && record.relationship.nodeId === local.activeNodeId
      && record.relationship.epoch === local.epoch)
    const usableStaging = matches(staging) ? staging : null
    const usableWorkspace = matches(workspaceState) ? workspaceState : null
    const usableProfile = matches(profileState) ? profileState : null
    let refreshRecord = null
    try {
      const parsed = JSON.parse((await readFile(path.join(effectiveStateDir, 'standby-refresh.json'), 'utf8')).replace(/^\uFEFF/, ''))
      if (parsed?.schema === 'dsh-warm-standby/standby-refresh@1') refreshRecord = parsed
    } catch {}
    const relationshipMatches = Boolean(refreshRecord
      && refreshRecord.relationshipId === local.relationshipId
      && refreshRecord.activeNodeId === local.activeNodeId
      && refreshRecord.epoch === local.epoch)
    let mappingUpdatedAt = null
    try {
      const mapping = JSON.parse((await readFile(path.join(effectiveStateDir, PATH_MAPPING_FILE), 'utf8')).replace(/^\uFEFF/, ''))
      if (typeof mapping?.updatedAt === 'string') mappingUpdatedAt = mapping.updatedAt
    } catch {}
    const parts = {
      workspaceFiles: Boolean(relationshipMatches && usableWorkspace
        && refreshRecord.parts?.workspaceFiles?.updatedAt === usableWorkspace.updatedAt
        && (refreshRecord.parts?.workspaceFiles?.mappingUpdatedAt ?? null) === mappingUpdatedAt),
      dshData: Boolean(relationshipMatches && usableStaging
        && refreshRecord.parts?.dshData?.updatedAt === usableStaging.updatedAt
        && (refreshRecord.parts?.dshData?.mappingUpdatedAt ?? null) === mappingUpdatedAt),
      profile: !usableProfile
        || Boolean(relationshipMatches && refreshRecord.parts?.profile?.updatedAt === usableProfile.updatedAt),
    }
    return {
      staging: usableStaging
        ? {
            exists: true,
            updatedAt: usableStaging.updatedAt,
            relationship: usableStaging.relationship ?? null,
            sessions: { count: usableStaging.manifest?.sessions?.count ?? 0 },
            attachments: { counts: usableStaging.manifest?.attachments?.counts ?? null },
          }
        : { exists: false, updatedAt: null, relationship: null, sessions: null, attachments: null },
      workspaceFiles: usableWorkspace
        ? {
            exists: true,
            updatedAt: usableWorkspace.updatedAt,
            relationship: usableWorkspace.relationship ?? null,
            summary: usableWorkspace.summary ?? null,
          }
        : { exists: false, updatedAt: null, relationship: null, summary: null },
      profile: usableProfile
        ? {
            exists: true,
            updatedAt: usableProfile.updatedAt,
            relationship: usableProfile.relationship ?? null,
            profile: usableProfile.profile ?? null,
            bundleId: usableProfile.bundleId ?? null,
          }
        : { exists: false, updatedAt: null, relationship: null, profile: null, bundleId: null },
      refresh: {
        fresh: parts.workspaceFiles && parts.dshData && parts.profile,
        relationshipMatches,
        parts,
        refresh: relationshipMatches ? refreshRecord : null,
      },
    }
  }

  async function buildStatus() {
    const local = await relationshipStore.ensure()
    if (peerBaseUrl && Date.now() - peerCache.checkedAtMs > 2000) {
      if (!peerCache.checkedAtMs) await refreshPeerStatus({ timeoutMs: 3000 })
      else void refreshPeerStatus().catch(() => {})
    }
    const peerState = peerCache.status?.relationship ?? peerCache.status?.relationship ?? await readPeerStateFile()
    const pair = peerState ? evaluateRelationshipPair(local, peerState) : null
    const localActive = isActiveNode(local)
    const handover = local.handover ?? null
    const blockers = [...(pair?.blockers ?? [])]
    if (peerCache.error && !peerCache.status) {
      blockers.push({ code: 'peer_offline', message: `对端当前不可达：${peerCache.error.message}` })
    }
    if (handover) {
      blockers.push({
        code: 'handover_pending',
        message: `提升目标 ${handover.toNodeId}（epoch ${handover.toEpoch}）进行中；请完成提升或取消。`,
      })
    }
    let environment = null
    try {
      environment = await detectEnvironment(effectiveDetection)
    } catch {}
    return {
      ok: true,
      app: APP_INFO,
      serverTime: new Date().toISOString(),
      nodeId,
      nodeLabel: nodeId === 'source' ? '节点 A' : '节点 B',
      peerNodeId: nodeId === 'source' ? 'target' : 'source',
      peerUrl: peerBaseUrl,
      local: relationshipSummary(local),
      localIsActive: localActive,
      canControl: localActive && !handover && (!pair || pair.ok),
      activeNodeId: local.activeNodeId,
      epoch: local.epoch,
      handover,
      pair: pair
        ? { ok: pair.ok, adopt: pair.adopt, blockers: pair.blockers }
        : { ok: null, blockers: peerState ? [] : [{ code: 'peer_relationship_unknown', message: '尚未取得对端关系状态。' }] },
      blockers,
      peer: {
        online: Boolean(peerCache.status),
        relationship: peerState ? relationshipSummary(peerState) : null,
        status: peerCache.status,
        checkedAt: peerCache.checkedAt,
        error: peerCache.error,
      },
      guard: guard?.getStatus ? guard.getStatus() : null,
      finalSync: await readFinalSyncRecord(effectiveStateDir),
      localStandby: await readLocalStandbySnapshot(local),
      autoSync: autoSyncController.getStatus(),
      localPaths: describeStandbyPaths(standbyPaths),
      environment,
      selection: await readWorkspaceFilesSelection(effectiveStateDir).catch(() => null),
    }
  }

  async function sendPeerStatus() {
    await refreshPeerStatus()
    return peerCache.status
  }

  async function performStagingSync({ local, onProgress = null, manifest = null } = {}) {
    const current = manifest ?? await currentManifest(patch => onProgress?.({ message: `生成活动节点清单：${patch?.message ?? '扫描中'}` }))
    if (!current?.ready) {
      throw Object.assign(
        new Error(`当前活动节点清单尚未就绪：${current?.issues?.[0]?.message ?? '存在阻断项'}`),
        { code: 'manifest_not_ready', statusCode: 409 },
      )
    }
    const client = await createPeerClient()
    const result = await syncToStaging({
      currentManifest: current,
      client,
      relationship: relationshipSummary(local),
      onProgress,
    })
    onProgress?.({ phase: 'mirror', message: '写入活动节点本地缓存镜像（DSH 快照）' })
    await alignLocalMirrorForActive(local)
    let mirrorResult
    try {
      mirrorResult = await syncToStaging({
        currentManifest: current,
        client: createLocalMirrorClient(),
        relationship: relationshipSummary(local),
      })
    } catch (error) {
      throw Object.assign(
        new Error(`对端 DSH 快照已同步，但活动节点本地缓存镜像写入失败：${error.message}`),
        { code: 'local_cache_mirror_failed', statusCode: 500, cause: error },
      )
    }
    return {
      manifest: current,
      result: {
        ...result,
        localMirror: {
          synced: mirrorResult.synced === true,
          unchanged: mirrorResult.unchanged === true,
          uploadedBytes: mirrorResult.uploaded?.bytes ?? 0,
          uploadedItems: mirrorResult.uploaded?.count ?? 0,
          updatedAt: mirrorResult.target?.updatedAt ?? null,
        },
      },
    }
  }

  async function performWorkspaceSync({ local, manifest = null, onProgress = null } = {}) {
    const current = manifest ?? await currentManifest()
    const selection = await readWorkspaceFilesSelection(effectiveStateDir)
    const client = await createPeerClient()
    const params = {
      workspaces: Array.isArray(current?.workspace?.workspaces) ? current.workspace.workspaces : [],
      selectedOptionals: selection?.selectedOptionals ?? [],
      excludedWorkspaceIds: selection?.excludedWorkspaceIds ?? [],
      relationship: relationshipSummary(local),
    }
    const result = await syncWorkspaceFilesToTarget({
      ...params,
      client,
      onProgress,
      hashCache: workspaceFileHashCache,
    })
    onProgress?.({ phase: 'mirror', message: '写入活动节点本地缓存镜像（工作区文件对象）' })
    await alignLocalMirrorForActive(local)
    let mirrorResult
    try {
      mirrorResult = await syncWorkspaceFilesToTarget({
        ...params,
        client: createLocalMirrorClient(),
        hashCache: workspaceFileHashCache,
      })
    } catch (error) {
      throw Object.assign(
        new Error(`对端工作区快照已同步，但活动节点本地缓存镜像写入失败：${error.message}`),
        { code: 'local_cache_mirror_failed', statusCode: 500, cause: error },
      )
    }
    return {
      ...result,
      localMirror: {
        uploadedObjects: mirrorResult.uploadedObjects ?? 0,
        uploadedBytes: mirrorResult.uploadedBytes ?? 0,
        updatedAt: mirrorResult.staged?.updatedAt ?? null,
      },
    }
  }

  async function performProfileSync({ local, onProgress = null, useSignature = false } = {}) {
    const environment = await detectEnvironment(effectiveDetection)
    const profileDir = environment?.dsh?.profileDir
    if (typeof profileDir !== 'string' || !profileDir) {
      throw Object.assign(new Error('活动节点 Profile 目录不可用，无法同步 Profile。'), { code: 'profile_dir_missing', statusCode: 409 })
    }
    const client = await createPeerClient()
    let signature = null
    if (useSignature) {
      signature = await computeProfileSourceSignature({ profileDir })
      const previous = await readProfileSyncSignature(effectiveStateDir)
      const peerProfile = peerCache.status?.profile ?? null
      const signatureMatches = previous?.signature === signature.signature
        && previous.profileFolder === signature.profileFolder
      if (signatureMatches
        && typeof previous.bundleId === 'string' && previous.bundleId
        && peerProfile?.exists === true
        && peerProfile.bundleId === previous.bundleId) {
        onProgress?.({ phase: 'profile', message: 'Profile 未变化，复用待命端已有快照' })
        return {
          synced: false,
          unchanged: true,
          skipped: true,
          syncId: null,
          files: signature.files,
          bytes: signature.bytes,
          bundles: signature.bundles,
          chunks: 0,
          staged: null,
        }
      }
      // This record was written when this node was promoted and its profile
      // had just been installed from the old active's mirrored Profile. The
      // signature still matches, so bind it to whatever bundle id the now
      // standby (old active) mirror exposes and skip the upload.
      if (signatureMatches
        && previous.awaitingPeerBundle === true
        && peerProfile?.exists === true
        && typeof peerProfile.bundleId === 'string' && peerProfile.bundleId) {
        await writeProfileSyncSignature(effectiveStateDir, {
          ...previous,
          bundleId: peerProfile.bundleId,
          awaitingPeerBundle: false,
          updatedAt: new Date().toISOString(),
        })
        onProgress?.({ phase: 'profile', message: 'Profile 未变化，复用待命端已有镜像快照' })
        return {
          synced: false,
          unchanged: true,
          skipped: true,
          syncId: null,
          files: signature.files,
          bytes: signature.bytes,
          bundles: signature.bundles,
          chunks: 0,
          staged: null,
        }
      }
    }
    const result = await syncProfileToTarget({
      profileDir,
      client,
      relationship: relationshipSummary(local),
      onProgress,
    })
    onProgress?.({ phase: 'profile', message: '写入活动节点本地缓存镜像（Profile）' })
    await alignLocalMirrorForActive(local)
    let mirrorResult
    try {
      mirrorResult = await syncProfileToTarget({
        profileDir,
        client: createLocalMirrorClient(),
        relationship: relationshipSummary(local),
      })
    } catch (error) {
      throw Object.assign(
        new Error(`对端 Profile 已同步，但活动节点本地缓存镜像写入失败：${error.message}`),
        { code: 'local_cache_mirror_failed', statusCode: 500, cause: error },
      )
    }
    if (useSignature && signature) {
      await writeProfileSyncSignature(effectiveStateDir, {
        signature: signature.signature,
        profileFolder: signature.profileFolder,
        files: signature.files,
        bytes: signature.bytes,
        bundles: signature.bundles,
        bundleId: result.staged?.bundleId ?? null,
        updatedAt: new Date().toISOString(),
      })
    }
    return {
      ...result,
      skipped: false,
      bundles: result.staged?.profile?.bundles?.length ?? signature?.bundles ?? 0,
      localMirror: {
        files: mirrorResult.files ?? 0,
        bytes: mirrorResult.bytes ?? 0,
        syncId: mirrorResult.syncId ?? null,
      },
    }
  }

  async function performAutoSync({ parts = [], reason = 'idle' } = {}) {
    const local = await requireLocalActive({ noHandover: true })
    const operation = operations.start('auto-sync', {
      label: reason === 'manual'
        ? '手动运行自动同步（DSH + 工作区）'
        : '自动同步（DSH + 工作区 → 待命端快照）',
      message: '生成活动节点清单（会话/附件/工作区）',
      unit: 'steps',
      total: 4,
    })
    try {
      const manifest = await currentManifest(patch => operation.update({ message: `生成清单：${patch?.message ?? '扫描中'}` }))
      operation.update({
        phase: 'manifest',
        message: `清单完成：${manifest?.sessions?.count ?? 0} 个会话、${manifest?.attachments?.counts?.verifiedObjects ?? 0} 个附件对象、${manifest?.workspace?.count ?? 0} 个工作区`,
        completed: 1,
        total: 4,
        unit: 'steps',
      })
      let stagingResult = null
      if (parts.includes('staging')) {
        const staging = await performStagingSync({
          local,
          manifest,
          onProgress: patch => operation.update({
            phase: 'staging',
            message: `同步 DSH 快照：${patch?.message ?? '上传差异'}${progressDetail(patch)}`,
          }),
        })
        stagingResult = staging.result
        operation.update({
          phase: 'staging',
          message: stagingResult.unchanged
            ? `DSH 快照完成：${manifest?.sessions?.count ?? 0} 个会话（无变化）`
            : (stagingResult.uploaded?.bytes ?? 0) > 0
              ? `DSH 快照完成：${manifest?.sessions?.count ?? 0} 个会话，上传 ${formatBytesShort(stagingResult.uploaded.bytes)}`
              : `DSH 快照完成：${manifest?.sessions?.count ?? 0} 个会话（元数据已更新，无新增附件）`,
          completed: 2,
          total: 4,
          unit: 'steps',
        })
      } else {
        operation.update({ completed: 2, total: 4, unit: 'steps' })
      }
      let workspaceInfo = null
      if (parts.includes('workspaceFiles')) {
        operation.update({ phase: 'workspace-files', message: '同步工作区快照：准备上传工作区文件对象' })
        const result = await performWorkspaceSync({
          local,
          manifest,
          onProgress: patch => operation.update({
            phase: 'workspace-files',
            message: `同步工作区快照：${patch?.message ?? '上传对象'}${progressDetail(patch)}`,
          }),
        })
        workspaceInfo = {
          ok: true,
          targetUpdatedAt: result.staged?.updatedAt ?? null,
          files: result.files ?? 0,
          uploadedObjects: result.uploadedObjects ?? 0,
          uploadedBytes: result.uploadedBytes ?? 0,
          reusedObjects: result.reusedObjects ?? 0,
        }
        operation.update({
          phase: 'workspace-files',
          message: workspaceInfo.uploadedBytes > 0
            ? `工作区快照完成：${workspaceInfo.files} 个文件，上传 ${workspaceInfo.uploadedObjects} 个对象（${formatBytesShort(workspaceInfo.uploadedBytes)}）`
            : `工作区快照完成：${workspaceInfo.files} 个文件（无新增上传）`,
          completed: 3,
          total: 4,
          unit: 'steps',
        })
      } else {
        operation.update({ completed: 3, total: 4, unit: 'steps' })
      }
      const summary = {
        reason,
        sessions: manifest?.sessions?.count ?? null,
        attachments: manifest?.attachments?.counts?.verifiedObjects ?? null,
        workspaces: manifest?.workspace?.count ?? null,
        staging: stagingResult
          ? {
              ok: true,
              synced: stagingResult.synced === true,
              unchanged: stagingResult.unchanged === true,
              targetUpdatedAt: stagingResult.target?.updatedAt ?? null,
              uploadedBytes: stagingResult.uploaded?.bytes ?? 0,
              uploadedItems: stagingResult.uploaded?.count ?? 0,
              sessions: stagingResult.target?.sessions?.count ?? manifest?.sessions?.count ?? null,
            }
          : null,
        workspaceFiles: workspaceInfo,
      }
      operation.update({
        phase: 'finish',
        message: `同步完成：${summary.sessions ?? 0} 个会话、${summary.attachments ?? 0} 个附件对象、${summary.workspaces ?? 0} 个工作区${workspaceInfo ? `，${workspaceInfo.files} 个工作区文件` : ''}（仅待命端快照）`,
        completed: 4,
        total: 4,
        unit: 'steps',
      })
      operation.complete({
        message: `同步完成：${summary.sessions ?? 0} 个会话、${summary.attachments ?? 0} 个附件对象、${summary.workspaces ?? 0} 个工作区${workspaceInfo ? `，${workspaceInfo.files} 个工作区文件` : ''}（仅待命端快照）`,
        result: {
          targetUpdatedAt: {
            staging: summary.staging?.targetUpdatedAt ?? null,
            workspaceFiles: workspaceInfo?.targetUpdatedAt ?? null,
          },
          sessions: summary.sessions,
          attachments: summary.attachments,
          workspaces: summary.workspaces,
          workspaceFiles: workspaceInfo
            ? {
                files: workspaceInfo.files,
                uploadedObjects: workspaceInfo.uploadedObjects,
                uploadedBytes: workspaceInfo.uploadedBytes,
              }
            : null,
        },
      })
      return { parts: { staging: summary.staging, workspaceFiles: workspaceInfo }, summary }
    } catch (error) {
      operation.fail(error)
      throw error
    }
  }

  async function sendAutoSyncHeartbeat(payload) {
    if (!peerBaseUrl) return null
    const client = await createPeerClient({ timeoutMs: 6000 })
    return client.reportNodeStatus(payload)
  }

  async function runFinalSync({
    local,
    operation = null,
    labelPrefix = '最终同步',
    progressMode = 'steps',
    progressTotal = 3,
    progressOffset = 0,
  }) {
    const stepMode = progressMode === 'steps'
    if (stepMode) {
      operation?.update({
        phase: 'manifest',
        message: `${labelPrefix}：准备活动节点清单`,
        completed: progressOffset,
        total: progressTotal,
        unit: 'steps',
      })
    }
    const { manifest, result: stagingResult } = await performStagingSync({
      local,
      onProgress: patch => operation?.update({
        phase: 'staging',
        message: `${labelPrefix} DSH 快照：${patch?.message ?? '上传差异'}${progressDetail(patch)}`,
      }),
    })
    operation?.update({
      phase: 'staging',
      message: stagingResult.unchanged
        ? `${labelPrefix} DSH 快照：已是最新（${manifest?.sessions?.count ?? 0} 个会话）`
        : `${labelPrefix} DSH 快照：完成（${manifest?.sessions?.count ?? 0} 个会话${stagingResult.uploaded?.bytes ? `，上传 ${formatBytesShort(stagingResult.uploaded.bytes)}` : ''}）`,
      ...(stepMode ? { completed: progressOffset + 1, total: progressTotal, unit: 'steps' } : {}),
    })
    const workspaceResult = await performWorkspaceSync({
      local,
      manifest,
      onProgress: patch => operation?.update({
        phase: 'workspace-files',
        message: `${labelPrefix} 工作区快照：${patch?.message ?? '上传对象'}${progressDetail(patch)}`,
      }),
    })
    operation?.update({
      phase: 'workspace-files',
      message: `${labelPrefix} 工作区快照：完成（${workspaceResult.files ?? 0} 个文件${workspaceResult.uploadedObjects ? `，上传 ${workspaceResult.uploadedObjects} 个对象` : ''}${workspaceResult.uploadedBytes ? ` · ${formatBytesShort(workspaceResult.uploadedBytes)}` : ''}）`,
      ...(stepMode ? { completed: progressOffset + 2, total: progressTotal, unit: 'steps' } : {}),
    })
    let profileResult = null
    const environment = await detectEnvironment(effectiveDetection).catch(() => null)
    const profileDir = environment?.dsh?.profileDir
    if (typeof profileDir === 'string' && profileDir) {
      const hasNodeModules = await stat(path.join(profileDir, 'node_modules'))
        .then(info => info.isDirectory())
        .catch(() => false)
      if (hasNodeModules) {
        operation?.update({ phase: 'profile', message: `${labelPrefix} Profile 快照：准备同步` })
        profileResult = await performProfileSync({
          local,
          useSignature: true,
          onProgress: patch => operation?.update({
            phase: 'profile',
            message: `${labelPrefix} Profile 快照：${patch?.message ?? '同步中'}${progressDetail(patch)}`,
          }),
        })
      }
    }
    operation?.update({
      phase: 'profile',
      message: profileResult
        ? (profileResult.skipped
            ? `${labelPrefix} Profile 快照：未变化（复用待命端已有 ${profileResult.files ?? 0} 个文件、${profileResult.bundles ?? 0} 个 bundle）`
            : `${labelPrefix} Profile 快照：完成（${profileResult.files ?? 0} 个文件，${formatBytesShort(profileResult.bytes ?? 0)}，${profileResult.bundles ?? 0} 个 bundle）`)
        : `${labelPrefix} Profile 快照：无可同步的 node_modules，跳过`,
      ...(stepMode ? { completed: progressOffset + 3, total: progressTotal, unit: 'steps' } : {}),
    })
    return {
      manifest,
      staging: {
        synced: stagingResult.synced === true,
        unchanged: stagingResult.unchanged === true,
        targetUpdatedAt: stagingResult.target?.updatedAt ?? null,
        uploadedBytes: stagingResult.uploaded?.bytes ?? 0,
        uploadedItems: stagingResult.uploaded?.count ?? 0,
        sessions: stagingResult.target?.sessions?.count ?? manifest?.sessions?.count ?? null,
      },
      workspaceFiles: {
        targetUpdatedAt: workspaceResult.staged?.updatedAt ?? null,
        files: workspaceResult.files ?? 0,
        uploadedObjects: workspaceResult.uploadedObjects ?? 0,
        uploadedBytes: workspaceResult.uploadedBytes ?? 0,
      },
      profile: profileResult
        ? {
            files: profileResult.files ?? 0,
            bytes: profileResult.bytes ?? 0,
            bundles: profileResult.bundles ?? 0,
            skipped: profileResult.skipped === true,
          }
        : null,
    }
  }


  async function finalSyncWithRecord(local, operation, progressMode = 'steps', progressTotal = 3, progressOffset = 0, labelPrefix = '最终同步') {
    const before = await collectAutoSyncSnapshot()
    const result = await runFinalSync({ local, operation, progressMode, progressTotal, progressOffset, labelPrefix })
    const after = await collectAutoSyncSnapshot()
    if (before.signature !== after.signature) {
      throw Object.assign(
        new Error('活动节点数据在最终同步期间仍在变化；请确认所有写入已停止后重新执行最终同步。'),
        { code: 'final_sync_unstable', statusCode: 409 },
      )
    }
    const record = {
      schema: FINAL_SYNC_SCHEMA,
      nodeId,
      activeNodeId: local.activeNodeId,
      epoch: local.epoch,
      signature: after.signature,
      completedAt: new Date().toISOString(),
    }
    await writeFinalSyncRecord(effectiveStateDir, record)
    return { result, record }
  }

  async function validateFinalSyncReady(local) {
    const finalSync = await readFinalSyncRecord(effectiveStateDir)
    if (!finalSync
      || finalSync.nodeId !== nodeId
      || finalSync.activeNodeId !== local.activeNodeId
      || finalSync.epoch !== local.epoch) {
      throw Object.assign(
        new Error('还没有与当前活动节点/代次匹配的最终同步；请先停止本机 DSH，再发起提升。'),
        { code: 'final_sync_required', statusCode: 409 },
      )
    }
    const currentSnapshot = await collectAutoSyncSnapshot()
    if (currentSnapshot.signature !== finalSync.signature) {
      throw Object.assign(
        new Error('活动节点数据在最终同步后发生了变化；请重新停止写入并再次发起提升。'),
        { code: 'final_sync_stale', statusCode: 409 },
      )
    }
    return finalSync
  }

  async function performPromotion(finalSync, operation = null) {
    handoverInFlight = true
    let intent = null
    try {
      operation?.update({ phase: 'promote', message: '发送计划内提升并等待待命节点确认' })
      // The standby's mapping view describes how this active's workspaces map
      // onto the next active node. Capture it before roles change so this
      // node's local mirror can be rewritten to the new active's path layout.
      let mirrorMapping = peerCache.status?.mapping ?? null
      if (!mirrorMapping) {
        await refreshPeerStatus()
        mirrorMapping = peerCache.status?.mapping ?? null
      }
      let prealignment = null
      const prepareLocalMirrorAfterPromotion = async relationshipState => {
        const sender = activeSenderRelationship(relationshipSummary(relationshipState))
        const alignment = await alignRoleSwitchCache({
          stateDir: effectiveStateDir,
          relationship: sender,
          trusted: true,
          localNodeId: nodeId,
        })
        const prealigned = prealignment?.realigned === true || prealignment?.reason === 'already_aligned'
        const realignment = prealigned
          ? { realigned: false, reason: 'already_aligned_before_promotion' }
          : await realignStagingCacheForRoleSwitch({
              stateDir: effectiveStateDir,
              stagingDir: standbyPaths.effective.stagingDir,
              mappingView: mirrorMapping,
              sender,
            })
        return { alignment, realignment, prealignment }
      }
      intent = createPromotionIntent(await relationshipStore.ensure())
      await relationshipStore.write(intent)
      // Rewrite this node's mirror before the peer can commit the promotion.
      // Otherwise the newly active peer's auto-sync can start against the
      // old-path cache, then fail its batch when the post-commit realignment
      // advances updatedAt again. The rewrite is idempotent and keeps the
      // current sender relationship until the promotion result is known.
      operation?.update({ phase: 'promote', message: '将本地缓存对齐到下一 active 的路径空间' })
      prealignment = await realignStagingCacheForRoleSwitch({
        stateDir: effectiveStateDir,
        stagingDir: standbyPaths.effective.stagingDir,
        mappingView: mirrorMapping,
        sender: activeSenderRelationship(relationshipSummary(intent)),
      }).catch(error => ({ realigned: false, reason: 'error', error: error?.message ?? String(error) }))
      operation?.update({ phase: 'promote', message: '发送计划内提升并等待待命节点确认' })
      const client = await createPeerClient({ timeoutMs: 30000 })
      let peerResponse
      try {
        peerResponse = await client.promotionCommit({
          relationship: relationshipSummary(intent),
          promotion: intent.handover,
        })
      } catch (error) {
        await refreshPeerStatus()
        const peerAfter = peerCache.status?.relationship ?? null
        if (peerAfter && peerAfter.activeNodeId === nodeId && peerAfter.epoch === intent.handover.toEpoch) {
          const recovered = planRelationshipReconciliation(intent, peerAfter)
          if (recovered.adopted) {
            await relationshipStore.write(recovered.state)
            const mirrorPreparation = await prepareLocalMirrorAfterPromotion(recovered.state)
            await refreshPeerStatus()
            return { relationship: relationshipSummary(recovered.state), finalSync, recovered: true, mirrorPreparation }
          }
        }
        await relationshipStore.write({ ...intent, handover: null })
        throw error
      }
      const peerRelationship = peerResponse.relationship ?? null
      let completed
      try {
        completed = completePromotionOnSender(intent, peerRelationship)
      } catch (error) {
        const recovered = peerRelationship ? planRelationshipReconciliation(intent, peerRelationship) : null
        if (recovered?.adopted) {
          completed = recovered.state
        } else {
          throw error
        }
      }
      await relationshipStore.write(completed)
      // This node becomes the standby. Its local mirror was the baseline for
      // what it pushed to the peer, which is now active; re-key it to the new
      // active sender and rewrite its paths so the receiver accepts it without
      // archiving or re-uploading path-bearing sessions.
      const mirrorPreparation = await prepareLocalMirrorAfterPromotion(completed)
      await activityLog.action('handover.promote', `完成计划内提升，活动节点为 ${completed.activeNodeId}`, {
        activeNodeId: completed.activeNodeId,
        epoch: completed.epoch,
        finalSync,
        mirrorPreparation,
      })
      await refreshPeerStatus()
      return { relationship: relationshipSummary(completed), finalSync, recovered: false, mirrorPreparation }
    } finally {
      handoverInFlight = false
    }
  }

  async function refreshStandbyForPromotion(sender, kind) {
    const client = await createPeerClient()
    return client.standbyRefresh({ kind, relationship: relationshipSummary(sender) })
  }

  async function requirePeerDshStoppedForActivity() {
    const cache = await refreshPeerStatus()
    const peerStatus = cache.status ?? null
    if (!peerStatus) {
      throw Object.assign(
        new Error('待命端当前离线或关系不可用，无法写入待命端活动数据。'),
        { code: 'standby_peer_offline', statusCode: 409 },
      )
    }
    const guardStatus = peerStatus.guard ?? null
    if (guardStatus && guardStatus.dshProcessCount !== 0) {
      throw Object.assign(
        new Error(
          `待命端仍有 ${guardStatus.dshProcessCount ?? '未知'} 个 DSH 进程；写入活动数据前必须先在待命端手动停止 DSH。`,
        ),
        { code: 'standby_dsh_running', statusCode: 409 },
      )
    }
  }

  async function orchestratePromotion(local, operation) {
    await refreshPeerStatus()
    if (!peerCache.status) {
      throw Object.assign(new Error('对端当前离线或关系不可用，不能刷新待命端或提升。'), { code: 'promotion_peer_offline', statusCode: 409 })
    }
    await requirePeerDshStoppedForActivity()
    let finalSync = null
    try {
      finalSync = await validateFinalSyncReady(local)
    } catch {
      finalSync = null
    }
    let finalResult = null
    let workspaceRefresh = null
    let dshRefresh = null
    let skippedFinalSync = false
    let skippedRefresh = false
    if (finalSync) {
      skippedFinalSync = true
      operation.update({
        phase: 'final-sync',
        message: '已有匹配当前活动节点数据的最终同步，跳过重复的最终同步',
        completed: 1,
        total: 5,
        unit: 'steps',
      })
      if (peerCache.status?.refresh?.fresh === true) {
        skippedRefresh = true
        operation.update({
          phase: 'refresh-workspace',
          message: '待命端活动数据已是最新，跳过重复刷新',
          completed: 3,
          total: 5,
          unit: 'steps',
        })
      } else {
        operation.update({ phase: 'refresh-workspace', message: '最终同步记录仍然有效，补刷待命端工作区文件', completed: 2, total: 5, unit: 'steps' })
        workspaceRefresh = await refreshStandbyForPromotion(local, 'workspace-files')
        operation.update({ phase: 'refresh-dsh', message: '最终同步记录仍然有效，补刷待命端 DSH 数据（含 Profile）', completed: 3, total: 5, unit: 'steps' })
        dshRefresh = await refreshStandbyForPromotion(local, 'dsh-data')
      }
    } else {
      operation.update({ phase: 'final-sync', message: '后台最终同步活动节点快照', completed: 1, total: 5, unit: 'steps' })
      finalResult = (await finalSyncWithRecord(local, operation, 'message')).result
      operation.update({ phase: 'refresh-workspace', message: '后台刷新待命端工作区文件', completed: 2, total: 5, unit: 'steps' })
      workspaceRefresh = await refreshStandbyForPromotion(local, 'workspace-files')
      operation.update({ phase: 'refresh-dsh', message: '后台刷新待命端 DSH 数据（含 Profile）', completed: 3, total: 5, unit: 'steps' })
      dshRefresh = await refreshStandbyForPromotion(local, 'dsh-data')
    }
    const validatedFinalSync = finalSync ?? await validateFinalSyncReady(local)
    operation.update({ phase: 'promote', message: '提升待命节点为 active', completed: 4, total: 5, unit: 'steps' })
    const outcome = await performPromotion(validatedFinalSync, operation)
    return {
      ...outcome,
      finalSyncResult: finalResult,
      workspaceRefresh: workspaceRefresh?.result ?? null,
      dshRefresh: dshRefresh?.result ?? null,
      skippedFinalSync,
      skippedRefresh,
      completedSteps: 5,
    }
  }

  const sendAutoSyncHeartbeatSafe = async payload => {
    try {
      return await sendAutoSyncHeartbeat(payload)
    } catch {
      return null
    }
  }

  const dshSessionActivity = createDshSessionActivityDetector({ dshHome: effectiveDshHome })
  const collectAutoSyncSnapshot = async () => {
    const { workspaces } = await readAutoSyncWorkspaces(effectiveDshHome)
    const selection = await readWorkspaceFilesSelection(effectiveStateDir)
    const [snapshot, sessionActivity] = await Promise.all([
      sourceActivitySnapshot({
        dshHome: effectiveDshHome,
        workspaces,
        selectedOptionals: selection?.selectedOptionals ?? [],
        excludedWorkspaceIds: selection?.excludedWorkspaceIds ?? [],
      }),
      dshSessionActivity.refresh().catch(error => ({
        ok: false,
        busy: true,
        reason: 'session_activity_error',
        sessions: 0,
        activeTurns: 0,
        runningJobs: 0,
        activeTurnDetails: [],
        runningJobDetails: [],
        errors: [{ sessionId: null, message: error?.message ?? String(error) }],
        generatedAt: new Date().toISOString(),
      })),
    ])
    return { ...snapshot, sessionActivity }
  }

  const autoSyncController = createAutoSyncController({
    stateDir: effectiveStateDir,
    collectSnapshot: collectAutoSyncSnapshot,
    getRole: () => relationshipStore.ensure(),
    isConfigured: () => Boolean(peerBaseUrl),
    isBusy: isOperationInFlight,
    performSync: performAutoSync,
    sendHeartbeat: sendAutoSyncHeartbeatSafe,
    log: (event, message, details) => activityLog.action(event, message, details),
  })

  const server = http.createServer(async (request, response) => {
    applyCommonHeaders(response)
    try {
      const hostname = normalizeHostname(request.headers.host ?? '')
      if (!hostname || !allowed.has(hostname)) {
        sendText(response, 403, '控制台只接受本机回环地址访问。\n')
        return
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname
      const method = request.method ?? 'GET'
      if (method === 'HEAD') {
        const fileName = STATIC_ROUTES.get(pathname)
        if (fileName) {
          const target = path.join(publicDir, fileName)
          const info = await stat(target)
          response.writeHead(200, {
            'Content-Type': CONTENT_TYPES.get(path.extname(fileName)) ?? 'application/octet-stream',
            'Content-Length': info.size,
          })
          response.end()
          return
        }
      }
      if (pathname === '/api/health') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        sendJson(response, 200, { status: 'ok', app: APP_INFO, nodeId, readOnly: false })
        return
      }
      if (pathname === '/api/progress') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        sendJson(response, 200, { ok: true, operations: operations.list(), serverTime: new Date().toISOString() })
        return
      }
      if (pathname === '/api/status' || pathname === '/api/staging/status') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        sendJson(response, 200, await buildStatus())
        return
      }
      if (pathname === '/api/auto-sync') {
        if (method === 'GET') {
          sendJson(response, 200, autoSyncController.getStatus())
          return
        }
        if (method !== 'POST') {
          response.setHeader('Allow', 'GET, POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const body = await readJsonBody(request, 16 * 1024)
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw Object.assign(new Error('自动同步配置请求需要 JSON 对象。'), { code: 'auto_sync_config_invalid', statusCode: 400 })
        }
        const patch = {}
        for (const key of ['enabled', 'pollMs', 'quietMs']) {
          if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key]
        }
        if (Object.keys(patch).length === 0) {
          throw Object.assign(new Error('请求至少需要 enabled / pollMs / quietMs 中的一项。'), { code: 'auto_sync_config_empty', statusCode: 400 })
        }
        await requireLocalActive({ noHandover: true })
        try {
          sendJson(response, 200, await autoSyncController.configure(patch))
        } catch (error) {
          if (error instanceof AutoSyncError) throw Object.assign(error, { statusCode: 400 })
          throw error
        }
        return
      }
      if (pathname === '/api/auto-sync/run') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        try {
          sendJson(response, 200, await autoSyncController.runNow())
        } catch (error) {
          if (error instanceof AutoSyncError) throw Object.assign(error, { statusCode: 409 })
          throw error
        }
        return
      }
      if (pathname === '/api/environment') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await requireLocalActive({ noHandover: true })
        void local
        sendJson(response, 200, await detectEnvironment(effectiveDetection))
        return
      }
      if (pathname === '/api/manifest') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        await requireLocalActive({ noHandover: true })
        const operation = operations.start('manifest', { label: '生成活动节点清单', message: '扫描会话、附件与工作区', unit: 'steps', total: 4 })
        try {
          const manifest = await currentManifest(patch => operation.update(patch))
          operation.complete({ message: manifest.ready ? '清单已就绪' : '清单存在阻断项' })
          sendJson(response, 200, manifest)
        } catch (error) {
          operation.fail(error)
          throw error
        }
        return
      }
      if (pathname === '/api/staging/sync' || pathname === '/api/profile/sync') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await requireLocalActive({ noHandover: true })
        if (autoSyncController.isSyncing()) {
          throw Object.assign(new Error('自动同步正在推送增量，请稍后再试。'), { code: 'auto_sync_in_progress', statusCode: 409 })
        }
        if (pathname === '/api/staging/sync') {
          if (stagingSyncInFlight) throw Object.assign(new Error('DSH 快照同步正在进行。'), { code: 'staging_sync_busy', statusCode: 409 })
          const operation = operations.start('staging-sync', { label: '手动同步 DSH 快照到待命端', message: '准备活动节点清单', unit: 'steps', total: 4 })
          stagingSyncInFlight = performStagingSync({ local, onProgress: patch => operation.update(patch) })
          try {
            const { result } = await stagingSyncInFlight
            operation.complete({
              message: result.unchanged ? '待命端 DSH 快照已是最新' : '已推送 DSH 快照并通过待命端校验',
              result: {
                synced: result.synced === true,
                unchanged: result.unchanged === true,
                uploadedBytes: result.uploaded?.bytes ?? 0,
                uploadedItems: result.uploaded?.count ?? 0,
                targetUpdatedAt: result.target?.updatedAt ?? null,
              },
            })
            await activityLog.action('staging.sync', result.unchanged ? '待命端 DSH 快照无需更新' : '同步 DSH 快照到待命端完成', {
              synced: result.synced === true,
              unchanged: result.unchanged === true,
              uploadedBytes: result.uploaded?.bytes ?? 0,
            })
            sendJson(response, 200, { ok: true, result })
          } catch (error) {
            operation.fail(error)
            throw error
          } finally {
            stagingSyncInFlight = null
          }
        } else {
          if (profileSyncInFlight) throw Object.assign(new Error('Profile 同步正在进行。'), { code: 'profile_sync_busy', statusCode: 409 })
          const operation = operations.start('profile-sync', { label: '手动同步 Profile 快照到待命端', message: '准备 Profile 清单', unit: 'bytes', total: null })
          profileSyncInFlight = performProfileSync({ local, onProgress: patch => operation.update(patch) })
          try {
            const result = await profileSyncInFlight
            operation.complete({ message: 'Profile 快照已推送到待命端', result: { files: result.files, bytes: result.bytes, bundles: result.staged?.profile?.bundles?.length ?? 0 } })
            await activityLog.action('profile.sync', '同步 Profile 快照到待命端', {
              files: result.files,
              bytes: result.bytes,
              bundleCount: result.staged?.profile?.bundles?.length ?? 0,
            })
            sendJson(response, 200, { ok: true, result })
          } catch (error) {
            operation.fail(error)
            throw error
          } finally {
            profileSyncInFlight = null
          }
        }
        return
      }
      if (pathname === '/api/workspace-files/plan' || pathname === '/api/workspace-files/sync') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await requireLocalActive({ noHandover: true })
        const body = await readJsonBody(request, 256 * 1024)
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw Object.assign(new Error('工作区文件请求需要 JSON 对象。'), { code: 'invalid_workspace_request', statusCode: 400 })
        }
        const selectedOptionals = body.selectedOptionals ?? []
        const excludedWorkspaceIds = body.excludedWorkspaceIds ?? []
        if (!Array.isArray(selectedOptionals)
          || selectedOptionals.some(item => typeof item !== 'string' || !item.includes('::'))
          || !Array.isArray(excludedWorkspaceIds)
          || excludedWorkspaceIds.some(item => typeof item !== 'string')) {
          throw Object.assign(new Error('selectedOptionals 必须是 “工作区ID::目录” 字符串数组，excludedWorkspaceIds 必须是字符串数组。'), { code: 'invalid_workspace_request', statusCode: 400 })
        }
        const manifest = await currentManifest()
        const workspaces = Array.isArray(manifest?.workspace?.workspaces) ? manifest.workspace.workspaces : []
        await writeWorkspaceFilesSelection(effectiveStateDir, { selectedOptionals, excludedWorkspaceIds }).catch(() => {})
        if (pathname === '/api/workspace-files/plan') {
          const operation = operations.start('workspace-plan', { label: '盘点工作区文件', message: '读取活动节点清单与工作区登记', unit: 'steps', total: 4 })
          try {
            const plan = await scanWorkspaceFiles({
              workspaces,
              selectedOptionals,
              excludedWorkspaceIds,
              onProgress: patch => operation.update(patch),
            })
            operation.complete({ message: `盘点完成：${plan.totals.includedFiles} 个文件` })
            sendJson(response, 200, { ok: true, plan })
          } catch (error) {
            operation.fail(error)
            throw error
          }
        } else {
          if (workspaceSyncInFlight) throw Object.assign(new Error('工作区文件同步正在进行。'), { code: 'workspace_sync_busy', statusCode: 409 })
          const operation = operations.start('workspace-sync', { label: '手动同步工作区快照到待命端', message: '准备活动节点清单与工作区文件清单', unit: 'steps', total: 4 })
          workspaceSyncInFlight = performWorkspaceSync({ local, manifest, onProgress: patch => operation.update(patch) })
          try {
            const result = await workspaceSyncInFlight
            operation.complete({
              message: '工作区文件快照已推送到待命端',
              result: {
                files: result.files,
                totalBytes: result.totalBytes,
                uploadedObjects: result.uploadedObjects,
                uploadedBytes: result.uploadedBytes,
                reusedObjects: result.reusedObjects,
              },
            })
            await activityLog.action('workspace_files.sync', '同步工作区文件快照到待命端', {
              files: result.files,
              uploadedObjects: result.uploadedObjects,
              uploadedBytes: result.uploadedBytes,
            })
            sendJson(response, 200, { ok: true, result })
          } catch (error) {
            operation.fail(error)
            throw error
          } finally {
            workspaceSyncInFlight = null
          }
        }
        return
      }
      if (pathname === '/api/sync/all') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await requireLocalActive({ noHandover: true })
        if (autoSyncController.isSyncing()) {
          throw Object.assign(new Error('自动同步正在推送增量，请稍后再试。'), { code: 'auto_sync_in_progress', statusCode: 409 })
        }
        if (isOperationInFlight()) {
          throw Object.assign(new Error('其他同步或提升操作正在进行，请稍后再试。'), { code: 'sync_operation_busy', statusCode: 409 })
        }
        await requirePeerDshStoppedForActivity()
        const operation = operations.start('sync-all', {
          label: '手动同步全部快照并写入待命端活动数据（DSH + 工作区 + Profile）',
          message: '准备活动节点清单',
          unit: 'steps',
          total: 5,
        })
        finalSyncInFlight = (async () => {
          const localProbe = await probeLocalDsh().catch(() => null)
          const localDshStopped = localProbe?.dshProcessCount === 0
          const result = localDshStopped
            ? (await finalSyncWithRecord(local, operation, 'steps', 5, 0, '同步')).result
            : await runFinalSync({
                local,
                operation,
                labelPrefix: '同步',
                progressTotal: 5,
                progressOffset: 0,
              })
          const compact = compactSnapshotSyncResult(result)
          operation.update({
            phase: 'refresh-workspace',
            message: '写入待命端活动数据：工作区文件',
            completed: 3,
            total: 5,
            unit: 'steps',
          })
          const workspaceRefresh = await refreshStandbyForPromotion(local, 'workspace-files')
          operation.update({
            phase: 'refresh-dsh',
            message: `工作区活动数据：${describeWorkspaceActivityRefresh(workspaceRefresh.result)}；正在写入 DSH 数据与 Profile`,
            completed: 4,
            total: 5,
            unit: 'steps',
          })
          const dshRefresh = await refreshStandbyForPromotion(local, 'dsh-data')
          const cache = await refreshPeerStatus()
          if (!cache.status?.refresh?.fresh) {
            throw Object.assign(
              new Error('同步快照已完成，但待命端活动数据尚未刷新到最新快照；请查看待命端状态后重试。'),
              { code: 'standby_activity_not_fresh', statusCode: 409 },
            )
          }
          return {
            result,
            compact,
            workspaceRefresh: workspaceRefresh.result ?? null,
            dshRefresh: dshRefresh.result ?? null,
          }
        })()
        try {
          const outcome = await finalSyncInFlight
          const { result, compact, workspaceRefresh, dshRefresh } = outcome
          const summaryText = `同步完成：DSH ${compact.dsh?.sessions ?? 0} 个会话${compact.dsh?.unchanged ? '（无变化）' : compact.dsh?.uploadedBytes ? `（上传 ${formatBytesShort(compact.dsh.uploadedBytes)}）` : '（元数据已更新）'}，工作区 ${compact.workspaceFiles?.files ?? 0} 个文件${compact.workspaceFiles?.uploadedBytes ? `（上传 ${formatBytesShort(compact.workspaceFiles.uploadedBytes)}）` : '（无新增上传）'}，Profile ${compact.profile ? `${compact.profile.files} 个文件${compact.profile.skipped ? '（未变化）' : ''}` : '跳过'}`
          const activityText = `待命端活动数据已写入：工作区${describeWorkspaceActivityRefresh(workspaceRefresh)}；DSH ${describeDshActivityRefresh(dshRefresh)}`
          operation.complete({
            message: `${summaryText}；${activityText}`,
            result: { ...compact, activity: { workspaceRefresh, dshRefresh } },
          })
          await activityLog.action('sync.all', '手动同步全部快照并写入待命端活动数据', {
            sessions: result.staging?.sessions ?? null,
            workspaceFiles: result.workspaceFiles?.files ?? null,
            profileFiles: result.profile?.files ?? null,
            workspaceRefresh,
            dshRefresh,
          })
          sendJson(response, 200, { ok: true, result: { ...compact, activity: { workspaceRefresh, dshRefresh } } })
        } catch (error) {
          operation.fail(error)
          throw error
        } finally {
          finalSyncInFlight = null
        }
        return
      }
      if (pathname === '/api/standby/mapping') {
        await requireLocalActive({ noHandover: true })
        const client = await createPeerClient()
        let payload
        if (method === 'GET') {
          payload = { relationship: relationshipSummary(await relationshipStore.ensure()) }
        } else if (method === 'PUT' || method === 'POST') {
          const body = await readJsonBody(request, 256 * 1024)
          payload = { relationship: relationshipSummary(await relationshipStore.ensure()), mapping: body }
        } else {
          response.setHeader('Allow', 'GET, PUT')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const result = await client.standbyMapping(payload)
        await refreshPeerStatus()
        sendJson(response, 200, { ok: true, mapping: result.mapping })
        return
      }
      if (pathname === '/api/standby/preview') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        await requireLocalActive({ noHandover: true })
        const client = await createPeerClient()
        const result = await client.standbyPreview({ relationship: relationshipSummary(await relationshipStore.ensure()) })
        sendJson(response, 200, { ok: true, job: result.job ?? null })
        return
      }
      if (pathname === '/api/standby/backup') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        await requireLocalActive({ noHandover: true })
        const client = await createPeerClient()
        const result = await client.standbyBackup({ relationship: relationshipSummary(await relationshipStore.ensure()) })
        await activityLog.action('standby.backup', '请求待命端创建备份', { backupName: result.backup?.backupName ?? null })
        sendJson(response, 200, { ok: true, backup: result.backup ?? null })
        return
      }
      if (pathname === '/api/standby/refresh/workspace-files' || pathname === '/api/standby/refresh/dsh-data') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await requireLocalActive({ noHandover: true })
        const client = await createPeerClient()
        const kind = pathname.endsWith('workspace-files') ? 'workspace-files' : 'dsh-data'
        const operation = operations.start(`standby-refresh-${kind}`, {
          label: kind === 'workspace-files' ? '刷新待命端工作区文件' : '刷新待命端 DSH 数据',
          message: kind === 'workspace-files' ? '写入待命端映射目录并保留覆盖前备份' : '备份后写入待命端会话、附件与 workspace.json',
          unit: 'steps',
          total: null,
        })
        try {
          const result = await client.standbyRefresh({ kind, relationship: relationshipSummary(local) })
          operation.complete({ message: kind === 'workspace-files' ? '待命端工作区文件已刷新' : '待命端 DSH 数据已刷新', result: result.result ?? null })
          await activityLog.action('standby.refresh', kind === 'workspace-files' ? '刷新待命端工作区文件' : '刷新待命端 DSH 数据', {
            result: result.result ?? null,
          })
          await refreshPeerStatus()
          sendJson(response, 200, { ok: true, result: result.result ?? null })
        } catch (error) {
          operation.fail(error)
          throw error
        }
        return
      }
      if (pathname === '/api/standby/backups' || pathname === '/api/standby/backups/cleanup') {
        await requireLocalActive({ noHandover: true })
        const client = await createPeerClient()
        const relationship = relationshipSummary(await relationshipStore.ensure())
        if (method === 'GET' && pathname === '/api/standby/backups') {
          const result = await client.standbyBackups({ relationship, action: 'inventory' })
          sendJson(response, 200, { ok: true, ...result.inventory })
          return
        }
        if (method !== 'POST') {
          response.setHeader('Allow', pathname === '/api/standby/backups' ? 'GET' : 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const body = await readJsonBody(request, 256 * 1024)
        if (!body || body.confirm !== true) {
          throw Object.assign(new Error('清理待命端旧备份需要显式确认。'), { code: 'backup_cleanup_confirmation_required', statusCode: 409 })
        }
        const result = await client.standbyBackups({
          relationship,
          action: 'cleanup',
          confirm: true,
          targets: Array.isArray(body.targets) ? body.targets : [],
          acknowledgeArchived: body.acknowledgeArchived === true,
        })
        await activityLog.action('standby.backup_cleanup', '清理待命端旧备份', { result: result.result ?? null })
        sendJson(response, 200, { ok: true, result: result.result ?? null })
        return
      }
      if (pathname === '/api/handover/final-sync') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await requireLocalActive({ noHandover: true })
        await requireDshStoppedLocal()
        if (finalSyncInFlight) throw Object.assign(new Error('最终同步正在进行。'), { code: 'final_sync_busy', statusCode: 409 })
        const operation = operations.start('final-sync', { label: '切换前最终同步', message: '活动节点 DSH 已停止，同步最后变化', unit: 'steps', total: 3 })
        finalSyncInFlight = finalSyncWithRecord(local, operation)
        try {
          const outcome = await finalSyncInFlight
          const compact = compactSnapshotSyncResult(outcome.result)
          operation.complete({
            message: `最终同步完成：DSH ${compact.dsh?.sessions ?? 0} 个会话${compact.dsh?.unchanged ? '（无变化）' : compact.dsh?.uploadedBytes ? `（上传 ${formatBytesShort(compact.dsh.uploadedBytes)}）` : '（元数据已更新）'}，工作区 ${compact.workspaceFiles?.files ?? 0} 个文件${compact.workspaceFiles?.uploadedBytes ? `（上传 ${formatBytesShort(compact.workspaceFiles.uploadedBytes)}）` : '（无新增上传）'}，Profile ${compact.profile ? `${compact.profile.files} 个文件${compact.profile.skipped ? '（未变化）' : ''}` : '跳过'}`,
            result: compact,
          })
          await activityLog.action('handover.final_sync', '完成切换前最终同步', outcome.result)
          await refreshPeerStatus()
          sendJson(response, 200, { ok: true, result: compact })
        } catch (error) {
          operation.fail(error)
          throw error
        } finally {
          finalSyncInFlight = null
        }
        return
      }
      if (pathname === '/api/handover/promote') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await requireLocalActive({ noHandover: true })
        await requireDshStoppedLocal()
        if (finalSyncInFlight) throw Object.assign(new Error('其他同步或提升操作正在进行。'), { code: 'handover_busy', statusCode: 409 })
        const finalSync = await validateFinalSyncReady(local)
        const handoverOperation = operations.start('handover-promote', { label: '提升待命节点', message: '发送提升意图并切换活动节点', unit: 'steps', total: 3 })
        try {
          const outcome = await performPromotion(finalSync, handoverOperation)
          handoverOperation.complete({
            message: outcome.recovered
              ? '提升已完成（通过状态对账恢复）'
              : `已提升为节点 ${outcome.relationship.activeNodeId === 'source' ? 'A' : 'B'}（epoch ${outcome.relationship.epoch}）；请手动启动新活动节点 DSH`,
            result: { activeNodeId: outcome.relationship.activeNodeId, epoch: outcome.relationship.epoch },
          })
          sendJson(response, 200, { ok: true, relationship: outcome.relationship, finalSync })
        } catch (error) {
          handoverOperation.fail(error)
          throw error
        }
        return
      }
      if (pathname === '/api/handover/orchestrate') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await requireLocalActive({ noHandover: true })
        await requireDshStoppedLocal()
        if (finalSyncInFlight) throw Object.assign(new Error('最终同步或提升正在进行。'), { code: 'handover_busy', statusCode: 409 })
        const operation = operations.start('handover-orchestrate', {
          label: '提升待命节点为 active（后台最终同步 + 刷新待命端 + 提升）',
          message: '检查对端并准备最终同步',
          unit: 'steps',
          total: 5,
        })
        finalSyncInFlight = orchestratePromotion(local, operation)
        try {
          const outcome = await finalSyncInFlight
          const compactFinalSync = compactSnapshotSyncResult(outcome.finalSyncResult)
          operation.complete({
            message: outcome.recovered
              ? '提升已完成（通过状态对账恢复）；请在新 active 节点手动启动 DSH'
              : outcome.skippedFinalSync
                ? `已提升为节点 ${outcome.relationship.activeNodeId === 'source' ? 'A' : 'B'}（epoch ${outcome.relationship.epoch}）：最终同步记录仍然有效，跳过重复最终同步${outcome.skippedRefresh ? '，待命端活动数据已是最新' : '，已补刷待命端活动数据'}；请在新 active 节点手动启动 DSH`
                : `已提升为节点 ${outcome.relationship.activeNodeId === 'source' ? 'A' : 'B'}（epoch ${outcome.relationship.epoch}）：最终同步 ${compactFinalSync?.dsh?.sessions ?? 0} 个会话 / ${compactFinalSync?.workspaceFiles?.files ?? 0} 个工作区文件，待命端工作区与 DSH 已刷新；请在新 active 节点手动启动 DSH`,
            result: {
              activeNodeId: outcome.relationship.activeNodeId,
              epoch: outcome.relationship.epoch,
              finalSync: compactFinalSync,
              workspaceRefresh: outcome.workspaceRefresh ?? null,
              dshRefresh: outcome.dshRefresh ?? null,
              skippedFinalSync: outcome.skippedFinalSync === true,
              skippedRefresh: outcome.skippedRefresh === true,
            },
          })
          await activityLog.action('handover.orchestrated', '后台完成最终同步、刷新待命端与提升', {
            activeNodeId: outcome.relationship.activeNodeId,
            epoch: outcome.relationship.epoch,
            finalSync: outcome.finalSync,
            workspaceRefresh: outcome.workspaceRefresh ?? null,
            dshRefresh: outcome.dshRefresh ?? null,
            skippedFinalSync: outcome.skippedFinalSync === true,
            skippedRefresh: outcome.skippedRefresh === true,
          })
          sendJson(response, 200, {
            ok: true,
            relationship: outcome.relationship,
            finalSync: outcome.finalSync,
            result: {
              finalSync: compactFinalSync,
              workspaceRefresh: outcome.workspaceRefresh ?? null,
              dshRefresh: outcome.dshRefresh ?? null,
              skippedFinalSync: outcome.skippedFinalSync === true,
              skippedRefresh: outcome.skippedRefresh === true,
            },
          })
        } catch (error) {
          operation.fail(error)
          throw error
        } finally {
          finalSyncInFlight = null
        }
        return
      }
      if (pathname === '/api/handover/cancel') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const local = await relationshipStore.ensure()
        if (!local.handover) throw Object.assign(new Error('没有进行中的提升。'), { code: 'handover_not_pending', statusCode: 409 })
        await refreshPeerStatus()
        const peer = peerCache.status?.relationship ?? null
        if (peer && peer.epoch > local.epoch) {
          await reconcileFromPeer(peer)
          throw Object.assign(new Error('对端已经完成提升，无法取消；本机已采用新的活动节点。'), { code: 'handover_already_committed', statusCode: 409 })
        }
        await relationshipStore.write({ ...local, handover: null, updatedAt: new Date().toISOString() })
        sendJson(response, 200, { ok: true, relationship: relationshipSummary(await relationshipStore.ensure()) })
        return
      }
      if (pathname === '/api/storage') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendText(response, 405, '配对后本机目录根路径固定；如需修改，请先解除配对后重新配置。\n')
          return
        }
        sendJson(response, 200, { ok: true, restartRequired: false, ...describeStandbyPaths(standbyPaths) })
        return
      }
      if (pathname === '/api/logs') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const rawLimit = Number(url.searchParams.get('limit') ?? 200)
        const { entries, dropped } = await activityLog.readRecent(Number.isFinite(rawLimit) ? rawLimit : 200)
        sendJson(response, 200, { ok: true, app: 'node', file: 'logs/activity.jsonl', dropped, entries })
        return
      }
      if (pathname.startsWith('/api/')) {
        sendJson(response, 404, { error: 'not_found' })
        return
      }
      const fileName = STATIC_ROUTES.get(pathname)
      if (fileName) {
        const target = path.join(publicDir, fileName)
        const info = await stat(target)
        if (!info.isFile()) {
          sendText(response, 404, '未找到文件。\n')
          return
        }
        response.writeHead(200, {
          'Content-Type': CONTENT_TYPES.get(path.extname(fileName)) ?? 'application/octet-stream',
          'Content-Length': info.size,
        })
        createReadStream(target).pipe(response)
        return
      }
      sendText(response, 404, '未找到页面。\n')
    } catch (error) {
      if (!response.headersSent) {
        if (error instanceof LinkError || error?.statusCode || error?.code) {
          sendFailure(response, error?.statusCode ?? 409, error)
        } else {
          console.error('[dsh-warm-standby] console request failed:', error?.message ?? error)
          if (request.url?.startsWith('/api/')) sendJson(response, 500, { error: 'internal_error', message: '服务内部错误。' })
          else sendText(response, 500, '服务内部错误。\n')
        }
      } else {
        response.destroy()
      }
    }
  })

  async function readJsonBody(request, limitBytes) {
    try {
      const raw = await readRequestBody(request, limitBytes)
      if (raw.length === 0) return {}
      return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      if (error?.code === 'payload_too_large') throw Object.assign(error, { statusCode: 400 })
      throw Object.assign(new Error('请求体不是有效 JSON。'), { code: 'invalid_json', statusCode: 400, cause: error })
    }
  }

  let autoSyncClosed = false
  const stopAutoSync = () => {
    autoSyncClosed = true
    autoSyncController.stop()
  }
  const originalClose = server.close.bind(server)
  server.close = (...args) => {
    stopAutoSync()
    return originalClose(...args)
  }
  if (autoSync === true) server.once('listening', () => {
    import('./auto-sync.js').then(({ readAutoSyncConfig }) => readAutoSyncConfig(effectiveStateDir))
      .then(config => {
        if (autoSyncClosed) return null
        return autoSyncController.configure(config, { silent: true, persist: false })
      })
      .catch(() => {})
      .finally(() => {
        if (!autoSyncClosed) autoSyncController.start()
      })
  })
  server.on('close', () => stopAutoSync())
  server.autoSync = autoSyncController
  server.refreshPeerStatus = refreshPeerStatus
  return server
}
