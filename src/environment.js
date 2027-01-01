import { execFile } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, readFile, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { APP_INFO } from './app-info.js'

const execFileAsync = promisify(execFile)
const SESSION_LOG_PATTERN = /^session\.v\d+\.jsonl\.zstd$/
const fileVersionCache = new Map()

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

async function readJsonFile(file) {
  const text = await readFile(file, 'utf8')
  return JSON.parse(text.replace(/^\uFEFF/, ''))
}

function noSessionPrefix(value) {
  return value.startsWith('session-') ? value.slice('session-'.length) : value
}

function addWarning(warnings, code, message, level = 'warn') {
  warnings.push({ level, code, message })
}

async function discoverWindowsDshExecutable() {
  if (process.platform !== 'win32') return null
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path)",
      ],
      { windowsHide: true, timeout: 5000 },
    )
    const found = stdout.trim()
    return found || null
  } catch {
    return null
  }
}

async function probeExecutableVersion(executable) {
  if (!executable || process.platform !== 'win32') return null
  if (fileVersionCache.has(executable)) return fileVersionCache.get(executable)
  let version = null
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-Item -LiteralPath $env:DSH_STANDBY_PROBE_EXE).VersionInfo.FileVersion',
      ],
      {
        env: { ...process.env, DSH_STANDBY_PROBE_EXE: executable },
        windowsHide: true,
        timeout: 5000,
      },
    )
    const found = stdout.trim()
    version = found || null
  } catch {
    version = null
  }
  fileVersionCache.set(executable, version)
  return version
}

async function resolveVersion(env, executable) {
  if (typeof env.DSH_VERSION === 'string' && env.DSH_VERSION.trim()) {
    return { version: env.DSH_VERSION.trim(), source: 'env' }
  }

  const fileVersion = await probeExecutableVersion(executable)
  if (fileVersion) return { version: fileVersion, source: 'executable' }

  if (typeof env.DSH_INSTALL_DIR === 'string' && env.DSH_INSTALL_DIR.trim()) {
    try {
      const installed = await readJsonFile(path.join(env.DSH_INSTALL_DIR, 'package.json'))
      if (typeof installed.version === 'string' && installed.version.trim()) {
        return { version: installed.version.trim(), source: 'package' }
      }
    } catch {
      // The installed DSH package can live inside an asar archive and be
      // intentionally absent from the normal filesystem view.
    }
  }

  return { version: null, source: null }
}

async function readInstalledVersion(profileDir, name) {
  const packageFile = path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
  try {
    const installed = await readJsonFile(packageFile)
    return typeof installed.version === 'string' ? installed.version : null
  } catch {
    return null
  }
}

function classifyPluginSource(spec, isBundle) {
  if (isBundle && !spec) return 'builtin'
  if (typeof spec === 'string' && /^(link|file):/i.test(spec)) return 'local'
  if (typeof spec === 'string' && /^(github:|git\+|git:)/i.test(spec)) return 'git'
  return 'package'
}

async function readProfilePlugins(profileDir, warnings) {
  const packageFile = path.join(profileDir, 'package.json')
  const info = await statOrNull(packageFile)
  if (!info?.isFile()) {
    addWarning(warnings, 'profile_package_missing', `未找到 profile 声明文件：${packageFile}`)
    return {
      packageFile,
      exists: false,
      bundleCount: 0,
      extraDependencyCount: 0,
      installedCount: 0,
      items: [],
    }
  }

  let profilePackage
  try {
    profilePackage = await readJsonFile(packageFile)
  } catch (error) {
    addWarning(warnings, 'profile_package_invalid', `profile package.json 读取失败：${error.message}`)
    return {
      packageFile,
      exists: true,
      bundleCount: 0,
      extraDependencyCount: 0,
      installedCount: 0,
      items: [],
    }
  }

  const bundleNames = Array.isArray(profilePackage?.dsh?.profile?.bundles)
    ? profilePackage.dsh.profile.bundles.filter(name => typeof name === 'string' && name)
    : []
  const dependencies = isObject(profilePackage.dependencies) ? profilePackage.dependencies : {}
  const bundleSet = new Set(bundleNames)
  const extraNames = Object.keys(dependencies).filter(name => !bundleSet.has(name))

  const names = [...new Set([...bundleNames, ...extraNames])]
  const items = []
  for (const name of names) {
    const isBundle = bundleSet.has(name)
    const spec = typeof dependencies[name] === 'string' ? dependencies[name] : null
    const installedVersion = await readInstalledVersion(profileDir, name)
    items.push({
      name,
      role: isBundle ? 'bundle' : 'dependency',
      enabledBundle: isBundle,
      spec,
      installedVersion,
      source: classifyPluginSource(spec, isBundle),
    })
  }

  return {
    packageFile,
    exists: true,
    bundleCount: bundleNames.length,
    extraDependencyCount: extraNames.length,
    installedCount: items.filter(item => item.installedVersion).length,
    items,
  }
}

