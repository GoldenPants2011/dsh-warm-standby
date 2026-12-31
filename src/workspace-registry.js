import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export class WorkspaceRegistryError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'WorkspaceRegistryError'
    this.code = code
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function blocker(code, message) {
  return { code, message, scope: 'target' }
}

function stripTrailingSeparators(value) {
  let result = value.replace(/\//g, '\\')
  while (result.length > 1 && result.endsWith('\\') && !/^[A-Za-z]:\\$/.test(result)) {
    result = result.slice(0, -1)
  }
  return result
}

function pathUnderRoot(value, root) {
  if (typeof value !== 'string' || typeof root !== 'string') return false
  const normalizedValue = stripTrailingSeparators(value).toLowerCase()
  const normalizedRoot = stripTrailingSeparators(root).toLowerCase()
  if (normalizedRoot.endsWith('\\')) return normalizedValue.startsWith(normalizedRoot)
  return normalizedValue === normalizedRoot || normalizedValue.startsWith(`${normalizedRoot}\\`)
}

function normalizeSessionId(value) {
  return typeof value === 'string' ? value.replace(/^session-/, '') : null
}

/**
 * Apply target workspace paths to a staged workspace registry. This is a pure
 * transformation: the caller decides whether to keep the result in memory or
 * persist it as a preview. Active DSH data is never touched here.
 */
export function rewriteWorkspaceRegistryPaths({ registry, workspaces = [], mappingItems = [], sessions = [] }) {
  if (!isObject(registry) || !isObject(registry.tables)
    || !isObject(registry.tables.workspaces) || !isObject(registry.tables.environments)) {
    return {
      ok: false,
      registry: null,
      blockers: [blocker('workspace_registry_invalid', 'workspace.json 结构缺少 tables.workspaces 或 tables.environments。')],
      summary: { totalWorkspaces: 0, mappedWorkspaces: 0, excludedWorkspaces: 0, unresolvedWorkspaces: 0 },
    }
  }
  const blockers = []
  const mapped = JSON.parse(JSON.stringify(registry))
  const workspaceTable = mapped.tables.workspaces
  const environmentTable = mapped.tables.environments
  const originalWorkspaceCount = Object.keys(workspaceTable).length
  const manifestById = new Map(
    workspaces.filter(item => item && typeof item.id === 'string').map(item => [item.id, item]),
  )
  const mappingById = new Map(
    mappingItems.filter(item => item && typeof item.workspaceId === 'string').map(item => [item.workspaceId, item]),
  )
  const claimedEnvironments = new Map()
  const excludedWorkspaceIds = new Set()
  const excludedWorkspaceTitles = new Map()
  const excludedEnvironmentIds = new Set()
  const excludedSessionIds = new Set()
  const excludedRoots = []
  let mappedCount = 0

  for (const [workspaceId, workspace] of Object.entries(workspaceTable)) {
    const manifestWorkspace = manifestById.get(workspaceId)
    const title = typeof workspace?.title === 'string' && workspace.title
      ? workspace.title
      : (manifestWorkspace?.title ?? workspaceId)
    if (!manifestWorkspace) {
      blockers.push(blocker(
        'workspace_registry_manifest_mismatch',
        `暂存 workspace.json 包含清单中没有的工作区：${title}`,
      ))
      continue
    }
    const mapping = mappingById.get(workspaceId)
    if (mapping?.mode === 'excluded') {
      excludedWorkspaceIds.add(workspaceId)
      excludedWorkspaceTitles.set(workspaceId, title)
      if (typeof workspace?.defaultEnvironmentId === 'string') {
        excludedEnvironmentIds.add(workspace.defaultEnvironmentId)
      }
      if (Array.isArray(workspace?.sessionIds)) {
        for (const sessionId of workspace.sessionIds) {
          const normalized = normalizeSessionId(sessionId)
          if (normalized) excludedSessionIds.add(normalized)
        }
      }
      if (typeof manifestWorkspace.path === 'string' && manifestWorkspace.path) {
        excludedRoots.push(manifestWorkspace.path)
      }
      continue
    }
    if (!mapping || !mapping.targetPath || !['mapped', 'identity'].includes(mapping.mode)) {
      blockers.push(blocker(
        'workspace_registry_mapping_unresolved',
        `工作区“${title}”缺少可用的本机目标路径。`,
      ))
      continue
    }
    const environmentId = workspace?.defaultEnvironmentId
    const environment = environmentTable[environmentId]
    if (!isObject(environment) || !Array.isArray(environment.resources)) {
      blockers.push(blocker(
        'workspace_registry_environment_missing',
        `工作区“${title}”缺少默认环境或资源列表。`,
      ))
      continue
    }
    const directoryResources = environment.resources.filter(resource =>
      isObject(resource) && resource.kind === 'dir')
    if (directoryResources.length !== 1) {
      blockers.push(blocker(
        'workspace_registry_environment_unsupported',
        `工作区“${title}”的环境有 ${directoryResources.length} 个目录资源；当前只支持单目录工作区映射。`,
      ))
      continue
    }
    const expectedSourcePath = typeof manifestWorkspace.path === 'string' ? manifestWorkspace.path : null
    if (expectedSourcePath && directoryResources[0].path !== expectedSourcePath) {
      blockers.push(blocker(
        'workspace_registry_source_path_mismatch',
        `工作区“${title}”在 workspace.json 中的源路径与暂存清单不一致。`,
      ))
      continue
    }
    if (claimedEnvironments.has(environmentId)
      && claimedEnvironments.get(environmentId) !== mapping.targetPath) {
      blockers.push(blocker(
        'workspace_registry_shared_environment',
        `工作区“${title}”与其他工作区共享环境但目标路径不同。`,
      ))
      continue
    }
    claimedEnvironments.set(environmentId, mapping.targetPath)
    directoryResources[0].path = mapping.targetPath
    mappedCount += 1
  }

  const missingInRegistry = [...manifestById.keys()].filter(id => !Object.prototype.hasOwnProperty.call(workspaceTable, id))
  if (missingInRegistry.length > 0) {
    blockers.push(blocker(
      'workspace_registry_manifest_mismatch',
      `暂存 workspace.json 缺少清单中的 ${missingInRegistry.length} 个工作区。`,
    ))
  }

  for (const session of sessions) {
    const cwd = session?.header?.cwd
    if (typeof cwd !== 'string') continue
    if (!excludedRoots.some(root => pathUnderRoot(cwd, root))) continue
    for (const candidate of [session?.header?.id, session?.id]) {
      const normalized = normalizeSessionId(candidate)
      if (normalized) excludedSessionIds.add(normalized)
    }
  }

  if (isObject(mapped.global)) {
    const globalState = mapped.global
    if (Array.isArray(globalState.workspaceIds)) {
      globalState.workspaceIds = globalState.workspaceIds.filter(id => !excludedWorkspaceIds.has(id))
    }
    if (typeof globalState.defaultWorkspaceId === 'string'
      && excludedWorkspaceIds.has(globalState.defaultWorkspaceId)) {
      const title = excludedWorkspaceTitles.get(globalState.defaultWorkspaceId) ?? globalState.defaultWorkspaceId
      blockers.push(blocker(
        'workspace_registry_excluded_default_workspace',
        `默认工作区“${title}”不能排除；请保留默认工作区，或在 DSH 中更改默认工作区后再排除。`,
      ))
    }
    for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
      if (!Array.isArray(globalState[key])) continue
      globalState[key] = globalState[key].filter(value => {
        const normalized = normalizeSessionId(value)
        return !normalized || !excludedSessionIds.has(normalized)
      })
    }
  }

  for (const workspaceId of excludedWorkspaceIds) {
    delete workspaceTable[workspaceId]
  }
  for (const environmentId of excludedEnvironmentIds) {
    const stillReferenced = Object.values(workspaceTable)
      .some(workspace => workspace?.defaultEnvironmentId === environmentId)
    if (!stillReferenced) delete environmentTable[environmentId]
  }
  if (excludedWorkspaceIds.size > 0 && Object.keys(workspaceTable).length === 0) {
    blockers.push(blocker(
      'workspace_registry_no_remaining_workspaces',
      '不能排除全部工作区；至少需要保留一个纳入热备映射的工作区。',
    ))
  }

  const totalWorkspaces = originalWorkspaceCount
  return {
    ok: blockers.length === 0,
    registry: mapped,
    blockers,
    summary: {
      totalWorkspaces,
      mappedWorkspaces: mappedCount,
      excludedWorkspaces: excludedWorkspaceIds.size,
      unresolvedWorkspaces: totalWorkspaces - mappedCount - excludedWorkspaceIds.size,
    },
  }
}

