import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { APP_INFO } from './app-info.js'

export const PAIRING_PROTOCOL_VERSION = 1
export const PAIRING_INVITE_SCHEMA = 'dsh-warm-standby/pairing-invite@1'
export const PAIRING_ENVELOPE_VERSION = 1
export const PAIRING_AAD_PREFIX = 'dsh-warm-standby/pairing@1'
export const PAIRING_BROADCAST_PORT = 43172
export const PAIRING_TCP_PORT = 43173
export const PAIRING_DEFAULT_BROADCAST_MS = 300_000
export const PAIRING_MAX_BROADCAST_MS = 300_000
export const PAIRING_DEFAULT_CONFIRM_MS = 120_000
export const PAIRING_HEARTBEAT_MS = 1000
export const PAIRING_CANDIDATE_TTL_MS = 4500
export const PAIRING_MAX_TTL_MS = 300_000
export const PAIRING_MAX_DISPLAY_NAME_LENGTH = 64
export const PAIRING_MAX_DEVICE_ID_LENGTH = 80
export const PAIRING_MAX_APP_VERSION_LENGTH = 40

const ROLES = new Set(['source', 'target'])
const TERMINAL_KINDS = new Set(['new', 'historical'])
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export class PairingError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'PairingError'
    this.code = code
    this.statusCode = options.statusCode ?? 400
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(code, message, statusCode = 400, options = {}) {
  throw new PairingError(code, message, { ...options, statusCode })
}

export function normalizePairingDisplayName(value) {
  if (typeof value !== 'string') {
    fail('pairing_display_name_invalid', '设备显示名称必须是文本。')
  }
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) fail('pairing_display_name_invalid', '设备显示名称不能为空。')
  if (normalized.length > PAIRING_MAX_DISPLAY_NAME_LENGTH) {
    fail('pairing_display_name_invalid', `设备显示名称不能超过 ${PAIRING_MAX_DISPLAY_NAME_LENGTH} 个字符。`)
  }
  return normalized
}

function validateDeviceId(value) {
  if (typeof value !== 'string' || !value || value.length > PAIRING_MAX_DEVICE_ID_LENGTH || /[\u0000-\u001f\u007f\s]/.test(value)) {
    fail('pairing_device_id_invalid', '配对设备标识无效。')
  }
  return value
}

function validateSessionId(value) {
  if (typeof value !== 'string' || !value || value.length > 80 || /[\u0000-\u001f\u007f\s]/.test(value)) {
    fail('pairing_session_invalid', '配对会话标识无效。')
  }
  return value
}

function validatePort(value, { nullable = false, label = '端口' } = {}) {
  if (value === null || value === undefined) {
    if (nullable) return null
    fail('pairing_port_invalid', `${label}缺失。`)
  }
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    fail('pairing_port_invalid', `${label}无效。`)
  }
  return value
}

function validateTtl(value, { max = PAIRING_MAX_TTL_MS } = {}) {
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    fail('pairing_ttl_invalid', `配对有效期必须为 1–${max} 毫秒。`)
  }
  return value
}

function decodePairingPublicKey(value) {
  if (typeof value !== 'string' || !value || value.length > 256) {
    fail('pairing_public_key_invalid', '配对公钥无效。')
  }
  try {
    const key = createPublicKey({
      key: Buffer.from(value, 'base64url'),
      format: 'der',
      type: 'spki',
    })
    if (key.asymmetricKeyType !== 'x25519') throw new Error('unsupported key type')
    return key
  } catch (error) {
    fail('pairing_public_key_invalid', '配对公钥无效。', 400, { cause: error })
  }
}

function validateRole(value, expectedRole = null) {
  if (!ROLES.has(value)) fail('pairing_role_invalid', '配对角色无效。')
  if (expectedRole && value !== expectedRole) fail('pairing_role_mismatch', '配对角色不匹配。')
  return value
}

function validateHistoricalRoleState(value, role) {
  if (!isObject(value)) fail('pairing_role_state_invalid', '历史终端缺少有效的角色状态摘要。')
  if (!Number.isInteger(value.generation) || value.generation < 1) {
    fail('pairing_role_state_invalid', '历史终端的角色代次无效。')
  }
  if (!['source', 'target'].includes(value.owner)) {
    fail('pairing_role_state_invalid', '历史终端的活动写者无效。')
  }
  const valid = role === 'source'
    ? (value.state === 'active' && value.owner === 'source')
      || (value.state === 'fenced' && (value.owner === 'source' || value.owner === 'target'))
    : (value.state === 'standby' && value.owner === 'source')
      || (value.state === 'activating' && value.owner === 'source')
      || (value.state === 'active' && value.owner === 'target')
  if (!valid) fail('pairing_role_state_invalid', '历史终端的角色状态无效。')
  return {
    state: value.state,
    owner: value.owner,
    generation: value.generation,
  }
}

