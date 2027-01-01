import { lstat, readdir, stat } from 'node:fs/promises'
import path from 'node:path'

export const WORKSPACE_FILE_PLAN_SCHEMA = 'dsh-warm-standby/workspace-file-plan@1'
export const DEFAULT_MAX_FILES = 2_000_000
export const WORKSPACE_EXCLUSION_POLICY = 'warm-standby-full-mirror-v3'

export const WORKSPACE_EXCLUSION_LABELS = Object.freeze({
  reparse_point: '符号链接或目录联接（不跟随）',
  special_file: '特殊文件（不复制）',
})

const OPTIONAL_DIR_NAME = /^_work$/i

function addCount(target, key, amount = 1) {
  target[key] = (target[key] ?? 0) + amount
}

function emptyExclusionCounts() {
  return {}
}

function pushIssue(issues, code, relativePath) {
  if (issues.length < 50) issues.push({ code, relativePath })
}

async function measureDir(directory, state, relativePrefix, depth = 0) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    pushIssue(state.issues, error.code ?? 'read_error', state.relativePath)
    return
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    const info = await lstat(full).catch(() => null)
    if (!info) continue
    if (info.isSymbolicLink()) {
      addCount(state.excludedCounts, 'reparse_point')
      continue
    }
    if (info.isDirectory()) {
      if (depth >= 80) {
        pushIssue(state.issues, 'max_depth', state.relativePath)
        continue
      }
      await measureDir(full, state, `${relativePrefix}/${entry.name}`, depth + 1)
    } else if (info.isFile()) {
      state.files += 1
      state.bytes += info.size
      if (state.collectFiles) {
        state.filesList.push({
          relativePath: `${relativePrefix}/${entry.name}`,
          sourcePath: full,
          sizeBytes: info.size,
          mtimeMs: info.mtimeMs,
        })
      }
    } else {
      addCount(state.excludedCounts, 'special_file')
    }
  }
}

/**
 * Read-only workspace file plan. Only metadata is read: contents are never
 * opened. Ordinary files, including files ignored by .gitignore, are included;
 * only reparse points and special files are skipped. A top-level `_work`
 * directory remains an explicit opt-in directory. Nothing is transferred here.
 */
