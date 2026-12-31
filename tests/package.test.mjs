import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliPath = path.join(projectRoot, 'src', 'cli.js')
const BADGE = '[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)'
const BADGE_DOCS = [
  'README.md',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'docs/ARCHITECTURE.md',
  'docs/OPERATIONS.md',
  'docs/IMPLEMENTATION.md',
]

function runCli(args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: projectRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`CLI timed out: ${args.join(' ')}: ${output}`))
    }, timeoutMs)
    child.stdout.on('data', chunk => { output += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { output += chunk.toString('utf8') })
    child.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', code => {
      clearTimeout(timer)
      resolve({ code, output })
    })
  })
}

test('package metadata declares the open-source release, license and CLI entry', async () => {
  const packageJson = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'))
  assert.equal(packageJson.name, 'dsh-warm-standby')
  assert.equal(packageJson.license, 'MIT')
  assert.equal(packageJson.private, true)
  assert.equal(packageJson.bin['dsh-warm-standby'], 'src/cli.js')
  assert.match(packageJson.repository.url, /github\.com\/GoldenPants2011\/dsh-warm-standby\.git$/)
  assert.match(packageJson.engines.node, />=22\.15\.0/)

  const license = await readFile(path.join(projectRoot, 'LICENSE'), 'utf8')
  assert.match(license, /^MIT License\n/)
  assert.match(license, /Copyright \(c\) 2026-2027 dsh-warm-standby contributors/)

  for (const file of [
    'README.md',
    'SECURITY.md',
    'CONTRIBUTING.md',
    'CHANGELOG.md',
    'docs/ARCHITECTURE.md',
    'docs/OPERATIONS.md',
    'docs/IMPLEMENTATION.md',
  ]) {
    await access(path.join(projectRoot, file))
  }

  const cli = await readFile(cliPath, 'utf8')
  assert.match(cli, /^#!\/usr\/bin\/env node\n/)
})

test('project documentation carries the official powered by dsh badge', async () => {
  for (const file of BADGE_DOCS) {
    const text = await readFile(path.join(projectRoot, file), 'utf8')
    assert.ok(text.trimEnd().endsWith(BADGE), `${file} should end with the official powered by dsh badge`)
  }
})

test('unified CLI exposes commands and forwards command help', async () => {
  const packageJson = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'))

  const help = await runCli(['help'])
  assert.equal(help.code, 0)
  for (const command of ['setup', 'source', 'target', 'activate', 'failback', 'backfill', 'keygen']) {
    assert.match(help.output, new RegExp(`\\b${command}\\b`))
  }

  const version = await runCli(['version'])
  assert.equal(version.code, 0)
  assert.equal(version.output.trim(), packageJson.version)

  const sourceHelp = await runCli(['source', '--help'])
  assert.equal(sourceHelp.code, 0)
  assert.match(sourceHelp.output, /--peer-url/)
  assert.match(sourceHelp.output, /不会自动启动 DSH/)

  const activateHelp = await runCli(['help', 'activate'])
  assert.equal(activateHelp.code, 0)
  assert.match(activateHelp.output, /--write-only/)
  assert.match(activateHelp.output, /不会启动目标 DSH/)

  const targetHelp = await runCli(['target', '--help'])
  assert.equal(targetHelp.code, 0)
  assert.match(targetHelp.output, /--link-key-file/)

  const unknown = await runCli(['unknown-command'])
  assert.equal(unknown.code, 2)
  assert.match(unknown.output, /未知命令/)
})
