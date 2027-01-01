import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_INFO } from './app-info.js'
import {
  createActivationConfirmation,
  getActivationConfirmationStatus,
} from './activation-confirmation.js'
import {
  ActivationRunError,
  cancelSourceFence,
  readActivationRun,
  releaseFailedSourceFence,
  runSourceActivation,
} from './activation-run.js'
import { getActivityLogger } from './activity-log.js'
import {
  AutoSyncError,
  createAutoSyncController,
  readAutoSyncConfig,
  readAutoSyncWorkspaces,
  sourceActivitySnapshot,
} from './auto-sync.js'
import { createOperationTracker } from './operation-progress.js'
import { createDshSessionActivityDetector } from './dsh-session-activity.js'
import { assessCredentialSync, inspectCredentials } from './credentials.js'
import { detectEnvironment } from './environment.js'
import { computeFlowActionLocks } from './flow-stage.js'
import { compareManifestToBaseline } from './incremental.js'
import { LinkError } from './link-crypto.js'
import { createLinkClientFromFile } from './link-client.js'
import { buildInventoryManifest } from './manifest.js'
import { ProfileSyncError, syncProfileToTarget } from './profile-sync.js'
import { evaluateRolePair, RoleStateStore, roleStateSummary } from './role-state.js'
import { checkSourceRoleStartup } from './role-startup.js'
import {
  completeSourceOwnership,
  fenceSourceOwnership,
  RoleFlipError,
} from './role-flip.js'
import { syncToStaging } from './staging-sync.js'
import {
  describeStandbyPaths,
  resolveStandbyPaths,
  saveStandbyPathsConfig,
  StandbyPathsError,
} from './standby-paths.js'
import { scanWorkspaceFiles } from './workspace-files.js'
import {
  buildWorkspaceFileManifest,
  readWorkspaceFilesSelection,
  syncWorkspaceFilesToTarget,
  WorkspaceFilesSyncError,
  workspaceManifestFingerprint,
  writeWorkspaceFilesSelection,
} from './workspace-files-sync.js'
import {
  BaselineError,
  baselineMetadata,
  clearBaseline,
  readBaseline,
  resolveStateDir,
  saveBaseline,
} from './state.js'

const defaultPublicDir = fileURLToPath(new URL('../public/', import.meta.url))

const STATIC_ROUTES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/app.js', 'app.js'],
  ['/styles.css', 'styles.css'],
])

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
])

