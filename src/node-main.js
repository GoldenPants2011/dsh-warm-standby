import { parseArgs } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { APP_INFO } from './app-info.js'
import { getActivityLogger } from './activity-log.js'
import { createNodeConsole } from './console-server.js'
import { readLinkKey } from './link-crypto.js'
import { createReceiverServer } from './receiver-server.js'
import {
  createInitialRelationship,
  migrateLegacyRoleState,
  RelationshipError,
  RelationshipStore,
  relationshipSummary,
} from './relationship.js'
import { readSetupConfig } from './setup-config.js'
import { resolveStandbyPaths, describeStandbyPaths } from './standby-paths.js'
import { createStandbyGuard } from './standby-guard.js'

function printUsage() {
  console.log([
    `${APP_INFO.name} ${APP_INFO.version} · ${APP_INFO.phaseLabel}`,
    '',
    '用法：node src/node-main.js [选项]',
    '',
    '  --state-dir <目录>     应用状态目录（默认使用 launcher 传入或本机应用数据目录）',
    '  --link-key-file <文件> 与对端共享的连接密钥文件',
    '  --dsh-home <目录>      DSH 数据目录',
    '  --dsh-executable <文件> DSH 可执行文件',
    '  --profile <名称>       DSH profile 名称',
    '  --ui-port <端口>       覆盖控制台端口（默认读取 setup.json）',
    '  --link-port <端口>     覆盖链路端口（默认读取 setup.json）',
    '  --help                 显示本帮助',
    '',
    '每个节点同时运行回环控制台与加密接收代理；控制台跟随当前 active 节点。',
    '应用不会启动或终止 DSH；切换只做计划内停源、最终同步、刷新待命端与提升，DSH 由操作者手动启动/停止。',
  ].join('\n'))
}

