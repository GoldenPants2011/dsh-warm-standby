import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { launchRole } from '../src/launcher.js'
import { readSetupConfig, writePairingSetupConfig } from '../src/setup-config.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const launcherPath = path.join(projectRoot, 'src', 'launcher.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function runProcess(command, args, { env = {}, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      env: { ...process.env, DSH_STANDBY_NO_PAUSE: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`process timed out: ${command} ${args.join(' ')}: ${output}`))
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

function runLauncher(args) {
  return runProcess(process.execPath, [launcherPath, ...args])
}

async function getFreePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return
  child.kill()
  await Promise.race([once(child, 'exit'), sleep(5000)])
  if (child.exitCode === null) {
    try { child.kill('SIGKILL') } catch {}
  }
}

test('one-click launcher help documents the first-run and normal-start behavior', async () => {
  const help = await runLauncher(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.output, /默认隐藏配对向导/)
  assert.match(help.output, /--state-dir/)
  assert.match(help.output, /--pair\b/)
  assert.match(help.output, /--pair-existing/)
  assert.match(help.output, /install-desktop-entry\.ps1/)
  assert.match(help.output, /快捷方式默认带 --pair/)
})

test('launcher keeps the pairing and pre-pair configuration UI hidden unless --pair is explicit', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-launcher-pair-hidden-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const result = await runLauncher(['--state-dir', root, '--no-open'])
  assert.equal(result.code, 1)
  assert.match(result.output, /配对向导、配对前目录配置与缓存清理界面当前暂时隐藏/)
  assert.match(result.output, /--pair/)
})

test('launcher refuses to replace an existing manual role state without a setup config', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-launcher-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, 'role-state.json'), '{"manual":"fixture"}', 'utf8')
  const result = await runLauncher(['--state-dir', root, '--no-open'])
  assert.equal(result.code, 1)
  assert.match(result.output, /只有旧的角色状态/)
  assert.match(result.output, /请保留现场/)
  assert.equal(await readSetupConfig(root), null)
})

test('desktop shortcut installer creates a shortcut pointing at Node and the launcher', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-shortcut-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const desktop = path.join(root, 'desktop')
  const stateDir = path.join(root, 'state dir')
  await mkdir(desktop, { recursive: true })
  const script = path.join(projectRoot, 'scripts', 'install-desktop-entry.ps1')
  const install = await runProcess('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Desktop', desktop, '-StateDir', stateDir, '-NodePath', process.execPath,
  ])
  assert.equal(install.code, 0, install.output)
  assert.match(install.output, /已创建桌面快捷方式/)
  const shortcutPath = path.join(desktop, 'DSH 独立暖备.lnk')
  const read = await runProcess('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:DSH_TEST_SHORTCUT); [pscustomobject]@{ TargetPath=$s.TargetPath; Arguments=$s.Arguments; WorkingDirectory=$s.WorkingDirectory } | ConvertTo-Json -Compress',
  ], { env: { DSH_TEST_SHORTCUT: shortcutPath } })
  assert.equal(read.code, 0, read.output)
  const shortcut = JSON.parse(read.output.trim())
  assert.equal(path.resolve(shortcut.TargetPath).toLowerCase(), path.resolve(process.execPath).toLowerCase())
  assert.ok(shortcut.Arguments.includes(launcherPath))
  assert.ok(shortcut.Arguments.includes('--pair'))
  assert.ok(shortcut.Arguments.includes('--state-dir'))
  assert.ok(shortcut.Arguments.includes(path.resolve(stateDir)))
  assert.equal(path.resolve(shortcut.WorkingDirectory).toLowerCase(), path.resolve(projectRoot).toLowerCase())

  const duplicate = await runProcess('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Desktop', desktop, '-NodePath', process.execPath,
  ])
  assert.notEqual(duplicate.code, 0)
  assert.match(duplicate.output, /已存在/)
})

