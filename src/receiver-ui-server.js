import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_INFO } from './app-info.js'
import { AutoSyncError, readAutoSyncConfig, writeAutoSyncConfig } from './auto-sync.js'
import { BackupCleanupError, cleanupTargetBackups, inspectTargetBackups } from './backup-inventory.js'
import { getActivityLogger } from './activity-log.js'
import {
  archiveWorkspaceFilesApplyRecord,
  applyWorkspaceFilePlan,
  buildWorkspaceFileApplyPlan,
  WorkspaceFilesApplyError,
} from './workspace-files-apply.js'
import {
  ActivationBackupError,
  createActivationBackup,
  readActivationBackup,
} from './activation-backup.js'
import {
  loadPathMappingView,
  PathMappingError,
  PathMappingStore,
  PATH_MAPPING_SCHEMA,
} from './path-mapping.js'
import {
  computeFlowActionLocks,
  computeFlowStageIndex,
  readSourceRoleMirror,
} from './flow-stage.js'
import { RoleStateStore, roleStateSummary } from './role-state.js'
import { ActivationApplyError, applyActivationDshData } from './activation-apply.js'
import { installStagedProfile, ProfileInstallError, readProfileInstallation } from './profile-install.js'
import { readProfileStagingState } from './profile-sync.js'
import { createSessionAlignmentPreviewController } from './session-alignment-preview.js'
import { createOperationTracker } from './operation-progress.js'
import { LINK_PROTOCOL_VERSION, ReceiverError, StagingReceiver } from './staging-engine.js'
import {
  describeStandbyPaths,
  resolveStandbyPaths,
  saveStandbyPathsConfig,
  StandbyPathsError,
} from './standby-paths.js'
import { buildWorkspaceRegistryPreview } from './workspace-registry.js'

const defaultPublicDir = fileURLToPath(new URL('../public/', import.meta.url))

async function fileExists(target) {
  try {
    return (await stat(target)).isFile()
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

const STATIC_ROUTES = new Map([
  ['/', 'target.html'],
  ['/target.html', 'target.html'],
  ['/target-app.js', 'target-app.js'],
  ['/mapping', 'target-mapping.html'],
  ['/target-mapping.html', 'target-mapping.html'],
  ['/target-mapping.js', 'target-mapping.js'],
  ['/styles.css', 'styles.css'],
])

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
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

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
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
      if (tooLarge) reject(new Error('请求体过大'))
      else resolve(Buffer.concat(chunks))
    })
    request.on('error', reject)
  })
}

function targetStatusPayload(receiver, state, linkPort, roleState, pathMapping) {
  const summary = receiver.summary(state)
  const manifest = state?.manifest
  return {
    status: 'ok',
    app: APP_INFO,
    roleState: roleStateSummary(roleState),
    pathMapping,
    receiver: {
      role: 'standby-target',
      linkProtocol: LINK_PROTOCOL_VERSION,
      linkPort,
      loopbackOnly: true,
      activation: 'not_implemented',
    },
    staging: {
      exists: summary.exists === true,
      updatedAt: summary.updatedAt ?? null,
      lastBatchId: state?.lastBatchId ?? null,
      source: summary.exists && summary.source
        ? {
            profile: summary.source.profile ?? null,
            dshVersion: summary.source.dshVersion ?? null,
          }
        : null,
      sessions: summary.sessions ?? { count: 0, totalFrames: 0, totalBytes: 0 },
      attachments: summary.attachments ?? { counts: null },
      workspace: {
        sha256: summary.workspace?.sha256 ?? null,
        count: summary.workspace?.count ?? 0,
        sizeBytes: manifest?.workspace?.sizeBytes ?? null,
      },
      profile: summary.profile ?? { dshVersion: null, bundleCount: 0, sessionPresets: [] },
    },
  }
}

/**
 * Target UI. Status endpoints are read-only; the writable endpoints are the
 * local path-mapping configuration file and a dry-run session alignment
 * preview that writes only under the receiver state directory on loopback.
 * The server must be bound to a loopback address by the caller and additionally
 * rejects non-loopback peers/Host headers. It never exposes raw staging state
 * or writes DSH data.
 */
