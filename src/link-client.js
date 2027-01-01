import { randomUUID } from 'node:crypto'
import { open as openFile } from 'node:fs/promises'
import {
  deriveLinkKeys,
  LINK_PROTOCOL,
  LinkError,
  openLinkPayload,
  readLinkKey,
  sealLinkPayload,
} from './link-crypto.js'

const DEFAULT_CHUNK_BYTES = 512 * 1024
const DEFAULT_TIMEOUT_MS = 60000
const APPLY_TIMEOUT_MS = 5 * 60 * 1000

export class LinkClient {
  constructor({
    baseUrl,
    key,
    localNode = 'source',
    chunkBytes = DEFAULT_CHUNK_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  }) {
    if (!baseUrl) throw new Error('baseUrl is required')
    this.baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.keys = deriveLinkKeys(key)
    if (localNode !== 'source' && localNode !== 'target') throw new Error('localNode must be source or target')
    this.localNode = localNode
    this.sendKey = localNode === 'source' ? this.keys.sourceToTarget : this.keys.targetToSource
    this.responseKey = localNode === 'source' ? this.keys.targetToSource : this.keys.sourceToTarget
    this.chunkBytes = chunkBytes
    this.timeoutMs = timeoutMs
    this.fetchImpl = fetchImpl
  }