let values
try {
  ;({ values } = parseArgs({
    options: {
      'state-dir': { type: 'string' },
      'link-key-file': { type: 'string' },
      'dsh-home': { type: 'string' },
      'dsh-executable': { type: 'string' },
      profile: { type: 'string' },
      'ui-port': { type: 'string' },
      'link-port': { type: 'string' },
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

const stateDir = path.resolve(
  values['state-dir'] ?? process.env.DSH_STANDBY_STATE_DIR ?? path.join(os.homedir(), 'AppData', 'Local', 'dsh-warm-standby'),
)

let setup
try {
  setup = await readSetupConfig(stateDir)
} catch (error) {
  console.error(`启动配置不可用：${error.message}`)
  process.exit(1)
}
if (!setup) {
  console.error('尚未配对：请通过桌面入口或配对向导完成本机缓存目录配置与配对后再启动。')
  process.exit(1)
}

const nodeId = setup.nodeId
const dshHome = path.resolve(
  values['dsh-home'] ?? process.env.DSH_HOME ?? setup.dshHome ?? path.join(os.homedir(), '.dsh'),
)
const dshExecutable = values['dsh-executable'] ?? setup.dshExecutable ?? null
const profile = values.profile ?? setup.profile ?? null
const linkKeyFile = path.resolve(values['link-key-file'] ?? setup.linkKeyFile)
const uiPort = Number(values['ui-port'] ?? setup.uiPort)
const linkPort = Number(values['link-port'] ?? setup.linkPort)
const listenHost = setup.listenHost
if (!Number.isInteger(uiPort) || uiPort < 0 || uiPort > 65535 || !Number.isInteger(linkPort) || linkPort < 0 || linkPort > 65535) {
  console.error('端口配置无效。')
  process.exit(2)
}

let linkKey
try {
  linkKey = await readLinkKey(linkKeyFile)
} catch (error) {
  console.error(`连接密钥不可用：${error.message}`)
  process.exit(1)
}

const relationshipStore = new RelationshipStore({ stateDir, nodeId })
let relationship
try {
  relationship = await relationshipStore.read()
} catch (error) {
  if (error instanceof RelationshipError && error.code === 'relationship_missing') {
    let legacyRelationship = null
    try {
      legacyRelationship = await migrateLegacyRoleState(stateDir, nodeId)
    } catch (migrationError) {
      console.error(`无法迁移旧角色状态：${migrationError.message}`)
      process.exit(1)
    }
    relationship = legacyRelationship ?? createInitialRelationship({
      localNode: nodeId,
      activeNode: 'source',
      relationshipId: setup.relationshipId,
      epoch: 1,
    })
    relationship = await relationshipStore.write(relationship)
    console.log(`已初始化关系状态：节点 ${relationship.nodeId}，当前 active=${relationship.activeNodeId}，epoch=${relationship.epoch}`)
  } else {
    console.error(`关系状态不可用：${error.message}`)
    process.exit(1)
  }
}
if (!relationship) {
  console.error('关系状态无法初始化。')
  process.exit(1)
}
if (relationship.relationshipId !== setup.relationshipId) {
  console.error(`关系状态与启动配置不匹配：relationship=${relationship.relationshipId}，setup=${setup.relationshipId}。请停止两端后重新配对。`)
  process.exit(1)
}

const standbyPaths = resolveStandbyPaths({ stateDir, side: 'node' })
const activityLog = getActivityLogger({ stateDir, app: 'node', logsDir: standbyPaths.effective.logsDir })
const guard = createStandbyGuard({
  relationshipStore,
  dshExecutable,
  log: (event, message, details) => activityLog.state(event, message, details ?? {}),
})

const receiverServer = createReceiverServer({
  stateDir,
  nodeId,
  relationshipStore,
  linkKey,
  dshHome,
  dshExecutable,
  profileName: profile ?? 'desktop',
  standbyPaths,
  guard,
})

const detectionOptions = {
  dshHome,
  ...(profile ? { profile } : {}),
  ...(dshExecutable ? { env: { ...process.env, DSH_NODE_EXECUTABLE: dshExecutable } } : {}),
}

const consoleServer = createNodeConsole({
  stateDir,
  nodeId,
  relationshipStore,
  peerUrl: setup.peerUrl,
  linkKeyFile,
  dshHome,
  dshExecutable,
  profile,
  detectionOptions,
  autoSync: true,
  guard,
})

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = error => reject(error)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.off('error', onError)
      resolve(server.address())
    })
  })
}

try {
  await listen(receiverServer, linkPort, listenHost)
  await listen(consoleServer, uiPort, '127.0.0.1')
} catch (error) {
  console.error(error?.code === 'EADDRINUSE'
    ? `端口冲突：${error.message}。请关闭占用端口的实例后再启动。`
    : `启动失败：${error.message}`)
  process.exit(1)
}

guard.start()
const isActive = relationship.activeNodeId === relationship.nodeId
console.log(`${APP_INFO.name} ${APP_INFO.version} · 节点 ${nodeId === 'source' ? 'A' : 'B'} · ${isActive ? 'active（控制台可操作）' : 'standby（控制台只读）'}`)
console.log(`控制台：http://127.0.0.1:${uiPort}/`)
console.log(`接收端口：${listenHost}:${linkPort}`)
console.log(`关系：relationship=${relationship.relationshipId}，active=${relationship.activeNodeId}，epoch=${relationship.epoch}`)
console.log(`DSH 数据：${dshHome}`)
console.log(`本机目录：${describeStandbyPaths(standbyPaths).entries.map(entry => `${entry.label}=${entry.path}`).join('；')}`)
console.log('应用不会启动或终止 DSH；请由操作者在正确节点手动启动/停止。')

let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  guard.stop()
  receiverServer.close()
  consoleServer.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// Export for diagnostics/tests.
export const node = {
  setup,
  relationship: relationshipSummary(relationship),
  stateDir,
  receiverServer,
  consoleServer,
  guard,
}
