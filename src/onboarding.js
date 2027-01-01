import { createReadStream, existsSync } from 'node:fs'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { APP_INFO } from './app-info.js'
import { detectOnboardingDefaults } from './onboarding-defaults.js'
import {
  createUdpPairingTransport,
  getPrivateBroadcastTargets,
} from './pairing-discovery.js'
import {
  createPairingSession,
  derivePairingMaterial,
  normalizePairingDisplayName,
  openPairingPayload,
  PAIRING_BROADCAST_PORT,
  PAIRING_CANDIDATE_TTL_MS,
  PAIRING_DEFAULT_BROADCAST_MS,
  PAIRING_DEFAULT_CONFIRM_MS,
  PAIRING_HEARTBEAT_MS,
  PAIRING_MAX_BROADCAST_MS,
  PAIRING_PROTOCOL_VERSION,
  PAIRING_TCP_PORT,
  PairingError,
  sealPairingPayload,
  validatePairingInvite,
} from './pairing-protocol.js'
import { planPairingRoles } from './pairing-role-plan.js'
import { createInitialRelationship, RelationshipStore } from './relationship.js'
import {
  describeStandbyPaths,
  resolveStandbyPaths,
  saveStandbyPathsConfig,
  StandbyPathsError,
  standbyPathDefinitions,
} from './standby-paths.js'
import {
  pairingKeyFilePath,
  readSetupConfig,
  SetupConfigError,
  setupFilePath,
  TARGET_LINK_PORT,
  writePairingSetupConfig,
} from './setup-config.js'

export const ONBOARDING_REQUEST_SCHEMA = 'dsh-warm-standby/pairing-request@1'
export const PAIR_REQUEST_SCHEMA = ONBOARDING_REQUEST_SCHEMA
export const ONBOARDING_MAX_PENDING_REQUESTS = 8
export const ONBOARDING_SOURCE_EXPIRY_GRACE_MS = 5000

const defaultPublicDir = fileURLToPath(new URL('../public/', import.meta.url))
const STATIC_ROUTES = new Map([
  ['/', 'onboarding.html'],
  ['/onboarding.html', 'onboarding.html'],
  ['/onboarding.js', 'onboarding.js'],
  ['/onboarding.css', 'onboarding.css'],
])
const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
])
const DEFAULT_ALLOWED_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]']
const DEFAULT_LOCAL_HOST = '127.0.0.1'
const DEFAULT_PAIRING_HOST = '0.0.0.0'
const DEFAULT_SOURCE_POLL_MS = 400
const DEFAULT_NETWORK_TIMEOUT_MS = 6000

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeHostname(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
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
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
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

function readRequestBody(request, limitBytes = 32 * 1024) {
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
      if (tooLarge) reject(new PairingError('request_too_large', '请求体过大。', { statusCode: 413 }))
      else resolve(Buffer.concat(chunks))
    })
    request.on('error', reject)
  })
}

function contentLooksJson(request) {
  return String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')
}

function normalizeObservedAddress(address) {
  if (typeof address !== 'string' || !address) return null
  if (address.startsWith('::ffff:')) return address.slice('::ffff:'.length)
  return address
}

function formatUrlHost(address) {
  if (typeof address !== 'string' || !address) return null
  return address.includes(':') && !address.startsWith('[') ? `[${address}]` : address
}

function safeEqualText(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const leftBuffer = Buffer.from(left, 'utf8')
  const rightBuffer = Buffer.from(right, 'utf8')
  if (leftBuffer.length !== rightBuffer.length) return false
  return timingSafeEqual(leftBuffer, rightBuffer)
}

function createOperationQueue() {
  let tail = Promise.resolve()
  return fn => {
    const run = tail.then(fn, fn)
    tail = run.then(() => undefined, () => undefined)
    return run
  }
}

async function fetchJson(url, { method = 'GET', body = null, timeoutMs = DEFAULT_NETWORK_TIMEOUT_MS } = {}) {
  let response
  try {
    response = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === null ? {} : { 'content-type': 'application/json' }),
      },
      body: body === null ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR'
    throw new PairingError(
      timeout ? 'pairing_network_timeout' : 'pairing_network_error',
      timeout ? '访问对端超时，请检查局域网连接、防火墙与对端是否仍在运行。' : '无法访问对端，请检查局域网连接、防火墙与对端是否仍在运行。',
      { statusCode: 503, cause: error },
    )
  }
  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  return { status: response.status, ok: response.ok, body: payload }
}

function remoteFailure(response, fallbackMessage) {
  const code = typeof response?.body?.error === 'string' && response.body.error
    ? response.body.error
    : 'pairing_remote_error'
  const message = typeof response?.body?.message === 'string' && response.body.message
    ? response.body.message
    : fallbackMessage
  const statusCode = Number.isInteger(response?.status) && response.status >= 400 && response.status < 600
    ? response.status
    : 502
  return new PairingError(code, message, { statusCode })
}

function listenServer(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve(server.address())
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

function closeServer(server) {
  if (!server) return Promise.resolve()
  return new Promise(resolve => {
    try {
      server.close(() => resolve())
      server.closeAllConnections?.()
    } catch {
      resolve()
    }
  })
}

function optionalAbsolutePath(value, label) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string' || !value.trim() || value.includes('\u0000') || !path.isAbsolute(value.trim())) {
    throw new PairingError('onboarding_path_invalid', `${label}必须是绝对路径。`, { statusCode: 400 })
  }
  return path.resolve(value.trim())
}

function formatNotice(code, message, tone = 'warn') {
  return { code, message, tone }
}

function describeRoleStateSummary(roleState) {
  if (!roleState) return ''
  const stateText = {
    active: '活动写者',
    fenced: '写栅栏',
    standby: '待命',
    activating: '接管中',
  }[roleState.state] ?? roleState.state
  const ownerText = roleState.owner === 'source' ? '源端' : '目标端'
  return `${stateText} · 写者为${ownerText} · 代次 ${roleState.generation}`
}

function isoOrNull(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null
}

function summarizePairedConfig(config) {
  if (!config) return null
  return {
    role: config.role,
    displayName: config.displayName,
    pairedAt: config.pairedAt,
    peer: config.peer,
  }
}