export async function readWorkspaceState(dshHome, warnings) {
  const file = path.join(dshHome, 'storages', 'workspace.json')
  const empty = {
    file,
    exists: false,
    count: 0,
    defaultWorkspaceId: null,
    items: [],
    global: { archivedSessionIds: [], pinnedSessionIds: [] },
    environments: {},
  }
  const info = await statOrNull(file)
  if (!info?.isFile()) {
    addWarning(warnings, 'workspace_registry_missing', `未找到工作区注册表：${file}`)
    return empty
  }

  let registry
  try {
    registry = await readJsonFile(file)
  } catch (error) {
    addWarning(warnings, 'workspace_registry_invalid', `workspace.json 读取失败：${error.message}`)
    return { ...empty, exists: true }
  }

  const tables = isObject(registry?.tables) ? registry.tables : {}
  const workspaces = isObject(tables.workspaces) ? tables.workspaces : {}
  const environments = isObject(tables.environments) ? tables.environments : {}
  const global = isObject(registry?.global) ? registry.global : {}
  const defaultWorkspaceId = typeof global.defaultWorkspaceId === 'string' ? global.defaultWorkspaceId : null
  const declaredOrder = Array.isArray(global.workspaceIds)
    ? global.workspaceIds.filter(id => typeof id === 'string')
    : []
  const ids = [...new Set([...declaredOrder, ...Object.keys(workspaces)])]

  const items = []
  for (const id of ids) {
    const workspace = workspaces[id]
    if (!isObject(workspace)) continue
    const environment = isObject(environments[workspace.defaultEnvironmentId])
      ? environments[workspace.defaultEnvironmentId]
      : null
    const resources = Array.isArray(environment?.resources) ? environment.resources : []
    const directory = resources.find(resource =>
      isObject(resource) && resource.kind === 'dir' && typeof resource.path === 'string')
    items.push({
      id,
      title: typeof workspace.title === 'string' && workspace.title ? workspace.title : '（未命名工作区）',
      path: directory?.path ?? null,
      defaultEnvironmentId: typeof workspace.defaultEnvironmentId === 'string'
        ? workspace.defaultEnvironmentId
        : null,
      sessionIds: Array.isArray(workspace.sessionIds)
        ? workspace.sessionIds.filter(sessionId => typeof sessionId === 'string')
        : [],
      createdAt: typeof workspace.createdAt === 'string' ? workspace.createdAt : null,
      updatedAt: typeof workspace.updatedAt === 'string' ? workspace.updatedAt : null,
      isDefault: id === defaultWorkspaceId,
    })
  }

  const archivedSessionIds = Array.isArray(global.archivedSessionIds)
    ? global.archivedSessionIds.filter(value => typeof value === 'string')
    : []
  const pinnedSessionIds = Array.isArray(global.pinnedSessionIds)
    ? global.pinnedSessionIds.filter(value => typeof value === 'string')
    : []

  return {
    file,
    exists: true,
    count: items.length,
    defaultWorkspaceId,
    items,
    global: { archivedSessionIds, pinnedSessionIds },
    environments,
  }
}

async function scanSessions(dshHome, workspaceState, options, warnings) {
  const sessionsDir = path.join(dshHome, 'sessions')
  const empty = {
    directory: sessionsDir,
    count: 0,
    groupCount: 0,
    totalBytes: 0,
    latestModifiedAt: null,
    truncated: false,
    items: [],
  }

  const directoryInfo = await statOrNull(sessionsDir)
  if (!directoryInfo?.isDirectory()) {
    addWarning(warnings, 'sessions_missing', `未找到会话目录：${sessionsDir}`)
    return empty
  }

  const archived = new Set(workspaceState.global.archivedSessionIds.map(noSessionPrefix))
  const pinned = new Set(workspaceState.global.pinnedSessionIds.map(noSessionPrefix))
  const workspacesBySession = new Map()
  for (const workspace of workspaceState.items) {
    for (const sessionId of workspace.sessionIds) {
      const key = noSessionPrefix(sessionId)
      if (!workspacesBySession.has(key)) workspacesBySession.set(key, [])
      const titles = workspacesBySession.get(key)
      if (!titles.includes(workspace.title)) titles.push(workspace.title)
    }
  }

  const items = []
  const groups = new Set()
  try {
    const groupEntries = await readdir(sessionsDir, { withFileTypes: true })
    for (const group of groupEntries) {
      const groupPath = path.join(sessionsDir, group.name)
      const groupInfo = await statOrNull(groupPath)
      if (!groupInfo?.isDirectory()) continue
      const sessionEntries = await readdir(groupPath, { withFileTypes: true })
      for (const session of sessionEntries) {
        const sessionPath = path.join(groupPath, session.name)
        const sessionInfo = await statOrNull(sessionPath)
        if (!sessionInfo?.isDirectory()) continue
        const files = await readdir(sessionPath, { withFileTypes: true })
        const log = files.find(entry => entry.isFile() && SESSION_LOG_PATTERN.test(entry.name))
        if (!log) continue
        const logInfo = await statOrNull(path.join(sessionPath, log.name))
        if (!logInfo?.isFile()) continue
        const key = noSessionPrefix(session.name)
        groups.add(group.name)
        items.push({
          id: session.name,
          group: group.name,
          sessionFile: log.name,
          relativePath: ['sessions', group.name, session.name, log.name].join('/'),
          sizeBytes: logInfo.size,
          modifiedAt: logInfo.mtime.toISOString(),
          archived: archived.has(key),
          pinned: pinned.has(key),
          workspaceTitles: workspacesBySession.get(key) ?? [],
        })
      }
    }
  } catch (error) {
    addWarning(warnings, 'sessions_unreadable', `会话目录读取失败：${error.message}`)
    return empty
  }

  items.sort((left, right) => Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt))
  const limit = Number.isInteger(options.maxSessions) && options.maxSessions > 0 ? options.maxSessions : 500
  const totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0)
  const returned = items.slice(0, limit)
  return {
    directory: sessionsDir,
    count: items.length,
    groupCount: groups.size,
    totalBytes,
    latestModifiedAt: items[0]?.modifiedAt ?? null,
    truncated: items.length > returned.length,
    items: returned,
  }
}

