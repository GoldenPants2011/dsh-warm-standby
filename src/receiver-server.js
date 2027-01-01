import http from 'node:http'
import path from 'node:path'
import { ActivationApplyError, applyActivationDshData } from './activation-apply.js'
import { collectTargetPreflight, probeTargetSystem } from './activation-preflight.js'
import { APP_INFO } from './app-info.js'
import { readAutoSyncConfig } from './auto-sync.js'
import { getActivityLogger } from './activity-log.js'
import { deriveLinkKeys, LinkError, openLinkPayload, sealLinkPayload } from './link-crypto.js'
import {
  computeFlowActionLocks,
  computeFlowStageIndex,
  mirrorSourceRole,
  readTargetFlowArtifacts,
} from './flow-stage.js'
import { loadPathMappingView, PathMappingStore } from './path-mapping.js'
import { ProfileStagingStore, ProfileSyncError } from './profile-sync.js'
import { claimTargetOwnership, RoleFlipError } from './role-flip.js'
import { demoteTargetOwnership, RoleFailbackError } from './role-failback.js'
import {
  evaluateRolePair,
  evaluateStagingGuard,
  RoleStateStore,
  roleStateSummary,
} from './role-state.js'
import { LINK_PROTOCOL_VERSION, ReceiverError, StagingReceiver } from './staging-engine.js'
import { resolveStandbyPaths } from './standby-paths.js'
import { WorkspaceFilesStagingStore, WorkspaceFilesSyncError } from './workspace-files-sync.js'
import { applyWorkspaceFilePlan, WorkspaceFilesApplyError } from './workspace-files-apply.js'
import { createOperationTracker } from './operation-progress.js'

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
  ['/api/link/activation-preflight', 'activation-preflight'],
  ['/api/link/activation/claim', 'activation-claim'],
  ['/api/link/activation/failback', 'activation-failback'],
  ['/api/link/activation/cancel-fence', 'activation-fence-cancel'],
  ['/api/link/activation/apply-workspace-files', 'activation-workspace-apply'],
  ['/api/link/activation/apply-dsh-data', 'activation-dsh-apply'],
])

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