async function fileExists(file) {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/**
 * First-run LAN pairing service.
 *
 * The public broadcast only carries an ephemeral invitation. The pairing
 * request/commit messages use AES-256-GCM under an X25519/HKDF-SHA-256 key, and
 * the derived long-term link key never travels over the network. Both users
 * must explicitly confirm the same short verification code.
 */
export async function createOnboardingService({
  stateDir,
  publicDir = defaultPublicDir,
  allowedHosts = DEFAULT_ALLOWED_HOSTS,
  localHost = DEFAULT_LOCAL_HOST,
  localPort = 0,
  pairingHost = DEFAULT_PAIRING_HOST,
  pairingPort = PAIRING_TCP_PORT,
  discoveryPort = PAIRING_BROADCAST_PORT,
  broadcastTtlMs = PAIRING_DEFAULT_BROADCAST_MS,
  confirmTtlMs = PAIRING_DEFAULT_CONFIRM_MS,
  heartbeatMs = PAIRING_HEARTBEAT_MS,
  candidateTtlMs = PAIRING_CANDIDATE_TTL_MS,
  sourcePollMs = DEFAULT_SOURCE_POLL_MS,
  networkTimeoutMs = DEFAULT_NETWORK_TIMEOUT_MS,
  defaults = null,
  detectDefaults = detectOnboardingDefaults,
  discoveryTransportFactory = null,
  checkPrivateLan = true,
  now = () => Date.now(),
  onPaired = null,
  mode = 'new',
} = {}) {
  if (!stateDir || typeof stateDir !== 'string') {
    throw new PairingError('onboarding_state_dir_missing', '首次配对服务缺少状态目录。', { statusCode: 400 })
  }
  if (!isLoopbackAddress(localHost) && localHost !== 'localhost') {
    throw new PairingError('onboarding_local_host_invalid', '首次配对界面只允许监听本机回环地址。', { statusCode: 400 })
  }
  for (const [label, value] of [
    ['广播时长', broadcastTtlMs],
    ['确认时长', confirmTtlMs],
    ['心跳间隔', heartbeatMs],
    ['候选过期时间', candidateTtlMs],
    ['轮询间隔', sourcePollMs],
    ['网络超时', networkTimeoutMs],
  ]) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new PairingError('onboarding_timing_invalid', `${label}无效。`, { statusCode: 400 })
    }
  }
  if (broadcastTtlMs > PAIRING_MAX_BROADCAST_MS) {
    throw new PairingError('onboarding_broadcast_too_long', `广播时长不能超过 ${PAIRING_MAX_BROADCAST_MS} 毫秒。`, { statusCode: 400 })
  }
  if (!Number.isInteger(pairingPort) || pairingPort < 0 || pairingPort > 65535) {
    throw new PairingError('pairing_port_invalid', '配对服务端口无效。', { statusCode: 400 })
  }
  if (!Number.isInteger(discoveryPort) || discoveryPort < 0 || discoveryPort > 65535) {
    throw new PairingError('pairing_port_invalid', '发现端口无效。', { statusCode: 400 })
  }

  const effectiveStateDir = path.resolve(stateDir)
  if (mode !== 'new' && mode !== 're-pair') {
    throw new PairingError('onboarding_mode_invalid', '配对模式无效。', { statusCode: 400 })
  }
  const existingSetup = await readSetupConfig(effectiveStateDir)
  let fixedRole = null
  let historicalRoleState = null
  if (mode === 'new') {
    if (existingSetup) {
      throw new PairingError('pairing_already_configured', '该状态目录已经完成配对；请直接启动应用，或在停用并备份后使用新的状态目录。', { statusCode: 409 })
    }
    if (await fileExists(path.join(effectiveStateDir, 'relationship.json'))
      || await fileExists(path.join(effectiveStateDir, 'role-state.json'))) {
      throw new PairingError(
        'pairing_existing_relationship',
        '该状态目录已有配对关系或历史状态，不能直接重新配对。请先解除配对并停止两端 DSH，或使用一个全新的状态目录。',
        { statusCode: 409 },
      )
    }
  } else {
    throw new PairingError(
      'pairing_existing_relationship',
      '当前版本不支持直接重新配对已有关系的终端。请先解除配对并停止两端 DSH，或使用全新的状态目录建立新关系。',
      { statusCode: 409 },
    )
  }
  let detectedDefaults = defaults
  if (!detectedDefaults) {
    try {
      detectedDefaults = await detectDefaults()
    } catch {
      detectedDefaults = {}
    }
  }
  const fallbackDisplayName = normalizePairingDisplayName(detectedDefaults?.displayName || os.hostname() || 'DSH 暖备终端')
  const currentDefaults = {
    displayName: fallbackDisplayName,
    dshHome: typeof detectedDefaults?.dshHome === 'string' && detectedDefaults.dshHome
      ? path.resolve(detectedDefaults.dshHome)
      : path.join(os.homedir(), '.dsh'),
    profile: typeof detectedDefaults?.profile === 'string' && detectedDefaults.profile.trim()
      ? detectedDefaults.profile.trim()
      : 'desktop',
    dshExecutable: typeof detectedDefaults?.dshExecutable === 'string' && detectedDefaults.dshExecutable
      ? path.resolve(detectedDefaults.dshExecutable)
      : null,
    executableDetected: detectedDefaults?.executableDetected === true,
  }
  const initialLocal = fixedRole
    ? {
        role: fixedRole,
        displayName: existingSetup?.displayName ?? currentDefaults.displayName,
        dshHome: existingSetup?.dshHome ?? currentDefaults.dshHome,
        profile: fixedRole === 'source' ? (existingSetup?.profile ?? currentDefaults.profile) : null,
        dshExecutable: existingSetup?.dshExecutable ?? currentDefaults.dshExecutable,
      }
    : null

  const allowed = new Set(allowedHosts.map(host => host.toLowerCase()))
  const deviceId = existingSetup?.deviceId ?? randomUUID()
  const enqueue = createOperationQueue()
  const nowMs = () => Number(now())
  let settings = null
  let currentSession = null
  let candidates = new Map()
  let networkActive = false
  let broadcastStartAt = null
  let broadcastExpiresAt = null
  let transport = null
  let discoveryTimer = null
  let sourcePollTimer = null
  let sourceRefreshInFlight = false
  let sourcePending = null
  let targetRequests = new Map()
  let targetPairServer = null
  let targetPairServerPort = null
  let pairedConfig = null
  let pairedNotified = false
  let pairedNotificationScheduled = false
  let notice = null
  let redirectTo = null
  let launchError = null
  let onPairedHandler = typeof onPaired === 'function' ? onPaired : null
  let localServer = null
  let stopped = false
  let autoStopScheduled = false

  function fail(code, message, statusCode = 400) {
    throw new PairingError(code, message, { statusCode })
  }

  function setNotice(code, message, tone = 'warn') {
    notice = formatNotice(code, message, tone)
  }

  function clearNotice() {
    notice = null
  }

  async function snapshotPairingFiles() {
    const snapshots = []
    for (const file of [setupFilePath(effectiveStateDir), pairingKeyFilePath(effectiveStateDir)]) {
      try {
        snapshots.push({ file, exists: true, contents: await readFile(file) })
      } catch (error) {
        if (error.code === 'ENOENT') snapshots.push({ file, exists: false })
        else throw error
      }
    }
    return snapshots
  }

  async function restorePairingFiles(snapshots) {
    for (const snapshot of snapshots ?? []) {
      try {
        if (snapshot.exists) await writeFile(snapshot.file, snapshot.contents)
        else await rm(snapshot.file, { force: true })
      } catch {
        // A failed write is already being reported; do not mask it with a
        // secondary rollback error. The previous files remain in the backup
        // snapshot in memory and the operator can retry the same pairing.
      }
    }
  }

  async function writeRelationshipSeed(role, relationship) {
    if (!relationship) return false
    const relationshipFile = path.join(effectiveStateDir, 'relationship.json')
    if (await fileExists(relationshipFile)) {
      fail('pairing_relationship_exists', '配对完成前状态目录里已经出现关系状态文件；已拒绝覆盖。', 409)
    }
    const store = new RelationshipStore({ stateDir: effectiveStateDir, nodeId: role })
    await store.write(createInitialRelationship({
      localNode: role,
      activeNode: relationship.activeNodeId ?? 'source',
      epoch: relationship.epoch ?? 1,
      relationshipId: relationship.relationshipId,
      now: new Date(nowMs()),
    }))
    return true
  }

  const localPathsMarker = path.join(effectiveStateDir, 'local-paths-configured.json')

  async function localPathsConfigured() {
    return existsSync(localPathsMarker)
  }

  async function saveLocalPathsImpl(rawPaths) {
    if (!isObject(rawPaths)) {
      fail('pairing_local_paths_invalid', '本机目录配置需要 paths 对象。', 400)
    }
    const allowed = new Set(standbyPathDefinitions('node').map(item => item.key))
    for (const key of Object.keys(rawPaths)) {
      if (!allowed.has(key)) fail('pairing_local_paths_invalid', `未知的本机目录配置项：${key}`, 400)
    }
    let resolved
    try {
      resolved = await saveStandbyPathsConfig({ stateDir: effectiveStateDir, side: 'node', updates: rawPaths })
    } catch (error) {
      if (error instanceof StandbyPathsError) fail(error.code, error.message, 400)
      throw error
    }
    await writeFile(localPathsMarker, JSON.stringify({
      schema: 'dsh-warm-standby/local-paths-confirmed@1',
      confirmedAt: new Date(nowMs()).toISOString(),
    }, null, 2), 'utf8')
    clearNotice()
    setNotice('pairing_local_paths_saved', '本机缓存/暂存/备份目录已保存并固定；配对后由活动节点面板查看和清理。', 'success')
    return { ok: true, localPaths: describeStandbyPaths(resolved), localPathsConfigured: true }
  }

  function normalizeSettings(raw) {
    if (!isObject(raw)) fail('pairing_settings_invalid', '配对设置无效。')
    let role = raw.role ?? fixedRole
    if (fixedRole && role !== fixedRole) {
      fail('pairing_role_fixed', `历史终端的本机角色已固定为${fixedRole === 'source' ? '源端' : '目标端'}，重新配对不会重置或切换角色。`, 409)
    }
    if (role !== 'source' && role !== 'target') {
      fail('pairing_role_invalid', '请先选择本机是源端还是目标端。')
    }
    const displayName = normalizePairingDisplayName(raw.displayName ?? initialLocal?.displayName ?? currentDefaults.displayName)
    const rawHome = raw.dshHome ?? initialLocal?.dshHome ?? currentDefaults.dshHome
    if (typeof rawHome !== 'string' || !rawHome.trim() || rawHome.includes('\u0000') || !path.isAbsolute(rawHome.trim())) {
      fail('onboarding_dsh_home_invalid', 'DSH 数据目录必须是绝对路径。')
    }
    const dshHome = path.resolve(rawHome.trim())
    let profile = null
    if (role === 'source') {
      profile = raw.profile ?? initialLocal?.profile ?? currentDefaults.profile ?? 'desktop'
      if (typeof profile !== 'string' || !profile.trim()) {
        fail('onboarding_profile_invalid', 'DSH Profile 名称不能为空。')
      }
      profile = profile.trim()
      if (profile.length > 80 || /[\\/\u0000-\u001f\u007f]/.test(profile)) {
        fail('onboarding_profile_invalid', 'DSH Profile 名称无效。')
      }
    }
    let dshExecutable = null
    const rawExecutable = raw.dshExecutable ?? initialLocal?.dshExecutable ?? currentDefaults.dshExecutable
    if (rawExecutable !== null && rawExecutable !== undefined && String(rawExecutable).trim() !== '') {
      dshExecutable = optionalAbsolutePath(String(rawExecutable), 'DSH 可执行文件')
    }
    return { role, displayName, deviceId, dshHome, profile, dshExecutable }
  }

  function candidateKey(invite) {
    return `${invite.role}:${invite.sessionId}`
  }

  function pruneCandidates(at = nowMs()) {
    for (const [key, entry] of candidates) {
      if (at - entry.lastSeenAt > candidateTtlMs) candidates.delete(key)
    }
  }

  function handleIncomingInvite({ invite, address } = {}) {
    let normalized
    try {
      normalized = validatePairingInvite(invite)
    } catch {
      return
    }
    if (!currentSession || normalized.sessionId === currentSession.invite.sessionId) return
    if (normalized.deviceId === deviceId && normalized.role === settings?.role) return
    const at = nowMs()
    const key = candidateKey(normalized)
    const existing = candidates.get(key)
    candidates.set(key, {
      invite: normalized,
      address: typeof address === 'string' && address ? address : null,
      firstSeenAt: existing?.firstSeenAt ?? at,
      lastSeenAt: at,
    })
  }

  function candidateViews(at = nowMs()) {
    pruneCandidates(at)
    return [...candidates.values()]
      .map(entry => {
        let compatibility
        if (!currentSession || !settings?.role) {
          compatibility = {
            ok: false,
            blockers: [{ code: 'pairing_role_missing', message: '还没有开始本机角色的广播。', scope: 'shared' }],
          }
        } else if (entry.invite.role === settings.role) {
          compatibility = {
            ok: false,
            blockers: [{ code: 'pairing_role_same', message: '两端角色必须相反：一端是源端，另一端是目标端。', scope: 'shared' }],
          }
        } else {
          try {
            const plan = settings.role === 'source'
              ? planPairingRoles({ sourceInvite: currentSession.invite, targetInvite: entry.invite })
              : planPairingRoles({ sourceInvite: entry.invite, targetInvite: currentSession.invite })
            compatibility = { ok: plan.ok, blockers: plan.blockers }
          } catch (error) {
            compatibility = {
              ok: false,
              blockers: [{
                code: error?.code ?? 'pairing_invalid',
                message: error?.message ?? '这台终端当前不能与本机配对。',
                scope: 'shared',
              }],
            }
          }
        }
        return {
          sessionId: entry.invite.sessionId,
          deviceId: entry.invite.deviceId,
          displayName: entry.invite.displayName,
          role: entry.invite.role,
          terminalKind: entry.invite.terminalKind,
          roleState: entry.invite.roleState,
          address: entry.address,
          pairingPort: entry.invite.pairingPort,
          linkPort: entry.invite.linkPort,
          compatibility,
          compatible: compatibility.ok,
          expiresInMs: Math.max(0, candidateTtlMs - (at - entry.lastSeenAt)),
        }
      })
      .sort((left, right) =>
        left.role.localeCompare(right.role)
        || left.displayName.localeCompare(right.displayName)
        || String(left.address ?? '').localeCompare(String(right.address ?? '')))
  }

  function effectiveTargetStatus(request, at = nowMs()) {
    if (request.status === 'pending' || request.status === 'accepted') {
      if (at >= request.expiresAt) return 'expired'
      return request.status
    }
    if (request.status === 'committing') return 'accepted'
    return request.status
  }

  function targetRequestIsActive(request, at = nowMs()) {
    const status = effectiveTargetStatus(request, at)
    return status === 'pending' || status === 'accepted'
  }

  function targetRequestView(request, at = nowMs()) {
    const status = effectiveTargetStatus(request, at)
    const expiresAt = request.expiresAt
    return {
      requestId: request.requestId,
      source: {
        displayName: request.sourceInvite.displayName,
        deviceId: request.sourceInvite.deviceId,
        address: request.sourceAddress,
        terminalKind: request.sourceInvite.terminalKind,
        roleState: request.sourceInvite.roleState,
      },
      verificationCode: request.verificationCode,
      status,
      committing: request.status === 'committing',
      expiresInMs: status === 'pending' || status === 'accepted' ? Math.max(0, expiresAt - at) : 0,
      createdAt: isoOrNull(request.createdAt),
    }
  }

  function stopSourcePolling() {
    if (sourcePollTimer) {
      clearInterval(sourcePollTimer)
      sourcePollTimer = null
    }
  }

  function startSourcePolling() {
    if (sourcePollTimer) return
    sourcePollTimer = setInterval(() => {
      void refreshSourcePending().catch(() => {})
    }, sourcePollMs)
  }

  function clearSourcePending(nextNotice = null) {
    sourcePending = null
    stopSourcePolling()
    if (nextNotice) setNotice(nextNotice.code, nextNotice.message, nextNotice.tone ?? 'warn')
  }

  function expireSourcePending(pending, noticeCode, message) {
    if (sourcePending !== pending) return
    clearSourcePending({ code: noticeCode, message, tone: 'warn' })
  }

  async function refreshSourcePending() {
    const pending = sourcePending
    if (!pending || sourcePending === null) return
    if (pending.committing || pairedConfig || sourceRefreshInFlight) return
    if (pending.stage !== 'waiting' && pending.stage !== 'accepted') return
    if (nowMs() > pending.expiresAt + ONBOARDING_SOURCE_EXPIRY_GRACE_MS) {
      expireSourcePending(pending, 'pairing_expired', '配对请求已超时；请重新开始广播。')
      return
    }
    sourceRefreshInFlight = true
    try {
      const url = `${pending.targetBaseUrl}/api/pair/status?requestId=${encodeURIComponent(pending.requestId)}&token=${encodeURIComponent(pending.pollToken)}`
      const response = await fetchJson(url, { timeoutMs: Math.min(networkTimeoutMs, 2500) })
      if (sourcePending !== pending) return
      if (!response.ok) {
        if (response.status === 404 || response.status === 410) {
          expireSourcePending(pending, 'pairing_expired', '目标端已结束该配对请求；请重新开始广播。')
          return
        }
        throw remoteFailure(response, '无法读取配对请求状态。')
      }
      if (!isObject(response.body?.proof)) throw new PairingError('pairing_message_invalid', '目标端返回的配对状态无效。', { statusCode: 502 })
      const payload = openPairingPayload({
        sessionKey: pending.sessionKey,
        transcriptHash: pending.transcriptHash,
        purpose: 'status',
        context: pending.requestId,
        envelope: response.body.proof,
      })
      if (!isObject(payload) || payload.type !== 'pairing-status' || payload.requestId !== pending.requestId) {
        throw new PairingError('pairing_message_invalid', '目标端返回的配对状态与当前请求不匹配。', { statusCode: 502 })
      }
      if (payload.sourceSessionId !== pending.sourceInvite.sessionId
        || payload.targetSessionId !== pending.targetInvite.sessionId) {
        throw new PairingError('pairing_message_invalid', '目标端返回的配对状态不属于当前会话。', { statusCode: 502 })
      }
      if (sourcePending !== pending) return
      if (pending.committing) return
      if (!Number.isFinite(payload.expiresInMs) || payload.expiresInMs < 0) {
        throw new PairingError('pairing_message_invalid', '目标端返回的配对有效期无效。', { statusCode: 502 })
      }
      pending.expiresAt = nowMs() + payload.expiresInMs
      pending.networkError = null
      if (payload.status === 'pending') {
        if (pending.stage !== 'accepted') pending.stage = 'waiting'
        pending.targetCommitted = false
      } else if (payload.status === 'accepted') {
        pending.stage = 'accepted'
        pending.targetCommitted = false
      } else if (payload.status === 'rejected') {
        clearSourcePending({ code: 'pairing_rejected', message: '目标端拒绝或取消了这次配对请求；请重新选择并发起配对。', tone: 'warn' })
      } else if (payload.status === 'expired') {
        clearSourcePending({ code: 'pairing_expired', message: '这次配对请求已过期；请重新开始广播。', tone: 'warn' })
      } else if (payload.status === 'committed') {
        if (pending.commitAttempted) {
          pending.targetCommitted = true
          pending.networkError = '目标端已记录这次配对；请再次点击“确认配对”完成本机保存。'
        } else {
          clearSourcePending({ code: 'pairing_remote_state', message: '目标端已结束该配对请求；请重新开始配对。', tone: 'warn' })
        }
      } else {
        throw new PairingError('pairing_message_invalid', '目标端返回了未知的配对状态。', { statusCode: 502 })
      }
    } catch (error) {
      if (sourcePending !== pending) return
      if (error instanceof PairingError && error.code === 'pairing_request_unauthorized') {
        clearSourcePending({ code: 'pairing_request_invalid', message: '目标端不再认可这个配对请求；请重新开始配对。', tone: 'warn' })
        return
      }
      if (nowMs() > pending.expiresAt + ONBOARDING_SOURCE_EXPIRY_GRACE_MS) {
        expireSourcePending(pending, 'pairing_expired', '配对请求已超时；请重新开始广播。')
        return
      }
      pending.networkError = error instanceof PairingError ? error.message : '读取对端配对状态失败。'
    } finally {
      sourceRefreshInFlight = false
    }
  }

  async function stopDiscoveryInternal(reason = 'manual') {
    if (discoveryTimer) {
      clearInterval(discoveryTimer)
      discoveryTimer = null
    }
    networkActive = false
    broadcastStartAt = null
    broadcastExpiresAt = null
    candidates.clear()
    const activeTransport = transport
    transport = null
    if (activeTransport) {
      try {
        await activeTransport.stop()
      } catch {}
    }
    if (reason === 'expired') {
      setNotice('pairing_broadcast_stopped', '广播已到时限并自动停止；需要再次手动开始。', 'info')
    }
  }

  function scheduleDiscoveryTick() {
    if (discoveryTimer) clearInterval(discoveryTimer)
    discoveryTimer = setInterval(() => {
      if (!networkActive || !currentSession) return
      const at = nowMs()
      pruneCandidates(at)
      if (at >= broadcastExpiresAt) {
        if (!autoStopScheduled) {
          autoStopScheduled = true
          void stopDiscoveryInternal('expired').finally(() => { autoStopScheduled = false })
        }
        return
      }
      void transport?.broadcast(currentSession.invite).catch(() => {})
    }, heartbeatMs)
  }

  async function ensureTargetPairServer() {
    if (targetPairServer?.listening) return targetPairServerPort
    const server = http.createServer(handleNetworkPairRequest)
    server.on('error', error => {
      if (targetPairServer === server) {
        // Startup errors are reported by listenServer; runtime errors are
        // swallowed here so a malformed LAN packet cannot crash the wizard.
        if (error?.code !== 'EADDRINUSE') setNotice('pairing_server_error', `配对服务遇到网络错误：${error.message}`, 'error')
      }
    })
    let address
    try {
      address = await listenServer(server, pairingPort, pairingHost)
    } catch (error) {
      await closeServer(server)
      fail('pairing_server_unavailable', `配对端口不可用：${error.message}`, 409)
    }
    targetPairServer = server
    targetPairServerPort = typeof address === 'object' && address ? address.port : pairingPort
    return targetPairServerPort
  }

  function validateSourceSettings(raw) {
    const normalized = normalizeSettings(raw)
    if (normalized.role !== 'source' && normalized.role !== 'target') {
      fail('pairing_role_invalid', '本机角色无效。')
    }
    return normalized
  }

  async function startDiscoveryImpl(rawSettings) {
    if (stopped) fail('onboarding_stopped', '首次配对界面已关闭。', 409)
    if (pairedConfig) fail('pairing_already_completed', '配对已经完成，无需再次广播。', 409)
    if (networkActive) {
      if (currentSession && nowMs() < broadcastExpiresAt) {
        fail('pairing_already_broadcasting', '本机已经在广播配对邀请。', 409)
      }
      await stopDiscoveryInternal('expired')
    }
    if (sourcePending) {
      fail('pairing_request_pending', '已有配对请求正在等待，请先等待结果或取消。', 409)
    }
    const activeRequests = [...targetRequests.values()].filter(request => targetRequestIsActive(request))
    if (activeRequests.length > 0) {
      fail('pairing_request_pending', '有配对请求尚未结束；请先拒绝/取消或等待过期。', 409)
    }
    if (checkPrivateLan && !discoveryTransportFactory) {
      const targets = getPrivateBroadcastTargets()
      if (targets.length === 0) {
        fail('pairing_no_private_lan', '未发现可用的私有 IPv4 局域网接口，无法广播配对邀请。', 409)
      }
    }
    const nextSettings = validateSourceSettings(rawSettings)
    if (!(await localPathsConfigured())) {
      fail(
        'pairing_local_paths_required',
        '请先完成并保存本机缓存/暂存/备份目录配置，再开始广播配对邀请。配对后这些根目录将固定，只能由活动节点查看和清理。',
        409,
      )
    }
    let nextSession
    const terminalKind = 'new'
    const roleState = null
    if (nextSettings.role === 'target') {
      const port = await ensureTargetPairServer()
      nextSession = createPairingSession({
        role: 'target',
        displayName: nextSettings.displayName,
        deviceId: nextSettings.deviceId,
        pairingPort: port,
        linkPort: TARGET_LINK_PORT,
        ttlMs: broadcastTtlMs,
        now: nowMs(),
        terminalKind,
        roleState,
      })
    } else {
      nextSession = createPairingSession({
        role: 'source',
        displayName: nextSettings.displayName,
        deviceId: nextSettings.deviceId,
        ttlMs: broadcastTtlMs,
        now: nowMs(),
        terminalKind,
        roleState,
      })
    }
    const createdTransport = discoveryTransportFactory
      ? discoveryTransportFactory()
      : createUdpPairingTransport({
          port: discoveryPort,
          onError: () => {},
        })
    try {
      await createdTransport.start(handleIncomingInvite)
    } catch (error) {
      try { await createdTransport.stop() } catch {}
      fail('pairing_discovery_unavailable', `无法监听局域网广播：${error.message}`, 409)
    }
    settings = nextSettings
    currentSession = nextSession
    transport = createdTransport
    candidates = new Map()
    broadcastStartAt = nowMs()
    broadcastExpiresAt = broadcastStartAt + broadcastTtlMs
    networkActive = true
    clearNotice()
    scheduleDiscoveryTick()
    try {
      await transport.broadcast(currentSession.invite)
    } catch (error) {
      await stopDiscoveryInternal('failed')
      fail('pairing_discovery_unavailable', `无法发送配对广播：${error.message}`, 409)
    }
  }

  async function stopDiscoveryImpl() {
    if (!networkActive) return
    await stopDiscoveryInternal('manual')
  }

  async function resetDiscoveryImpl() {
    if (pairedConfig) fail('pairing_already_completed', '配对已经完成，不能重置。', 409)
    await stopDiscoveryInternal('reset')
    clearSourcePending()
    sourceRefreshInFlight = false
    targetRequests = new Map()
    settings = null
    currentSession = null
    clearNotice()
    launchError = null
    redirectTo = null
    const server = targetPairServer
    targetPairServer = null
    targetPairServerPort = null
    await closeServer(server)
  }

  function targetSessionMatches(targetSessionId) {
    return Boolean(currentSession?.invite?.sessionId === targetSessionId)
  }

  function buildAckProof(request, status, expiresInMs) {
    return sealPairingPayload({
      sessionKey: request.sessionKey,
      transcriptHash: request.transcriptHash,
      purpose: 'request-ack',
      context: request.requestId,
      payload: {
        type: 'pairing-request-ack',
        requestId: request.requestId,
        pollToken: request.pollToken,
        status,
        expiresInMs,
        sourceSessionId: request.sourceInvite.sessionId,
        targetSessionId: request.targetInvite.sessionId,
      },
    })
  }

  function buildCompleteProof(request) {
    return sealPairingPayload({
      sessionKey: request.sessionKey,
      transcriptHash: request.transcriptHash,
      purpose: 'complete',
      context: request.requestId,
      payload: {
        type: 'pairing-complete',
        status: 'committed',
        requestId: request.requestId,
        sourceSessionId: request.sourceInvite.sessionId,
        targetSessionId: request.targetInvite.sessionId,
        linkKeyFingerprint: request.linkKeyFingerprint,
      },
    })
  }

  function validatePairingRequestEnvelope(body) {
    if (!isObject(body) || body.schema !== PAIR_REQUEST_SCHEMA || body.v !== PAIRING_PROTOCOL_VERSION) {
      fail('pairing_request_invalid', '配对请求格式无效。')
    }
    const sourceInvite = validatePairingInvite(body.source, { expectedRole: 'source' })
    if (typeof body.targetSessionId !== 'string' || !body.targetSessionId) {
      fail('pairing_request_invalid', '配对请求缺少目标会话标识。')
    }
    if (typeof body.nonce !== 'string' || !body.nonce || body.nonce.length > 160) {
      fail('pairing_request_invalid', '配对请求缺少有效随机数。')
    }
    if (!isObject(body.hello)) fail('pairing_request_invalid', '配对请求缺少加密证明。')
    return { sourceInvite, targetSessionId: body.targetSessionId, nonce: body.nonce, hello: body.hello }
  }

  function validateHelloPayload(payload, { sourceInvite, targetInvite, nonce }) {
    if (!isObject(payload)
      || payload.type !== 'pairing-request'
      || payload.nonce !== nonce
      || payload.sourceSessionId !== sourceInvite.sessionId
      || payload.targetSessionId !== targetInvite.sessionId
      || payload.sourceDeviceId !== sourceInvite.deviceId
      || payload.targetDeviceId !== targetInvite.deviceId
      || payload.sourceDisplayName !== sourceInvite.displayName
      || payload.targetDisplayName !== targetInvite.displayName) {
      fail('pairing_request_invalid', '配对请求的加密证明与邀请不匹配。')
    }
  }

  async function handlePairRequestImpl(body, remoteAddress) {
    if (pairedConfig) fail('pairing_already_completed', '目标端已经完成配对。', 409)
    if (!networkActive || !currentSession || currentSession.invite.role !== 'target' || settings?.role !== 'target') {
      fail('pairing_not_broadcasting', '目标端当前没有在广播配对邀请。', 409)
    }
    if (nowMs() >= broadcastExpiresAt) {
      fail('pairing_broadcast_expired', '目标端广播已过期，请重新开始广播。', 409)
    }
    const { sourceInvite, targetSessionId, nonce, hello } = validatePairingRequestEnvelope(body)
    if (!targetSessionMatches(targetSessionId)) {
      fail('pairing_session_mismatch', '配对请求对应的目标端广播已失效，请重新选择。', 409)
    }
    const targetInvite = currentSession.invite
    const material = derivePairingMaterial({
      sourceInvite,
      targetInvite,
      role: 'target',
      privateKey: currentSession.privateKey,
    })
    const helloPayload = openPairingPayload({
      sessionKey: material.sessionKey,
      transcriptHash: material.transcriptHash,
      purpose: 'request',
      context: targetSessionId,
      envelope: hello,
    })
    validateHelloPayload(helloPayload, { sourceInvite, targetInvite, nonce })
    const rolePlan = planPairingRoles({ sourceInvite, targetInvite })
    if (!rolePlan.ok) {
      fail(
        'pairing_not_compatible',
        rolePlan.blockers[0]?.message ?? '这台源端当前不能与本机建立可用的角色配对。',
        409,
      )
    }
    const at = nowMs()
    const activeCount = [...targetRequests.values()].filter(request => targetRequestIsActive(request, at)).length
    if (activeCount >= ONBOARDING_MAX_PENDING_REQUESTS) {
      fail('pairing_busy', '收到的配对请求过多，请稍后再试或让对端重新发起。', 429)
    }
    const requestId = randomUUID()
    const pollToken = randomBytes(24).toString('base64url')
    const request = {
      requestId,
      pollToken,
      status: 'pending',
      createdAt: at,
      expiresAt: at + confirmTtlMs,
      sourceInvite,
      targetInvite,
      sourceAddress: normalizeObservedAddress(remoteAddress),
      sessionKey: material.sessionKey,
      transcriptHash: material.transcriptHash,
      linkKey: material.linkKey,
      linkKeyFingerprint: material.linkKeyFingerprint,
      verificationCode: material.verificationCode,
      rolePlan,
      accepting: false,
      committing: false,
    }
    targetRequests.set(requestId, request)
    return {
      ok: true,
      requestId,
      proof: buildAckProof(request, 'pending', confirmTtlMs),
    }
  }

  function getPairStatus(requestId, token) {
    if (typeof requestId !== 'string' || typeof token !== 'string') {
      fail('pairing_request_not_found', '配对请求不存在。', 404)
    }
    const request = targetRequests.get(requestId)
    if (!request) fail('pairing_request_not_found', '配对请求不存在或已结束。', 404)
    if (!safeEqualText(request.pollToken, token)) fail('pairing_request_unauthorized', '配对请求凭证无效。', 403)
    const at = nowMs()
    const status = effectiveTargetStatus(request, at)
    const expiresInMs = status === 'pending' || status === 'accepted' ? Math.max(0, request.expiresAt - at) : 0
    return {
      ok: true,
      proof: sealPairingPayload({
        sessionKey: request.sessionKey,
        transcriptHash: request.transcriptHash,
        purpose: 'status',
        context: request.requestId,
        payload: {
          type: 'pairing-status',
          requestId: request.requestId,
          sourceSessionId: request.sourceInvite.sessionId,
          targetSessionId: request.targetInvite.sessionId,
          status,
          expiresInMs,
        },
      }),
    }
  }

  async function requestPairingImpl(targetSessionId) {
    if (pairedConfig) fail('pairing_already_completed', '已经完成配对，无需再次建立连接。', 409)
    if (!networkActive || !currentSession || settings?.role !== 'source') {
      fail('pairing_not_broadcasting', '请先开始广播配对邀请。', 409)
    }
    if (!currentSession || nowMs() >= broadcastExpiresAt) {
      fail('pairing_broadcast_expired', '广播已经到期，请重新开始广播。', 409)
    }
    if (typeof targetSessionId !== 'string' || !targetSessionId) {
      fail('pairing_request_invalid', '请选择要配对的目标端。')
    }
    if (sourcePending) fail('pairing_request_pending', '已有配对请求正在等待，请先等待结果或取消。', 409)
    pruneCandidates()
    const candidate = candidates.get(`target:${targetSessionId}`)
    if (!candidate) {
      fail('pairing_candidate_missing', '这个目标端邀请已不再有效，请等待刷新或重新开始广播。', 409)
    }
    if (!candidate.address) {
      fail('pairing_candidate_address_missing', '无法确定目标端地址，请检查局域网连接。', 409)
    }
    const targetInvite = validatePairingInvite(candidate.invite, { expectedRole: 'target' })
    const sourceInvite = validatePairingInvite(currentSession.invite, { expectedRole: 'source' })
    const rolePlan = planPairingRoles({ sourceInvite, targetInvite })
    if (!rolePlan.ok) {
      fail(
        'pairing_not_compatible',
        rolePlan.blockers[0]?.message ?? '这台目标端当前不能与本机建立可用的角色配对。',
        409,
      )
    }
    const material = derivePairingMaterial({
      sourceInvite,
      targetInvite,
      role: 'source',
      privateKey: currentSession.privateKey,
    })
    const nonce = randomBytes(18).toString('base64url')
    const hello = sealPairingPayload({
      sessionKey: material.sessionKey,
      transcriptHash: material.transcriptHash,
      purpose: 'request',
      context: targetInvite.sessionId,
      payload: {
        type: 'pairing-request',
        nonce,
        sourceSessionId: sourceInvite.sessionId,
        targetSessionId: targetInvite.sessionId,
        sourceDeviceId: sourceInvite.deviceId,
        targetDeviceId: targetInvite.deviceId,
        sourceDisplayName: sourceInvite.displayName,
        targetDisplayName: targetInvite.displayName,
      },
    })
    const targetBaseUrl = `http://${formatUrlHost(candidate.address)}:${targetInvite.pairingPort}`
    const response = await fetchJson(`${targetBaseUrl}/api/pair/request`, {
      method: 'POST',
      timeoutMs: networkTimeoutMs,
      body: {
        schema: PAIR_REQUEST_SCHEMA,
        v: PAIRING_PROTOCOL_VERSION,
        source: sourceInvite,
        targetSessionId: targetInvite.sessionId,
        nonce,
        hello,
      },
    })
    if (!response.ok) throw remoteFailure(response, '目标端拒绝了配对请求。')
    if (!isObject(response.body) || typeof response.body.requestId !== 'string' || !isObject(response.body.proof)) {
      throw new PairingError('pairing_request_invalid', '目标端返回的配对响应无效。', { statusCode: 502 })
    }
    const ack = openPairingPayload({
      sessionKey: material.sessionKey,
      transcriptHash: material.transcriptHash,
      purpose: 'request-ack',
      context: response.body.requestId,
      envelope: response.body.proof,
    })
    if (!isObject(ack)
      || ack.type !== 'pairing-request-ack'
      || ack.requestId !== response.body.requestId
      || !['pending', 'accepted'].includes(ack.status)
      || typeof ack.pollToken !== 'string'
      || ack.sourceSessionId !== sourceInvite.sessionId
      || ack.targetSessionId !== targetInvite.sessionId
      || !Number.isFinite(ack.expiresInMs)
      || ack.expiresInMs < 0) {
      throw new PairingError('pairing_request_invalid', '目标端返回的配对确认与请求不匹配。', { statusCode: 502 })
    }
    const pending = {
      stage: ack.status === 'accepted' ? 'accepted' : 'waiting',
      sourceInvite,
      targetInvite,
      targetAddress: candidate.address,
      targetBaseUrl,
      targetLinkPort: targetInvite.linkPort,
      requestId: response.body.requestId,
      pollToken: ack.pollToken,
      expiresAt: nowMs() + ack.expiresInMs,
      sessionKey: material.sessionKey,
      transcriptHash: material.transcriptHash,
      linkKey: material.linkKey,
      linkKeyFingerprint: material.linkKeyFingerprint,
      verificationCode: material.verificationCode,
      rolePlan,
      commitAttempted: false,
      committing: false,
      targetCommitted: false,
      networkError: null,
      commitError: null,
    }
    sourcePending = pending
    startSourcePolling()
    await stopDiscoveryInternal('requested')
    clearNotice()
    return pending
  }

  async function confirmSourcePairingImpl() {
    if (settings?.role !== 'source') fail('pairing_role_mismatch', '只有源端可以完成这个配对请求。', 409)
    if (pairedConfig) fail('pairing_already_completed', '配对已经完成。', 409)
    const pending = sourcePending
    if (!pending) fail('pairing_request_missing', '没有正在等待确认的配对请求。', 409)
    if (pending.stage !== 'accepted') {
      fail('pairing_not_accepted', '目标端尚未接受这次配对请求，请等待目标端确认。', 409)
    }
    if (pending.committing) fail('pairing_busy', '正在完成配对，请稍候。', 409)
    pending.committing = true
    pending.commitAttempted = true
    pending.commitError = null
    clearNotice()
    try {
      const proof = sealPairingPayload({
        sessionKey: pending.sessionKey,
        transcriptHash: pending.transcriptHash,
        purpose: 'commit',
        context: pending.requestId,
        payload: {
          type: 'pairing-commit',
          requestId: pending.requestId,
          sourceSessionId: pending.sourceInvite.sessionId,
          targetSessionId: pending.targetInvite.sessionId,
          linkKeyFingerprint: pending.linkKeyFingerprint,
        },
      })
      const response = await fetchJson(`${pending.targetBaseUrl}/api/pair/commit`, {
        method: 'POST',
        timeoutMs: networkTimeoutMs,
        body: { requestId: pending.requestId, proof },
      })
      if (!response.ok) throw remoteFailure(response, '目标端未能完成配对。')
      if (!isObject(response.body) || !isObject(response.body.proof)) {
        throw new PairingError('pairing_message_invalid', '目标端返回的完成凭证无效。', { statusCode: 502 })
      }
      const complete = openPairingPayload({
        sessionKey: pending.sessionKey,
        transcriptHash: pending.transcriptHash,
        purpose: 'complete',
        context: pending.requestId,
        envelope: response.body.proof,
      })
      if (!isObject(complete)
        || complete.type !== 'pairing-complete'
        || complete.status !== 'committed'
        || complete.requestId !== pending.requestId
        || complete.sourceSessionId !== pending.sourceInvite.sessionId
        || complete.targetSessionId !== pending.targetInvite.sessionId
        || complete.linkKeyFingerprint !== pending.linkKeyFingerprint) {
        throw new PairingError('pairing_message_invalid', '目标端返回的完成凭证与配对请求不匹配。', { statusCode: 502 })
      }
      let config
      let snapshots = null
      let seedWritten = false
      try {
        snapshots = await snapshotPairingFiles()
        config = await writePairingSetupConfig({
          stateDir: effectiveStateDir,
          role: 'source',
          linkKey: pending.linkKey,
          relationshipId: pending.rolePlan?.relationship?.relationshipId ?? null,
          targetInvite: pending.targetInvite,
          peer: {
            role: 'target',
            displayName: pending.targetInvite.displayName,
            deviceId: pending.targetInvite.deviceId,
            address: pending.targetAddress,
            linkPort: pending.targetInvite.linkPort,
          },
          settings,
          now: new Date(nowMs()),
        })
        if (mode === 'new' && pending.rolePlan?.relationship) {
          seedWritten = await writeRelationshipSeed('source', pending.rolePlan.relationship)
        }
      } catch (error) {
        if (seedWritten) {
          await rm(path.join(effectiveStateDir, 'relationship.json'), { force: true }).catch(() => {})
        }
        await restorePairingFiles(snapshots)
        throw new PairingError('pairing_setup_write_failed', `无法保存源端配对配置：${error.message}`, {
          statusCode: 500,
          cause: error,
        })
      }
      pairedConfig = config
      sourcePending = null
      stopSourcePolling()
      await stopDiscoveryInternal('paired')
      setNotice('pairing_complete', '配对完成，正在启动源端应用…', 'success')
      schedulePairedNotification()
      return config
    } catch (error) {
      if (sourcePending === pending) {
        pending.committing = false
        pending.commitError = error instanceof Error ? error.message : String(error)
        if (error instanceof PairingError && ['pairing_request_expired', 'pairing_request_not_found'].includes(error.code)) {
          pending.networkError = error.message
        }
      }
      throw error
    }
  }

  async function handlePairCommitImpl(body) {
    if (!isObject(body) || typeof body.requestId !== 'string' || !isObject(body.proof)) {
      fail('pairing_commit_invalid', '配对完成请求格式无效。')
    }
    const request = targetRequests.get(body.requestId)
    if (!request) fail('pairing_request_not_found', '配对请求不存在或已结束。', 404)
    const at = nowMs()
    const effective = effectiveTargetStatus(request, at)
    if (request.status === 'pending') fail('pairing_not_accepted', '目标端尚未接受这次配对请求。', 409)
    if (request.status === 'rejected') fail('pairing_request_rejected', '目标端已经拒绝或取消这次配对。', 409)
    if (request.status === 'committing') fail('pairing_busy', '目标端正在保存配对结果。', 409)
    if (effective === 'expired') fail('pairing_request_expired', '配对请求已过期，请重新开始。', 409)
    if (request.status !== 'accepted' && request.status !== 'committed') {
      fail('pairing_commit_invalid', '当前配对请求不能完成。', 409)
    }
    const proofPayload = openPairingPayload({
      sessionKey: request.sessionKey,
      transcriptHash: request.transcriptHash,
      purpose: 'commit',
      context: request.requestId,
      envelope: body.proof,
    })
    if (!isObject(proofPayload)
      || proofPayload.type !== 'pairing-commit'
      || proofPayload.requestId !== request.requestId
      || proofPayload.sourceSessionId !== request.sourceInvite.sessionId
      || proofPayload.targetSessionId !== request.targetInvite.sessionId
      || proofPayload.linkKeyFingerprint !== request.linkKeyFingerprint) {
      fail('pairing_commit_invalid', '配对完成请求的加密证明无效。')
    }
    if (request.status === 'committed') {
      return { ok: true, proof: buildCompleteProof(request) }
    }
    request.status = 'committing'
    request.committing = true
    request.commitStartedAt = at
    let snapshots = null
    let seedWritten = false
    try {
      snapshots = await snapshotPairingFiles()
      const config = await writePairingSetupConfig({
        stateDir: effectiveStateDir,
        role: 'target',
        linkKey: request.linkKey,
        relationshipId: request.rolePlan?.relationship?.relationshipId ?? null,
        targetInvite: request.targetInvite,
        peer: {
          role: 'source',
          displayName: request.sourceInvite.displayName,
          deviceId: request.sourceInvite.deviceId,
          address: request.sourceAddress,
          linkPort: TARGET_LINK_PORT,
        },
        settings,
        now: new Date(nowMs()),
      })
      if (mode === 'new' && request.rolePlan?.relationship) {
        seedWritten = await writeRelationshipSeed('target', request.rolePlan.relationship)
      }
      request.status = 'committed'
      request.committing = false
      request.committedAt = nowMs()
      pairedConfig = config
      await stopDiscoveryInternal('paired')
      setNotice('pairing_complete', '配对完成，正在启动目标端应用…', 'success')
      schedulePairedNotification()
      return { ok: true, proof: buildCompleteProof(request) }
    } catch (error) {
      if (seedWritten) {
        await rm(path.join(effectiveStateDir, 'relationship.json'), { force: true }).catch(() => {})
      }
      await restorePairingFiles(snapshots)
      request.status = 'accepted'
      request.committing = false
      setNotice('pairing_save_failed', `无法保存目标端配对配置：${error.message}`, 'error')
      if (error instanceof PairingError) throw error
      throw new PairingError('pairing_setup_write_failed', `无法保存目标端配对配置：${error.message}`, {
        statusCode: 500,
        cause: error,
      })
    }
  }

  async function handlePairCancelImpl(body) {
    if (!isObject(body) || typeof body.requestId !== 'string' || !isObject(body.proof)) {
      fail('pairing_cancel_invalid', '取消配对请求格式无效。')
    }
    const request = targetRequests.get(body.requestId)
    if (!request) fail('pairing_request_not_found', '配对请求不存在或已结束。', 404)
    if (request.status === 'committed') fail('pairing_already_completed', '配对已经完成，不能取消。', 409)
    if (request.status === 'committing') fail('pairing_busy', '目标端正在保存配对结果，不能取消。', 409)
    const cancel = openPairingPayload({
      sessionKey: request.sessionKey,
      transcriptHash: request.transcriptHash,
      purpose: 'cancel',
      context: request.requestId,
      envelope: body.proof,
    })
    if (!isObject(cancel)
      || cancel.type !== 'pairing-cancel'
      || cancel.requestId !== request.requestId
      || cancel.sourceSessionId !== request.sourceInvite.sessionId
      || cancel.targetSessionId !== request.targetInvite.sessionId) {
      fail('pairing_cancel_invalid', '取消配对请求的加密证明无效。')
    }
    if (request.status === 'pending' || request.status === 'accepted') {
      request.status = 'rejected'
      request.rejectedAt = nowMs()
      request.rejectedReason = 'source-cancelled'
    }
    return { ok: true }
  }

  async function acceptTargetRequestImpl(requestId) {
    if (settings?.role !== 'target') fail('pairing_role_mismatch', '只有目标端可以接受配对请求。', 409)
    if (pairedConfig) fail('pairing_already_completed', '配对已经完成。', 409)
    if (typeof requestId !== 'string' || !requestId) fail('pairing_request_invalid', '请选择要接受的配对请求。')
    const request = targetRequests.get(requestId)
    if (!request) fail('pairing_request_not_found', '配对请求不存在或已结束。', 404)
    const at = nowMs()
    const status = effectiveTargetStatus(request, at)
    if (status === 'accepted') return
    if (status !== 'pending') fail('pairing_request_not_pending', '这个配对请求已经过期或被处理。', 409)
    const otherAccepted = [...targetRequests.values()].find(item =>
      item !== request && targetRequestIsActive(item, at) && effectiveTargetStatus(item, at) === 'accepted')
    if (otherAccepted) fail('pairing_busy', '已有另一个配对请求正在等待源端最终确认。', 409)
    request.status = 'accepted'
    request.acceptedAt = at
    request.expiresAt = at + confirmTtlMs
    for (const item of targetRequests.values()) {
      if (item !== request && targetRequestIsActive(item, at) && effectiveTargetStatus(item, at) === 'pending') {
        item.status = 'rejected'
        item.rejectedAt = at
        item.rejectedReason = 'superseded'
      }
    }
    clearNotice()
    await stopDiscoveryInternal('accepted')
  }

  async function rejectTargetRequestImpl(requestId) {
    if (settings?.role !== 'target') fail('pairing_role_mismatch', '只有目标端可以拒绝配对请求。', 409)
    if (typeof requestId !== 'string' || !requestId) fail('pairing_request_invalid', '请指定要拒绝的配对请求。')
    const request = targetRequests.get(requestId)
    if (!request) fail('pairing_request_not_found', '配对请求不存在或已结束。', 404)
    if (request.status === 'committed') fail('pairing_already_completed', '配对已经完成。', 409)
    if (request.status === 'committing') fail('pairing_busy', '目标端正在保存配对结果。', 409)
    const status = effectiveTargetStatus(request, nowMs())
    if (request.status === 'rejected') return
    if (status !== 'pending' && status !== 'accepted') {
      fail('pairing_request_not_pending', '这个配对请求已经过期或被处理。', 409)
    }
    request.status = 'rejected'
    request.rejectedAt = nowMs()
    request.rejectedReason = 'target-rejected'
    setNotice('pairing_request_rejected', '已拒绝该配对请求。需要再次接收请求时请重新开始广播。', 'info')
  }

  async function cancelSourcePairingImpl() {
    if (settings?.role !== 'source') fail('pairing_role_mismatch', '只有源端可以取消这个配对请求。', 409)
    const pending = sourcePending
    if (!pending) fail('pairing_request_missing', '当前没有正在等待的配对请求。', 409)
    if (pending.committing) fail('pairing_busy', '正在完成配对，请稍候。', 409)
    if (pending.commitAttempted) {
      fail('pairing_commit_started', '已经开始完成配对，请重试“确认配对”或重启应用查看结果。', 409)
    }
    try {
      const proof = sealPairingPayload({
        sessionKey: pending.sessionKey,
        transcriptHash: pending.transcriptHash,
        purpose: 'cancel',
        context: pending.requestId,
        payload: {
          type: 'pairing-cancel',
          requestId: pending.requestId,
          sourceSessionId: pending.sourceInvite.sessionId,
          targetSessionId: pending.targetInvite.sessionId,
        },
      })
      await fetchJson(`${pending.targetBaseUrl}/api/pair/cancel`, {
        method: 'POST',
        timeoutMs: Math.min(networkTimeoutMs, 2500),
        body: { requestId: pending.requestId, proof },
      }).catch(() => {})
    } finally {
      if (sourcePending === pending) clearSourcePending({ code: 'pairing_cancelled', message: '已取消本次配对请求；可以重新开始广播。', tone: 'info' })
      await stopDiscoveryInternal('cancelled')
    }
  }

  function schedulePairedNotification() {
    if (pairedNotified || pairedNotificationScheduled) return
    pairedNotificationScheduled = true
    setImmediate(async () => {
      pairedNotificationScheduled = false
      if (pairedNotified || !pairedConfig) return
      if (typeof onPairedHandler !== 'function') return
      pairedNotified = true
      try {
        await onPairedHandler(pairedConfig, service)
      } catch (error) {
        launchError = error instanceof Error ? error.message : String(error)
      }
    })
  }

  function setOnPaired(handler) {
    onPairedHandler = typeof handler === 'function' ? handler : null
  }

  function getState() {
    const at = nowMs()
    pruneCandidates(at)
    const sourceView = sourcePending && settings?.role === 'source'
      ? {
          stage: sourcePending.stage,
          target: {
            displayName: sourcePending.targetInvite.displayName,
            deviceId: sourcePending.targetInvite.deviceId,
            address: sourcePending.targetAddress,
            linkPort: sourcePending.targetLinkPort,
            terminalKind: sourcePending.targetInvite.terminalKind,
            roleState: sourcePending.targetInvite.roleState,
          },
          verificationCode: sourcePending.verificationCode,
          expiresInMs: Math.max(0, sourcePending.expiresAt - at),
          committing: sourcePending.committing === true,
          commitAttempted: sourcePending.commitAttempted === true,
          targetCommitted: sourcePending.targetCommitted === true,
          error: sourcePending.commitError ?? sourcePending.networkError ?? null,
        }
      : null
    const requests = settings?.role === 'target' && !pairedConfig
      ? [...targetRequests.values()]
          .filter(request => targetRequestIsActive(request, at))
          .map(request => targetRequestView(request, at))
          .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      : []
    const accepted = requests.find(request => request.status === 'accepted') ?? null
    return {
      app: APP_INFO,
      role: settings?.role ?? null,
      displayName: settings?.displayName ?? initialLocal?.displayName ?? currentDefaults.displayName,
      defaults: currentDefaults,
      local: settings
        ? {
            role: settings.role,
            displayName: settings.displayName,
            dshHome: settings.dshHome,
            profile: settings.profile,
            dshExecutable: settings.dshExecutable,
          }
        : initialLocal,
      terminal: {
        kind: 'new',
        mode,
        fixedRole,
        roleState: null,
        existingSetup: Boolean(existingSetup),
        existingPeer: existingSetup?.peer
          ? {
              role: existingSetup.peer.role,
              displayName: existingSetup.peer.displayName,
              address: existingSetup.peer.address ?? null,
            }
          : null,
        warnings: [],
      },
      discovery: {
        active: networkActive,
        startedAt: isoOrNull(broadcastStartAt),
        expiresAt: isoOrNull(broadcastExpiresAt),
        broadcastTtlMs,
        remainingMs: networkActive ? Math.max(0, (broadcastExpiresAt ?? at) - at) : 0,
      },
      localPaths: (() => {
        try {
          return describeStandbyPaths(resolveStandbyPaths({ stateDir: effectiveStateDir, side: 'node' }))
        } catch {
          return null
        }
      })(),
      localPathsConfigured: existsSync(localPathsMarker),
      candidates: candidateViews(at),
      pairing: sourceView,
      incomingRequests: requests,
      acceptedRequestId: accepted?.requestId ?? null,
      paired: Boolean(pairedConfig),
      setup: summarizePairedConfig(pairedConfig),
      notice,
      redirectTo,
      launchError,
      limits: {
        broadcastTtlMs,
        confirmTtlMs,
        maxBroadcastTtlMs: PAIRING_MAX_BROADCAST_MS,
      },
    }
  }

  async function listen() {
    if (localServer?.listening) return `http://${localHost}:${localServer.address().port}/`
    localServer = http.createServer(handleLocalRequest)
    localServer.on('error', () => {})
    let address
    try {
      address = await listenServer(localServer, localPort, localHost)
    } catch (error) {
      await closeServer(localServer)
      localServer = null
      throw error
    }
    return `http://${localHost}:${address.port}/`
  }

  function localErrorStatus(error) {
    if (error instanceof PairingError) return error.statusCode ?? 400
    if (error instanceof SetupConfigError) return 400
    return 500
  }

  async function handleLocalRequest(request, response) {
    applyCommonHeaders(response)
    try {
      if (!isLoopbackAddress(request.socket.remoteAddress)) {
        sendText(response, 403, '首次配对界面只接受本机回环地址访问。\n')
        return
      }
      const hostname = normalizeHostname(request.headers.host ?? '')
      if (!hostname || !allowed.has(hostname)) {
        sendText(response, 403, '首次配对界面只接受本机回环地址访问。\n')
        return
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const method = request.method ?? 'GET'
      if (url.pathname === '/api/health') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        sendJson(response, 200, { status: 'ok', mode: 'onboarding', app: APP_INFO })
        return
      }
      if (url.pathname.startsWith('/api/onboarding/')) {
        if (url.pathname === '/api/onboarding/state') {
          if (method !== 'GET') {
            response.setHeader('Allow', 'GET')
            sendText(response, 405, '该接口不支持此请求方法。\n')
            return
          }
          sendJson(response, 200, { ok: true, state: getState() })
          return
        }
        const routes = new Map([
          ['/api/onboarding/start', service.startDiscovery],
          ['/api/onboarding/stop', service.stopDiscovery],
          ['/api/onboarding/reset', service.resetDiscovery],
          ['/api/onboarding/paths', body => service.saveLocalPaths(body?.paths ?? body)],
          ['/api/onboarding/request', body => service.requestPairing(body.targetSessionId)],
          ['/api/onboarding/confirm', () => service.confirmSourcePairing()],
          ['/api/onboarding/cancel', () => service.cancelSourcePairing()],
          ['/api/onboarding/accept', body => service.acceptTargetRequest(body.requestId)],
          ['/api/onboarding/reject', body => service.rejectTargetRequest(body.requestId)],
        ])
        const handler = routes.get(url.pathname)
        if (!handler) {
          sendJson(response, 404, { error: 'not_found', message: '未找到该配对接口。' })
          return
        }
        if (method !== 'POST') {
          response.setHeader('Allow', 'POST')
          sendText(response, 405, '该接口不支持此请求方法。\n')
          return
        }
        if (!contentLooksJson(request)) {
          sendJson(response, 415, { error: 'json_required', message: '配对操作请求必须使用 JSON。' })
          return
        }
        const raw = await readRequestBody(request, 32 * 1024)
        let body
        try {
          body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
        } catch {
          sendJson(response, 400, { error: 'invalid_json', message: '请求不是有效 JSON。' })
          return
        }
        if (!isObject(body)) {
          sendJson(response, 400, { error: 'invalid_json', message: '请求必须是 JSON 对象。' })
          return
        }
        await handler(body)
        sendJson(response, 200, { ok: true, state: getState() })
        return
      }
      if (url.pathname.startsWith('/api/')) {
        sendJson(response, 404, { error: 'not_found' })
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
      sendText(response, 404, '未找到页面。\n')
    } catch (error) {
      const statusCode = localErrorStatus(error)
      if (statusCode >= 500) console.error('[dsh-warm-standby] onboarding request failed:', error?.message ?? error)
      if (!response.headersSent) {
        if (request.url?.startsWith('/api/')) {
          sendJson(response, statusCode, {
            error: error?.code ?? 'internal_error',
            message: error?.message ?? '首次配对服务内部错误。',
          })
        } else {
          sendText(response, statusCode, '首次配对服务内部错误。\n')
        }
      } else {
        response.destroy()
      }
    }
  }

  async function handleNetworkPairRequest(request, response) {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Cache-Control', 'no-store')
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const method = request.method ?? 'GET'
      if (url.pathname === '/api/pair/status') {
        if (method !== 'GET') {
          response.setHeader('Allow', 'GET')
          sendJson(response, 405, { error: 'method_not_allowed', message: '该接口不支持此请求方法。' })
          return
        }
        const result = getPairStatus(url.searchParams.get('requestId'), url.searchParams.get('token'))
        sendJson(response, 200, result)
        return
      }
      const isRequest = url.pathname === '/api/pair/request'
      const isCommit = url.pathname === '/api/pair/commit'
      const isCancel = url.pathname === '/api/pair/cancel'
      if (!isRequest && !isCommit && !isCancel) {
        sendJson(response, 404, { error: 'not_found', message: '未找到配对接口。' })
        return
      }
      if (method !== 'POST') {
        response.setHeader('Allow', 'POST')
        sendJson(response, 405, { error: 'method_not_allowed', message: '该接口不支持此请求方法。' })
        return
      }
      if (!contentLooksJson(request)) {
        sendJson(response, 415, { error: 'json_required', message: '配对请求必须使用 JSON。' })
        return
      }
      const raw = await readRequestBody(request, 64 * 1024)
      let body
      try {
        body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
      } catch {
        sendJson(response, 400, { error: 'invalid_json', message: '配对请求不是有效 JSON。' })
        return
      }
      if (isRequest) {
        const result = await service.handlePairRequest(body, request.socket.remoteAddress)
        sendJson(response, 200, result)
      } else if (isCommit) {
        const result = await service.handlePairCommit(body)
        sendJson(response, 200, result)
      } else {
        const result = await service.handlePairCancel(body)
        sendJson(response, 200, result)
      }
    } catch (error) {
      const statusCode = localErrorStatus(error)
      if (statusCode >= 500) console.error('[dsh-warm-standby] pairing network request failed:', error?.message ?? error)
      if (!response.headersSent) {
        sendJson(response, statusCode, {
          error: error?.code ?? 'internal_error',
          message: error?.message ?? '配对服务内部错误。',
        })
      } else {
        response.destroy()
      }
    }
  }

  const service = {
    stateDir: effectiveStateDir,
    localUrl: null,
    localServer: null,
    listen,
    stop: async () => {
      if (stopped) return
      stopped = true
      await stopDiscoveryInternal('shutdown')
      clearSourcePending()
      stopSourcePolling()
      settings = null
      currentSession = null
      const pairServer = targetPairServer
      targetPairServer = null
      targetPairServerPort = null
      await closeServer(pairServer)
      const server = localServer
      localServer = null
      await closeServer(server)
    },
    getState,
    setOnPaired,
    setRedirectTo: url => {
      redirectTo = typeof url === 'string' && url ? url : null
    },
    setLaunchError: message => {
      launchError = typeof message === 'string' && message ? message : null
    },
    startDiscovery: settingsInput => enqueue(() => startDiscoveryImpl(settingsInput)),
    saveLocalPaths: pathsInput => enqueue(() => saveLocalPathsImpl(pathsInput)),
    stopDiscovery: () => enqueue(() => stopDiscoveryImpl()),
    resetDiscovery: () => enqueue(() => resetDiscoveryImpl()),
    requestPairing: targetSessionId => enqueue(() => requestPairingImpl(targetSessionId)),
    confirmSourcePairing: () => enqueue(() => confirmSourcePairingImpl()),
    cancelSourcePairing: () => enqueue(() => cancelSourcePairingImpl()),
    acceptTargetRequest: requestId => enqueue(() => acceptTargetRequestImpl(requestId)),
    rejectTargetRequest: requestId => enqueue(() => rejectTargetRequestImpl(requestId)),
    handlePairRequest: (body, remoteAddress) => enqueue(() => handlePairRequestImpl(body, remoteAddress)),
    handlePairCommit: body => enqueue(() => handlePairCommitImpl(body)),
    handlePairCancel: body => enqueue(() => handlePairCancelImpl(body)),
    getPairStatus,
  }

  // Expose the local server as soon as it is created by listen().
  const originalListen = service.listen
  service.listen = async () => {
    const url = await originalListen()
    service.localServer = localServer
    service.localUrl = url
    return url
  }

  return service
}

export { DEFAULT_ALLOWED_HOSTS }
