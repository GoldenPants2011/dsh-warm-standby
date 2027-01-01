import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createNodeConsole } from '../src/console-server.js'
import { encodeWorkspaceGroup } from '../src/session-alignment.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { createInitialRelationship, RelationshipStore } from '../src/relationship.js'
import { readStagingState } from '../src/staging-engine.js'
import { readWorkspaceFilesStagingState } from '../src/workspace-files-sync.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(value) {
  const text = JSON.stringify(value)
  return zstdCompressSync(Buffer.from(`${text}\n`, 'utf8'), CHECKSUM_OPTIONS)
}

async function writeFileAt(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

async function api(baseUrl, pathname, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  return { status: response.status, payload, text }
}

test('planned switchover refreshes the standby, promotes it, follows the active panel and reverses sync direction', { timeout: 90000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-handover-e2e-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const sourceDshHome = path.join(root, 'source-dsh')
  const sourceWorkspaceDir = path.join(root, 'source-workspace')
  const targetDshHome = path.join(root, 'target-dsh')
  const targetWorkspaceDir = path.join(root, 'target-workspace')
  await mkdir(sourceWorkspaceDir, { recursive: true })
  await mkdir(targetWorkspaceDir, { recursive: true })
  await mkdir(path.join(sourceDshHome, 'profiles', 'desktop'), { recursive: true })
  await mkdir(path.join(targetDshHome, 'profiles', 'desktop'), { recursive: true })
  await mkdir(path.join(sourceDshHome, 'profiles', 'desktop', 'node_modules', 'demo-plugin'), { recursive: true })
  await writeFile(path.join(sourceDshHome, 'profiles', 'desktop', 'node_modules', 'demo-plugin', 'index.js'), 'export const demo = true\n', 'utf8')
  await writeFile(path.join(sourceWorkspaceDir, 'hello.txt'), 'hello v1', 'utf8')
  await writeFileAt(path.join(sourceDshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: [] } },
    dependencies: {},
  }, null, 2))
  await writeFileAt(path.join(targetDshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: [] } },
    dependencies: {},
  }, null, 2))
  const cwd = sourceWorkspaceDir
  const sessionId = 'alpha'
  const sourceSessionFile = path.join(sourceDshHome, 'sessions', encodeWorkspaceGroup(cwd), sessionId, 'session.v4.jsonl.zstd')
  await writeFileAt(sourceSessionFile, Buffer.concat([
    frame({ type: 'session', version: 4, id: sessionId, cwd }),
    frame({ type: 'a', seq: 1, data: { cwd, path: path.join(cwd, 'hello.txt') } }),
  ]))
  await writeFileAt(path.join(sourceDshHome, 'storages', 'workspace.json'), JSON.stringify({
    unit: 'workspace',
    global: {
      defaultWorkspaceId: 'w1',
      workspaceIds: ['w1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {
        w1: { title: 'Demo workspace', defaultEnvironmentId: 'e1', sessionIds: [sessionId] },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: cwd }] },
      },
    },
  }, null, 2))

  const sourceStateDir = path.join(root, 'source-state')
  const targetStateDir = path.join(root, 'target-state')
  await mkdir(sourceStateDir, { recursive: true })
  await mkdir(targetStateDir, { recursive: true })
  const relationshipId = 'pair-handover'
  const sourceStore = new RelationshipStore({ stateDir: sourceStateDir, nodeId: 'source' })
  const targetStore = new RelationshipStore({ stateDir: targetStateDir, nodeId: 'target' })
  await sourceStore.write(createInitialRelationship({ localNode: 'source', relationshipId, now: '2027-01-01T00:00:00.000Z' }))
  await targetStore.write(createInitialRelationship({ localNode: 'target', relationshipId, now: '2027-01-01T00:00:00.000Z' }))
  const linkKey = randomBytes(32)
  const keyFile = path.join(root, 'link-key.txt')
  await writeFile(keyFile, `${linkKey.toString('base64url')}\n`, 'utf8')
  const stoppedProbe = async () => ({ dshProcessCount: 0, explorerSessionCount: 1, dshExecutableVersion: null })

  const sourceReceiver = createReceiverServer({
    stateDir: sourceStateDir,
    nodeId: 'source',
    relationshipStore: sourceStore,
    linkKey,
    dshHome: sourceDshHome,
    profileName: 'desktop',
    systemProbe: stoppedProbe,
  })
  const targetReceiver = createReceiverServer({
    stateDir: targetStateDir,
    nodeId: 'target',
    relationshipStore: targetStore,
    linkKey,
    dshHome: targetDshHome,
    profileName: 'desktop',
    systemProbe: stoppedProbe,
  })
  const sourceLinkPort = await listen(sourceReceiver)
  const targetLinkPort = await listen(targetReceiver)
  t.after(() => new Promise(resolve => targetReceiver.close(() => resolve())))
  t.after(() => new Promise(resolve => sourceReceiver.close(() => resolve())))

  const detectionOptions = {
    homeDir: root,
    env: { DSH_VERSION: '0.4.1-alpha.1' },
    discoverExecutable: false,
  }
  const sourceConsole = createNodeConsole({
    stateDir: sourceStateDir,
    nodeId: 'source',
    relationshipStore: sourceStore,
    peerUrl: `http://127.0.0.1:${targetLinkPort}`,
    linkKeyFile: keyFile,
    dshHome: sourceDshHome,
    profile: 'desktop',
    detectionOptions: { ...detectionOptions, dshHome: sourceDshHome },
    systemProbe: stoppedProbe,
  })
  const targetConsole = createNodeConsole({
    stateDir: targetStateDir,
    nodeId: 'target',
    relationshipStore: targetStore,
    peerUrl: `http://127.0.0.1:${sourceLinkPort}`,
    linkKeyFile: keyFile,
    dshHome: targetDshHome,
    profile: 'desktop',
    detectionOptions: { ...detectionOptions, dshHome: targetDshHome },
    systemProbe: stoppedProbe,
  })
  const sourceUiPort = await listen(sourceConsole)
  const targetUiPort = await listen(targetConsole)
  t.after(() => new Promise(resolve => targetConsole.close(() => resolve())))
  t.after(() => new Promise(resolve => sourceConsole.close(() => resolve())))
  const sourceUi = `http://127.0.0.1:${sourceUiPort}`
  const targetUi = `http://127.0.0.1:${targetUiPort}`

  let result = await api(sourceUi, '/api/sync/all', { method: 'POST' })
  assert.equal(result.status, 200, result.text)

  await sourceConsole.refreshPeerStatus()
  let sourceStatus = (await api(sourceUi, '/api/status')).payload
  assert.equal(sourceStatus.canControl, true)
  assert.equal(sourceStatus.peer.status.staging.exists, true)
  assert.equal(sourceStatus.peer.status.workspaceFiles.exists, true)
  const syncProgress = (await api(sourceUi, '/api/progress')).payload.operations.find(item => item.key === 'sync-all')
  assert.ok(syncProgress)
  assert.equal(syncProgress.unit, 'steps')
  assert.match(syncProgress.message, /个会话/)
  assert.match(syncProgress.message, /个文件/)
  assert.match(syncProgress.message, /待命端活动数据已写入/)
  assert.equal(syncProgress.result?.dsh?.sessions, 1)
  assert.ok(syncProgress.result?.activity?.workspaceRefresh)
  assert.ok(syncProgress.result?.activity?.dshRefresh)

  // The standby console must read its own snapshot stores, not the active node's empty receiver staging.
  const standbyView = (await api(targetUi, '/api/status')).payload
  assert.equal(standbyView.localIsActive, false)
  assert.equal(standbyView.localStandby.staging.exists, true)
  assert.equal(standbyView.localStandby.staging.sessions.count, sourceStatus.peer.status.staging.sessions.count)
  assert.equal(standbyView.localStandby.workspaceFiles.exists, true)
  assert.equal(sourceStatus.peer.status.refresh.fresh, true)
  assert.equal(standbyView.localStandby.refresh.fresh, true)

  result = await api(sourceUi, '/api/standby/mapping', {
    method: 'PUT',
    body: { mappings: { w1: targetWorkspaceDir }, excludedWorkspaceIds: [] },
  })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.payload.mapping.workspaces.find(item => item.workspaceId === 'w1').targetPath, targetWorkspaceDir)

  result = await api(sourceUi, '/api/standby/refresh/workspace-files', { method: 'POST' })
  assert.equal(result.status, 200, result.text)
  assert.equal(await readFile(path.join(targetWorkspaceDir, 'hello.txt'), 'utf8'), 'hello v1')

  result = await api(sourceUi, '/api/standby/refresh/dsh-data', { method: 'POST' })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.payload.result.profileSkipped, true)
  const targetStaging = await readStagingState({ stateDir: targetStateDir, stagingDir: path.join(targetStateDir, 'staging') })
  assert.equal(targetStaging.relationship.nodeId, 'source')
  const targetSessionFile = path.join(targetDshHome, 'sessions', encodeWorkspaceGroup(targetWorkspaceDir), sessionId, 'session.v4.jsonl.zstd')
  const targetSessionBytes = await readFile(targetSessionFile)
  assert.ok(targetSessionBytes.length > 0)

  // The stopped-DSH "sync now" already wrote snapshots, a final-sync record and
  // activity data. Promotion must not repeat a final sync or a fresh refresh.
  await sourceConsole.refreshPeerStatus()

  result = await api(sourceUi, '/api/handover/orchestrate', { method: 'POST' })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.payload.result.skippedFinalSync, true)
  assert.equal(result.payload.result.skippedRefresh, true)
  assert.equal(result.payload.relationship.activeNodeId, 'target')
  assert.equal(result.payload.relationship.epoch, 2)

  sourceStatus = (await api(sourceUi, '/api/status')).payload
  assert.equal(sourceStatus.localIsActive, false)
  assert.equal(sourceStatus.canControl, false)
  assert.equal(sourceStatus.activeNodeId, 'target')
  await targetConsole.refreshPeerStatus()
  let targetStatus = (await api(targetUi, '/api/status')).payload
  assert.equal(targetStatus.localIsActive, true)
  assert.equal(targetStatus.canControl, true)
  assert.equal(targetStatus.local.epoch, 2)
  assert.equal(targetStatus.peer.online, true)
  assert.equal(targetStatus.pair.ok, true)

  // The promoted node is now the active writer and pushes back to the old active as standby.
  await new Promise(resolve => setTimeout(resolve, 5))
  const targetSessionNow = await readFile(targetSessionFile)
  await writeFile(targetSessionFile, Buffer.concat([targetSessionNow, frame({ type: 'a', seq: 2, data: { cwd: targetWorkspaceDir } })]))
  await writeFile(path.join(targetWorkspaceDir, 'hello.txt'), 'hello v2', 'utf8')
  result = await api(targetUi, '/api/staging/sync', { method: 'POST' })
  assert.equal(result.status, 200, result.text)
  result = await api(targetUi, '/api/workspace-files/sync', {
    method: 'POST',
    body: { selectedOptionals: [], excludedWorkspaceIds: [] },
  })
  assert.equal(result.status, 200, result.text)
  const reverseStaging = await readStagingState({ stateDir: sourceStateDir, stagingDir: path.join(sourceStateDir, 'staging') })
  assert.equal(reverseStaging.relationship.nodeId, 'target')
  assert.equal(reverseStaging.relationship.relationshipId, relationshipId)
  assert.equal(reverseStaging.relationship.epoch, 2)
  assert.equal(reverseStaging.manifest.sessions.count, 1)
  const reverseWorkspace = await readWorkspaceFilesStagingState(sourceStateDir)
  assert.equal(reverseWorkspace.relationship.nodeId, 'target')
  assert.equal(reverseWorkspace.relationship.epoch, 2)
  assert.equal(reverseWorkspace.summary.fileCount, 1)
})
