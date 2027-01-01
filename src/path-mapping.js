import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const PATH_MAPPING_SCHEMA = 'dsh-warm-standby/path-mapping@1'
export const PATH_MAPPING_FILE = 'path-mapping.json'
export const PATH_MAPPING_MODES = Object.freeze({
  mapped: 'mapped',
  mappedMissingTarget: 'mapped_missing_target',
  identity: 'identity',
  unmapped: 'unmapped',
  missingSourcePath: 'missing_source_path',
  excluded: 'excluded',
})

export class PathMappingError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'PathMappingError'
    this.code = code
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeEntries(entries) {
  if (!Array.isArray(entries)) {
    throw new PathMappingError('path_mapping_invalid', '路径映射 entries 必须是数组。')
  }
  const seen = new Set()
  return entries.map(entry => {
    if (!isObject(entry)) {
      throw new PathMappingError('path_mapping_invalid', '路径映射条目必须是对象。')
    }
    if (typeof entry.workspaceId !== 'string' || !entry.workspaceId.trim()) {
      throw new PathMappingError('path_mapping_invalid', '路径映射条目缺少 workspaceId。')
    }
    if (seen.has(entry.workspaceId)) {
      throw new PathMappingError('path_mapping_duplicate', `路径映射包含重复的工作区 ID：${entry.workspaceId}`)
    }
    seen.add(entry.workspaceId)
    const rawTarget = entry.targetPath ?? ''
    if (typeof rawTarget !== 'string') {
      throw new PathMappingError('path_mapping_invalid', '路径映射的 targetPath 必须是字符串。')
    }
    const targetPath = rawTarget.trim()
    if (targetPath && (targetPath.includes('\0') || !path.isAbsolute(targetPath))) {
      throw new PathMappingError('path_mapping_relative_target', `路径映射的目标路径必须是绝对路径：${targetPath}`)
    }
    if (entry.excluded !== undefined && typeof entry.excluded !== 'boolean') {
      throw new PathMappingError('path_mapping_invalid', '路径映射的 excluded 必须是布尔值。')
    }
    return {
      workspaceId: entry.workspaceId,
      ...(typeof entry.title === 'string' ? { title: entry.title } : {}),
      ...(typeof entry.sourcePath === 'string' ? { sourcePath: entry.sourcePath } : {}),
      targetPath,
      excluded: entry.excluded === true,
    }
  })
}

export function parsePathMapping(value) {
  if (!isObject(value)) {
    throw new PathMappingError('path_mapping_invalid', '路径映射配置不是有效对象。')
  }
  if (value.schema !== PATH_MAPPING_SCHEMA) {
    throw new PathMappingError('path_mapping_schema_mismatch', `路径映射模式版本不受支持：${String(value.schema)}`)
  }
  return {
    schema: PATH_MAPPING_SCHEMA,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    entries: normalizeEntries(value.entries ?? []),
  }
}

export function emptyPathMapping(now = new Date()) {
  return {
    schema: PATH_MAPPING_SCHEMA,
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    entries: [],
  }
}

