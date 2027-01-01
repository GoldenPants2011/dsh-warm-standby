import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_INFO } from './app-info.js'
import { PAIRING_PROTOCOL_VERSION } from './pairing-protocol.js'
import { NODE_IDS } from './relationship.js'

export const SETUP_SCHEMA = 'dsh-warm-standby/setup@2'
export const SETUP_VERSION = 2
export const SETUP_FILE = 'setup.json'
export const PAIRING_LINK_KEY_FILE = 'pairing-link-key.txt'
export const SOURCE_UI_PORT = 43160
export const TARGET_UI_PORT = SOURCE_UI_PORT
export const SOURCE_UI_HOST = '127.0.0.1'
export const TARGET_UI_HOST = SOURCE_UI_HOST
export const TARGET_LINK_PORT = 43170
export const DEFAULT_TARGET_LISTEN_HOST = '0.0.0.0'
export const DEFAULT_NODE_LISTEN_HOST = DEFAULT_TARGET_LISTEN_HOST

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

export class SetupConfigError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'SetupConfigError'
    this.code = code
  }
}

function fail(code, message, options) {
  throw new SetupConfigError(code, message, options)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionalAbsolutePath(value, label) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string' || value.includes('\u0000') || !path.isAbsolute(value)) {
    fail('setup_path_invalid', `${label}必须是绝对路径。`)
  }
  return path.resolve(value)
}

function validatePort(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    fail('setup_port_invalid', `${label}无效。`)
  }
  return value
}

function validatePeerUrl(value, label = '对端') {
  if (typeof value !== 'string' || !value) {
    fail('setup_peer_url_missing', `${label}地址缺失。`)
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    fail('setup_peer_url_invalid', `${label}地址不是有效 URL。`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    fail('setup_peer_url_invalid', `${label}地址必须是 HTTP(S) URL，且不能包含用户名或密码。`)
  }
  return value.replace(/\/+$/, '')
}

function validateDisplayName(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 64 || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('setup_display_name_invalid', '设备显示名称无效。')
  }
  return value.trim()
}

function validateDeviceId(value) {
  if (typeof value !== 'string' || !value || value.length > 80 || /[\u0000-\u001f\u007f\s]/.test(value)) {
    fail('setup_device_id_invalid', '设备标识无效。')
  }
  return value
}

function validateNodeId(value) {
  if (!NODE_IDS.includes(value)) fail('setup_config_invalid', '本机节点身份无效。')
  return value
}

function validatePeer(value) {
  if (value === null || value === undefined) return null
  if (!isObject(value)) fail('setup_peer_invalid', '对端摘要无效。')
  const nodeId = value.nodeId ?? value.role
  if (!NODE_IDS.includes(nodeId)) fail('setup_peer_invalid', '对端节点身份无效。')
  const peer = {
    nodeId,
    role: nodeId,
    displayName: validateDisplayName(value.displayName),
    deviceId: validateDeviceId(value.deviceId),
    address: typeof value.address === 'string' && value.address ? value.address : null,
    linkPort: validatePort(value.linkPort ?? TARGET_LINK_PORT, '对端链路端口'),
  }
  return peer
}

export function deriveRelationshipId(deviceId, peerDeviceId) {
  if (!deviceId || !peerDeviceId) fail('setup_relationship_unavailable', '缺少双端设备标识，无法推导配对关系标识。')
  return createHash('sha256').update([deviceId, peerDeviceId].sort().join('|')).digest('hex').slice(0, 32)
}

