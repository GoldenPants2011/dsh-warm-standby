import { parseArgs } from 'node:util'
import path from 'node:path'
import { APP_INFO } from './app-info.js'
import { createStandbyServer } from './server.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

function printUsage() {
  console.log([
    `${APP_INFO.name} ${APP_INFO.version} · ${APP_INFO.phaseLabel}`,
    '',
    '用法：node src/main.js [选项]',
    '',
    '选项：',
    '  --port <端口>          监听端口（默认 43160，可用 DSH_STANDBY_PORT 覆盖）',
    '  --host <地址>          回环地址 127.0.0.1 / localhost / ::1（默认 127.0.0.1）',
  '  --dsh-home <目录>      DSH 数据目录（默认 DSH_HOME 或 ~/.dsh）',
  '  --dsh-executable <文件> DSH 可执行文件（DSH 停止时也能解析版本；默认读取 DSH_NODE_EXECUTABLE/DSH_EXECUTABLE 或运行进程）',
  '  --profile <名称>       DSH profile 名称（默认 DSH_PROFILE 或 desktop）',
    '  --profile-dir <目录>   显式指定 DSH profile 目录',
    '  --state-dir <目录>     应用状态/基线目录（默认 DSH_STANDBY_STATE_DIR 或本机应用数据目录）',
    '  --peer-url <地址>      目标接收端地址，例如 http://target:43170（默认 DSH_STANDBY_PEER_URL）',
    '  --link-key-file <文件> 与目标接收端共享的连接密钥文件（默认 <状态目录>/link-key.txt 或 DSH_STANDBY_LINK_KEY_FILE）',
    '  --help                 显示本帮助',
    '',
    '应用不会自动启动 DSH；同步、预检与备份默认只读，所有目标写入与角色变更均需显式确认。',
  ].join('\n'))
}

let values
try {
  ;({ values } = parseArgs({
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      'dsh-home': { type: 'string' },
      'dsh-executable': { type: 'string' },
      profile: { type: 'string' },
      'profile-dir': { type: 'string' },
      'state-dir': { type: 'string' },
      'peer-url': { type: 'string' },
      'link-key-file': { type: 'string' },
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

const host = values.host ?? process.env.DSH_STANDBY_HOST ?? '127.0.0.1'
if (!LOOPBACK_HOSTS.has(host)) {
  console.error('当前框架只允许监听本机回环地址。')
  process.exit(2)
}

const portText = values.port ?? process.env.DSH_STANDBY_PORT ?? '43160'
const port = Number(portText)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`端口无效：${portText}`)
  process.exit(2)
}

const detectionOptions = {}
const dshHome = values['dsh-home'] ?? process.env.DSH_STANDBY_DSH_HOME
const profile = values.profile ?? process.env.DSH_STANDBY_PROFILE
const profileDir = values['profile-dir'] ?? process.env.DSH_STANDBY_PROFILE_DIR
if (dshHome) detectionOptions.dshHome = dshHome
if (profile) detectionOptions.profile = profile
if (profileDir) detectionOptions.profileDir = profileDir
const dshExecutable = values['dsh-executable'] ?? process.env.DSH_NODE_EXECUTABLE ?? process.env.DSH_EXECUTABLE
if (dshExecutable) {
  detectionOptions.env = {
    ...process.env,
    DSH_NODE_EXECUTABLE: path.resolve(dshExecutable),
  }
}
const stateDir = values['state-dir'] ?? process.env.DSH_STANDBY_STATE_DIR ?? null
const peerUrl = values['peer-url'] ?? process.env.DSH_STANDBY_PEER_URL ?? null
const linkKeyFile = values['link-key-file'] ?? process.env.DSH_STANDBY_LINK_KEY_FILE ?? null

const server = createStandbyServer({
  detectionOptions,
  ...(stateDir ? { stateDir } : {}),
  peerUrl,
  linkKeyFile,
  autoSync: true,
})

const startupRoleCheck = await server.runStartupRoleCheck()
if (startupRoleCheck.blocked) {
  console.error(`启动角色核对失败（${startupRoleCheck.code ?? 'role_startup_blocked'}）：${startupRoleCheck.message ?? '无法确认本机角色状态。'}`)
  process.exit(1)
}
if (startupRoleCheck.configured && startupRoleCheck.online === false) {
  console.error('启动角色核对：目标端不可达，未取得对端基线；本机角色按持久化状态保留，写入仍受角色闸门限制。')
} else if (startupRoleCheck.online === true && startupRoleCheck.ok === false) {
  console.error('启动角色核对：双端角色不一致；界面会显示冲突，写入操作会被角色闸门拒绝。')
} else if (startupRoleCheck.online === true && startupRoleCheck.ok === true) {
  console.log('启动角色核对：双端角色一致。')
}

server.once('error', error => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已被占用，请换一个端口：--port <端口>`)
  } else {
    console.error(`启动失败：${error.message}`)
  }
  process.exitCode = 1
})

server.listen(port, host, () => {
  const address = server.address()
  const shownHost = host.includes(':') ? `[${host}]` : host
  const shownPort = typeof address === 'object' && address ? address.port : port
  console.log(`${APP_INFO.name} ${APP_INFO.version} · ${APP_INFO.phaseLabel}`)
  console.log(`本机地址：http://${shownHost}:${shownPort}`)
  console.log('当前提供环境检测、清单/增量检测与目标暂存同步；本机界面仅监听回环地址，按 Ctrl+C 结束。')
})

let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(1), 3000).unref()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
