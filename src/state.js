import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const BASELINE_SCHEMA = 'dsh-warm-standby/baseline@1'

export class BaselineError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'BaselineError'
    this.code = code
  }
}

/** Resolve the app's own machine-local state directory; never write inside DSH data. */
export function resolveStateDir(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  if (typeof env.DSH_STANDBY_STATE_DIR === 'string' && env.DSH_STANDBY_STATE_DIR.trim()) {
    return path.resolve(env.DSH_STANDBY_STATE_DIR)
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
    return path.join(localAppData, 'dsh-warm-standby')
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'dsh-warm-standby')
  }
  return path.join(env.XDG_STATE_HOME || path.join(homeDir, '.local', 'state'), 'dsh-warm-standby')
}

export function baselineFile(stateDir) {
  return path.join(stateDir, 'baseline.json')
}

function validateRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BaselineError('baseline_invalid', '基线文件格式无效。')
  }
  if (value.schema !== BASELINE_SCHEMA) {
    throw new BaselineError('baseline_schema_mismatch', `基线模式版本不受支持：${String(value.schema)}`)
  }
  if (typeof value.recordedAt !== 'string' || !value.manifest || typeof value.manifest !== 'object') {
    throw new BaselineError('baseline_invalid', '基线文件缺少记录时间或清单内容。')
  }
  return value
}

export async function readBaseline(stateDir) {
  const file = baselineFile(stateDir)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new BaselineError('baseline_read_failed', `基线读取失败：${error.message}`, { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new BaselineError('baseline_invalid', `基线不是有效 JSON：${error.message}`, { cause: error })
  }
  return validateRecord(parsed)
}

export async function saveBaseline(stateDir, manifest) {
  const record = {
    schema: BASELINE_SCHEMA,
    recordedAt: new Date().toISOString(),
    manifest,
  }
  await mkdir(stateDir, { recursive: true })
  const file = baselineFile(stateDir)
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8')
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw new BaselineError('baseline_write_failed', `基线写入失败：${error.message}`, { cause: error })
  }
  return record
}

export async function clearBaseline(stateDir) {
  await rm(baselineFile(stateDir), { force: true })
}

/** Small, UI-safe description of a saved baseline. */
export function baselineMetadata(record) {
  if (!record) return { exists: false }
  const manifest = record.manifest
  return {
    exists: true,
    recordedAt: record.recordedAt,
    schema: record.schema,
    dsh: {
      home: manifest.dsh?.home ?? null,
      profile: manifest.dsh?.profile ?? null,
      version: manifest.dsh?.version ?? null,
    },
    sessions: {
      count: manifest.sessions?.count ?? 0,
      totalFrames: manifest.sessions?.totalFrames ?? 0,
      totalBytes: manifest.sessions?.totalBytes ?? 0,
    },
    attachments: {
      counts: manifest.attachments?.counts ?? null,
    },
    workspace: {
      sha256: manifest.workspace?.sha256 ?? null,
    },
    profile: {
      bundleCount: manifest.profile?.bundleCount ?? 0,
      sessionPresets: manifest.profile?.sessionPresets ?? [],
    },
  }
}
