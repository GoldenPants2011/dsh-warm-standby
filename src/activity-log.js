import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

export const ACTIVITY_LOG_DIR = 'logs'
export const ACTIVITY_LOG_FILE = 'activity.jsonl'
export const ACTIVITY_LOG_MAX_BYTES = 5 * 1024 * 1024
export const ACTIVITY_LOG_MAX_ROTATED = 3

const SECRET_KEY_PATTERN = /(secret|token|password|passwd|credential|authorization|cookie|api[-_ ]?key|link[-_ ]?key)/i
const loggers = new Map()

function safeString(value, max = 500) {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

/** Remove secret-looking fields and bound nested detail values before writing logs. */
export function sanitizeLogDetails(value, depth = 0) {
  if (value === null || value === undefined) return null
  if (depth > 4) return '[depth]'
  if (typeof value === 'string') return value.slice(0, 500)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return value.slice(0, 50).map(item => sanitizeLogDetails(item, depth + 1))
  }
  if (typeof value === 'object') {
    const result = {}
    for (const [key, child] of Object.entries(value)) {
      if (SECRET_KEY_PATTERN.test(key)) continue
      result[key] = sanitizeLogDetails(child, depth + 1)
    }
    return result
  }
  return null
}

/** JSONL activity logger persisted in <stateDir>/logs/activity.jsonl with size rotation. */
export function createActivityLogger({
  stateDir,
  logsDir = null,
  app = 'app',
  maxBytes = ACTIVITY_LOG_MAX_BYTES,
  maxRotated = ACTIVITY_LOG_MAX_ROTATED,
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw new Error('stateDir is required')
  const dir = logsDir ? path.resolve(logsDir) : path.join(path.resolve(stateDir), ACTIVITY_LOG_DIR)
  const file = path.join(dir, ACTIVITY_LOG_FILE)
  let queue = Promise.resolve()
  let dropped = 0

  async function rotateIfNeeded() {
    let info
    try {
      info = await stat(file)
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    if (info.size < maxBytes) return
    for (let index = maxRotated; index >= 1; index -= 1) {
      const from = index === 1 ? file : `${file}.${index - 1}`
      const to = `${file}.${index}`
      await rename(from, to).catch(() => {})
    }
  }

  function write(entry) {
    const record = {
      time: new Date().toISOString(),
      app,
      category: safeString(entry?.category, 40) || 'info',
      event: safeString(entry?.event, 80) || 'event',
      message: safeString(entry?.message, 500),
      ...(entry?.details !== undefined ? { details: sanitizeLogDetails(entry.details) } : {}),
    }
    const line = `${JSON.stringify(record)}\n`
    queue = queue.then(async () => {
      try {
        await mkdir(dir, { recursive: true })
        await rotateIfNeeded()
        await appendFile(file, line, 'utf8')
      } catch (error) {
        dropped += 1
        console.error('[activity-log] write failed:', error?.message ?? error)
      }
    })
    return queue
  }

  return {
    file,
    dir,
    log(entry) {
      return write(entry)
    },
    action(event, message, details) {
      return write({ category: 'user_action', event, message, details })
    },
    state(event, message, details) {
      return write({ category: 'panel_state', event, message, details })
    },
    async readRecent(limit = 200) {
      await queue
      const bounded = Math.max(1, Math.min(500, Number.isInteger(limit) ? limit : 200))
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch (error) {
        if (error.code === 'ENOENT') return { entries: [], dropped: 0 }
        throw error
      }
      const entries = []
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          entries.push(JSON.parse(line))
        } catch {}
      }
      return { entries: entries.slice(-bounded), dropped: 0 }
    },
    stats() {
      return { file, dropped }
    },
  }
}

/** Share one logger per state directory inside a process. */
export function getActivityLogger({ stateDir, app = 'app', logsDir = null }) {
  const key = `${path.resolve(stateDir)}|${logsDir ? path.resolve(logsDir) : ''}|${app}`
  if (!loggers.has(key)) loggers.set(key, createActivityLogger({ stateDir, app, ...(logsDir ? { logsDir } : {}) }))
  return loggers.get(key)
}