const DEFAULT_ALLOWED_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]']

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
    request.on('data', chunk => {
      total += chunk.length
      if (total > limitBytes) {
        reject(new Error('请求体过大'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

export function createStandbyServer({
  detectionOptions = {},
  publicDir = defaultPublicDir,
  allowedHosts = DEFAULT_ALLOWED_HOSTS,
  stateDir = null,
  peerUrl = null,
  linkKeyFile = null,
  linkChunkBytes = null,
  systemProbe = null,
  autoSync = false,
} = {}) {
  const allowed = new Set(allowedHosts.map(host => host.toLowerCase()))
  const attachmentHashCache = new Map()
  let manifestInFlight = null
  const effectiveStateDir = stateDir ?? resolveStateDir({
    env: detectionOptions.env ?? process.env,
    homeDir: detectionOptions.homeDir,
  })
  const peerEnv = detectionOptions.env ?? process.env
  const autoSyncHomeDir = detectionOptions.homeDir ?? os.homedir()
  const autoSyncDshHome = path.resolve(
    detectionOptions.dshHome ?? peerEnv.DSH_HOME ?? path.join(autoSyncHomeDir, '.dsh'),
  )
  const effectivePeerUrl = peerUrl ?? peerEnv.DSH_STANDBY_PEER_URL ?? null
  const effectiveLinkKeyFile = linkKeyFile
    ?? peerEnv.DSH_STANDBY_LINK_KEY_FILE
    ?? path.join(effectiveStateDir, 'link-key.txt')
  const roleStore = new RoleStateStore({ stateDir: effectiveStateDir, localRole: 'source' })
  let startupRoleCheck = null
  let stagingSyncInFlight = null
  let profileSyncInFlight = null
  let workspaceFilesSyncInFlight = null
  let activationPrepareInFlight = null
  let activationRunInFlight = null
  const operations = createOperationTracker()
  const standbyPaths = resolveStandbyPaths({ stateDir: effectiveStateDir, side: 'source' })
  const activityLog = getActivityLogger({
    stateDir: effectiveStateDir,
    app: 'source',
    logsDir: standbyPaths.effective.logsDir,
  })
  let lastPreflightSignature = null
  let lastStagingSignature = null
  const logStagingTransition = async payload => {
    const signature = JSON.stringify({
      online: payload?.online ?? false,
      sourceRole: payload?.roleState?.local?.state ?? null,
      targetRole: payload?.roleState?.target?.state ?? null,
      roleOk: payload?.roleState?.check?.ok ?? null,
      targetUpdatedAt: payload?.target?.updatedAt ?? null,
      targetSessions: payload?.target?.sessions?.count ?? null,
      targetObjects: payload?.target?.attachments?.counts?.verifiedObjects ?? null,
    })
    if (signature === lastStagingSignature) return
    lastStagingSignature = signature
    await activityLog.state('target_panel_state', payload?.online ? '目标端面板状态变化' : '目标端离线', {
      online: payload?.online ?? false,
      sourceRole: payload?.roleState?.local?.state ?? null,
      targetRole: payload?.roleState?.target?.state ?? null,
      roleOk: payload?.roleState?.check?.ok ?? null,
      targetUpdatedAt: payload?.target?.updatedAt ?? null,
      targetSessions: payload?.target?.sessions?.count ?? null,
    })
  }

  const currentManifest = (onProgress = null) => {
    if (!manifestInFlight) {
      manifestInFlight = buildInventoryManifest({
        ...detectionOptions,
        ...(typeof onProgress === 'function' ? { onProgress } : {}),
        hashCache: attachmentHashCache,
      }).finally(() => {
        manifestInFlight = null
      })
    }
    return manifestInFlight
  }

  const peerConfig = () => {
    if (!effectivePeerUrl) {
      return {
        configured: false,
        peerUrl: null,
        keyFile: effectiveLinkKeyFile,
        reason: '尚未配置目标端地址。',
      }
    }
    let parsed
    try {
      parsed = new URL(effectivePeerUrl)
    } catch {
      parsed = null
    }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
      return {
        configured: false,
        peerUrl: effectivePeerUrl,
        keyFile: effectiveLinkKeyFile,
        reason: '目标端地址不是有效的 http/https URL。',
      }
    }
    return {
      configured: true,
      peerUrl: effectivePeerUrl.replace(/\/+$/, ''),
      keyFile: effectiveLinkKeyFile,
      reason: null,
    }
  }

  const createPeerClient = async (config, options = {}) => createLinkClientFromFile({
    baseUrl: config.peerUrl,
    keyFile: config.keyFile,
    ...(Number.isInteger(linkChunkBytes) && linkChunkBytes > 0 ? { chunkBytes: linkChunkBytes } : {}),
    ...options,
  })

  const isSourceOperationInFlight = () => Boolean(
    stagingSyncInFlight || profileSyncInFlight || workspaceFilesSyncInFlight
    || activationPrepareInFlight || activationRunInFlight,
  )

  const readStageActionLock = async action => {
    let localRole = null
    try {
      localRole = await roleStore.ensure()
    } catch {}
    const localRoleSummary = localRole ? roleStateSummary(localRole) : null
    if (localRole?.state === 'fenced') {
      return computeFlowActionLocks({ sourceRole: localRoleSummary }).actions?.[action] ?? null
    }
    const config = peerConfig()
    if (!config.configured) return null
    let client
    try {
      client = await createPeerClient(config, { timeoutMs: 6000 })
    } catch {
      return null
    }
    try {
      const ping = await client.ping({ sourceRole: localRoleSummary })
      return ping.flow?.gates?.actions?.[action] ?? null
    } catch {
      return null
    }
  }

  const performAutoSync = async ({ parts = [], reason = 'idle' } = {}) => {
    const config = peerConfig()
    if (!config.configured) {
      throw new AutoSyncError('staging_not_configured', '尚未配置目标接收端或连接密钥。')
    }
    const localRole = await roleStore.ensure()
    if (localRole.state !== 'active' || localRole.owner !== 'source') {
      throw new AutoSyncError('role_state_not_active', '本机当前不是活动写者（已写栅栏），不能同步到目标暂存。')
    }
    const sourceRole = roleStateSummary(localRole)
    const stageLock = await readStageActionLock('autoSync')
    if (stageLock?.locked) {
      throw new AutoSyncError(stageLock.code ?? 'stage_locked', stageLock.message ?? '目标端已进入写入或所有权翻转阶段，自动同步已暂停。')
    }
    const operation = operations.start('auto-sync', {
      label: reason === 'manual' ? '手动触发自动同步' : '自动同步增量到目标暂存',
      message: '生成源端清单（会话/附件/工作区）',
      unit: 'steps',
      total: 5,
    })
    try {
      const manifest = await currentManifest(patch => operation.update({
        message: `生成源端清单：${patch?.message ?? '扫描中'}`,
      }))
      if (!manifest?.ready) {
        throw new AutoSyncError(
          'source_manifest_not_ready',
          `当前源端清单尚未就绪：${manifest?.issues?.[0]?.message ?? '存在阻断项'}`,
        )
      }
      let deltaSummary = null
      const baseline = await readBaseline(effectiveStateDir).catch(() => null)
      if (baseline?.manifest) {
        operation.update({ phase: 'delta', message: '与本地基线比较（只读）', completed: 2, total: 5, unit: 'steps' })
        const diff = await compareManifestToBaseline({ current: manifest, baseline }).catch(() => null)
        if (diff?.summary) deltaSummary = diff.summary
      }
      const client = await createPeerClient(config)
      const resultParts = {}
      let stagingInfo = null
      if (parts.includes('staging')) {
        operation.update({
          phase: 'staging',
          message: '推送会话、附件与 workspace.json 增量到目标暂存',
          completed: 3,
          total: 5,
          unit: 'steps',
        })
        const result = await syncToStaging({
          currentManifest: manifest,
          client,
          sourceRole,
          automation: 'auto-sync',
          onProgress: patch => operation.update({
            phase: 'staging',
            message: `推送暂存：${patch?.message ?? '上传差异'}`,
            ...(Number.isFinite(patch?.completed) ? { completed: patch.completed } : {}),
            ...(Number.isFinite(patch?.total) ? { total: patch.total } : {}),
            ...(typeof patch?.unit === 'string' ? { unit: patch.unit } : {}),
          }),
        })
        stagingInfo = {
          ok: true,
          synced: result.synced === true,
          unchanged: result.unchanged === true,
          targetUpdatedAt: result.target?.updatedAt ?? null,
          uploadedBytes: result.uploaded?.bytes ?? 0,
          uploadedChunks: result.uploaded?.chunks ?? 0,
          uploadedItems: result.uploaded?.count ?? 0,
          sessions: result.target?.sessions?.count ?? manifest.sessions?.count ?? null,
          attachments: result.target?.attachments?.counts?.verifiedObjects ?? null,
        }
        resultParts.staging = stagingInfo
      }
      let workspaceInfo = null
      if (parts.includes('workspaceFiles')) {
        operation.update({
          phase: 'workspace-files',
          message: '推送工作区文件增量到目标暂存',
          completed: 4,
          total: 5,
          unit: 'steps',
        })
        const selection = await readWorkspaceFilesSelection(effectiveStateDir)
        const result = await syncWorkspaceFilesToTarget({
          workspaces: Array.isArray(manifest.workspace?.workspaces) ? manifest.workspace.workspaces : [],
          selectedOptionals: selection?.selectedOptionals ?? [],
          excludedWorkspaceIds: selection?.excludedWorkspaceIds ?? [],
          client,
          sourceRole,
          automation: 'auto-sync',
          onProgress: patch => operation.update({
            phase: 'workspace-files',
            message: `推送工作区文件：${patch?.message ?? '上传对象'}`,
            ...(Number.isFinite(patch?.completed) ? { completed: patch.completed } : {}),
            ...(Number.isFinite(patch?.total) ? { total: patch.total } : {}),
            ...(typeof patch?.unit === 'string' ? { unit: patch.unit } : {}),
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
        resultParts.workspaceFiles = workspaceInfo
      }
      operation.update({ phase: 'finish', message: '自动同步完成，已进入目标暂存', completed: 5, total: 5, unit: 'steps' })
      const summary = {
        reason,
        sessions: manifest.sessions?.count ?? null,
        completeFrames: manifest.sessions?.totalFrames ?? null,
        attachments: manifest.attachments?.counts?.verifiedObjects ?? null,
        workspaces: manifest.workspace?.count ?? null,
        delta: deltaSummary,
        staging: stagingInfo,
        workspaceFiles: workspaceInfo,
      }
      operation.complete({
        message: '自动同步完成（仅写入目标暂存，未触碰活动目标）',
        result: {
          targetUpdatedAt: {
            staging: stagingInfo?.targetUpdatedAt ?? null,
            workspaceFiles: workspaceInfo?.targetUpdatedAt ?? null,
          },
          sessions: summary.sessions,
          attachments: summary.attachments,
          workspaces: summary.workspaces,
        },
      })
      return { parts: resultParts, summary, delta: deltaSummary }
    } catch (error) {
      operation.fail(error)
      throw error
    }
  }

  const sendAutoSyncHeartbeat = async payload => {
    const config = peerConfig()
    if (!config.configured) return null
    const client = await createPeerClient(config, { timeoutMs: 6000 })
    return client.reportSourceStatus(payload)
  }

  const dshSessionActivity = createDshSessionActivityDetector({ dshHome: autoSyncDshHome })
  const collectAutoSyncSnapshot = async () => {
    const { workspaces } = await readAutoSyncWorkspaces(autoSyncDshHome)
    const selection = await readWorkspaceFilesSelection(effectiveStateDir)
    const [snapshot, sessionActivity] = await Promise.all([
      sourceActivitySnapshot({
        dshHome: autoSyncDshHome,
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
    getRole: () => roleStore.ensure(),
    isConfigured: () => peerConfig().configured === true,
    isBusy: isSourceOperationInFlight,
    performSync: performAutoSync,
    sendHeartbeat: sendAutoSyncHeartbeat,
    log: (event, message, details) => activityLog.action(event, message, details),
  })

  const server = http.createServer(async (request, response) => {
    applyCommonHeaders(response)
    try {
      const hostname = normalizeHostname(request.headers.host ?? '')
      if (!hostname || !allowed.has(hostname)) {
        sendText(response, 403, '本机环境检测服务只接受回环地址访问。\n')
        return
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const isBaselineRoute = url.pathname === '/api/baseline'
      const isStagingSyncRoute = url.pathname === '/api/staging/sync'
      const isProfileSyncRoute = url.pathname === '/api/profile/sync'
      const isWorkspacePlanRoute = url.pathname === '/api/workspace-files/plan'
      const isWorkspaceSyncRoute = url.pathname === '/api/workspace-files/sync'
      const isStorageRoute = url.pathname === '/api/storage'
      const isActivationPrepareRoute = url.pathname === '/api/activation/prepare'
      const isActivationFenceRoute = url.pathname === '/api/activation/fence'
      const isActivationClaimRoute = url.pathname === '/api/activation/claim'
      const isActivationExecuteRoute = url.pathname === '/api/activation/execute'
      const isActivationReleaseFenceRoute = url.pathname === '/api/activation/release-fence'
      const isActivationCancelFenceRoute = url.pathname === '/api/activation/cancel-fence'
      const isAutoSyncRoute = url.pathname === '/api/auto-sync'
      const isAutoSyncRunRoute = url.pathname === '/api/auto-sync/run'
      const method = request.method ?? 'GET'
      const isPostOnlyRoute = isStagingSyncRoute || isProfileSyncRoute || isWorkspacePlanRoute
        || isWorkspaceSyncRoute || isActivationPrepareRoute || isActivationFenceRoute
        || isActivationClaimRoute || isActivationExecuteRoute || isActivationReleaseFenceRoute
        || isActivationCancelFenceRoute
      const methodAllowed = (method === 'GET' && !isPostOnlyRoute && !isAutoSyncRunRoute)
        || (isBaselineRoute && (method === 'POST' || method === 'DELETE'))
        || (isPostOnlyRoute && method === 'POST')
        || (isStorageRoute && method === 'POST')
        || ((isAutoSyncRoute || isAutoSyncRunRoute) && method === 'POST')
      if (!methodAllowed) {
        response.setHeader('Allow', isBaselineRoute
          ? 'GET, POST, DELETE'
          : isStorageRoute
            ? 'GET, POST'
            : isAutoSyncRoute
              ? 'GET, POST'
              : (isPostOnlyRoute || isAutoSyncRunRoute)
                ? 'POST'
                : 'GET')
        sendText(response, 405, '该接口不支持此请求方法。\n')
        return
      }
      if (url.pathname === '/api/health') {
        sendJson(response, 200, {
          status: 'ok',
          app: APP_INFO,
          readOnly: true,
        })
        return
      }
      if (url.pathname === '/api/progress') {
        sendJson(response, 200, { ok: true, operations: operations.list(), serverTime: new Date().toISOString() })
        return
      }
      if (isAutoSyncRoute) {
        if (method === 'GET') {
          sendJson(response, 200, autoSyncController.getStatus())
          return
        }
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '自动同步配置需要 application/json。',
          })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 16 * 1024)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '自动同步配置请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(response, 400, { error: 'auto_sync_config_invalid', message: '自动同步配置请求需要 JSON 对象。' })
          return
        }
        const patch = {}
        for (const key of ['enabled', 'pollMs', 'quietMs']) {
          if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key]
        }
        if (Object.keys(patch).length === 0) {
          sendJson(response, 400, {
            error: 'auto_sync_config_empty',
            message: '请求至少需要 enabled / pollMs / quietMs 中的一项。',
          })
          return
        }
        if (patch.enabled === true) {
          const stageLock = await readStageActionLock('autoSync')
          if (stageLock?.locked) {
            sendJson(response, 409, {
              error: stageLock.code ?? 'stage_locked',
              message: stageLock.message ?? '目标端已进入写入或所有权翻转阶段，不能开启自动同步。',
            })
            return
          }
        }
        try {
          const status = await autoSyncController.configure(patch)
          sendJson(response, 200, status)
        } catch (error) {
          if (error instanceof AutoSyncError) {
            sendJson(response, 400, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        return
      }
      if (isAutoSyncRunRoute) {
        const stageLock = await readStageActionLock('autoSync')
        if (stageLock?.locked) {
          sendJson(response, 409, {
            error: stageLock.code ?? 'stage_locked',
            message: stageLock.message ?? '目标端已进入写入或所有权翻转阶段，不能执行自动同步。',
          })
          return
        }
        try {
          const status = await autoSyncController.runNow()
          sendJson(response, 200, status)
        } catch (error) {
          if (error instanceof AutoSyncError) {
            sendJson(response, 409, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        return
      }
      if (url.pathname === '/api/environment') {
        const operation = operations.start('environment', {
          label: '检测本机 DSH 环境',
          message: '读取 DSH 数据目录与 Profile',
          unit: 'steps',
          total: 4,
        })
        try {
          const environment = await detectEnvironment({
            ...detectionOptions,
            onProgress: patch => operation.update(patch),
          })
          operation.complete({
            message: '本机环境检测完成',
            result: {
              detectedAt: environment.detectedAt,
              dshVersion: environment.dsh.version,
              sessions: environment.sessions.count,
              bundles: environment.plugins.bundleCount,
              warnings: environment.warnings.length,
            },
          })
          sendJson(response, 200, environment)
        } catch (error) {
          operation.fail(error)
          throw error
        }
        return
      }
      if (url.pathname === '/api/manifest') {
        const operation = operations.start('manifest', {
          label: '生成源端清单',
          message: '扫描会话、附件与工作区',
          unit: 'steps',
          total: 4,
        })
        try {
          const manifest = await currentManifest(patch => operation.update(patch))
          operation.complete({
            message: manifest.ready ? '源端清单已就绪' : '源端清单存在阻断项',
            result: {
              generatedAt: manifest.generatedAt,
              ready: manifest.ready,
              sessions: manifest.sessions?.count ?? 0,
              attachmentObjects: manifest.attachments?.counts?.verifiedObjects ?? 0,
              issues: manifest.issues?.length ?? 0,
              durationMs: manifest.durationMs ?? null,
            },
          })
          sendJson(response, 200, manifest)
        } catch (error) {
          operation.fail(error)
          throw error
        }
        return
      }
      if (url.pathname === '/api/baseline') {
        if (method === 'GET') {
          const record = await readBaseline(effectiveStateDir)
          sendJson(response, 200, { baseline: baselineMetadata(record) })
          return
        }
        const stageLock = await readStageActionLock('baselineEdit')
        if (stageLock?.locked) {
          sendJson(response, 409, {
            error: stageLock.code ?? 'stage_locked',
            message: stageLock.message ?? '目标端已进入写入或所有权翻转阶段，不能修改源端基线。',
          })
          return
        }
        if (method === 'DELETE') {
          await clearBaseline(effectiveStateDir)
          await activityLog.action('baseline.clear', '清除本机基线', {})
          sendJson(response, 200, { baseline: { exists: false } })
          return
        }
        const operation = operations.start('baseline', {
          label: '记录源端基线',
          message: '重新生成源端清单',
          unit: 'steps',
          total: 4,
        })
        const manifest = await currentManifest(patch => operation.update(patch))
        if (!manifest.ready) {
          operation.fail(new Error('当前清单尚未就绪，不能记录基线。'))
          sendJson(response, 409, {
            error: 'baseline_requires_ready_manifest',
            message: '当前清单尚未就绪，不能记录基线。请先处理清单问题。',
            issues: manifest.issues,
          })
          return
        }
        try {
          const record = await saveBaseline(effectiveStateDir, manifest)
          await activityLog.action('baseline.save', '记录本机基线', {
            sessionCount: manifest.sessions?.count ?? null,
            attachmentObjects: manifest.attachments?.counts?.verifiedObjects ?? null,
            workspaceCount: manifest.workspace?.count ?? null,
          })
          operation.complete({
            message: '已记录源端基线',
            result: {
              recordedAt: record.recordedAt ?? record.createdAt ?? null,
              sessions: manifest.sessions?.count ?? 0,
              attachmentObjects: manifest.attachments?.counts?.verifiedObjects ?? 0,
              workspaces: manifest.workspace?.count ?? 0,
            },
          })
          sendJson(response, 201, { baseline: baselineMetadata(record), manifest })
        } catch (error) {
          operation.fail(error)
          throw error
        }
        return
      }
      if (url.pathname === '/api/delta') {
        const record = await readBaseline(effectiveStateDir)
        if (!record) {
          sendJson(response, 409, {
            error: 'baseline_missing',
            message: '尚未记录本地基线；请先生成清单并记录为基线。',
          })
          return
        }
        const operation = operations.start('delta', {
          label: '检测源端增量',
          message: '重新生成清单并与基线比较',
          unit: 'steps',
          total: 4,
        })
        let current
        let diff
        try {
          current = await currentManifest(patch => operation.update(patch))
          operation.update({ phase: 'compare', message: '比较基线与当前清单', completed: 3, total: 4, unit: 'steps' })
          diff = await compareManifestToBaseline({ current, baseline: record })
          operation.complete({
            message: diff.summary?.changed ? '检测到源端变化' : '源端相对基线无变化',
            result: {
              comparedAt: diff.comparedAt,
              changed: diff.summary?.changed ?? false,
              needsTransfer: diff.summary?.needsTransfer ?? false,
              sessionsAdded: diff.summary?.sessions?.added ?? 0,
              sessionsAppended: diff.summary?.sessions?.appended ?? 0,
              attachmentsAdded: diff.summary?.attachments?.addedObjects ?? 0,
            },
          })
        } catch (error) {
          operation.fail(error)
          throw error
        }
        sendJson(response, 200, {
          baseline: baselineMetadata(record),
          current,
          diff,
        })
        return
      }
      if (url.pathname === '/api/staging/status') {
        const localRole = await roleStore.ensure()
        const localRoleSummary = roleStateSummary(localRole)
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 200, {
            configured: false,
            peerUrl: config.peerUrl,
            reason: config.reason,
            startupCheck: startupRoleCheck,
            roleState: { local: localRoleSummary, target: null, check: null, error: null },
          })
          return
        }
        let client
        try {
          client = await createPeerClient(config)
        } catch (error) {
          sendJson(response, 200, {
            configured: false,
            peerUrl: config.peerUrl,
            reason: error.message,
            startupCheck: startupRoleCheck,
          })
          return
        }
        try {
          const ping = await client.ping({ sourceRole: localRoleSummary })
          const targetRole = ping.roleState ?? null
          const roleCheck = ping.roleCheck ?? evaluateRolePair(localRoleSummary, targetRole)
          const statusPayload = {
            configured: true,
            peerUrl: config.peerUrl,
            online: true,
            protocol: ping.protocol,
            role: ping.role,
            app: ping.app,
            receivedAt: ping.receivedAt,
            target: ping.staging,
            flow: ping.flow ?? null,
            startupCheck: startupRoleCheck,
            roleState: {
              local: localRoleSummary,
              target: targetRole,
              check: roleCheck,
              error: ping.roleError ?? null,
            },
          }
          await logStagingTransition(statusPayload)
          sendJson(response, 200, statusPayload)
        } catch (error) {
          const statusPayload = {
            configured: true,
            peerUrl: config.peerUrl,
            online: false,
            error: {
              code: error.code ?? 'link_error',
              message: error.message,
            },
            startupCheck: startupRoleCheck,
            roleState: { local: localRoleSummary, target: null, check: null, error: null },
          }
          await logStagingTransition(statusPayload)
          sendJson(response, 200, statusPayload)
        }
        return
      }
      if (url.pathname === '/api/staging/sync') {
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 409, {
            error: 'staging_not_configured',
            message: '尚未配置目标接收端或连接密钥。',
          })
          return
        }
        const localRole = await roleStore.ensure()
        if (localRole.state !== 'active') {
          sendJson(response, 409, {
            error: 'role_state_not_active',
            message: '本机当前不是活动写者（已写栅栏），不能发起同步到目标暂存。',
          })
          return
        }
        if (autoSyncController.isSyncing()) {
          sendJson(response, 409, {
            error: 'auto_sync_in_progress',
            message: '自动同步正在推送增量，请稍后再试。',
          })
          return
        }
        const stageLock = await readStageActionLock('stagingSync')
        if (stageLock?.locked) {
          sendJson(response, 409, {
            error: stageLock.code ?? 'stage_locked',
            message: stageLock.message ?? '目标端已进入写入或所有权翻转阶段，不能推送暂存。',
          })
          return
        }
        const operation = operations.start('staging-sync', {
          label: '推送暂存到目标端',
          message: '准备源端清单',
          unit: 'steps',
          total: 4,
        })
        const manifest = await currentManifest(patch => operation.update(patch))
        if (!manifest.ready) {
          operation.fail(new Error('当前源端清单尚未就绪，不能同步到目标暂存。'))
          sendJson(response, 409, {
            error: 'source_manifest_not_ready',
            message: '当前源端清单尚未就绪，不能同步到目标暂存。',
            issues: manifest.issues,
          })
          return
        }
        if (!stagingSyncInFlight) {
          stagingSyncInFlight = (async () => {
            const client = await createPeerClient(config)
            return syncToStaging({
              currentManifest: manifest,
              client,
              sourceRole: roleStateSummary(localRole),
              onProgress: patch => operation.update(patch),
            })
          })().finally(() => {
            stagingSyncInFlight = null
          })
        }
        try {
          const result = await stagingSyncInFlight
          operation.complete({
            message: result.unchanged ? '目标暂存已是最新，无需推送' : '已推送到目标暂存并通过目标端校验',
            result: {
              synced: result.synced === true,
              unchanged: result.unchanged === true,
              uploadedBytes: result.uploaded?.bytes ?? 0,
              uploadedChunks: result.uploaded?.chunks ?? 0,
              uploadedItems: result.uploaded?.count ?? 0,
              targetUpdatedAt: result.target?.updatedAt ?? null,
            },
          })
          await activityLog.action('staging.sync', result.unchanged ? '目标暂存无需更新' : '同步到目标暂存完成', {
            synced: result.synced === true,
            unchanged: result.unchanged === true,
            uploadedBytes: result.uploaded?.bytes ?? 0,
            uploadedChunks: result.uploaded?.chunks ?? 0,
            uploadedItems: result.uploaded?.count ?? 0,
          })
          sendJson(response, 200, { ok: true, result })
        } catch (error) {
          if (error instanceof LinkError) {
            operation.fail(error)
            await activityLog.action('staging.sync_failed', '同步到目标暂存失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
          } else {
            operation.fail(error)
            throw error
          }
        }
        return
      }
      if (url.pathname === '/api/profile/sync') {
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 409, {
            error: 'profile_sync_not_configured',
            message: '尚未配置目标接收端或连接密钥。',
          })
          return
        }
        const localRole = await roleStore.ensure()
        if (localRole.state !== 'active') {
          sendJson(response, 409, {
            error: 'role_state_not_active',
            message: '本机当前不是活动写者（已写栅栏），不能同步 Profile 到目标暂存。',
          })
          return
        }
        const stageLock = await readStageActionLock('profileSync')
        if (stageLock?.locked) {
          sendJson(response, 409, {
            error: stageLock.code ?? 'stage_locked',
            message: stageLock.message ?? '目标端已进入写入或所有权翻转阶段，不能推送 Profile 插件。',
          })
          return
        }
        const environment = await detectEnvironment(detectionOptions)
        const profileDir = environment?.dsh?.profileDir
        if (typeof profileDir !== 'string' || !profileDir) {
          sendJson(response, 409, {
            error: 'profile_dir_missing',
            message: '源端 Profile 目录不可用，不能同步 Profile。',
          })
          return
        }
        const operation = operations.start('profile-sync', {
          label: '推送 Profile 插件到目标暂存',
          message: '准备 Profile 插件清单',
          unit: 'bytes',
          total: null,
        })
        if (!profileSyncInFlight) {
          profileSyncInFlight = (async () => {
            const client = await createPeerClient(config)
            return syncProfileToTarget({
              profileDir,
              client,
              sourceRole: roleStateSummary(localRole),
              onProgress: patch => operation.update(patch),
            })
          })().finally(() => {
            profileSyncInFlight = null
          })
        }
        try {
          const result = await profileSyncInFlight
          operation.complete({
            message: 'Profile 插件已推送到目标暂存',
            result: {
              files: result.files,
              bytes: result.bytes,
              chunks: result.chunks,
              bundles: result.staged?.profile?.bundles?.length ?? 0,
            },
          })
          await activityLog.action('profile.sync', '同步 Profile 插件到目标暂存', {
            files: result.files,
            bytes: result.bytes,
            chunks: result.chunks,
            bundleCount: result.staged?.profile?.bundles?.length ?? 0,
            excludedBundles: result.staged?.profile?.excludedBundles ?? [],
            configIncluded: result.staged?.configIncluded === true,
          })
          sendJson(response, 200, { ok: true, result })
        } catch (error) {
          if (error instanceof LinkError || error instanceof ProfileSyncError) {
            operation.fail(error)
            await activityLog.action('profile.sync_failed', '同步 Profile 插件失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
          } else {
            operation.fail(error)
            throw error
          }
        }
        return
      }
      if (url.pathname === '/api/workspace-files/plan') {
        let body = {}
        try {
          const raw = await readRequestBody(request)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, {
            error: 'invalid_json',
            message: '工作区文件盘点请求不是有效 JSON 或请求体过大。',
          })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(response, 400, { error: 'invalid_workspace_plan_request', message: '工作区文件盘点请求需要 JSON 对象。' })
          return
        }
        const selectedOptionals = body.selectedOptionals ?? []
        const excludedWorkspaceIds = body.excludedWorkspaceIds ?? []
        if (!Array.isArray(selectedOptionals)
          || selectedOptionals.some(item => typeof item !== 'string' || !item.includes('::'))
          || !Array.isArray(excludedWorkspaceIds)
          || excludedWorkspaceIds.some(item => typeof item !== 'string')) {
          sendJson(response, 400, {
            error: 'invalid_workspace_plan_request',
            message: 'selectedOptionals 必须是 “工作区ID::目录” 字符串数组，excludedWorkspaceIds 必须是字符串数组。',
          })
          return
        }
        const operation = operations.start('workspace-plan', {
          label: '盘点业务工作区文件',
          message: '读取源端清单与工作区登记',
          unit: 'steps',
          total: 4,
        })
        try {
          const manifest = await currentManifest(patch => operation.update(patch))
          const workspaces = Array.isArray(manifest?.workspace?.workspaces)
            ? manifest.workspace.workspaces
            : []
          await writeWorkspaceFilesSelection(effectiveStateDir, {
            selectedOptionals,
            excludedWorkspaceIds,
          }).catch(() => {})
          const plan = await scanWorkspaceFiles({
            workspaces,
            selectedOptionals,
            excludedWorkspaceIds,
            onProgress: patch => operation.update(patch),
          })
          operation.complete({
            message: `盘点完成：${plan.totals.includedFiles} 个文件`,
            result: {
              generatedAt: plan.generatedAt,
              durationMs: plan.durationMs,
              includedFiles: plan.totals.includedFiles,
              includedBytes: plan.totals.includedBytes,
              optionalDirectories: plan.totals.optionalDirectories,
              excludedWorkspaces: plan.totals.excludedWorkspaces,
              fileLimitExceeded: plan.fileLimitExceeded === true,
              issues: plan.issues?.length ?? 0,
            },
          })
          await activityLog.action('workspace_files.plan', '盘点工作区文件', {
            includedFiles: plan.totals.includedFiles,
            includedBytes: plan.totals.includedBytes,
            optionalDirectories: plan.totals.optionalDirectories,
            optionalBytes: plan.totals.optionalBytes,
            selectedOptionalDirectories: plan.totals.selectedOptionalDirectories,
            selectedOptionalCount: selectedOptionals.length,
            excludedWorkspaceCount: plan.totals.excludedWorkspaces,
            fileLimitExceeded: plan.fileLimitExceeded === true,
            issueCount: Array.isArray(plan.issues) ? plan.issues.length : 0,
          })
          sendJson(response, 200, { ok: true, plan })
        } catch (error) {
          operation.fail(error)
          throw error
        }
        return
      }
      if (url.pathname === '/api/workspace-files/sync') {
        let body = {}
        try {
          const raw = await readRequestBody(request)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, {
            error: 'invalid_json',
            message: '工作区文件同步请求不是有效 JSON 或请求体过大。',
          })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(response, 400, { error: 'invalid_workspace_sync_request', message: '工作区文件同步请求需要 JSON 对象。' })
          return
        }
        const selectedOptionals = body.selectedOptionals ?? []
        const excludedWorkspaceIds = body.excludedWorkspaceIds ?? []
        if (!Array.isArray(selectedOptionals)
          || selectedOptionals.some(item => typeof item !== 'string' || !item.includes('::'))
          || !Array.isArray(excludedWorkspaceIds)
          || excludedWorkspaceIds.some(item => typeof item !== 'string')) {
          sendJson(response, 400, {
            error: 'invalid_workspace_sync_request',
            message: 'selectedOptionals 必须是 “工作区ID::目录” 字符串数组，excludedWorkspaceIds 必须是字符串数组。',
          })
          return
        }
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 409, { error: 'workspace_sync_not_configured', message: '尚未配置目标接收端或连接密钥。' })
          return
        }
        const localRole = await roleStore.ensure()
        if (localRole.state !== 'active') {
          sendJson(response, 409, {
            error: 'role_state_not_active',
            message: '本机当前不是活动写者（已写栅栏），不能同步工作区文件到目标暂存。',
          })
          return
        }
        if (autoSyncController.isSyncing()) {
          sendJson(response, 409, {
            error: 'auto_sync_in_progress',
            message: '自动同步正在推送增量，请稍后再试。',
          })
          return
        }
        const stageLock = await readStageActionLock('workspaceSync')
        if (stageLock?.locked) {
          sendJson(response, 409, {
            error: stageLock.code ?? 'stage_locked',
            message: stageLock.message ?? '目标端已进入写入或所有权翻转阶段，不能推送工作区文件。',
          })
          return
        }
        const operation = operations.start('workspace-sync', {
          label: '推送业务工作区文件到目标暂存',
          message: '准备源端清单与工作区文件清单',
          unit: 'steps',
          total: 4,
        })
        const manifest = await currentManifest(patch => operation.update(patch))
        const workspaces = Array.isArray(manifest?.workspace?.workspaces)
          ? manifest.workspace.workspaces
          : []
        await writeWorkspaceFilesSelection(effectiveStateDir, {
          selectedOptionals,
          excludedWorkspaceIds,
        }).catch(() => {})
        if (!workspaceFilesSyncInFlight) {
          workspaceFilesSyncInFlight = (async () => {
            const client = await createPeerClient(config)
            return syncWorkspaceFilesToTarget({
              workspaces,
              selectedOptionals,
              excludedWorkspaceIds,
              client,
              sourceRole: roleStateSummary(localRole),
              onProgress: patch => operation.update(patch),
            })
          })().finally(() => {
            workspaceFilesSyncInFlight = null
          })
        }
        try {
          const result = await workspaceFilesSyncInFlight
          operation.complete({
            message: '业务工作区文件已推送到目标暂存',
            result: {
              files: result.files,
              totalBytes: result.totalBytes,
              uploadedObjects: result.uploadedObjects,
              uploadedBytes: result.uploadedBytes,
              reusedObjects: result.reusedObjects,
              chunks: result.chunks,
            },
          })
          await activityLog.action('workspace_files.sync', '同步工作区文件到目标暂存', {
            files: result.files,
            totalBytes: result.totalBytes,
            uploadedObjects: result.uploadedObjects,
            uploadedBytes: result.uploadedBytes,
            reusedObjects: result.reusedObjects,
            chunks: result.chunks,
            selectedOptionalCount: selectedOptionals.length,
            excludedWorkspaceCount: excludedWorkspaceIds.length,
          })
          sendJson(response, 200, { ok: true, result })
        } catch (error) {
          if (error instanceof LinkError || error instanceof WorkspaceFilesSyncError) {
            operation.fail(error)
            await activityLog.action('workspace_files.sync_failed', '同步工作区文件失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
          } else {
            operation.fail(error)
            throw error
          }
        }
        return
      }
      if (url.pathname === '/api/activation/execute') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '执行激活器需要 application/json。',
          })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '执行激活器请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirm !== true) {
          sendJson(response, 400, {
            error: 'activation_run_confirmation_required',
            message: '执行激活器必须显式提交 confirm:true。',
          })
          return
        }
        const writeOnly = body.writeOnly === true
        if (activationRunInFlight) {
          sendJson(response, 409, {
            error: 'activation_run_in_progress',
            message: '已有激活器正在运行，请等待其完成。',
          })
          return
        }
        if (autoSyncController.isSyncing()) {
          sendJson(response, 409, {
            error: 'auto_sync_in_progress',
            message: '自动同步正在推送增量，请稍后再执行激活器。',
          })
          return
        }
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 409, {
            error: 'activation_not_configured',
            message: '尚未配置目标接收端或连接密钥。',
          })
          return
        }
        let client
        try {
          client = await createPeerClient(config)
        } catch (error) {
          if (error instanceof LinkError) {
            sendJson(response, 409, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        activationRunInFlight = true
        const operation = operations.start('activation-execute', {
          label: writeOnly ? '仅写入目标数据（不翻转所有权）' : '激活执行器（写入与所有权翻转）',
          message: '准备执行激活器',
          unit: 'steps',
          total: 9,
        })
        try {
          const run = await runSourceActivation({
            stateDir: effectiveStateDir,
            roleStore,
            client,
            confirm: true,
            writeOnly,
            onProgress: patch => operation.update(patch),
            ...(systemProbe ? { probeSource: async () => systemProbe({}) } : {}),
          })
          operation.complete({
            message: writeOnly ? '仅写入目标数据完成（未翻转所有权）' : '激活执行器完成（已写入目标并翻转所有权）',
            result: {
              runId: run.runId,
              mode: run.mode,
              sourceState: run.sourceRoleAfter?.state ?? null,
              sourceOwner: run.sourceRoleAfter?.owner ?? null,
              targetState: run.targetRoleAfter?.state ?? null,
              targetOwner: run.targetRoleAfter?.owner ?? null,
              generation: run.sourceRoleAfter?.generation ?? null,
              ownershipFlipped: run.ownershipFlipped === true,
            },
          })
          await activityLog.action('activation.execute', writeOnly
            ? '激活器仅写入目标数据（未翻转所有权）'
            : '激活器完成写栅栏、目标写入与所有权翻转', {
            runId: run.runId,
            activationId: run.activationId,
            mode: run.mode,
            ownershipFlipped: run.ownershipFlipped,
            sourceState: run.sourceRoleAfter?.state ?? null,
            sourceOwner: run.sourceRoleAfter?.owner ?? null,
            generation: run.sourceRoleAfter?.generation ?? null,
          })
          sendJson(response, 200, { ok: true, run })
        } catch (error) {
          operation.fail(error)
          if (error instanceof ActivationRunError || error instanceof LinkError || error instanceof RoleFlipError) {
            await activityLog.action('activation.execute_failed', '激活器执行失败', {
              runId: error.run?.runId ?? null,
              activationId: error.run?.activationId ?? null,
              code: error.code,
              step: error.step ?? error.run?.error?.step ?? null,
              mode: error.run?.mode ?? null,
              ownershipFlipped: error.run?.ownershipFlipped ?? false,
              message: error.message,
            })
            sendJson(response, 409, {
              ok: false,
              error: error.code,
              message: error.message,
              step: error.step ?? null,
              run: error.run ?? null,
            })
          } else {
            throw error
          }
        } finally {
          activationRunInFlight = null
        }
        return
      }
      if (url.pathname === '/api/activation/release-fence') {
        let body
        try {
          const raw = await readRequestBody(request)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '解除源端写栅栏请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirm !== true) {
          sendJson(response, 400, {
            error: 'activation_release_confirmation_required',
            message: '解除源端写栅栏必须显式提交 confirm:true。',
          })
          return
        }
        if (activationRunInFlight) {
          sendJson(response, 409, { error: 'activation_run_in_progress', message: '已有激活器正在运行，请等待其完成。' })
          return
        }
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 409, { error: 'activation_not_configured', message: '尚未配置目标接收端或连接密钥。' })
          return
        }
        const operation = operations.start('activation-release-fence', {
          label: '解除源端写栅栏（未写入目标文件）',
          message: '核对目标状态并解除源端写栅栏',
          unit: 'steps',
          total: null,
        })
        try {
          const client = await createPeerClient(config)
          const result = await releaseFailedSourceFence({
            stateDir: effectiveStateDir,
            roleStore,
            client,
            confirm: true,
          })
          await activityLog.action('activation.fence_released', '解除源端写栅栏（未写入目标文件）', {
            previousActivationId: result.previousActivationId,
            generation: result.roleState.generation,
          })
          operation.complete({
            message: '源端写栅栏已解除',
            result: {
              previousActivationId: result.previousActivationId,
              generation: result.roleState.generation,
            },
          })
          sendJson(response, 200, { ok: true, ...result })
        } catch (error) {
          operation.fail(error)
          if (error instanceof ActivationRunError || error instanceof LinkError) {
            await activityLog.action('activation.fence_release_failed', '解除源端写栅栏失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { ok: false, error: error.code, message: error.message })
          } else {
            throw error
          }
        }
        return
      }
      if (url.pathname === '/api/activation/cancel-fence') {
        let body
        try {
          const raw = await readRequestBody(request)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '取消源端写栅栏请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirm !== true) {
          sendJson(response, 400, {
            error: 'activation_fence_cancel_confirmation_required',
            message: '取消源端写栅栏必须显式提交 confirm:true。',
          })
          return
        }
        if (activationRunInFlight || activationPrepareInFlight) {
          sendJson(response, 409, {
            error: 'activation_run_in_progress',
            message: '已有激活操作正在运行，请等待其完成。',
          })
          return
        }
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 409, { error: 'activation_not_configured', message: '尚未配置目标接收端或连接密钥。' })
          return
        }
        const operation = operations.start('activation-cancel-fence', {
          label: '取消源端写栅栏（恢复活动源端）',
          message: '核对目标状态并恢复活动源端',
          unit: 'steps',
          total: null,
        })
        try {
          const client = await createPeerClient(config)
          const result = await cancelSourceFence({
            stateDir: effectiveStateDir,
            roleStore,
            client,
            confirm: true,
          })
          await activityLog.action('activation.fence_cancelled', '取消源端写栅栏（恢复活动源端）', {
            previousActivationId: result.previousActivationId,
            generation: result.roleState.generation,
            targetRole: result.targetRole?.state ?? null,
            targetDshProcessCount: result.targetDshProcessCount ?? null,
            confirmationCleared: result.confirmationCleared === true,
          })
          operation.complete({
            message: '源端已恢复活动写者',
            result: {
              previousActivationId: result.previousActivationId,
              generation: result.roleState.generation,
              confirmationCleared: result.confirmationCleared === true,
            },
          })
          sendJson(response, 200, { ok: true, ...result })
        } catch (error) {
          operation.fail(error)
          if (error instanceof ActivationRunError || error instanceof LinkError) {
            await activityLog.action('activation.fence_cancel_failed', '取消源端写栅栏失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { ok: false, error: error.code, message: error.message })
          } else {
            throw error
          }
        }
        return
      }
      if (url.pathname === '/api/activation/fence') {
        const confirmationStatus = await getActivationConfirmationStatus(effectiveStateDir)
        if (!confirmationStatus.valid) {
          sendJson(response, 409, {
            error: 'activation_confirmation_invalid',
            message: confirmationStatus.confirmation
              ? '激活确认已过期，请重新执行激活准备。'
              : '尚无激活确认，请先执行激活准备。',
          })
          return
        }
        const operation = operations.start('activation-fence', {
          label: '源端进入写栅栏',
          message: '写入本机源端写栅栏状态',
          unit: 'steps',
          total: null,
        })
        try {
          const role = await fenceSourceOwnership({
            roleStore,
            activationId: confirmationStatus.confirmation.id,
          })
          await activityLog.action('activation.fence', '源端进入写栅栏（fenced）', {
            activationId: role.activationId,
            generation: role.generation,
          })
          operation.complete({
            message: '源端已进入写栅栏',
            result: {
              activationId: role.activationId,
              generation: role.generation,
            },
          })
          sendJson(response, 200, {
            ok: true,
            roleState: roleStateSummary(role),
            activationId: role.activationId,
          })
        } catch (error) {
          operation.fail(error)
          if (error instanceof RoleFlipError) {
            await activityLog.action('activation.fence_failed', '源端进入写栅栏失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
          } else {
            throw error
          }
        }
        return
      }
      if (url.pathname === '/api/activation/claim') {
        const confirmationStatus = await getActivationConfirmationStatus(effectiveStateDir)
        if (!confirmationStatus.confirmation) {
          sendJson(response, 409, { error: 'activation_confirmation_missing', message: '尚无激活确认，请先执行激活准备。' })
          return
        }
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 409, { error: 'activation_not_configured', message: '尚未配置目标接收端或连接密钥。' })
          return
        }
        const activationId = confirmationStatus.confirmation.id
        const operation = operations.start('activation-claim', {
          label: '完成所有权翻转',
          message: '声明目标所有权并写入源端角色',
          unit: 'steps',
          total: null,
        })
        try {
          const client = await createPeerClient(config)
          const role = await completeSourceOwnership({
            roleStore,
            activationId,
            claim: async ({ activationId: id, generation }) => {
              await client.activationClaim({ activationId: id, generation })
            },
          })
          await activityLog.action('activation.claim', '源端完成所有权翻转（fenced/owner=target）', {
            activationId,
            generation: role.generation,
            owner: role.owner,
            state: role.state,
          })
          operation.complete({
            message: '所有权翻转完成',
            result: {
              activationId,
              generation: role.generation,
              owner: role.owner,
              state: role.state,
            },
          })
          sendJson(response, 200, {
            ok: true,
            roleState: roleStateSummary(role),
            activationId,
          })
        } catch (error) {
          operation.fail(error)
          if (error instanceof RoleFlipError || error instanceof LinkError) {
            await activityLog.action('activation.claim_failed', '所有权翻转失败', {
              activationId,
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
          } else {
            throw error
          }
        }
        return
      }
      if (url.pathname === '/api/activation/run') {
        const run = await readActivationRun(effectiveStateDir)
        sendJson(response, 200, { ok: true, run })
        return
      }
      if (url.pathname === '/api/activation/confirmation') {
        const status = await getActivationConfirmationStatus(effectiveStateDir)
        sendJson(response, 200, { ok: true, ...status })
        return
      }
      if (url.pathname === '/api/activation/prepare') {
        const config = peerConfig()
        if (!config.configured) {
          sendJson(response, 409, { error: 'activation_prepare_not_configured', message: '尚未配置目标接收端或连接密钥。' })
          return
        }
        const localRole = await roleStore.ensure()
        if (localRole.state !== 'active') {
          sendJson(response, 409, { error: 'role_state_not_active', message: '本机当前不是活动写者，不能执行激活准备。' })
          return
        }
        if (autoSyncController.isSyncing()) {
          sendJson(response, 409, {
            error: 'auto_sync_in_progress',
            message: '自动同步正在推送增量，请稍后再执行激活准备。',
          })
          return
        }
        const stageLock = await readStageActionLock('activationPrepare')
        if (stageLock?.locked) {
          sendJson(response, 409, {
            error: stageLock.code ?? 'stage_locked',
            message: stageLock.message ?? '目标端已进入写入或所有权翻转阶段，不能重新执行激活准备。',
          })
          return
        }
        const operation = operations.start('activation-prepare', {
          label: '激活前准备（最终同步与只读预检）',
          message: '重新生成源端清单',
          unit: 'steps',
          total: 5,
        })
        const manifest = await currentManifest()
        if (!manifest?.ready) {
          operation.fail(new Error('源端清单尚未就绪，不能执行激活准备。'))
          sendJson(response, 409, { error: 'source_manifest_not_ready', message: '源端清单尚未就绪，不能执行激活准备。' })
          return
        }
        const sourceRole = roleStateSummary(localRole)
        if (!activationPrepareInFlight) {
          activationPrepareInFlight = (async () => {
            const client = await createPeerClient(config)
            operation.update({ phase: 'staging', message: '推送最终暂存差异', completed: 1, total: 5, unit: 'steps' })
            const staging = await syncToStaging({
              currentManifest: manifest,
              client,
              sourceRole,
            })
            const environment = await detectEnvironment(detectionOptions)
            const profileDir = environment?.dsh?.profileDir
            if (typeof profileDir !== 'string' || !profileDir) {
              throw new LinkError('profile_dir_missing', '源端 Profile 目录不可用，不能执行激活准备。')
            }
            operation.update({ phase: 'profile', message: '推送 Profile 插件投影', completed: 2, total: 5, unit: 'steps' })
            const profile = await syncProfileToTarget({ profileDir, client, sourceRole })
            operation.update({ phase: 'workspace-files', message: '推送业务工作区文件', completed: 3, total: 5, unit: 'steps' })
            const selection = await readWorkspaceFilesSelection(effectiveStateDir)
            const selectedOptionals = selection?.selectedOptionals ?? []
            const excludedWorkspaceIds = selection?.excludedWorkspaceIds ?? []
            const workspaces = Array.isArray(manifest?.workspace?.workspaces) ? manifest.workspace.workspaces : []
            const workspaceFiles = await syncWorkspaceFilesToTarget({
              workspaces,
              selectedOptionals,
              excludedWorkspaceIds,
              client,
              sourceRole,
            })
            const built = await buildWorkspaceFileManifest({
              workspaces,
              selectedOptionals,
              excludedWorkspaceIds,
            })
            const sourceWorkspaceFiles = {
              fingerprint: workspaceManifestFingerprint(built.manifest),
              summary: built.manifest.summary,
              selectedOptionals,
            }
            operation.update({ phase: 'preflight', message: '执行目标端只读预检', completed: 4, total: 5, unit: 'steps' })
            const targetResponse = await client.activationPreflight({
              sourceRole,
              sourceProfile: manifest?.profile ?? null,
              sourceWorkspaceFiles,
            })
            const targetPreflight = targetResponse.preflight ?? null
            const prepared = {
              staging: {
                synced: staging.synced === true,
                unchanged: staging.unchanged === true,
                uploadedBytes: staging.uploaded?.bytes ?? 0,
              },
              profile: { files: profile.files ?? 0, bytes: profile.bytes ?? 0 },
              workspaceFiles: {
                files: workspaceFiles.files ?? 0,
                totalBytes: workspaceFiles.totalBytes ?? 0,
                uploadedObjects: workspaceFiles.uploadedObjects ?? 0,
                uploadedBytes: workspaceFiles.uploadedBytes ?? 0,
                reusedObjects: workspaceFiles.reusedObjects ?? 0,
              },
              selectedOptionals,
              excludedWorkspaceIds,
            }
            if (!targetPreflight || (targetPreflight.blockers ?? []).length > 0) {
              operation.complete({
                message: '目标端预检存在阻断项，未生成激活确认',
                result: { blocked: true, blockers: (targetPreflight?.blockers ?? []).length },
              })
              return {
                ok: false,
                blocked: true,
                blockers: targetPreflight?.blockers ?? [{ code: 'target_preflight_missing', message: '目标预检未返回结果。', scope: 'target' }],
                warnings: targetPreflight?.warnings ?? [],
                summary: prepared,
              }
            }
            const confirmation = await createActivationConfirmation({
              stateDir: effectiveStateDir,
              generation: localRole.generation,
              sourceRole,
              targetRole: targetPreflight.roleState ?? null,
              fingerprints: {
                workspaceFiles: sourceWorkspaceFiles.fingerprint,
                targetStagingUpdatedAt: targetPreflight.staging?.updatedAt ?? null,
                profileStagedAt: targetPreflight.profile?.stagedProfile?.updatedAt ?? null,
              },
              prepared,
            })
            operation.complete({
              message: '激活前准备完成，已生成限时确认',
              result: {
                confirmationId: confirmation.id,
                expiresAt: confirmation.expiresAt,
                sessions: staging.uploaded?.count ?? 0,
                profileBytes: profile.bytes ?? 0,
                workspaceFiles: workspaceFiles.files ?? 0,
              },
            })
            return { ok: true, blocked: false, confirmation, targetWarnings: targetPreflight.warnings ?? [] }
          })().finally(() => {
            activationPrepareInFlight = null
          })
        }
        try {
          const result = await activationPrepareInFlight
          await activityLog.action('activation.prepare', result.ok ? '激活准备完成并生成确认' : '激活准备被目标预检阻断', {
            ok: result.ok === true,
            blocked: result.blocked === true,
            confirmationId: result.confirmation?.id ?? null,
            blockerCodes: (result.blockers ?? []).map(item => item.code),
            workspaceFiles: result.confirmation?.prepared?.workspaceFiles ?? result.summary?.workspaceFiles ?? null,
          })
          if (result.ok && result.confirmation) {
            sendJson(response, 200, {
              ok: true,
              confirmation: result.confirmation,
              targetWarnings: result.targetWarnings ?? [],
            })
          } else {
            sendJson(response, 409, {
              error: 'activation_prepare_blocked',
              message: '目标端预检存在阻断项，未生成激活确认。',
              blockers: result.blockers ?? [],
              warnings: result.warnings ?? [],
              summary: result.summary ?? null,
            })
          }
        } catch (error) {
          operation.fail(error)
          if (error instanceof LinkError || error instanceof ProfileSyncError
            || error instanceof WorkspaceFilesSyncError) {
            await activityLog.action('activation.prepare_failed', '激活准备失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
          } else {
            throw error
          }
        }
        return
      }
      if (url.pathname === '/api/activation/preflight') {
        const localRole = await roleStore.ensure()
        const localRoleSummary = roleStateSummary(localRole)
        const blockers = []
        const warnings = []
        let manifest = null
        try {
          manifest = await currentManifest()
        } catch (error) {
          blockers.push({
            code: 'source_manifest_failed',
            scope: 'source',
            message: `源端清单生成失败：${error.message}`,
          })
        }
        if (!manifest?.ready) {
          blockers.push({
            code: 'source_manifest_not_ready',
            scope: 'source',
            message: '源端清单尚未就绪，不能进入激活。',
          })
        }
        if (localRole.state !== 'active') {
          blockers.push({
            code: 'source_role_not_active',
            scope: 'source',
            message: '源端当前不是活动写者，不能开始激活。',
          })
        }

        const config = peerConfig()
        let targetPreflight = null
        let targetRoleState = null
        let roleCheck = null
        if (!config.configured) {
          blockers.push({
            code: 'staging_not_configured',
            scope: 'source',
            message: config.reason ?? '尚未配置目标接收端。',
          })
          roleCheck = evaluateRolePair(localRoleSummary, null)
        } else {
          try {
            const client = await createPeerClient(config)
            let sourceWorkspaceFiles = null
            try {
              const selection = await readWorkspaceFilesSelection(effectiveStateDir)
              const workspaces = Array.isArray(manifest?.workspace?.workspaces)
                ? manifest.workspace.workspaces
                : []
              const built = await buildWorkspaceFileManifest({
                workspaces,
                selectedOptionals: selection?.selectedOptionals ?? [],
                excludedWorkspaceIds: selection?.excludedWorkspaceIds ?? [],
              })
              sourceWorkspaceFiles = {
                fingerprint: workspaceManifestFingerprint(built.manifest),
                summary: built.manifest.summary,
                selectedOptionals: selection?.selectedOptionals ?? [],
              }
            } catch (error) {
              blockers.push({
                code: error.code ?? 'source_workspace_files_plan_failed',
                scope: 'source',
                message: `源端工作区文件清单生成失败：${error.message}`,
              })
            }
            const response = await client.activationPreflight({
              sourceRole: localRoleSummary,
              sourceProfile: manifest?.profile ?? null,
              ...(sourceWorkspaceFiles ? { sourceWorkspaceFiles } : {}),
            })
            targetPreflight = response.preflight ?? null
            targetRoleState = targetPreflight?.roleState ?? null
            roleCheck = targetPreflight?.roleCheck
              ?? (targetRoleState ? evaluateRolePair(localRoleSummary, targetRoleState) : null)
            for (const item of targetPreflight?.blockers ?? []) {
              blockers.push({ ...item, scope: item.scope ?? 'target' })
            }
            for (const item of targetPreflight?.warnings ?? []) {
              warnings.push({ ...item, scope: item.scope ?? 'target' })
            }
          } catch (error) {
            if (error instanceof LinkError) {
              blockers.push({
                code: error.code ?? 'target_preflight_failed',
                scope: 'shared',
                message: error.message,
              })
            } else {
              throw error
            }
          }
        }

        let sourceCredentials = null
        if (manifest?.dsh?.home) {
          try {
            sourceCredentials = await inspectCredentials({
              dshHome: manifest.dsh.home,
              profileDir: path.join(manifest.dsh.home, 'profiles', manifest.dsh.profile ?? 'desktop'),
            })
          } catch (error) {
            warnings.push({
              code: 'source_credentials_unreadable',
              scope: 'source',
              message: `源端凭据盘点失败：${error.message}`,
            })
          }
        }
        const targetCredentials = targetPreflight?.credentials ?? null
        let credentialPolicy = null
        try {
          credentialPolicy = assessCredentialSync({
            sourceInventory: sourceCredentials,
            targetInventory: targetCredentials,
          })
          for (const warning of credentialPolicy.warnings ?? []) {
            warnings.push({ ...warning, scope: warning.scope ?? 'shared' })
          }
        } catch (error) {
          warnings.push({
            code: 'credential_policy_failed',
            scope: 'shared',
            message: `凭据同步策略检查失败：${error.message}`,
          })
        }

        const unique = items => {
          const seen = new Set()
          const result = []
          for (const item of items) {
            if (!item || typeof item.code !== 'string') continue
            const key = `${item.code}:${item.scope ?? ''}:${item.message ?? ''}`
            if (seen.has(key)) continue
            seen.add(key)
            result.push(item)
          }
          return result
        }
        const finalBlockers = unique(blockers)
        const preflightPayload = {
          ready: finalBlockers.length === 0,
          generatedAt: new Date().toISOString(),
          roleState: {
            local: localRoleSummary,
            target: targetRoleState,
            check: roleCheck,
          },
          source: {
            manifestReady: manifest?.ready === true,
            issueCount: Array.isArray(manifest?.issues) ? manifest.issues.length : 0,
            profile: manifest?.profile
              ? {
                  name: manifest.profile.name ?? null,
                  dshVersion: manifest.profile.dshVersion ?? null,
                  bundleCount: manifest.profile.bundleCount ?? 0,
                  extraDependencyCount: manifest.profile.extraDependencyCount ?? 0,
                }
              : null,
          },
          target: targetPreflight,
          credentials: {
            source: sourceCredentials,
            target: targetCredentials,
            sync: credentialPolicy,
          },
          blockers: finalBlockers,
          warnings: unique(warnings),
        }
        const blockerCodes = preflightPayload.blockers.map(item => item.code).sort()
        const warningCodes = preflightPayload.warnings.map(item => item.code).sort()
        const preflightSignature = JSON.stringify({
          ready: preflightPayload.ready,
          blockerCodes,
          warningCodes,
          targetRole: targetRoleState?.state ?? null,
          sourceRole: localRoleSummary?.state ?? null,
          targetUpdatedAt: targetPreflight?.staging?.updatedAt ?? null,
          targetSessions: targetPreflight?.staging?.sessions?.count ?? null,
          mappedWorkspaces: targetPreflight?.pathMapping?.summary?.mappedCount ?? null,
          excludedWorkspaces: targetPreflight?.pathMapping?.summary?.excludedCount ?? null,
          alignedSessions: targetPreflight?.sessionAlignment?.summary?.alignedSessions ?? null,
          profileOk: targetPreflight?.profile?.compatibility?.ok ?? null,
          workspaceFilesSynced: targetPreflight?.workspaceFiles?.synced ?? null,
        })
        await activityLog.action('preflight.run', '运行激活预检', {
          ready: preflightPayload.ready,
          blockerCodes,
          warningCodes,
        })
        if (preflightSignature !== lastPreflightSignature) {
          const previous = lastPreflightSignature
          lastPreflightSignature = preflightSignature
          await activityLog.state('preflight_state_changed', preflightPayload.ready ? '激活预检就绪' : '激活预检存在阻断项', {
            changedFrom: previous === null ? null : JSON.parse(previous),
            changedTo: JSON.parse(preflightSignature),
          })
        }
        sendJson(response, 200, preflightPayload)
        return
      }

      if (url.pathname === '/api/storage') {
        if (method === 'GET') {
          sendJson(response, 200, { ok: true, restartRequired: false, ...describeStandbyPaths(standbyPaths) })
          return
        }
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, { error: 'unsupported_media_type', message: '保存热备目录配置需要 application/json。' })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '热备目录配置请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || !body.paths || typeof body.paths !== 'object' || Array.isArray(body.paths)) {
          sendJson(response, 400, { error: 'invalid_storage_paths_request', message: '热备目录配置请求需要 paths 对象。' })
          return
        }
        const stageLock = await readStageActionLock('storageConfig')
        if (stageLock?.locked) {
          sendJson(response, 409, {
            error: stageLock.code ?? 'stage_locked',
            message: stageLock.message ?? '目标端已进入写入或所有权翻转阶段，不能修改热备目录配置。',
          })
          return
        }
        let resolved
        try {
          resolved = await saveStandbyPathsConfig({ stateDir: effectiveStateDir, side: 'source', updates: body.paths })
        } catch (error) {
          if (error instanceof StandbyPathsError) {
            sendJson(response, 400, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        await activityLog.action('storage.paths_save', '保存热备目录配置', {
          updatedKeys: Object.keys(body.paths),
          restartRequired: true,
        })
        sendJson(response, 200, { ok: true, restartRequired: true, ...describeStandbyPaths(resolved) })
        return
      }
      if (url.pathname === '/api/logs') {
        const rawLimit = Number(url.searchParams.get('limit') ?? 200)
        const { entries, dropped } = await activityLog.readRecent(Number.isFinite(rawLimit) ? rawLimit : 200)
        sendJson(response, 200, {
          ok: true,
          app: 'source',
          file: 'logs/activity.jsonl',
          dropped,
          entries,
        })
        return
      }

      const fileName = STATIC_ROUTES.get(url.pathname)
      if (fileName) {
        const target = path.join(publicDir, fileName)
        const info = await stat(target)
        if (!info.isFile()) {
          sendText(response, 404, '未找到文件。\n')
          return
        }
        const contentType = CONTENT_TYPES.get(path.extname(fileName)) ?? 'application/octet-stream'
        response.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': info.size,
        })
        if (request.method === 'HEAD') {
          response.end()
          return
        }
        createReadStream(target).pipe(response)
        return
      }

      if (url.pathname.startsWith('/api/')) {
        sendJson(response, 404, { error: 'not_found' })
        return
      }
      sendText(response, 404, '未找到页面。\n')
    } catch (error) {
      if (error instanceof BaselineError) {
        if (!response.headersSent) {
          sendJson(response, error.code === 'baseline_read_failed' ? 500 : 409, {
            error: error.code,
            message: error.message,
          })
        }
        return
      }
      console.error('[dsh-warm-standby] request failed:', error?.message ?? error)
      if (!response.headersSent) {
        if (request.url?.startsWith('/api/')) sendJson(response, 500, { error: 'internal_error' })
        else sendText(response, 500, '服务内部错误。\n')
      } else {
        response.destroy()
      }
    }
  })
  server.runStartupRoleCheck = async (options = {}) => {
    startupRoleCheck = await checkSourceRoleStartup({
      roleStore,
      peerConfig,
      ...options,
    })
    return startupRoleCheck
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
  if (autoSync === true) server.on('listening', () => {
    readAutoSyncConfig(effectiveStateDir)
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
  return server
}
