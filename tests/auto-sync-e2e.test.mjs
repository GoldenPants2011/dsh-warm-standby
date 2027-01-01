import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { writeAutoSyncConfig } from '../src/auto-sync.js'
import { createReceiverServer } from '../src/receiver-server.js'
import { createInitialRoleState } from '../src/role-state.js'
import { createStandbyServer } from '../src/server.js'
import { readStagingState } from '../src/staging-engine.js'
import { readWorkspaceFilesStagingState } from '../src/workspace-files-sync.js'
import { createTargetStartupGuard } from '../src/target-startup-guard.js'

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

test('auto-sync end to end: both switches, quiet window, target guard double confirmation', { timeout: 40000 }, async t => {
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
  await writeFile(
    path.join(sourceStateDir, 'role-state.json'),
    JSON.stringify(createInitialRoleState('source'), null, 2),
  )
  await writeFile(
    path.join(targetStateDir, 'role-state.json'),
    JSON.stringify(createInitialRoleState('target'), null, 2),
  )
  await writeAutoSyncConfig(sourceStateDir, { enabled: true, pollMs: 500, quietMs: 1000 })
  await writeAutoSyncConfig(targetStateDir, { enabled: true })
  const linkKey = randomBytes(32)
  const keyFile = path.join(root, 'link-key.txt')
  await writeFile(keyFile, `${linkKey.toString('base64url')}\n`, 'utf8')

  let targetProcessCount = 0
  let guardRole = createInitialRoleState('target')
  const guard = createTargetStartupGuard({
    stateDir: targetStateDir,
    stagingDir: targetStagingDir,
    readRole: async () => guardRole,
    probe: async () => ({ dshProcessCount: targetProcessCount }),
    readLocalStagingUpdatedAt: async () => {
      const state = await readStagingState({ stateDir: targetStateDir, stagingDir: targetStagingDir })
      return state?.updatedAt ?? null
    },
    readLocalWorkspaceFilesUpdatedAt: async () => {
      const state = await readWorkspaceFilesStagingState(targetStateDir)
      return state?.updatedAt ?? null
    },
    now: () => new Date(),
    sleep: async () => {},
    confirmDelayMs: 1,
    log: async () => {},
  })
  const receiver = createReceiverServer({
    stateDir: targetStateDir,
    stagingDir: targetStagingDir,
    linkKey,
    startupGuard: guard,
  })
  const receiverPort = await listen(receiver)
  t.after(() => new Promise(resolve => receiver.close(() => resolve())))

  const sourceServer = createStandbyServer({
    detectionOptions: {
      homeDir: root,
      dshHome: sourceDshHome,
      env: { DSH_VERSION: '0.4.1-alpha.1' },
      discoverExecutable: false,
    },
    stateDir: sourceStateDir,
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
  const firstWorkspace = await readWorkspaceFilesStagingState(targetStateDir)
  assert.equal(firstWorkspace.summary.fileCount, 1)
  assert.equal(firstStatus.targetAutoSyncEnabled, true)

  await waitFor(() => guard.getHeartbeat() != null, 'source heartbeat at target')
  let guardStatus = await guard.checkNow()
  assert.equal(guardStatus.state, 'dsh_stopped')
  assert.equal(guardStatus.ready, false)
  assert.equal(guardStatus.source.sync.synced, true)
  assert.ok(guardStatus.blockers.some(item => item.code === 'target_role_not_active'))
  assert.ok(guardStatus.blockers.some(item => item.code === 'source_role_not_fenced'))

  targetProcessCount = 1
  guardStatus = await guard.checkNow()
  assert.equal(guardStatus.state, 'dsh_running_unsafe')
  assert.equal(guardStatus.ready, false)
  assert.ok(guardStatus.blockers.some(item => item.code === 'target_role_not_active'))
  assert.ok(guardStatus.blockers.some(item => item.code === 'source_role_not_fenced'))

  await writeAutoSyncConfig(targetStateDir, { enabled: false })
  await waitFor(() => {
    const status = sourceServer.autoSync.getStatus()
    return status.reason === 'target_auto_sync_disabled' ? status : null
  }, 'source pause after target switch off')
  const beforeUpdatedAt = firstStaging.updatedAt
  await appendFile(sessionFile, frame({ seq: 2 }))
  await writeFile(path.join(workspaceDir, 'hello.txt'), 'hello v2', 'utf8')
  await sleep(2300)
  const pausedStaging = await readStagingState({ stateDir: targetStateDir, stagingDir: targetStagingDir })
  assert.equal(pausedStaging.updatedAt, beforeUpdatedAt)
  assert.equal(sourceServer.autoSync.getStatus().reason, 'target_auto_sync_disabled')

  await writeAutoSyncConfig(targetStateDir, { enabled: true })
  await waitFor(async () => {
    const status = sourceServer.autoSync.getStatus()
    const staging = await readStagingState({ stateDir: targetStateDir, stagingDir: targetStagingDir })
    return status.state === 'synced' && staging.updatedAt !== beforeUpdatedAt ? status : null
  }, 'second idle auto-sync after target switch on')
  const secondStaging = await readStagingState({ stateDir: targetStateDir, stagingDir: targetStagingDir })
  assert.equal(secondStaging.manifest.sessions.count, 1)
  assert.equal(secondStaging.manifest.sessions.totalFrames, 3)
  const secondWorkspace = await readWorkspaceFilesStagingState(targetStateDir)
  assert.notEqual(secondWorkspace.updatedAt, firstWorkspace.updatedAt)
  assert.equal(secondWorkspace.summary.fileCount, 1)
  assert.equal(secondWorkspace.summary.totalBytes, 8)

  await waitFor(() => {
    const status = sourceServer.autoSync.getStatus()
    return status.synced === true && status.heartbeat.lastSentAt ? status : null
  }, 'synced heartbeat after second cycle')
  const syncedHeartbeat = guard.getHeartbeat()

  await writeFile(path.join(targetStateDir, 'workspace-files-apply-run.json'), '{}', 'utf8')
  await waitFor(() => {
    const status = sourceServer.autoSync.getStatus()
    return status.reason === 'target_flow_locked' ? status : null
  }, 'auto-sync paused by target stage lock')
  const lockedSync = await fetch(`${sourceBaseUrl}/api/staging/sync`, { method: 'POST' })
  assert.equal(lockedSync.status, 409)
  assert.equal((await lockedSync.json()).error, 'stage_locked')
  const lockedBaseline = await fetch(`${sourceBaseUrl}/api/baseline`, { method: 'POST' })
  assert.equal(lockedBaseline.status, 409)
  assert.equal((await lockedBaseline.json()).error, 'stage_locked')
  const lockedRun = await fetch(`${sourceBaseUrl}/api/auto-sync/run`, { method: 'POST' })
  assert.equal(lockedRun.status, 409)
  assert.equal((await lockedRun.json()).error, 'stage_locked')

  sourceServer.autoSync.stop()
  guardRole = { ...createInitialRoleState('target'), state: 'active', owner: 'target', generation: 2 }
  await guard.noteSourceStatus({
    ...syncedHeartbeat,
    sourceRole: { ...(syncedHeartbeat.sourceRole ?? {}), state: 'fenced', owner: 'target', generation: 2 },
  })
  targetProcessCount = 1
  guardStatus = await guard.checkNow()
  assert.equal(guardStatus.state, 'dsh_running_ready')
  assert.equal(guardStatus.blockers.length, 0)
})
