import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { writeAutoSyncConfig } from '../src/auto-sync.js'
import { createNodeConsole } from '../src/console-server.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { RelationshipStore } from '../src/relationship.js'
import { createStandbyGuard } from '../src/standby-guard.js'
import { readStagingState } from '../src/staging-engine.js'
import { readWorkspaceFilesStagingState } from '../src/workspace-files-sync.js'
import { prepareRelationshipPair } from './helpers/relationship-fixture.mjs'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(value) {
  const text = typeof value === 'string' ? value : `${JSON.stringify(value)}\n`
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(check, label, { timeoutMs = 20000, intervalMs = 100 } = {}) {
  const started = Date.now()
  let lastError = null
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

test('auto-sync end to end: active pushes to the standby snapshot and the standby guard is detection-only', { timeout: 40000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-auto-e2e-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const sourceDshHome = path.join(root, 'source-dsh')
  const profileDir = path.join(sourceDshHome, 'profiles', 'desktop')
  const workspaceDir = path.join(root, 'workspace')
  await mkdir(profileDir, { recursive: true })
  await mkdir(workspaceDir, { recursive: true })
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: [] } },
    dependencies: {},
  }, null, 2))
  await writeFile(path.join(workspaceDir, 'hello.txt'), 'hello v1', 'utf8')
  await mkdir(path.join(sourceDshHome, 'storages'), { recursive: true })
  await writeFile(path.join(sourceDshHome, 'storages', 'workspace.json'), JSON.stringify({
    unit: 'workspace',
    global: {
      defaultWorkspaceId: 'w1',
      workspaceIds: ['w1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {
        w1: { title: 'Demo workspace', defaultEnvironmentId: 'e1', sessionIds: ['alpha'] },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: workspaceDir }] },
      },
    },
  }, null, 2))
  const sessionFile = path.join(sourceDshHome, 'sessions', 'demo', 'alpha', 'session.v4.jsonl.zstd')
  await mkdir(path.dirname(sessionFile), { recursive: true })
  await writeFile(sessionFile, Buffer.concat([
    frame({ type: 'session', version: 4, id: 'alpha' }),
    frame({ seq: 1 }),
  ]))

  const sourceStateDir = path.join(root, 'source-state')
  const targetStateDir = path.join(root, 'target-state')
  const targetStagingDir = path.join(root, 'target-staging')
  await mkdir(sourceStateDir, { recursive: true })
  await mkdir(targetStateDir, { recursive: true })
  await mkdir(targetStagingDir, { recursive: true })
  const pair = await prepareRelationshipPair({ noStoreStateDir: targetStateDir })
  const sourceStore = new RelationshipStore({ stateDir: sourceStateDir, nodeId: 'source' })
  await sourceStore.write(pair.senderState)
  await writeAutoSyncConfig(sourceStateDir, { enabled: true, pollMs: 500, quietMs: 1000 })
  const linkKey = randomBytes(32)
  const keyFile = path.join(root, 'link-key.txt')
  await writeFile(keyFile, `${linkKey.toString('base64url')}\n`, 'utf8')

  let targetProcessCount = 0
  const guard = createStandbyGuard({
    relationshipStore: pair.receiverRelationshipStore,
    probe: async () => ({ dshProcessCount: targetProcessCount }),
    log: async () => {},
  })
  const receiver = createReceiverServer({
    stateDir: targetStateDir,
    stagingDir: targetStagingDir,
    linkKey,
    relationshipStore: pair.receiverRelationshipStore,
    guard,
  })
  const receiverPort = await listen(receiver)
  t.after(() => new Promise(resolve => receiver.close(() => resolve())))

  const sourceServer = createNodeConsole({
    detectionOptions: {
      homeDir: root,
      dshHome: sourceDshHome,
      env: { DSH_VERSION: '0.4.1-alpha.1' },
      discoverExecutable: false,
    },
    stateDir: sourceStateDir,
    nodeId: 'source',
    relationshipStore: sourceStore,
    peerUrl: `http://127.0.0.1:${receiverPort}`,
    linkKeyFile: keyFile,
    autoSync: true,
  })
  const sourcePort = await listen(sourceServer)
  const sourceBaseUrl = `http://127.0.0.1:${sourcePort}`
  t.after(() => new Promise(resolve => sourceServer.close(() => resolve())))

  await waitFor(() => {
    const status = sourceServer.autoSync.getStatus()
    return status.state === 'synced' && status.lastSyncAt ? status : null
  }, 'first idle auto-sync')
  const firstStatus = sourceServer.autoSync.getStatus()
  assert.equal(firstStatus.parts.staging.targetUpdatedAt != null, true)
  assert.equal(firstStatus.parts.workspaceFiles.targetUpdatedAt != null, true)
  const firstStaging = await readStagingState({ stateDir: targetStateDir, stagingDir: targetStagingDir })
  assert.equal(firstStaging.manifest.sessions.count, 1)
  assert.equal(firstStaging.relationship.relationshipId, pair.sender.relationshipId)
  assert.equal(firstStaging.relationship.nodeId, 'source')
  assert.equal(firstStaging.relationship.epoch, 1)
  const firstWorkspace = await readWorkspaceFilesStagingState(targetStateDir)
  assert.equal(firstWorkspace.summary.fileCount, 1)
  assert.equal(firstWorkspace.relationship.relationshipId, pair.sender.relationshipId)

  let guardStatus = await guard.checkNow()
  assert.equal(guardStatus.state, 'standby_dsh_stopped')
  assert.equal(guardStatus.ready, true)
  targetProcessCount = 1
  guardStatus = await guard.checkNow()
  assert.equal(guardStatus.state, 'standby_dsh_running')
  assert.equal(guardStatus.ready, false)
  assert.ok(guardStatus.blockers.some(item => item.code === 'standby_dsh_running'))
  targetProcessCount = 0

  // Old activation/stage-lock artifacts must no longer block the snapshot sync.
  await writeFile(path.join(targetStateDir, 'workspace-files-apply-run.json'), '{}', 'utf8')
  await writeFile(path.join(targetStateDir, 'activation-apply-run.json'), '{}', 'utf8')
  const beforeUpdatedAt = firstStaging.updatedAt
  await appendFile(sessionFile, frame({ seq: 2 }))
  await writeFile(path.join(workspaceDir, 'hello.txt'), 'hello v2', 'utf8')
  await waitFor(async () => {
    const status = sourceServer.autoSync.getStatus()
    const staging = await readStagingState({ stateDir: targetStateDir, stagingDir: targetStagingDir })
    return status.state === 'synced' && staging.updatedAt !== beforeUpdatedAt ? status : null
  }, 'second idle auto-sync')
  const secondStaging = await readStagingState({ stateDir: targetStateDir, stagingDir: targetStagingDir })
  assert.equal(secondStaging.manifest.sessions.count, 1)
  assert.equal(secondStaging.manifest.sessions.totalFrames, 3)
  const secondWorkspace = await readWorkspaceFilesStagingState(targetStateDir)
  assert.notEqual(secondWorkspace.updatedAt, firstWorkspace.updatedAt)
  assert.equal(secondWorkspace.summary.totalBytes, 8)

  const manual = await fetch(`${sourceBaseUrl}/api/staging/sync`, { method: 'POST' })
  assert.equal(manual.status, 200)
  assert.equal((await manual.json()).result.unchanged, true)
  const baseline = await fetch(`${sourceBaseUrl}/api/baseline`, { method: 'POST' })
  assert.equal(baseline.status, 404)

  await sourceServer.refreshPeerStatus()
  const status = await (await fetch(`${sourceBaseUrl}/api/status`)).json()
  assert.equal(status.localIsActive, true)
  assert.equal(status.canControl, true)
  assert.equal(status.peer.online, true)
  assert.equal(status.peer.status.staging.exists, true)
  assert.equal(status.pair.ok, true)
})
