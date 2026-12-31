import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { decodeZstdFrame, isSingleHeaderLine, scanZstdFrames } from './zstd-frames.js'

/**
 * DSH 0.4.1's JSON storage domain keeps one projection-cache document per
 * session at `<dshHome>/storages/session_projcache/sessions/<id>.json`.
 * The document is derived data; the session log remains authoritative.
 */
export const DSH_SESSION_PROJECTION_CACHE_VERSION = 7
export const DSH_SESSION_TITLE_STATE_VERSION = 1
export const DSH_SESSION_LIST_METADATA_STATE_VERSION = 1
const SESSION_LOG_NAME = /^session\.v\d+\.jsonl\.zstd$/

export class SessionProjectionError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'SessionProjectionError'
    this.code = code
  }
}

export function createSessionSummaryState() {
  return { title: null, blank: true, lastPromptAt: null, lastSeq: -1, inheritedEventCount: 0 }
}

/** Fold only the display metadata DSH needs for a cold sidebar row. */
export function accumulateSessionSummary(state, events) {
  for (const event of events ?? []) {
    if (!event || typeof event !== 'object') continue
    if (Number.isInteger(event.seq) && event.seq > state.lastSeq) state.lastSeq = event.seq
    if (event.type === 'session/title' && typeof event.data?.title === 'string') state.title = event.data.title
    if (event.type === 'turn/start') state.blank = false
    if (event.type === 'user/message' && event.data?.source?.kind === 'user' && Number.isFinite(event.time)) {
      state.lastPromptAt = event.time
    }
  }
  return state
}

function safeSessionId(value) {
  if (typeof value !== 'string' || !value || value.length > 240) return false
  if (value === '.' || value === '..') return false
  return !value.includes('/') && !value.includes('\\') && !value.includes('\0') && !value.includes(':')
}

function parseSessionHeader(plaintext) {
  if (!isSingleHeaderLine(plaintext)) {
    throw new SessionProjectionError('session_projection_header_invalid', '会话首帧不是独立的单行 header。')
  }
  let header
  try {
    header = JSON.parse(plaintext.subarray(0, -1).toString('utf8'))
  } catch (error) {
    throw new SessionProjectionError('session_projection_header_invalid', `会话 header 不是有效 JSON：${error.message}`, { cause: error })
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)
    || header.type !== 'session'
    || typeof header.id !== 'string' || !safeSessionId(header.id)
    || !Number.isInteger(header.version) || header.version < 0
    || !Number.isSafeInteger(header.createdAt) || header.createdAt < 0
    || (header.cwd !== undefined && typeof header.cwd !== 'string')) {
    throw new SessionProjectionError('session_projection_header_invalid', '会话 header 缺少标题投影所需的身份字段。')
  }
  return header
}

/**
 * Decode a persisted JSONL-Zstd session log and fold the display-only title
 * and list metadata. A seeded session's inherited cut is the final
 * `session/end-seed { inherited: true }` marker; without that witness we do
 * not fabricate a cache record.
 */
export function summarizeSessionBuffer(buffer, { expectedId = null } = {}) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('buffer must be a Buffer')
  let scan
  try {
    scan = scanZstdFrames(buffer)
  } catch (error) {
    throw new SessionProjectionError('session_projection_frames_invalid', `会话 Zstd 帧结构无效：${error.message}`, { cause: error })
  }
  if (scan.tornStart !== undefined) {
    throw new SessionProjectionError('session_projection_torn_tail', '会话日志存在未完成尾帧，无法生成可靠的标题投影。')
  }
  if (!scan.frames.length) {
    throw new SessionProjectionError('session_projection_empty', '会话日志没有完整帧。')
  }
  let firstPlaintext
  try {
    firstPlaintext = decodeZstdFrame(buffer.subarray(scan.frames[0].start, scan.frames[0].end))
  } catch (error) {
    throw new SessionProjectionError('session_projection_frames_invalid', `会话首帧解压失败：${error.message}`, { cause: error })
  }
  const header = parseSessionHeader(firstPlaintext)
  if (expectedId && header.id !== expectedId) {
    throw new SessionProjectionError('session_projection_id_mismatch', '会话 header id 与目标会话目录不一致。')
  }
  const state = createSessionSummaryState()
  let inheritedMarkerSeq = null
  for (let index = 1; index < scan.frames.length; index += 1) {
    const frame = scan.frames[index]
    let plaintext
    try {
      plaintext = decodeZstdFrame(buffer.subarray(frame.start, frame.end)).toString('utf8')
    } catch (error) {
      throw new SessionProjectionError('session_projection_frames_invalid', `会话第 ${index + 1} 帧解压失败：${error.message}`, { cause: error })
    }
    const events = []
    for (const line of plaintext.split('\n')) {
      if (!line.trim()) continue
      let event
      try {
        event = JSON.parse(line)
      } catch (error) {
        throw new SessionProjectionError('session_projection_event_invalid', `会话第 ${index + 1} 帧包含非 JSON 事件。`, { cause: error })
      }
      events.push(event)
    }
    for (const event of events) {
      if (event?.type === 'session/end-seed' && event.data?.inherited === true && Number.isInteger(event.seq)) {
        inheritedMarkerSeq = event.seq
      }
    }
    accumulateSessionSummary(state, events)
  }
  if (header.isSeeded === true) {
    if (!Number.isInteger(inheritedMarkerSeq) || inheritedMarkerSeq < 0) {
      throw new SessionProjectionError('session_projection_seed_marker_missing', '分叉会话缺少 inherited 种子边界标记，跳过标题投影。')
    }
    state.inheritedEventCount = inheritedMarkerSeq
  } else {
    state.inheritedEventCount = 0
  }
  return { header, state, frames: scan.frames.length }
}

