import { parseArgs } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { stat } from 'node:fs/promises'
import { APP_INFO } from './app-info.js'
import { probeTargetSystem } from './activation-preflight.js'
import { backfillSessionProjectionCaches } from './session-projections.js'

function printUsage() {
  console.log([
    `${APP_INFO.name} ${APP_INFO.version} · 会话标题投影缓存回填`,
    '',
    '用法：node src/backfill-projections.js --confirm [选项]',
    '',
    '选项：',
    '  --confirm              必需；确认 DSH 已停止并允许写入派生投影缓存',
    '  --dsh-home <目录>      DSH 数据目录（默认 DSH_HOME 或 ~/.dsh）',
    '  --help                 显示本帮助',
    '',
    '对没有 session_projcache 记录的会话，从 session.v*.jsonl.zstd 折叠标题与列表元数据，',
    '写入 <dshHome>/storages/session_projcache/sessions/<会话ID>.json。已有缓存不覆盖，',
    '不会修改会话日志、工作区或角色状态；目标 DSH 必须处于停止状态。',
  ].join('\n'))
}

let values
try {
  ;({ values } = parseArgs({
    options: {
      confirm: { type: 'boolean', default: false },
      'dsh-home': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  }))
} catch (error) {
  console.error(`参数错误：${error.message}`)
  process.exit(2)
}

if (values.help) {
  printUsage()
  process.exit(0)
}
if (values.confirm !== true) {
  console.error('必须显式提交 --confirm 才能回填会话标题投影缓存。')
  process.exit(2)
}

const dshHome = path.resolve(values['dsh-home'] ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'))
try {
  const info = await stat(dshHome)
  if (!info.isDirectory()) throw new Error('不是目录')
} catch (error) {
  console.error(`DSH 数据目录不可用：${error.message}`)
  process.exit(1)
}

let probe
try {
  probe = await probeTargetSystem({})
} catch (error) {
  console.error(`无法确认 DSH 进程状态：${error.message}`)
  process.exit(1)
}
if (probe?.dshProcessCount !== 0) {
  console.error(`检测到 ${probe?.dshProcessCount ?? '未知'} 个 DSH 进程；请先完全退出 DSH 再回填。`)
  process.exit(1)
}

try {
  const summary = await backfillSessionProjectionCaches({ dshHome })
  console.log(
    `投影缓存回填完成：扫描 ${summary.scanned} 个会话，写入 ${summary.written} 条，`
    + `已有缓存 ${summary.skippedExisting} 条，跳过不支持或空会话 ${summary.skippedUnsupported} 条，`
    + `错误 ${summary.errors.length} 条。`,
  )
  for (const error of summary.errors.slice(0, 10)) {
    console.error(`- ${error.sessionId}: ${error.code}`)
  }
  if (summary.errors.length > 0) process.exitCode = 1
} catch (error) {
  console.error(`投影缓存回填失败：${error.message}`)
  process.exit(1)
}
