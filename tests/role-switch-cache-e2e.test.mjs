import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { writeAutoSyncConfig } from '../src/auto-sync.js'
import { createNodeConsole } from '../src/console-server.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { createInitialRelationship, RelationshipStore } from '../src/relationship.js'
import { realignStagingCacheForRoleSwitch } from '../src/role-switch-cache.js'
import { encodeWorkspaceGroup } from '../src/session-alignment.js'
import { readStagingState } from '../src/staging-engine.js'
import { readWorkspaceFilesStagingState } from '../src/workspace-files-sync.js'
import { readProfileStagingState } from '../src/profile-sync.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(value) {
  const text = JSON.stringify(value)
  return zstdCompressSync(Buffer.from(`${text}\n`, 'utf8'), CHECKSUM_OPTIONS)
}

async function writeFileAt(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(check, label, { timeoutMs = 25000, intervalMs = 100 } = {}) {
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

async function writeWorkspaceRegistry(dshHome, workspacePath, title = 'Demo workspace') {
  await writeFileAt(path.join(dshHome, 'storages', 'workspace.json'), JSON.stringify({
    unit: 'workspace',
    global: {
      defaultWorkspaceId: 'w1',
      workspaceIds: ['w1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {
        w1: { title, defaultEnvironmentId: 'e1', sessionIds: ['alpha'] },
      },
      environments: {
        e1: { resources: [{ kind: 'dir', path: workspacePath }] },
      },
    },
  }, null, 2))
}

async function waitForAutoSync(server, label) {
  return waitFor(() => {
    const status = server.autoSync.getStatus()
    return status.state === 'synced' && status.lastSyncAt && status.lastResult
      ? status
      : null
  }, label)
}

test('role switch reuses the active mirror cache and auto-derives the new standby mapping across two switches', { timeout: 120000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-role-switch-e2e-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const sourceDshHome = path.join(root, 'source-dsh')
  const targetDshHome = path.join(root, 'target-dsh')
  const sourceWorkspaceDir = path.join(root, 'source-workspace')
  const targetWorkspaceDir = path.join(root, 'target-workspace')
  await mkdir(sourceWorkspaceDir, { recursive: true })
  await mkdir(targetWorkspaceDir, { recursive: true })
  for (const dshHome of [sourceDshHome, targetDshHome]) {
    await writeFileAt(path.join(dshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: [] } },
      dependencies: {},
    }, null, 2))
  }
  await writeFileAt(
    path.join(sourceDshHome, 'profiles', 'desktop', 'node_modules', 'demo-plugin', 'index.js'),
    'export const demo = true\n',
  )
  await writeFile(path.join(sourceWorkspaceDir, 'hello.txt'), 'hello v1', 'utf8')
  await writeWorkspaceRegistry(sourceDshHome, sourceWorkspaceDir)
  const sessionId = 'alpha'
  const sourceSessionFile = path.join(sourceDshHome, 'sessions', encodeWorkspaceGroup(sourceWorkspaceDir), sessionId, 'session.v4.jsonl.zstd')
  await writeFileAt(sourceSessionFile, Buffer.concat([
    frame({ type: 'session', version: 4, id: sessionId, cwd: sourceWorkspaceDir }),
    frame({ type: 'a', seq: 1, data: { cwd: sourceWorkspaceDir } }),
  ]))

  const sourceStateDir = path.join(root, 'source-state')
  const targetStateDir = path.join(root, 'target-state')
  await mkdir(sourceStateDir, { recursive: true })
  await mkdir(targetStateDir, { recursive: true })
  await writeAutoSyncConfig(sourceStateDir, { enabled: false, pollMs: 500, quietMs: 1000 })
  await writeAutoSyncConfig(targetStateDir, { enabled: false, pollMs: 500, quietMs: 1000 })
  const relationshipId = 'pair-role-switch'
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
    env: { DSH_VERSION: '0.4.1-alpha.2' },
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
    autoSync: true,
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
    autoSync: true,
  })
  const sourceUiPort = await listen(sourceConsole)
  const targetUiPort = await listen(targetConsole)
  t.after(() => new Promise(resolve => targetConsole.close(() => resolve())))
  t.after(() => new Promise(resolve => sourceConsole.close(() => resolve())))
  const sourceUi = `http://127.0.0.1:${sourceUiPort}`
  const targetUi = `http://127.0.0.1:${targetUiPort}`

  // Source is active in epoch 1. Target's DSH data is empty, so the initial
  // standby snapshot must exist before its workspaces can be mapped.
  let result = await api(sourceUi, '/api/staging/sync', { method: 'POST', body: {} })
  assert.equal(result.status, 200, result.text)
  // The initial standby mapping still has to be configured (same as a fresh pairing).
  result = await api(sourceUi, '/api/standby/mapping', {
    method: 'PUT',
    body: { mappings: { w1: targetWorkspaceDir }, excludedWorkspaceIds: [] },
  })
  assert.equal(result.status, 200, result.text)

  result = await api(sourceUi, '/api/sync/all', { method: 'POST' })
  assert.equal(result.status, 200, result.text)
  assert.equal(await readFile(path.join(targetWorkspaceDir, 'hello.txt'), 'utf8'), 'hello v1')

  // The active node keeps a mirror of what it uploaded.
  const sourceMirrorStaging = await readStagingState({ stateDir: sourceStateDir, stagingDir: path.join(sourceStateDir, 'staging') })
  assert.equal(sourceMirrorStaging.manifest.sessions.count, 1)
  assert.equal(sourceMirrorStaging.roleSwitchReusable, true)
  const sourceMirrorWorkspace = await readWorkspaceFilesStagingState(sourceStateDir)
  assert.equal(sourceMirrorWorkspace.summary.fileCount, 1)
  assert.equal(sourceMirrorWorkspace.roleSwitchReusable, true)
  const sourceMirrorProfile = await readProfileStagingState(sourceStateDir)
  assert.ok(sourceMirrorProfile)
  assert.equal(sourceMirrorProfile.roleSwitchReusable, true)

  // First switch: source(active) -> target(active, epoch 2).
  result = await api(sourceUi, '/api/handover/orchestrate', { method: 'POST' })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.payload.relationship.activeNodeId, 'target')
  assert.equal(result.payload.relationship.epoch, 2)

  // Both local caches are re-keyed to the new sender and remain reusable.
  for (const [label, stateDir] of [['source', sourceStateDir], ['target', targetStateDir]]) {
    const staging = await readStagingState({ stateDir, stagingDir: path.join(stateDir, 'staging') })
    assert.equal(staging.relationship.nodeId, 'target', label)
    assert.equal(staging.relationship.epoch, 2, label)
    assert.equal(staging.roleSwitchReusable, true, label)
    const workspace = await readWorkspaceFilesStagingState(stateDir)
    assert.equal(workspace.relationship.nodeId, 'target', label)
    assert.equal(workspace.relationship.epoch, 2, label)
    assert.equal(workspace.roleSwitchReusable, true, label)
    const profile = await readProfileStagingState(stateDir)
    assert.equal(profile.relationship.nodeId, 'target', label)
    assert.equal(profile.relationship.epoch, 2, label)
    assert.equal(profile.roleSwitchReusable, true, label)
  }

  // The failed scenario from the field: new standby (source) had no saved
  // path-mapping.json. Its own DSH registry now supplies the local targets,
  // so the active panel must show real local paths, not the active D: paths.
  result = await api(targetUi, '/api/standby/mapping')
  assert.equal(result.status, 200, result.text)
  const derivedView = result.payload.mapping
  assert.equal(derivedView.configExists, false)
  const w1 = derivedView.workspaces.find(item => item.workspaceId === 'w1')
  assert.equal(w1.title, 'Demo workspace')
  assert.equal(w1.derivedTargetPath, sourceWorkspaceDir)
  assert.equal(w1.prefillTargetPath, sourceWorkspaceDir)
  assert.equal(w1.targetPath, sourceWorkspaceDir)
  assert.equal(w1.configuredTargetPath, null)
  assert.equal(w1.mode, 'mapped')

  // The old active pre-aligns its mirror before the peer commits. A repeated
  // alignment after promotion must be a no-op, otherwise it would advance the
  // baseline after the new active's auto-sync already started.
  const sourceMirrorFile = path.join(sourceStateDir, 'staging-state.json')
  const sourceMirrorBefore = await readFile(sourceMirrorFile, 'utf8')
  const realignedAgain = await realignStagingCacheForRoleSwitch({
    stateDir: sourceStateDir,
    stagingDir: path.join(sourceStateDir, 'staging'),
    mappingView: {
      workspaces: [{
        workspaceId: 'w1',
        mode: 'mapped',
        sourcePath: sourceWorkspaceDir,
        targetPath: targetWorkspaceDir,
      }],
    },
  })
  assert.equal(realignedAgain.reason, 'already_aligned')
  assert.equal(await readFile(sourceMirrorFile, 'utf8'), sourceMirrorBefore)

  // Let the newly active node run its first automatic sync after the switch.
  result = await api(targetUi, '/api/auto-sync', {
    method: 'POST',
    body: { enabled: true, pollMs: 500, quietMs: 1000 },
  })
  assert.equal(result.status, 200, result.text)
  const targetAuto = await waitForAutoSync(targetConsole, 'target auto-sync after promotion')
  const firstAutoSummary = targetAuto.lastResult.summary
  assert.ok(firstAutoSummary)
  assert.equal(firstAutoSummary.workspaceFiles.uploadedObjects, 0)
  assert.equal(firstAutoSummary.workspaceFiles.uploadedBytes, 0)
  assert.equal(firstAutoSummary.staging.unchanged, true)
  assert.equal(firstAutoSummary.staging.uploadedItems, 0)
  assert.equal(firstAutoSummary.staging.uploadedBytes, 0)

  // After the small metadata delta, a repeated manual sync is unchanged.
  let synced = await api(targetUi, '/api/staging/sync', { method: 'POST', body: {} })
  assert.equal(synced.status, 200, synced.text)
  assert.equal(synced.payload.result.unchanged, true)
  result = await api(targetUi, '/api/standby/mapping')
  assert.equal(result.status, 200, result.text)
  const syncedView = result.payload.mapping.workspaces.find(item => item.workspaceId === 'w1')
  assert.equal(syncedView.sourcePath, targetWorkspaceDir)
  assert.equal(syncedView.targetPath, sourceWorkspaceDir)
  synced = await api(targetUi, '/api/workspace-files/sync', {
    method: 'POST',
    body: { selectedOptionals: [], excludedWorkspaceIds: [] },
  })
  assert.equal(synced.status, 200, synced.text)
  assert.equal(synced.payload.result.uploadedObjects, 0)
  assert.equal(synced.payload.result.uploadedBytes, 0)

  // Profile was just installed during promotion and mirrored by the old
  // active, so the first full sync skips re-uploading it.
  result = await api(targetUi, '/api/auto-sync', { method: 'POST', body: { enabled: false } })
  assert.equal(result.status, 200, result.text)
  result = await api(targetUi, '/api/sync/all', { method: 'POST' })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.payload.result.profile.skipped, true)
  assert.equal(result.payload.result.workspaceFiles.uploadedObjects, 0)

  // Second switch: target(active, epoch 2) -> source(active, epoch 3). This is
  // the switch that was blocked with workspace_files_apply_plan_blocked.
  result = await api(targetUi, '/api/handover/orchestrate', { method: 'POST' })
  assert.equal(result.status, 200, result.text)
  assert.equal(result.payload.relationship.activeNodeId, 'source')
  assert.equal(result.payload.relationship.epoch, 3)

  // New standby target must still show its own local workspace path.
  result = await api(sourceUi, '/api/standby/mapping')
  assert.equal(result.status, 200, result.text)
  const secondView = result.payload.mapping.workspaces.find(item => item.workspaceId === 'w1')
  assert.equal(secondView.targetPath, targetWorkspaceDir)

  // Newly active source's first auto-sync again reuses the standby mirror.
  result = await api(sourceUi, '/api/auto-sync', {
    method: 'POST',
    body: { enabled: true, pollMs: 500, quietMs: 1000 },
  })
  assert.equal(result.status, 200, result.text)
  const sourceAuto = await waitForAutoSync(sourceConsole, 'source auto-sync after second promotion')
  const secondAutoSummary = sourceAuto.lastResult.summary
  assert.ok(secondAutoSummary)
  assert.equal(secondAutoSummary.workspaceFiles.uploadedObjects, 0)
  assert.equal(secondAutoSummary.workspaceFiles.uploadedBytes, 0)
  assert.equal(secondAutoSummary.staging.unchanged, true)
  assert.equal(secondAutoSummary.staging.uploadedItems, 0)
  assert.equal(secondAutoSummary.staging.uploadedBytes, 0)

  synced = await api(sourceUi, '/api/staging/sync', { method: 'POST', body: {} })
  assert.equal(synced.status, 200, synced.text)
  assert.equal(synced.payload.result.unchanged, true)
  synced = await api(sourceUi, '/api/workspace-files/sync', {
    method: 'POST',
    body: { selectedOptionals: [], excludedWorkspaceIds: [] },
  })
  assert.equal(synced.status, 200, synced.text)
  assert.equal(synced.payload.result.uploadedObjects, 0)
  assert.equal(synced.payload.result.uploadedBytes, 0)
})