/**
 * Read local DSH metadata without modifying DSH data. The function never
 * decrypts or parses session contents; it only inspects session log metadata.
 */
export async function detectEnvironment(options = {}) {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? os.homedir()
  const dshHome = path.resolve(options.dshHome ?? env.DSH_HOME ?? path.join(homeDir, '.dsh'))
  const profileName = options.profile ?? env.DSH_PROFILE ?? 'desktop'
  const profileDir = path.resolve(
    options.profileDir ??
      (options.dshHome
        ? path.join(dshHome, 'profiles', profileName)
        : (env.DSH_PROFILE_DIR ?? path.join(dshHome, 'profiles', profileName))),
  )

  const directExecutable = env.DSH_NODE_EXECUTABLE || env.DSH_EXECUTABLE || null
  const executable = directExecutable
    ? path.resolve(directExecutable)
    : (options.discoverExecutable === false ? null : await discoverWindowsDshExecutable())
  const executableInfo = executable ? await statOrNull(executable) : null

  const warnings = []
  const [homeInfo, profileInfo] = await Promise.all([statOrNull(dshHome), statOrNull(profileDir)])
  const homeExists = Boolean(homeInfo?.isDirectory())
  const profileExists = Boolean(profileInfo?.isDirectory())

  let homeReadable = false
  if (homeExists) {
    try {
      await access(dshHome, fsConstants.R_OK)
      homeReadable = true
    } catch {
      homeReadable = false
    }
  }

  if (!homeExists) addWarning(warnings, 'dsh_home_missing', `未找到 DSH 数据目录：${dshHome}`)
  if (!profileExists) addWarning(warnings, 'profile_missing', `未找到 DSH profile 目录：${profileDir}`)

  const versionInfo = await resolveVersion(env, executable)
  if (!versionInfo.version) {
    addWarning(
      warnings,
      'dsh_version_unresolved',
      '未能读取 DSH 应用版本；可通过 DSH_VERSION 提供版本，或设置 DSH_NODE_EXECUTABLE 指向 DSH 可执行文件。',
    )
  }

  const report = typeof options.onProgress === 'function' ? options.onProgress : null
  report?.({ phase: 'environment', message: '读取 DSH 数据目录与 Profile', completed: 1, total: 4, unit: 'steps' })
  const plugins = await readProfilePlugins(profileDir, warnings)
  report?.({ phase: 'plugins', message: '检查 Profile 插件与 Bundle', completed: 2, total: 4, unit: 'steps' })
  const workspaceState = await readWorkspaceState(dshHome, warnings)
  report?.({ phase: 'workspaces', message: '读取工作区登记', completed: 3, total: 4, unit: 'steps' })
  const sessions = await scanSessions(dshHome, workspaceState, options, warnings)
  report?.({ phase: 'sessions', message: `扫描会话元数据（${sessions.count} 个）`, completed: 4, total: 4, unit: 'steps' })

  return {
    app: APP_INFO,
    mode: 'read-only',
    detectedAt: new Date(options.now ?? Date.now()).toISOString(),
    host: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    },
    dsh: {
      home: dshHome,
      homeExists,
      homeReadable,
      profile: profileName,
      profileDir,
      profileExists,
      appDir: executable ? path.dirname(executable) : null,
      executable,
      executableExists: Boolean(executableInfo?.isFile()),
      version: versionInfo.version,
      versionSource: versionInfo.source,
      bundleDir: typeof env.DSH_INSTALL_DIR === 'string' ? env.DSH_INSTALL_DIR : null,
    },
    plugins,
    sessions,
    workspaces: {
      file: workspaceState.file,
      exists: workspaceState.exists,
      count: workspaceState.count,
      defaultWorkspaceId: workspaceState.defaultWorkspaceId,
      items: workspaceState.items,
    },
    warnings,
  }
}