export async function scanWorkspaceFiles({
  workspaces = [],
  selectedOptionals = [],
  excludedWorkspaceIds = [],
  maxFiles = DEFAULT_MAX_FILES,
  collectFiles = false,
  onProgress = null,
} = {}) {
  const startedAt = Date.now()
  const excludedSet = new Set(excludedWorkspaceIds)
  const selectedSet = new Set(selectedOptionals)
  const issues = []
  const items = []
  const totals = {
    workspaces: 0,
    excludedWorkspaces: 0,
    includedFiles: 0,
    includedBytes: 0,
    optionalDirectories: 0,
    optionalFiles: 0,
    optionalBytes: 0,
    selectedOptionalDirectories: 0,
    selectedOptionalFiles: 0,
    selectedOptionalBytes: 0,
    excludedCounts: emptyExclusionCounts(),
  }

  for (let workspaceIndex = 0; workspaceIndex < workspaces.length; workspaceIndex += 1) {
    const workspace = workspaces[workspaceIndex]
    if (!workspace || typeof workspace.id !== 'string') continue
    const title = typeof workspace.title === 'string' && workspace.title ? workspace.title : '（未命名工作区）'
    onProgress?.({
      phase: 'workspaces',
      message: `盘点工作区：${title}（已计入 ${totals.includedFiles} 个文件）`,
      completed: workspaceIndex,
      total: workspaces.length,
      unit: 'workspaces',
    })
    if (excludedSet.has(workspace.id)) {
      totals.excludedWorkspaces += 1
      items.push({ workspaceId: workspace.id, title, sourcePath: workspace.path ?? null, excluded: true })
      continue
    }
    const root = typeof workspace.path === 'string' ? workspace.path : null
    const item = {
      workspaceId: workspace.id,
      title,
      sourcePath: root,
      excluded: false,
      includedFiles: 0,
      includedBytes: 0,
      optionalDirectories: [],
      ...(collectFiles ? { files: [] } : {}),
      excludedCounts: emptyExclusionCounts(),
      issues: [],
    }
    let rootInfo = null
    try {
      rootInfo = root ? await stat(root) : null
    } catch (error) {
      pushIssue(item.issues, error.code ?? 'read_error', '.')
    }
    if (!rootInfo?.isDirectory()) {
      if (rootInfo) pushIssue(item.issues, 'workspace_not_directory', '.')
      totals.workspaces += 1
      items.push(item)
      continue
    }
    totals.workspaces += 1
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      pushIssue(item.issues, error.code ?? 'read_error', '.')
      items.push(item)
      continue
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const full = path.join(root, entry.name)
      const info = await lstat(full).catch(() => null)
      if (!info) continue
      if (info.isSymbolicLink()) {
        addCount(item.excludedCounts, 'reparse_point')
        continue
      }
      if (info.isDirectory()) {
        const state = {
          files: 0,
          bytes: 0,
          excludedCounts: emptyExclusionCounts(),
          excludedFiles: 0,
          issues: item.issues,
          relativePath: entry.name,
          collectFiles,
          filesList: [],
        }
        await measureDir(full, state, entry.name)
        for (const [key, value] of Object.entries(state.excludedCounts)) {
          addCount(item.excludedCounts, key, value)
        }
        const optional = OPTIONAL_DIR_NAME.test(entry.name)
        const key = `${workspace.id}::${entry.name}`
        const selected = !optional || selectedSet.has(key)
        if (optional) {
          const optionalEntry = {
            key,
            name: entry.name,
            files: state.files,
            bytes: state.bytes,
            reason: 'work_directory',
            selected,
          }
          item.optionalDirectories.push(optionalEntry)
          totals.optionalDirectories += 1
          totals.optionalFiles += state.files
          totals.optionalBytes += state.bytes
          if (selected) {
            totals.selectedOptionalDirectories += 1
            totals.selectedOptionalFiles += state.files
            totals.selectedOptionalBytes += state.bytes
          }
        }
        if (selected) {
          item.includedFiles += state.files
          item.includedBytes += state.bytes
          if (collectFiles) item.files.push(...state.filesList)
        }
      } else if (info.isFile()) {
        item.includedFiles += 1
        item.includedBytes += info.size
        if (collectFiles) {
          item.files.push({
            relativePath: entry.name,
            sourcePath: full,
            sizeBytes: info.size,
            mtimeMs: info.mtimeMs,
          })
        }
      } else {
        addCount(item.excludedCounts, 'special_file')
      }
    }
    totals.includedFiles += item.includedFiles
    totals.includedBytes += item.includedBytes
    for (const [key, value] of Object.entries(item.excludedCounts)) {
      addCount(totals.excludedCounts, key, value)
    }
    for (const issue of item.issues) {
      if (issues.length < 50) issues.push({ workspaceId: workspace.id, ...issue })
    }
    onProgress?.({
      phase: 'workspaces',
      message: `已盘点：${title}（${item.includedFiles} 个文件）`,
      completed: workspaceIndex + 1,
      total: workspaces.length,
      unit: 'workspaces',
    })
    items.push(item)
  }
  onProgress?.({
    phase: 'workspaces',
    message: `工作区盘点完成（${totals.includedFiles} 个文件）`,
    completed: workspaces.length,
    total: workspaces.length,
    unit: 'workspaces',
  })
  const fileLimitExceeded = totals.includedFiles > maxFiles
  return {
    schema: WORKSPACE_FILE_PLAN_SCHEMA,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    policy: {
      name: WORKSPACE_EXCLUSION_POLICY,
      maxFiles,
      exclusionLabels: WORKSPACE_EXCLUSION_LABELS,
      note: '完整镜像热备：包含被 .gitignore 忽略的依赖、构建产物、缓存及凭据/私钥；只跳过符号链接/目录联接与特殊文件；可选 _work 默认不选。',
    },
    ok: !fileLimitExceeded && issues.length === 0,
    fileLimitExceeded,
    workspaces: items,
    totals,
    issues,
  }
}