function convertLegacySetup(value) {
  const role = value.role
  if (!NODE_IDS.includes(role)) fail('setup_config_invalid', '启动配置的本机角色无效。')
  const peer = isObject(value.peer) ? value.peer : null
  const peerAddress = typeof peer?.address === 'string' && peer.address
    ? peer.address
    : (() => {
        try {
          return new URL(value.peerUrl).hostname
        } catch {
          return null
        }
      })()
  const linkPort = role === 'target' ? value.linkPort : TARGET_LINK_PORT
  const peerLinkPort = role === 'source'
    ? value.peer?.linkPort ?? TARGET_LINK_PORT
    : TARGET_LINK_PORT
  const peerUrl = value.peerUrl ?? (peerAddress ? `http://${peerAddress}:${peerLinkPort}` : null)
  return {
    ...value,
    schema: SETUP_SCHEMA,
    version: SETUP_VERSION,
    nodeId: role,
    role,
    relationshipId: value.relationshipId ?? deriveRelationshipId(value.deviceId, peer?.deviceId),
    linkPort,
    listenHost: value.listenHost ?? DEFAULT_NODE_LISTEN_HOST,
    // Both nodes serve the same console on the same loopback port after the
    // symmetric rewrite. Legacy target setups used 43171 for their old UI.
    uiPort: SOURCE_UI_PORT,
    uiHost: SOURCE_UI_HOST,
    peerUrl,
    peer: peer ? { ...peer, linkPort: peerLinkPort, nodeId: peer.nodeId ?? peer.role } : null,
  }
}

export function validateSetupConfig(value) {
  if (!isObject(value)) fail('setup_config_invalid', '启动配置不是受支持的对象。')
  if (value.schema === 'dsh-warm-standby/setup@1' && value.version === 1) value = convertLegacySetup(value)
  if (value.schema !== SETUP_SCHEMA || value.version !== SETUP_VERSION) {
    fail('setup_config_invalid', '启动配置不是受支持的 dsh-warm-standby 配置。')
  }
  const nodeId = validateNodeId(value.nodeId ?? value.role)
  const pairedAt = typeof value.pairedAt === 'string' ? Date.parse(value.pairedAt) : Number.NaN
  if (!Number.isFinite(pairedAt)) fail('setup_config_invalid', '启动配置缺少有效的配对时间。')
  const config = {
    schema: SETUP_SCHEMA,
    version: SETUP_VERSION,
    nodeId,
    role: nodeId,
    displayName: validateDisplayName(value.displayName),
    deviceId: validateDeviceId(value.deviceId),
    pairedAt: new Date(pairedAt).toISOString(),
    pairingProtocol: value.pairingProtocol === PAIRING_PROTOCOL_VERSION ? value.pairingProtocol : PAIRING_PROTOCOL_VERSION,
    relationshipId: typeof value.relationshipId === 'string' && value.relationshipId.trim() ? value.relationshipId.trim() : null,
    linkKeyFile: optionalAbsolutePath(value.linkKeyFile, '连接密钥文件路径'),
    uiPort: validatePort(value.uiPort, '界面端口'),
    uiHost: SOURCE_UI_HOST,
    linkPort: validatePort(value.linkPort ?? TARGET_LINK_PORT, '链路端口'),
    listenHost: typeof value.listenHost === 'string' && value.listenHost ? value.listenHost : DEFAULT_NODE_LISTEN_HOST,
    peerUrl: validatePeerUrl(value.peerUrl),
    dshHome: optionalAbsolutePath(value.dshHome, 'DSH 数据目录'),
    profile: typeof value.profile === 'string' && value.profile.trim() ? value.profile.trim() : null,
    dshExecutable: optionalAbsolutePath(value.dshExecutable, 'DSH 可执行文件'),
    peer: validatePeer(value.peer),
  }
  if (!config.linkKeyFile) fail('setup_config_invalid', '启动配置缺少连接密钥文件路径。')
  if (!config.relationshipId) fail('setup_config_invalid', '启动配置缺少配对关系标识。')
  return config
}

export function setupFilePath(stateDir) {
  return path.join(path.resolve(stateDir), SETUP_FILE)
}

export function pairingKeyFilePath(stateDir) {
  return path.join(path.resolve(stateDir), PAIRING_LINK_KEY_FILE)
}