test('paired setup launches both nodes on isolated ports and each reports its relationship', { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-launcher-e2e-'))
  const targetStateDir = path.join(root, 'target-state')
  const sourceStateDir = path.join(root, 'source-state')
  const linkKey = randomBytes(32)
  const targetLinkPort = await getFreePort()
  const sourceLinkPort = await getFreePort()
  const targetUiPort = await getFreePort()
  const sourceUiPort = await getFreePort()
  await mkdir(targetStateDir, { recursive: true })
  await mkdir(sourceStateDir, { recursive: true })
  const NOW = new Date('2027-01-01T00:00:00.000Z')

  const targetConfig = await writePairingSetupConfig({
    stateDir: targetStateDir,
    role: 'target',
    linkKey,
    peer: {
      role: 'source',
      displayName: 'Source fixture',
      deviceId: 'source-fixture',
      address: '127.0.0.1',
      linkPort: sourceLinkPort,
    },
    settings: {
      displayName: 'Target fixture',
      deviceId: 'target-fixture',
      dshHome: path.join(root, 'target-dsh-home'),
      profile: 'desktop',
    },
    uiPort: targetUiPort,
    linkPort: targetLinkPort,
    listenHost: '127.0.0.1',
    now: NOW,
  })
  const sourceConfig = await writePairingSetupConfig({
    stateDir: sourceStateDir,
    role: 'source',
    linkKey,
    peer: {
      role: 'target',
      displayName: 'Target fixture',
      deviceId: 'target-fixture',
      address: '127.0.0.1',
      linkPort: targetLinkPort,
    },
    settings: {
      displayName: 'Source fixture',
      deviceId: 'source-fixture',
      dshHome: path.join(root, 'source-dsh-home'),
      profile: 'desktop',
    },
    uiPort: sourceUiPort,
    linkPort: sourceLinkPort,
    listenHost: '127.0.0.1',
    now: NOW,
  })
  assert.equal(sourceConfig.relationshipId, targetConfig.relationshipId)

  let targetChild = null
  let sourceChild = null
  try {
    const targetLaunch = await launchRole({
      config: targetConfig,
      stateDir: targetStateDir,
      noOpen: true,
      allowExisting: false,
      appReadyMs: 15000,
    })
    assert.equal(targetLaunch.alreadyRunning, false)
    targetChild = targetLaunch.child
    assert.ok(targetChild)
    assert.equal(targetLaunch.spec.localUrl, `http://127.0.0.1:${targetUiPort}/`)

    const sourceLaunch = await launchRole({
      config: sourceConfig,
      stateDir: sourceStateDir,
      noOpen: true,
      allowExisting: false,
      appReadyMs: 15000,
    })
    assert.equal(sourceLaunch.alreadyRunning, false)
    sourceChild = sourceLaunch.child
    assert.ok(sourceChild)
    assert.equal(sourceLaunch.spec.localUrl, `http://127.0.0.1:${sourceUiPort}/`)

    const targetHealth = await (await fetch(targetLaunch.spec.healthUrl)).json()
    assert.equal(targetHealth.status, 'ok')
    assert.equal(targetHealth.nodeId, 'target')
    const sourceHealth = await (await fetch(sourceLaunch.spec.healthUrl)).json()
    assert.equal(sourceHealth.status, 'ok')
    assert.equal(sourceHealth.nodeId, 'source')

    const sourceStatus = await (await fetch(`http://127.0.0.1:${sourceUiPort}/api/status`)).json()
    assert.equal(sourceStatus.local.nodeId, 'source')
    assert.equal(sourceStatus.local.activeNodeId, 'source')
    assert.equal(sourceStatus.local.epoch, 1)
    assert.equal(sourceStatus.localIsActive, true)
    assert.equal(sourceStatus.canControl, true)

    const targetStatus = await (await fetch(`http://127.0.0.1:${targetUiPort}/api/status`)).json()
    assert.equal(targetStatus.local.nodeId, 'target')
    assert.equal(targetStatus.local.activeNodeId, 'source')
    assert.equal(targetStatus.local.epoch, 1)
    assert.equal(targetStatus.localIsActive, false)
    assert.equal(targetStatus.canControl, false)
  } finally {
    await stopChild(sourceChild)
    await stopChild(targetChild)
    await rm(root, { recursive: true, force: true })
  }
})
