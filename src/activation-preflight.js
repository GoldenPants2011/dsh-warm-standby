import { execFile } from 'node:child_process'
import { readFile, stat, statfs } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { inspectCredentials } from './credentials.js'
import { loadPathMappingView } from './path-mapping.js'
import {
  compareStagedProfile,
  PROFILE_SYNC_EXCLUDED_PLUGINS,
  readProfileStagingState,
} from './profile-sync.js'
import { evaluateRolePair, roleStateSummary } from './role-state.js'
import { buildSessionAlignmentPlan } from './session-alignment.js'
import { readWorkspaceFilesStagingState, workspaceManifestFingerprint } from './workspace-files-sync.js'
import { buildWorkspaceRegistryPreview } from './workspace-registry.js'

const execFileAsync = promisify(execFile)
const MIB = 1024 * 1024

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function blocker(code, message, scope) {
  return { code, message, scope }
}

function uniqueBlockers(items) {
  const seen = new Set()
  const result = []
  for (const item of items) {
    if (!item || typeof item.code !== 'string') continue
    const key = `${item.code}:${item.scope ?? ''}:${item.message ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}

function namesOf(items) {
  if (!Array.isArray(items)) return []
  return items
    .map(item => (typeof item === 'string' ? item : item?.name))
    .filter(name => typeof name === 'string' && name)
}

function versionsOf(items) {
  const map = new Map()
  if (!Array.isArray(items)) return map
  for (const item of items) {
    if (isObject(item) && typeof item.name === 'string' && typeof item.installedVersion === 'string') {
      map.set(item.name, item.installedVersion)
    }
  }
  return map
}

async function readJsonFile(file) {
  const text = await readFile(file, 'utf8')
  return JSON.parse(text.replace(/^\uFEFF/, ''))
}

function profileDiffParts(compatibility) {
  const parts = []
  if (compatibility?.missingBundles?.length > 0) parts.push(`缺少 ${compatibility.missingBundles.length} 个启用 bundle`)
  if (compatibility?.extraBundles?.length > 0) parts.push(`多出 ${compatibility.extraBundles.length} 个启用 bundle`)
  if (compatibility?.missingDependencies?.length > 0) parts.push(`缺少 ${compatibility.missingDependencies.length} 个额外依赖`)
  if (compatibility?.extraDependencies?.length > 0) parts.push(`多出 ${compatibility.extraDependencies.length} 个额外依赖`)
  if (compatibility?.versionMismatches?.length > 0) parts.push(`${compatibility.versionMismatches.length} 个 bundle 版本不同`)
  return parts
}

async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

/** Compare the source manifest's profile summary with the target profile package. */
export function compareProfiles(sourceProfile, targetPackage, { ignoreNames = [] } = {}) {
  const ignored = new Set(Array.isArray(ignoreNames) ? ignoreNames : [])
  const sourceBundles = namesOf(sourceProfile?.bundles).filter(name => !ignored.has(name))
  const sourceExtraDependencies = namesOf(sourceProfile?.extraDependencies).filter(name => !ignored.has(name))
  const targetBundles = Array.isArray(targetPackage?.dsh?.profile?.bundles)
    ? targetPackage.dsh.profile.bundles.filter(name => typeof name === 'string' && name && !ignored.has(name))
    : []
  const targetDependencyNames = isObject(targetPackage?.dependencies)
    ? Object.keys(targetPackage.dependencies).filter(name => !ignored.has(name))
    : []

  const sourceBundleSet = new Set(sourceBundles)
  const targetBundleSet = new Set(targetBundles)
  const sourceExtraSet = new Set(sourceExtraDependencies)
  const targetDependencySet = new Set(targetDependencyNames)
  const sourceKnownPlugins = new Set([...sourceBundles, ...sourceExtraDependencies])

  const missingBundles = [...sourceBundleSet].filter(name => !targetBundleSet.has(name)).sort()
  const extraBundles = [...targetBundleSet].filter(name => !sourceBundleSet.has(name)).sort()
  const missingDependencies = [...sourceExtraSet].filter(name => !targetDependencySet.has(name)).sort()
  const extraDependencies = [...targetDependencySet]
    .filter(name => !sourceKnownPlugins.has(name))
    .sort()

  const sourceBundleVersions = versionsOf(sourceProfile?.bundles)
  const targetBundleVersions = versionsOf(targetPackage?.dsh?.profile?.bundles)
  const versionMismatches = []
  for (const [name, sourceVersion] of sourceBundleVersions) {
    const targetVersion = targetBundleVersions.get(name)
    if (targetVersion && targetVersion !== sourceVersion) {
      versionMismatches.push({ name, sourceVersion, targetVersion })
    }
  }

  const ok = missingBundles.length === 0
    && extraBundles.length === 0
    && missingDependencies.length === 0
    && extraDependencies.length === 0
    && versionMismatches.length === 0

  return {
    ok,
    sourceBundleCount: sourceBundleSet.size,
    targetBundleCount: targetBundleSet.size,
    sourceExtraDependencyCount: sourceExtraSet.size,
    targetDependencyCount: targetDependencySet.size,
    missingBundles,
    extraBundles,
    missingDependencies,
    extraDependencies,
    versionMismatches,
  }
}

/**
 * Probe the target host for running DSH processes, interactive explorer
 * sessions, and the configured executable's version. Tests inject a fake.
 */
export async function probeTargetSystem({ dshExecutable = null } = {}) {
  if (process.platform !== 'win32') {
    return {
      dshProcessCount: null,
      explorerSessionCount: null,
      dshExecutableVersion: null,
      platform: process.platform,
    }
  }
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$exe=$env:DSH_STANDBY_PROBE_EXE",
    "$procs=@(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)",
    "$sessions=@(Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -ExpandProperty SessionId -Unique)",
    "$ver=$null",
    "if($exe -and (Test-Path -LiteralPath $exe)){$ver=(Get-Item -LiteralPath $exe).VersionInfo.FileVersion}",
    "[pscustomobject]@{dshProcessCount=$procs.Count;explorerSessionCount=$sessions.Count;dshExecutableVersion=$ver} | ConvertTo-Json -Compress",
  ].join('\n')
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ], {
    env: { ...process.env, DSH_STANDBY_PROBE_EXE: dshExecutable ?? '' },
    windowsHide: true,
    timeout: 10000,
  })
  const parsed = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
  return {
    dshProcessCount: Number.isInteger(parsed.dshProcessCount) ? parsed.dshProcessCount : null,
    explorerSessionCount: Number.isInteger(parsed.explorerSessionCount) ? parsed.explorerSessionCount : null,
    dshExecutableVersion: typeof parsed.dshExecutableVersion === 'string' ? parsed.dshExecutableVersion : null,
    platform: 'win32',
  }
}

function timestamp(now) {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString()
}

/**
 * Target-side read-only activation preflight. It never stops DSH, writes
 * active DSH data, or promotes staging. Any missing fact is a blocker.
 */
export async function collectTargetPreflight({
  receiver,
  roleStore,
  sourceRole = null,
  sourceProfile = null,
  sourceWorkspaceFiles = null,
  dshHome = null,
  dshExecutable = null,
  systemProbe = probeTargetSystem,
  pathMappingStore = null,
  now = new Date(),
}) {
  if (!receiver) throw new Error('receiver is required')
  if (!roleStore) throw new Error('roleStore is required')
  const blockers = []
  const warnings = []

  let targetRole = null
  try {
    targetRole = await roleStore.ensure()
  } catch (error) {
    blockers.push(blocker('target_role_state_invalid', `目标端角色状态不可用：${error.message}`, 'target'))
  }
  const roleCheck = evaluateRolePair(sourceRole, targetRole)
  blockers.push(...roleCheck.blockers)
  if (sourceRole && sourceRole.state !== 'active') {
    blockers.push(blocker('role_state_source_not_active', '源端当前不是活动写者，不能开始激活。', 'source'))
  }
  if (targetRole && targetRole.state !== 'standby') {
    blockers.push(blocker('role_state_target_not_standby', '目标端当前不是待命状态。', 'target'))
  }

  let stagingState = null
  try {
    stagingState = await receiver.readState()
  } catch (error) {
    blockers.push(blocker('target_staging_state_invalid', `目标暂存状态不可用：${error.message}`, 'target'))
  }
  if (!stagingState) {
    blockers.push(blocker('target_staging_missing', '目标端尚无暂存快照，不能进入激活。', 'target'))
  } else if (stagingState.manifest?.ready !== true) {
    blockers.push(blocker('target_staging_not_ready', '目标暂存清单未就绪，不能进入激活。', 'target'))
  }

  let probe = null
  try {
    probe = await systemProbe({ dshExecutable })
  } catch (error) {
    blockers.push(blocker('target_system_probe_failed', `目标系统探测失败：${error.message}`, 'target'))
  }
  if (probe) {
    if (probe.dshProcessCount === null || probe.dshProcessCount === undefined) {
      blockers.push(blocker('target_process_probe_unavailable', '无法确认目标端 DSH 是否正在运行。', 'target'))
    } else if (probe.dshProcessCount > 0) {
      blockers.push(blocker('target_dsh_running', `目标端仍有 ${probe.dshProcessCount} 个 DSH 进程；激活前必须停止。`, 'target'))
    }
    if (probe.explorerSessionCount === null || probe.explorerSessionCount === undefined) {
      warnings.push({ code: 'target_session_probe_unavailable', message: '无法确认目标端是否存在交互式桌面会话。', scope: 'target' })
    } else if (probe.explorerSessionCount === 0) {
      blockers.push(blocker('target_no_interactive_session', '目标端没有可用的交互式桌面会话，无法在其中启动 DSH。', 'target'))
    }
  }

  const dshHomeConfigured = typeof dshHome === 'string' && dshHome.trim().length > 0
  let dshHomeExists = false
  if (!dshHomeConfigured) {
    blockers.push(blocker('target_dsh_home_unconfigured', '目标端未配置活动 DSH 数据目录（--dsh-home）。', 'target'))
  } else {
    const info = await statOrNull(dshHome)
    dshHomeExists = Boolean(info?.isDirectory())
    if (!dshHomeExists) {
      blockers.push(blocker('target_dsh_home_missing', '目标端配置的 DSH 数据目录不存在。', 'target'))
    }
  }

  const dshExecutableConfigured = typeof dshExecutable === 'string' && dshExecutable.trim().length > 0
  let dshExecutableExists = false
  const dshExecutableVersion = probe?.dshExecutableVersion ?? null
  if (!dshExecutableConfigured) {
    blockers.push(blocker('target_dsh_executable_unconfigured', '目标端未配置 DSH 可执行文件（--dsh-executable）。', 'target'))
  } else {
    const info = await statOrNull(dshExecutable)
    dshExecutableExists = Boolean(info?.isFile())
    if (!dshExecutableExists) {
      blockers.push(blocker('target_dsh_executable_missing', '目标端配置的 DSH 可执行文件不存在。', 'target'))
    }
  }
  if (sourceProfile?.dshVersion && dshExecutableVersion && sourceProfile.dshVersion !== dshExecutableVersion) {
    blockers.push(blocker(
      'dsh_version_mismatch',
      `源端 DSH ${sourceProfile.dshVersion} 与目标端 DSH ${dshExecutableVersion} 不一致。`,
      'shared',
    ))
  }

  const profileName = typeof sourceProfile?.name === 'string' && sourceProfile.name
    ? sourceProfile.name
    : 'desktop'
  let profileCompatibility = null
  let activeProfileCompatibility = null
  let stagedProfile = null
  let activeProfileError = null
  let targetProfileExists = false
  if (dshHomeConfigured && dshHomeExists) {
    const profileFile = path.join(dshHome, 'profiles', profileName, 'package.json')
    try {
      const targetPackage = await readJsonFile(profileFile)
      targetProfileExists = true
      activeProfileCompatibility = compareProfiles(sourceProfile, targetPackage, {
        ignoreNames: PROFILE_SYNC_EXCLUDED_PLUGINS,
      })
    } catch (error) {
      activeProfileError = error
    }
  }
  const profileStateDir = typeof receiver?.stateDir === 'string' && receiver.stateDir
    ? receiver.stateDir
    : roleStore.stateDir
  if (profileStateDir) {
    try {
      stagedProfile = await readProfileStagingState(profileStateDir)
    } catch (error) {
      warnings.push({
        code: 'target_profile_staging_unreadable',
        message: `目标端 Profile 暂存状态读取失败：${error.message}`,
        scope: 'target',
      })
    }
  }
  if (stagedProfile) {
    profileCompatibility = compareStagedProfile(sourceProfile, stagedProfile.profile)
    if (!profileCompatibility.ok) {
      blockers.push(blocker(
        'target_profile_staging_mismatch',
        `目标端已暂存的 Profile 与源端不一致：${profileDiffParts(profileCompatibility).join('，')}。请重新同步 Profile。`,
        'target',
      ))
    } else if (activeProfileCompatibility && !activeProfileCompatibility.ok) {
      warnings.push({
        code: 'target_active_profile_pending_install',
        message: '目标端活动 Profile 尚未安装已暂存的插件；激活切换前需要备份并安装暂存 Profile（当前仅暂存，不修改活动 DSH）。',
        scope: 'target',
      })
    }
  } else if (activeProfileCompatibility) {
    profileCompatibility = activeProfileCompatibility
    if (!activeProfileCompatibility.ok) {
      blockers.push(blocker(
        'target_profile_mismatch',
        `目标 Profile 与源端不一致：${profileDiffParts(activeProfileCompatibility).join('，')}。需要先同步 Profile 插件到目标暂存。`,
        'target',
      ))
    }
  } else if (activeProfileError) {
      blockers.push(blocker(
        'target_profile_missing',
        activeProfileError.code === 'ENOENT'
          ? '目标端缺少与源端对应的 DSH profile 声明。'
          : `目标端 DSH profile 读取失败：${activeProfileError.message}`,
        'target',
      ))
  }

  let credentials = null
  if (dshHomeConfigured && dshHomeExists) {
    try {
      credentials = await inspectCredentials({
        dshHome,
        profileDir: path.join(dshHome, 'profiles', profileName),
      })
    } catch (error) {
      warnings.push({
        code: 'target_credentials_unreadable',
        message: `目标端凭据盘点失败：${error.message}`,
        scope: 'target',
      })
    }
  } else {
    warnings.push({
      code: 'target_credentials_unavailable',
      message: '目标端 DSH 数据目录不可用，无法盘点凭据存在性。',
      scope: 'target',
    })
  }

  let pathMapping = null
  let pathMappingError = null
  try {
    pathMapping = await loadPathMappingView({
      store: pathMappingStore,
      stagingState,
    })
  } catch (error) {
    pathMappingError = error
    blockers.push(blocker('target_path_mapping_invalid', `目标端路径映射配置不可用：${error.message}`, 'target'))
  }
  const mappingItems = pathMapping?.workspaces ?? []
  const excludedMappings = mappingItems.filter(item => item.mode === 'excluded')
  const unresolvedMappings = mappingItems.filter(item =>
    item.mode === 'unmapped' || item.mode === 'missing_source_path')
  const missingMappedTargets = mappingItems.filter(item => item.mode === 'mapped_missing_target')
  if (stagingState && mappingItems.length === 0) {
    warnings.push({ code: 'target_workspace_list_empty', message: '暂存 workspace.json 中没有可检查的工作区路径。', scope: 'target' })
  }
  if (unresolvedMappings.length > 0) {
    blockers.push(blocker(
      'target_workspace_mapping_missing',
      `目标端有 ${unresolvedMappings.length} 个工作区未配置路径映射，且源路径在目标端不存在；请在目标端“路径映射”页配置。`,
      'target',
    ))
  }
  if (missingMappedTargets.length > 0) {
    blockers.push(blocker(
      'target_workspace_target_path_missing',
      `目标端有 ${missingMappedTargets.length} 个已映射的目标目录不存在；请调整映射或在目标端创建对应目录。`,
      'target',
    ))
  }
  const titleCounts = new Map()
  for (const item of mappingItems) {
    if (item?.mode === 'excluded') continue
    const title = typeof item?.title === 'string' ? item.title : ''
    if (!title || title === '（未命名工作区）') continue
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1)
  }
  const duplicateTitles = [...titleCounts.entries()].filter(([, count]) => count > 1)
  if (duplicateTitles.length > 0) {
    warnings.push({
      code: 'target_workspace_duplicate_titles',
      message: `检测到同名工作区：${duplicateTitles.map(([title, count]) => `“${title}”×${count}`).join('、')}。它们是不同的工作区（源路径不同），路径映射按工作区 ID 分别保存，必须分别映射，不能合并或互相覆盖。`,
      scope: 'target',
    })
  }
  if (excludedMappings.length > 0) {
    warnings.push({
      code: 'target_workspace_mapping_excluded',
      message: `有 ${excludedMappings.length} 个工作区被勾选为不纳入热备映射：${excludedMappings.map(item => `“${item.title}”`).join('、')}。其工作区登记、会话与文件都不会进入目标端；源端与暂存保持原样。`,
      scope: 'target',
    })
  }

  let workspaceRegistry = null
  if (stagingState && pathMapping && typeof receiver.stagingPath === 'function') {
    try {
      const preview = await buildWorkspaceRegistryPreview({
        receiver,
        stagingState,
        mappingView: pathMapping,
      })
      blockers.push(...preview.blockers.filter(item => item.code !== 'workspace_registry_mapping_unresolved'))
      workspaceRegistry = {
        supported: true,
        ok: preview.ok,
        totalWorkspaces: preview.summary.totalWorkspaces,
        mappedWorkspaces: preview.summary.mappedWorkspaces,
        excludedWorkspaces: preview.summary.excludedWorkspaces ?? 0,
        unresolvedWorkspaces: preview.summary.unresolvedWorkspaces,
        blockers: preview.blockers,
      }
    } catch (error) {
      blockers.push(blocker(
        'target_workspace_registry_invalid',
        `目标暂存 workspace.json 无法用于映射重写：${error.message}`,
        'target',
      ))
      workspaceRegistry = {
        supported: true,
        ok: false,
        totalWorkspaces: 0,
        mappedWorkspaces: 0,
        excludedWorkspaces: 0,
        unresolvedWorkspaces: 0,
        blockers: [],
        error: { code: error.code ?? 'workspace_registry_invalid', message: error.message },
      }
    }
  }

  let workspaceFiles = { supported: false, synced: false, staged: null }
  let stagedWorkspaceFiles = null
  const workspaceFilesStateDir = typeof receiver?.stateDir === 'string' && receiver.stateDir
    ? receiver.stateDir
    : roleStore.stateDir
  if (workspaceFilesStateDir) {
    try {
      stagedWorkspaceFiles = await readWorkspaceFilesStagingState(workspaceFilesStateDir)
    } catch (error) {
      warnings.push({
        code: 'target_workspace_files_staging_unreadable',
        message: `目标端工作区文件暂存状态读取失败：${error.message}`,
        scope: 'target',
      })
    }
  }
  const stagedWorkspaceFingerprint = stagedWorkspaceFiles?.manifest
    ? workspaceManifestFingerprint(stagedWorkspaceFiles.manifest)
    : null
  if (sourceWorkspaceFiles) {
    const sourceFingerprint = typeof sourceWorkspaceFiles.fingerprint === 'string'
      ? sourceWorkspaceFiles.fingerprint
      : null
    const fingerprintMatch = Boolean(sourceFingerprint && stagedWorkspaceFingerprint
      && sourceFingerprint === stagedWorkspaceFingerprint)
    workspaceFiles = {
      supported: true,
      synced: fingerprintMatch,
      fingerprintMatch,
      source: {
        fingerprint: sourceFingerprint,
        summary: sourceWorkspaceFiles.summary ?? null,
        selectedOptionals: Array.isArray(sourceWorkspaceFiles.selectedOptionals)
          ? sourceWorkspaceFiles.selectedOptionals
          : [],
      },
      staged: stagedWorkspaceFiles?.summary ?? null,
      stagedFingerprint: stagedWorkspaceFingerprint,
    }
    if (!fingerprintMatch) {
      blockers.push(blocker(
        'workspace_files_not_synced',
        stagedWorkspaceFingerprint
          ? '目标暂存的工作区文件与源端当前选择或文件内容不一致，请在源端点击“推送工作区文件到目标暂存”重新同步（选择与预检一致）；若更早阶段按钮已被阶段锁锁定，先在目标端“写入目标工作区文件”卡片执行“归档写入记录并返回准备阶段”（仅适用于已写工作区文件、尚未写 DSH 数据的状态）。自动同步只刷新目标暂存，不写目标活动工作区。'
          : '工作区文件尚未同步到目标暂存。',
        'target',
      ))
    }
  } else {
    blockers.push(blocker(
      'workspace_files_not_synced',
      '业务工作区文件尚未同步；当前清单只覆盖 DSH 状态数据，激活将无法保证工作区文件一致。',
      'shared',
    ))
    workspaceFiles = {
      supported: false,
      synced: false,
      staged: stagedWorkspaceFiles?.summary ?? null,
      stagedFingerprint: stagedWorkspaceFingerprint,
    }
  }

  let sessionAlignment = null
  if (stagingState) {
    try {
      const plan = buildSessionAlignmentPlan({
        stagingState,
        mappingView: pathMapping,
      })
      sessionAlignment = {
        ok: plan.ok,
        summary: plan.summary,
        blockers: plan.blockers,
        warnings: plan.warnings,
      }
      blockers.push(...plan.blockers)
      warnings.push(...plan.warnings)
    } catch (error) {
      blockers.push(blocker(
        'target_session_alignment_invalid',
        `会话路径对齐规划失败：${error.message}`,
        'target',
      ))
      sessionAlignment = {
        ok: false,
        summary: null,
        blockers: [],
        warnings: [],
        error: { code: error.code ?? 'session_alignment_failed', message: error.message },
      }
    }
  }

  const manifest = stagingState?.manifest
  const stagingBytes = (manifest?.sessions?.totalBytes ?? 0)
    + (manifest?.attachments?.counts?.objectBytes ?? 0)
    + (manifest?.workspace?.sizeBytes ?? 0)
  const requiredBytes = stagingBytes + 512 * MIB
  let disk = null
  const diskTarget = dshHomeConfigured && dshHomeExists ? dshHome : roleStore.stateDir
  try {
    const fsStats = await statfs(diskTarget)
    const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize)
    const diskOk = Number.isFinite(freeBytes) && freeBytes >= requiredBytes
    disk = { freeBytes, requiredBytes, ok: diskOk, target: diskTarget }
    if (!diskOk) {
      blockers.push(blocker('target_disk_space_insufficient', '目标端磁盘可用空间不足以备份现有 DSH 数据并写入切换快照。', 'target'))
    }
  } catch (error) {
    blockers.push(blocker('target_disk_probe_failed', `目标端磁盘空间探测失败：${error.message}`, 'target'))
  }

  const finalBlockers = uniqueBlockers(blockers)
  return {
    generatedAt: timestamp(now),
    ready: finalBlockers.length === 0,
    roleState: roleStateSummary(targetRole),
    roleCheck,
    staging: stagingState
      ? {
          exists: true,
          updatedAt: stagingState.updatedAt ?? null,
          sessions: {
            count: manifest?.sessions?.count ?? 0,
            totalFrames: manifest?.sessions?.totalFrames ?? 0,
            totalBytes: manifest?.sessions?.totalBytes ?? 0,
          },
          attachments: {
            verifiedObjects: manifest?.attachments?.counts?.verifiedObjects ?? 0,
            objectBytes: manifest?.attachments?.counts?.objectBytes ?? 0,
          },
          workspace: {
            count: manifest?.workspace?.count ?? 0,
            sha256: manifest?.workspace?.sha256 ?? null,
            sizeBytes: manifest?.workspace?.sizeBytes ?? null,
          },
        }
      : { exists: false },
    targetDsh: {
      homeConfigured: dshHomeConfigured,
      homeExists: dshHomeExists,
      executableConfigured: dshExecutableConfigured,
      executableExists: dshExecutableExists,
      executableVersion: dshExecutableVersion,
      processCount: probe?.dshProcessCount ?? null,
      explorerSessionCount: probe?.explorerSessionCount ?? null,
    },
    profile: {
      profileName,
      targetProfileExists,
      compatibility: profileCompatibility,
      activeProfileCompatibility,
      stagedProfile,
      ignoredPlugins: [...PROFILE_SYNC_EXCLUDED_PLUGINS],
    },
    credentials,
    workspacePaths: {
      count: mappingItems.length,
      mappedCount: pathMapping?.summary.mappedCount ?? 0,
      identityCount: pathMapping?.summary.identityCount ?? 0,
      configuredCount: pathMapping?.summary.configuredCount ?? 0,
      unresolvedCount: unresolvedMappings.length,
      missingTargetCount: missingMappedTargets.length,
      missingCount: unresolvedMappings.length + missingMappedTargets.length,
      unresolved: unresolvedMappings.map(item => ({ title: item.title, sourcePath: item.sourcePath })),
      missingTargets: missingMappedTargets.map(item => ({ title: item.title, targetPath: item.targetPath })),
    },
    workspaceFiles,
    pathMapping: pathMapping
      ? {
          supported: true,
          configExists: pathMapping.configExists,
          updatedAt: pathMapping.updatedAt,
          entryCount: pathMapping.entries.length,
          summary: pathMapping.summary,
          workspaces: mappingItems,
          error: pathMappingError
            ? { code: pathMappingError.code ?? 'path_mapping_invalid', message: pathMappingError.message }
            : null,
        }
      : {
          supported: true,
          configExists: false,
          updatedAt: null,
          entryCount: 0,
          summary: null,
          workspaces: [],
          error: pathMappingError
            ? { code: pathMappingError.code ?? 'path_mapping_invalid', message: pathMappingError.message }
            : null,
        },
    workspaceRegistry,
    sessionAlignment,
    disk,
    blockers: finalBlockers,
    warnings: uniqueBlockers(warnings),
  }
}
