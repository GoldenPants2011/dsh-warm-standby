import { parseArgs } from 'node:util'
import path from 'node:path'
import { APP_INFO } from './app-info.js'
import { createLinkClientFromFile } from './link-client.js'
import { LinkError } from './link-crypto.js'
import { RoleFailbackError, failbackSourceOwnership } from './role-failback.js'
import { RoleStateStore, roleStateSummary } from './role-state.js'
import { resolveStateDir } from './state.js'

function printUsage() {
  console.log([
    `${APP_INFO.name} ${APP_INFO.version} · 角色回切`,
    '',
    '用法：node src/failback.js --confirm [选项]',
    '',
    '选项：',
    '  --confirm              必需；显式确认把活动写者从目标端回切到本机源端',
    '  --state-dir <目录>     源端状态目录（默认 DSH_STANDBY_STATE_DIR 或本机应用数据目录）',
    '  --peer-url <地址>      目标接收端地址（默认 DSH_STANDBY_PEER_URL）',
    '  --link-key-file <文件> 与目标接收端共享的连接密钥文件（默认 DSH_STANDBY_LINK_KEY_FILE 或 <状态目录>/link-key.txt）',
    '  --help                 显示本帮助',
    '',
    '回切条件：本机源端为 fenced/owner=target，目标端为 active/owner=target，两端激活标识与代次一致，',
    '且目标端 DSH 进程数为 0。流程：源端进入 fenced/owner=source 中间态 → 目标端归档旧激活备份/',
    'apply 记录并降级为 standby/owner=source → 本机恢复 active/owner=source，代次 +1。',
    '本命令不会停止或启动 DSH。',
  ].join('\n'))
}

let values
try {
  ;({ values } = parseArgs({
    options: {
      'state-dir': { type: 'string' },
      'peer-url': { type: 'string' },
      'link-key-file': { type: 'string' },
      confirm: { type: 'boolean', default: false },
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
if (!values.confirm) {
  console.error('拒绝执行：必须显式提交 --confirm。')
  printUsage()
  process.exit(2)
}

const env = process.env
const stateDir = values['state-dir'] ?? env.DSH_STANDBY_STATE_DIR ?? resolveStateDir({ env })
const peerUrl = values['peer-url'] ?? env.DSH_STANDBY_PEER_URL ?? null
const linkKeyFile = values['link-key-file'] ?? env.DSH_STANDBY_LINK_KEY_FILE ?? path.join(stateDir, 'link-key.txt')
if (!peerUrl) {
  console.error('缺少目标接收端地址：请使用 --peer-url 或设置 DSH_STANDBY_PEER_URL。')
  process.exit(2)
}

const roleStore = new RoleStateStore({ stateDir, localRole: 'source' })
let role
try {
  role = await roleStore.read()
} catch (error) {
  console.error(`无法读取源端角色状态：${error.message}`)
  process.exit(1)
}
if (role.state !== 'fenced' || role.owner !== 'target' || !role.activationId) {
  console.error(`当前源端角色为 ${role.state}/${role.owner}/gen${role.generation}，不是由目标端接管的 fenced/owner=target 状态，无需或不能回切。`)
  process.exit(2)
}

let client
try {
  client = await createLinkClientFromFile({ baseUrl: peerUrl, keyFile: linkKeyFile })
} catch (error) {
  console.error(`无法初始化目标端连接：${error.message}`)
  process.exit(1)
}

let targetRole = null
try {
  const finalRole = await failbackSourceOwnership({
    roleStore,
    activationId: role.activationId,
    demote: async payload => {
      const response = await client.activationFailback(payload)
      targetRole = response?.roleState ?? null
      if (!targetRole || targetRole.state !== 'standby' || targetRole.owner !== 'source') {
        throw new RoleFailbackError('role_failback_unexpected_target_state', '目标端回切返回了意外角色状态。')
      }
    },
  })
  try {
    await client.ping({ sourceRole: roleStateSummary(finalRole) })
  } catch (error) {
    console.error(`提示：回切已完成，但刷新目标端源角色镜像失败：${error.message}`)
  }
  console.log(`回切完成：源端 ${finalRole.state}/${finalRole.owner}/gen${finalRole.generation}；目标端 ${targetRole?.state}/${targetRole?.owner}/gen${targetRole?.generation}`)
  console.log('目标端旧的激活备份记录与工作区/DSH apply 记录已归档。后续如再次激活，需要重新创建目标端激活前备份并重新同步。')
} catch (error) {
  const code = error instanceof RoleFailbackError || error instanceof LinkError ? error.code : 'role_failback_failed'
  console.error(`回切失败（${code}）：${error.message}`)
  try {
    const current = await roleStore.read()
    console.error(`源端当前角色：${current.state}/${current.owner}/gen${current.generation}`)
  } catch {}
  if (targetRole) console.error(`目标端角色：${targetRole.state}/${targetRole.owner}/gen${targetRole.generation}`)
  process.exitCode = 1
}
