import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

export const SOURCE_IDLE_MONITORED_DIRS = Object.freeze(['sessions', 'attachments', 'storages'])
const MAX_SCAN_FILES = 200000

export class SourceIdleError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'SourceIdleError'
    this.code = code
  }
}

async function collectFiles(root) {
  const files = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw error
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  return files
}

/**
 * Snapshot only file names, sizes and mtimes of DSH runtime data. It never
 * reads DSH content and never scans project workspace directories.
 */
export async function snapshotDshActivity({
  dshHome,
  monitoredDirs = SOURCE_IDLE_MONITORED_DIRS,
} = {}) {
  if (typeof dshHome !== 'string' || !dshHome) {
    throw new SourceIdleError('source_idle_dsh_home_missing', '未配置源端 DSH 数据目录，无法检查写入是否安静。')
  }
  const base = path.resolve(dshHome)
  const entries = []
  let fileCount = 0
  for (const dir of monitoredDirs) {
    const files = await collectFiles(path.join(base, dir))
    for (const file of files) {
      fileCount += 1
      if (fileCount > MAX_SCAN_FILES) {
        throw new SourceIdleError('source_idle_scan_limit', `源端 DSH 数据文件超过 ${MAX_SCAN_FILES} 个，无法完成安静窗口检查。`)
      }
      let info
      try {
        info = await stat(file)
      } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
      if (!info.isFile()) continue
      entries.push(`${path.relative(base, file)}:${info.size}:${info.mtimeMs}`)
    }
  }
  entries.sort()
  return {
    signature: entries.join('|'),
    fileCount: entries.length,
    directories: [...monitoredDirs],
  }
}

/**
 * Wait until the DSH data snapshot stays unchanged for quietMs. A change
 * during the window resets the quiet timer; timeout returns idle=false.
 */
export async function checkSourceIdle({
  dshHome,
  quietMs = 5000,
  timeoutMs = 60000,
  pollMs = 500,
  snapshot = snapshotDshActivity,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  const quiet = Number.isFinite(quietMs) && quietMs > 0 ? Math.min(Math.round(quietMs), 10 * 60 * 1000) : 0
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.round(timeoutMs), 30 * 60 * 1000) : 60000
  const poll = Number.isFinite(pollMs) && pollMs > 0 ? Math.min(Math.round(pollMs), 5000) : 500
  if (quiet === 0) {
    return { idle: true, skipped: true, quietMs: 0, fileCount: null, observedChanges: 0, polls: 0, reason: '安静窗口为 0，已显式跳过' }
  }
  const started = now()
  let baseline = await snapshot({ dshHome })
  let quietStarted = now()
  let observedChanges = 0
  let polls = 0
  while (true) {
    const currentTime = now()
    if (currentTime - quietStarted >= quiet) {
      return {
        idle: true,
        skipped: false,
        quietMs: quiet,
        fileCount: baseline.fileCount,
        observedChanges,
        polls,
      }
    }
    if (currentTime - started >= timeout) {
      return {
        idle: false,
        skipped: false,
        quietMs: quiet,
        fileCount: baseline.fileCount,
        observedChanges,
        polls,
      }
    }
    await sleep(Math.min(poll, Math.max(1, quiet - (currentTime - quietStarted))))
    const current = await snapshot({ dshHome })
    polls += 1
    if (current.signature !== baseline.signature) {
      observedChanges += 1
      baseline = current
      quietStarted = now()
    }
  }
}
