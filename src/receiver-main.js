import { parseArgs } from 'node:util'
import path from 'node:path'
import { APP_INFO } from './app-info.js'
import { readLinkKey } from './link-crypto.js'
import { PathMappingStore } from './path-mapping.js'
import { createReceiverServer } from './receiver-server.js'
import { createReceiverUiServer } from './receiver-ui-server.js'
import { createOperationTracker } from './operation-progress.js'
import { createTargetStartupGuard } from './target-startup-guard.js'
import { getActivityLogger } from './activity-log.js'
import { RoleStateStore } from './role-state.js'
import { resolveStandbyPaths } from './standby-paths.js'
import { resolveStateDir } from './state.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

function printUsage() {
  console.log([
    `${APP_INFO.name} ${APP_INFO.version} · 目标接收端`,
    '',
    '用法：node src/receiver-main.js --link-key-file <密钥文件> [选项]',
    '',
    '选项：',
    '  --host <地址>            监听地址（默认 127.0.0.1；跨机测试用 0.0.0.0 或局域网 IP）',
    '  --port <端口>            监听端口（默认 43170，可用 DSH_STANDBY_RECEIVER_PORT 覆盖）',
    '  --state-dir <目录>       接收端状态目录（默认 DSH_STANDBY_STATE_DIR 或本机应用数据目录）',
    '  --staging-dir <目录>     暂存快照根（默认 <state-dir>/staging）',
    '  --link-key-file <文件>   与源端共享的 32 字节连接密钥文件',
    '  --dsh-home <目录>       目标端活动 DSH 数据目录（仅用于激活预检，不写入）',
    '  --dsh-executable <文件> 目标端 DSH 可执行文件（仅用于激活预检）',
    '  --ui-host <地址>         目标端本机界面监听地址（仅回环，默认 127.0.0.1）',
    '  --ui-port <端口>         目标端本机界面端口（默认 43171，可用 DSH_STANDBY_RECEIVER_UI_PORT 覆盖）',
    '  --no-ui                  不启动目标端本机界面',
    '  --help                   显示本帮助',
    '',
    '接收端默认只写暂存与自身状态；目标写入、Profile 安装、所有权声明与回切仅在源端经加密链路发起或目标端界面显式确认时执行。不会自动启动 DSH。',
  ].join('\n'))
}

let values
try {
  ;({ values } = parseArgs({
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'state-dir': { type: 'string' },
      'staging-dir': { type: 'string' },
      'link-key-file': { type: 'string' },
      'dsh-home': { type: 'string' },
      'dsh-executable': { type: 'string' },
      'ui-host': { type: 'string' },
      'ui-port': { type: 'string' },
      'no-ui': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  }))
} catch (error) {
  console.error(`参数错误：${error.message}`)
  printUsage()
  process.exit(2)
}
if (values.help) {
  printUsage()
  process.exit(0)
}

const host = values.host ?? process.env.DSH_STANDBY_RECEIVER_HOST ?? '127.0.0.1'
const portText = values.port ?? process.env.DSH_STANDBY_RECEIVER_PORT ?? '43170'
const port = Number(portText)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`端口无效：${portText}`)
  process.exit(2)
}
const uiDisabled = values['no-ui'] === true
const uiHost = values['ui-host'] ?? process.env.DSH_STANDBY_RECEIVER_UI_HOST ?? '127.0.0.1'
const uiPortText = values['ui-port'] ?? process.env.DSH_STANDBY_RECEIVER_UI_PORT ?? '43171'
const uiPort = Number(uiPortText)
if (!uiDisabled) {
  if (!LOOPBACK_HOSTS.has(uiHost)) {
    console.error('目标端界面只允许监听本机回环地址：127.0.0.1 / localhost / ::1。')
    process.exit(2)
  }
  if (!Number.isInteger(uiPort) || uiPort < 0 || uiPort > 65535) {
    console.error(`目标端界面端口无效：${uiPortText}`)
    process.exit(2)
  }
}
const stateDir = path.resolve(
  values['state-dir'] ?? process.env.DSH_STANDBY_STATE_DIR ?? resolveStateDir(),
)
const stagingDir = values['staging-dir'] ? path.resolve(values['staging-dir']) : null
const effectiveStagingDir = stagingDir ?? path.join(stateDir, 'staging')
let standbyPaths
try {
  standbyPaths = resolveStandbyPaths({ stateDir, side: 'target', stagingDirOverride: stagingDir })
} catch (error) {
  console.error(`热备目录配置不可用：${error.message}`)
  process.exit(2)
}
const linkKeyFile = path.resolve(
  values['link-key-file'] ?? process.env.DSH_STANDBY_LINK_KEY_FILE ?? path.join(stateDir, 'link-key.txt'),
)
const dshHomeText = values['dsh-home'] ?? process.env.DSH_STANDBY_TARGET_DSH_HOME ?? null
const dshExecutableText = values['dsh-executable'] ?? process.env.DSH_STANDBY_TARGET_DSH_EXECUTABLE ?? null
const dshHome = dshHomeText ? path.resolve(dshHomeText) : null
const dshExecutable = dshExecutableText ? path.resolve(dshExecutableText) : null

