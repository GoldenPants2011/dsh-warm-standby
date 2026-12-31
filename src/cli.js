#!/usr/bin/env node
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_INFO } from './app-info.js'

const here = path.dirname(fileURLToPath(import.meta.url))

export const CLI_COMMANDS = Object.freeze({
  setup: { script: 'launcher.js', summary: '单桌面入口：首次配对、启动已配对应用或历史终端重新配对' },
  source: { script: 'main.js', summary: '启动本机源端应用与回环界面' },
  target: { script: 'receiver-main.js', summary: '启动目标接收端与目标端回环界面' },
  activate: { script: 'activate.js', summary: '执行受控激活；支持只写入与显式停源' },
  failback: { script: 'failback.js', summary: '把活动写者从目标端回切到源端' },
  backfill: { script: 'backfill-projections.js', summary: '补缺失的会话标题投影缓存（要求 DSH 已停止）' },
  keygen: { script: 'link-keygen.js', summary: '生成 32 字节共享连接密钥' },
})

function printUsage(stream = process.stdout) {
  stream.write([
    `${APP_INFO.name} ${APP_INFO.version} · ${APP_INFO.phaseLabel}`,
    '',
    '用法：dsh-warm-standby <命令> [选项]',
    '      node src/cli.js <命令> [选项]',
    '',
    '命令：',
    ...Object.entries(CLI_COMMANDS).map(([name, command]) =>
      `  ${name.padEnd(10)} ${command.summary}`),
    '  help       显示本帮助（也可用 --help 或 -h）',
    '  version    显示版本号（也可用 --version 或 -v）',
    '',
    '每个命令的选项会原样转发给对应入口；使用 `<命令> --help` 查看详细选项。',
    '`help <命令>` 也可显示该命令的帮助。',
    '',
    '示例：',
    '  node src/cli.js keygen D:\\dsh-standby\\link-key.txt',
    '  node src/cli.js source --peer-url http://<目标机地址>:43170 --link-key-file D:\\dsh-standby\\link-key.txt',
    '  node src/cli.js activate --confirm --write-only',
    '  npm link    # 可选：全局安装 dsh-warm-standby 命令',
  ].join('\n') + '\n')
}

function runScript(script, args) {
  const child = spawn(process.execPath, [path.join(here, script), ...args], {
    stdio: 'inherit',
  })

  child.once('error', error => {
    console.error(`无法启动 ${script}：${error.message}`)
    process.exitCode = 1
  })

  let requestedStop = false
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      requestedStop = true
      if (child.exitCode === null) child.kill(signal)
    })
  }

  child.once('exit', (code, signal) => {
    if (signal && !requestedStop) {
      process.exitCode = 1
    } else if (signal) {
      process.exitCode = 0
    } else {
      process.exitCode = code ?? 1
    }
  })
}

const args = process.argv.slice(2)
const name = args[0]

if (!name || name === 'help' || name === '--help' || name === '-h') {
  const topic = name === 'help' ? args[1] : null
  if (topic && CLI_COMMANDS[topic]) {
    runScript(CLI_COMMANDS[topic].script, ['--help'])
  } else {
    printUsage()
  }
} else if (name === 'version' || name === '--version' || name === '-v') {
  console.log(APP_INFO.version)
} else if (CLI_COMMANDS[name]) {
  runScript(CLI_COMMANDS[name].script, args.slice(1))
} else {
  console.error(`未知命令：${name}`)
  printUsage(process.stderr)
  process.exitCode = 2
}
