import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildInventoryManifest } from '../src/manifest.js'
import { LinkClient } from '../src/link-client.js'
import { LinkError } from '../src/link-crypto.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { RoleStateStore } from '../src/role-state.js'
import { readStagingState } from '../src/staging-engine.js'
import { createStandbyServer } from '../src/server.js'
import { syncToStaging } from '../src/staging-sync.js'
import { writeAutoSyncConfig } from '../src/auto-sync.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function frame(value) {
  const text = typeof value === 'string' ? value : `${JSON.stringify(value)}\n`
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

async function writeFileAt(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
}

function workspaceObject() {
  return {
    unit: 'workspace',
    global: {
      defaultWorkspaceId: 'w1',
      workspaceIds: ['w1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {
        w1: {
          title: 'Demo workspace',
          defaultEnvironmentId: 'e1',
          sessionIds: ['alpha'],
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: 'X:\\demo' }] },
      },
    },
  }
}

async function createSourceFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-staging-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = path.join(root, '.dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  await writeFileAt(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['demo-bundle'] } },
    dependencies: {},
  }, null, 2))
  const workspace = workspaceObject()
  const workspaceFile = path.join(dshHome, 'storages', 'workspace.json')
  await writeFileAt(workspaceFile, JSON.stringify(workspace, null, 2))
  const sessionFile = path.join(dshHome, 'sessions', 'demo', 'alpha', 'session.v4.jsonl.zstd')
  const initialSessionBytes = Buffer.concat([
    frame({ type: 'session', version: 4, id: 'alpha' }),
    frame({ seq: 1 }),
  ])
  await writeFileAt(sessionFile, initialSessionBytes)

  const imageA = Buffer.from('image-one')
  const fileF = Buffer.from('file-one')
  const imageDigest = sha256(imageA)
  const fileDigest = sha256(fileF)
  const attachmentRoot = path.join(dshHome, 'attachments', 'v1')
  await writeFileAt(
    path.join(attachmentRoot, 'objects', imageDigest.slice(0, 2), imageDigest),
    imageA,
  )
  await writeFileAt(
    path.join(attachmentRoot, 'file-objects', fileDigest.slice(0, 2), fileDigest),
    fileF,
  )
  await writeFileAt(
    path.join(attachmentRoot, 'files', fileDigest.slice(0, 2), fileDigest, 'report.txt'),
    fileF,
  )
  const linkKey = randomBytes(32)
  const keyFile = path.join(root, 'link-key.txt')
  await writeFile(keyFile, `${linkKey.toString('base64url')}\n`, 'utf8')
  const detectionOptions = {
    homeDir: root,
    dshHome,
    env: { DSH_VERSION: '0.4.1-alpha.1' },
    discoverExecutable: false,
  }
  return {
    root,
    dshHome,
    workspaceFile,
    workspace,
    sessionFile,
    initialSessionBytes,
    attachmentRoot,
    imageA,
    imageDigest,
    fileF,
    fileDigest,
    linkKey,
    keyFile,
    detectionOptions,
    stateDir: path.join(root, 'receiver-state'),
    stagingDir: path.join(root, 'receiver-staging'),
  }
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return `http://127.0.0.1:${address.port}`
}

async function startReceiver(t, fixture) {
  const server = createReceiverServer({
    stateDir: fixture.stateDir,
    stagingDir: fixture.stagingDir,
    linkKey: fixture.linkKey,
  })
  const baseUrl = await listen(server)
  t.after(() => new Promise(resolve => server.close(() => resolve())))
  return baseUrl
}

async function buildSourceManifest(fixture, hashCache = new Map()) {
  return buildInventoryManifest({
    ...fixture.detectionOptions,
    hashCache,
  })
}

