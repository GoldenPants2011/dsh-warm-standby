import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import path from 'node:path'

export const INCREMENTAL_SCHEMA = 'dsh-warm-standby/incremental@1'

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function hashFilePrefix(file, length) {
  if (length === 0) return sha256(Buffer.alloc(0))
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(file, { start: 0, end: length - 1 })) {
    hash.update(chunk)
    bytes += chunk.length
  }
  if (bytes !== length) throw new Error(`prefix is shorter than expected: ${bytes} < ${length}`)
  return hash.digest('hex')
}

function objectKey(item) {
  return `${item.kind}\0${item.digest}`
}

function aliasKey(item) {
  return `${item.digest}\0${item.name}`
}

function summarySession(item) {
  return {
    id: item.id,
    relativePath: item.relativePath,
    workspaceTitles: item.workspaceTitles ?? [],
    completeFrames: item.completeFrames ?? 0,
    completeBytes: item.completeBytes ?? 0,
    modifiedAt: item.modifiedAt ?? null,
  }
}

function summaryObject(item) {
  return {
    kind: item.kind,
    digest: item.digest,
    sizeBytes: item.sizeBytes,
    relativePath: item.relativePath,
  }
}

function summaryAlias(item) {
  return {
    digest: item.digest,
    name: item.name,
    relativePath: item.relativePath,
  }
}

function compareBundles(previousItems, currentItems, includeSource = true) {
  const previous = new Map(previousItems.map(item => [item.name, item]))
  const current = new Map(currentItems.map(item => [item.name, item]))
  const added = []
  const removed = []
  const changed = []
  for (const [name, item] of current) {
    const old = previous.get(name)
    if (!old) {
      added.push({ name, installedVersion: item.installedVersion ?? null, source: item.source ?? null })
      continue
    }
    if (old.installedVersion !== item.installedVersion || (includeSource && old.source !== item.source)) {
      changed.push({
        name,
        previousInstalledVersion: old.installedVersion ?? null,
        installedVersion: item.installedVersion ?? null,
        previousSource: old.source ?? null,
        source: item.source ?? null,
      })
    }
  }
  for (const [name, item] of previous) {
    if (!current.has(name)) {
      removed.push({ name, installedVersion: item.installedVersion ?? null, source: item.source ?? null })
    }
  }
  return { added, removed, changed }
}

function compareWorkspaces(previous, current) {
  const previousById = new Map((previous.workspace?.workspaces ?? []).map(item => [item.id, item]))
  const currentById = new Map((current.workspace?.workspaces ?? []).map(item => [item.id, item]))
  const added = []
  const removed = []
  const changed = []
  for (const [id, item] of currentById) {
    const old = previousById.get(id)
    if (!old) {
      added.push({ id, title: item.title, path: item.path })
      continue
    }
    const changedFields = []
    if ((old.title ?? null) !== (item.title ?? null)) changedFields.push('title')
    if ((old.path ?? null) !== (item.path ?? null)) changedFields.push('path')
    if (JSON.stringify(old.sessionIds ?? []) !== JSON.stringify(item.sessionIds ?? [])) changedFields.push('sessionIds')
    if (Boolean(old.isDefault) !== Boolean(item.isDefault)) changedFields.push('isDefault')
    if (changedFields.length > 0) {
      changed.push({
        id,
        title: item.title,
        changedFields,
        previous: { title: old.title ?? null, path: old.path ?? null, sessionIds: old.sessionIds ?? [] },
        current: { title: item.title ?? null, path: item.path ?? null, sessionIds: item.sessionIds ?? [] },
      })
    }
  }
  for (const [id, item] of previousById) {
    if (!currentById.has(id)) removed.push({ id, title: item.title, path: item.path })
  }
  return {
    changed: (previous.workspace?.sha256 ?? null) !== (current.workspace?.sha256 ?? null),
    previousSha256: previous.workspace?.sha256 ?? null,
    currentSha256: current.workspace?.sha256 ?? null,
    defaultChanged: (previous.workspace?.defaultWorkspaceId ?? null) !== (current.workspace?.defaultWorkspaceId ?? null),
    previousDefaultWorkspaceId: previous.workspace?.defaultWorkspaceId ?? null,
    currentDefaultWorkspaceId: current.workspace?.defaultWorkspaceId ?? null,
    added,
    removed,
    changedEntries: changed,
  }
}