/**
 * Return a normalized copy of an invite and validate every field. Invites are
 * deliberately public data: they never contain the long-term link key.
 */
export function validatePairingInvite(value, { expectedRole = null } = {}) {
  if (!isObject(value)) fail('pairing_invite_invalid', '配对邀请无效。')
  if (value.schema !== PAIRING_INVITE_SCHEMA || value.v !== PAIRING_PROTOCOL_VERSION) {
    fail('pairing_invite_version', '配对邀请版本不受支持。')
  }
  const role = validateRole(value.role, expectedRole)
  let pairingPort = null
  let linkPort = null
  if (role === 'target') {
    pairingPort = validatePort(value.pairingPort, { label: '配对端口' })
    linkPort = validatePort(value.linkPort, { label: '链路端口' })
  } else if ((value.pairingPort !== null && value.pairingPort !== undefined)
    || (value.linkPort !== null && value.linkPort !== undefined)) {
    fail('pairing_port_invalid', '源端配对邀请不应包含目标端服务端口。')
  }
  validateTtl(value.ttlMs)
  decodePairingPublicKey(value.publicKey)
  let appVersion = null
  if (value.appVersion !== undefined && value.appVersion !== null) {
    if (typeof value.appVersion !== 'string' || value.appVersion.length > PAIRING_MAX_APP_VERSION_LENGTH) {
      fail('pairing_app_version_invalid', '配对应用版本无效。')
    }
    appVersion = value.appVersion
  }
  const terminalKind = value.terminalKind ?? 'new'
  if (!TERMINAL_KINDS.has(terminalKind)) {
    fail('pairing_terminal_kind_invalid', '终端类型无效。')
  }
  let roleState = null
  if (terminalKind === 'historical') {
    roleState = validateHistoricalRoleState(value.roleState, role)
  } else if (value.roleState !== null && value.roleState !== undefined) {
    fail('pairing_role_state_invalid', '全新终端不能携带历史角色状态。')
  }
  return {
    schema: PAIRING_INVITE_SCHEMA,
    v: PAIRING_PROTOCOL_VERSION,
    sessionId: validateSessionId(value.sessionId),
    deviceId: validateDeviceId(value.deviceId),
    displayName: normalizePairingDisplayName(value.displayName),
    role,
    terminalKind,
    roleState,
    publicKey: value.publicKey,
    pairingPort,
    linkPort,
    ttlMs: value.ttlMs,
    ...(appVersion === null ? {} : { appVersion }),
  }
}

export function createPairingSession({
  role,
  displayName,
  deviceId = randomUUID(),
  pairingPort = null,
  linkPort = null,
  ttlMs = PAIRING_DEFAULT_BROADCAST_MS,
  now = Date.now(),
  appVersion = APP_INFO.version,
  terminalKind = 'new',
  roleState = null,
} = {}) {
  validateRole(role)
  validatePort(pairingPort, { nullable: role !== 'target', label: '配对端口' })
  validatePort(linkPort, { nullable: role !== 'target', label: '链路端口' })
  validateTtl(ttlMs)
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const publicKeyString = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
  const invite = validatePairingInvite({
    schema: PAIRING_INVITE_SCHEMA,
    v: PAIRING_PROTOCOL_VERSION,
    sessionId: randomUUID(),
    deviceId: validateDeviceId(deviceId),
    displayName: normalizePairingDisplayName(displayName),
    role,
    terminalKind,
    roleState,
    publicKey: publicKeyString,
    pairingPort: role === 'target' ? pairingPort : null,
    linkPort: role === 'target' ? linkPort : null,
    ttlMs,
    appVersion,
  }, { expectedRole: role })
  return {
    invite,
    privateKey,
    publicKey: publicKeyString,
    createdAt: now,
    expiresAt: now + ttlMs,
  }
}

/**
 * A stable transcript binds both views of the session. Both endpoints serialize
 * exactly the same fields in the same order; changing any displayed identity,
 * public key or target port changes the derived keys and verification code.
 */
export function canonicalPairingTranscript(sourceInvite, targetInvite) {
  const source = validatePairingInvite(sourceInvite, { expectedRole: 'source' })
  const target = validatePairingInvite(targetInvite, { expectedRole: 'target' })
  return JSON.stringify({
    v: PAIRING_PROTOCOL_VERSION,
    sourceTerminalKind: source.terminalKind,
    sourceRoleState: source.roleState,
    sourceSessionId: source.sessionId,
    sourceDeviceId: source.deviceId,
    sourceDisplayName: source.displayName,
    sourcePublicKey: source.publicKey,
    targetTerminalKind: target.terminalKind,
    targetRoleState: target.roleState,
    targetSessionId: target.sessionId,
    targetDeviceId: target.deviceId,
    targetDisplayName: target.displayName,
    targetPublicKey: target.publicKey,
    targetPairingPort: target.pairingPort,
    targetLinkPort: target.linkPort,
  })
}