async function addIncrementalSourceChanges(fixture) {
  await appendFile(fixture.sessionFile, Buffer.concat([frame({ seq: 2 }), frame({ seq: 3 })]))
  const imageB = Buffer.from('image-two')
  const imageBDigest = sha256(imageB)
  await writeFileAt(
    path.join(fixture.attachmentRoot, 'objects', imageBDigest.slice(0, 2), imageBDigest),
    imageB,
  )
  await writeFileAt(
    path.join(fixture.attachmentRoot, 'files', fixture.fileDigest.slice(0, 2), fixture.fileDigest, 'extra.txt'),
    fixture.fileF,
  )
  await unlink(
    path.join(fixture.attachmentRoot, 'files', fixture.fileDigest.slice(0, 2), fixture.fileDigest, 'report.txt'),
  )
  const updatedWorkspace = structuredClone(fixture.workspace)
  updatedWorkspace.tables.workspaces.w1.title = 'Demo workspace updated'
  await writeFileAt(fixture.workspaceFile, JSON.stringify(updatedWorkspace, null, 2))
  return imageBDigest
}

test('initial full staging sync, incremental append sync and target-side verification', async t => {
  const fixture = await createSourceFixture(t)
  const receiverBaseUrl = await startReceiver(t, fixture)
  const client = new LinkClient({ baseUrl: receiverBaseUrl, key: fixture.linkKey, chunkBytes: 64 })
  const initialManifest = await buildSourceManifest(fixture)
  assert.equal(initialManifest.ready, true)

  const first = await syncToStaging({ currentManifest: initialManifest, client })
  assert.equal(first.synced, true)
  assert.equal(first.unchanged, false)
  assert.equal(first.summary.sessions.added, 1)
  assert.equal(first.summary.attachments.addedObjects, 2)
  assert.equal(first.summary.attachments.addedAliases, 1)
  assert.equal(first.summary.workspaceChanged, true)
  assert.equal(first.uploaded.count, 4)
  assert.ok(first.uploaded.chunks > first.uploaded.count)
  assert.ok(first.uploaded.bytes > 0)

  const initialState = await readStagingState({ stateDir: fixture.stateDir, stagingDir: fixture.stagingDir })
  assert.equal(initialState.role, 'standby-target')
  assert.equal(initialState.source.dshHome, fixture.dshHome)
  assert.equal(initialState.source.profile, 'desktop')
  assert.equal(initialState.manifest.ready, true)
  assert.equal(initialState.manifest.sessions.count, 1)
  assert.equal(initialState.manifest.sessions.items[0].completeFrames, 2)
  assert.equal(initialState.manifest.sessions.items[0].wholeSha256, sha256(fixture.initialSessionBytes))
  assert.equal(initialState.manifest.sessions.items[0].tornTailBytes, 0)
  assert.equal(initialState.manifest.attachments.counts.verifiedObjects, 2)
  assert.equal(initialState.manifest.attachments.counts.aliases, 1)

  const targetSession = path.join(fixture.stagingDir, 'sessions/demo/alpha/session.v4.jsonl.zstd')
  assert.deepEqual(await readFile(targetSession), fixture.initialSessionBytes)
  const targetImage = await readFile(path.join(
    fixture.stagingDir,
    'attachments/v1/objects',
    fixture.imageDigest.slice(0, 2),
    fixture.imageDigest,
  ))
  assert.deepEqual(targetImage, fixture.imageA)
  const targetFile = await readFile(path.join(
    fixture.stagingDir,
    'attachments/v1/file-objects',
    fixture.fileDigest.slice(0, 2),
    fixture.fileDigest,
  ))
  assert.deepEqual(targetFile, fixture.fileF)
  assert.deepEqual(await readFile(path.join(
    fixture.stagingDir,
    'attachments/v1/files',
    fixture.fileDigest.slice(0, 2),
    fixture.fileDigest,
    'report.txt',
  )), fixture.fileF)
  assert.deepEqual(await readFile(path.join(fixture.stagingDir, 'storages/workspace.json')), await readFile(fixture.workspaceFile))

  const second = await syncToStaging({ currentManifest: initialManifest, client })
  assert.equal(second.unchanged, true)
  assert.equal(second.synced, false)
  assert.equal(second.target.exists, true)

  const imageBDigest = await addIncrementalSourceChanges(fixture)
  const changedManifest = await buildSourceManifest(fixture)
  assert.equal(changedManifest.ready, true)
  const third = await syncToStaging({ currentManifest: changedManifest, client })
  assert.equal(third.synced, true)
  assert.equal(third.unchanged, false)
  assert.equal(third.summary.sessions.appended, 1)
  assert.equal(third.summary.sessions.addedFrames, 2)
  assert.equal(third.summary.attachments.addedObjects, 1)
  assert.equal(third.summary.attachments.addedAliases, 1)
  assert.equal(third.summary.attachments.removedAliases, 1)
  assert.equal(third.summary.workspaceChanged, true)
  assert.equal(third.uploaded.count, 3)

  const changedState = await readStagingState({ stateDir: fixture.stateDir, stagingDir: fixture.stagingDir })
  assert.equal(changedState.manifest.sessions.items[0].completeFrames, 4)
  assert.equal(changedState.manifest.sessions.items[0].wholeSha256, sha256(await readFile(fixture.sessionFile)))
  assert.equal(changedState.manifest.attachments.counts.verifiedObjects, 3)
  assert.equal(changedState.manifest.attachments.counts.aliases, 1)
  assert.deepEqual(await readFile(targetSession), await readFile(fixture.sessionFile))
  assert.deepEqual(
    await readFile(path.join(fixture.stagingDir, 'attachments/v1/objects', imageBDigest.slice(0, 2), imageBDigest)),
    Buffer.from('image-two'),
  )
  await assert.rejects(stat(path.join(
    fixture.stagingDir,
    'attachments/v1/files',
    fixture.fileDigest.slice(0, 2),
    fixture.fileDigest,
    'report.txt',
  )), error => error.code === 'ENOENT')
  assert.deepEqual(await readFile(path.join(
    fixture.stagingDir,
    'attachments/v1/files',
    fixture.fileDigest.slice(0, 2),
    fixture.fileDigest,
    'extra.txt',
  )), fixture.fileF)
  assert.deepEqual(await readFile(path.join(fixture.stagingDir, 'storages/workspace.json')), await readFile(fixture.workspaceFile))
})