async function directoryExists(target) {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve the staged workspaces to target directories. A configured mapping
 * wins; otherwise an already existing source path is used unchanged. Any
 * missing entry or missing target directory remains visible as a blocker.
 */
export async function resolveWorkspacePathMappings({
  workspaces = [],
  entries = [],
  derivedEntries = [],
  targetExists = directoryExists,
  sourcePathExists = directoryExists,
} = {}) {
  const byWorkspace = new Map(entries.map(entry => [entry.workspaceId, entry]))
  const derivedByWorkspace = new Map(derivedEntries.map(entry => [entry.workspaceId, entry]))
  const items = []
  for (const workspace of workspaces) {
    const workspaceId = typeof workspace?.id === 'string' ? workspace.id : null
    const title = typeof workspace?.title === 'string' && workspace.title
      ? workspace.title
      : '（未命名工作区）'
    const sourcePath = typeof workspace?.path === 'string' && workspace.path
      ? workspace.path
      : null
    const entry = workspaceId ? byWorkspace.get(workspaceId) : null
    const derived = workspaceId ? derivedByWorkspace.get(workspaceId) : null
    const excluded = entry?.excluded === true
    const configuredTargetPath = entry?.targetPath?.trim() || null
    const derivedTargetPath = derived?.targetPath?.trim() || null
    let mode = PATH_MAPPING_MODES.unmapped
    let targetPath = null
    let targetDirectoryExists = null

    if (excluded) {
      mode = PATH_MAPPING_MODES.excluded
    } else if (configuredTargetPath) {
      targetPath = configuredTargetPath
      targetDirectoryExists = await targetExists(targetPath)
      mode = targetDirectoryExists ? PATH_MAPPING_MODES.mapped : PATH_MAPPING_MODES.mappedMissingTarget
    } else if (derivedTargetPath) {
      targetPath = derivedTargetPath
      targetDirectoryExists = await targetExists(targetPath)
      mode = targetDirectoryExists ? PATH_MAPPING_MODES.mapped : PATH_MAPPING_MODES.mappedMissingTarget
    } else if (sourcePath && await sourcePathExists(sourcePath)) {
      targetPath = sourcePath
      targetDirectoryExists = true
      mode = PATH_MAPPING_MODES.identity
    } else if (!sourcePath) {
      mode = PATH_MAPPING_MODES.missingSourcePath
    }

    items.push({
      workspaceId,
      title,
      sourcePath,
      targetPath,
      configuredTargetPath,
      derivedTargetPath,
      // Only suggest a path that the standby machine can actually use: a
      // configured mapping, or an identity mapping whose source directory
      // exists locally. After a promotion the new active node's workspace
      // paths (for example D:\...) usually do not exist on the new standby;
      // prefilling them would point the standby at missing directories.
      prefillTargetPath: configuredTargetPath || derivedTargetPath || targetPath || '',
      mode,
      excluded,
      targetExists: targetDirectoryExists,
    })
  }

  const summary = {
    total: items.length,
    mappedCount: items.filter(item => item.mode === PATH_MAPPING_MODES.mapped).length,
    identityCount: items.filter(item => item.mode === PATH_MAPPING_MODES.identity).length,
    configuredCount: items.filter(item => item.configuredTargetPath).length,
    derivedCount: items.filter(item => item.derivedTargetPath).length,
    unresolvedCount: items.filter(item => [PATH_MAPPING_MODES.unmapped, PATH_MAPPING_MODES.missingSourcePath].includes(item.mode)).length,
    missingTargetCount: items.filter(item => item.mode === PATH_MAPPING_MODES.mappedMissingTarget).length,
    excludedCount: items.filter(item => item.mode === PATH_MAPPING_MODES.excluded).length,
  }
  return { items, summary }
}

/** Workspaces whose local directory this standby already has registered. */
export function deriveLocalTargetPathEntries({ workspaces = [], localWorkspaces = [] } = {}) {
  const localById = new Map()
  for (const item of Array.isArray(localWorkspaces) ? localWorkspaces : []) {
    if (item && typeof item.id === 'string' && item.id
      && typeof item.path === 'string' && item.path.trim()) {
      localById.set(item.id, item.path.trim())
    }
  }
  const entries = []
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    const workspaceId = typeof workspace?.id === 'string' ? workspace.id : null
    const localPath = workspaceId ? localById.get(workspaceId) : null
    if (!workspaceId || !localPath) continue
    entries.push({
      workspaceId,
      title: typeof workspace.title === 'string' ? workspace.title : '',
      sourcePath: typeof workspace.path === 'string' ? workspace.path : '',
      targetPath: localPath,
      excluded: false,
    })
  }
  return entries
}

/**
 * Fill a standby's local workspace paths from its own DSH workspace registry.
 * Workspace ids survive migration, so after a role switch the newly standby
 * node can map each active workspace back to the directory that node already
 * uses for it. Explicit targets and exclusions win; extra entries (for
 * workspaces outside the current active snapshot) are preserved.
 */
