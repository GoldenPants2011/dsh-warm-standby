import { createLinkClientFromFile } from './link-client.js'
import {
  evaluateRolePair,
  findPriorRoleStateArtifacts,
  roleStateSummary,
} from './role-state.js'

export const ROLE_STARTUP_CHECK_SCHEMA = 'dsh-warm-standby/role-startup-check@1'
const DEFAULT_STARTUP_PING_TIMEOUT_MS = 5000

function errorSummary(error, fallbackCode) {
  return {
    code: error?.code ?? fallbackCode,
    message: error?.message ?? String(error),
  }
}

function isInitialTargetBaseline(role) {
  return Boolean(role)
    && role.state === 'standby'
    && role.owner === 'source'
    && role.generation === 1
    && !role.activationId
}

async function defaultCreateClient(config) {
  return createLinkClientFromFile({
    baseUrl: config.peerUrl,
    keyFile: config.keyFile,
    timeoutMs: DEFAULT_STARTUP_PING_TIMEOUT_MS,
  })
}

/**
 * Read-only startup reconciliation for the source application.
 *
 * The persistent local role remains authoritative. A peer baseline is used
 * only to verify it. When the local role file is missing, the store's own
 * artifact guard runs first; this function additionally refuses to create a
 * default active source when the peer already reports a non-initial ownership
 * generation, or when the configured peer cannot be reached. No role is
 * changed on the peer, and no automatic election is performed.
 */
export async function checkSourceRoleStartup({
  roleStore,
  peerConfig = () => ({ configured: false }),
  createClient = defaultCreateClient,
  now = new Date(),
} = {}) {
  if (!roleStore) throw new Error('roleStore is required')
  const checkedAt = now.toISOString()
  const base = {
    schema: ROLE_STARTUP_CHECK_SCHEMA,
    checkedAt,
    configured: false,
    online: false,
    ok: null,
    blocked: false,
    code: null,
    message: null,
    missingState: false,
    initialized: false,
    artifacts: [],
    local: null,
    target: null,
    check: null,
    error: null,
  }
  const blocked = (fields) => ({ ...base, blocked: true, ok: false, ...fields })

  let local = null
  let missingState = false
  try {
    local = await roleStore.read()
  } catch (error) {
    if (error?.code !== 'role_state_missing') {
      return blocked({
        code: error?.code ?? 'role_state_read_failed',
        message: error?.message ?? String(error),
        error: errorSummary(error, 'role_state_read_failed'),
      })
    }
    missingState = true
  }

  if (missingState) {
    const artifacts = await findPriorRoleStateArtifacts(roleStore.stateDir)
    if (artifacts.length > 0) {
      return blocked({
        missingState: true,
        artifacts,
        code: 'role_state_missing_with_existing_state',
        message: `角色状态文件缺失，但状态目录中存在历史状态（${artifacts.slice(0, 5).join('、')}${artifacts.length > 5 ? ' 等' : ''}）；拒绝自动重建初始角色。`,
      })
    }
  }

  let config
  try {
    config = peerConfig() ?? { configured: false }
  } catch (error) {
    config = { configured: false, reason: error?.message ?? String(error) }
  }
  base.configured = config.configured === true
  let client = null
  if (base.configured) {
    try {
      client = await createClient(config)
    } catch (error) {
      if (missingState) {
        return blocked({
          configured: true,
          missingState: true,
          code: 'role_state_missing_peer_unavailable',
          message: '角色状态文件缺失，且无法建立对端连接取得角色基线；已拒绝自动初始化。请先恢复本机角色状态或确认对端初始基线。',
          error: errorSummary(error, 'startup_peer_unavailable'),
        })
      }
      return {
        ...base,
        ...(local ? { local: roleStateSummary(local) } : {}),
        error: errorSummary(error, 'startup_peer_unavailable'),
      }
    }
  }

  let targetFromBootstrap = null
  if (missingState && base.configured) {
    let ping
    try {
      ping = await client.ping()
    } catch (error) {
      return blocked({
        configured: true,
        missingState: true,
        code: 'role_state_missing_peer_unavailable',
        message: '角色状态文件缺失，且对端未返回角色基线；已拒绝自动初始化。请先恢复本机角色状态或确认对端初始基线。',
        error: errorSummary(error, 'startup_peer_unavailable'),
      })
    }
    targetFromBootstrap = ping?.roleState ?? null
    if (!isInitialTargetBaseline(targetFromBootstrap)) {
      return blocked({
        configured: true,
        online: true,
        missingState: true,
        target: targetFromBootstrap,
        code: 'role_state_missing_peer_baseline_not_initial',
        message: `本机角色状态文件缺失，而对端已有非初始所有权基线（${targetFromBootstrap?.state ?? '未知'}/${targetFromBootstrap?.owner ?? '未知'}/代次 ${targetFromBootstrap?.generation ?? '未知'}）；已拒绝把本机自动初始化为活动源端。`,
      })
    }
  }

  if (missingState) {
    try {
      local = await roleStore.ensure()
      base.initialized = true
    } catch (error) {
      return blocked({
        configured: base.configured,
        missingState: true,
        code: error?.code ?? 'role_state_initialize_failed',
        message: error?.message ?? String(error),
        error: errorSummary(error, 'role_state_initialize_failed'),
      })
    }
  }
  const localSummary = roleStateSummary(local)
  const result = { ...base, missingState, local: localSummary }
  if (!base.configured) return result

  if (targetFromBootstrap) {
    const check = evaluateRolePair(localSummary, targetFromBootstrap)
    return {
      ...result,
      online: true,
      ok: check.ok,
      check,
      target: targetFromBootstrap,
    }
  }

  try {
    const ping = await client.ping({ sourceRole: localSummary })
    const target = ping?.roleState ?? null
    const check = ping?.roleCheck ?? evaluateRolePair(localSummary, target)
    return {
      ...result,
      online: true,
      ok: check.ok === true,
      check,
      target,
    }
  } catch (error) {
    return {
      ...result,
      online: false,
      ok: null,
      error: errorSummary(error, 'startup_peer_unavailable'),
    }
  }
}