test('receiver rejects tampered attachment content before committing staging', async t => {
  const fixture = await createSourceFixture(t)
  const receiverBaseUrl = await startReceiver(t, fixture)
  const client = new LinkClient({ baseUrl: receiverBaseUrl, key: fixture.linkKey, chunkBytes: 64 })
  const manifest = await buildSourceManifest(fixture)
  const badBytes = Buffer.from('tampered-image')
  await writeFileAt(
    path.join(fixture.attachmentRoot, 'objects', fixture.imageDigest.slice(0, 2), fixture.imageDigest),
    badBytes,
  )
  await assert.rejects(
    () => syncToStaging({ currentManifest: manifest, client }),
    error => error instanceof LinkError && error.code === 'staged_object_digest_mismatch',
  )
  const state = await readStagingState({ stateDir: fixture.stateDir, stagingDir: fixture.stagingDir })
  assert.equal(state, null)
})

test('source Web API reports target status and syncs to the receiver', async t => {
  const fixture = await createSourceFixture(t)
  const receiverBaseUrl = await startReceiver(t, fixture)
  const sourceServer = createStandbyServer({
    detectionOptions: fixture.detectionOptions,
    stateDir: path.join(fixture.root, 'source-state'),
    peerUrl: receiverBaseUrl,
    linkKeyFile: fixture.keyFile,
    linkChunkBytes: 64,
  })
  const sourceBaseUrl = await listen(sourceServer)
  t.after(() => new Promise(resolve => sourceServer.close(() => resolve())))

  const before = await (await fetch(`${sourceBaseUrl}/api/staging/status`)).json()
  assert.equal(before.configured, true)
  assert.equal(before.online, true)
  assert.equal(before.target.exists, false)
  assert.equal(before.roleState.local.localRole, 'source')
  assert.equal(before.roleState.local.state, 'active')
  assert.equal(before.roleState.target.localRole, 'target')
  assert.equal(before.roleState.target.state, 'standby')
  assert.equal(before.roleState.check.ok, true)

  const syncResponse = await fetch(`${sourceBaseUrl}/api/staging/sync`, { method: 'POST' })
  const syncText = await syncResponse.text()
  assert.equal(syncResponse.status, 200, syncText)
  const syncBody = JSON.parse(syncText)
  assert.equal(syncBody.ok, true)
  assert.equal(syncBody.result.synced, true)
  assert.equal(syncBody.result.summary.sessions.added, 1)
  assert.equal(syncBody.result.target.exists, true)

  const after = await (await fetch(`${sourceBaseUrl}/api/staging/status`)).json()
  assert.equal(after.online, true)
  assert.equal(after.target.exists, true)
  assert.equal(after.target.sessions.count, 1)
  assert.equal(after.target.attachments.counts.verifiedObjects, 2)
  assert.equal(after.roleState.check.ok, true)
})

