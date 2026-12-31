import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeNewLinkKey } from '../src/link-crypto.js'
import { RoleStateStore } from '../src/role-state.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function waitForBaseUrl(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`timed out starting CLI: ${output}`))
    }, timeoutMs)
    const onData = chunk => {
      output += chunk.toString('utf8')
      const match = output.match(/本机地址：http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d+)/)
      if (match) {
        cleanup()
        resolve(`http://127.0.0.1:${match[2]}`)
      }
    }
    const onExit = code => {
      cleanup()
      reject(new Error(`CLI exited early with code ${code}: ${output}`))
    }
    function cleanup() {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.stderr.off('data', onData)
      child.off('exit', onExit)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', onExit)
  })
}

function waitForExit(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`CLI did not exit: ${output}`))
    }, timeoutMs)
    const onData = chunk => {
      output += chunk.toString('utf8')
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', code => {
      clearTimeout(timer)
      resolve({ code, output })
    })
  })
}

test('main CLI accepts state, peer and link key options', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const keyFile = path.join(root, 'link-key.txt')
  await writeNewLinkKey(keyFile)
  await new RoleStateStore({ stateDir: path.join(root, 'app-state'), localRole: 'source' }).ensure()

  const peer = http.createServer((request, response) => {
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'invalid_link_request' }))
  })
  await new Promise((resolve, reject) => {
    peer.once('error', reject)
    peer.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => peer.close(() => resolve())))
  const peerUrl = `http://127.0.0.1:${peer.address().port}`

  const child = spawn(process.execPath, [
    'src/main.js',
    '--port', '0',
    '--dsh-home', path.join(root, 'missing-dsh'),
    '--state-dir', path.join(root, 'app-state'),
    '--peer-url', peerUrl,
    '--link-key-file', keyFile,
  ], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })

  const baseUrl = await waitForBaseUrl(child)
  const status = await (await fetch(`${baseUrl}/api/staging/status`)).json()
  assert.equal(status.configured, true)
  assert.equal(status.peerUrl, peerUrl)
  assert.equal(status.online, false)
  assert.equal(status.error.code, 'link_auth_failed')
})

test('main CLI resolves the DSH version from --dsh-executable without relying on a running DSH', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-cli-executable-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await new RoleStateStore({ stateDir: path.join(root, 'app-state'), localRole: 'source' }).ensure()
  const executable = process.execPath
  const child = spawn(process.execPath, [
    'src/main.js',
    '--port', '0',
    '--dsh-home', path.join(root, 'missing-dsh'),
    '--dsh-executable', executable,
    '--state-dir', path.join(root, 'app-state'),
  ], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  const baseUrl = await waitForBaseUrl(child)
  const environment = await (await fetch(`${baseUrl}/api/environment`)).json()
  assert.equal(environment.dsh.executable.toLowerCase(), path.resolve(executable).toLowerCase())
  assert.equal(environment.dsh.versionSource, 'executable')
  assert.ok(environment.dsh.version)
  assert.equal(environment.warnings.some(warning => warning.code === 'dsh_version_unresolved'), false)

  const help = spawn(process.execPath, ['src/main.js', '--help'], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (help.exitCode === null) help.kill()
  })
  const helpResult = await waitForExit(help)
  assert.equal(helpResult.code, 0)
  assert.match(helpResult.output, /--dsh-executable/)
})

test('receiver CLI refuses a non-loopback target UI host', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-receiver-cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const keyFile = path.join(root, 'link-key.txt')
  await writeNewLinkKey(keyFile)

  const child = spawn(process.execPath, [
    'src/receiver-main.js',
    '--port', '0',
    '--state-dir', path.join(root, 'receiver-state'),
    '--link-key-file', keyFile,
    '--ui-host', '0.0.0.0',
  ], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })

  const result = await waitForExit(child)
  assert.equal(result.code, 2)
  assert.match(result.output, /回环地址/)
})

test('activation CLI documents --stop-source and refuses to run without --confirm', async t => {
  const help = spawn(process.execPath, ['src/activate.js', '--help'], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (help.exitCode === null) help.kill()
  })
  const helpResult = await waitForExit(help)
  assert.equal(helpResult.code, 0)
  assert.match(helpResult.output, /--confirm/)
  assert.match(helpResult.output, /--stop-source/)
  assert.match(helpResult.output, /--write-only/)
  assert.match(helpResult.output, /--drain-ms/)
  assert.match(helpResult.output, /--dsh-home/)
  assert.match(helpResult.output, /sessions\/attachments\/storages/)
  assert.match(helpResult.output, /不会启动目标 DSH/)

  const refused = spawn(process.execPath, ['src/activate.js'], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (refused.exitCode === null) refused.kill()
  })
  const refusedResult = await waitForExit(refused)
  assert.equal(refusedResult.code, 2)
  assert.match(refusedResult.output, /必须显式提交 --confirm/)
})