export function derivePathMappingEntries({
  workspaces = [],
  entries = [],
  localWorkspaces = [],
} = {}) {
  const derivedById = new Map(
    deriveLocalTargetPathEntries({ workspaces, localWorkspaces }).map(entry => [entry.workspaceId, entry]),
  )
  const existing = Array.isArray(entries) ? entries.filter(entry => entry && typeof entry.workspaceId === 'string') : []
  const previousById = new Map(existing.map(entry => [entry.workspaceId, entry]))
  const merged = []
  const seen = new Set()
  let changed = false
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    const workspaceId = typeof workspace?.id === 'string' ? workspace.id : null
    if (!workspaceId || seen.has(workspaceId)) continue
    seen.add(workspaceId)
    const previous = previousById.get(workspaceId)
    const derived = derivedById.get(workspaceId) ?? null
    if (previous) {
      const next = { ...previous }
      if (typeof workspace.title === 'string' && next.title !== workspace.title) {
        next.title = workspace.title
        changed = true
      }
      if (typeof workspace.path === 'string' && next.sourcePath !== workspace.path) {
        next.sourcePath = workspace.path
        changed = true
      }
      if (!next.excluded && !next.targetPath && derived?.targetPath) {
        next.targetPath = derived.targetPath
        changed = true
      }
      merged.push(next)
    } else if (derived) {
      merged.push({ ...derived })
      changed = true
    }
  }
  for (const entry of existing) {
    if (!seen.has(entry.workspaceId)) merged.push(entry)
  }
  return { entries: merged, changed }
}

export async function loadPathMappingView({
  store,
  stagingState,
  derivedEntries = [],
  targetExists = directoryExists,
  sourcePathExists = directoryExists,
}) {
  let config = null
  if (store) {
    config = await store.readOrNull()
  }
  const workspaces = Array.isArray(stagingState?.manifest?.workspace?.workspaces)
    ? stagingState.manifest.workspace.workspaces
    : []
  const resolution = await resolveWorkspacePathMappings({
    workspaces,
    entries: config?.entries ?? [],
    derivedEntries,
    targetExists,
    sourcePathExists,
  })
  return {
    schema: PATH_MAPPING_SCHEMA,
    configExists: Boolean(config),
    updatedAt: config?.updatedAt ?? null,
    entries: config?.entries ?? [],
    workspaces: resolution.items,
    summary: resolution.summary,
  }
}

export class PathMappingStore {
  constructor({ stateDir }) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) throw new Error('stateDir is required')
    this.stateDir = path.resolve(stateDir)
    this.stateFile = path.join(this.stateDir, PATH_MAPPING_FILE)
    this._ensuring = null
  }

  async readOrNull() {
    let text
    try {
      text = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw new PathMappingError('path_mapping_read_failed', `路径映射配置读取失败：${error.message}`, { cause: error })
    }
    let parsed
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new PathMappingError('path_mapping_invalid', '路径映射配置不是有效 JSON。', { cause: error })
    }
    return parsePathMapping(parsed)
  }

  async ensure() {
    if (!this._ensuring) {
      this._ensuring = (async () => {
        const existing = await this.readOrNull()
        if (existing) return existing
        const initial = emptyPathMapping()
        await this.write({ entries: [] })
        return initial
      })().finally(() => {
        this._ensuring = null
      })
    }
    return this._ensuring
  }

  async write({ entries = [] }) {
    const normalizedEntries = normalizeEntries(entries)
    const record = {
      schema: PATH_MAPPING_SCHEMA,
      updatedAt: new Date().toISOString(),
      entries: normalizedEntries,
    }
    await mkdir(this.stateDir, { recursive: true })
    const temporary = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8')
    try {
      await rename(temporary, this.stateFile)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw new PathMappingError('path_mapping_write_failed', `路径映射配置写入失败：${error.message}`, { cause: error })
    }
    return record
  }
}