test('staging writes are blocked when the target role is not standby', async t => {
  const fixture = await createSourceFixture(t)
  const receiverBaseUrl = await startReceiver(t, fixture)
  const client = new LinkClient({ baseUrl: receiverBaseUrl, key: fixture.linkKey, chunkBytes: 64 })
  const manifest = await buildSourceManifest(fixture)
  const targetStore = new RoleStateStore({ stateDir: fixture.stateDir, localRole: 'target' })
  const target = await targetStore.ensure()
  await targetStore.write({
    ...target,
    state: 'active',
    owner: 'target',
    generation: 2,
    activationId: 'activation-1',
  })
  await assert.rejects(
    () => syncToStaging({ currentManifest: manifest, client }),
    error => error instanceof LinkError && error.code === 'role_state_target_not_standby',
  )
  assert.equal(await readStagingState({ stateDir: fixture.stateDir, stagingDir: fixture.stagingDir }), null)
})

test('source Web API refuses staging sync while its local role is fenced', async t => {
  const fixture = await createSourceFixture(t)
  const receiverBaseUrl = await startReceiver(t, fixture)
  const sourceStateDir = path.join(fixture.root, 'source-state-fenced')
  const sourceServer = createStandbyServer({
    detectionOptions: fixture.detectionOptions,
    stateDir: sourceStateDir,
    peerUrl: receiverBaseUrl,
    linkKeyFile: fixture.keyFile,
    linkChunkBytes: 64,
  })
  const sourceBaseUrl = await listen(sourceServer)
  t.after(() => new Promise(resolve => sourceServer.close(() => resolve())))

  const sourceStore = new RoleStateStore({ stateDir: sourceStateDir, localRole: 'source' })
  const initial = await sourceStore.ensure()
  await sourceStore.write({
    ...initial,
    state: 'fenced',
    owner: 'source',
    generation: 1,
    activationId: 'activation-1',
  })
  const response = await fetch(`${sourceBaseUrl}/api/staging/sync`, { method: 'POST' })
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error, 'role_state_not_active')
})

