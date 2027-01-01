import { open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { decodeZstdFrame, scanZstdFrames } from './zstd-frames.js'

const SESSION_LOG_PATTERN = /^session\.v\d+\.jsonl\.zstd$/
const EVENT_LINE_PATTERN = /^\{"type":"(?:turn|job)\//

function emptyState() {
  return {
    offset: 0,
    size: 0,
    mtimeMs: 0,
    activeTurn: null,
    jobs: new Map(),
    lastEventAt: null,
    error: null,
  }
}

function resetState(state) {
  state.offset = 0
  state.size = 0
  state.mtimeMs = 0
  state.activeTurn = null
  state.jobs.clear()
  state.lastEventAt = null
  state.error = null
}

async function readRange(file, start, end) {
  const length = end - start
  if (length <= 0) return Buffer.alloc(0)
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    let read = 0
    while (read < length) {
      const result = await handle.read(buffer, read, length - read, start + read)
      if (result.bytesRead <= 0) break
      read += result.bytesRead
    }
    return read === length ? buffer : buffer.subarray(0, read)
  } finally {
    await handle.close()
  }
}

async function discoverSessionLogs(root) {
  const files = []
  let groups
  try {
    groups = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return files
    throw error
  }
  for (const group of groups) {
    if (!group.isDirectory()) continue
    const groupPath = path.join(root, group.name)
    let sessions
    try {
      sessions = await readdir(groupPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const sessionPath = path.join(groupPath, session.name)
      let entries
      try {
        entries = await readdir(sessionPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isFile() && SESSION_LOG_PATTERN.test(entry.name)) {
          files.push(path.join(sessionPath, entry.name))
        }
      }
    }
  }
  files.sort()
  return files
}

function processLine(state, line) {
  if (!line || !EVENT_LINE_PATTERN.test(line)) return
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  if (Number.isFinite(event.time)) state.lastEventAt = event.time
  if (event.type === 'turn/start') {
    state.activeTurn = {
      turn: Number.isInteger(data.turn) ? data.turn : null,
      startedAt: Number.isFinite(event.time) ? event.time : null,
    }
    return
  }
  if (event.type === 'turn/end') {
    state.activeTurn = null
    return
  }
  if (event.type === 'job/registered') {
    if (typeof data.jobId === 'string' && data.jobId) {
      state.jobs.set(data.jobId, {
        jobId: data.jobId,
        kind: typeof data.kind === 'string' ? data.kind : null,
        startedAt: Number.isFinite(data.startedAt)
          ? data.startedAt
          : (Number.isFinite(event.time) ? event.time : null),
      })
    }
    return
  }
  if (event.type === 'job/settled') {
    if (typeof data.jobId === 'string') state.jobs.delete(data.jobId)
  }
}

function processFrame(state, frameBytes) {
  const text = decodeZstdFrame(frameBytes).toString('utf8')
  for (const line of text.split('\n')) processLine(state, line)
}

/**
 * Incremental DSH session-log activity detector.
 *
 * It uses the DSH session event stream (already present in the append-only
 * session logs) rather than file mtimes: a turn is active after turn/start
 * until its turn/end, even while no bytes are written (thinking, waiting on a
 * long-running command or editing). Registered jobs without a matching
 * job/settled event are treated as running background tasks. Each session file
 * is read only from the last parsed frame boundary, so steady-state polling
 * does not rescan complete logs. Only event types turn/* and job/* are parsed;
 * message/tool payloads are never retained.
 */
export function createDshSessionActivityDetector({
  dshHome,
  sessionsRoot = null,
  staleAfterMs = 24 * 60 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  if (typeof dshHome !== 'string' || !dshHome) {
    throw new Error('dshHome is required for DSH session activity detection')
  }
  const root = sessionsRoot ? path.resolve(sessionsRoot) : path.join(path.resolve(dshHome), 'sessions')
  const states = new Map()

  async function refreshFile(file) {
    let info
    try {
      info = await stat(file)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        states.delete(file)
        return null
      }
      throw error
    }
    if (!info.isFile()) {
      states.delete(file)
      return null
    }
    let state = states.get(file)
    if (!state) {
      state = emptyState()
      states.set(file, state)
    }
    if (info.size < state.offset) resetState(state)
    if (info.size > state.offset) {
      const chunk = await readRange(file, state.offset, info.size)
      let scanned
      try {
        scanned = scanZstdFrames(chunk)
      } catch (error) {
        resetState(state)
        state.error = `读取会话日志失败：${error.message}`
        throw error
      }
      const completeEnd = scanned.tornStart !== undefined ? scanned.tornStart : chunk.length
      for (const frame of scanned.frames) {
        processFrame(state, chunk.subarray(frame.start, frame.end))
      }
      state.offset += completeEnd
    }
    state.size = info.size
    state.mtimeMs = info.mtimeMs
    state.error = null
    return state
  }

  async function refresh() {
    let files = []
    let discoveryError = null
    try {
      files = await discoverSessionLogs(root)
    } catch (error) {
      discoveryError = error
    }
    const seen = new Set(files)
    const errors = []
    if (discoveryError) errors.push({ sessionId: null, message: discoveryError.message ?? String(discoveryError) })
    for (const file of files) {
      try {
        await refreshFile(file)
      } catch (error) {
        errors.push({
          sessionId: path.basename(path.dirname(file)),
          message: error.message ?? String(error),
        })
      }
    }
    if (!discoveryError) {
      for (const file of [...states.keys()]) {
        if (!seen.has(file)) states.delete(file)
      }
    }
    const activeTurns = []
    const runningJobs = []
    let ignoredStaleTurns = 0
    let ignoredStaleJobs = 0
    const currentTime = now()
    let lastEventAt = null
    for (const [file, state] of states) {
      const sessionId = path.basename(path.dirname(file))
      if (state.activeTurn) {
        const referenceTime = state.activeTurn.startedAt ?? state.lastEventAt
        if (Number.isFinite(referenceTime) && currentTime - referenceTime > staleAfterMs) {
          ignoredStaleTurns += 1
        } else {
          activeTurns.push({
            sessionId,
            turn: state.activeTurn.turn,
            startedAt: Number.isFinite(state.activeTurn.startedAt)
              ? new Date(state.activeTurn.startedAt).toISOString()
              : null,
          })
        }
      }
      for (const job of state.jobs.values()) {
        const referenceTime = job.startedAt ?? state.lastEventAt
        if (Number.isFinite(referenceTime) && currentTime - referenceTime > staleAfterMs) {
          ignoredStaleJobs += 1
        } else {
          runningJobs.push({
            sessionId,
            jobId: job.jobId,
            kind: job.kind,
            startedAt: Number.isFinite(job.startedAt) ? new Date(job.startedAt).toISOString() : null,
          })
        }
      }
      if (Number.isFinite(state.lastEventAt) && (!Number.isFinite(lastEventAt) || state.lastEventAt > lastEventAt)) {
        lastEventAt = state.lastEventAt
      }
    }
    const busy = activeTurns.length > 0 || runningJobs.length > 0
    const reason = activeTurns.length > 0 && runningJobs.length > 0
      ? 'active-turn-and-background-jobs'
      : activeTurns.length > 0
        ? 'active-turn'
        : runningJobs.length > 0
          ? 'background-jobs'
          : 'idle'
    return {
      ok: errors.length === 0,
      busy,
      reason,
      sessions: seen.size,
      activeTurns: activeTurns.length,
      runningJobs: runningJobs.length,
      ignoredStaleTurns,
      ignoredStaleJobs,
      activeTurnDetails: activeTurns.slice(0, 5),
      runningJobDetails: runningJobs.slice(0, 5),
      lastEventAt: Number.isFinite(lastEventAt) ? new Date(lastEventAt).toISOString() : null,
      errors,
      generatedAt: new Date().toISOString(),
    }
  }

  return { refresh, sessionsRoot: root }
}
