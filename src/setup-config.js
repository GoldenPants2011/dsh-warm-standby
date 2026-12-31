import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_INFO } from './app-info.js'
import { PAIRING_PROTOCOL_VERSION } from './pairing-protocol.js'

export const SETUP_SCHEMA = 'dsh-warm-standby/setup@1'
export const SETUP_VERSION = 1
export const SETUP_FILE = 'setup.json'
export const PAIRING_LINK_KEY_FILE = 'pairing-link-key.txt'
export const SOURCE_UI_PORT = 43160
export const TARGET_UI_PORT = 43171
export const TARGET_LINK_PORT = 43170
export const TARGET_UI_HOST = '127.0.0.1'
export const SOURCE_UI_HOST = '127.0.0.1'
export const DEFAULT_TARGET_LISTEN_HOST = '0.0.0.0'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROLES = new Set(['source', 'target'])

export class SetupConfigError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'SetupConfigError'
    this.code = code
  }
}

function fail(code, message, options = {}) {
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

function validatePeerUrl(value) {
  if (typeof value !== 'string' || !value) {
    fail('setup_peer_url_missing', '源端配置缺少目标端地址。')
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    fail('setup_peer_url_invalid', '目标端地址不是有效 URL。')
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    fail('setup_peer_url_invalid', '目标端地址必须是 HTTP(S) URL，且不能包含用户名或密码。')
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

function validatePeer(value) {
  if (value === null || value === undefined) return null
  if (!isObject(value)) fail('setup_peer_invalid', '对端摘要无效。')
  if (!ROLES.has(value.role)) fail('setup_peer_invalid', '对端角色无效。')
  const peer = {
    role: value.role,
    displayName: validateDisplayName(value.displayName),
    deviceId: validateDeviceId(value.deviceId),
    address: typeof value.address === 'string' && value.address ? value.address : null,
  }
  if (value.role === 'target') {
    peer.linkPort = validatePort(value.linkPort, '目标端链路端口')
  }
  return peer
}

export function validateSetupConfig(value) {
  if (!isObject(value) || value.schema !== SETUP_SCHEMA || value.version !== SETUP_VERSION) {
    fail('setup_config_invalid', '启动配置不是受支持的 dsh-warm-standby 配置。')
  }
  if (!ROLES.has(value.role)) fail('setup_config_invalid', '启动配置的本机角色无效。')
  const role = value.role
  const pairedAt = typeof value.pairedAt === 'string' ? Date.parse(value.pairedAt) : Number.NaN
  if (!Number.isFinite(pairedAt)) fail('setup_config_invalid', '启动配置缺少有效的配对时间。')
  const config = {
    schema: SETUP_SCHEMA,
    version: SETUP_VERSION,
    role,
    displayName: validateDisplayName(value.displayName),
    deviceId: validateDeviceId(value.deviceId),
    pairedAt: new Date(pairedAt).toISOString(),
    pairingProtocol: value.pairingProtocol === PAIRING_PROTOCOL_VERSION ? value.pairingProtocol : PAIRING_PROTOCOL_VERSION,
    linkKeyFile: optionalAbsolutePath(value.linkKeyFile, '连接密钥文件路径'),
    uiPort: validatePort(value.uiPort, '界面端口'),
    dshHome: optionalAbsolutePath(value.dshHome, 'DSH 数据目录'),
    profile: typeof value.profile === 'string' && value.profile.trim() ? value.profile.trim() : null,
    dshExecutable: optionalAbsolutePath(value.dshExecutable, 'DSH 可执行文件'),
    peer: validatePeer(value.peer),
  }
  if (!config.linkKeyFile) fail('setup_config_invalid', '启动配置缺少连接密钥文件路径。')
  if (role === 'source') {
    config.peerUrl = validatePeerUrl(value.peerUrl)
    config.linkPort = null
    config.listenHost = null
  } else {
    config.peerUrl = null
    config.linkPort = validatePort(value.linkPort, '目标端链路端口')
    config.listenHost = typeof value.listenHost === 'string' && value.listenHost
      ? value.listenHost
      : DEFAULT_TARGET_LISTEN_HOST
  }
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
  targetInvite = null,
  peer = null,
  settings = {},
  now = new Date(),
  uiPort = null,
  linkPort = null,
  listenHost = null,
} = {}) {
  const effectiveStateDir = path.resolve(stateDir ?? '')
  if (!stateDir) fail('setup_state_dir_required', '缺少状态目录。')
  if (!ROLES.has(role)) fail('setup_config_invalid', '本机角色无效。')
  if (role === 'source' && (typeof peer?.address !== 'string' || !peer.address)) {
    fail('setup_peer_address_missing', '源端配对结果缺少目标端地址。')
  }
  const linkKeyFile = pairingKeyFilePath(effectiveStateDir)
  const config = validateSetupConfig({
    schema: SETUP_SCHEMA,
    version: SETUP_VERSION,
    role,
    displayName: settings.displayName,
    deviceId: settings.deviceId,
    pairedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    linkKeyFile,
    peerUrl: role === 'source' ? `http://${peer.address}:${targetInvite?.linkPort ?? TARGET_LINK_PORT}` : null,
    uiPort: uiPort ?? (role === 'source' ? SOURCE_UI_PORT : TARGET_UI_PORT),
    linkPort: role === 'target' ? (linkPort ?? targetInvite?.linkPort ?? TARGET_LINK_PORT) : null,
    listenHost: role === 'target' ? (listenHost ?? DEFAULT_TARGET_LISTEN_HOST) : null,
    dshHome: settings.dshHome ?? null,
    profile: role === 'source' ? (settings.profile ?? null) : null,
    dshExecutable: settings.dshExecutable ?? null,
    peer,
  })
  if (!config.peerUrl && role === 'source') fail('setup_config_invalid', '源端配置缺少目标端地址。')
  await mkdir(effectiveStateDir, { recursive: true })
  const keyText = encodeLinkKey(linkKey)
  await atomicWrite(linkKeyFile, keyText)
  await atomicWrite(setupFilePath(effectiveStateDir), `${JSON.stringify(config, null, 2)}\n`)
  return config
}

export function roleEntrypoint(role) {
  if (role === 'source') return path.join(SCRIPT_DIR, 'main.js')
  if (role === 'target') return path.join(SCRIPT_DIR, 'receiver-main.js')
  fail('setup_config_invalid', '启动配置的本机角色无效。')
}

export function buildRoleLaunchSpec({ config, stateDir }) {
  const normalized = validateSetupConfig(config)
  if (!stateDir) fail('setup_state_dir_required', '缺少状态目录。')
  const common = [
    '--state-dir', path.resolve(stateDir),
    '--link-key-file', normalized.linkKeyFile,
  ]
  if (normalized.role === 'source') {
    const args = [
      ...common,
      '--host', SOURCE_UI_HOST,
      '--port', String(normalized.uiPort),
      '--peer-url', normalized.peerUrl,
    ]
    if (normalized.dshExecutable) args.push('--dsh-executable', normalized.dshExecutable)
    if (normalized.dshHome) args.push('--dsh-home', normalized.dshHome)
    if (normalized.profile) args.push('--profile', normalized.profile)
    const localUrl = `http://${SOURCE_UI_HOST}:${normalized.uiPort}/`
    return {
      role: 'source',
      entry: roleEntrypoint('source'),
      args,
      localUrl,
      healthUrl: `${localUrl}api/health`,
    }
  }
  const args = [
    ...common,
    '--host', normalized.listenHost,
    '--port', String(normalized.linkPort),
    '--ui-host', TARGET_UI_HOST,
    '--ui-port', String(normalized.uiPort),
  ]
  if (normalized.dshHome) args.push('--dsh-home', normalized.dshHome)
  if (normalized.dshExecutable) args.push('--dsh-executable', normalized.dshExecutable)
  const localUrl = `http://${TARGET_UI_HOST}:${normalized.uiPort}/`
  return {
    role: 'target',
    entry: roleEntrypoint('target'),
    args,
    localUrl,
    healthUrl: `${localUrl}api/target/status`,
  }
}

export function setupConfigDescription(config) {
  return `${APP_INFO.name} ${APP_INFO.version} · ${config.role === 'source' ? '源端' : '目标端'} · ${config.displayName}`
}