/**
 * Verify the staged workspace registry against the committed staging manifest,
 * then compute the mapped registry in memory. No files are written.
 */
export async function buildWorkspaceRegistryPreview({ receiver, stagingState, mappingView }) {
  if (!receiver || typeof receiver.stagingPath !== 'function') {
    throw new WorkspaceRegistryError('workspace_registry_unavailable', '目标端暂存路径不可用。')
  }
  if (!stagingState?.manifest?.workspace) {
    throw new WorkspaceRegistryError('workspace_registry_manifest_missing', '暂存清单缺少 workspace.json 摘要。')
  }
  const file = receiver.stagingPath('storages/workspace.json')
  let buffer
  try {
    buffer = await readFile(file)
  } catch (error) {
    throw new WorkspaceRegistryError(
      'workspace_registry_file_missing',
      `目标暂存 workspace.json 读取失败：${error.message}`,
      { cause: error },
    )
  }
  const workspace = stagingState.manifest.workspace
  if (Number.isInteger(workspace.sizeBytes) && buffer.length !== workspace.sizeBytes) {
    throw new WorkspaceRegistryError(
      'workspace_registry_size_mismatch',
      '目标暂存 workspace.json 大小与暂存清单不一致。',
    )
  }
  const actualSha256 = createHash('sha256').update(buffer).digest('hex')
  if (typeof workspace.sha256 === 'string' && workspace.sha256 && actualSha256 !== workspace.sha256) {
    throw new WorkspaceRegistryError(
      'workspace_registry_hash_mismatch',
      '目标暂存 workspace.json 哈希与暂存清单不一致。',
    )
  }
  let registry
  try {
    registry = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new WorkspaceRegistryError(
      'workspace_registry_invalid_json',
      `目标暂存 workspace.json 不是有效 JSON：${error.message}`,
      { cause: error },
    )
  }
  const rewrite = rewriteWorkspaceRegistryPaths({
    registry,
    workspaces: Array.isArray(workspace.workspaces) ? workspace.workspaces : [],
    mappingItems: Array.isArray(mappingView?.workspaces) ? mappingView.workspaces : [],
    sessions: Array.isArray(stagingState?.manifest?.sessions?.items)
      ? stagingState.manifest.sessions.items
      : [],
  })
  return {
    ...rewrite,
    sourceSha256: actualSha256,
    bytes: buffer.length,
  }
}