export function encodePairingBase32(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('buffer must be a Buffer')
  let value = 0
  let bits = 0
  let output = ''
  for (const byte of buffer) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return output
}

function formatVerificationCode(bytes) {
  const encoded = encodePairingBase32(bytes)
  return `${encoded.slice(0, 4)}-${encoded.slice(4, 8)}`
}

function hkdf32(sharedSecret, salt, info) {
  return Buffer.from(hkdfSync('sha256', sharedSecret, salt, info, 32))
}

export function derivePairingMaterial({ sourceInvite, targetInvite, role, privateKey } = {}) {
  if (!ROLES.has(role)) fail('pairing_role_invalid', '配对角色无效。')
  if (!privateKey || privateKey.asymmetricKeyType !== 'x25519') {
    fail('pairing_private_key_invalid', '配对临时私钥无效。')
  }
  const source = validatePairingInvite(sourceInvite, { expectedRole: 'source' })
  const target = validatePairingInvite(targetInvite, { expectedRole: 'target' })
  const peerKey = decodePairingPublicKey(role === 'source' ? target.publicKey : source.publicKey)
  let sharedSecret
  try {
    sharedSecret = diffieHellman({ privateKey, publicKey: peerKey })
  } catch (error) {
    fail('pairing_key_exchange_failed', '无法完成临时密钥交换。', 400, { cause: error })
  }
  const transcriptHash = createHash('sha256')
    .update(canonicalPairingTranscript(source, target), 'utf8')
    .digest()
  const sessionKey = hkdf32(sharedSecret, transcriptHash, 'dsh-warm-standby/pairing/session-key@1')
  const linkKey = hkdf32(sharedSecret, transcriptHash, 'dsh-warm-standby/pairing/link-key@1')
  const verificationBytes = Buffer.from(hkdfSync(
    'sha256',
    sharedSecret,
    transcriptHash,
    'dsh-warm-standby/pairing/short-auth@1',
    5,
  ))
  return {
    transcriptHash,
    sessionKey,
    linkKey,
    linkKeyFingerprint: createHash('sha256').update(linkKey).digest('hex').slice(0, 16),
    verificationCode: formatVerificationCode(verificationBytes),
  }
}

function pairingAad(purpose, transcriptHash, context) {
  return Buffer.from(
    `${PAIRING_AAD_PREFIX}|${purpose}|${transcriptHash.toString('hex')}|${context}`,
    'utf8',
  )
}

function validateEnvelopeContext({ sessionKey, transcriptHash, purpose, context = '' }) {
  if (!Buffer.isBuffer(sessionKey) || sessionKey.length !== 32) {
    fail('pairing_session_key_invalid', '配对会话密钥无效。')
  }
  if (!Buffer.isBuffer(transcriptHash) || transcriptHash.length !== 32) {
    fail('pairing_transcript_invalid', '配对会话摘要无效。')
  }
  if (typeof purpose !== 'string' || !purpose || purpose.length > 64 || /[^a-z0-9-]/.test(purpose)) {
    fail('pairing_purpose_invalid', '配对加密用途无效。')
  }
  if (typeof context !== 'string' || context.length > 160) {
    fail('pairing_context_invalid', '配对加密上下文无效。')
  }
}

export function sealPairingPayload({ sessionKey, transcriptHash, purpose, context = '', payload } = {}) {
  validateEnvelopeContext({ sessionKey, transcriptHash, purpose, context })
  const plaintext = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(JSON.stringify(payload ?? null), 'utf8')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', sessionKey, iv)
  cipher.setAAD(pairingAad(purpose, transcriptHash, context))
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return {
    v: PAIRING_ENVELOPE_VERSION,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    body: body.toString('base64url'),
  }
}

export function openPairingPayload({ sessionKey, transcriptHash, purpose, context = '', envelope } = {}) {
  validateEnvelopeContext({ sessionKey, transcriptHash, purpose, context })
  if (!isObject(envelope) || envelope.v !== PAIRING_ENVELOPE_VERSION) {
    fail('pairing_message_invalid', '配对加密消息版本无效。')
  }
  if (typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.body !== 'string') {
    fail('pairing_message_invalid', '配对加密消息结构无效。')
  }
  try {
    const iv = Buffer.from(envelope.iv, 'base64url')
    const tag = Buffer.from(envelope.tag, 'base64url')
    const body = Buffer.from(envelope.body, 'base64url')
    if (iv.length !== 12 || tag.length !== 16 || body.length === 0) {
      throw new Error('invalid envelope field lengths')
    }
    const decipher = createDecipheriv('aes-256-gcm', sessionKey, iv)
    decipher.setAAD(pairingAad(purpose, transcriptHash, context))
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(body), decipher.final()])
    return JSON.parse(plaintext.toString('utf8'))
  } catch (error) {
    fail('pairing_message_invalid', '配对加密消息校验失败。', 400, { cause: error })
  }
}
