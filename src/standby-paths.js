import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const STANDBY_PATHS_SCHEMA = 'dsh-warm-standby/paths@1'
export const STANDBY_PATHS_FILE = 'paths.json'

export class StandbyPathsError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'StandbyPathsError'
    this.code = code
  }
}

const SOURCE_KEYS = [
  { key: 'logsDir', label: '运行日志目录', relative: 'logs', kind: 'temp' },
]

const TARGET_KEYS = [
  { key: 'stagingDir', label: '目标暂存快照根目录', relative: 'staging', kind: 'temp' },
  { key: 'stagingBatchesDir', label: '暂存批次临时目录', relative: 'staging-batches', kind: 'temp' },
  { key: 'logsDir', label: '运行日志目录', relative: 'logs', kind: 'temp' },
  { key: 'profileStagingDir', label: 'Profile 暂存目录', relative: 'profile-staging', kind: 'temp' },
  { key: 'workspaceFilesStagingDir', label: '工作区文件暂存对象目录', relative: 'workspace-files-staging', kind: 'temp' },
  { key: 'activationPreviewDir', label: '会话改写预览目录', relative: 'activation-preview', kind: 'temp' },
  { key: 'activationBackupsDir', label: '激活前备份目录', relative: 'activation-backups', kind: 'temp' },
]

const NODE_KEYS = [
  ...SOURCE_KEYS,
  ...TARGET_KEYS.filter(item => item.key !== 'logsDir'),
]

export function standbyPathDefinitions(side) {
  if (side === 'node') return NODE_KEYS
  return side === 'target' ? TARGET_KEYS : SOURCE_KEYS
}

function normalize(value) {
  return String(value).replace(/[\\/]+$/, '').toLowerCase()
}

function isDriveRoot(value) {
  return /^[A-Za-z]:[\\/]?$/.test(value) || value === '/' || value === '\\'
}

function validatePath(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new StandbyPathsError('standby_path_invalid', `${label}不能为空。`)
  }
  if (value.includes('\0') || !path.isAbsolute(value)) {
    throw new StandbyPathsError('standby_path_not_absolute', `${label}必须是绝对路径：${value}`)
  }
  if (isDriveRoot(value)) {
    throw new StandbyPathsError('standby_path_is_root', `${label}不能是盘符根目录。`)
  }
  return path.resolve(value)
}

function validateNoOverlap(entries) {
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = normalize(entries[i].path)
      const b = normalize(entries[j].path)
      if (a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`)) {
        throw new StandbyPathsError(
          'standby_path_overlap',
          `热备目录不能相同或互相包含：${entries[i].label} 与 ${entries[j].label}。`,
        )
      }
    }
  }
}

function readConfigSync(stateDir) {
  const file = path.join(path.resolve(stateDir), STANDBY_PATHS_FILE)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { file, config: null }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new StandbyPathsError('standby_paths_invalid', '热备目录配置不是有效 JSON。')
  }
  if (!parsed || parsed.schema !== STANDBY_PATHS_SCHEMA || typeof parsed.paths !== 'object' || parsed.paths === null) {
    throw new StandbyPathsError('standby_paths_invalid', '热备目录配置结构无效。')
  }
  return { file, config: parsed }
}

function buildResolved({ stateDir, side, config, stagingDirOverride }) {
  const definitions = standbyPathDefinitions(side)
  const allowed = new Set(definitions.map(item => item.key))
  const overrides = config?.paths ?? {}
  for (const key of Object.keys(overrides)) {
    if (!allowed.has(key)) throw new StandbyPathsError('standby_path_unknown_key', `未知的热备目录配置项：${key}`)
  }
  const entries = []
  for (const definition of definitions) {
    const defaultPath = path.join(path.resolve(stateDir), definition.relative)
    let value = defaultPath
    let origin = 'default'
    if (typeof overrides[definition.key] === 'string' && overrides[definition.key].trim()) {
      value = validatePath(overrides[definition.key], definition.label)
      origin = 'config'
    }
    if (definition.key === 'stagingDir' && typeof stagingDirOverride === 'string' && stagingDirOverride.trim()) {
      value = validatePath(stagingDirOverride, definition.label)
      origin = 'cli'
    }
    entries.push({
      key: definition.key,
      label: definition.label,
      kind: definition.kind,
      path: value,
      defaultPath,
      origin,
      configured: origin !== 'default',
    })
  }
  validateNoOverlap(entries)
  return {
    schema: STANDBY_PATHS_SCHEMA,
    side,
    stateDir: path.resolve(stateDir),
    configFile: path.join(path.resolve(stateDir), STANDBY_PATHS_FILE),
    entries,
    effective: Object.fromEntries(entries.map(entry => [entry.key, entry.path])),
  }
}

export function describeStandbyPaths(resolved) {
  return {
    schema: resolved.schema,
    side: resolved.side,
    stateDir: resolved.stateDir,
    configFile: resolved.configFile,
    entries: resolved.entries.map(entry => {
      let exists = false
      try {
        exists = statSync(entry.path).isDirectory()
      } catch {}
      return { ...entry, exists }
    }),
  }
}

export function resolveStandbyPaths({ stateDir, side = 'source', stagingDirOverride = null } = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw new StandbyPathsError('state_dir_missing', '状态目录不可用。')
  const { config, file } = readConfigSync(stateDir)
  const resolved = buildResolved({ stateDir, side, config, stagingDirOverride })
  return { ...resolved, configFile: file }
}

export async function saveStandbyPathsConfig({ stateDir, side = 'source', updates = {} } = {}) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new StandbyPathsError('standby_paths_invalid', '热备目录更新需要 paths 对象。')
  }
  const definitions = standbyPathDefinitions(side)
  const allowed = new Set(definitions.map(item => item.key))
  let existing
  try {
    const text = await readFile(path.join(path.resolve(stateDir), STANDBY_PATHS_FILE), 'utf8')
    existing = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      if (error instanceof SyntaxError) throw new StandbyPathsError('standby_paths_invalid', '热备目录配置不是有效 JSON。')
      throw error
    }
    existing = { schema: STANDBY_PATHS_SCHEMA, paths: {} }
  }
  const config = {
    schema: STANDBY_PATHS_SCHEMA,
    paths: { ...(existing?.paths ?? {}) },
  }
  for (const [key, value] of Object.entries(updates)) {
    if (!allowed.has(key)) throw new StandbyPathsError('standby_path_unknown_key', `未知的热备目录配置项：${key}`)
    if (value === null || value === undefined || value === '') {
      delete config.paths[key]
      continue
    }
    const definition = definitions.find(item => item.key === key)
    config.paths[key] = validatePath(value, definition?.label ?? key)
  }
  const resolved = buildResolved({ stateDir, side, config, stagingDirOverride: null })
  const record = {
    schema: STANDBY_PATHS_SCHEMA,
    updatedAt: new Date().toISOString(),
    side,
    paths: config.paths,
  }
  const file = path.join(path.resolve(stateDir), STANDBY_PATHS_FILE)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8')
  try {
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw new StandbyPathsError('standby_paths_write_failed', `热备目录配置写入失败：${error.message}`, { cause: error })
  }
  return buildResolved({ stateDir, side, config, stagingDirOverride: null })
}
