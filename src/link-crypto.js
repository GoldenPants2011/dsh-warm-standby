import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const LINK_PROTOCOL = 1
export const LINK_ENVELOPE_VERSION = 1
export const LINK_AAD_PREFIX = 'dsh-warm-standby/link@1'
const LINK_DERIVATION_SALT = Buffer.from('dsh-warm-standby/link@1', 'utf8')

export class LinkError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'LinkError'
    this.code = code
  }
}

function decodeKey(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const key = Buffer.from(text, 'base64url')
  if (key.length !== 32) throw new LinkError('invalid_link_key', '连接密钥必须是 32 字节的 base64url 字符串。')
  return key
}

export function parseLinkKey(value) {
  return decodeKey(value)
}

export async function readLinkKey(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    throw new LinkError('link_key_unreadable', `无法读取连接密钥文件：${error.message}`, { cause: error })
  }
  return decodeKey(text)
}

export async function writeNewLinkKey(file) {
  await mkdir(path.dirname(path.resolve(file)), { recursive: true })
  const key = randomBytes(32).toString('base64url')
  await writeFile(file, `${key}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
}

export function deriveLinkKeys(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new LinkError('invalid_link_key', '连接密钥必须是 32 字节。')
  }
  return {
    sourceToTarget: Buffer.from(hkdfSync(
      'sha256',
      key,
      LINK_DERIVATION_SALT,
      Buffer.from('source-to-target', 'utf8'),
      32,
    )),
    targetToSource: Buffer.from(hkdfSync(
      'sha256',
      key,
      LINK_DERIVATION_SALT,
      Buffer.from('target-to-source', 'utf8'),
      32,
    )),
  }
}

function aad(purpose, id) {
  return Buffer.from(`${LINK_AAD_PREFIX}|${purpose}|${id}`, 'utf8')
}

export function sealLinkPayload({ key, purpose, id = randomUUID(), plaintext }) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new LinkError('invalid_link_key', '加密密钥长度无效。')
  if (!Buffer.isBuffer(plaintext)) throw new TypeError('plaintext must be a Buffer')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad(purpose, id))
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return {
    v: LINK_ENVELOPE_VERSION,
    id,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    body: body.toString('base64url'),
  }
}

export function openLinkPayload({ key, purpose, envelope }) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new LinkError('invalid_link_key', '解密密钥长度无效。')
  if (!envelope || typeof envelope !== 'object' || envelope.v !== LINK_ENVELOPE_VERSION) {
    throw new LinkError('invalid_link_envelope', '加密信封版本无效。')
  }
  if (typeof envelope.id !== 'string' || !envelope.id || envelope.id.length > 120) {
    throw new LinkError('invalid_link_envelope', '加密信封 ID 无效。')
  }
  try {
    const iv = Buffer.from(envelope.iv ?? '', 'base64url')
    const tag = Buffer.from(envelope.tag ?? '', 'base64url')
    const body = Buffer.from(envelope.body ?? '', 'base64url')
    if (iv.length !== 12 || tag.length !== 16 || body.length === 0) {
      throw new Error('invalid envelope field lengths')
    }
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(aad(purpose, envelope.id))
    decipher.setAuthTag(tag)
    return {
      id: envelope.id,
      plaintext: Buffer.concat([decipher.update(body), decipher.final()]),
    }
  } catch (error) {
    throw new LinkError('invalid_link_ciphertext', '加密信封校验失败。', { cause: error })
  }
}