export function createReceiverServer({
  stateDir,
  stagingDir = null,
  linkKey,
  maxBodyBytes = 64 * 1024 * 1024,
  roleStateStore = null,
  dshHome = null,
  dshExecutable = null,
  systemProbe = null,
  pathMappingStore = null,
  standbyPaths = null,
  progress = null,
  startupGuard = null,
}) {
  if (!stateDir) throw new Error('stateDir is required')
  const paths = standbyPaths ?? resolveStandbyPaths({ stateDir, side: 'target', stagingDirOverride: stagingDir })
  const receiver = new StagingReceiver({
    stateDir,
    stagingDir: paths.effective.stagingDir,
    batchesDir: paths.effective.stagingBatchesDir,
  })
  const keys = deriveLinkKeys(linkKey)
  const roleStore = roleStateStore ?? new RoleStateStore({ stateDir, localRole: 'target' })
  const mappingStore = pathMappingStore ?? new PathMappingStore({ stateDir })
  const mappingView = state => loadPathMappingView({ store: mappingStore, stagingState: state })
  const profileStore = new ProfileStagingStore({ stateDir, stagingRoot: paths.effective.profileStagingDir })
  const workspaceFilesStore = new WorkspaceFilesStagingStore({ stateDir, rootDir: paths.effective.workspaceFilesStagingDir })
  const activityLog = getActivityLogger({ stateDir, app: 'target', logsDir: paths.effective.logsDir })
  const operations = progress ?? createOperationTracker()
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
      message: `正在接收源端推送（已接收 ${state.received} 字节）`,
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
  const preflightContext = {
    ...(dshHome ? { dshHome } : {}),
    ...(dshExecutable ? { dshExecutable } : {}),
    ...(systemProbe ? { systemProbe } : {}),
    pathMappingStore: mappingStore,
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
        opened = openLinkPayload({ key: keys.sourceToTarget, purpose, envelope })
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
          let targetRole = null
          let roleError = null
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            roleError = {
              code: error.code ?? 'role_state_error',
              message: error.message,
            }
          }
          const roleCheck = targetRole && requestPayload.sourceRole
            ? evaluateRolePair(requestPayload.sourceRole, targetRole)
            : null
          const stagingState = await receiver.readState()
          const sourceMirror = await mirrorSourceRole(stateDir, requestPayload.sourceRole).catch(() => null)
          const artifacts = await readTargetFlowArtifacts(stateDir)
          const flowIndex = computeFlowStageIndex({
            sourceRole: sourceMirror,
            targetRole,
            stagingExists: Boolean(stagingState),
            ...artifacts,
          })
          payload = {
            ok: true,
            protocol: LINK_PROTOCOL_VERSION,
            role: 'standby-target',
            app: { name: APP_INFO.name, version: APP_INFO.version },
            receivedAt: new Date().toISOString(),
            staging: receiver.summary(stagingState),
            flow: {
              index: flowIndex,
              gates: computeFlowActionLocks({
                sourceRole: sourceMirror,
                targetRole,
                applyRuns: artifacts.applyRuns,
              }),
            },
            roleState: roleStateSummary(targetRole),
            roleError,
            roleCheck,
          }
        } else if (purpose === 'source-status') {
          const statusPayload = parseJsonPayload(opened.plaintext)
          if (statusPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          let guardStatus = null
          if (startupGuard && typeof startupGuard.noteSourceStatus === 'function') {
            await startupGuard.noteSourceStatus(statusPayload)
            guardStatus = typeof startupGuard.getStatus === 'function' ? startupGuard.getStatus() : null
          }
          await mirrorSourceRole(stateDir, statusPayload.sourceRole).catch(() => null)
          let targetRole = null
          try {
            targetRole = await roleStore.ensure()
          } catch {}
          const artifacts = await readTargetFlowArtifacts(stateDir)
          payload = {
            ok: true,
            protocol: LINK_PROTOCOL_VERSION,
            receivedAt: new Date().toISOString(),
            startupGuard: guardStatus,
            autoSyncEnabled: (await readAutoSyncConfig(stateDir)).enabled,
            flowGates: computeFlowActionLocks({
              sourceRole: statusPayload.sourceRole ?? null,
              targetRole,
              applyRuns: artifacts.applyRuns,
            }),
          }
        } else if (purpose === 'staging-state') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          const state = await receiver.readState()
          payload = {
            ok: true,
            protocol: LINK_PROTOCOL_VERSION,
            target: receiver.summary(state),
            state: state
              ? {
                  exists: true,
                  updatedAt: state.updatedAt,
                  source: state.source,
                  manifest: state.manifest,
                }
              : { exists: false },
          }
        } else if (purpose === 'stage-begin') {
          const beginPayload = parseJsonPayload(opened.plaintext)
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          const guard = evaluateStagingGuard({
            sourceRole: beginPayload.sourceRole,
            targetRole,
          })
          if (!guard.ok) {
            const first = guard.blockers[0]
            throw new ReceiverError(
              first?.code ?? 'role_state_blocked',
              first?.message ?? '两端角色状态不允许写入目标暂存。',
            )
          }
          if (beginPayload.automation === 'auto-sync' && !(await readAutoSyncConfig(stateDir)).enabled) {
            throw new ReceiverError('target_auto_sync_disabled', '目标端已关闭自动同步，拒绝源端自动推送。')
          }
          const artifacts = await readTargetFlowArtifacts(stateDir)
          const previewLock = computeFlowActionLocks({
            sourceRole: beginPayload.sourceRole ?? null,
            targetRole,
            applyRuns: artifacts.applyRuns,
          }).actions.stagingSync
          if (previewLock.locked) throw new ReceiverError(previewLock.code, previewLock.message)
          payload = await receiver.beginBatch(beginPayload)
          beginInbound('stage', 'stage-receive', {
            label: '接收源端暂存推送',
            message: `准备接收 ${Array.isArray(payload.uploads) ? payload.uploads.length : 0} 个上传任务`,
            total: Number.isFinite(payload.totalUploadBytes) ? payload.totalUploadBytes : null,
            unit: 'bytes',
          })
          await activityLog.action('staging.batch_begin', '接收源端暂存批次', {
            batchId: beginPayload.batchId,
            uploadCount: Array.isArray(payload.uploads) ? payload.uploads.length : 0,
          })
        } else if (purpose === 'stage-chunk') {
          payload = await receiver.writeChunkPacket(opened.plaintext)
          updateInbound('stage', payload?.received ?? 0)
        } else if (purpose === 'stage-finish') {
          const finishPayload = parseJsonPayload(opened.plaintext)
          payload = await receiver.finishBatch(finishPayload)
          completeInbound('stage', {
            message: '目标暂存已接收并提交',
            result: {
              targetUpdatedAt: payload?.target?.updatedAt ?? null,
              sessions: payload?.target?.sessions?.count ?? null,
            },
          })
          await activityLog.action('staging.batch_finish', '提交源端暂存批次', {
            batchId: finishPayload.batchId ?? null,
            targetUpdatedAt: payload?.target?.updatedAt ?? null,
            targetSessions: payload?.target?.sessions?.count ?? null,
          })
        } else if (purpose === 'profile-begin') {
          const beginPayload = parseJsonPayload(opened.plaintext)
          if (beginPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          const guard = evaluateStagingGuard({
            sourceRole: beginPayload.sourceRole,
            targetRole,
          })
          if (!guard.ok) {
            const first = guard.blockers[0]
            throw new ReceiverError(
              first?.code ?? 'role_state_blocked',
              first?.message ?? '两端角色状态不允许写入目标 Profile 暂存。',
            )
          }
          const artifacts = await readTargetFlowArtifacts(stateDir)
          const profileLock = computeFlowActionLocks({
            sourceRole: beginPayload.sourceRole ?? null,
            targetRole,
            applyRuns: artifacts.applyRuns,
          }).actions.profileSync
          if (profileLock.locked) throw new ReceiverError(profileLock.code, profileLock.message)
          payload = await profileStore.begin({
            syncId: beginPayload.syncId,
            inventory: beginPayload.inventory,
            sourceRole: beginPayload.sourceRole ?? null,
          })
          beginInbound('profile', 'profile-receive', {
            label: '接收源端 Profile 插件推送',
            message: `准备接收 ${beginPayload.inventory?.summary?.fileCount ?? '若干'} 个文件`,
            total: Number.isFinite(beginPayload.inventory?.summary?.totalBytes) ? beginPayload.inventory.summary.totalBytes : null,
            unit: 'bytes',
          })
          await activityLog.action('profile.begin', '接收 Profile 暂存会话', {
            files: beginPayload.inventory?.summary?.fileCount ?? null,
            totalBytes: beginPayload.inventory?.summary?.totalBytes ?? null,
            bundleCount: beginPayload.inventory?.summary?.bundleCount ?? null,
            excludedBundles: beginPayload.inventory?.excludedBundles ?? [],
          })
        } else if (purpose === 'profile-chunk') {
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          if (targetRole.state !== 'standby' || targetRole.owner !== 'source') {
            throw new ReceiverError('role_state_blocked', '目标端当前不是待命角色，拒绝写入 Profile 暂存。')
          }
          payload = await profileStore.writeChunkPacket(opened.plaintext)
          updateInbound('profile', payload?.received ?? 0)
        } else if (purpose === 'profile-finish') {
          const finishPayload = parseJsonPayload(opened.plaintext)
          if (finishPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          if (targetRole.state !== 'standby' || targetRole.owner !== 'source') {
            throw new ReceiverError('role_state_blocked', '目标端当前不是待命角色，拒绝提交 Profile 暂存。')
          }
          payload = await profileStore.finish({ syncId: finishPayload.syncId })
          completeInbound('profile', {
            message: 'Profile 插件已接收并提交暂存',
            result: {
              files: payload?.staged?.profile?.fileCount ?? null,
              bytes: payload?.staged?.profile?.totalBytes ?? null,
              bundles: payload?.staged?.profile?.bundles?.length ?? null,
            },
          })
          await activityLog.action('profile.finish', '提交 Profile 暂存', {
            bundleCount: payload?.staged?.profile?.bundles?.length ?? null,
            fileCount: payload?.staged?.profile?.fileCount ?? null,
            totalBytes: payload?.staged?.profile?.totalBytes ?? null,
          })
        } else if (purpose === 'workspace-files-begin') {
          const beginPayload = parseJsonPayload(opened.plaintext)
          if (beginPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          const guard = evaluateStagingGuard({
            sourceRole: beginPayload.sourceRole,
            targetRole,
          })
          if (!guard.ok) {
            const first = guard.blockers[0]
            throw new ReceiverError(
              first?.code ?? 'role_state_blocked',
              first?.message ?? '两端角色状态不允许写入目标工作区文件暂存。',
            )
          }
          if (beginPayload.automation === 'auto-sync' && !(await readAutoSyncConfig(stateDir)).enabled) {
            throw new ReceiverError('target_auto_sync_disabled', '目标端已关闭自动同步，拒绝源端自动工作区文件推送。')
          }
          const artifacts = await readTargetFlowArtifacts(stateDir)
          const workspaceLock = computeFlowActionLocks({
            sourceRole: beginPayload.sourceRole ?? null,
            targetRole,
            applyRuns: artifacts.applyRuns,
          }).actions.workspaceSync
          if (workspaceLock.locked) throw new ReceiverError(workspaceLock.code, workspaceLock.message)
          payload = await workspaceFilesStore.begin({
            syncId: beginPayload.syncId,
            manifest: beginPayload.manifest,
            sourceRole: beginPayload.sourceRole ?? null,
          })
          beginInbound('workspace', 'workspace-receive', {
            label: '接收源端业务工作区文件推送',
            message: `准备接收 ${Array.isArray(payload.neededDigests) ? payload.neededDigests.length : 0} 个文件对象`,
            total: Number.isFinite(payload.neededBytes) ? payload.neededBytes : null,
            unit: 'bytes',
          })
          await activityLog.action('workspace_files.begin', '接收工作区文件同步会话', {
            fileCount: payload.fileCount ?? null,
            totalBytes: payload.totalBytes ?? null,
            neededObjects: Array.isArray(payload.neededDigests) ? payload.neededDigests.length : null,
            neededBytes: payload.neededBytes ?? null,
          })
        } else if (purpose === 'workspace-object-chunk') {
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          if (targetRole.state !== 'standby' || targetRole.owner !== 'source') {
            throw new ReceiverError('role_state_blocked', '目标端当前不是待命角色，拒绝写入工作区文件暂存。')
          }
          payload = await workspaceFilesStore.writeChunkPacket(opened.plaintext)
          updateInbound('workspace', payload?.received ?? 0)
        } else if (purpose === 'workspace-files-finish') {
          const finishPayload = parseJsonPayload(opened.plaintext)
          if (finishPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          if (targetRole.state !== 'standby' || targetRole.owner !== 'source') {
            throw new ReceiverError('role_state_blocked', '目标端当前不是待命角色，拒绝提交工作区文件暂存。')
          }
          payload = await workspaceFilesStore.finish({ syncId: finishPayload.syncId })
          completeInbound('workspace', {
            message: '业务工作区文件已接收并提交目标暂存',
            result: {
              fileCount: payload?.staged?.summary?.fileCount ?? null,
              totalBytes: payload?.staged?.summary?.totalBytes ?? null,
              uniqueObjects: payload?.staged?.summary?.uniqueObjects ?? null,
            },
          })
          await activityLog.action('workspace_files.finish', '提交工作区文件暂存', {
            workspaceCount: payload?.staged?.summary?.workspaceCount ?? null,
            fileCount: payload?.staged?.summary?.fileCount ?? null,
            totalBytes: payload?.staged?.summary?.totalBytes ?? null,
            uniqueObjects: payload?.staged?.summary?.uniqueObjects ?? null,
          })
        } else if (purpose === 'activation-preflight') {
          const requestPayload = parseJsonPayload(opened.plaintext)
          if (requestPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          const preflight = await collectTargetPreflight({
            receiver,
            roleStore,
            sourceRole: requestPayload.sourceRole ?? null,
            sourceProfile: requestPayload.sourceProfile ?? null,
            sourceWorkspaceFiles: requestPayload.sourceWorkspaceFiles ?? null,
            ...preflightContext,
          })
          payload = { ok: true, preflight }
        } else if (purpose === 'activation-claim') {
          const claimPayload = parseJsonPayload(opened.plaintext)
          if (claimPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          const probe = systemProbe ?? probeTargetSystem
          const claimed = await claimTargetOwnership({
            stateDir,
            roleStore,
            activationId: claimPayload.activationId,
            generation: claimPayload.generation,
            probe: () => probe({ dshExecutable }),
          })
          await activityLog.action('activation.claim', '目标端接管所有权（active）', {
            activationId: claimed.activationId,
            generation: claimed.generation,
            owner: claimed.owner,
            state: claimed.state,
          })
          payload = { ok: true, roleState: roleStateSummary(claimed) }
        } else if (purpose === 'activation-failback') {
          const failbackPayload = parseJsonPayload(opened.plaintext)
          if (failbackPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          if (failbackPayload.confirm !== true) {
            throw new ReceiverError('role_failback_confirmation_required', '回切必须由源端显式确认。')
          }
          const probe = systemProbe ?? probeTargetSystem
          const demoted = await demoteTargetOwnership({
            stateDir,
            roleStore,
            sourceRole: failbackPayload.sourceRole,
            activationId: failbackPayload.activationId,
            generation: failbackPayload.generation,
            probe: () => probe({ dshExecutable }),
          })
          await activityLog.action('activation.failback', '目标端回切为待命（standby/owner=source）', {
            activationId: failbackPayload.activationId,
            generation: demoted.roleState.generation,
            archiveName: demoted.archiveName,
            archivedFiles: demoted.archivedFiles,
          })
          payload = {
            ok: true,
            roleState: demoted.roleState,
            archiveName: demoted.archiveName,
            archivedFiles: demoted.archivedFiles,
          }
        } else if (purpose === 'activation-fence-cancel') {
          const cancelPayload = parseJsonPayload(opened.plaintext)
          if (cancelPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          const sourceRole = cancelPayload.sourceRole
          if (!sourceRole || sourceRole.state !== 'fenced' || sourceRole.owner !== 'source' || !sourceRole.activationId) {
            throw new ReceiverError(
              'activation_fence_cancel_source_not_fenced',
              '源端当前不在可取消的写栅栏状态。',
            )
          }
          if (!Number.isInteger(cancelPayload.generation)
            || cancelPayload.generation !== sourceRole.generation
            || cancelPayload.generation !== targetRole.generation) {
            throw new ReceiverError(
              'activation_fence_cancel_generation_mismatch',
              '两端代次不一致，不能取消源端写栅栏。',
            )
          }
          if (cancelPayload.activationId !== sourceRole.activationId) {
            throw new ReceiverError(
              'activation_fence_cancel_activation_mismatch',
              '取消写栅栏的激活标识与源端角色不一致。',
            )
          }
          if (targetRole.state !== 'standby' || targetRole.owner !== 'source') {
            throw new ReceiverError(
              'activation_fence_cancel_target_not_standby',
              `目标端当前角色（${targetRole.state}，所有者 ${targetRole.owner}）不是待命角色，不能取消源端写栅栏。`,
            )
          }
          const roleCheck = evaluateRolePair(sourceRole, targetRole)
          if (!roleCheck.ok) {
            const first = roleCheck.blockers?.[0]
            throw new ReceiverError(
              first?.code ?? 'activation_fence_cancel_role_check_failed',
              first?.message ?? '两端角色校验未通过，不能取消源端写栅栏。',
            )
          }
          const artifacts = await readTargetFlowArtifacts(stateDir)
          if (artifacts.applyRuns?.workspaceFiles || artifacts.applyRuns?.activation) {
            throw new ReceiverError(
              'activation_fence_cancel_target_applied',
              '目标端已有工作区文件或目标 DSH 数据写入记录，不能取消源端写栅栏；请继续完成所有权翻转，或走正式回切/恢复流程。',
            )
          }
          let probeResult
          try {
            probeResult = await (systemProbe ?? probeTargetSystem)({ dshExecutable })
          } catch (error) {
            throw new ReceiverError(
              'activation_fence_cancel_probe_failed',
              `无法确认目标端 DSH 是否停止：${error.message}`,
            )
          }
          if (!probeResult || probeResult.dshProcessCount !== 0) {
            throw new ReceiverError(
              'activation_fence_cancel_target_dsh_running',
              probeResult?.dshProcessCount > 0
                ? `目标端仍有 ${probeResult.dshProcessCount} 个 DSH 进程；必须先停止目标 DSH 才能取消源端写栅栏。`
                : '无法确认目标端 DSH 进程数，拒绝取消源端写栅栏。',
            )
          }
          payload = {
            ok: true,
            protocol: LINK_PROTOCOL_VERSION,
            roleState: roleStateSummary(targetRole),
            targetDshProcessCount: probeResult.dshProcessCount,
            applyRuns: artifacts.applyRuns ?? { workspaceFiles: false, activation: false },
          }
        } else if (purpose === 'activation-workspace-apply' || purpose === 'activation-dsh-apply') {
          const applyPayload = parseJsonPayload(opened.plaintext)
          if (applyPayload.protocol !== LINK_PROTOCOL_VERSION) {
            throw new ReceiverError('unsupported_protocol', '链路协议版本不匹配。')
          }
          if (applyPayload.confirm !== true) {
            throw new ReceiverError('activation_apply_confirmation_required', '激活写入必须由源端显式确认。')
          }
          const activationId = typeof applyPayload.activationId === 'string' ? applyPayload.activationId.trim() : ''
          if (!activationId) {
            throw new ReceiverError('activation_apply_activation_missing', '激活写入缺少激活标识。')
          }
          let targetRole
          try {
            targetRole = await roleStore.ensure()
          } catch (error) {
            throw new ReceiverError(error.code ?? 'role_state_error', `目标端角色状态不可用：${error.message}`)
          }
          const sourceRole = applyPayload.sourceRole
          if (!sourceRole || sourceRole.state !== 'fenced' || sourceRole.owner !== 'source'
            || sourceRole.activationId !== activationId) {
            throw new ReceiverError(
              'activation_source_not_fenced',
              '源端尚未为本次激活进入写栅栏，目标端拒绝执行激活写入。',
            )
          }
          if (!Number.isInteger(applyPayload.generation)
            || sourceRole.generation !== applyPayload.generation
            || targetRole.generation !== applyPayload.generation) {
            throw new ReceiverError('activation_generation_mismatch', '源端与目标端所有权代次不一致，拒绝激活写入。')
          }
          if (targetRole.state !== 'standby' || targetRole.owner !== 'source') {
            throw new ReceiverError('role_state_blocked', '目标端当前不是待命角色，拒绝激活写入。')
          }
          const pair = evaluateRolePair(sourceRole, roleStateSummary(targetRole))
          if (!pair.ok) {
            const first = pair.blockers[0]
            throw new ReceiverError(first?.code ?? 'role_state_blocked', first?.message ?? '双端角色状态不允许激活写入。')
          }
          await mirrorSourceRole(stateDir, sourceRole).catch(() => {})
          const state = await receiver.readState()
          const view = await mappingView(state)
          const probe = systemProbe ?? probeTargetSystem
          const applyOperation = operations.start(
            purpose === 'activation-workspace-apply' ? 'activation-workspace-apply' : 'activation-dsh-apply',
            purpose === 'activation-workspace-apply'
              ? { label: '目标端写入工作区文件（源端发起）', message: '写入目标映射目录中的工作区文件', unit: 'files', total: null }
              : { label: '目标端写入目标 DSH 数据（源端发起）', message: '写入会话、附件与 workspace.json', unit: 'steps', total: null },
          )
          if (purpose === 'activation-workspace-apply') {
            const record = await applyWorkspaceFilePlan({
              stateDir,
              mappingView: view,
              objectsRoot: path.join(paths.effective.workspaceFilesStagingDir, 'objects'),
              backupsRoot: paths.effective.activationBackupsDir,
              confirm: true,
              probe: () => probe({ dshExecutable }),
            })
          await activityLog.action('activation.workspace_apply', '链接触发目标工作区文件写入', {
              activationId,
              addedFiles: record.addedFiles,
              overwrittenFiles: record.overwrittenFiles,
              unchangedFiles: record.unchangedFiles,
              bytesWritten: record.bytesWritten,
              backupName: record.backupName,
            })
            payload = {
              ok: true,
              result: {
                addedFiles: record.addedFiles,
                overwrittenFiles: record.overwrittenFiles,
                unchangedFiles: record.unchangedFiles,
                bytesWritten: record.bytesWritten,
                backupName: record.backupName,
              },
            }
            applyOperation.complete({ message: '目标工作区文件已写入', result: payload.result })
          } else {
            const record = await applyActivationDshData({
              stateDir,
              stagingDir: paths.effective.stagingDir,
              dshHome,
              stagingState: state,
              mappingView: view,
              confirm: true,
              probe: () => probe({ dshExecutable }),
            })
          await activityLog.action('activation.dsh_apply', '链接触发目标 DSH 数据写入', {
              activationId,
              runId: record.runId,
              sessions: record.sessions,
              sessionsSkipped: record.sessionsSkipped,
              workspaces: record.workspaces,
              backupName: record.backupName,
            })
            payload = {
              ok: true,
              result: {
                runId: record.runId,
                sessions: record.sessions,
                sessionsSkipped: record.sessionsSkipped,
                workspaces: record.workspaces,
                backupName: record.backupName,
              },
            }
            applyOperation.complete({ message: '目标 DSH 数据已写入', result: payload.result })
          }
        } else {
          throw new ReceiverError('unsupported_endpoint', '不支持的链路端点。')
        }
      } catch (error) {
        if (purpose === 'activation-workspace-apply' || purpose === 'activation-dsh-apply') {
          operations.failKey(purpose === 'activation-workspace-apply' ? 'activation-workspace-apply' : 'activation-dsh-apply', error)
        }
        if (purpose === 'stage-begin' || purpose === 'stage-chunk' || purpose === 'stage-finish') failInbound('stage', error)
        if (purpose === 'profile-begin' || purpose === 'profile-chunk' || purpose === 'profile-finish') failInbound('profile', error)
        if (purpose === 'workspace-files-begin' || purpose === 'workspace-object-chunk' || purpose === 'workspace-files-finish') failInbound('workspace', error)
        if (error instanceof ReceiverError || error instanceof ProfileSyncError
          || error instanceof WorkspaceFilesSyncError || error instanceof RoleFlipError
          || error instanceof WorkspaceFilesApplyError || error instanceof ActivationApplyError
          || error instanceof RoleFailbackError) {
          await activityLog.action('link_request_failed', '目标端处理链路请求失败', {
            purpose,
            code: error.code,
            message: error.message,
          })
          payload = { ok: false, error: { code: error.code, message: error.message } }
        } else {
          console.error('[dsh-warm-standby] receiver failed:', error?.message ?? error)
          payload = { ok: false, error: { code: 'internal_error', message: '目标端处理失败。' } }
        }
      }

      const reply = sealLinkPayload({
        key: keys.targetToSource,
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