export function createReceiverUiServer({
  stateDir,
  stagingDir = null,
  publicDir = defaultPublicDir,
  allowedHosts = DEFAULT_ALLOWED_HOSTS,
  linkPort = null,
  roleStateStore = null,
  pathMappingStore = null,
  dshHome = null,
  systemProbe = null,
  standbyPaths = null,
  progress = null,
  startupGuard = null,
} = {}) {
  if (!stateDir) throw new Error('stateDir is required')
  const paths = standbyPaths ?? resolveStandbyPaths({ stateDir, side: 'target', stagingDirOverride: stagingDir })
  const allowed = new Set(allowedHosts.map(host => host.toLowerCase()))
  const operations = typeof progress?.start === 'function' ? progress : createOperationTracker()
  const receiver = new StagingReceiver({
    stateDir,
    stagingDir: paths.effective.stagingDir,
    batchesDir: paths.effective.stagingBatchesDir,
  })
  const roleStore = roleStateStore ?? new RoleStateStore({ stateDir, localRole: 'target' })
  const mappingStore = pathMappingStore ?? new PathMappingStore({ stateDir })
  const mappingView = state => loadPathMappingView({ store: mappingStore, stagingState: state })
  const sessionPreview = createSessionAlignmentPreviewController({
    receiver,
    stateDir,
    loadMappingView: mappingView,
    previewRoot: paths.effective.activationPreviewDir,
    progress: operations,
  })
  const activityLog = getActivityLogger({ stateDir, app: 'target', logsDir: paths.effective.logsDir })
  const readTargetFlowGates = async () => {
    let targetRole = null
    try {
      targetRole = await roleStore.ensure()
    } catch {}
    const sourceRole = await readSourceRoleMirror(stateDir)
    const applyRuns = {
      workspaceFiles: await fileExists(path.join(stateDir, 'workspace-files-apply-run.json')),
      activation: await fileExists(path.join(stateDir, 'activation-apply-run.json')),
    }
    return computeFlowActionLocks({ sourceRole, targetRole, applyRuns })
  }
  let lastPanelSignature = null
  const workspacePreviewFor = async (state, view) => {
    if (!state) {
      return {
        ok: false,
        summary: null,
        blockers: [],
        error: { code: 'target_staging_missing', message: '目标端尚无暂存快照。' },
      }
    }
    try {
      const preview = await buildWorkspaceRegistryPreview({
        receiver,
        stagingState: state,
        mappingView: view,
      })
      return { ok: preview.ok, summary: preview.summary, blockers: preview.blockers }
    } catch (error) {
      return {
        ok: false,
        summary: null,
        blockers: [],
        error: { code: error.code ?? 'workspace_registry_invalid', message: error.message },
      }
    }
  }

  return http.createServer(async (request, response) => {
    applyCommonHeaders(response)
    try {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        sendText(response, 403, '目标端界面只接受本机回环地址访问。\n')
        return
      }
      const hostname = normalizeHostname(request.headers.host ?? '')
      if (!hostname || !allowed.has(hostname)) {
        sendText(response, 403, '目标端界面只接受本机回环地址访问。\n')
        return
      }

      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const method = request.method ?? 'GET'
      const isMappingApi = url.pathname === '/api/target/path-mapping'
      const isPreviewApi = url.pathname === '/api/target/session-alignment/preview'
      const isProfileInstallApi = url.pathname === '/api/target/profile/install'
      const isActivationBackupApi = url.pathname === '/api/target/activation/backup'
      const isStorageApi = url.pathname === '/api/target/storage'
      const isWorkspaceApplyPlanApi = url.pathname === '/api/target/workspace-files/plan'
      const isWorkspaceApplyApi = url.pathname === '/api/target/workspace-files/apply'
      const isWorkspaceRewindApi = url.pathname === '/api/target/workspace-files/rewind'
      const isActivationApplyApi = url.pathname === '/api/target/activation/apply'
      const isAutoSyncApi = url.pathname === '/api/target/auto-sync'
      const isBackupsApi = url.pathname === '/api/target/backups'
      const isBackupCleanupApi = url.pathname === '/api/target/backups/cleanup'
      const methodAllowed = method === 'GET'
        || (isMappingApi && method === 'PUT')
        || (isPreviewApi && method === 'POST')
        || (isProfileInstallApi && method === 'POST')
        || (isActivationBackupApi && method === 'POST')
        || (isStorageApi && method === 'POST')
        || (isWorkspaceApplyPlanApi && method === 'POST')
        || (isWorkspaceApplyApi && method === 'POST')
        || (isWorkspaceRewindApi && method === 'POST')
        || (isActivationApplyApi && method === 'POST')
        || (isAutoSyncApi && method === 'POST')
        || (isBackupCleanupApi && method === 'POST')
      if (!methodAllowed) {
        response.setHeader('Allow', isMappingApi
          ? 'GET, PUT'
          : isAutoSyncApi
            ? 'GET, POST'
            : (isPreviewApi || isProfileInstallApi || isActivationBackupApi || isStorageApi || isWorkspaceApplyPlanApi || isWorkspaceApplyApi || isWorkspaceRewindApi || isActivationApplyApi || isBackupCleanupApi)
              ? 'POST'
              : 'GET')
        sendJson(response, 405, {
          error: 'method_not_allowed',
          message: isMappingApi
            ? '路径映射接口只支持 GET 与 PUT。'
            : isPreviewApi
              ? '会话改写预览接口只支持 POST。'
              : isProfileInstallApi
                ? 'Profile 安装接口只支持 POST。'
                : isActivationBackupApi
                  ? '激活前备份接口只支持 POST。'
                  : isStorageApi
                    ? '热备目录配置接口只支持 GET 与 POST。'
                    : isWorkspaceApplyPlanApi
        ? '目标工作区文件写入计划接口只支持 POST。'
                      : isWorkspaceApplyApi
                        ? '应用工作区文件接口只支持 POST。'
                        : isWorkspaceRewindApi
                          ? '归档工作区写入记录接口只支持 POST。'
                          : isActivationApplyApi
                            ? '应用目标 DSH 数据接口只支持 POST。'
                            : isAutoSyncApi
                              ? '目标端自动同步开关接口只支持 GET 与 POST。'
                              : isBackupCleanupApi
                                ? '备份清理接口只支持 POST。'
              : '目标端界面状态为只读视图。',
        })
        return
      }

      if (url.pathname === '/api/target/progress') {
        sendJson(response, 200, {
          ok: true,
          operations: operations.list(),
          serverTime: new Date().toISOString(),
        })
        return
      }
      if (isBackupsApi) {
        try {
          const inventory = await inspectTargetBackups(stateDir)
          sendJson(response, 200, { ok: true, ...inventory })
        } catch (error) {
          if (error instanceof BackupCleanupError) {
            sendJson(response, 409, { ok: false, error: error.code, message: error.message })
            return
          }
          throw error
        }
        return
      }
      if (isBackupCleanupApi && method === 'POST') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '备份清理需要 application/json。',
          })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 64 * 1024)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '备份清理请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(response, 400, { error: 'backup_cleanup_targets_invalid', message: '备份清理请求需要 JSON 对象。' })
          return
        }
        const operation = operations.start('target-backup-cleanup', {
          label: '清理目标端旧备份',
          message: '核对引用并删除已确认的旧备份',
          unit: 'files',
          total: null,
        })
        try {
          const result = await cleanupTargetBackups({
            stateDir,
            targets: body.targets ?? [],
            confirm: body.confirm === true,
            acknowledgeArchived: body.acknowledgeArchived === true,
          })
          await activityLog.action('backup.cleanup', '清理目标端旧备份', {
            deleted: result.deleted.map(item => ({ kind: item.kind, name: item.name, bytes: item.bytes })),
            freedBytes: result.freedBytes,
            freedFiles: result.freedFiles,
            archivedReferencesAcknowledged: result.archivedReferencesAcknowledged === true,
          })
          operation.complete({
            message: '旧备份清理完成',
            result: {
              deleted: result.deleted.length,
              freedBytes: result.freedBytes,
              freedFiles: result.freedFiles,
            },
          })
          sendJson(response, 200, { ok: true, ...result })
        } catch (error) {
          operation.fail(error)
          if (error instanceof BackupCleanupError) {
            const clientError = [
              'backup_cleanup_confirmation_required',
              'backup_cleanup_targets_invalid',
              'backup_cleanup_target_invalid',
              'backup_cleanup_kind_invalid',
            ].includes(error.code)
            await activityLog.action('backup.cleanup_failed', '清理目标端旧备份失败', {
              code: error.code,
              message: error.message,
            }).catch(() => {})
            sendJson(response, clientError ? 400 : 409, {
              ok: false,
              error: error.code,
              message: error.message,
            })
            return
          }
          throw error
        }
        return
      }
      if (isAutoSyncApi) {
        if (method === 'GET') {
          const config = await readAutoSyncConfig(stateDir)
          sendJson(response, 200, { ok: true, enabled: config.enabled, pollMs: config.pollMs, quietMs: config.quietMs })
          return
        }
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '目标端自动同步开关需要 application/json。',
          })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 16 * 1024)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '目标端自动同步开关请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') {
          sendJson(response, 400, {
            error: 'auto_sync_config_invalid',
            message: '目标端自动同步开关请求需要布尔字段 enabled。',
          })
          return
        }
        try {
          const config = await writeAutoSyncConfig(stateDir, { enabled: body.enabled })
          await activityLog.action(
            'auto_sync.target_switch',
            config.enabled ? '开启目标端自动同步开关' : '关闭目标端自动同步开关',
            { enabled: config.enabled },
          )
          sendJson(response, 200, { ok: true, enabled: config.enabled })
        } catch (error) {
          if (error instanceof AutoSyncError) {
            sendJson(response, 400, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        return
      }
      if (url.pathname === '/api/target/status') {
        const state = await receiver.readState()
        const roleState = await roleStore.ensure()
        let pathMapping
        try {
          pathMapping = await mappingView(state)
        } catch (error) {
          pathMapping = {
            schema: PATH_MAPPING_SCHEMA,
            configExists: false,
            updatedAt: null,
            entries: [],
            workspaces: [],
            summary: null,
            error: {
              code: error.code ?? 'path_mapping_invalid',
              message: error.message,
            },
          }
        }
        const payload = targetStatusPayload(receiver, state, linkPort, roleState, pathMapping)
        payload.startupGuard = typeof startupGuard?.getStatus === 'function' ? startupGuard.getStatus() : null
        try {
          const targetAutoSync = await readAutoSyncConfig(stateDir)
          const sourceHeartbeat = typeof startupGuard?.getHeartbeat === 'function' ? startupGuard.getHeartbeat() : null
          payload.autoSync = {
            enabled: targetAutoSync.enabled === true,
            sourceEnabled: sourceHeartbeat
              ? sourceHeartbeat.autoSync?.enabled === true
              : null,
            pollMs: targetAutoSync.pollMs,
            quietMs: targetAutoSync.quietMs,
          }
        } catch {
          payload.autoSync = { enabled: false, sourceEnabled: null }
        }
        const alignment = await sessionPreview.getStatus({ stagingState: state, mappingView: pathMapping })
        payload.sessionAlignment = alignment.plan
        payload.sessionPreview = {
          job: alignment.job,
          lastReport: alignment.lastReport,
          planError: alignment.planError,
        }
        let stagedProfile = null
        let profileInstallation = null
        try {
          stagedProfile = await readProfileStagingState(stateDir)
          profileInstallation = await readProfileInstallation(stateDir)
        } catch {}
        payload.profileStaging = stagedProfile
          ? {
              updatedAt: stagedProfile.updatedAt,
              bundleId: stagedProfile.bundleId,
              profile: stagedProfile.profile,
              configIncluded: stagedProfile.configIncluded === true,
            }
          : null
        payload.profileInstallation = profileInstallation
        let activationBackup = null
        try {
          activationBackup = await readActivationBackup(stateDir)
        } catch {}
        payload.activationBackup = activationBackup
        payload.applyRuns = {
          workspaceFiles: await fileExists(path.join(stateDir, 'workspace-files-apply-run.json')),
          activation: await fileExists(path.join(stateDir, 'activation-apply-run.json')),
        }
        const mirroredSourceRole = await readSourceRoleMirror(stateDir)
        payload.sourceRole = mirroredSourceRole
        payload.flow = {
          index: computeFlowStageIndex({
            sourceRole: mirroredSourceRole,
            targetRole: roleState,
            stagingExists: Boolean(state),
            activationBackup: Boolean(activationBackup),
            applyRuns: payload.applyRuns,
          }),
          gates: computeFlowActionLocks({
            sourceRole: mirroredSourceRole,
            targetRole: roleState,
            applyRuns: payload.applyRuns,
          }),
        }
        payload.storage = describeStandbyPaths(paths)
        const panelSignature = JSON.stringify({
          roleState: payload.roleState?.state ?? null,
          owner: payload.roleState?.owner ?? null,
          stagingUpdatedAt: payload.staging?.updatedAt ?? null,
          sessions: payload.staging?.sessions?.count ?? null,
          mappingUpdatedAt: payload.pathMapping?.updatedAt ?? null,
          mappedCount: payload.pathMapping?.summary?.mappedCount ?? null,
          excludedCount: payload.pathMapping?.summary?.excludedCount ?? null,
          unresolvedCount: payload.pathMapping?.summary?.unresolvedCount ?? null,
          remainingPaths: payload.pathMapping?.summary?.remainingTotal ?? null,
          alignmentOk: payload.sessionAlignment?.ok ?? null,
          alignedSessions: payload.sessionAlignment?.summary?.alignedSessions ?? null,
          previewState: payload.sessionPreview?.job?.state ?? null,
          previewCompleted: payload.sessionPreview?.job?.completedSessions ?? null,
          previewReportAt: payload.sessionPreview?.lastReport?.generatedAt ?? null,
          profileStagedAt: payload.profileStaging?.updatedAt ?? null,
          profileInstalledAt: payload.profileInstallation?.installedAt ?? null,
          profileInstalledBundle: payload.profileInstallation?.bundleId ?? null,
          activationBackupAt: payload.activationBackup?.createdAt ?? null,
        })
        if (panelSignature !== lastPanelSignature) {
          const changedFrom = lastPanelSignature === null ? null : JSON.parse(lastPanelSignature)
          lastPanelSignature = panelSignature
          await activityLog.state('target_panel_state_changed', '目标端面板状态变化', {
            changedFrom,
            changedTo: JSON.parse(panelSignature),
          })
        }
        sendJson(response, 200, payload)
        return
      }

      if (isPreviewApi && method === 'POST') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '启动会话改写预览需要 application/json。',
          })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 64 * 1024)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '会话改写预览请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(response, 400, {
            error: 'invalid_session_preview_request',
            message: '会话改写预览请求需要 JSON 对象。',
          })
          return
        }
        const previewStageLock = (await readTargetFlowGates()).actions.sessionPreview
        if (previewStageLock?.locked) {
          sendJson(response, 409, { error: previewStageLock.code, message: previewStageLock.message })
          return
        }
        const state = await receiver.readState()
        const view = await mappingView(state)
        const result = await sessionPreview.start({ stagingState: state, mappingView: view })
        if (result.busy) {
          await activityLog.action('session_preview.start_blocked', '会话改写预览启动被拒（已有任务运行）', {
            jobState: result.job?.state ?? null,
          })
          sendJson(response, 409, {
            error: 'session_preview_busy',
            message: '已有会话改写预览任务正在运行，请等待其完成。',
            job: result.job,
          })
          return
        }
        if (result.blocked) {
          await activityLog.action('session_preview.start_blocked', '会话改写预览启动被阻断', {
            blockerCodes: (result.blockers ?? []).map(item => item.code),
            warningCodes: (result.warnings ?? []).map(item => item.code),
          })
          sendJson(response, 409, {
            error: 'session_preview_blocked',
            message: '会话对齐尚未就绪，不能生成会话改写预览。',
            blockers: result.blockers,
            warnings: result.warnings,
            summary: result.summary,
          })
          return
        }
        await activityLog.action('session_preview.start', '启动会话改写预览', {
          jobId: result.job?.id ?? null,
          totalSessions: result.job?.totalSessions ?? 0,
        })
        sendJson(response, 202, { ok: true, job: result.job })
        return
      }

      if (isProfileInstallApi && method === 'POST') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '安装暂存 Profile 需要 application/json。',
          })
          return
        }
        try {
          const raw = await readRequestBody(request, 64 * 1024)
          const body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid')
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: 'Profile 安装请求不是有效 JSON 对象。' })
          return
        }
        const profileStageLock = (await readTargetFlowGates()).actions.profileInstall
        if (profileStageLock?.locked) {
          sendJson(response, 409, { error: profileStageLock.code, message: profileStageLock.message })
          return
        }
        if (!dshHome) {
          sendJson(response, 409, {
            error: 'target_dsh_home_unconfigured',
            message: '接收端未配置目标活动 DSH 数据目录，不能安装 Profile。',
          })
          return
        }
        const operation = operations.start('target-profile-install', {
          label: '备份并安装暂存 Profile',
          message: '备份现有 Profile 并安装暂存插件与依赖',
          unit: 'files',
          total: null,
        })
        let record
        try {
          record = await installStagedProfile({
            stateDir,
            dshHome,
            profileStagingRoot: paths.effective.profileStagingDir,
            backupRoot: paths.effective.activationBackupsDir,
          })
        } catch (error) {
          operation.fail(error)
          if (error instanceof ProfileInstallError) {
            await activityLog.action('profile.install_blocked', '安装暂存 Profile 被拒绝或失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        await activityLog.action('profile.install', '备份并安装暂存 Profile', {
          bundleId: record.bundleId,
          profileName: record.profileName,
          bundles: record.summary.bundles,
          extraDependencies: record.summary.extraDependencies,
          files: record.summary.files,
          totalBytes: record.summary.totalBytes,
          backup: record.backup.name,
        })
        operation.complete({
          message: '暂存 Profile 已安装',
          result: {
            bundles: record.summary.bundles,
            files: record.summary.files,
            totalBytes: record.summary.totalBytes,
            backup: record.backup.name,
          },
        })
        sendJson(response, 200, { ok: true, installation: record })
        return
      }

      if (isActivationBackupApi && method === 'POST') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '创建激活前备份需要 application/json。',
          })
          return
        }
        try {
          const raw = await readRequestBody(request, 64 * 1024)
          const body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid')
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '激活前备份请求不是有效 JSON 对象。' })
          return
        }
        const backupStageLock = (await readTargetFlowGates()).actions.activationBackup
        if (backupStageLock?.locked) {
          sendJson(response, 409, { error: backupStageLock.code, message: backupStageLock.message })
          return
        }
        if (!dshHome) {
          sendJson(response, 409, {
            error: 'target_dsh_home_unconfigured',
            message: '接收端未配置目标活动 DSH 数据目录，不能创建激活前备份。',
          })
          return
        }
        const operation = operations.start('target-activation-backup', {
          label: '创建激活前备份',
          message: '备份目标活动 DSH 数据与 Profile',
          unit: 'files',
          total: null,
        })
        let installation = null
        try {
          installation = await readProfileInstallation(stateDir)
        } catch {}
        let record
        try {
          record = await createActivationBackup({
            stateDir,
            dshHome,
            profileName: installation?.profileName ?? 'desktop',
            backupsRoot: paths.effective.activationBackupsDir,
          })
        } catch (error) {
          operation.fail(error)
          if (error instanceof ActivationBackupError) {
            await activityLog.action('activation.backup_blocked', '创建激活前备份被拒绝或失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        await activityLog.action('activation.backup', '创建激活前备份', {
          backupName: record.backupName,
          totalFiles: record.summary.totalFiles,
          totalBytes: record.summary.totalBytes,
          sessions: record.summary.sessions,
          attachments: record.summary.attachments,
          profileFiles: record.summary.profile.files,
        })
        operation.complete({
          message: '激活前备份已创建',
          result: {
            backupName: record.backupName,
            totalFiles: record.summary.totalFiles,
            totalBytes: record.summary.totalBytes,
          },
        })
        sendJson(response, 200, { ok: true, backup: record })
        return
      }

      if (isActivationApplyApi && method === 'POST') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, { error: 'unsupported_media_type', message: '应用目标 DSH 数据需要 application/json。' })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 64 * 1024)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '应用目标 DSH 数据请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirm !== true) {
          sendJson(response, 400, {
            error: 'activation_apply_confirmation_required',
            message: '应用目标 DSH 数据必须显式提交 confirm:true。',
          })
          return
        }
        const dshApplyStageLock = (await readTargetFlowGates()).actions.dshDataApply
        if (dshApplyStageLock?.locked) {
          sendJson(response, 409, { error: dshApplyStageLock.code, message: dshApplyStageLock.message })
          return
        }
        if (!dshHome) {
          sendJson(response, 409, { error: 'target_dsh_home_unconfigured', message: '接收端未配置目标活动 DSH 数据目录。' })
          return
        }
        const role = await roleStore.ensure()
        if (role.state !== 'standby') {
          sendJson(response, 409, { error: 'role_state_blocked', message: '目标端当前不是待命角色，拒绝应用目标 DSH 数据。' })
          return
        }
        const operation = operations.start('target-activation-apply', {
          label: '写入目标 DSH 数据（目标端界面）',
          message: '校验新数据并切换目标活动会话、附件与 workspace.json',
          unit: 'steps',
          total: null,
        })
        const state = await receiver.readState()
        const view = await mappingView(state)
        let record
        try {
          record = await applyActivationDshData({
            stateDir,
            stagingDir: receiver.stagingDir,
            dshHome,
            stagingState: state,
            mappingView: view,
            confirm: true,
          })
        } catch (error) {
          operation.fail(error)
          if (error instanceof ActivationApplyError) {
            await activityLog.action('activation.apply_blocked', '应用目标 DSH 数据被拒绝或失败', {
              code: error.code,
              message: error.message,
              rolledBack: error.rolledBack === true,
            })
            sendJson(response, 409, {
              error: error.code,
              message: error.message,
              blockers: error.blockers ?? [],
            })
            return
          }
          throw error
        }
        await activityLog.action('activation.apply', '应用目标 DSH 数据（会话/附件/workspace.json）', {
          runId: record.runId,
          sessions: record.sessions,
          sessionsSkipped: record.sessionsSkipped,
          workspaces: record.workspaces,
          backupName: record.backupName,
        })
        operation.complete({
          message: '目标 DSH 数据已写入',
          result: {
            runId: record.runId,
            sessions: record.sessions,
            sessionsSkipped: record.sessionsSkipped,
            workspaces: record.workspaces,
          },
        })
        sendJson(response, 200, { ok: true, result: record })
        return
      }

      if (isWorkspaceApplyApi && method === 'POST') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '应用工作区文件需要 application/json。',
          })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 64 * 1024)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '应用工作区文件请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirm !== true) {
          sendJson(response, 400, {
            error: 'workspace_files_apply_confirmation_required',
            message: '应用工作区文件必须显式提交 confirm:true。',
          })
          return
        }
        const workspaceApplyStageLock = (await readTargetFlowGates()).actions.workspaceFilesApply
        if (workspaceApplyStageLock?.locked) {
          sendJson(response, 409, { error: workspaceApplyStageLock.code, message: workspaceApplyStageLock.message })
          return
        }
        const role = await roleStore.ensure()
        if (role.state !== 'standby') {
          sendJson(response, 409, {
            error: 'role_state_blocked',
            message: '目标端当前不是待命角色，拒绝应用工作区文件。',
          })
          return
        }
        const operation = operations.start('target-workspace-files-apply', {
          label: '写入目标工作区文件（目标端界面）',
          message: '备份将被覆盖的文件并写入目标工作区',
          unit: 'files',
          total: null,
        })
        const state = await receiver.readState()
        const view = await mappingView(state)
        let record
        try {
          record = await applyWorkspaceFilePlan({
            stateDir,
            mappingView: view,
            objectsRoot: path.join(paths.effective.workspaceFilesStagingDir, 'objects'),
            backupsRoot: paths.effective.activationBackupsDir,
            confirm: true,
          })
        } catch (error) {
          operation.fail(error)
          if (error instanceof WorkspaceFilesApplyError) {
            await activityLog.action('workspace_files.apply_blocked', '应用工作区文件被拒绝或失败', {
              code: error.code,
              message: error.message,
              rolledBack: error.rolledBack === true,
            })
            sendJson(response, 409, {
              error: error.code,
              message: error.message,
              blockers: error.blockers ?? [],
              rolledBack: error.rolledBack === true,
            })
            return
          }
          throw error
        }
        await activityLog.action('workspace_files.apply', '应用工作区文件到目标映射目录', {
          addedFiles: record.addedFiles,
          overwrittenFiles: record.overwrittenFiles,
          unchangedFiles: record.unchangedFiles,
          bytesWritten: record.bytesWritten,
          backupName: record.backupName,
        })
        operation.complete({
          message: '目标工作区文件已写入',
          result: {
            addedFiles: record.addedFiles,
            overwrittenFiles: record.overwrittenFiles,
            unchangedFiles: record.unchangedFiles,
            bytesWritten: record.bytesWritten,
          },
        })
        sendJson(response, 200, { ok: true, result: record })
        return
      }

      if (isWorkspaceRewindApi && method === 'POST') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '归档工作区写入记录需要 application/json。',
          })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 64 * 1024)
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '归档工作区写入记录请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirm !== true) {
          sendJson(response, 400, {
            error: 'workspace_files_rewind_confirmation_required',
            message: '归档工作区写入记录并返回准备阶段必须显式提交 confirm:true。',
          })
          return
        }
        const role = await roleStore.ensure()
        if (role.state !== 'standby' || role.owner !== 'source') {
          sendJson(response, 409, {
            error: 'role_state_blocked',
            message: '目标端当前不是待命角色，不能归档工作区写入记录。',
          })
          return
        }
        const sourceRole = await readSourceRoleMirror(stateDir)
        if (!sourceRole || sourceRole.state !== 'active' || sourceRole.owner !== 'source') {
          sendJson(response, 409, {
            error: 'workspace_files_rewind_source_not_active',
            message: '只有源端仍是活动写者、目标端仍待命时才能返回准备阶段；如已进入写栅栏或所有权翻转，请按当前阶段或正式恢复流程处理。',
          })
          return
        }
        if (sourceRole.generation !== role.generation) {
          sendJson(response, 409, {
            error: 'workspace_files_rewind_generation_mismatch',
            message: '源端与目标端所有权代次不一致，不能仅归档工作区写入记录；请先核对并恢复双端角色一致性。',
          })
          return
        }
        const operation = operations.start('target-workspace-files-rewind', {
          label: '归档工作区写入记录并返回准备阶段',
          message: '归档工作区文件写入记录，解除阶段锁',
          unit: 'steps',
          total: null,
        })
        try {
          const result = await archiveWorkspaceFilesApplyRecord({
            stateDir,
            confirm: true,
            ...(systemProbe ? { probe: async () => systemProbe({}) } : {}),
          })
          await activityLog.action('workspace_files.rewind', '归档工作区写入记录并返回准备阶段', {
            archiveName: result.archiveName,
            archivedAt: result.archivedAt,
            archivedFile: result.archivedFile,
          })
          operation.complete({
            message: '已归档工作区写入记录，流程返回准备阶段',
            result: {
              archiveName: result.archiveName,
              archivedAt: result.archivedAt,
              archivedFile: result.archivedFile,
            },
          })
          sendJson(response, 200, { ok: true, result })
        } catch (error) {
          operation.fail(error)
          if (error instanceof WorkspaceFilesApplyError) {
            await activityLog.action('workspace_files.rewind_failed', '归档工作区写入记录失败', {
              code: error.code,
              message: error.message,
            }).catch(() => {})
            sendJson(response, 409, { ok: false, error: error.code, message: error.message })
            return
          }
          throw error
        }
        return
      }

      if (isWorkspaceApplyPlanApi && method === 'POST') {
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '计算目标工作区文件写入计划需要 application/json。',
          })
          return
        }
        try {
          const raw = await readRequestBody(request, 64 * 1024)
          const body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid')
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '目标工作区文件写入计划请求不是有效 JSON 对象。' })
          return
        }
        const operation = operations.start('target-workspace-files-plan', {
          label: '计算目标工作区文件写入计划（只读）',
          message: '比较暂存清单与目标映射目录',
          unit: 'files',
          total: null,
        })
        const state = await receiver.readState()
        const view = await mappingView(state)
        let plan
        try {
          plan = await buildWorkspaceFileApplyPlan({
            stateDir,
            mappingView: view,
            objectsRoot: path.join(paths.effective.workspaceFilesStagingDir, 'objects'),
          })
        } catch (error) {
          operation.fail(error)
          if (error instanceof WorkspaceFilesApplyError) {
            await activityLog.action('workspace_files.apply_plan_blocked', '计算目标工作区文件写入计划失败', {
              code: error.code,
              message: error.message,
            })
            sendJson(response, 409, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        await activityLog.action('workspace_files.apply_plan', '计算目标工作区文件写入计划（只读）', {
          ok: plan.ok,
          workspaces: plan.summary.workspaces,
          files: plan.summary.files,
          addFiles: plan.summary.add.files,
          addBytes: plan.summary.add.bytes,
          overwriteFiles: plan.summary.overwrite.files,
          overwriteBytes: plan.summary.overwrite.bytes,
          unchangedFiles: plan.summary.unchanged.files,
          missingObjects: plan.summary.missingObjects,
          blockerCount: plan.blockers.length,
        })
        operation.complete({
          message: plan.ok ? '写入计划已就绪' : '写入计划存在阻断项',
          result: {
            workspaces: plan.summary.workspaces,
            files: plan.summary.files,
            blockers: plan.blockers.length,
            missingObjects: plan.summary.missingObjects,
          },
        })
        sendJson(response, 200, { ok: true, plan })
        return
      }

      if (isStorageApi) {
        if (method === 'GET') {
          sendJson(response, 200, { ok: true, restartRequired: false, ...describeStandbyPaths(paths) })
          return
        }
        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, { error: 'unsupported_media_type', message: '保存热备目录配置需要 application/json。' })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 64 * 1024)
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
        const storageStageLock = (await readTargetFlowGates()).actions.storageConfig
        if (storageStageLock?.locked) {
          sendJson(response, 409, { error: storageStageLock.code, message: storageStageLock.message })
          return
        }
        let resolved
        try {
          resolved = await saveStandbyPathsConfig({ stateDir, side: 'target', updates: body.paths })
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

      if (isMappingApi) {
        if (method === 'GET') {
          const state = await receiver.readState()
          const view = await mappingView(state)
          sendJson(response, 200, {
            status: 'ok',
            pathMapping: view,
            workspacePreview: await workspacePreviewFor(state, view),
            flowGates: await readTargetFlowGates(),
          })
          return
        }

        const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(response, 415, {
            error: 'unsupported_media_type',
            message: '保存路径映射需要 application/json。',
          })
          return
        }
        let body
        try {
          const raw = await readRequestBody(request, 256 * 1024)
          body = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '路径映射请求不是有效 JSON。' })
          return
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)
          || !body.mappings || typeof body.mappings !== 'object' || Array.isArray(body.mappings)) {
          sendJson(response, 400, {
            error: 'invalid_path_mapping_request',
            message: '路径映射请求需要 mappings 对象。',
          })
          return
        }
        const mappingStageLock = (await readTargetFlowGates()).actions.mappingEdit
        if (mappingStageLock?.locked) {
          sendJson(response, 409, { error: mappingStageLock.code, message: mappingStageLock.message })
          return
        }

        const state = await receiver.readState()
        const workspaces = Array.isArray(state?.manifest?.workspace?.workspaces)
          ? state.manifest.workspace.workspaces
          : []
        const workspaceById = new Map(workspaces.filter(item => item && typeof item.id === 'string').map(item => [item.id, item]))
        const existing = await mappingStore.readOrNull()
        const existingById = new Map((existing?.entries ?? []).map(entry => [entry.workspaceId, entry]))
        const rawExcluded = body.excludedWorkspaceIds ?? []
        if (!Array.isArray(rawExcluded) || rawExcluded.some(id => typeof id !== 'string')) {
          sendJson(response, 400, {
            error: 'path_mapping_invalid',
            message: 'excludedWorkspaceIds 必须是工作区 ID 字符串数组。',
          })
          return
        }

        for (const [workspaceId, rawTargetPath] of Object.entries(body.mappings)) {
          if (!workspaceById.has(workspaceId)) {
            sendJson(response, 400, {
              error: 'path_mapping_unknown_workspace',
              message: '路径映射包含当前暂存快照中不存在的工作区。',
            })
            return
          }
          if (typeof rawTargetPath !== 'string') {
            sendJson(response, 400, {
              error: 'path_mapping_invalid',
              message: '路径映射的目标路径必须是字符串。',
            })
            return
          }
        }
        for (const workspaceId of rawExcluded) {
          if (!workspaceById.has(workspaceId)) {
            sendJson(response, 400, {
              error: 'path_mapping_unknown_workspace',
              message: '排除列表包含当前暂存快照中不存在的工作区。',
            })
            return
          }
        }
        const excludedIds = new Set(rawExcluded)

        const entries = []
        for (const workspace of workspaces) {
          if (!workspace || typeof workspace.id !== 'string') continue
          const hasSubmitted = Object.prototype.hasOwnProperty.call(body.mappings, workspace.id)
          const previous = existingById.get(workspace.id)
          entries.push({
            workspaceId: workspace.id,
            title: typeof workspace.title === 'string' ? workspace.title : '',
            sourcePath: typeof workspace.path === 'string' ? workspace.path : '',
            targetPath: hasSubmitted ? body.mappings[workspace.id].trim() : (previous?.targetPath ?? ''),
            excluded: excludedIds.has(workspace.id),
          })
        }
        for (const [workspaceId, entry] of existingById) {
          if (!workspaceById.has(workspaceId)) entries.push(entry)
        }

        try {
          await mappingStore.write({ entries })
        } catch (error) {
          if (error instanceof PathMappingError) {
            sendJson(response, 400, { error: error.code, message: error.message })
            return
          }
          throw error
        }
        const view = await mappingView(state)
        const workspacePreview = await workspacePreviewFor(state, view)
        await activityLog.action('path_mapping.save', '保存路径映射', {
          workspaceCount: view.workspaces.length,
          mappedCount: view.summary?.mappedCount ?? 0,
          identityCount: view.summary?.identityCount ?? 0,
          excludedCount: view.summary?.excludedCount ?? 0,
          excludedWorkspaceIds: view.workspaces.filter(item => item.mode === 'excluded').map(item => item.workspaceId),
          unresolvedCount: view.summary?.unresolvedCount ?? 0,
          missingTargetCount: view.summary?.missingTargetCount ?? 0,
          workspacePreviewOk: workspacePreview?.ok ?? false,
        })
        sendJson(response, 200, {
          status: 'ok',
          saved: true,
          pathMapping: view,
          workspacePreview,
          flowGates: await readTargetFlowGates(),
        })
        return
      }

      if (url.pathname === '/api/target/logs') {
        const rawLimit = Number(url.searchParams.get('limit') ?? 200)
        const { entries, dropped } = await activityLog.readRecent(Number.isFinite(rawLimit) ? rawLimit : 200)
        sendJson(response, 200, {
          ok: true,
          app: 'target',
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
        createReadStream(target).pipe(response)
        return
      }

      if (url.pathname.startsWith('/api/')) {
        sendJson(response, 404, { error: 'not_found' })
        return
      }
      sendText(response, 404, '未找到页面。\n')
    } catch (error) {
      console.error('[dsh-warm-standby] target UI request failed:', error?.message ?? error)
      if (!response.headersSent) {
        if (error instanceof PathMappingError) {
          sendJson(response, 409, { error: error.code, message: error.message })
        } else if (error instanceof ReceiverError) {
          sendJson(response, 500, { error: error.code, message: error.message })
        } else if (request.url?.startsWith('/api/')) {
          sendJson(response, 500, { error: 'internal_error' })
        } else {
          sendText(response, 500, '目标端界面内部错误。\n')
        }
      } else {
        response.destroy()
      }
    }
  })
}
