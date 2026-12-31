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
  '  --pair-existing     历史终端重新配对：读取已有角色状态，显式进入局域网配对模式',
  '  --no-open           不自动打开浏览器（诊断/自动化使用）',
  '  --help              显示本帮助',
  '',
  '首次在该状态目录启动时，会打开局域网配对向导；配对完成后自动启动源端或目标端。',
  '已有配对配置时，直接启动本机角色并打开对应界面。',
  '使用 --pair-existing 时，可以把已有配置/角色状态的历史终端作为配对的一方，与新终端互相发现。',
  '已有手动配置（存在 role-state.json 但没有 setup.json）的状态目录不会被自动覆盖，请继续使用原来的启动方式。',
  '',
  '桌面快捷方式可使用脚本 scripts/install-desktop-entry.ps1 创建。',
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
      throw new Error(`${spec.role === 'source' ? '源端' : '目标端'}界面端口上已有应用实例在运行；请先关闭它，再重新双击桌面入口。`)
    }
    if (!noOpen) openUrl(spec.localUrl)
    return { alreadyRunning: true, child: null, spec }
  }
  if (spec.role === 'source') {
    const hasRoleState = await fileExists(path.join(path.resolve(stateDir), 'role-state.json'))
    if (!hasRoleState) {
      const { host, port } = parsePeerAddress(config.peerUrl)
      await waitForTcp(host, port, { timeoutMs: targetWaitMs })
    }
  }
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

  const roleStateFile = path.join(stateDir, 'role-state.json')
  if (pairExisting) {
    if (!config && !(await fileExists(roleStateFile))) {
      throw new Error(`没有找到可重新配对的历史终端配置（${roleStateFile} 或 ${setupFilePath(stateDir)}）。`)
    }
    const healthUrls = []
    if (config) {
      healthUrls.push(config.role === 'source'
        ? `http://127.0.0.1:${config.uiPort}/api/health`
        : `http://127.0.0.1:${config.uiPort}/api/target/status`)
    } else {
      healthUrls.push('http://127.0.0.1:43160/api/health', 'http://127.0.0.1:43171/api/target/status')
    }
    for (const healthUrl of healthUrls) {
      if (await isHttpReady(healthUrl)) {
        throw new Error('检测到本机角色应用仍在运行。请先关闭当前应用窗口，再使用 --pair-existing 进入重新配对模式。')
      }
    }
  }

  if (!pairExisting && await fileExists(roleStateFile)) {
    throw new Error(
      `状态目录 ${stateDir} 中已有手动配置的角色状态，但没有新的配对配置（${setupFilePath(stateDir)}）。`
      + ' 为避免改动正在使用的所有权状态，本入口不会自动覆盖它。请继续使用原来的启动方式；'
      + ' 如需与新终端重新配对，请先关闭本机应用并使用 --pair-existing；如需首次配对，请指定一个全新的 --state-dir。',
    )
  }

  activeOnboarding = await createOnboardingService({
    stateDir,
    mode: pairExisting ? 're-pair' : 'new',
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
