import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, mkdir, readFile, rename, rm, stat, writeFile, copyFile } from 'node:fs/promises'
import path from 'node:path'
import { replaceFileWithRetry } from './atomic-file.js'
import { probeTargetSystem } from './process-probe.js'
import {
  PROFILE_SYNC_EXCLUDED_PLUGINS,
  readProfileStagingState,
  safeProfileRelativePath,
} from './profile-sync.js'

export const PROFILE_INSTALLATION_SCHEMA = 'dsh-warm-standby/profile-installation@1'

export class ProfileInstallError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ProfileInstallError'
    this.code = code
  }
}

function installationPath(stateDir) {
  return path.join(path.resolve(stateDir), 'profile-installation.json')
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

export async function readProfileInstallation(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir) return null
  let text
  try {
    text = await readFile(installationPath(stateDir), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (!parsed || parsed.schema !== PROFILE_INSTALLATION_SCHEMA) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Back up the target active profile, then install the staged plugin projection
 * (package.json + node_modules) into it. Requires DSH to be stopped. Other
 * target profile files (cordis.yml/cordis.patch.yml etc.) are preserved.
 */
export async function installStagedProfile({
  stateDir,
  dshHome,
  profileName = null,
  profileStagingRoot = null,
  backupRoot = null,
  probe = probeTargetSystem,
  now = new Date(),
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw new ProfileInstallError('state_dir_missing', '接收端状态目录不可用。')
  if (typeof dshHome !== 'string' || !dshHome) {
    throw new ProfileInstallError('target_dsh_home_unconfigured', '目标端未配置活动 DSH 数据目录。')
  }
  const staged = await readProfileStagingState(stateDir)
  if (!staged) {
    throw new ProfileInstallError('profile_staged_missing', '目标端没有已提交的暂存 Profile，无法安装。')
  }
  const folder = profileName ?? staged.profile?.folder ?? 'desktop'
  if (typeof folder !== 'string' || !/^[A-Za-z0-9._-]+$/.test(folder)) {
    throw new ProfileInstallError('profile_name_invalid', '目标 Profile 名称无效。')
  }
  const bundleDir = path.join(
    profileStagingRoot ? path.resolve(profileStagingRoot) : path.join(path.resolve(stateDir), 'profile-staging'),
    'bundles',
    staged.bundleId,
  )
  let inventory
  try {
    inventory = JSON.parse(await readFile(path.join(bundleDir, '.profile-inventory.json'), 'utf8'))
    const stagedPackage = JSON.parse(await readFile(path.join(bundleDir, 'package.json'), 'utf8'))
    if (!stagedPackage || typeof stagedPackage !== 'object') throw new Error('invalid package')
    const bundles = Array.isArray(stagedPackage?.dsh?.profile?.bundles)
      ? stagedPackage.dsh.profile.bundles
      : []
    if (bundles.some(name => PROFILE_SYNC_EXCLUDED_PLUGINS.includes(name))) {
      throw new ProfileInstallError('profile_staging_excluded_plugin', '暂存 Profile 包含被排除的旧迁移插件。')
    }
    for (const [name, spec] of Object.entries(stagedPackage.dependencies ?? {})) {
      if (typeof spec !== 'string' || /^(link|file):/i.test(spec)) {
        throw new ProfileInstallError('profile_staging_local_dependency', `暂存 Profile 包含本地 link/file 依赖：${name}`)
      }
    }
  } catch (error) {
    if (error instanceof ProfileInstallError) throw error
    throw new ProfileInstallError('profile_staged_bundle_invalid', `暂存 Profile bundle 不可用：${error.message}`, { cause: error })
  }

  let probeResult
  try {
    probeResult = await probe({})
  } catch (error) {
    throw new ProfileInstallError('target_process_probe_failed', `无法确认目标端 DSH 是否停止：${error.message}`)
  }
  if (probeResult?.dshProcessCount !== 0) {
    throw new ProfileInstallError(
      'target_dsh_running',
      probeResult?.dshProcessCount > 0
        ? `目标端仍有 ${probeResult.dshProcessCount} 个 DSH 进程；安装活动 Profile 前必须先停止 DSH。`
        : '无法确认目标端 DSH 进程数，拒绝安装活动 Profile。',
    )
  }

  const targetProfileDir = path.join(path.resolve(dshHome), 'profiles', folder)
  let profileInfo
  try {
    profileInfo = await stat(targetProfileDir)
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new ProfileInstallError('target_profile_missing', '目标端活动 Profile 目录不存在，拒绝安装。')
    }
    throw error
  }
  if (!profileInfo.isDirectory()) {
    throw new ProfileInstallError('target_profile_missing', '目标端活动 Profile 路径不是目录。')
  }
  const backupName = `profile-${now.toISOString().replace(/[:.]/g, '-')}`
  const backupDir = path.join(
    backupRoot ? path.resolve(backupRoot) : path.join(path.resolve(stateDir), 'activation-backups'),
    backupName,
  )
  await mkdir(path.dirname(backupDir), { recursive: true })
  try {
    await cp(targetProfileDir, backupDir, { recursive: true, force: true, errorOnExist: false })
  } catch (error) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {})
    throw new ProfileInstallError('target_profile_backup_failed', `目标 Profile 备份失败：${error.message}`, { cause: error })
  }

  const targetNodeModules = path.join(targetProfileDir, 'node_modules')
  try {
    await rm(targetNodeModules, { recursive: true, force: true })
    await cp(path.join(bundleDir, 'node_modules'), targetNodeModules, { recursive: true })
    await copyFile(path.join(bundleDir, 'package.json'), path.join(targetProfileDir, 'package.json'))
  } catch (error) {
    throw new ProfileInstallError(
      'target_profile_install_failed',
      `目标 Profile 安装失败（备份保留在接收端状态目录的 activation-backups/${backupName}）：${error.message}`,
      { cause: error },
    )
  }

  for (const file of Array.isArray(inventory.files) ? inventory.files : []) {
    const relativePath = safeProfileRelativePath(file.relativePath)
    const installed = path.join(targetProfileDir, ...relativePath.split('/'))
    const info = await stat(installed).catch(() => null)
    if (!info || info.size !== file.sizeBytes) {
      throw new ProfileInstallError('target_profile_verify_failed', `安装后 Profile 文件大小不一致：${relativePath}`)
    }
    if (await sha256File(installed) !== file.sha256) {
      throw new ProfileInstallError('target_profile_verify_failed', `安装后 Profile 文件哈希不一致：${relativePath}`)
    }
  }

  const record = {
    schema: PROFILE_INSTALLATION_SCHEMA,
    installedAt: now.toISOString(),
    bundleId: staged.bundleId,
    profileName: folder,
    backup: { name: backupName },
    summary: {
      bundles: staged.profile?.bundles?.length ?? 0,
      extraDependencies: staged.profile?.extraDependencies?.length ?? 0,
      files: inventory.files?.length ?? 0,
      totalBytes: staged.profile?.totalBytes ?? 0,
    },
  }
  const temporary = `${installationPath(stateDir)}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8')
  await replaceFileWithRetry(temporary, installationPath(stateDir))
  return record
}
