import { parseArgs } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { APP_INFO } from './app-info.js'
import { runSourceActivation, ActivationRunError } from './activation-run.js'
import { createLinkClientFromFile } from './link-client.js'
import { LinkError } from './link-crypto.js'
import { RoleStateStore } from './role-state.js'
import { detectDshAncestor, stopSourceDsh } from './source-process-control.js'
import { resolveStateDir } from './state.js'

function printUsage() {
  console.log([
    `${APP_INFO.name} ${APP_INFO.version} · 独立激活器`,
    '',
    '用法：node src/activate.js --confirm [选项]',
    '',
    '选项：',
    '  --confirm              必需；显式确认执行写栅栏、目标写入与（默认的）所有权翻转',
    '  --write-only           只执行写栅栏与目标写入，在所有权翻转前停止；目标保持待命、源端保持 fenced，之后可单独翻转',
    '  --stop-source          可选；启用时先确认源端写入安静，再停止本机所有 DeepSeek Harness 进程并等待为 0',
    '  --drain-ms <毫秒>      停源前的源端数据安静窗口（默认 5000；设为 0 显式跳过安静检查）',
    '  --drain-timeout-ms <毫秒> 安静检查最长等待（默认 60000）',
    '  --dsh-home <目录>      源端 DSH 数据目录（默认 DSH_STANDBY_DSH_HOME / DSH_HOME / ~/.dsh），用于安静检查',
    '  --state-dir <目录>     源端状态目录（默认 DSH_STANDBY_STATE_DIR 或本机应用数据目录）',
    '  --peer-url <地址>      目标接收端地址（默认 DSH_STANDBY_PEER_URL）',
    '  --link-key-file <文件> 与目标接收端共享的连接密钥文件（默认 DSH_STANDBY_LINK_KEY_FILE 或 <状态目录>/link-key.txt）',
    '  --help                 显示本帮助',
    '',
    '执行顺序：校验激活确认与源端角色 → 确认目标端待命 →（启用 --stop-source 时：确认源端写入',
    '          安静→停止源端 DSH）→ 确认源端 DSH 已停止 → 源端写栅栏 → 目标端写入工作区文件',
    '          → 目标端写入目标 DSH 数据 → 所有权翻转（目标端 active）。',
    '          使用 --write-only 时在目标端写入目标 DSH 数据后停止，不执行最后的所有权翻转。',
    '',
    '默认要求源端 DSH 已停止。启用 --stop-source 时，必须从不受源端 DSH 管理的独立终端运行；',
    '安静检查只观察 DSH 的 sessions/attachments/storages 元数据，不扫描工作区文件，仍应确认',
    '没有正在写入的 Agent/定时任务。本命令不会启动目标 DSH。',
    '运行前请确认目标 DSH 保持停止、已有激活前备份且激活确认未过期。',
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
      'write-only': { type: 'boolean', default: false },
      'stop-source': { type: 'boolean', default: false },
      'drain-ms': { type: 'string' },
      'drain-timeout-ms': { type: 'string' },
      'dsh-home': { type: 'string' },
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
const dshHome = values['dsh-home'] ?? env.DSH_STANDBY_DSH_HOME ?? env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const drainMs = values['drain-ms'] === undefined ? 5000 : Number(values['drain-ms'])
const drainTimeoutMs = values['drain-timeout-ms'] === undefined ? 60000 : Number(values['drain-timeout-ms'])
if (!peerUrl) {
  console.error('缺少目标接收端地址：请使用 --peer-url 或设置 DSH_STANDBY_PEER_URL。')
  process.exit(2)
}
if (!Number.isFinite(drainMs) || !Number.isInteger(drainMs) || drainMs < 0) {
  console.error('--drain-ms 必须是非负整数毫秒。')
  process.exit(2)
}
if (!Number.isFinite(drainTimeoutMs) || !Number.isInteger(drainTimeoutMs) || drainTimeoutMs <= 0) {
  console.error('--drain-timeout-ms 必须是正整数毫秒。')
  process.exit(2)
}
if (values['stop-source'] && drainMs > 0 && drainTimeoutMs < drainMs) {
  console.error('--drain-timeout-ms 不能小于 --drain-ms。')
  process.exit(2)
}

if (values['stop-source']) {
  const ancestry = await detectDshAncestor()
  if (!ancestry.known) {
    console.error('拒绝启用 --stop-source：无法确认当前执行器独立于源端 DSH 进程树。请在不受 DSH 管理的独立终端运行，或手动停止源端 DSH 后不带该选项执行。')
    process.exit(2)
  }
  if (ancestry.insideDsh) {
    console.error('拒绝启用 --stop-source：当前执行器位于源端 DSH 进程树中，停止源端 DSH 会同时终止执行器。请在独立终端运行，或手动停止源端 DSH 后不带该选项执行。')
    process.exit(2)
  }
}
if (values['stop-source'] && drainMs === 0) {
  console.error('提示：已通过 --drain-ms 0 显式跳过源端数据安静窗口检查。')
}

let client
try {
  client = await createLinkClientFromFile({ baseUrl: peerUrl, keyFile: linkKeyFile })
} catch (error) {
  console.error(`无法初始化目标端连接：${error.message}`)
  process.exit(1)
}

const roleStore = new RoleStateStore({ stateDir, localRole: 'source' })
try {
  const run = await runSourceActivation({
    stateDir,
    roleStore,
    client,
    confirm: true,
    writeOnly: values['write-only'],
    stopSource: values['stop-source'],
    ...(values['stop-source'] ? {
      sourceStop: stopSourceDsh,
      ...(drainMs > 0 ? {
        drainSource: true,
        drainMs,
        drainTimeoutMs,
        dshHome,
      } : {}),
    } : {}),
  })
  console.log(`${run.mode === 'write-only' ? '仅写入完成（未翻转所有权）' : '激活器完成'}：运行 ${run.runId}，激活标识 ${run.activationId}`)
  for (const step of run.steps) {
    console.log(`  [完成] ${step.label}`)
  }
  console.log(`源端角色：${run.sourceRoleAfter?.state ?? '—'} · 所有者 ${run.sourceRoleAfter?.owner ?? '—'} · 代次 ${run.sourceRoleAfter?.generation ?? '—'}`)
  if (run.ownershipFlipped === true) {
    console.log('所有权已交给目标端。本命令没有启动目标 DSH；请在目标交互式桌面启动 DSH 并验证会话与工作区。')
  } else {
    console.log('目标数据已写入但所有权未翻转：目标端保持待命，源端保持 fenced。确认无误后再单独执行所有权翻转。本命令没有启动目标 DSH。')
  }
} catch (error) {
  const code = error instanceof ActivationRunError || error instanceof LinkError ? error.code : 'activation_failed'
  console.error(`激活器失败（${code}${error.step ? `，步骤 ${error.step}` : ''}）：${error.message}`)
  if (error.run?.steps) {
    for (const step of error.run.steps) {
      if (step.state === 'done') console.log(`  [完成] ${step.label}`)
      else if (step.state === 'failed') console.log(`  [失败] ${step.label}：${step.error?.message ?? ''}`)
    }
  }
  console.error('已完成的步骤不会自动回滚；请查看运行记录与目标端备份后再决定是否重试。')
  process.exitCode = 1
}
