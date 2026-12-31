import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { scanAttachments } from './attachments.js'
import { detectEnvironment } from './environment.js'
import { decodeZstdFrame, isSingleHeaderLine, scanZstdFrames } from './zstd-frames.js'

export const MANIFEST_SCHEMA = 'dsh-warm-standby/inventory-manifest@1'

const HEADER_FIELDS = [
  'type',
  'version',
  'id',
  'createdAt',
  'cwd',
  'parentSession',
  'isSeeded',
  'origin',
  'delegationDepth',
  'agentPreset',
]

export const WHITELIST = Object.freeze({
  included: [
    {
      key: 'sessions',
      label: '会话日志',
      pattern: 'sessions/**/session.v*.jsonl.zstd',
      policy: '只取完整 Zstd 帧；保存已验证前缀的字节数与哈希',
    },
    {
      key: 'attachments',
      label: '附件',
      pattern: 'attachments/v1/{objects,file-objects,files}/**',
      policy: '规范对象按 SHA-256 增量补齐；files 下只重建显示名别名',
    },
    {
      key: 'workspace',
      label: '工作区注册表',
      pattern: 'storages/workspace.json',
      policy: '小 JSON 按原文哈希并原子替换',
    },
  ],
  excluded: [
    {
      key: 'chromium',
      label: 'Chromium 用户数据',
      pattern: '%APPDATA%/**/Chromium data',
      reason: '机器本地数据',
    },
    {
      key: 'cache',
      label: '缓存',
      pattern: 'cache/**, storages/session_projcache/**',
      reason: '可从会话与会话索引重建',
    },
    {
      key: 'dsh-runtimes',
      label: 'DSH 运行时',
      pattern: 'dsh-runtimes/**',
      reason: '目标端预装相同 DSH 版本与运行时',
    },
    {
      key: 'backups',
      label: '备份',
      pattern: 'backups/**, sessions-backup-*',
      reason: '备份不进入待命状态',
    },
    {
      key: 'lan-migration',
      label: '旧迁移状态',
      pattern: 'lan-migration/**',
      reason: '不属于新独立应用状态',
    },
    {
      key: 'side-effects',
      label: '自动恢复、定时、IM、CUA 权限',
      pattern: 'storages/session_auto_resume.json, storages/schedule.json, storages/im_*.json, storages/cua_permissions_*.json, storages/remote_config/**',
      reason: '会在待命端产生副作用',
    },
    {
      key: 'attachment-tmp',
      label: '附件临时目录',
      pattern: 'attachments/v1/tmp/**',
      reason: '尚未发布为规范对象',
    },
    {
      key: 'profile-dependencies',
      label: 'profile 的 node_modules 与本地 link 依赖',
      pattern: 'profiles/*/node_modules/**, package.json 中的 link:/file: 依赖',
      reason: '目标端预装所需插件/preset；候选配置同步另行接入',
    },
  ],
})

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

async function readStableFile(file, attempts = 2) {
  let result
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const before = await stat(file)
    const bytes = await readFile(file)
    const after = await stat(file)
    const stable = before.size === after.size && before.mtimeMs === after.mtimeMs && bytes.length === after.size
    result = { bytes, info: after, stable, attempts: attempt }
    if (stable || attempt === attempts) return result
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  return result
}

function pickHeader(parsed) {
  const header = {}
  for (const field of HEADER_FIELDS) {
    const value = parsed[field]
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      header[field] = value
    }
  }
  return header
}