test('source activation preflight queries the target role and reports blockers', async t => {
  const fixture = await createSourceFixture(t)
  const targetDshHome = path.join(fixture.root, 'target-dsh')
  const targetProfileDir = path.join(targetDshHome, 'profiles', 'desktop')
  await writeFileAt(path.join(targetProfileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['demo-bundle'] } },
    dependencies: {},
  }, null, 2))
  const targetExecutable = path.join(fixture.root, 'DeepSeek Harness.exe')
  await writeFile(targetExecutable, 'fixture executable', 'utf8')

  const receiverServer = createReceiverServer({
    stateDir: fixture.stateDir,
    stagingDir: fixture.stagingDir,
    linkKey: fixture.linkKey,
    dshHome: targetDshHome,
    dshExecutable: targetExecutable,
    systemProbe: async () => ({
      dshProcessCount: 0,
      explorerSessionCount: 1,
      dshExecutableVersion: '0.4.1-alpha.1',
    }),
  })
  const receiverBaseUrl = await listen(receiverServer)
  t.after(() => new Promise(resolve => receiverServer.close(() => resolve())))

  const manifest = await buildSourceManifest(fixture)
  const client = new LinkClient({ baseUrl: receiverBaseUrl, key: fixture.linkKey, chunkBytes: 64 })
  const sync = await syncToStaging({ currentManifest: manifest, client })
  assert.equal(sync.synced, true)

  const sourceServer = createStandbyServer({
    detectionOptions: fixture.detectionOptions,
    stateDir: path.join(fixture.root, 'source-state-preflight'),
    peerUrl: receiverBaseUrl,
    linkKeyFile: fixture.keyFile,
    linkChunkBytes: 64,
  })
  const sourceBaseUrl = await listen(sourceServer)
  t.after(() => new Promise(resolve => sourceServer.close(() => resolve())))

  const response = await fetch(`${sourceBaseUrl}/api/activation/preflight`)
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  assert.equal(body.ready, false)
  assert.equal(body.source.manifestReady, true)
  assert.equal(body.roleState.check.ok, true)
  assert.equal(body.target.staging.exists, true)
  assert.equal(body.target.staging.sessions.count, 1)
  const codes = new Set(body.blockers.map(item => item.code))
  assert.ok(codes.has('workspace_files_not_synced'))
  assert.ok(codes.has('target_workspace_mapping_missing'))
  assert.equal(body.target.pathMapping.supported, true)
  assert.equal(body.target.workspaceRegistry.supported, true)
  assert.equal(body.target.workspaceRegistry.totalWorkspaces, 1)
  assert.equal(body.target.workspaceRegistry.mappedWorkspaces, 0)
  assert.equal(body.target.workspaceRegistry.ok, false)
  assert.equal(body.target.sessionAlignment.summary.totalSessions, 1)
  assert.equal(body.target.sessionAlignment.summary.missingCwd, 1)
  assert.equal(body.credentials.sync.sameAccountVerified, false)
  assert.equal(body.credentials.sync.credentialSyncEnabled, false)
  assert.equal(body.credentials.sync.defaultPolicy.loginGrants, 'never')
  assert.equal(body.credentials.sync.defaultPolicy.modelApiKeys, 'off')
  assert.equal(body.credentials.sync.defaultPolicy.imBotCredentials, 'off')
})

test('target auto-sync switch gates automatic staging batches while manual sync still works', async t => {
  const fixture = await createSourceFixture(t)
  const receiverBaseUrl = await startReceiver(t, fixture)
  const client = new LinkClient({ baseUrl: receiverBaseUrl, key: fixture.linkKey, chunkBytes: 64 })
  const manifest = await buildSourceManifest(fixture)
  assert.equal(manifest.ready, true)

  await assert.rejects(
    () => syncToStaging({ currentManifest: manifest, client, automation: 'auto-sync' }),
    error => {
      assert.equal(error.code, 'target_auto_sync_disabled')
      assert.match(error.message, /目标端已关闭自动同步/)
      return true
    },
  )

  await writeAutoSyncConfig(fixture.stateDir, { enabled: true })
  const auto = await syncToStaging({ currentManifest: manifest, client, automation: 'auto-sync' })
  assert.equal(auto.synced, true)

  await writeAutoSyncConfig(fixture.stateDir, { enabled: false })
  await addIncrementalSourceChanges(fixture)
  const changed = await buildSourceManifest(fixture)
  await assert.rejects(
    () => syncToStaging({ currentManifest: changed, client, automation: 'auto-sync' }),
    error => error.code === 'target_auto_sync_disabled',
  )
  const manual = await syncToStaging({ currentManifest: changed, client })
  assert.equal(manual.synced, true)
})

test('target inbound staging sync rejects batches once a target write record exists', async t => {
  const fixture = await createSourceFixture(t)
  const receiverBaseUrl = await startReceiver(t, fixture)
  const client = new LinkClient({ baseUrl: receiverBaseUrl, key: fixture.linkKey, chunkBytes: 64 })
  const manifest = await buildSourceManifest(fixture)
  assert.equal(manifest.ready, true)
  await mkdir(fixture.stateDir, { recursive: true })
  await new RoleStateStore({ stateDir: fixture.stateDir, localRole: 'target' }).ensure()
  await writeFile(path.join(fixture.stateDir, 'workspace-files-apply-run.json'), '{}', 'utf8')
  await assert.rejects(
    () => syncToStaging({ currentManifest: manifest, client }),
    error => {
      assert.equal(error.code, 'stage_locked')
      assert.match(error.message, /更早阶段的改动已锁定/)
      return true
    },
  )
})
