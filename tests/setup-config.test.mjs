import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildRoleLaunchSpec,
  deriveRelationshipId,
  pairingKeyFilePath,
  readSetupConfig,
  SetupConfigError,
  setupFilePath,
  writePairingSetupConfig,
} from '../src/setup-config.js'

const NOW = new Date('2027-01-01T00:00:00.000Z')

async function makeRoot(t, prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('source pairing result writes a private key file and a symmetric node setup', async t => {
  const root = await makeRoot(t, 'dsh-warm-standby-setup-source-')
  const stateDir = path.join(root, 'source-state')
  const dshExecutable = path.join(root, 'DeepSeek Harness.exe')
  const linkKey = randomBytes(32)
  const config = await writePairingSetupConfig({
    stateDir,
    role: 'source',
    linkKey,
    peer: {
      role: 'target',
      displayName: 'Target workstation',
      deviceId: 'device-target',
      address: '192.168.50.20',
      linkPort: 43170,
    },
    settings: {
      displayName: 'Source workstation',
      deviceId: 'device-source',
      dshHome: path.join(root, 'dsh-home'),
      profile: 'desktop',
      dshExecutable,
    },
    now: NOW,
  })

  assert.equal(config.role, 'source')
  assert.equal(config.nodeId, 'source')
  assert.equal(config.relationshipId, deriveRelationshipId('device-source', 'device-target'))
  assert.equal(config.peerUrl, 'http://192.168.50.20:43170')
  assert.equal(config.linkPort, 43170)
  assert.equal(config.listenHost, '0.0.0.0')
  assert.equal(config.uiPort, 43160)
  assert.equal(config.pairedAt, NOW.toISOString())
  assert.equal(config.dshExecutable, path.resolve(dshExecutable))
  assert.deepEqual(await readSetupConfig(stateDir), config)

  const keyText = await readFile(pairingKeyFilePath(stateDir), 'utf8')
  assert.equal(keyText, `${linkKey.toString('base64url')}\n`)
  const stored = JSON.parse(await readFile(setupFilePath(stateDir), 'utf8'))
  assert.equal(JSON.stringify(stored).includes(linkKey.toString('base64url')), false)

  const spec = buildRoleLaunchSpec({ config, stateDir })
  assert.equal(spec.role, 'source')
  assert.match(spec.entry, /[\\/]src[\\/]node-main\.js$/)
  assert.deepEqual(spec.args.slice(0, 2), ['--state-dir', path.resolve(stateDir)])
  assert.equal(spec.args.includes('--peer-url'), false)
  assert.equal(spec.args.includes('--port'), false)
  assert.equal(spec.args[spec.args.indexOf('--profile') + 1], 'desktop')
  assert.equal(spec.args[spec.args.indexOf('--dsh-executable') + 1], path.resolve(dshExecutable))
  assert.equal(spec.localUrl, 'http://127.0.0.1:43160/')
  assert.equal(spec.healthUrl, 'http://127.0.0.1:43160/api/health')
})

test('target pairing result writes the same node runtime with a reachable peer url and local profile', async t => {
  const root = await makeRoot(t, 'dsh-warm-standby-setup-target-')
  const stateDir = path.join(root, 'target-state')
  const dshExecutable = path.join(root, 'DeepSeek Harness.exe')
  await mkdir(path.join(root), { recursive: true })
  await writeFile(dshExecutable, 'synthetic executable fixture', 'utf8')
  const linkKey = randomBytes(32)
  const config = await writePairingSetupConfig({
    stateDir,
    role: 'target',
    linkKey,
    peer: {
      role: 'source',
      displayName: 'Source workstation',
      deviceId: 'device-source',
      address: '192.168.50.10',
      linkPort: 43170,
    },
    settings: {
      displayName: 'Target workstation',
      deviceId: 'device-target',
      dshHome: path.join(root, 'dsh-home'),
      profile: 'desktop',
      dshExecutable,
    },
    now: NOW,
  })

  assert.equal(config.role, 'target')
  assert.equal(config.peerUrl, 'http://192.168.50.10:43170')
  assert.equal(config.linkPort, 43170)
  assert.equal(config.listenHost, '0.0.0.0')
  assert.equal(config.uiPort, 43160)
  assert.equal(config.dshExecutable, path.resolve(dshExecutable))
  assert.equal(config.profile, 'desktop')
  assert.deepEqual(await readSetupConfig(stateDir), config)

  const spec = buildRoleLaunchSpec({ config, stateDir })
  assert.equal(spec.role, 'target')
  assert.match(spec.entry, /[\\/]src[\\/]node-main\.js$/)
  assert.equal(spec.args.includes('--host'), false)
  assert.equal(spec.args.includes('--ui-port'), false)
  assert.equal(spec.args[spec.args.indexOf('--link-key-file') + 1], pairingKeyFilePath(stateDir))
  assert.equal(spec.args[spec.args.indexOf('--dsh-home') + 1], path.join(root, 'dsh-home'))
  assert.equal(spec.args[spec.args.indexOf('--dsh-executable') + 1], path.resolve(dshExecutable))
  assert.equal(spec.localUrl, 'http://127.0.0.1:43160/')
  assert.equal(spec.healthUrl, 'http://127.0.0.1:43160/api/health')
})

test('legacy setup files are normalized to the symmetric schema with both directions', async t => {
  const root = await makeRoot(t, 'dsh-warm-standby-setup-legacy-')
  const stateDir = path.join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  const legacy = {
    schema: 'dsh-warm-standby/setup@1',
    version: 1,
    role: 'source',
    displayName: 'Legacy source',
    deviceId: 'device-source',
    pairedAt: NOW.toISOString(),
    linkKeyFile: path.join(stateDir, 'pairing-link-key.txt'),
    peerUrl: 'http://192.168.50.20:43170',
    uiPort: 43160,
    dshHome: path.join(root, 'dsh-home'),
    profile: 'desktop',
    peer: {
      role: 'target',
      displayName: 'Legacy target',
      deviceId: 'device-target',
      address: '192.168.50.20',
      linkPort: 43170,
    },
  }
  await writeFile(setupFilePath(stateDir), JSON.stringify(legacy), 'utf8')
  const config = await readSetupConfig(stateDir)
  assert.equal(config.nodeId, 'source')
  assert.equal(config.linkPort, 43170)
  assert.equal(config.listenHost, '0.0.0.0')
  assert.equal(config.relationshipId, deriveRelationshipId('device-source', 'device-target'))

  const targetLegacy = {
    ...legacy,
    role: 'target',
    peerUrl: null,
    uiPort: 43171,
    linkPort: 43170,
    listenHost: '0.0.0.0',
    peer: {
      role: 'source',
      displayName: 'Legacy source',
      deviceId: 'device-source',
      address: '192.168.50.10',
    },
  }
  const targetDir = path.join(root, 'target-state')
  await mkdir(targetDir, { recursive: true })
  await writeFile(setupFilePath(targetDir), JSON.stringify(targetLegacy), 'utf8')
  const targetConfig = await readSetupConfig(targetDir)
  assert.equal(targetConfig.nodeId, 'target')
  assert.equal(targetConfig.peerUrl, 'http://192.168.50.10:43170')
  assert.equal(targetConfig.role, 'target')
  assert.equal(targetConfig.uiPort, 43160)
})

test('setup config rejects incomplete pairing results and malformed files', async t => {
  const root = await makeRoot(t, 'dsh-warm-standby-setup-invalid-')
  const stateDir = path.join(root, 'state')
  await assert.rejects(
    () => writePairingSetupConfig({
      stateDir,
      role: 'source',
      linkKey: randomBytes(32),
      peer: { role: 'target', displayName: 'Target', deviceId: 't1', linkPort: 43170 },
      settings: { displayName: 'Source', deviceId: 's1' },
    }),
    error => error instanceof SetupConfigError && error.code === 'setup_peer_address_missing',
  )
  await mkdir(stateDir, { recursive: true })
  await writeFile(setupFilePath(stateDir), JSON.stringify({ schema: 'wrong' }), 'utf8')
  await assert.rejects(
    () => readSetupConfig(stateDir),
    error => error instanceof SetupConfigError && error.code === 'setup_config_invalid',
  )
  await writeFile(setupFilePath(stateDir), '{not-json', 'utf8')
  await assert.rejects(
    () => readSetupConfig(stateDir),
    error => error instanceof SetupConfigError && error.code === 'setup_config_invalid',
  )
  assert.equal(await readSetupConfig(path.join(root, 'missing-state')), null)
})