async function inspectSessionLog(dshHome, session) {
  const base = {
    id: session.id,
    group: session.group,
    relativePath: session.relativePath,
    workspaceTitles: session.workspaceTitles,
    archived: session.archived,
    pinned: session.pinned,
    sessionFile: session.sessionFile,
  }
  const issues = []
  const addIssue = (code, message, level = 'error') => {
    issues.push({ scope: 'session', sessionId: session.id, level, code, message })
  }

  let read
  try {
    read = await readStableFile(path.join(dshHome, session.relativePath))
  } catch (error) {
    addIssue('session_read_failed', `会话日志读取失败：${session.id}（${error.message}）`)
    return {
      ...base,
      valid: false,
      stable: false,
      complete: false,
      sizeBytes: null,
      modifiedAt: session.modifiedAt,
      completeFrames: 0,
      completeBytes: 0,
      tornTailBytes: 0,
      framesWithoutChecksum: 0,
      frameValidationFailures: 0,
      wholeSha256: null,
      prefixSha256: null,
      headerLineValid: false,
      headerJsonValid: false,
      headerIdMatchesDirectory: false,
      header: null,
      issues,
    }
  }

  const { bytes, info, stable } = read
  const sizeBytes = bytes.length
  const wholeSha256 = sha256(bytes)
  const modifiedAt = info.mtime.toISOString()
  let frames = []
  let tornStart
  let scanError = null
  try {
    ;({ frames, tornStart } = scanZstdFrames(bytes))
  } catch (error) {
    scanError = error
    addIssue('session_frame_invalid', `会话 ${session.id} 的 Zstd 帧结构无效：${error.message}`)
  }
  const tornTailBytes = scanError ? sizeBytes : (tornStart === undefined ? 0 : sizeBytes - tornStart)
  const completeBytes = scanError ? 0 : (tornStart ?? sizeBytes)
  const prefixSha256 = completeBytes === sizeBytes ? wholeSha256 : sha256(bytes.subarray(0, completeBytes))
  const framesWithoutChecksum = frames.filter(frame => frame.missingChecksum).length

  if (!scanError && frames.length === 0) {
    addIssue('session_no_frames', `会话 ${session.id} 没有可用的完整 Zstd 帧`)
  }

  let frameValidationFailures = 0
  let firstPlaintext = null
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index]
    try {
      const plaintext = decodeZstdFrame(bytes.subarray(frame.start, frame.end))
      if (index === 0) firstPlaintext = plaintext
    } catch (error) {
      frameValidationFailures += 1
      if (frameValidationFailures === 1) {
        addIssue(
          'session_frame_validation_failed',
          `会话 ${session.id} 有 Zstd 帧未通过解压/校验：字节 ${frame.start}（${error.message}）`,
        )
      }
    }
  }

  let headerLineValid = false
  let headerJsonValid = false
  let headerIdMatchesDirectory = false
  let header = null
  if (firstPlaintext) {
    headerLineValid = isSingleHeaderLine(firstPlaintext)
    if (!headerLineValid) {
      addIssue('session_header_frame_invalid', `会话 ${session.id} 的首帧不是独立的单行 header`)
    } else {
      try {
        const parsed = JSON.parse(firstPlaintext.subarray(0, -1).toString('utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('header 不是 JSON 对象')
        }
        header = pickHeader(parsed)
        headerJsonValid = true
        headerIdMatchesDirectory = header.id === session.id
        if (header.type !== 'session') {
          addIssue('session_header_type_unexpected', `会话 ${session.id} 的 header.type 不是 session`)
        }
        if (!headerIdMatchesDirectory) {
          addIssue('session_header_id_mismatch', `会话 ${session.id} 的 header.id 与目录名不一致`)
        }
      } catch (error) {
        addIssue('session_header_json_invalid', `会话 ${session.id} 的 header 无法解析：${error.message}`)
      }
    }
  }

  if (!stable) {
    addIssue('session_changing', `会话 ${session.id} 在读取期间发生变化；清单只代表该次读取快照`, 'warn')
  }

  const valid = !scanError
    && frames.length > 0
    && frameValidationFailures === 0
    && headerLineValid
    && headerJsonValid
    && headerIdMatchesDirectory
    && header?.type === 'session'

  return {
    ...base,
    valid,
    stable,
    complete: stable && tornTailBytes === 0,
    sizeBytes,
    modifiedAt,
    completeFrames: frames.length,
    completeBytes,
    tornTailBytes,
    framesWithoutChecksum,
    frameValidationFailures,
    wholeSha256,
    prefixSha256,
    headerLineValid,
    headerJsonValid,
    headerIdMatchesDirectory,
    header,
    issues,
  }
}

/** Inspect a single candidate session file, including all frame/header checks. */
export async function inspectSessionFile(filePath, { id, modifiedAt = null } = {}) {
  const resolved = path.resolve(filePath)
  const fileName = path.basename(resolved)
  return inspectSessionLog(path.dirname(resolved), {
    id,
    group: '',
    relativePath: fileName,
    workspaceTitles: [],
    archived: false,
    pinned: false,
    sessionFile: fileName,
    modifiedAt,
  })
}

function failedAttachmentScan(error) {
  return {
    root: 'attachments/v1',
    exists: false,
    hashMode: 'sha256-content',
    objects: [],
    aliases: [],
    counts: {
      imageObjects: 0,
      imageBytes: 0,
      fileObjects: 0,
      fileBytes: 0,
      objectBytes: 0,
      verifiedObjects: 0,
      invalidObjects: 0,
      aliases: 0,
      validAliases: 0,
      invalidAliases: 0,
    },
    stats: { hashesFromCache: 0, hashesComputed: 0 },
    issues: [{
      scope: 'attachment',
      code: 'attachments_scan_failed',
      level: 'error',
      message: `附件清单生成失败：${error.message}`,
      relativePath: null,
    }],
  }
}

/**
 * Build a read-only, whitelist manifest for the future warm-standby engine.
 * DSH data is read but never modified; attachment hashes can be cached by the
 * caller across manifest generations using path/size/mtime identities.
 */