function summaryTitle(state) {
  return typeof state?.title === 'string' && state.title.length > 0 ? state.title : null
}

/** Build the persisted DSH projection-cache document for title/list metadata only. */
export function buildSessionProjectionCacheDocument({ header, state }) {
  if (!header || !safeSessionId(header.id) || !Number.isInteger(header.version) || !Number.isSafeInteger(header.createdAt)) {
    throw new SessionProjectionError('session_projection_header_invalid', '会话 header 不适合生成投影缓存。')
  }
  const seq = Number.isInteger(state?.lastSeq) ? state.lastSeq : -1
  const inheritedEventCount = Number.isInteger(state?.inheritedEventCount) ? state.inheritedEventCount : 0
  if (header.isSeeded === true && inheritedEventCount < 0) {
    throw new SessionProjectionError('session_projection_seed_marker_missing', '分叉会话缺少 inherited 种子边界标记。')
  }
  return {
    version: DSH_SESSION_PROJECTION_CACHE_VERSION,
    record: {
      identity: {
        formatVersion: header.version,
        createdAt: header.createdAt,
        ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
        isSeeded: header.isSeeded === true,
        inheritedEventCount: header.isSeeded === true ? inheritedEventCount : 0,
      },
      rows: {
        title: {
          ver: DSH_SESSION_TITLE_STATE_VERSION,
          seq,
          val: summaryTitle(state),
        },
        sessionListMetadata: {
          ver: DSH_SESSION_LIST_METADATA_STATE_VERSION,
          seq,
          val: {
            blank: state?.blank !== false,
            lastPromptAt: Number.isFinite(state?.lastPromptAt) ? state.lastPromptAt : null,
          },
        },
      },
    },
  }
}

export function sessionProjectionCacheDirectory(dshHome) {
  return path.join(path.resolve(dshHome), 'storages', 'session_projcache', 'sessions')
}

export function sessionProjectionCacheFile(dshHome, sessionId) {
  if (!safeSessionId(sessionId)) throw new SessionProjectionError('session_projection_invalid_id', '会话 ID 不适合作为投影缓存文件名。')
  return path.join(sessionProjectionCacheDirectory(dshHome), `${sessionId}.json`)
}

/** Atomically write one derived projection record without touching session logs. */
export async function writeSessionProjectionCacheDocument({ dshHome, sessionId, document }) {
  if (!dshHome) throw new Error('dshHome is required')
  if (document?.version !== DSH_SESSION_PROJECTION_CACHE_VERSION || document?.record?.identity?.formatVersion === undefined) {
    throw new SessionProjectionError('session_projection_document_invalid', '投影缓存文档结构无效。')
  }
  const destination = sessionProjectionCacheFile(dshHome, sessionId)
  await mkdir(path.dirname(destination), { recursive: true })
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(document)}\n`, 'utf8')
  try {
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw new SessionProjectionError('session_projection_write_failed', `投影缓存写入失败：${error.message}`, { cause: error })
  }
  return destination
}

/** Return whether a usable projection row set already exists. */
export async function hasSessionProjectionCache({ dshHome, sessionId }) {
  try {
    const parsed = JSON.parse((await readFile(sessionProjectionCacheFile(dshHome, sessionId), 'utf8')).replace(/^\uFEFF/, ''))
    return parsed?.version === DSH_SESSION_PROJECTION_CACHE_VERSION
      && parsed?.record?.rows
      && typeof parsed.record.rows === 'object'
      && Object.keys(parsed.record.rows).length > 0
  } catch {
    return false
  }
}

async function findSessionLogs(directory, out = []) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return out
    throw error
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) await findSessionLogs(full, out)
    else if (entry.isFile() && SESSION_LOG_NAME.test(entry.name)) out.push(full)
  }
  return out
}

/**
 * Backfill missing cold-list projection records from persisted session logs.
 * Existing cache rows are never overwritten. This mirrors the LAN migration
 * plugin's bounded backfill and is intended for a stopped target DSH.
 */
export async function backfillSessionProjectionCaches({ dshHome, logger = null } = {}) {
  if (!dshHome) throw new Error('dshHome is required')
  const files = await findSessionLogs(path.join(path.resolve(dshHome), 'sessions'))
  const summary = { scanned: 0, written: 0, skippedExisting: 0, skippedUnsupported: 0, errors: [] }
  for (const file of files) {
    const sessionId = path.basename(path.dirname(file))
    summary.scanned += 1
    try {
      if (!safeSessionId(sessionId)) {
        summary.skippedUnsupported += 1
        continue
      }
      if (await hasSessionProjectionCache({ dshHome, sessionId })) {
        summary.skippedExisting += 1
        continue
      }
      let buffer
      try {
        buffer = await readFile(file)
      } catch (error) {
        throw new SessionProjectionError('session_projection_read_failed', `会话日志读取失败：${error.code ?? error.message}`, { cause: error })
      }
      const folded = summarizeSessionBuffer(buffer, { expectedId: sessionId })
      const document = buildSessionProjectionCacheDocument(folded)
      await writeSessionProjectionCacheDocument({ dshHome, sessionId, document })
      summary.written += 1
    } catch (error) {
      if (error instanceof SessionProjectionError
        && ['session_projection_seed_marker_missing', 'session_projection_header_invalid', 'session_projection_torn_tail', 'session_projection_id_mismatch'].includes(error.code)) {
        summary.skippedUnsupported += 1
      } else {
        summary.errors.push({ sessionId, code: error?.code ?? 'session_projection_failed', message: error?.message ?? String(error) })
      }
      logger?.warn?.(`[session-projections] ${sessionId}: ${error?.message ?? String(error)}`)
    }
  }
  return summary
}
