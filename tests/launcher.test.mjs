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
  assert.match(help.output, /首次在该状态目录启动时/)
  assert.match(help.output, /--state-dir/)
  assert.match(help.output, /--pair-existing/)
  assert.match(help.output, /install-desktop-entry\.ps1/)
})

test('launcher refuses to replace an existing manual role state without a setup config', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-launcher-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, 'role-state.json'), '{"manual":"fixture"}', 'utf8')
  const result = await runLauncher(['--state-dir', root, '--no-open'])
  assert.equal(result.code, 1)
  assert.match(result.output, /已有手动配置的角色状态/)
  assert.match(result.output, /不会自动覆盖/)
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
    '-Desktop', desktop, '-StateDir', stateDir, '-NodePath', process.execPath, '-IncludeRepairShortcut',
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
  assert.ok(shortcut.Arguments.includes('--state-dir'))
  assert.ok(shortcut.Arguments.includes(path.resolve(stateDir)))
  assert.equal(path.resolve(shortcut.WorkingDirectory).toLowerCase(), path.resolve(projectRoot).toLowerCase())

  const repairPath = path.join(desktop, 'DSH 独立暖备（重新配对）.lnk')
  const repairRead = await runProcess('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:DSH_TEST_SHORTCUT); [pscustomobject]@{ TargetPath=$s.TargetPath; Arguments=$s.Arguments; WorkingDirectory=$s.WorkingDirectory } | ConvertTo-Json -Compress',
  ], { env: { DSH_TEST_SHORTCUT: repairPath } })
  assert.equal(repairRead.code, 0, repairRead.output)
  const repair = JSON.parse(repairRead.output.trim())
  assert.equal(path.resolve(repair.TargetPath).toLowerCase(), path.resolve(process.execPath).toLowerCase())
  assert.ok(repair.Arguments.includes(launcherPath))
  assert.ok(repair.Arguments.includes('--state-dir'))
  assert.ok(repair.Arguments.includes('--pair-existing'))

  const duplicate = await runProcess('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Desktop', desktop, '-NodePath', process.execPath,
  ])
  assert.notEqual(duplicate.code, 0)
  assert.match(duplicate.output, /已存在/)
})

test('paired setup launches target then source on isolated ports and the source verifies the target', { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-launcher-e2e-'))
  const targetStateDir = path.join(root, 'target-state')
  const sourceStateDir = path.join(root, 'source-state')
  const linkKey = randomBytes(32)
  const targetLinkPort = await getFreePort()
  const targetUiPort = await getFreePort()
  const sourceUiPort = await getFreePort()
  await mkdir(targetStateDir, { recursive: true })
  await mkdir(sourceStateDir, { recursive: true })

  const targetConfig = await writePairingSetupConfig({
    stateDir: targetStateDir,
    role: 'target',
    linkKey,
    targetInvite: { linkPort: targetLinkPort },
    peer: {
      role: 'source',
      displayName: 'Source fixture',
      deviceId: 'source-fixture',
      address: '127.0.0.1',
    },
    settings: {
      displayName: 'Target fixture',
      deviceId: 'target-fixture',
      dshHome: path.join(root, 'target-dsh-home'),
    },
    uiPort: targetUiPort,
    linkPort: targetLinkPort,
    listenHost: '127.0.0.1',
    now: new Date('2027-01-01T00:00:00.000Z'),
  })
  const sourceConfig = await writePairingSetupConfig({
    stateDir: sourceStateDir,
    role: 'source',
    linkKey,
    targetInvite: { linkPort: targetLinkPort },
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
    now: new Date('2027-01-01T00:00:00.000Z'),
  })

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
      targetWaitMs: 15000,
      appReadyMs: 15000,
    })
    assert.equal(sourceLaunch.alreadyRunning, false)
    sourceChild = sourceLaunch.child
    assert.ok(sourceChild)
    assert.equal(sourceLaunch.spec.localUrl, `http://127.0.0.1:${sourceUiPort}/`)

    const targetStatusResponse = await fetch(targetLaunch.spec.healthUrl)
    assert.equal(targetStatusResponse.status, 200)
    const targetStatus = await targetStatusResponse.json()
    assert.equal(targetStatus.roleState.state, 'standby')
    assert.equal(targetStatus.roleState.owner, 'source')
    assert.equal(targetStatus.roleState.generation, 1)

    const staging = await (await fetch(`http://127.0.0.1:${sourceUiPort}/api/staging/status`)).json()
    assert.equal(staging.online, true)
    assert.equal(staging.roleState.local.state, 'active')
    assert.equal(staging.roleState.local.owner, 'source')
    assert.equal(staging.roleState.local.generation, 1)
    assert.equal(staging.roleState.target.generation, 1)
    assert.equal(staging.roleState.check.ok, true)
  } finally {
    await stopChild(sourceChild)
    await stopChild(targetChild)
    await rm(root, { recursive: true, force: true })
  }
})