export async function buildInventoryManifest(options = {}) {
  const startedAt = Date.now()
  const hashCache = options.hashCache instanceof Map ? options.hashCache : null
  const report = typeof options.onProgress === 'function' ? options.onProgress : null
  const environment = await detectEnvironment({
    ...options,
    maxSessions: options.maxSessions ?? 100000,
  })

  const sessions = []
  const sessionIssues = []
  const sessionItems = environment.sessions.items
  const sessionTotal = sessionItems.length
  for (let index = 0; index < sessionItems.length; index += 1) {
    const session = sessionItems[index]
    const inspected = await inspectSessionLog(environment.dsh.home, session)
    sessions.push(inspected)
    sessionIssues.push(...inspected.issues)
    if (index === 0 || (index + 1) % 5 === 0 || index + 1 === sessionTotal) {
      report?.({
        phase: 'sessions',
        message: `校验会话帧 ${index + 1}/${sessionTotal}`,
        completed: index + 1,
        total: sessionTotal,
        unit: 'sessions',
      })
    }
  }
  if (environment.sessions.truncated) {
    sessionIssues.push({
      scope: 'session',
      level: 'error',
      code: 'sessions_truncated',
      message: '会话清单超过返回上限，当前清单不完整',
    })
  }

  let attachments
  try {
    attachments = await scanAttachments({ dshHome: environment.dsh.home, hashCache, onProgress: report
      ? update => report({ phase: 'attachments', message: update.message, completed: update.completed, total: null, unit: 'objects' })
      : null })
  } catch (error) {
    attachments = failedAttachmentScan(error)
  }

  const workspaceIssues = []
  const workspaceRelative = 'storages/workspace.json'
  let workspace = {
    file: workspaceRelative,
    exists: false,
    sizeBytes: null,
    modifiedAt: null,
    sha256: null,
    count: environment.workspaces.count,
    defaultWorkspaceId: environment.workspaces.defaultWorkspaceId,
    workspaces: environment.workspaces.items.map(item => ({
      id: item.id,
      title: item.title,
      path: item.path,
      sessionIds: item.sessionIds,
      isDefault: item.isDefault,
    })),
  }
  const workspaceInfo = await statOrNull(path.join(environment.dsh.home, 'storages', 'workspace.json'))
  if (workspaceInfo?.isFile()) {
    try {
      const read = await readStableFile(path.join(environment.dsh.home, 'storages', 'workspace.json'))
      workspace = {
        ...workspace,
        exists: true,
        sizeBytes: read.bytes.length,
        modifiedAt: read.info.mtime.toISOString(),
        sha256: sha256(read.bytes),
      }
    } catch (error) {
      workspaceIssues.push({
        scope: 'workspace',
        level: 'error',
        code: 'workspace_read_failed',
        message: `workspace.json 读取失败：${error.message}`,
      })
    }
  }

  const environmentIssues = environment.warnings.map(warning => ({
    scope: 'environment',
    level: warning.level ?? 'warn',
    code: warning.code,
    message: warning.message,
  }))
  const issues = [...environmentIssues, ...sessionIssues, ...attachments.issues, ...workspaceIssues]
  const invalidSessions = sessions.filter(session => !session.valid).length
  const tornSessions = sessions.filter(session => session.tornTailBytes > 0).length
  const changingSessions = sessions.filter(session => !session.stable).length
  const framesWithoutChecksum = sessions.reduce((sum, session) => sum + session.framesWithoutChecksum, 0)
  const frameValidationFailures = sessions.reduce((sum, session) => sum + session.frameValidationFailures, 0)
  const totalFrames = sessions.reduce((sum, session) => sum + session.completeFrames, 0)
  const completeBytes = sessions.reduce((sum, session) => sum + session.completeBytes, 0)
  const totalBytes = sessions.reduce((sum, session) => sum + (session.sizeBytes ?? 0), 0)
  const sessionPresets = [...new Set(
    sessions
      .map(session => session.header?.agentPreset)
      .filter(preset => typeof preset === 'string' && preset),
  )].sort()
  const bundleItems = environment.plugins.items.filter(item => item.enabledBundle)
  const extraItems = environment.plugins.items.filter(item => !item.enabledBundle)

  const ready = environment.warnings.length === 0
    && sessions.length > 0
    && invalidSessions === 0
    && changingSessions === 0
    && attachments.issues.length === 0
    && attachments.counts.invalidObjects === 0
    && attachments.counts.invalidAliases === 0
    && workspace.exists

  return {
    schema: MANIFEST_SCHEMA,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    mode: 'read-only',
    ready,
    whitelist: WHITELIST,
    dsh: {
      home: environment.dsh.home,
      profile: environment.dsh.profile,
      version: environment.dsh.version,
      versionSource: environment.dsh.versionSource,
    },
    profile: {
      name: environment.dsh.profile,
      dshVersion: environment.dsh.version,
      bundleCount: environment.plugins.bundleCount,
      extraDependencyCount: environment.plugins.extraDependencyCount,
      bundles: bundleItems.map(item => ({
        name: item.name,
        installedVersion: item.installedVersion,
        source: item.source,
      })),
      extraDependencies: extraItems.map(item => ({
        name: item.name,
        installedVersion: item.installedVersion,
        source: item.source,
      })),
      sessionPresets,
    },
    sessions: {
      count: sessions.length,
      validCount: sessions.length - invalidSessions,
      invalidCount: invalidSessions,
      tornCount: tornSessions,
      changingCount: changingSessions,
      totalBytes,
      completeBytes,
      totalFrames,
      framesWithoutChecksum,
      frameValidationFailures,
      items: sessions,
    },
    attachments,
    workspace,
    issues,
    hashCache: {
      enabled: Boolean(hashCache),
      hashesFromCache: attachments.stats.hashesFromCache,
      hashesComputed: attachments.stats.hashesComputed,
    },
  }
}