export async function readSetupConfig(stateDir) {
  const file = setupFilePath(stateDir)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    fail('setup_config_unreadable', `无法读取启动配置：${error.message}`, { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    fail('setup_config_invalid', '启动配置不是有效 JSON。', { cause: error })
  }
  return validateSetupConfig(parsed)
}

async function atomicWrite(file, contents) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function encodeLinkKey(linkKey) {
  if (!Buffer.isBuffer(linkKey) || linkKey.length !== 32) {
    fail('setup_link_key_invalid', '配对生成的连接密钥长度无效。')
  }
  return `${linkKey.toString('base64url')}\n`
}

export async function writePairingSetupConfig({
  stateDir,
  role,
  linkKey,
  relationshipId = null,
  peer = null,
  settings = {},
  now = new Date(),
  uiPort = null,
  linkPort = null,
  listenHost = null,
} = {}) {
  const effectiveStateDir = path.resolve(stateDir ?? '')
  if (!stateDir) fail('setup_state_dir_required', '缺少状态目录。')
  if (!NODE_IDS.includes(role)) fail('setup_config_invalid', '本机节点身份无效。')
  if (typeof peer?.address !== 'string' || !peer.address) {
    fail('setup_peer_address_missing', '配对结果缺少对端地址。')
  }
  const peerLinkPort = peer.linkPort ?? TARGET_LINK_PORT
  const linkKeyFile = pairingKeyFilePath(effectiveStateDir)
  const config = validateSetupConfig({
    schema: SETUP_SCHEMA,
    version: SETUP_VERSION,
    nodeId: role,
    role,
    displayName: settings.displayName,
    deviceId: settings.deviceId,
    pairedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    relationshipId: relationshipId ?? deriveRelationshipId(settings.deviceId, peer.deviceId),
    linkKeyFile,
    peerUrl: `http://${peer.address}:${peerLinkPort}`,
    uiPort: uiPort ?? SOURCE_UI_PORT,
    linkPort: linkPort ?? TARGET_LINK_PORT,
    listenHost: listenHost ?? DEFAULT_NODE_LISTEN_HOST,
    dshHome: settings.dshHome ?? null,
    profile: settings.profile ?? null,
    dshExecutable: settings.dshExecutable ?? null,
    peer: {
      nodeId: peer.role ?? peer.nodeId,
      role: peer.role ?? peer.nodeId,
      displayName: peer.displayName,
      deviceId: peer.deviceId,
      address: peer.address,
      linkPort: peerLinkPort,
    },
  })
  await mkdir(effectiveStateDir, { recursive: true })
  const keyText = encodeLinkKey(linkKey)
  await atomicWrite(linkKeyFile, keyText)
  await atomicWrite(setupFilePath(effectiveStateDir), `${JSON.stringify(config, null, 2)}\n`)
  return config
}

export function roleEntrypoint(_role) {
  return path.join(SCRIPT_DIR, 'node-main.js')
}

export function buildRoleLaunchSpec({ config, stateDir }) {
  const normalized = validateSetupConfig(config)
  if (!stateDir) fail('setup_state_dir_required', '缺少状态目录。')
  const args = [
    '--state-dir', path.resolve(stateDir),
    '--link-key-file', normalized.linkKeyFile,
  ]
  if (normalized.dshExecutable) args.push('--dsh-executable', normalized.dshExecutable)
  if (normalized.dshHome) args.push('--dsh-home', normalized.dshHome)
  if (normalized.profile) args.push('--profile', normalized.profile)
  const localUrl = `http://${SOURCE_UI_HOST}:${normalized.uiPort}/`
  return {
    role: normalized.nodeId,
    entry: roleEntrypoint(normalized.nodeId),
    args,
    localUrl,
    healthUrl: `${localUrl}api/health`,
  }
}

export function setupConfigDescription(config) {
  return `${APP_INFO.name} ${APP_INFO.version} · 节点 ${config.nodeId === 'source' ? 'A' : 'B'} · ${config.displayName}`
}