  async request(purpose, endpoint, payload, { timeoutMs = this.timeoutMs } = {}) {
    const id = randomUUID()
    const plaintext = Buffer.isBuffer(payload)
      ? payload
      : Buffer.from(JSON.stringify(payload), 'utf8')
    const envelope = sealLinkPayload({
      key: this.sendKey,
      purpose,
      id,
      plaintext,
    })
    let response
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/link/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new LinkError('link_unreachable', `无法连接目标接收端：${error.message}`, { cause: error })
    }
    let raw
    try {
      raw = await response.text()
    } catch (error) {
      throw new LinkError('link_read_failed', `目标响应读取失败：${error.message}`, { cause: error })
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new LinkError('link_invalid_response', `目标接收端返回了非 JSON 响应（HTTP ${response.status}）。`)
    }
    if (!response.ok) {
      if (parsed?.error === 'invalid_link_request') {
        throw new LinkError('link_auth_failed', '目标端拒绝连接密钥或加密信封。')
      }
      throw new LinkError('link_http_error', `目标接收端返回 HTTP ${response.status}。`)
    }
    let opened
    try {
      opened = openLinkPayload({ key: this.responseKey, purpose, envelope: parsed })
    } catch (error) {
      if (error instanceof LinkError) throw error
      throw new LinkError('link_invalid_response', '目标端加密响应校验失败。', { cause: error })
    }
    if (opened.id !== id) {
      throw new LinkError('link_invalid_response', '目标响应的信封 ID 不匹配。')
    }
    let decoded
    try {
      decoded = JSON.parse(opened.plaintext.toString('utf8'))
    } catch {
      throw new LinkError('link_invalid_response', '目标响应不是有效 JSON。')
    }
    if (decoded?.ok !== true) {
      throw new LinkError(
        decoded?.error?.code ?? 'link_rejected',
        decoded?.error?.message ?? '目标端拒绝了请求。',
      )
    }
    return decoded
  }

  async ping({ relationship = null } = {}) {
    return this.request('ping', 'ping', {
      protocol: LINK_PROTOCOL,
      ...(relationship ? { relationship } : {}),
    })
  }

  async reportNodeStatus(payload = {}) {
    return this.request('source-status', 'source-status', {
      protocol: LINK_PROTOCOL,
      ...payload,
    }, { timeoutMs: Math.min(this.timeoutMs, 10000) })
  }

  async stagingState({ relationship = null } = {}) {
    return this.request('staging-state', 'staging-state', {
      protocol: LINK_PROTOCOL,
      ...(relationship ? { relationship } : {}),
    })
  }

  async standbyStatus({ relationship = null } = {}) {
    return this.request('standby-status', 'standby/status', {
      protocol: LINK_PROTOCOL,
      ...(relationship ? { relationship } : {}),
    })
  }

  async standbyMapping({ relationship = null, mapping = null } = {}) {
    return this.request('standby-mapping', 'standby/mapping', {
      protocol: LINK_PROTOCOL,
      relationship,
      ...(mapping ? { mapping } : {}),
    })
  }

  async standbyPreview({ relationship = null, snapshotKey = null } = {}) {
    return this.request('standby-preview', 'standby/preview', {
      protocol: LINK_PROTOCOL,
      relationship,
      ...(snapshotKey ? { snapshotKey } : {}),
    })
  }

  async standbyBackup({ relationship = null } = {}) {
    return this.request('standby-backup', 'standby/backup', {
      protocol: LINK_PROTOCOL,
      confirm: true,
      relationship,
    }, { timeoutMs: APPLY_TIMEOUT_MS })
  }

  async standbyRefresh({ kind, relationship = null } = {}) {
    if (kind !== 'workspace-files' && kind !== 'dsh-data') throw new Error('unsupported standby refresh kind')
    return this.request(
      kind === 'workspace-files' ? 'standby-refresh-workspace-files' : 'standby-refresh-dsh-data',
      kind === 'workspace-files' ? 'standby/refresh-workspace-files' : 'standby/refresh-dsh-data',
      { protocol: LINK_PROTOCOL, confirm: true, relationship },
      { timeoutMs: APPLY_TIMEOUT_MS },
    )
  }

  async standbyBackups({
    relationship = null,
    action = 'inventory',
    confirm = false,
    targets = null,
    acknowledgeArchived = false,
  } = {}) {
    return this.request('standby-backups', 'standby/backups', {
      protocol: LINK_PROTOCOL,
      relationship,
      action,
      ...(confirm ? { confirm: true } : {}),
      ...(Array.isArray(targets) ? { targets } : {}),
      ...(acknowledgeArchived ? { acknowledgeArchived: true } : {}),
    })
  }

  async promotionCommit({ relationship = null, promotion = null } = {}) {
    return this.request('promotion-commit', 'promotion/commit', {
      protocol: LINK_PROTOCOL,
      confirm: true,
      relationship,
      promotion,
    }, { timeoutMs: Math.min(this.timeoutMs, 30000) })
  }

  async beginBatch(payload) {
    return this.request('stage-begin', 'stage/begin', { protocol: LINK_PROTOCOL, ...payload })
  }

  async finishBatch(batchId) {
    return this.request('stage-finish', 'stage/finish', { protocol: LINK_PROTOCOL, batchId })
  }

  async profileBegin(payload) {
    return this.request('profile-begin', 'profile/begin', { protocol: LINK_PROTOCOL, ...payload })
  }

  async profileFinish(syncId) {
    return this.request('profile-finish', 'profile/finish', { protocol: LINK_PROTOCOL, syncId })
  }

  async sendProfileChunk({ syncId, relativePath, offset, data }) {
    const header = Buffer.from(JSON.stringify({
      protocol: LINK_PROTOCOL,
      syncId,
      relativePath,
      offset,
    }), 'utf8')
    const packet = Buffer.allocUnsafe(4 + header.length + data.length)
    packet.writeUInt32BE(header.length, 0)
    header.copy(packet, 4)
    data.copy(packet, 4 + header.length)
    return this.request('profile-chunk', 'profile/chunk', packet)
  }

  async workspaceFilesBegin(payload) {
    return this.request('workspace-files-begin', 'workspace-files/begin', { protocol: LINK_PROTOCOL, ...payload })
  }

  async workspaceFilesFinish(syncId) {
    return this.request('workspace-files-finish', 'workspace-files/finish', { protocol: LINK_PROTOCOL, syncId })
  }

  async sendWorkspaceObjectChunk({ syncId, digest, offset, data }) {
    const header = Buffer.from(JSON.stringify({
      protocol: LINK_PROTOCOL,
      syncId,
      digest,
      offset,
    }), 'utf8')
    const packet = Buffer.allocUnsafe(4 + header.length + data.length)
    packet.writeUInt32BE(header.length, 0)
    header.copy(packet, 4)
    data.copy(packet, 4 + header.length)
    return this.request('workspace-object-chunk', 'workspace-files/chunk', packet)
  }

  async sendChunk({ batchId, upload, offset, data }) {
    const header = Buffer.from(JSON.stringify({
      protocol: LINK_PROTOCOL,
      batchId,
      upload,
      offset,
    }), 'utf8')
    const packet = Buffer.allocUnsafe(4 + header.length + data.length)
    packet.writeUInt32BE(header.length, 0)
    header.copy(packet, 4)
    data.copy(packet, 4 + header.length)
    return this.request('stage-chunk', 'stage/chunk', packet)
  }

  async uploadRange({ filePath, startByte, endByte, batchId, upload, onProgress = null }) {
    const length = endByte - startByte
    if (!Number.isInteger(startByte) || !Number.isInteger(endByte) || length < 0) {
      throw new Error('invalid upload range')
    }
    let chunks = 0
    let bytes = 0
    if (length === 0) return { bytes: 0, chunks: 0 }
    const handle = await openFile(filePath, 'r')
    try {
      let position = startByte
      while (position < endByte) {
        const wanted = Math.min(this.chunkBytes, endByte - position)
        const buffer = Buffer.allocUnsafe(wanted)
        const { bytesRead } = await handle.read(buffer, 0, wanted, position)
        if (bytesRead <= 0) {
          throw new LinkError('source_upload_short', `源文件在偏移 ${position} 处提前结束。`)
        }
        const data = bytesRead === wanted ? buffer : buffer.subarray(0, bytesRead)
        const result = await this.sendChunk({
          batchId,
          upload,
          offset: position - startByte,
          data,
        })
        if (result.received !== data.length) {
          throw new LinkError('upload_ack_mismatch', '目标端确认的字节数与发送分块不一致。')
        }
        position += bytesRead
        bytes += bytesRead
        chunks += 1
        onProgress?.({ bytes, chunks })
      }
    } finally {
      await handle.close()
    }
    return { bytes, chunks }
  }
}

export async function createLinkClientFromFile({ baseUrl, keyFile, ...options }) {
  const key = await readLinkKey(keyFile)
  return new LinkClient({ baseUrl, key, ...options })
}