function emptyDiff(baselineRecordedAt, message = null) {
  return {
    schema: INCREMENTAL_SCHEMA,
    comparedAt: new Date().toISOString(),
    baselineRecordedAt,
    compatible: false,
    ready: false,
    message,
    summary: {
      changed: false,
      needsTransfer: false,
      transferBytes: 0,
      blockedCount: 0,
      sessions: { added: 0, appended: 0, replaced: 0, removed: 0, tailPending: 0, blocked: 0, unchanged: 0, addedFrames: 0, bytesToCopy: 0 },
      attachments: { addedObjects: 0, removedObjects: 0, addedAliases: 0, removedAliases: 0, invalidObjects: 0, invalidAliases: 0, bytesToAdd: 0, unchangedObjects: 0, unchangedAliases: 0 },
      workspaceChanged: false,
      profileChanged: false,
    },
    sessions: {
      added: [],
      appended: [],
      replaced: [],
      removed: [],
      tailPending: [],
      blocked: [],
    },
    attachments: {
      addedObjects: [],
      removedObjects: [],
      addedAliases: [],
      removedAliases: [],
      invalidObjects: [],
      invalidAliases: [],
    },
    workspace: null,
    profile: null,
    issues: [],
  }
}

/**
 * Compare a freshly generated manifest against an earlier local baseline.
 * Session appends are only declared when the current file still has the
 * baseline's exact complete prefix; otherwise the whole session file is
 * marked for replacement. This function only reads the source prefix.
 */
