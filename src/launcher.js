import { spawn } from 'node:child_process'
import net from 'node:net'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { APP_INFO } from './app-info.js'
import { readLinkKey } from './link-crypto.js'
import { createOnboardingService } from './onboarding.js'
import {
  buildRoleLaunchSpec,
  readSetupConfig,
  SetupConfigError,
  setupFilePath,
} from './setup-config.js'
import { resolveStateDir } from './state.js'

const CURRENT_FILE = fileURLToPath(import.meta.url)
const ONBOARDING_LINGER_MS = 60_000
const DEFAULT_HELP = [
  `${APP_INFO.name} ${APP_INFO.version} · 单桌面入口`,
  '',
  '用法：',
  '  node src/launcher.js [选项]',
  '',
  '选项：',
  '  --state-dir <目录>  使用指定的状态目录（默认 DSH_STANDBY_STATE_DIR 或本机应用数据目录）',
  '  --pair              无配对配置时打开配对与配对前目录配置；已有配对配置时直接启动（快捷方式默认使用）',
  '  --pair-existing     已弃用：已有关系的终端不能直接重新配对',
  '  --no-open           不自动打开浏览器（诊断/自动化使用）',
  '  --help              显示本帮助',
  '',
  '已有配对配置时，直接启动本机节点并打开控制台（带 --pair 也一样）；控制台跟随当前 active 节点，待命节点只读。',
  '没有配对配置时，默认隐藏配对向导；需显式使用 --pair 与保留本机配置的状态目录打开首次配对。',
  '需要重新配对时，请先解除旧关系并停止两端 DSH，再使用全新的状态目录完成首次配对。',
  '',
  '桌面快捷方式可使用脚本 scripts/install-desktop-entry.ps1 创建；快捷方式默认带 --pair，自动适配全新配对与已有配对。',
].join('\n')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function isEntry() {
  if (!process.argv[1]) return false
  return path.resolve(process.argv[1]).toLowerCase() === path.resolve(CURRENT_FILE).toLowerCase()
}

function parseLauncherArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'state-dir': { type: 'string' },
      pair: { type: 'boolean', default: false },
      'pair-existing': { type: 'boolean', default: false },
      'no-open': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  })
  return values
}

export function openUrl(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.on('error', () => {})
      child.unref()
      return true
    }
    const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(command, [url], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

async function fileExists(file) {
  try {
    const info = await stat(file)
    return info.isFile()
  } catch {
    return false
  }
}

export async function isHttpReady(url, timeoutMs = 1500) {
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
    return response.ok
  } catch {
    return false
  }
}

export async function waitForHttp(url, { timeoutMs = 30_000, intervalMs = 250, child = null } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`应用进程提前退出（退出代码 ${child.exitCode}）。`)
    }
    if (await isHttpReady(url, Math.min(1500, Math.max(250, deadline - Date.now())))) return true
    await sleep(intervalMs)
  }
  throw new Error(`等待应用界面就绪超时：${url}`)
}

export function waitForTcp(host, port, { timeoutMs = 60_000, intervalMs = 400 } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    const attempt = () => {
      if (settled) return
      let attemptDone = false
      const socket = net.createConnection({ host, port })
      const finish = ok => {
        if (attemptDone || settled) return
        attemptDone = true
        socket.destroy()
        if (ok) {
          settled = true
          resolve()
          return
        }
        if (Date.now() >= deadline) {
          fail(new Error(`等待目标端接收服务超时（${host}:${port}）。请确认目标端已启动并放行该端口。`))
          return
        }
        setTimeout(attempt, intervalMs)
      }
      socket.setTimeout(1200, () => finish(false))
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
    }
    attempt()
  })
}

function parsePeerAddress(peerUrl) {
  let parsed
  try {
    parsed = new URL(peerUrl)
  } catch {
    throw new Error('目标端地址无效。')
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80)
  return { host, port }
}

/**
 * Launch the normal source/target application for a paired setup. Returns once
 * the local UI is reachable (or an existing instance was found) and leaves the
 * child process running under the caller's supervision.
 */
export async function launchRole({
  config,
  stateDir,
  noOpen = false,
  allowExisting = true,
  targetWaitMs = 60_000,
  appReadyMs = 30_000,
} = {}) {
  if (!config) throw new Error('缺少配对配置。')
  if (!stateDir) throw new Error('缺少状态目录。')
  const spec = buildRoleLaunchSpec({ config, stateDir })
  await readLinkKey(config.linkKeyFile)
  if (await isHttpReady(spec.healthUrl)) {
    if (!allowExisting) {
      throw new Error('控制台端口上已有应用实例在运行；请先关闭它，再重新双击桌面入口。')
    }
    if (!noOpen) openUrl(spec.localUrl)
    return { alreadyRunning: true, child: null, spec }
  }
  // Both nodes run the same console + receiver process; no peer is required
  // before startup. If the peer is offline the console simply reports it.
  const child = spawn(process.execPath, [spec.entry, ...spec.args], {
    stdio: 'inherit',
    windowsHide: false,
  })
  try {
    await waitForHttp(spec.healthUrl, { child, timeoutMs: appReadyMs })
  } catch (error) {
    if (child.exitCode === null) child.kill()
    throw error
  }
  if (!noOpen) openUrl(spec.localUrl)
  return { alreadyRunning: false, child, spec }
}

