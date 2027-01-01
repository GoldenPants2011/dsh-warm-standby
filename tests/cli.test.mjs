import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CLI_COMMANDS } from '../src/cli.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliPath = path.join(projectRoot, 'src', 'cli.js')

test('CLI exposes only the symmetric node workflow commands', () => {
  assert.deepEqual(Object.keys(CLI_COMMANDS).sort(), ['backfill', 'keygen', 'node', 'setup'])
  assert.equal(CLI_COMMANDS.node.script, 'node-main.js')
  assert.equal(CLI_COMMANDS.setup.script, 'launcher.js')
  for (const retired of ['source', 'target', 'activate', 'failback']) {
    assert.equal(Object.prototype.hasOwnProperty.call(CLI_COMMANDS, retired), false)
  }
})

test('CLI help lists the node workflow and version prints the app version', () => {
  const help = spawnSync(process.execPath, [cliPath, 'help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /setup/)
  assert.match(help.stdout, /node/)
  assert.doesNotMatch(help.stdout, /activate/)
  const version = spawnSync(process.execPath, [cliPath, 'version'], { encoding: 'utf8' })
  assert.equal(version.status, 0, version.stderr)
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/)
})

test('unknown CLI commands fail with usage', () => {
  const result = spawnSync(process.execPath, [cliPath, 'activate'], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /未知命令/)
})
