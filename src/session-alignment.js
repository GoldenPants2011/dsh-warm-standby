import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { decodeZstdFrame, isSingleHeaderLine, scanZstdFrames } from './zstd-frames.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }
const DRIVE_ROOT = /^[A-Za-z]:\\$/
// Raise this whenever path rewrite behavior changes in a way that must be
// re-applied to already aligned target sessions.
export const SESSION_REWRITE_VERSION = 2

function blocker(code, message) {
  return { code, message, scope: 'target' }
}

function warning(code, message) {
  return { code, message, scope: 'target' }
}

function stripTrailingSeparators(value) {
  let result = value.replace(/\//g, '\\')
  while (result.length > 1 && result.endsWith('\\') && !DRIVE_ROOT.test(result)) {
    result = result.slice(0, -1)
  }
  return result
}

function pathUnderRoot(value, root) {
  if (typeof value !== 'string' || typeof root !== 'string') return null
  const normalizedValue = value.replace(/\//g, '\\')
  const normalizedRoot = stripTrailingSeparators(root)
  const lowerValue = normalizedValue.toLowerCase()
  const lowerRoot = normalizedRoot.toLowerCase()
  if (lowerValue === lowerRoot) return ''
  if (!lowerValue.startsWith(`${lowerRoot}\\`)) return null
  return normalizedValue.slice(normalizedRoot.length)
}

/**
 * DSH stores sessions in groups whose names encode the workspace root. This
 * mirrors the observed encoding: drive colon removed, separators to '-', and
 * non-ASCII UTF-16 code units rendered as '~HEX'.
 */
export function encodeWorkspaceGroup(workspacePath) {
  let out = ''
  for (let index = 0; index < workspacePath.length; index += 1) {
    const char = workspacePath[index]
    const code = workspacePath.charCodeAt(index)
    if (char === ':') continue
    if (char === '\\' || char === '/') out += '-'
    else if (code > 0x7e || code < 0x20) out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
    else out += char
  }
  return `--${out}--`
}

function buildRoots(mappingView, manifestWorkspaces, onlyUsable) {
  const mappingById = new Map((mappingView?.workspaces ?? []).map(item => [item.workspaceId, item]))
  const roots = []
  for (const workspace of manifestWorkspaces) {
    if (!workspace || typeof workspace.id !== 'string' || typeof workspace.path !== 'string') continue
    const mapping = mappingById.get(workspace.id)
    const excluded = mapping?.mode === 'excluded'
    const usable = mapping
      && (mapping.mode === 'mapped' || mapping.mode === 'identity')
      && typeof mapping.targetPath === 'string'
      && mapping.targetPath
    if (onlyUsable && !usable) continue
    roots.push({
      workspaceId: workspace.id,
      title: workspace.title ?? workspace.id,
      sourcePath: stripTrailingSeparators(workspace.path),
      targetPath: usable ? stripTrailingSeparators(mapping.targetPath) : null,
      usable: Boolean(usable),
      excluded: Boolean(excluded),
    })
  }
  return roots.sort((a, b) => b.sourcePath.length - a.sourcePath.length)
}

/** All usable workspace root mappings whose target path actually changes. */
export function buildRewriteRoots(mappingView) {
  return (mappingView?.workspaces ?? [])
    .filter(item => item
      && (item.mode === 'mapped' || item.mode === 'identity')
      && typeof item.sourcePath === 'string' && item.sourcePath
      && typeof item.targetPath === 'string' && item.targetPath)
    .map(item => ({
      sourcePath: stripTrailingSeparators(item.sourcePath),
      targetPath: stripTrailingSeparators(item.targetPath),
    }))
    .filter(item => item.sourcePath.toLowerCase() !== item.targetPath.toLowerCase())
    .sort((a, b) => b.sourcePath.length - a.sourcePath.length)
}

function matchRoot(value, roots) {
  for (const root of roots) {
    const suffix = pathUnderRoot(value, root.sourcePath)
    if (suffix !== null) return { root, suffix }
  }
  return null
}

function joinTarget(rootPath, suffix) {
  const base = stripTrailingSeparators(rootPath)
  if (!suffix) return base
  if (base.endsWith('\\')) return `${base.slice(0, -1)}${suffix}`
  return `${base}${suffix}`
}

/**
 * Build a non-destructive alignment plan. It classifies every staged session
 * and reports the cwd rewrites and session-group moves that activation would
 * need, without touching staging or active DSH data.
 */
export function buildSessionAlignmentPlan({ stagingState, mappingView }) {
  const manifest = stagingState?.manifest
  const sessions = Array.isArray(manifest?.sessions?.items) ? manifest.sessions.items : []
  const manifestWorkspaces = Array.isArray(manifest?.workspace?.workspaces)
    ? manifest.workspace.workspaces
    : []
  const knownRoots = buildRoots(mappingView, manifestWorkspaces, false)
  const usableRoots = buildRoots(mappingView, manifestWorkspaces, true)

  const groupTargets = new Map()
  for (const root of usableRoots) {
    const group = encodeWorkspaceGroup(root.targetPath)
    if (!groupTargets.has(group)) groupTargets.set(group, [])
    groupTargets.get(group).push(root)
  }
  const duplicateTargetGroups = [...groupTargets.values()].filter(list => list.length > 1)

  const blockers = []
  const warnings = []
  let alignedSessions = 0
  let mappingIncomplete = 0
  let unmappedAttached = 0
  let orphanSessions = 0
  let missingCwd = 0
  let groupMismatches = 0
  let cwdRewrites = 0
  let groupMoves = 0
  let pending = 0
  let excludedWorkspaceSessions = 0
  const items = []

  for (const session of sessions) {
    const relativePath = typeof session?.relativePath === 'string' ? session.relativePath : null
    const sessionFile = relativePath ? relativePath.split('/').pop() : (session?.sessionFile ?? null)
    const headerId = typeof session?.header?.id === 'string' ? session.header.id : session?.id ?? null
    const directoryName = relativePath ? relativePath.split('/')[2] ?? session?.id : session?.id ?? null
    const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : null
    const parentSession = typeof session?.header?.parentSession === 'string'
      ? session.header.parentSession
      : null
    if (!cwd) {
      missingCwd += 1
      items.push({ id: session.id, relativePath, sessionFile, headerId, parentSession, status: 'missing_cwd' })
      continue
    }
    const known = matchRoot(cwd, knownRoots)
    if (!known) {
      const attached = Array.isArray(session.workspaceTitles) && session.workspaceTitles.length > 0
      if (attached) unmappedAttached += 1
      else orphanSessions += 1
      items.push({
        id: session.id,
        relativePath,
        sessionFile,
        headerId,
        cwd,
        parentSession,
        status: attached ? 'unmapped_attached' : 'orphan',
      })
      continue
    }
    if (known.root.excluded) {
      excludedWorkspaceSessions += 1
      items.push({
        id: session.id,
        relativePath,
        sessionFile,
        headerId,
        cwd,
        parentSession,
        status: 'excluded_workspace',
        workspaceId: known.root.workspaceId,
      })
      continue
    }
    if (!known.root.usable) {
      mappingIncomplete += 1
      items.push({
        id: session.id,
        relativePath,
        sessionFile,
        headerId,
        cwd,
        parentSession,
        status: 'mapping_incomplete',
        workspaceId: known.root.workspaceId,
      })
      continue
    }
    const expectedSourceGroup = encodeWorkspaceGroup(known.root.sourcePath)
    if (session.group !== expectedSourceGroup) {
      groupMismatches += 1
      items.push({
        id: session.id,
        relativePath,
        sessionFile,
        headerId,
        cwd,
        parentSession,
        status: 'group_mismatch',
        workspaceId: known.root.workspaceId,
      })
      continue
    }
    const targetCwd = joinTarget(known.root.targetPath, known.suffix)
    const targetGroup = encodeWorkspaceGroup(known.root.targetPath)
    const targetRelativePath = directoryName && sessionFile
      ? `sessions/${targetGroup}/${directoryName}/${sessionFile}`
      : null
    alignedSessions += 1
    if (targetCwd !== cwd) {
      cwdRewrites += 1
      pending += 1
    }
    if (targetGroup !== session.group) {
      groupMoves += 1
      pending += 1
    }
    items.push({
      id: session.id,
      relativePath,
      sessionFile,
      headerId,
      cwd,
      parentSession,
      targetCwd,
      group: session.group,
      targetGroup,
      targetRelativePath,
      needsCwdRewrite: targetCwd !== cwd,
      needsGroupMove: targetGroup !== session.group,
      completeFrames: Number.isInteger(session.completeFrames) ? session.completeFrames : 0,
      completeBytes: Number.isInteger(session.completeBytes) ? session.completeBytes : 0,
      workspaceId: known.root.workspaceId,
      status: 'aligned',
    })
  }

  // Only sessions that are not otherwise included may be excluded silently.
  // A parent/child link to a session that stays in standby is a blocker.
  const normalizeId = value => typeof value === 'string' ? value.replace(/^session-/, '') : null
  const keptIds = new Set()
  const keptParentRefs = new Set()
  const excludedItems = []
  for (const item of items) {
    if (item.status === 'orphan' || item.status === 'excluded_workspace') {
      excludedItems.push(item)
      continue
    }
    const id = normalizeId(item.headerId ?? item.id)
    if (id) keptIds.add(id)
    const parent = normalizeId(item.parentSession)
    if (parent) keptParentRefs.add(parent)
  }
  let linkedExcluded = 0
  let linkedOrphans = 0
  let linkedWorkspaceSessions = 0
  for (const item of excludedItems) {
    const id = normalizeId(item.headerId ?? item.id)
    const parent = normalizeId(item.parentSession)
    const linked = (id && keptParentRefs.has(id)) || (parent && keptIds.has(parent))
    if (!linked) {
      if (item.status === 'orphan') item.status = 'excluded_orphan'
      continue
    }
    item.status = 'excluded_linked'
    linkedExcluded += 1
    if (item.workspaceId) linkedWorkspaceSessions += 1
    else linkedOrphans += 1
  }
  const excludedOrphans = orphanSessions - linkedOrphans
  const excludedWorkspaceSessionCount = excludedWorkspaceSessions - linkedWorkspaceSessions

  if (mappingIncomplete > 0) {
    blockers.push(blocker(
      'target_session_mapping_incomplete',
      `有 ${mappingIncomplete} 个会话因工作区映射未配置/目标目录不可用而无法改写 cwd。`,
    ))
  }
  if (missingCwd > 0) {
    blockers.push(blocker(
      'target_session_cwd_missing',
      `有 ${missingCwd} 个会话缺少 header.cwd，无法按工作区路径映射改写。`,
    ))
  }
  if (unmappedAttached > 0) {
    blockers.push(blocker(
      'target_session_cwd_unmapped',
      `有 ${unmappedAttached} 个已挂接工作区的会话 cwd 不在任何已登记工作区路径下，需要先处理路径映射。`,
    ))
  }
  if (groupMismatches > 0) {
    blockers.push(blocker(
      'target_session_group_unexpected',
      `有 ${groupMismatches} 个会话的存储分组与工作区路径编码不一致，需要先核对会话目录。`,
    ))
  }
  if (duplicateTargetGroups.length > 0) {
    blockers.push(blocker(
      'target_workspace_mapping_duplicate_target',
      `有 ${duplicateTargetGroups.length} 组工作区映射到同一个目标路径；目标工作区必须互不重叠。`,
    ))
  }
  if (linkedExcluded > 0) {
    blockers.push(blocker(
      'target_session_excluded_linked',
      `有 ${linkedExcluded} 个被排除的会话与仍纳入热备的会话存在父子关系，不能静默排除；请调整工作区勾选或处理这些会话后再继续。`,
    ))
  }
  if (excludedOrphans > 0) {
    warnings.push(warning(
      'target_session_orphan_excluded',
      `有 ${excludedOrphans} 个未挂接工作区的历史会话按默认策略排除：不会进入目标端活动 DSH，也不改写内容；源端与暂存保持原样。`,
    ))
  }
  if (excludedWorkspaceSessionCount > 0) {
    warnings.push(warning(
      'target_session_workspace_excluded',
      `有 ${excludedWorkspaceSessionCount} 个会话属于已勾选排除的工作区，将不会进入目标端活动 DSH。`,
    ))
  }

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    items,
    summary: {
      totalSessions: sessions.length,
      alignedSessions,
      mappingIncomplete,
      unmappedAttached,
      orphanSessions,
      missingCwd,
      groupMismatches,
      cwdRewrites,
      groupMoves,
      pendingSessionChanges: pending,
      duplicateTargetGroups: duplicateTargetGroups.length,
      excludedOrphans,
      excludedWorkspaceSessions: excludedWorkspaceSessionCount,
      linkedExcludedSessions: linkedExcluded,
      excludedWorkspaces: (mappingView?.workspaces ?? [])
        .filter(item => item?.mode === 'excluded')
        .length,
    },
  }
}

function rewritePathString(value, roots) {
  for (const root of roots) {
    const suffix = pathUnderRoot(value, root.sourcePath)
    if (suffix === null) continue
    const mapped = joinTarget(root.targetPath, suffix)
    return mapped === value ? null : mapped
  }
  return null
}

function rewriteValue(value, roots, stats) {
  if (Array.isArray(value)) {
    let changed = false
    for (const item of value) {
      if (rewriteValue(item, roots, stats)) changed = true
    }
    return changed
  }
  if (!value || typeof value !== 'object') return false
  let changed = false
  for (const [key, child] of Object.entries(value)) {
    if ((key === 'cwd' || key === 'path') && typeof child === 'string') {
      const mapped = rewritePathString(child, roots)
      if (mapped !== null) {
        value[key] = mapped
        stats.rewrittenFields += 1
        changed = true
      }
    } else if (child && typeof child === 'object') {
      if (rewriteValue(child, roots, stats)) changed = true
    }
  }
  return changed
}

/**
 * Rewrite cwd/path strings in a concatenated Zstd session log, preserving the
 * frame structure and reusing untouched frames. Returns a new buffer.
 */
export function rewriteSessionBuffer(buffer, roots = []) {
  const usableRoots = roots
    .filter(root => typeof root?.sourcePath === 'string' && typeof root?.targetPath === 'string' && root.targetPath)
    .map(root => ({ sourcePath: stripTrailingSeparators(root.sourcePath), targetPath: stripTrailingSeparators(root.targetPath) }))
    .sort((a, b) => b.sourcePath.length - a.sourcePath.length)
  const scan = scanZstdFrames(buffer)
  if (scan.tornStart !== undefined) {
    throw new Error('session has a torn Zstandard frame; refusing to rewrite')
  }
  const stats = { frames: scan.frames.length, changedFrames: 0, rewrittenFields: 0 }
  const output = []
  for (const frame of scan.frames) {
    const plaintext = decodeZstdFrame(buffer.subarray(frame.start, frame.end)).toString('utf8')
    const lines = plaintext.split('\n')
    let frameChanged = false
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (!line.trim()) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        throw new Error(`session frame contains a non-JSON line at frame ${stats.frames}`)
      }
      if (rewriteValue(parsed, usableRoots, stats)) {
        lines[index] = JSON.stringify(parsed)
        frameChanged = true
      }
    }
    if (frameChanged) {
      stats.changedFrames += 1
      output.push(zstdCompressSync(Buffer.from(lines.join('\n'), 'utf8'), CHECKSUM_OPTIONS))
    } else {
      output.push(buffer.subarray(frame.start, frame.end))
    }
  }
  return { buffer: Buffer.concat(output), stats }
}

/** Decode and structurally validate a rewritten session buffer. */
export function validateRewrittenSessionBuffer(buffer, expectedId = null) {
  const scan = scanZstdFrames(buffer)
  if (scan.tornStart !== undefined) {
    throw new Error('rewritten session has a torn Zstandard frame')
  }
  if (!scan.frames.length) throw new Error('rewritten session has no frames')
  let header = null
  let events = 0
  for (let index = 0; index < scan.frames.length; index += 1) {
    const frame = scan.frames[index]
    const plaintext = decodeZstdFrame(buffer.subarray(frame.start, frame.end)).toString('utf8')
    if (index === 0) {
      if (!isSingleHeaderLine(Buffer.from(plaintext, 'utf8'))) {
        throw new Error('rewritten session header frame is not a single header line')
      }
      header = JSON.parse(plaintext.trim())
      if (expectedId && header?.id !== expectedId) {
        throw new Error('rewritten session header id does not match the session directory')
      }
    }
    for (const line of plaintext.split('\n')) {
      if (!line.trim()) continue
      JSON.parse(line)
      if (index > 0) events += 1
    }
  }
  return { frames: scan.frames.length, events, headerId: header?.id ?? null, bytes: buffer.length }
}