function formatError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

async function holdWindow() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.DSH_STANDBY_NO_PAUSE === '1') return
  await new Promise(resolve => {
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      process.stdin.off('data', finish)
      try { process.stdin.pause() } catch {}
      resolve()
    }
    const timer = setTimeout(finish, 60_000)
    process.stderr.write('按回车关闭此窗口（60 秒后自动关闭）…\n')
    process.stdin.resume()
    process.stdin.once('data', finish)
  })
}

async function main(argv = process.argv.slice(2)) {
  let values
  try {
    values = parseLauncherArgs(argv)
  } catch (error) {
    console.error(`参数错误：${error.message}`)
    console.error(DEFAULT_HELP)
    process.exitCode = 2
    return
  }
  if (values.help) {
    console.log(DEFAULT_HELP)
    return
  }
  const stateDir = path.resolve(values['state-dir'] ?? resolveStateDir())
  const noOpen = values['no-open'] === true
  const pairExisting = values['pair-existing'] === true
  let activeChild = null
  let activeOnboarding = null
  let shuttingDown = false

  function shutdown(signal) {
    if (shuttingDown) return
    shuttingDown = true
    if (activeChild && activeChild.exitCode === null) {
      try { activeChild.kill(signal) } catch {}
    }
    if (activeOnboarding) {
      void activeOnboarding.stop().catch(() => {})
    }
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  let config
  try {
    config = await readSetupConfig(stateDir)
  } catch (error) {
    const detail = error instanceof SetupConfigError ? error.message : formatError(error)
    throw new Error(`启动配置不可用：${detail}`)
  }

  if (config && !pairExisting) {
    const result = await launchRole({ config, stateDir, noOpen, allowExisting: true })
    if (result.child) {
      activeChild = result.child
      result.child.once('exit', code => {
        if (activeOnboarding) void activeOnboarding.stop().catch(() => {})
        if (code === null) process.exitCode = 1
        else process.exitCode = code
      })
    }
    return
  }

  if (pairExisting) {
    throw new Error('当前版本不支持直接重新配对已有关系的终端。请先解除配对并停止两端 DSH，再使用全新的状态目录完成首次配对。')
  }

  if (await fileExists(path.join(stateDir, 'role-state.json'))) {
    throw new Error(
      `状态目录 ${stateDir} 中只有旧的角色状态，没有新的配对配置（${setupFilePath(stateDir)}）。`
      + ' 请保留现场并核对/迁移旧关系；如需首次配对，请指定一个全新的 --state-dir。',
    )
  }

  if (values.pair !== true) {
    throw new Error(
      '配对向导、配对前目录配置与缓存清理界面当前暂时隐藏。当前只启动已配对节点；'
      + '如需手动配对，请显式使用 --pair 并指定一个全新的 --state-dir。',
    )
  }

  activeOnboarding = await createOnboardingService({
    stateDir,
    mode: 'new',
  })
  activeOnboarding.setOnPaired(async pairedConfig => {
    try {
      const result = await launchRole({
        config: pairedConfig,
        stateDir,
        // The onboarding tab is already open and will be redirected to the
        // application URL once the normal process is reachable.
        noOpen: true,
        allowExisting: false,
      })
      if (!result.child) throw new Error('应用没有返回可用的子进程。')
      activeChild = result.child
      result.child.once('exit', code => {
        if (activeOnboarding) void activeOnboarding.stop().catch(() => {})
        if (code === null) process.exitCode = 1
        else process.exitCode = code
      })
      activeOnboarding.setRedirectTo(result.spec.localUrl)
      // Keep the temporary pairing endpoint open briefly for a lost final
      // acknowledgment, then stop it while the normal application keeps running.
      setTimeout(() => {
        void activeOnboarding?.stop().catch(() => {})
      }, ONBOARDING_LINGER_MS).unref?.()
    } catch (error) {
      console.error(`配对已完成，但应用启动失败：${formatError(error)}`)
      throw error
    }
  })
  const onboardingUrl = await activeOnboarding.listen()
  console.log(`配对向导：${onboardingUrl}`)
  if (!noOpen) openUrl(onboardingUrl)
}

if (isEntry()) {
  main().catch(async error => {
    console.error(`DSH 独立暖备：${formatError(error)}`)
    process.exitCode = 1
    await holdWindow()
  })
}

export { DEFAULT_HELP, parseLauncherArgs }