export async function compareManifestToBaseline({ current, baseline, allowRoleSwitchBaseline = false }) {
  const previous = baseline.manifest
  if (previous.schema !== current.schema) {
    return emptyDiff(baseline.recordedAt, '基线清单模式版本与当前清单不一致；请清除并重新记录基线。')
  }
  // A role-switch mirror was produced on the other node. Once the cache is
  // adopted by the new active node its dsh.home/profile naturally differ, but
  // sessions are still identified by stable id + verified frame prefix and
  // attachment/workspace objects by content digest. Only explicitly reusable
  // baselines may cross that boundary.
  const compatible = allowRoleSwitchBaseline === true
    || (previous.dsh?.home === current.dsh?.home
      && previous.dsh?.profile === current.dsh?.profile)
  if (!compatible) {
    return emptyDiff(baseline.recordedAt, '基线记录的 DSH 数据目录或 profile 与当前源端不一致，且基线不可跨角色复用；请清除并重新记录基线。')
  }

  const issues = []
  const previousSessions = new Map(previous.sessions.items.map(item => [item.id, item]))
  const currentSessions = new Map(current.sessions.items.map(item => [item.id, item]))
  const sessions = {
    added: [],
    appended: [],
    replaced: [],
    removed: [],
    tailPending: [],
    blocked: [],
    unchanged: 0,
  }

  for (const session of current.sessions.items) {
    const old = previousSessions.get(session.id)
    if (!session.valid) {
      sessions.blocked.push({ ...summarySession(session), reason: '当前会话清单格式无效' })
      continue
    }
    if (!session.stable) {
      sessions.blocked.push({ ...summarySession(session), reason: '当前会话在读取期间仍在变化' })
      continue
    }
    if (!old) {
      sessions.added.push(summarySession(session))
      continue
    }
    if (session.wholeSha256 === old.wholeSha256
      && session.completeFrames === old.completeFrames
      && session.completeBytes === old.completeBytes) {
      sessions.unchanged += 1
      continue
    }

    let prefixVerified = false
    if (old.completeBytes > 0 && session.completeBytes >= old.completeBytes) {
      try {
        const prefixHash = await hashFilePrefix(
          path.join(current.dsh.home, session.relativePath),
          old.completeBytes,
        )
        prefixVerified = prefixHash === old.prefixSha256
      } catch (error) {
        issues.push({
          scope: 'incremental',
          code: 'session_prefix_check_failed',
          level: 'error',
          message: `会话 ${session.id} 的基线前缀核对失败：${error.message}`,
        })
      }
    }

    if (prefixVerified) {
      if (session.completeBytes > old.completeBytes && session.completeFrames > old.completeFrames) {
        sessions.appended.push({
          id: session.id,
          relativePath: session.relativePath,
          workspaceTitles: session.workspaceTitles ?? [],
          modifiedAt: session.modifiedAt ?? null,
          previousCompleteFrames: old.completeFrames,
          previousCompleteBytes: old.completeBytes,
          currentCompleteFrames: session.completeFrames,
          currentCompleteBytes: session.completeBytes,
          fromByte: old.completeBytes,
          toByte: session.completeBytes,
          addedFrames: session.completeFrames - old.completeFrames,
          addedBytes: session.completeBytes - old.completeBytes,
          prefixVerified: true,
        })
      } else if (session.completeBytes === old.completeBytes
        && session.completeFrames === old.completeFrames
        && session.tornTailBytes !== old.tornTailBytes) {
        sessions.tailPending.push({
          id: session.id,
          relativePath: session.relativePath,
          workspaceTitles: session.workspaceTitles ?? [],
          modifiedAt: session.modifiedAt ?? null,
          completeFrames: session.completeFrames,
          completeBytes: session.completeBytes,
          previousTornTailBytes: old.tornTailBytes,
          currentTornTailBytes: session.tornTailBytes,
          prefixVerified: true,
        })
      } else {
        sessions.replaced.push({
          ...summarySession(session),
          previousCompleteFrames: old.completeFrames,
          previousCompleteBytes: old.completeBytes,
          previousTornTailBytes: old.tornTailBytes,
          prefixVerified: true,
          reason: '完整帧或未完成尾布局变化，需要整文件复制',
        })
      }
    } else {
      sessions.replaced.push({
        ...summarySession(session),
        previousCompleteFrames: old.completeFrames,
        previousCompleteBytes: old.completeBytes,
        previousTornTailBytes: old.tornTailBytes,
        prefixVerified: false,
        reason: old.completeBytes === 0
          ? '基线没有完整前缀'
          : (session.completeBytes < old.completeBytes
              ? '会话文件比基线短'
              : '基线完整前缀哈希已变化，需要整文件复制'),
      })
    }
  }

  for (const old of previous.sessions.items) {
    if (!currentSessions.has(old.id)) {
      sessions.removed.push({
        id: old.id,
        relativePath: old.relativePath,
        workspaceTitles: old.workspaceTitles ?? [],
        modifiedAt: old.modifiedAt ?? null,
        previousCompleteFrames: old.completeFrames ?? 0,
        previousCompleteBytes: old.completeBytes ?? 0,
      })
    }
  }

  const previousObjects = new Map(previous.attachments.objects.map(item => [objectKey(item), item]))
  const currentObjects = new Map(current.attachments.objects.map(item => [objectKey(item), item]))
  const attachments = {
    addedObjects: [],
    removedObjects: [],
    addedAliases: [],
    removedAliases: [],
    invalidObjects: [],
    invalidAliases: [],
    unchangedObjects: 0,
    unchangedAliases: 0,
  }
  for (const [key, item] of currentObjects) {
    if (!item.verified) {
      attachments.invalidObjects.push({ ...summaryObject(item), actualSha256: item.actualSha256 ?? null })
      continue
    }
    if (!previousObjects.has(key)) attachments.addedObjects.push(summaryObject(item))
    else attachments.unchangedObjects += 1
  }
  for (const [key, item] of previousObjects) {
    if (!currentObjects.has(key)) attachments.removedObjects.push(summaryObject(item))
  }

  const previousAliases = new Map(previous.attachments.aliases.map(item => [aliasKey(item), item]))
  const currentAliases = new Map(current.attachments.aliases.map(item => [aliasKey(item), item]))
  for (const [key, item] of currentAliases) {
    if (!item.valid) {
      attachments.invalidAliases.push({ ...summaryAlias(item), reason: '规范文件对象缺失、无效或大小不一致' })
      continue
    }
    if (!previousAliases.has(key)) attachments.addedAliases.push(summaryAlias(item))
    else attachments.unchangedAliases += 1
  }
  for (const [key, item] of previousAliases) {
    if (!currentAliases.has(key)) attachments.removedAliases.push(summaryAlias(item))
  }

  const workspace = compareWorkspaces(previous, current)
  const bundleComparison = compareBundles(previous.profile.bundles ?? [], current.profile.bundles ?? [])
  const extraComparison = compareBundles(previous.profile.extraDependencies ?? [], current.profile.extraDependencies ?? [])
  const previousPresets = new Set(previous.profile.sessionPresets ?? [])
  const currentPresets = new Set(current.profile.sessionPresets ?? [])
  const profile = {
    changed: false,
    dshVersion: { changed: previous.dsh.version !== current.dsh.version, previous: previous.dsh.version ?? null, current: current.dsh.version ?? null },
    bundles: bundleComparison,
    extraDependencies: extraComparison,
    sessionPresets: {
      added: [...currentPresets].filter(item => !previousPresets.has(item)).sort(),
      removed: [...previousPresets].filter(item => !currentPresets.has(item)).sort(),
    },
  }
  profile.changed = profile.dshVersion.changed
    || bundleComparison.added.length > 0 || bundleComparison.removed.length > 0 || bundleComparison.changed.length > 0
    || extraComparison.added.length > 0 || extraComparison.removed.length > 0 || extraComparison.changed.length > 0
    || profile.sessionPresets.added.length > 0 || profile.sessionPresets.removed.length > 0

  const addedSessionFrames = sessions.added.reduce((sum, item) => sum + item.completeFrames, 0)
    + sessions.appended.reduce((sum, item) => sum + item.addedFrames, 0)
  const sessionBytesToCopy = sessions.added.reduce((sum, item) => sum + item.completeBytes, 0)
    + sessions.appended.reduce((sum, item) => sum + item.addedBytes, 0)
    + sessions.replaced.reduce((sum, item) => sum + item.completeBytes, 0)
  const attachmentBytesToAdd = attachments.addedObjects.reduce((sum, item) => sum + item.sizeBytes, 0)
  const blockedCount = sessions.blocked.length
    + attachments.invalidObjects.length
    + attachments.invalidAliases.length
  const needsTransfer = sessions.added.length > 0
    || sessions.appended.length > 0
    || sessions.replaced.length > 0
    || attachments.addedObjects.length > 0
    || attachments.addedAliases.length > 0
    || workspace.changed
  const changed = needsTransfer
    || blockedCount > 0
    || sessions.removed.length > 0
    || sessions.tailPending.length > 0
    || attachments.removedObjects.length > 0
    || attachments.removedAliases.length > 0
    || profile.changed

  return {
    schema: INCREMENTAL_SCHEMA,
    comparedAt: new Date().toISOString(),
    baselineRecordedAt: baseline.recordedAt,
    compatible: true,
    ready: current.ready === true && blockedCount === 0,
    message: null,
    summary: {
      changed,
      needsTransfer,
      transferBytes: sessionBytesToCopy + attachmentBytesToAdd,
      blockedCount,
      sessions: {
        added: sessions.added.length,
        appended: sessions.appended.length,
        replaced: sessions.replaced.length,
        removed: sessions.removed.length,
        tailPending: sessions.tailPending.length,
        blocked: sessions.blocked.length,
        unchanged: sessions.unchanged,
        addedFrames: addedSessionFrames,
        bytesToCopy: sessionBytesToCopy,
      },
      attachments: {
        addedObjects: attachments.addedObjects.length,
        removedObjects: attachments.removedObjects.length,
        addedAliases: attachments.addedAliases.length,
        removedAliases: attachments.removedAliases.length,
        invalidObjects: attachments.invalidObjects.length,
        invalidAliases: attachments.invalidAliases.length,
        bytesToAdd: attachmentBytesToAdd,
        unchangedObjects: attachments.unchangedObjects,
        unchangedAliases: attachments.unchangedAliases,
      },
      workspaceChanged: workspace.changed,
      profileChanged: profile.changed,
    },
    sessions,
    attachments,
    workspace,
    profile,
    issues: [...(current.issues ?? []), ...issues],
  }
}