let linkKey
try {
  linkKey = await readLinkKey(linkKeyFile)
} catch (error) {
  console.error(`连接密钥不可用：${error.message}`)
  console.error('先生成密钥文件，例如：node src/link-keygen.js <密钥文件路径>')
  process.exit(2)
}

const roleStore = new RoleStateStore({ stateDir, localRole: 'target' })
try {
  await roleStore.ensure()
} catch (error) {
  console.error(`角色状态不可用：${error.message}`)
  process.exit(2)
}
const mappingStore = new PathMappingStore({ stateDir })
try {
  await mappingStore.ensure()
} catch (error) {
  console.error(`路径映射配置不可用：${error.message}`)
}

const operations = createOperationTracker()
const activityLog = getActivityLogger({ stateDir, app: 'target', logsDir: standbyPaths.effective.logsDir })
const startupGuard = createTargetStartupGuard({
  stateDir,
  stagingDir: standbyPaths.effective.stagingDir,
  dshExecutable,
  readRole: () => roleStore.ensure(),
  log: (event, message, details) => activityLog.action(event, message, details),
})
const server = createReceiverServer({
  stateDir,
  stagingDir: standbyPaths.effective.stagingDir,
  linkKey,
  roleStateStore: roleStore,
  pathMappingStore: mappingStore,
  dshHome,
  dshExecutable,
  standbyPaths,
  progress: operations,
  startupGuard,
})
let uiServer = null

function startTargetUi(linkPort) {
  uiServer = createReceiverUiServer({
    stateDir,
    stagingDir: effectiveStagingDir,
    linkPort,
    roleStateStore: roleStore,
    pathMappingStore: mappingStore,
    dshHome,
    standbyPaths,
    progress: operations,
    startupGuard,
  })
  uiServer.on('error', error => {
    if (error.code === 'EADDRINUSE') {
      console.error(`目标端界面端口 ${uiPort} 已被占用；加密接收端继续运行。`)
    } else {
      console.error(`目标端界面启动失败：${error.message}`)
    }
  })
  uiServer.listen(uiPort, uiHost, () => {
    const address = uiServer.address()
    const shownUiHost = uiHost.includes(':') ? `[${uiHost}]` : uiHost
    const shownUiPort = typeof address === 'object' && address ? address.port : uiPort
    console.log(`目标端界面：http://${shownUiHost}:${shownUiPort}/（仅本机回环）`)
  })
}

server.once('error', error => {
  if (error.code === 'EADDRINUSE') console.error(`端口 ${port} 已被占用。`)
  else console.error(`启动失败：${error.message}`)
  process.exitCode = 1
})
server.listen(port, host, () => {
  const address = server.address()
  const shownHost = host.includes(':') ? `[${host}]` : host
  const shownPort = typeof address === 'object' && address ? address.port : port
  console.log(`${APP_INFO.name} 目标接收端`)
  console.log(`监听地址：http://${shownHost}:${shownPort}`)
  console.log(`暂存目录：${effectiveStagingDir}`)
  console.log('仅写入暂存快照；不启动 DSH，不写活动 DSH 数据。按 Ctrl+C 结束。')
  startupGuard.start()
  if (!uiDisabled) startTargetUi(shownPort)
})

let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  startupGuard.stop()
  let pending = 1
  const finish = () => {
    pending -= 1
    if (pending <= 0) process.exit(0)
  }
  server.close(finish)
  if (uiServer?.listening) {
    pending += 1
    uiServer.close(finish)
  }
  setTimeout(() => process.exit(1), 3000).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
